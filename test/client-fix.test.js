// 前端修复的验收测试：409 就地提示、创建时间那一列、目录兜底文案、批量闸门、
// 批量软删请求体与部分完成播报、筛选范围同步闸门、详情事件数精度。
//
// 全部用 mountPage 的真实运行时（有状态 hook + 可控 fetch/timers + fake document）
// 验证交互结果；纯函数（activityText 等）直接取值验。
import assert from "node:assert/strict";
import { test } from "node:test";
import { loadClient, mountPage, walk } from "./client-loader.js";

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
    workspaceTitle: "项目",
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

function findRow(page, text) {
  return page.find((node) => node.props?.role === "listitem" && page.nodeText(node).includes(text)) ?? null;
}

// ---- 纯函数 ----

test("activityText 把 409 的 activity 明细压成一句人读的话", () => {
  // 真实形状：宿主探针给 [{kind:"turn"}]，一个会话可能有多个并发条目
  assert.equal(pure.activityText([{ kind: "turn" }]), "turn");
  assert.equal(pure.activityText([{ kind: "turn" }, { kind: "tool" }]), "turn、tool");
  // 重复的 kind 只报一次：用户要知道"在跑什么"，不需要知道跑了几份
  assert.equal(pure.activityText([{ kind: "turn" }, { kind: "turn" }]), "turn");
  // 字符串条目（探针形态变化时的兜底）
  assert.equal(pure.activityText(["turn"]), "turn");
});

test("activityText 在拿不到明细时也不崩、不印 undefined", () => {
  assert.equal(pure.activityText(null), "未知活动");
  assert.equal(pure.activityText(undefined), "未知活动");
  assert.equal(pure.activityText([]), "未知活动");
  assert.equal(pure.activityText([{}]), "未知活动");
  // 空 kind / 空白 kind 不算有效标签
  assert.equal(pure.activityText([{ kind: "   " }]), "未知活动");
  assert.equal(pure.activityText([null, undefined]), "未知活动");
});

test("activityText 对未知对象形状退到 JSON 摘要而不是抛错", () => {
  const text = pure.activityText([{ type: "weird", n: 1 }]);
  assert.equal(typeof text, "string");
  assert.equal(text.includes("undefined"), false);
});

// ---- 确认面板就地错误行（409 session-active）----

test("确认面板接上了就地错误行：409 在确认条内显示活动文案并保留面板，不走 toast", async (t) => {
  const page = mountPage({
    client,
    handlers: {
      list: () => ({ ok: true, value: { items: [archiveItem("s1", { title: "运行中的会话" })], total: 1 } }),
      trash: () => ({
        ok: false,
        error: { code: "session-active", message: "会话仍在运行", activity: [{ kind: "turn" }] },
      }),
    },
  });
  t.after(() => page.unmount());
  await page.flush();

  const row = findRow(page, "运行中的会话");
  const trashBtn = page.findByAriaLabel("移入回收站「运行中的会话」", { root: row });
  assert.ok(trashBtn);
  assert.equal(page.click(trashBtn), true);
  let confirm = findConfirmNode(page);
  assert.ok(confirm, "点击移入回收站后必须出现确认条");

  // 勾选框在前、错误行在中间、动作按钮在后（错误行确实在面板内、按钮之前）
  const checkbox = page.findInput({ type: "checkbox" }, { root: confirm });
  assert.ok(checkbox, "确认条必须有「先停止」勾选框");
  const confirmBtn = page.findButton("确认移入", { root: confirm });
  assert.ok(confirmBtn, "确认条必须有「确认移入」按钮");

  assert.equal(page.click(confirmBtn), true);
  await page.flush();

  confirm = findConfirmNode(page);
  assert.ok(confirm, "409 不是终态失败：确认条必须保持打开");
  const errorRow = page.find((node) => String(node.props?.className ?? "").includes("dam-confirmErr"), confirm);
  assert.ok(errorRow, "确认条内必须渲染就地错误行");
  assert.equal(errorRow.props.role, "alert");
  assert.equal(page.nodeText(errorRow), "该会话有正在进行的活动：turn。勾选「先停止…」后重试。");
  const toasts = page.allNodes().filter((node) => String(node.props?.className ?? "").includes("dam-toast"));
  assert.equal(toasts.length, 0, "409 拒因不能塞进会消失的 toast");

  // 元素顺序：勾选框 < 错误行 < 动作按钮
  const nodes = walk(confirm);
  const checkboxAt = nodes.findIndex((node) => node.type === "input" && node.props.type === "checkbox");
  const errorAt = nodes.indexOf(errorRow);
  const actionNow = page.findButton("确认移入", { root: confirm });
  assert.ok(actionNow);
  const actionAt = nodes.indexOf(actionNow);
  assert.ok(checkboxAt >= 0 && checkboxAt < errorAt, "错误行必须排在勾选框之后");
  assert.ok(errorAt < actionAt, "错误行必须排在动作按钮之前（在面板内，不在面板外）");

  // 勾选「先停止」立刻撤掉让用户勾选的错误文案，并把 stopActivity 记进 confirm
  const checkboxNow = page.findInput({ type: "checkbox" }, { root: findConfirmNode(page) });
  assert.equal(page.change(checkboxNow, true), true);
  confirm = findConfirmNode(page);
  assert.equal(page.find((node) => String(node.props?.className ?? "").includes("dam-confirmErr"), confirm), null,
    "勾选「先停止」后应立刻清掉错误行");
  const checked = page.findInput({ type: "checkbox" }, { root: confirm });
  assert.equal(checked.props.checked, true);

  // 重试成功：请求带 stopActivity:true，面板关闭并出成功 toast
  page.on("trash", () => ({ ok: true, value: {} }));
  page.on("list", () => ({ ok: true, value: { items: [], total: 0 } }));
  assert.equal(page.click(page.findButton("确认移入", { root: confirm })), true);
  await page.flush();
  const trashRequests = page.requestsOf("trash");
  assert.equal(trashRequests.length, 2);
  assert.deepEqual(trashRequests[1].body, { sessionId: "s1", stopActivity: true });
  assert.equal(findConfirmNode(page), null, "成功后确认条必须关闭");
  const toast = page.find((node) => String(node.props?.className ?? "").includes("dam-toast"));
  assert.ok(toast);
  assert.match(classList(toast).join(" "), /dam-toastOk/);
  assert.match(page.nodeText(toast), /已移入回收站：「运行中的会话」/);
});

// ---- 归档行创建时间列 / 目录兜底 ----

test("归档行显示创建时间那一列（createdAt 缺失时连分隔符一起省）与目录兜底文案", async (t) => {
  const createdAt = 1_700_000_000_000;
  const page = mountPage({
    client,
    handlers: {
      list: () => ({
        ok: true,
        value: {
          items: [
            archiveItem("s-time", { title: "有创建时间", createdAt, cwd: "D:\\proj\\a" }),
            archiveItem("s-notime", { title: "无创建时间", createdAt: null, cwd: "D:\\proj\\b" }),
            archiveItem("s-nocwd", { title: "无目录会话", createdAt, cwd: null }),
          ],
          total: 3,
        },
      }),
    },
  });
  t.after(() => page.unmount());
  await page.flush();

  const withTime = findRow(page, "有创建时间");
  const withoutTime = findRow(page, "无创建时间");
  const noCwd = findRow(page, "无目录会话");
  assert.ok(withTime && withoutTime && noCwd);

  const expectedTitle = "创建于 " + pure.formatDateTime(createdAt);
  const createdSpan = page.find((node) => node.props?.title === expectedTitle, withTime);
  assert.ok(createdSpan, "有 createdAt 的归档行必须渲染「创建于 …」title 的时间列");
  assert.equal(page.nodeText(createdSpan), pure.formatDateTime(createdAt).slice(0, 10));

  // createdAt 缺失：不渲染创建时间，且它前面的分隔符一起省掉
  assert.equal(page.find((node) => String(node.props?.title ?? "").startsWith("创建于 "), withoutTime), null,
    "createdAt 缺失时不得渲染创建时间列");
  const sepsWith = walk(withTime).filter((node) => classList(node).includes("dam-sep")).length;
  const sepsWithout = walk(withoutTime).filter((node) => classList(node).includes("dam-sep")).length;
  assert.equal(sepsWith, 3, "cwd/大小/创建/更新共 3 个分隔符");
  assert.equal(sepsWithout, 2, "createdAt 缺失时连它前面的分隔符一起省掉");

  // 目录兜底文案：两个数据源都没记录目录时用新文案，不再出现旧文案
  assert.match(page.nodeText(noCwd), /（该会话没有记录目录）/);
  assert.equal(page.text().includes("（无目录记录）"), false, "旧的兜底文案必须换掉");
});

// ---- 批量软删：确认词闸门 / 请求体 / 部分完成播报 / 全量报数 / 范围同步 ----

test("批量软删按钮接了确认词闸门：未输对确认词不能确认，点开面板本身不发请求", async (t) => {
  const items = [
    archiveItem("a", { title: "甲会话", bytes: 104_857_600 }),
    archiveItem("b", { title: "乙会话", bytes: 2048 }),
  ];
  const page = mountPage({
    client,
    handlers: {
      list: () => ({ ok: true, value: { items, total: 2 } }),
      "trash/all": () => ({ ok: true, value: { trashed: 2, bytes: 2048, skipped: [], failed: [] } }),
    },
  });
  t.after(() => page.unmount());
  await page.flush();

  assert.equal(page.click("全部移入回收站"), true);
  let confirm = findConfirmNode(page);
  assert.ok(confirm, "点「全部移入回收站」后必须出现批量确认面板");
  assert.equal(page.requestsOf("trash/all").length, 0, "只是打开面板，不得直接发删除请求");

  const confirmBtn = page.findButton("确认全部移入", { root: confirm });
  assert.ok(confirmBtn);
  assert.equal(confirmBtn.props.disabled, true, "没输确认词时确认按钮必须禁用");
  const wordInput = page.findInput({ ariaLabel: "全部移入回收站确认词" }, { root: confirm });
  assert.ok(wordInput, "批量确认面板必须有确认词输入框");
  assert.equal(wordInput.props.placeholder, "输入「全部移入」");

  // 输错确认词：按钮仍禁用，点击也不发请求
  assert.equal(page.change(wordInput, "全部"), true);
  confirm = findConfirmNode(page);
  assert.equal(page.findButton("确认全部移入", { root: confirm }).props.disabled, true);
  assert.equal(page.click(page.findButton("确认全部移入", { root: confirm })), false);
  await page.flush();
  assert.equal(page.requestsOf("trash/all").length, 0, "确认词不对不得删除");

  // 输对确认词并勾选「先停止」→ 解锁并发送 confirm/stopActivity
  const wrongInput = page.findInput({ ariaLabel: "全部移入回收站确认词" }, { root: confirm });
  assert.equal(page.change(wrongInput, "全部移入"), true);
  confirm = findConfirmNode(page);
  assert.equal(page.findButton("确认全部移入", { root: confirm }).props.disabled, false);
  const checkbox = page.findInput({ type: "checkbox" }, { root: confirm });
  assert.ok(checkbox);
  assert.equal(page.change(checkbox, true), true);
  confirm = findConfirmNode(page);
  assert.equal(page.click(page.findButton("确认全部移入", { root: confirm })), true);
  await page.flush();

  const requests = page.requestsOf("trash/all");
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0].body, { confirm: true, stopActivity: true });
  assert.equal(Object.prototype.hasOwnProperty.call(requests[0].body, "sessionIds"), false,
    "不得把前端 id 列表发给后端当删除名单");
  assert.equal(Object.prototype.hasOwnProperty.call(requests[0].body, "query"), false, "空查询不发 query 字段");

  assert.equal(findConfirmNode(page), null, "全部成功后确认面板必须关闭");
  const toast = page.find((node) => String(node.props?.className ?? "").includes("dam-toast"));
  assert.ok(toast);
  // 释放字节数取后端 value.bytes（2.0 KB），不拿列表里的 100 MB 冒充
  assert.equal(page.nodeText(toast),
    "已把 2 个会话移入回收站，释放 2.0 KB；已从归档列表移走，可在回收站还原或永久删除");
});

test("批量软删只发 confirm/query/stopActivity（带筛选时发点开时钉下的 query）", async (t) => {
  const page = mountPage({
    client,
    handlers: {
      list: (body) => ({
        ok: true,
        value: body.query === "foo"
          ? { items: [archiveItem("a", { title: "甲会话" })], total: 1 }
          : { items: [archiveItem("a", { title: "甲会话" }), archiveItem("b", { title: "乙会话" })], total: 2 },
      }),
      "trash/all": () => ({ ok: true, value: { trashed: 1, bytes: 1024, skipped: [], failed: [] } }),
    },
  });
  t.after(() => page.unmount());
  await page.flush();

  const search = page.findInput({ ariaLabel: "搜索归档会话" });
  assert.equal(page.change(search, "foo"), true);
  page.advanceTimers(150);
  await page.flush();
  const listReq = page.requestsOf("list").at(-1);
  assert.deepEqual(listReq.body, { query: "foo", limit: 200 });

  assert.equal(page.click("移走筛选结果"), true);
  let confirm = findConfirmNode(page);
  assert.ok(confirm);
  const wordInput = page.findInput({ ariaLabel: "全部移入回收站确认词" }, { root: confirm });
  assert.equal(page.change(wordInput, "全部移入"), true);
  confirm = findConfirmNode(page);
  assert.equal(page.click(page.findButton("确认全部移入", { root: confirm })), true);
  await page.flush();

  const requests = page.requestsOf("trash/all");
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0].body, { confirm: true, stopActivity: false, query: "foo" });
  assert.equal(Object.prototype.hasOwnProperty.call(requests[0].body, "sessionIds"), false,
    "不得把前端 id 列表发给后端当删除名单");
});

test("批量软删的部分完成必须如实播报：有残项不关面板、就地显示明细并刷新", async (t) => {
  const page = mountPage({
    client,
    handlers: {
      list: () => ({
        ok: true,
        value: { items: [archiveItem("a", { title: "甲" }), archiveItem("b", { title: "乙" })], total: 2 },
      }),
      "trash/all": () => ({
        ok: true,
        value: {
          trashed: 2,
          bytes: 4096,
          skipped: [
            { reason: "session-active", activity: [{ kind: "turn" }] },
            { reason: "no-log" },
          ],
          failed: [{ message: "磁盘满" }],
        },
      }),
    },
  });
  t.after(() => page.unmount());
  await page.flush();

  const listBefore = page.requestsOf("list").length;
  const statsBefore = page.requestsOf("stats").length;
  assert.equal(page.click("全部移入回收站"), true);
  let confirm = findConfirmNode(page);
  const wordInput = page.findInput({ ariaLabel: "全部移入回收站确认词" }, { root: confirm });
  assert.equal(page.change(wordInput, "全部移入"), true);
  confirm = findConfirmNode(page);
  assert.equal(page.click(page.findButton("确认全部移入", { root: confirm })), true);
  await page.flush();

  confirm = findConfirmNode(page);
  assert.ok(confirm, "有残项时不得关闭确认面板（否则就地说明无处可见）");
  const errorRow = page.find((node) => String(node.props?.className ?? "").includes("dam-confirmErr"), confirm);
  assert.ok(errorRow, "残项必须写进确认面板的就地错误行");
  assert.equal(page.nodeText(errorRow),
    "已移入 2 条（释放 4.0 KB）。1 条删除失败（第一条原因：磁盘满）；" +
    "1 条正在运行（turn），已跳过；1 条磁盘上没有日志，已跳过（请点右上角「清理孤儿记录」一次清掉）。");

  // 失败 toast 说明总数，但不把成功文案说出来
  const toast = page.find((node) => String(node.props?.className ?? "").includes("dam-toast"));
  assert.ok(toast);
  assert.match(classList(toast).join(" "), /dam-toastErr/);
  assert.equal(page.nodeText(toast), "全部移入未完全成功：已移入 2 条，另有 3 条没动");
  assert.equal(page.text().includes("已把 2 个会话移入回收站"), false);

  // 盘上事实已变：无论成败都要重拉列表与统计
  assert.ok(page.requestsOf("list").length > listBefore, "部分完成也要刷新归档列表");
  assert.ok(page.requestsOf("stats").length > statsBefore, "部分完成也要刷新统计");
});

test("批量确认面板按筛选全量报数，不按被截断的可见条数少报", async (t) => {
  const page = mountPage({
    client,
    handlers: {
      list: (body) => ({
        ok: true,
        value: body.query === "foo"
          ? { items: [archiveItem("a", { title: "甲" })], total: 5 }
          : { items: [archiveItem("a", { title: "甲" }), archiveItem("b", { title: "乙" })], total: 336 },
      }),
    },
  });
  t.after(() => page.unmount());
  await page.flush();

  assert.equal(page.click("全部移入回收站"), true);
  let confirm = findConfirmNode(page);
  let text = page.nodeText(confirm);
  assert.match(text, /归档列表里的全部 336 个会话/);
  assert.match(text, /列表里只显示前 2 条/);
  assert.match(text, /这次会处理筛选范围内的全部 336 个/);
  assert.equal(text.includes("全部 2 个会话"), false, "不得按可见条数 2 报数");
  // 取消后按筛选范围再开一次
  assert.equal(page.click(page.findButton("取消", { root: confirm })), true);
  assert.equal(findConfirmNode(page), null);

  assert.equal(page.change(page.findInput({ ariaLabel: "搜索归档会话" }), "foo"), true);
  page.advanceTimers(150);
  await page.flush();
  const scopeBtn = page.findButton("移走筛选结果");
  assert.ok(scopeBtn);
  assert.equal(scopeBtn.props.title, "把当前搜索结果（5 条）全部移入回收站");
  assert.equal(page.click(scopeBtn), true);
  confirm = findConfirmNode(page);
  text = page.nodeText(confirm);
  assert.match(text, /当前搜索「foo」命中的 5 个会话/);
  assert.match(text, /列表里只显示前 1 条/);
  assert.match(text, /这次会处理筛选范围内的全部 5 个/);
  assert.equal(text.includes("全部 1 个会话"), false);
});

test("列表还在按当前搜索更新时不许确认；响应回来后解锁并更新范围文案", async (t) => {
  const pendingSearch = deferred();
  const page = mountPage({
    client,
    handlers: {
      list: (body) => {
        if (body.query === "foo") return pendingSearch.promise;
        return { ok: true, value: { items: [archiveItem("a", { title: "甲" }), archiveItem("b", { title: "乙" })], total: 2 } };
      },
    },
  });
  t.after(() => page.unmount());
  await page.flush();

  assert.equal(page.change(page.findInput({ ariaLabel: "搜索归档会话" }), "foo"), true);
  page.advanceTimers(150); // 防抖到点，list 请求已发出但未回来
  await page.flush();

  const scopeBtn = page.findButton("移走筛选结果");
  assert.ok(scopeBtn, "query 已生效时就该显示筛选结果按钮");
  assert.equal(page.click(scopeBtn), true);
  let confirm = findConfirmNode(page);
  assert.ok(confirm);
  assert.equal(page.nodeText(confirm).includes("列表还在按当前搜索更新，先等它列完再确认。"), true,
    "列表未跟上当前 query 时必须明说还在更新");
  const wordInput = page.findInput({ ariaLabel: "全部移入回收站确认词" }, { root: confirm });
  assert.equal(wordInput.props.disabled, true, "范围未就绪时确认词输入框必须禁用");
  assert.equal(page.findButton("确认全部移入", { root: confirm }).props.disabled, true);
  assert.equal(page.change(wordInput, "全部移入"), false, "禁用的输入框不接收输入");
  assert.equal(page.findInput({ ariaLabel: "全部移入回收站确认词" }, { root: confirm }).props.value, "");

  // 响应回来：列表已同步到 foo，面板就地变成可确认
  pendingSearch.resolve({ ok: true, value: { items: [archiveItem("a", { title: "甲" })], total: 1 } });
  await page.flush();
  confirm = findConfirmNode(page);
  assert.ok(confirm, "列表同步后确认面板保持打开");
  assert.match(page.nodeText(confirm), /当前搜索「foo」命中的 1 个会话/);
  const syncedInput = page.findInput({ ariaLabel: "全部移入回收站确认词" }, { root: confirm });
  assert.equal(syncedInput.props.disabled, false);
  assert.equal(page.change(syncedInput, "全部移入"), true);
  confirm = findConfirmNode(page);
  assert.equal(page.findButton("确认全部移入", { root: confirm }).props.disabled, false);
});

test("点开批量面板后搜索范围漂移：提示重开、确认被锁，不会按旧条数删新范围", async (t) => {
  const page = mountPage({
    client,
    handlers: {
      list: (body) => ({
        ok: true,
        value: body.query === "foo"
          ? { items: [archiveItem("a", { title: "甲" })], total: 1 }
          : { items: [archiveItem("a", { title: "甲" }), archiveItem("b", { title: "乙" })], total: 2 },
      }),
      "trash/all": () => ({ ok: true, value: { trashed: 1, bytes: 1024, skipped: [], failed: [] } }),
    },
  });
  t.after(() => page.unmount());
  await page.flush();

  // 先打字（query 尚未防抖生效）就点开批量面板：范围钉在当时的空 query
  assert.equal(page.change(page.findInput({ ariaLabel: "搜索归档会话" }), "foo"), true);
  assert.equal(page.click("全部移入回收站"), true);
  let confirm = findConfirmNode(page);
  assert.ok(confirm);
  assert.match(page.nodeText(confirm), /归档列表里的全部 2 个会话/);
  const wordInput = page.findInput({ ariaLabel: "全部移入回收站确认词" }, { root: confirm });
  assert.equal(page.change(wordInput, "全部移入"), true);
  confirm = findConfirmNode(page);
  assert.equal(page.findButton("确认全部移入", { root: confirm }).props.disabled, false);

  // 防抖到点 -> query 变成 foo，列表刷新完成 -> 与钉下的范围不一致
  page.advanceTimers(150);
  await page.flush();
  confirm = findConfirmNode(page);
  assert.ok(confirm, "范围漂移时面板保持打开并给出可执行提示");
  assert.equal(page.nodeText(confirm).includes("搜索范围已经变了（现在搜的是「foo」）。关掉这个面板，按新的范围重新打开。"), true);
  const lockedInput = page.findInput({ ariaLabel: "全部移入回收站确认词" }, { root: confirm });
  assert.equal(lockedInput.props.disabled, true, "范围漂移后确认词输入框必须禁用");
  const lockedConfirm = page.findButton("确认全部移入", { root: confirm });
  assert.equal(lockedConfirm.props.disabled, true, "范围漂移后确认按钮必须禁用");
  assert.equal(page.click(lockedConfirm), false);
  await page.flush();
  assert.equal(page.requestsOf("trash/all").length, 0, "范围不一致时绝不能发出删除请求");

  // 关掉面板，按新范围重新打开后才可确认
  assert.equal(page.click(page.findButton("取消", { root: confirm })), true);
  assert.equal(findConfirmNode(page), null);
  assert.equal(page.click("移走筛选结果"), true);
  confirm = findConfirmNode(page);
  assert.match(page.nodeText(confirm), /当前搜索「foo」命中的 1 个会话/);
  const newInput = page.findInput({ ariaLabel: "全部移入回收站确认词" }, { root: confirm });
  assert.equal(page.change(newInput, "全部移入"), true);
  confirm = findConfirmNode(page);
  assert.equal(page.click(page.findButton("确认全部移入", { root: confirm })), true);
  await page.flush();
  const requests = page.requestsOf("trash/all");
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0].body, { confirm: true, stopActivity: false, query: "foo" });
});

// ---- 详情事件数：近似值必须带 ≥ ----

test("近似事件数必须显示成「≥N」，精确事件数显示「事件 N 条」", async (t) => {
  const page = mountPage({
    client,
    handlers: {
      list: () => ({
        ok: true,
        value: {
          items: [
            archiveItem("s-approx", { title: "近似会话" }),
            archiveItem("s-exact", { title: "精确会话" }),
          ],
          total: 2,
        },
      }),
      detail: (body) => {
        if (body.sessionId === "s-approx") {
          return { ok: true, value: { firstUserMessage: "近似正文", eventCount: 5, eventCountExact: false } };
        }
        return { ok: true, value: { firstUserMessage: "精确正文", eventCount: 7, eventCountExact: true } };
      },
    },
  });
  t.after(() => page.unmount());
  await page.flush();

  const rowMain = (id) => page.find((node) => node.props?.role === "button"
    && node.props["aria-controls"] === "dam-detail-" + id);
  assert.equal(page.click(rowMain("s-approx")), true);
  await page.flush();
  let text = page.text();
  assert.match(text, /事件 ≥5 条/);
  assert.equal(text.includes("事件 5 条"), false, "下界不得当成准确值印成「事件 5 条」");
  assert.match(text, /近似正文/);

  // 收起近似行，展开精确行
  assert.equal(page.click(rowMain("s-approx")), true);
  assert.equal(page.click(rowMain("s-exact")), true);
  await page.flush();
  text = page.text();
  assert.match(text, /事件 7 条/);
  assert.equal(text.includes("事件 ≥7 条"), false);
  assert.match(text, /精确正文/);
});
