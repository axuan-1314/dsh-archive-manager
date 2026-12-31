// 会话清单扫描：把「归档集合」补齐成可展示的条目。
//
// 数据来源三个，彼此独立，任一缺失都能降级：
//   1. storages/workspace.json            归档集合 + workspace 归属（必需）
//   2. sessions/<dir>/<id>/session.v4.jsonl.zstd  文件大小、mtime 与 birthtime（可选，缺则 bytes=0）
//   3. storages/session_projcache/sessions/<id>.json  标题 / cwd / createdAt（可选，缺则回落）
// 刻意不读日志正文（解压 100+MB 才拿到 400 字首条消息，不划算）；
// 首条用户消息只在 detail 端点按需解压。createdAt 同理——宁可退到文件
// birthtimeMs（实测与 header.createdAt 差 60~100ms），也不为它解压日志。
import { open, readFile, readdir, realpath, stat } from "node:fs/promises";
import { join } from "node:path";
import { PluginError, assertInsideTrash, assertSessionId, isInside, isSafeSessionId, realish, sessionsRoot, trashRoot } from "./paths.js";
import { indexSessionWorkspace, readDisplayFields, readWorkspaceState } from "./store.js";
import { readJsonlZstd, readJsonlZstdPrefix, firstUserText } from "./zstd.js";

/** 会话日志文件名（宿主 session-persistence-jsonl 固定）。 */
const LOG_NAME = "session.v4.jsonl.zstd";

/**
 * 会话索引项。hasLog 严格只表示日志文件 `SESSION.v4.jsonl.zstd` 在盘上存在；
 * 目录存在但日志缺失时 hasLog=false 且 bytes/mtime/birthtime 全为 0（目录仍
 * 入索引，便于区分「只有空目录」与「目录和日志都不在」——后者不在索引里）。
 * @typedef {{ dir: string, hasLog: boolean, bytes: number, mtime: number, birthtime: number }} SessionFileEntry
 */

/**
 * 跨盘还原的 staging 临时目录名后缀：`<sessionId>.restoring-<uuid>`
 * （restoreFromTrash 在 sessions 下 cp 目标失败/未发布时的残留）。合法
 * sessionId 白名单不含 "."，所以按后缀识别并跳过，不会误伤真实会话目录。
 */
const RESTORING_DIR_RE = /\.restoring-[0-9a-f-]{36}$/i;

/**
 * detail 只读文件前缀的字节数。
 *
 * 依据实测（298 个真实日志）：读前 64KB 后 99%（294/298）的会话能拿到首条
 * 用户消息；抽样 40 个大文件与全量解帧对照，首条消息逐字一致。整轮读放大
 * 17.8MB / 194MB = 9%。
 */
const DETAIL_PREFIX_BYTES = 64 * 1024;

/**
 * 并发扫描去重表：同一个 home 的并发扫描共享一次结果，落定即删。
 *
 * 为什么只做「并发去重」而不做 TTL 缓存：面板的每次刷新都并发打 list 与
 * stats，两者各扫一遍 sessions 目录（实测各约 21ms）纯属重复劳动。但它们
 * 必须是**读当前盘面**的 —— 有一条既有测试就断言「原地改写日志后再次 list，
 * bytes 必须跟着变」。做秒级 TTL 会让这条真值保证变成「最多 2 秒前的真值」，
 * 与整个插件「按后端真值刷新、不做乐观更新」的立场相悖。
 *
 * 落定后立刻删表，所以下一次请求永远是新的扫描。
 * @type {Map<string, Promise<Map<string, SessionFileEntry>>>}
 */
const inflightScans = new Map();

/**
 * 扫 sessions 目录，建 sessionId → { dir, hasLog, bytes, mtime, birthtime } 索引。
 *
 * 目录是两层：sessions/<encoded-cwd>/<sessionId>/。用两轮 readdir 而不是
 * 递归 glob——层级固定且深递归在 334 目录时更慢。
 *
 * hasLog 只看日志文件本身：stat(LOG_NAME) 成功即 true 并带 size/mtime/
 * birthtime；失败（目录在、日志不在）为 false 且三个数值全 0，目录仍入索引。
 * @param {string} home
 * @returns {Promise<Map<string, SessionFileEntry>>}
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
 * @returns {Promise<Map<string, SessionFileEntry>>}
 */
async function scanSessions(home) {
  const root = sessionsRoot(home);
  const index = new Map();
  let projectDirs;
  try {
    projectDirs = await readdir(root, { withFileTypes: true });
  } catch (error) {
    // 公开文案不带 sessions 根路径与原始 fs message；原始错误挂 cause 供日志
    throw new PluginError("no-sessions", "cannot read sessions directory; details in the host log", { cause: error });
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
      // 还原临时目录（<sessionId>.restoring-<uuid>）不是会话：跳过，避免
      // 失败残留被当成一条独立会话计入 totalSessions / 归档列表。
      if (RESTORING_DIR_RE.test(sessionDir.name)) continue;
      const dir = join(root, projectDir.name, sessionDir.name);
      let info = null;
      try {
        info = await stat(join(dir, LOG_NAME));
      } catch {
        // 没有日志文件（目录残留）仍记录：hasLog=false、bytes=0，便于面板区分
        // 「空目录残留」与「目录和日志都不在」（后者根本不在索引里）。
      }
      index.set(sessionDir.name, {
        dir,
        hasLog: info !== null,
        bytes: info === null ? 0 : info.size,
        mtime: info === null ? 0 : info.mtimeMs,
        // birthtime 顺手多存一个字段：stat 已经拿到了，多存一份不花额外 IO。
        // 它是不解压日志的前提下唯一可靠的会话创建时间（NTFS 上实测与
        // header.createdAt 相差 60~100ms）。0 表示拿不到（非 Windows /
        // 文件系统不记 birthtime 时会是 0），由调用方回落到 null。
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
 *   2. 只定位一条时**不建全量索引**：全量扫描要给 298 个日志各 stat 一次
 *      （实测 23ms），而定位只需要 readdir 逐层找目录名 + 对命中的那一个 stat
 *      （实测约 1ms）。detail 端点因此快了 20 倍。
 * @param {string} home
 * @param {string} sessionId
 * @param {Map<string, SessionFileEntry>} [index]
 *   已扫好的索引。批量路径必须传：否则每条都要重新定位一遍（虽然单次很便宜，
 *   但没有理由不看手上已有的结果）。
 * @returns {Promise<SessionFileEntry | undefined>}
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
  // 且「目录在、日志不在」也算找到（hasLog=false, bytes=0）。不一致的语义会让
  // detail 说「查无此会话」而列表说有，或者反过来。
  let found;
  for (const projectDir of projectDirs) {
    if (!projectDir.isDirectory()) continue;
    const dir = join(root, projectDir.name, sessionId);
    try {
      const info = await stat(join(dir, LOG_NAME));
      found = { dir, hasLog: true, bytes: info.size, mtime: info.mtimeMs, birthtime: info.birthtimeMs };
      continue;
    } catch {
      // 没有日志文件；下面再确认目录本身在不在
    }
    try {
      const info = await stat(dir);
      if (info.isDirectory()) found = { dir, hasLog: false, bytes: 0, mtime: 0, birthtime: 0 };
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
 * @returns {Promise<Map<string, SessionFileEntry>>}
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
 * 扫回收站目录，返回现存的 trashedId 集合。
 *
 * 只 readdir 名字，不读每条 meta.json：list 每次都要跑，234 条各读一份
 * meta 会把一次列表读取放大成几百次小文件 IO。条目内容仍由 trash/list 提供。
 * @param {string} home
 * @returns {Promise<Set<string>>}
 */
async function indexTrashIds(home) {
  try {
    const entries = await readdir(trashRoot(home), { withFileTypes: true });
    return new Set(entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name));
  } catch {
    return new Set();
  }
}

/**
 * 取归档集合里合法的 session id。
 *
 * 抽出来是为了让 listArchived 与 computeStats 用**同一个**过滤条件：
 * stats.archived 与 list.total 必须同源，否则面板上「共 N 条」与统计条
 * 会各说一套（脏 id 会被 list 过滤掉、统计却算进去）。
 * @param {string[]} archivedSessionIds
 * @returns {string[]}
 */
export function filterArchivedIds(archivedSessionIds) {
  return Array.isArray(archivedSessionIds)
    ? archivedSessionIds.filter((sessionId) => isSafeSessionId(sessionId))
    : [];
}

/**
 * 构建**全部**归档条目（不加 limit），供 list 与批量软删共用。
 *
 * 为什么批量软删必须复用这个函数而不是自己按 body 里的 id 列表办事：
 * 「全部移入回收站」的目标集合必须与用户在面板上看到的列表**同一套口径**
 * （同一份归档集合、同一个 query 过滤、同一个排序）。前端手里的列表是被
 * limit 截过的（默认 200），照它删会漏掉第 201 条以后的会话 —— 用户点了
 * 「全部」却还剩一堆，且没有任何提示。所以目标集合一律在服务端重算。
 *
 * 标题读取刻意并发（Promise.all）而不是逐条 await：归档集合可能有上百条，
 * 串行读 projcache 会让面板打开变慢一个量级。读的全是小 JSON，并发安全。
 * 同一次读取顺带拿 cwd 与 createdAt —— 三者同在 projcache，分三次读等于
 * 把读盘放大三倍。
 *
 * 返回值里的 `files` 是本次扫描的会话索引（`SessionFileEntry`，含 hasLog），
 * 给批量软删与 orphans/remove 复用：它既然已经为了填 bytes/hasLog 扫过一遍
 * sessions 目录，下游就不该再逐个 id 重扫。
 *
 * 条目的 `hasLog` / `hasDir` 严格拆分：
 *   - hasLog：只看日志文件 session.v4.jsonl.zstd 是否存在；false 时 bytes=0、
 *     updatedAt=null（即使会话目录还在盘上）。
 *   - hasDir：会话目录是否存在（目录在、日志不在时 hasDir=true 而 hasLog=false）。
 * 两者都 false 的会话不在索引里（file===null）。
 * @param {string} home
 * @param {{ query?: string }} [options]
 * @returns {Promise<{
 *   items: object[],
 *   state: Awaited<ReturnType<typeof readWorkspaceState>>,
 *   files: Map<string, SessionFileEntry>,
 * }>}
 */
export async function collectArchived(home, options = {}) {
  const query = typeof options.query === "string" ? options.query.trim().toLowerCase() : "";

  const state = await readWorkspaceState(home);
  const bySession = indexSessionWorkspace(state.workspaces);
  const [files, trashIds] = await Promise.all([indexSessionFilesOrEmpty(home), indexTrashIds(home)]);
  const pinned = new Set(state.pinnedSessionIds);

  const ids = filterArchivedIds(state.archivedSessionIds);
  const cachedList = await Promise.all(ids.map((sessionId) => readDisplayFields(home, sessionId)));

  const items = [];
  for (let i = 0; i < ids.length; i += 1) {
    const sessionId = ids[i];
    const cached = cachedList[i] ?? { title: null, workingDirectory: null, createdAt: null };
    const file = files.get(sessionId) ?? null;
    const hasDir = file !== null;
    // hasLog 严格只看日志文件本身：目录在但日志缺失时 hasLog=false（bytes=0）。
    const hasLog = file !== null && file.hasLog === true;
    const inTrash = trashIds.has(sessionId);
    // 已移入回收站的归档会话（盘上没有会话目录、回收站里有同名负载）：归档区
    // 不显示，避免和回收站 tab 各列一份重复记录。归档集合与工作区槽位原样
    // 保留（软删不碰 registry，还原时 archiveSession 幂等），回收站永久删除/
    // 清空会由 trash/purge·empty 自动摘掉当归档记录与槽位。
    if (file === null && inTrash) continue;
    const workspace = bySession.get(sessionId) ?? null;

    // cwd 取值链：workspace 归属 → projcache workingDirectory → null。
    // workspace 优先是安全的：实测 15 条有归属的条目上两源 15/15 完全一致，
    // 而 workspace 是宿主认的「这个会话属于哪个工作区」，比缓存更权威。
    // 孤儿会话（归档里多数）没有归属，这时 projcache 是唯一线索。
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
      : (hasLog && file.birthtime > 0 ? Math.round(file.birthtime) : null);

    // 无缓存标题时用 sessionId 占位，但显式标 hasTitle=false，
    // 让面板能画成「（无标题）」而不是把 uuid 当成用户起的名字。
    const item = {
      sessionId,
      title: cached.title ?? sessionId,
      hasTitle: cached.title !== null,
      cwd,
      cwdSource,
      workspaceId: workspace?.id ?? null,
      workspaceTitle: workspace?.title ?? null,
      createdAt,
      updatedAt: hasLog && file.mtime > 0 ? Math.round(file.mtime) : null,
      bytes: hasLog ? file.bytes : 0,
      pinned: pinned.has(sessionId),
      hasLog,
      hasDir,
      // 仅作状态标记：归档区可见条目正常都是 false（负载在回收站的条目已在上方
      // 过滤）；保留字段供调用方/诊断区分异常重复（日志与回收站同名并存）。
      inTrash,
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
 * 实测最大的 3.86MB 日志：全量解码 315ms，前缀解码约 1ms，且首条消息
 * 与全量的结果逐字一致。
 *
 * 代价是 `eventCount` 的精度分两档：走前缀时我们没见过文件的其余部分，
 * 它只是下界，必须用 `eventCountExact: false` 标出来让界面显示「≥N」。
 * 只有全量读过（文件本身不超过前缀长度，或回落过）才敢说精确。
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
  // 严格按 hasLog 判断：只有空目录、没有日志文件时不尝试读盘，直接给软错误
  if (file === undefined || file.hasLog !== true) {
    return logNotFoundDetail();
  }
  return await readDetailFile(join(file.dir, LOG_NAME), file.bytes);
}

/**
 * 读回收站条目的会话详情（只读回收站内的负载，绝不触碰 sessions/ 下的真实日志）。
 *
 * 路径：<home>/archive-manager/trash/<trashedId>/session/session.v4.jsonl.zstd。
 * 条目不存在、session payload 缺失、日志文件不在 —— 一律返回与会话缺日志相同
 * 的软错误 not found（不抛 500，也不区分「没这个条目」与「条目缺 payload」：
 * 前端预览面板只需要「预览不可用」这一种形态）。
 *
 * 安全：trashedId 先过 assertSessionId（不含路径分隔符/..）；条目路径经
 * assertInsideTrash 的 realish 守卫确认落在回收站内；日志文件再取 realpath
 * 确认其真实位置也仍在回收站内（session/ 或日志本身若是指向盘外的 junction/
 * symlink 会按 forbidden-path 拒绝，绝不顺着链接读出盘外文件）。
 * @param {string} home
 * @param {string} trashedId
 * @returns {Promise<{
 *   firstUserMessage: string | null,
 *   eventCount: number | null,
 *   eventCountExact: boolean,
 *   header: Record<string, unknown> | null,
 *   error?: string,
 * }>}
 */
export async function readTrashDetail(home, trashedId) {
  assertSessionId(trashedId);
  const entryDir = await assertInsideTrash(home, join(trashRoot(home), trashedId));
  let logPath;
  try {
    // realpath 成功即日志真实存在；失败 = 条目/session payload/日志缺失 → 软错误
    logPath = await realpath(join(entryDir, "session", LOG_NAME));
  } catch {
    return logNotFoundDetail();
  }
  const realTrashRoot = await realish(trashRoot(home));
  if (!isInside(realTrashRoot, logPath)) {
    throw new PluginError("forbidden-path", "trash entry payload escapes the plugin trash directory; refusing to read it");
  }
  let info;
  try {
    info = await stat(logPath);
  } catch {
    return logNotFoundDetail();
  }
  return await readDetailFile(logPath, info.size);
}

/**
 * 详情软错误：盘上没有可读的会话日志（会话缺日志 / 回收站条目或 payload 缺失）。
 * readSessionDetail 与 readTrashDetail 共用同一形状与文案。
 * @returns {{ firstUserMessage: null, eventCount: null, eventCountExact: false, header: null, error: string }}
 */
function logNotFoundDetail() {
  return { firstUserMessage: null, eventCount: null, eventCountExact: false, header: null, error: "session log not found on disk" };
}

/**
 * 按路径读日志详情：小文件一次读全给精确计数；大文件先读前缀，前缀里拿到
 * 首条用户消息就收工（事件数标近似），否则回落全量。readSessionDetail 与
 * readTrashDetail 共用这一份读取逻辑，避免两条路径的降级/脱敏行为漂移。
 * 调用方必须已确认日志文件存在并传入其字节数（stat.size）。
 * @param {string} path 日志文件绝对路径
 * @param {number} size 日志文件字节数
 * @returns {Promise<object>}
 */
async function readDetailFile(path, size) {
  // 小文件不必走前缀：一次读全反而少一次 open/read 的往返，且能给出精确计数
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
 * 读前 n 字节；文件读不了时返回 null（由调用方决定降级话术）。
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
    // 公开软错误只带稳定 errno code（如 EACCES/EPERM/EISDIR），不原样透传
    // fs 的 message（它带日志文件的绝对路径）。
    const code = typeof error?.code === "string" && /^[A-Z0-9_]+$/.test(error.code) ? error.code : null;
    return {
      firstUserMessage: null,
      eventCount: null,
      eventCountExact: false,
      header: null,
      error: code === null ? "cannot read session log" : `cannot read session log (${code})`,
    };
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
 * 解压/解析失败 → 公开软错误。zstd.js 自造的错误（无帧 / 帧损坏）不含路径，
 * 可保留简短原因；若原因里出现路径分隔符（未来底层错误夹带盘上位置），
 * 统一回落到固定文案，绝不把内部路径透给客户端。
 * @param {unknown} error
 * @returns {{ firstUserMessage: null, eventCount: null, eventCountExact: false, header: null, error: string }}
 */
function decodeError(error) {
  const raw = String(error?.message ?? error);
  const reason = raw.length === 0 || /[\\/]/.test(raw) ? "corrupt or unsupported zstd data" : raw;
  return { firstUserMessage: null, eventCount: null, eventCountExact: false, header: null, error: `cannot decode session log: ${reason}` };
}

/**
 * 统计面：归档数 / 回收站数 / 总会话数。
 * @param {string} home
 * @param {{ trashEntries: object[], trashBytes: number }} trash
 * @returns {Promise<object>}
 */
export async function computeStats(home, trash) {
  const state = await readWorkspaceState(home);
  const [files, trashIds] = await Promise.all([indexSessionFilesOrEmpty(home), indexTrashIds(home)]);
  // 必须走与 collectArchived 完全相同的过滤条件：统计条与 list.total 同源，
  // 既过滤脏 id，也排除已移入回收站（盘上无会话目录 + 回收站有同名负载）的
  // 条目。files.has 表示「会话目录在盘上」（含只有空目录、无日志的条目），
  // 与 collectArchived 的「file !== null」可见性判据逐字一致。
  const archived = filterArchivedIds(state.archivedSessionIds)
    .filter((sessionId) => files.has(sessionId) || !trashIds.has(sessionId))
    .length;
  return {
    archived,
    trashed: trash.trashEntries.length,
    trashBytes: trash.trashBytes,
    // 按会话目录计数：含只有目录、日志缺失的条目（hasLog=false 也在索引里）
    totalSessions: files.size,
    workspaces: state.workspaces.length,
  };
}
