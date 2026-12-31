// P0「流畅」批次的验收测试：缓存、单飞扫描、前缀解帧。
//
// 这三处改动全是性能优化，所以测试重点不是「变快了」（耗时断言在 CI 上不稳），
// 而是**优化后语义没变**：
//   - 缓存命中与重新解析给出完全相同的结果，且文件一变就失效；
//   - 并发扫描共享同一个结果对象（单飞），但跨请求不缓存（仍然读当前盘面）；
//   - 前缀解帧的首条消息与全量解帧逐字一致，事件数精度被如实标注。
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import zlib from "node:zlib";
import { indexSessionFiles, listArchived, readSessionDetail } from "../lib/scan.js";
import { clearDisplayCache, readDisplayFields } from "../lib/store.js";
import {
  dropHome,
  makeHome,
  writeProjcache,
  writeSession,
  writeWorkspaceState,
} from "./helpers.js";

/** 会话日志文件名。 */
const LOG_NAME = "session.v4.jsonl.zstd";

/**
 * 造一条「首条用户消息在开头、但文件远大于前缀」的日志。
 *
 * 为什么要随机内容：夹具里的 bytesPadding 是压缩后的空白，几乎不占体积；
 * 这里必须造出真正超过 64KB 的文件，才能验证快路径真的被走到。
 * 每帧都是合法的独立 zstd 帧（与宿主逐次 flush 的形态一致）。
 * @param {string} home
 * @param {{ sessionId: string, cwd: string, firstUserText: string, noiseFrames: number }} input
 * @returns {Promise<{ path: string, bytes: number }>}
 */
async function writeLargeLog(home, { sessionId, cwd, firstUserText, noiseFrames }) {
  const dir = join(home, "sessions", "large", sessionId);
  await mkdir(dir, { recursive: true });
  const frames = [
    zlib.zstdCompressSync(Buffer.from(JSON.stringify({ type: "session", id: sessionId, cwd }) + "\n")),
    zlib.zstdCompressSync(Buffer.from(JSON.stringify({
      type: "user/message",
      data: { source: { kind: "user" }, content: [{ type: "text", text: firstUserText }] },
    }) + "\n")),
  ];
  for (let i = 0; i < noiseFrames; i += 1) {
    // base64 随机串不可压缩，能把文件真实撑大
    const line = JSON.stringify({ type: "assistant/message", data: { text: randomBytes(3072).toString("base64") } });
    frames.push(zlib.zstdCompressSync(Buffer.from(line + "\n")));
  }
  const buf = Buffer.concat(frames);
  const path = join(dir, LOG_NAME);
  await writeFile(path, buf);
  return { path, bytes: buf.length };
}

/**
 * 造一条「首条用户消息藏在 64KB 之后」的日志：先堆满噪声，再放用户消息。
 * @param {string} home
 * @param {string} sessionId
 * @returns {Promise<void>}
 */
async function writeDeepMessageLog(home, sessionId) {
  const dir = join(home, "sessions", "deep", sessionId);
  await mkdir(dir, { recursive: true });
  const frames = [zlib.zstdCompressSync(Buffer.from(JSON.stringify({ type: "session", id: sessionId }) + "\n"))];
  for (let i = 0; i < 40; i += 1) {
    const line = JSON.stringify({ type: "assistant/message", data: { text: randomBytes(3072).toString("base64") } });
    frames.push(zlib.zstdCompressSync(Buffer.from(line + "\n")));
  }
  frames.push(zlib.zstdCompressSync(Buffer.from(JSON.stringify({
    type: "user/message",
    data: { source: { kind: "user" }, content: [{ type: "text", text: "藏在很深处的第一句" }] },
  }) + "\n")));
  await writeFile(join(dir, LOG_NAME), Buffer.concat(frames));
}

test("展示字段缓存：命中与重新解析给出相同结果，且返回同一个对象", async () => {
  const home = await makeHome();
  try {
    clearDisplayCache();
    await writeProjcache(home, "s1", { title: "缓存标题", workingDirectory: "D:\\cache" });
    const first = await readDisplayFields(home, "s1");
    const second = await readDisplayFields(home, "s1");
    assert.deepEqual(second, first);
    assert.equal(second, first, "第二次必须命中缓存（同一个对象）");
  } finally {
    clearDisplayCache();
    await dropHome(home);
  }
});

test("展示字段缓存：文件改写后立刻失效（不返回旧标题）", async () => {
  const home = await makeHome();
  try {
    clearDisplayCache();
    await writeProjcache(home, "s1", { title: "旧标题" });
    assert.equal((await readDisplayFields(home, "s1")).title, "旧标题");

    // 等过时间戳精度再改写，模拟宿主更新标题
    await new Promise((resolve) => setTimeout(resolve, 20));
    await writeProjcache(home, "s1", { title: "新标题" });
    assert.equal((await readDisplayFields(home, "s1")).title, "新标题");

    // 删掉文件后必须回落到「没有缓存」，而不是继续吐旧值
    const { rm } = await import("node:fs/promises");
    await rm(join(home, "storages", "session_projcache", "sessions", "s1.json"));
    assert.deepEqual(await readDisplayFields(home, "s1"),
      { title: null, workingDirectory: null, createdAt: null });
  } finally {
    clearDisplayCache();
    await dropHome(home);
  }
});

test("展示字段缓存不跨 home 串味（同 id 不同 home）", async () => {
  const homeA = await makeHome();
  const homeB = await makeHome();
  try {
    clearDisplayCache();
    await writeProjcache(homeA, "same-id", { title: "A 的标题" });
    await writeProjcache(homeB, "same-id", { title: "B 的标题" });
    assert.equal((await readDisplayFields(homeA, "same-id")).title, "A 的标题");
    assert.equal((await readDisplayFields(homeB, "same-id")).title, "B 的标题");
  } finally {
    clearDisplayCache();
    await dropHome(homeA);
    await dropHome(homeB);
  }
});

test("list 的标题在缓存命中后仍与磁盘一致（改 projcache 立刻反映）", async () => {
  const home = await makeHome();
  try {
    clearDisplayCache();
    await writeSession(home, { sessionId: "s-t", cwd: "D:\\x" });
    await writeProjcache(home, "s-t", { title: "第一版" });
    await writeWorkspaceState(home, { workspaces: [], archived: ["s-t"] });
    assert.equal((await listArchived(home)).items[0].title, "第一版");

    await new Promise((resolve) => setTimeout(resolve, 20));
    await writeProjcache(home, "s-t", { title: "第二版" });
    assert.equal((await listArchived(home)).items[0].title, "第二版");
  } finally {
    clearDisplayCache();
    await dropHome(home);
  }
});

test("并发扫描单飞：同一 home 的两个在途调用共享同一次扫描", async () => {
  const home = await makeHome();
  try {
    await writeSession(home, { sessionId: "s-1", cwd: "D:\\x" });
    const [a, b] = await Promise.all([indexSessionFiles(home), indexSessionFiles(home)]);
    assert.equal(a, b, "并发调用必须拿到同一个 Map");
    assert.equal(a.has("s-1"), true);
  } finally {
    await dropHome(home);
  }
});

test("扫描不跨请求缓存：落定后下一次调用是新扫描（能看到新会话）", async () => {
  const home = await makeHome();
  try {
    await writeSession(home, { sessionId: "s-1", cwd: "D:\\x" });
    const before = await indexSessionFiles(home);
    assert.equal(before.has("s-2"), false);
    await writeSession(home, { sessionId: "s-2", cwd: "D:\\x" });
    const after = await indexSessionFiles(home);
    assert.notEqual(after, before, "落定后必须重新扫描，不能复用上一次的 Map");
    assert.equal(after.has("s-2"), true);
  } finally {
    await dropHome(home);
  }
});

test("detail 对大日志走前缀解帧：首条消息正确，事件数如实标近似", async () => {
  const home = await makeHome();
  try {
    const { path } = await writeLargeLog(home, {
      sessionId: "s-big",
      cwd: "D:\\x",
      firstUserText: "第一句就在开头",
      noiseFrames: 40,
    });
    const size = (await stat(path)).size;
    assert.equal(size > 64 * 1024, true, `夹具必须真的超过前缀长度，实际 ${size} 字节`);

    const detail = await readSessionDetail(home, "s-big");
    assert.equal(detail.firstUserMessage, "第一句就在开头");
    assert.equal(detail.header.id, "s-big");
    assert.equal(detail.header.cwd, "D:\\x");
    assert.equal(detail.eventCountExact, false, "前缀读到的计数只是下界，必须标近似");
    assert.equal(typeof detail.eventCount, "number");
    assert.equal(detail.eventCount >= 1, true);
  } finally {
    await dropHome(home);
  }
});

test("detail 对首条消息藏在前缀之外的大日志回落全量，给精确事件数", async () => {
  const home = await makeHome();
  try {
    await writeDeepMessageLog(home, "s-deep");
    const detail = await readSessionDetail(home, "s-deep");
    assert.equal(detail.eventCountExact, true, "回落全量后计数是精确值");
    assert.equal(detail.firstUserMessage, "藏在很深处的第一句");
    // header + 40 条噪声 + 1 条 user/message = 41 个事件
    assert.equal(detail.eventCount, 41);
  } finally {
    await dropHome(home);
  }
});

test("detail 对小日志一次读全，事件数精确", async () => {
  const home = await makeHome();
  try {
    await writeSession(home, { sessionId: "s-small", cwd: "D:\\x", title: "小日志" });
    const detail = await readSessionDetail(home, "s-small");
    assert.equal(detail.eventCountExact, true);
    assert.equal(detail.eventCount, 2);
    assert.equal(detail.firstUserMessage, "小日志");
  } finally {
    await dropHome(home);
  }
});

test("detail 前缀路径不产生坏行计数（截断的半行被静默丢弃）", async () => {
  const home = await makeHome();
  try {
    await writeLargeLog(home, { sessionId: "s-ok", cwd: "D:\\w", firstUserText: "正常", noiseFrames: 40 });
    const detail = await readSessionDetail(home, "s-ok");
    assert.equal(detail.error, undefined, "截断不是错误，不该报 error");
    assert.equal(detail.firstUserMessage, "正常");
  } finally {
    await dropHome(home);
  }
});

test("detail 对盘上没有的会话仍给 error 字段（行为未变）", async () => {
  const home = await makeHome();
  try {
    const detail = await readSessionDetail(home, "session-ghost");
    assert.equal(detail.firstUserMessage, null);
    assert.equal(detail.eventCount, null);
    assert.equal(detail.eventCountExact, false);
    assert.match(detail.error, /not found/);
  } finally {
    await dropHome(home);
  }
});

test("单条定位与全量索引给出完全一致的结果（含无日志的残留目录）", async () => {
  const home = await makeHome();
  try {
    const { findSessionFile } = await import("../lib/scan.js");
    await writeSession(home, { sessionId: "s-with-log", cwd: "D:\\x", dirHint: "proj-a" });
    // 只有目录、没有日志文件的残留：两种查法都必须「找到」它（bytes=0），
    // 否则 detail 会说「查无此会话」而列表里明明有
    await mkdir(join(home, "sessions", "proj-b", "s-bare"), { recursive: true });

    const index = await indexSessionFiles(home);
    for (const sessionId of ["s-with-log", "s-bare", "s-missing"]) {
      const viaIndex = index.get(sessionId);
      const single = await findSessionFile(home, sessionId);
      assert.deepEqual(single ?? null, viaIndex ?? null, `${sessionId} 两种查法结果必须一致`);
    }
    assert.equal((await findSessionFile(home, "s-bare")).bytes, 0);
    assert.equal(await findSessionFile(home, "s-missing"), undefined);
  } finally {
    await dropHome(home);
  }
});

test("sessions 根不存在时单条定位返回 undefined 而不是抛错", async () => {
  const home = await makeHome();
  try {
    const { findSessionFile } = await import("../lib/scan.js");
    assert.equal(await findSessionFile(home, "anything"), undefined);
  } finally {
    await dropHome(home);
  }
});
