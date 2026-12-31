// 「清理孤儿记录」与回收站回执的前端行为验收：
// 缺日志行的「清理记录」、常驻批量入口、两条清理路径的请求体、清理回执播报、
// 确认文案、归档空态指向回收站、永久删除/清空回收站的记录摘除回执、
// 批量软删缺日志跳过提示。
//
// 全部用 mountPage 运行时（真实 hook + 可控 fetch + fake document）验证；
// 不再依赖源码切片或正则。
import assert from "node:assert/strict";
import { test } from "node:test";
import { loadClient, mountPage, walk } from "./client-loader.js";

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

async function switchToTrash(page) {
  const tab = page.findByRole("tab", { name: "回收站" });
  assert.ok(tab, "必须能找到回收站 tab");
  assert.equal(page.click(tab), true);
  await page.flush();
}

async function openBatchOrphansConfirm(page) {
  const button = page.findButton("清理孤儿记录");
  assert.ok(button, "归档工具栏必须有「清理孤儿记录」按钮");
  assert.equal(page.click(button), true);
  const confirm = findConfirmNode(page);
  assert.ok(confirm, "点击「清理孤儿记录」后必须出现批量确认面板");
  return confirm;
}

async function openSingleOrphansConfirm(page, title) {
  const row = findRow(page, title);
  assert.ok(row, "必须能找到缺日志行：" + title);
  const button = page.findButton("清理记录", { root: row });
  assert.ok(button, "缺日志行必须有「清理记录」按钮");
  assert.equal(page.click(button), true);
  const confirm = findConfirmNode(page);
  assert.ok(confirm, "点击「清理记录」后必须出现单条确认条");
  return confirm;
}

test("缺日志的行给的是「清理记录」，行内不再按 inTrash 分流", async (t) => {
  const page = mountPage({
    client,
    handlers: {
      list: () => ({
        ok: true,
        value: {
          items: [
            archiveItem("s-orphan", { title: "孤儿会话", hasLog: false, bytes: 0 }),
            archiveItem("s-normal", { title: "正常会话", inTrash: true }),
          ],
          total: 2,
        },
      }),
      "orphans/remove": () => ({ ok: true, value: { removed: [{ sessionId: "s-orphan" }], skipped: [], failed: [] } }),
    },
  });
  t.after(() => page.unmount());
  await page.flush();

  assert.equal(page.text().includes("回收站中"), false, "不再出现「回收站中」徽标/按钮文案");

  const orphanRow = findRow(page, "孤儿会话");
  const normalRow = findRow(page, "正常会话");
  assert.ok(orphanRow && normalRow);

  // 缺日志行：恢复禁用 + 清理记录可点；没有「移入回收站」
  const orphanRestore = page.findByAriaLabel("恢复「孤儿会话」", { root: orphanRow });
  assert.ok(orphanRestore);
  assert.equal(page.nodeText(orphanRestore), "恢复");
  assert.equal(orphanRestore.props.disabled, true);
  const cleanBtn = page.findByAriaLabel("清理记录「孤儿会话」", { root: orphanRow });
  assert.ok(cleanBtn);
  assert.equal(page.nodeText(cleanBtn), "清理记录");
  assert.equal(cleanBtn.props.disabled, false);
  assert.match(String(cleanBtn.props.title), /只能从归档集合移除/);
  assert.equal(page.findButton("移入回收站", { root: orphanRow }), null, "缺日志行不提供「移入回收站」");

  // 正常行（即使 inTrash=true）：仍是「移入回收站」，没有「清理记录」
  const normalTrash = page.findByAriaLabel("移入回收站「正常会话」", { root: normalRow });
  assert.ok(normalTrash);
  assert.equal(page.nodeText(normalTrash), "移入回收站");
  assert.equal(page.findButton("清理记录", { root: normalRow }), null);
  const normalRestore = page.findByAriaLabel("恢复「正常会话」", { root: normalRow });
  assert.equal(normalRestore.props.disabled, false);

  // 点「清理记录」打开的是单条清理确认条；确认后只发这一个 sessionId
  const confirm = await openSingleOrphansConfirm(page, "孤儿会话");
  assert.match(page.nodeText(confirm), /把「孤儿会话」这条日志缺失的记录清掉？/);
  assert.equal(page.click(page.findButton("确认清理", { root: confirm })), true);
  await page.flush();
  const requests = page.requestsOf("orphans/remove");
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0].body, { sessionId: "s-orphan", confirm: true });
  assert.equal(findConfirmNode(page), null);
});

test("工具栏有常驻的批量入口，且不受当前搜索结果影响", async (t) => {
  const page = mountPage({
    client,
    handlers: {
      list: () => ({ ok: true, value: { items: [], total: 0 } }),
    },
  });
  t.after(() => page.unmount());
  await page.flush();

  let button = page.findButton("清理孤儿记录");
  assert.ok(button, "空列表时工具栏也必须有一个「清理孤儿记录」按钮");
  assert.equal(button.props.disabled, false, "空闲时批量入口必须可点");
  assert.match(String(button.props.title), /只摘索引，不搬文件、不进回收站/);
  assert.equal(page.click(button), true);
  assert.ok(findConfirmNode(page));
  assert.equal(page.click(page.findButton("取消", { root: findConfirmNode(page) })), true);

  // 搜索无结果也不影响入口
  assert.equal(page.change(page.findInput({ ariaLabel: "搜索归档会话" }), "zzz"), true);
  page.advanceTimers(150);
  await page.flush();
  assert.equal(page.text().includes("没有匹配的归档会话"), true);
  button = page.findButton("清理孤儿记录");
  assert.ok(button);
  assert.equal(button.props.disabled, false);
  assert.equal(page.click(button), true);
  assert.ok(findConfirmNode(page), "搜索无结果时仍可打开批量清理面板");
});

test("批量清理只发 all:true，单条清理只发 sessionId", async (t) => {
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
      "orphans/remove": () => ({ ok: true, value: { removed: [], skipped: [], failed: [] } }),
    },
  });
  t.after(() => page.unmount());
  await page.flush();

  let confirm = await openBatchOrphansConfirm(page);
  assert.equal(page.click(page.findButton("确认清理", { root: confirm })), true);
  await page.flush();
  assert.equal(page.requestsOf("orphans/remove").length, 1);
  assert.deepEqual(page.requestsOf("orphans/remove")[0].body, { all: true, confirm: true });
  assert.deepEqual(Object.keys(page.requestsOf("orphans/remove")[0].body).sort(), ["all", "confirm"]);
  assert.equal(Object.prototype.hasOwnProperty.call(page.requestsOf("orphans/remove")[0].body, "sessionIds"), false,
    "不得把前端可见 id 列表发给后端当清理名单");
  assert.equal(findConfirmNode(page), null);

  // 列表已刷新，单条入口仍可用
  confirm = await openSingleOrphansConfirm(page, "孤儿会话");
  assert.equal(page.click(page.findButton("确认清理", { root: confirm })), true);
  await page.flush();
  const requests = page.requestsOf("orphans/remove");
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[1].body, { sessionId: "s-orphan", confirm: true });
  assert.deepEqual(Object.keys(requests[1].body).sort(), ["confirm", "sessionId"]);
  assert.equal(Object.prototype.hasOwnProperty.call(requests[1].body, "all"), false, "单条清理不得带 all");
  assert.equal(findConfirmNode(page), null);
});

test("清理回执按真值播报：空结果、部分失败、全成功分开说并刷新", async (t) => {
  const page = mountPage({
    client,
    handlers: {
      list: () => ({
        ok: true,
        value: { items: [archiveItem("s-orphan", { title: "孤儿会话", hasLog: false, bytes: 0 })], total: 1 },
      }),
      "orphans/remove": () => ({ ok: true, value: { removed: [], skipped: [], failed: [] } }),
    },
  });
  t.after(() => page.unmount());
  await page.flush();

  // 1) 零结果：说「当前没有」，不能报「已清理 0 条」
  let confirm = await openBatchOrphansConfirm(page);
  assert.equal(page.click(page.findButton("确认清理", { root: confirm })), true);
  await page.flush();
  assert.equal(findConfirmNode(page), null);
  let toast = findToast(page);
  assert.ok(toast);
  assert.match(classList(toast).join(" "), /dam-toastOk/);
  assert.equal(page.nodeText(toast), "当前没有日志缺失的记录，归档集合与工作区槽位都没有改动");
  assert.equal(page.text().includes("已清理 0 条"), false);

  // 2) 部分失败/跳过：不关面板、就地错误 + 错误 toast + 刷新
  page.on("orphans/remove", () => ({
    ok: true,
    value: {
      removed: [{ sessionId: "x" }],
      skipped: [{ reason: "in-trash" }, { reason: "other" }],
      failed: [{ message: "权限不足" }],
    },
  }));
  const listBeforePartial = page.requestsOf("list").length;
  confirm = await openBatchOrphansConfirm(page);
  assert.equal(page.click(page.findButton("确认清理", { root: confirm })), true);
  await page.flush();
  confirm = findConfirmNode(page);
  assert.ok(confirm, "部分完成不得关闭面板（就地错误要留在视野里）");
  const errorRow = findErrorRow(page, confirm);
  assert.ok(errorRow);
  assert.equal(page.nodeText(errorRow),
    "已清理 1 条；1 条没摘掉（第一条原因：权限不足）；1 条的负载还在回收站（先从回收站还原或永久删除）；" +
    "1 条此刻已经不是缺日志条目（未改动）。");
  toast = findToast(page);
  assert.ok(toast);
  assert.match(classList(toast).join(" "), /dam-toastErr/);
  assert.equal(page.nodeText(toast), "清理未完全完成：已清理 1 条");
  assert.ok(page.requestsOf("list").length > listBeforePartial, "部分完成也要按盘上真值刷新");
  assert.equal(page.click(page.findButton("取消", { root: confirm })), true);
  assert.equal(findConfirmNode(page), null);

  // 3) 全成功：关面板 + 成功 toast 带实际条数与结果说明 + 刷新
  page.on("orphans/remove", () => ({
    ok: true,
    value: { removed: [{ sessionId: "a" }, { sessionId: "b" }], skipped: [], failed: [] },
  }));
  const listBeforeOk = page.requestsOf("list").length;
  confirm = await openBatchOrphansConfirm(page);
  assert.equal(page.click(page.findButton("确认清理", { root: confirm })), true);
  await page.flush();
  assert.equal(findConfirmNode(page), null);
  toast = findToast(page);
  assert.ok(toast);
  assert.match(classList(toast).join(" "), /dam-toastOk/);
  assert.equal(page.nodeText(toast),
    "已清理 2 条日志缺失的记录（归档集合与工作区槽位都已摘掉；不进回收站，也没有还原入口）");
  assert.ok(page.requestsOf("list").length > listBeforeOk);
});

test("清理确认文案说明只摘索引，回收站中的归档会话由回收站处理", async (t) => {
  const page = mountPage({
    client,
    handlers: {
      list: () => ({
        ok: true,
        value: { items: [archiveItem("s-orphan", { title: "孤儿会话", hasLog: false, bytes: 0 })], total: 1 },
      }),
    },
  });
  t.after(() => page.unmount());
  await page.flush();

  // 单条确认
  let confirm = await openSingleOrphansConfirm(page, "孤儿会话");
  let text = page.nodeText(confirm);
  assert.match(text, /它磁盘上没有会话日志，所以这个操作不搬文件、不进回收站，也没有还原入口。/);
  assert.match(text, /清理会同时摘掉归档集合里的 id 和工作区里残留的槽位；/);
  assert.match(text, /回收站里的归档会话不出现在本列表，请到回收站还原或永久删除。/);
  assert.ok(page.findButton("确认清理", { root: confirm }), "单条确认按钮保持「确认清理」");
  assert.equal(page.findButton("确认永久删除", { root: confirm }), null);
  assert.equal(page.text().includes("会一并永久删除回收站里的会话文件"), false,
    "清理孤儿文案不得承诺删除回收站负载");
  assert.equal(page.click(page.findButton("取消", { root: confirm })), true);

  // 批量确认
  confirm = await openBatchOrphansConfirm(page);
  text = page.nodeText(confirm);
  assert.match(text, /只摘索引：不搬文件、不写回收站、也没有还原入口/);
  assert.match(text, /已移入回收站的归档会话不在本列表显示，/);
  assert.match(text, /请到回收站还原或永久删除。/);
  assert.ok(page.findButton("确认清理", { root: confirm }));
  assert.equal(page.findButton("确认永久删除", { root: confirm }), null);
});

test("归档列表空态在回收站有条目时指向回收站，不误报「还没有归档」", async (t) => {
  const page = mountPage({
    client,
    handlers: {
      list: () => ({ ok: true, value: { items: [], total: 0 } }),
      stats: () => ({ ok: true, value: { archived: 0, trashed: 3, trashBytes: 1024, totalSessions: 3 } }),
    },
  });
  await page.flush();

  let text = page.text();
  assert.match(text, /没有可显示的归档会话/);
  assert.match(text, /回收站里有 3 条会话：已移入回收站的归档会话只在「回收站」页显示，可到那里还原或永久删除。/);
  assert.equal(text.includes("还没有归档的会话"), false, "归档全在回收站时不得误报还没有归档");

  // 搜索无结果 → 文案换成搜索空态
  assert.equal(page.change(page.findInput({ ariaLabel: "搜索归档会话" }), "zzz"), true);
  page.advanceTimers(150);
  await page.flush();
  text = page.text();
  assert.match(text, /没有匹配的归档会话/);
  assert.match(text, /换个关键词试试：搜索覆盖标题、目录与工作区名（不搜会话正文）。/);

  page.unmount();

  // 回收站也为空 → 才是真的「还没有归档的会话」
  const page2 = mountPage({
    client,
    handlers: {
      list: () => ({ ok: true, value: { items: [], total: 0 } }),
      stats: () => ({ ok: true, value: { archived: 0, trashed: 0, trashBytes: 0, totalSessions: 0 } }),
    },
  });
  t.after(() => page2.unmount());
  await page2.flush();
  const text2 = page2.text();
  assert.match(text2, /还没有归档的会话/);
  assert.match(text2, /在 DSH 里把会话归档后，它们会出现在这里；恢复只改归档集合，不动磁盘文件。/);
  assert.equal(text2.includes("回收站里有"), false);
});

test("永久删除回执：archiveRemoved 成功文案与 cleanup 失败指路「清理孤儿记录」", async (t) => {
  // 1) 成功：payload.recordCleanup.archiveRemoved=true → 文案说明一并摘除
  const page = mountPage({
    client,
    handlers: {
      "trash/list": () => ({ ok: true, value: { entries: [trashEntry("t1", { title: "回收项甲" })], totalBytes: 1024 } }),
      "trash/purge": () => ({
        ok: true,
        value: { bytes: 2048, recordCleanup: { archiveRemoved: true, slotsDetached: ["ws1"] } },
      }),
    },
  });
  await switchToTrash(page);
  let row = findRow(page, "回收项甲");
  const purgeBtn = page.findByAriaLabel("永久删除「回收项甲」", { root: row });
  assert.ok(purgeBtn);
  assert.equal(page.click(purgeBtn), true);
  let confirm = findConfirmNode(page);
  assert.ok(confirm);
  const listBefore = page.requestsOf("list").length;
  assert.equal(page.click(page.findButton("永久删除", { root: confirm })), true);
  await page.flush();

  assert.equal(page.requestsOf("trash/purge").length, 1);
  assert.deepEqual(page.requestsOf("trash/purge")[0].body, { trashedId: "t1" });
  assert.equal(findConfirmNode(page), null);
  let toast = findToast(page);
  assert.ok(toast);
  assert.match(classList(toast).join(" "), /dam-toastOk/);
  assert.equal(page.nodeText(toast), "已永久删除「回收项甲」，释放 2.0 KB；对应的归档记录与工作区槽位已一并摘除");
  assert.ok(page.requestsOf("list").length > listBefore, "永久删除后必须刷新列表");
  page.unmount();

  // 2) 部分失败：cleanup.error 非 null → 错误 toast 说明记录未摘除并指路
  const page2 = mountPage({
    client,
    handlers: {
      "trash/list": () => ({ ok: true, value: { entries: [trashEntry("t2", { title: "回收项乙" })], totalBytes: 1024 } }),
      "trash/purge": () => ({
        ok: true,
        value: {
          bytes: 4096,
          recordCleanup: {
            archiveRemoved: false,
            slotsDetached: [],
            error: { code: "no-registry", message: "registry 不可用" },
          },
        },
      }),
    },
  });
  t.after(() => page2.unmount());
  await switchToTrash(page2);
  row = findRow(page2, "回收项乙");
  assert.equal(page2.click(page2.findByAriaLabel("永久删除「回收项乙」", { root: row })), true);
  confirm = findConfirmNode(page2);
  const listBefore2 = page2.requestsOf("list").length;
  assert.equal(page2.click(page2.findButton("永久删除", { root: confirm })), true);
  await page2.flush();

  toast = findToast(page2);
  assert.ok(toast);
  assert.match(classList(toast).join(" "), /dam-toastErr/);
  assert.equal(page2.nodeText(toast),
    "已永久删除「回收项乙」，释放 4.0 KB；但对应的归档记录与工作区槽位没能一并摘除（registry 不可用）。" +
    "请到归档页点「清理孤儿记录」收尾");
  assert.ok(page2.requestsOf("list").length > listBefore2);
});

async function confirmEmptyTrash(page, confirm) {
  const wordInput = page.findInput({ ariaLabel: "清空回收站确认词" }, { root: confirm });
  assert.ok(wordInput, "清空回收站确认面板必须有确认词输入框");
  assert.equal(page.change(wordInput, "清空"), true);
  const nextConfirm = findConfirmNode(page);
  assert.equal(page.click(page.findButton("永久删除全部", { root: nextConfirm })), true);
  await page.flush();
}

test("清空回收站回执：记录摘除失败、全成功、部分失败分别如实播报", async (t) => {
  // 1) 负载全删但记录没摘除 → 错误 toast 指路清理孤儿记录
  const page = mountPage({
    client,
    handlers: {
      "trash/list": () => ({ ok: true, value: { entries: [trashEntry("t1", { title: "回收项甲" })], totalBytes: 1024 } }),
      "trash/empty": () => ({
        ok: true,
        value: { deleted: 1, bytes: 1024, failed: [], recordCleanups: [], recordCleanupFailed: [{ message: "no-registry" }] },
      }),
    },
  });
  await switchToTrash(page);
  assert.equal(page.click("清空回收站"), true);
  let confirm = findConfirmNode(page);
  assert.ok(confirm);
  const listBefore = page.requestsOf("list").length;
  await confirmEmptyTrash(page, confirm);
  assert.equal(page.requestsOf("trash/empty").length, 1);
  assert.deepEqual(page.requestsOf("trash/empty")[0].body, { confirm: true });
  assert.equal(findConfirmNode(page), null);
  let toast = findToast(page);
  assert.ok(toast);
  assert.match(classList(toast).join(" "), /dam-toastErr/);
  assert.equal(page.nodeText(toast),
    "回收站已清空：1 个会话，释放 1.0 KB；但有 1 条归档记录与工作区槽位没能一并摘除（第一条原因：no-registry）。" +
    "请到归档页点「清理孤儿记录」收尾");
  assert.ok(page.requestsOf("list").length > listBefore);
  page.unmount();

  // 2) 全成功：报同步摘除的记录数
  const page2 = mountPage({
    client,
    handlers: {
      "trash/list": () => ({
        ok: true,
        value: { entries: [trashEntry("t1", { title: "回收项甲" }), trashEntry("t2", { title: "回收项乙" })], totalBytes: 2048 },
      }),
      "trash/empty": () => ({
        ok: true,
        value: {
          deleted: 3,
          bytes: 4096,
          failed: [],
          recordCleanups: [{ archiveRemoved: true }, { archiveRemoved: true }],
          recordCleanupFailed: [],
        },
      }),
    },
  });
  await switchToTrash(page2);
  assert.equal(page2.click("清空回收站"), true);
  confirm = findConfirmNode(page2);
  await confirmEmptyTrash(page2, confirm);
  assert.equal(findConfirmNode(page2), null);
  toast = findToast(page2);
  assert.ok(toast);
  assert.match(classList(toast).join(" "), /dam-toastOk/);
  assert.equal(page2.nodeText(toast), "已清空回收站：3 个会话，释放 4.0 KB；同步摘除 2 条归档记录与工作区槽位");
  page2.unmount();

  // 3) 部分失败：已删 N 个 + 剩余 + 记录没摘除，两个原因都报
  const page3 = mountPage({
    client,
    handlers: {
      "trash/list": () => ({ ok: true, value: { entries: [trashEntry("t1", { title: "回收项甲" })], totalBytes: 1024 } }),
      "trash/empty": () => ({
        ok: true,
        value: {
          deleted: 1,
          bytes: 1024,
          failed: [{ message: "文件被占用" }],
          recordCleanups: [],
          recordCleanupFailed: [{ message: "no-registry" }],
        },
      }),
    },
  });
  t.after(() => page3.unmount());
  await switchToTrash(page3);
  assert.equal(page3.click("清空回收站"), true);
  confirm = findConfirmNode(page3);
  await confirmEmptyTrash(page3, confirm);
  assert.equal(findConfirmNode(page3), null);
  toast = findToast(page3);
  assert.ok(toast);
  assert.match(classList(toast).join(" "), /dam-toastErr/);
  assert.equal(page3.nodeText(toast),
    "清空回收站部分失败：已删除 1 个会话（释放 1.0 KB），还有 1 个没删掉。第一条原因：文件被占用。" +
    "另有 1 条已删负载的归档记录没能摘除（第一条原因：no-registry），请点「清理孤儿记录」收尾");
});

test("批量软删跳过的缺日志条目，提示指向「清理孤儿记录」入口", async (t) => {
  const page = mountPage({
    client,
    handlers: {
      list: () => ({
        ok: true,
        value: { items: [archiveItem("a", { title: "甲会话" }), archiveItem("b", { title: "乙会话" })], total: 2 },
      }),
      "trash/all": () => ({
        ok: true,
        value: { trashed: 1, bytes: 1024, skipped: [{ reason: "no-log" }], failed: [] },
      }),
    },
  });
  t.after(() => page.unmount());
  await page.flush();

  assert.equal(page.click("全部移入回收站"), true);
  let confirm = findConfirmNode(page);
  const wordInput = page.findInput({ ariaLabel: "全部移入回收站确认词" }, { root: confirm });
  assert.equal(page.change(wordInput, "全部移入"), true);
  confirm = findConfirmNode(page);
  assert.equal(page.click(page.findButton("确认全部移入", { root: confirm })), true);
  await page.flush();

  confirm = findConfirmNode(page);
  assert.ok(confirm, "有缺日志跳过时面板保持打开并就地说明");
  const errorRow = findErrorRow(page, confirm);
  assert.ok(errorRow);
  assert.match(page.nodeText(errorRow), /1 条磁盘上没有日志，已跳过（请点右上角「清理孤儿记录」一次清掉）/);
  const toast = findToast(page);
  assert.ok(toast);
  assert.equal(page.nodeText(toast), "全部移入未完全成功：已移入 1 条，另有 1 条没动");
});
