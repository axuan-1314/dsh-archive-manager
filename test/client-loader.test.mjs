// client-loader 运行时自身的行为测试：
//   · mountPage 卸载后恢复全局 fetch / 定时器 / document，并清空 fake timer；
//   · toast 由 fake timer 控制（成功 4.2s、错误 7s 自动消失）；
//   · 同一 client 可连续挂载两次，不会串用上一次的 runtime / 定时器。
import assert from "node:assert/strict";
import { test } from "node:test";
import { loadClient, mountPage } from "./client-loader.js";

const client = await loadClient({ render: true });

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

function findConfirm(page) {
  return page.find((node) => {
    const cls = String(node.props?.className ?? "").split(/\s+/);
    return cls.includes("dam-confirm") || cls.includes("dam-confirmPanel");
  }) ?? null;
}

function findToast(page) {
  return page.find((node) => String(node.props?.className ?? "").includes("dam-toast")) ?? null;
}

test("mountPage 卸载后恢复全局 fetch/定时器/document，并清理全部 fake timer", async () => {
  const original = {
    fetch: globalThis.fetch,
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    setInterval: globalThis.setInterval,
    clearInterval: globalThis.clearInterval,
    document: globalThis.document,
  };

  const page = mountPage({
    client,
    handlers: {
      list: () => ({ ok: true, value: { items: [], total: 0 } }),
    },
  });
  assert.notEqual(globalThis.fetch, original.fetch, "挂载期间必须安装 fake fetch");
  assert.notEqual(globalThis.setTimeout, original.setTimeout, "挂载期间必须安装 fake setTimeout");
  assert.notEqual(globalThis.setInterval, original.setInterval, "挂载期间必须安装 fake setInterval");
  assert.ok(globalThis.document !== undefined, "挂载期间必须安装 fake document");
  await page.flush();
  assert.ok(page.pendingTimerCount() > 0, "挂载后应有 30s 相对时间与 5s 兜底轮询定时器");

  page.unmount();
  assert.equal(globalThis.fetch, original.fetch, "卸载后必须恢复 fetch");
  assert.equal(globalThis.setTimeout, original.setTimeout, "卸载后必须恢复 setTimeout");
  assert.equal(globalThis.clearTimeout, original.clearTimeout);
  assert.equal(globalThis.setInterval, original.setInterval);
  assert.equal(globalThis.clearInterval, original.clearInterval);
  assert.equal(globalThis.document, original.document, "卸载后必须恢复 document");
  assert.equal(page.pendingTimerCount(), 0, "卸载后不得残留 fake timer");
  page.unmount(); // 幂等
});

test("toast 定时器由 fake timer 控制：成功 4.2s、错误 7s 后自动消失", async (t) => {
  let trashAllImpl = () => ({ ok: true, value: { trashed: 1, bytes: 1024, skipped: [], failed: [] } });
  const page = mountPage({
    client,
    handlers: {
      list: () => ({
        ok: true,
        value: { items: [archiveItem("s1", { title: "会话一" })], total: 1 },
      }),
      "trash/all": () => trashAllImpl(),
    },
  });
  t.after(() => page.unmount());
  await page.flush();

  // 成功 toast：4.2s 后消失
  assert.equal(page.click("全部移入回收站"), true);
  let confirm = findConfirm(page);
  assert.equal(page.change(page.findInput({ ariaLabel: "全部移入回收站确认词" }, { root: confirm }), "全部移入"), true);
  confirm = findConfirm(page);
  assert.equal(page.click(page.findButton("确认全部移入", { root: confirm })), true);
  await page.flush();
  let toast = findToast(page);
  assert.ok(toast, "成功操作后必须出现 toast");
  assert.match(String(toast.props.className), /dam-toastOk/);
  page.advanceTimers(4199);
  assert.ok(findToast(page), "4199ms 时成功 toast 仍应可见");
  page.advanceTimers(1);
  assert.equal(findToast(page), null, "4200ms 时成功 toast 必须消失");

  // 部分失败会弹错误 toast（7s）：残项面板保留 + 错误 toast
  trashAllImpl = () => ({
    ok: true,
    value: { trashed: 1, bytes: 1024, skipped: [{ reason: "no-log" }], failed: [] },
  });
  assert.equal(page.click("全部移入回收站"), true);
  confirm = findConfirm(page);
  assert.equal(page.change(page.findInput({ ariaLabel: "全部移入回收站确认词" }, { root: confirm }), "全部移入"), true);
  confirm = findConfirm(page);
  assert.equal(page.click(page.findButton("确认全部移入", { root: confirm })), true);
  await page.flush();
  toast = findToast(page);
  assert.ok(toast, "部分失败后必须出现错误 toast");
  assert.match(String(toast.props.className), /dam-toastErr/);
  page.advanceTimers(6999);
  assert.ok(findToast(page), "6999ms 时错误 toast 仍应可见");
  page.advanceTimers(1);
  assert.equal(findToast(page), null, "7000ms 时错误 toast 必须消失");
});

test("同一 client 可连续挂载两次：runtime 不串味，定时器/请求互不干扰", async (t) => {
  const page1 = mountPage({
    client,
    handlers: {
      list: () => ({ ok: true, value: { items: [archiveItem("a", { title: "第一次挂载" })], total: 1 } }),
    },
  });
  await page1.flush();
  assert.match(page1.text(), /第一次挂载/);
  page1.unmount();

  const page2 = mountPage({
    client,
    handlers: {
      list: () => ({ ok: true, value: { items: [archiveItem("b", { title: "第二次挂载" })], total: 1 } }),
    },
  });
  t.after(() => page2.unmount());
  await page2.flush();
  const text = page2.text();
  assert.match(text, /第二次挂载/);
  assert.equal(text.includes("第一次挂载"), false, "第二次挂载不得带着上一次的列表状态");
  assert.equal(page1.requests.some((record) => record.endpoint === "list"), true);
  assert.equal(page2.requestsOf("list").length, 1);
});

test("unmount 时 effect cleanup 抛错会汇总为 AggregateError 报告，且全局仍被恢复", async () => {
  const native = {
    fetch: globalThis.fetch,
    setInterval: globalThis.setInterval,
    clearInterval: globalThis.clearInterval,
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    document: globalThis.document,
  };
  const page = mountPage({
    client,
    handlers: {
      list: () => ({ ok: true, value: { items: [], total: 0 } }),
    },
  });
  await page.flush();

  // 页面的两个 interval effect cleanup 都调用 clearInterval；让它抛错验证：
  // 第一个 cleanup 抛错后其余 cleanup 仍要跑完、错误要报告、全局必须恢复。
  const throwingClearInterval = () => { throw new Error("cleanup boom"); };
  globalThis.clearInterval = throwingClearInterval;
  let caught = null;
  try {
    page.unmount();
  } catch (error) {
    caught = error;
  }
  const observed = {
    fetch: globalThis.fetch,
    setInterval: globalThis.setInterval,
    clearInterval: globalThis.clearInterval,
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    document: globalThis.document,
  };
  // 测试隔离兜底：即使实现回归没恢复全局，也不要污染后续用例
  globalThis.fetch = native.fetch;
  globalThis.setInterval = native.setInterval;
  globalThis.clearInterval = native.clearInterval;
  globalThis.setTimeout = native.setTimeout;
  globalThis.clearTimeout = native.clearTimeout;
  if (native.document === undefined) {
    try { delete globalThis.document; } catch { /* ignore */ }
  } else {
    globalThis.document = native.document;
  }

  assert.ok(caught instanceof AggregateError, "cleanup 抛错必须以 AggregateError 报告，不能静默吞掉");
  assert.equal(caught.errors.length, 2, "两个 interval 的 cleanup 都必须执行并被收集（第一个抛错不能阻断第二个）");
  for (const error of caught.errors) assert.equal(error.message, "cleanup boom");
  assert.equal(page.pendingTimerCount(), 0, "即使 cleanup 抛错也必须清空 fake timer");
  assert.equal(observed.clearInterval, native.clearInterval, "即使 cleanup 抛错也必须恢复 clearInterval");
  assert.notEqual(observed.clearInterval, throwingClearInterval);
  assert.equal(observed.setInterval, native.setInterval);
  assert.equal(observed.fetch, native.fetch);
  assert.equal(observed.setTimeout, native.setTimeout);
  assert.equal(observed.clearTimeout, native.clearTimeout);
  assert.equal(observed.document, native.document);
  assert.doesNotThrow(() => page.unmount(), "已卸载后再次 unmount 必须幂等且不再抛错");
});

test("deps 变化重跑 effect 时旧 cleanup 抛错会以 AggregateError 报告，不被静默吞掉", async (t) => {
  const page = mountPage({
    client,
    handlers: {
      list: () => ({ ok: true, value: { items: [], total: 0 } }),
    },
  });
  t.after(() => {
    try { page.unmount(); } catch { /* 已在用例内卸载或清理异常 */ }
  });
  await page.flush();

  // 输入 "a" 会排程 150ms 搜索防抖 timer；改成 "ab" 时 search effect 重跑，
  // 旧 cleanup 调用 clearTimeout 清旧 timer —— 让它抛错。
  assert.equal(page.change(page.findInput({ ariaLabel: "搜索归档会话" }), "a"), true);
  const fakeClearTimeout = globalThis.clearTimeout;
  globalThis.clearTimeout = () => { throw new Error("deps cleanup boom"); };
  let caught = null;
  try {
    page.change(page.findInput({ ariaLabel: "搜索归档会话" }), "ab");
  } catch (error) {
    caught = error;
  } finally {
    globalThis.clearTimeout = fakeClearTimeout;
  }

  assert.ok(caught instanceof AggregateError, "deps 变化时旧 cleanup 抛错必须以 AggregateError 报告");
  assert.equal(caught.errors.length, 1);
  assert.equal(caught.errors[0].message, "deps cleanup boom");
  // 出错后页面仍可正常卸载并恢复全局
  assert.doesNotThrow(() => page.unmount());
});

test("mountPage：autoFocus 在挂载时聚焦可用控件，disabled 输入框跳过；click 先聚焦被点元素", () => {
  const ConfirmStrip = client.__internals.ConfirmStrip;
  const noop = () => {};
  const page = mountPage({
    client,
    component: () => ConfirmStrip({
      panel: true,
      text: "t",
      word: { value: "", placeholder: "输入确认词", disabled: false, onChange: noop },
      actions: [{ label: "确认", onClick: noop }],
      onCancel: noop,
    }),
  });
  try {
    const input = page.findInput({ placeholder: "输入确认词" });
    assert.ok(input, "应能找到确认词输入框");
    assert.equal(page.lastFocused, input, "autoFocus 输入框必须在挂载后获得焦点");
    assert.equal(page.document.activeElement, input, "document.activeElement 必须同步到 autoFocus 控件");
    const cancel = page.findButton("取消");
    assert.ok(cancel);
    assert.equal(page.click(cancel), true);
    assert.equal(page.document.activeElement, cancel, "click 应先聚焦被点击的按钮");
    assert.equal(page.lastFocused, cancel);
  } finally {
    page.unmount();
  }

  const disabledPage = mountPage({
    client,
    component: () => ConfirmStrip({
      panel: true,
      text: "t",
      word: { value: "", placeholder: "禁用输入", disabled: true, onChange: noop },
      actions: [],
      onCancel: noop,
    }),
  });
  try {
    const cancel = disabledPage.findButton("取消");
    assert.equal(disabledPage.lastFocused, cancel, "确认词输入框禁用时 autoFocus 应落在取消按钮");
    assert.equal(disabledPage.document.activeElement, cancel);
  } finally {
    disabledPage.unmount();
  }
});

test("mountPage：keyDown 沿宿主树冒泡到祖先 onKeyDown（ConfirmStrip 内按钮按 Escape 取消）", () => {
  const ConfirmStrip = client.__internals.ConfirmStrip;
  const noop = () => {};
  const cancelled = [];
  const page = mountPage({
    client,
    component: () => ConfirmStrip({
      text: "t",
      actions: [{ label: "确认", onClick: noop }],
      onCancel: () => cancelled.push("cancel"),
    }),
  });
  try {
    const confirm = page.find((node) => String(node.props?.className ?? "").includes("dam-confirm"));
    assert.ok(confirm, "应渲染行内确认条");
    const cancel = page.findButton("取消");
    assert.ok(cancel);
    assert.equal(cancel.props.onKeyDown, undefined, "取消按钮自身没有 onKeyDown");
    // 按钮上按 Escape：自身无 handler，必须冒泡到 ConfirmStrip 根节点触发取消
    assert.equal(page.keyDown(cancel, "Escape"), true);
    assert.deepEqual(cancelled, ["cancel"]);
    // 其他键不触发取消
    assert.equal(page.keyDown(confirm, "Enter"), true);
    assert.deepEqual(cancelled, ["cancel"]);
    assert.equal(page.keyDown(confirm, "a"), true);
    assert.deepEqual(cancelled, ["cancel"]);
  } finally {
    page.unmount();
  }
});

test("mountPage：按 key 协调宿主节点——成功操作后条目从列表移除，旧触发节点断开且焦点不落到其他行", async (t) => {
  let items = [
    archiveItem("s1", { title: "待恢复会话" }),
    archiveItem("s2", { title: "保留会话" }),
  ];
  let restoreCalls = 0;
  const page = mountPage({
    client,
    handlers: {
      list: () => ({ ok: true, value: { items: items.slice(), total: items.length } }),
      restore: () => {
        restoreCalls += 1;
        items = items.filter((item) => item.sessionId !== "s1"); // 恢复成功后该行从归档列表移走
        return { ok: true, value: {} };
      },
    },
  });
  t.after(() => page.unmount());
  await page.flush();
  const trigger = page.findByAriaLabel("恢复「待恢复会话」");
  assert.ok(trigger);
  assert.equal(page.click(trigger), true);
  const confirm = page.find((node) => String(node.props?.className ?? "").includes("dam-confirm"));
  assert.ok(confirm);
  assert.equal(page.click(page.findButton("确认恢复")), true);
  await page.flush();

  assert.equal(restoreCalls, 1);
  const rowOf = (title) => page.find((node) => node.props?.role === "listitem" && page.nodeText(node).includes(title)) ?? null;
  assert.equal(rowOf("待恢复会话"), null, "被恢复的条目应已从列表移除");
  assert.ok(rowOf("保留会话"), "保留行仍在");
  assert.equal(trigger.isConnected, false, "被移除条目的旧触发节点必须断开连接（不能复用成其他行节点）");
  const otherTrigger = page.findByAriaLabel("恢复「保留会话」");
  assert.ok(otherTrigger, "保留行仍在");
  assert.notEqual(otherTrigger, trigger, "其他行不得复用被移除条目的宿主节点");
  assert.equal(page.find((node) => String(node.props?.className ?? "").includes("dam-confirm")), null);
  assert.equal(page.document.activeElement, null, "旧节点移除后 activeElement 应清空，不得落到其他行按钮");
  assert.notEqual(page.lastFocused, otherTrigger, "焦点不得落到其他行按钮上");
});
