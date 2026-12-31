// 归档页自动刷新行为验收：
//   1. 宿主 workspaces store 变化 → 订阅回调推进 tick → list/stats 静默刷新；
//      apply 注册主面板/侧栏入口，卸载时退订；
//   2. 兜底 5s 轮询 + visibilitychange/focus 唤醒；hidden 时暂停；
//   3. 确认面板打开（写操作在途通常同时存在）时暂停，解除后补刷；
//   4. 后台刷新走 reloadQuiet（不闪「刷新中…」），手动刷新保留 loading 反馈；
//      禁用端点不残留 silent 标记（切回回收站 tab 仍显示刷新中）。
// 用 mountPage 运行时 + fake timers 验证；纯函数（workspaceSnapshotSignature /
// resolveWorkspacesSource）保留直接单测。
import assert from "node:assert/strict";
import { test } from "node:test";
import { loadClient, mountPage } from "./client-loader.js";

const client = await loadClient({ render: true });
const pure = client.__pure;

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function archiveItem(sessionId, extra = {}) {
  return {
    sessionId,
    title: "会话 " + sessionId,
    hasTitle: true,
    hasLog: true,
    bytes: 1024,
    updatedAt: Date.now() - 60_000,
    cwd: "D:\\proj\\" + sessionId,
    ...extra,
  };
}

function classList(node) {
  return String(node?.props?.className ?? "").split(/\s+/).filter(Boolean);
}

function findConfirmNode(page) {
  return page.find((node) => {
    const cls = classList(node);
    return cls.includes("dam-confirm") || cls.includes("dam-confirmPanel");
  }) ?? null;
}

function createWorkspaceStore(initial) {
  let snapshot = initial;
  const listeners = new Set();
  return {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    setSnapshot(next) { snapshot = next; },
    emit() { for (const listener of Array.from(listeners)) listener(); },
    listenerCount() { return listeners.size; },
  };
}

test("面板订阅宿主 workspaces store：apply 解析订阅源，内容变化触发 list/stats 静默刷新", async (t) => {
  const store = createWorkspaceStore({ archivedSessionIds: [], items: [] });
  const page = mountPage({
    client,
    services: { workspaces: { list: store } },
    handlers: {
      list: () => ({ ok: true, value: { items: [archiveItem("a")], total: 1 } }),
      stats: () => ({ ok: true, value: { archived: 1, trashed: 0, trashBytes: 0, totalSessions: 1 } }),
    },
  });
  t.after(() => page.unmount());
  await page.flush();

  // apply 确实注册了侧栏入口与主面板（宿主只读 apply/inject 的用法）
  assert.deepEqual(page.slotInjectCalls, ["sidebar.panellist", "main"]);
  assert.equal(page.registrations.length, 2);
  const sidebar = page.registrations.find((entry) => entry.config.name === "sidebar.panellist");
  const main = page.registrations.find((entry) => entry.config.name === "main");
  assert.ok(sidebar && main);
  assert.equal(sidebar.config.id, "dsh-archive-manager");
  assert.equal(sidebar.config.label(), "归档");
  assert.equal(main.component, client.__internals.ArchiveManagerPage);

  // 组件挂载后订阅 store；首屏只拉 list/stats（回收站 tab 不可见）
  assert.equal(store.listenerCount(), 1);
  assert.equal(page.requestsOf("list").length, 1);
  assert.equal(page.requestsOf("stats").length, 1);
  assert.equal(page.requestsOf("trash/list").length, 0);

  // 归档集合变化 → 立即刷新 list 与 stats
  page.clearRequests();
  page.act(() => {
    store.setSnapshot({ archivedSessionIds: ["s-new"], items: [] });
    store.emit();
  });
  await page.flush();
  assert.equal(page.requestsOf("list").length, 1, "归档集合变化必须触发 list 刷新");
  assert.equal(page.requestsOf("stats").length, 1, "归档集合变化必须触发 stats 刷新");
  assert.equal(page.requestsOf("trash/list").length, 0);

  // 事件来了但快照内容没变 → 不产生无谓刷新
  page.clearRequests();
  page.act(() => { store.emit(); });
  await page.flush();
  assert.equal(page.requestsOf("list").length, 0, "快照签名未变不得刷新");
  assert.equal(page.requestsOf("stats").length, 0);

  // 工作区标题/槽位变化 → 也触发刷新
  page.clearRequests();
  page.act(() => {
    store.setSnapshot({
      archivedSessionIds: ["s-new"],
      items: [{ workspaceId: "ws-1", title: "改名", path: "D:\\proj", sessionIds: ["s-new"] }],
    });
    store.emit();
  });
  await page.flush();
  assert.equal(page.requestsOf("list").length, 1);
  assert.equal(page.requestsOf("stats").length, 1);

  // 卸载退订
  page.unmount();
  assert.equal(store.listenerCount(), 0, "卸载时必须退订 store");
});

test("兜底自动刷新：5s 轮询 + visibilitychange/focus 唤醒，hidden 时暂停", async (t) => {
  const page = mountPage({
    client,
    handlers: {
      list: () => ({ ok: true, value: { items: [archiveItem("a")], total: 1 } }),
      stats: () => ({ ok: true, value: { archived: 1, trashed: 0, trashBytes: 0, totalSessions: 1 } }),
    },
  });
  t.after(() => page.unmount());
  await page.flush();

  // 挂载后应有相对时间 30s 与兜底 5s 两个 interval
  assert.equal(page.pendingTimerCount(), 2);

  page.clearRequests();
  page.advanceTimers(4999);
  await page.flush();
  assert.equal(page.requestsOf("list").length, 0, "未到 5s 不得轮询");
  page.advanceTimers(1);
  await page.flush();
  assert.equal(page.requestsOf("list").length, 1, "5s 兜底轮询必须刷新 list");
  assert.equal(page.requestsOf("stats").length, 1, "5s 兜底轮询必须刷新 stats");

  // 页面不可见：轮询、visibilitychange、focus 都不刷新
  page.clearRequests();
  page.setHidden(true);
  page.dispatchDocumentEvent("visibilitychange");
  page.focusWindow();
  page.advanceTimers(5000);
  await page.flush();
  assert.equal(page.requestsOf("list").length, 0, "hidden 时不得自动刷新");
  assert.equal(page.requestsOf("stats").length, 0);

  // 重新可见 → 补刷
  page.setHidden(false);
  page.dispatchDocumentEvent("visibilitychange");
  await page.flush();
  assert.equal(page.requestsOf("list").length, 1, "visibilitychange 唤醒必须补刷 list");
  assert.equal(page.requestsOf("stats").length, 1);

  // 窗口聚焦 → 补刷
  page.clearRequests();
  page.focusWindow();
  await page.flush();
  assert.equal(page.requestsOf("list").length, 1, "focus 唤醒必须补刷 list");
  assert.equal(page.requestsOf("stats").length, 1);

  page.unmount();
  assert.equal(page.pendingTimerCount(), 0, "卸载后不得残留定时器");
});

test("确认面板打开时暂停自动刷新；取消后补刷暂停期间积压的 tick", async (t) => {
  const store = createWorkspaceStore({ archivedSessionIds: [], items: [] });
  const page = mountPage({
    client,
    services: { workspaces: { list: store } },
    handlers: {
      list: () => ({ ok: true, value: { items: [archiveItem("a", { title: "甲会话" })], total: 1 } }),
      stats: () => ({ ok: true, value: { archived: 1, trashed: 0, trashBytes: 0, totalSessions: 1 } }),
    },
  });
  t.after(() => page.unmount());
  await page.flush();

  // 打开恢复确认条（confirm !== null）
  assert.equal(page.click(page.findButton("恢复")), true);
  const confirm = findConfirmNode(page);
  assert.ok(confirm);
  page.clearRequests();

  page.advanceTimers(5000);
  page.focusWindow();
  page.dispatchDocumentEvent("visibilitychange");
  await page.flush();
  assert.equal(page.requestsOf("list").length, 0, "确认面板打开时轮询/唤醒都不得刷新");
  assert.equal(page.requestsOf("stats").length, 0);

  // 暂停期间宿主快照变化：tick 已积压，但被 refreshBlocked 拦住
  page.act(() => {
    store.setSnapshot({ archivedSessionIds: ["s-x"], items: [] });
    store.emit();
  });
  await page.flush();
  assert.equal(page.requestsOf("list").length, 0, "确认面板打开时订阅 tick 也不得刷新");

  // 取消确认 → 阻塞解除 → 积压 tick 立即补刷一次
  const cancel = page.findButton("取消", { root: findConfirmNode(page) });
  assert.equal(page.click(cancel), true);
  await page.flush();
  assert.equal(page.requestsOf("list").length, 1, "解除阻塞后必须补刷积压 tick");
  assert.equal(page.requestsOf("stats").length, 1);

  // 解除后 5s 轮询恢复正常
  page.clearRequests();
  page.advanceTimers(5000);
  await page.flush();
  assert.equal(page.requestsOf("list").length, 1);
});

// 说明：当前所有写操作都从确认条发起，写操作在途（busy）期间 confirm 通常也非空，
// client.js 的 refreshBlocked = confirm !== null || isBusy 里 isBusy 是防御性冗余，
// 无法从当前 UI 单独隔离验证。本用例验证的是「写操作在途期间轮询/focus/visibility
// 均不刷新，操作结束解锁后自动刷新恢复」，不宣称单独验证了 isBusy 分支。
test("写操作在途期间自动刷新保持暂停（确认面板同时打开），完成后解锁并恢复", async (t) => {
  const restore = deferred();
  const page = mountPage({
    client,
    handlers: {
      list: () => ({ ok: true, value: { items: [archiveItem("a", { title: "甲会话" })], total: 1 } }),
      stats: () => ({ ok: true, value: { archived: 1, trashed: 0, trashBytes: 0, totalSessions: 1 } }),
      restore: () => restore.promise,
    },
  });
  t.after(() => page.unmount());
  await page.flush();

  assert.equal(page.click(page.findButton("恢复")), true);
  let confirm = findConfirmNode(page);
  assert.equal(page.click(page.findButton("确认恢复", { root: confirm })), true);
  // 写操作在途（此时确认面板仍打开，refreshBlocked 的 isBusy 分支与 confirm 分支同时为真）
  confirm = findConfirmNode(page);
  assert.ok(confirm, "写操作在途时确认面板保持打开");
  assert.ok(page.findButton("恢复中…", { root: confirm }), "在途时确认按钮显示「恢复中…」");
  assert.deepEqual(page.findAllByRole("tab").map((tab) => tab.props.disabled), [true, true]);

  page.clearRequests();
  page.advanceTimers(5000);
  page.focusWindow();
  page.dispatchDocumentEvent("visibilitychange");
  await page.flush();
  assert.equal(page.requestsOf("list").length, 0, "写操作在途（确认面板打开）期间不得自动刷新");
  assert.equal(page.requestsOf("stats").length, 0);

  // 完成后：显式 reloadAll 刷新 + 解锁（tab 恢复可点）
  restore.resolve({ ok: true, value: {} });
  await page.flush();
  assert.equal(findConfirmNode(page), null, "成功后确认条关闭");
  assert.deepEqual(page.findAllByRole("tab").map((tab) => tab.props.disabled), [false, false]);
  assert.ok(page.requestsOf("list").length >= 1, "成功收尾必须刷新列表");
  assert.ok(page.requestsOf("stats").length >= 1);

  // 解锁后 focus 能再次唤醒刷新
  page.clearRequests();
  page.focusWindow();
  await page.flush();
  assert.equal(page.requestsOf("list").length, 1, "解锁后唤醒刷新必须恢复");
});

test("后台静默刷新不把 loading 置 true（工具栏不闪「刷新中…」），手动刷新保留 loading 反馈", async (t) => {
  let listImpl = () => ({ ok: true, value: { items: [archiveItem("a", { title: "甲会话" })], total: 1 } });
  const page = mountPage({
    client,
    handlers: {
      list: (body) => listImpl(body),
      stats: () => ({ ok: true, value: { archived: 1, trashed: 0, trashBytes: 0, totalSessions: 1 } }),
    },
  });
  t.after(() => page.unmount());
  await page.flush();

  const toolbarRefresh = () => page.findButton("刷新", { exact: true });
  assert.ok(toolbarRefresh());
  assert.equal(toolbarRefresh().props.disabled, false);

  // 后台唤醒：静默重拉，按钮保持「刷新」且不禁用
  const quiet = deferred();
  listImpl = () => quiet.promise;
  page.focusWindow();
  await page.flush();
  assert.equal(page.requestsOf("list").length, 2, "focus 必须发出后台刷新请求");
  assert.ok(toolbarRefresh(), "静默刷新期间按钮文案必须仍是「刷新」");
  assert.equal(toolbarRefresh().props.disabled, false, "静默刷新期间刷新按钮不得禁用");
  assert.equal(page.find((node) => node.props?.role === "list").props["aria-busy"], "false",
    "静默刷新期间列表 aria-busy 必须保持 false");
  quiet.resolve({ ok: true, value: { items: [archiveItem("a", { title: "甲会话" })], total: 1 } });
  await page.flush();
  assert.ok(toolbarRefresh());

  // 手动刷新：loading 可见（按钮变「刷新中…」并禁用，列表 aria-busy=true）
  const manual = deferred();
  listImpl = () => manual.promise;
  page.clearRequests();
  assert.equal(page.click(toolbarRefresh()), true);
  const busyBtn = page.findButton("刷新中…", { exact: true });
  assert.ok(busyBtn, "手动刷新期间按钮必须显示「刷新中…」");
  assert.equal(busyBtn.props.disabled, true);
  assert.equal(page.find((node) => node.props?.role === "list").props["aria-busy"], "true");
  manual.resolve({ ok: true, value: { items: [archiveItem("a", { title: "甲会话" })], total: 1 } });
  await page.flush();
  assert.ok(toolbarRefresh());
  assert.equal(toolbarRefresh().props.disabled, false);
  assert.equal(page.find((node) => node.props?.role === "list").props["aria-busy"], "false");
});

test("后台静默刷新后切回回收站 tab：首次加载仍显示 loading（禁用端点不残留 silent 标记）", async (t) => {
  let trashImpl = () => ({ ok: true, value: { entries: [], totalBytes: 0 } });
  const page = mountPage({
    client,
    handlers: {
      list: () => ({ ok: true, value: { items: [], total: 0 } }),
      stats: () => ({ ok: true, value: { archived: 0, trashed: 0, trashBytes: 0, totalSessions: 0 } }),
      "trash/list": (body) => trashImpl(body),
    },
  });
  t.after(() => page.unmount());
  await page.flush();

  // 先访问一次回收站再切回归档（让 trash 端点已有 value 且 loading=false）
  assert.equal(page.click(page.findByRole("tab", { name: "回收站" })), true);
  await page.flush();
  assert.equal(page.requestsOf("trash/list").length, 1);
  assert.ok(page.findButton("刷新", { exact: true }));
  assert.equal(page.click(page.findByRole("tab", { name: "归档" })), true);
  await page.flush();

  // 在归档 tab 期间触发后台静默刷新：trash 端点不可见，silent 标记必须被清掉
  page.focusWindow();
  await page.flush();

  // 再切到回收站且请求在途：必须走普通 reload，显示「刷新中…」
  const pending = deferred();
  trashImpl = () => pending.promise;
  assert.equal(page.click(page.findByRole("tab", { name: "回收站" })), true);
  const busyBtn = page.findButton("刷新中…", { exact: true });
  assert.ok(busyBtn, "切到回收站且列表在途时必须显示「刷新中…」（silent 标记不得从禁用端点泄漏）");
  assert.equal(busyBtn.props.disabled, true);
  pending.resolve({ ok: true, value: { entries: [], totalBytes: 0 } });
  await page.flush();
  assert.ok(page.findButton("刷新", { exact: true }));
  assert.equal(page.findButton("刷新", { exact: true }).props.disabled, false);
});

// ---- 纯函数 ----

test("workspaceSnapshotSignature 只对内容变化敏感", () => {
  const sig = pure.workspaceSnapshotSignature;
  assert.equal(typeof sig, "function");
  const base = {
    archivedSessionIds: ["session-a"],
    items: [{ workspaceId: "ws-1", title: "项目", path: "D:\\proj", sessionIds: ["session-a", "session-b"] }],
  };
  const baseSig = sig(base);
  // 同一内容 → 同签名；仅顺序无关的对象新引用不触发刷新
  assert.equal(sig({
    archivedSessionIds: ["session-a"],
    items: [{ workspaceId: "ws-1", title: "项目", path: "D:\\proj", sessionIds: ["session-a", "session-b"] }],
  }), baseSig);
  // 归档集合变化（用户归档一个会话）→ 签名变化
  assert.notEqual(baseSig, sig({ ...base, archivedSessionIds: ["session-a", "session-c"] }));
  // 工作区标题/槽位变化 → 签名变化
  assert.notEqual(baseSig, sig({
    ...base,
    items: [{ ...base.items[0], title: "改名" }],
  }));
  assert.notEqual(baseSig, sig({
    ...base,
    items: [{ ...base.items[0], sessionIds: ["session-b"] }],
  }));
  assert.equal(sig(null), "");
  assert.equal(sig(undefined), "");
});

test("resolveWorkspacesSource 优先 workspaces.list，退化 uiWorkspace.workspaces.list", () => {
  const resolve = pure.resolveWorkspacesSource;
  assert.equal(typeof resolve, "function");
  const store = { getSnapshot: () => ({ archivedSessionIds: [] }), subscribe: () => () => {} };
  assert.equal(resolve({ get: (name) => (name === "workspaces" ? { list: store } : undefined) }), store,
    "首选 ctx.get(\"workspaces\").list");
  assert.equal(resolve({ get: (name) => (name === "uiWorkspace" ? { workspaces: { list: store } } : undefined) }), store,
    "退化到 uiWorkspace.workspaces.list");
  assert.equal(resolve({ get: () => null }), null, "服务缺失返回 null（走定时兜底）");
  assert.equal(resolve({ get: () => ({ list: { subscribe: () => {} } }) }), null,
    "store 缺 getSnapshot 不算有效订阅源");
  assert.equal(resolve(null), null);
});
