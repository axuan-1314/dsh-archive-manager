// 批量软删：「把归档列表里的会话全部移入回收站」。
//
// 这是单条 trash 的批量版本，刻意**不新写一套删除逻辑**：每一条都走
// lib/trash.js 的 moveToTrash，保留它全部的顺序约束（先查活体 → 再 rename →
// 最后写 meta）。批量层只负责「决定删哪些」「一条失败怎么办」「最后怎么如实
// 回执」这三件事。
//
// 五个刻意的设计决定（每条都在实现处标注了理由）：
//   1. 目标集合在服务端重算，不接受前端传来的 id 列表。前端列表被 limit
//      截过（默认 200 条），照它删会在第 201 条起静默漏删。
//   2. 单条失败不中断整批。51 条里有一条正在跑 turn，不该让另外 50 条也删
//      不掉；但失败必须逐条如实回报，不能把「删了 50 条」说成「全部完成」。
//      活动探针/停止本身抛错也按「单条失败」处理（归 failed），同样不中断。
//   3. 归档集合原样保留，批量层**不写任何集合**（与单条 trash 同语义，理由
//      见 lib/api.js 的 trash 路由注释）：0.4.0 之前这里每删一条就调一次
//      unarchiveSession，把 id 放回工作区槽位，已删会话当场在工作区列表里
//      复活；随之而来的「摘集合失败就停手」机制也一并删除 —— 它防的失败面
//      已经不存在了。归档记录在归档列表里隐藏（只在回收站 tab 显示），
//      永久删除/清空时由 trash/purge、trash/empty 自动摘掉。
//   4. 日志缺失（hasLog=false）的条目跳过而不是失败。hasLog 严格只看日志
//      文件是否存在：目录也不在时没有可搬的东西；只剩空目录时 moveToTrash
//      虽然仍能整体搬走（bytes=0），但批量路径统一不动空目录，直接归到
//      skipped（reason:"no-log"）—— 这不是「出错了」，混进 failed 会让用户
//      以为有东西坏了。
//   5. 活体检查逐条做，命中就跳过并在回执里带 activity 明细。前端据此告诉
//      用户「有 N 条正在运行，勾『先停止』后重试」。
import { toPublicError } from "./paths.js";
import { collectArchived } from "./scan.js";
import { moveToTrash } from "./trash.js";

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

  // 降级时只 warn 一次：51 条逐条 warn 会把日志刷满，反而埋掉真正的失败。
  if (activity === null || activity === undefined) {
    log.warn("dsh-archive-manager: activity probe unavailable in this profile; bulk trash will not check whether sessions are running");
  }

  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    const sessionId = item.sessionId;

    // 盘上没日志文件的条目（hasLog 严格只看 session.v4.jsonl.zstd）跳过：
    // 它不是「删除失败」，而是没有可删的日志负载。即使剩一个空目录在盘上
    // （hasDir=true, hasLog=false），批量路径也不搬它——空目录该由
    // orphans/remove 清记录/槽位后自然成为无主残渣，混进 failed 更会让人
    // 误以为出了故障。
    if (item.hasLog === false) {
      skipped.push({ sessionId, reason: "no-log" });
      continue;
    }

    // 活体检查（与单条 trash 同判据）到搬文件整段兜错：probe/stop 抛错意味着
    // 「判断不了能不能删」或「停不下来」，与 moveToTrash 失败同口径归 failed
    // （不是 skipped），且不中断后续条目；已经搬走的条数照常累计。
    try {
      // 显式要求停止时不问 probe，直接 stop —— 已经决定要停了，再问一遍只是
      // 多一次宿主往返。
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

      const moved = await moveToTrash(home, sessionId, {
        cwd: item.cwd,
        wasArchived: true,
        title: item.hasTitle === true ? item.title : null,
        // 复用 collectArchived 已经扫好的索引：否则每条都要重扫 298 个会话目录，
        // 实测 23ms/条，整批 300 条就是 7 秒纯浪费
        fileIndex: files,
      });
      bytes += moved.bytes;
      trashedIds.push(moved.trashedId);
    } catch (error) {
      // 单条失败（含活动探针/stop 抛错）只记账不中断：原始错误先写宿主日志
      // （回执里的「details in the host log」必须真的落在日志里），回执本身
      // 经 toPublicError 压成公开形状，fs 细节不外泄（与 api.js 同一套映射）。
      log.error(`dsh-archive-manager: trash/all failed for '${sessionId}'`, error);
      failed.push({ sessionId, ...toPublicError(error) });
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
