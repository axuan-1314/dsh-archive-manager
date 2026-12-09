// 批量软删：「把归档列表里的会话全部移入回收站」。
//
// 这是单条 trash 的批量版本，刻意**不新写一套删除逻辑**：每一条都走
// lib/trash.js 的 moveToTrash，保留它全部的顺序约束（先查活体 → 再 rename →
// 最后写 meta）。批量层只负责「决定删哪些」「一条失败怎么办」「最后怎么如实
// 回执」这三件事。
//
// 五个刻意的设计决定（每条都在实现处标注了理由）：
//   1. 目标集合在服务端重算，不接受前端传来的 id 列表。前端列表被 limit
//      截断（默认 200 条），按它删除会在第 201 条起静默漏删。
//   2. 单条失败不中断整批。一条会话正在跑 turn，不应让整批中其余会话也
//      无法删除；但失败必须逐条如实回报，不能把部分成功说成「全部完成」。
//   3. 归档集合原样保留，批量层**不写任何集合**（与单条 trash 同语义，理由
//      见 lib/api.js 的 trash 路由注释）：逐个调用 unarchiveSession 会把 id
//      放回工作区槽位，已删会话会重新出现在工作区列表里。归档记录的收尾
//      交给「清理孤儿记录」。
//   4. 有日志缺失（hasLog=false）的条目跳过而不是失败。moveToTrash 对这类
//      会话会抛 not-found，但那不是故障，而是「这条本来就没有文件」，
//      混进 failed 会让用户误以为发生故障。单独归到 skipped。
//   5. 活体检查逐条做，命中就跳过并在回执里带 activity 明细。前端据此告诉
//      用户「有 N 条正在运行，勾『先停止』后重试」。
import { PluginError } from "./paths.js";
import { collectArchived } from "./scan.js";
import { moveToTrash } from "./trash.js";

/**
 * 把错误压成可回传客户端的形状。
 *
 * PluginError 的 message 是刻意写给用户看、不含内部路径的；其它异常（fs 的
 * EPERM 带绝对路径、ENOENT 带盘上位置）一律只给一句通用提示，真实原因留在
 * 宿主日志里 —— 与 api.js 的 fail() 同一套策略，否则批量回执会成为一个绕过
 * 错误信息白名单的旁路。
 * @param {unknown} error
 * @returns {{ code: string, message: string }}
 */
function describeFailure(error) {
  if (error instanceof PluginError) {
    return { code: error.code, message: error.message };
  }
  return { code: "internal", message: "internal error (details in the host log)" };
}

/**
 * 从活动明细里取 kind 列表（与 api.js 单条路径同一套取法）。
 * @param {unknown[]} entries
 * @returns {string[]}
 */
function activityKinds(entries) {
  return entries
    .map((entry) => (entry !== null && typeof entry === "object" ? entry.kind : undefined))
    .filter((kind) => typeof kind === "string" && kind.length > 0);
}

/**
 * 批量把归档会话移入回收站。
 *
 * @param {string} home
 * @param {{
 *   query?: string,
 *   stopActivity?: boolean,
 *   activity: { probe: Function, stop: Function } | null,
 *   log: { info: Function, warn: Function, error: Function },
 * }} options
 *   本函数对 workspaceRegistry 零依赖（归档集合原样保留，见文件头第 3 条）。
 * @returns {Promise<{
 *   requested: number,
 *   trashed: number,
 *   bytes: number,
 *   skipped: Array<{ sessionId: string, reason: string, activity?: unknown[] }>,
 *   failed: Array<{ sessionId: string, code: string, message: string }>,
 *   trashedIds: string[],
 * }>}
 */
export async function trashAll(home, { query, stopActivity, activity, log }) {
  const { items, files } = await collectArchived(home, { query: query });
  const skipped = [];
  const failed = [];
  const trashedIds = [];
  let bytes = 0;

  // 降级时只 warn 一次：逐条重复 warn 会产生大量重复日志，掩盖真正的失败。
  if (activity === null || activity === undefined) {
    log.warn("dsh-archive-manager: activity probe unavailable in this profile; bulk trash will not check whether sessions are running");
  }

  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    const sessionId = item.sessionId;

    // 盘上没日志的条目（归档集合里有、文件不在）跳过：它不是「删除失败」，
    // 而是本来就没有可删的东西。moveToTrash 会抛 not-found，混进 failed 会
    // 让回执看起来像发生了故障。
    if (item.hasLog === false) {
      skipped.push({ sessionId, reason: "no-log" });
      continue;
    }

    // 活体检查（与单条 trash 同判据）。显式要求停止时不问 probe，直接 stop ——
    // 已经决定要停了，再问一遍只是多一次宿主往返。
    if (activity !== null && activity !== undefined) {
      if (stopActivity === true) {
        await activity.stop(sessionId);
      } else {
        const entries = await activity.probe(sessionId);
        if (Array.isArray(entries) && entries.length > 0) {
          skipped.push({ sessionId, reason: "session-active", activity: entries });
          continue;
        }
      }
    }

    try {
      const moved = await moveToTrash(home, sessionId, {
        cwd: item.cwd,
        wasArchived: true,
        title: item.hasTitle === true ? item.title : null,
        // 复用 collectArchived 已经扫好的索引：否则每条都要重新扫描 sessions
        // 目录，批量处理时会产生不必要的重复 IO
        fileIndex: files,
      });
      bytes += moved.bytes;
      trashedIds.push(moved.trashedId);
    } catch (error) {
      failed.push({ sessionId, ...describeFailure(error) });
      continue;
    }
  }

  const trashed = trashedIds.length;
  log.info(
    `dsh-archive-manager: bulk trash — requested ${items.length}, trashed ${trashed}, ` +
    `skipped ${skipped.length}, failed ${failed.length} (${bytes} bytes moved)`,
  );

  return {
    requested: items.length,
    trashed,
    bytes,
    skipped,
    failed,
    trashedIds,
  };
}
