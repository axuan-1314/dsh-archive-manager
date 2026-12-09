// 回收站：软删 / 列表 / 还原 / 永久删除 / 清空。
//
// 设计要点（为什么这样而不是直接 rm）：
//   1. 永久删除不可逆，宿主也没有回收站能力（session-persistence-jsonl 的
//      README 明确写 "Nothing deletes session files"）。所以插件的删除动作
//      一律先 rename 到自己的 trash 目录，真正的 rm 只发生在 purge/empty。
//   2. rename 同盘原子，跨盘会 EXDEV；trash 与 sessions 都在 DSH_HOME 下，
//      正常同盘。跨盘时回退为「复制 + 校验 + 删源」，但要在 meta 里标
//      copyFallback=true，让还原路径知道可以安全重试。
//   3. 每一步都可单独重试，但顺序只能是「先移后用」：先 rename 会话目录，
//      成功后才写 meta.json。反过来（先写 meta 再 rename）一旦 rename 报
//      EPERM/占用，回收站里就留下一个「有 meta、没有 session/」的残缺条目 ——
//      它不可还原，而且因为目录已存在，此后每次重试都会持续返回 409
//      trash-exists，用户只能先永久删除才能再试。按此顺序，失败时回收站里
//      不会留下任何残留，重试不会受阻。
//   4. 涉及索引变更的路径同样遵循「先移文件、后改索引」：反过来若改索引
//      成功而移文件失败，会出现「归档里没了、日志还在」的孤儿状态，面板
//      看不见也难以处理。
import { cp, mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { PluginError, assertInsideTrash, assertSessionId, exists, sessionsRoot, trashRoot } from "./paths.js";
import { findSessionFile } from "./scan.js";
import { readDisplayFields } from "./store.js";

/** 回收站每条目的 meta 文件名。 */
const META_NAME = "meta.json";

/**
 * 算目录总字节数（不递归子目录：会话目录结构只有一层日志）。
 * @param {string} dir
 * @returns {Promise<number>}
 */
async function dirBytes(dir) {
  let total = 0;
  for (const name of await listNames(dir)) {
    try {
      const info = await stat(join(dir, name));
      if (info.isFile()) total += info.size;
    } catch {
      // 文件在扫描后被删掉属正常竞态
    }
  }
  return total;
}

/**
 * readdir 的安全版：目录不存在返回空数组而不是抛错。
 * @param {string} dir
 * @returns {Promise<string[]>}
 */
async function listNames(dir) {
  try {
    return await readdir(dir);
  } catch {
    return [];
  }
}

/**
 * 原子写 JSON：先写 .tmp 再 rename，避免半截文件被当成有效 meta。
 * @param {string} path
 * @param {unknown} value
 */
async function writeJsonAtomic(path, value) {
  const tmp = `${path}.tmp`;
  await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  await rename(tmp, path);
}

/**
 * 列出回收站条目。
 *
 * `corrupt` 的含义是「这个条目不可还原」，不是「meta 读不出来」：
 *   - meta 读不出来 → corrupt:true, reason:"meta-unreadable"
 *   - meta 正常但 session/ 目录不见了 → corrupt:true, reason:"missing-payload"
 *     （按「先移后用」的顺序不会产生这种条目，但用户手工删过 session/ 的
 *     条目仍可能存在；标出来才能让面板提示「只能永久删除」）
 *   - 两者都正常 → corrupt:false, reason:null
 *
 * @param {string} home
 * @returns {Promise<{ entries: object[], totalBytes: number }>}
 */
export async function listTrash(home) {
  const root = trashRoot(home);
  const entries = [];
  let totalBytes = 0;
  for (const name of await listNames(root)) {
    const dir = join(root, name);
    const info = await stat(dir).catch(() => null);
    if (info === null || !info.isDirectory()) continue;
    const metaPath = join(dir, META_NAME);
    let meta = null;
    try {
      meta = JSON.parse(await readFile(metaPath, "utf8"));
    } catch {
      // meta 损坏时仍列出（orphan 态），让用户能看见并清掉
    }
    const bytes = meta !== null && Number.isFinite(meta.bytes) ? meta.bytes : await dirBytes(dir);
    const cachedTitle = typeof meta?.title === "string" && meta.title.trim().length > 0 ? meta.title.trim() : null;
    // 两条独立的不可还原原因，meta 坏优先报告（它更根本）
    const hasPayload = await exists(join(dir, "session"));
    const reason = meta === null ? "meta-unreadable" : (hasPayload ? null : "missing-payload");
    entries.push({
      trashedId: name,
      sessionId: typeof meta?.sessionId === "string" ? meta.sessionId : name,
      // 无标题时回落到 trashedId 占位，同时置 hasTitle=false —— 面板据此
      // 显示「无标题」而不是把 uuid 当成用户命名的标题
      title: cachedTitle ?? name,
      hasTitle: cachedTitle !== null,
      cwd: typeof meta?.cwd === "string" ? meta.cwd : null,
      bytes,
      deletedAt: Number.isFinite(meta?.deletedAt) ? meta.deletedAt : Math.round(info.mtimeMs),
      wasArchived: meta?.wasArchived === true,
      corrupt: reason !== null,
      corruptReason: reason,
    });
    totalBytes += bytes;
  }
  entries.sort((a, b) => b.deletedAt - a.deletedAt);
  return { entries, totalBytes };
}

/**
 * 把会话移入回收站（软删）。
 *
 * 步骤严格如下，任一步失败都抛出（下一轮可重试或手工还原）：
 *   1. 校验 sessionId
 *   2. 定位日志目录；不在盘上则拒绝（避免出现只删索引却没有文件的异常状态）
 *   3. 回收站同名目录已存在则拒绝（不覆盖）
 *   4. 先把「不需要动文件就能算出来」的东西全算好（bytes / relPath / 标题）——
 *      这样后面的失败点只剩文件系统动作，不会出现「移了一半才发现算不出来」
 *   5. rename 目录到回收站（EXDEV 时退回复制 + 校验 + 删源）
 *   6. rename 成功后才写 meta.json（先移后用，见文件头第 3 条）
 *   7. 归档集合的变更由调用方按各自的语义处理，这里只返回结果信息
 *
 * @param {string} home
 * @param {string} sessionId
 * @param {{
 *   title?: string | null,
 *   cwd?: string | null,
 *   wasArchived?: boolean,
 *   fileIndex?: Map<string, { dir: string, bytes: number, mtime: number, birthtime: number }>,
 * }} [hint]
 *   fileIndex 是调用方已经扫好的会话索引（批量路径从 collectArchived 拿）。
 *   不传就按 id 现扫一遍 sessions 目录——批量时那是 O(N²)。
 * @returns {Promise<{ trashedId: string, bytes: number, relPath: string, copyFallback: boolean }>}
 */
export async function moveToTrash(home, sessionId, hint = {}) {
  assertSessionId(sessionId);
  const file = await findSessionFile(home, sessionId, hint.fileIndex);
  if (file === undefined) {
    throw new PluginError("not-found", `session '${sessionId}' has no log directory on disk`);
  }
  const root = trashRoot(home);
  await mkdir(root, { recursive: true });
  const target = join(root, sessionId);
  if (await exists(target)) {
    throw new PluginError("trash-exists", `trash already holds an entry named '${sessionId}'; purge or restore it first`);
  }

  // 只读动作全部前置：字节数、原始相对路径、标题。这三样都在动文件之前
  // 算完，移动作一旦开始就只剩 rename/cp，失败面最小。
  const bytes = await dirBytes(file.dir);
  // 原目录在 sessions 下的相对路径（相对 sessions 根），还原时据此回位
  const rootSessions = sessionsRoot(home);
  const relFromRoot = file.dir.startsWith(rootSessions) ? file.dir.slice(rootSessions.length).replace(/^[\\/]/, "") : null;
  if (relFromRoot === null) {
    throw new PluginError("forbidden-path", "session directory is not inside the sessions root; refusing to move it");
  }
  const title = typeof hint.title === "string" && hint.title.length > 0
    ? hint.title
    : (await readDisplayFields(home, sessionId)).title;

  // 目标目录先建（rename 不会自动建父级），但此刻里面什么都没有 ——
  // 若下面的移动作失败，这里会被整个删掉，不留任何痕迹。
  await mkdir(target, { recursive: true });

  // 会话目录整体移入回收站的一个子目录 session/，与 meta.json 并列
  const dest = join(target, "session");
  let copyFallback = false;
  try {
    await rename(file.dir, dest);
  } catch (error) {
    if (error?.code !== "EXDEV") {
      // 真正的失败（EPERM 占用、EBUSY 等）：把刚建的空目录清掉再抛，
      // 否则它会成为一个持续返回 409 trash-exists 的残缺条目
      await rm(target, { recursive: true, force: true }).catch(() => {});
      throw error;
    }
    // 跨盘：复制 + 校验字节数 + 删源。标记 copyFallback 让还原路径知道
    // 源目录可能已被删（不能假设 rename 可用）。
    copyFallback = true;
    try {
      await cp(file.dir, dest, { recursive: true, errorOnExist: true, force: false });
      const copied = await dirBytes(dest);
      if (copied !== bytes) {
        throw new PluginError("copy-mismatch", `cross-device copy size mismatch (${copied} != ${bytes}); source left untouched`);
      }
      await rm(file.dir, { recursive: true, force: false });
    } catch (copyError) {
      // 复制失败时源目录还在，回收站里的半成品必须清掉，否则同样会留下残缺条目
      await rm(target, { recursive: true, force: true }).catch(() => {});
      throw copyError;
    }
  }

  // 移动作已成功，这时才写 meta。meta 写失败会留下「有 session/、无 meta」
  // 的条目：它不可还原，但 listTrash 能看见、purge 能删掉 —— 可收敛的异常状态，
  // 比「有 meta、无 session/」那种不可还原又持续阻塞重试的残缺条目好。
  const meta = {
    sessionId,
    title,
    cwd: typeof hint.cwd === "string" ? hint.cwd : null,
    deletedAt: Date.now(),
    wasArchived: hint.wasArchived === true,
    relPath: relFromRoot,
    bytes,
    copyFallback,
  };
  await writeJsonAtomic(join(target, META_NAME), meta);

  return { trashedId: sessionId, bytes, relPath: relFromRoot, copyFallback };
}

/**
 * 从回收站还原：把 session/ 目录移回原位置，并删掉 meta。
 *
 * 原位置已存在时拒绝（不覆盖任何现存会话目录）。
 * @param {string} home
 * @param {string} trashedId
 * @returns {Promise<{ sessionId: string, wasArchived: boolean, bytes: number }>}
 */
export async function restoreFromTrash(home, trashedId) {
  assertSessionId(trashedId);
  const dir = await assertInsideTrash(home, join(trashRoot(home), trashedId));
  if (!(await exists(dir))) {
    throw new PluginError("not-found", `no trash entry named '${trashedId}'`);
  }
  const metaPath = join(dir, META_NAME);
  let meta = null;
  try {
    meta = JSON.parse(await readFile(metaPath, "utf8"));
  } catch {
    throw new PluginError("trash-corrupt", `trash entry '${trashedId}' has no readable meta.json; cannot determine the original location`);
  }
  if (typeof meta?.relPath !== "string" || meta.relPath.length === 0) {
    throw new PluginError("trash-corrupt", `trash entry '${trashedId}' meta.json has no relPath`);
  }
  const source = join(dir, "session");
  if (!(await exists(source))) {
    throw new PluginError("trash-corrupt", `trash entry '${trashedId}' has no session payload directory`);
  }
  const destination = join(sessionsRoot(home), meta.relPath);
  if (await exists(destination)) {
    throw new PluginError("target-exists", `original location already exists: ${destination}; refusing to overwrite`);
  }
  await mkdir(join(destination, ".."), { recursive: true });
  await rename(source, destination);
  await rm(dir, { recursive: true, force: true });
  return {
    sessionId: typeof meta.sessionId === "string" ? meta.sessionId : trashedId,
    wasArchived: meta.wasArchived === true,
    bytes: Number.isFinite(meta.bytes) ? meta.bytes : 0,
  };
}

/**
 * 永久删除单条回收站条目。这是唯一的真正 rm 路径。
 *
 * 三层保护：路径必须在 trash/ 下（assertInsideTrash）、不能是 trash 根、
 * trashedId 通过白名单校验。删前统计字节数用于回执（删除后无法再 stat）。
 * @param {string} home
 * @param {string} trashedId
 * @returns {Promise<{ deleted: true, bytes: number }>}
 */
export async function purgeTrashed(home, trashedId) {
  assertSessionId(trashedId);
  const dir = await assertInsideTrash(home, join(trashRoot(home), trashedId));
  if (!(await exists(dir))) {
    throw new PluginError("not-found", `no trash entry named '${trashedId}'`);
  }
  const bytes = (await dirBytes(join(dir, "session"))) + (await dirBytes(dir));
  // 用 realpath 后的路径做 rm 目标；force:false 让"已经不存在"显式暴露
  await rm(dir, { recursive: true, force: false });
  return { deleted: true, bytes };
}

/**
 * 清空回收站：逐条 purge，任一失败不中断，最后报告成功/失败计数。
 *
 * 刻意不用 rm(trashRoot, recursive) 一次性递归删除：那样无法报告每条的实际
 * 字节数，也无法在部分失败时告知用户剩余条目。逐条删除的代价是 N 次系统
 * 调用，而回收站条目数通常很少，可以接受。
 * @param {string} home
 * @returns {Promise<{ deleted: number, bytes: number, failed: Array<{ trashedId: string, message: string }> }>}
 */
export async function emptyTrash(home) {
  const { entries } = await listTrash(home);
  let deleted = 0;
  let bytes = 0;
  const failed = [];
  for (const entry of entries) {
    try {
      const result = await purgeTrashed(home, entry.trashedId);
      deleted += 1;
      bytes += result.bytes;
    } catch (error) {
      failed.push({ trashedId: entry.trashedId, message: String(error?.message ?? error) });
    }
  }
  return { deleted, bytes, failed };
}
