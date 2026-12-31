// 回收站搜索 / 详情预览 / aria 关联的行为测试。
//
// 覆盖：
//   · 回收站搜索纯前端过滤（标题/目录/会话 ID/trashedId）、计数文案、空态、清空按全量；
//   · 搜索在确认条打开时锁定；
//   · 回收站行展开（role/aria/键盘）、detail 以 { trashedId } 请求、与归档共用详情面板；
//   · 详情复合 key（session:<id> / trash:<id>）缓存隔离；收起/切 tab 作废在途；
//   · 三态详情容器 id 与行 aria-controls、tabpanel aria-labelledby 的对应关系。
import assert from "node:assert/strict";
import { test } from "node:test";
import { loadClient, mountPage } from "./client-loader.js";

const client = await loadClient({ render: true });
const pure = client.__pure;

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

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function classList(node) {
  return String(node?.props?.className ?? "").split(/\s+/).filter(Boolean);
}

function findRow(page, text) {
  return page.find((node) => node.props?.role === "listitem" && page.nodeText(node).includes(text)) ?? null;
}

function findHint(page, text) {
  return page.find((node) => classList(node).includes("dam-hint") && page.nodeText(node) === text) ?? null;
}

function findConfirmNode(page) {
  return page.find((node) => {
    const cls = classList(node);
    return cls.includes("dam-confirm") || cls.includes("dam-confirmPanel");
  }) ?? null;
}

function trashRowMain(page, trashedId) {
  return page.find((node) => node.props?.role === "button"
    && node.props["aria-controls"] === "dam-trash-detail-" + trashedId) ?? null;
}

function detailPanel(page, detailId) {
  return page.find((node) => node.props?.id === detailId && classList(node).includes("dam-detail")) ?? null;
}

async function switchToTrash(page) {
  const tab = page.findByRole("tab", { name: "回收站" });
  assert.ok(tab, "找不到回收站 tab");
  assert.equal(page.click(tab), true);
  await page.flush();
}

async function expandTrashRow(page, trashedId) {
  const main = trashRowMain(page, trashedId);
  assert.ok(main, "必须能找到回收站行展开区：" + trashedId);
  assert.equal(page.click(main), true);
  await page.flush();
}

// ================= 纯函数 =================

test("filterTrashEntries：按标题/目录/会话 ID/trashedId 小写子串匹配，trim 空不过滤", () => {
  const entries = [
    trashEntry("t-alpha", { title: "数据库迁移", cwd: "D:\\proj\\Alpha", sessionId: "sess-one" }),
    trashEntry("t-beta", { title: "前端构建脚本", cwd: "D:\\proj\\beta", sessionId: "sess-Two" }),
    trashEntry("t-gamma", { title: "杂项", cwd: "E:\\other", sessionId: "sess-three" }),
  ];
  assert.equal(pure.filterTrashEntries(entries, "").length, 3);
  assert.equal(pure.filterTrashEntries(entries, "   ").length, 3);
  assert.deepEqual(pure.filterTrashEntries(null, "x"), []);
  assert.deepEqual(pure.filterTrashEntries(undefined, "x"), []);
  assert.deepEqual(pure.filterTrashEntries(entries, "数据库").map((e) => e.trashedId), ["t-alpha"]);
  // 目录大小写不敏感
  assert.deepEqual(pure.filterTrashEntries(entries, "ALPHA").map((e) => e.trashedId), ["t-alpha"]);
  // 会话 ID / trashedId
  assert.deepEqual(pure.filterTrashEntries(entries, "SESS-TWO").map((e) => e.trashedId), ["t-beta"]);
  assert.deepEqual(pure.filterTrashEntries(entries, "T-GAMMA").map((e) => e.trashedId), ["t-gamma"]);
  assert.deepEqual(pure.filterTrashEntries(entries, "不存在的词"), []);
  // 无标题条目按 titleOf 回落 id 也能搜到
  const untitled = [trashEntry("t-untitled", { title: "t-untitled", hasTitle: false, cwd: "", sessionId: "" })];
  assert.equal(pure.filterTrashEntries(untitled, "t-untitled").length, 1);
});

test("trashCountLabel：无搜索词「共 N 条 · 占用 X」，有搜索词报命中/全量/占用", () => {
  assert.equal(pure.trashCountLabel(3, 3, "3.0 KB", ""), "共 3 条 · 占用 3.0 KB");
  assert.equal(pure.trashCountLabel(3, 3, "3.0 KB", "   "), "共 3 条 · 占用 3.0 KB");
  assert.equal(pure.trashCountLabel(1, 3, "3.0 KB", "alpha"), "匹配 1 条 · 共 3 条 · 占用 3.0 KB");
  assert.equal(pure.trashCountLabel(0, 3, "3.0 KB", " zzz "), "匹配 0 条 · 共 3 条 · 占用 3.0 KB");
});

test("详情复合 key 与请求体映射：归档 session:<id>、回收站 trash:<id> 互斥", () => {
  assert.equal(pure.archiveDetailKey("same"), "session:same");
  assert.equal(pure.trashDetailKey("same"), "trash:same");
  assert.notEqual(pure.archiveDetailKey("same"), pure.trashDetailKey("same"));
  assert.deepEqual(pure.detailRequestForKey("session:same"), { sessionId: "same" });
  assert.deepEqual(pure.detailRequestForKey("trash:same"), { trashedId: "same" });
  assert.deepEqual(pure.detailRequestForKey("trash:x:y"), { trashedId: "x:y" });
});

// ================= 回收站搜索 =================

test("回收站搜索：输入关键词即时过滤（标题/目录/会话 ID/trashedId），计数文案更新，清除恢复", async (t) => {
  const page = mountPage({
    client,
    handlers: {
      stats: () => ({ ok: true, value: { archived: 0, trashed: 3, trashBytes: 3072, totalSessions: 3 } }),
      "trash/list": () => ({
        ok: true,
        value: {
          entries: [
            trashEntry("t-alpha", { title: "数据库迁移", cwd: "D:\\proj\\Alpha", sessionId: "sess-one" }),
            trashEntry("t-beta", { title: "前端构建脚本", cwd: "D:\\proj\\beta", sessionId: "sess-Two" }),
            trashEntry("t-gamma", { title: "杂项", cwd: "E:\\other", sessionId: "sess-three" }),
          ],
          totalBytes: 3072,
        },
      }),
    },
  });
  t.after(() => page.unmount());
  await switchToTrash(page);

  const input = () => page.findInput({ ariaLabel: "搜索回收站会话" });
  assert.ok(input(), "回收站工具栏必须有搜索框");
  assert.equal(input().props.placeholder, "搜索标题、目录或会话 ID…");
  assert.equal(input().props.type, "text", "用 text 而不是 search，避免原生清除按钮与自绘 × 并排");
  assert.ok(classList(input()).includes("dam-searchInp"));
  assert.ok(findHint(page, "共 3 条 · 占用 3.0 KB"));
  assert.ok(findRow(page, "数据库迁移") && findRow(page, "前端构建脚本") && findRow(page, "杂项"));
  const trashRequestsBefore = page.requestsOf("trash/list").length;

  // 标题过滤
  assert.equal(page.change(input(), "数据库"), true);
  assert.ok(findRow(page, "数据库迁移"));
  assert.equal(findRow(page, "前端构建脚本"), null);
  assert.equal(findRow(page, "杂项"), null);
  assert.ok(findHint(page, "匹配 1 条 · 共 3 条 · 占用 3.0 KB"));

  // 目录（大小写不敏感）
  assert.equal(page.change(input(), "BETA"), true);
  assert.ok(findRow(page, "前端构建脚本"));
  assert.equal(findRow(page, "数据库迁移"), null);
  assert.ok(findHint(page, "匹配 1 条 · 共 3 条 · 占用 3.0 KB"));

  // 会话 ID
  assert.equal(page.change(input(), "SESS-THREE"), true);
  assert.ok(findRow(page, "杂项"));
  assert.equal(findRow(page, "数据库迁移"), null);

  // trashedId
  assert.equal(page.change(input(), "T-ALPHA"), true);
  assert.ok(findRow(page, "数据库迁移"));
  assert.equal(findRow(page, "杂项"), null);

  // 空白查询 = 不过滤
  assert.equal(page.change(input(), "   "), true);
  assert.ok(findRow(page, "数据库迁移") && findRow(page, "前端构建脚本") && findRow(page, "杂项"));
  assert.ok(findHint(page, "共 3 条 · 占用 3.0 KB"));

  // 输入后出现自绘清除按钮；点击恢复全量
  assert.equal(page.change(input(), "beta"), true);
  const clear = page.findByAriaLabel("清空搜索");
  assert.ok(clear, "有搜索词时必须出现自绘清除按钮");
  assert.equal(clear.props.title, "清空搜索");
  assert.ok(classList(clear).includes("dam-searchClear"));
  assert.equal(page.nodeText(clear), "×");
  assert.equal(page.click(clear), true);
  assert.equal(input().props.value, "");
  assert.ok(findRow(page, "数据库迁移") && findRow(page, "前端构建脚本") && findRow(page, "杂项"));
  assert.ok(findHint(page, "共 3 条 · 占用 3.0 KB"));
  assert.equal(page.findByAriaLabel("清空搜索"), null, "无搜索词时不渲染清除按钮");
  assert.equal(page.requestsOf("trash/list").length, trashRequestsBefore, "搜索是纯前端过滤，不应重新请求 trash/list");
});

test("回收站搜索无匹配：空态文案；清空回收站仍按全量可用，确认文案说明全部 N 条不受搜索影响", async (t) => {
  const page = mountPage({
    client,
    handlers: {
      stats: () => ({ ok: true, value: { archived: 0, trashed: 3, trashBytes: 3072, totalSessions: 3 } }),
      "trash/list": () => ({
        ok: true,
        value: {
          entries: [
            trashEntry("t-alpha", { title: "数据库迁移", cwd: "D:\\proj\\Alpha", sessionId: "sess-one" }),
            trashEntry("t-beta", { title: "前端构建脚本", cwd: "D:\\proj\\beta", sessionId: "sess-Two" }),
            trashEntry("t-gamma", { title: "杂项", cwd: "E:\\other", sessionId: "sess-three" }),
          ],
          totalBytes: 3072,
        },
      }),
    },
  });
  t.after(() => page.unmount());
  await switchToTrash(page);
  const input = () => page.findInput({ ariaLabel: "搜索回收站会话" });

  assert.equal(page.change(input(), "绝不匹配zzz"), true);
  assert.equal(findRow(page, "数据库迁移"), null);
  assert.equal(page.findAllByRole("list").length, 0, "无匹配时不渲染列表容器");
  assert.ok(findHint(page, "匹配 0 条 · 共 3 条 · 占用 3.0 KB"));
  const text = page.text();
  assert.match(text, /没有匹配的回收站条目/);
  assert.match(text, /换个关键词试试：搜索覆盖标题、目录与会话 ID。/);
  assert.equal(text.includes("回收站是空的"), false, "有全量条目但无匹配时不得误报回收站为空");

  // 清空回收站按钮仍按全量可用；点开确认文案按全量 N 条且不受搜索影响
  const emptyBtn = page.findButton("清空回收站");
  assert.equal(emptyBtn.props.disabled, false, "有搜索无匹配时清空回收站仍应可用");
  assert.equal(page.click(emptyBtn), true);
  let confirm = findConfirmNode(page);
  assert.ok(confirm);
  let confirmText = page.nodeText(confirm);
  assert.match(confirmText, /全部 3 个会话/, "确认文案必须按全量 3 条播报");
  assert.match(confirmText, /全部 3 个会话（占用 3\.0 KB，不受当前搜索影响）/, "确认文案不重复报数且说明不受搜索影响");
  assert.equal(confirmText.includes("全部 0 个会话") || confirmText.includes("全部 1 个会话"), false);
  assert.equal(confirmText.includes("共 3 条"), false, "清空确认文案不应再重复报一遍条数");
  // 取消确认后搜索仍在且已恢复可编辑
  assert.equal(page.click(page.findButton("取消", { root: confirm })), true);
  assert.equal(findConfirmNode(page), null);
  assert.equal(input().props.value, "绝不匹配zzz");

  // 搜索命中 1 条时，清空确认文案仍按全量 3 条
  assert.equal(page.change(input(), "alpha"), true);
  assert.ok(findRow(page, "数据库迁移"));
  assert.equal(page.click(page.findButton("清空回收站")), true);
  confirm = findConfirmNode(page);
  assert.ok(confirm);
  confirmText = page.nodeText(confirm);
  assert.match(confirmText, /全部 3 个会话（占用 3\.0 KB，不受当前搜索影响）/);
  assert.equal(confirmText.includes("全部 1 个会话"), false, "清空范围不能被搜索过滤缩小");
});

test("回收站搜索锁定：确认条打开时搜索框与清除按钮禁用，取消后恢复可用", async (t) => {
  const page = mountPage({
    client,
    handlers: {
      stats: () => ({ ok: true, value: { archived: 0, trashed: 2, trashBytes: 2048, totalSessions: 2 } }),
      "trash/list": () => ({
        ok: true,
        value: {
          entries: [
            trashEntry("t1", { title: "甲条目", cwd: "D:\\proj\\a" }),
            trashEntry("t2", { title: "乙条目", cwd: "D:\\proj\\b" }),
          ],
          totalBytes: 2048,
        },
      }),
      "trash/restore": () => ({ ok: true, value: { wasArchived: true } }),
    },
  });
  t.after(() => page.unmount());
  await switchToTrash(page);
  const input = () => page.findInput({ ariaLabel: "搜索回收站会话" });
  assert.equal(page.change(input(), "甲"), true);
  assert.equal(input().props.disabled, false);
  let clear = page.findByAriaLabel("清空搜索");
  assert.ok(clear);
  assert.equal(clear.props.disabled, false);
  assert.ok(findRow(page, "甲条目"));
  assert.equal(findRow(page, "乙条目"), null);

  // 打开行内确认：搜索框与清除按钮同时锁定
  assert.equal(page.click(page.findByAriaLabel("还原「甲条目」")), true);
  const confirm = findConfirmNode(page);
  assert.ok(confirm);
  assert.equal(input().props.disabled, true, "确认条打开时搜索框必须禁用");
  clear = page.findByAriaLabel("清空搜索");
  assert.ok(clear, "锁定期间清除按钮仍渲染（保持输入框布局）");
  assert.equal(clear.props.disabled, true, "确认条打开时清除按钮必须禁用");
  // 尝试修改被锁定的输入框不会生效
  assert.equal(page.change(input(), "乙"), false, "禁用的搜索框不响应修改");
  assert.equal(input().props.value, "甲");

  // 取消后恢复可用，清除恢复全量
  assert.equal(page.click(page.findButton("取消", { root: confirm })), true);
  assert.equal(input().props.disabled, false);
  clear = page.findByAriaLabel("清空搜索");
  assert.ok(clear);
  assert.equal(clear.props.disabled, false);
  assert.equal(page.click(clear), true);
  assert.equal(input().props.value, "");
  assert.ok(findRow(page, "甲条目") && findRow(page, "乙条目"));
});

// ================= 回收站详情预览 =================

test("回收站行可展开：aria/role/tabIndex 与归档行一致，点击以 {trashedId} 请求 detail 并渲染正文与事件数", async (t) => {
  const detailCalls = [];
  const page = mountPage({
    client,
    handlers: {
      stats: () => ({ ok: true, value: { archived: 0, trashed: 1, trashBytes: 1024, totalSessions: 1 } }),
      "trash/list": () => ({
        ok: true,
        value: { entries: [trashEntry("t1", { title: "回收项一", sessionId: "sess-t1" })], totalBytes: 1024 },
      }),
      detail: (body) => {
        detailCalls.push(body);
        return { ok: true, value: { firstUserMessage: "回收站里的首条消息", eventCount: 5, eventCountExact: true } };
      },
    },
  });
  t.after(() => page.unmount());
  await switchToTrash(page);

  let main = trashRowMain(page, "t1");
  assert.ok(main, "回收站行必须有可展开的 rowMain（role=button + aria-controls dam-trash-detail-t1）");
  assert.equal(main.props.role, "button");
  assert.equal(main.props.tabIndex, 0);
  assert.equal(main.props["aria-expanded"], "false");
  assert.equal(main.props["aria-controls"], "dam-trash-detail-t1");
  assert.equal(main.props.title, "展开详情（首条用户消息）");
  assert.notEqual(main.props.style?.cursor, "default", "回收站行不能是 cursor default 的静态块");
  assert.ok(page.findByAriaLabel("还原「回收项一」"), "行内「还原」按钮必须保留");
  assert.ok(page.findByAriaLabel("永久删除「回收项一」"), "行内「永久删除」按钮必须保留");

  // 点击展开：以 {trashedId} 请求 detail
  assert.equal(page.click(main), true);
  await page.flush();
  assert.equal(detailCalls.length, 1);
  assert.deepEqual(detailCalls[0], { trashedId: "t1" });
  assert.equal("sessionId" in detailCalls[0], false, "回收站详情请求不得混入 sessionId 字段");
  assert.equal(page.requestsOf("detail").length, 1);
  main = trashRowMain(page, "t1");
  assert.equal(main.props["aria-expanded"], "true");
  assert.equal(main.props.title, "收起详情");
  const panel = detailPanel(page, "dam-trash-detail-t1");
  assert.ok(panel, "展开后详情容器必须带 id=dam-trash-detail-t1");
  const panelText = page.nodeText(panel);
  assert.match(panelText, /首条用户消息/);
  assert.match(panelText, /事件 5 条/);
  assert.match(panelText, /回收站里的首条消息/);
  assert.match(panelText, /ID sess-t1/);

  // 行内按钮独立可点：点「还原」只打开确认条，不折叠详情
  assert.equal(page.click(page.findByAriaLabel("还原「回收项一」")), true);
  assert.ok(findConfirmNode(page), "行内「还原」按钮仍可独立打开确认条");
  assert.equal(trashRowMain(page, "t1").props["aria-expanded"], "true", "点行内操作按钮不得切换展开态");
  assert.ok(detailPanel(page, "dam-trash-detail-t1"), "确认条打开时详情仍保留");
  assert.equal(page.click(page.findButton("取消", { root: findConfirmNode(page) })), true);
  assert.equal(findConfirmNode(page), null);

  // 再次点击收起
  assert.equal(page.click(trashRowMain(page, "t1")), true);
  await page.flush();
  assert.equal(trashRowMain(page, "t1").props["aria-expanded"], "false");
  assert.equal(detailPanel(page, "dam-trash-detail-t1"), null);
  assert.equal(page.text().includes("回收站里的首条消息"), false);
  assert.equal(page.requestsOf("detail").length, 1);

  // 键盘 Enter / Space 切换展开（命中缓存，不再请求）
  assert.equal(page.keyDown(trashRowMain(page, "t1"), "Enter"), true);
  await page.flush();
  assert.equal(trashRowMain(page, "t1").props["aria-expanded"], "true");
  assert.match(page.text(), /回收站里的首条消息/);
  assert.equal(page.requestsOf("detail").length, 1, "收起再展开命中缓存，不得重新请求 detail");
  assert.equal(page.keyDown(trashRowMain(page, "t1"), " "), true);
  await page.flush();
  assert.equal(trashRowMain(page, "t1").props["aria-expanded"], "false");
  assert.equal(detailPanel(page, "dam-trash-detail-t1"), null);
});

test("回收站详情：近似事件数显示「≥N」，首条消息为空 / 缺失 payload 显示空态且不崩溃", async (t) => {
  const page = mountPage({
    client,
    handlers: {
      "trash/list": () => ({
        ok: true,
        value: {
          entries: [
            trashEntry("t-approx", { title: "近似回收项" }),
            trashEntry("t-null", { title: "空负载回收项" }),
          ],
          totalBytes: 2048,
        },
      }),
      detail: (body) => {
        if (body.trashedId === "t-approx") {
          return { ok: true, value: { firstUserMessage: null, eventCount: 4, eventCountExact: false } };
        }
        if (body.trashedId === "t-null") return { ok: true, value: null };
        return { ok: false, error: { message: "unexpected " + String(body.trashedId) } };
      },
    },
  });
  t.after(() => page.unmount());
  await switchToTrash(page);

  await expandTrashRow(page, "t-approx");
  let panel = detailPanel(page, "dam-trash-detail-t-approx");
  assert.ok(panel);
  let text = page.nodeText(panel);
  assert.match(text, /事件 ≥4 条/);
  assert.equal(text.includes("事件 4 条"), false, "下界不得当成准确值印成「事件 4 条」");
  assert.match(text, /该会话没有可读取的用户发言（日志格式可能已变更，或会话为空）/);
  assert.equal(text.includes("读不出这个会话的正文"), false, "空发言不是软错误");
  assert.equal(/NaN|undefined|Infinity/.test(text), false);
  // 非软错误的空态没有「重试」按钮
  assert.equal(page.findButton("重试", { root: panel }), null);

  // 收起，展开 value 为 null 的条目：空态而不是崩溃
  await expandTrashRow(page, "t-approx");
  await expandTrashRow(page, "t-null");
  panel = detailPanel(page, "dam-trash-detail-t-null");
  assert.ok(panel, "value=null 时仍渲染详情容器");
  text = page.nodeText(panel);
  assert.match(text, /该会话没有可读取的用户发言（日志格式可能已变更，或会话为空）/);
  assert.equal(/NaN|undefined|Infinity/.test(text), false);
});

test("回收站详情软错误（含负载缺失 error）：显示原因与重试、不缓存；重试成功后渲染正文并缓存", async (t) => {
  let calls = 0;
  const bodies = [];
  const page = mountPage({
    client,
    handlers: {
      "trash/list": () => ({
        ok: true,
        value: { entries: [trashEntry("t-missing", { title: "负载缺失条目" })], totalBytes: 1024 },
      }),
      detail: (body) => {
        calls += 1;
        bodies.push(body);
        if (calls <= 2) {
          // 后端契约：回收站负载缺失时仍 ok:true，原因放 value.error
          return {
            ok: true,
            value: {
              firstUserMessage: null,
              eventCount: 0,
              eventCountExact: true,
              error: "session log not found on disk",
            },
          };
        }
        return { ok: true, value: { firstUserMessage: "重试后的回收站正文", eventCount: 3, eventCountExact: true } };
      },
    },
  });
  t.after(() => page.unmount());
  await switchToTrash(page);

  await expandTrashRow(page, "t-missing");
  assert.equal(calls, 1);
  let panel = detailPanel(page, "dam-trash-detail-t-missing");
  assert.ok(panel);
  let text = page.nodeText(panel);
  assert.match(text, /读不出这个会话的正文：session log not found on disk/);
  assert.equal(text.includes("该会话没有可读取的用户发言"), false, "软错误不得误报成没有发言");
  let retry = page.findButton("重试", { root: panel });
  assert.ok(retry, "软错误必须提供就地「重试」按钮");

  // 软错误不缓存：收起再展开必须重新请求
  await expandTrashRow(page, "t-missing");
  assert.equal(trashRowMain(page, "t-missing").props["aria-expanded"], "false");
  await expandTrashRow(page, "t-missing");
  assert.equal(calls, 2, "软错误不得进缓存：收起再展开必须重新请求 detail");
  assert.equal(page.requestsOf("detail").length, 2);
  panel = detailPanel(page, "dam-trash-detail-t-missing");
  assert.ok(panel);
  assert.match(page.nodeText(panel), /读不出这个会话的正文：session log not found on disk/);

  // 点重试：删缓存后强制重新请求成功
  retry = page.findButton("重试", { root: panel });
  assert.ok(retry);
  assert.equal(page.click(retry), true);
  await page.flush();
  assert.equal(calls, 3);
  panel = detailPanel(page, "dam-trash-detail-t-missing");
  assert.ok(panel);
  text = page.nodeText(panel);
  assert.equal(text.includes("读不出这个会话的正文"), false);
  assert.match(text, /重试后的回收站正文/);
  assert.match(text, /事件 3 条/);
  for (const body of bodies) assert.deepEqual(body, { trashedId: "t-missing" });

  // 成功结果进缓存：收起再展开不重复请求
  await expandTrashRow(page, "t-missing");
  await expandTrashRow(page, "t-missing");
  assert.equal(calls, 3, "成功详情必须缓存");
  panel = detailPanel(page, "dam-trash-detail-t-missing");
  assert.ok(panel);
  assert.match(page.nodeText(panel), /重试后的回收站正文/);
});

test("回收站详情收起作废在途：收起后迟到响应不展示不缓存，再次展开重新请求", async (t) => {
  const pending = deferred();
  let calls = 0;
  const page = mountPage({
    client,
    handlers: {
      "trash/list": () => ({ ok: true, value: { entries: [trashEntry("slow", { title: "慢行" })], totalBytes: 1024 } }),
      detail: (body) => {
        assert.deepEqual(body, { trashedId: "slow" });
        calls += 1;
        if (calls === 1) return pending.promise;
        return { ok: true, value: { firstUserMessage: "第二次请求正文", eventCount: 2, eventCountExact: true } };
      },
    },
  });
  t.after(() => page.unmount());
  await switchToTrash(page);

  await expandTrashRow(page, "slow");
  assert.equal(calls, 1);
  assert.equal(page.requestsOf("detail").length, 1);
  let panel = detailPanel(page, "dam-trash-detail-slow");
  assert.ok(panel);
  assert.match(page.nodeText(panel), /正在读取会话详情…/);

  // 收起：在途请求作废，详情容器消失
  await expandTrashRow(page, "slow");
  assert.equal(trashRowMain(page, "slow").props["aria-expanded"], "false");
  assert.equal(detailPanel(page, "dam-trash-detail-slow"), null);
  assert.equal(page.text().includes("正在读取会话详情…"), false);

  // 迟到响应：不得展示、不得写缓存
  pending.resolve({ ok: true, value: { firstUserMessage: "被作废的迟到正文", eventCount: 9, eventCountExact: true } });
  await page.flush();
  assert.equal(page.text().includes("被作废的迟到正文"), false);
  assert.equal(calls, 1, "收起后、重新展开前不应发起新请求");

  // 再展开：未命中缓存 → 重新请求，拿到第二次结果
  await expandTrashRow(page, "slow");
  assert.equal(calls, 2);
  assert.equal(page.requestsOf("detail").length, 2);
  const text = page.text();
  assert.match(text, /第二次请求正文/);
  assert.equal(text.includes("被作废的迟到正文"), false);
  assert.equal(text.includes("正在读取会话详情…"), false);
});

test("回收站与归档同 id 不串缓存；切 tab 收起详情并作废在途", async (t) => {
  const bodies = [];
  let slowCalls = 0;
  let lateResolve = null;
  const page = mountPage({
    client,
    handlers: {
      list: () => ({
        ok: true,
        value: { items: [archiveItem("shared", { title: "归档同名" })], total: 1 },
      }),
      "trash/list": () => ({
        ok: true,
        value: {
          entries: [
            trashEntry("shared", { title: "回收站同名", sessionId: "shared" }),
            trashEntry("slow", { title: "回收站慢行", sessionId: "sess-slow" }),
          ],
          totalBytes: 2048,
        },
      }),
      detail: (body) => {
        bodies.push(body);
        if (body.sessionId === "shared") {
          return { ok: true, value: { firstUserMessage: "归档正文", eventCount: 9, eventCountExact: true } };
        }
        if (body.trashedId === "shared") {
          return { ok: true, value: { firstUserMessage: "回收站正文", eventCount: 2, eventCountExact: true } };
        }
        if (body.trashedId === "slow") {
          slowCalls += 1;
          if (slowCalls === 1) return new Promise((resolve) => { lateResolve = resolve; });
          return { ok: true, value: { firstUserMessage: "第二次请求的慢行正文", eventCount: 4, eventCountExact: true } };
        }
        return { ok: false, error: { message: "unexpected " + JSON.stringify(body) } };
      },
    },
  });
  t.after(() => page.unmount());
  await page.flush();

  // 展开归档 shared：请求 {sessionId: "shared"}，缓存键 session:shared
  const archiveMain = () => page.find((node) => node.props?.role === "button"
    && node.props["aria-controls"] === "dam-detail-shared");
  assert.ok(archiveMain());
  assert.equal(page.click(archiveMain()), true);
  await page.flush();
  assert.deepEqual(bodies.at(-1), { sessionId: "shared" });
  assert.match(page.text(), /归档正文/);

  // 切到回收站（切 tab 收起归档详情），展开同 id 的回收站行：必须请求 {trashedId:"shared"} 且展示自己的正文
  await switchToTrash(page);
  assert.equal(trashRowMain(page, "shared").props["aria-expanded"], "false", "切 tab 后归档展开态不应带过来");
  await expandTrashRow(page, "shared");
  assert.deepEqual(bodies.at(-1), { trashedId: "shared" });
  let text = page.text();
  assert.match(text, /回收站正文/);
  assert.equal(text.includes("归档正文"), false, "同 id 的归档详情缓存不得串到回收站");
  assert.match(page.nodeText(detailPanel(page, "dam-trash-detail-shared")), /事件 2 条/);
  const requestsAfterTrash = page.requestsOf("detail").length;
  assert.equal(requestsAfterTrash, 2);

  // 回收站收起再展开命中自己的缓存
  await expandTrashRow(page, "shared");
  await expandTrashRow(page, "shared");
  assert.equal(page.requestsOf("detail").length, requestsAfterTrash, "回收站自己的成功结果命中缓存");
  assert.match(page.nodeText(detailPanel(page, "dam-trash-detail-shared")), /回收站正文/);

  // 切回归档：展开 shared 命中归档自己的缓存，不显示回收站正文
  assert.equal(page.click(page.findByRole("tab", { name: "归档" })), true);
  await page.flush();
  assert.equal(archiveMain().props["aria-expanded"], "false", "切 tab 后归档展开态应重置");
  assert.equal(page.click(archiveMain()), true);
  await page.flush();
  assert.equal(page.requestsOf("detail").length, requestsAfterTrash, "归档缓存独立保留：不应重新请求");
  text = page.text();
  assert.match(text, /归档正文/);
  assert.equal(text.includes("回收站正文"), false, "同 id 的回收站详情缓存不得串到归档");

  // 切 tab 作废在途：展开回收站 slow 行（请求挂起），切到归档后迟到响应不得展示/缓存
  await switchToTrash(page);
  await expandTrashRow(page, "slow");
  assert.equal(slowCalls, 1);
  assert.match(page.text(), /正在读取会话详情…/);
  assert.equal(page.click(page.findByRole("tab", { name: "归档" })), true);
  await page.flush();
  const requestsBeforeLate = page.requestsOf("detail").length;
  lateResolve({ ok: true, value: { firstUserMessage: "迟到的慢行正文", eventCount: 8, eventCountExact: true } });
  await page.flush();
  assert.equal(page.text().includes("迟到的慢行正文"), false, "切 tab 后迟到响应不得展示");
  // 回回收站：行已收起，展开必须重新请求并拿到第二次结果（第一次未写缓存）
  await switchToTrash(page);
  assert.equal(trashRowMain(page, "slow").props["aria-expanded"], "false");
  await expandTrashRow(page, "slow");
  assert.equal(slowCalls, 2, "切 tab 作废在途：再次展开必须重新请求 detail");
  assert.equal(page.requestsOf("detail").length, requestsBeforeLate + 1);
  assert.match(page.text(), /第二次请求的慢行正文/);
  assert.equal(page.text().includes("迟到的慢行正文"), false);
});

// ================= aria 关联与三态容器 id =================

test("详情三态容器都带 id（归档 dam-detail-* / 回收站 dam-trash-detail-*），与行 aria-controls 对应", async (t) => {
  let trashAttempt = 0;
  let archiveAttempt = 0;
  const archivePending = deferred();
  const trashPending = deferred();
  const page = mountPage({
    client,
    handlers: {
      list: () => ({ ok: true, value: { items: [archiveItem("s1", { title: "归档行" })], total: 1 } }),
      "trash/list": () => ({ ok: true, value: { entries: [trashEntry("t1", { title: "回收站行" })], totalBytes: 1024 } }),
      detail: (body) => {
        if (body.sessionId === "s1") {
          archiveAttempt += 1;
          if (archiveAttempt === 1) return archivePending.promise;
          return { ok: true, value: { firstUserMessage: "归档成功正文", eventCount: 2, eventCountExact: true } };
        }
        if (body.trashedId === "t1") {
          trashAttempt += 1;
          if (trashAttempt === 1) return trashPending.promise;
          return { ok: true, value: { firstUserMessage: "回收站成功正文", eventCount: 3, eventCountExact: true } };
        }
        return { ok: false, error: { message: "unexpected" } };
      },
    },
  });
  t.after(() => page.unmount());
  await page.flush();

  // ---- 归档行：loading（带 id）→ 硬错误（同 id）→ 重试成功（同 id）
  const archiveMain = () => page.find((node) => node.props?.role === "button"
    && node.props["aria-controls"] === "dam-detail-s1");
  assert.equal(page.click(archiveMain()), true);
  await page.flush();
  let panel = detailPanel(page, "dam-detail-s1");
  assert.ok(panel, "归档 loading 态容器必须带 id=dam-detail-s1");
  assert.match(page.nodeText(panel), /正在读取会话详情…/);
  archivePending.resolve({ ok: false, error: { message: "归档读失败" } });
  await page.flush();
  panel = detailPanel(page, "dam-detail-s1");
  assert.ok(panel, "归档 error 态容器必须带 id=dam-detail-s1");
  assert.match(page.nodeText(panel), /加载失败：归档读失败/);
  assert.ok(page.findButton("重试", { root: panel }));
  assert.equal(page.click(page.findButton("重试", { root: panel })), true);
  await page.flush();
  panel = detailPanel(page, "dam-detail-s1");
  assert.ok(panel, "归档 success 态容器必须带 id=dam-detail-s1");
  assert.match(page.nodeText(panel), /归档成功正文/);

  // 切到回收站（归档详情收起）；回收站行同理
  await switchToTrash(page);
  assert.equal(page.click(trashRowMain(page, "t1")), true);
  await page.flush();
  panel = detailPanel(page, "dam-trash-detail-t1");
  assert.ok(panel, "回收站 loading 态容器必须带 id=dam-trash-detail-t1");
  assert.match(page.nodeText(panel), /正在读取会话详情…/);
  trashPending.resolve({ ok: false, error: { message: "回收站读失败" } });
  await page.flush();
  panel = detailPanel(page, "dam-trash-detail-t1");
  assert.ok(panel, "回收站 error 态容器必须带 id=dam-trash-detail-t1");
  assert.match(page.nodeText(panel), /加载失败：回收站读失败/);
  assert.equal(page.click(page.findButton("重试", { root: panel })), true);
  await page.flush();
  panel = detailPanel(page, "dam-trash-detail-t1");
  assert.ok(panel, "回收站 success 态容器必须带 id=dam-trash-detail-t1");
  assert.match(page.nodeText(panel), /回收站成功正文/);
  assert.match(page.nodeText(panel), /事件 3 条/);
});

test("aria：tabpanel 用 aria-labelledby 指向对应 tab 的 id（归档/回收站），详情行 aria-controls 与容器 id 对应", async (t) => {
  const page = mountPage({
    client,
    handlers: {
      list: () => ({ ok: true, value: { items: [archiveItem("s1", { title: "归档行" })], total: 1 } }),
      "trash/list": () => ({ ok: true, value: { entries: [trashEntry("t1", { title: "回收站行" })], totalBytes: 1024 } }),
    },
  });
  t.after(() => page.unmount());
  await page.flush();
  const tabs = page.findAllByRole("tab");
  assert.deepEqual(tabs.map((node) => node.props.id), ["dam-tab-archive", "dam-tab-trash"]);
  let panel = page.findByRole("tabpanel");
  assert.ok(panel);
  assert.equal(panel.props.id, "dam-panel-archive");
  assert.equal(panel.props["aria-labelledby"], "dam-tab-archive");
  assert.equal(panel.props["aria-label"], undefined, "已改用 aria-labelledby 指向 tab，不再并存重复标签");
  const archiveMain = page.find((node) => node.props?.role === "button"
    && node.props["aria-controls"] === "dam-detail-s1");
  assert.ok(archiveMain, "归档行 aria-controls 必须指向详情容器 id");
  assert.equal(page.click(archiveMain), true);
  await page.flush();
  assert.ok(detailPanel(page, "dam-detail-s1"), "详情容器 id 必须与 aria-controls 一致");

  await switchToTrash(page);
  panel = page.findByRole("tabpanel");
  assert.ok(panel);
  assert.equal(panel.props.id, "dam-panel-trash");
  assert.equal(panel.props["aria-labelledby"], "dam-tab-trash");
  const trashMain = trashRowMain(page, "t1");
  assert.ok(trashMain);
  assert.equal(trashMain.props["aria-controls"], "dam-trash-detail-t1");
  assert.equal(page.click(trashMain), true);
  await page.flush();
  assert.ok(detailPanel(page, "dam-trash-detail-t1"), "回收站详情容器 id 必须与 aria-controls 一致");
});

// ================= 回收站操作成功后收起已展开详情 =================

test("回收站还原成功后收起对应详情：aria-expanded=false、容器消失；条目移除后旧触发节点断开且焦点不落到其他行", async (t) => {
  const refresh = deferred();
  let listCalls = 0;
  let restored = false;
  const page = mountPage({
    client,
    handlers: {
      "trash/list": () => {
        listCalls += 1;
        if (listCalls === 1) {
          return {
            ok: true,
            value: {
              entries: [
                trashEntry("t1", { title: "待还原条目", sessionId: "sess-t1" }),
                trashEntry("t2", { title: "保留条目", sessionId: "sess-t2" }),
              ],
              totalBytes: 2048,
            },
          };
        }
        return refresh.promise;
      },
      detail: (body) => ({
        ok: true,
        value: { firstUserMessage: body.trashedId + " 的正文", eventCount: 2, eventCountExact: true },
      }),
      "trash/restore": () => {
        restored = true;
        return { ok: true, value: { wasArchived: true } };
      },
    },
  });
  t.after(() => page.unmount());
  await switchToTrash(page);
  await expandTrashRow(page, "t1");
  assert.ok(detailPanel(page, "dam-trash-detail-t1"));
  const trigger = page.findByAriaLabel("还原「待还原条目」");
  assert.ok(trigger);
  assert.equal(page.click(trigger), true);
  const confirm = findConfirmNode(page);
  assert.ok(confirm);
  assert.equal(page.click(page.findButton("确认还原", { root: confirm })), true);
  await page.flush();
  assert.equal(restored, true);
  assert.equal(findConfirmNode(page), null, "还原成功后确认条应关闭");

  // 列表刷新还没回来（旧列表仍在）：展开态已收起、详情容器消失，焦点先还给仍连接的触发按钮
  assert.equal(trashRowMain(page, "t1").props["aria-expanded"], "false", "还原成功后该行必须收起");
  assert.equal(detailPanel(page, "dam-trash-detail-t1"), null, "还原成功后详情容器必须消失");
  assert.equal(page.document.activeElement, trigger, "关闭确认条时触发按钮仍连接，焦点应恢复到它");

  // 刷新回来：t1 从列表移除，旧触发节点断开（按 key 协调不复用），焦点还原静默跳过
  refresh.resolve({
    ok: true,
    value: { entries: [trashEntry("t2", { title: "保留条目", sessionId: "sess-t2" })], totalBytes: 1024 },
  });
  await page.flush();
  assert.equal(findRow(page, "待还原条目"), null, "已还原条目应从回收站列表移除");
  assert.equal(trigger.isConnected, false, "被移除条目的旧触发节点必须断开连接");
  const otherTrigger = page.findByAriaLabel("还原「保留条目」");
  assert.ok(otherTrigger);
  assert.notEqual(otherTrigger, trigger, "其他行不得复用被移除条目的节点");
  assert.equal(page.document.activeElement, null, "触发节点卸载后焦点静默跳过，不得落到其他行按钮");
  assert.notEqual(page.lastFocused, otherTrigger, "焦点不得落到其他行按钮");
  assert.equal(detailPanel(page, "dam-trash-detail-t1"), null);
});

test("回收站还原半成功（archiveError）后收起对应详情：aria-expanded=false、容器消失、错误 toast 且焦点静默跳过", async (t) => {
  const refresh = deferred();
  let listCalls = 0;
  const page = mountPage({
    client,
    handlers: {
      "trash/list": () => {
        listCalls += 1;
        if (listCalls === 1) {
          return {
            ok: true,
            value: {
              entries: [
                trashEntry("t1", { title: "半成功条目", sessionId: "sess-t1" }),
                trashEntry("t2", { title: "保留条目", sessionId: "sess-t2" }),
              ],
              totalBytes: 2048,
            },
          };
        }
        return refresh.promise;
      },
      detail: () => ({ ok: true, value: { firstUserMessage: "半成功正文", eventCount: 1, eventCountExact: true } }),
      "trash/restore": () => ({
        ok: true,
        value: { archiveError: { code: "registry", message: "registry 不可用" } },
      }),
    },
  });
  t.after(() => page.unmount());
  await switchToTrash(page);
  await expandTrashRow(page, "t1");
  assert.ok(detailPanel(page, "dam-trash-detail-t1"));
  const trigger = page.findByAriaLabel("还原「半成功条目」");
  assert.ok(trigger);
  assert.equal(page.click(trigger), true);
  const confirm = findConfirmNode(page);
  assert.ok(confirm);
  assert.equal(page.click(page.findButton("确认还原", { root: confirm })), true);
  await page.flush();

  assert.equal(findConfirmNode(page), null, "半成功分支应关闭确认条");
  const toast = page.find((node) => String(node.props?.className ?? "").includes("dam-toastErr"));
  assert.ok(toast, "半成功必须弹错误 toast 如实说明现状");
  assert.match(page.nodeText(toast), /但没能恢复归档状态（registry 不可用）/);
  // 旧列表仍在：行收起、详情容器消失
  assert.equal(trashRowMain(page, "t1").props["aria-expanded"], "false", "半成功后该行必须收起");
  assert.equal(detailPanel(page, "dam-trash-detail-t1"), null, "半成功后详情容器必须消失");

  // 刷新后条目离开回收站：触发节点断开，焦点还原静默跳过且不落到其他行
  refresh.resolve({
    ok: true,
    value: { entries: [trashEntry("t2", { title: "保留条目", sessionId: "sess-t2" })], totalBytes: 1024 },
  });
  await page.flush();
  assert.equal(findRow(page, "半成功条目"), null);
  assert.equal(trigger.isConnected, false);
  const otherTrigger = page.findByAriaLabel("还原「保留条目」");
  assert.ok(otherTrigger);
  assert.notEqual(otherTrigger, trigger);
  assert.equal(page.document.activeElement, null, "触发节点卸载后不得把焦点落到其他行按钮");
  assert.notEqual(page.lastFocused, otherTrigger);
  assert.equal(detailPanel(page, "dam-trash-detail-t1"), null);
});

test("回收站永久删除成功后收起对应详情：aria-expanded=false、容器消失；条目移除后焦点静默跳过", async (t) => {
  const refresh = deferred();
  let listCalls = 0;
  const page = mountPage({
    client,
    handlers: {
      "trash/list": () => {
        listCalls += 1;
        if (listCalls === 1) {
          return {
            ok: true,
            value: {
              entries: [
                trashEntry("t1", { title: "待删除条目", sessionId: "sess-t1" }),
                trashEntry("t2", { title: "保留条目", sessionId: "sess-t2" }),
              ],
              totalBytes: 2048,
            },
          };
        }
        return refresh.promise;
      },
      detail: () => ({ ok: true, value: { firstUserMessage: "待删除正文", eventCount: 3, eventCountExact: true } }),
      "trash/purge": () => ({
        ok: true,
        value: { bytes: 1024, recordCleanup: { archiveRemoved: true, slotsDetached: [] } },
      }),
    },
  });
  t.after(() => page.unmount());
  await switchToTrash(page);
  await expandTrashRow(page, "t1");
  assert.ok(detailPanel(page, "dam-trash-detail-t1"));
  const trigger = page.findByAriaLabel("永久删除「待删除条目」");
  assert.ok(trigger);
  assert.equal(page.click(trigger), true);
  const confirm = findConfirmNode(page);
  assert.ok(confirm);
  assert.equal(page.click(page.findButton("永久删除", { root: confirm })), true);
  await page.flush();

  assert.equal(findConfirmNode(page), null, "永久删除成功后确认条应关闭");
  // 旧列表仍在：行收起、详情容器消失，焦点先还给仍连接的触发按钮
  assert.equal(trashRowMain(page, "t1").props["aria-expanded"], "false", "永久删除成功后该行必须收起");
  assert.equal(detailPanel(page, "dam-trash-detail-t1"), null, "永久删除成功后详情容器必须消失");
  assert.equal(page.document.activeElement, trigger);

  // 刷新后条目被移除：旧节点断开，焦点静默跳过且不落到其他行按钮
  refresh.resolve({
    ok: true,
    value: { entries: [trashEntry("t2", { title: "保留条目", sessionId: "sess-t2" })], totalBytes: 1024 },
  });
  await page.flush();
  assert.equal(findRow(page, "待删除条目"), null);
  assert.equal(trigger.isConnected, false);
  const otherTrigger = page.findByAriaLabel("永久删除「保留条目」");
  assert.ok(otherTrigger);
  assert.notEqual(otherTrigger, trigger);
  assert.equal(page.document.activeElement, null, "触发节点卸载后不得把焦点落到其他行按钮");
  assert.notEqual(page.lastFocused, otherTrigger);
  assert.equal(detailPanel(page, "dam-trash-detail-t1"), null);
});

test("清空回收站部分失败 / 记录摘除失败后收起对应详情：aria-expanded=false、容器消失，焦点恢复或静默跳过", async (t) => {
  // 场景 1：部分失败（t1 没删掉，仍留在列表）→ 行收起、详情消失，焦点恢复到仍连接的「清空回收站」触发按钮
  const refresh1 = deferred();
  let listCalls1 = 0;
  const page = mountPage({
    client,
    handlers: {
      "trash/list": () => {
        listCalls1 += 1;
        if (listCalls1 === 1) {
          return {
            ok: true,
            value: { entries: [trashEntry("t1", { title: "没删掉的条目", sessionId: "sess-t1" })], totalBytes: 1024 },
          };
        }
        return refresh1.promise;
      },
      detail: () => ({ ok: true, value: { firstUserMessage: "部分失败正文", eventCount: 1, eventCountExact: true } }),
      "trash/empty": () => ({
        ok: true,
        value: {
          deleted: 0,
          bytes: 0,
          failed: [{ trashedId: "t1", code: "busy", message: "文件被占用" }],
          recordCleanups: [],
          recordCleanupFailed: [],
        },
      }),
    },
  });
  t.after(() => page.unmount());
  await switchToTrash(page);
  await expandTrashRow(page, "t1");
  assert.ok(detailPanel(page, "dam-trash-detail-t1"));
  const emptyTrigger1 = page.findButton("清空回收站");
  assert.ok(emptyTrigger1);
  assert.equal(page.click(emptyTrigger1), true);
  let confirm = findConfirmNode(page);
  assert.ok(confirm);
  assert.equal(page.change(page.findInput({ ariaLabel: "清空回收站确认词" }, { root: confirm }), "清空"), true);
  confirm = findConfirmNode(page);
  assert.equal(page.click(page.findButton("永久删除全部", { root: confirm })), true);
  await page.flush();

  assert.equal(findConfirmNode(page), null, "部分失败分支应关闭确认条");
  assert.equal(trashRowMain(page, "t1").props["aria-expanded"], "false", "清空部分失败后该行必须收起");
  assert.equal(detailPanel(page, "dam-trash-detail-t1"), null, "清空部分失败后详情容器必须消失");
  assert.equal(page.document.activeElement, emptyTrigger1, "工具栏触发按钮仍连接，焦点应恢复到「清空回收站」");
  assert.equal(page.lastFocused, emptyTrigger1);
  // 刷新回来：没删掉的条目仍存在且保持收起，详情容器不再出现
  refresh1.resolve({
    ok: true,
    value: { entries: [trashEntry("t1", { title: "没删掉的条目", sessionId: "sess-t1" })], totalBytes: 1024 },
  });
  await page.flush();
  assert.ok(findRow(page, "没删掉的条目"));
  assert.equal(trashRowMain(page, "t1").props["aria-expanded"], "false");
  assert.equal(detailPanel(page, "dam-trash-detail-t1"), null);
  assert.equal(page.document.activeElement, emptyTrigger1);
  // mountPage 共用全局 fake document/fetch：场景 2 挂载前先卸载场景 1，避免两套运行时重叠
  page.unmount();

  // 场景 2：记录摘除失败（负载都已删掉、归档记录没摘除）→ 条目从列表移除，详情收起、焦点不落到已移除的行
  const refresh2 = deferred();
  let listCalls2 = 0;
  const page2 = mountPage({
    client,
    handlers: {
      "trash/list": () => {
        listCalls2 += 1;
        if (listCalls2 === 1) {
          return {
            ok: true,
            value: { entries: [trashEntry("t1", { title: "待清空条目", sessionId: "sess-t1" })], totalBytes: 1024 },
          };
        }
        return refresh2.promise;
      },
      detail: () => ({ ok: true, value: { firstUserMessage: "清理失败正文", eventCount: 2, eventCountExact: true } }),
      "trash/empty": () => ({
        ok: true,
        value: {
          deleted: 1,
          bytes: 1024,
          failed: [],
          recordCleanups: [],
          recordCleanupFailed: [{ message: "registry 不可用" }],
        },
      }),
    },
  });
  t.after(() => page2.unmount());
  await switchToTrash(page2);
  await expandTrashRow(page2, "t1");
  assert.ok(detailPanel(page2, "dam-trash-detail-t1"));
  const rowTrigger2 = page2.findByAriaLabel("还原「待清空条目」");
  assert.ok(rowTrigger2);
  const emptyTrigger2 = page2.findButton("清空回收站");
  assert.ok(emptyTrigger2);
  assert.equal(page2.click(emptyTrigger2), true);
  let confirm2 = findConfirmNode(page2);
  assert.ok(confirm2);
  assert.equal(page2.change(page2.findInput({ ariaLabel: "清空回收站确认词" }, { root: confirm2 }), "清空"), true);
  confirm2 = findConfirmNode(page2);
  assert.equal(page2.click(page2.findButton("永久删除全部", { root: confirm2 })), true);
  await page2.flush();

  assert.equal(findConfirmNode(page2), null, "记录摘除失败分支应关闭确认条");
  assert.equal(trashRowMain(page2, "t1").props["aria-expanded"], "false", "清空后该行必须收起");
  assert.equal(detailPanel(page2, "dam-trash-detail-t1"), null, "清空后详情容器必须消失");
  assert.equal(page2.document.activeElement, emptyTrigger2);
  refresh2.resolve({ ok: true, value: { entries: [], totalBytes: 0 } });
  await page2.flush();
  assert.equal(findRow(page2, "待清空条目"), null);
  assert.equal(rowTrigger2.isConnected, false, "被清空条目的行按钮节点必须断开连接");
  assert.notEqual(page2.document.activeElement, rowTrigger2, "焦点不得留在已移除的行按钮上");
  assert.equal(page2.document.activeElement, emptyTrigger2, "仍连接的工具栏触发按钮保持焦点");
  assert.equal(trashRowMain(page2, "t1"), null);
  assert.equal(detailPanel(page2, "dam-trash-detail-t1"), null);
});
