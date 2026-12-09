// 列表数据源测试：cwd 与 createdAt 的取值链、按目录搜索、统计与列表同源。
//
// 为什么单开一个文件而不并入 api.test.js：这里测的是 scan/store 这一层
// 的取值链本身（哪一级优先、缺失时回退到哪一级），走 HTTP 会引入无关的
// 间接层；api.test.js 继续只负责「路由是否通畅、字段是否有遗漏」。
//
// 关于 createdAt：真实数据里 projcache 的 identity 段只有 formatVersion，
// 没有 createdAt，因此 createdAt 主要来自文件 birthtimeMs。夹具是唯一
// 能造出 identity.createdAt 的地方，用它专门验证「第一级优先于第二级」。
import assert from "node:assert/strict";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { computeStats, listArchived } from "../lib/scan.js";
import { readDisplayFields } from "../lib/store.js";
import {
  dropHome,
  makeHome,
  writeProjcache,
  writeSession,
  writeWorkspaceState,
} from "./helpers.js";

/** 造 projcache 但不写 identity（用于逼出 birthtime 兜底那条路）。 */
async function writeProjcacheWithoutIdentity(home, sessionId, title) {
  const dir = join(home, "storages", "session_projcache", "sessions");
  await mkdir(dir, { recursive: true });
  const record = { version: 7, record: { rows: { title: { ver: 2, seq: 1, val: title } } } };
  await writeFile(join(dir, `${sessionId}.json`), JSON.stringify(record), "utf8");
}

test("readDisplayFields 从 projcache 读 workingDirectory", async () => {
  const home = await makeHome();
  try {
    await writeProjcache(home, "s1", { title: "标题", workingDirectory: "D:\\work\\proj" });
    assert.equal((await readDisplayFields(home, "s1")).workingDirectory, "D:\\work\\proj");
  } finally {
    await dropHome(home);
  }
});

test("readDisplayFields 对空串/纯空白/缺失文件都给 null（不编造目录）", async () => {
  const home = await makeHome();
  try {
    await writeProjcache(home, "blank", { title: "t", workingDirectory: "   " });
    assert.equal((await readDisplayFields(home, "blank")).workingDirectory, null);
    assert.equal((await readDisplayFields(home, "missing")).workingDirectory, null);
  } finally {
    await dropHome(home);
  }
});

test("cwd 取值链：workspace 归属优先于 projcache，并标 cwdSource=workspace", async () => {
  const home = await makeHome();
  try {
    // 两源给出**不同**的目录，才能证明是 workspace 赢，而不是碰巧同值
    await writeSession(home, { sessionId: "s-ws", cwd: "D:\\from-log" });
    await writeProjcache(home, "s-ws", { title: "有归属", workingDirectory: "D:\\from-cache" });
    await writeWorkspaceState(home, {
      workspaces: [{ id: "ws", path: "D:\\from-workspace", title: "工作区", sessionIds: ["s-ws"] }],
      archived: ["s-ws"],
    });

    const { items } = await listArchived(home);
    assert.equal(items.length, 1);
    assert.equal(items[0].cwd, "D:\\from-workspace");
    assert.equal(items[0].cwdSource, "workspace");
  } finally {
    await dropHome(home);
  }
});

test("cwd 取值链：孤儿会话（无 workspace 归属）落到 projcache", async () => {
  const home = await makeHome();
  try {
    await writeSession(home, { sessionId: "s-orphan", cwd: "D:\\ignored" });
    await writeProjcache(home, "s-orphan", { title: "孤儿", workingDirectory: "D:\\only-in-cache" });
    await writeWorkspaceState(home, { workspaces: [], archived: ["s-orphan"] });

    const { items } = await listArchived(home);
    assert.equal(items[0].cwd, "D:\\only-in-cache");
    assert.equal(items[0].cwdSource, "projcache");
  } finally {
    await dropHome(home);
  }
});

test("cwd 取值链：workspace.path 为空串时继续往 projcache 找", async () => {
  const home = await makeHome();
  try {
    await writeSession(home, { sessionId: "s-emptypath" });
    await writeProjcache(home, "s-emptypath", { title: "空路径归属", workingDirectory: "D:\\cache-wins" });
    await writeWorkspaceState(home, {
      // 宿主里确实存在 path 为空的历史 workspace 记录
      workspaces: [{ id: "ws", path: "", title: "空", sessionIds: ["s-emptypath"] }],
      archived: ["s-emptypath"],
    });

    const { items } = await listArchived(home);
    assert.equal(items[0].cwd, "D:\\cache-wins");
    assert.equal(items[0].cwdSource, "projcache");
  } finally {
    await dropHome(home);
  }
});

test("cwd 取值链：两个源都没有时给 null + cwdSource=null（前端负责显示兜底文案）", async () => {
  const home = await makeHome();
  try {
    // 有日志文件、有 projcache，但 projcache 里没有 workingDirectory 这一行
    await writeSession(home, { sessionId: "s-nodir", cwd: "D:\\in-log-only" });
    await writeProjcache(home, "s-nodir", { title: "无目录" });
    await writeWorkspaceState(home, { workspaces: [], archived: ["s-nodir"] });

    const { items } = await listArchived(home);
    assert.equal(items[0].cwd, null);
    assert.equal(items[0].cwdSource, null);
  } finally {
    await dropHome(home);
  }
});

test("createdAt 第一级：projcache identity.createdAt 优先于文件 birthtime", async () => {
  const home = await makeHome();
  try {
    await writeSession(home, { sessionId: "s-ident" });
    // 夹具的 writeProjcache 固定写 identity.createdAt = 1_700_000_000_000，
    // 刻意选一个与文件 birthtime（≈ 现在）明显不同的值来验证优先级
    await writeProjcache(home, "s-ident", { title: "有身份时间" });
    await writeWorkspaceState(home, { workspaces: [], archived: ["s-ident"] });

    const { items } = await listArchived(home);
    assert.equal(items[0].createdAt, 1_700_000_000_000);
  } finally {
    await dropHome(home);
  }
});

test("createdAt 第二级：identity 缺失时用日志文件 birthtimeMs（不解压日志）", async () => {
  const home = await makeHome();
  try {
    const { path } = await writeSession(home, { sessionId: "s-birth" });
    await writeProjcacheWithoutIdentity(home, "s-birth", "只有出生时间");
    await writeWorkspaceState(home, { workspaces: [], archived: ["s-birth"] });

    const { items } = await listArchived(home);
    const info = await stat(path);
    assert.equal(typeof items[0].createdAt, "number");
    // 与 stat 的 birthtime 四舍五入后完全相等：证明取的就是文件出生时间
    assert.equal(items[0].createdAt, Math.round(info.birthtimeMs));
    // 且绝不等于 header.createdAt（夹具固定 1_700_000_000_000）——
    // 取到它说明实现解压了日志，违反 scan.js 的「不读正文」约束
    assert.notEqual(items[0].createdAt, 1_700_000_000_000);
  } finally {
    await dropHome(home);
  }
});

test("createdAt 第三级：日志与 identity 都没有时给 null 而不是编一个时间", async () => {
  const home = await makeHome();
  try {
    // 只有 projcache，盘上没有日志目录
    await writeProjcacheWithoutIdentity(home, "s-nolog", "无日志");
    await writeWorkspaceState(home, { workspaces: [], archived: ["s-nolog"] });

    const { items } = await listArchived(home);
    assert.equal(items[0].createdAt, null);
    assert.equal(items[0].hasLog, false);
  } finally {
    await dropHome(home);
  }
});

test("搜索能命中 projcache 提供的目录", async () => {
  const home = await makeHome();
  try {
    await writeSession(home, { sessionId: "s-search", cwd: "D:\\ignored" });
    await writeProjcache(home, "s-search", { title: "搜索目标", workingDirectory: "D:\\repos\\UniqueDirName" });
    await writeWorkspaceState(home, { workspaces: [], archived: ["s-search"] });

    const hit = await listArchived(home, { query: "uniquedirname" });
    assert.deepEqual(hit.items.map((item) => item.sessionId), ["s-search"]);
    // 大小写不敏感是既有契约（query 先 toLowerCase）
    const upper = await listArchived(home, { query: "UNIQUEDIRNAME" });
    assert.deepEqual(upper.items.map((item) => item.sessionId), ["s-search"]);
    const miss = await listArchived(home, { query: "别的目录" });
    assert.equal(miss.total, 0);
  } finally {
    await dropHome(home);
  }
});

test("stats.archived 与 list.total 同源（脏 id 不计入统计）", async () => {
  const home = await makeHome();
  try {
    await writeSession(home, { sessionId: "s-ok" });
    await writeProjcache(home, "s-ok", "正常");
    // 归档集合里混入非法 id：list 会把它们过滤掉，统计必须一起过滤
    await writeWorkspaceState(home, {
      workspaces: [],
      archived: ["s-ok", "../../etc/passwd", "bad id with space", ""],
    });

    const list = await listArchived(home);
    const stats = await computeStats(home, { trashEntries: [], trashBytes: 0 });
    assert.equal(list.total, 1);
    assert.equal(stats.archived, 1);
    assert.equal(stats.archived, list.total);
  } finally {
    await dropHome(home);
  }
});

test("projcache 的脏标题（system-reminder 前缀）在 list 里被清掉", async () => {
  const home = await makeHome();
  try {
    await writeSession(home, { sessionId: "s-dirty" });
    // 部分 projcache 的 title.val 会夹带 reminder 块
    await writeProjcache(home, "s-dirty", {
      titleVal: "<system-reminder>注入的内部提示</system-reminder>真实标题",
      workingDirectory: "D:\\x",
    });
    await writeWorkspaceState(home, { workspaces: [], archived: ["s-dirty"] });

    const { items } = await listArchived(home);
    assert.equal(items[0].title, "真实标题");
    assert.equal(items[0].hasTitle, true);
  } finally {
    await dropHome(home);
  }
});

test("list 的 items 来自缓存但与日志内容无关（编辑日志不改标题/cwd）", async () => {
  const home = await makeHome();
  try {
    const { path } = await writeSession(home, { sessionId: "s-indep" });
    await writeProjcache(home, "s-indep", { title: "缓存标题", workingDirectory: "D:\\cache-only" });
    await writeWorkspaceState(home, { workspaces: [], archived: ["s-indep"] });

    const before = await listArchived(home);
    // 原地改写日志文件内容（体积变大一字节），标题与 cwd 不该跟着变
    const original = await readFile(path);
    await writeFile(path, Buffer.concat([original, Buffer.from("x")]));
    const after = await listArchived(home);

    assert.equal(after.items[0].title, before.items[0].title);
    assert.equal(after.items[0].cwd, before.items[0].cwd);
    assert.equal(after.items[0].bytes, before.items[0].bytes + 1);
  } finally {
    await dropHome(home);
  }
});
