// 路径守卫的单测。
//
// 这是安全边界：所有 fs.rm 都经过 assertInsideTrash。这里既验证它拦住
// 越界路径，也验证它不会误伤合法路径（后者同样重要——太严会让插件不可用）。
import assert from "node:assert/strict";
import { mkdir, realpath, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import {
  PluginError,
  assertInsideTrash,
  assertSessionId,
  isInside,
  pluginRoot,
  toPublicError,
  trashRoot,
} from "../lib/paths.js";
import { dropHome, makeHome } from "./helpers.js";

test("isInside 不被同前缀兄弟目录骗过", () => {
  // 关键回归：裸 startsWith 会把 C:\a\b2 判成在 C:\a\b 内
  assert.equal(isInside("C:\\a\\b", "C:\\a\\b2"), false);
  assert.equal(isInside("C:\\a\\b", "C:\\a\\b\\c"), true);
  assert.equal(isInside("C:\\a\\b", "C:\\a\\b"), true);
  assert.equal(isInside("/x/y", "/x/y/z"), true);
  assert.equal(isInside("/x/y", "/x/yz"), false);
});

test("assertSessionId 接受宿主形态，拒绝路径注入", () => {
  assert.equal(assertSessionId("session-1a2b3c"), "session-1a2b3c");
  assert.equal(assertSessionId("abc_DEF-123"), "abc_DEF-123");
  for (const bad of ["../etc", "a/b", "a\\b", "a.b", "", "a b", "c:", null, 42, undefined, "x".repeat(129)]) {
    assert.throws(() => assertSessionId(bad), PluginError, `应当拒绝 ${JSON.stringify(bad)}`);
  }
});

test("pluginRoot/trashRoot 落在 DSH_HOME 之下", () => {
  const home = "C:\\home";
  assert.equal(pluginRoot(home), join(home, "archive-manager"));
  assert.equal(trashRoot(home), join(home, "archive-manager", "trash"));
});

test("assertInsideTrash 放行回收站内的合法目标", async () => {
  const home = await makeHome();
  try {
    const entry = join(trashRoot(home), "session-abc");
    await mkdir(entry, { recursive: true });
    const resolved = await assertInsideTrash(home, entry);
    assert.equal(resolved, await realpath(entry));
  } finally {
    await dropHome(home);
  }
});

test("assertInsideTrash 对回收站内不存在的子路径也能归一化比较（8.3 短路径回归）", async () => {
  const home = await makeHome();
  try {
    await mkdir(trashRoot(home), { recursive: true });
    const missing = join(trashRoot(home), "session-missing");
    const resolved = await assertInsideTrash(home, missing);
    assert.equal(resolved, await realpath(trashRoot(home)).then((root) => join(root, "session-missing")));
  } finally {
    await dropHome(home);
  }
});

test("assertInsideTrash 拒绝回收站之外的路径", async () => {
  const home = await makeHome();
  try {
    await mkdir(trashRoot(home), { recursive: true });
    const outside = join(home, "sessions", "p", "session-abc");
    await mkdir(outside, { recursive: true });
    await assert.rejects(() => assertInsideTrash(home, outside), (error) => {
      assert.equal(error.code, "forbidden-path");
      return true;
    });
    // 同前缀兄弟目录同样必须拒绝
    await assert.rejects(() => assertInsideTrash(home, join(home, "archive-manager", "trash2")), PluginError);
  } finally {
    await dropHome(home);
  }
});

test("assertInsideTrash 拒绝把回收站根自身当目标", async () => {
  const home = await makeHome();
  try {
    await mkdir(trashRoot(home), { recursive: true });
    await assert.rejects(() => assertInsideTrash(home, trashRoot(home)), (error) => {
      assert.equal(error.code, "forbidden-path");
      assert.match(error.message, /trash root/);
      return true;
    });
  } finally {
    await dropHome(home);
  }
});

test("assertInsideTrash 拦住经由符号链接的越界", async () => {
  const home = await makeHome();
  try {
    const outside = join(home, "outside");
    await mkdir(outside, { recursive: true });
    await writeFile(join(outside, "precious.txt"), "keep", "utf8");
    await mkdir(pluginRoot(home), { recursive: true });
    // trash 本身做成指向外部的链接：realpath 后必须被识别为越界
    await symlink(outside, trashRoot(home), "junction").catch(() => null);
    const target = join(trashRoot(home), "session-x");
    const rejected = await assertInsideTrash(home, target).then(() => false, () => true);
    assert.equal(rejected, true, "指向外部的 trash 链接不得被当成容器");
    // 外部文件必须仍在
    const { readFile } = await import("node:fs/promises");
    assert.equal(await readFile(join(outside, "precious.txt"), "utf8"), "keep");
  } finally {
    await dropHome(home);
  }
});

test("toPublicError 透传 PluginError 的 code/message，其余异常归 internal 通用文案", () => {
  const plugin = new PluginError("forbidden-path", "refusing to touch a path outside the plugin trash directory");
  assert.deepEqual(toPublicError(plugin), {
    code: "forbidden-path",
    message: "refusing to touch a path outside the plugin trash directory",
  });
  // 非 PluginError（例如 fs 的 EPERM 带绝对路径）一律只给通用文案，细节留日志
  const fsError = new Error("EPERM: operation not permitted, rename 'C:\\Users\\x\\.dsh\\sessions\\p\\s'");
  assert.deepEqual(toPublicError(fsError), {
    code: "internal",
    message: "internal error (details in the host log)",
  });
  assert.deepEqual(toPublicError("boom"), {
    code: "internal",
    message: "internal error (details in the host log)",
  });
});

test("PluginError 携带 code 与附加字段", () => {
  const error = new PluginError("bad-request", "nope", { field: "sessionId" });
  assert.equal(error.code, "bad-request");
  assert.equal(error.field, "sessionId");
  assert.equal(error instanceof Error, true);
  assert.equal(error.name, "PluginError");
});

