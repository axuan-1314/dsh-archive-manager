// 测试夹具：在临时目录里造一个接近真实的 DSH_HOME。
//
// 为什么不用真实 ~/.dsh：测试会删除文件，不能指向用户的真实数据目录。
// 这里的夹具按真实数据结构构造（见 docs/DESIGN.md「数据来源」）：
//   sessions/<encoded-cwd>/<sessionId>/session.v4.jsonl.zstd
//   storages/workspace.json
//   storages/session_projcache/sessions/<sessionId>.json
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import zlib from "node:zlib";

/**
 * 造一个临时 DSH_HOME。
 * @returns {Promise<string>}
 */
export async function makeHome() {
  return await mkdtemp(join(tmpdir(), "dsh-am-test-"));
}

/**
 * 删掉临时 home。
 * @param {string} home
 */
export async function dropHome(home) {
  await rm(home, { recursive: true, force: true });
}

/**
 * 把事件数组序列化成「多帧」zstd 文件内容。
 *
 * 真实文件是多帧拼接（每 flush 一帧），所以夹具也必须多帧，否则单帧
 * 解压路径会通过而多帧切帧逻辑得不到验证。
 * @param {object[]} lines
 * @param {number} frames 切成几帧
 * @returns {Buffer}
 */
export function encodeFrames(lines, frames = 3) {
  const text = lines.map((line) => JSON.stringify(line)).join("\n") + "\n";
  const per = Math.max(1, Math.ceil(text.length / frames));
  const chunks = [];
  for (let i = 0; i < text.length; i += per) {
    chunks.push(zlib.zstdCompressSync(Buffer.from(text.slice(i, i + per), "utf8")));
  }
  return Buffer.concat(chunks);
}

/**
 * 构造一条会话日志的事件行（含 header）。
 * @param {{ sessionId: string, cwd: string, createdAt?: number, firstUserText?: string }} input
 * @returns {object[]}
 */
export function sessionLines({ sessionId, cwd, createdAt = 1_700_000_000_000, firstUserText = "你好" }) {
  return [
    {
      type: "session",
      version: 4,
      id: sessionId,
      createdAt,
      cwd,
      isSeeded: false,
      delegationDepth: 0,
    },
    {
      type: "user/message",
      data: {
        source: { kind: "user" },
        content: [{ type: "text", text: firstUserText }],
      },
    },
    {
      type: "assistant/message",
      data: { content: [{ type: "text", text: "收到" }] },
    },
  ];
}

/**
 * 在 home 下落一个会话目录 + 日志文件。
 * @param {string} home
 * @param {{ sessionId: string, cwd: string, dirHint?: string, title?: string, frames?: number, bytesPadding?: number }} input
 * @returns {Promise<{ dir: string, path: string, bytes: number }>}
 */
export async function writeSession(home, input) {
  const dirHint = input.dirHint ?? "project-encoded";
  const dir = join(home, "sessions", dirHint, input.sessionId);
  await mkdir(dir, { recursive: true });
  const lines = sessionLines({
    sessionId: input.sessionId,
    cwd: input.cwd,
    firstUserText: input.title ?? "你好",
  });
  let buf = encodeFrames(lines, input.frames ?? 3);
  if (input.bytesPadding !== undefined && input.bytesPadding > 0) {
    // 在末尾追加一帧压缩的垃圾行，模拟「体积大的日志」（不影响解析语义）
    const pad = zlib.zstdCompressSync(Buffer.alloc(input.bytesPadding, 0x20));
    buf = Buffer.concat([buf, pad]);
  }
  const path = join(dir, "session.v4.jsonl.zstd");
  await writeFile(path, buf);
  if (typeof input.title === "string") {
    await writeProjcache(home, input.sessionId, input.title);
  }
  return { dir, path, bytes: buf.length };
}

/**
 * 落一份标题缓存（结构与真实数据一致）。
 *
 * 第二个参数既可以是标题字符串（旧用法），也可以是
 * `{ title?, workingDirectory?, titleVal? }` 对象——后者用于构造
 * 「projcache 里有 cwd 但 workspace.json 里没有归属」的孤儿条目，
 * 这正是真实数据里孤儿条目的常见形态。
 * @param {string} home
 * @param {string} sessionId
 * @param {string | { title?: string | null, workingDirectory?: string | null, titleVal?: string | null }} input
 */
export async function writeProjcache(home, sessionId, input) {
  const dir = join(home, "storages", "session_projcache", "sessions");
  await mkdir(dir, { recursive: true });
  const options = typeof input === "string" ? { title: input } : (input ?? {});
  const rows = {};
  // titleVal 允许显式构造「带 <system-reminder> 的脏标题」，用于验证清洗
  if (options.titleVal !== undefined) {
    rows.title = { ver: 2, seq: 1, val: options.titleVal };
  } else if (options.title !== undefined && options.title !== null) {
    rows.title = { ver: 2, seq: 1, val: options.title };
  }
  if (options.workingDirectory !== undefined) {
    rows.workingDirectory = { ver: 1, seq: 1, val: options.workingDirectory };
  }
  if (Object.keys(rows).length === 0) {
    rows.title = { ver: 2, seq: 1, val: null };
  }
  const record = {
    version: 7,
    record: {
      identity: { formatVersion: 4, createdAt: 1_700_000_000_000 },
      rows,
    },
  };
  await writeFile(join(dir, `${sessionId}.json`), JSON.stringify(record), "utf8");
}

/**
 * 造一个「会话当前没有活动」的活动探针桩。
 *
 * 形状与 lib/index.js 注入 makeRoutes 的 activity 一致：
 *   probe(sessionId) -> Promise<unknown[]>   活动清单，空数组=无活动
 *   stop(sessionId)  -> Promise<void>        请求停止该会话的活动
 *
 * 测试要验证「有活动则拒绝」时传 `stubActivity({ active: [{ kind: "turn" }] })`；
 * 要验证「stopActivity 会先停再移」时看 `stops` 数组的记录顺序。
 * @param {{ active?: unknown[], onStop?: (sessionId: string) => void | Promise<void> }} [options]
 * @returns {{ probe: (sessionId: string) => Promise<unknown[]>, stop: (sessionId: string) => Promise<void>, probed: string[], stops: string[] }}
 */
export function stubActivity(options = {}) {
  const active = Array.isArray(options.active) ? options.active : [];
  const probed = [];
  const stops = [];
  return {
    probed,
    stops,
    async probe(sessionId) {
      probed.push(sessionId);
      return active;
    },
    async stop(sessionId) {
      stops.push(sessionId);
      if (typeof options.onStop === "function") await options.onStop(sessionId);
    },
  };
}

/**
 * 落 workspace.json（结构与真实数据一致：tables.workspaces 是对象 map，不是数组）。
 * @param {string} home
 * @param {{ workspaces?: Array<{ id: string, path: string, title: string, sessionIds: string[] }>, archived?: string[], pinned?: string[] }} input
 */
export async function writeWorkspaceState(home, input = {}) {
  const workspaces = input.workspaces ?? [];
  const tableObj = {};
  for (const ws of workspaces) {
    tableObj[ws.id] = {
      path: ws.path,
      title: ws.title,
      sessionIds: ws.sessionIds,
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000,
    };
  }
  const state = {
    unit: "state",
    global: {
      initialized: true,
      defaultWorkspaceId: workspaces[0]?.id ?? null,
      workspaceIds: workspaces.map((ws) => ws.id),
      archivedSessionIds: input.archived ?? [],
      pinnedSessionIds: input.pinned ?? [],
    },
    tables: { workspaces: tableObj },
  };
  const dir = join(home, "storages");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "workspace.json"), JSON.stringify(state, null, 2), "utf8");
}

/**
 * 读回收站的 meta（测试断言用）。
 * @param {string} home
 * @param {string} trashedId
 * @returns {Promise<object>}
 */
export async function readTrashMeta(home, trashedId) {
  const { readFile } = await import("node:fs/promises");
  const path = join(home, "archive-manager", "trash", trashedId, "meta.json");
  return JSON.parse(await readFile(path, "utf8"));
}
