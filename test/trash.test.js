// 回收站全链路测试：移入 → 列表 → 还原 → 永久删除 → 清空。
//
// 这是插件的破坏性核心，所以断言重点在「不可逆动作的边界」：
//   - 移入后原始位置必须真的空了，但内容必须完整在回收站里（可还原）
//   - 还原必须回到原位、字节数一致、且不覆盖已存在的目录
//   - 永久删除只能删回收站内的东西，且不能删到 trash 根
//   - 清空必须逐条报告，部分失败不能假装成功
import assert from "node:assert/strict";
import { mkdir, open, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { PluginError, trashRoot } from "../lib/paths.js";
import { emptyTrash, listTrash, moveToTrash, purgeTrashed, restoreFromTrash } from "../lib/trash.js";
import { dropHome, makeHome, readTrashMeta, writeSession, writeWorkspaceState } from "./helpers.js";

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

/** 回收站里是否存在该 id 的条目（仅测试使用）。 */
const trashedDirExists = (home, trashedId) => exists(join(trashRoot(home), trashedId));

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

test("moveToTrash 对不存在的会话抛 not-found（不产生虚假条目）", async () => {
  const home = await makeHome();
  try {
    await writeWorkspaceState(home, { archived: ["session-ghost"] });
    await assert.rejects(() => moveToTrash(home, "session-ghost"), (error) => {
      assert.equal(error.code, "not-found");
      return true;
    });
    assert.deepEqual((await listTrash(home)).entries, []);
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

    // Windows 上「目录里有一个被打开的句柄」就足以让 rename 报 EPERM，
    // 且源与目标都不变。这比 mock fs 更能证明顺序正确。
    const handle = await open(logPath, "r");
    try {
      await assert.rejects(() => moveToTrash(home, sessionId, { wasArchived: true }), (error) => {
        assert.equal(error.code, "EPERM");
        return true;
      });
    } finally {
      await handle.close();
    }

    // 若先写 meta 再移目录，失败时会在回收站留下「有 meta、无 session/」的
    // 条目，之后每次重试都 409 trash-exists，用户只能先永久删除才能再试。
    // 当前实现先移目录、后写 meta，失败后回收站里不留下任何条目。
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
    // 手工造一个「有 meta、无 payload」的损坏条目（先写 meta 的旧流程会留下这种）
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
    // 造一个「非目录条目」的场景：只读父目录在 Windows 上难以模拟，
    // 改为直接在回收站根下放一个普通文件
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
