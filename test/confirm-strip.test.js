// ConfirmStrip 的结构测试：确认控件收敛后，八处确认共用同一个组件。
//
// 为什么这不只是「结构断言」：确认条是插件唯一拦截破坏性操作的地方，
// 它的三个部件（确认词输入框、就地错误行、动作按钮）如果某个分支漏渲染，
// 用户就会拿到一个「点了就删」的按钮。这里用可遍历的 createElement 把组件
// 真的跑一遍，按元素树断言，而不是 grep 源码。
import assert from "node:assert/strict";
import { test } from "node:test";
import { findAll, loadClient, mountPage, walk } from "./client-loader.js";

const client = await loadClient({ render: true });
const ConfirmStrip = client.__internals.ConfirmStrip;

const noop = () => {};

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

function classList(node) {
  return String(node?.props?.className ?? "").split(/\s+/).filter(Boolean);
}

function findConfirmNode(page) {
  return page.find((node) => {
    const cls = classList(node);
    return cls.includes("dam-confirm") || cls.includes("dam-confirmPanel");
  }) ?? null;
}

test("行内确认条：没有确认词时不渲染 input，有则渲染", () => {
  const without = ConfirmStrip({
    text: "恢复这个会话？",
    actions: [{ label: "确认恢复", onClick: noop }],
    onCancel: noop,
  });
  assert.equal(findAll(without, "input").length, 0, "无确认词时不该有输入框");

  const withWord = ConfirmStrip({
    panel: true,
    text: "清空？",
    word: { value: "", placeholder: "输入「清空」", disabled: false, onChange: noop },
    actions: [{ label: "永久删除全部", onClick: noop, kind: "danger" }],
    onCancel: noop,
  });
  const inputs = findAll(withWord, "input");
  assert.equal(inputs.length, 1);
  assert.equal(inputs[0].props.placeholder, "输入「清空」");
  assert.equal(inputs[0].props.type, "text");
});

test("确认词输入框的 disabled 由调用方决定（范围未就绪时必须禁用）", () => {
  const tree = ConfirmStrip({
    panel: true,
    text: "全部移入？",
    word: { value: "", placeholder: "输入「全部移入」", disabled: true, onChange: noop },
    actions: [{ label: "确认", onClick: noop, disabled: true }],
    onCancel: noop,
  });
  assert.equal(findAll(tree, "input")[0].props.disabled, true);
  const confirmBtn = findAll(tree, "button").find((node) => node.children.includes("确认"));
  assert.equal(confirmBtn.props.disabled, true);
});

test("确认词的 onChange 把字符串交给调用方（不是 event 对象）", () => {
  const seen = [];
  const tree = ConfirmStrip({
    panel: true,
    text: "t",
    word: { value: "x", placeholder: "p", disabled: false, onChange: (value) => seen.push(value) },
    actions: [],
    onCancel: noop,
  });
  findAll(tree, "input")[0].props.onChange({ target: { value: "全部移入" } });
  assert.deepEqual(seen, ["全部移入"]);
});

test("就地错误行渲染在动作按钮之前（在面板内，不在面板外）", () => {
  const tree = ConfirmStrip({
    text: "移入回收站？",
    error: "该会话有正在进行的活动：turn",
    actions: [{ label: "确认移入", onClick: noop }],
    onCancel: noop,
  });
  const nodes = walk(tree);
  const errAt = nodes.findIndex((node) => String(node.props.className ?? "").includes("dam-confirmErr"));
  const actionAt = nodes.findIndex((node) => String(node.props.className ?? "").includes("dam-confirmActions"));
  assert.ok(errAt > 0, "必须渲染错误行");
  assert.ok(actionAt > 0, "必须渲染动作区");
  assert.ok(errAt < actionAt, "错误行必须排在动作按钮之前");
  assert.equal(nodes[errAt].props.role, "alert");
});

test("没有错误时不渲染空错误行", () => {
  const tree = ConfirmStrip({ text: "t", error: null, actions: [], onCancel: noop });
  const errNodes = walk(tree).filter((node) => String(node.props.className ?? "").includes("dam-confirmErr"));
  assert.equal(errNodes.length, 0);
});

test("勾选框是可选的：勾选状态与回调直接透传", () => {
  const changes = [];
  const withBox = ConfirmStrip({
    text: "t",
    checkbox: { label: "先停止活动", checked: true, disabled: false, onChange: (v) => changes.push(v) },
    actions: [],
    onCancel: noop,
  });
  const boxes = findAll(withBox, "input");
  assert.equal(boxes.length, 1);
  assert.equal(boxes[0].props.type, "checkbox");
  assert.equal(boxes[0].props.checked, true);
  boxes[0].props.onChange({ target: { checked: false } });
  assert.deepEqual(changes, [false]);
  assert.match(findAll(withBox, "label")[0].children.join(""), /先停止活动/);

  const without = ConfirmStrip({ text: "t", actions: [], onCancel: noop });
  assert.equal(findAll(without, "input").length, 0);
});

test("tone=danger 只影响配色，不影响结构；panel 决定容器形态", () => {
  const inline = ConfirmStrip({ text: "t", actions: [], onCancel: noop });
  assert.match(inline.props.className, /dam-confirm/);
  assert.equal(/dam-confirmDanger/.test(inline.props.className), false);

  const danger = ConfirmStrip({ text: "t", tone: "danger", actions: [], onCancel: noop });
  assert.match(danger.props.className, /dam-confirmDanger/);

  const panel = ConfirmStrip({ text: "t", panel: true, actions: [], onCancel: noop });
  assert.match(panel.props.className, /dam-confirmPanel/);
  // 面板形态没有无边框的内联样式类（两者样式完全不同，不能混用）
  assert.equal(panel.props.className.includes("dam-confirmDanger"), false);
});

test("每个动作都渲染成按钮，kind 决定配色，取消永远在最后", () => {
  const tree = ConfirmStrip({
    text: "t",
    actions: [
      { label: "主操作", onClick: noop, kind: "primary" },
      { label: "危险操作", onClick: noop, kind: "danger" },
      { label: "普通操作", onClick: noop },
    ],
    onCancel: noop,
  });
  const buttons = findAll(tree, "button");
  assert.equal(buttons.length, 4, "三个动作 + 取消");
  const byLabel = new Map(buttons.map((node) => [node.children.join(""), node]));
  assert.match(byLabel.get("主操作").props.className, /dam-btnPrimary/);
  assert.match(byLabel.get("危险操作").props.className, /dam-btnSolidDanger/);
  assert.equal(/dam-btnPrimary|dam-btnSolidDanger/.test(byLabel.get("普通操作").props.className), false);
  assert.equal(buttons[buttons.length - 1].children.join(""), "取消");
});

test("取消按钮受 cancelDisabled 控制（与动作按钮互不牵连）", () => {
  const busy = ConfirmStrip({ text: "t", actions: [], onCancel: noop, cancelDisabled: true });
  assert.equal(findAll(busy, "button").find((n) => n.children.includes("取消")).props.disabled, true);
  const idle = ConfirmStrip({ text: "t", actions: [], onCancel: noop });
  assert.equal(findAll(idle, "button").find((n) => n.children.includes("取消")).props.disabled, false);
});

test("八处确认入口在真实页面中都产出统一的 ConfirmStrip 结构（文案区/动作区/取消可关闭）", async () => {
  const assertUnifiedConfirm = (page, label) => {
    const confirm = findConfirmNode(page);
    assert.ok(confirm !== null, `${label}：必须渲染确认容器`);
    const cls = classList(confirm);
    assert.ok(cls.includes("dam-confirm") || cls.includes("dam-confirmPanel"),
      `${label}：容器类名必须来自 ConfirmStrip`);
    const nodes = walk(confirm);
    assert.ok(nodes.some((node) => classList(node).includes("dam-confirmText")),
      `${label}：必须有统一的文案区 dam-confirmText`);
    assert.ok(nodes.some((node) => classList(node).includes("dam-confirmActions")
      || classList(node).includes("dam-confirmRow")),
    `${label}：必须有统一动作区（行内 dam-confirmActions / 面板 dam-confirmRow）`);
    const buttons = nodes.filter((node) => node.type === "button");
    const cancel = buttons.find((node) => node.children.join("") === "取消");
    assert.ok(cancel !== undefined, `${label}：ConfirmStrip 必须带取消按钮`);
    assert.ok(buttons.length >= 2, `${label}：至少一个动作按钮 + 取消按钮`);
    assert.equal(buttons[buttons.length - 1], cancel, `${label}：取消按钮永远在最后`);
    assert.equal(page.click(cancel), true);
    assert.equal(findConfirmNode(page), null, `${label}：取消后确认容器必须关闭`);
  };

  const withPage = async (handlers, action) => {
    const page = mountPage({ client, handlers });
    try {
      await page.flush();
      await action(page);
    } finally {
      page.unmount();
    }
  };

  const archiveList = () => ({
    ok: true,
    value: {
      items: [archiveItem("s1", { title: "甲会话" }), archiveItem("s2", { title: "缺日志", hasLog: false })],
      total: 2,
    },
  });
  const trashList = () => ({ ok: true, value: { entries: [trashEntry("t1", { title: "回收项" })], totalBytes: 1024 } });

  // 1) 归档行「恢复」
  await withPage({ list: archiveList }, async (page) => {
    assert.equal(page.click(page.findByAriaLabel("恢复「甲会话」")), true);
    assertUnifiedConfirm(page, "恢复");
  });

  // 2) 归档行「移入回收站」
  await withPage({ list: archiveList }, async (page) => {
    assert.equal(page.click(page.findByAriaLabel("移入回收站「甲会话」")), true);
    assertUnifiedConfirm(page, "移入回收站");
  });

  // 3) 缺日志行「清理记录」
  await withPage({ list: archiveList }, async (page) => {
    assert.equal(page.click(page.findByAriaLabel("清理记录「缺日志」")), true);
    assertUnifiedConfirm(page, "单条清理记录");
  });

  // 4) 回收站行「还原」
  await withPage({ list: archiveList, "trash/list": trashList }, async (page) => {
    assert.equal(page.click(page.findByRole("tab", { name: "回收站" })), true);
    await page.flush();
    assert.equal(page.click(page.findByAriaLabel("还原「回收项」")), true);
    assertUnifiedConfirm(page, "回收站还原");
  });

  // 5) 回收站行「永久删除」
  await withPage({ list: archiveList, "trash/list": trashList }, async (page) => {
    assert.equal(page.click(page.findByRole("tab", { name: "回收站" })), true);
    await page.flush();
    assert.equal(page.click(page.findByAriaLabel("永久删除「回收项」")), true);
    assertUnifiedConfirm(page, "永久删除");
  });

  // 6) 回收站「清空回收站」
  await withPage({ list: archiveList, "trash/list": trashList }, async (page) => {
    assert.equal(page.click(page.findByRole("tab", { name: "回收站" })), true);
    await page.flush();
    assert.equal(page.click("清空回收站"), true);
    assertUnifiedConfirm(page, "清空回收站");
  });

  // 7) 归档「清理孤儿记录」（批量）
  await withPage({ list: archiveList }, async (page) => {
    assert.equal(page.click("清理孤儿记录"), true);
    assertUnifiedConfirm(page, "批量清理孤儿");
  });

  // 8) 归档「全部移入回收站」（批量）
  await withPage({ list: archiveList }, async (page) => {
    assert.equal(page.click("全部移入回收站"), true);
    assertUnifiedConfirm(page, "全部移入回收站");
  });
});

// ================= 键盘与焦点管理 =================

test("ConfirmStrip：Escape 取消并 preventDefault；其他键不处理；cancelDisabled 时吞掉 Escape 但不取消", () => {
  const makeKeyEvent = (key) => ({
    key,
    defaultPrevented: false,
    propagationStopped: false,
    preventDefault() { this.defaultPrevented = true; },
    stopPropagation() { this.propagationStopped = true; },
  });
  const cancels = [];
  for (const panel of [false, true]) {
    const tree = ConfirmStrip({
      panel,
      text: "t",
      actions: [{ label: "确认", onClick: noop }],
      onCancel: () => cancels.push(panel),
    });
    assert.equal(typeof tree.props.onKeyDown, "function", "确认条根节点必须监听键盘事件");
    const before = cancels.length;
    const enter = makeKeyEvent("Enter");
    tree.props.onKeyDown(enter);
    assert.equal(enter.defaultPrevented, false, "非 Escape 键不 preventDefault");
    assert.equal(enter.propagationStopped, false, "非 Escape 键不吞事件");
    assert.equal(cancels.length, before);
    const esc = makeKeyEvent("Escape");
    tree.props.onKeyDown(esc);
    assert.equal(esc.defaultPrevented, true, "Escape 必须 preventDefault");
    assert.equal(esc.propagationStopped, true, "Escape 必须阻止冒泡到外层/宿主全局 Escape 行为");
  }
  assert.deepEqual(cancels, [false, true]);

  const busyCancels = [];
  const busy = ConfirmStrip({
    panel: true,
    text: "t",
    actions: [],
    onCancel: () => busyCancels.push("x"),
    cancelDisabled: true,
  });
  const busyEsc = makeKeyEvent("Escape");
  busy.props.onKeyDown(busyEsc);
  assert.equal(busyEsc.defaultPrevented, true, "cancelDisabled 时 Escape 仍必须 preventDefault（不触发外层全局行为）");
  assert.equal(busyEsc.propagationStopped, true, "cancelDisabled 时 Escape 仍必须吞掉冒泡");
  assert.equal(busyCancels.length, 0, "cancelDisabled 时不得调用 onCancel");
});

test("ConfirmStrip：打开时焦点移入——可用确认词聚焦输入框，否则聚焦取消按钮（仅一个 autoFocus）", () => {
  const autoFocused = (tree) => walk(tree).filter((node) => node.props && node.props.autoFocus === true);
  // 无确认词：取消
  const plain = ConfirmStrip({
    text: "恢复？",
    actions: [{ label: "确认恢复", onClick: noop, kind: "primary" }],
    onCancel: noop,
  });
  let targets = autoFocused(plain);
  assert.equal(targets.length, 1, "同一时刻只能有一个 autoFocus");
  assert.equal(targets[0].children.join(""), "取消");
  // 确认词可用：输入框
  const withWord = ConfirmStrip({
    panel: true,
    text: "清空？",
    word: { value: "", placeholder: "输入「清空」", disabled: false, onChange: noop },
    actions: [{ label: "永久删除全部", onClick: noop, kind: "danger" }],
    onCancel: noop,
  });
  targets = autoFocused(withWord);
  assert.equal(targets.length, 1, "同一时刻只能有一个 autoFocus");
  assert.equal(targets[0].props["aria-label"], "输入「清空」");
  assert.equal(targets[0].props.disabled, false);
  // 确认词禁用：取消
  const disabledWord = ConfirmStrip({
    panel: true,
    text: "全部移入？",
    word: { value: "", placeholder: "输入「全部移入」", disabled: true, onChange: noop },
    actions: [{ label: "确认全部移入", onClick: noop, disabled: true }],
    onCancel: noop,
  });
  targets = autoFocused(disabledWord);
  assert.equal(targets.length, 1, "同一时刻只能有一个 autoFocus");
  assert.equal(targets[0].children.join(""), "取消");
});

test("页面焦点：打开确认条焦点移入（确认词输入框 / 取消按钮）；Escape 取消后恢复到触发按钮", async () => {
  const page = mountPage({
    client,
    handlers: {
      list: () => ({ ok: true, value: { items: [archiveItem("s1", { title: "甲会话" })], total: 1 } }),
      "trash/list": () => ({ ok: true, value: { entries: [trashEntry("t1", { title: "回收项" })], totalBytes: 1024 } }),
    },
  });
  try {
    await page.flush();
    // 1) 无确认词的行内确认：默认焦点落在「取消」按钮
    const restoreTrigger = page.findByAriaLabel("恢复「甲会话」");
    assert.ok(restoreTrigger);
    assert.equal(page.click(restoreTrigger), true);
    let confirm = findConfirmNode(page);
    assert.ok(confirm);
    const cancelBtn = walk(confirm).find((node) => node.type === "button" && node.children.join("") === "取消");
    assert.ok(cancelBtn);
    assert.equal(page.lastFocused, cancelBtn, "无确认词时打开确认条焦点应落在取消按钮");
    assert.equal(page.document.activeElement, cancelBtn);

    // 从确认条内按 Escape：取消并恢复焦点到触发按钮
    assert.equal(page.keyDown(cancelBtn, "Escape"), true);
    assert.equal(findConfirmNode(page), null, "Escape 必须取消确认条");
    assert.equal(page.lastFocused, restoreTrigger, "取消后焦点应恢复到触发按钮");
    assert.equal(page.document.activeElement, restoreTrigger);

    // 2) 有可用确认词的工具栏面板：焦点落在确认词输入框；从输入框按 Escape 也能冒泡取消
    assert.equal(page.click(page.findByRole("tab", { name: "回收站" })), true);
    await page.flush();
    const emptyTrigger = page.findButton("清空回收站");
    assert.ok(emptyTrigger);
    assert.equal(page.click(emptyTrigger), true);
    confirm = findConfirmNode(page);
    assert.ok(confirm);
    const wordInput = page.findInput({ ariaLabel: "清空回收站确认词" }, { root: confirm });
    assert.ok(wordInput);
    assert.equal(page.lastFocused, wordInput, "确认词输入框可用时焦点应落在输入框");
    assert.equal(page.document.activeElement, wordInput);
    assert.equal(page.keyDown(wordInput, "Escape"), true);
    assert.equal(findConfirmNode(page), null, "从输入框按 Escape 必须冒泡到确认条并取消");
    assert.equal(page.lastFocused, emptyTrigger, "取消后焦点应恢复到工具栏触发按钮");
    assert.equal(page.document.activeElement, emptyTrigger);
  } finally {
    page.unmount();
  }
});

test("页面焦点：确认成功关闭 / 失败后关闭（半成功）都恢复焦点；失败保留面板时焦点留在面板内", async () => {
  let trashRestoreImpl = () => ({ ok: true, value: { wasArchived: true } });
  const page = mountPage({
    client,
    handlers: {
      list: () => ({ ok: true, value: { items: [archiveItem("s1", { title: "甲会话" })], total: 1 } }),
      "trash/list": () => ({ ok: true, value: { entries: [trashEntry("t1", { title: "回收项" })], totalBytes: 1024 } }),
      restore: () => ({ ok: true, value: {} }),
      "trash/restore": () => trashRestoreImpl(),
      "trash/purge": () => ({ ok: false, error: { message: "磁盘忙" } }),
    },
  });
  try {
    await page.flush();
    // 1) 成功关闭：点确认恢复，关闭后焦点回到触发按钮
    const restoreTrigger = page.findByAriaLabel("恢复「甲会话」");
    assert.equal(page.click(restoreTrigger), true);
    assert.equal(page.click(page.findButton("确认恢复")), true);
    await page.flush();
    assert.equal(findConfirmNode(page), null);
    assert.equal(page.lastFocused, restoreTrigger, "确认成功后焦点应恢复到触发按钮");
    assert.equal(page.document.activeElement, restoreTrigger);

    // 2) 失败保留面板：确认条仍在，焦点留在面板内（不提前还给触发按钮）
    assert.equal(page.click(page.findByRole("tab", { name: "回收站" })), true);
    await page.flush();
    const purgeTrigger = page.findByAriaLabel("永久删除「回收项」");
    assert.equal(page.click(purgeTrigger), true);
    const confirm = findConfirmNode(page);
    const purgeConfirmBtn = page.findButton("永久删除", { root: confirm });
    assert.ok(purgeConfirmBtn);
    assert.equal(page.click(purgeConfirmBtn), true);
    await page.flush();
    const stillOpen = findConfirmNode(page);
    assert.ok(stillOpen, "失败后确认条必须保留");
    assert.match(page.nodeText(stillOpen), /永久删除失败：磁盘忙/);
    assert.notEqual(page.lastFocused, purgeTrigger, "失败保留面板时不得把焦点提前还给触发按钮");
    // 取消后焦点恢复到触发按钮
    const cancel = page.findButton("取消", { root: stillOpen });
    assert.equal(page.click(cancel), true);
    assert.equal(findConfirmNode(page), null);
    assert.equal(page.lastFocused, purgeTrigger, "取消后焦点应恢复到触发按钮");

    // 3) 半成功分支（setConfirm(null) 关闭）：焦点同样恢复到触发按钮
    trashRestoreImpl = () => ({ ok: true, value: { archiveError: { code: "registry", message: "registry 不可用" } } });
    const restoreRowTrigger = page.findByAriaLabel("还原「回收项」");
    assert.equal(page.click(restoreRowTrigger), true);
    assert.equal(page.click(page.findButton("确认还原")), true);
    await page.flush();
    assert.equal(findConfirmNode(page), null, "半成功分支应关闭确认条");
    assert.equal(page.lastFocused, restoreRowTrigger, "半成功后关闭确认条也要恢复焦点到触发按钮");
  } finally {
    page.unmount();
  }
});

test("页面焦点：写操作在途 Escape 不取消（cancelDisabled）；切 tab 触发元素已卸载时静默跳过", async () => {
  let resolveRestore = null;
  let restoreCalls = 0;
  const page = mountPage({
    client,
    handlers: {
      list: () => ({ ok: true, value: { items: [archiveItem("s1", { title: "甲会话" })], total: 1 } }),
      "trash/list": () => ({ ok: true, value: { entries: [], totalBytes: 0 } }),
      restore: () => {
        restoreCalls += 1;
        if (restoreCalls === 1) {
          return new Promise((resolve) => { resolveRestore = resolve; });
        }
        return { ok: true, value: {} };
      },
    },
  });
  try {
    await page.flush();
    const trigger = page.findByAriaLabel("恢复「甲会话」");
    assert.equal(page.click(trigger), true);
    const confirm = findConfirmNode(page);
    assert.equal(page.click(page.findButton("确认恢复", { root: confirm })), true);
    // 写操作在途：确认条仍在，取消按钮禁用
    const busyConfirm = findConfirmNode(page);
    assert.ok(busyConfirm);
    assert.equal(page.findButton("取消", { root: busyConfirm }).props.disabled, true);
    assert.equal(page.keyDown(busyConfirm, "Escape"), true, "事件仍到达确认条根节点");
    assert.ok(findConfirmNode(page), "cancelDisabled 时 Escape 不得关闭确认条");
    assert.equal(page.keyDown(page.findInput({ ariaLabel: "搜索归档会话" }), "Escape"), false,
      "无关元素没有 onKeyDown 且祖先也没有时返回 false");
    assert.ok(findConfirmNode(page), "搜索框上的 Escape 不得误取消确认条");

    resolveRestore({ ok: true, value: {} });
    await page.flush();
    assert.equal(findConfirmNode(page), null);
    assert.equal(page.lastFocused, trigger, "在途操作完成后关闭确认条也要恢复焦点");

    // 另开确认后切 tab：触发元素（归档行按钮）随 tab 卸载，恢复焦点应静默跳过
    assert.equal(page.click(trigger), true);
    const tab = page.findByRole("tab", { name: "回收站" });
    assert.equal(tab.props.disabled, false);
    assert.equal(page.click(tab), true);
    await page.flush();
    assert.equal(findConfirmNode(page), null, "切 tab 应收起确认条");
    assert.equal(trigger.isConnected, false, "旧 tab 的触发按钮已卸载");
    assert.equal(page.document.activeElement, tab, "焦点留在切过去后被点击的 tab 上，且不抛错");
  } finally {
    page.unmount();
  }
});
