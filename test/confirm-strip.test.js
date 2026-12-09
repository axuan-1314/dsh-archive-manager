// ConfirmStrip 的结构测试：确认控件统一为共享组件，八处确认共用。
//
// 为什么这不只是「结构断言」：确认条是插件唯一拦截破坏性操作的地方，
// 它的三个部件（确认词输入框、就地错误行、动作按钮）如果某个分支漏渲染，
// 用户就会拿到一个「点了就删」的按钮。这里用可遍历的 createElement 把组件
// 真的跑一遍，按元素树断言，而不是 grep 源码。
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { findAll, loadClient, walk } from "./client-loader.js";

const client = await loadClient({ render: true });
const ConfirmStrip = client.__internals.ConfirmStrip;

const noop = () => {};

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

test("八处确认都走 ConfirmStrip，没有残留的手写确认 DOM", async () => {
  const source = await readFile(join(import.meta.dirname, "..", "client.js"), "utf8");
  const uses = source.match(/el\(ConfirmStrip, \{/g) ?? [];
  assert.equal(uses.length, 8, `八处确认都必须走组件，实际 ${uses.length} 处`);
  // 组件之外不得再手工拼确认容器（那意味着有人绕过了统一实现）
  const outside = source.slice(0, source.indexOf("function ConfirmStrip"))
    + source.slice(source.indexOf("//#region 侧栏图标"));
  for (const cls of ["dam-confirmPanel", "dam-confirmDanger", "dam-confirmActions"]) {
    assert.equal(outside.includes(`className: "${cls}"`), false,
      `组件之外不得手工拼 ${cls}`);
  }
});
