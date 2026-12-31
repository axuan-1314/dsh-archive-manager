// 归档集合与 workspace 表的读写。
//
// 为什么不直接改 workspace.json 文件：宿主 WorkspaceRegistry 用
// enqueueOperation 串行化 + pendingMutation 崩溃恢复标记（见
// @deepseek-ai/dsh-workspace lib/index.js），绕过它写盘会与宿主的
// 崩溃恢复逻辑打架，可能留下无法回收的 pending 标记。所以：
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
 * 为什么需要：list 对每条归档会话都要读同一个 projcache 文件，而那些文件
 * 实测平均 31KB（最大 159KB），我们却只取 title / workingDirectory / createdAt
 * 三个字段。300 条归档冷读实测 563ms，几乎全部花在 JSON.parse 上。
 *
 * 为什么不落盘：插件自己的 smoke 脚本把「<DSH_HOME>/archive-manager/ 零写入」
 * 当作一条安全证据；为了首屏快几百毫秒去削弱它不值。冷启动那一次
 * parse 每个进程只付一遍。
 *
 * key 用绝对路径而不是 sessionId：单测会在同一进程里造几十个临时 home，
 * 只用 id 会串味。
 * @type {Map<string, { size: number, mtimeMs: number, ctimeMs: number, fields: { title: string | null, workingDirectory: string | null, createdAt: number | null } }>}
 */
const displayCache = new Map();

/** 缓存条目上限：真实归档量级是几十到几百，2000 足够，超了按插入序淘汰。 */
const DISPLAY_CACHE_MAX = 2000;

/** title.val 前面可能粘着宿主注入的 system-reminder 块（实测 340 个 projcache 里 12 个带）。 */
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
    // 公开文案不含盘上绝对路径与原始 fs message（ENOENT/EACCES 的 message 带
    // 完整路径）；原始错误挂在 cause 上，由路由层日志记录。
    throw new PluginError("no-state", "cannot read workspace state; details in the host log", { cause: error });
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new PluginError("bad-state", "workspace state is not valid JSON; details in the host log", { cause: error });
  }
  const global = parsed && typeof parsed === "object" ? parsed.global : null;
  const tables = parsed && typeof parsed === "object" ? parsed.tables : null;
  const tableObj = tables && typeof tables === "object" && tables.workspaces && typeof tables.workspaces === "object"
    ? tables.workspaces
    : {};
  // DSH 0.4.0（storage v3）把目录从 workspaces 记录挪进独立的 environments 表。
  // 唯一消费处是 resolveWorkspacePath；非对象/数组一律当作没有环境表。
  const environments = tables && typeof tables === "object" && tables.environments
    && typeof tables.environments === "object" && !Array.isArray(tables.environments)
    ? tables.environments
    : {};

  const archivedSessionIds = Array.isArray(global?.archivedSessionIds)
    ? global.archivedSessionIds.filter((id) => typeof id === "string")
    : [];
  const pinnedSessionIds = Array.isArray(global?.pinnedSessionIds)
    ? global.pinnedSessionIds.filter((id) => typeof id === "string")
    : [];

  // tables.workspaces 是 { <workspaceId>: record } 形态（实测），不是数组
  const workspaces = [];
  for (const [id, record] of Object.entries(tableObj)) {
    if (!record || typeof record !== "object") continue;
    workspaces.push({
      id,
      path: resolveWorkspacePath(record, environments),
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
 * 解析工作区主目录，兼容 storage v2 / v3。
 *
 * v2：目录直接存在 record.path（与 v3 字段并存时优先取它）。
 * v3（DSH 0.4.0）：record.path 被删除，目录移进
 * tables.environments[record.defaultEnvironmentId].resources。宿主 dsh-workspace
 * 的主目录严格取 resources[0].path（schema 保证 resources 至少一项且都是
 * kind:"dir"）；在有效宿主数据下两者等价。本函数按容错策略扫描 resources 里
 * 第一个 kind === "dir" 且 path 为非空字符串的资源，以兼容畸形数据。
 * 环境缺失或畸形一律返回 ""，由调用方决定回落（scan.js 会继续找 projcache）。
 * @param {Record<string, unknown>} record
 * @param {Record<string, unknown>} environments
 * @returns {string}
 */
function resolveWorkspacePath(record, environments) {
  if (typeof record.path === "string" && record.path.length > 0) return record.path;
  const environmentId = record.defaultEnvironmentId;
  if (typeof environmentId !== "string" || environmentId.length === 0) return "";
  if (!Object.hasOwn(environments, environmentId)) return "";
  const environment = environments[environmentId];
  const resources = environment !== null && typeof environment === "object" ? environment.resources : null;
  if (!Array.isArray(resources)) return "";
  for (const resource of resources) {
    if (resource === null || typeof resource !== "object") continue;
    if (resource.kind === "dir" && typeof resource.path === "string" && resource.path.length > 0) {
      return resource.path;
    }
  }
  return "";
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
 * 某些会话（实测 340 个 projcache 里 12 个）的首条消息带 `<system-reminder>`
 * 前缀且原样落进了 title.val。只有 titleInput 那条路剥、title 这条路不剥，
 * 面板上就会出现「<system-reminder>…」当标题。所以剥前缀是共用步骤。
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
 * projcache 文件形如 { version: 7, record: { rows: { title: { val }, workingDirectory: { val } } } }
 * （实测 340/340 个文件都有 rows.workingDirectory.val）。
 *
 * 为什么返回三样而不是只返回标题：listArchived 对同一条会话同时需要
 * 标题、cwd 与 createdAt，而它们都在同一个文件里。分三个函数各读一次
 * 就是上百条 × 3 次读盘，面板打开会肉眼可见地变慢。
 *
 * `rows.identity.createdAt` 在真实数据里**不存在**（实测 340 个文件的
 * identity 段只有 formatVersion 等字段），所以 createdAt 主要靠文件
 * birthtimeMs 兜底（见 scan.js）；但夹具允许造出它，优先级链照样生效。
 *
 * 任何字段读不到都给 null，绝不在这一层编值——调用方决定怎么回落。
 *
 * 文件缺失（stat 失败）不入缓存：每次调用都重新 stat，文件一旦出现立刻
 * 能被发现（列表每轮都反映当前盘面）。只有存在但解析失败/坏 JSON 的文件
 * 才入缓存（fields 全 null），并由 size+mtime+ctime 校验保证内容变化后被重读。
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
 * 骗过的概率可以忽略（NTFS 时间戳精度 100ns，Node 给的是带小数的 mtimeMs）。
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
 * 清空展示字段缓存。仅供测试与排查用：正常运行不需要手工失效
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
 * 任何字段读不到都给 null，绝不在这一层编值——调用方决定怎么回落。
 * 标题为 null 的两种含义（空会话 / 没有缓存文件）由调用方的 `hasTitle`
 * 之类标记去区分，这里不替它做决定。
 * @param {string} home
 * @param {string} sessionId
 * @returns {Promise<{ title: string | null, workingDirectory: string | null, createdAt: number | null }>}
 */
export async function readDisplayFields(home, sessionId) {
  return await readCached(home, sessionId);
}
