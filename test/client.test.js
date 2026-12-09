// 浏览器半的纯函数测试。
//
// client.js 是挂在 window.__ModuleLoader__ 上的浏览器模块，不能直接 import。
// 加载器（假 window + 最小 react 桩）位于 ./client-loader.js，三个测试
// 文件共用同一份 —— 桩件一旦不同步，测试就会开始验证不同的模块。
//
// 这里验的是：
//   - 时间/字节的边界（0、负数、未来时间、超大值）
//   - 标题回落（这是与后端 hasTitle 契约的接缝，无标题的空会话会走这条路）
//   - 破坏性文案里的「释放字节数」不得编造
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { loadClient } from "./client-loader.js";

const client = await loadClient();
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
  const id = "session-c33c1ae9-d129-424c-925b-fc2e94b3e94e";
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

test("客户端所有 API 路径都是相对路径（不带前导斜杠）", async () => {
  const source = await readFile(join(import.meta.dirname, "..", "client.js"), "utf8");
  // fetch 目标必须由 API_PREFIX 拼出，且前缀是相对的
  const prefixMatch = source.match(/const API_PREFIX = "([^"]+)"/);
  assert.ok(prefixMatch !== null, "必须声明 API_PREFIX");
  assert.equal(prefixMatch[1].startsWith("/"), false, `API_PREFIX 不能带前导斜杠：${prefixMatch[1]}`);
  assert.equal(prefixMatch[1].endsWith("/"), true, "API_PREFIX 必须以斜杠结尾");
  // 不得出现硬编码的绝对 API 路径
  assert.equal(/fetch\("\/api\//.test(source), false, "不得硬编码 /api/ 绝对路径");
});
