// dsh-archive-manager / scripts/check.mjs —— 语法 + JSON 自检（node scripts/check.mjs）
import { readdirSync, readFileSync, statSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

// 以脚本所在仓库为根，而非当前工作目录，避免在其它目录调用时跳过全部文件。
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const skip = new Set(["node_modules", ".git"]);
function toPosix(rel) {
  return rel.split(sep).join("/");
}
function* walk(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (skip.has(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      yield* walk(full);
    } else if (entry.isFile()) {
      yield full;
    }
  }
}

let checked = 0;
for (const file of walk(root)) {
  if (/\.(?:mjs|js)$/.test(file)) {
    const result = spawnSync(process.execPath, ["--check", file], { encoding: "utf8" });
    if (result.status !== 0) {
      console.error(`syntax FAIL: ${toPosix(relative(root, file))}\n${result.stderr}`);
      process.exit(1);
    }
    checked += 1;
  } else if (file.endsWith(".json")) {
    try {
      JSON.parse(readFileSync(file, "utf8"));
    } catch (error) {
      console.error(`JSON FAIL: ${toPosix(relative(root, file))}: ${error.message}`);
      process.exit(1);
    }
    checked += 1;
  }
}
const size = statSync(join(root, "package.json")).size;
console.log(`check OK: ${checked} files (${size} B manifest)`);
