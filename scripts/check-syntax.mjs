// 语法自检：枚举仓库内全部 JS/MJS 源文件，逐个跑 `node --check`。
//
// 为什么用脚本而不是 package.json 里手写一长串 `node --check ...`：
// 手写列表新增文件时容易漏（且容易漏掉 scripts/ 自身与测试）；枚举口径
// 固定为 lib/*.js、client.js、scripts/*.mjs、test/*.js、test/*.mjs，不递归、
// 不扫临时目录，路径全部基于脚本自身位置（import.meta.dirname）解析仓库根。
//
// 用法：node scripts/check-syntax.mjs  或  npm run check
// 退出码 0 = 全部通过并输出汇总；1 = 任一文件不通过（打印其 stderr）。
import { spawnSync } from "node:child_process";
import { readdir } from "node:fs/promises";
import { join, resolve } from "node:path";

const repoRoot = resolve(import.meta.dirname, "..");

/**
 * 列出目录下指定后缀的文件（仅一层、仅普通文件；目录不存在返回空数组）。
 * @param {string} dir
 * @param {string[]} suffixes
 * @returns {Promise<string[]>}
 */
async function listBySuffixes(dir, suffixes) {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((entry) => entry.isFile() && suffixes.some((suffix) => entry.name.endsWith(suffix)))
    .map((entry) => entry.name)
    .sort();
}

/**
 * 枚举待检查文件（相对仓库根），分组仅用于汇总输出。
 * @returns {Promise<Array<{ group: string, files: string[] }>>}
 */
async function collectFiles() {
  const libJs = await listBySuffixes(join(repoRoot, "lib"), [".js"]);
  const scriptMjs = await listBySuffixes(join(repoRoot, "scripts"), [".mjs"]);
  const testJs = await listBySuffixes(join(repoRoot, "test"), [".js", ".mjs"]);
  return [
    { group: "lib", files: libJs.map((name) => join("lib", name)) },
    { group: "client.js", files: ["client.js"] },
    { group: "scripts", files: scriptMjs.map((name) => join("scripts", name)) },
    { group: "test", files: testJs.map((name) => join("test", name)) },
  ];
}

const groups = await collectFiles();
const failures = [];
let checked = 0;

for (const group of groups) {
  for (const relPath of group.files) {
    const absPath = join(repoRoot, relPath);
    const result = spawnSync(process.execPath, ["--check", absPath], { encoding: "utf8" });
    checked += 1;
    if (result.error !== undefined) {
      failures.push({ relPath, output: String(result.error.message ?? result.error) });
    } else if (result.status !== 0) {
      const stderr = (result.stderr ?? "").trim();
      const stdout = (result.stdout ?? "").trim();
      failures.push({ relPath, output: stderr.length > 0 ? stderr : stdout });
    }
  }
}

if (failures.length === 0) {
  const summary = groups.map((group) => `${group.group} ${group.files.length}`).join(" / ");
  console.log(`语法检查通过：${checked} 个文件（${summary}）`);
  process.exit(0);
}

console.error(`语法检查失败：${failures.length}/${checked} 个文件`);
for (const failure of failures) {
  console.error(`\n✗ ${failure.relPath}`);
  if (failure.output.length > 0) console.error(failure.output);
}
process.exit(1);
