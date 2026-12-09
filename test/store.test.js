// 存储层单测：workspace.json 解析、workspace 反向索引、标题缓存回落。
//
// 这层的失败模式是「静默降级」——解析不出归档集合时列表静默变空，
// 用户会以为归档丢了。所以每种畸形输入都要断言它是抛错还是降级，
// 而不是笼统地断言「不崩溃」。
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { indexSessionWorkspace, readDisplayFields, readWorkspaceState } from "../lib/store.js";
import { dropHome, makeHome, writeProjcache, writeWorkspaceState } from "./helpers.js";

test("readWorkspaceState 解析归档/置顶/workspace 归属", async () => {
  const home = await makeHome();
  try {
    await writeWorkspaceState(home, {
      workspaces: [
        { id: "ws-1", path: "D:\\proj", title: "proj", sessionIds: ["s1", "s2"] },
        { id: "ws-2", path: "D:\\other", title: "other", sessionIds: ["s3"] },
      ],
      archived: ["s1", "s3"],
      pinned: ["s2"],
    });
    const state = await readWorkspaceState(home);
    assert.deepEqual(state.archivedSessionIds, ["s1", "s3"]);
    assert.deepEqual(state.pinnedSessionIds, ["s2"]);
    assert.equal(state.workspaces.length, 2);
    assert.equal(state.defaultWorkspaceId, "ws-1");
    const byId = new Map(state.workspaces.map((ws) => [ws.id, ws]));
    assert.deepEqual(byId.get("ws-1").sessionIds, ["s1", "s2"]);
    assert.equal(byId.get("ws-2").path, "D:\\other");
  } finally {
    await dropHome(home);
  }
});

test("readWorkspaceState 对缺失文件抛 no-state（不静默返回空）", async () => {
  const home = await makeHome();
  try {
    await assert.rejects(() => readWorkspaceState(home), (error) => {
      assert.equal(error.code, "no-state");
      return true;
    });
  } finally {
    await dropHome(home);
  }
});

test("readWorkspaceState 对坏 JSON 抛 bad-state", async () => {
  const home = await makeHome();
  try {
    await mkdir(join(home, "storages"), { recursive: true });
    await writeFile(join(home, "storages", "workspace.json"), "{not json", "utf8");
    await assert.rejects(() => readWorkspaceState(home), (error) => {
      assert.equal(error.code, "bad-state");
      return true;
    });
  } finally {
    await dropHome(home);
  }
});

test("readWorkspaceState 对缺字段的结构降级为空集合而非抛错", async () => {
  const home = await makeHome();
  try {
    await mkdir(join(home, "storages"), { recursive: true });
    await writeFile(join(home, "storages", "workspace.json"), JSON.stringify({ global: {} }), "utf8");
    const state = await readWorkspaceState(home);
    assert.deepEqual(state.archivedSessionIds, []);
    assert.deepEqual(state.pinnedSessionIds, []);
    assert.deepEqual(state.workspaces, []);
    assert.equal(state.defaultWorkspaceId, null);
  } finally {
    await dropHome(home);
  }
});

test("readWorkspaceState 过滤非字符串 id（防脏数据进路径拼接）", async () => {
  const home = await makeHome();
  try {
    await mkdir(join(home, "storages"), { recursive: true });
    const raw = {
      global: { archivedSessionIds: ["ok-1", 42, null, { x: 1 }, "ok-2"], pinnedSessionIds: [7, "p1"] },
      tables: { workspaces: { "ws-1": { path: "D:\\x", title: "x", sessionIds: ["s1", 9] } } },
    };
    await writeFile(join(home, "storages", "workspace.json"), JSON.stringify(raw), "utf8");
    const state = await readWorkspaceState(home);
    assert.deepEqual(state.archivedSessionIds, ["ok-1", "ok-2"]);
    assert.deepEqual(state.pinnedSessionIds, ["p1"]);
    assert.deepEqual(state.workspaces[0].sessionIds, ["s1"]);
  } finally {
    await dropHome(home);
  }
});

test("indexSessionWorkspace 建反向索引并容忍跨 workspace 重复", async () => {
  const map = indexSessionWorkspace([
    { id: "ws-1", path: "D:\\a", title: "a", sessionIds: ["s1", "shared"] },
    { id: "ws-2", path: "D:\\b", title: "b", sessionIds: ["shared", "s2"] },
  ]);
  assert.deepEqual(map.get("s1"), { id: "ws-1", title: "a", path: "D:\\a" });
  assert.deepEqual(map.get("shared"), { id: "ws-1", title: "a", path: "D:\\a" });
  assert.deepEqual(map.get("s2"), { id: "ws-2", title: "b", path: "D:\\b" });
  assert.equal(map.has("nope"), false);
});

test("readDisplayFields 读 title.val", async () => {
  const home = await makeHome();
  try {
    await writeProjcache(home, "s1", "我的标题");
    assert.equal((await readDisplayFields(home, "s1")).title, "我的标题");
  } finally {
    await dropHome(home);
  }
});

test("readDisplayFields 在 title 缺失时回落 titleInput.first 并裁长", async () => {
  const home = await makeHome();
  try {
    const dir = join(home, "storages", "session_projcache", "sessions");
    await mkdir(dir, { recursive: true });
    const long = "首".repeat(200);
    const record = {
      version: 7,
      record: {
        rows: {
          title: {},
          titleInput: { val: { first: { text: `<system-reminder>x</system-reminder>${long}` } } },
        },
      },
    };
    await writeFile(join(dir, "s2.json"), JSON.stringify(record), "utf8");
    const title = (await readDisplayFields(home, "s2")).title;
    assert.equal(title.startsWith("首"), true);
    assert.equal(title.includes("system-reminder"), false);
    assert.equal(title.length, 121); // 120 + 省略号
  } finally {
    await dropHome(home);
  }
});

test("readDisplayFields 对缺失/损坏缓存返回 null（调用方负责回落）", async () => {
  const home = await makeHome();
  try {
    assert.equal((await readDisplayFields(home, "missing")).title, null);
    const dir = join(home, "storages", "session_projcache", "sessions");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "bad.json"), "]]", "utf8");
    assert.equal((await readDisplayFields(home, "bad")).title, null);
    await writeFile(join(dir, "empty.json"), JSON.stringify({ record: { rows: { title: { val: "   " } } } }), "utf8");
    assert.equal((await readDisplayFields(home, "empty")).title, null);
  } finally {
    await dropHome(home);
  }
});
