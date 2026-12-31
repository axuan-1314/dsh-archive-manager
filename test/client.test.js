// 浏览器半的纯函数测试。
//
// client.js 是挂在 window.__ModuleLoader__ 上的浏览器模块，不能直接 import。
// 加载器（假 window + 最小 react 桩）已收敛到 ./client-loader.js，三个测试
// 文件共用同一份 —— 桩件一旦不同步，测试就会开始验证不同的模块。
//
// 这里验的是：
//   - 时间/字节的边界（0、负数、未来时间、超大值）
//   - 标题回落（这是与后端 hasTitle 契约的接缝，实测有 5 条空会话走这条路）
//   - 破坏性文案里的「释放字节数」不得编造
import assert from "node:assert/strict";
import { test } from "node:test";
import { loadClient, mountPage } from "./client-loader.js";

const client = await loadClient({ render: true });
const pure = client.__pure;

test("client 导出 apply/inject，且 inject 只声明 slots", () => {
  assert.equal(typeof client.apply, "function");
  assert.deepEqual(client.inject, ["slots"]);
  assert.equal(typeof pure, "object");
});

test("formatBytes 处理 0/负数/超大值", () => {
  assert.equal(pure.formatBytes(0), "0 B");
  assert.equal(pure.formatBytes(512), "512 B");
  assert.match(pure.formatBytes(1024), /1(\.0)? KB/);
  assert.match(pure.formatBytes(1536), /1\.5 KB/);
  assert.match(pure.formatBytes(1048576), /1(\.0)? MB/);
  // 负数与非法值不得印出 "-3 B" 之类的东西
  const negative = pure.formatBytes(-5);
  assert.equal(typeof negative, "string");
  assert.equal(negative.includes("-"), false, `负数不该保留负号：${negative}`);
  const nan = pure.formatBytes(undefined);
  assert.equal(typeof nan, "string");
  assert.equal(nan.includes("NaN"), false);
});

test("formatRelative 覆盖边界：0/未来/刚刚/分钟/小时/天/超 30 天", () => {
  const now = 1_700_000_000_000;
  assert.equal(pure.formatRelative(0, now), "时间未知");
  assert.equal(pure.formatRelative(null, now), "时间未知");
  assert.equal(pure.formatRelative(now, now), "刚刚");
  // 未来时间（时钟漂移）按「刚刚」，不印负数
  assert.equal(pure.formatRelative(now + 60_000, now), "刚刚");
  assert.equal(pure.formatRelative(now - 5 * 60_000, now), "5 分钟前");
  assert.equal(pure.formatRelative(now - 3 * 3_600_000, now), "3 小时前");
  assert.equal(pure.formatRelative(now - 4 * 86_400_000, now), "4 天前");
  // 超过 30 天给日期而不是「87 天前」
  const old = pure.formatRelative(now - 90 * 86_400_000, now);
  assert.match(old, /^\d{4}-\d{2}-\d{2}$/, `应为日期形态，实际 ${old}`);
});

test("formatDateTime 输出稳定形态", () => {
  const text = pure.formatDateTime(1_700_000_000_000);
  assert.match(text, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
  // 非法输入不该印 NaN
  for (const bad of [0, null, undefined, "x"]) {
    const out = pure.formatDateTime(bad);
    assert.equal(typeof out, "string");
    assert.equal(out.includes("NaN"), false, `formatDateTime(${JSON.stringify(bad)}) => ${out}`);
  }
});

test("shortId 截断长 id 但保留头尾", () => {
  assert.equal(pure.shortId("short"), "short");
  const long = "session-12345678-90ab-cdef-1234-567890abcdef";
  const short = pure.shortId(long);
  assert.equal(short.length < long.length, true);
  assert.equal(short.startsWith("session-"), true);
  assert.equal(short.includes("…"), true);
  assert.equal(pure.shortId(null), "");
});

test("titleOf 优先用真标题", () => {
  assert.equal(pure.titleOf({ sessionId: "s1", title: "我的会话", hasTitle: true }), "我的会话");
});

test("titleOf 对 hasTitle=false 标注无标题而非把 uuid 当标题", () => {
  const id = "session-11111111-2222-3333-4444-555555555555";
  const out = pure.titleOf({ sessionId: id, title: id, hasTitle: false });
  assert.equal(out.includes("无标题"), true, `实际 ${out}`);
  assert.equal(out.includes(id), false, "完整 uuid 不该作为标题印出");
  // 回收站条目用 trashedId
  const trashed = pure.titleOf({ trashedId: id, title: id, hasTitle: false });
  assert.equal(trashed.includes("无标题"), true);
});

test("titleOf 在缺标题且未标 hasTitle 时回落到 id", () => {
  assert.equal(pure.titleOf({ sessionId: "session-abc", title: "" }), "session-abc");
  assert.equal(pure.titleOf({ trashedId: "session-xyz", title: "" }), "session-xyz");
  assert.equal(pure.titleOf({}), "（无标题会话）");
  assert.equal(pure.titleOf(null), "（无标题会话）");
});

test("countText 在非法值上回落而不是印 NaN", () => {
  assert.equal(pure.countText(5, "—"), "5");
  assert.equal(pure.countText(0, "—"), "0");
  assert.equal(pure.countText(-1, "—"), "—");
  assert.equal(pure.countText(undefined, "—"), "—");
  assert.equal(pure.countText("abc", "—"), "—");
});

test("releasedText 不编造字节数", () => {
  // 有数字才报，没数字要明说没拿到
  assert.match(pure.releasedText(2048), /2(\.0)? KB/);
  assert.match(pure.releasedText(undefined), /未由后端回报/);
  assert.match(pure.releasedText(-1), /未由后端回报/);
});

test("客户端所有 API 请求路径都是相对路径（不带前导斜杠）且统一 POST JSON", async (t) => {
  const item = {
    sessionId: "s1",
    title: "会话一",
    hasTitle: true,
    hasLog: true,
    bytes: 1024,
    updatedAt: Date.now() - 60_000,
    cwd: "D:\\proj",
  };
  const page = mountPage({
    client,
    handlers: {
      list: () => ({ ok: true, value: { items: [item], total: 1 } }),
      "trash/list": () => ({
        ok: true,
        value: {
          entries: [{
            trashedId: "t1",
            sessionId: "s-t1",
            title: "回收项",
            hasTitle: true,
            bytes: 1024,
            deletedAt: Date.now() - 60_000,
            cwd: "D:\\proj",
          }],
          totalBytes: 1024,
        },
      }),
      detail: () => ({ ok: true, value: { firstUserMessage: "正文", eventCount: 1, eventCountExact: true } }),
      restore: () => ({ ok: true, value: {} }),
    },
  });
  t.after(() => page.unmount());
  await page.flush();

  // 触发读端点（list/stats/trash/list/detail）与写端点（restore），检查实际 fetch 的 URL
  assert.equal(page.click(page.findByRole("tab", { name: "回收站" })), true);
  await page.flush();
  assert.equal(page.click(page.findByRole("tab", { name: "归档" })), true);
  await page.flush();
  const rowMain = page.find((node) => node.props?.role === "button"
    && node.props["aria-controls"] === "dam-detail-s1");
  assert.equal(page.click(rowMain), true);
  await page.flush();
  assert.equal(page.click(page.findButton("恢复")), true);
  assert.equal(page.click(page.findButton("确认恢复")), true);
  await page.flush();

  const endpoints = new Set(page.requests.map((record) => record.endpoint));
  for (const expected of ["list", "stats", "trash/list", "detail", "restore"]) {
    assert.equal(endpoints.has(expected), true, `行为路径必须实际请求到 ${expected}`);
  }
  assert.ok(page.requests.length >= 5);
  for (const record of page.requests) {
    assert.equal(record.url.startsWith("/"), false, `API 路径不能带前导斜杠：${record.url}`);
    assert.equal(record.url, "api/dsh-archive-manager/" + record.endpoint,
      "所有请求必须由同一个相对 API_PREFIX 拼出");
    assert.equal(record.method, "POST", "所有 API 都必须 POST");
    assert.equal(record.headers["content-type"], "application/json");
  }
});
