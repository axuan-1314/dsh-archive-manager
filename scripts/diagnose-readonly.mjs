// 诊断：只读调用改变了哪些文件。
//
// 只读调用前后，文件变化可能有两种来源，必须分清：
//   (a) 本插件写了盘 —— 严重缺陷，必须修复
//   (b) 宿主自身正在运行（活跃会话持续追加日志）—— 与插件无关
// 这个脚本按文件逐项比对前后状态，列出变化的文件并判断归属。
import { createHash } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { API_PREFIX, makeRoutes } from "../lib/api.js";

const home = process.env.DSH_HOME ?? join(homedir(), ".dsh");
const roots = [join(home, "sessions"), join(home, "storages")];

/**
 * 建 (相对路径 → {size, mtime}) 表。
 * @param {string[]} dirs
 * @returns {Promise<Map<string, { size: number, mtime: number }>>}
 */
async function snapshot(dirs) {
  const map = new Map();
  /**
   * @param {string} dir
   * @param {string} base
   */
  const walk = async (dir, base) => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const rel = join(base, entry.name);
      const abs = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(abs, rel);
      } else {
        const info = await stat(abs).catch(() => null);
        if (info !== null) map.set(rel, { size: info.size, mtime: Math.round(info.mtimeMs) });
      }
    }
  };
  for (const root of dirs) await walk(root, root);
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
for (const [rel, info] of after) {
  const old = before.get(rel);
  if (old === undefined) added.push(rel);
  else if (old.size !== info.size || old.mtime !== info.mtime) changed.push({ rel, before: old, after: info });
}
for (const rel of before.keys()) if (!after.has(rel)) removed.push(rel);

console.log(`新增 ${added.length} / 删除 ${removed.length} / 变化 ${changed.length}`);
for (const rel of added.slice(0, 10)) console.log(`  + ${rel}`);
for (const rel of removed.slice(0, 10)) console.log(`  - ${rel}`);
for (const item of changed.slice(0, 20)) {
  console.log(`  ~ ${item.rel}`);
  console.log(`      ${item.before.size}B@${item.before.mtime} -> ${item.after.size}B@${item.after.mtime}`);
}

// 判定：发生变化的是不是本插件能写的位置？
const pluginPrefix = join(home, "archive-manager");
const ourWrites = [...added, ...removed, ...changed.map((c) => c.rel)].filter((rel) => rel.startsWith(pluginPrefix));
console.log(`\n本插件目录内的变更：${ourWrites.length}`);
console.log(`结论：${[...added, ...removed, ...changed].length === 0
  ? "完全无变化（干净）"
  : ourWrites.length > 0
    ? "!! 本插件写了盘，需修 !!"
    : "变化全部来自本插件之外（宿主自身活动）"}`);
