// 诊断：只读调用到底改了什么。
//
// 上一个冒烟脚本报告「关键路径指纹变了」。有两种可能，必须分清：
//   (a) 本插件真写了盘 —— 严重 bug，必须修
//   (b) 宿主自己正在跑（活跃会话持续 append 日志）—— 与插件无关
// 这个脚本按文件与目录逐项比对前后状态，把变化的项列出来并判断归属。
//
// 归属判定的关键：快照必须**同时覆盖**本插件允许写的位置
// （<home>/archive-manager，即 lib/paths.js 的 pluginRoot）与宿主自己的
// sessions/ storages/。早先只快照后两者（且路径比较口径不一致），
// 「本插件写了盘」的分支永远不可能命中，等于没有诊断能力。
//
// 目录项也必须记录：只读调用若只在 archive-manager 下 mkdir 出空目录
// （如空 trash/）而不写文件，只看文件快照会误报「完全无变化（干净）」。
// 目录只比存在性（不比 mtime）：文件增删会顺带改父目录 mtime，比较 mtime
// 会把「目录里多了个文件」误报成目录本身变化；文件自身仍按 size/mtime 比。
import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, relative, resolve } from "node:path";
import { API_PREFIX, makeRoutes } from "../lib/api.js";
import { isInside } from "../lib/paths.js";

const home = resolve(process.env.DSH_HOME ?? join(homedir(), ".dsh"));
const pluginPrefix = resolve(join(home, "archive-manager"));
// 三个根都用绝对路径：sessions/storages 是宿主活动区，archive-manager 是本插件
// 唯一允许写的位置。典型「本插件写盘」= 只读调用在 archive-manager 下建了
// trash/ 或写了缓存文件。
const roots = [join(home, "sessions"), join(home, "storages"), pluginPrefix];

/**
 * 建 (绝对路径 → {dir:true} | {size, mtime}) 表。
 * 键统一用 resolve 后的绝对路径，与 pluginPrefix 的比较口径一致（不再一边
 * 绝对一边相对）。目录只记录存在性（{dir:true}），不记 size/mtime；文件记
 * size + mtime。快照根自身存在时也记为目录项（archive-manager 从无到有、
 * 哪怕只是空目录，也算写盘）。
 * @param {string[]} dirs
 * @returns {Promise<Map<string, { dir: true } | { size: number, mtime: number }>>}
 */
async function snapshot(dirs) {
  const map = new Map();
  /**
   * @param {string} dir
   * @param {boolean} includeSelf 是否把 dir 自身记为目录项（快照根）
   */
  const walk = async (dir, includeSelf) => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    if (includeSelf) map.set(dir, { dir: true });
    for (const entry of entries) {
      const abs = join(dir, entry.name);
      if (entry.isDirectory()) {
        map.set(abs, { dir: true });
        await walk(abs, false);
      } else {
        const info = await stat(abs).catch(() => null);
        if (info !== null) map.set(abs, { size: info.size, mtime: Math.round(info.mtimeMs) });
      }
    }
  };
  for (const root of dirs) await walk(resolve(root), true);
  return map;
}

const before = await snapshot(roots);

// 同样的只读调用序列
const routes = makeRoutes({
  home,
  log: { info: () => {}, warn: () => {}, error: () => {} },
  registry: () => null,
});
const byPath = new Map(routes.map((route) => [route.path, route]));
const call = async (path, body = {}) => {
  const route = byPath.get(`${API_PREFIX}${path}`);
  const response = await route.fetch(new Request(`http://localhost${API_PREFIX}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  }));
  return response.json();
};
const listed = await call("list", {});
await call("stats", {});
const first = listed.value.items.find((item) => item.hasLog);
if (first !== undefined) await call("detail", { sessionId: first.sessionId });
await call("trash/list", {});

const after = await snapshot(roots);

const added = [];
const removed = [];
const changed = [];
for (const [abs, info] of after) {
  const old = before.get(abs);
  if (old === undefined) {
    added.push(abs);
    continue;
  }
  const oldIsDir = old.dir === true;
  const newIsDir = info.dir === true;
  // 目录只比存在性：两边都在就不算变化（文件增删改的是父目录 mtime，不能
  // 把父目录报成变化；文件自身已按 size/mtime 在下面单独比较）
  if (oldIsDir && newIsDir) continue;
  if (oldIsDir !== newIsDir) {
    // 同一路径由文件变目录或反过来：算变化
    changed.push({ path: abs, before: old, after: info });
    continue;
  }
  if (old.size !== info.size || old.mtime !== info.mtime) changed.push({ path: abs, before: old, after: info });
}
for (const abs of before.keys()) if (!after.has(abs)) removed.push(abs);

/** 相对 home 的展示路径（绝对路径只做内部比较）。 */
const display = (abs) => relative(home, abs) || abs;
/** 变更项的大小/时间展示；目录只标 [dir]。 */
const describe = (info) => (info.dir === true ? "[dir]" : `${info.size}B@${info.mtime}`);

console.log(`DSH_HOME = ${home}`);
console.log(`快照根：sessions / storages / archive-manager（${roots.length} 个）`);
console.log(`新增 ${added.length} / 删除 ${removed.length} / 变化 ${changed.length}`);
for (const abs of added.slice(0, 10)) console.log(`  + ${display(abs)}${after.get(abs)?.dir === true ? "/" : ""}`);
for (const abs of removed.slice(0, 10)) console.log(`  - ${display(abs)}${before.get(abs)?.dir === true ? "/" : ""}`);
for (const item of changed.slice(0, 20)) {
  console.log(`  ~ ${display(item.path)}`);
  console.log(`      ${describe(item.before)} -> ${describe(item.after)}`);
}

// 判定：发生变化的是不是本插件能写的位置？
// 统一用绝对路径 + isInside（resolve 归一化后按路径分隔符边界比较，不会被
// 同前缀的兄弟目录骗过，也不受正反斜杠/相对路径口径影响）。
const changedPaths = [...added, ...removed, ...changed.map((item) => item.path)];
const ourWrites = changedPaths.filter((abs) => isInside(pluginPrefix, abs));
console.log(`\n本插件目录内的变更：${ourWrites.length}`);
for (const abs of ourWrites.slice(0, 20)) console.log(`  ! ${display(abs)}`);
console.log(`结论：${changedPaths.length === 0
  ? "完全无变化（干净）"
  : ourWrites.length > 0
    ? "!! 本插件写了盘，需修 !!"
    : "变化全部来自本插件之外（宿主自身活动）"}`);
