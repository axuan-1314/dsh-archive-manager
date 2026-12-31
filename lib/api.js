// REST 路由：客户端半与所有测试都以这里的契约为准。
//
// 挂载方式优先用 ctx.connection.fetch.register（走宿主 browser peer 鉴权，
// 与 dsh-context 同款）；connection 不可用时回退到 webServer 前缀路由，
// fallback handler 自己调 connection.requestRejection 自鉴权
// （边界见 index.js 的注释）。
//
// 契约：一律 POST + JSON body；成功 { ok: true, value }，失败
// { ok: false, error: { code, message } }，全部带 cache-control: no-store
// （这些数据随磁盘状态变，任何缓存都会让面板显示过期结果）。
import { join } from "node:path";
import { PluginError, assertSessionId, exists, isSafeSessionId, toPublicError, trashRoot } from "./paths.js";
import { trashAll } from "./batch.js";
import { collectArchived, computeStats, filterArchivedIds, findSessionFile, listArchived, readSessionDetail, readTrashDetail } from "./scan.js";
import { readWorkspaceState } from "./store.js";
import { emptyTrash, listTrash, moveToTrash, purgeTrashed, readTrashedEntry, restoreFromTrash } from "./trash.js";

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

/** 允许从错误对象透传到客户端的附加字段白名单。 */
const EXTRA_ERROR_FIELDS = ["activity", "removedSessionIds"];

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
  if (error !== null && typeof error === "object") {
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
    // 归档记录还在但盘上已经没有会话日志：不是服务端故障，是盘面状态不允许
    // 恢复（先走 orphans/remove 清记录）
    case "no-log":
    // 会话正在跑活动：不是输入非法，而是「现在不能删」——4xx 让前端提示
    // 用户去勾「先停止」，而不是当成服务端故障
    case "session-active":
    // 会话仍被宿主加载：不能搬日志，也不能调宿主的 deleteSession；4xx 让前端提示
    // 用户关闭会话或重启 DSH 后重试，回收站条目保持原样。
    case "session-live":
    // 宿主 deleteSession 拒绝（被占用/停止超时/受限子会话等）；回收站条目保留。
    case "host-delete-failed":
      return 409;
    case "confirm-required":
      return 400;
    default:
      return 500;
  }
}

/**
 * 构造 409 session-active 错误：带活动明细，前端据此显示「正在运行：turn」。
 *
 * 错误形状在这里本地构造，不 import lib/activity.js 的辅助函数：契约规定
 * activity 只以 { probe, stop } 两个函数注入，api.js 不依赖契约外的导出。
 * @param {string} sessionId
 * @param {unknown[]} entries 活动明细
 * @returns {PluginError}
 */
function sessionActiveError(sessionId, entries) {
  const kinds = entries
    .map((entry) => (entry !== null && typeof entry === "object" ? entry.kind : undefined))
    .filter((kind) => typeof kind === "string" && kind.length > 0);
  const error = new PluginError(
    "session-active",
    `session '${sessionId}' has active work (${kinds.length > 0 ? kinds.join(", ") : "unknown"}); retry with stopActivity:true`,
  );
  error.activity = entries;
  return error;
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
 *   live?: { liveMembers: (sessionId: string) => Promise<string[]> } | null,
 * }} deps
 *   activity 为宿主活体探针（index.js 注入），null/undefined 表示当前 profile
 *   拿不到（无 connection 等）——此时 trash 跳过活动检查但会 warn 一次。
 *   live 为宿主内存会话探针（index.js 注入，返回 root 及其子孙里仍被宿主加载的
 *   sessionId）；null/undefined 表示拿不到宿主会话服务，跳过 live 检查（降级）。
 *   仅永久删除/清空回收站使用（它们会走宿主 deleteSession）。
 * @returns {Array<{ path: string, methods: string[], requestBody: string, fetch: (request: Request) => Promise<Response> }>}
 */
export function makeRoutes({ home, log, registry, activity = null, live = null }) {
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

  /**
   * 用宿主的写路径把 sessionId 从给定工作区的槽位里摘掉。
   *
   * cleanupDeletedRecord（永久删除/清空之后）与 orphans/remove（清理孤儿）
   * 共用这一份：调用方必须已经确认负载从盘上消失/本来就不在，才允许摘槽位。
   * 任一 workspace 实体不可用即抛 no-workspace；已成功摘掉的槽位追加进
   * `detached`（调用方据此如实回执，部分失败时已摘的仍然算数）。
   * @param {any} service workspaceRegistry
   * @param {string} sessionId
   * @param {string[]} workspaceIds
   * @param {string[]} [detached] 累加已摘掉的 workspaceId
   * @returns {Promise<string[]>}
   */
  const detachSessions = async (service, sessionId, workspaceIds, detached = []) => {
    for (const workspaceId of workspaceIds) {
      const entity = service.get(workspaceId);
      if (entity === undefined || entity === null || typeof entity.detachSession !== "function") {
        throw new PluginError(
          "no-workspace",
          `workspace registry has no usable entity for '${workspaceId}'; its slot for '${sessionId}' cannot be detached`,
        );
      }
      await entity.detachSession(sessionId);
      detached.push(workspaceId);
    }
    return detached;
  };

  /**
   * 永久删除会话负载之后，把宿主索引里指向它的记录一并摘掉：
   * 归档集合（若在）与每个工作区的 sessionIds 槽位（若挂着）。
   *
   * 只能在负载已经真的从盘上删掉之后调用 —— 此时归档记录与槽位已经没有任何
   * 可还原的负载，留着只会变成日志缺失的孤儿 / 鬼影槽位。
   *
   * 与 orphans/remove 的区别：这里不硬性要求 registry（文件删除不能被索引
   * 写入拖住）。registry 缺席或摘除失败时把错误原样回报，记录留成可清理的
   * 孤儿，之后仍可由 orphans/remove 收尾。永不抛错。
   * @param {string} sessionId
   * @returns {Promise<{ archiveRemoved: boolean, slotsDetached: string[], error: { code: string, message: string } | null }>}
   */
  const cleanupDeletedRecord = async (sessionId) => {
    const outcome = { archiveRemoved: false, slotsDetached: [], error: null };
    try {
      const state = await readWorkspaceState(home);
      const archived = state.archivedSessionIds.includes(sessionId);
      const holders = state.workspaces
        .filter((ws) => ws.sessionIds.includes(sessionId))
        .map((ws) => ws.id);
      if (!archived && holders.length === 0) return outcome;
      const service = requireRegistry();
      if (archived) {
        await service.unarchiveSession(sessionId);
        outcome.archiveRemoved = true;
      }
      await detachSessions(service, sessionId, holders, outcome.slotsDetached);
    } catch (error) {
      outcome.error = toPublicError(error);
      log.error(`dsh-archive-manager: could not remove archive references for purged '${sessionId}'`, error);
    }
    return outcome;
  };

  /**
   * 宿主内存里仍加载着的、属于该会话删除树的成员（含 root 与其 parentSession 子孙）。
   *
   * 探针缺失或自身抛错时降级为“未发现活体会话”并记录 warn：删除文件的可用性
   * 不能被探针故障拖住；宿主自己的 deleteSession 仍会在真正写入前做锁检查。
   * @param {string} sessionId
   * @returns {Promise<string[]>}
   */
  const liveMembersOf = async (sessionId) => {
    if (live === null || live === undefined || typeof live.liveMembers !== "function") return [];
    try {
      const members = await live.liveMembers(sessionId);
      return Array.isArray(members) ? members.filter((id) => typeof id === "string" && id.length > 0) : [];
    } catch (error) {
      log.warn(`dsh-archive-manager: live-session probe failed for '${sessionId}'`, error);
      return [];
    }
  };

  /**
   * 仍被宿主加载的会话禁止搬移/删除日志：宿主内存里还持有它，移走文件会让
   * 刷新的会话列表继续把它当活体会话显示，也违背软删「不能删正在用的日志」前提。
   * @param {string} sessionId
   */
  const ensureNotLive = async (sessionId) => {
    const members = await liveMembersOf(sessionId);
    if (members.length === 0) return;
    throw new PluginError(
      "session-live",
      `session '${sessionId}' is still loaded by the host; close it or restart DSH and try again`,
    );
  };

  /**
   * 删负载前记录归档/槽位引用，供宿主 deleteSession 路径构造兼容的 recordCleanup 回执。
   * 读不到状态时不拦着宿主删除（registry 自己会读它）；回执按未引用处理。
   * @param {string} sessionId
   * @returns {Promise<{ archiveRemoved: boolean, slotsDetached: string[] }>}
   */
  const snapshotDeletedRefs = async (sessionId) => {
    try {
      const state = await readWorkspaceState(home);
      return {
        archiveRemoved: state.archivedSessionIds.includes(sessionId),
        slotsDetached: state.workspaces
          .filter((ws) => ws.sessionIds.includes(sessionId))
          .map((ws) => ws.id),
      };
    } catch {
      return { archiveRemoved: false, slotsDetached: [] };
    }
  };

  /**
   * 通过宿主 WorkspaceRegistry.deleteSession 清理一个已不在 sessions/ 下的会话。
   *
   * 宿主会清 header 索引、归档/置顶集合、工作区槽位，并连带删除仍存在的
   * 子会话/旁支日志，然后广播 workspace/session-deleted。旧宿主没有该方法时
   * 返回 unsupported（由调用方走 unarchiveSession + detachSession 回退）；
   * 宿主不认识该会话（重启后 header 索引未含它）返回 unknown（仍需回退清理
   * workspace.json 里可能残留的引用）。其它错误抛 host-delete-failed 且不删负载。
   * @param {string} sessionId
   * @returns {Promise<{ mode: "host", removedSessionIds: string[] } | { mode: "unknown" } | { mode: "unsupported" }>}
   */
  const deleteSessionViaHost = async (sessionId) => {
    const service = registry();
    if (service === null || service === undefined || typeof service.deleteSession !== "function") {
      return { mode: "unsupported" };
    }
    try {
      const deleted = await service.deleteSession(sessionId);
      const removedSessionIds = Array.isArray(deleted)
        ? deleted.filter((id) => typeof id === "string" && isSafeSessionId(id))
        : [];
      if (!removedSessionIds.includes(sessionId)) removedSessionIds.unshift(sessionId);
      return { mode: "host", removedSessionIds };
    } catch (error) {
      if (error?.name === "WorkspaceUnknownSessionError") return { mode: "unknown" };
      log.error(`dsh-archive-manager: host deleteSession failed for '${sessionId}'`, error);
      throw new PluginError(
        "host-delete-failed",
        "the host refused to permanently delete this session (it may still be loaded or running); the trash entry was kept. Subagent or side-branch logs may already have been removed by the host.",
      );
    }
  };

  /**
   * 泛化包裹：把异常转成统一错误响应。
   *
   * 5xx 记日志是基线；4xx 里若错误带 cleanupError（清理本次请求拥有的临时
   * 目录失败，如回收站 target / 还原 staging 的 rm 报 EPERM），说明盘上可能
   * 留下未清理的残留，同样必须记日志 —— 回执 fail() 的白名单不透传
   * cleanupError，不记日志就永远查不到。日志始终传原错对象。
   */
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
        if (statusFor(code) >= 500 || error?.cleanupError !== undefined) {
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

    // 详情：{sessionId} 读归档/盘上会话，{trashedId} 读回收站条目的负载（互相
    // 排斥，同时给出非 null 值一律 400）。显式 null 与 undefined 同义（视为
    // 未提供）：前端可能把「未选中」的字段序列化成 null 发过来。两者响应形状
    // 完全一致：回收站预览与归档详情共用同一套前端渲染；trashedId 只读
    // <home>/archive-manager/trash/ 下的副本，不触碰 sessions/。两者都未提供
    // 时沿用原行为（assertSessionId(undefined) → 400 bad-request）。
    route("detail", async (body) => {
      const hasSessionId = body.sessionId !== undefined && body.sessionId !== null;
      const hasTrashedId = body.trashedId !== undefined && body.trashedId !== null;
      if (hasSessionId && hasTrashedId) {
        throw new PluginError("bad-request", "provide exactly one of sessionId or trashedId");
      }
      if (hasTrashedId) {
        const trashedId = assertSessionId(body.trashedId);
        const result = await readTrashDetail(home, trashedId);
        return ok(result);
      }
      const sessionId = assertSessionId(body.sessionId);
      const result = await readSessionDetail(home, sessionId);
      return ok(result);
    }),

    // ---- 恢复（从归档集合摘掉，原位回原 workspace）----
    //
    // 顺序：校验 id → requireRegistry() → 检查盘上是否真有日志。
    // - requireRegistry 仍在日志检查之前：无 registry 的 profile 沿用既有的
    //   500 no-registry（不因为盘上有没有日志而改变拒绝原因）。
    // - 盘上没有日志文件（目录也不在，或只剩空目录 = hasLog !== true）时拒绝
    //   恢复：unarchiveSession 会把一个没有任何负载的 id 放回工作区槽位，
    //   用户看到一条打不开的会话。这种记录的正确归宿是 orphans/remove（只摘
    //   记录、不碰文件），错误码 no-log → 409。
    route("restore", async (body) => {
      const sessionId = assertSessionId(body.sessionId);
      const service = requireRegistry();
      const located = await findSessionFile(home, sessionId);
      if (located === undefined || located.hasLog !== true) {
        throw new PluginError(
          "no-log",
          `session '${sessionId}' has no session log on disk; clean the record with orphans/remove instead`,
        );
      }
      await service.unarchiveSession(sessionId);
      const state = await readWorkspaceState(home);
      log.info(`dsh-archive-manager: unarchived '${sessionId}'`);
      return ok({ sessionId, archivedSessionIds: state.archivedSessionIds });
    }),

    // ---- 清理孤儿记录（索引指向已消失的日志）----
    //
    // 目标集合是两类「记录还在、日志已经没了」的残项，由服务端按当前盘面
    // 重算，不接受前端名单（前端列表被 LIST_LIMIT 截过）：
    //   a. 归档孤儿：id 在归档集合里、盘上没有日志文件（目录不在，或只剩
    //      空目录——hasLog 严格只看 session.v4.jsonl.zstd 是否存在）；
    //   b. 工作区鬼影槽位：id 在某个 workspace 的 sessionIds 里、不在归档
    //      集合里、盘上也没有日志文件。
    //      这类的典型来源就是软删：0.4.0 之前软删后无条件 unarchive，id 被
    //      放回工作区槽位而日志已经搬走；以及更早版本留下的历史残渣。它们
    //      平时被宿主 candidateMatches 过滤（盘上没日志 → header 索引里没有），
    //      但当次运行里内存索引还是旧的，槽位会真的显示在工作区会话列表里 ——
    //      用户实测「已删的会话又回到工作区」。清槽位用的是宿主自己的写路径
    //      （entity.detachSession，与宿主同一套串行化），不是绕过它改文件。
    //
    // 负载还在本插件回收站里的条目一律跳过（skipped[{reason:"in-trash"}]），
    // 本端点只摘索引，不搬文件、不写回收站、也不永久删除回收站负载：
    //   - 归档集合里有、回收站里有同名负载的记录已被 collectArchived 过滤，
    //     不在归档列表显示，也不会出现在 all:true 的目标集合里；单条直接点名
    //     时同样如实归 skipped in-trash。
    //   - 纯鬼影槽位（不在归档集合、盘上没日志、槽位还挂着、负载在回收站里）
    //     的回收站还原依赖这个槽位回到原位，不能顺手删；用户从回收站还原，
    //     或永久删除即可 —— trash/purge、trash/empty 删掉负载后会自动摘掉
    //     归档记录与工作区槽位，不需要再走本端点。
    //
    // 其余护栏：
    //   1. requireRegistry() 在动手之前；拿不到就整体 500，集合与文件一个字节都不改。
    //   2. 只放行上面重算出的并集；前端把有日志的会话塞进来时记 skipped
    //      [{reason:"not-orphan"}]，绝不误摘。
    //   3. 必须带 confirm:true，与 trash/all、trash/empty 同一套判据。
    //   4. 逐条独立：unarchive 与 detach 任一步失败只记 failed[]，不影响其余。
    route("orphans/remove", async (body) => {
      if (body.confirm !== true) {
        throw new PluginError("confirm-required", 'orphans/remove requires {"confirm": true}');
      }
      const service = requireRegistry();
      const { items, state, files } = await collectArchived(home);

      // a. 归档孤儿：归档集合里有、盘上没有日志文件（hasLog 严格只看日志文件）
      const archivedSet = new Set(filterArchivedIds(state.archivedSessionIds));
      const orphans = new Set(items.filter((item) => item.hasLog === false).map((item) => item.sessionId));
      // 槽位表：盘上没日志文件、挂在某个 workspace 的 sessionIds 里的全部 id
      //（**不区分**归档与否 —— 归档会话按宿主契约也保留槽位，摘归档集合的
      // 同一步就该把槽位一起摘掉）。判据按严格 hasLog：目录在但无日志的槽位
      // 同样是可清理的鬼影槽位（files.has 只表示目录存在，不够）。workspace.json
      // 是外部文件，id 一律过白名单：脏 id 不进路径拼接，也不让整批失败，只
      // warn 计数。
      const slotsBySession = new Map(); // sessionId → [workspaceId, ...]
      let dirtySlots = 0;
      for (const ws of state.workspaces) {
        for (const sessionId of ws.sessionIds) {
          if (!isSafeSessionId(sessionId)) {
            dirtySlots += 1;
            continue;
          }
          if (files.get(sessionId)?.hasLog === true) continue;
          const holders = slotsBySession.get(sessionId);
          if (holders === undefined) slotsBySession.set(sessionId, [ws.id]);
          else if (holders.indexOf(ws.id) === -1) holders.push(ws.id);
        }
      }
      if (dirtySlots > 0) {
        log.warn(`dsh-archive-manager: workspace records hold ${dirtySlots} session id(s) failing the whitelist; they are excluded from cleanup targets`);
      }
      // b. 工作区鬼影槽位：上面槽位表里**不在归档集合**的那部分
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
        // 服务端再次确认「此刻确实是残项」，不信任前端判定。
        const isOrphan = orphans.has(sessionId);
        const holders = slotsBySession.get(sessionId) ?? null;
        if (!isOrphan && !zombies.has(sessionId)) {
          const inTrash = await exists(join(trashRoot(home), sessionId));
          // 归档集合里但已移入回收站的记录：明确归 in-trash，而不是"不是残项"
          skipped.push({
            sessionId,
            reason: archivedSet.has(sessionId) && inTrash ? "in-trash" : "not-orphan",
          });
          continue;
        }
        // 负载还在回收站：归档态与槽位都必须原样保留（还原路径依赖它们）。
        if (await exists(join(trashRoot(home), sessionId))) {
          skipped.push({ sessionId, reason: "in-trash" });
          continue;
        }
        try {
          if (isOrphan) await service.unarchiveSession(sessionId);
          if (holders !== null) await detachSessions(service, sessionId, holders);
          removed.push(sessionId);
        } catch (error) {
          // 没有搬过文件，一条失败不影响其余：逐条回报即可（与 trash/empty 同口径）。
          failed.push({ sessionId, ...toPublicError(error) });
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
    // 顺序（每一步都刻意不可换）：
    //   1. 校验 id → 2. 读 workspace state（只读，为了 wasArchived/cwd 提示）
    //   3. 活动检查 → 4. 搬文件
    //
    // 搬完之后**什么都不写**，这是 0.4.0 定下的关键语义：归档集合原样保留。
    // 宿主 WorkspaceRegistry 的契约是「归档从不碰 workspace 记账 —— 归档会话
    // 保留 sessionIds 槽位，unarchive 就是让它回到原位」。也就是说：
    //   - 在归档集合里 → 继续留在集合里。集合就是「从一切分组面上隐藏」的
    //     开关，日志搬进回收站后会话更该继续藏着。曾在这里调过
    //     unarchiveSession，结果就是 id 被放回工作区槽位、当次运行里内存
    //     header 索引还是旧的、candidateMatches 照样匹配 —— 已删的会话当场
    //     在工作区会话列表里复活（用户实测撞上）。归档记录本身在归档列表里
    //     隐藏（collectArchived 过滤「盘上无日志 + 回收站有同名负载」），
    //     只在回收站 tab 显示；永久删除/清空时由 trash/purge、trash/empty
    //     自动摘掉归档集合与工作区槽位，不再留孤儿记录。
    //   - 不在归档集合里（活体会话被直接软删，仅 API 可达）→ 什么都不做。
    //     它的 workspace 槽位会留到宿主重启（重启后 header 索引按盘面重建，
    //     没日志的 id 会被 candidateMatches 过滤掉）。这里 warn 一声，不假装
    //     看不见。
    //
    // 为什么本路由不再要求 registry：原先的 requireRegistry 硬闸只为保住
    // 「搬完文件后摘归档集合」这一步（摘不掉 = 幽灵态）。那一步删除后，
    // 本路由对 registry 零写入，硬闸保护的失败面已不存在 —— 留着它只会让
    // registry 缺席的 profile 连「把日志搬进回收站」都做不了。恢复/清理孤儿
    // 两个真正写集合的端点仍然各自硬性要求 registry。
    //
    // 为什么活动检查在搬文件之前：会话正在跑 turn 时删它的日志，宿主那边
    // 还在往这个文件写，搬完就是一个半截日志；而且用户往往只是误点。
    route("trash", async (body) => {
      const sessionId = assertSessionId(body.sessionId);
      const state = await readWorkspaceState(home);
      const wasArchived = state.archivedSessionIds.includes(sessionId);
      const workspace = state.workspaces.find((ws) => ws.sessionIds.includes(sessionId)) ?? null;

      // 降级：拿不到 activity 探针（无 connection、非 cordis 宿主等）时无法
      // 判断活体，只能放行 —— 但必须留一条 warn，否则「删掉了正在跑的会话」
      // 会变成一件事后完全查不出原因的事故。
      if (activity === null || activity === undefined) {
        log.warn(`dsh-archive-manager: activity probe unavailable in this profile; trashing '${sessionId}' without checking whether it is running`);
      } else if (body.stopActivity === true) {
        // 用户显式勾了「先停止」：先请求宿主停，再搬。stop 自己吞异常，
        // 停不掉也继续删（与宿主 archiveSession({stopActivity:true}) 同语义）
        await activity.stop(sessionId);
      } else {
        const entries = await activity.probe(sessionId);
        // 409 而不是 400：输入没错，只是当前状态不允许。错误对象带 activity
        // 明细，前端才能显示「正在运行：turn」（构造见 sessionActiveError）。
        if (Array.isArray(entries) && entries.length > 0) {
          throw sessionActiveError(sessionId, entries);
        }
      }

      const moved = await moveToTrash(home, sessionId, {
        // 空串（例如 v3 下环境缺失导致解析不出目录）不能写进 meta.cwd，统一落 null
        cwd: workspace?.path || null,
        wasArchived,
      });
      if (!wasArchived) {
        // 未归档会话被直接软删（仅 API 可达）：workspace 槽位会留到宿主重启
        // （重启后 header 索引按盘面重建，没日志的 id 会被过滤掉）。
        log.warn(`dsh-archive-manager: trashed non-archived session '${sessionId}'; its workspace slot lingers until the host restarts`);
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
    //      一个量级，误点一次的代价是几十上百条会话离开原位置。requireConfirm
    //      与 trash/empty 同一套判据（只认布尔 true，字符串 "true" 不算）。
    //   2. 与单条 trash 同语义：归档集合原样保留，搬完文件不写任何集合 ——
    //      所以本端点同样不需要 registry（理由见 trash 路由注释）。
    //   3. 目标集合由服务端按 collectArchived 重算，不接受前端 id 列表 ——
    //      前端列表被 limit 截过，照它删会静默漏删（理由见 lib/batch.js）。
    //
    // query 可选：带查询词时只处理**当前筛选范围内的**会话，与面板上看到
    // 的列表同一口径。前端在确认文案里要如实写明是「全部」还是「当前筛选」。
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
      // trashedIds 只给内部/日志用：前端从 skipped/failed 的 id 列表就能算出
      // 自己该收起哪一行，不需要一份完整成功名单（336 条时纯属噪音）。
      const { trashedIds: _trashedIds, ...visible } = result;
      return ok(visible);
    }),

    // ---- 回收站还原：文件回原位，归档状态回到删除前 ----
    //
    // requireRegistry() 放在 restoreFromTrash 之前：还原同样是搬文件。
    // registry 整个不可用时先拒绝（500 no-registry），不把文件搬回一个拿不到
    // 服务的位置。restoreFromTrash 自身的失败（not-found / trash-corrupt /
    // forbidden-path / target-exists 等）也保留原错误路径，不在此吞掉。
    //
    // 文件搬回之后才恢复归档态，这一步允许「部分成功」：文件已经回到原位
    // 是既成事实，不能因为 archiveSession 写失败就整单 500 让人误以为文件
    // 还在回收站。失败时记 log.error，回执带
    // { sessionId, archivedSessionIds, wasArchived: true, archiveError: { code, message } }，
    // 前端据此提示「文件已回原位置，归档态未恢复」；成功或无需归档时
    // archiveError 为 null。
    route("trash/restore", async (body) => {
      const trashedId = assertSessionId(body.trashedId);
      const service = requireRegistry();
      const restored = await restoreFromTrash(home, trashedId);
      // 还原到「删除前是归档态」的样子：wasArchived 才重新入集合。
      // 这里反过来用条件判断是对的 —— 删除前本来就没归档的会话，还原后
      // 也不该突然出现在归档列表里（archiveSession 不是幂等空操作，它
      // 会把会话真的塞进集合）。
      let archiveError = null;
      if (restored.wasArchived) {
        try {
          await service.archiveSession(restored.sessionId, { stopActivity: true });
        } catch (error) {
          archiveError = toPublicError(error);
          log.error(`dsh-archive-manager: restored '${restored.sessionId}' from trash but could not re-archive it`, error);
        }
      }
      const state = await readWorkspaceState(home);
      log.info(`dsh-archive-manager: restored '${restored.sessionId}' from trash (archive error: ${archiveError === null ? "none" : archiveError.code})`);
      return ok({
        sessionId: restored.sessionId,
        archivedSessionIds: state.archivedSessionIds,
        wasArchived: restored.wasArchived,
        archiveError,
      });
    }),

    // ---- 永久删除单条（真正的 rm，只作用于回收站目录）----
    //
    // 顺序：先确认条目存在 → live 检查 → 宿主 deleteSession（清除 header 索引、
    // 归档/置顶、工作区槽位并广播删除事件；失败或仍被宿主加载时保留回收站条目，
    // 不删负载）→ 再删回收站负载。旧宿主没有 deleteSession 时回退到原有的
    // 「删负载 + cleanupDeletedRecord」。返回值保留 recordCleanup 并增量增加
    // removedSessionIds，供前端同步宿主会话列表。
    route("trash/purge", async (body) => {
      const trashedId = assertSessionId(body.trashedId);
      const entry = await readTrashedEntry(home, trashedId);
      await ensureNotLive(entry.sessionId);
      const beforeRefs = await snapshotDeletedRefs(entry.sessionId);
      const hostOutcome = await deleteSessionViaHost(entry.sessionId);
      let result;
      try {
        result = await purgeTrashed(home, trashedId);
      } catch (error) {
        // 宿主索引已清理但回收站负载删除失败：回收站条目保留，错误回执里带上
        // 已被宿主删除的会话 ID，前端据此移除旧摘要/刷新会话列表，避免这次
        // 失败反而把会话重新带回侧栏「未分组」。
        if (hostOutcome.mode === "host" && error !== null && typeof error === "object") {
          error.removedSessionIds = hostOutcome.removedSessionIds;
        }
        throw error;
      }
      const recordCleanup = hostOutcome.mode === "host"
        ? { ...beforeRefs, error: null }
        : await cleanupDeletedRecord(entry.sessionId);
      const removedSessionIds = hostOutcome.mode === "host" ? hostOutcome.removedSessionIds : [entry.sessionId];
      log.info(
        `dsh-archive-manager: purged '${trashedId}' (${result.bytes} bytes, host cleanup ${hostOutcome.mode}, ` +
        `record cleanup ${recordCleanup.error === null ? "ok" : recordCleanup.error.code})`,
      );
      return ok({ ...result, recordCleanup, removedSessionIds });
    }),

    // ---- 清空回收站：必须带 confirm:true，否则拒绝 ----
    //
    // 每条先走 beforePurge（live 检查 + 宿主 deleteSession，失败则该条保留在回收站），
    // purge 成功后再按宿主结果或回退清理处理记录；摘不掉的归 recordCleanupFailed
    // 如实回报（负载已删，记录留成可清理的孤儿）。单条删除失败由 emptyTrash 归
    // result.failed[]，形状 { trashedId, code, message }（内部已经 toPublicError
    // 映射，fs 细节不外泄）；原始异常由 emptyTrash 通过 log.error 写进宿主日志，
    // 回执里那句 "details in the host log" 才有出处。
    route("trash/empty", async (body) => {
      if (body.confirm !== true) {
        throw new PluginError("confirm-required", "trash/empty requires {\"confirm\": true}");
      }
      const recordCleanups = [];
      const removedSessionIds = [];
      /** @type {{ sessionId: string, beforeRefs: { archiveRemoved: boolean, slotsDetached: string[] }, hostOutcome: any } | null} */
      let pending = null;
      const result = await emptyTrash(home, {
        log,
        beforePurge: async (entry) => {
          pending = null;
          const sessionId = isSafeSessionId(entry.sessionId) ? entry.sessionId : entry.trashedId;
          await ensureNotLive(sessionId);
          const beforeRefs = await snapshotDeletedRefs(sessionId);
          const hostOutcome = await deleteSessionViaHost(sessionId);
          pending = { sessionId, beforeRefs, hostOutcome };
          // 宿主已删索引但随后 purgeTrashed 可能失败：先把已删 id 记进响应，
          // 失败条目保留在回收站也不影响前端同步会话列表。
          if (hostOutcome.mode === "host") {
            for (const id of hostOutcome.removedSessionIds) {
              if (!removedSessionIds.includes(id)) removedSessionIds.push(id);
            }
          }
        },
        onPurged: async (entry) => {
          const current = pending;
          pending = null;
          if (current === null) return;
          if (current.hostOutcome.mode === "host") {
            recordCleanups.push({ trashedId: entry.trashedId, ...current.beforeRefs, error: null });
            for (const id of current.hostOutcome.removedSessionIds) {
              if (!removedSessionIds.includes(id)) removedSessionIds.push(id);
            }
            return;
          }
          const cleanup = await cleanupDeletedRecord(current.sessionId);
          recordCleanups.push({ trashedId: entry.trashedId, ...cleanup });
          if (!removedSessionIds.includes(current.sessionId)) removedSessionIds.push(current.sessionId);
        },
      });
      const recordCleanupFailed = recordCleanups
        .filter((entry) => entry.error !== null)
        .map((entry) => ({ trashedId: entry.trashedId, ...entry.error }));
      log.info(
        `dsh-archive-manager: emptied trash (${result.deleted} entries, ${result.bytes} bytes, ${result.failed.length} failed, ` +
        `${recordCleanupFailed.length} record cleanup failed)`,
      );
      return ok({ ...result, recordCleanups, recordCleanupFailed, removedSessionIds });
    }),

    route("stats", async () => {
      const trash = await listTrash(home);
      const stats = await computeStats(home, { trashEntries: trash.entries, trashBytes: trash.totalBytes });
      return ok(stats);
    }),
  ];
}
