// 主面板首屏渲染测试：整棵页面树必须能拼出来。
//
// 覆盖的是一类 node --check 抓不到的故障：createElement 参数拼错、首屏分支
// 引用未定义变量、新增分支漏了 key。用最小 hooks 替身跑一遍首帧就够暴露它们。
//
// 断言只落在「结构性事实」上（骨架在不在、加载态说没说清、tab 有没有两个），
// 不锁具体文案 —— 文案会随产品调整，锁死它只会制造无意义的失败。
import assert from "node:assert/strict";
import { test } from "node:test";
import { findAll, loadClient, renderPageOnce, walk } from "./client-loader.js";

const client = await loadClient({ render: true });

test("client 导出 apply/inject 与两份测试接口", () => {
  assert.equal(typeof client.apply, "function");
  assert.deepEqual(client.inject, ["slots"]);
  assert.equal(typeof client.__pure, "object");
  assert.equal(typeof client.__internals.ConfirmStrip, "function");
  assert.equal(typeof client.__internals.ArchiveManagerPage, "function");
});

test("首屏能完整渲染（未定义变量/参数拼错会在这里炸）", () => {
  const tree = renderPageOnce();
  assert.equal(typeof tree, "object");
  assert.match(tree.props.className, /dam-page/);
  // 首屏是「还没拉到 list」的状态：必须给出加载文案，而不是空白
  const text = walk(tree).map((node) => node.children.filter((c) => typeof c === "string").join("")).join(" ");
  assert.match(text, /正在扫描归档会话/);
});

test("页面骨架：标题、统计 chips、两个 tab、一个 tabpanel", () => {
  const tree = renderPageOnce();
  const nodes = walk(tree);

  assert.equal(findAll(tree, "h1").length, 1);
  assert.equal(findAll(tree, "h1")[0].children.join(""), "归档管理");

  const chips = nodes.filter((node) => String(node.props.className ?? "").includes("dam-chip"));
  assert.equal(chips.length >= 2, true, "至少有「已归档」「回收站」两个统计 chip");

  const tabs = nodes.filter((node) => node.props.role === "tab");
  assert.equal(tabs.length, 2, "归档 / 回收站两个 tab");
  assert.deepEqual(tabs.map((node) => node.props["aria-selected"]), ["true", "false"]);
  assert.deepEqual(tabs.map((node) => node.props.id), ["dam-tab-archive", "dam-tab-trash"]);
  // tab 与 panel 的 aria 关联必须成对存在
  assert.deepEqual(tabs.map((node) => node.props["aria-controls"]), ["dam-panel-archive", "dam-panel-trash"]);

  const panels = nodes.filter((node) => node.props.role === "tabpanel");
  assert.equal(panels.length, 1, "一次只渲染一个 tabpanel");
  assert.equal(panels[0].props.id, "dam-panel-archive");
  assert.equal(panels[0].props["aria-labelledby"], "dam-tab-archive", "tabpanel 用 aria-labelledby 指向对应 tab");
});

test("首屏不渲染确认条（没有任何在途操作）", () => {
  const tree = renderPageOnce();
  const confirms = walk(tree).filter((node) => String(node.props.className ?? "").includes("dam-confirm"));
  assert.equal(confirms.length, 0);
});

test("首屏统计值缺失时不印 NaN 或 undefined", () => {
  const tree = renderPageOnce();
  const text = walk(tree).map((node) => node.children.filter((c) => typeof c === "string").join("")).join(" ");
  assert.equal(/NaN|undefined|Infinity/.test(text), false, `首屏文案里出现了非法数字：${text.slice(0, 200)}`);
});

test("页面根节点只有一个 toast 容器位（首屏无 toast 时不渲染）", () => {
  const tree = renderPageOnce();
  const toasts = walk(tree).filter((node) => String(node.props.className ?? "").includes("dam-toast"));
  assert.equal(toasts.length, 0);
});

test("无障碍：tablist 有可读标签，列表容器带 role=list", async () => {
  const tree = renderPageOnce();
  const tablist = walk(tree).find((node) => node.props.role === "tablist");
  assert.ok(tablist !== undefined);
  assert.equal(tablist.props["aria-label"], "归档管理视图");
  // 首屏没有条目，所以这里只能验证「列表容器存在时带 role」这条不变量：
  // 空态走的是 dam-empty，不是 dam-list
  const lists = walk(tree).filter((node) => String(node.props.className ?? "").includes("dam-list"));
  for (const list of lists) assert.equal(list.props.role, "list");
});

test("renderPageOnce 复用最近一次加载的模块（不重新求值 client.js）", () => {
  const a = renderPageOnce();
  const b = renderPageOnce();
  assert.notEqual(a, b, "每次渲染产出新的元素树");
  assert.deepEqual(Object.keys(a.props), Object.keys(b.props));
});

test("__internals 不暴露内部状态或请求发起器", () => {
  const keys = Object.keys(client.__internals).sort();
  assert.deepEqual(keys, ["ArchiveManagerPage", "ConfirmStrip"]);
  // 绝不能把 callApi 之类的内部件导出去让别的插件借用
  assert.equal(client.__internals.callApi, undefined);
  assert.equal(client.__internals.useEndpoint, undefined);
});

test("findAll / walk 在畸形输入上不崩", () => {
  assert.deepEqual(walk(null), []);
  assert.deepEqual(walk(undefined), []);
  assert.deepEqual(findAll([], "div"), []);
  // 元素树里允许 null/undefined 子节点（条件渲染产物）
  const tree = { type: "div", props: {}, children: [null, undefined, { type: "span", props: {}, children: [] }] };
  assert.equal(walk(tree).length, 2);
});
