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
  const changelog = read("CHANGELOG.md");
  assert.match(changelog, new RegExp(`^## \\[${version}\\] - \\d{4}-\\d{2}-\\d{2}$`, "m"));
  assert.doesNotMatch(changelog, /##\s*未发布/, "发布前应把「未发布」并入具体版本");
  const readme = read("README.md");
  assert.ok(readme.includes(`当前版本：${pkg.version}`), "README 当前版本与 package.json 一致");
  assert.ok(readme.includes(`dsh-archive-manager-${pkg.version}.tgz`), "README 安装包名应对应当前版本");
  assert.ok(readme.includes(`dsh-archive-manager-${pkg.version}.zip`), "README 源码包名应对应当前版本");
  const readmeEn = read("README.en.md");
  assert.ok(readmeEn.includes(`Current version: ${pkg.version}`), "README.en 当前版本与 package.json 一致");
  assert.ok(readmeEn.includes(`dsh-archive-manager-${pkg.version}.tgz`), "README.en 安装包名应对应当前版本");
  assert.ok(readmeEn.includes(`dsh-archive-manager-${pkg.version}.zip`), "README.en 源码包名应对应当前版本");
});

test("文档与许可证文件齐全", () => {
  const pkg = JSON.parse(read("package.json"));
  for (const file of ["README.md", "README.en.md", "CHANGELOG.md", "LICENSE", "docs/DESIGN.md", "docs/RELEASING.md", "scripts/check.mjs"]) {
    assert.ok(existsSync(join(root, file)), `${file} 存在`);
  }
  assert.equal(pkg.license, "MIT");
  assert.match(read("LICENSE"), /^MIT License\r?\n/);
});

test("package.json 入口、脚本与 files 清单均存在", () => {
  const pkg = JSON.parse(read("package.json"));
  for (const entry of pkg.files) {
    assert.ok(existsSync(join(root, entry)), `files 引用的路径存在：${entry}`);
  }
  for (const [key, rel] of Object.entries(pkg.exports ?? {})) {
    if (rel.includes("*")) continue;
    assert.ok(existsSync(join(root, rel)), `exports[${key}] 指向的文件存在：${rel}`);
  }
  assert.match(pkg.scripts.check, /scripts\/check\.mjs/, "check 脚本应调用 scripts/check.mjs");
  assert.match(pkg.scripts.test, /scripts\/check\.mjs/, "test 脚本应先运行 scripts/check.mjs");
});

test("README 与 README.en 引用的仓库内文档均存在", () => {
  for (const file of ["README.md", "README.en.md"]) {
    const links = [...read(file).matchAll(/\]\((?!https?:|#)([^)]+)\)/g)].map((match) => match[1].split("#")[0]);
    assert.ok(links.length > 0, `${file} 应包含仓库内文档链接`);
    for (const link of links) {
      assert.ok(existsSync(join(root, link)), `${file} 引用的路径存在：${link}`);
    }
  }
});
