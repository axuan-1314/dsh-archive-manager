// 归档集合与 workspace 表的读写。
//
// 为什么不直接改 workspace.json 文件：宿主 WorkspaceRegistry 用
// enqueueOperation 串行化 + pendingMutation 崩溃恢复标记（见
// @deepseek-ai/dsh-workspace lib/index.js），绕过它写盘会与宿主的
// 崩溃恢复逻辑冲突，可能留下无法回收的 pending 标记。所以：
//   - 优先走 ctx.workspaceRegistry（archiveSession / unarchiveSession）
//   - registry 不可用时降级为只读（列表照样能出，恢复/删除动作报错）
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { PluginError } from "./paths.js";

/** workspace.json 的相对位置（DSH_HOME 下）。 */
const WORKSPACE_STATE = join("storages", "workspace.json");

/** projcache 目录（相对 DSH_HOME）：一条会话一个 JSON，形如 <sessionId>.json。 */
const PROJCACHE_DIR = join("storages", "session_projcache", "sessions");

/**
 * projcache 展示字段缓存（进程内，不落盘）。
 *
 * 为什么需要：list 对每条归档会话都要读对应的 projcache 文件，这些 JSON
 * 往往远大于实际需要的三个字段（title / workingDirectory / createdAt），
 * 解析成本几乎全部花在 JSON.parse 上。缓存解析结果可避免同一文件被反复解析。
 *
 * 为什么不落盘：只读冒烟脚本把「<DSH_HOME>/archive-manager/ 零写入」
 * 当作安全约束；为了首屏速度去削弱它不值得。冷启动时每个进程只需
 * 解析一遍。
 *
 * key 用绝对路径而不是 sessionId：单元测试会在同一进程里创建多个临时 home，
 * 只用 id 会相互混淆。
 * @type {Map<string, { size: number, mtimeMs: number, ctimeMs: number, fields: { title: string | null, workingDirectory: string | null, createdAt: number | null } }>}
 */
const displayCache = new Map();

/** 缓存条目上限：真实归档量级是几十到几百，2000 足够，超了按插入序淘汰。 */
const DISPLAY_CACHE_MAX = 2000;

/** title.val 前面可能带有宿主注入的 system-reminder 块。 */
const REMINDER_PREFIX = /^\s*<system-reminder>[\s\S]*?<\/system-reminder>\s*/;

/**
 * 只读解析 workspace.json 的状态快照。
 *
 * 这是「观测面」而不是「写入面」：只读文件拿归档集合与 workspace 归属，
 * 供列表展示。真实写入一律走 registry，避免与宿主串行化冲突。
 * @param {string} home
 * @returns {Promise<{ archivedSessionIds: string[], pinnedSessionIds: string[], workspaces: Array<Record<string, unknown>>, defaultWorkspaceId: string | null }>}
 */
export async function readWorkspaceState(home) {
  const path = join(home, WORKSPACE_STATE);
  let raw;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    throw new PluginError("no-state", `cannot read workspace state at ${path}: ${String(error?.message ?? error)}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new PluginError("bad-state", `workspace state is not valid JSON: ${String(error?.message ?? error)}`);
  }
  const global = parsed && typeof parsed === "object" ? parsed.global : null;
  const tables = parsed && typeof parsed === "object" ? parsed.tables : null;
  const tableObj = tables && typeof tables === "object" && tables.workspaces && typeof tables.workspaces === "object"
    ? tables.workspaces
    : {};

  const archivedSessionIds = Array.isArray(global?.archivedSessionIds)
    ? global.archivedSessionIds.filter((id) => typeof id === "string")
    : [];
  const pinnedSessionIds = Array.isArray(global?.pinnedSessionIds)
    ? global.pinnedSessionIds.filter((id) => typeof id === "string")
    : [];

  // tables.workspaces 是 { <workspaceId>: record } 形态，不是数组
  const workspaces = [];
  for (const [id, record] of Object.entries(tableObj)) {
    if (!record || typeof record !== "object") continue;
    workspaces.push({
      id,
      path: typeof record.path === "string" ? record.path : "",
      title: typeof record.title === "string" ? record.title : "",
      sessionIds: Array.isArray(record.sessionIds) ? record.sessionIds.filter((s) => typeof s === "string") : [],
    });
  }

  return {
    archivedSessionIds,
    pinnedSessionIds,
    workspaces,
    defaultWorkspaceId: typeof global?.defaultWorkspaceId === "string" ? global.defaultWorkspaceId : null,
  };
}

/**
 * 建立 sessionId → workspace 的反向索引。
 * @param {Array<{ id: string, path: string, title: string, sessionIds: string[] }>} workspaces
 * @returns {Map<string, { id: string, title: string, path: string }>}
 */
export function indexSessionWorkspace(workspaces) {
  const map = new Map();
  for (const ws of workspaces) {
    for (const sessionId of ws.sessionIds) {
      // 一个 session 理论上只属于一个 workspace；重复时以先出现的为准
      if (!map.has(sessionId)) map.set(sessionId, { id: ws.id, title: ws.title, path: ws.path });
    }
  }
  return map;
}

/**
 * 清掉标题开头的 system-reminder 块并裁长。
 *
 * 为什么两个标题来源都要过这一步：宿主往 title.val 里写的是「渲染后的标题」，
 * 部分会话的首条消息带 `<system-reminder>` 前缀且原样写入了 title.val。
 * 如果只处理 titleInput 而不处理 title，面板上就会出现「<system-reminder>…」
 * 作为标题。因此剥离前缀是两条来源的共用步骤。
 * @param {unknown} value
 * @returns {string | null}
 */
function cleanTitle(value) {
  if (typeof value !== "string") return null;
  const text = value.replace(REMINDER_PREFIX, "").trim();
  if (text.length === 0) return null;
  return text.length > 120 ? `${text.slice(0, 120)}…` : text;
}

/**
 * 读一条会话的 projcache 展示字段（一次读盘，三个字段共用）。
 *
 * projcache 文件形如 { version: 7, record: { rows: { title: { val }, workingDirectory: { val } } } }，
 * 其中 rows.workingDirectory.val 通常存在。
 *
 * 为什么返回三样而不是只返回标题：listArchived 对同一条会话同时需要
 * 标题、cwd 与 createdAt，而它们都在同一个文件里。分三个函数各读一次
 * 会造成三倍读盘，面板打开会明显变慢。
 *
 * `rows.identity.createdAt` 在真实数据里**不存在**（identity 段只有
 * formatVersion 等字段），所以 createdAt 主要靠文件 birthtimeMs 兜底
 * （见 scan.js）；但测试夹具允许提供该字段，优先级链仍然生效。
 *
 * 任何字段读不到都给 null，绝不在这一层编造值——调用方决定怎么回落。
 *
 * 读取或解析失败（例如坏 JSON）的结果同样入缓存（fields 全 null）：连续两次
 * list 之间不必为同一条缓存损坏的会话重复读取。缓存的新鲜度仍按 stat 的
 * size/mtime/ctime 校验，与解析成功的条目一致，所以文件修复后会被立刻发现。
 * @param {string} home
 * @param {string} sessionId
 * @returns {Promise<{ title: string | null, workingDirectory: string | null, createdAt: number | null }>}
 */
async function readCached(home, sessionId) {
  const path = join(home, PROJCACHE_DIR, `${sessionId}.json`);

  // stat 而不是直接 readFile：命中缓存时这条 stat 是唯一的 IO。
  // 文件不存在 = 「没有缓存」，不是故障（归档里常有已被清理的会话）。
  let info = null;
  try {
    info = await stat(path);
  } catch {
    return { title: null, workingDirectory: null, createdAt: null };
  }

  const hit = displayCache.get(path);
  if (hit !== undefined
    && hit.size === info.size
    && hit.mtimeMs === info.mtimeMs
    && hit.ctimeMs === info.ctimeMs) {
    return hit.fields;
  }

  const empty = { title: null, workingDirectory: null, createdAt: null };
  let parsed;
  try {
    parsed = JSON.parse(await readFile(path, "utf8"));
  } catch {
    remember(path, info, empty);
    return empty; // 坏 JSON 只是「没有缓存」，不是故障
  }
  const rows = parsed?.record?.rows;

  // 标题：title.val 是宿主算好的首选，titleInput.first 是首条用户消息（次选）
  const title = cleanTitle(rows?.title?.val) ?? cleanTitle(rows?.titleInput?.val?.first?.text);

  const dir = rows?.workingDirectory?.val;
  const workingDirectory = typeof dir === "string" && dir.trim().length > 0 ? dir : null;

  const created = parsed?.record?.identity?.createdAt;
  const createdAt = Number.isFinite(created) && created > 0 ? created : null;

  const fields = { title, workingDirectory, createdAt };
  remember(path, info, fields);
  return fields;
}

/**
 * 把一次解析结果放进缓存。
 *
 * 新鲜度判据用 size + mtimeMs + ctimeMs 三个一起比：宿主写 projcache 是整份
 * 覆盖写，三个字段任一变化都会体现在 stat 上。三者全等仍被同毫秒等长覆盖
 * 命中的概率可以忽略（文件系统时间戳精度高，Node 提供的 mtimeMs 带小数）。
 * @param {string} path
 * @param {{ size: number, mtimeMs: number, ctimeMs: number }} info
 * @param {{ title: string | null, workingDirectory: string | null, createdAt: number | null }} fields
 */
function remember(path, info, fields) {
  // Map 的插入序就是淘汰序：删最旧的再插，防止长时间运行时无界增长
  if (displayCache.size >= DISPLAY_CACHE_MAX) {
    const oldest = displayCache.keys().next();
    if (!oldest.done) displayCache.delete(oldest.value);
  }
  displayCache.set(path, { size: info.size, mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs, fields });
}

/**
 * 清空展示字段缓存。仅供测试与诊断使用：正常运行不需要手工失效
 * （校验是 stat 比对的，文件一变就自动重读）。
 */
export function clearDisplayCache() {
  displayCache.clear();
}

/**
 * 读一条会话的 projcache 展示字段（标题 / cwd / createdAt 一趟拿到）。
 *
 * 三个字段同在 projcache 里，分三个函数各读一次等于把读盘放大三倍，
 * 所以只留这一个出口。调用方取自己需要的字段即可：
 *   - 列表：title + workingDirectory + createdAt
 *   - 软删（要往 meta.json 里写标题）：title
 *
 * 任何字段读不到都给 null，绝不在这一层编造值——调用方决定怎么回落。
 * 标题为 null 的两种含义（空会话 / 没有缓存文件）由调用方的 `hasTitle`
 * 之类标记去区分，这里不替它做决定。
 * @param {string} home
 * @param {string} sessionId
 * @returns {Promise<{ title: string | null, workingDirectory: string | null, createdAt: number | null }>}
 */
export async function readDisplayFields(home, sessionId) {
  return await readCached(home, sessionId);
}
