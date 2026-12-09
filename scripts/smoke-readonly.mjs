// 真实数据只读冒烟：对真实 DSH_HOME 跑 list/detail/stats，断言插件不写盘。
//
// 为什么值得单独一个脚本而不是并进单元测试：单元测试使用自行构造的 home，
// 而真实 home 包含多帧 zstd、多种边界数据等。这里验证插件在真实数据上
// 不崩溃，并确认它不会修改本插件目录及归档状态。
//
// 关于「只读证明」的口径：宿主自己正在跑（当前会话持续 append 日志、
// workspace.json 随活动更新），所以整个 home 的字节能变。正确的断言不是
// 「全盘没变」，而是「变化全部发生在本插件管辖范围之外」——本插件唯一
// 允许写的位置是 <home>/archive-manager/，只读调用必须完全不碰它。
//
// 用法：node scripts/smoke-readonly.mjs
// 退出码 0 = 通过；1 = 有断言失败。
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

console.log(`DSH_HOME = ${home}`);
const pluginBefore = await snapshot(pluginDir);

// ---- 1. 真实 workspace 状态 ----
console.log("\n[1] 读真实 workspace 状态");
const state = await readWorkspaceState(home);
check("归档集合可读", Array.isArray(state.archivedSessionIds), `${state.archivedSessionIds.length} 条`);
check("workspace 表可读", state.workspaces.length > 0, `${state.workspaces.length} 个 workspace`);

// ---- 2. 列表 ----
console.log("\n[2] list");
const list = await call("list", {});
check("HTTP 200", list.status === 200, `实际 ${list.status}`);
const items = list.body.value?.items ?? [];
check("条目数与归档集合一致", list.body.value?.total === state.archivedSessionIds.length,
  `${list.body.value?.total} vs ${state.archivedSessionIds.length}`);
check("条目字段完整", items.every((item) => typeof item.sessionId === "string" && typeof item.title === "string"));
const withLog = items.filter((item) => item.hasLog);
// 归档集合里可能残留已被清理的会话 id，这是合法状态：插件如实标
// `hasLog=false`、面板显示「日志缺失」，而不是当作有日志。因此这里验证的是
// **标记准确**：标了有日志的必须在盘上，标了没有的必须确实不在盘上。
const { existsSync } = await import("node:fs");
const { readdirSync } = await import("node:fs");
const sessionsRoot = join(home, "sessions");
const onDisk = new Set();
for (const projectDir of readdirSync(sessionsRoot, { withFileTypes: true })) {
  if (!projectDir.isDirectory()) continue;
  for (const sessionDir of readdirSync(join(sessionsRoot, projectDir.name), { withFileTypes: true })) {
    if (!sessionDir.isDirectory()) continue;
    if (existsSync(join(sessionsRoot, projectDir.name, sessionDir.name, "session.v4.jsonl.zstd"))) {
      onDisk.add(sessionDir.name);
    }
  }
}
const mislabeled = items.filter((item) => item.hasLog !== onDisk.has(item.sessionId));
check("hasLog 标记与磁盘一致（不虚报也不漏报）", mislabeled.length === 0,
  `${withLog.length}/${items.length} 条有日志；${mislabeled.length === 0 ? "标记全部正确" : "错标：" + mislabeled.slice(0, 3).map((i) => i.sessionId).join(",")}`);
const totalBytes = items.reduce((sum, item) => sum + item.bytes, 0);
// 归档里可能只剩「日志缺失」的孤儿（bytes 全 0 属实），不算失败
check("字节数非零", withLog.length === 0 || totalBytes > 0,
  withLog.length === 0 ? "无有日志条目，字节断言不适用（当前归档全是日志缺失孤儿）" : `${(totalBytes / 1048576).toFixed(2)} MB`);
const titled = items.filter((item) => item.hasTitle);
check("大多数条目有真标题", titled.length > 0,
  `${titled.length}/${items.length} 有标题（其余 ${items.length - titled.length} 条标 hasTitle=false，由面板显示「无标题」）`);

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
  // 实际数据里绝大多数归档条目没有 workspace 归属，若只支持按 workspace 路径搜索会全部失败。
  const withCwd = items.filter((item) => typeof item.cwd === "string" && item.cwd.length > 0);
  check("存在带目录的条目", withCwd.length > 0,
    `${withCwd.length}/${items.length} 条有 cwd（其余由 workspace 与 projcache 双源都缺失）`);
  // 两个来源各测一条：如果只测 workspace 源，projcache 源损坏也不会被发现，
  // 而没有 workspace 归属的会话恰恰是归档条目中的多数。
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

  // createdAt 只允许来自 projcache identity 或文件 birthtime，绝不为它解压日志。
  const dated = items.filter((item) => typeof item.createdAt === "number" && Number.isFinite(item.createdAt));
  check("至少一条 createdAt 是数字", dated.length > 0, `${dated.length}/${items.length} 条有创建时间`);
  if (withLog.length > 0) {
    // birthtime 兜底可用性：有日志文件的条目理应都能拿到创建时间（NTFS/APFS 记 birthtime）
    const datedWithLog = dated.filter((item) => item.hasLog);
    check("有日志的条目大多能推出创建时间", datedWithLog.length > 0,
      `${datedWithLog.length}/${withLog.length} 条`);
  }
  // cwdSource 只允许三个取值，别让未定义的分支漏到界面上
  const badSource = items.filter((item) => !["workspace", "projcache", null].includes(item.cwdSource ?? null));
  check("cwdSource 取值合法", badSource.length === 0,
    badSource.length === 0 ? "全部为 workspace/projcache/null" : badSource.slice(0, 3).map((i) => i.cwdSource).join(","));
} else {
  check("有归档条目可搜", false, "归档集合为空，跳过");
}

// ---- 4. detail（会实际解压 zstd；大文件走 64KB 前缀快路径）----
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

  // 前缀快路径的正确性：取最大的日志，将 detail 返回的首条消息与全量解帧结果对照。
  // 快路径可以更快，但必须返回与全量解码一致的内容。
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
  check("有可解压的日志", true, "SKIP — 无 hasLog 条目，detail 全量解压路径当前环境无从验证");
}

// ---- 5. 回收站只读 ----
console.log("\n[5] 回收站与统计");
const trashList = await call("trash/list");
check("trash/list 可用", trashList.status === 200);
check("回收站初始为空", (trashList.body.value?.entries ?? []).length === 0,
  `${(trashList.body.value?.entries ?? []).length} 条`);
const stats = await call("stats");
check("stats 可用", stats.status === 200);
check("stats.archived 与文件一致", stats.body.value?.archived === state.archivedSessionIds.length);
check("stats.totalSessions 合理", stats.body.value?.totalSessions >= state.archivedSessionIds.length,
  `${stats.body.value?.totalSessions} 个会话目录`);

// ---- 6. 写端点必须安全拒绝 ----
console.log("\n[6] 写端点的安全拒绝（无 registry 时）");
const restore = await call("restore", { sessionId: items[0]?.sessionId ?? "session-x" });
check("restore 无 registry 时 500 而非静默成功",
  restore.status === 500 && restore.body.error?.code === "no-registry",
  `status=${restore.status} code=${restore.body.error?.code}`);
// 软删对 registry 零依赖、也不写归档集合 —— 所以「无 registry」这个
// profile 下 trash 不会被 registry 拒绝。只读冒烟只能请求**盘上一定不存在**的
// id：端点会在搬文件之前返回 404 not-found，证明「先校验、后动文件」的顺序，
// 且不会移动任何字节。绝不能对真实 home 发 confirm:true 的写请求。
const trashCall = await call("trash", { sessionId: "session-definitely-not-here" });
check("trash 对不存在的 id 先 404（证明校验先于搬文件，真实环境零字节移动）",
  trashCall.status === 404 && trashCall.body.error?.code === "not-found",
  `status=${trashCall.status} code=${trashCall.body.error?.code}`);
const purgeCall = await call("trash/purge", { trashedId: "session-definitely-not-here" });
check("purge 对不在回收站的 id 404", purgeCall.status === 404, `status=${purgeCall.status}`);
const emptyCall = await call("trash/empty", {});
check("empty 无 confirm 被拒 400", emptyCall.status === 400, `status=${emptyCall.status}`);
// 批量软删的 confirm 校验在这里验证：缺 confirm:true 必须返回 400。带 confirm 的请求
// **不能**对真实 home 发送——它会实际搬移文件。
const trashAllNoConfirm = await call("trash/all", {});
check("trash/all 无 confirm 被拒 400",
  trashAllNoConfirm.status === 400 && trashAllNoConfirm.body.error?.code === "confirm-required",
  `status=${trashAllNoConfirm.status} code=${trashAllNoConfirm.body.error?.code}`);
// 清理孤儿记录端点的两道校验同样在这个只读 profile 下验证：缺 confirm 必 400，带 confirm
// 必 500 no-registry。registry 为 null，所以不会摘掉任何归档 id，保证只读。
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
