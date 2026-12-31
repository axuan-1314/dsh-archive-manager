// 活体会话探针：把「这个会话现在有没有在跑东西」这个问题交给宿主回答。
//
// 为什么不自己猜（比如 stat 日志 mtime、看 ctx.agents 里有没有这个 id）：
// 宿主把「什么算活动」定义成了一个 waterfall 事件 `workspace/session-activity`，
// 每个子系统往里挂一个 provider —— dsh-agent 报 turn、dsh-jobs 报 job、
// dsh-schedule 报 reminder、dsh-subagent 报子代理。只有问这个 waterfall 才能
// 和宿主自己的 archiveSession({stopActivity:false}) 得到完全一致的结论；
// 自己另立判断标准，必然出现「面板说在跑、宿主说没跑」的分歧。
//
// 反向的 `workspace/session-stop` 是同一个机制：宿主 dsh-workspace 的
// stopSessionActivity 就是调它，这里照抄同样的语义（单条失败只 warn），
// 因为「停不掉某个 provider」不该让用户连删除都做不到。
// DSH 0.4.0-rc.1 起该事件负载改为 `{ sessionIds: SessionId[] }`，监听方直接
// 解构 sessionIds 并遍历；这里同时带上旧的 sessionId 字段，兼容两代监听方。

/** 活动查询事件名（宿主 dsh-workspace 读的那一个）。 */
const ACTIVITY_EVENT = "workspace/session-activity";
/** 活动停止事件名（宿主 dsh-workspace 的 stopSessionActivity 读的那一个）。 */
const STOP_EVENT = "workspace/session-stop";

/**
 * 构造活动探针。
 *
 * 返回值是 `{ probe, stop }`；当 ctx 上没有 cordis 的 events mixin（极端降级：
 * 单测桩、非 cordis 宿主）时返回 null —— 调用方（api.js 的 trash）据此跳过
 * 检查并 warn 一次，而不是假装「没有活动」。宁可在日志里留一条「本次无法
 * 判断活体」，也不要静默放行一个正在跑的会话。
 * @param {any} ctx cordis Context（需要 events mixin 的 waterfall/parallel）
 * @param {{ warn: Function }} [log] 日志器，缺省用 ctx.logger
 * @returns {{ probe: (sessionId: string) => Promise<unknown[]>, stop: (sessionId: string) => Promise<void> } | null}
 */
export function makeActivityProbe(ctx, log) {
  if (typeof ctx?.waterfall !== "function" || typeof ctx?.parallel !== "function") return null;
  const sink = log ?? ctx?.logger ?? { warn: () => {} };

  return {
    /**
     * 问一次宿主：这个会话现在有哪些活动条目。
     *
     * provider 抛错时**不吞**：与宿主 archiveSession 的行为一致 —— 判断不了
     * 「有没有在跑」就绝不能往下删文件，让错误冒到路由层变成 5xx 更安全。
     * @param {string} sessionId
     * @returns {Promise<unknown[]>}
     */
    async probe(sessionId) {
      const entries = await ctx.waterfall(ACTIVITY_EVENT, { sessionId }, () => Promise.resolve([]));
      // 没有 provider 时走 fallback 拿到 []；provider 返回非数组视为「没答案」，
      // 归一化成空数组，避免把 undefined 传成「0 条活动」之外的东西给前端。
      return Array.isArray(entries) ? entries : [];
    },

    /**
     * 请求宿主停止该会话的全部活动。
     *
     * 与宿主 stopSessionActivity 同语义：parallel 在任一 provider 失败时抛
     * AggregateError，这里逐条 warn 后返回 —— 停不掉也继续把文件搬走，
     * 否则「有个 provider 坏了」会永久堵死回收站。
     *
     * 负载同时带 `sessionId`（旧版监听方）与 `sessionIds: [sessionId]`
     * （DSH 0.4.0-rc.1 起监听方解构 `{ sessionIds }` 并遍历），缺任一个都会让
     * 对应版本的监听方拿不到 id。
     * @param {string} sessionId
     * @returns {Promise<void>}
     */
    async stop(sessionId) {
      try {
        await ctx.parallel(STOP_EVENT, { sessionId, sessionIds: [sessionId] });
      } catch (error) {
        const failures = error instanceof AggregateError ? error.errors : [error];
        for (const failure of failures) {
          sink.warn(`dsh-archive-manager: stopping activity of '${sessionId}' failed: ${String(failure)}`);
        }
      }
    },
  };
}
