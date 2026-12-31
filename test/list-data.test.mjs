// 列表数据源测试：cwd 与 createdAt 的取值链、按目录搜索、统计与列表同源。
//
// 为什么单开一个文件而不是塞进 api.test.mjs：这里测的是 scan/store 这一层
// 的取值链本身（哪一级赢了、输了会掉到哪一级），走 HTTP 会让断言绕远路；
// api.test.mjs 那层继续只管「路由通不通、字段有没有漏」。
//
// 关于 createdAt：真实数据里 projcache 的 identity 段只有 formatVersion，
// 没有 createdAt（实测 340/340），所以线上主要走文件 birthtimeMs。夹具是唯一
// 能造出 identity.createdAt 的地方，用它专门验证「第一级优先于第二级」。
import assert from "node:assert/strict";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { computeStats, findSessionFile, indexSessionFiles, listArchived, readSessionDetail } from "../lib/scan.js";
import { readDisplayFields } from "../lib/store.js";
import {
  dropHome,
  makeHome,
  pathLeakVariants,
  withFsPatches,
  writeProjcache,
  writeSession,
  writeWorkspaceState,
  writeWorkspaceStateV3,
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

test("cwd 取值链：v3 工作区取 environments 主目录，搜索/分组字段仍可用", async () => {
  const home = await makeHome();
  try {
    await writeSession(home, { sessionId: "s-v3", cwd: "D:\\from-log" });
    await writeProjcache(home, "s-v3", { title: "v3 会话", workingDirectory: "D:\\from-cache" });
    await writeWorkspaceStateV3(home, {
      workspaces: [{
        id: "ws-v3",
        title: "v3 项目",
        sessionIds: ["s-v3"],
        path: "D:\\repos\\V3MainDir",
      }],
      archived: ["s-v3"],
    });

    const { items } = await listArchived(home);
    assert.equal(items.length, 1);
    assert.equal(items[0].cwd, "D:\\repos\\V3MainDir");
    assert.equal(items[0].cwdSource, "workspace");
    assert.equal(items[0].workspaceId, "ws-v3");
    assert.equal(items[0].workspaceTitle, "v3 项目");

    // 按目录、按工作区标题都能搜到
    const byDir = await listArchived(home, { query: "v3maindir" });
    assert.deepEqual(byDir.items.map((item) => item.sessionId), ["s-v3"]);
    const byWorkspaceTitle = await listArchived(home, { query: "v3 项目" });
    assert.deepEqual(byWorkspaceTitle.items.map((item) => item.sessionId), ["s-v3"]);
    // 旧 projcache 的目录不再冒充 cwd
    const byOldCache = await listArchived(home, { query: "from-cache" });
    assert.equal(byOldCache.total, 0);
  } finally {
    await dropHome(home);
  }
});

test("cwd 取值链：v3 environments 缺失/畸形时回落到 projcache", async () => {
  const home = await makeHome();
  try {
    await writeSession(home, { sessionId: "s-v3-bad" });
    await writeProjcache(home, "s-v3-bad", { title: "v3 缺环境", workingDirectory: "D:\\cache-fallback" });
    await writeWorkspaceStateV3(home, {
      workspaces: [{
        id: "ws-bad",
        title: "坏环境",
        sessionIds: ["s-v3-bad"],
        environmentId: "env-missing",
      }],
      archived: ["s-v3-bad"],
    });

    const { items } = await listArchived(home);
    assert.equal(items.length, 1);
    assert.equal(items[0].cwd, "D:\\cache-fallback");
    assert.equal(items[0].cwdSource, "projcache");
    assert.equal(items[0].workspaceId, "ws-bad");

    const byCache = await listArchived(home, { query: "cache-fallback" });
    assert.deepEqual(byCache.items.map((item) => item.sessionId), ["s-v3-bad"]);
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
    // 取到它就是偷偷解压了日志，违反 scan.js 的「不读正文」底线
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

test("已移入回收站的归档记录不出现在归档列表，stats.archived 同步排除", async () => {
  const home = await makeHome();
  try {
    await writeProjcache(home, "s-in-trash", "回收站中");
    await writeProjcache(home, "s-gone", "纯孤儿");
    await writeWorkspaceState(home, { workspaces: [], archived: ["s-in-trash", "s-gone"] });
    await mkdir(join(home, "archive-manager", "trash", "s-in-trash"), { recursive: true });

    const listed = await listArchived(home);
    assert.deepEqual(listed.items.map((item) => item.sessionId), ["s-gone"]);
    assert.equal(listed.total, 1);
    assert.equal(listed.items[0].hasLog, false);
    assert.equal(listed.items[0].inTrash, false);
    // 统计与列表同源：被回收站隐藏的归档记录不能还算进「已归档」计数
    const stats = await computeStats(home, { trashEntries: [], trashBytes: 0 });
    assert.equal(stats.archived, 1);
    assert.equal(stats.archived, listed.total);
  } finally {
    await dropHome(home);
  }
});

test("搜索能命中 projcache 提供的目录（修好 cwd 之前这条搜不到）", async () => {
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
    // 实测 340 个 projcache 里有 12 个的 title.val 粘着 reminder 块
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

test("scanSessions 跳过还原 staging 目录（<sessionId>.restoring-<uuid> 不计入索引/统计/归档列表）", async () => {
  const home = await makeHome();
  try {
    const { path } = await writeSession(home, { sessionId: "session-ok", cwd: "D:\\proj", title: "正常会话" });
    const original = await readFile(path);
    // 跨盘还原失败残留在 sessions/<project>/ 下的 staging 目录：与正常会话同父目录、
    // 带同样的日志文件（如果 scanSessions 不跳过，它会被当成独立会话计数）
    const stagingName = "session-ok.restoring-123e4567-e89b-12d3-a456-426614174000";
    const stagingDir = join(home, "sessions", "project-encoded", stagingName);
    await mkdir(stagingDir, { recursive: true });
    await writeFile(join(stagingDir, "session.v4.jsonl.zstd"), original);
    await writeWorkspaceState(home, { workspaces: [], archived: ["session-ok"] });

    const index = await indexSessionFiles(home);
    assert.equal(index.has("session-ok"), true);
    assert.equal(index.has(stagingName), false, "staging 目录不得进会话索引");
    assert.equal(index.size, 1, "只有正常会话计入索引");

    const listed = await listArchived(home);
    assert.deepEqual(listed.items.map((item) => item.sessionId), ["session-ok"]);
    assert.equal(listed.total, 1);

    const stats = await computeStats(home, { trashEntries: [], trashBytes: 0 });
    assert.equal(stats.totalSessions, 1, "staging 不得计入 totalSessions");
    assert.equal(stats.archived, 1);
    assert.equal(stats.totalSessions, index.size, "stats 与索引同源");
  } finally {
    await dropHome(home);
  }
});

test("hasLog 严格拆分：只有空目录无日志 → hasLog=false/hasDir=true/bytes=0/updatedAt=null；有日志两者都 true", async () => {
  const home = await makeHome();
  try {
    await writeSession(home, { sessionId: "s-log", cwd: "D:\\proj", title: "有日志" });
    await writeProjcache(home, "s-emptydir", { title: "空目录" });
    await writeProjcache(home, "s-missing", { title: "目录也不在" });
    // 目录在、日志文件不在（异常残留形态）
    await mkdir(join(home, "sessions", "project-encoded", "s-emptydir"), { recursive: true });
    await writeWorkspaceState(home, { workspaces: [], archived: ["s-log", "s-emptydir", "s-missing"] });

    const listed = await listArchived(home);
    const byId = new Map(listed.items.map((item) => [item.sessionId, item]));
    assert.equal(listed.total, 3);

    const withLog = byId.get("s-log");
    assert.equal(withLog.hasLog, true);
    assert.equal(withLog.hasDir, true);
    assert.equal(withLog.bytes > 0, true);
    assert.equal(typeof withLog.updatedAt, "number");

    const emptyDir = byId.get("s-emptydir");
    assert.equal(emptyDir.hasLog, false, "hasLog 只看 session.v4.jsonl.zstd 是否存在");
    assert.equal(emptyDir.hasDir, true, "会话目录仍在盘上");
    assert.equal(emptyDir.bytes, 0);
    assert.equal(emptyDir.updatedAt, null);

    const missing = byId.get("s-missing");
    assert.equal(missing.hasLog, false);
    assert.equal(missing.hasDir, false);
    assert.equal(missing.bytes, 0);
    assert.equal(missing.updatedAt, null);

    // 索引项与 findSessionFile 同一语义：空目录仍入索引（hasLog=false），
    // 目录也不在的条目不在索引里
    const index = await indexSessionFiles(home);
    assert.deepEqual(index.get("s-emptydir").hasLog, false);
    assert.equal(index.get("s-emptydir").bytes, 0);
    assert.equal(index.get("s-emptydir").mtime, 0);
    assert.equal(index.get("s-emptydir").birthtime, 0);
    assert.equal(index.get("s-log").hasLog, true);
    assert.equal(index.has("s-missing"), false);
    const single = await findSessionFile(home, "s-emptydir");
    assert.deepEqual(single, index.get("s-emptydir"));
    assert.equal(await findSessionFile(home, "s-missing"), undefined);
    assert.equal((await findSessionFile(home, "s-log")).hasLog, true);

    // totalSessions 按会话目录计（含只有空目录、无日志的条目）；
    // archived 与列表可见性同源
    const stats = await computeStats(home, { trashEntries: [], trashBytes: 0 });
    assert.equal(stats.totalSessions, 2, "s-log 与 s-emptydir 两个目录计入，s-missing 无目录不计");
    assert.equal(stats.archived, 3);
    assert.equal(stats.archived, listed.total);
  } finally {
    await dropHome(home);
  }
});

test("readSessionDetail 对只有空目录无日志的会话直接给软错误 not found，不尝试读日志", async () => {
  const home = await makeHome();
  try {
    await mkdir(join(home, "sessions", "project-encoded", "s-emptydir"), { recursive: true });
    // 若 detail 尝试读盘就会命中这个桩：断言它根本没被调用
    let readAttempts = 0;
    await withFsPatches({
      readFile: (realReadFile) => async (...args) => {
        readAttempts += 1;
        return await realReadFile(...args);
      },
    }, async () => {
      const detail = await readSessionDetail(home, "s-emptydir");
      assert.equal(detail.firstUserMessage, null);
      assert.equal(detail.eventCount, null);
      assert.equal(detail.eventCountExact, false);
      assert.equal(detail.header, null);
      assert.equal(detail.error, "session log not found on disk");
    });
    assert.equal(readAttempts, 0, "hasLog=false 时不得尝试读不存在的日志");
  } finally {
    await dropHome(home);
  }
});

test("indexSessionFiles 对不可读的 sessions 根抛 no-sessions 且公开文案不含路径（原错挂 cause）", async () => {
  const home = await makeHome();
  try {
    // sessions 根是普通文件：readdir 抛 ENOTDIR，原始 fs message 带绝对路径
    await writeFile(join(home, "sessions"), "not a directory", "utf8");
    await assert.rejects(() => indexSessionFiles(home), (error) => {
      assert.equal(error.code, "no-sessions");
      assert.equal(error.message, "cannot read sessions directory; details in the host log");
      assert.equal(typeof error.cause?.code, "string", "原始错误挂在 cause 上供日志记录");
      for (const variant of pathLeakVariants(home)) {
        assert.equal(error.message.includes(variant), false, `no-sessions 消息泄漏路径形态：${variant}`);
      }
      return true;
    });
  } finally {
    await dropHome(home);
  }
});

test("readSessionDetail 读日志失败与解码失败都只给脱敏软错误（不含路径/原始 fs 详情）", async () => {
  const home = await makeHome();
  try {
    const { path } = await writeSession(home, { sessionId: "s-small", cwd: "D:\\x", title: "读失败" });
    const rawFsError = Object.assign(
      new Error(`EACCES: permission denied, open '${path}'`),
      { code: "EACCES" },
    );
    await withFsPatches({
      readFile: (realReadFile) => async (target, ...rest) => {
        if (String(target) === path) throw rawFsError;
        return await realReadFile(target, ...rest);
      },
    }, async () => {
      const detail = await readSessionDetail(home, "s-small");
      assert.equal(detail.error, "cannot read session log (EACCES)");
    });

    // 日志内容不是 zstd：解码失败只给简短原因，不含路径形态
    await writeFile(path, Buffer.from("this is not zstd data"), "utf8");
    const corrupt = await readSessionDetail(home, "s-small");
    assert.match(corrupt.error, /^cannot decode session log: /);
    for (const variant of pathLeakVariants(home)) {
      assert.equal(corrupt.error.includes(variant), false);
    }
  } finally {
    await dropHome(home);
  }
});
