// 回收站：软删 / 列表 / 还原 / 永久删除 / 清空。
//
// 设计要点（为什么这样而不是直接 rm）：
//   1. 永久删除不可逆，宿主也没有回收站能力（session-persistence-jsonl 的
//      README 明确写 "Nothing deletes session files"）。所以插件的删除动作
//      一律先 rename 到自己的 trash 目录，真正的 rm 只发生在 purge/empty。
//   2. rename 同盘原子，跨盘会 EXDEV；trash 与 sessions 都在 DSH_HOME 下，
//      正常同盘。跨盘（软删与还原两个方向）回退为「复制 + 校验字节数 + 删源」：
//      软删复制进本次原子占用的 target，复制/校验失败只清理本次 target；
//      删源失败则保留回收站副本（源可能已部分删除，删副本会丢唯一数据），
//      留给 listTrash 当 corrupt 条目永久删除。还原则复制进 destination 同目录
//      的唯一 staging，校验通过后 rename 发布到 destination，失败只删本次
//      staging、绝不 rm destination（并发还原不会互相删掉已发布副本）。
//      meta.copyFallback 字段仅为兼容旧数据保留，还原不依赖它。
//   3. 每一步都可单独重试，但顺序只能是「先移后用」：先 rename 会话目录，
//      成功后才写 meta.json。反过来（先写 meta 再 rename）一旦 rename 报
//      EPERM/占用，回收站里就留下一个「有 meta、没有 session/」的假条目 ——
//      它不可还原，而且因为目录已存在，此后每次重试永远 409 trash-exists，
//      用户只能先去永久删除才能再试。改顺序后普通失败只清理本次原子占用的
//      目标目录，回收站里什么都不留，重试是干净的。
//   4. 0.3.5 起软删不写任何归档集合与工作区槽位（registry 零依赖）：只搬文件
//      + 写 meta，归档集合由调用方原样保留；摘除只发生在永久删除/清空之后
//      （api.js 的 cleanupDeletedRecord）。历史上「先移文件、后摘索引」的
//      顺序约束随之消失，但「先移后写 meta」的约束仍然成立（见第 3 条）。
import { randomUUID } from "node:crypto";
import { cp, mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import {
  PluginError,
  assertInsideTrash,
  assertSessionId,
  exists,
  isInside,
  isSafeSessionId,
  realish,
  sessionsRoot,
  toPublicError,
  trashRoot,
} from "./paths.js";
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
 * 清理本次请求拥有的临时目录（回收站 target / 还原 staging）。
 *
 * rm 是尽力而为的收尾动作：清理失败不掩盖原始错误，但也不能静默丢弃 ——
 * 把清理错误挂到即将抛出的原始错误上（error 是对象时写 error.cleanupError），
 * 由上层日志/调用方记录：API 路由看到 cleanupError 时即使主错是 4xx 也会把
 * 原错记进宿主日志；fail() 的白名单不透传 cleanupError，所以回执里看不到它。
 * 返回原样 originalError 便于直接 throw。
 * @param {string} path 本次请求拥有、可以安全删除的路径
 * @param {unknown} originalError 即将抛出的原始错误
 * @returns {Promise<unknown>}
 */
async function cleanupOwnedPath(path, originalError) {
  try {
    await rm(path, { recursive: true, force: true });
  } catch (cleanupError) {
    if (originalError !== null && typeof originalError === "object" && Object.isExtensible(originalError)) {
      originalError.cleanupError = cleanupError;
    }
  }
  return originalError;
}

/**
 * 校验 destination 的父目录（以及尚不存在的尾段之上的祖先）真实路径仍在
 * realRoot 内：挡住 sessions 根内已有指向根外的 junction/symlink 子目录被
 * meta.relPath 穿透（如 "link/pwned" 或 "link/newdir/pwned"）。
 * 父目录尚不存在时 realish 回落到根内字面路径，不影响新建 project 目录。
 * @param {string} realRoot realish 后的 sessions 根
 * @param {string} destination 已 resolve 且词法上在根内的目标路径
 * @throws {PluginError} forbidden-path
 */
async function assertRealParentInsideRoot(realRoot, destination) {
  const root = resolve(realRoot);
  let probe = dirname(destination);
  while (true) {
    const realProbe = await realish(probe);
    if (!isInside(root, realProbe)) {
      throw new PluginError("forbidden-path", "restore destination traverses a link that escapes the sessions root; refusing to restore");
    }
    if (resolve(probe) === root) return;
    const parent = dirname(probe);
    if (parent === probe) return;
    probe = parent;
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
 *     （先移后用的新顺序下不会产生这种条目，但历史上留下的、或用户手工删过
 *      session/ 的仍可能存在；标出来才能让面板提示「只能永久删除」）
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
      sessionId: typeof meta?.sessionId === "string" && isSafeSessionId(meta.sessionId) ? meta.sessionId : name,
      // 无标题时回落到 trashedId 占位，同时置 hasTitle=false —— 面板据此
      // 显示「无标题」而不是把 uuid 当成用户起的名字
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
 * 读取单个回收站条目的会话 ID（不删任何文件）。
 *
 * 路径校验、条目存在性与 meta.sessionId 白名单校验都在这里：永久删除前
 * 必须先确认条目存在（404），并用 meta 里的 sessionId 调宿主删除（trashedId
 * 只是目录名）；meta 损坏或 sessionId 非法时回落到已过白名单的 trashedId。
 * @param {string} home
 * @param {string} trashedId
 * @returns {Promise<{ trashedId: string, sessionId: string }>}
 */
export async function readTrashedEntry(home, trashedId) {
  assertSessionId(trashedId);
  const dir = await assertInsideTrash(home, join(trashRoot(home), trashedId));
  if (!(await exists(dir))) {
    throw new PluginError("not-found", `no trash entry named '${trashedId}'`);
  }
  let meta = null;
  try {
    meta = JSON.parse(await readFile(join(dir, META_NAME), "utf8"));
  } catch {
    // meta 损坏的条目仍可永久删除：会话 ID 回落到目录名
  }
  const sessionId = typeof meta?.sessionId === "string" && isSafeSessionId(meta.sessionId)
    ? meta.sessionId
    : trashedId;
  return { trashedId, sessionId };
}

/**
 * 把会话移入回收站（软删）。
 *
 * 步骤严格如下，任一步失败都抛出（下一轮可重试或手工还原）：
 *   1. 校验 sessionId
 *   2. 定位日志目录；不在盘上则拒绝（避免删索引却没有文件的幽灵操作）
 *   3. 先把「不需要动文件就能算出来」的东西全算好（bytes / relPath / 标题）——
 *      这样后面的失败点只剩文件系统动作，不会出现「移了一半才发现算不出来」
 *   4. 用不带 recursive 的 mkdir 原子抢占回收站目标目录；EEXIST 即
 *      trash-exists（不覆盖已有条目，同 id 并发只有一方成功）
 *   5. rename 目录到回收站（EXDEV 时退回复制 + 校验字节数 + 删源；复制/
 *      校验失败只清理本次占用的 target，删源失败保留 target 副本）
 *   6. rename 成功后才写 meta.json（先移后用，见文件头第 3 条）
 *   7. 不碰归档集合与工作区槽位（0.3.5 起软删不依赖 registry）
 *
 * @param {string} home
 * @param {string} sessionId
 * @param {{
 *   title?: string | null,
 *   cwd?: string | null,
 *   wasArchived?: boolean,
 *   fileIndex?: Map<string, { dir: string, hasLog: boolean, bytes: number, mtime: number, birthtime: number }>,
 * }} [hint]
 *   fileIndex 是调用方已经扫好的会话索引（批量路径从 collectArchived 拿）。
 *   不传就按 id 现扫一遍 sessions 目录——批量时那是 O(N²)。
 * @returns {Promise<{ trashedId: string, bytes: number, relPath: string, copyFallback: boolean }>}
 */
export async function moveToTrash(home, sessionId, hint = {}) {
  assertSessionId(sessionId);
  const file = await findSessionFile(home, sessionId, hint.fileIndex);
  // findSessionFile 找不到 = 会话目录与日志文件都不在盘上；只有空目录（hasLog=false）
  // 仍算找到，可以整体搬走（bytes=0，目录收进回收站便于还原/永久删除）。批量
  // 路径 trash/all 在更上层按 item.hasLog===false 归 skipped no-log，不搬空目录。
  if (file === undefined) {
    throw new PluginError("not-found", `session '${sessionId}' has no session directory on disk`);
  }
  const root = trashRoot(home);
  await mkdir(root, { recursive: true });
  const target = join(root, sessionId);

  // 只读动作全部前置：字节数、原始相对路径、标题。这三样都在动文件之前
  // 算完，移动作一旦开始就只剩 mkdir/rename/cp，失败面最小。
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

  // 原子占位：不带 recursive 的 mkdir 由文件系统保证「查不存在 + 创建」不可
  // 分割，目标已存在时精确报 EEXIST。这取代了原先「先 exists(target) 再
  // mkdir(target, {recursive:true})」的 TOCTOU 窗口：同 id 并发只有一方能
  // 拿到 target，另一方直接 trash-exists，不会两方都往同一个目录里搬。
  try {
    await mkdir(target);
  } catch (error) {
    if (error?.code === "EEXIST") {
      throw new PluginError("trash-exists", `trash already holds an entry named '${sessionId}'; purge or restore it first`);
    }
    throw error;
  }
  // mkdir 成功即视为本次请求拥有 target：后续任何失败只清理这个自己创建的
  // 目录（cleanupOwnedPath 失败时把清理错误挂到原错上），绝不碰别人的同名
  // 条目（EEXIST 时根本走不到这里）。
  // 会话目录整体移入回收站的一个子目录 session/，与 meta.json 并列
  const dest = join(target, "session");
  let copyFallback = false;
  try {
    await rename(file.dir, dest);
  } catch (error) {
    if (error?.code !== "EXDEV") {
      // 真正的失败（EPERM 占用、EBUSY 等）：把本次拥有的空目录清掉再抛，
      // 否则它会成为一个「永远 409 trash-exists」的假条目
      await cleanupOwnedPath(target, error);
      throw error;
    }
    // 跨盘：复制 + 校验字节数 + 删源。copyFallback 仅作记录/兼容旧数据保留
    // （还原方向是否走回退由 rename 是否 EXDEV 决定，不依赖这个字段）。
    copyFallback = true;
    try {
      await cp(file.dir, dest, { recursive: true, errorOnExist: true, force: false });
      const copied = await dirBytes(dest);
      if (copied !== bytes) {
        throw new PluginError("copy-mismatch", `cross-device copy size mismatch (${copied} != ${bytes}); source left untouched`);
      }
    } catch (copyError) {
      // cp 抛错或校验不一致：源目录完好，本次拥有的 target（含半成品副本）
      // 必须清掉，否则同样是假条目
      await cleanupOwnedPath(target, copyError);
      throw copyError;
    }
    // 副本已复制并校验通过，这时才删源。若删源失败，绝不删 target 副本：
    // 源目录可能已被部分删除，连副本一起删会让唯一数据彻底丢失。保留
    // target（缺 meta.json 的 corrupt 条目：listTrash 看得见、可永久删除），
    // 把原错抛给调用方。
    await rm(file.dir, { recursive: true, force: false });
  }

  // 移动作已成功，这时才写 meta。meta 写失败会留下「有 session/、无 meta」
  // 的条目：它不可还原，但 listTrash 能看见、purge 能删掉 —— 可收敛的坏状态，
  // 比「有 meta、无 session/」那种不可还原又永远挡住重试的假条目好。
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
 * 护栏（都在动文件之前校验，失败时不改任何文件）：
 *   - meta.relPath 必须是非空字符串，且不是绝对路径、解析后严格落在
 *     sessions 真实根目录之内（不等于根自身）；越界抛 forbidden-path。
 *   - destination 的父目录（及尚不存在的尾段之上的祖先）经 realish 后仍须
 *     在 sessions 真实根内，挡住根内 junction/symlink 子目录被 relPath 穿透。
 *   - meta.sessionId 若为字符串必须过 isSafeSessionId；否则抛 trash-corrupt
 *     （非字符串/缺失回落到 trashedId）。
 *   - 原位置已存在时拒绝（target-exists，不覆盖任何现存会话目录）。
 *
 * 跨盘（rename 报 EXDEV）时回退为：cp 到 destination 同目录的唯一 staging
 * 目录 → 字节数校验 → rename(staging, destination) 原子发布 → 删回收站源。
 * cp/校验/发布任一步失败只清理本次 staging、保留回收站源，绝不 rm
 * destination；发布时目标已存在抛 target-exists。校验通过发布成功后才删源
 * 与回收站目录。meta.copyFallback 仅为兼容旧数据保留，还原不依赖它。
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
  // sessionId 若存在必须是白名单形态（它会回传调用方并用于后续 archiveSession）；
  // 非字符串/缺失保持原回落 trashedId（已过 assertSessionId）。
  if (typeof meta.sessionId === "string" && !isSafeSessionId(meta.sessionId)) {
    throw new PluginError("trash-corrupt", `trash entry '${trashedId}' meta.json has an unsafe sessionId`);
  }
  // 路径守卫：relPath 必须是相对路径，且解析后严格落在 sessions 根目录之内
  // （不等于根自身）。用 realish 取真实根，sessions 根是 junction/symlink 时
  // 也能正确比较；用 resolve 归一化挡住 "../" 与绝对路径越界。
  const realRoot = await realish(sessionsRoot(home));
  const destination = resolve(realRoot, meta.relPath);
  if (isAbsolute(meta.relPath) || !isInside(realRoot, destination) || destination === resolve(realRoot)) {
    throw new PluginError("forbidden-path", `trash entry '${trashedId}' relPath escapes the sessions root; refusing to restore`);
  }
  // 路径守卫第二层：destination 词法上在根内还不够 —— sessions 根内已有的
  // junction/symlink 子目录可能指向根外，relPath 经由它就能穿透出去。
  await assertRealParentInsideRoot(realRoot, destination);
  const source = join(dir, "session");
  if (!(await exists(source))) {
    throw new PluginError("trash-corrupt", `trash entry '${trashedId}' has no session payload directory`);
  }
  if (await exists(destination)) {
    // 公开文案不带 destination 路径：错误会原样回给客户端，盘上位置只留在日志
    throw new PluginError("target-exists", "original location already exists; refusing to overwrite");
  }
  await mkdir(dirname(destination), { recursive: true });
  try {
    await rename(source, destination);
  } catch (error) {
    if (error?.code !== "EXDEV") throw error;
    // 跨盘（sessions 与回收站不在同一卷）：回退为「复制到 destination 同目录
    // 的唯一 staging → 校验字节数 → rename(staging, destination) 发布 → 删源」。
    // 不把 cp 目标直接设成 destination：并发还原同一 trashedId（或宿主并发建
    // 出同 id 目录）时，失败方若无条件 rm(destination) 会把先成功者刚发布的
    // 唯一副本删掉。staging 是本次请求独占的路径，失败只清理它，绝不 rm
    // destination；发布用 rename 原子落位，失败时若 destination 已存在按
    // target-exists 报告，否则抛原错。
    // meta.copyFallback 只为兼容旧数据保留，还原不依赖它：是否走回退只由
    // rename 是否报 EXDEV 决定（旧条目缺这个字段也能跨盘还原）。
    const staging = `${destination}.restoring-${randomUUID()}`;
    try {
      await cp(source, staging, { recursive: true, errorOnExist: true, force: false });
    } catch (copyError) {
      // 复制失败：只清本次 staging，回收站源与可能已存在的 destination 都不动
      await cleanupOwnedPath(staging, copyError);
      throw copyError;
    }
    const sourceBytes = await dirBytes(source);
    const stagingBytes = await dirBytes(staging);
    if (sourceBytes !== stagingBytes) {
      // 校验不一致：清掉本次 staging 并保留回收站源
      const mismatch = new PluginError("copy-mismatch", `cross-device restore size mismatch (${stagingBytes} != ${sourceBytes}); trash entry left untouched`);
      await cleanupOwnedPath(staging, mismatch);
      throw mismatch;
    }
    try {
      await rename(staging, destination);
    } catch (renameError) {
      // 发布失败：只删本次 staging；目标已被别人（并发还原/宿主）占住时
      // 如实报 target-exists，否则抛原错
      const publishError = (await exists(destination))
        ? new PluginError("target-exists", "original location already exists; refusing to overwrite")
        : renameError;
      await cleanupOwnedPath(staging, publishError);
      throw publishError;
    }
    // 发布成功后才删回收站源；删源失败也不回滚 destination（副本已完整落位，
    // 不能因为回收站收尾失败就把唯一副本删掉）。此时回收站条目的 meta 可读、
    // session/ 也还在，listTrash 会把它判定为正常条目（corrupt:false）——
    // 即残留一条显示正常的重复条目，不会自动消失，需用户在回收站永久删除。
    await rm(source, { recursive: true, force: false });
  }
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
 * 三道闸：路径必须在 trash/ 下（assertInsideTrash）、不能是 trash 根、
 * trashedId 过白名单。删前统计字节数用于回执（删后 stat 不到）。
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
 * 刻意不用 rm(trashRoot, recursive) 一把梭：那样无法报告每条的实际字节数，
 * 也无法在部分失败时告诉用户还剩什么。逐条删的代价是 N 次系统调用，回收站
 * 条目数是个位数到几十，可接受。
 *
 * beforePurge 可选回调：每条负载删除之前调用一次（路由层用它做 live 检查与
 * 宿主 deleteSession）。回调抛错时该条不进入 purge，负载原样保留，并归入
 * failed（错误经 toPublicError 压缩）后继续处理其余条目。
 *
 * onPurged 可选回调：每条负载真删掉之后调用一次（路由层用它同步摘掉宿主的
 * 归档记录与工作区槽位）。回调自身抛错不影响已完成的 purge 计数，也不会
 * 进 failed —— 文件已经删掉是既成事实，索引清理失败由回调方另行记账。
 *
 * log 可选宿主日志（`{ error, warn, info }`）：每条 purge 失败都先
 * `log.error("dsh-archive-manager: trash/empty failed for '<trashedId>'", error)`
 * 记录原始异常，再把错误经 toPublicError 压成公开回执 —— 非 PluginError 的
 * 回执只给通用文案 "details in the host log"，原始 fs 细节只能靠这条日志找回。
 * log 缺失（或没有 error 方法）时安全跳过，不影响清空流程。
 *
 * failed 里的错误经 toPublicError 映射为 `{ trashedId, code, message }`：
 * PluginError 保留自身 code/message，其它异常只给通用文案（fs 细节不外泄）。
 * @param {string} home
 * @param {{
 *   beforePurge?: (entry: object) => void | Promise<void>,
 *   onPurged?: (entry: object, result: { deleted: true, bytes: number }) => void | Promise<void>,
 *   log?: { error?: Function, warn?: Function, info?: Function } | null,
 * }} [options]
 * @returns {Promise<{ deleted: number, bytes: number, failed: Array<{ trashedId: string, code: string, message: string }> }>}
 */
export async function emptyTrash(home, options = {}) {
  const { entries } = await listTrash(home);
  const beforePurge = typeof options.beforePurge === "function" ? options.beforePurge : null;
  const onPurged = typeof options.onPurged === "function" ? options.onPurged : null;
  const log = options.log !== null && typeof options.log === "object" ? options.log : null;
  let deleted = 0;
  let bytes = 0;
  const failed = [];
  for (const entry of entries) {
    if (beforePurge !== null) {
      try {
        await beforePurge(entry);
      } catch (error) {
        if (log !== null && typeof log.error === "function") {
          log.error(`dsh-archive-manager: trash/empty failed for '${entry.trashedId}'`, error);
        }
        failed.push({ trashedId: entry.trashedId, ...toPublicError(error) });
        continue;
      }
    }
    let result;
    try {
      result = await purgeTrashed(home, entry.trashedId);
    } catch (error) {
      if (log !== null && typeof log.error === "function") {
        log.error(`dsh-archive-manager: trash/empty failed for '${entry.trashedId}'`, error);
      }
      failed.push({ trashedId: entry.trashedId, ...toPublicError(error) });
      continue;
    }
    deleted += 1;
    bytes += result.bytes;
    if (onPurged !== null) {
      try {
        await onPurged(entry, result);
      } catch {
        // 回调只做索引侧记账，失败不改变 purge 的成败判定
      }
    }
  }
  return { deleted, bytes, failed };
}
