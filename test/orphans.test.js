// orphans/remove 契约测试：只摘「记录还在、日志已经没了」的残项 ——
// 归档孤儿（在归档集合里、盘上没日志）与工作区鬼影槽位（在 workspace 的
// sessionIds 里、不在归档集合、盘上没日志）。
//
// 测试重点放在：
//   ① 有日志的会话绝不被误摘；② 没有回收站负载的条目一个字节都不搬；
//   ③ confirm / registry / id 校验都在写之前；④ 逐条失败如实回报；
//   ⑤ 归档孤儿的负载还在回收站时：先永久删负载再摘记录与槽位（不可恢复）；
//   ⑥ 纯鬼影槽位的负载在回收站时仍跳过（还原路径依赖归档态与槽位）。
import assert from "node:assert/strict";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { API_PREFIX, makeRoutes } from "../lib/api.js";
import { trashRoot } from "../lib/paths.js";
import { dropHome, makeHome, writeProjcache, writeSession, writeWorkspaceState } from "./helpers.js";

const ALL_IDS = ["session-orphan-a", "session-orphan-b", "session-with-log"];

/**
 * 读改写夹具 workspace.json（假 registry 的写路径：保结构，只动需要的字段）。
 * @param {string} home
 * @param {(state: object) => void} fn
 */
async function mutateStateFile(home, fn) {
  const path = join(home, "storages", "workspace.json");
  const raw = JSON.parse(await readFile(path, "utf8"));
  fn(raw);
  await writeFile(path, JSON.stringify(raw, null, 2), "utf8");
}

/**
 * 假 registry：unarchiveSession / detachSession 都会真的回写 workspace.json，
 * 这样 value.archivedSessionIds 读到的是盘上真值，而不是内存桩的幻象。
 * entity.detachSession 模拟宿主 WorkspaceEntity 的同名方法（宿主每次
 * mutate 都走串行化写盘，这里直接改文件等价）。
 * @param {string} home
 * @param {{ withoutRegistry?: boolean, failUnarchive?: boolean, noEntities?: boolean, archived?: string[] }} [opts]
 *   archived 是假 registry 内存里的归档集合初值（缺省 ALL_IDS）；需要断言
 *   unarchive 后回执集合时传与 workspace.json 一致的列表。
 */
function harness(home, opts = {}) {
  const calls = [];
  // 原地改这个数组：测试会解构拿到它的引用，重新赋值会让那份快照永远停在初始值。
  const archived = (opts.archived ?? ALL_IDS).slice();
  const registry = opts.withoutRegistry === true
    ? () => null
    : () => ({
        async archiveSession(sessionId) {
          calls.push(["archiveSession", sessionId]);
        },
        async unarchiveSession(sessionId) {
          calls.push(["unarchiveSession", sessionId]);
          if (opts.failUnarchive === true) throw new Error("registry offline");
          const at = archived.indexOf(sessionId);
          if (at !== -1) archived.splice(at, 1);
          // 只改归档集合，workspace 表原样保留（与宿主「归档不碰记账」同语义）
          await mutateStateFile(home, (raw) => {
            raw.global.archivedSessionIds = archived.slice();
          });
        },
        // 宿主 WorkspaceRegistry.get(workspaceId) → entity（含 detachSession）。
        get(workspaceId) {
          calls.push(["get", workspaceId]);
          if (opts.noEntities === true) return undefined;
          return {
            async detachSession(sessionId) {
              calls.push(["detachSession", sessionId]);
              // 从 workspace.json 的对应记录里摘掉（假 registry 无真实实体表，
              // 直接读写文件即可，语义等价）
              await mutateStateFile(home, (raw) => {
                for (const record of Object.values(raw.tables.workspaces)) {
                  if (Array.isArray(record.sessionIds) && record.sessionIds.includes(sessionId)) {
                    record.sessionIds = record.sessionIds.filter((id) => id !== sessionId);
                  }
                }
              });
            },
          };
        },
      });
  const log = {
    info: () => {},
    warn: () => {},
    error: () => {},
  };
  const routes = makeRoutes({ home, log, registry, activity: null });
  const byPath = new Map(routes.map((route) => [route.path, route]));
  const post = async (path, body = {}) => {
    const route = byPath.get(`${API_PREFIX}${path}`);
    assert.ok(route !== undefined, `route ${path} 未注册`);
    const response = await route.fetch(new Request(`http://localhost${API_PREFIX}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }));
    return { status: response.status, body: await response.json() };
  };
  return { post, calls, get archived() { return archived; } };
}

async function seed(home) {
  await writeSession(home, { sessionId: "session-with-log", cwd: "D:\\proj", title: "有日志" });
  await writeProjcache(home, "session-orphan-a", { title: "孤儿甲" });
  await writeProjcache(home, "session-orphan-b", { title: "孤儿乙" });
  await writeWorkspaceState(home, { archived: ALL_IDS });
}

test("orphans/remove 只摘缺日志的归档 id，文件与回收站都不动", async () => {
  const home = await makeHome();
  try {
    await seed(home);
    const { post, calls, archived } = harness(home);
    const logPath = join(home, "sessions", "project-encoded", "session-with-log", "session.v4.jsonl.zstd");
    const before = (await stat(logPath)).size;

    const { status, body } = await post("orphans/remove", {
      confirm: true,
      sessionIds: ["session-orphan-a", "session-orphan-b", "session-with-log", "session-not-archived"],
    });

    assert.equal(status, 200);
    assert.equal(body.ok, true);
    assert.deepEqual(body.value.removed, ["session-orphan-a", "session-orphan-b"]);
    assert.deepEqual(body.value.skipped, [
      { sessionId: "session-with-log", reason: "not-orphan" },
      { sessionId: "session-not-archived", reason: "not-orphan" },
    ]);
    assert.deepEqual(body.value.failed, []);
    assert.deepEqual(calls.map((call) => call[1]), ["session-orphan-a", "session-orphan-b"]);
    assert.deepEqual(archived, ["session-with-log"]);
    assert.deepEqual(body.value.archivedSessionIds, ["session-with-log"]);
    assert.equal((await stat(logPath)).size, before);
    await assert.rejects(stat(join(home, "archive-manager", "trash")), { code: "ENOENT" });
  } finally {
    await dropHome(home);
  }
});

test("orphans/remove all:true 由服务端重算全量孤儿，不受前端名单影响", async () => {
  const home = await makeHome();
  try {
    await seed(home);
    const { post, calls, archived } = harness(home);
    const logPath = join(home, "sessions", "project-encoded", "session-with-log", "session.v4.jsonl.zstd");
    const before = (await stat(logPath)).size;

    // 前端只发 all:true，顺手塞一个假的 sessionIds 也不能改变目标集合。
    const { status, body } = await post("orphans/remove", {
      confirm: true,
      all: true,
      sessionIds: ["session-with-log"],
    });

    assert.equal(status, 200);
    assert.deepEqual(body.value.removed, ["session-orphan-a", "session-orphan-b"]);
    assert.deepEqual(body.value.skipped, []);
    assert.deepEqual(body.value.failed, []);
    assert.deepEqual(calls.map((call) => call[1]), ["session-orphan-a", "session-orphan-b"]);
    assert.deepEqual(archived, ["session-with-log"]);
    assert.deepEqual(body.value.archivedSessionIds, ["session-with-log"]);
    assert.equal((await stat(logPath)).size, before);
    await assert.rejects(stat(join(home, "archive-manager", "trash")), { code: "ENOENT" });
  } finally {
    await dropHome(home);
  }
});

test("orphans/remove all:true 在没有孤儿时如实返回空结果", async () => {
  const home = await makeHome();
  try {
    await writeSession(home, { sessionId: "session-with-log", cwd: "D:\\proj", title: "有日志" });
    await writeWorkspaceState(home, { archived: ["session-with-log"] });
    const { post, calls, archived } = harness(home);
    const { status, body } = await post("orphans/remove", { confirm: true, all: true });
    assert.equal(status, 200);
    assert.deepEqual(body.value.removed, []);
    assert.deepEqual(body.value.skipped, []);
    assert.deepEqual(body.value.failed, []);
    assert.equal(calls.length, 0);
    assert.deepEqual(archived, ALL_IDS); // 假 registry 的内部集合没被摘过任何一条
    assert.deepEqual(body.value.archivedSessionIds, ["session-with-log"]);
  } finally {
    await dropHome(home);
  }
});

test("orphans/remove 缺 confirm 时 400，registry 一次都不调", async () => {
  const home = await makeHome();
  try {
    await seed(home);
    const { post, calls, archived } = harness(home);
    const { status, body } = await post("orphans/remove", { sessionIds: ["session-orphan-a"] });
    assert.equal(status, 400);
    assert.equal(body.ok, false);
    assert.equal(body.error.code, "confirm-required");
    assert.equal(calls.length, 0);
    assert.deepEqual(archived, ALL_IDS);
  } finally {
    await dropHome(home);
  }
});

test("orphans/remove 拒绝非法 id 与空列表", async () => {
  const home = await makeHome();
  try {
    await seed(home);
    const { post, calls } = harness(home);
    const bad = await post("orphans/remove", { confirm: true, sessionIds: ["../etc/passwd"] });
    assert.equal(bad.status, 400);
    assert.equal(bad.body.error.code, "bad-request");
    const empty = await post("orphans/remove", { confirm: true, sessionIds: [] });
    assert.equal(empty.status, 400);
    assert.equal(empty.body.error.code, "bad-request");
    assert.equal(calls.length, 0);
  } finally {
    await dropHome(home);
  }
});

test("orphans/remove 在 registry 不可用时整体 500", async () => {
  const home = await makeHome();
  try {
    await seed(home);
    const { post, calls } = harness(home, { withoutRegistry: true });
    const { status, body } = await post("orphans/remove", {
      confirm: true,
      sessionIds: ["session-orphan-a"],
    });
    assert.equal(status, 500);
    assert.equal(body.error.code, "no-registry");
    assert.equal(calls.length, 0);
  } finally {
    await dropHome(home);
  }
});

test("orphans/remove 逐条失败不中断，failed 如实回报两条", async () => {
  const home = await makeHome();
  try {
    await seed(home);
    const { post } = harness(home, { failUnarchive: true });
    const { status, body } = await post("orphans/remove", {
      confirm: true,
      sessionIds: ["session-orphan-a", "session-orphan-b"],
    });
    assert.equal(status, 200);
    assert.deepEqual(body.value.removed, []);
    assert.equal(body.value.failed.length, 2);
    assert.equal(body.value.failed[0].sessionId, "session-orphan-a");
    assert.equal(body.value.failed[0].code, "internal");
  } finally {
    await dropHome(home);
  }
});

// ---- 0.4.0 新增：工作区鬼影槽位与 in-trash 守卫 ----

test("orphans/remove 摘归档孤儿时顺带摘掉它在工作区里的槽位", async () => {
  const home = await makeHome();
  try {
    await seed(home);
    // 孤儿甲同时挂在 default-workspace 的 sessionIds 里（归档会话保留槽位是宿主契约）
    await writeWorkspaceState(home, {
      workspaces: [{ id: "ws-1", path: "D:\\proj", title: "proj", sessionIds: ["session-orphan-a", "session-with-log"] }],
      archived: ALL_IDS,
    });
    const { post, calls } = harness(home);
    const { status, body } = await post("orphans/remove", { confirm: true, sessionId: "session-orphan-a" });

    assert.equal(status, 200);
    assert.deepEqual(body.value.removed, ["session-orphan-a"]);
    // 先 unarchive（归档集合），再 get + detachSession（工作区槽位）
    assert.deepEqual(calls, [
      ["unarchiveSession", "session-orphan-a"],
      ["get", "ws-1"],
      ["detachSession", "session-orphan-a"],
    ]);
    // 槽位真的从文件里摘掉了；有日志的 session-with-log 原样保留
    const raw = JSON.parse(await readFile(join(home, "storages", "workspace.json"), "utf8"));
    assert.deepEqual(raw.tables.workspaces["ws-1"].sessionIds, ["session-with-log"]);
  } finally {
    await dropHome(home);
  }
});

test("orphans/remove 一并清理不归档的鬼影槽位（软删历史残渣）", async () => {
  const home = await makeHome();
  try {
    await seed(home);
    // session-ghost-slot 不在归档集合里、盘上没日志，但占着工作区槽位 ——
    // 正是 0.4.0 之前软删后无条件 unarchive 留下的残渣形态
    await writeWorkspaceState(home, {
      workspaces: [{ id: "ws-1", path: "D:\\proj", title: "proj", sessionIds: ["session-ghost-slot", "session-with-log"] }],
      archived: ALL_IDS,
    });
    const { post, calls, archived } = harness(home);
    const { status, body } = await post("orphans/remove", { confirm: true, all: true });

    assert.equal(status, 200);
    assert.deepEqual(body.value.removed.sort(), ["session-ghost-slot", "session-orphan-a", "session-orphan-b"]);
    // 该夹具里只有 ghost-slot 挂着工作区槽位，孤儿甲/乙没有槽位可摘
    assert.deepEqual(calls.filter((c) => c[0] === "detachSession").map((c) => c[1]),
      ["session-ghost-slot"]);
    assert.deepEqual(calls.filter((c) => c[0] === "unarchiveSession").map((c) => c[1]).sort(),
      ["session-orphan-a", "session-orphan-b"]);
    // 槽位摘掉、有日志的原样保留
    const raw = JSON.parse(await readFile(join(home, "storages", "workspace.json"), "utf8"));
    assert.deepEqual(raw.tables.workspaces["ws-1"].sessionIds, ["session-with-log"]);
    assert.deepEqual(archived, ["session-with-log"]);
  } finally {
    await dropHome(home);
  }
});

test("orphans/remove 对负载在回收站里的归档记录：跳过，负载、记录与槽位都不动", async () => {
  const home = await makeHome();
  try {
    await seed(home);
    // 让孤儿甲先有日志再经 trash 端点软删：归档集合里有它、盘上没日志、回收站里有完整负载
    await writeSession(home, { sessionId: "session-orphan-a", cwd: "D:\\proj", title: "孤儿甲" });
    await writeWorkspaceState(home, {
      workspaces: [{ id: "ws-1", path: "D:\\proj", title: "proj", sessionIds: ["session-orphan-a"] }],
      archived: ALL_IDS,
    });
    const { post, calls } = harness(home);
    assert.equal((await post("trash", { sessionId: "session-orphan-a" })).status, 200);

    // 已移入回收站的归档会话不出现在归档列表（只在回收站 tab 显示）
    const listed = await post("list");
    assert.equal(listed.body.value.items.some((item) => item.sessionId === "session-orphan-a"), false);
    assert.equal(listed.body.value.total, 2);

    const { status, body } = await post("orphans/remove", { confirm: true, sessionId: "session-orphan-a" });
    assert.equal(status, 200);
    assert.deepEqual(body.value.removed, []);
    assert.deepEqual(body.value.skipped, [{ sessionId: "session-orphan-a", reason: "in-trash" }]);
    assert.deepEqual(body.value.failed, []);
    assert.equal(calls.some((c) => c[0] === "unarchiveSession" || c[0] === "detachSession"), false,
      "清理孤儿不得动回收站中的归档记录与槽位");
    // 回收站负载原样保留；归档集合与槽位仍原样（还原路径依赖它们）
    assert.equal(await stat(join(trashRoot(home), "session-orphan-a")).then((info) => info.isDirectory(), () => false), true);
    const raw = JSON.parse(await readFile(join(home, "storages", "workspace.json"), "utf8"));
    assert.deepEqual(raw.tables.workspaces["ws-1"].sessionIds, ["session-orphan-a"]);
    assert.equal(raw.global.archivedSessionIds.includes("session-orphan-a"), true);
  } finally {
    await dropHome(home);
  }
});

test("orphans/remove all:true 不碰回收站里的归档记录，负载在回收站的鬼影槽位也跳过", async () => {
  const home = await makeHome();
  try {
    await seed(home);
    await writeSession(home, { sessionId: "session-orphan-a", cwd: "D:\\proj", title: "孤儿甲" });
    await writeSession(home, { sessionId: "session-ghost", cwd: "D:\\proj", title: "鬼影" });
    await writeWorkspaceState(home, {
      workspaces: [{ id: "ws-1", path: "D:\\proj", title: "proj", sessionIds: ["session-orphan-a", "session-ghost"] }],
      archived: ALL_IDS,
    });
    const { post, calls } = harness(home);
    assert.equal((await post("trash", { sessionId: "session-orphan-a" })).status, 200);
    assert.equal((await post("trash", { sessionId: "session-ghost" })).status, 200);

    const { status, body } = await post("orphans/remove", { confirm: true, all: true });
    assert.equal(status, 200);
    // 只摘纯孤儿乙；孤儿甲（负载在回收站）不在目标集合里；鬼影槽位归 skipped in-trash
    assert.deepEqual(body.value.removed, ["session-orphan-b"]);
    assert.deepEqual(body.value.skipped, [{ sessionId: "session-ghost", reason: "in-trash" }]);
    assert.deepEqual(body.value.failed, []);
    assert.deepEqual(calls.filter((c) => c[0] === "unarchiveSession"), [["unarchiveSession", "session-orphan-b"]]);
    assert.equal(calls.some((c) => c[0] === "detachSession"), false);
    // 归档甲与鬼影槽位的回收站负载都原样保留
    for (const sessionId of ["session-orphan-a", "session-ghost"]) {
      assert.equal(await stat(join(trashRoot(home), sessionId)).then((info) => info.isDirectory(), () => false), true);
    }
    const raw = JSON.parse(await readFile(join(home, "storages", "workspace.json"), "utf8"));
    assert.deepEqual(raw.tables.workspaces["ws-1"].sessionIds, ["session-orphan-a", "session-ghost"]);
    assert.equal(raw.global.archivedSessionIds.includes("session-orphan-a"), true);
  } finally {
    await dropHome(home);
  }
});

test("orphans/remove registry 没有 get/detachSession 实体时如实报 failed", async () => {
  const home = await makeHome();
  try {
    await seed(home);
    await writeWorkspaceState(home, {
      workspaces: [{ id: "ws-1", path: "D:\\proj", title: "proj", sessionIds: ["session-orphan-a"] }],
      archived: ALL_IDS,
    });
    const { post } = harness(home, { noEntities: true });
    const { status, body } = await post("orphans/remove", { confirm: true, sessionId: "session-orphan-a" });

    assert.equal(status, 200);
    assert.deepEqual(body.value.removed, []);
    assert.equal(body.value.failed.length, 1);
    assert.equal(body.value.failed[0].code, "no-workspace");
    assert.match(body.value.failed[0].message, /ws-1/);
  } finally {
    await dropHome(home);
  }
});

// ---- hasLog 严格拆分：只有空目录（无日志）的残项同样可清理 ----

test("orphans/remove 把只有空目录（无日志）的归档记录当孤儿清理，空目录原样留在盘上", async () => {
  const home = await makeHome();
  try {
    await seed(home);
    // 归档集合里多一条「目录在、日志不在」的记录
    const emptyDir = join(home, "sessions", "project-encoded", "session-empty-dir");
    await mkdir(emptyDir, { recursive: true });
    await writeProjcache(home, "session-empty-dir", { title: "空目录残项" });
    await writeWorkspaceState(home, {
      workspaces: [{ id: "ws-1", path: "D:\\proj", title: "proj", sessionIds: ["session-empty-dir", "session-with-log"] }],
      archived: ["session-with-log", "session-empty-dir", "session-orphan-a"],
    });
    const { post, calls } = harness(home, { archived: ["session-with-log", "session-empty-dir", "session-orphan-a"] });

    const listed = await post("list");
    const emptyItem = listed.body.value.items.find((item) => item.sessionId === "session-empty-dir");
    assert.equal(emptyItem.hasLog, false);
    assert.equal(emptyItem.hasDir, true);
    assert.equal(emptyItem.bytes, 0);

    const { status, body } = await post("orphans/remove", { confirm: true, all: true });
    assert.equal(status, 200);
    // 空目录记录按 hasLog===false 进孤儿目标；有日志的 session-with-log 不动
    assert.deepEqual(body.value.removed.sort(), ["session-empty-dir", "session-orphan-a"]);
    assert.deepEqual(body.value.skipped, []);
    assert.deepEqual(calls.filter((c) => c[0] === "unarchiveSession").map((c) => c[1]).sort(),
      ["session-empty-dir", "session-orphan-a"]);
    // 指向空目录的槽位一并摘掉，有日志的槽位保留
    assert.deepEqual(calls.filter((c) => c[0] === "detachSession").map((c) => c[1]), ["session-empty-dir"]);
    const raw = JSON.parse(await readFile(join(home, "storages", "workspace.json"), "utf8"));
    assert.deepEqual(raw.tables.workspaces["ws-1"].sessionIds, ["session-with-log"]);
    assert.deepEqual(body.value.archivedSessionIds, ["session-with-log"]);
    // 本端点只摘索引，不搬/不删任何文件：空目录仍在原处
    assert.equal((await stat(emptyDir)).isDirectory(), true);
  } finally {
    await dropHome(home);
  }
});

test("orphans/remove 把指向无日志空目录的 workspace 槽位当鬼影清掉（即使不在归档集合）", async () => {
  const home = await makeHome();
  try {
    await seed(home);
    const emptyDir = join(home, "sessions", "project-encoded", "session-empty-slot");
    await mkdir(emptyDir, { recursive: true });
    await writeWorkspaceState(home, {
      workspaces: [{ id: "ws-1", path: "D:\\proj", title: "proj", sessionIds: ["session-empty-slot", "session-with-log"] }],
      archived: ["session-with-log"],
    });
    const { post, calls, archived } = harness(home, { archived: ["session-with-log"] });

    const { status, body } = await post("orphans/remove", { confirm: true, all: true });
    assert.equal(status, 200);
    // 鬼影槽位按严格 hasLog 判：目录存在但日志不在 → 仍算鬼影
    assert.deepEqual(body.value.removed, ["session-empty-slot"]);
    assert.deepEqual(body.value.skipped, []);
    assert.deepEqual(calls, [["get", "ws-1"], ["detachSession", "session-empty-slot"]]);
    const raw = JSON.parse(await readFile(join(home, "storages", "workspace.json"), "utf8"));
    assert.deepEqual(raw.tables.workspaces["ws-1"].sessionIds, ["session-with-log"]);
    assert.deepEqual(archived, ["session-with-log"], "不在归档集合的鬼影槽位不需要 unarchive");
    assert.equal((await stat(emptyDir)).isDirectory(), true, "空目录原样留在盘上");
  } finally {
    await dropHome(home);
  }
});
