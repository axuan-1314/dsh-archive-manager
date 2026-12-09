// 会话清单扫描：把「归档集合」补齐成可展示的条目。
//
// 数据来源三个，彼此独立，任一缺失都能降级：
//   1. storages/workspace.json            归档集合 + workspace 归属（必需）
//   2. sessions/<dir>/<id>/session.v4.jsonl.zstd  文件大小、mtime 与 birthtime（可选，缺则 bytes=0）
//   3. storages/session_projcache/sessions/<id>.json  标题 / cwd / createdAt（可选，缺则回落）
// 刻意不读日志正文（解压整份日志才能拿到截断后的首条用户消息，成本过高）；
// 首条用户消息只在 detail 端点按需解压。createdAt 同理——宁可退到文件
// birthtimeMs（与 header.createdAt 存在小幅偏差），也不为它解压日志。
import { open, readFile, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { PluginError, assertSessionId, sessionsRoot } from "./paths.js";
import { indexSessionWorkspace, readDisplayFields, readWorkspaceState } from "./store.js";
import { readJsonlZstd, readJsonlZstdPrefix, firstUserText } from "./zstd.js";

/** 会话日志文件名（宿主 session-persistence-jsonl 固定）。 */
const LOG_NAME = "session.v4.jsonl.zstd";

/**
 * detail 只读文件前缀的字节数。
 *
 * 依据：首条用户消息通常位于日志前部，读取文件前缀即可在大多数会话中拿到
 * 首条消息，且结果与全量解帧逐字一致，同时显著减少读盘量。
 */
const DETAIL_PREFIX_BYTES = 64 * 1024;

/**
 * 会话 id 白名单。与 paths.js 的 SESSION_ID_RE 同一套字符集：
 * 归档集合来自外部文件，脏 id 进不了路径拼接，也不该混进列表计数。
 */
const SAFE_SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * 并发扫描去重表：同一个 home 的并发扫描共享一次结果，落定即删。
 *
 * 为什么只做「并发去重」而不做 TTL 缓存：面板每次刷新都会并发请求 list 与
 * stats，两者各扫一遍 sessions 目录会造成重复扫描。但它们必须是**读当前
 * 盘面**的 —— 既有测试断言「原地改写日志后再次 list，bytes 必须跟着变」。
 * 做秒级 TTL 会让结果变成「最多几秒前的快照」，与整个插件「按后端真值
 * 刷新、不做乐观更新」的设计相悖。
 *
 * 落定后立刻删表，所以下一次请求永远是新的扫描。
 * @type {Map<string, Promise<Map<string, { dir: string, bytes: number, mtime: number, birthtime: number }>>>}
 */
const inflightScans = new Map();

/**
 * 扫 sessions 目录，建 sessionId → { dir, bytes, mtime, birthtime } 索引。
 *
 * 目录是两层：sessions/<encoded-cwd>/<sessionId>/。用两轮 readdir 而不是
 * 递归 glob——层级固定，也避免递归遍历的额外开销。
 * @param {string} home
 * @returns {Promise<Map<string, { dir: string, bytes: number, mtime: number, birthtime: number }>>}
 */
export async function indexSessionFiles(home) {
  const pending = inflightScans.get(home);
  if (pending !== undefined) return await pending;
  const task = scanSessions(home);
  inflightScans.set(home, task);
  try {
    return await task;
  } finally {
    // 只清自己那一条：极端情况下（同一 home 两次扫描交错）不能删掉后来者的在途条目
    if (inflightScans.get(home) === task) inflightScans.delete(home);
  }
}

/**
 * indexSessionFiles 的实际扫描体。
 * @param {string} home
 * @returns {Promise<Map<string, { dir: string, bytes: number, mtime: number, birthtime: number }>>}
 */
async function scanSessions(home) {
  const root = sessionsRoot(home);
  const index = new Map();
  let projectDirs;
  try {
    projectDirs = await readdir(root, { withFileTypes: true });
  } catch (error) {
    throw new PluginError("no-sessions", `cannot read sessions root: ${String(error?.message ?? error)}`);
  }
  for (const projectDir of projectDirs) {
    if (!projectDir.isDirectory()) continue;
    let sessionDirs;
    try {
      sessionDirs = await readdir(join(root, projectDir.name), { withFileTypes: true });
    } catch {
      // 单个 project 目录读不到（权限/竞态删除）不该让整体失败
      continue;
    }
    for (const sessionDir of sessionDirs) {
      if (!sessionDir.isDirectory()) continue;
      const dir = join(root, projectDir.name, sessionDir.name);
      let info = null;
      try {
        info = await stat(join(dir, LOG_NAME));
      } catch {
        // 没有日志文件（目录残留）仍记录，bytes=0，便于面板显示异常态
      }
      index.set(sessionDir.name, {
        dir,
        bytes: info === null ? 0 : info.size,
        mtime: info === null ? 0 : info.mtimeMs,
        // birthtime 顺手多存一个字段：stat 已经拿到了，多存一份不花额外 IO。
        // 它是不解压日志的前提下唯一可得的会话创建时间（与 header.createdAt
        // 可能略有偏差）。0 表示拿不到（文件系统不记录 birthtime 时为 0），
        // 由调用方回落到 null。
        birthtime: info === null ? 0 : info.birthtimeMs,
      });
    }
  }
  return index;
}

/**
 * 查单个会话的日志位置。
 *
 * 与直接调 indexSessionFiles 的差别有两条：
 *   1. sessions 根本身不存在时返回 undefined 而不是抛 no-sessions。对「这条
 *      会话在哪」的提问，根目录缺失的正确答案是「不在这台机器的盘上」，而不是
 *      「你的 DSH 目录结构坏了」——前者调用方能直接处理，后者会把一个正常的
 *      空 home 报成故障。
 *   2. 只定位一条时**不建全量索引**：全量扫描需要对每个会话日志各 stat 一次，
 *      而定位只需要 readdir 逐层查找目录名，再对命中的那一个 stat，开销小得多。
 *      detail 端点因此不需要承担全量扫描的成本。
 * @param {string} home
 * @param {string} sessionId
 * @param {Map<string, { dir: string, bytes: number, mtime: number, birthtime: number }>} [index]
 *   已扫好的索引。批量路径必须传：否则每条都要重新定位一遍（虽然单次很便宜，
 *   但没有理由不看手上已有的结果）。
 * @returns {Promise<{ dir: string, bytes: number, mtime: number, birthtime: number } | undefined>}
 */
export async function findSessionFile(home, sessionId, index) {
  if (index !== undefined) return index.get(sessionId);
  const root = sessionsRoot(home);
  let projectDirs;
  try {
    projectDirs = await readdir(root, { withFileTypes: true });
  } catch {
    return undefined;
  }
  // 与 indexSessionFiles 完全同一套语义：遍历顺序里**最后出现的那个**目录胜出，
  // 且「目录在、日志不在」也算找到（bytes=0）。不一致的语义会让 detail 说
  // 「查无此会话」而列表说有，或者反过来。
  let found;
  for (const projectDir of projectDirs) {
    if (!projectDir.isDirectory()) continue;
    const dir = join(root, projectDir.name, sessionId);
    try {
      const info = await stat(join(dir, LOG_NAME));
      found = { dir, bytes: info.size, mtime: info.mtimeMs, birthtime: info.birthtimeMs };
      continue;
    } catch {
      // 没有日志文件；下面再确认目录本身在不在
    }
    try {
      const info = await stat(dir);
      if (info.isDirectory()) found = { dir, bytes: 0, mtime: 0, birthtime: 0 };
    } catch {
      // 这个项目目录下确实没有这条会话
    }
  }
  return found;
}

/**
 * indexSessionFiles 的空安全版：sessions 根不存在时给空 Map。
 *
 * 面板要能在「刚装好、一个会话都没有」的 home 上正常显示空列表，
 * 而不是弹一个 no-sessions 错误。结构性故障（根存在但读不了）仍照原样抛。
 * @param {string} home
 * @returns {Promise<Map<string, { dir: string, bytes: number, mtime: number, birthtime: number }>>}
 */
async function indexSessionFilesOrEmpty(home) {
  try {
    return await indexSessionFiles(home);
  } catch (error) {
    if (error instanceof PluginError && error.code === "no-sessions") return new Map();
    throw error;
  }
}

/**
 * 取归档集合里合法的 session id。
 *
 * 抽出来是为了让 listArchived 与 computeStats 用**同一个**过滤条件：
 * stats.archived 与 list.total 必须同源，否则面板上「共 N 条」与统计条
 * 会不一致（脏 id 会被 list 过滤掉、统计却算进去）。
 * @param {string[]} archivedSessionIds
 * @returns {string[]}
 */
export function filterArchivedIds(archivedSessionIds) {
  return Array.isArray(archivedSessionIds)
    ? archivedSessionIds.filter((sessionId) => SAFE_SESSION_ID.test(sessionId))
    : [];
}

/**
 * 构建**全部**归档条目（不加 limit），供 list 与批量软删共用。
 *
 * 为什么批量软删必须复用这个函数而不是自己按 body 里的 id 列表处理：
 * 「全部移入回收站」的目标集合必须与用户在面板上看到的列表**同一套口径**
 * （同一份归档集合、同一个 query 过滤、同一个排序）。前端手里的列表是被
 * limit 截断过的（默认 200），照它删会漏掉超出部分 —— 用户选择「全部」后
 * 仍有大量会话未被处理，且没有任何提示。所以目标集合一律在服务端重算。
 *
 * 标题读取刻意并发（Promise.all）而不是逐条 await：归档集合可能有上百条，
 * 串行读 projcache 会让面板打开变慢一个量级。读的全是小 JSON，并发安全。
 * 同一次读取顺带拿 cwd 与 createdAt —— 三者同在 projcache，分三次读等于
 * 把读盘放大三倍。
 *
 * 返回值里的 `files` 是本次扫描的会话索引，给批量软删复用：它既然已经为了
 * 填 bytes/hasLog 扫过一遍 sessions 目录，下游就不该再逐个 id 重扫。
 * @param {string} home
 * @param {{ query?: string }} [options]
 * @returns {Promise<{
 *   items: object[],
 *   state: Awaited<ReturnType<typeof readWorkspaceState>>,
 *   files: Map<string, { dir: string, bytes: number, mtime: number, birthtime: number }>,
 * }>}
 */
export async function collectArchived(home, options = {}) {
  const query = typeof options.query === "string" ? options.query.trim().toLowerCase() : "";

  const state = await readWorkspaceState(home);
  const bySession = indexSessionWorkspace(state.workspaces);
  const files = await indexSessionFilesOrEmpty(home);
  const pinned = new Set(state.pinnedSessionIds);

  const ids = filterArchivedIds(state.archivedSessionIds);
  const cachedList = await Promise.all(ids.map((sessionId) => readDisplayFields(home, sessionId)));

  const items = [];
  for (let i = 0; i < ids.length; i += 1) {
    const sessionId = ids[i];
    const cached = cachedList[i] ?? { title: null, workingDirectory: null, createdAt: null };
    const file = files.get(sessionId) ?? null;
    const workspace = bySession.get(sessionId) ?? null;

    // cwd 取值链：workspace 归属 → projcache workingDirectory → null。
    // workspace 优先是安全的：workspace 是宿主认可的「这个会话属于哪个工作区」
    // 记录，比缓存更权威。没有归属的孤儿会话（归档条目中的多数）则以
    // projcache 为唯一线索。
    let cwd = null;
    let cwdSource = null;
    if (workspace !== null && typeof workspace.path === "string" && workspace.path.length > 0) {
      cwd = workspace.path;
      cwdSource = "workspace";
    } else if (typeof cached.workingDirectory === "string") {
      cwd = cached.workingDirectory;
      cwdSource = "projcache";
    }

    // createdAt 取值链：projcache identity.createdAt → 日志 birthtimeMs → null。
    // 绝不为它解压日志：那是 scan.js 的性能底线，见文件头。
    const createdAt = cached.createdAt !== null
      ? cached.createdAt
      : (file !== null && file.birthtime > 0 ? Math.round(file.birthtime) : null);

    // 无缓存标题时用 sessionId 占位，但显式标 hasTitle=false，
    // 让面板显示「（无标题）」而不是把 uuid 当成用户命名的标题。
    const item = {
      sessionId,
      title: cached.title ?? sessionId,
      hasTitle: cached.title !== null,
      cwd,
      cwdSource,
      workspaceId: workspace?.id ?? null,
      workspaceTitle: workspace?.title ?? null,
      createdAt,
      updatedAt: file !== null && file.mtime > 0 ? Math.round(file.mtime) : null,
      bytes: file === null ? 0 : file.bytes,
      pinned: pinned.has(sessionId),
      hasLog: file !== null,
    };
    if (query.length > 0) {
      const haystack = `${item.sessionId}\n${item.title}\n${item.cwd ?? ""}\n${item.workspaceTitle ?? ""}`.toLowerCase();
      if (!haystack.includes(query)) continue;
    }
    items.push(item);
  }

  // 排序：有日志的按 mtime 倒序在前，无日志的排后（异常态不该抢占视线）
  items.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));

  return { items, state, files };
}

/**
 * 生成归档条目列表（面板用；带 limit 截断与 total 全量）。
 *
 * @param {string} home
 * @param {{ query?: string, limit?: number }} [options]
 * @returns {Promise<{ items: object[], total: number, scannedAt: number }>}
 */
export async function listArchived(home, options = {}) {
  const limit = Number.isFinite(options.limit) && options.limit > 0 ? Math.min(Math.floor(options.limit), 500) : 200;
  const { items } = await collectArchived(home, options);
  return {
    items: items.slice(0, limit),
    total: items.length,
    scannedAt: Date.now(),
  };
}

/**
 * 读单个会话的详情：首条用户消息 + 事件数。
 *
 * 这是唯一解压日志正文的路径，按需触发。
 *
 * 两级读取：先只读文件前缀（DETAIL_PREFIX_BYTES），拿到首条用户消息就收工；
 * 前缀里没有（首条消息藏得很深，或事件格式变了）才回落到全量读。
 * 相比全量解码，前缀解码耗时显著更低，且首条消息与全量解码的结果逐字一致。
 *
 * 代价是 `eventCount` 的精度分两档：走前缀时我们没见过文件的其余部分，
 * 它只是下界，必须用 `eventCountExact: false` 标出来让界面显示「≥N」。
 * 只有全量读过（文件本身不超过前缀长度，或回落过）才标记为精确。
 * @param {string} home
 * @param {string} sessionId
 * @returns {Promise<{
 *   firstUserMessage: string | null,
 *   eventCount: number | null,
 *   eventCountExact: boolean,
 *   header: Record<string, unknown> | null,
 *   error?: string,
 * }>}
 */
export async function readSessionDetail(home, sessionId) {
  assertSessionId(sessionId);
  const file = await findSessionFile(home, sessionId);
  if (file === undefined) {
    return { firstUserMessage: null, eventCount: null, eventCountExact: false, header: null, error: "session log not found on disk" };
  }
  const path = join(file.dir, LOG_NAME);

  // 小文件不必走前缀：一次读全反而少一次 open/read 的往返，且能给出精确计数
  const size = file.bytes;
  if (size > 0 && size <= DETAIL_PREFIX_BYTES) {
    return await readWhole(path);
  }

  const prefix = await readPrefix(path, DETAIL_PREFIX_BYTES);
  if (prefix !== null) {
    let parsed;
    try {
      parsed = readJsonlZstdPrefix(prefix);
    } catch (error) {
      return decodeError(error);
    }
    const message = firstUserText(parsed.events);
    if (message !== null) {
      // 前缀读到了首条消息就够了。事件数只是「前缀里见过多少」，一律标近似。
      return { firstUserMessage: message, eventCount: parsed.events.length, eventCountExact: false, header: parsed.header };
    }
    // 前缀里没找到首条消息：可能藏得深，也可能真没有 —— 只能全量确认
  }

  return await readWhole(path);
}

/**
 * 读前 n 字节；文件读不了时返回 null（由调用方决定降级提示）。
 * @param {string} path
 * @param {number} n
 * @returns {Promise<Buffer | null>}
 */
async function readPrefix(path, n) {
  let handle;
  try {
    handle = await open(path, "r");
    const buf = Buffer.allocUnsafe(n);
    const { bytesRead } = await handle.read(buf, 0, n, 0);
    return buf.subarray(0, bytesRead);
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

/**
 * 全量读并解析。
 * @param {string} path
 * @returns {Promise<object>}
 */
async function readWhole(path) {
  let buf;
  try {
    buf = await readFile(path);
  } catch (error) {
    return { firstUserMessage: null, eventCount: null, eventCountExact: false, header: null, error: `cannot read log: ${String(error?.message ?? error)}` };
  }
  try {
    const parsed = readJsonlZstd(buf);
    return {
      firstUserMessage: firstUserText(parsed.events),
      eventCount: parsed.events.length,
      eventCountExact: true,
      header: parsed.header,
    };
  } catch (error) {
    return decodeError(error);
  }
}

/**
 * @param {unknown} error
 * @returns {{ firstUserMessage: null, eventCount: null, eventCountExact: false, header: null, error: string }}
 */
function decodeError(error) {
  return { firstUserMessage: null, eventCount: null, eventCountExact: false, header: null, error: `cannot decode log: ${String(error?.message ?? error)}` };
}

/**
 * 统计面：归档数 / 回收站数 / 总会话数。
 * @param {string} home
 * @param {{ trashEntries: object[], trashBytes: number }} trash
 * @returns {Promise<object>}
 */
export async function computeStats(home, trash) {
  const state = await readWorkspaceState(home);
  const files = await indexSessionFilesOrEmpty(home);
  return {
    // 必须走与 listArchived 同一个过滤器：stats 与 list.total 同源，
    // 否则混入脏 id 时面板上「共 N 条」与统计条会给出两个数字
    archived: filterArchivedIds(state.archivedSessionIds).length,
    trashed: trash.trashEntries.length,
    trashBytes: trash.trashBytes,
    totalSessions: files.size,
    workspaces: state.workspaces.length,
  };
}
