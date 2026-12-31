// 前端 UX 修复验收测试：日志缺失/元数据损坏行、回收站错误条、详情缓存与重试、
// 单条操作就地错误、搜索截断计数、写操作禁切 tab、批量清孤儿数量参考、
// 行按钮可访问名、最近扫描提示、trash/restore 半成功契约。
//
// 交互/状态部分全部用 mountPage 运行时做渲染与交互断言；纯函数直接单测；
// 只有 CSS 规则与注释漂移这类运行时不可见的文本约束保留精准源码断言。
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { loadClient, mountPage, walk } from "./client-loader.js";

const CLIENT = join(import.meta.dirname, "..", "client.js");
const source = await readFile(CLIENT, "utf8");
const client = await loadClient({ render: true });
const pure = client.__pure;

/**
 * 取两个标记之间的源码切片（仅用于 CSS / 注释漂移断言）。
 * @param {string} text
 * @param {string} startMarker
 * @param {string} endMarker
 * @returns {string}
 */
function sliceBetween(text, startMarker, endMarker) {
  const start = text.indexOf(startMarker);
  assert.ok(start >= 0, `找不到起始标记：${startMarker}`);
  const end = text.indexOf(endMarker, start + startMarker.length);
  assert.ok(end > start, `找不到结束标记：${endMarker}`);
  return text.slice(start, end);
}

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
    workspaceTitle: "项目",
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

function findConfirmNode(page, root) {
  return page.find((node) => {
    const cls = classList(node);
    return cls.includes("dam-confirm") || cls.includes("dam-confirmPanel");
  }, root) ?? null;
}

function findErrorRow(page, root) {
  return page.find((node) => String(node.props?.className ?? "").includes("dam-confirmErr"), root) ?? null;
}

function findToast(page) {
  return page.find((node) => String(node.props?.className ?? "").includes("dam-toast")) ?? null;
}

function findRow(page, text) {
  return page.find((node) => node.props?.role === "listitem" && page.nodeText(node).includes(text)) ?? null;
}

function findHint(page, text) {
  return page.find((node) => classList(node).includes("dam-hint") && page.nodeText(node) === text) ?? null;
}

function rowMain(page, sessionId) {
  return page.find((node) => node.props?.role === "button"
    && node.props["aria-controls"] === "dam-detail-" + sessionId) ?? null;
}

function assertNoToast(page, label = "") {
  const toasts = page.allNodes().filter((node) => String(node.props?.className ?? "").includes("dam-toast"));
  assert.equal(toasts.length, 0, `${label}不得出现 toast`);
}

async function switchToTrash(page) {
  const tab = page.findByRole("tab", { name: "回收站" });
  assert.ok(tab);
  assert.equal(page.click(tab), true);
  await page.flush();
}

async function expandRow(page, sessionId) {
  const main = rowMain(page, sessionId);
  assert.ok(main, "必须能找到行展开区：" + sessionId);
  assert.equal(page.click(main), true);
  await page.flush();
}

// ================= 纯函数（保留直测） =================

test("detailSoftError 只把非空字符串 error 判为软错误", () => {
  assert.equal(pure.detailSoftError({ error: " zstd 损坏 " }), "zstd 损坏");
  assert.equal(pure.detailSoftError({ error: "" }), null);
  assert.equal(pure.detailSoftError({ error: "   " }), null);
  assert.equal(pure.detailSoftError({ error: 123 }), null);
  assert.equal(pure.detailSoftError({ error: null }), null);
  assert.equal(pure.detailSoftError(null), null);
  assert.equal(pure.detailSoftError(undefined), null);
  assert.equal(pure.detailSoftError("x"), null);
});

test("archiveCountLabel：搜索命中被截断时同时报命中总数与已列出条数", () => {
  assert.equal(pure.archiveCountLabel(200, 336, "foo"),
    "匹配 336 条 · 已列出 200 条（用更精确的关键词缩小范围）");
  assert.equal(pure.archiveCountLabel(3, 3, "foo"), "匹配 3 条");
  assert.equal(pure.archiveCountLabel(5, 5, "foo"), "匹配 5 条");
  assert.equal(pure.archiveCountLabel(200, 336, ""),
    "共 336 条 · 已列出 200 条（用搜索缩小范围）");
  assert.equal(pure.archiveCountLabel(5, 5, ""), "共 5 条");
  assert.equal(pure.archiveCountLabel(200, 336, null),
    "共 336 条 · 已列出 200 条（用搜索缩小范围）");
});

test("countNoLogItems 只统计当前列表里 hasLog === false 的条目", () => {
  assert.equal(pure.countNoLogItems([
    { hasLog: false }, { hasLog: true }, { hasLog: false }, null, undefined, {}, "x",
  ]), 2);
  assert.equal(pure.countNoLogItems(null), 0);
  assert.equal(pure.countNoLogItems([]), 0);
});

test("orphanScopeText：列表未加载时不报可见 0 条，只有已加载才报可见数", () => {
  const unloaded = pure.orphanScopeText(null);
  assert.match(unloaded, /^列表尚未加载，最终目标由后端全量重算（不受当前搜索范围影响）；/);
  assert.equal(unloaded.includes("当前列表可见"), false);
  assert.match(unloaded, /有日志的会话不会被改动。/);
  assert.match(unloaded, /已移入回收站的归档会话不在本列表显示，/);
  assert.equal(pure.orphanScopeText(undefined), unloaded);

  const loaded = pure.orphanScopeText([{ hasLog: false }, { hasLog: true }, { hasLog: false }]);
  assert.match(loaded, /^当前列表可见 2 条日志缺失记录；最终目标由后端全量重算，可能更多，/);
  assert.match(loaded, /不受当前搜索范围影响；有日志的会话不会被改动。已移入回收站的归档会话不在本列表显示，/);

  const empty = pure.orphanScopeText([]);
  assert.match(empty, /^当前列表可见 0 条日志缺失记录；/);
});

test("trashRestoreArchiveError 识别半成功响应里的 archiveError", () => {
  assert.equal(pure.trashRestoreArchiveError({
    sessionId: "s", archivedSessionIds: [], wasArchived: true, archiveError: null,
  }), null);
  const failure = { code: "no-registry", message: "workspaceRegistry 不可用" };
  assert.equal(pure.trashRestoreArchiveError({
    sessionId: "s", archivedSessionIds: [], wasArchived: true, archiveError: failure,
  }), failure);
  assert.equal(pure.trashRestoreArchiveError(null), null);
  assert.equal(pure.trashRestoreArchiveError(undefined), null);
  assert.equal(pure.trashRestoreArchiveError({}), null);
});

test("trashRestoreSuccessText 按 wasArchived 选文案（缺失兼容旧后端）", () => {
  const entry = { trashedId: "t1", title: "我的会话", hasTitle: true };
  assert.equal(pure.trashRestoreSuccessText(entry, {
    sessionId: "s", archivedSessionIds: ["s"], wasArchived: true, archiveError: null,
  }), "已从回收站还原「我的会话」，会话回到归档状态（可在归档页恢复）");
  assert.equal(pure.trashRestoreSuccessText(entry, { sessionId: "s", archivedSessionIds: [] }),
    "已从回收站还原「我的会话」，会话回到归档状态（可在归档页恢复）");
  assert.equal(pure.trashRestoreSuccessText(entry, {
    sessionId: "s", archivedSessionIds: [], wasArchived: false, archiveError: null,
  }), "已从回收站还原「我的会话」，会话已回到原位置");
  assert.equal(pure.trashRestoreSuccessText(entry, null),
    "已从回收站还原「我的会话」，会话回到归档状态（可在归档页恢复）");
});

// ================= 第 1 项：日志缺失归档行 =================

test("日志缺失的归档行：「恢复」禁用并解释原因，「清理记录」可点开单条确认", async (t) => {
  const page = mountPage({
    client,
    handlers: {
      list: () => ({
        ok: true,
        value: {
          items: [
            archiveItem("s-orphan", { title: "孤儿会话", hasLog: false, bytes: 0 }),
            archiveItem("s-normal", { title: "正常会话" }),
          ],
          total: 2,
        },
      }),
    },
  });
  t.after(() => page.unmount());
  await page.flush();

  const orphanRow = findRow(page, "孤儿会话");
  const normalRow = findRow(page, "正常会话");
  assert.ok(orphanRow && normalRow);

  // 日志缺失：恢复禁用 + 解释原因 + aria-label 带条目名
  const restoreBtn = page.findByAriaLabel("恢复「孤儿会话」", { root: orphanRow });
  assert.ok(restoreBtn);
  assert.equal(page.nodeText(restoreBtn), "恢复");
  assert.equal(restoreBtn.props.disabled, true, "日志缺失时「恢复」必须禁用");
  assert.equal(restoreBtn.props.title,
    "日志缺失，没有可恢复的内容；请用「清理记录」从归档集合里移除这条记录");

  // 缺日志分支的唯一真能生效动作：清理记录
  const cleanBtn = page.findByAriaLabel("清理记录「孤儿会话」", { root: orphanRow });
  assert.ok(cleanBtn);
  assert.equal(page.nodeText(cleanBtn), "清理记录");
  assert.equal(cleanBtn.props.disabled, false);
  assert.match(String(cleanBtn.props.title), /只能从归档集合移除/);
  assert.equal(page.findByAriaLabel("移入回收站「孤儿会话」", { root: orphanRow }), null,
    "缺日志行不该有「移入回收站」");

  // 正常行：恢复可用、移入回收站带 aria-label、没有清理记录
  const normalRestore = page.findByAriaLabel("恢复「正常会话」", { root: normalRow });
  assert.ok(normalRestore);
  assert.equal(normalRestore.props.disabled, false);
  assert.equal(normalRestore.props.title, undefined);
  const normalTrash = page.findByAriaLabel("移入回收站「正常会话」", { root: normalRow });
  assert.ok(normalTrash);
  assert.equal(page.nodeText(normalTrash), "移入回收站");
  assert.equal(page.findByAriaLabel("清理记录「正常会话」", { root: normalRow }), null);

  // 点「清理记录」打开单条确认条
  assert.equal(page.click(cleanBtn), true);
  const confirm = findConfirmNode(page);
  assert.ok(confirm, "点击「清理记录」必须打开单条确认条");
  assert.match(page.nodeText(confirm), /把「孤儿会话」这条日志缺失的记录清掉？/);
  assert.ok(classList(confirm).includes("dam-confirmDanger"));
  assert.ok(page.findButton("确认清理", { root: confirm }));
});

// ================= 第 2 项：回收站 corrupt 行 =================

test("回收站元数据损坏条目禁用「还原」并说明只能永久删除；「永久删除」保持可用", async (t) => {
  const page = mountPage({
    client,
    handlers: {
      "trash/list": () => ({
        ok: true,
        value: {
          entries: [
            trashEntry("t-corrupt", { title: "损坏条目", corrupt: true }),
            trashEntry("t-normal", { title: "正常条目" }),
            trashEntry("t-string", { title: "弱类型corrupt条目", corrupt: "yes" }),
          ],
          totalBytes: 3072,
        },
      }),
    },
  });
  t.after(() => page.unmount());
  await switchToTrash(page);

  const corruptRow = findRow(page, "损坏条目");
  const normalRow = findRow(page, "正常条目");
  const looseRow = findRow(page, "弱类型corrupt条目");
  assert.ok(corruptRow && normalRow && looseRow);

  const restoreBtn = page.findByAriaLabel("还原「损坏条目」", { root: corruptRow });
  assert.ok(restoreBtn);
  assert.equal(page.nodeText(restoreBtn), "还原");
  assert.equal(restoreBtn.props.disabled, true, "corrupt 时「还原」必须禁用");
  assert.equal(restoreBtn.props.title, "元数据缺失或损坏，无法确定原位置，只能永久删除");

  const purgeBtn = page.findByAriaLabel("永久删除「损坏条目」", { root: corruptRow });
  assert.ok(purgeBtn);
  assert.equal(page.nodeText(purgeBtn), "永久删除");
  assert.equal(purgeBtn.props.disabled, false, "「永久删除」不受 corrupt 影响，必须保持可用");
  assert.match(String(purgeBtn.props.title), /不可恢复/);
  assert.equal(String(purgeBtn.props.className).includes("dam-btnDanger"), true);

  // corrupt 必须严格 === true：字符串 "yes" 不算损坏
  const looseRestore = page.findByAriaLabel("还原「弱类型corrupt条目」", { root: looseRow });
  assert.equal(looseRestore.props.disabled, false, "corrupt 必须严格按 === true 判定");
  assert.equal(looseRestore.props.title, undefined);
  const normalRestore = page.findByAriaLabel("还原「正常条目」", { root: normalRow });
  assert.equal(normalRestore.props.disabled, false);

  // corrupt 行的「永久删除」可以点开确认条
  assert.equal(page.click(purgeBtn), true);
  const confirm = findConfirmNode(page);
  assert.ok(confirm, "corrupt 行「永久删除」必须可点开确认条");
  assert.match(page.nodeText(confirm), /永久删除「损坏条目」？/);
  assert.ok(page.findButton("永久删除", { root: confirm }));
});

// ================= 第 3 项：回收站刷新失败错误条 =================

test("回收站刷新失败但手里有旧列表：错误条在确认面板之后、列表之前，「重试」触发 trash/list", async (t) => {
  let trashImpl = () => ({
    ok: true,
    value: { entries: [trashEntry("t1", { title: "旧条目" })], totalBytes: 2048 },
  });
  const page = mountPage({
    client,
    handlers: {
      "trash/list": (body) => trashImpl(body),
    },
  });
  t.after(() => page.unmount());
  await switchToTrash(page);
  assert.ok(findRow(page, "旧条目"));

  // 打开清空回收站确认面板（验证错误条排在确认面板之后）
  assert.equal(page.click("清空回收站"), true);
  const confirm = findConfirmNode(page);
  assert.ok(confirm);

  trashImpl = () => ({ ok: false, error: { message: "磁盘扫描失败" } });
  assert.equal(page.click(page.findButton("刷新", { exact: true })), true);
  await page.flush();

  const errbar = page.find((node) => node.props?.role === "alert"
    && page.nodeText(node).includes("刷新失败："));
  assert.ok(errbar, "刷新失败且有旧列表时必须显示错误条");
  const errText = page.find((node) => classList(node).includes("dam-stateMsg"), errbar);
  assert.ok(errText, "错误条必须带文案节点");
  assert.equal(page.nodeText(errText), "刷新失败：磁盘扫描失败（下面是上一次的结果）");
  assert.ok(classList(errbar).includes("dam-stateErr"));
  assert.ok(findRow(page, "旧条目"), "旧列表必须保留可读");
  assert.ok(page.findButton("重试", { root: errbar }), "错误条必须带「重试」按钮");

  // 顺序：确认面板 < 错误条 < 列表
  const nodes = walk(page.getTree());
  const confirmAt = nodes.indexOf(findConfirmNode(page));
  const errAt = nodes.indexOf(errbar);
  const listNode = page.find((node) => node.props?.role === "list");
  assert.ok(listNode, "旧列表容器仍必须渲染");
  const listAt = nodes.indexOf(listNode);
  assert.ok(confirmAt >= 0 && errAt > confirmAt, "错误条必须放在确认面板之后");
  assert.ok(listAt > errAt, "错误条必须放在列表状态之前（列表照常可读）");

  // 点「重试」重新加载回收站
  const before = page.requestsOf("trash/list").length;
  trashImpl = () => ({
    ok: true,
    value: { entries: [trashEntry("t1", { title: "旧条目" })], totalBytes: 2048 },
  });
  assert.equal(page.click(page.findButton("重试", { root: errbar })), true);
  await page.flush();
  assert.equal(page.requestsOf("trash/list").length, before + 1, "「重试」必须重新请求 trash/list");
  assert.equal(page.find((node) => node.props?.role === "alert"
    && page.nodeText(node).includes("刷新失败：")), null, "重试成功后错误条必须消失");
  assert.ok(findRow(page, "旧条目"), "重试成功后列表仍显示条目");
});

// ================= 第 4 项：详情缓存、重试与竞态 =================

test("详情软错误：照常展示原因与重试入口，不缓存（收起再展开会重新请求）；重试成功后展示正文并缓存", async (t) => {
  let detailCalls = 0;
  const page = mountPage({
    client,
    handlers: {
      list: () => ({
        ok: true,
        value: { items: [archiveItem("s1", { title: "软错误会话" })], total: 1 },
      }),
      detail: (body) => {
        assert.equal(body.sessionId, "s1");
        detailCalls += 1;
        // 前两次都回软错误：第一次展开一次、收起再展开一次，之后重试才成功
        if (detailCalls <= 2) {
          return { ok: true, value: { firstUserMessage: "", eventCount: 3, eventCountExact: false, error: "zstd 帧损坏" } };
        }
        return { ok: true, value: { firstUserMessage: "恢复后的首条消息", eventCount: 4, eventCountExact: true } };
      },
    },
  });
  t.after(() => page.unmount());
  await page.flush();

  await expandRow(page, "s1");
  assert.equal(detailCalls, 1);
  let text = page.text();
  assert.match(text, /读不出这个会话的正文：zstd 帧损坏/, "软错误原有文案必须保留");
  assert.match(text, /事件 ≥3 条/);
  assert.equal(text.includes("该会话没有可读取的用户发言"), false, "软错误不得误报成没有发言");
  assert.equal(text.includes("恢复后的首条消息"), false);
  assert.ok(page.findButton("重试"), "软错误提示处必须有「重试」按钮");

  // 先证明软错误没进缓存：收起再展开必须重新请求（若软错误被缓存，这里会命中缓存、请求数不变）
  await expandRow(page, "s1"); // 收起
  assert.equal(rowMain(page, "s1").props["aria-expanded"], "false");
  await expandRow(page, "s1"); // 再次展开
  assert.equal(detailCalls, 2, "软错误不得进缓存：收起再展开必须重新请求 detail");
  assert.equal(page.requestsOf("detail").length, 2);
  text = page.text();
  assert.match(text, /读不出这个会话的正文：zstd 帧损坏/);
  assert.ok(page.findButton("重试"), "重新请求仍返回软错误时必须保留「重试」入口");

  // 点「重试」走 retryDetail：删缓存后强制重新请求成功
  assert.equal(page.click(page.findButton("重试")), true);
  await page.flush();
  assert.equal(detailCalls, 3);
  text = page.text();
  assert.equal(text.includes("读不出这个会话的正文"), false);
  assert.match(text, /恢复后的首条消息/);
  assert.match(text, /事件 4 条/);

  // 收起再展开：成功结果命中缓存，不再请求
  await expandRow(page, "s1"); // 收起
  assert.equal(rowMain(page, "s1").props["aria-expanded"], "false");
  await expandRow(page, "s1");
  assert.equal(detailCalls, 3, "成功详情必须缓存，重复展开不得重新请求");
  assert.match(page.text(), /恢复后的首条消息/);
});

test("详情硬错误：errorBox 展示错误，「重试」成功后展示正文", async (t) => {
  let detailCalls = 0;
  const page = mountPage({
    client,
    handlers: {
      list: () => ({
        ok: true,
        value: { items: [archiveItem("s2", { title: "硬错误会话" })], total: 1 },
      }),
      detail: () => {
        detailCalls += 1;
        if (detailCalls === 1) return { ok: false, error: { message: "读详情失败" } };
        return { ok: true, value: { firstUserMessage: "重试成功正文", eventCount: 2, eventCountExact: true } };
      },
    },
  });
  t.after(() => page.unmount());
  await page.flush();

  await expandRow(page, "s2");
  assert.equal(detailCalls, 1);
  let text = page.text();
  assert.match(text, /加载失败：读详情失败/);
  assert.ok(page.findButton("重试"), "errorBox 必须带「重试」按钮");

  assert.equal(page.click(page.findButton("重试")), true);
  await page.flush();
  assert.equal(detailCalls, 2);
  text = page.text();
  assert.equal(text.includes("加载失败：读详情失败"), false);
  assert.match(text, /重试成功正文/);
  assert.match(text, /事件 2 条/);
});

test("详情竞态：打开已缓存行时，旧的未缓存在途响应被丢弃（不卡在正在读取）", async (t) => {
  const slow = deferred();
  let detailCalls = 0;
  const page = mountPage({
    client,
    handlers: {
      list: () => ({
        ok: true,
        value: {
          items: [
            archiveItem("a", { title: "缓存行" }),
            archiveItem("slow", { title: "慢行" }),
          ],
          total: 2,
        },
      }),
      detail: (body) => {
        detailCalls += 1;
        if (body.sessionId === "a") {
          return { ok: true, value: { firstUserMessage: "A 缓存正文", eventCount: 1, eventCountExact: true } };
        }
        if (body.sessionId === "slow") return slow.promise;
        return { ok: false, error: { message: "unexpected" } };
      },
    },
  });
  t.after(() => page.unmount());
  await page.flush();

  await expandRow(page, "a");
  assert.equal(detailCalls, 1);
  assert.match(page.text(), /A 缓存正文/);

  await expandRow(page, "a"); // 收起 a
  await expandRow(page, "slow"); // 展开未缓存的 slow（在途）
  assert.match(page.text(), /正在读取会话详情…/);
  assert.equal(detailCalls, 2);

  // 马上切回已缓存的 a 行：立即显示缓存内容
  await expandRow(page, "a");
  assert.match(page.text(), /A 缓存正文/);

  // 旧的 slow 响应迟到：不得覆盖 a 行、不得把界面卡回「正在读取」
  slow.resolve({ ok: true, value: { firstUserMessage: "慢行迟到正文", eventCount: 9, eventCountExact: true } });
  await page.flush();
  const text = page.text();
  assert.match(text, /A 缓存正文/);
  assert.equal(text.includes("慢行迟到正文"), false, "过期响应不得覆盖已缓存行");
  assert.equal(text.includes("正在读取会话详情…"), false, "不得卡在永久加载中");
  assert.equal(detailCalls, 2);
});

test("详情收起作废在途：收起后迟到响应不写缓存，再次展开同一行必须重新请求且不采用旧结果", async (t) => {
  const first = deferred();
  let detailCalls = 0;
  const page = mountPage({
    client,
    handlers: {
      list: () => ({
        ok: true,
        value: { items: [archiveItem("slow", { title: "慢行" })], total: 1 },
      }),
      detail: (body) => {
        assert.equal(body.sessionId, "slow");
        detailCalls += 1;
        if (detailCalls === 1) return first.promise;
        return { ok: true, value: { firstUserMessage: "第二次请求正文", eventCount: 2, eventCountExact: true } };
      },
    },
  });
  t.after(() => page.unmount());
  await page.flush();

  // 1) 展开未缓存的 slow 行：第一次 detail 请求在途
  await expandRow(page, "slow");
  assert.equal(detailCalls, 1);
  assert.equal(page.requestsOf("detail").length, 1);
  assert.match(page.text(), /正在读取会话详情…/);

  // 2) 再次点击同一行收起：在途请求应被 effect 里的 close() 作废
  await expandRow(page, "slow"); // 同一行再次点击 => 收起
  assert.equal(rowMain(page, "slow").props["aria-expanded"], "false");
  assert.equal(page.text().includes("正在读取会话详情…"), false, "收起后不再显示详情加载态");

  // 3) 第一次请求迟到：已作废，不得展示也不得写进缓存
  first.resolve({ ok: true, value: { firstUserMessage: "第一次被作废正文", eventCount: 9, eventCountExact: true } });
  await page.flush();
  assert.equal(page.text().includes("第一次被作废正文"), false, "已作废的响应不得被展示");
  assert.equal(detailCalls, 1, "收起后、重新展开前不应发起新请求");

  // 4) 再次展开 slow：未命中缓存 → 必须发起第 2 次 detail 请求，并展示第二次的结果
  await expandRow(page, "slow");
  assert.equal(detailCalls, 2, "收起作废后再次展开必须重新请求 detail（第一次的迟到响应不得写缓存）");
  assert.equal(page.requestsOf("detail").length, 2);
  assert.equal(page.requestsOf("detail")[1].body.sessionId, "slow");
  await page.flush();
  const text = page.text();
  assert.match(text, /第二次请求正文/);
  assert.equal(text.includes("第一次被作废正文"), false, "不得采用第一次被作废的结果");
  assert.equal(text.includes("正在读取会话详情…"), false);
});

// ================= 第 5 项：单条操作失败就地在确认条显示 =================

test("恢复失败：确认条保留并渲染「恢复失败：…」，不弹 toast", async (t) => {
  const page = mountPage({
    client,
    handlers: {
      list: () => ({
        ok: true,
        value: { items: [archiveItem("s1", { title: "会话一" })], total: 1 },
      }),
      restore: () => ({ ok: false, error: { message: "磁盘拒绝" } }),
    },
  });
  t.after(() => page.unmount());
  await page.flush();

  assert.equal(page.click(page.findButton("恢复")), true);
  let confirm = findConfirmNode(page);
  assert.equal(page.click(page.findButton("确认恢复", { root: confirm })), true);
  await page.flush();

  confirm = findConfirmNode(page);
  assert.ok(confirm, "恢复失败后确认条必须保持打开");
  const errorRow = findErrorRow(page, confirm);
  assert.ok(errorRow, "失败原因必须写进确认条的就地错误行");
  assert.equal(page.nodeText(errorRow), "恢复失败：磁盘拒绝");
  assertNoToast(page, "恢复失败");
  // busy 已解除：按钮文案恢复、可再次操作
  assert.ok(page.findButton("确认恢复", { root: confirm }));
  assert.equal(page.findButton("确认恢复", { root: confirm }).props.disabled, false);
  assert.deepEqual(page.findAllByRole("tab").map((tab) => tab.props.disabled), [false, false]);
  assert.deepEqual(page.requestsOf("restore")[0].body, { sessionId: "s1" });
});

test("移入回收站失败（非 409）：确认条保留并渲染「移入回收站失败：…」，不弹 toast", async (t) => {
  const page = mountPage({
    client,
    handlers: {
      list: () => ({
        ok: true,
        value: { items: [archiveItem("s1", { title: "会话一" })], total: 1 },
      }),
      trash: () => ({ ok: false, error: { message: "移动失败" } }),
    },
  });
  t.after(() => page.unmount());
  await page.flush();

  assert.equal(page.click(page.findButton("移入回收站")), true);
  let confirm = findConfirmNode(page);
  assert.equal(page.click(page.findButton("确认移入", { root: confirm })), true);
  await page.flush();

  confirm = findConfirmNode(page);
  assert.ok(confirm, "移入失败后确认条必须保持打开");
  const errorRow = findErrorRow(page, confirm);
  assert.ok(errorRow);
  assert.equal(page.nodeText(errorRow), "移入回收站失败：移动失败");
  assertNoToast(page, "移入回收站失败");
  assert.deepEqual(page.requestsOf("trash")[0].body, { sessionId: "s1", stopActivity: false });
});

test("移入回收站 409 session-active：就地在确认条显示活动文案并保留面板", async (t) => {
  const page = mountPage({
    client,
    handlers: {
      list: () => ({
        ok: true,
        value: { items: [archiveItem("s1", { title: "运行中会话" })], total: 1 },
      }),
      trash: () => ({
        ok: false,
        error: { code: "session-active", message: "会话仍在运行", activity: [{ kind: "turn" }, { kind: "tool" }] },
      }),
    },
  });
  t.after(() => page.unmount());
  await page.flush();

  assert.equal(page.click(page.findButton("移入回收站")), true);
  const confirm = findConfirmNode(page);
  assert.equal(page.click(page.findButton("确认移入", { root: confirm })), true);
  await page.flush();

  const after = findConfirmNode(page);
  assert.ok(after, "409 后确认条必须保留");
  const errorRow = findErrorRow(page, after);
  assert.ok(errorRow);
  assert.equal(page.nodeText(errorRow), "该会话有正在进行的活动：turn、tool。勾选「先停止…」后重试。");
  assertNoToast(page, "409 session-active");
  assert.ok(page.findInput({ type: "checkbox" }, { root: after }), "必须保留「先停止」勾选框");
});

test("回收站还原失败：确认条保留并渲染「还原失败：…」，不弹 toast", async (t) => {
  const page = mountPage({
    client,
    handlers: {
      "trash/list": () => ({
        ok: true,
        value: { entries: [trashEntry("t1", { title: "回收项" })], totalBytes: 1024 },
      }),
      "trash/restore": () => ({ ok: false, error: { message: "文件占用" } }),
    },
  });
  t.after(() => page.unmount());
  await switchToTrash(page);

  assert.equal(page.click(page.findByAriaLabel("还原「回收项」")), true);
  let confirm = findConfirmNode(page);
  assert.equal(page.click(page.findButton("确认还原", { root: confirm })), true);
  await page.flush();

  confirm = findConfirmNode(page);
  assert.ok(confirm, "还原失败后确认条必须保持打开");
  const errorRow = findErrorRow(page, confirm);
  assert.ok(errorRow);
  assert.equal(page.nodeText(errorRow), "还原失败：文件占用");
  assertNoToast(page, "还原失败");
  assert.deepEqual(page.requestsOf("trash/restore")[0].body, { trashedId: "t1" });
});

test("永久删除失败：确认条保留并渲染「永久删除失败：…」，不弹 toast", async (t) => {
  const page = mountPage({
    client,
    handlers: {
      "trash/list": () => ({
        ok: true,
        value: { entries: [trashEntry("t1", { title: "回收项" })], totalBytes: 1024 },
      }),
      "trash/purge": () => ({ ok: false, error: { message: "权限不足" } }),
    },
  });
  t.after(() => page.unmount());
  await switchToTrash(page);

  assert.equal(page.click(page.findByAriaLabel("永久删除「回收项」")), true);
  let confirm = findConfirmNode(page);
  assert.equal(page.click(page.findButton("永久删除", { root: confirm })), true);
  await page.flush();

  confirm = findConfirmNode(page);
  assert.ok(confirm, "永久删除失败后确认条必须保持打开");
  const errorRow = findErrorRow(page, confirm);
  assert.ok(errorRow);
  assert.equal(page.nodeText(errorRow), "永久删除失败：权限不足");
  assertNoToast(page, "永久删除失败");
  assert.deepEqual(page.requestsOf("trash/purge")[0].body, { trashedId: "t1" });
});

test("清空回收站失败：确认条保留并渲染「清空回收站失败：…」，不弹 toast", async (t) => {
  const page = mountPage({
    client,
    handlers: {
      "trash/list": () => ({
        ok: true,
        value: { entries: [trashEntry("t1", { title: "回收项" })], totalBytes: 1024 },
      }),
      "trash/empty": () => ({ ok: false, error: { message: "磁盘忙" } }),
    },
  });
  t.after(() => page.unmount());
  await switchToTrash(page);

  assert.equal(page.click("清空回收站"), true);
  let confirm = findConfirmNode(page);
  assert.equal(page.change(page.findInput({ ariaLabel: "清空回收站确认词" }, { root: confirm }), "清空"), true);
  confirm = findConfirmNode(page);
  assert.equal(page.click(page.findButton("永久删除全部", { root: confirm })), true);
  await page.flush();

  confirm = findConfirmNode(page);
  assert.ok(confirm, "清空失败后确认条必须保持打开");
  const errorRow = findErrorRow(page, confirm);
  assert.ok(errorRow);
  assert.equal(page.nodeText(errorRow), "清空回收站失败：磁盘忙");
  assertNoToast(page, "清空回收站失败");
  assert.deepEqual(page.requestsOf("trash/empty")[0].body, { confirm: true });
});

test("批量清理孤儿失败：确认面板保留并渲染「清理孤儿记录失败：…」，不弹 toast", async (t) => {
  const page = mountPage({
    client,
    handlers: {
      list: () => ({
        ok: true,
        value: { items: [archiveItem("s1", { title: "会话一" })], total: 1 },
      }),
      "orphans/remove": () => ({ ok: false, error: { message: "no-registry" } }),
    },
  });
  t.after(() => page.unmount());
  await page.flush();

  assert.equal(page.click("清理孤儿记录"), true);
  let confirm = findConfirmNode(page);
  assert.equal(page.click(page.findButton("确认清理", { root: confirm })), true);
  await page.flush();

  confirm = findConfirmNode(page);
  assert.ok(confirm, "整体失败时确认面板必须保留就地说明");
  const errorRow = findErrorRow(page, confirm);
  assert.ok(errorRow);
  assert.equal(page.nodeText(errorRow), "清理孤儿记录失败：no-registry。本次没有改动归档集合。");
  assertNoToast(page, "批量清理孤儿失败");
});

test("单条清理记录失败：确认条保留并渲染同一错误文案，不弹 toast", async (t) => {
  const page = mountPage({
    client,
    handlers: {
      list: () => ({
        ok: true,
        value: { items: [archiveItem("s1", { title: "孤儿会话", hasLog: false, bytes: 0 })], total: 1 },
      }),
      "orphans/remove": () => ({ ok: false, error: { message: "no-registry" } }),
    },
  });
  t.after(() => page.unmount());
  await page.flush();

  const row = findRow(page, "孤儿会话");
  assert.equal(page.click(page.findButton("清理记录", { root: row })), true);
  let confirm = findConfirmNode(page);
  assert.equal(page.click(page.findButton("确认清理", { root: confirm })), true);
  await page.flush();

  confirm = findConfirmNode(page);
  assert.ok(confirm, "单条清理失败后确认条必须保留");
  const errorRow = findErrorRow(page, confirm);
  assert.ok(errorRow);
  assert.equal(page.nodeText(errorRow), "清理孤儿记录失败：no-registry。本次没有改动归档集合。");
  assertNoToast(page, "单条清理失败");
  assert.deepEqual(page.requestsOf("orphans/remove")[0].body, { sessionId: "s1", confirm: true });
});

test("批量软删失败（整体拒绝）：面板保留并渲染「全部移入回收站失败：…」，不弹 toast", async (t) => {
  const page = mountPage({
    client,
    handlers: {
      list: () => ({
        ok: true,
        value: { items: [archiveItem("a", { title: "甲" }), archiveItem("b", { title: "乙" })], total: 2 },
      }),
      "trash/all": () => ({ ok: false, error: { message: "网络错误" } }),
    },
  });
  t.after(() => page.unmount());
  await page.flush();

  assert.equal(page.click("全部移入回收站"), true);
  let confirm = findConfirmNode(page);
  assert.equal(page.change(page.findInput({ ariaLabel: "全部移入回收站确认词" }, { root: confirm }), "全部移入"), true);
  confirm = findConfirmNode(page);
  assert.equal(page.click(page.findButton("确认全部移入", { root: confirm })), true);
  await page.flush();

  confirm = findConfirmNode(page);
  assert.ok(confirm, "整体失败时面板必须保留就地说明");
  const errorRow = findErrorRow(page, confirm);
  assert.ok(errorRow);
  assert.equal(page.nodeText(errorRow), "全部移入回收站失败：网络错误。本次没有移动任何会话。");
  assertNoToast(page, "批量软删失败");
  assert.deepEqual(page.requestsOf("trash/all")[0].body, { confirm: true, stopActivity: false });
});

// ================= 第 6 项：搜索命中截断计数 =================

test("计数文案与筛选结果按钮 title 都使用后端给的全量总数", async (t) => {
  const page = mountPage({
    client,
    handlers: {
      list: (body) => ({
        ok: true,
        value: body.query === "foo"
          ? { items: [archiveItem("a", { title: "甲" })], total: 5 }
          : { items: [archiveItem("a", { title: "甲" }), archiveItem("b", { title: "乙" })], total: 5 },
      }),
    },
  });
  t.after(() => page.unmount());
  await page.flush();

  let text = page.text();
  assert.match(text, /共 5 条 · 已列出 2 条（用搜索缩小范围）/, "未搜索时截断必须同时报总数与已列出条数");
  assert.equal(text.includes("共 2 条"), false, "不能只报可见条数");

  assert.equal(page.change(page.findInput({ ariaLabel: "搜索归档会话" }), "foo"), true);
  page.advanceTimers(150);
  await page.flush();
  assert.deepEqual(page.requestsOf("list").at(-1).body, { query: "foo", limit: 200 });
  text = page.text();
  assert.match(text, /匹配 5 条 · 已列出 1 条（用更精确的关键词缩小范围）/);
  assert.equal(text.includes("匹配 1 条"), false);

  const scopeBtn = page.findButton("移走筛选结果");
  assert.ok(scopeBtn, "搜索生效后按钮应变成「移走筛选结果」");
  assert.equal(scopeBtn.props.title, "把当前搜索结果（5 条）全部移入回收站",
    "筛选结果按钮 title 必须报后端全量命中数");
});

// ================= 第 7 项：写操作在途禁止切 tab =================

test("写操作在途禁止切 tab：按钮 disabled + 键盘早退；结束/取消后恢复", async (t) => {
  const restore = deferred();
  const page = mountPage({
    client,
    handlers: {
      list: () => ({
        ok: true,
        value: { items: [archiveItem("s1", { title: "甲会话" })], total: 1 },
      }),
      restore: () => restore.promise,
    },
  });
  t.after(() => page.unmount());
  await page.flush();

  const tabs = () => page.findAllByRole("tab");
  assert.equal(tabs().length, 2);
  for (const tab of tabs()) {
    assert.equal(Object.prototype.hasOwnProperty.call(tab.props, "disabled"), true);
    assert.equal(tab.props.disabled, false);
  }

  // 先输入搜索词，让清空按钮出现
  const searchInput = page.findInput({ ariaLabel: "搜索归档会话" });
  assert.equal(page.change(searchInput, "abc"), true);
  const clearBtn = page.findByAriaLabel("清空搜索");
  assert.ok(clearBtn);
  assert.equal(clearBtn.props.disabled, false);

  // 确认条打开：搜索框与清空按钮禁用
  assert.equal(page.click(page.findButton("恢复")), true);
  assert.equal(page.findInput({ ariaLabel: "搜索归档会话" }).props.disabled, true);
  assert.equal(page.findByAriaLabel("清空搜索").props.disabled, true);
  assert.equal(page.change(page.findInput({ ariaLabel: "搜索归档会话" }), "xyz"), false);
  assert.equal(page.findInput({ ariaLabel: "搜索归档会话" }).props.value, "abc");
  assert.equal(page.click(page.findByAriaLabel("清空搜索")), false);

  // 开始写操作（在途）：tab / 搜索 / 行按钮 / 确认按钮全部禁用
  assert.equal(page.click(page.findButton("确认恢复")), true);
  let confirm = findConfirmNode(page);
  assert.ok(confirm);
  const busyBtn = page.findButton("恢复中…", { root: confirm });
  assert.ok(busyBtn);
  assert.equal(busyBtn.props.disabled, true);
  assert.equal(page.findButton("取消", { root: confirm }).props.disabled, true);
  assert.deepEqual(tabs().map((tab) => tab.props.disabled), [true, true]);
  assert.equal(page.findInput({ ariaLabel: "搜索归档会话" }).props.disabled, true);
  assert.equal(page.findByAriaLabel("清空搜索").props.disabled, true);
  assert.equal(page.findByAriaLabel("恢复「甲会话」").props.disabled, true);
  assert.equal(page.findByAriaLabel("移入回收站「甲会话」").props.disabled, true);

  // 点 tab（被浏览器禁用，不触发）：仍停在归档
  const trashTab = page.findByRole("tab", { name: "回收站" });
  assert.equal(page.click(trashTab), false, "禁用的 tab 点击不得生效");
  assert.equal(page.findByRole("tab", { name: "归档" }).props["aria-selected"], "true");
  // 键盘方向键早退：不切 tab、不拉 trash/list
  assert.equal(page.keyDown(page.findByRole("tablist"), "ArrowRight"), true);
  assert.equal(page.findByRole("tab", { name: "归档" }).props["aria-selected"], "true");
  assert.equal(page.requestsOf("trash/list").length, 0, "在途时键盘切 tab 必须早退");

  // 操作失败结束：busy 解除，确认条仍在（搜索仍因确认条打开而禁用）
  restore.resolve({ ok: false, error: { message: "恢复失败" } });
  await page.flush();
  confirm = findConfirmNode(page);
  assert.ok(confirm);
  assert.deepEqual(tabs().map((tab) => tab.props.disabled), [false, false]);
  assert.equal(page.findInput({ ariaLabel: "搜索归档会话" }).props.disabled, true);
  assert.equal(page.findByAriaLabel("清空搜索").props.disabled, true);

  // 取消确认：搜索恢复可用；键盘方向键可以切 tab
  assert.equal(page.click(page.findButton("取消", { root: confirm })), true);
  assert.equal(findConfirmNode(page), null);
  assert.equal(page.findInput({ ariaLabel: "搜索归档会话" }).props.disabled, false);
  assert.equal(page.findByAriaLabel("清空搜索").props.disabled, false);
  assert.equal(page.keyDown(page.findByRole("tablist"), "ArrowRight"), true);
  assert.equal(page.findByRole("tab", { name: "回收站" }).props["aria-selected"], "true");
  await page.flush();
  assert.equal(page.requestsOf("trash/list").length, 1, "解锁后键盘切 tab 必须生效并加载回收站");
});

// ================= 第 8 项：批量清理孤儿面板文案 =================

test("批量清理孤儿确认面板：列表未加载不报可见 0 条，加载后显示可见参考数", async (t) => {
  const pendingList = deferred();
  const page = mountPage({
    client,
    handlers: {
      list: () => pendingList.promise,
      "orphans/remove": () => ({ ok: true, value: { removed: [], skipped: [], failed: [] } }),
    },
  });
  t.after(() => page.unmount());

  // 列表还没有响应：archiveItems === null
  assert.equal(page.click("清理孤儿记录"), true);
  let confirm = findConfirmNode(page);
  assert.ok(confirm);
  let text = page.nodeText(confirm);
  assert.match(text, /列表尚未加载，最终目标由后端全量重算（不受当前搜索范围影响）；/);
  assert.equal(text.includes("当前列表可见"), false, "列表未加载时不得写「当前列表可见 0 条」");
  assert.match(text, /有日志的会话不会被改动。/);
  assert.match(text, /已移入回收站的归档会话不在本列表显示，请到回收站还原或永久删除。/);
  assert.match(text, /只摘索引：不搬文件、不写回收站、也没有还原入口/);

  // 列表响应回来：面板就地换成已加载参考数
  pendingList.resolve({
    ok: true,
    value: {
      items: [
        archiveItem("a", { title: "缺日志一", hasLog: false, bytes: 0 }),
        archiveItem("b", { title: "正常" }),
        archiveItem("c", { title: "缺日志二", hasLog: false, bytes: 0 }),
      ],
      total: 3,
    },
  });
  await page.flush();
  confirm = findConfirmNode(page);
  assert.ok(confirm, "列表加载完成后确认面板保持打开");
  text = page.nodeText(confirm);
  assert.match(text,
    /当前列表可见 2 条日志缺失记录；最终目标由后端全量重算，可能更多，不受当前搜索范围影响；有日志的会话不会被改动。已移入回收站的归档会话不在本列表显示，请到回收站还原或永久删除。/);
  assert.equal(text.includes("列表尚未加载"), false);

  // 批量确认仍只发 all:true
  assert.equal(page.click(page.findButton("确认清理", { root: confirm })), true);
  await page.flush();
  assert.equal(page.requestsOf("orphans/remove").length, 1);
  assert.deepEqual(page.requestsOf("orphans/remove")[0].body, { all: true, confirm: true });
  assert.equal(findConfirmNode(page), null);
});

// ================= 第 9 项：行操作按钮 aria-label =================

test("行操作按钮的 aria-label 带条目名，视觉文字不变", async (t) => {
  const page = mountPage({
    client,
    handlers: {
      list: () => ({
        ok: true,
        value: {
          items: [
            archiveItem("s-normal", { title: "正常会话" }),
            archiveItem("s-orphan", { title: "缺失会话", hasLog: false, bytes: 0 }),
          ],
          total: 2,
        },
      }),
      "trash/list": () => ({
        ok: true,
        value: {
          entries: [
            trashEntry("t-normal", { title: "回收项甲" }),
            trashEntry("t-corrupt", { title: "回收项乙", corrupt: true }),
          ],
          totalBytes: 2048,
        },
      }),
    },
  });
  t.after(() => page.unmount());
  await page.flush();

  const archiveExpectations = [
    ["恢复「正常会话」", "恢复"],
    ["移入回收站「正常会话」", "移入回收站"],
    ["恢复「缺失会话」", "恢复"],
    ["清理记录「缺失会话」", "清理记录"],
  ];
  for (const [ariaLabel, visual] of archiveExpectations) {
    const node = page.findByAriaLabel(ariaLabel);
    assert.ok(node, `归档行必须有 aria-label=${ariaLabel} 的按钮`);
    assert.equal(page.nodeText(node), visual, `「${ariaLabel}」的视觉文字必须保持「${visual}」`);
  }

  await switchToTrash(page);
  const trashExpectations = [
    ["还原「回收项甲」", "还原"],
    ["永久删除「回收项甲」", "永久删除"],
    ["还原「回收项乙」", "还原"],
    ["永久删除「回收项乙」", "永久删除"],
  ];
  for (const [ariaLabel, visual] of trashExpectations) {
    const node = page.findByAriaLabel(ariaLabel);
    assert.ok(node, `回收站行必须有 aria-label=${ariaLabel} 的按钮`);
    assert.equal(page.nodeText(node), visual, `「${ariaLabel}」的视觉文字必须保持「${visual}」`);
  }
});

// ================= 第 11 项：最近扫描提示 =================

test("归档工具栏渲染最近扫描提示：首屏兜底文案，拿到 scannedAt 后显示最近扫描时间", async (t) => {
  const pending = deferred();
  const scannedAt = 1_700_000_000_000;
  const page = mountPage({
    client,
    handlers: {
      list: () => pending.promise,
    },
  });
  t.after(() => page.unmount());

  let hint = findHint(page, "数据来自本机会话目录");
  assert.ok(hint, "首屏（尚未拿到 scannedAt）必须把 scannedHint 渲染成 .dam-hint");
  assert.equal(hint.props.title,
    "列表来自本机会话目录；面板打开期间会在后台自动刷新（宿主归档变化即时刷新，另有 5 秒兜底轮询）");

  pending.resolve({ ok: true, value: { items: [], total: 0, scannedAt } });
  await page.flush();
  hint = findHint(page, "最近扫描 " + pure.formatDateTime(scannedAt));
  assert.ok(hint, "拿到 scannedAt 后必须渲染「最近扫描 …」");
  assert.equal(findHint(page, "数据来自本机会话目录"), null);
  assert.match(String(hint.props.title), /本机会话目录/);
  assert.match(String(hint.props.title), /自动刷新/);
  assert.match(String(hint.props.title), /另有 5 秒兜底轮询/);
});

// ================= 第 13 项：trash/restore 半成功 =================

test("trash/restore 半成功：关面板 + 刷新 + 如实错误 toast，不假装成功也不报还原失败", async (t) => {
  const page = mountPage({
    client,
    handlers: {
      "trash/list": () => ({
        ok: true,
        value: { entries: [trashEntry("t1", { title: "半成功会话" })], totalBytes: 1024 },
      }),
      "trash/restore": () => ({
        ok: true,
        value: {
          sessionId: "s-t1",
          archivedSessionIds: [],
          wasArchived: true,
          archiveError: { code: "no-registry", message: "workspaceRegistry 不可用" },
        },
      }),
    },
  });
  t.after(() => page.unmount());
  await switchToTrash(page);
  const before = {
    list: page.requestsOf("list").length,
    stats: page.requestsOf("stats").length,
    trash: page.requestsOf("trash/list").length,
  };

  assert.equal(page.click(page.findByAriaLabel("还原「半成功会话」")), true);
  const confirm = findConfirmNode(page);
  assert.equal(page.click(page.findButton("确认还原", { root: confirm })), true);
  await page.flush();

  assert.deepEqual(page.requestsOf("trash/restore")[0].body, { trashedId: "t1" });
  assert.equal(findConfirmNode(page), null, "半成功也必须关闭确认面板");
  const toast = findToast(page);
  assert.ok(toast);
  assert.match(classList(toast).join(" "), /dam-toastErr/);
  assert.equal(page.nodeText(toast),
    "已从回收站还原「半成功会话」，但没能恢复归档状态（workspaceRegistry 不可用）。" +
    "会话文件已回到原位置，可在 DSH 侧栏重新归档");
  assert.equal(page.text().includes("会话回到归档状态（可在归档页恢复）"), false);
  assert.ok(page.requestsOf("list").length > before.list, "半成功后必须刷新归档列表");
  assert.ok(page.requestsOf("stats").length > before.stats, "半成功后必须刷新统计");
  assert.ok(page.requestsOf("trash/list").length > before.trash, "半成功后必须刷新回收站列表");
});

test("trash/restore 成功且 wasArchived=false：toast 说「已回到原位置」而不是「回到归档状态」", async (t) => {
  const page = mountPage({
    client,
    handlers: {
      "trash/list": () => ({
        ok: true,
        value: { entries: [trashEntry("t2", { title: "原位会话" })], totalBytes: 1024 },
      }),
      "trash/restore": () => ({
        ok: true,
        value: { sessionId: "s-t2", archivedSessionIds: [], wasArchived: false, archiveError: null },
      }),
    },
  });
  t.after(() => page.unmount());
  await switchToTrash(page);
  const listBefore = page.requestsOf("list").length;

  assert.equal(page.click(page.findByAriaLabel("还原「原位会话」")), true);
  const confirm = findConfirmNode(page);
  assert.equal(page.click(page.findButton("确认还原", { root: confirm })), true);
  await page.flush();

  assert.equal(findConfirmNode(page), null);
  const toast = findToast(page);
  assert.ok(toast);
  assert.match(classList(toast).join(" "), /dam-toastOk/);
  assert.equal(toast.props.role, "status");
  assert.equal(page.nodeText(toast), "已从回收站还原「原位会话」，会话已回到原位置");
  assert.equal(page.text().includes("回到归档状态"), false);
  assert.ok(page.requestsOf("list").length > listBefore);
});

// ================= 补充覆盖：确认条/在途时锁搜索框与清空按钮 =================

test("确认条打开时锁定搜索框与清空按钮，取消后恢复并可清空搜索", async (t) => {
  const page = mountPage({
    client,
    handlers: {
      list: () => ({
        ok: true,
        value: { items: [archiveItem("s1", { title: "会话一" })], total: 1 },
      }),
    },
  });
  t.after(() => page.unmount());
  await page.flush();

  const search = page.findInput({ ariaLabel: "搜索归档会话" });
  assert.ok(search);
  assert.equal(search.props.disabled, false);
  assert.equal(page.findByAriaLabel("清空搜索"), null, "搜索框为空时不渲染清空按钮");

  assert.equal(page.change(search, "abc"), true);
  const clearBtn = page.findByAriaLabel("清空搜索");
  assert.ok(clearBtn);
  assert.equal(page.nodeText(clearBtn), "×");
  assert.equal(clearBtn.props.disabled, false);

  // 打开确认条：搜索框与清空按钮都禁用，改不了也清不掉
  assert.equal(page.click(page.findButton("恢复")), true);
  assert.ok(findConfirmNode(page));
  assert.equal(page.findInput({ ariaLabel: "搜索归档会话" }).props.disabled, true);
  assert.equal(page.findByAriaLabel("清空搜索").props.disabled, true);
  assert.equal(page.change(page.findInput({ ariaLabel: "搜索归档会话" }), "xyz"), false);
  assert.equal(page.click(page.findByAriaLabel("清空搜索")), false);
  assert.equal(page.findInput({ ariaLabel: "搜索归档会话" }).props.value, "abc");

  // 取消确认：恢复可用，清空按钮立刻清空搜索
  assert.equal(page.click(page.findButton("取消", { root: findConfirmNode(page) })), true);
  assert.equal(page.findInput({ ariaLabel: "搜索归档会话" }).props.disabled, false);
  assert.equal(page.findByAriaLabel("清空搜索").props.disabled, false);
  assert.equal(page.click(page.findByAriaLabel("清空搜索")), true);
  assert.equal(page.findInput({ ariaLabel: "搜索归档会话" }).props.value, "");
  assert.equal(page.findByAriaLabel("清空搜索"), null);
});

// ================= CSS 与注释（运行时不可见，保留精准源码断言） =================

test("CSS：窄宽度元信息 rowMeta 可换行、badge 可省略号截断", () => {
  const rowMeta = sliceBetween(source, '".dam-rowMeta{', '".dam-cwd{');
  assert.match(rowMeta, /flex-wrap:wrap/);
  const badge = sliceBetween(source, '".dam-badge{', '".dam-badgeWarn{');
  assert.match(badge, /max-width:100%/);
  assert.match(badge, /overflow:hidden/);
  assert.match(badge, /text-overflow:ellipsis/);
});

test("CSS：禁用的 tab 与搜索清空按钮有灰显样式，且禁用时不触发 hover", () => {
  assert.match(source, /\.dam-tab:disabled\{opacity:\.45;cursor:default\}/);
  assert.match(source, /\.dam-searchClear:disabled\{opacity:\.45;cursor:default\}/);
  assert.match(source, /\.dam-searchClear:hover:not\(:disabled\)\{/);
});

test("注释漂移：不再提 250ms，trash/all 注释符合 registry 零依赖现状", () => {
  assert.equal(source.includes("250ms"), false, "client.js 不应再出现过时的 250ms 注释");
  assert.match(source, /SEARCH_DEBOUNCE_MS（150ms）/, "防抖注释应引用 SEARCH_DEBOUNCE_MS 常量");
  const block = sliceBetween(source, "const trashAllArchived", "// ---- tab 键盘导航");
  assert.equal(block.includes("no-registry"), false,
    "批量软删对 registry 零依赖，trash/all 的失败注释不应再提 no-registry");
  assert.match(block, /对 registry 零依赖/, "应写明批量软删对 registry 零依赖的现状");
});
