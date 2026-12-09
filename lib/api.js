// REST 路由：客户端半与所有测试都以这里的契约为准。
//
// 挂载方式优先用 ctx.connection.fetch.register（走宿主 browser peer 鉴权，
// 与 dsh-context 同款）；connection 不可用时回退到 webServer 前缀路由，
// 由 handler 通过 connection.requestRejection 自行鉴权（边界见 index.js 的注释）。
//
// 契约：一律 POST + JSON body；成功 { ok: true, value }，失败
// { ok: false, error: { code, message } }，全部带 cache-control: no-store
// （这些数据随磁盘状态变，任何缓存都会让面板显示过期结果）。
import { join } from "node:path";
import { PluginError, assertSessionId, exists, isSafeSessionId, trashRoot } from "./paths.js";
import { trashAll } from "./batch.js";
import { collectArchived, computeStats, filterArchivedIds, listArchived, readSessionDetail } from "./scan.js";
import { readWorkspaceState } from "./store.js";
import { emptyTrash, listTrash, moveToTrash, purgeTrashed, restoreFromTrash } from "./trash.js";

/** 路由前缀：与 package name 同名，避免与其他插件的 /api/* 撞车。 */
export const API_PREFIX = "/api/dsh-archive-manager/";

/**
 * 统一响应封装。
 * @param {unknown} value
 * @returns {Response}
 */
function ok(value) {
  return Response.json({ ok: true, value }, { headers: { "cache-control": "no-store" } });
}

/** 允许从 PluginError 透传到客户端的附加字段白名单。 */
const EXTRA_ERROR_FIELDS = ["activity"];

/**
 * 统一错误响应。
 *
 * error 里除 code/message 外，部分错误还要带机器可读的明细给前端
 * （目前只有 session-active 的 activity 清单）。这里用**白名单**转发，
 * 不用 Object.assign 全量展开 —— 全量会把 message/stack/内部路径一起
 * 漏给客户端。要加新字段请往 EXTRA_ERROR_FIELDS 里加。
 * @param {PluginError | Error} error
 * @returns {Response}
 */
function fail(error) {
  const code = error instanceof PluginError ? error.code : "internal";
  const status = statusFor(code);
  const message = error instanceof PluginError
    ? error.message
    : "internal error (details in the host log)";
  const payload = { code, message };
  if (error instanceof PluginError) {
    for (const field of EXTRA_ERROR_FIELDS) {
      if (error[field] !== undefined) payload[field] = error[field];
    }
  }
  return Response.json({ ok: false, error: payload }, {
    status,
    headers: { "cache-control": "no-store" },
  });
}

/**
 * 错误码 → HTTP 状态码。刻意区分 4xx/5xx：4xx 是调用方可以改输入解决的，
 * 5xx 需要看日志。
 * @param {string} code
 * @returns {number}
 */
function statusFor(code) {
  switch (code) {
    case "bad-request":
      return 400;
    case "forbidden-path":
      return 403;
    case "not-found":
      return 404;
    case "trash-exists":
    case "target-exists":
    // 会话正在跑活动：不是输入非法，而是「现在不能删」——4xx 让前端提示
    // 用户去勾「先停止」，而不是当成服务端故障
    case "session-active":
      return 409;
    case "confirm-required":
      return 400;
    default:
      return 500;
  }
}

/**
 * 解析请求 body 为对象；空 body 当 {}。
 * @param {Request} request
 * @returns {Promise<Record<string, unknown>>}
 */
async function readBody(request) {
  let text = "";
  try {
    text = await request.text();
  } catch {
    return {};
  }
  if (text.trim().length === 0) return {};
  try {
    const parsed = JSON.parse(text);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new PluginError("bad-request", "body must be a JSON object");
    }
    return parsed;
  } catch (error) {
    if (error instanceof PluginError) throw error;
    throw new PluginError("bad-request", "body is not valid JSON");
  }
}

/**
 * 构造全部路由。
 * @param {{
 *   home: string,
 *   log: { info: Function, warn: Function, error: Function },
 *   registry: () => unknown,
 *   activity?: { probe: (sessionId: string) => Promise<unknown[]>, stop: (sessionId: string) => Promise<void> } | null,
 * }} deps
 *   activity 为宿主活体探针（index.js 注入），null/undefined 表示当前 profile
 *   拿不到（无 connection 等）——此时 trash 跳过活动检查但会 warn 一次。
 * @returns {Array<{ path: string, methods: string[], requestBody: string, fetch: (request: Request) => Promise<Response> }>}
 */
export function makeRoutes({ home, log, registry, activity = null }) {
  /**
   * 取 workspaceRegistry；不可用时抛可读错误。
   * 只读端点不依赖它（直接读 workspace.json），只有写端点需要。
   * @returns {any}
   */
  const requireRegistry = () => {
    const service = registry();
    if (service === null || typeof service?.archiveSession !== "function" || typeof service?.unarchiveSession !== "function") {
      throw new PluginError("no-registry", "workspaceRegistry is unavailable; archive state cannot be written in this profile");
    }
    return service;
  };

  /** 泛化包裹：把异常转成统一错误响应，并只在 5xx 时记日志。 */
  const route = (path, handler) => ({
    path: `${API_PREFIX}${path}`,
    methods: ["POST"],
    requestBody: "buffered",
    fetch: async (request) => {
      try {
        const body = await readBody(request);
        return await handler(body);
      } catch (error) {
        const code = error instanceof PluginError ? error.code : "internal";
        if (statusFor(code) >= 500) {
          log.error(`dsh-archive-manager: ${path} failed`, error);
        }
        return fail(error);
      }
    },
  });

  return [
    // ---- 归档列表与详情 ----
    route("list", async (body) => {
      const result = await listArchived(home, {
        query: typeof body.query === "string" ? body.query : undefined,
        limit: typeof body.limit === "number" ? body.limit : undefined,
      });
      return ok(result);
    }),

    route("detail", async (body) => {
      const sessionId = assertSessionId(body.sessionId);
      const result = await readSessionDetail(home, sessionId);
      return ok(result);
    }),

    // ---- 恢复（从归档集合摘掉，原位回原 workspace）----
    route("restore", async (body) => {
      const sessionId = assertSessionId(body.sessionId);
      const service = requireRegistry();
      await service.unarchiveSession(sessionId);
      const state = await readWorkspaceState(home);
      log.info(`dsh-archive-manager: unarchived '${sessionId}'`);
      return ok({ sessionId, archivedSessionIds: state.archivedSessionIds });
    }),

    // ---- 清理孤儿记录（索引指向已消失的日志）----
    //
    // 目标集合是两类「记录还在、日志已经没了」的残留记录，由服务端按当前盘面
    // 重算，不接受前端名单（前端列表被 LIST_LIMIT 截断）：
    //   a. 归档孤儿：id 在归档集合里、盘上没有日志目录；
    //   b. 工作区残留槽位：id 在某个 workspace 的 sessionIds 里、不在归档
    //      集合里、盘上也没有日志目录。
    //      典型来源是软删后执行 unarchive，id 被放回工作区槽位而日志已经
    //      搬走，也包括历史上遗留的同类残留。它们平时被宿主 candidateMatches
    //      过滤（盘上没日志 → header 索引里没有），但当次运行中内存索引仍是
    //      旧的，槽位会显示在工作区会话列表里，表现为「已删的会话又回到
    //      工作区」。清槽位使用宿主自己的写路径（entity.detachSession，与宿主
    //      同一套串行化），不绕过它直接改文件。
    //
    // 最前面有一条保护规则：负载还在本插件回收站里的 id 一律跳过
    // （skipped[{reason:"in-trash"}]）。回收站条目还原时要靠「归档集合里的
    // id + workspace 槽位」回到删除前的状态，此刻摘掉索引，还原出来的
    // 会是一个不可见的会话 —— 因此要求用户先还原或永久删除，再清理。
    //
    // 其余约束：
    //   1. requireRegistry() 在操作之前调用；拿不到就整体 500，不修改集合。
    //   2. 只允许清理上面重算出的并集；前端传入有日志的会话时记为 skipped
    //      [{reason:"not-orphan"}]，绝不误删。
    //   3. 必须带 confirm:true，与 trash/all、trash/empty 同一套判据。
    //   4. 逐条独立：unarchive 与 detach 任一步失败只记 failed[]，不影响其余。
    route("orphans/remove", async (body) => {
      if (body.confirm !== true) {
        throw new PluginError("confirm-required", 'orphans/remove requires {"confirm": true}');
      }
      const service = requireRegistry();
      const { items, state, files } = await collectArchived(home);

      // a. 归档孤儿：归档集合里有、盘上没有日志目录
      const archivedSet = new Set(filterArchivedIds(state.archivedSessionIds));
      const orphans = new Set(items.filter((item) => item.hasLog === false).map((item) => item.sessionId));
      // 槽位表：盘上没日志、挂在某个 workspace 的 sessionIds 里的全部 id
      //（**不区分**归档与否 —— 归档会话按宿主契约也保留槽位，摘归档集合的
      // 同一步就该把槽位一起摘掉）。workspace.json 是外部文件，id 一律过
      // 白名单：脏 id 不进路径拼接，也不让整批失败，只 warn 计数。
      const slotsBySession = new Map(); // sessionId → [workspaceId, ...]
      let dirtySlots = 0;
      for (const ws of state.workspaces) {
        for (const sessionId of ws.sessionIds) {
          if (!isSafeSessionId(sessionId)) {
            dirtySlots += 1;
            continue;
          }
          if (files.has(sessionId)) continue;
          const holders = slotsBySession.get(sessionId);
          if (holders === undefined) slotsBySession.set(sessionId, [ws.id]);
          else if (holders.indexOf(ws.id) === -1) holders.push(ws.id);
        }
      }
      if (dirtySlots > 0) {
        log.warn(`dsh-archive-manager: workspace records hold ${dirtySlots} session id(s) failing the whitelist; they are excluded from cleanup targets`);
      }
      // b. 工作区残留槽位：上面槽位表里**不在归档集合**的那部分
      const zombies = new Set([...slotsBySession.keys()].filter((sessionId) => !archivedSet.has(sessionId)));

      let ids;
      if (body.all === true) {
        // 批量入口只发 all:true，目标集合由服务端按当前盘面重算。前端列表被
        // LIST_LIMIT 截过，把可见 id 发回来会静默漏清；这些 id 出自服务端自己的
        // collectArchived 与 workspace 记账，不是外部输入，无需再过 assertSessionId。
        ids = Array.from(new Set([...orphans, ...zombies]));
      } else {
        const raw = Array.isArray(body.sessionIds)
          ? body.sessionIds
          : (typeof body.sessionId === "string" ? [body.sessionId] : null);
        if (raw === null || raw.length === 0) {
          throw new PluginError("bad-request", "sessionIds must be a non-empty array of session ids");
        }
        ids = [];
        for (const entry of raw) {
          const sessionId = assertSessionId(entry);
          if (ids.indexOf(sessionId) === -1) ids.push(sessionId);
        }
      }

      const removed = [];
      const skipped = [];
      const failed = [];
      for (const sessionId of ids) {
        // 服务端自行重新判断「此刻确实是残留记录」，不信任前端判定。
        const isOrphan = orphans.has(sessionId);
        const holders = slotsBySession.get(sessionId) ?? null;
        if (!isOrphan && !zombies.has(sessionId)) {
          skipped.push({ sessionId, reason: "not-orphan" });
          continue;
        }
        // 负载还在回收站：归档态与槽位都必须原样保留（还原路径依赖它们）。
        if (await exists(join(trashRoot(home), sessionId))) {
          skipped.push({ sessionId, reason: "in-trash" });
          continue;
        }
        try {
          if (isOrphan) await service.unarchiveSession(sessionId);
          if (holders !== null) {
            for (const workspaceId of holders) {
              const entity = service.get(workspaceId);
              if (entity === undefined || entity === null || typeof entity.detachSession !== "function") {
                throw new PluginError(
                  "no-workspace",
                  `workspace registry has no usable entity for '${workspaceId}'; its slot for '${sessionId}' cannot be detached`,
                );
              }
              await entity.detachSession(sessionId);
            }
          }
          removed.push(sessionId);
        } catch (error) {
          // 没有搬过文件，一条失败不影响其余：逐条回报即可（与 trash/empty 同一规则）。
          failed.push({
            sessionId,
            code: error instanceof PluginError ? error.code : "internal",
            message: error instanceof PluginError ? error.message : "internal error (details in the host log)",
          });
        }
      }
      if (failed.length > 0) {
        log.error(
          `dsh-archive-manager: orphans/remove could not clean ${failed.map((entry) => entry.sessionId).join(", ")}`,
          new Error(failed[0].message),
        );
      }
      const after = await readWorkspaceState(home);
      log.info(`dsh-archive-manager: removed ${removed.length} orphan records (${skipped.length} skipped, ${failed.length} failed)`);
      return ok({ removed, skipped, failed, archivedSessionIds: after.archivedSessionIds });
    }),

    // ---- 移入回收站（软删）----
    //
    // 顺序（每一步都不可交换）：
    //   1. 校验 id → 2. 读 workspace state（只读，为了 wasArchived/cwd 提示）
    //   3. 活动检查 → 4. 搬文件
    //
    // 搬完之后**不写任何状态**：归档集合原样保留，这是关键语义。
    // 宿主 WorkspaceRegistry 的契约是「归档从不碰 workspace 记账 —— 归档会话
    // 保留 sessionIds 槽位，unarchive 就是让它回到原位」。也就是说：
    //   - 在归档集合里 → 继续留在集合里。归档集合是「从所有分组视图隐藏」的
    //     开关，日志搬进回收站后会话更应继续隐藏。若在这里调用
    //     unarchiveSession，id 会被放回工作区槽位，而当次运行的内存 header
    //     索引仍是旧的、candidateMatches 仍会匹配，已删的会话会重新出现在
    //     工作区会话列表里。归档记录本身留给「清理孤儿记录」收尾：负载永久
    //     删除后它会变成 hasLog=false 的孤儿，一次性连同归档集合与工作区
    //     槽位一起摘掉。
    //   - 不在归档集合里（活动会话被直接软删，仅 API 可达）→ 不做任何写入。
    //     它的 workspace 槽位会留到宿主重启（重启后 header 索引按盘面重建，
    //     没有日志的 id 会被 candidateMatches 过滤掉）。这里记录 warn，
    //     不静默忽略。
    //
    // 为什么本路由不要求 registry：本路由对 registry 零写入，只有恢复与清理
    // 孤儿记录两个真正写集合的端点才需要 registry。若在这里强制要求 registry，
    // 只会让没有 registry 的 profile 连「把日志搬进回收站」都无法完成。
    //
    // 为什么活动检查在搬文件之前：会话正在跑 turn 时删除它的日志，宿主仍在
    // 向该文件写入，搬走会得到不完整的日志；而且用户往往是误操作。
    route("trash", async (body) => {
      const sessionId = assertSessionId(body.sessionId);
      const state = await readWorkspaceState(home);
      const wasArchived = state.archivedSessionIds.includes(sessionId);
      const workspace = state.workspaces.find((ws) => ws.sessionIds.includes(sessionId)) ?? null;

      // 降级：拿不到 activity 探针（无 connection、非 cordis 宿主等）时无法
      // 判断会话是否在运行，只能放行 —— 但必须记录 warn，否则「删掉了正在跑
      // 的会话」将无法事后追查原因。
      if (activity === null || activity === undefined) {
        log.warn(`dsh-archive-manager: activity probe unavailable in this profile; trashing '${sessionId}' without checking whether it is running`);
      } else if (body.stopActivity === true) {
        // 用户显式勾了「先停止」：先请求宿主停，再搬。stop 自己吞异常，
        // 停不掉也继续删（与宿主 archiveSession({stopActivity:true}) 同语义）
        await activity.stop(sessionId);
      } else {
        const entries = await activity.probe(sessionId);
        // 409 而不是 400：输入没错，只是当前状态不允许。错误对象带 activity
        // 明细，前端才能显示「正在运行：turn」。
        //
        // 错误形状在这里本地构造，不 import lib/activity.js 的 activeSessionError：
        // 契约规定 activity 只以 { probe, stop } 两个函数注入，跨文件复用它的
        // 内部辅助函数会让 api.js 依赖一个契约外的导出（activity.js 属于独立
        // 模块，改名就会导致 api.js 被动损坏）。这里只用契约内约定的形状。
        if (Array.isArray(entries) && entries.length > 0) {
          const kinds = entries
            .map((entry) => (entry !== null && typeof entry === "object" ? entry.kind : undefined))
            .filter((kind) => typeof kind === "string" && kind.length > 0);
          const error = new PluginError(
            "session-active",
            `session '${sessionId}' has active work (${kinds.length > 0 ? kinds.join(", ") : "unknown"}); retry with stopActivity:true`,
          );
          error.activity = entries;
          throw error;
        }
      }

      const moved = await moveToTrash(home, sessionId, {
        cwd: workspace?.path ?? null,
        wasArchived,
      });
      if (!wasArchived) {
        // 活动会话被直接软删：workspace 槽位会留到宿主重启（见上方路由注释）。
        // 显式记录 warn，确保此类操作可以事后追查。
        log.warn(`dsh-archive-manager: trashed live (non-archived) session '${sessionId}'; its workspace slot lingers until the host restarts`);
      }
      log.info(`dsh-archive-manager: moved '${sessionId}' to trash (${moved.bytes} bytes); archive set left untouched`);
      return ok({ trashedId: moved.trashedId, bytes: moved.bytes, wasArchived });
    }),

    route("trash/list", async () => {
      const result = await listTrash(home);
      return ok(result);
    }),

    // ---- 全部移入回收站（批量软删）----
    //
    // 三个刻意的约束：
    //   1. 必须带 confirm:true。这条动作一次搬走整个归档集合，比单条危险
    //      一个量级，误操作的代价是几十上百条会话离开原位置。判据与
    //      trash/empty 一致（只认布尔 true，字符串 "true" 不算）。
    //   2. 与单条 trash 同语义：归档集合原样保留，搬完文件不写任何集合 ——
    //      所以本端点同样不需要 registry（理由见 trash 路由注释）。
    //   3. 目标集合由服务端按 collectArchived 重算，不接受前端 id 列表 ——
    //      前端列表被 limit 截断，照它删会静默漏删（理由见 lib/batch.js）。
    //
    // query 可选：带查询词时只处理**当前筛选范围内的**会话，与面板上看到
    // 的列表同一规则。前端在确认文案里要如实写明是「全部」还是「当前筛选」。
    route("trash/all", async (body) => {
      if (body.confirm !== true) {
        throw new PluginError("confirm-required", "trash/all requires {\"confirm\": true}");
      }
      const result = await trashAll(home, {
        query: typeof body.query === "string" ? body.query : undefined,
        stopActivity: body.stopActivity === true,
        activity,
        log,
      });
      // trashedIds 只给内部/日志用：前端从 skipped/failed 的 id 列表就能判断
      // 需要更新哪些行，不需要一份完整成功名单（数量大时纯属冗余）。
      const { trashedIds: _trashedIds, ...visible } = result;
      return ok(visible);
    }),

    // ---- 回收站还原：文件回原位，归档状态回到删除前 ----
    //
    // requireRegistry() 放在 restoreFromTrash 之前：还原同样是搬文件。
    // 先搬完才发现 registry 不可用，就会留下「文件回位了但归档态丢了」的
    // 中间态 —— 用户点一次还原，得到一个出现在列表里但状态不对的会话。
    // 宁可整体拒绝，也不要半个成功。
    route("trash/restore", async (body) => {
      const trashedId = assertSessionId(body.trashedId);
      const service = requireRegistry();
      const restored = await restoreFromTrash(home, trashedId);
      // 还原到「删除前是归档态」的样子：wasArchived 才重新入集合。
      // 这里反过来用条件判断是对的 —— 删除前本来就没归档的会话，还原后
      // 也不该突然出现在归档列表里（archiveSession 不是幂等空操作，它
      // 会把会话真的塞进集合）。
      if (restored.wasArchived) {
        await service.archiveSession(restored.sessionId, { stopActivity: true });
      }
      const state = await readWorkspaceState(home);
      log.info(`dsh-archive-manager: restored '${restored.sessionId}' from trash`);
      return ok({ sessionId: restored.sessionId, archivedSessionIds: state.archivedSessionIds });
    }),

    // ---- 永久删除单条（真正的 rm，只作用于回收站目录）----
    route("trash/purge", async (body) => {
      const trashedId = assertSessionId(body.trashedId);
      const result = await purgeTrashed(home, trashedId);
      log.info(`dsh-archive-manager: purged '${trashedId}' (${result.bytes} bytes)`);
      return ok(result);
    }),

    // ---- 清空回收站：必须带 confirm:true，否则拒绝 ----
    route("trash/empty", async (body) => {
      if (body.confirm !== true) {
        throw new PluginError("confirm-required", "trash/empty requires {\"confirm\": true}");
      }
      const result = await emptyTrash(home);
      log.info(`dsh-archive-manager: emptied trash (${result.deleted} entries, ${result.bytes} bytes, ${result.failed.length} failed)`);
      return ok(result);
    }),

    route("stats", async () => {
      const trash = await listTrash(home);
      const stats = await computeStats(home, { trashEntries: trash.entries, trashBytes: trash.totalBytes });
      return ok(stats);
    }),
  ];
}
