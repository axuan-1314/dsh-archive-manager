// 「清理孤儿记录」前端接线测试：两个入口、一条回调、正确的请求体形状。
//
// 为什么用源码断言 + 首屏渲染各一半：react 桩的 useState setter 是空函数，
// 点不动按钮也换不了 tab，交互后半段测不到；但「按钮是否存在」「请求体发什么」
// 这两件事正是最容易回退的地方，前者渲染一遍就能抓，后者读源码即可。
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { loadClient, renderPageOnce, walk } from "./client-loader.js";

const CLIENT = join(import.meta.dirname, "..", "client.js");

test("缺日志的行给的是「清理记录」，不是必然 404 的「移入回收站」", async () => {
  const source = await readFile(CLIENT, "utf8");
  const row = source.slice(source.indexOf('el("div", { className: "dam-rowActions"'));
  const rowEnd = row.indexOf("// 详情面板");
  assert.ok(rowEnd > 0, "归档行的动作区必须可定位");
  const body = row.slice(0, rowEnd);
  assert.match(body, /item\.hasLog === false\s*\?\s*el\("button"/,
    "动作区必须先按 hasLog 分流");
  assert.match(body, /kind: "orphans", id: item\.sessionId/,
    "缺日志的按钮必须打开单条清理确认条");
  assert.match(body, /"清理记录"/, "缺日志的按钮文案要说清它只清记录");
});

test("工具栏有常驻的批量入口，且不受当前搜索结果影响", async () => {
  await loadClient({ render: true });
  const tree = renderPageOnce();
  const buttons = walk(tree).filter((node) => node.type === "button"
    && node.children.includes("清理孤儿记录"));
  assert.equal(buttons.length, 1, "归档工具栏必须有一个「清理孤儿记录」按钮");
  // 目标是全量 hasLog=false，由后端重算：不能按「当前可见条目」禁用，
  // 否则孤儿被 LIST_LIMIT 截到后面时按钮永远点不动。
  assert.equal(buttons[0].props.disabled, false, "空闲时批量入口必须可点");
  assert.match(String(buttons[0].props.title), /不进回收站/,
    "按钮说明要写清不进回收站（没有文件可搬）");
});

test("批量清理只发 all:true，单条清理只发 sessionId", async () => {
  const source = await readFile(CLIENT, "utf8");
  const start = source.indexOf("const removeOrphans");
  assert.ok(start > 0, "清理回调必须可定位");
  const body = source.slice(start, source.indexOf("// ---- 全部移入回收站"));

  assert.match(body, /callApi\("orphans\/remove", Object\.assign\(\{ confirm: true \}, payload\)\)/,
    "必须打新端点且显式带 confirm:true");
  assert.equal(/sessionIds/.test(body), false,
    "不得把前端可见 id 列表发给后端当清理名单（会被 LIST_LIMIT 截断）");

  // 两个调用点在渲染函数里，不在回调体切片内：按全源码分别验请求体。
  assert.match(source, /removeOrphans\(\{ all: true \}, "orphansAll"\)/,
    "批量入口只发 all:true，目标集合由后端重算");
  assert.match(source, /removeOrphans\(\{ sessionId: item\.sessionId \}, "orphans:" \+ item\.sessionId\)/,
    "单条入口只发这一个 id");
});

test("清理回执按真值播报：空结果、部分失败、全成功分开说", async () => {
  const source = await readFile(CLIENT, "utf8");
  const start = source.indexOf("const removeOrphans");
  const body = source.slice(start, source.indexOf("// ---- 全部移入回收站"));
  assert.match(body, /当前没有日志缺失的记录/, "零结果要说「没有」，不能报「已清理 0 条」");
  assert.match(body, /failed\.length > 0 \|\| skipped\.length > 0/, "跳过或失败要单独分支");
  assert.match(body, /setConfirmError\(/, "跳过或失败留在面板里就地说明");
  assert.match(body, /reloadAll\(\)/, "部分成功也要按盘上真值刷新");
  assert.match(body, /已清理 " \+ removed\.length\s*\+/, "成功文案带实际条数");
  assert.match(body, /归档集合与工作区槽位都已摘掉/, "成功文案要说清同时摘了槽位");
  assert.match(body, /不进回收站，也没有还原入口/, "成功文案要说清没有还原入口");
  assert.match(body, /reason === "in-trash"/, "回收站里还有负载的条目要单独识别并说明下一步");
});

test("批量软删跳过的缺日志条目，提示指向新的清理入口", async () => {
  const source = await readFile(CLIENT, "utf8");
  const body = source.slice(source.indexOf("const trashAllArchived"),
    source.indexOf("// ---- tab 键盘导航"));
  assert.match(body, /reason === "no-log"/, "仍然要单独识别缺日志跳过");
  assert.match(body, /「清理孤儿记录」/, "跳过提示要给出可执行的下一步");
});
