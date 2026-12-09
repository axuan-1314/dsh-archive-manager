// 发布元数据一致性检查：版本、更新日志、文档引用与打包清单。
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (relative) => readFileSync(join(root, relative), "utf8");

test("package.json 版本与 CHANGELOG / README 一致", () => {
  const pkg = JSON.parse(read("package.json"));
  const version = pkg.version.replace(/\./g, "\\.");
  assert.match(read("CHANGELOG.md"), new RegExp(`^## \\[${version}\\] - \\d{4}-\\d{2}-\\d{2}$`, "m"));
  assert.ok(read("README.md").includes(`当前版本：${pkg.version}`), "README 当前版本与 package.json 一致");
});

test("文档与许可证文件齐全", () => {
  const pkg = JSON.parse(read("package.json"));
  for (const file of ["README.md", "CHANGELOG.md", "LICENSE", "docs/DESIGN.md", "docs/RELEASING.md"]) {
    assert.ok(existsSync(join(root, file)), `${file} 存在`);
  }
  assert.equal(pkg.license, "MIT");
  assert.match(read("LICENSE"), /^MIT License\r?\n/);
});

test("package.json files 清单均存在", () => {
  const pkg = JSON.parse(read("package.json"));
  for (const entry of pkg.files) {
    assert.ok(existsSync(join(root, entry)), `files 引用的路径存在：${entry}`);
  }
});

test("README 引用的仓库内文档均存在", () => {
  const links = [...read("README.md").matchAll(/\]\((?!https?:|#)([^)]+)\)/g)].map((match) => match[1].split("#")[0]);
  assert.ok(links.length > 0);
  for (const link of links) {
    assert.ok(existsSync(join(root, link)), `README 引用的路径存在：${link}`);
  }
});
