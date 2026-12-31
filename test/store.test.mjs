// 存储层单测：workspace.json 解析、workspace 反向索引、标题缓存回落。
//
// 这层的失败模式是「静默降级」——解析不出归档集合时列表静默变空，
// 用户会以为归档丢了。所以每种畸形输入都要断言它是抛错还是降级，
// 而不是笼统地"不崩就行"。
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { indexSessionWorkspace, readDisplayFields, readWorkspaceState } from "../lib/store.js";
import { dropHome, makeHome, pathLeakVariants, withFsPatches, writeProjcache, writeWorkspaceState, writeWorkspaceStateV3 } from "./helpers.js";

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
      // 公开文案不含盘上路径与原始 fs message；原始错误挂在 cause 上供日志
      assert.equal(error.message, "cannot read workspace state; details in the host log");
      assert.equal(error.cause?.code, "ENOENT");
      for (const variant of pathLeakVariants(home)) {
        assert.equal(error.message.includes(variant), false, `no-state 消息泄漏路径形态：${variant}`);
      }
      return true;
    });
  } finally {
    await dropHome(home);
  }
});

test("readWorkspaceState 不可读（EACCES，原始 message 带路径）时 no-state 仍不含路径且 cause 保留原错", async () => {
  const home = await makeHome();
  try {
    await writeWorkspaceState(home, { archived: [] });
    const workspacePath = join(home, "storages", "workspace.json");
    const rawError = Object.assign(
      new Error(`EACCES: permission denied, open '${workspacePath}'`),
      { code: "EACCES" },
    );
    await withFsPatches({
      readFile: (realReadFile) => async (target, ...rest) => {
        if (String(target) === workspacePath) throw rawError;
        return await realReadFile(target, ...rest);
      },
    }, async () => {
      await assert.rejects(() => readWorkspaceState(home), (error) => {
        assert.equal(error.code, "no-state");
        assert.equal(error.message, "cannot read workspace state; details in the host log");
        assert.equal(error.cause, rawError, "原始 fs 错误挂在 cause 上供宿主日志记录");
        for (const variant of [...pathLeakVariants(home), ...pathLeakVariants(workspacePath)]) {
          assert.equal(error.message.includes(variant), false, `no-state 消息泄漏路径形态：${variant}`);
        }
        assert.equal(error.message.includes("permission denied"), false, "不转发原始 fs message");
        return true;
      });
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
      assert.equal(error.message, "workspace state is not valid JSON; details in the host log");
      assert.equal(error.cause instanceof SyntaxError, true, "原始 JSON 解析错误挂在 cause 上");
      for (const variant of pathLeakVariants(home)) {
        assert.equal(error.message.includes(variant), false);
      }
      return true;
    });
  } finally {
    await dropHome(home);
  }
});

test("readWorkspaceState 兼容 v3：workspace 无 path，主目录取 environments 首个有效 dir 资源", async () => {
  const home = await makeHome();
  try {
    await writeWorkspaceStateV3(home, {
      workspaces: [
        {
          id: "ws-v3",
          title: "v3 项目",
          sessionIds: ["s1", "s2"],
          resources: [
            { kind: "other", path: "D:\\not-a-dir" },
            { kind: "dir", path: "" },
            { kind: "dir", path: 42 },
            null,
            { kind: "dir", path: "D:\\proj-node" },
            { kind: "dir", path: "D:\\second-dir" },
          ],
        },
      ],
      archived: ["s1"],
      pinned: ["s2"],
    });
    const state = await readWorkspaceState(home);
    assert.deepEqual(state.archivedSessionIds, ["s1"]);
    assert.deepEqual(state.pinnedSessionIds, ["s2"]);
    assert.equal(state.workspaces.length, 1);
    assert.equal(state.workspaces[0].id, "ws-v3");
    assert.equal(state.workspaces[0].path, "D:\\proj-node");
    assert.deepEqual(state.workspaces[0].sessionIds, ["s1", "s2"]);
    assert.equal(state.defaultWorkspaceId, "ws-v3");
    // 反向索引透传解析后的主目录
    const map = indexSessionWorkspace(state.workspaces);
    assert.equal(map.get("s1").path, "D:\\proj-node");
    assert.equal(map.get("s2").path, "D:\\proj-node");
  } finally {
    await dropHome(home);
  }
});

test("readWorkspaceState 对 v3 缺失/畸形 environments 不抛异常，path 降级为空串", async () => {
  const home = await makeHome();
  try {
    const cases = [
      ["environments 整表缺席", {
        environments: null,
        workspaces: [{ id: "ws", title: "t", sessionIds: ["s"], path: "D:\\x" }],
      }],
      ["defaultEnvironmentId 指向不存在的环境", {
        workspaces: [{ id: "ws", title: "t", sessionIds: ["s"], environmentId: "env-missing" }],
      }],
      ["defaultEnvironmentId 非字符串", {
        workspaces: [{ id: "ws", title: "t", sessionIds: ["s"], environmentId: 7, path: "D:\\x" }],
      }],
      ["defaultEnvironmentId 为空字符串", {
        workspaces: [{ id: "ws", title: "t", sessionIds: ["s"], environmentId: "" }],
        environments: { "": { resources: [{ kind: "dir", path: "D:\\x" }] } },
      }],
      ["environment 记录为 null", {
        workspaces: [{ id: "ws", title: "t", sessionIds: ["s"] }],
        environments: { "env-ws": null },
      }],
      ["resources 不是数组", {
        workspaces: [{ id: "ws", title: "t", sessionIds: ["s"], resources: { 0: { kind: "dir", path: "D:\\x" } } }],
      }],
      ["resources 里没有有效 dir 资源", {
        workspaces: [{
          id: "ws",
          title: "t",
          sessionIds: ["s"],
          resources: [null, "x", { kind: "link", path: "D:\\x" }, { kind: "dir", path: "" }, { kind: "dir" }],
        }],
      }],
    ];
    for (const [label, fixture] of cases) {
      await writeWorkspaceStateV3(home, fixture);
      const state = await readWorkspaceState(home);
      assert.equal(state.workspaces.length, 1, label);
      assert.equal(state.workspaces[0].path, "", label);
      assert.deepEqual(state.workspaces[0].sessionIds, ["s"], label);
    }
  } finally {
    await dropHome(home);
  }
});

test("readWorkspaceState 对 v3 非对象 environments（数组/字符串/数字）当作无环境表，path 降级为空串", async () => {
  const home = await makeHome();
  try {
    const cases = [
      // 数组带同名下标：若被当成对象，env id "0" 会解析出目录，所以这里能真正验证数组被排除
      ["数组", "0", [{ resources: [{ kind: "dir", path: "D:\\from-array" }] }]],
      ["字符串", "env-ws", "env-ws"],
      ["数字", "env-ws", 7],
    ];
    for (const [label, environmentId, environments] of cases) {
      const raw = {
        unit: { name: "workspace", version: 3 },
        tables: {
          workspaces: { ws: { title: "t", defaultEnvironmentId: environmentId, sessionIds: ["s"] } },
          environments,
        },
      };
      await mkdir(join(home, "storages"), { recursive: true });
      await writeFile(join(home, "storages", "workspace.json"), JSON.stringify(raw), "utf8");
      const state = await readWorkspaceState(home);
      assert.equal(state.workspaces.length, 1, label);
      assert.equal(state.workspaces[0].path, "", label);
      assert.deepEqual(state.workspaces[0].sessionIds, ["s"], label);
    }
  } finally {
    await dropHome(home);
  }
});

test("readWorkspaceState 在 v2 record.path 与 v3 environments 并存时优先取 record.path", async () => {
  const home = await makeHome();
  try {
    await mkdir(join(home, "storages"), { recursive: true });
    const raw = {
      unit: { name: "workspace", version: 3 },
      global: { defaultWorkspaceId: "ws" },
      tables: {
        workspaces: {
          ws: { title: "t", path: "D:\\legacy-path", defaultEnvironmentId: "env-ws", sessionIds: ["s"] },
        },
        environments: {
          "env-ws": { resources: [{ kind: "dir", path: "D:\\env-dir" }] },
        },
      },
    };
    await writeFile(join(home, "storages", "workspace.json"), JSON.stringify(raw), "utf8");
    const state = await readWorkspaceState(home);
    assert.equal(state.workspaces.length, 1);
    assert.equal(state.workspaces[0].path, "D:\\legacy-path");
    assert.equal(state.defaultWorkspaceId, "ws");
  } finally {
    await dropHome(home);
  }
});

test("readWorkspaceState 对 v3 defaultEnvironmentId 非字符串且无 record.path 时 path 为空串", async () => {
  const home = await makeHome();
  try {
    await mkdir(join(home, "storages"), { recursive: true });
    const raw = {
      unit: { name: "workspace", version: 3 },
      tables: {
        workspaces: { ws: { title: "t", defaultEnvironmentId: 7, sessionIds: ["s"] } },
        // 数值 id 不做字符串强转：即便对象里有同名键 "7" 也不能命中
        environments: { "7": { resources: [{ kind: "dir", path: "D:\\x" }] } },
      },
    };
    await writeFile(join(home, "storages", "workspace.json"), JSON.stringify(raw), "utf8");
    const state = await readWorkspaceState(home);
    assert.equal(state.workspaces.length, 1);
    assert.equal(state.workspaces[0].path, "");
  } finally {
    await dropHome(home);
  }
});

test("readWorkspaceState 对缺字段的结构降级为空集合而非崩", async () => {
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
