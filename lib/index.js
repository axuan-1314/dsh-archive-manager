// dsh-archive-manager 宿主半。
//
// 职责：解析 DSH_HOME、挂 REST 路由、把 workspaceRegistry 暴露给路由层。
// 两件事刻意不做：
//   1. 不直接改 storages/workspace.json —— 宿主 WorkspaceRegistry 有串行化
//      与 pendingMutation 崩溃恢复，绕过去会打架（见 lib/store.js 注释）。
//   2. 不删 sessions/ 下的原始日志 —— 删除一律先 rename 进回收站，
//      真 rm 只发生在回收站目录内（见 lib/trash.js）。
import { homedir } from "node:os";
import { join } from "node:path";
import { makeActivityProbe } from "./activity.js";
import { makeRoutes, API_PREFIX } from "./api.js";

/** 插件名，同时用作路由前缀与日志前缀。 */
const NAME = "dsh-archive-manager";

/**
 * 解析 DSH_HOME。
 *
 * 优先用宿主提供的 dshHomePath 服务（它处理 DSH_HOME 环境变量与平台默认值），
 * 拿不到时自己按环境变量 + ~/.dsh 回落——插件不该因为没有这个服务就整体不加载。
 * @param {{ get: (name: string) => unknown }} ctx
 * @returns {string}
 */
function resolveHome(ctx) {
  try {
    const resolver = ctx.get("dshHomePath");
    if (typeof resolver === "function") {
      // dshHomePath(...segments) 返回拼好的绝对路径；无参调用得到 home 本身
      const home = resolver();
      if (typeof home === "string" && home.length > 0) return home;
    }
  } catch {
    // 宿主的服务抛错不该让插件起不来，落到下面的手工回落
  }
  const fromEnv = process.env.DSH_HOME;
  if (typeof fromEnv === "string" && fromEnv.trim().length > 0) return fromEnv.trim();
  return join(homedir(), ".dsh");
}

/**
 * 宿主内存活体探针：返回 root 及其 parentSession 子孙里仍被宿主加载的会话 ID。
 *
 * 常见路径只查内存 sessions 列表（O(活体会话数)）：root 本身在就立刻返回；
 * 只有当存在带 parentSession 的活体会话时才读取持久化 header 补全祖先链，
 * 避免批量操作对每条会话都扫一遍 sessions/。任何可选服务缺失或抛错都降级为
 * 「未发现活体会话」，不阻塞插件加载。
 * @param {any} ctx cordis Context
 * @param {{ warn: Function }} log
 * @returns {{ liveMembers: (sessionId: string) => Promise<string[]> }}
 */
export function makeLiveProbe(ctx, log) {
  const safeGet = (name) => {
    try {
      return ctx.get(name) ?? null;
    } catch {
      return null;
    }
  };
  return {
    async liveMembers(sessionId) {
      const sessionsService = safeGet("sessions");
      const liveSet = new Set();
      const parentOf = new Map();
      if (sessionsService !== null && typeof sessionsService.list === "function") {
        try {
          const list = sessionsService.list();
          for (const session of Array.isArray(list) ? list : []) {
            const header = session?.header ?? {};
            const id = typeof session?.id === "string" ? session.id : header.id;
            if (typeof id !== "string" || id.length === 0) continue;
            liveSet.add(id);
            if (typeof header.parentSession === "string" && header.parentSession.length > 0) {
              parentOf.set(id, header.parentSession);
            }
          }
        } catch (error) {
          log.warn("dsh-archive-manager: live-session probe could not list live sessions", error);
        }
      }
      if (liveSet.has(sessionId)) return [sessionId];
      if (liveSet.size === 0) return [];
      let hasParentedLive = false;
      for (const id of liveSet) {
        if (parentOf.has(id)) {
          hasParentedLive = true;
          break;
        }
      }
      if (!hasParentedLive) return [];
      const persistence = safeGet("sessionPersistence");
      if (persistence !== null && typeof persistence.list === "function") {
        try {
          const listed = await persistence.list();
          for (const entry of Array.isArray(listed) ? listed : []) {
            const header = entry?.header ?? entry;
            const id = typeof header?.id === "string" ? header.id : null;
            if (id === null) continue;
            if (typeof header.parentSession === "string" && header.parentSession.length > 0 && !parentOf.has(id)) {
              parentOf.set(id, header.parentSession);
            }
          }
        } catch (error) {
          log.warn("dsh-archive-manager: live-session probe could not list stored headers", error);
        }
      }
      const members = [];
      for (const id of liveSet) {
        let current = id;
        const seen = new Set();
        while (typeof current === "string" && current.length > 0 && !seen.has(current)) {
          if (current === sessionId) {
            members.push(id);
            break;
          }
          seen.add(current);
          if (!parentOf.has(current)) break;
          current = parentOf.get(current);
        }
      }
      return members;
    },
  };
}

/**
 * 插件入口。
 * @param {any} ctx cordis Context
 */
export function apply(ctx) {
  const home = resolveHome(ctx);
  const log = ctx.logger ?? { info: () => {}, warn: () => {}, error: () => {} };
  log.info(`${NAME}: using DSH_HOME ${home}`);

  /**
   * 每次调用时现取 registry，而不是启动时缓存。
   *
   * 原因：workspaceRegistry 可能比本插件晚就绪（profile 里 bundle 顺序不定），
   * 启动时取会拿到 undefined 并永久失效。延后取值让「晚到」也能工作。
   * @returns {unknown}
   */
  const registry = () => {
    try {
      return ctx.get("workspaceRegistry") ?? null;
    } catch {
      return null;
    }
  };

  /**
   * 活体探针：交给路由层判断「这个会话能不能现在删」。
   *
   * 传的是 apply 拿到的根 ctx，不是某个注入 fiber 的 cctx —— waterfall 的
   * provider 由各个子系统挂在它们自己的 fiber 上，宿主自己的
   * dsh-workspace 也是用 registry 的 ctx 发的；从根 ctx 发能覆盖全部 provider。
   * makeActivityProbe 在 ctx 缺少 events mixin 时返回 null，路由层据此降级
   * （跳过检查但 warn），而不是把「判断不了」当成「没有活动」。
   */
  const activity = makeActivityProbe(ctx, log);
  const live = makeLiveProbe(ctx, log);

  const routes = makeRoutes({ home, log, registry, activity, live });

  // 优先走 connection 的 exact fetch route：这条路径经过宿主的 browser peer
  // 鉴权（Host/Origin fence + 已认证 peer + principal.kind === "owner"），
  // 是插件暴露 HTTP 面的正确层次。
  ctx.inject(["connection"], (cctx) => {
    const register = () => {
      const service = cctx.get("connection");
      if (service === null || service === undefined) return;
      const fetchRegistry = service.fetch;
      if (fetchRegistry === undefined || typeof fetchRegistry.register !== "function") return;
      const disposers = [];
      for (const route of routes) {
        disposers.push(fetchRegistry.register(route));
      }
      log.info(`${NAME}: registered ${disposers.length} routes on ${API_PREFIX} (connection)`);
      return () => {
        for (const dispose of disposers) {
          try {
            dispose();
          } catch {
            // 卸载顺序不定，单个 disposer 抛错不该阻断其余清理
          }
        }
      };
    };
    cctx.effect(register, `${NAME}: fetch routes`);
  });

  // 回退：有些 profile 没有 connection（headless / 纯 API 部署）。此时挂到
  // webServer 的前缀路由上。
  //
  // 注意这条路径**不再**是「没有鉴权」的：handler 开头自己调
  // connection.requestRejection(req)，与 connection 前缀路由（
  // dsh-client-connection/lib/index.js:1044-1058 的 admit）同一套判据。
  // 为什么必须自己调：宿主的 /api 前缀路由虽然也做过 admit，但 webServer 的
  // match() 是在所有前缀里挑**最长匹配**的那条（见 dsh-host-webserver 的
  // match：`prefix.length > best.path.length`）。本插件的前缀
  // /api/dsh-archive-manager 比宿主的 /api 长，请求根本走不到宿主的 handler，
  // 因此那一层鉴权对本插件的端点不生效。
  ctx.inject(["webServer"], (sctx) => {
    sctx.effect(() => {
      const service = sctx.get("webServer");
      if (service === undefined || typeof service?.register !== "function") return;
      // 有 connection 且它已注册 exact fetch route 时不重复挂载。
      //
      // 这里的判据为什么是「fetch 注册表在不在」而不是比较路径：ctx.inject
      // 的每个回调各自跑在**独立的 fiber** 里，两个 fiber 之间没有互斥语义，
      // 谁先谁后也不确定；webServer 的 register 又只对 (kind, path) 相同的
      // 重复注册抛错，前缀路由与 fetch 路由是两张表，注册上去不会互相抱怨。
      // 所以只能由这里显式让路：connection 能干活时，走它那条经过 peer 鉴权
      // 的路径；它干不了（没 connection 服务 / 没 fetch 注册表）才落到前缀。
      const connection = sctx.get("connection");
      if (connection !== undefined && connection?.fetch !== undefined) return;

      const routing = new Map(routes.map((route) => [route.path, route]));
      const dispose = service.register({
        kind: "prefix",
        // 前缀不带尾斜杠：内核语义是 pathname === prefix || startsWith(prefix + "/")
        path: API_PREFIX.replace(/\/$/, ""),
        handler: makeFallbackHandler({
          routing,
          log,
          // 现取 connection：它可能比 webServer 晚就绪（bundle 顺序不定），
          // 在注册那一刻抓一次快照会让「晚到」变成永久无鉴权。
          connectionOf: () => {
            try {
              return sctx.get("connection");
            } catch {
              return undefined;
            }
          },
        }),
      });
      log.info(`${NAME}: registered ${routes.length} routes on ${API_PREFIX} (webServer fallback)`);
      return () => dispose();
    }, `${NAME}: webserver fallback routes`);
  });
}

/**
 * 降级用的 webServer 前缀 handler。
 *
 * 单独抽成导出函数是为了能被单测直接握住：这条路径的三件关键行为
 * （先鉴权、再路由、方法校验）不该只能靠起真 HTTP 服务来验证。
 * @param {{
 *   routing: Map<string, { fetch: (request: Request) => Promise<Response> }>,
 *   log: { info: Function, warn: Function, error: Function },
 *   connectionOf: () => any,
 * }} deps
 * @returns {(req: any, res: any) => Promise<void>}
 */
export function makeFallbackHandler({ routing, log, connectionOf }) {
  // 只 warn 一次：requestRejection 缺失意味着这些端点在**没有鉴权**的情况下
  // 可达（老宿主版本）。每个请求都喊一遍会把日志刷满，反而埋掉别的问题。
  let warnedNoAuth = false;
  return async function fallbackHandler(req, res) {
    // 鉴权在**最前面**：判据是宿主的 requestRejection（Host/Origin fence +
    // 已认证 live peer；返回 undefined = 放行，401 = 没认证，403 = 主机/来源
    // 不受信）。必须早于 404 与 405 —— 否则未认证的调用方能靠状态码差异
    // 枚举出插件有哪些端点。
    //
    // 为什么降级路径必须自己调：宿主 /api 前缀那条路由虽然也做 admit，但
    // webServer 的 match() 只保留**最长匹配**的前缀（dsh-host-webserver 的
    // match 里 `prefix.length > best.path.length`），本插件的
    // /api/dsh-archive-manager 比 /api 长，请求根本到不了宿主的 handler。
    const connection = connectionOf();
    const canReject = typeof connection?.requestRejection === "function";
    if (!canReject && !warnedNoAuth) {
      warnedNoAuth = true;
      log.warn(`${NAME}: connection.requestRejection is unavailable; ${API_PREFIX}* is served on webServer without the host's peer check`);
    }
    const rejection = canReject ? connection.requestRejection(req) : undefined;
    if (rejection !== undefined) {
      res.writeHead(rejection, { "content-type": "text/plain; charset=utf-8" });
      res.end(rejection === 401 ? "unauthorized" : "forbidden");
      return;
    }

    const pathname = new URL(req.url ?? "/", "http://localhost").pathname;
    const target = routing.get(pathname);
    if (target === undefined) {
      res.writeHead(404, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: false, error: { code: "not-found", message: "unknown endpoint" } }));
      return;
    }
    if (req.method !== "POST") {
      res.writeHead(405, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: false, error: { code: "method-not-allowed", message: "POST only" } }));
      return;
    }
    // 把 Node 请求体读全，构造成标准 Request 交给同一套 handler
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    const request = new Request(`http://localhost${pathname}`, {
      method: "POST",
      headers: { "content-type": req.headers["content-type"] ?? "application/json" },
      body,
    });
    const response = await target.fetch(request);
    const text = await response.text();
    res.writeHead(response.status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
    res.end(text);
  };
}

export const name = NAME;
/** 全部依赖用 ctx.inject 按需获取，不进硬声明——否则缺 webServer 的 profile 里插件整体不加载。 */
export const inject = [];
