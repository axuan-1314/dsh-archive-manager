// 宿主会话列表同步测试：永久删除/清空后从 ClientSessions 确定性移除，
// 还原后用双刷新保证拿到新基线，面板挂载与其余写操作也同步刷新真值。
import assert from "node:assert/strict";
import { test } from "node:test";
import { loadClient, mountPage } from "./client-loader.js";

const client = await loadClient({ render: true });
const pure = client.__pure;

function classList(node) {
  return String(node?.props?.className ?? "").split(/\s+/).filter(Boolean);
}

function findConfirmNode(page) {
  return page.find((node) => {
    const cls = classList(node);
    return cls.includes("dam-confirm") || cls.includes("dam-confirmPanel");
  }) ?? null;
}

async function switchToTrash(page) {
  const tab = page.findByRole("tab", { name: "回收站" });
  assert.ok(tab, "找不到回收站 tab");
  assert.equal(page.click(tab), true);
  await page.flush();
}

function trashEntry(trashedId, extra = {}) {
  return {
    trashedId,
    sessionId: "s-" + trashedId,
    title: "回收项 " + trashedId,
    hasTitle: true,
    bytes: 1024,
    deletedAt: Date.now() - 60_000,
    cwd: "D:\\proj\\trash",
    wasArchived: true,
    corrupt: false,
    ...extra,
  };
}

test("resolveSessionsSource：优先 ctx.get('sessions')，退化 ctx.sessions，缺失返回 null", () => {
  const resolve = pure.resolveSessionsSource;
  assert.equal(typeof resolve, "function");
  const service = { refresh() {} };
  assert.equal(resolve({ get(name) { return name === "sessions" ? service : null; } }), service);
  assert.equal(resolve({ get() { return null; }, sessions: service }), service);
  assert.equal(resolve({ get() { throw new Error("no service"); } }), null);
  assert.equal(resolve(null), null);
  assert.equal(resolve({ get() { return null; } }), null);
});

test("syncSessionsAfterRemoval：逐个 handleSessionRemoved 后只 refresh 一次，去重且吞掉异常", async () => {
  const calls = [];
  const service = {
    handleSessionRemoved(id) {
      calls.push("removed:" + id);
      if (id === "boom") throw new Error("listener failed");
    },
    refresh() {
      calls.push("refresh:start");
      return Promise.resolve().then(() => { calls.push("refresh:end"); });
    },
  };
  const ctx = { get(name) { return name === "sessions" ? service : null; } };
  await pure.syncSessionsAfterRemoval(ctx, ["a", "a", "boom", "", null, 42, "b"]);
  assert.deepEqual(calls, ["removed:a", "removed:boom", "removed:b", "refresh:start", "refresh:end"]);
});

test("syncSessionsAfterRemoval：刷新失败不抛出；只有 handleSessionRemoved 没有 refresh 时也安全", async () => {
  const calls = [];
  const service = {
    handleSessionRemoved(id) { calls.push("removed:" + id); },
    refresh() {
      calls.push("refresh:start");
      return Promise.reject(new Error("network down"));
    },
  };
  await pure.syncSessionsAfterRemoval(
    { get(name) { return name === "sessions" ? service : null; } },
    ["a"],
  );
  assert.deepEqual(calls, ["removed:a", "refresh:start"]);

  const onlyRemoved = { handleSessionRemoved(id) { calls.push("only:" + id); } };
  await pure.syncSessionsAfterRemoval(
    { get(name) { return name === "sessions" ? onlyRemoved : null; } },
    ["x"],
  );
  assert.deepEqual(calls, ["removed:a", "refresh:start", "only:x"]);
});

test("syncSessionsAfterRestore：顺序双刷新，第一次失败也会继续第二次且不抛出", async () => {
  const calls = [];
  let count = 0;
  const service = {
    refresh() {
      count += 1;
      calls.push("refresh:start:" + count);
      if (count === 1) return Promise.reject(new Error("first failed"));
      return Promise.resolve().then(() => { calls.push("refresh:end:" + count); });
    },
  };
  await pure.syncSessionsAfterRestore({ get(name) { return name === "sessions" ? service : null; } });
  assert.deepEqual(calls, ["refresh:start:1", "refresh:start:2", "refresh:end:2"]);

  calls.length = 0;
  count = 0;
  const syncService = {
    refresh() {
      count += 1;
      calls.push("refresh:" + count);
    },
  };
  await pure.syncSessionsAfterRestore({ get(name) { return name === "sessions" ? syncService : null; } });
  assert.deepEqual(calls, ["refresh:1", "refresh:2"]);
});

test("面板挂载时对宿主会话列表做一次非阻塞刷新；服务缺失不报错", async (t) => {
  let refreshes = 0;
  const page = mountPage({
    client,
    services: { sessions: { refresh() { refreshes += 1; return Promise.resolve(); } } },
  });
  await page.flush();
  assert.equal(refreshes, 1);
  page.unmount(); // mountPage 共用全局桩，挂第二个页面前先卸载

  const pageNoService = mountPage({ client });
  t.after(() => pageNoService.unmount());
  await pageNoService.flush();
  assert.ok(pageNoService.tree);
});

test("永久删除成功后：按 removedSessionIds 调 handleSessionRemoved 并 refresh 一次", async (t) => {
  const calls = [];
  const sessions = {
    handleSessionRemoved(id) { calls.push("removed:" + id); },
    refresh() { calls.push("refresh"); return Promise.resolve(); },
  };
  const page = mountPage({
    client,
    services: { sessions },
    handlers: {
      "trash/list": () => ({
        ok: true,
        value: { entries: [trashEntry("t1", { title: "待删条目", sessionId: "sess-t1" })], totalBytes: 1024 },
      }),
      "trash/purge": () => ({
        ok: true,
        value: {
          deleted: true,
          bytes: 1024,
          removedSessionIds: ["sess-t1", "sess-t1-child"],
          recordCleanup: { archiveRemoved: true, slotsDetached: [] },
        },
      }),
    },
  });
  t.after(() => page.unmount());
  await page.flush();
  assert.deepEqual(calls, ["refresh"], "面板挂载一次刷新");
  calls.length = 0;
  await switchToTrash(page);
  const trigger = page.findByAriaLabel("永久删除「待删条目」");
  assert.ok(trigger);
  assert.equal(page.click(trigger), true);
  const confirm = findConfirmNode(page);
  assert.ok(confirm);
  assert.equal(page.click(page.findButton("永久删除", { root: confirm })), true);
  await page.flush();
  assert.deepEqual(calls, ["removed:sess-t1", "removed:sess-t1-child", "refresh"]);
});

test("永久删除失败但错误携带 removedSessionIds（宿主已删索引但负载删除失败）：仍移除并刷新会话列表", async (t) => {
  const calls = [];
  const sessions = {
    handleSessionRemoved(id) { calls.push("removed:" + id); },
    refresh() { calls.push("refresh"); return Promise.resolve(); },
  };
  const page = mountPage({
    client,
    services: { sessions },
    handlers: {
      "trash/list": () => ({
        ok: true,
        value: { entries: [trashEntry("t1", { title: "删不掉的条目", sessionId: "sess-t1" })], totalBytes: 1024 },
      }),
      "trash/purge": () => ({
        ok: false,
        error: { code: "internal", message: "磁盘忙", removedSessionIds: ["sess-t1", "sess-t1-child"] },
      }),
    },
  });
  t.after(() => page.unmount());
  await page.flush();
  calls.length = 0;
  await switchToTrash(page);
  assert.equal(page.click(page.findByAriaLabel("永久删除「删不掉的条目」")), true);
  const confirm = findConfirmNode(page);
  assert.ok(confirm);
  assert.equal(page.click(page.findButton("永久删除", { root: confirm })), true);
  await page.flush();
  assert.deepEqual(calls, ["removed:sess-t1", "removed:sess-t1-child", "refresh"]);
  assert.ok(findConfirmNode(page), "失败后确认条保留供重试");
  assert.match(page.nodeText(page.tree), /磁盘忙/);
});

test("回收站还原成功后：对宿主会话列表连刷两次以补回还原后的基线", async (t) => {
  const calls = [];
  const sessions = {
    handleSessionRemoved(id) { calls.push("removed:" + id); },
    refresh() { calls.push("refresh"); return Promise.resolve(); },
  };
  const page = mountPage({
    client,
    services: { sessions },
    handlers: {
      "trash/list": () => ({
        ok: true,
        value: { entries: [trashEntry("t1", { title: "待还原条目", sessionId: "sess-t1" })], totalBytes: 1024 },
      }),
      "trash/restore": () => ({
        ok: true,
        value: { sessionId: "sess-t1", archivedSessionIds: ["sess-t1"], wasArchived: true, archiveError: null },
      }),
    },
  });
  t.after(() => page.unmount());
  await page.flush();
  calls.length = 0;
  await switchToTrash(page);
  assert.equal(page.click(page.findByAriaLabel("还原「待还原条目」")), true);
  const confirm = findConfirmNode(page);
  assert.ok(confirm);
  assert.equal(page.click(page.findButton("确认还原", { root: confirm })), true);
  await page.flush();
  assert.deepEqual(calls, ["refresh", "refresh"]);
});

test("清空回收站成功后：按 removedSessionIds 移除并 refresh 一次", async (t) => {
  const calls = [];
  const sessions = {
    handleSessionRemoved(id) { calls.push("removed:" + id); },
    refresh() { calls.push("refresh"); return Promise.resolve(); },
  };
  const page = mountPage({
    client,
    services: { sessions },
    handlers: {
      "trash/list": () => ({
        ok: true,
        value: { entries: [trashEntry("t1", { title: "待清空条目", sessionId: "sess-t1" })], totalBytes: 1024 },
      }),
      "trash/empty": () => ({
        ok: true,
        value: {
          deleted: 1,
          bytes: 1024,
          failed: [],
          removedSessionIds: ["sess-t1"],
          recordCleanups: [{ trashedId: "t1", archiveRemoved: true, slotsDetached: [], error: null }],
          recordCleanupFailed: [],
        },
      }),
    },
  });
  t.after(() => page.unmount());
  await page.flush();
  calls.length = 0;
  await switchToTrash(page);
  const emptyTrigger = page.findButton("清空回收站");
  assert.ok(emptyTrigger);
  assert.equal(page.click(emptyTrigger), true);
  let confirm = findConfirmNode(page);
  assert.ok(confirm);
  assert.equal(page.change(page.findInput({ ariaLabel: "清空回收站确认词" }, { root: confirm }), "清空"), true);
  confirm = findConfirmNode(page);
  assert.equal(page.click(page.findButton("永久删除全部", { root: confirm })), true);
  await page.flush();
  assert.deepEqual(calls, ["removed:sess-t1", "refresh"]);
});
