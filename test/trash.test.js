// 回收站全链路测试：移入 → 列表 → 还原 → 永久删除 → 清空。
//
// 这是插件的破坏性核心，所以断言重点在「不可逆动作的边界」：
//   - 移入后原始位置必须真的空了，但内容必须完整在回收站里（可还原）
//   - 还原必须回到原位、字节数一致、且不覆盖已存在的目录
//   - 永久删除只能删回收站内的东西，且不能删到 trash 根
//   - 清空必须逐条报告，部分失败不能假装成功
import assert from "node:assert/strict";
import { mkdir, open, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join, sep } from "node:path";
import { test } from "node:test";
import { PluginError, sessionsRoot, trashRoot } from "../lib/paths.js";
import { emptyTrash, listTrash, moveToTrash, purgeTrashed, restoreFromTrash } from "../lib/trash.js";
import { dropHome, makeHome, pathLeakVariants, readTrashMeta, withFsPatches, writeSession, writeWorkspaceState } from "./helpers.js";

/**
 * 造一个「有 1 个归档会话」的 home，返回该会话信息。
 * @param {string} home
 * @param {{ sessionId?: string, title?: string }} [opts]
 */
async function seedArchived(home, opts = {}) {
  const sessionId = opts.sessionId ?? "session-abc";
  const written = await writeSession(home, {
    sessionId,
    cwd: "D:\\proj",
    title: opts.title ?? "被归档的会话",
    bytesPadding: 2048,
  });
  await writeWorkspaceState(home, {
    workspaces: [{ id: "ws-1", path: "D:\\proj", title: "proj", sessionIds: [sessionId] }],
    archived: [sessionId],
  });
  return { sessionId, ...written };
}

const exists = (path) => stat(path).then(() => true, () => false);

/** 回收站里是否有该 id 的条目（原 lib 导出的 isTrashed 产品面零调用，收进测试）。 */
const trashedDirExists = (home, trashedId) => exists(join(trashRoot(home), trashedId));

/** 还原 staging 目录名后缀（与 lib/trash.js 的 `<destination>.restoring-<uuid>` 对应）。 */
const RESTORING_RE = /\.restoring-[0-9a-f-]{36}$/i;

/**
 * 归一化路径的末 n 段（统一分隔符，Windows 下忽略大小写）。
 * 用于在 fs 打桩里按尾部路径匹配目标：realish/realpath 可能改写盘符大小写或
 * 前缀（如 Temp 经 junction 解析），但尾部目录段稳定。
 * @param {string} path
 * @param {number} n
 * @returns {string}
 */
function pathTail(path, n) {
  const segments = String(path).replace(/[\\/]+/g, "/").split("/").filter((part) => part.length > 0);
  return segments.slice(-n).join("/").toLowerCase();
}

/** 是否为本次请求的还原 staging 路径。 */
const isRestoringPath = (path) => RESTORING_RE.test(String(path));

/** 列出 project 目录下残留的 staging 目录名（应为空）。 */
async function restoringResidue(home) {
  const projectDir = join(home, "sessions", "project-encoded");
  const names = await readdir(projectDir).catch(() => []);
  return names.filter((name) => RESTORING_RE.test(name));
}

test("moveToTrash 把目录搬走并写可还原的 meta", async () => {
  const home = await makeHome();
  try {
    const { sessionId, dir, bytes } = await seedArchived(home);
    const moved = await moveToTrash(home, sessionId, { cwd: "D:\\proj", wasArchived: true });

    assert.equal(moved.trashedId, sessionId);
    assert.equal(moved.bytes, bytes);
    assert.equal(moved.copyFallback, false);
    // 原位必须空了（真的移走，不是复制）
    assert.equal(await exists(dir), false);
    // 回收站内必须有完整内容
    const trashed = join(trashRoot(home), sessionId, "session", "session.v4.jsonl.zstd");
    assert.equal(await exists(trashed), true);
    assert.equal((await stat(trashed)).size, bytes);

    const meta = await readTrashMeta(home, sessionId);
    assert.equal(meta.sessionId, sessionId);
    assert.equal(meta.wasArchived, true);
    assert.equal(meta.bytes, bytes);
    assert.equal(meta.cwd, "D:\\proj");
    assert.equal(typeof meta.relPath, "string");
    assert.equal(meta.copyFallback, false);
    assert.equal(Number.isFinite(meta.deletedAt), true);
  } finally {
    await dropHome(home);
  }
});

test("moveToTrash 对不存在的会话抛 not-found（不造幽灵条目）", async () => {
  const home = await makeHome();
  try {
    await writeWorkspaceState(home, { archived: ["session-ghost"] });
    await assert.rejects(() => moveToTrash(home, "session-ghost"), (error) => {
      assert.equal(error.code, "not-found");
      assert.match(error.message, /has no session directory on disk/);
      return true;
    });
    assert.deepEqual((await listTrash(home)).entries, []);
  } finally {
    await dropHome(home);
  }
});

test("moveToTrash 对只有空目录（hasLog=false）的会话仍可搬走：bytes=0、可还原空目录", async () => {
  const home = await makeHome();
  try {
    const dir = join(sessionsRoot(home), "project-encoded", "session-empty");
    await mkdir(dir, { recursive: true });
    const moved = await moveToTrash(home, "session-empty", { wasArchived: true });
    assert.equal(moved.trashedId, "session-empty");
    assert.equal(moved.bytes, 0);
    assert.equal(await exists(dir), false, "空目录原位已清走");
    assert.equal(await exists(join(trashRoot(home), "session-empty", "session")), true);
    assert.equal((await readTrashMeta(home, "session-empty")).bytes, 0);

    const restored = await restoreFromTrash(home, "session-empty");
    assert.equal(restored.sessionId, "session-empty");
    assert.equal(restored.bytes, 0);
    assert.equal(await exists(dir), true, "空目录可还原回原位");
  } finally {
    await dropHome(home);
  }
});

test("moveToTrash 同 id 二次移入抛 trash-exists 且不覆盖旧条目", async () => {
  const home = await makeHome();
  try {
    const { sessionId, bytes } = await seedArchived(home);
    await moveToTrash(home, sessionId, { wasArchived: true });
    const firstMeta = await readTrashMeta(home, sessionId);

    // 重新造一个同 id 的会话目录，再移一次
    await writeSession(home, { sessionId, cwd: "D:\\proj", title: "第二个" });
    await assert.rejects(() => moveToTrash(home, sessionId, { wasArchived: true }), (error) => {
      assert.equal(error.code, "trash-exists");
      return true;
    });
    // 旧条目必须原封不动
    const stillMeta = await readTrashMeta(home, sessionId);
    assert.equal(stillMeta.bytes, bytes);
    assert.deepEqual(stillMeta, firstMeta);
  } finally {
    await dropHome(home);
  }
});

test("moveToTrash 同 id 并发只有一方成功，另一方 trash-exists（原子 mkdir 占位）", async () => {
  const home = await makeHome();
  try {
    const { sessionId, dir, bytes } = await seedArchived(home);
    // 两个并发请求同时搬同一个 id：旧实现「先查存在再 mkdir」会双双通过检查，
    // 现在用不带 recursive 的 mkdir 原子占位，只有一方拥有回收站目标目录。
    const results = await Promise.allSettled([
      moveToTrash(home, sessionId, { wasArchived: true }),
      moveToTrash(home, sessionId, { wasArchived: true }),
    ]);
    const fulfilled = results.filter((result) => result.status === "fulfilled");
    const rejected = results.filter((result) => result.status === "rejected");
    assert.equal(fulfilled.length, 1, "恰好一方成功");
    assert.equal(rejected.length, 1, "恰好一方失败");
    assert.equal(rejected[0].reason.code, "trash-exists");

    // 回收站负载存在且内容正确，没有因并发丢失
    const trashedLog = join(trashRoot(home), sessionId, "session", "session.v4.jsonl.zstd");
    assert.equal(await exists(trashedLog), true);
    assert.equal((await stat(trashedLog)).size, bytes);
    assert.equal(await exists(dir), false, "原位置必须已搬空");
    // meta 完整、条目可正常还原
    const meta = await readTrashMeta(home, sessionId);
    assert.equal(meta.bytes, bytes);
    const restored = await restoreFromTrash(home, sessionId);
    assert.equal(restored.sessionId, sessionId);
    assert.equal(restored.bytes, bytes);
    const restoredLog = join(dir, "session.v4.jsonl.zstd");
    assert.equal(await exists(restoredLog), true);
    assert.equal((await stat(restoredLog)).size, bytes);
  } finally {
    await dropHome(home);
  }
});

test("moveToTrash 拒绝非法 sessionId", async () => {
  const home = await makeHome();
  try {
    for (const bad of ["../x", "a\\b", "a/b", ""]) {
      await assert.rejects(() => moveToTrash(home, bad), PluginError);
    }
  } finally {
    await dropHome(home);
  }
});

test("moveToTrash 搬不动时不留下半成品条目（先移后用）", async () => {
  const home = await makeHome();
  try {
    const { sessionId, dir, bytes } = await seedArchived(home);
    const logPath = join(dir, "session.v4.jsonl.zstd");

    // Windows 上「目录里有一个被打开的句柄」就足以让 rename 报 EPERM
    // （已实测：rename 返回 code=EPERM，源与目标都不变）。这是真机故障
    // 形态，比 mock fs 更能证明顺序正确。
    const handle = await open(logPath, "r");
    try {
      await assert.rejects(() => moveToTrash(home, sessionId, { wasArchived: true }), (error) => {
        assert.equal(error.code, "EPERM");
        return true;
      });
    } finally {
      await handle.close();
    }

    // 0.1.0 的行为：meta.json 先写好了，回收站里留下一个「有 meta、无 session/」
    // 的假条目，之后每次重试都 409 trash-exists，用户只能先永久删除才能再试。
    // 0.1.1 的行为：回收站里什么都不留。
    assert.equal(await exists(join(trashRoot(home), sessionId)), false, "失败后回收站不得留下任何条目");
    assert.deepEqual((await listTrash(home)).entries, [], "listTrash 也必须看不见失败残留");

    // 源目录与字节数必须完好（失败是干净的，不是半截搬走）
    assert.equal(await exists(logPath), true);
    assert.equal((await stat(logPath)).size, bytes);

    // 关键回归：句柄放掉之后重试必须能成功 —— 假条目会让这一步 409
    const moved = await moveToTrash(home, sessionId, { wasArchived: true });
    assert.equal(moved.trashedId, sessionId);
    assert.equal(await exists(join(trashRoot(home), sessionId, "session", "session.v4.jsonl.zstd")), true);
  } finally {
    await dropHome(home);
  }
});

test("listTrash 对 session/ 缺失的条目给 corrupt + missing-payload", async () => {
  const home = await makeHome();
  try {
    // 正常条目作为对照组
    await writeSession(home, { sessionId: "session-a", cwd: "D:\\a", title: "A", bytesPadding: 256 });
    await moveToTrash(home, "session-a", { wasArchived: true });
    // 手工造一个「有 meta、无 payload」的历史假条目（0.1.0 的 bug 会留下这种）
    await writeSession(home, { sessionId: "session-b", cwd: "D:\\b", title: "B", bytesPadding: 256 });
    await moveToTrash(home, "session-b", { cwd: "D:\\b", wasArchived: false });
    await rm(join(trashRoot(home), "session-b", "session"), { recursive: true, force: true });

    const { entries } = await listTrash(home);
    const byId = new Map(entries.map((e) => [e.trashedId, e]));

    // 对照组：完好条目不得被误标
    assert.equal(byId.get("session-a").corrupt, false);
    assert.equal(byId.get("session-a").corruptReason, null);
    // missing-payload：meta 是好的，但条目不可还原
    assert.equal(byId.get("session-b").corrupt, true);
    assert.equal(byId.get("session-b").corruptReason, "missing-payload");
    // meta 里的信息仍要能展示出来，否则用户看不出这是什么
    assert.equal(byId.get("session-b").title, "B");
    assert.equal(byId.get("session-b").cwd, "D:\\b");

    // 不可还原的条目必须仍能被永久删除掉（别把用户卡在删不掉的状态）
    const purged = await purgeTrashed(home, "session-b");
    assert.equal(purged.deleted, true);
    assert.equal(await trashedDirExists(home, "session-b"), false);
    // 删的是缺 payload 的条目，不能因为 dirBytes 拿到 0 就报错或报负数
    assert.equal(purged.bytes >= 0, true);
    // emptyTrash 也要能一起清掉这类条目
    const emptied = await emptyTrash(home);
    assert.equal(emptied.failed.length, 0);
  } finally {
    await dropHome(home);
  }
});


test("listTrash 报字节数并按删除时间倒序", async () => {
  const home = await makeHome();
  try {
    const a = await writeSession(home, { sessionId: "session-a", cwd: "D:\\a", title: "A", bytesPadding: 1024 });
    const b = await writeSession(home, { sessionId: "session-b", cwd: "D:\\b", title: "B", bytesPadding: 4096 });
    await moveToTrash(home, "session-a", { wasArchived: false });
    // 保证 deletedAt 有差异（同一毫秒会让排序断言不稳）
    await new Promise((resolve) => setTimeout(resolve, 15));
    await moveToTrash(home, "session-b", { wasArchived: true });

    const { entries, totalBytes } = await listTrash(home);
    assert.equal(entries.length, 2);
    assert.deepEqual(entries.map((e) => e.sessionId), ["session-b", "session-a"]);
    assert.equal(entries[0].bytes, b.bytes);
    assert.equal(entries[1].bytes, a.bytes);
    assert.equal(totalBytes, a.bytes + b.bytes);
    assert.equal(entries[0].wasArchived, true);
    assert.equal(entries[0].corrupt, false);
    assert.equal(entries[0].title, "B");
  } finally {
    await dropHome(home);
  }
});

test("listTrash 对 meta 损坏的孤儿条目仍可见并标 corrupt", async () => {
  const home = await makeHome();
  try {
    await seedArchived(home);
    await moveToTrash(home, "session-abc", { wasArchived: true });
    // 破坏 meta
    await writeFile(join(trashRoot(home), "session-abc", "meta.json"), "{{", "utf8");
    const { entries } = await listTrash(home);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].corrupt, true);
    assert.equal(entries[0].sessionId, "session-abc"); // 回落到目录名
    assert.equal(entries[0].bytes > 0, true); // 无 meta 时现算
  } finally {
    await dropHome(home);
  }
});

test("listTrash 对不存在的回收站返回空而不是抛错", async () => {
  const home = await makeHome();
  try {
    assert.deepEqual(await listTrash(home), { entries: [], totalBytes: 0 });
  } finally {
    await dropHome(home);
  }
});

test("restoreFromTrash 回到原位、字节一致、meta 清掉", async () => {
  const home = await makeHome();
  try {
    const { sessionId, dir, bytes } = await seedArchived(home);
    await moveToTrash(home, sessionId, { wasArchived: true });
    const restored = await restoreFromTrash(home, sessionId);

    assert.equal(restored.sessionId, sessionId);
    assert.equal(restored.wasArchived, true);
    assert.equal(restored.bytes, bytes);
    // 原位复活且内容字节一致（还原是无损的，不是重建）
    const log = join(dir, "session.v4.jsonl.zstd");
    assert.equal(await exists(log), true);
    assert.equal((await stat(log)).size, bytes);
    // 回收站条目清掉
    assert.equal(await exists(join(trashRoot(home), sessionId)), false);
    assert.equal(await trashedDirExists(home, sessionId), false);
  } finally {
    await dropHome(home);
  }
});

test("restoreFromTrash 拒绝覆盖已存在的原位置", async () => {
  const home = await makeHome();
  try {
    const { sessionId, dir } = await seedArchived(home);
    const originalBytes = (await stat(join(dir, "session.v4.jsonl.zstd"))).size;
    await moveToTrash(home, sessionId, { wasArchived: true });
    // 原位置又冒出一个目录（模拟宿主重新创建了同 id 会话）
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "session.v4.jsonl.zstd"), "newer", "utf8");

    await assert.rejects(() => restoreFromTrash(home, sessionId), (error) => {
      assert.equal(error.code, "target-exists");
      // 公开文案不带原位置 destination 路径（正反斜杠形态与 home 都不出现）
      assert.equal(error.message, "original location already exists; refusing to overwrite");
      for (const variant of [...pathLeakVariants(home), ...pathLeakVariants(dir)]) {
        assert.equal(error.message.includes(variant), false, `target-exists 消息泄漏路径：${variant}`);
      }
      return true;
    });
    // 现存目录不得被覆盖，回收站条目也必须还在（可再试）
    assert.equal(await readFile(join(dir, "session.v4.jsonl.zstd"), "utf8"), "newer");
    assert.equal(await trashedDirExists(home, sessionId), true);
    assert.equal(originalBytes > 0, true);
  } finally {
    await dropHome(home);
  }
});

test("restoreFromTrash 对 meta 缺失/无 relPath 抛 trash-corrupt 并保留条目", async () => {
  const home = await makeHome();
  try {
    await seedArchived(home);
    await moveToTrash(home, "session-abc", { wasArchived: true });

    // 情形一：meta 完全损坏
    await writeFile(join(trashRoot(home), "session-abc", "meta.json"), "nope", "utf8");
    await assert.rejects(() => restoreFromTrash(home, "session-abc"), (error) => {
      assert.equal(error.code, "trash-corrupt");
      return true;
    });
    // 情形二：meta 合法但缺 relPath
    await writeFile(join(trashRoot(home), "session-abc", "meta.json"), JSON.stringify({ sessionId: "session-abc" }), "utf8");
    await assert.rejects(() => restoreFromTrash(home, "session-abc"), (error) => {
      assert.equal(error.code, "trash-corrupt");
      assert.match(error.message, /relPath/);
      return true;
    });
    // 两种失败都不得销毁条目
    assert.equal(await trashedDirExists(home, "session-abc"), true);
  } finally {
    await dropHome(home);
  }
});

test("restoreFromTrash 拒绝越界/绝对 relPath（forbidden-path），不动文件且不产生 sessions 外文件", async () => {
  const home = await makeHome();
  try {
    await seedArchived(home);
    await moveToTrash(home, "session-abc", { wasArchived: true });
    const metaPath = join(trashRoot(home), "session-abc", "meta.json");
    const originalMeta = await readTrashMeta(home, "session-abc");
    // 合法 relPath 是两段（项目目录键 + sessionId）
    assert.equal(originalMeta.relPath.split(/[\\/]/).filter((part) => part.length > 0).length, 2);

    const escaping = [
      "../../outside/x",
      // 绝对路径（按当前平台拼出绝对目标）
      join(home, "escape-abs", "x"),
      // Windows 风格反斜杠越界；POSIX 下用平台分隔符构造能越界的等价输入
      sep === "\\" ? "..\\..\\outside" : join("..", "..", "outside"),
      // 相对 sessions 根越出、但落在 home 之内的唯一目录，便于断言没有落盘
      join("..", "escape-rel", "x"),
      // 解析后等于 sessions 根本身也必须拒绝
      ".",
    ];
    for (const relPath of escaping) {
      await writeFile(metaPath, JSON.stringify({ ...originalMeta, relPath }), "utf8");
      await assert.rejects(() => restoreFromTrash(home, "session-abc"), (error) => {
        assert.equal(error.code, "forbidden-path", `应拒绝越界 relPath: ${relPath}`);
        return true;
      });
      // 回收站条目与 session 负载必须原封不动
      assert.equal(await trashedDirExists(home, "session-abc"), true);
      assert.equal(await exists(join(trashRoot(home), "session-abc", "session", "session.v4.jsonl.zstd")), true);
    }
    // 没有在 sessions 之外创建任何落盘目标
    assert.equal(await exists(join(home, "escape-rel")), false);
    assert.equal(await exists(join(home, "escape-abs")), false);

    // 写回合法的两段 relPath 后仍能正常还原（守卫不误伤合法路径）
    await writeFile(metaPath, JSON.stringify(originalMeta), "utf8");
    const restored = await restoreFromTrash(home, "session-abc");
    assert.equal(restored.sessionId, "session-abc");
    assert.equal(await exists(join(home, "sessions", "project-encoded", "session-abc", "session.v4.jsonl.zstd")), true);
  } finally {
    await dropHome(home);
  }
});

test("restoreFromTrash 对 meta.sessionId 非法（路径注入形态）抛 trash-corrupt 并保留条目", async () => {
  const home = await makeHome();
  try {
    await seedArchived(home);
    await moveToTrash(home, "session-abc", { wasArchived: true });
    const metaPath = join(trashRoot(home), "session-abc", "meta.json");
    const meta = await readTrashMeta(home, "session-abc");

    for (const bad of ["../evil", "a/b", "a\\b", "a b", ""]) {
      await writeFile(metaPath, JSON.stringify({ ...meta, sessionId: bad }), "utf8");
      await assert.rejects(() => restoreFromTrash(home, "session-abc"), (error) => {
        assert.equal(error.code, "trash-corrupt", `应把非法 sessionId ${JSON.stringify(bad)} 判为 trash-corrupt`);
        return true;
      });
      // 不合法就不动任何文件
      assert.equal(await trashedDirExists(home, "session-abc"), true);
      assert.equal(await exists(join(home, "sessions", "project-encoded", "session-abc")), false);
    }

    // 非字符串 sessionId 保持原回落：用 trashedId（已过 assertSessionId）
    await writeFile(metaPath, JSON.stringify({ ...meta, sessionId: 42 }), "utf8");
    const restored = await restoreFromTrash(home, "session-abc");
    assert.equal(restored.sessionId, "session-abc");
  } finally {
    await dropHome(home);
  }
});

test("restoreFromTrash 拒绝经 sessions 根内 junction/symlink 子目录穿透到根外（forbidden-path）", async (t) => {
  const home = await makeHome();
  try {
    await seedArchived(home);
    await moveToTrash(home, "session-abc", { wasArchived: true });
    const outside = join(home, "outside-link-target");
    await mkdir(outside, { recursive: true });
    const linked = await symlink(outside, join(sessionsRoot(home), "link"), "junction").then(() => true, () => false);
    if (!linked) {
      t.skip("当前平台/权限不支持创建目录 junction/symlink，跳过穿透用例");
      return;
    }
    const metaPath = join(trashRoot(home), "session-abc", "meta.json");
    const meta = await readTrashMeta(home, "session-abc");
    // 直接子项穿透与「链接下尚未存在的新子目录」穿透都必须拦截
    for (const relPath of ["link/pwned", join("link", "newdir", "pwned")]) {
      await writeFile(metaPath, JSON.stringify({ ...meta, relPath }), "utf8");
      await assert.rejects(() => restoreFromTrash(home, "session-abc"), (error) => {
        assert.equal(error.code, "forbidden-path", `应拒绝经链接穿透的 relPath: ${relPath}`);
        return true;
      });
      // sessions 根外不得出现任何文件/目录
      assert.equal(await exists(join(outside, "pwned")), false, `根外不得出现 ${relPath} 的目标`);
      assert.equal(await exists(join(outside, "newdir")), false, "根外不得创建中间目录");
      // 回收站条目与负载原封不动
      assert.equal(await trashedDirExists(home, "session-abc"), true);
      assert.equal(await exists(join(trashRoot(home), "session-abc", "session", "session.v4.jsonl.zstd")), true);
    }
    // 写回合法 meta 仍可还原：链接存在不影响正常路径
    await writeFile(metaPath, JSON.stringify(meta), "utf8");
    const restored = await restoreFromTrash(home, "session-abc");
    assert.equal(restored.sessionId, "session-abc");
    assert.equal(await exists(join(home, "sessions", "project-encoded", "session-abc", "session.v4.jsonl.zstd")), true);
  } finally {
    await dropHome(home);
  }
});

test("restoreFromTrash 允许 relPath 指向尚不存在的 project 目录（父目录回落仍在根内）", async () => {
  const home = await makeHome();
  try {
    await seedArchived(home);
    await moveToTrash(home, "session-abc", { wasArchived: true });
    const metaPath = join(trashRoot(home), "session-abc", "meta.json");
    const meta = await readTrashMeta(home, "session-abc");
    await writeFile(metaPath, JSON.stringify({ ...meta, relPath: join("fresh-project", "session-abc") }), "utf8");

    const restored = await restoreFromTrash(home, "session-abc");
    assert.equal(restored.sessionId, "session-abc");
    const log = join(home, "sessions", "fresh-project", "session-abc", "session.v4.jsonl.zstd");
    assert.equal(await exists(log), true);
    assert.equal((await stat(log)).size, meta.bytes);
  } finally {
    await dropHome(home);
  }
});

test("restoreFromTrash 在 sessions 根是 junction/symlink 时按真实根正常工作", async (t) => {
  const home = await makeHome();
  try {
    const realSessions = join(home, "real-sessions");
    await mkdir(realSessions, { recursive: true });
    const linked = await symlink(realSessions, sessionsRoot(home), "junction").then(() => true, () => false);
    if (!linked) {
      t.skip("当前平台/权限不支持创建目录 junction/symlink，跳过根链接用例");
      return;
    }

    const { sessionId, bytes } = await seedArchived(home);
    await moveToTrash(home, sessionId, { wasArchived: true });
    assert.equal(await exists(join(trashRoot(home), sessionId, "session", "session.v4.jsonl.zstd")), true);

    const restored = await restoreFromTrash(home, sessionId);
    assert.equal(restored.sessionId, sessionId);
    assert.equal(restored.bytes, bytes);
    const log = join(home, "sessions", "project-encoded", sessionId, "session.v4.jsonl.zstd");
    assert.equal(await exists(log), true);
    assert.equal((await stat(log)).size, bytes);
  } finally {
    await dropHome(home);
  }
});

test("restoreFromTrash 对不存在的条目抛 not-found", async () => {
  const home = await makeHome();
  try {
    await mkdir(trashRoot(home), { recursive: true });
    await assert.rejects(() => restoreFromTrash(home, "session-none"), (error) => {
      assert.equal(error.code, "not-found");
      return true;
    });
  } finally {
    await dropHome(home);
  }
});

test("purgeTrashed 真删回收站条目并报字节数", async () => {
  const home = await makeHome();
  try {
    const { sessionId, bytes } = await seedArchived(home);
    await moveToTrash(home, sessionId, { wasArchived: true });
    const result = await purgeTrashed(home, sessionId);

    assert.equal(result.deleted, true);
    // 回收站目录里的总字节 ≥ 日志字节（还含 meta.json）
    assert.equal(result.bytes >= bytes, true);
    assert.equal(await trashedDirExists(home, sessionId), false);
    // 原始 sessions 目录不该被复活
    assert.equal(await exists(join(home, "sessions", "project-encoded", sessionId)), false);
  } finally {
    await dropHome(home);
  }
});

test("purgeTrashed 不能指向回收站之外（即便 id 合法）", async () => {
  const home = await makeHome();
  try {
    const { sessionId } = await seedArchived(home);
    // 会话还在 sessions 下，不在回收站 —— 必须拒绝
    await assert.rejects(() => purgeTrashed(home, sessionId), (error) => {
      assert.equal(error.code, "not-found");
      return true;
    });
    // 原始日志必须完好
    assert.equal(await exists(join(home, "sessions", "project-encoded", sessionId, "session.v4.jsonl.zstd")), true);
  } finally {
    await dropHome(home);
  }
});

test("purgeTrashed 拒绝非法 id（路径注入）", async () => {
  const home = await makeHome();
  try {
    await mkdir(trashRoot(home), { recursive: true });
    for (const bad of ["..", "../..", "a/b", "a\\b"]) {
      await assert.rejects(() => purgeTrashed(home, bad), PluginError);
    }
  } finally {
    await dropHome(home);
  }
});

test("emptyTrash 逐条删除并汇总字节", async () => {
  const home = await makeHome();
  try {
    const a = await writeSession(home, { sessionId: "session-a", cwd: "D:\\a", bytesPadding: 512 });
    const b = await writeSession(home, { sessionId: "session-b", cwd: "D:\\b", bytesPadding: 512 });
    await moveToTrash(home, "session-a", {});
    await moveToTrash(home, "session-b", {});
    const result = await emptyTrash(home);

    assert.equal(result.deleted, 2);
    assert.equal(result.failed.length, 0);
    assert.equal(result.bytes >= a.bytes + b.bytes, true);
    assert.deepEqual((await listTrash(home)).entries, []);
  } finally {
    await dropHome(home);
  }
});

test("emptyTrash 对空回收站返回零值", async () => {
  const home = await makeHome();
  try {
    assert.deepEqual(await emptyTrash(home), { deleted: 0, bytes: 0, failed: [] });
  } finally {
    await dropHome(home);
  }
});

test("emptyTrash 部分失败时继续并报告失败清单", async () => {
  const home = await makeHome();
  try {
    await seedArchived(home);
    await moveToTrash(home, "session-abc", { wasArchived: true });
    // 造一个「看起来像条目但无法删除」的情况：把 session/ 换成只读文件父目录不易在 win 上模拟，
    // 改为直接塞一个不是目录的条目，purge 会因 not-found 之外的错误计入 failed 或跳过
    await writeFile(join(trashRoot(home), "stray-file"), "x", "utf8");
    const result = await emptyTrash(home);
    // stray 文件不是目录，listTrash 跳过它；真正条目必须被删掉
    assert.equal(result.deleted, 1);
    assert.deepEqual(result.failed, []);
    assert.equal(await exists(join(trashRoot(home), "session-abc")), false);
  } finally {
    await dropHome(home);
  }
});

test("emptyTrash failed 走公开错误映射（保留 code，消息不夹带内部细节）", async () => {
  const home = await makeHome();
  try {
    // 目录名不是合法 sessionId：listTrash 会列出它，purgeTrashed 的 assertSessionId 抛 PluginError
    await mkdir(join(trashRoot(home), "bad id"), { recursive: true });
    const result = await emptyTrash(home);
    assert.equal(result.deleted, 0);
    assert.equal(result.bytes, 0);
    assert.equal(result.failed.length, 1);
    assert.equal(result.failed[0].trashedId, "bad id");
    assert.equal(result.failed[0].code, "bad-request");
    assert.equal(result.failed[0].message, 'invalid sessionId: "bad id"');
  } finally {
    await dropHome(home);
  }
});

test("emptyTrash 失败时经 log.error 记录原始异常，PluginError 回执仍保留自身 code/message", async () => {
  const home = await makeHome();
  try {
    // 目录名不是合法 sessionId：listTrash 会列出它，purgeTrashed 的 assertSessionId 抛 PluginError
    await mkdir(join(trashRoot(home), "bad id"), { recursive: true });
    const errors = [];
    const log = { error: (...args) => errors.push(args), warn() {}, info() {} };
    const result = await emptyTrash(home, { log });
    assert.equal(result.deleted, 0);
    assert.equal(result.failed.length, 1);
    assert.equal(result.failed[0].trashedId, "bad id");
    assert.equal(result.failed[0].code, "bad-request");
    assert.equal(result.failed[0].message, 'invalid sessionId: "bad id"');
    // 原始异常仍进日志（消息 + error 对象），回执只给公开字段
    assert.equal(errors.length, 1);
    assert.match(String(errors[0][0]), /trash\/empty failed for 'bad id'/);
    assert.equal(errors[0][1] instanceof PluginError, true);
    assert.equal(errors[0][1].code, "bad-request");
  } finally {
    await dropHome(home);
  }
});

// ---- 跨盘（EXDEV）还原与 cleanupOwnedPath ----
//
// EXDEV 没法在单卷测试机上真实触发；这里用 withFsPatches 临时替换
// node:fs/promises 的 rename/cp/rm（syncBuiltinESMExports 同步到 lib/trash.js
// 的 ESM 命名绑定），只对本次用例的目标路径生效，其余路径一律委托原实现。
// 测试串行执行，withFsPatches 的 finally 一定恢复原函数并再次 sync。

test("restoreFromTrash 跨盘（EXDEV）回退：复制到 staging、rename 发布、destination 与源逐字节一致并清掉源", async () => {
  const home = await makeHome();
  try {
    const { sessionId, dir, bytes } = await seedArchived(home);
    const original = await readFile(join(dir, "session.v4.jsonl.zstd"));
    await moveToTrash(home, sessionId, { wasArchived: true });

    const observed = { exdev: 0, stagingRenames: [] };
    await withFsPatches({
      rename: (realRename) => async (source, destination) => {
        // 首次 rename(回收站 session/ → 原位置) 模拟跨盘 EXDEV
        if (pathTail(source, 4) === "archive-manager/trash/session-abc/session"
          && pathTail(destination, 3) === "sessions/project-encoded/session-abc") {
          observed.exdev += 1;
          throw Object.assign(new Error("simulated EXDEV"), { code: "EXDEV" });
        }
        if (isRestoringPath(source)) {
          // 发布 rename(staging → destination) 走真实实现
          observed.stagingRenames.push({ source, destination });
        }
        return await realRename(source, destination);
      },
    }, async () => {
      const restored = await restoreFromTrash(home, sessionId);
      assert.equal(restored.sessionId, sessionId);
      assert.equal(restored.wasArchived, true);
      assert.equal(restored.bytes, bytes);
    });

    assert.equal(observed.exdev, 1, "必须真的走过 EXDEV 回退分支");
    assert.equal(observed.stagingRenames.length, 1, "发布必须经 staging → destination 的 rename");
    assert.equal(pathTail(observed.stagingRenames[0].destination, 3), "sessions/project-encoded/session-abc");
    // destination 内容与源日志逐字节一致（不是空目录/截断）
    assert.deepEqual(await readFile(join(dir, "session.v4.jsonl.zstd")), original);
    // 回收站条目与目录被删掉
    assert.equal(await trashedDirExists(home, sessionId), false);
    // sessions 下没有任何 .restoring- 残留
    assert.deepEqual(await restoringResidue(home), []);
  } finally {
    await dropHome(home);
  }
});

test("restoreFromTrash EXDEV 发布时目标被占用：抛 target-exists、不覆盖已有目录、本次 staging 被清、回收站源原封不动", async () => {
  const home = await makeHome();
  try {
    const { sessionId, dir, bytes } = await seedArchived(home);
    await moveToTrash(home, sessionId, { wasArchived: true });
    const destinationMarker = join(dir, "session.v4.jsonl.zstd");

    let publishAttempts = 0;
    await withFsPatches({
      rename: (realRename) => async (source, destination) => {
        if (pathTail(source, 4) === "archive-manager/trash/session-abc/session"
          && pathTail(destination, 3) === "sessions/project-encoded/session-abc") {
          throw Object.assign(new Error("simulated EXDEV"), { code: "EXDEV" });
        }
        if (isRestoringPath(source)) {
          publishAttempts += 1;
          // 模拟并发方在发布前占住 destination（cp 到 staging 时它还不存在）
          await mkdir(destination, { recursive: true });
          await writeFile(join(destination, "session.v4.jsonl.zstd"), "concurrent", "utf8");
          throw Object.assign(new Error("simulated publish EPERM"), { code: "EPERM" });
        }
        return await realRename(source, destination);
      },
    }, async () => {
      await assert.rejects(() => restoreFromTrash(home, sessionId), (error) => {
        assert.equal(error instanceof PluginError, true);
        assert.equal(error.code, "target-exists");
        assert.equal(error.message, "original location already exists; refusing to overwrite",
          "EXDEV 发布冲突的公开文案与前置 exists 检查一致，不带 destination 路径");
        for (const variant of [...pathLeakVariants(home), ...pathLeakVariants(dir)]) {
          assert.equal(error.message.includes(variant), false, `target-exists 消息泄漏路径：${variant}`);
        }
        assert.equal(error.cleanupError, undefined, "staging 清理成功时不应挂 cleanupError");
        return true;
      });
    });

    assert.equal(publishAttempts, 1);
    // 已有 destination 未被覆盖（占用方写入的内容还在，回收站日志没混进去）
    assert.equal(await readFile(destinationMarker, "utf8"), "concurrent");
    // 本次 staging 已被清理（rm 是真实实现）
    assert.deepEqual(await restoringResidue(home), []);
    // 回收站源原封不动（条目、meta、日志都在）
    assert.equal(await trashedDirExists(home, sessionId), true);
    assert.equal(await readTrashMeta(home, sessionId).then((meta) => meta.bytes), bytes);
    assert.equal((await stat(join(trashRoot(home), sessionId, "session", "session.v4.jsonl.zstd"))).size, bytes);
  } finally {
    await dropHome(home);
  }
});

test("restoreFromTrash EXDEV 复制失败：抛原错、无 staging/destination 残留、回收站源完好", async () => {
  const home = await makeHome();
  try {
    const { sessionId, dir, bytes } = await seedArchived(home);
    await moveToTrash(home, sessionId, { wasArchived: true });

    const cpCalls = [];
    await withFsPatches({
      rename: (realRename) => async (source, destination) => {
        if (pathTail(source, 4) === "archive-manager/trash/session-abc/session"
          && pathTail(destination, 3) === "sessions/project-encoded/session-abc") {
          throw Object.assign(new Error("simulated EXDEV"), { code: "EXDEV" });
        }
        return await realRename(source, destination);
      },
      cp: () => async (source, destination) => {
        cpCalls.push({ source, destination });
        // 先落一个半成品 staging 再失败，验证失败后会清掉它
        await mkdir(destination, { recursive: true });
        await writeFile(join(destination, "partial"), "half", "utf8");
        throw Object.assign(new Error("simulated cp EPERM"), { code: "EPERM" });
      },
    }, async () => {
      await assert.rejects(() => restoreFromTrash(home, sessionId), (error) => {
        assert.equal(error.code, "EPERM", "必须抛原始复制错误而不是包装");
        assert.equal(error.message, "simulated cp EPERM");
        assert.equal(error.cleanupError, undefined, "staging 清理成功时不应挂 cleanupError");
        return true;
      });
    });

    assert.equal(cpCalls.length, 1, "只应尝试复制一次");
    assert.equal(isRestoringPath(cpCalls[0].destination), true, "cp 目标必须是本次 staging");
    assert.equal(pathTail(cpCalls[0].destination, 4).includes("project-encoded/session-abc.restoring-"), true);
    // 半成品 staging 被清、destination 不存在
    assert.deepEqual(await restoringResidue(home), []);
    assert.equal(await exists(dir), false);
    // 回收站源完好（meta + 日志）
    assert.equal(await trashedDirExists(home, sessionId), true);
    assert.equal((await readTrashMeta(home, sessionId)).bytes, bytes);
    assert.equal((await stat(join(trashRoot(home), sessionId, "session", "session.v4.jsonl.zstd"))).size, bytes);
  } finally {
    await dropHome(home);
  }
});

test("restoreFromTrash 复制失败且 staging 清理失败：原错不被掩盖并带 cleanupError，回收站源完好", async () => {
  const home = await makeHome();
  try {
    const { sessionId, dir, bytes } = await seedArchived(home);
    await moveToTrash(home, sessionId, { wasArchived: true });
    const cleanupError = Object.assign(new Error("simulated staging rm EPERM"), { code: "EPERM" });
    let rmAttempts = 0;

    await withFsPatches({
      rename: (realRename) => async (source, destination) => {
        if (pathTail(source, 4) === "archive-manager/trash/session-abc/session"
          && pathTail(destination, 3) === "sessions/project-encoded/session-abc") {
          throw Object.assign(new Error("simulated EXDEV"), { code: "EXDEV" });
        }
        return await realRename(source, destination);
      },
      cp: () => async (source, destination) => {
        await mkdir(destination, { recursive: true });
        await writeFile(join(destination, "partial"), "half", "utf8");
        throw Object.assign(new Error("simulated cp EPERM"), { code: "EPERM" });
      },
      rm: (realRm) => async (path, options) => {
        if (isRestoringPath(path)) {
          rmAttempts += 1;
          throw cleanupError;
        }
        return await realRm(path, options);
      },
    }, async () => {
      let caught = null;
      try {
        await restoreFromTrash(home, sessionId);
      } catch (error) {
        caught = error;
      }
      assert.notEqual(caught, null, "必须抛错");
      assert.equal(caught.code, "EPERM", "原错不能被清理失败掩盖");
      assert.equal(caught.message, "simulated cp EPERM");
      assert.equal(caught.cleanupError, cleanupError, "清理失败必须挂在原错的 cleanupError 上");
    });

    assert.equal(rmAttempts, 1, "只应尝试清理本次 staging 一次");
    // staging 清理失败会留在盘上（这正是 cleanupError 必须进日志的原因）
    assert.equal((await restoringResidue(home)).length, 1);
    assert.equal(await exists(dir), false, "destination 不得出现");
    // 回收站源完好（meta + 日志）
    assert.equal(await trashedDirExists(home, sessionId), true);
    assert.equal((await readTrashMeta(home, sessionId)).bytes, bytes);
    assert.equal((await stat(join(trashRoot(home), sessionId, "session", "session.v4.jsonl.zstd"))).size, bytes);
  } finally {
    await dropHome(home);
  }
});

test("moveToTrash 清理本次 target 失败时把 cleanupError 挂到原错上（原错不被掩盖、源完好）", async () => {
  const home = await makeHome();
  try {
    const { sessionId, dir, bytes } = await seedArchived(home);
    const renameError = Object.assign(new Error("simulated rename EPERM"), { code: "EPERM" });
    const cleanupError = Object.assign(new Error("simulated target rm EPERM"), { code: "EPERM" });
    let rmAttempts = 0;

    await withFsPatches({
      rename: (realRename) => async (source, destination) => {
        if (pathTail(source, 3) === "sessions/project-encoded/session-abc"
          && pathTail(destination, 4) === "archive-manager/trash/session-abc/session") {
          throw renameError;
        }
        return await realRename(source, destination);
      },
      rm: (realRm) => async (path, options) => {
        if (pathTail(path, 3) === "archive-manager/trash/session-abc") {
          rmAttempts += 1;
          throw cleanupError;
        }
        return await realRm(path, options);
      },
    }, async () => {
      let caught = null;
      try {
        await moveToTrash(home, sessionId, { wasArchived: true });
      } catch (error) {
        caught = error;
      }
      assert.equal(caught, renameError, "必须原样抛回 rename 错误");
      assert.equal(caught.cleanupError, cleanupError, "target 清理失败挂在原错 cleanupError 上");
      assert.equal(caught.code, "EPERM");
    });

    assert.equal(rmAttempts, 1);
    // target 清理失败会留下空目录（无 meta，listTrash 视为 corrupt 孤儿），源完好
    assert.equal(await trashedDirExists(home, sessionId), true);
    assert.equal(await exists(join(trashRoot(home), sessionId, "meta.json")), false);
    assert.equal((await stat(join(dir, "session.v4.jsonl.zstd"))).size, bytes);
  } finally {
    await dropHome(home);
  }
});

test("完整往返：移入 → 还原 → 再移入 → 永久删除", async () => {
  const home = await makeHome();
  try {
    const { sessionId, dir, bytes } = await seedArchived(home);
    // 第一轮：软删 + 还原
    await moveToTrash(home, sessionId, { wasArchived: true });
    await restoreFromTrash(home, sessionId);
    assert.equal((await stat(join(dir, "session.v4.jsonl.zstd"))).size, bytes);
    // 第二轮：软删 + 永久删
    await moveToTrash(home, sessionId, { wasArchived: true });
    const purged = await purgeTrashed(home, sessionId);
    assert.equal(purged.deleted, true);
    // 彻底不在了
    assert.equal(await exists(dir), false);
    assert.equal(await exists(join(trashRoot(home), sessionId)), false);
  } finally {
    await dropHome(home);
  }
});
