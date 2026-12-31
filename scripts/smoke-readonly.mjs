// 真实数据只读冒烟：对真 DSH_HOME 跑 list/detail/stats，断言插件不写盘。
//
// 为什么值得单独一个脚本而不是并进单测：单测用的是自己造的假 home，
// 真实 home 里通常有数百个会话、多帧 zstd、各种畸形缓存。这里验证插件在真实
// 数据上不崩，并证明它没有改任何插件之外的东西。
//
// 关于「只读证明」的口径：宿主自己正在跑（当前会话持续 append 日志、
// workspace.json 随活动更新），所以整个 home 的字节能变。正确的断言不是
// 「全盘没变」，而是「变化全部发生在本插件管辖范围之外」——本插件唯一
// 允许写的位置是 <home>/archive-manager/，只读调用必须完全不碰它。
//
// 用法：node scripts/smoke-readonly.mjs
// 退出码 0 = 通过；1 = 有断言失败。
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, relative } from "node:path";
import { API_PREFIX, makeRoutes } from "../lib/api.js";
import { readWorkspaceState } from "../lib/store.js";

const home = process.env.DSH_HOME ?? join(homedir(), ".dsh");
const pluginDir = join(home, "archive-manager");
const routes = makeRoutes({
  home,
  log: { info: () => {}, warn: () => {}, error: () => {} },
  registry: () => null,
});
const byPath = new Map(routes.map((route) => [route.path, route]));

/**
 * 建 (绝对路径 → {size, mtime}) 表，用于前后比对。
 * @param {string} root
 * @returns {Promise<Map<string, { size: number, mtime: number }>>}
 */
async function snapshot(root) {
  const map = new Map();
  /**
   * @param {string} dir
   */
  const walk = async (dir) => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const abs = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(abs);
      } else {
        const info = await stat(abs).catch(() => null);
        if (info !== null) map.set(abs, { size: info.size, mtime: Math.round(info.mtimeMs) });
      }
    }
  };
  await walk(root);
  return map;
}

/**
 * 发一次路由请求。
 * @param {string} path
 * @param {object} [body]
 */
async function call(path, body = {}) {
  const route = byPath.get(`${API_PREFIX}${path}`);
  if (route === undefined) throw new Error(`route ${path} missing`);
  const response = await route.fetch(new Request(`http://localhost${API_PREFIX}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  }));
  return { status: response.status, body: await response.json() };
}

let failures = 0;
/**
 * @param {string} label
 * @param {boolean} condition
 * @param {string} [detail]
 */
function check(label, condition, detail = "") {
  const suffix = detail.length > 0 ? ` — ${detail}` : "";
  if (condition) {
    console.log(`  ok   ${label}${suffix}`);
  } else {
    failures += 1;
    console.log(`  FAIL ${label}${suffix}`);
  }
}

/**
 * 独立从原始 workspace.json 解析「哪些 sessionId 有 workspace 目录归属」。
 *
 * 刻意不复用插件的 readWorkspaceState / resolveWorkspacePath 结果：这里判的是
 * 「盘上有没有 cwd 数据来源」，如果插件自己的 v2/v3 路径解析回归了，用插件
 * 解析结果判来源会把回归误判成「没有来源」而 SKIP，掩盖故障。按 storage 语义
 * 独立读取：
 *   - v2：tables.workspaces[*].path 非空字符串；
 *   - v3：record.path 缺失/为空时看 defaultEnvironmentId 对应的
 *     tables.environments[...].resources，取首个 kind==="dir" 且 path 非空的资源。
 * @param {Set<string>} ids 可见归档条目的 sessionId 集合
 * @returns {Set<string>} 有 workspace 目录归属的 sessionId 集合
 */
function readRawWorkspacePathIds(ids) {
  const result = new Set();
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(join(home, "storages", "workspace.json"), "utf8"));
  } catch {
    // workspace.json 缺失/坏 JSON：readWorkspaceState 的断言会先在前面报错，这里不判来源
    return result;
  }
  const tables = parsed !== null && typeof parsed === "object" ? parsed.tables : null;
  const workspaces = tables !== null && typeof tables === "object"
    && tables.workspaces !== null && typeof tables.workspaces === "object"
    ? tables.workspaces
    : {};
  const environments = tables !== null && typeof tables === "object"
    && tables.environments !== null && typeof tables.environments === "object" && !Array.isArray(tables.environments)
    ? tables.environments
    : {};
  for (const record of Object.values(workspaces)) {
    if (record === null || typeof record !== "object") continue;
    let path = typeof record.path === "string" && record.path.length > 0 ? record.path : "";
    if (path.length === 0) {
      const environmentId = record.defaultEnvironmentId;
      if (typeof environmentId === "string" && environmentId.length > 0 && Object.hasOwn(environments, environmentId)) {
        const environment = environments[environmentId];
        const resources = environment !== null && typeof environment === "object" ? environment.resources : null;
        if (Array.isArray(resources)) {
          for (const resource of resources) {
            if (resource !== null && typeof resource === "object"
              && resource.kind === "dir" && typeof resource.path === "string" && resource.path.length > 0) {
              path = resource.path;
              break;
            }
          }
        }
      }
    }
    if (path.length === 0) continue;
    const sessionIds = Array.isArray(record.sessionIds) ? record.sessionIds : [];
    for (const id of sessionIds) {
      if (typeof id === "string" && ids.has(id)) result.add(id);
    }
  }
  return result;
}

/**
 * 检查可见归档条目在盘上实际有哪些展示字段数据来源（标题 / cwd / createdAt）。
 *
 * 为什么独立检查来源：归档集合可能只剩空目录或纯孤儿（无日志、无 projcache），
 * 这时标题/cwd/createdAt 为空是盘面事实，不是回归；但若盘上明明有可用来源
 * （projcache 里有非空标题/workingDirectory/identity.createdAt、原始
 * workspace.json 有目录归属、或可见日志文件 birthtimeMs>0）却一个字段都解析不
 * 出来，仍必须判 FAIL 保留回归检测力。直接只读原始文件，不依赖插件解析结果
 * （workspace 来源见 readRawWorkspacePathIds，避免插件回归被 SKIP 掩盖）。
 * @param {string[]} ids 可见归档条目的 sessionId 列表
 * @returns {{ title: number, cwd: number, createdAt: number }}
 */
function inspectDisplaySources(ids) {
  const projDir = join(home, "storages", "session_projcache", "sessions");
  const REMINDER_PREFIX = /^\s*<system-reminder>[\s\S]*?<\/system-reminder>\s*/;
  const workspaceWithPath = readRawWorkspacePathIds(new Set(ids));
  const present = { title: 0, cwd: 0, createdAt: 0 };
  for (const id of ids) {
    let hasWorkspacePath = false;
    if (workspaceWithPath.has(id)) {
      hasWorkspacePath = true;
      present.cwd += 1;
    }
    let parsed = null;
    try {
      parsed = JSON.parse(readFileSync(join(projDir, `${id}.json`), "utf8"));
    } catch {
      // 没有 projcache 文件或坏 JSON：该条没有 projcache 来源（与 store.js 把坏缓存当「无缓存」一致）
    }
    const rows = parsed?.record?.rows;
    const titleText = [rows?.title?.val, rows?.titleInput?.val?.first?.text]
      .find((value) => typeof value === "string" && value.replace(REMINDER_PREFIX, "").trim().length > 0);
    if (titleText !== undefined) present.title += 1;
    if (!hasWorkspacePath
      && typeof rows?.workingDirectory?.val === "string"
      && rows.workingDirectory.val.trim().length > 0) {
      present.cwd += 1;
    }
    const created = parsed?.record?.identity?.createdAt;
    if (Number.isFinite(created) && created > 0) present.createdAt += 1;
  }
  return present;
}

console.log(`DSH_HOME = ${home}`);
const pluginBefore = await snapshot(pluginDir);

// ---- 1. 真实 workspace 状态 ----
console.log("\n[1] 读真实 workspace 状态");
const state = await readWorkspaceState(home);
check("归档集合可读", Array.isArray(state.archivedSessionIds), `${state.archivedSessionIds.length} 条`);
check("workspace 表可读", state.workspaces.length > 0, `${state.workspaces.length} 个 workspace`);

// ---- 2. 列表 ----
console.log("\n[2] list");
const sessionsRoot = join(home, "sessions");
// 与 lib/scan.js 同口径：onDisk 只看日志文件 session.v4.jsonl.zstd 是否存在
// （hasLog 的严格语义）；dirSet 看会话目录是否存在（hasDir）。还原 staging
// 目录（<id>.restoring-<uuid>）被 scanSessions 跳过，这里同样排除。
// sessions 根不存在/不可读当作空盘面（scanSessions 经 indexSessionFilesOrEmpty
// 降级为空索引，不报错）；单个 project 子目录读不到同样跳过。
const RESTORING_DIR_RE = /\.restoring-[0-9a-f-]{36}$/i;
const onDisk = new Set();
const dirSet = new Set();
// 可见日志文件实际带 birthtime（>0）的会话：createdAt 的日志来源判据用实际
// stat 结果而不是「有日志就算有来源」，不记 birthtime 的文件系统上不逼出 FAIL
const birthtimeIds = new Set();
try {
  for (const projectDir of readdirSync(sessionsRoot, { withFileTypes: true })) {
    if (!projectDir.isDirectory()) continue;
    let sessionDirs;
    try {
      sessionDirs = readdirSync(join(sessionsRoot, projectDir.name), { withFileTypes: true });
    } catch {
      // 单个 project 目录读不到（权限/竞态删除）跳过，与 scanSessions 一致
      continue;
    }
    for (const sessionDir of sessionDirs) {
      if (!sessionDir.isDirectory()) continue;
      if (RESTORING_DIR_RE.test(sessionDir.name)) continue;
      dirSet.add(sessionDir.name);
      const logPath = join(sessionsRoot, projectDir.name, sessionDir.name, "session.v4.jsonl.zstd");
      if (existsSync(logPath)) {
        onDisk.add(sessionDir.name);
        try {
          if (statSync(logPath).birthtimeMs > 0) birthtimeIds.add(sessionDir.name);
        } catch {
          // 文件在扫描后被删（竞态）：不计 birthtime 来源
        }
      }
    }
  }
} catch {
  // sessions 根不存在/不可读：空盘面继续走后续断言（依赖条目的检查会自动 SKIP）
}
// 归档集合里负载还在本插件回收站的条目会被归档列表过滤（只在回收站 tab 显示）
const trashIds = new Set();
try {
  for (const entry of readdirSync(join(home, "archive-manager", "trash"), { withFileTypes: true })) {
    if (entry.isDirectory()) trashIds.add(entry.name);
  }
} catch {
  // 还没有回收站目录
}
// 与 collectArchived 的过滤规则同口径：只有「会话目录也不在 (file===null) 且
// 回收站有同名负载」才隐藏；空目录残留（hasDir=true, hasLog=false）可见。
const visibleArchivedIds = state.archivedSessionIds.filter((id) => dirSet.has(id) || !trashIds.has(id));
const list = await call("list", {});
check("HTTP 200", list.status === 200, `实际 ${list.status}`);
const items = list.body.value?.items ?? [];
check("条目数与可见归档一致", list.body.value?.total === visibleArchivedIds.length,
  `${list.body.value?.total} vs ${visibleArchivedIds.length}（归档集合 ${state.archivedSessionIds.length} 条，其中 ${state.archivedSessionIds.length - visibleArchivedIds.length} 条在回收站隐藏）`);
check("条目字段完整", items.every((item) => typeof item.sessionId === "string" && typeof item.title === "string"));
const withLog = items.filter((item) => item.hasLog);
// 这条原本断言「全部条目都有日志」，但那是个错前提：归档集合里残留已被清理的
// 会话 id 是真实存在的形态（归档集合里常见的日志缺失孤儿），插件对此的设计是如实标
// `hasLog=false` + 面板画「日志缺失」，而不是假装有。所以这里验的是**标记准确**：
// 标了有日志的必须在盘上，标了没有的必须真不在盘上。
const mislabeled = items.filter((item) => item.hasLog !== onDisk.has(item.sessionId));
check("hasLog 标记与磁盘一致（不虚报也不漏报）", mislabeled.length === 0,
  `${withLog.length}/${items.length} 条有日志；${mislabeled.length === 0 ? "标记全部正确" : "错标：" + mislabeled.slice(0, 3).map((i) => i.sessionId).join(",")}`);
// hasDir 必须与满盘会话目录存在性一致（目录在日志不在的条目 hasLog=false 但 hasDir=true）
const mislabeledDir = items.filter((item) => item.hasDir !== dirSet.has(item.sessionId));
const withDir = items.filter((item) => item.hasDir === true);
check("hasDir 标记与磁盘一致（会话目录存在性）", mislabeledDir.length === 0,
  `${withDir.length}/${items.length} 条有目录；${mislabeledDir.length === 0 ? "标记全部正确" : "错标：" + mislabeledDir.slice(0, 3).map((i) => i.sessionId).join(",")}`);
const totalBytes = items.reduce((sum, item) => sum + item.bytes, 0);
// 0.3.5 后归档里可能只剩「日志缺失」的孤儿（bytes 全 0 属实），不算失败
check("字节数非零", withLog.length === 0 || totalBytes > 0,
  withLog.length === 0 ? "无有日志条目，字节断言不适用（当前归档全是日志缺失孤儿）" : `${(totalBytes / 1048576).toFixed(2)} MB`);
const titled = items.filter((item) => item.hasTitle);
// 盘上实际存在的展示字段数据来源（独立于插件实现检查原始 projcache/workspace/日志）
const displaySources = inspectDisplaySources(items.map((item) => item.sessionId));
if (items.length === 0) {
  // 归档集合为空是合法状态（新装/清空后）：依赖条目的检查明确 SKIP，不判失败
  check("大多数条目有真标题", true, "SKIP — 归档集合为空，无条目可校验标题（不判失败）");
} else if (displaySources.title === 0) {
  // 归档非空但盘上没有任何可用标题来源（空目录且无 projcache / 纯无目录孤儿）：
  // 面板应显示「无标题」，这是盘面事实而不是回归
  check("大多数条目有真标题", true, "SKIP — 盘上没有任何可用的 projcache 标题来源（无标题可校验，不判失败）");
} else {
  check("大多数条目有真标题", titled.length > 0,
    `${titled.length}/${items.length} 有标题（其余 ${items.length - titled.length} 条标 hasTitle=false，由面板显示「无标题」；盘上可用标题来源 ${displaySources.title} 条）`);
}

// ---- 3. 搜索 ----
console.log("\n[3] 搜索");
const probeSource = titled.length > 0 ? titled[0] : items[0];
if (probeSource !== undefined) {
  const probe = probeSource.title.slice(0, 4);
  const searched = await call("list", { query: probe });
  check("按标题片段能命中", (searched.body.value?.items ?? []).length > 0, `query="${probe}"`);
  const miss = await call("list", { query: "zzz-不存在的查询串-zzz" });
  check("不存在的查询返回空", (miss.body.value?.items ?? []).length === 0);
  const bySessionFragment = await call("list", { query: probeSource.sessionId.slice(0, 12) });
  check("按 sessionId 片段能命中", (bySessionFragment.body.value?.items ?? []).length > 0);

  // 按目录搜索：cwd 来自 workspace 归属或 projcache，两者任一缺失都还能靠另一个补上。
  // 真数据里绝大多数归档条目是孤儿会话，只为 workspace 路径能搜的旧实现会在这里全灭。
  const withCwd = items.filter((item) => typeof item.cwd === "string" && item.cwd.length > 0);
  if (withCwd.length === 0 && displaySources.cwd === 0) {
    // 盘上没有任何 cwd 来源（workspace 无目录归属 / projcache 无 workingDirectory）：SKIP
    check("存在带目录的条目", true, "SKIP — 盘上没有 cwd 数据来源（无 workspace 归属且无 projcache workingDirectory，不判失败）");
  } else {
    check("存在带目录的条目", withCwd.length > 0,
      `${withCwd.length}/${items.length} 条有 cwd（其余由 workspace 与 projcache 双源都缺失；盘上可用目录来源 ${displaySources.cwd} 条）`);
  }
  // 两个来源各测一条：只测 workspace 源的话，孤儿会话（projcache 源）坏掉
  // 也照样全绿，而孤儿恰恰是归档里的大多数。
  for (const [source, label] of [["workspace", "workspace 归属"], ["projcache", "projcache 缓存"]]) {
    const group = withCwd.filter((item) => item.cwdSource === source);
    if (group.length === 0) {
      check(`存在 cwdSource=${source} 的条目`, true, `SKIP — ${label} 源当前没有条目，无法验证该路径（不判失败）`);
      continue;
    }
    const target = group[0];
    // 取末两级拼成片段：只取末段目录名可能重名（如 src、lib），命中别的条目也合理，
    // 但要断言它至少命中自己；用末两级既避免过度特化（只测一条），也不会误判。
    const segments = target.cwd.split(/[\\/]+/).filter((part) => part.length > 0);
    const fragment = segments.slice(-2).join("\\");
    const byDir = await call("list", { query: fragment });
    const hits = byDir.body.value?.items ?? [];
    const hitSelf = hits.some((item) => item.sessionId === target.sessionId);
    check(`按目录片段能命中（${label}源）`, hitSelf,
      `query="${fragment}" 命中 ${hits.length} 条 / 该源共 ${group.length} 条`);
  }

  // createdAt 是本次修复新增的字段：早先硬编码 null，面板上永远不显示创建时间。
  // 它只允许来自 projcache identity 或文件 birthtime，绝不解压日志。
  const dated = items.filter((item) => typeof item.createdAt === "number" && Number.isFinite(item.createdAt));
  // 日志来源按可见日志实际 stat 的 birthtimeMs>0 计，而不是有日志就算来源：
  // 拿不到 birthtime 的文件系统（birthtimeMs=0）不应逼出 FAIL
  const withLogDateSource = withLog.filter((item) => birthtimeIds.has(item.sessionId));
  const hasDatedSource = displaySources.createdAt > 0 || withLogDateSource.length > 0;
  if (!hasDatedSource) {
    // projcache 没有 identity.createdAt，且可见日志文件都没有可用 birthtime → SKIP
    check("至少一条 createdAt 是数字", true, "SKIP — 无 createdAt 数据来源（projcache 无 identity.createdAt 且可见日志 birthtimeMs=0，不判失败）");
  } else {
    check("至少一条 createdAt 是数字", dated.length > 0,
      `${dated.length}/${items.length} 条有创建时间（盘上可用时间来源：projcache ${displaySources.createdAt} 条 + 有 birthtime 的日志 ${withLogDateSource.length} 条）`);
  }
  if (withLog.length > 0) {
    // birthtime 兜底可用性：仅当可见日志确实带 birthtime 时才断言能推出时间
    const datedWithLog = dated.filter((item) => item.hasLog);
    if (withLogDateSource.length === 0) {
      check("有日志的条目大多能推出创建时间", true,
        "SKIP — 可见日志文件 birthtimeMs=0（文件系统不提供创建时间），不判失败");
    } else {
      check("有日志的条目大多能推出创建时间", datedWithLog.length > 0,
        `${datedWithLog.length}/${withLog.length} 条（其中 ${withLogDateSource.length} 条日志带 birthtime）`);
    }
  }
  // cwdSource 只允许三个取值，别让未定义的分支漏到界面上
  const badSource = items.filter((item) => !["workspace", "projcache", null].includes(item.cwdSource ?? null));
  check("cwdSource 取值合法", badSource.length === 0,
    badSource.length === 0 ? "全部为 workspace/projcache/null" : badSource.slice(0, 3).map((i) => i.cwdSource).join(","));
} else {
  // 归档集合为空 → 搜索/目录/createdAt 这些依赖条目的检查全部 SKIP，不算失败
  check("有归档条目可搜", true, "SKIP — 归档集合为空，无条目可验证搜索与字段（不判失败）");
}

// ---- 4. detail（会真解压 zstd；大文件走 64KB 前缀快路径）----
console.log("\n[4] detail（真实多帧 zstd 解压）");
if (withLog.length > 0) {
  const target = withLog.reduce((biggest, item) => (item.bytes > biggest.bytes ? item : biggest), withLog[0]);
  const started = Date.now();
  const detail = await call("detail", { sessionId: target.sessionId });
  const elapsed = Date.now() - started;
  check("HTTP 200", detail.status === 200);
  check("解压成功（无 error）", detail.body.value?.error === undefined, detail.body.value?.error ?? "ok");
  check("拿到事件数", typeof detail.body.value?.eventCount === "number", `${detail.body.value?.eventCount} 个事件`);
  check("header 含 cwd", typeof detail.body.value?.header?.cwd === "string",
    detail.body.value?.header?.cwd ?? "缺失");
  // 事件数的精度必须如实标注：前缀解帧只见过文件前 64KB，那个计数是下界
  check("事件数带精度标记", typeof detail.body.value?.eventCountExact === "boolean",
    detail.body.value?.eventCountExact ? "精确" : "近似（前缀解帧，显示为 ≥N）");
  check("解压耗时 < 3s", elapsed < 3000, `${elapsed}ms（文件 ${(target.bytes / 1048576).toFixed(2)} MB）`);

  // 前缀快路径的正确性：拿最大的日志，把 detail 的首条消息与全量解帧对照。
  // 这条是 P0 性能改造的关键正确性证据 —— 快路径可以快，但不许读出不同的内容。
  const { firstUserText: fullFirstText, readJsonlZstd } = await import("../lib/zstd.js");
  const { findSessionFile } = await import("../lib/scan.js");
  const { readFile } = await import("node:fs/promises");
  const located = await findSessionFile(home, target.sessionId);
  if (located !== undefined) {
    const whole = readJsonlZstd(await readFile(join(located.dir, "session.v4.jsonl.zstd")));
    const truth = fullFirstText(whole.events);
    check("前缀解帧的首条消息与全量一致", detail.body.value?.firstUserMessage === truth,
      truth === null ? "全量也没有首条消息" : `全量 ${truth.length} 字`);
  }
} else {
  check("有可解压的日志", true, "SKIP — 无 hasLog 条目，detail 全量解压路径无法在当前环境验证");
}

// ---- 5. 回收站只读 ----
console.log("\n[5] 回收站与统计");
const trashList = await call("trash/list");
check("trash/list 可用", trashList.status === 200);
check("回收站条目可读", Array.isArray(trashList.body.value?.entries),
  `${(trashList.body.value?.entries ?? []).length} 条`);
const stats = await call("stats");
check("stats 可用", stats.status === 200);
check("stats.archived 与可见归档一致", stats.body.value?.archived === visibleArchivedIds.length,
  `${stats.body.value?.archived} vs ${visibleArchivedIds.length}`);
// totalSessions 按会话目录计数（含只有空目录、无日志的条目；不含还原 staging）。
// 归档集合里可能有无目录的孤儿记录，所以不能拿 archivedSessionIds.length 当上界；
// 正确口径是与盘上会话目录数（dirSet，与 scanSessions 同过滤）精确一致。
check("stats.totalSessions 与盘上会话目录数一致", stats.body.value?.totalSessions === dirSet.size,
  `${stats.body.value?.totalSessions} 个会话目录 vs 盘上 ${dirSet.size} 个（归档集合 ${state.archivedSessionIds.length} 条，其中无目录孤儿不入总数）`);

// ---- 6. 写端点必须安全拒绝 ----
console.log("\n[6] 写端点的安全拒绝（无 registry 时）");
const restore = await call("restore", { sessionId: items[0]?.sessionId ?? "session-x" });
check("restore 无 registry 时 500 而非静默成功",
  restore.status === 500 && restore.body.error?.code === "no-registry",
  `status=${restore.status} code=${restore.body.error?.code}`);
// 0.3.5 起软删对 registry 零依赖、也不写归档集合 —— 所以「无 registry」这个
// profile 下 trash 不再被 registry 拦住。只读冒烟只能打**盘上一定不存在**的
// id：端点会在搬文件之前回 404 not-found，证明「先校验、后动文件」的顺序，
// 且真机一个字节都不会动。（旧版用 registry 硬闸保证只读；闸删除后这条
// 冒烟改用 404 路径证明，绝不能对真 home 发 confirm:true 的写请求。）
const trashCall = await call("trash", { sessionId: "session-definitely-not-here" });
check("trash 对不存在的 id 先 404（证明校验在搬文件之前，真机零字节移动）",
  trashCall.status === 404 && trashCall.body.error?.code === "not-found",
  `status=${trashCall.status} code=${trashCall.body.error?.code}`);
const purgeCall = await call("trash/purge", { trashedId: "session-definitely-not-here" });
check("purge 对不在回收站的 id 404", purgeCall.status === 404, `status=${purgeCall.status}`);
const emptyCall = await call("trash/empty", {});
check("empty 无 confirm 被拒 400", emptyCall.status === 400, `status=${emptyCall.status}`);
// 批量软删的 confirm 闸在这里验：缺 confirm:true 必须 400。带 confirm 的请求
// **不能**对真 home 发——0.3.5 起它会真的搬文件（只读 profile 拦不住它了）。
const trashAllNoConfirm = await call("trash/all", {});
check("trash/all 无 confirm 被拒 400",
  trashAllNoConfirm.status === 400 && trashAllNoConfirm.body.error?.code === "confirm-required",
  `status=${trashAllNoConfirm.status} code=${trashAllNoConfirm.body.error?.code}`);
// 清孤儿端点的两道闸同样在这个只读 profile 下验：缺 confirm 必 400，带 confirm
// 必 500 no-registry。registry 是 null，所以不会摘掉任何归档 id —— 真机只读验证。
const orphanNoConfirm = await call("orphans/remove", { all: true });
check("orphans/remove 无 confirm 被拒 400",
  orphanNoConfirm.status === 400 && orphanNoConfirm.body.error?.code === "confirm-required",
  `status=${orphanNoConfirm.status} code=${orphanNoConfirm.body.error?.code}`);
const orphanNoRegistry = await call("orphans/remove", { confirm: true, all: true });
check("orphans/remove 无 registry 时 500 no-registry（不动归档集合）",
  orphanNoRegistry.status === 500 && orphanNoRegistry.body.error?.code === "no-registry",
  `status=${orphanNoRegistry.status} code=${orphanNoRegistry.body.error?.code}`);
const stateAfterOrphan = await readWorkspaceState(home);
check("上面两次拒绝后归档集合条数不变",
  stateAfterOrphan.archivedSessionIds.length === state.archivedSessionIds.length,
  `${state.archivedSessionIds.length} → ${stateAfterOrphan.archivedSessionIds.length}`);

// ---- 7. 只读证明（口径：本插件目录零变更 + 归档/回收站零变更）----
console.log("\n[7] 只读证明");
const pluginAfter = await snapshot(pluginDir);
const pluginChanges = [];
for (const [path, info] of pluginAfter) {
  const old = pluginBefore.get(path);
  if (old === undefined) pluginChanges.push(`+ ${relative(pluginDir, path)}`);
  else if (old.size !== info.size || old.mtime !== info.mtime) pluginChanges.push(`~ ${relative(pluginDir, path)}`);
}
for (const path of pluginBefore.keys()) {
  if (!pluginAfter.has(path)) pluginChanges.push(`- ${relative(pluginDir, path)}`);
}
check("本插件目录零变更（含未创建）", pluginChanges.length === 0,
  pluginChanges.length === 0 ? "archive-manager/ 不存在或未变" : pluginChanges.slice(0, 5).join(" | "));

const stateAfter = await readWorkspaceState(home);
check("归档集合未被改动",
  stateAfter.archivedSessionIds.length === state.archivedSessionIds.length,
  `${stateAfter.archivedSessionIds.length} 条`);
check("置顶集合未被改动",
  stateAfter.pinnedSessionIds.length === state.pinnedSessionIds.length,
  `${stateAfter.pinnedSessionIds.length} 条`);

console.log(`\n结果：${failures === 0 ? "全部通过" : `${failures} 项失败`}`);
process.exit(failures === 0 ? 0 : 1);
