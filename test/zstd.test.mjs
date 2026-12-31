// 多帧 zstd 解压与 JSONL 解析的单测。
//
// 这两个点是本插件最容易静默出错的地方：帧切错会得到"看起来正常"的残缺
// 事件流（只解第一帧），而日志尾部截断又必须容忍。所以这里既验证完整
// 往返，也验证容错边界。
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import zlib from "node:zlib";
import {
  decompressCompleteFrames,
  decompressMultiFrame,
  firstUserText,
  frameOffsets,
  readJsonlZstd,
  readJsonlZstdPrefix,
} from "../lib/zstd.js";
import { encodeFrames, sessionLines } from "./helpers.js";

const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

test("frameOffsets 找出全部帧起点", () => {
  const parts = [
    zlib.zstdCompressSync(Buffer.from("aaa")),
    zlib.zstdCompressSync(Buffer.from("bbb")),
    zlib.zstdCompressSync(Buffer.from("ccc")),
  ];
  const buf = Buffer.concat(parts);
  const offsets = frameOffsets(buf);
  assert.equal(offsets.length, 3);
  assert.equal(offsets[0], 0);
  // 第 2/3 帧起点应与拼接长度吻合
  assert.equal(offsets[1], parts[0].length);
  assert.equal(offsets[2], parts[0].length + parts[1].length);
});

test("decompressMultiFrame 完整还原多帧内容（而非只解第一帧）", () => {
  const text = "line-one\nline-two\nline-three\n";
  const frames = [
    zlib.zstdCompressSync(Buffer.from("line-one\n")),
    zlib.zstdCompressSync(Buffer.from("line-two\n")),
    zlib.zstdCompressSync(Buffer.from("line-three\n")),
  ];
  const out = decompressMultiFrame(Buffer.concat(frames)).toString("utf8");
  assert.equal(out, text);
  // 内置 API 的行为随运行时变：写下这条测试时 zstdDecompressSync 只给第一帧；
  // 2026-12-13 在系统 Node 26.15.1 与桌面端 Electron 44.11.5（Node 24.22.3）上验证：两个 API 都能解全部帧。
  // 自己切帧不依赖它——两种行为下上面那条断言都必须成立。
  const builtin = zlib.zstdDecompressSync(Buffer.concat(frames)).toString("utf8");
  assert.ok(builtin === "line-one\n" || builtin === text, `zstdDecompressSync 出现了未知的第三种行为：${JSON.stringify(builtin)}`);
});

test("decompressMultiFrame 对无帧输入抛错", () => {
  assert.throws(() => decompressMultiFrame(Buffer.from("not zstd")), /no zstd frame/);
});

test("readJsonlZstd 抽出 header 与 events", () => {
  const lines = sessionLines({ sessionId: "session-a", cwd: "D:\\work" });
  const buf = encodeFrames(lines, 3);
  const parsed = readJsonlZstd(buf);
  assert.equal(parsed.header.id, "session-a");
  assert.equal(parsed.header.version, 4);
  assert.equal(parsed.events.length, 2);
  assert.equal(parsed.badLines, 0);
});

test("readJsonlZstd 容忍尾部截断（坏行只计数不整体失败）", () => {
  const good = Buffer.from('{"type":"session","id":"s1"}\n{"type":"user/message"}\n');
  const buf = Buffer.concat([zlib.zstdCompressSync(good), zlib.zstdCompressSync(Buffer.from('{"trunca'))]);
  const parsed = readJsonlZstd(buf);
  assert.equal(parsed.header.id, "s1");
  assert.equal(parsed.events.length, 1);
  assert.equal(parsed.badLines, 1);
});

test("firstUserText 取第一条真人用户消息并剥掉 system-reminder", () => {
  const events = [
    { type: "user/message", data: { source: { kind: "injection" }, content: [{ type: "text", text: "注入的" }] } },
    {
      type: "user/message",
      data: {
        source: { kind: "user" },
        content: [{ type: "text", text: "<system-reminder>ctx</system-reminder>真正的第一句" }],
      },
    },
    { type: "user/message", data: { source: { kind: "user" }, content: [{ type: "text", text: "第二句" }] } },
  ];
  assert.equal(firstUserText(events), "真正的第一句");
});

test("firstUserText 无真人消息时返回 null", () => {
  assert.equal(firstUserText([{ type: "assistant/message", data: {} }]), null);
  assert.equal(firstUserText([]), null);
});

test("firstUserText 按 maxChars 截断", () => {
  const long = "x".repeat(100);
  const events = [{ type: "user/message", data: { source: { kind: "user" }, content: [{ type: "text", text: long }] } }];
  const out = firstUserText(events, 10);
  assert.equal(out, `${"x".repeat(10)}…`);
});

test("魔数常量与 zstd 实际输出一致", () => {
  const frame = zlib.zstdCompressSync(Buffer.from("x"));
  assert.equal(frame.subarray(0, 4).equals(MAGIC), true);
});

// ---- 前缀解帧（detail 的快路径）----

test("decompressCompleteFrames 对完整文件等价于全量解压", () => {
  const lines = sessionLines({ sessionId: "s1", cwd: "D:\\w" });
  const buf = encodeFrames(lines, 3);
  const { buffer, truncated } = decompressCompleteFrames(buf);
  assert.equal(truncated, false);
  assert.equal(buffer.toString("utf8"), decompressMultiFrame(buf).toString("utf8"));
});

test("decompressCompleteFrames 遇到解不出的尾帧时停下并标 truncated", () => {
  const first = zlib.zstdCompressSync(Buffer.from("aaaa\n"));
  // 不可压缩的大帧：砍掉尾部后 Node 解出 0 字节（实测行为），据此判定被切断
  const second = zlib.zstdCompressSync(Buffer.from(randomBytes(4096).toString("base64") + "\n"));
  const whole = Buffer.concat([first, second]);
  const cut = whole.subarray(0, first.length + Math.floor(second.length / 2));
  const { buffer, truncated } = decompressCompleteFrames(cut);
  assert.equal(truncated, true);
  assert.equal(buffer.toString("utf8"), "aaaa\n");
});

test("decompressCompleteFrames 对无帧输入抛错（格式不对不是截断）", () => {
  assert.throws(() => decompressCompleteFrames(Buffer.from("garbage")), /no zstd frame/);
});

test("readJsonlZstdPrefix 丢掉截断处的半行，不把它算成坏行", () => {
  const good = Buffer.from('{"type":"session","id":"s1"}\n{"type":"user/message"}\n');
  const tail = zlib.zstdCompressSync(Buffer.from('{"type":"assistant/message"}\n'));
  // 故意砍掉尾部几字节：小帧被切后会解出一个没有换行收尾的前缀（zstd 是前缀码），
  // 那半行必须被丢弃且不计入 badLines
  const cut = tail.subarray(0, tail.length - 4);
  const parsed = readJsonlZstdPrefix(Buffer.concat([zlib.zstdCompressSync(good), cut]));
  assert.equal(parsed.truncated, true, "末尾有半行被丢掉时必须标 truncated");
  assert.equal(parsed.header.id, "s1");
  assert.equal(parsed.events.length, 1);
  assert.equal(parsed.badLines, 0, "截断的半行不该计入坏行");
});

test("readJsonlZstdPrefix 对「首条消息在第二帧」的情形也能取到", () => {
  const header = Buffer.from(JSON.stringify({ type: "session", id: "s2" }) + "\n");
  const msg = Buffer.from(JSON.stringify({
    type: "user/message",
    data: { source: { kind: "user" }, content: [{ type: "text", text: "第二帧里的话" }] },
  }) + "\n");
  const buf = Buffer.concat([zlib.zstdCompressSync(header), zlib.zstdCompressSync(msg)]);
  const parsed = readJsonlZstdPrefix(buf);
  assert.equal(parsed.header.id, "s2");
  assert.equal(firstUserText(parsed.events), "第二帧里的话");
});
