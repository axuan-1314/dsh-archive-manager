// REST 层测试：把 API 当成真实 HTTP 契约来验，而不是直接调函数。
//
// 这里验证的是「客户端会看到什么」：状态码、错误码、body 形状、缓存头。
// 用假 registry 模拟 workspaceRegistry，因为真实 registry 需要整个宿主内核；
// 契约上只需它有 archiveSession/unarchiveSession 两个方法。
import assert from "node:assert/strict";
import { mkdir, readFile, rename, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { API_PREFIX, makeRoutes } from "../lib/api.js";
import { PluginError, trashRoot } from "../lib/paths.js";
import { dropHome, makeHome, pathLeakVariants, readTrashMeta, stubActivity, withFsPatches, writeProjcache, writeSession, writeWorkspaceState, writeWorkspaceStateV3 } from "./helpers.js";

/**
 * 断言 HTTP 回执（解析后的 body 序列化文本）不含沙箱 home 的任一泄漏形态。
 * @param {{ body: unknown }} res
 * @param {string} home
 * @param {string} label
 */
function assertNoHomeLeak(res, home, label) {
  const haystack = JSON.stringify(res.body ?? null).toLowerCase();
  for (const variant of pathLeakVariants(home)) {
    assert.equal(haystack.includes(variant.toLowerCase()), false, `${label} 回执泄漏沙箱路径形态：${variant}`);
  }
}

/** 归一化路径的末 n 段（统一分隔符，Windows 下忽略大小写），用于 fs 打桩匹配目标。 */
function pathTail(path, n) {
  const segments = String(path).replace(/[\\/]+/g, "/").split("/").filter((part) => part.length > 0);
  return segments.slice(-n).join("/").toLowerCase();
}

/** 是否为本次请求的还原 staging 路径（<destination>.restoring-<uuid>）。 */
const isRestoringPath = (path) => /\.restoring-[0-9a-f-]{36}$/i.test(String(path));

/**
 * 造一套路由 + 假 registry + 记录调用。
 * @param {string} home
 * @param {{
 *   archived?: string[],
 *   withoutRegistry?: boolean,
 *   archiveSessionError?: Error,
 *   activity?: ReturnType<typeof stubActivity> | null,
 *   hostDelete?: boolean | ((sessionId: string) => Promise<string[]>),
 *   live?: { liveMembers: (sessionId: string) => Promise<string[]> } | null,
 * }} [opts]
 *   archiveSessionError 给定时假 registry 的 archiveSession 抛该错误，
 *   用来验证 trash/restore 的部分成功回执（archiveError）。
 */
function harness(home, opts = {}) {
  const calls = [];
  const archived = new Set(opts.archived ?? []);
  const registry = opts.withoutRegistry === true
    ? () => null
    : () => ({
        async archiveSession(sessionId) {
          calls.push(["archiveSession", sessionId]);
          if (opts.archiveSessionError !== undefined) throw opts.archiveSessionError;
          archived.add(sessionId);
        },
        async unarchiveSession(sessionId) {
          calls.push(["unarchiveSession", sessionId]);
          archived.delete(sessionId);
        },
        // 仅在显式要求「宿主支持 deleteSession」时挂上；默认假 registry 模拟旧宿主，
        // 让既有回退路径测试继续覆盖 unarchiveSession + detachSession。
        ...(opts.hostDelete === undefined || opts.hostDelete === false
          ? {}
          : {
              async deleteSession(sessionId) {
                calls.push(["deleteSession", sessionId]);
                if (typeof opts.hostDelete === "function") return await opts.hostDelete(sessionId);
                // 与宿主 forgetDeletedSessions 同语义：摘归档/置顶/工作区槽位
                const path = join(home, "storages", "workspace.json");
                const raw = JSON.parse(await readFile(path, "utf8"));
                raw.global.archivedSessionIds = (raw.global.archivedSessionIds ?? []).filter((id) => id !== sessionId);
                raw.global.pinnedSessionIds = (raw.global.pinnedSessionIds ?? []).filter((id) => id !== sessionId);
                for (const record of Object.values(raw.tables?.workspaces ?? {})) {
                  if (Array.isArray(record.sessionIds)) {
                    record.sessionIds = record.sessionIds.filter((id) => id !== sessionId);
                  }
                }
                await writeFile(path, JSON.stringify(raw, null, 2), "utf8");
                return [sessionId];
              },
            }),
        // 宿主 WorkspaceRegistry.get(workspaceId) → entity（含 detachSession）
        get(workspaceId) {
          calls.push(["get", workspaceId]);
          return {
            async detachSession(sessionId) {
              calls.push(["detachSession", sessionId]);
              // 与宿主 WorkspaceEntity 同语义：把槽位从 workspace.json 摘掉
              const path = join(home, "storages", "workspace.json");
              const raw = JSON.parse(await readFile(path, "utf8"));
              for (const record of Object.values(raw.tables?.workspaces ?? {})) {
                if (Array.isArray(record.sessionIds) && record.sessionIds.includes(sessionId)) {
                  record.sessionIds = record.sessionIds.filter((id) => id !== sessionId);
                }
              }
              await writeFile(path, JSON.stringify(raw, null, 2), "utf8");
            },
          };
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
  const routes = makeRoutes({ home, log, registry, activity, live: opts.live ?? null });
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

/**
 * 造「3 条归档会话」的 home（a/b/c 全部在归档集合里），供批量软删用例。
 * @param {string} home
 */
async function seedThreeArchived(home) {
  await seed(home);
  await writeWorkspaceState(home, {
    workspaces: [
      { id: "ws-a", path: "D:\\proj-a", title: "proj-a", sessionIds: ["session-a", "session-c"] },
      { id: "ws-b", path: "D:\\proj-b", title: "proj-b", sessionIds: ["session-b"] },
    ],
    archived: ["session-a", "session-b", "session-c"],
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

test("detail 支持 trashedId：回收站中的会话返回与 trash 前 {sessionId} 一致的详情，且不碰真实 sessions", async () => {
  const home = await makeHome();
  try {
    await seed(home);
    const { post } = harness(home, { archived: ["session-a", "session-b"] });
    const before = await post("detail", { sessionId: "session-a" });
    assert.equal(before.status, 200);
    assert.equal(before.body.ok, true);
    assert.equal(before.body.value.error, undefined);
    assert.equal(before.body.value.firstUserMessage, "会话甲");
    assert.equal(before.body.value.eventCountExact, true);

    const trashed = await post("trash", { sessionId: "session-a" });
    assert.equal(trashed.status, 200);
    const liveLog = join(home, "sessions", "project-encoded", "session-a", "session.v4.jsonl.zstd");
    const trashLog = join(trashRoot(home), "session-a", "session", "session.v4.jsonl.zstd");
    assert.equal(await stat(liveLog).then(() => true, () => false), false, "真实 sessions 下日志已搬走");
    const trashSizeBefore = (await stat(trashLog)).size;

    const after = await post("detail", { trashedId: "session-a" });
    assert.equal(after.status, 200);
    assert.equal(after.body.ok, true);
    assert.deepEqual(after.body.value, before.body.value, "回收站预览与归档详情响应形状/内容完全一致");

    // 用 sessionId 再查查不到（证明 trashedId 读的是回收站副本而不是真实 sessions）
    const liveAfter = await post("detail", { sessionId: "session-a" });
    assert.equal(liveAfter.status, 200);
    assert.equal(liveAfter.body.value.error, "session log not found on disk");

    // 预览是只读：回收站副本与条目原样保留
    assert.equal((await stat(trashLog)).size, trashSizeBefore);
    const listed = await post("trash/list");
    assert.equal(listed.body.value.entries.some((entry) => entry.trashedId === "session-a"), true);
  } finally {
    await dropHome(home);
  }
});

test("detail 对不存在/缺失 payload/无日志的 trashedId 返回 200 软错误 not found", async () => {
  const home = await makeHome();
  try {
    const { post } = harness(home, { archived: [] });
    const expected = {
      firstUserMessage: null,
      eventCount: null,
      eventCountExact: false,
      header: null,
      error: "session log not found on disk",
    };

    // 1) 回收站目录根本不存在
    const missingRoot = await post("detail", { trashedId: "session-nope" });
    assert.equal(missingRoot.status, 200);
    assert.equal(missingRoot.body.ok, true);
    assert.deepEqual(missingRoot.body.value, expected);

    // 2) 条目目录存在但没有 session/ payload
    await mkdir(join(trashRoot(home), "session-no-payload"), { recursive: true });
    const noPayload = await post("detail", { trashedId: "session-no-payload" });
    assert.equal(noPayload.status, 200);
    assert.deepEqual(noPayload.body.value, expected);

    // 3) session/ 目录存在但没有日志文件（空 payload）
    await mkdir(join(trashRoot(home), "session-no-log", "session"), { recursive: true });
    const noLog = await post("detail", { trashedId: "session-no-log" });
    assert.equal(noLog.status, 200);
    assert.deepEqual(noLog.body.value, expected);

    // 4) 有日志文件但是坏数据：走解码软错误（证明读取路径确实生效），文案仍脱敏
    const badDir = join(trashRoot(home), "session-bad", "session");
    await mkdir(badDir, { recursive: true });
    await writeFile(join(badDir, "session.v4.jsonl.zstd"), "not zstd", "utf8");
    const bad = await post("detail", { trashedId: "session-bad" });
    assert.equal(bad.status, 200);
    assert.match(bad.body.value.error, /^cannot decode session log/);
  } finally {
    await dropHome(home);
  }
});

test("detail 同时传非 null 的 sessionId 与 trashedId 返回 400；显式 null 视为未提供；非法 trashedId 仍 400", async () => {
  const home = await makeHome();
  try {
    await seed(home);
    const { post } = harness(home, { archived: ["session-a", "session-b"] });
    // session-a 移入回收站（供 trashedId 路径）；session-b 留在盘上
    assert.equal((await post("trash", { sessionId: "session-a" })).status, 200);
    const liveB = await post("detail", { sessionId: "session-b" });
    assert.equal(liveB.status, 200);
    assert.equal(liveB.body.value.firstUserMessage, "会话乙");

    // 两者都是真值 → 400 互斥错误
    const both = await post("detail", { sessionId: "session-b", trashedId: "session-a" });
    assert.equal(both.status, 400);
    assert.equal(both.body.ok, false);
    assert.equal(both.body.error.code, "bad-request");
    assert.equal(both.body.error.message, "provide exactly one of sessionId or trashedId");

    // 显式 null 与 undefined 同义（未提供）：{sessionId, trashedId:null} 正常走会话详情
    const sessionWithNullTrashed = await post("detail", { sessionId: "session-b", trashedId: null });
    assert.equal(sessionWithNullTrashed.status, 200);
    assert.equal(sessionWithNullTrashed.body.ok, true);
    assert.equal(sessionWithNullTrashed.body.value.firstUserMessage, "会话乙");

    // {sessionId:null, trashedId} 正常走回收站预览
    const trashedWithNullSession = await post("detail", { sessionId: null, trashedId: "session-a" });
    assert.equal(trashedWithNullSession.status, 200);
    assert.equal(trashedWithNullSession.body.ok, true);
    assert.equal(trashedWithNullSession.body.value.firstUserMessage, "会话甲");

    // trashedId:null 等于两者都没给 → 沿用 invalid sessionId 400
    for (const body of [{ trashedId: null }, { sessionId: null, trashedId: null }, {}]) {
      const res = await post("detail", body);
      assert.equal(res.status, 400, `${JSON.stringify(body)} 应 400`);
      assert.equal(res.body.error.code, "bad-request");
      assert.match(res.body.error.message, /^invalid sessionId:/);
    }

    // trashedId 是非 null 非 string 或非法字符串：经 assertSessionId → 400
    for (const bad of ["../x", "a/b", "a\\b", "", 123, false]) {
      const res = await post("detail", { trashedId: bad });
      assert.equal(res.status, 400, `trashedId=${JSON.stringify(bad)} 应 400`);
      assert.equal(res.body.error.code, "bad-request");
    }
    // sessionId 显式 null 但 trashedId 非法同样 400
    const nullSessionBadTrashed = await post("detail", { sessionId: null, trashedId: "../x" });
    assert.equal(nullSessionBadTrashed.status, 400);
    assert.equal(nullSessionBadTrashed.body.error.code, "bad-request");
  } finally {
    await dropHome(home);
  }
});

test("detail {trashedId} 拒绝回收站条目/session payload 经 junction 指向盘外（403 forbidden-path，不泄漏路径）", async (t) => {
  const home = await makeHome();
  try {
    const { post } = harness(home, { archived: [] });
    // 一份有效日志作为盘外目标的内容
    const { path: sourceLog } = await writeSession(home, { sessionId: "session-src", cwd: "D:\\x", title: "盘外日志" });
    const logBytes = await readFile(sourceLog);

    // 场景 1：条目目录正常，session/ 是指向盘外的 junction（内含有效日志）
    const outsidePayload = join(home, "outside-payload");
    await mkdir(outsidePayload, { recursive: true });
    await writeFile(join(outsidePayload, "session.v4.jsonl.zstd"), logBytes);
    const entryDir = join(trashRoot(home), "session-escape-payload");
    await mkdir(entryDir, { recursive: true });
    const payloadLinked = await symlink(outsidePayload, join(entryDir, "session"), "junction").then(() => true, () => false);
    if (!payloadLinked) {
      t.skip("当前平台/权限不支持创建目录 junction/symlink，跳过回收站 payload 越界用例");
      return;
    }
    const payloadRes = await post("detail", { trashedId: "session-escape-payload" });
    assert.equal(payloadRes.status, 403);
    assert.equal(payloadRes.body.ok, false);
    assert.equal(payloadRes.body.error.code, "forbidden-path");
    const payloadHaystack = JSON.stringify(payloadRes.body).toLowerCase();
    for (const variant of [...pathLeakVariants(home), ...pathLeakVariants(outsidePayload)]) {
      assert.equal(payloadHaystack.includes(variant.toLowerCase()), false,
        `forbidden-path 回执泄漏路径形态：${variant}`);
    }

    // 场景 2（可行时）：回收站条目目录本身是指向盘外的 junction
    const outsideEntry = join(home, "outside-entry");
    await mkdir(join(outsideEntry, "session"), { recursive: true });
    await writeFile(join(outsideEntry, "session", "session.v4.jsonl.zstd"), logBytes);
    const entryLinked = await symlink(outsideEntry, join(trashRoot(home), "session-escape-entry"), "junction").then(() => true, () => false);
    if (entryLinked) {
      const entryRes = await post("detail", { trashedId: "session-escape-entry" });
      assert.equal(entryRes.status, 403);
      assert.equal(entryRes.body.ok, false);
      assert.equal(entryRes.body.error.code, "forbidden-path");
      const entryHaystack = JSON.stringify(entryRes.body).toLowerCase();
      for (const variant of [...pathLeakVariants(home), ...pathLeakVariants(outsideEntry)]) {
        assert.equal(entryHaystack.includes(variant.toLowerCase()), false,
          `条目目录越界回执泄漏路径形态：${variant}`);
      }
    }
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
    // 顺序约束：registry 不可用的 500 no-registry 先于日志检查（哪怕盘上没有日志）
    const ghost = await post("restore", { sessionId: "session-ghost" });
    assert.equal(ghost.status, 500);
    assert.equal(ghost.body.error.code, "no-registry");
  } finally {
    await dropHome(home);
  }
});

test("restore 对盘上没有日志的归档记录（无目录 / 只有空目录）返回 409 no-log，不调 registry、归档集合不变", async () => {
  const home = await makeHome();
  try {
    await seed(home);
    // 归档孤儿 session-ghost：目录与日志都不在；session-empty-dir：只有空目录无日志
    await mkdir(join(home, "sessions", "project-encoded", "session-empty-dir"), { recursive: true });
    await writeProjcache(home, "session-empty-dir", { title: "空目录" });
    await writeWorkspaceState(home, {
      workspaces: [
        { id: "ws-a", path: "D:\\proj-a", title: "proj-a", sessionIds: ["session-a", "session-empty-dir"] },
        { id: "ws-b", path: "D:\\proj-b", title: "proj-b", sessionIds: ["session-b"] },
      ],
      archived: ["session-a", "session-b", "session-ghost", "session-empty-dir"],
      pinned: ["session-a"],
    });
    const { post, calls, archived } = harness(home, {
      archived: ["session-a", "session-b", "session-ghost", "session-empty-dir"],
    });

    for (const sessionId of ["session-ghost", "session-empty-dir"]) {
      const res = await post("restore", { sessionId });
      assert.equal(res.status, 409, `${sessionId} 应 409`);
      assert.equal(res.body.ok, false);
      assert.equal(res.body.error.code, "no-log");
      assert.match(res.body.error.message, new RegExp(`session '${sessionId}' has no session log on disk`));
      assert.match(res.body.error.message, /orphans\/remove/);
    }
    assert.deepEqual(calls, [], "no-log 守卫必须在 unarchiveSession 之前拒绝，一条 registry 调用都不发");
    assert.deepEqual([...archived].sort(), ["session-a", "session-b", "session-empty-dir", "session-ghost"], "归档集合不变");
    // 归档集合文件也没被改动
    const raw = JSON.parse(await readFile(join(home, "storages", "workspace.json"), "utf8"));
    assert.deepEqual(raw.global.archivedSessionIds, ["session-a", "session-b", "session-ghost", "session-empty-dir"]);

    // 同一份 home 里，有日志的归档会话仍可正常 restore
    const restored = await post("restore", { sessionId: "session-a" });
    assert.equal(restored.status, 200);
    assert.deepEqual(calls, [["unarchiveSession", "session-a"]]);
  } finally {
    await dropHome(home);
  }
});

test("trash 端点把会话移入回收站，归档集合原样保留（0.4.0 关键语义）", async () => {
  const home = await makeHome();
  try {
    await seed(home);
    const { post, calls, archived } = harness(home, { archived: ["session-a", "session-b"] });
    const { status, body } = await post("trash", { sessionId: "session-a" });

    assert.equal(status, 200);
    assert.equal(body.value.trashedId, "session-a");
    assert.equal(body.value.bytes > 0, true);
    // 0.4.0 语义变更：搬完文件**不再** unarchive。宿主的契约是「归档从不碰
    // workspace 记账 —— unarchive 就是把会话放回原工作区槽位」。删了日志还
    // 摘归档集合，等于把一条没有日志的会话放回工作区列表（当次运行里内存
    // header 索引还是旧的，candidateMatches 照样匹配），用户实测撞上
    // 「点清理，记录又回到工作区」。归档记录仍在集合里但列表过滤掉（只在回收站
    // tab 显示），永久删除时由 trash/purge·empty 自动摘掉。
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

test("归档会话移入回收站后从归档列表与统计消失，还原后回到归档列表", async () => {
  const home = await makeHome();
  try {
    await seed(home);
    const { post } = harness(home, { archived: ["session-a", "session-b"] });
    const before = await post("list");
    assert.equal(before.body.value.total, 2);

    const trashed = await post("trash", { sessionId: "session-a" });
    assert.equal(trashed.status, 200);

    const afterTrash = await post("list");
    assert.equal(afterTrash.body.value.total, 1);
    assert.equal(afterTrash.body.value.items.some((item) => item.sessionId === "session-a"), false,
      "已移入回收站的归档会话不得留在归档列表（回收站 tab 自有条目）");
    const statsAfter = await post("stats");
    assert.equal(statsAfter.body.value.archived, 1, "stats.archived 与归档列表同源");
    const trashList = await post("trash/list");
    assert.equal(trashList.body.value.entries.some((entry) => entry.trashedId === "session-a"), true,
      "回收站列表里有且仅有一份");

    const restored = await post("trash/restore", { trashedId: "session-a" });
    assert.equal(restored.status, 200);
    const afterRestore = await post("list");
    assert.equal(afterRestore.body.value.total, 2);
    assert.equal(afterRestore.body.value.items.some((item) => item.sessionId === "session-a"), true,
      "从回收站还原后回到归档列表");
  } finally {
    await dropHome(home);
  }
});

test("trash 在 v3 工作区下把 environments 主目录写进 meta.cwd", async () => {
  const home = await makeHome();
  try {
    await writeSession(home, { sessionId: "session-v3", cwd: "D:\\from-log", title: "v3 会话" });
    await writeWorkspaceStateV3(home, {
      workspaces: [{
        id: "ws-v3",
        title: "v3 项目",
        sessionIds: ["session-v3"],
        path: "D:\\repos\\v3-main",
      }],
      archived: ["session-v3"],
    });

    const { post } = harness(home, { archived: ["session-v3"] });
    const { status, body } = await post("trash", { sessionId: "session-v3" });
    assert.equal(status, 200);
    assert.equal(body.value.trashedId, "session-v3");
    assert.equal((await readTrashMeta(home, "session-v3")).cwd, "D:\\repos\\v3-main");
  } finally {
    await dropHome(home);
  }
});

test("trash 在 workspace 解析不出目录时 meta.cwd 写 null 而不是空串", async () => {
  const home = await makeHome();
  try {
    await writeSession(home, { sessionId: "session-nopath", cwd: "D:\\from-log" });
    await writeWorkspaceStateV3(home, {
      workspaces: [{
        id: "ws-nopath",
        title: "无目录",
        sessionIds: ["session-nopath"],
        environmentId: "env-missing",
      }],
      archived: ["session-nopath"],
    });

    const { post } = harness(home, { archived: ["session-nopath"] });
    const { status, body } = await post("trash", { sessionId: "session-nopath" });
    assert.equal(status, 200);
    assert.equal(body.value.trashedId, "session-nopath");
    const meta = await readTrashMeta(home, "session-nopath");
    assert.equal(meta.cwd, null);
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
    // 0.4.0 语义：对任何会话，搬完文件都不再写集合。非归档会话的 workspace
    // 槽位会留到宿主重启（重启后 header 索引按盘面重建，没日志的 id 被
    // candidateMatches 过滤掉）——但必须留下 warn，不许静默。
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
    assert.equal(body.ok, true);
    assert.equal(body.value.sessionId, "session-a");
    // 0.4.0 起 trash 不再摘集合：id 从未离开归档集合，restore 这一侧的
    // archiveSession 只是幂等兜底（万一集合被外部改过，还原时补回来）。
    // 所以 trash 阶段零调用，restore 阶段恰有一次 archiveSession。
    assert.deepEqual(calls, [["archiveSession", "session-a"]]);
    // 成功回执字段齐全：wasArchived 如实回报，archiveError 为 null，
    // archivedSessionIds 从盘上重新读回。
    assert.equal(body.value.wasArchived, true);
    assert.equal(body.value.archiveError, null);
    assert.deepEqual(body.value.archivedSessionIds, ["session-a", "session-b"]);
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
    const { status, body } = await post("trash/restore", { trashedId: "session-c" });
    assert.equal(status, 200);
    // restore 这一侧仍然是条件判断：archiveSession 不是幂等空操作，它会真的
    // 把会话塞进集合。删除前没归档的会话还原后不该突然出现在归档列表里。
    // （0.4.0 起 trash 那一侧干脆零调用，见 trash 路由注释。）
    assert.deepEqual(calls, []);
    // 无需归档时 archiveError 恒为 null，wasArchived 如实为 false。
    assert.equal(body.value.wasArchived, false);
    assert.equal(body.value.archiveError, null);
    assert.ok(Array.isArray(body.value.archivedSessionIds));
  } finally {
    await dropHome(home);
  }
});

test("trash/restore 归档态恢复失败时返回部分成功回执（文件已还原，archiveError 如实回报）", async () => {
  const home = await makeHome();
  try {
    await seed(home);
    const { post, calls, logs } = harness(home, {
      archived: ["session-a", "session-b"],
      archiveSessionError: new Error("archive failed at C:\\secret\\path"),
    });
    await post("trash", { sessionId: "session-a" });
    calls.length = 0;
    const res = await post("trash/restore", { trashedId: "session-a" });

    assert.equal(res.status, 200, "文件已还原，不应把整次还原判成 500");
    assert.equal(res.body.ok, true);
    const value = res.body.value;
    assert.equal(value.sessionId, "session-a");
    assert.equal(value.wasArchived, true);
    assert.deepEqual(value.archiveError, {
      code: "internal",
      message: "internal error (details in the host log)",
    });
    assert.deepEqual(calls, [["archiveSession", "session-a"]]);
    // 文件已回到 sessions 原位置、回收站条目已消失
    const restoredLog = join(home, "sessions", "project-encoded", "session-a", "session.v4.jsonl.zstd");
    assert.equal((await stat(restoredLog)).size > 0, true);
    assert.equal(await stat(join(trashRoot(home), "session-a")).then(() => true, () => false), false);
    // archivedSessionIds 是还原后从 workspace.json 读回的真值
    const stateRaw = JSON.parse(await readFile(join(home, "storages", "workspace.json"), "utf8"));
    assert.deepEqual(value.archivedSessionIds, stateRaw.global.archivedSessionIds);
    // 归档态恢复失败必须进 host log（含内部细节的原始错误留在日志里）
    assert.equal(logs.some((entry) => entry[0] === "error" && /could not re-archive/.test(String(entry[1]))), true);
  } finally {
    await dropHome(home);
  }
});

test("trash/restore 归档态恢复遇到 PluginError 时 archiveError 沿用自身 code/message", async () => {
  const home = await makeHome();
  try {
    await seed(home);
    const { post } = harness(home, {
      archived: ["session-a", "session-b"],
      archiveSessionError: new PluginError("no-workspace", "workspace registry refused the archive write"),
    });
    await post("trash", { sessionId: "session-a" });
    const res = await post("trash/restore", { trashedId: "session-a" });

    assert.equal(res.status, 200);
    assert.equal(res.body.ok, true);
    assert.equal(res.body.value.wasArchived, true);
    assert.deepEqual(res.body.value.archiveError, {
      code: "no-workspace",
      message: "workspace registry refused the archive write",
    });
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

test("trash/purge 删除负载后同步摘掉归档记录与工作区槽位", async () => {
  const home = await makeHome();
  try {
    await seed(home);
    const { post, calls } = harness(home, { archived: ["session-a"] });
    await post("trash", { sessionId: "session-a" });
    const { status, body } = await post("trash/purge", { trashedId: "session-a" });

    assert.equal(status, 200);
    assert.deepEqual(body.value.recordCleanup, {
      archiveRemoved: true,
      slotsDetached: ["ws-a"],
      error: null,
    });
    assert.deepEqual(calls.filter((c) => c[0] === "unarchiveSession"), [["unarchiveSession", "session-a"]]);
    assert.deepEqual(calls.filter((c) => c[0] === "detachSession"), [["detachSession", "session-a"]]);
    const raw = JSON.parse(await readFile(join(home, "storages", "workspace.json"), "utf8"));
    assert.equal(raw.tables.workspaces["ws-a"].sessionIds.includes("session-a"), false);
  } finally {
    await dropHome(home);
  }
});

test("trash/purge 在 registry 缺席时仍删文件，recordCleanup 如实回报 no-registry", async () => {
  const home = await makeHome();
  try {
    await seed(home);
    const { post } = harness(home, { archived: ["session-a"], withoutRegistry: true });
    await post("trash", { sessionId: "session-a" });
    const { status, body } = await post("trash/purge", { trashedId: "session-a" });

    assert.equal(status, 200);
    assert.equal(body.value.deleted, true);
    assert.equal(body.value.recordCleanup.archiveRemoved, false);
    assert.deepEqual(body.value.recordCleanup.slotsDetached, []);
    assert.equal(body.value.recordCleanup.error.code, "no-registry");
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

test("trash/purge 优先走宿主 deleteSession：不再手动解归档/摘槽位，并返回 removedSessionIds", async () => {
  const home = await makeHome();
  try {
    await seed(home);
    const { post, calls } = harness(home, { archived: ["session-a"], hostDelete: true });
    await post("trash", { sessionId: "session-a" });
    const { status, body } = await post("trash/purge", { trashedId: "session-a" });

    assert.equal(status, 200);
    assert.deepEqual(body.value.removedSessionIds, ["session-a"]);
    assert.deepEqual(body.value.recordCleanup, {
      archiveRemoved: true,
      slotsDetached: ["ws-a"],
      error: null,
    });
    assert.deepEqual(calls.filter((c) => c[0] === "deleteSession"), [["deleteSession", "session-a"]]);
    assert.equal(calls.some((c) => c[0] === "unarchiveSession" || c[0] === "detachSession"), false);
    const raw = JSON.parse(await readFile(join(home, "storages", "workspace.json"), "utf8"));
    assert.equal(raw.global.archivedSessionIds.includes("session-a"), false);
    assert.equal(raw.global.pinnedSessionIds.includes("session-a"), false);
    assert.equal(raw.tables.workspaces["ws-a"].sessionIds.includes("session-a"), false);
    assert.equal(await stat(join(trashRoot(home), "session-a")).then(() => true, () => false), false);
  } finally {
    await dropHome(home);
  }
});

test("trash/purge 把宿主 deleteSession 返回的子孙会话一并放进 removedSessionIds", async () => {
  const home = await makeHome();
  try {
    await seed(home);
    const { post } = harness(home, {
      archived: ["session-a"],
      hostDelete: async () => ["session-a", "session-a-child"],
    });
    await post("trash", { sessionId: "session-a" });
    const { status, body } = await post("trash/purge", { trashedId: "session-a" });

    assert.equal(status, 200);
    assert.deepEqual(body.value.removedSessionIds, ["session-a", "session-a-child"]);
  } finally {
    await dropHome(home);
  }
});

test("trash/purge 宿主不认识该会话时仍删负载，并回落清理归档记录与工作区槽位", async () => {
  const home = await makeHome();
  try {
    await seed(home);
    const { post, calls } = harness(home, {
      archived: ["session-a"],
      hostDelete: async (sessionId) => {
        const error = new Error(`cannot delete session '${sessionId}': live sessions and session persistence hold no such session`);
        error.name = "WorkspaceUnknownSessionError";
        throw error;
      },
    });
    await post("trash", { sessionId: "session-a" });
    const { status, body } = await post("trash/purge", { trashedId: "session-a" });

    assert.equal(status, 200);
    assert.deepEqual(body.value.removedSessionIds, ["session-a"]);
    assert.deepEqual(body.value.recordCleanup, {
      archiveRemoved: true,
      slotsDetached: ["ws-a"],
      error: null,
    });
    assert.deepEqual(calls.filter((c) => c[0] === "unarchiveSession"), [["unarchiveSession", "session-a"]]);
    assert.deepEqual(calls.filter((c) => c[0] === "detachSession"), [["detachSession", "session-a"]]);
    assert.equal(await stat(join(trashRoot(home), "session-a")).then(() => true, () => false), false);
  } finally {
    await dropHome(home);
  }
});

test("trash/purge 宿主拒绝删除时保留回收站条目并返回 409 host-delete-failed", async () => {
  const home = await makeHome();
  try {
    await seed(home);
    const hostError = new Error("cannot delete session 'session-a': releasing session(s) session-a did not finish");
    hostError.name = "WorkspaceSessionDeleteFailedError";
    const { post, logs } = harness(home, {
      archived: ["session-a"],
      hostDelete: async () => { throw hostError; },
    });
    await post("trash", { sessionId: "session-a" });
    const { status, body } = await post("trash/purge", { trashedId: "session-a" });

    assert.equal(status, 409);
    assert.equal(body.ok, false);
    assert.equal(body.error.code, "host-delete-failed");
    assertNoHomeLeak({ body }, home, "host-delete-failed");
    // 负载与条目必须原样保留，宿主侧索引也未被插件手动改写
    assert.equal(await stat(join(trashRoot(home), "session-a", "session")).then(() => true, () => false), true);
    const raw = JSON.parse(await readFile(join(home, "storages", "workspace.json"), "utf8"));
    assert.equal(raw.global.archivedSessionIds.includes("session-a"), true);
    assert.equal(raw.tables.workspaces["ws-a"].sessionIds.includes("session-a"), true);
    assert.equal(logs.some((entry) => entry[0] === "error" && entry[2] === hostError), true);
  } finally {
    await dropHome(home);
  }
});

test("trash/purge 对仍被宿主加载的会话返回 409 session-live，且不调用宿主删除、保留回收站条目", async () => {
  const home = await makeHome();
  try {
    await seed(home);
    let liveIds = [];
    const { post, calls } = harness(home, {
      archived: ["session-a"],
      hostDelete: true,
      live: { liveMembers: async () => liveIds },
    });
    await post("trash", { sessionId: "session-a" });
    liveIds = ["session-a"];
    const { status, body } = await post("trash/purge", { trashedId: "session-a" });

    assert.equal(status, 409);
    assert.equal(body.ok, false);
    assert.equal(body.error.code, "session-live");
    assert.deepEqual(calls.filter((c) => c[0] === "deleteSession"), []);
    assert.equal(await stat(join(trashRoot(home), "session-a", "session")).then(() => true, () => false), true);
    const raw = JSON.parse(await readFile(join(home, "storages", "workspace.json"), "utf8"));
    assert.equal(raw.global.archivedSessionIds.includes("session-a"), true);
  } finally {
    await dropHome(home);
  }
});

test("trash/purge 用 meta.json 的 sessionId 调宿主删除（trashedId 只是目录名）", async () => {
  const home = await makeHome();
  try {
    await seed(home);
    const { post, calls } = harness(home, { archived: ["session-a"], hostDelete: true });
    await post("trash", { sessionId: "session-a" });
    await rename(join(trashRoot(home), "session-a"), join(trashRoot(home), "renamed-entry"));
    const { status, body } = await post("trash/purge", { trashedId: "renamed-entry" });

    assert.equal(status, 200);
    assert.deepEqual(calls.filter((c) => c[0] === "deleteSession"), [["deleteSession", "session-a"]]);
    assert.deepEqual(body.value.removedSessionIds, ["session-a"]);
    assert.equal(await stat(join(trashRoot(home), "renamed-entry")).then(() => true, () => false), false);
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
    const { post, calls } = harness(home, { archived: ["session-a", "session-b"] });
    await post("trash", { sessionId: "session-a" });
    await post("trash", { sessionId: "session-b" });
    const { status, body } = await post("trash/empty", { confirm: true });

    assert.equal(status, 200);
    assert.equal(body.value.deleted, 2);
    assert.deepEqual(body.value.failed, []);
    assert.equal(body.value.bytes > 0, true);
    // 每条负载删掉后都同步摘了归档记录与工作区槽位
    assert.equal(body.value.recordCleanups.length, 2);
    assert.deepEqual(body.value.recordCleanups.map((entry) => entry.archiveRemoved), [true, true]);
    assert.deepEqual(body.value.recordCleanupFailed, []);
    assert.deepEqual(calls.filter((c) => c[0] === "detachSession").map((c) => c[1]).sort(),
      ["session-a", "session-b"]);
    const raw = JSON.parse(await readFile(join(home, "storages", "workspace.json"), "utf8"));
    assert.deepEqual(raw.tables.workspaces["ws-a"].sessionIds, ["session-c"]);
    assert.deepEqual(raw.tables.workspaces["ws-b"].sessionIds, []);
    const after = await post("trash/list");
    assert.deepEqual(after.body.value.entries, []);
  } finally {
    await dropHome(home);
  }
});

test("trash/empty 在 registry 缺席时照清回收站，recordCleanupFailed 如实回报", async () => {
  const home = await makeHome();
  try {
    await seed(home);
    const { post } = harness(home, { archived: ["session-a", "session-b"], withoutRegistry: true });
    await post("trash", { sessionId: "session-a" });
    await post("trash", { sessionId: "session-b" });
    const { status, body } = await post("trash/empty", { confirm: true });

    assert.equal(status, 200);
    assert.equal(body.value.deleted, 2);
    assert.deepEqual(body.value.failed, []);
    assert.equal(body.value.recordCleanupFailed.length, 2);
    assert.equal(body.value.recordCleanupFailed[0].code, "no-registry");
    assert.equal(body.value.recordCleanupFailed.every((entry) => typeof entry.trashedId === "string"), true);
  } finally {
    await dropHome(home);
  }
});

test("trash/empty 单条 purge 抛非 PluginError 时：HTTP 200、failed 回公开错误、logs 有一条带原始错误的 error", async () => {
  const home = await makeHome();
  try {
    await seed(home);
    const { post, logs } = harness(home, { archived: ["session-a", "session-b"] });
    assert.equal((await post("trash", { sessionId: "session-a" })).status, 200);
    assert.equal((await post("trash", { sessionId: "session-b" })).status, 200);

    const originalError = Object.assign(new Error("simulated purge EPERM"), { code: "EPERM" });
    await withFsPatches({
      rm: (realRm) => async (path, options) => {
        // 只让 session-a 的回收站目录删除失败；其余 rm（含其他条目）照常
        if (pathTail(path, 3) === "archive-manager/trash/session-a") {
          throw originalError;
        }
        return await realRm(path, options);
      },
    }, async () => {
      const { status, body } = await post("trash/empty", { confirm: true });

      assert.equal(status, 200, "单条失败不中断，整体仍是 200 回执");
      assert.equal(body.ok, true);
      assert.equal(body.value.deleted, 1, "session-b 仍应被删掉");
      assert.deepEqual(body.value.failed, [{
        trashedId: "session-a",
        code: "internal",
        message: "internal error (details in the host log)",
      }]);
      // 成功的那条照常摘了归档记录
      assert.equal(body.value.recordCleanups.length, 1);
      assert.equal(body.value.recordCleanups[0].trashedId, "session-b");
      assert.deepEqual(body.value.recordCleanupFailed, []);
    });

    // 宿主日志里必须有一条 error，且带着原始异常对象（回执只说 "details in the host log"）
    const errorLogs = logs.filter((entry) => entry[0] === "error");
    assert.equal(errorLogs.length, 1, "非 PluginError 失败必须记一条 error 日志");
    assert.match(String(errorLogs[0][1]), /trash\/empty failed for 'session-a'/);
    assert.equal(errorLogs[0][2], originalError, "日志必须带原始错误对象");
    assert.equal(errorLogs[0][2].code, "EPERM");
    // 失败的条目还在回收站，成功的已删
    assert.equal(await stat(join(trashRoot(home), "session-a")).then(() => true, () => false), true);
    assert.equal(await stat(join(trashRoot(home), "session-b")).then(() => true, () => false), false);
  } finally {
    await dropHome(home);
  }
});

test("trash/purge 宿主删除成功但删除回收站负载失败时：条目保留，错误回执带 removedSessionIds", async () => {
  const home = await makeHome();
  try {
    await seed(home);
    const { post } = harness(home, { archived: ["session-a"], hostDelete: true });
    await post("trash", { sessionId: "session-a" });

    const originalError = Object.assign(new Error("simulated purge EPERM"), { code: "EPERM" });
    await withFsPatches({
      rm: (realRm) => async (path, options) => {
        if (pathTail(path, 3) === "archive-manager/trash/session-a") throw originalError;
        return await realRm(path, options);
      },
    }, async () => {
      const { status, body } = await post("trash/purge", { trashedId: "session-a" });
      assert.equal(status, 500);
      assert.equal(body.ok, false);
      assert.equal(body.error.code, "internal");
      assert.deepEqual(body.error.removedSessionIds, ["session-a"]);
      assertNoHomeLeak({ body }, home, "purge-rm-failed");
    });

    // 回收站条目保留，但宿主侧索引已经清理
    assert.equal(await stat(join(trashRoot(home), "session-a", "session")).then(() => true, () => false), true);
    const raw = JSON.parse(await readFile(join(home, "storages", "workspace.json"), "utf8"));
    assert.equal(raw.global.archivedSessionIds.includes("session-a"), false);
    assert.equal(raw.tables.workspaces["ws-a"].sessionIds.includes("session-a"), false);
  } finally {
    await dropHome(home);
  }
});

test("trash/empty 宿主删除成功但某条负载删除失败时：该条仍在 failed，removedSessionIds 仍包含它", async () => {
  const home = await makeHome();
  try {
    await seed(home);
    const { post } = harness(home, { archived: ["session-a", "session-b"], hostDelete: true });
    await post("trash", { sessionId: "session-a" });
    await post("trash", { sessionId: "session-b" });

    const originalError = Object.assign(new Error("simulated purge EPERM"), { code: "EPERM" });
    await withFsPatches({
      rm: (realRm) => async (path, options) => {
        if (pathTail(path, 3) === "archive-manager/trash/session-a") throw originalError;
        return await realRm(path, options);
      },
    }, async () => {
      const { status, body } = await post("trash/empty", { confirm: true });
      assert.equal(status, 200);
      assert.equal(body.value.deleted, 1);
      assert.equal(body.value.failed.length, 1);
      assert.equal(body.value.failed[0].trashedId, "session-a");
      assert.deepEqual([...body.value.removedSessionIds].sort(), ["session-a", "session-b"]);
      assert.equal(body.value.recordCleanups.length, 1);
      assert.equal(body.value.recordCleanups[0].trashedId, "session-b");
    });
    assert.equal(await stat(join(trashRoot(home), "session-a", "session")).then(() => true, () => false), true);
    assert.equal(await stat(join(trashRoot(home), "session-b")).then(() => true, () => false), false);
  } finally {
    await dropHome(home);
  }
});

test("trash/empty 走宿主 deleteSession 并累积 removedSessionIds", async () => {
  const home = await makeHome();
  try {
    await seed(home);
    const { post, calls } = harness(home, { archived: ["session-a", "session-b"], hostDelete: true });
    await post("trash", { sessionId: "session-a" });
    await post("trash", { sessionId: "session-b" });
    const { status, body } = await post("trash/empty", { confirm: true });

    assert.equal(status, 200);
    assert.equal(body.value.deleted, 2);
    assert.deepEqual(body.value.failed, []);
    assert.deepEqual([...body.value.removedSessionIds].sort(), ["session-a", "session-b"]);
    assert.equal(body.value.recordCleanups.length, 2);
    assert.deepEqual(body.value.recordCleanups.map((entry) => entry.archiveRemoved), [true, true]);
    assert.deepEqual(body.value.recordCleanupFailed, []);
    assert.deepEqual(calls.filter((c) => c[0] === "deleteSession").map((c) => c[1]).sort(), ["session-a", "session-b"]);
    assert.equal(calls.some((c) => c[0] === "unarchiveSession" || c[0] === "detachSession"), false);
    assert.deepEqual((await post("trash/list")).body.value.entries, []);
  } finally {
    await dropHome(home);
  }
});

test("trash/empty 宿主拒绝某一条时保留该条目、其余继续，并只把成功项放进 removedSessionIds", async () => {
  const home = await makeHome();
  try {
    await seed(home);
    const refusal = new Error("cannot delete session 'session-a': still held");
    refusal.name = "WorkspaceSessionDeleteFailedError";
    const { post } = harness(home, {
      archived: ["session-a", "session-b"],
      hostDelete: async (sessionId) => {
        if (sessionId === "session-a") throw refusal;
        return [sessionId];
      },
    });
    await post("trash", { sessionId: "session-a" });
    await post("trash", { sessionId: "session-b" });
    const { status, body } = await post("trash/empty", { confirm: true });

    assert.equal(status, 200);
    assert.equal(body.value.deleted, 1);
    assert.deepEqual(body.value.removedSessionIds, ["session-b"]);
    assert.equal(body.value.failed.length, 1);
    assert.equal(body.value.failed[0].trashedId, "session-a");
    assert.equal(body.value.failed[0].code, "host-delete-failed");
    assert.equal(body.value.recordCleanups.length, 1);
    assert.equal(body.value.recordCleanups[0].trashedId, "session-b");
    assert.equal(await stat(join(trashRoot(home), "session-a", "session")).then(() => true, () => false), true);
    assert.equal(await stat(join(trashRoot(home), "session-b")).then(() => true, () => false), false);
  } finally {
    await dropHome(home);
  }
});

test("路由对带 cleanupError 的 4xx 也记 error 日志（原错透传日志、回执不透传 cleanupError）", async () => {
  const home = await makeHome();
  try {
    await seed(home);
    const { post, logs } = harness(home, { archived: ["session-a"] });
    assert.equal((await post("trash", { sessionId: "session-a" })).status, 200);

    const cleanupError = Object.assign(new Error("simulated staging rm EPERM"), { code: "EPERM" });
    await withFsPatches({
      rename: (realRename) => async (source, destination) => {
        // 首次 rename(回收站 session/ → 原位置) 模拟跨盘 EXDEV，进入 staging 回退
        if (pathTail(source, 4) === "archive-manager/trash/session-a/session"
          && pathTail(destination, 3) === "sessions/project-encoded/session-a") {
          throw Object.assign(new Error("simulated EXDEV"), { code: "EXDEV" });
        }
        if (isRestoringPath(source)) {
          // 发布前 destination 被占用 → 主错是 4xx target-exists
          await mkdir(destination, { recursive: true });
          await writeFile(join(destination, "session.v4.jsonl.zstd"), "concurrent", "utf8");
          throw Object.assign(new Error("simulated publish EPERM"), { code: "EPERM" });
        }
        return await realRename(source, destination);
      },
      rm: (realRm) => async (path, options) => {
        // staging 清理失败 → cleanupError 挂到 publishError 上
        if (isRestoringPath(path)) throw cleanupError;
        return await realRm(path, options);
      },
    }, async () => {
      const res = await post("trash/restore", { trashedId: "session-a" });
      assert.equal(res.status, 409, "主错仍是 4xx target-exists");
      assert.equal(res.body.ok, false);
      assert.equal(res.body.error.code, "target-exists");
      assert.equal(res.body.error.cleanupError, undefined, "回执白名单不透传 cleanupError");
    });

    // 已有 4xx 本不记日志；带 cleanupError 时必须破例记 error（日志仍传原 error 对象）
    const errorLogs = logs.filter((entry) => entry[0] === "error");
    const restoreLog = errorLogs.find((entry) => /trash\/restore failed/.test(String(entry[1])));
    assert.ok(restoreLog !== undefined, "带 cleanupError 的 4xx 必须记 error 日志");
    assert.equal(restoreLog[2].code, "target-exists");
    assert.equal(restoreLog[2].cleanupError, cleanupError);
    // 已有 destination 内容未被覆盖；回收站源仍在
    assert.equal(await readFile(join(home, "sessions", "project-encoded", "session-a", "session.v4.jsonl.zstd"), "utf8"), "concurrent");
    assert.equal(await stat(join(trashRoot(home), "session-a")).then(() => true, () => false), true);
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
    // 公开文案不含沙箱 home 绝对路径/原始 fs 细节（正反斜杠形态都不许出现）
    assert.equal(res.body.error.message, "cannot read workspace state; details in the host log");
    assertNoHomeLeak(res, home, "list no-state");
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
    assertNoHomeLeak(res, home, "stats no-state");
  } finally {
    await dropHome(home);
  }
});

test("公开错误脱敏：restore 的 target-exists 回执不含原位置绝对路径", async () => {
  const home = await makeHome();
  try {
    await seed(home);
    const { post } = harness(home, { archived: ["session-a", "session-b"] });
    assert.equal((await post("trash", { sessionId: "session-a" })).status, 200);
    // 原位置又被占住（模拟宿主重建同 id 会话目录）
    const destination = join(home, "sessions", "project-encoded", "session-a");
    await mkdir(destination, { recursive: true });
    await writeFile(join(destination, "session.v4.jsonl.zstd"), "newer", "utf8");

    const res = await post("trash/restore", { trashedId: "session-a" });
    assert.equal(res.status, 409);
    assert.equal(res.body.error.code, "target-exists");
    assert.equal(res.body.error.message, "original location already exists; refusing to overwrite");
    const haystack = JSON.stringify(res.body).toLowerCase();
    for (const variant of [...pathLeakVariants(home), ...pathLeakVariants(destination)]) {
      assert.equal(haystack.includes(variant.toLowerCase()), false, `target-exists 回执泄漏路径形态：${variant}`);
    }
  } finally {
    await dropHome(home);
  }
});

test("公开错误脱敏：detail 读日志失败的软错误只带 errno code，不含路径与原始 fs message", async () => {
  const home = await makeHome();
  try {
    const { path } = await writeSession(home, { sessionId: "session-d", cwd: "D:\\x", title: "读失败" });
    const rawFsError = Object.assign(
      new Error(`EACCES: permission denied, open '${path}'`),
      { code: "EACCES" },
    );
    let res;
    await withFsPatches({
      readFile: (realReadFile) => async (target, ...rest) => {
        if (String(target) === path) throw rawFsError;
        return await realReadFile(target, ...rest);
      },
    }, async () => {
      const { post } = harness(home, { archived: ["session-d"] });
      res = await post("detail", { sessionId: "session-d" });
    });

    assert.equal(res.status, 200);
    assert.equal(res.body.ok, true);
    assert.equal(res.body.value.firstUserMessage, null);
    assert.equal(res.body.value.eventCount, null);
    assert.equal(res.body.value.error, "cannot read session log (EACCES)");
    const haystack = JSON.stringify(res.body).toLowerCase();
    assert.equal(haystack.includes("permission denied"), false, "不转发原始 fs message");
    for (const variant of pathLeakVariants(home)) {
      assert.equal(haystack.includes(variant.toLowerCase()), false, `detail 错误泄漏路径形态：${variant}`);
    }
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

// ---- 0.2.0 新增：活体检测 / registry 硬失败 ----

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

    assert.equal(res.status, 200, "勾了「先停止」就必须能删成功");
    assert.equal(dirStillThereAtStop, true, "stop 必须发生在搬文件之前");
    assert.deepEqual(activity.stops, ["session-a"]);
    // 显式要求停止时不走 probe（已经决定要停了，没必要再问一遍）
    assert.deepEqual(activity.probed, []);
    assert.deepEqual(calls, [], "0.4.0 起搬文件后不再碰 registry");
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

test("trash 在 registry 不可用时照样安全软删（0.4.0 起不再依赖 registry）", async () => {
  const home = await makeHome();
  try {
    await seed(home);
    const { post, calls } = harness(home, { archived: ["session-a"], withoutRegistry: true });
    const res = await post("trash", { sessionId: "session-a" });

    assert.equal(res.status, 200);
    assert.equal(res.body.ok, true);
    // 0.4.0 语义：搬完文件不写任何集合，本路由对 registry 零依赖 —— 原先的
    // 硬闸只为保住「搬完摘集合」那一步，那一步删除后闸就没有存在的理由了。
    // 回收站条目 + 原样保留的归档集合是自洽状态：会话继续隐藏，随时可还原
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

// ---- 0.3.0 新增：批量软删（trash/all）----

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

test("trash/all 在 registry 不可用时照样批量软删（0.4.0 起不再依赖 registry）", async () => {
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
    // 0.4.0 语义：批量全程零 registry 调用，归档集合原样保留 —— 已删会话
    // 继续隐藏，等「清理孤儿记录」收尾，绝不复活进工作区列表。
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
    // 单条失败不该连累别人：这条是本用例的核心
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
    assert.equal(res.body.value.trashed, 2, "勾了先停止就必须全删成功");
    assert.deepEqual(activity.probed, [], "显式要求停止时不必再问一遍活体");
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

test("trash/all 探针异常归入 failed 且不中断整批（其余照删）", async () => {
  const home = await makeHome();
  try {
    await seedThreeArchived(home);
    // 只有 session-b 的 probe 抛错：抛错不能打断整批，也不能混进 skipped
    const activity = stubActivity();
    activity.probe = async (sessionId) => {
      activity.probed.push(sessionId);
      if (sessionId === "session-b") throw new Error("probe exploded at C:\\secret\\path");
      return [];
    };
    const { post, logs } = harness(home, { archived: ["session-a", "session-b", "session-c"], activity });
    const res = await post("trash/all", { confirm: true });

    assert.equal(res.status, 200, "单条探针异常不该让整批变成 5xx");
    const value = res.body.value;
    assert.equal(value.requested, 3);
    assert.equal(value.trashed, 2, "探针抛错只影响命中的那一条，其余照删");
    assert.deepEqual(value.skipped, [], "探针异常不得混进 skipped");
    assert.equal(value.failed.length, 1);
    assert.equal(value.failed[0].sessionId, "session-b");
    assert.equal(value.failed[0].code, "internal");
    assert.equal(value.failed[0].message, "internal error (details in the host log)");
    assert.equal(value.failed[0].message.includes("secret"), false, "内部错误细节不得外泄");
    // 原始错误必须进宿主日志：回执写「details in the host log」就不能只吞不记
    const logged = logs.filter((entry) => entry[0] === "error"
      && entry[1] === "dsh-archive-manager: trash/all failed for 'session-b'");
    assert.equal(logged.length, 1, "批量单条失败必须记一条 error 日志");
    assert.equal(logged[0][2] instanceof Error, true);
    assert.match(String(logged[0][2]?.message), /probe exploded/);

    // 第 1、3 条负载确实进了回收站
    for (const id of ["session-a", "session-c"]) {
      const trashed = join(trashRoot(home), id, "session", "session.v4.jsonl.zstd");
      assert.equal(await stat(trashed).then(() => true, () => false), true, `${id} 应已进回收站`);
    }
    // 第 2 条原地保留，回收站里没有假条目
    assert.equal(await stat(join(trashRoot(home), "session-b")).then(() => true, () => false), false);
    const keptB = join(home, "sessions", "project-encoded", "session-b", "session.v4.jsonl.zstd");
    assert.equal((await stat(keptB)).size > 0, true, "探针失败的会话必须原地保留");
    const list = await post("trash/list");
    assert.deepEqual(list.body.value.entries.map((entry) => entry.sessionId).sort(), ["session-a", "session-c"]);
  } finally {
    await dropHome(home);
  }
});

test("trash/all 带 stopActivity:true 时单条 stop 抛错也归 failed 而不中断整批", async () => {
  const home = await makeHome();
  try {
    await seedThreeArchived(home);
    const activity = stubActivity({
      onStop: (sessionId) => {
        if (sessionId === "session-b") throw new Error("stop exploded at C:\\secret\\path");
      },
    });
    const { post, logs } = harness(home, { archived: ["session-a", "session-b", "session-c"], activity });
    const res = await post("trash/all", { confirm: true, stopActivity: true });

    assert.equal(res.status, 200);
    const value = res.body.value;
    assert.equal(value.trashed, 2);
    assert.deepEqual(value.skipped, []);
    assert.equal(value.failed.length, 1);
    assert.equal(value.failed[0].sessionId, "session-b");
    assert.equal(value.failed[0].code, "internal");
    assert.equal(value.failed[0].message, "internal error (details in the host log)");
    assert.equal(logs.some((entry) => entry[0] === "error"
      && entry[1] === "dsh-archive-manager: trash/all failed for 'session-b'"
      && entry[2] instanceof Error), true, "stop 异常同样要进宿主日志");

    for (const id of ["session-a", "session-c"]) {
      const trashed = join(trashRoot(home), id, "session", "session.v4.jsonl.zstd");
      assert.equal(await stat(trashed).then(() => true, () => false), true, `${id} 应已进回收站`);
    }
    const keptB = join(home, "sessions", "project-encoded", "session-b", "session.v4.jsonl.zstd");
    assert.equal((await stat(keptB)).size > 0, true, "stop 失败的会话必须原地保留");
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
    assert.equal(warns.length, 1, "两条会话也只留一条 warn，不能刷屏");
  } finally {
    await dropHome(home);
  }
});

