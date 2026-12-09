// REST 层测试：把 API 当成真实 HTTP 契约来验，而不是直接调函数。
//
// 这里验证的是「客户端会看到什么」：状态码、错误码、body 形状、缓存头。
// 用假 registry 模拟 workspaceRegistry，因为真实 registry 需要整个宿主内核；
// 契约上只需它有 archiveSession/unarchiveSession 两个方法。
import assert from "node:assert/strict";
import { mkdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { API_PREFIX, makeRoutes } from "../lib/api.js";
import { trashRoot } from "../lib/paths.js";
import { dropHome, makeHome, stubActivity, writeSession, writeWorkspaceState } from "./helpers.js";

/**
 * 造一套路由 + 假 registry + 记录调用。
 * @param {string} home
 * @param {{
 *   archived?: string[],
 *   withoutRegistry?: boolean,
 *   activity?: ReturnType<typeof stubActivity> | null,
 * }} [opts]
 */
function harness(home, opts = {}) {
  const calls = [];
  const archived = new Set(opts.archived ?? []);
  const registry = opts.withoutRegistry === true
    ? () => null
    : () => ({
        async archiveSession(sessionId) {
          calls.push(["archiveSession", sessionId]);
          archived.add(sessionId);
        },
        async unarchiveSession(sessionId) {
          calls.push(["unarchiveSession", sessionId]);
          archived.delete(sessionId);
        },
      });
  const logs = [];
  const log = {
    info: (...args) => logs.push(["info", ...args]),
    warn: (...args) => logs.push(["warn", ...args]),
    error: (...args) => logs.push(["error", ...args]),
  };
  // activity 默认给一个「无活动」的桩：真实 index.js 总是注入它（或 null），
  // 测试里默认不该走降级分支，否则每条 trash 用例都会多一条 warn。
  const activity = opts.activity === undefined ? stubActivity() : opts.activity;
  const routes = makeRoutes({ home, log, registry, activity });
  const byPath = new Map(routes.map((route) => [route.path, route]));

  /**
   * 发一次「POST + JSON」请求。
   * @param {string} path 不带前缀的相对端点名
   * @param {object | string} [body]
   * @returns {Promise<{ status: number, body: any, headers: Headers }>}
   */
  const post = async (path, body = {}) => {
    const route = byPath.get(`${API_PREFIX}${path}`);
    assert.ok(route !== undefined, `route ${path} 未注册`);
    assert.deepEqual(route.methods, ["POST"]);
    assert.equal(route.requestBody, "buffered");
    const request = new Request(`http://localhost${API_PREFIX}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });
    const response = await route.fetch(request);
    const text = await response.text();
    let parsed = null;
    try {
      parsed = text.length > 0 ? JSON.parse(text) : null;
    } catch {
      parsed = text;
    }
    return { status: response.status, body: parsed, headers: response.headers };
  };

  return { routes, post, calls, logs, archived };
}

/**
 * 造「2 个归档会话 + 1 个未归档」的 home。
 * @param {string} home
 */
async function seed(home) {
  await writeSession(home, { sessionId: "session-a", cwd: "D:\\proj-a", title: "会话甲", bytesPadding: 700 });
  await writeSession(home, { sessionId: "session-b", cwd: "D:\\proj-b", title: "会话乙", bytesPadding: 900 });
  await writeSession(home, { sessionId: "session-c", cwd: "D:\\proj-a", title: "会话丙", bytesPadding: 500 });
  await writeWorkspaceState(home, {
    workspaces: [
      { id: "ws-a", path: "D:\\proj-a", title: "proj-a", sessionIds: ["session-a", "session-c"] },
      { id: "ws-b", path: "D:\\proj-b", title: "proj-b", sessionIds: ["session-b"] },
    ],
    archived: ["session-a", "session-b"],
    pinned: ["session-a"],
  });
}

test("所有端点都注册在 /api/ 前缀下且只接受 POST", () => {
  const { routes } = harness("C:\\fake");
  const expected = [
    "list", "detail", "restore", "orphans/remove", "trash", "trash/all", "trash/list",
    "trash/restore", "trash/purge", "trash/empty", "stats",
  ];
  assert.equal(routes.length, expected.length);
  assert.deepEqual(routes.map((r) => r.path).sort(), expected.map((n) => `${API_PREFIX}${n}`).sort());
  for (const route of routes) {
    assert.equal(route.path.startsWith("/api/"), true, `${route.path} 必须以 /api/ 开头`);
    // connection 层的段白名单：不含中文、空格等
    for (const segment of route.path.split("/")) {
      assert.match(segment, /^[A-Za-z0-9_$.-]*$/, `路径段 ${segment} 不合规`);
    }
  }
});

test("list 返回归档条目（含标题/归属/字节数/置顶）", async () => {
  const home = await makeHome();
  try {
    await seed(home);
    const { post } = harness(home, { archived: ["session-a", "session-b"] });
    const { status, body, headers } = await post("list");

    assert.equal(status, 200);
    assert.equal(body.ok, true);
    assert.equal(body.value.total, 2);
    assert.equal(body.value.items.length, 2);
    assert.equal(headers.get("cache-control"), "no-store");

    const byId = new Map(body.value.items.map((item) => [item.sessionId, item]));
    assert.equal(byId.get("session-a").title, "会话甲");
    assert.equal(byId.get("session-a").workspaceTitle, "proj-a");
    assert.equal(byId.get("session-a").cwd, "D:\\proj-a");
    assert.equal(byId.get("session-a").pinned, true);
    assert.equal(byId.get("session-a").hasLog, true);
    assert.equal(byId.get("session-a").bytes > 0, true);
    assert.equal(byId.get("session-b").pinned, false);
    // 未归档的 session-c 不得出现
    assert.equal(byId.has("session-c"), false);
  } finally {
    await dropHome(home);
  }
});

test("list 的 query 对标题/workspace/cwd/sessionId 都生效", async () => {
  const home = await makeHome();
  try {
    await seed(home);
    const { post } = harness(home, { archived: ["session-a", "session-b"] });

    const byTitle = await post("list", { query: "会话乙" });
    assert.deepEqual(byTitle.body.value.items.map((i) => i.sessionId), ["session-b"]);

    const byWorkspace = await post("list", { query: "proj-a" });
    assert.deepEqual(byWorkspace.body.value.items.map((i) => i.sessionId), ["session-a"]);

    const byId = await post("list", { query: "session-b" });
    assert.deepEqual(byId.body.value.items.map((i) => i.sessionId), ["session-b"]);

    const none = await post("list", { query: "不存在的词" });
    assert.deepEqual(none.body.value.items, []);
    assert.equal(none.body.value.total, 0);
  } finally {
    await dropHome(home);
  }
});

test("list 的 limit 生效且被夹在合法区间", async () => {
  const home = await makeHome();
  try {
    await seed(home);
    const { post } = harness(home, { archived: ["session-a", "session-b"] });
    const limited = await post("list", { limit: 1 });
    assert.equal(limited.body.value.items.length, 1);
    assert.equal(limited.body.value.total, 2); // total 反映全量，不是截断后
    const huge = await post("list", { limit: 9999 });
    assert.equal(huge.status, 200);
    assert.equal(huge.body.value.items.length, 2);
  } finally {
    await dropHome(home);
  }
});

test("detail 返回首条用户消息与事件数", async () => {
  const home = await makeHome();
  try {
    await writeSession(home, { sessionId: "session-d", cwd: "D:\\x", title: "第一句话是标题", bytesPadding: 300 });
    await writeWorkspaceState(home, {
      workspaces: [{ id: "ws", path: "D:\\x", title: "x", sessionIds: ["session-d"] }],
      archived: ["session-d"],
    });
    const { post } = harness(home, { archived: ["session-d"] });
    const { status, body } = await post("detail", { sessionId: "session-d" });
    assert.equal(status, 200);
    assert.equal(body.value.firstUserMessage, "第一句话是标题");
    assert.equal(body.value.eventCount, 2);
    assert.equal(body.value.header.id, "session-d");
  } finally {
    await dropHome(home);
  }
});

test("detail 对盘上没有的会话给出 error 字段而不是 500", async () => {
  const home = await makeHome();
  try {
    await writeWorkspaceState(home, { archived: ["session-ghost"] });
    const { post } = harness(home, { archived: ["session-ghost"] });
    const { status, body } = await post("detail", { sessionId: "session-ghost" });
    assert.equal(status, 200);
    assert.equal(body.value.firstUserMessage, null);
    assert.match(body.value.error, /not found/);
  } finally {
    await dropHome(home);
  }
});

test("restore 走 registry.unarchiveSession 并回最新归档集合", async () => {
  const home = await makeHome();
  try {
    await seed(home);
    const { post, calls } = harness(home, { archived: ["session-a", "session-b"] });
    const { status, body } = await post("restore", { sessionId: "session-a" });

    assert.equal(status, 200);
    assert.equal(body.value.sessionId, "session-a");
    assert.deepEqual(calls, [["unarchiveSession", "session-a"]]);
    // 回执里的集合来自真实文件（假 registry 不改文件），所以仍含 session-a
    assert.deepEqual(body.value.archivedSessionIds, ["session-a", "session-b"]);
  } finally {
    await dropHome(home);
  }
});

test("restore 在 registry 不可用时返回 500 no-registry（不假装成功）", async () => {
  const home = await makeHome();
  try {
    await seed(home);
    const { post } = harness(home, { withoutRegistry: true });
    const { status, body } = await post("restore", { sessionId: "session-a" });
    assert.equal(status, 500);
    assert.equal(body.ok, false);
    assert.equal(body.error.code, "no-registry");
  } finally {
    await dropHome(home);
  }
});

test("trash 端点把会话移入回收站，归档集合原样保留", async () => {
  const home = await makeHome();
  try {
    await seed(home);
    const { post, calls, archived } = harness(home, { archived: ["session-a", "session-b"] });
    const { status, body } = await post("trash", { sessionId: "session-a" });

    assert.equal(status, 200);
    assert.equal(body.value.trashedId, "session-a");
    assert.equal(body.value.bytes > 0, true);
    // 搬完文件不再 unarchive。宿主的契约是「归档从不碰 workspace 记账 ——
    // unarchive 就是把会话放回原工作区槽位」。删了日志还摘归档集合，等于
    // 把一条没有日志的会话放回工作区列表（当次运行里内存 header 索引还是
    // 旧的，candidateMatches 照样匹配），用户会看到「点清理，记录又回到
    // 工作区」。归档记录留给「清理孤儿记录」收尾。
    assert.deepEqual(calls, [], "搬文件后不得再碰 registry");
    assert.equal(archived.has("session-a"), true, "归档集合必须原样保留，会话继续隐藏");
    // 文件真的搬走了
    const trashedLog = join(trashRoot(home), "session-a", "session", "session.v4.jsonl.zstd");
    assert.equal((await stat(trashedLog)).size > 0, true);
    assert.equal(await stat(join(home, "sessions", "project-encoded", "session-a")).then(() => true, () => false), false);
  } finally {
    await dropHome(home);
  }
});

test("trash 一个从未归档的会话时不碰 registry，槽位留给宿主重启后自滤", async () => {
  const home = await makeHome();
  try {
    await seed(home);
    const { post, calls, archived, logs } = harness(home, { archived: [] });
    const { status, body } = await post("trash", { sessionId: "session-c" });
    assert.equal(status, 200);
    // 对任何会话，搬完文件都不写集合。非归档会话的 workspace
    // 槽位会留到宿主重启（重启后 header 索引按盘面重建，没日志的 id 被
    // candidateMatches 过滤掉）——但必须留下 warn，不得静默。
    assert.deepEqual(calls, []);
    assert.equal(body.value.wasArchived, false, "回执如实回报删除前的归档态");
    assert.equal(archived.has("session-c"), false);
    const warns = logs.filter((entry) => entry[0] === "warn");
    assert.equal(warns.length, 1, "删非归档（活体）会话必须 warn 一次");
    assert.match(String(warns[0][1]), /workspace slot lingers/);
  } finally {
    await dropHome(home);
  }
});

test("trash/list 与 stats 在回收站为空时给出零值", async () => {
  const home = await makeHome();
  try {
    await seed(home);
    const { post } = harness(home, { archived: ["session-a", "session-b"] });
    const list = await post("trash/list");
    assert.equal(list.status, 200);
    assert.deepEqual(list.body.value.entries, []);
    assert.equal(list.body.value.totalBytes, 0);

    const stats = await post("stats");
    assert.equal(stats.status, 200);
    assert.equal(stats.body.value.archived, 2);
    assert.equal(stats.body.value.trashed, 0);
    assert.equal(stats.body.value.trashBytes, 0);
    assert.equal(stats.body.value.totalSessions, 3);
    assert.equal(stats.body.value.workspaces, 2);
  } finally {
    await dropHome(home);
  }
});

test("trash/restore 还原并保持归档态（trash 已不再摘集合）", async () => {
  const home = await makeHome();
  try {
    await seed(home);
    const { post, calls } = harness(home, { archived: ["session-a", "session-b"] });
    await post("trash", { sessionId: "session-a" });
    const { status, body } = await post("trash/restore", { trashedId: "session-a" });

    assert.equal(status, 200);
    assert.equal(body.value.sessionId, "session-a");
    // trash 不摘集合：id 从未离开归档集合，restore 这一侧的
    // archiveSession 只是幂等兜底（万一集合被外部改过，还原时补回来）。
    // 所以 trash 阶段零调用，restore 阶段恰有一次 archiveSession。
    assert.deepEqual(calls, [["archiveSession", "session-a"]]);
    // 日志回到原位
    const log = join(home, "sessions", "project-encoded", "session-a", "session.v4.jsonl.zstd");
    assert.equal((await stat(log)).size > 0, true);
  } finally {
    await dropHome(home);
  }
});

test("trash/restore 对非归档条目不动 registry（不重新归档）", async () => {
  const home = await makeHome();
  try {
    await seed(home);
    const { post, calls } = harness(home, { archived: ["session-a"] });
    await post("trash", { sessionId: "session-c" }); // 非归档
    // 清掉 trash 阶段的记录，只看 restore 阶段动了什么
    calls.length = 0;
    const { status } = await post("trash/restore", { trashedId: "session-c" });
    assert.equal(status, 200);
    // restore 这一侧仍然有条件判断：archiveSession 不是幂等空操作，它会真的
    // 把会话加入集合。删除前未归档的会话，还原后不应出现在归档列表里。
    // trash 那一侧对 registry 零调用（见 trash 路由注释）。
    assert.deepEqual(calls, []);
  } finally {
    await dropHome(home);
  }
});

test("trash/purge 永久删除并报字节数", async () => {
  const home = await makeHome();
  try {
    await seed(home);
    const { post } = harness(home, { archived: ["session-a"] });
    const trashed = await post("trash", { sessionId: "session-a" });
    const { status, body } = await post("trash/purge", { trashedId: "session-a" });

    assert.equal(status, 200);
    assert.equal(body.value.deleted, true);
    assert.equal(body.value.bytes >= trashed.body.value.bytes, true);
    assert.equal(await stat(join(trashRoot(home), "session-a")).then(() => true, () => false), false);
  } finally {
    await dropHome(home);
  }
});

test("trash/purge 对不在回收站的会话返回 404（不删原日志）", async () => {
  const home = await makeHome();
  try {
    await seed(home);
    const { post } = harness(home, { archived: ["session-a"] });
    const { status, body } = await post("trash/purge", { trashedId: "session-b" });
    assert.equal(status, 404);
    assert.equal(body.error.code, "not-found");
    // session-b 的原始日志必须还在
    const log = join(home, "sessions", "project-encoded", "session-b", "session.v4.jsonl.zstd");
    assert.equal((await stat(log)).size > 0, true);
  } finally {
    await dropHome(home);
  }
});

test("trash/empty 没有 confirm:true 时拒绝（400 confirm-required）", async () => {
  const home = await makeHome();
  try {
    await seed(home);
    const { post } = harness(home, { archived: ["session-a"] });
    await post("trash", { sessionId: "session-a" });

    for (const body of [{}, { confirm: false }, { confirm: "true" }, { confirm: 1 }]) {
      const res = await post("trash/empty", body);
      assert.equal(res.status, 400, `confirm=${JSON.stringify(body.confirm)} 必须被拒`);
      assert.equal(res.body.error.code, "confirm-required");
    }
    // 被拒后条目必须还在
    assert.equal(await stat(join(trashRoot(home), "session-a")).then(() => true, () => false), true);
  } finally {
    await dropHome(home);
  }
});

test("trash/empty 带 confirm:true 时清空并报计数", async () => {
  const home = await makeHome();
  try {
    await seed(home);
    const { post } = harness(home, { archived: ["session-a", "session-b"] });
    await post("trash", { sessionId: "session-a" });
    await post("trash", { sessionId: "session-b" });
    const { status, body } = await post("trash/empty", { confirm: true });

    assert.equal(status, 200);
    assert.equal(body.value.deleted, 2);
    assert.deepEqual(body.value.failed, []);
    assert.equal(body.value.bytes > 0, true);
    const after = await post("trash/list");
    assert.deepEqual(after.body.value.entries, []);
  } finally {
    await dropHome(home);
  }
});

test("非法 sessionId 一律 400 bad-request（所有带 id 的端点）", async () => {
  const home = await makeHome();
  try {
    await seed(home);
    const { post } = harness(home, { archived: ["session-a"] });
    const bad = "../etc/passwd";
    for (const endpoint of ["detail", "restore", "trash"]) {
      const res = await post(endpoint, { sessionId: bad });
      assert.equal(res.status, 400, `${endpoint} 应拒绝非法 id`);
      assert.equal(res.body.error.code, "bad-request");
    }
    for (const endpoint of ["trash/restore", "trash/purge"]) {
      const res = await post(endpoint, { trashedId: bad });
      assert.equal(res.status, 400, `${endpoint} 应拒绝非法 id`);
      assert.equal(res.body.error.code, "bad-request");
    }
  } finally {
    await dropHome(home);
  }
});

test("缺 sessionId 字段也按 bad-request 处理", async () => {
  const home = await makeHome();
  try {
    await seed(home);
    const { post } = harness(home, { archived: ["session-a"] });
    for (const endpoint of ["detail", "restore", "trash"]) {
      const res = await post(endpoint, {});
      assert.equal(res.status, 400);
      assert.equal(res.body.error.code, "bad-request");
    }
  } finally {
    await dropHome(home);
  }
});

test("空 body 与非法 JSON 的处理", async () => {
  const home = await makeHome();
  try {
    await seed(home);
    const { post } = harness(home, { archived: ["session-a"] });
    // 空 body 对 list 合法（等价于无参数）
    const empty = await post("list", "");
    assert.equal(empty.status, 200);
    // total 来自真实的 workspace.json（归档集合有 a、b 两条），
    // 不受假 registry 的内部集合影响 —— 这正是「读文件、写 registry」的分工
    assert.equal(empty.body.value.total, 2);

    // 非法 JSON -> 400
    const broken = await post("list", "{not json");
    assert.equal(broken.status, 400);
    assert.equal(broken.body.error.code, "bad-request");

    // JSON 数组 -> 400（契约是对象）
    const arrayBody = await post("list", "[1,2]");
    assert.equal(arrayBody.status, 400);
  } finally {
    await dropHome(home);
  }
});

test("workspace.json 缺失时 list 报 500 no-state（不静默给空列表）", async () => {
  const home = await makeHome();
  try {
    // 故意不写 workspace.json
    const { post } = harness(home, {});
    const res = await post("list");
    assert.equal(res.status, 500);
    assert.equal(res.body.error.code, "no-state");
  } finally {
    await dropHome(home);
  }
});

test("workspace.json 缺失但 sessions 也空时，stats 的失败要可见", async () => {
  const home = await makeHome();
  try {
    const { post } = harness(home, {});
    const res = await post("stats");
    assert.equal(res.status, 500);
    assert.equal(res.body.error.code, "no-state");
  } finally {
    await dropHome(home);
  }
});

test("5xx 会被记进日志，4xx 不会", async () => {
  const home = await makeHome();
  try {
    await seed(home);
    const { post, logs } = harness(home, { withoutRegistry: true });
    await post("restore", { sessionId: "session-a" }); // 500
    await post("detail", { sessionId: "../x" }); // 400
    const errors = logs.filter((entry) => entry[0] === "error");
    assert.equal(errors.length, 1, "只有 5xx 才记 error");
    assert.match(String(errors[0][1]), /restore/);
  } finally {
    await dropHome(home);
  }
});

test("trash 端点对盘上没有的归档会话给出 not-found 且不动归档集合", async () => {
  const home = await makeHome();
  try {
    await writeWorkspaceState(home, {
      workspaces: [{ id: "ws", path: "D:\\x", title: "x", sessionIds: [] }],
      archived: ["session-ghost"],
    });
    const { post, calls } = harness(home, { archived: ["session-ghost"] });
    const res = await post("trash", { sessionId: "session-ghost" });
    assert.equal(res.status, 404);
    assert.equal(res.body.error.code, "not-found");
    assert.deepEqual(calls, [], "移文件失败时不得摘归档集合");
  } finally {
    await dropHome(home);
  }
});

// ---- 活体检测与 registry 硬失败 ----

test("trash 对正在运行的会话返回 409 session-active，且一个字节都不搬", async () => {
  const home = await makeHome();
  try {
    await seed(home);
    const activity = stubActivity({ active: [{ kind: "turn" }] });
    const { post, calls } = harness(home, { archived: ["session-a"], activity });
    const res = await post("trash", { sessionId: "session-a" });

    assert.equal(res.status, 409);
    assert.equal(res.body.ok, false);
    assert.equal(res.body.error.code, "session-active");
    // 前端要能显示「正在运行：turn」，所以明细必须过 HTTP 到客户端
    assert.deepEqual(res.body.error.activity, [{ kind: "turn" }]);
    // 探针确实被问过这个 id
    assert.deepEqual(activity.probed, ["session-a"]);
    // 文件/归档集合都必须原封不动 —— 这是本用例的核心
    const log = join(home, "sessions", "project-encoded", "session-a", "session.v4.jsonl.zstd");
    assert.equal((await stat(log)).size > 0, true, "原日志必须还在原位");
    assert.equal(await stat(join(trashRoot(home), "session-a")).then(() => true, () => false), false, "不得在回收站留下条目");
    assert.deepEqual(calls, [], "被活体检查拦下时不得动归档集合");
  } finally {
    await dropHome(home);
  }
});

test("trash 带 stopActivity:true 时先请求停止、再搬文件（顺序可证）", async () => {
  const home = await makeHome();
  try {
    await seed(home);
    const sourceDir = join(home, "sessions", "project-encoded", "session-a");
    // 在 stop 回调里检查源目录是否还在：还在 = 停止发生在搬文件之前。
    // 用「观察到的状态」而不是「调用顺序数组」来验顺序，因为真正的约束是
    // 时序而不是日志顺序。
    let dirStillThereAtStop = null;
    const activity = stubActivity({
      active: [{ kind: "turn" }],
      onStop: async () => {
        dirStillThereAtStop = await stat(sourceDir).then(() => true, () => false);
      },
    });
    const { post, calls } = harness(home, { archived: ["session-a"], activity });
    const res = await post("trash", { sessionId: "session-a", stopActivity: true });

    assert.equal(res.status, 200, "勾选「先停止」后必须能删除成功");
    assert.equal(dirStillThereAtStop, true, "stop 必须发生在搬文件之前");
    assert.deepEqual(activity.stops, ["session-a"]);
    // 显式要求停止时不调用 probe（已决定停止，无需再次探测）
    assert.deepEqual(activity.probed, []);
    assert.deepEqual(calls, [], "搬文件后不得再碰 registry");
    // 文件真的搬走了
    const trashedLog = join(trashRoot(home), "session-a", "session", "session.v4.jsonl.zstd");
    assert.equal((await stat(trashedLog)).size > 0, true);
    assert.equal(await stat(sourceDir).then(() => true, () => false), false);
  } finally {
    await dropHome(home);
  }
});

test("trash 在无活动时正常成功，归档集合不动", async () => {
  const home = await makeHome();
  try {
    await seed(home);
    const activity = stubActivity(); // 默认无活动
    const { post, calls, archived } = harness(home, { archived: ["session-a"], activity });
    const res = await post("trash", { sessionId: "session-a" });

    assert.equal(res.status, 200);
    assert.deepEqual(activity.probed, ["session-a"], "必须真的问过探针，不是直接放行");
    assert.deepEqual(calls, []);
    assert.equal(archived.has("session-a"), true, "归档集合原样保留，会话继续隐藏");
    assert.equal(res.body.value.trashedId, "session-a");
    assert.equal(res.body.value.wasArchived, true);
  } finally {
    await dropHome(home);
  }
});

test("trash 在 activity 不可用（降级）时放行并 warn 一次", async () => {
  const home = await makeHome();
  try {
    await seed(home);
    const { post, logs } = harness(home, { archived: ["session-a"], activity: null });
    const res = await post("trash", { sessionId: "session-a" });

    assert.equal(res.status, 200, "降级不等于失败；只是没能力检查活体");
    const warns = logs.filter((entry) => entry[0] === "warn");
    assert.equal(warns.length, 1, "降级必须留下恰好一条 warn，否则事后无法归因");
    assert.match(String(warns[0][1]), /activity probe unavailable/);
  } finally {
    await dropHome(home);
  }
});

test("trash 在 registry 不可用时仍能安全软删（不依赖 registry）", async () => {
  const home = await makeHome();
  try {
    await seed(home);
    const { post, calls } = harness(home, { archived: ["session-a"], withoutRegistry: true });
    const res = await post("trash", { sessionId: "session-a" });

    assert.equal(res.status, 200);
    assert.equal(res.body.ok, true);
    // 搬完文件不写任何集合，本路由对 registry 零依赖：
    // 回收站条目与原样保留的归档集合构成自洽状态：会话继续隐藏，随时可还原
    // （还原端点另行要求 registry）。
    assert.equal(res.body.value.trashedId, "session-a");
    assert.equal(res.body.value.wasArchived, true);
    const log = join(home, "sessions", "project-encoded", "session-a", "session.v4.jsonl.zstd");
    assert.equal(await stat(log).then(() => true, () => false), false, "文件已被搬进回收站");
    const trashedLog = join(trashRoot(home), "session-a", "session", "session.v4.jsonl.zstd");
    assert.equal((await stat(trashedLog)).size > 0, true, "回收站条目完整");
    assert.deepEqual(calls, []);
  } finally {
    await dropHome(home);
  }
});

test("trash/restore 在 registry 不可用时返回 500 且文件留在回收站", async () => {
  const home = await makeHome();
  try {
    await seed(home);
    // 先用正常的 registry 把会话移进回收站
    const good = harness(home, { archived: ["session-a"] });
    const trashed = await good.post("trash", { sessionId: "session-a" });
    assert.equal(trashed.status, 200);
    const trashedLog = join(trashRoot(home), "session-a", "session", "session.v4.jsonl.zstd");
    assert.equal((await stat(trashedLog)).size > 0, true);

    // 再换一个拿不到 registry 的实例去还原
    const bad = harness(home, { archived: ["session-a"], withoutRegistry: true });
    const res = await bad.post("trash/restore", { trashedId: "session-a" });

    assert.equal(res.status, 500);
    assert.equal(res.body.error.code, "no-registry");
    // 必须在动文件之前就失败：文件留在回收站（还能重试），且没回到原位置
    assert.equal((await stat(trashedLog)).size > 0, true, "还原失败时文件必须留在回收站");
    const original = join(home, "sessions", "project-encoded", "session-a");
    assert.equal(await stat(original).then(() => true, () => false), false, "不得半途把文件搬回原位");
    // 条目还是完整的（meta 也在），下一次能正常还原
    const list = await bad.post("trash/list");
    assert.equal(list.body.value.entries.length, 1);
    assert.equal(list.body.value.entries[0].corrupt, false);
  } finally {
    await dropHome(home);
  }
});

// ---- 批量软删（trash/all）----

test("trash/all 缺 confirm:true 时一律 400 confirm-required，且一条都不搬", async () => {
  const home = await makeHome();
  try {
    await seed(home);
    const { post, calls } = harness(home, { archived: ["session-a", "session-b"] });
    // 只认布尔 true：字符串 "true"、1、缺字段都不行（与 trash/empty 同一套判据）
    for (const body of [{}, { confirm: false }, { confirm: "true" }, { confirm: 1 }, { confirm: null }]) {
      const res = await post("trash/all", body);
      assert.equal(res.status, 400, `confirm=${JSON.stringify(body.confirm)} 必须被拒`);
      assert.equal(res.body.error.code, "confirm-required");
    }
    assert.deepEqual(calls, [], "被拒时不得动 registry");
    const log = join(home, "sessions", "project-encoded", "session-a", "session.v4.jsonl.zstd");
    assert.equal((await stat(log)).size > 0, true, "被拒时文件必须原地不动");
    assert.equal(await stat(join(trashRoot(home), "session-a")).then(() => true, () => false), false);
  } finally {
    await dropHome(home);
  }
});

test("trash/all 在 registry 不可用时仍能批量软删（不依赖 registry）", async () => {
  const home = await makeHome();
  try {
    await seed(home);
    const { post } = harness(home, { archived: ["session-a", "session-b"], withoutRegistry: true });
    const res = await post("trash/all", { confirm: true });
    assert.equal(res.status, 200);
    assert.equal(res.body.value.trashed, 2);
    // 两条都进了回收站；归档集合不动（会话继续隐藏，不复活进工作区）
    for (const id of ["session-a", "session-b"]) {
      const log = join(home, "sessions", "project-encoded", id, "session.v4.jsonl.zstd");
      assert.equal(await stat(log).then(() => true, () => false), false, `${id} 已搬走`);
    }
    const entries = (await post("trash/list")).body.value.entries;
    assert.equal(entries.length, 2);
  } finally {
    await dropHome(home);
  }
});

test("trash/all 把整个归档集合搬进回收站，归档集合原样保留", async () => {
  const home = await makeHome();
  try {
    await seed(home);
    const { post, calls, archived } = harness(home, { archived: ["session-a", "session-b"] });
    const res = await post("trash/all", { confirm: true });

    assert.equal(res.status, 200);
    const value = res.body.value;
    assert.equal(value.requested, 2);
    assert.equal(value.trashed, 2);
    assert.equal(value.bytes > 0, true);
    assert.deepEqual(value.failed, []);
    assert.deepEqual(value.skipped, []);
    // 内部用的完整 id 名单不该泄给客户端
    assert.equal("trashedIds" in value, false, "trashedIds 是内部字段，不得出现在回执里");

    // 两条都真的搬走了，回收站里有两条完整条目
    const trashList = await post("trash/list");
    assert.equal(trashList.body.value.entries.length, 2);
    for (const entry of trashList.body.value.entries) {
      assert.equal(entry.corrupt, false);
      assert.equal(entry.wasArchived, true, "批量软删的来源必然是归档条目");
    }
    // 未归档的 session-c 不受影响（它本来就不在归档集合里）
    const untouched = join(home, "sessions", "project-encoded", "session-c", "session.v4.jsonl.zstd");
    assert.equal((await stat(untouched)).size > 0, true);
    // 批量全程零 registry 调用，归档集合原样保留 —— 已删会话
    // 继续隐藏，等「清理孤儿记录」收尾，不会回到工作区列表。
    assert.deepEqual(calls, [], "批量软删不得再碰 registry");
    assert.equal(archived.has("session-a") && archived.has("session-b"), true);
  } finally {
    await dropHome(home);
  }
});

test("trash/all 跳过正在运行的会话并带回 activity 明细，其余照删", async () => {
  const home = await makeHome();
  try {
    await seed(home);
    // 只有 session-b 有活动：探针按 sessionId 分别回答
    const activity = stubActivity();
    activity.probe = async (sessionId) => {
      activity.probed.push(sessionId);
      return sessionId === "session-b" ? [{ kind: "turn" }] : [];
    };
    const { post } = harness(home, { archived: ["session-a", "session-b"], activity });
    const res = await post("trash/all", { confirm: true });

    assert.equal(res.status, 200);
    const value = res.body.value;
    assert.equal(value.trashed, 1, "只有没在跑的那条被搬走");
    assert.equal(value.skipped.length, 1);
    assert.equal(value.skipped[0].sessionId, "session-b");
    assert.equal(value.skipped[0].reason, "session-active");
    assert.deepEqual(value.skipped[0].activity, [{ kind: "turn" }], "前端要据此显示「正在运行：turn」");
    // 在跑的那条一个字节都没搬
    const logB = join(home, "sessions", "project-encoded", "session-b", "session.v4.jsonl.zstd");
    assert.equal((await stat(logB)).size > 0, true);
    assert.equal(await stat(join(trashRoot(home), "session-b")).then(() => true, () => false), false);
    // 单条失败不影响其余条目：这条是本用例的核心
    assert.equal(await stat(join(trashRoot(home), "session-a")).then(() => true, () => false), true);
  } finally {
    await dropHome(home);
  }
});

test("trash/all 带 stopActivity:true 时先停再搬（不再问 probe）", async () => {
  const home = await makeHome();
  try {
    await seed(home);
    const activity = stubActivity({ active: [{ kind: "turn" }] });
    const { post } = harness(home, { archived: ["session-a", "session-b"], activity });
    const res = await post("trash/all", { confirm: true, stopActivity: true });

    assert.equal(res.status, 200);
    assert.equal(res.body.value.trashed, 2, "勾选先停止后必须全部删除成功");
    assert.deepEqual(activity.probed, [], "显式要求停止时不再探测活动状态");
    assert.deepEqual(activity.stops.sort(), ["session-a", "session-b"]);
  } finally {
    await dropHome(home);
  }
});

test("trash/all 跳过日志缺失的条目（归 skipped 而非 failed）", async () => {
  const home = await makeHome();
  try {
    await writeSession(home, { sessionId: "session-a", cwd: "D:\\proj-a", title: "会话甲" });
    // 归档集合里有两条，但 session-ghost 盘上没有日志
    await writeWorkspaceState(home, {
      workspaces: [{ id: "ws", path: "D:\\proj-a", title: "proj-a", sessionIds: ["session-a"] }],
      archived: ["session-a", "session-ghost"],
    });
    const { post } = harness(home, { archived: ["session-a", "session-ghost"] });
    const res = await post("trash/all", { confirm: true });

    assert.equal(res.status, 200);
    const value = res.body.value;
    assert.equal(value.trashed, 1, "只有真有日志的那条被搬");
    assert.deepEqual(value.failed, [], "缺日志不等于删除失败");
    assert.equal(value.skipped.length, 1);
    assert.equal(value.skipped[0].sessionId, "session-ghost");
    assert.equal(value.skipped[0].reason, "no-log");
  } finally {
    await dropHome(home);
  }
});

test("trash/all 单条搬文件失败不中断整批，且失败如实回报", async () => {
  const home = await makeHome();
  try {
    await seed(home);
    // 先在回收站里占住 session-b 的名字：moveToTrash 会 409 trash-exists
    await mkdir(join(trashRoot(home), "session-b"), { recursive: true });
    const { post } = harness(home, { archived: ["session-a", "session-b"] });
    const res = await post("trash/all", { confirm: true });

    assert.equal(res.status, 200, "一条失败不该让整批变成 5xx");
    const value = res.body.value;
    assert.equal(value.trashed, 1);
    assert.equal(value.failed.length, 1);
    assert.equal(value.failed[0].sessionId, "session-b");
    assert.equal(value.failed[0].code, "trash-exists");
    // session-a 仍被正常搬走
    assert.equal(await stat(join(trashRoot(home), "session-a", "session", "session.v4.jsonl.zstd"))
      .then(() => true, () => false), true);
  } finally {
    await dropHome(home);
  }
});

test("trash/all 在归档集合为空时成功返回零值（不是错误）", async () => {
  const home = await makeHome();
  try {
    await writeSession(home, { sessionId: "session-a", cwd: "D:\\proj-a", title: "会话甲" });
    // 归档集合真的是空的（批量目标集合读的是文件，与面板列表同源）
    await writeWorkspaceState(home, {
      workspaces: [{ id: "ws", path: "D:\\proj-a", title: "proj-a", sessionIds: ["session-a"] }],
      archived: [],
    });
    const { post } = harness(home, { archived: [] });
    const res = await post("trash/all", { confirm: true });
    assert.equal(res.status, 200);
    assert.equal(res.body.value.requested, 0);
    assert.equal(res.body.value.trashed, 0);
    assert.equal(res.body.value.bytes, 0);
    assert.deepEqual(res.body.value.failed, []);
    assert.deepEqual(res.body.value.skipped, []);
  } finally {
    await dropHome(home);
  }
});

test("trash/all 带 query 时只处理筛选范围内的会话", async () => {
  const home = await makeHome();
  try {
    await seed(home);
    const { post } = harness(home, { archived: ["session-a", "session-b"] });
    // 只删「会话乙」（session-b）
    const res = await post("trash/all", { confirm: true, query: "会话乙" });

    assert.equal(res.status, 200);
    assert.equal(res.body.value.requested, 1);
    assert.equal(res.body.value.trashed, 1);
    assert.equal(res.body.value.bytes > 0, true);
    // 只有 session-b 进了回收站；session-a 的日志必须原地不动。
    // 这里断言盘上状态而不是 list：假 registry 不回写 workspace.json，
    // 列表仍会按文件里的归档集合显示两条，那不代表批量删错了对象。
    assert.equal(await stat(join(trashRoot(home), "session-b", "session", "session.v4.jsonl.zstd"))
      .then(() => true, () => false), true);
    assert.equal(await stat(join(trashRoot(home), "session-a")).then(() => true, () => false), false);
    const logA = join(home, "sessions", "project-encoded", "session-a", "session.v4.jsonl.zstd");
    assert.equal((await stat(logA)).size > 0, true, "筛选范围外的会话不得被动");
  } finally {
    await dropHome(home);
  }
});

test("trash/all 降级（activity 不可用）时放行且只 warn 一次", async () => {
  const home = await makeHome();
  try {
    await seed(home);
    const { post, logs } = harness(home, { archived: ["session-a", "session-b"], activity: null });
    const res = await post("trash/all", { confirm: true });

    assert.equal(res.status, 200, "降级不等于失败");
    assert.equal(res.body.value.trashed, 2);
    const warns = logs.filter((entry) => entry[0] === "warn" && /bulk trash will not check/.test(String(entry[1])));
    assert.equal(warns.length, 1, "两条会话也只留一条 warn，不得重复输出");
  } finally {
    await dropHome(home);
  }
});

