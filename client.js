// dsh-archive-manager client 半边 —— 归档管理面板（「归档 / 回收站」两个 tab）。
//
// 职责（单文件）：
//   · sidebar.panellist（id=dsh-archive-manager, order=30, label="归档"）：侧栏图标。
//   · main（key=dsh-archive-manager）：主面板。
//       归档 tab —— 搜索（150ms 防抖）、列表（标题 · 目录 · 大小 · 相对时间 · 所属工作区）、
//         行内展开详情（首条用户消息 + 事件数）、「恢复」二次确认、「移入回收站」二次确认
//         （附「先停止该会话的活动」勾选，对应契约的 stopActivity）。
//       回收站 tab —— 搜索（纯前端过滤已加载条目）、列表、行内展开详情（detail 以 {trashedId} 请求）、
//         「还原」、「永久删除」二次确认（文案写明不可恢复）、
//         右上「清空回收站」（必须手输确认词「清空」才解锁按钮，始终按全量条目计）。
//       顶部统计条（stats 端点）；所有破坏性操作成功后 toast 报**实际释放字节数**并刷新两个列表。
//
// 几处复用（都在本文件内，不跨插件）：
//   · ConfirmStrip —— 八处确认共用一个组件，靠 props 区分文案/确认词/配色；Escape 取消、
//       打开时焦点移入（可用确认词输入框否则取消按钮），关闭后由页面还原到触发元素
//   · useEndpoint  —— 三个列表共用一套「序号挡旧响应 + 卸载防线 + 刷新」
//   · runExclusive —— 七个破坏性操作共用「全局只允许一个在途 + 结束后解锁」
//
// 几个非显然的决定（理由都写在实现处）：
//   ① 单文件、不 import 任何 @deepseek-ai/*：react 由官方模块表内置 require，插件只声明 inject=["slots"]。
//   ② fetch 用相对路径 "api/dsh-archive-manager/..."（**不带前导斜杠**）：页面被反代到子路径时
//      同样成立；同源请求自动带 cookie，不手拼域名也不手拼 /api 绝对路径。
//   ③ 不做乐观更新：归档集合与回收站目录是同一份盘上事实，一律「先写后端 → 再按后端真值刷新」。
//      宁可慢一拍，也不要显示"已恢复"却发现会话没动。
//   ④ 破坏性操作一律行内二次确认，不用 window.confirm：主面板是内嵌 web 面板，原生弹窗脱离主题、
//      也不能在按钮旁写清"释放多少字节 / 不可恢复"，而行内确认条两件事都能做到。
//   ⑤ 卸载防线：所有异步回调先读 aliveRef，卸载后不再 setState；列表/详情请求另配递增序号，
//      只认最后一次（搜索连打时旧响应不得覆盖新结果）。这两条现在集中在 useEndpoint。
//   ⑥ 详情按 sessionId 缓存在内存：detail 端点要按魔数切帧解压多帧 zstd，
//      同一行反复展开不该反复付这份成本。
window.__ModuleLoader__.load({
  id: "dsh-archive-manager",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;

    const react = require("react");
    const { useState, useEffect, useRef, useCallback } = react;

    //#region 常量（契约阈值集中放这里，改口径只改一处）
    const API_PREFIX = "api/dsh-archive-manager/"; // 相对路径：不带前导斜杠
    // 防抖窗口集中由 SEARCH_DEBOUNCE_MS 控制（150ms）：后端热起来后一次 list 只有几十毫秒，
    // 窗口再长就成了搜索延迟的主要来源；150ms 仍然足够挡掉连打
    const SEARCH_DEBOUNCE_MS = 150;
    const LIST_LIMIT = 200; // 单次最多拉多少条（后端可再收紧）；超出部分如实提示走搜索
    const TOAST_MS = 4200;
    const TOAST_ERR_MS = 7000;
    const CLOCK_TICK_MS = 30000; // 相对时间每隔半分钟重算一次（"3 分钟前"不该停在打开页面那一刻）
    const AUTO_REFRESH_MS = 5000; // 面板打开期间的兜底自动刷新间隔（宿主订阅不可用或漏事件时靠它）
    const EMPTY_CONFIRM_WORD = "清空"; // 清空回收站的确认词
    // 「全部移入回收站」的确认词。比清空回收站多一个字：这条动作一次搬走整个
    // 归档集合（几十到几百条），比清空回收站更该拦住手滑。
    const TRASH_ALL_CONFIRM_WORD = "全部移入";
    //#endregion

    //#region css（dam-* 手写类；所有 --dsw-alias-* 都带 fallback，主题切换自动跟随）
    const css = [
      "@keyframes dam-spin{to{transform:rotate(360deg)}}",
      ".dam-glyph{display:block}",
      ".dam-page{display:flex;flex-direction:column;height:100%;min-height:0;box-sizing:border-box;" +
        "padding:16px 20px;gap:12px;color:var(--dsw-alias-label-primary,#e6e6e6);font-size:13px;line-height:1.5}",
      ".dam-page *{box-sizing:border-box}",
      // tab 面板挂在外层 .dam-page 之内：只要伸缩与间距，不重复外层的内边距
      ".dam-tabPanel{flex:1;min-height:0;display:flex;flex-direction:column;gap:10px}",
      ".dam-head{display:flex;align-items:flex-end;gap:16px;flex-wrap:wrap;flex:none}",
      ".dam-headText{flex:1;min-width:170px}",
      ".dam-title{margin:0;font-size:17px;font-weight:600;color:var(--dsw-alias-label-primary,#e6e6e6)}",
      ".dam-sub{margin:3px 0 0;font-size:12px;color:var(--dsw-alias-label-secondary,#a0a0a6)}",
      ".dam-chips{display:flex;align-items:center;gap:8px;flex-wrap:wrap}",
      ".dam-chip{display:inline-flex;align-items:baseline;gap:6px;padding:4px 10px;border-radius:8px;font-size:12px;" +
        "border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.26));" +
        "background:var(--dsw-alias-bg-l1,rgba(128,128,128,.06));color:var(--dsw-alias-label-secondary,#a0a0a6);white-space:nowrap}",
      ".dam-chipVal{font-size:13px;font-weight:600;color:var(--dsw-alias-label-primary,#e6e6e6);font-variant-numeric:tabular-nums}",
      ".dam-tabs{display:flex;gap:2px;flex:none;border-bottom:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.2))}",
      ".dam-tab{position:relative;border:0;background:transparent;color:var(--dsw-alias-label-secondary,#a0a0a6);" +
        "font-family:inherit;font-size:13px;padding:7px 12px 9px;cursor:pointer;border-radius:6px 6px 0 0}",
      ".dam-tab:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.1));color:var(--dsw-alias-label-primary,#e6e6e6)}",
      // 写操作在途时禁止切 tab（见按钮上的 disabled）：灰显并去掉手型光标
      ".dam-tab:disabled{opacity:.45;cursor:default}",
      ".dam-tab[aria-selected=true]{color:var(--dsw-alias-label-primary,#e6e6e6);font-weight:600}",
      ".dam-tab[aria-selected=true]::after{content:'';position:absolute;left:8px;right:8px;bottom:-1px;height:2px;" +
        "border-radius:2px;background:var(--dsw-alias-brand-primary,#4a7dfc)}",
      ".dam-tab:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#4a7dfc);outline-offset:-2px}",
      ".dam-tabCount{display:inline-block;margin-left:6px;padding:0 5px;border-radius:99px;font-size:11px;font-weight:600;" +
        "background:var(--dsw-alias-bg-l2,rgba(128,128,128,.16));color:var(--dsw-alias-label-secondary,#a0a0a6);" +
        "font-variant-numeric:tabular-nums}",
      ".dam-toolbar{display:flex;align-items:center;gap:10px;flex-wrap:wrap;flex:none}",
      ".dam-search{position:relative;display:flex;align-items:center;flex:1;min-width:180px;max-width:420px}",
      ".dam-inp{flex:1;min-width:0;border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.3));border-radius:8px;" +
        "background:var(--dsw-alias-bg-l1,rgba(128,128,128,.06));color:var(--dsw-alias-label-primary,#e6e6e6);" +
        "padding:6px 10px;font-size:13px;font-family:inherit}",
      ".dam-inp::placeholder{color:var(--dsw-alias-label-tertiary,#7c7c82)}",
      ".dam-inp:focus{outline:none;border-color:var(--dsw-alias-brand-primary,#4a7dfc)}",
      ".dam-inp:disabled{opacity:.5}",
      ".dam-searchInp{padding-right:32px}",
      ".dam-searchClear{position:absolute;right:4px;top:50%;transform:translateY(-50%);border:0;background:transparent;" +
        "color:var(--dsw-alias-label-secondary,#a0a0a6);font-size:15px;line-height:1;padding:4px 6px;border-radius:6px;cursor:pointer}",
      ".dam-searchClear:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.14));" +
        "color:var(--dsw-alias-label-primary,#e6e6e6)}",
      // 确认条打开或写操作在途时清空按钮跟着禁用：灰显并去掉手型光标
      ".dam-searchClear:disabled{opacity:.45;cursor:default}",
      ".dam-toolbarRight{display:flex;align-items:center;gap:10px;margin-left:auto}",
      ".dam-hint{font-size:12px;color:var(--dsw-alias-label-secondary,#a0a0a6)}",
      ".dam-btn{border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.32));background:transparent;" +
        "color:var(--dsw-alias-label-primary,#e6e6e6);border-radius:7px;padding:4px 10px;font-size:12px;" +
        "font-family:inherit;cursor:pointer;white-space:nowrap}",
      ".dam-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.14))}",
      ".dam-btn:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#4a7dfc);outline-offset:1px}",
      ".dam-btn:disabled{opacity:.45;cursor:default}",
      ".dam-btnPrimary{border-color:transparent;background:var(--dsw-alias-button-ghost-active-fill,rgba(128,128,128,.22));font-weight:600}",
      ".dam-btnPrimary:hover:not(:disabled){background:var(--dsw-alias-button-ghost-active-hover,rgba(128,128,128,.3))}",
      ".dam-btnDanger{border-color:rgba(224,82,82,.45);color:var(--dsw-alias-state-error-primary,#e05252)}",
      ".dam-btnDanger:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover-danger,rgba(224,82,82,.14))}",
      ".dam-btnSolidDanger{border-color:transparent;background:var(--dsw-alias-state-error-primary,#e05252);color:#fff;font-weight:600}",
      ".dam-btnSolidDanger:hover:not(:disabled){opacity:.86;background:var(--dsw-alias-state-error-primary,#e05252)}",
      ".dam-list{flex:1;min-height:0;overflow-y:auto;display:flex;flex-direction:column;gap:6px;padding:2px 2px 4px}",
      // flex:none 是必需的：.dam-list 是列向 flex，条目一旦允许收缩，几十条就会被
      // 平分、各自压成几像素高的细线（overflow:hidden 又让它连溢出内容都看不见）。
      ".dam-item{flex:none;border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.2));border-radius:10px;" +
        "background:var(--dsw-alias-bg-l1,rgba(128,128,128,.05));overflow:hidden}",
      ".dam-item:hover{border-color:var(--dsw-alias-border-l3,rgba(128,128,128,.34))}",
      ".dam-itemOpen{border-color:var(--dsw-alias-border-l3,rgba(128,128,128,.4))}",
      ".dam-row{display:flex;align-items:center;gap:12px;padding:9px 12px}",
      ".dam-rowMain{flex:1;min-width:0;display:flex;flex-direction:column;gap:3px;background:transparent;border:0;" +
        "padding:0;text-align:left;color:inherit;font:inherit;cursor:pointer;border-radius:6px}",
      ".dam-rowMain:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#4a7dfc);outline-offset:3px}",
      ".dam-rowTitle{font-size:13px;font-weight:600;color:var(--dsw-alias-label-primary,#e6e6e6);" +
        "overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
      // 无标题条目：颜色降级 + 斜体，一眼能区分「用户真这么起名」与「压根没标题」
      ".dam-rowTitleUntitled{font-weight:500;font-style:italic;color:var(--dsw-alias-label-tertiary,#7c7c82)}",
      ".dam-rowMeta{display:flex;align-items:center;gap:6px;flex-wrap:wrap;font-size:12px;min-width:0;" +
        "color:var(--dsw-alias-label-secondary,#a0a0a6)}",
      ".dam-cwd{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11.5px;max-width:42%;" +
        "overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
      ".dam-sep{color:var(--dsw-alias-label-tertiary,#7c7c82)}",
      ".dam-num{font-variant-numeric:tabular-nums}",
      ".dam-badge{font-size:11px;padding:0 6px;border-radius:99px;white-space:nowrap;max-width:100%;" +
        "overflow:hidden;text-overflow:ellipsis;" +
        "background:var(--dsw-alias-bg-l2,rgba(128,128,128,.18));color:var(--dsw-alias-label-secondary,#a0a0a6)}",
      ".dam-badgeWarn{background:rgba(209,160,63,.18);color:var(--dsw-alias-state-warn-label,#d1a03f)}",
      ".dam-rowActions{display:flex;gap:6px;flex:none}",
      ".dam-detail{border-top:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.18));padding:10px 12px;" +
        "display:flex;flex-direction:column;gap:6px;background:var(--dsw-alias-bg-l2,rgba(0,0,0,.14))}",
      ".dam-detailHead{display:flex;align-items:center;gap:10px;flex-wrap:wrap;font-size:12px;" +
        "color:var(--dsw-alias-label-secondary,#a0a0a6)}",
      ".dam-detailHint{display:flex;align-items:center;gap:8px;flex-wrap:wrap}",
      ".dam-detailLabel{font-weight:600;color:var(--dsw-alias-label-primary,#e6e6e6)}",
      ".dam-mono{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11.5px}",
      ".dam-msg{margin:0;padding:8px 10px;border-radius:8px;font-family:inherit;font-size:12px;line-height:1.6;" +
        "background:var(--dsw-alias-markdown-code-block,rgba(0,0,0,.18));" +
        "color:var(--dsw-alias-label-primary,#e6e6e6);white-space:pre-wrap;word-break:break-word;" +
        "max-height:190px;overflow:auto}",
      ".dam-confirm{display:flex;align-items:center;gap:10px;flex-wrap:wrap;padding:8px 12px;font-size:12px;" +
        "border-top:1px solid rgba(209,160,63,.35);background:rgba(209,160,63,.10)}",
      ".dam-confirmDanger{border-top-color:rgba(224,82,82,.45);background:rgba(224,82,82,.11)}",
      ".dam-confirmText{flex:1;min-width:180px;color:var(--dsw-alias-label-primary,#e6e6e6)}",
      ".dam-confirmText b{font-weight:600}",
      ".dam-confirmActions{display:flex;align-items:center;gap:8px;flex:none}",
      ".dam-check{display:inline-flex;align-items:center;gap:6px;font-size:12px;white-space:nowrap;" +
        "color:var(--dsw-alias-label-secondary,#a0a0a6)}",
      ".dam-check input{accent-color:var(--dsw-alias-brand-primary,#4a7dfc)}",
      // 确认面板内的错误行：409「会话还在跑」这类「现在不行」的拒因就地显示，
      // 不能塞进 toast —— toast 会自己消失，用户回来时已经不知道为什么要重试了
      ".dam-confirmErr{flex-basis:100%;font-size:12px;line-height:1.5;padding:6px 8px;border-radius:7px;" +
        "background:rgba(224,82,82,.14);color:var(--dsw-alias-state-error-primary,#e05252)}",
      ".dam-confirmPanel{display:flex;flex-direction:column;gap:10px;padding:12px;border-radius:10px;flex:none;" +
        "border:1px solid rgba(224,82,82,.45);background:rgba(224,82,82,.1)}",
      ".dam-confirmRow{display:flex;align-items:center;gap:10px;flex-wrap:wrap}",
      ".dam-confirmRow .dam-inp{flex:0 1 210px}",
      ".dam-empty{padding:16px 14px;display:flex;flex-direction:column;gap:6px;border-radius:10px;flex:none;" +
        "border:1px dashed var(--dsw-alias-border-l2,rgba(128,128,128,.3));" +
        "background:var(--dsw-alias-bg-l1,rgba(128,128,128,.04))}",
      ".dam-emptyTitle{font-size:13px;font-weight:600;color:var(--dsw-alias-label-primary,#e6e6e6)}",
      ".dam-emptyHint{font-size:12px;color:var(--dsw-alias-label-secondary,#a0a0a6)}",
      ".dam-state{display:flex;align-items:center;gap:10px;flex:none;padding:14px 12px;border-radius:10px;" +
        "font-size:12.5px;color:var(--dsw-alias-label-secondary,#a0a0a6)}",
      ".dam-spinner{width:13px;height:13px;border-radius:50%;flex:none;animation:dam-spin .8s linear infinite;" +
        "border:2px solid var(--dsw-alias-border-l3,rgba(128,128,128,.4));" +
        "border-top-color:var(--dsw-alias-brand-primary,#4a7dfc)}",
      ".dam-stateErr{background:rgba(224,82,82,.1);color:var(--dsw-alias-label-primary,#e6e6e6)}",
      ".dam-stateMsg{flex:1;min-width:160px}",
      ".dam-toast{position:fixed;right:20px;bottom:20px;z-index:60;max-width:min(420px,80vw);padding:10px 14px;" +
        "border-radius:10px;font-size:12.5px;line-height:1.5;box-shadow:0 8px 24px rgba(0,0,0,.28);" +
        "background:var(--dsw-alias-toast-bg,rgba(40,40,44,.98));color:var(--dsw-alias-toast-label,#f2f2f4);" +
        "border:1px solid var(--dsw-alias-border-l3,rgba(128,128,128,.34))}",
      ".dam-toastOk{border-left:3px solid var(--dsw-alias-state-success-primary,#3fa86a)}",
      ".dam-toastErr{border-left:3px solid var(--dsw-alias-state-error-primary,#e05252)}",
    ];
    function ensureCss() {
      if (typeof document === "undefined") return;
      const id = "dsh-archive-manager-client-css";
      if (document.getElementById(id)) return;
      const style = document.createElement("style");
      style.id = id;
      style.textContent = css.join("\n");
      document.head.appendChild(style);
    }
    //#endregion

    //#region 纯函数（无副作用，便于 review / 单测）
    // 字节数：B 档取整（"3.0 B" 没有意义），KB 以上一位小数（8.55MB 读作 8.6 MB）
    function formatBytes(bytes) {
      const value = Number(bytes);
      if (!Number.isFinite(value) || value <= 0) return "0 B";
      const units = ["B", "KB", "MB", "GB", "TB"];
      let size = value;
      let unit = 0;
      while (size >= 1024 && unit < units.length - 1) {
        size /= 1024;
        unit += 1;
      }
      if (unit === 0) return Math.round(size) + " B";
      return (size >= 100 ? size.toFixed(0) : size.toFixed(1)) + " " + units[unit];
    }

    function pad2(n) {
      return n < 10 ? "0" + n : String(n);
    }

    // 绝对时间：给 title 用（相对时间看不清具体哪天）
    function formatDateTime(ts) {
      const value = Number(ts);
      if (!Number.isFinite(value) || value <= 0) return "时间未知";
      const date = new Date(value);
      return date.getFullYear() + "-" + pad2(date.getMonth() + 1) + "-" + pad2(date.getDate()) +
        " " + pad2(date.getHours()) + ":" + pad2(date.getMinutes());
    }

    // 相对时间：30 天以上直接给日期（"87 天前" 不如 "2026-08-01" 有用）
    function formatRelative(ts, now) {
      const value = Number(ts);
      const current = Number(now);
      if (!Number.isFinite(value) || value <= 0) return "时间未知";
      const base = Number.isFinite(current) && current > 0 ? current : Date.now();
      const diff = Math.max(0, base - value); // 未来时间（时钟漂移）按"刚刚"处理，不印负数
      const minute = 60000;
      const hour = 3600000;
      const day = 86400000;
      if (diff < minute) return "刚刚";
      if (diff < hour) return Math.floor(diff / minute) + " 分钟前";
      if (diff < day) return Math.floor(diff / hour) + " 小时前";
      if (diff < day * 30) return Math.floor(diff / day) + " 天前";
      return formatDateTime(value).slice(0, 10);
    }

    function shortId(id) {
      const text = typeof id === "string" ? id : "";
      if (text.length <= 14) return text;
      return text.slice(0, 8) + "…" + text.slice(-4);
    }

    // 标题回落顺序与后端一致：标题 → 会话 id（回收站条目两种 id 都试）。
    // 后端在没有缓存标题时把 title 填成 sessionId 并置 hasTitle=false（实测：5 条
    // 空会话的 projcache 里 title.val 与 titleInput.first 都是 null）。那种情况下
    // uuid 不是用户起的名字，要显式标成「无标题」而不是当成标题印出来。
    function titleOf(entry) {
      const id = entry && typeof entry.sessionId === "string" && entry.sessionId.length > 0
        ? entry.sessionId
        : (entry && typeof entry.trashedId === "string" ? entry.trashedId : "");
      if (entry && entry.hasTitle === false) {
        return id.length > 0 ? "（无标题）" + shortId(id) : "（无标题会话）";
      }
      const title = entry && typeof entry.title === "string" ? entry.title.trim() : "";
      if (title.length > 0) return title;
      return id.length > 0 ? id : "（无标题会话）";
    }

    function describeError(error) {
      if (error === null || error === undefined) return "未知错误";
      if (typeof error === "string") return error;
      const message = error && typeof error.message === "string" ? error.message : "";
      return message.length > 0 ? message : String(error);
    }

    // 计数类字段容错：后端给不出数字时用兜底文案，不把 NaN 印到界面上
    function countText(value, fallback) {
      const n = Number(value);
      return Number.isFinite(n) && n >= 0 ? String(Math.floor(n)) : fallback;
    }

    // 破坏性操作的成功文案里，「释放多少」必须来自后端返回值（trash/purge、trash/empty 的 value.bytes）。
    // 后端没回报数字时明说没拿到，绝不用列表里那份 bytes 冒充实际释放量。
    function releasedText(bytes) {
      const n = Number(bytes);
      if (!Number.isFinite(n) || n < 0) return "释放字节数未由后端回报";
      return "释放 " + formatBytes(n);
    }

    // 详情接口的「软错误」：后端在解压/读盘失败时仍回 ok:true，把原因放在 value.error。
    // 返回去掉首尾空白的原因（非空字符串才算），否则 null。软错误响应不能进详情缓存
    // （否则「重试」永远拿到同一份失败结果），但界面要照常展示原因。
    function detailSoftError(value) {
      if (value === null || typeof value !== "object") return null;
      if (typeof value.error !== "string") return null;
      const message = value.error.trim();
      return message.length > 0 ? message : null;
    }

    // 归档工具栏计数文案。搜索命中被 LIST_LIMIT 截断时，必须同时报出后端给的
    // 命中总数与已列出条数，不能只印可见条数让用户以为只匹配了这么多。
    function archiveCountLabel(shown, total, query) {
      if (typeof query === "string" && query.length > 0) {
        // 用户已经在搜索了：再说「用搜索缩小范围」别扭，改成「用更精确的关键词」
        if (total > shown) return "匹配 " + total + " 条 · 已列出 " + shown + " 条（用更精确的关键词缩小范围）";
        return "匹配 " + shown + " 条";
      }
      if (total > shown) return "共 " + total + " 条 · 已列出 " + shown + " 条（用搜索缩小范围）";
      return "共 " + total + " 条";
    }

    // 当前可见列表里日志缺失（hasLog === false）的条数，用于批量清理孤儿确认面板
    // 的参考数字。最终目标仍由后端全量重算，这里只帮用户对上号。
    function countNoLogItems(items) {
      if (!Array.isArray(items)) return 0;
      let count = 0;
      for (const item of items) {
        if (item !== null && typeof item === "object" && item.hasLog === false) count += 1;
      }
      return count;
    }

    // 批量清理孤儿确认面板的范围说明。archiveItems === null 表示列表尚未加载
    // （或首次 list 失败）：这时不能报「当前列表可见 0 条」——那不是 0 条，只是还没拿到；
    // 只有列表已加载（数组）才给可见参考数，并始终说明最终目标由后端全量重算。
    function orphanScopeText(items) {
      if (items === null || items === undefined) {
        return "列表尚未加载，最终目标由后端全量重算（不受当前搜索范围影响）；" +
          "有日志的会话不会被改动。已移入回收站的归档会话不在本列表显示，";
      }
      return "当前列表可见 " + countNoLogItems(items) + " 条日志缺失记录；最终目标由后端全量重算，可能更多，" +
        "不受当前搜索范围影响；有日志的会话不会被改动。已移入回收站的归档会话不在本列表显示，";
    }

    // 回收站搜索（纯前端过滤已加载的条目）：对标题、目录、会话 ID 与回收站条目 ID
    // 做小写子串匹配；trim 后为空的查询不过滤。标题走 titleOf，无标题条目按回落 id 也能搜到。
    function trashEntryMatches(entry, needle) {
      if (entry === null || typeof entry !== "object") return false;
      const fields = [titleOf(entry), entry.cwd, entry.sessionId, entry.trashedId];
      for (const field of fields) {
        if (typeof field === "string" && field.toLowerCase().indexOf(needle) !== -1) return true;
      }
      return false;
    }

    function filterTrashEntries(entries, query) {
      const list = Array.isArray(entries) ? entries : [];
      const needle = typeof query === "string" ? query.trim().toLowerCase() : "";
      if (needle.length === 0) return list;
      return list.filter((entry) => trashEntryMatches(entry, needle));
    }

    // 回收站工具栏计数文案：无搜索词保持「共 N 条 · 占用 X」；有搜索词时同时报
    // 命中数 M 与全量 N —— 清空回收站始终作用于全量，不能被搜索范围缩小。
    function trashCountLabel(matched, total, bytesText, query) {
      if (typeof query === "string" && query.trim().length > 0) {
        return "匹配 " + matched + " 条 · 共 " + total + " 条 · 占用 " + bytesText;
      }
      return "共 " + total + " 条 · 占用 " + bytesText;
    }

    // 详情缓存 / 请求以复合 key 区分来源：归档 "session:<sessionId>"、回收站 "trash:<trashedId>"。
    // 两个列表可能出现同一个 id，只用裸 id 会互相命中对方的缓存，也会把请求发到错误的字段。
    function archiveDetailKey(sessionId) {
      return "session:" + sessionId;
    }

    function trashDetailKey(trashedId) {
      return "trash:" + trashedId;
    }

    // 复合 key → detail 端点请求体：归档 {sessionId}、回收站 {trashedId}（后端两者互斥）。
    function detailRequestForKey(key) {
      const text = typeof key === "string" ? key : "";
      if (text.indexOf("trash:") === 0) return { trashedId: text.slice("trash:".length) };
      if (text.indexOf("session:") === 0) return { sessionId: text.slice("session:".length) };
      return { sessionId: text };
    }

    // trash/restore 半成功契约：value.archiveError 为 null 或 {code, message}。
    // 返回非 null 的错误表示文件已回原位但归档态没恢复，调用方须如实说明现状。
    function trashRestoreArchiveError(value) {
      if (value === null || typeof value !== "object") return null;
      return value.archiveError ? value.archiveError : null;
    }

    // 回收站还原的完全成功文案：只有删除前确实是归档态（或旧后端没回 wasArchived）
    // 才说「回到归档状态」；明确回报 wasArchived === false 时只报「已回到原位置」。
    function trashRestoreSuccessText(entry, value) {
      const restoredToArchive = !(value !== null && typeof value === "object" && value.wasArchived === false);
      return restoredToArchive
        ? "已从回收站还原「" + titleOf(entry) + "」，会话回到归档状态（可在归档页恢复）"
        : "已从回收站还原「" + titleOf(entry) + "」，会话已回到原位置";
    }

    // 把后端 409 带回的 activity 明细压成一句人能读的话（如 "turn"、"turn、tool"）。
    // 为什么按 kind 取：宿主的 waterfall 条目形状可能变，但「在跑什么」这件事
    // 一定体现在 kind 上；取不到 kind 就退到 JSON 摘要，再不行说「未知活动」——
    // 宁可显示得粗，也不能在这里抛异常把确认面板整个打坏。
    function activityText(activity) {
      const list = Array.isArray(activity) ? activity : [];
      const labels = [];
      for (const entry of list) {
        let label = "";
        if (typeof entry === "string") label = entry.trim();
        else if (entry && typeof entry === "object" && typeof entry.kind === "string") label = entry.kind.trim();
        else if (entry !== null && entry !== undefined) {
          try {
            label = JSON.stringify(entry).slice(0, 40);
            // `{}` / `[]` 这种摘要等于什么都没说，退回「未知活动」更有用
            if (label === "{}" || label === "[]" || label === '""') label = "";
          } catch {
            label = "";
          }
        }
        if (label.length > 0 && labels.indexOf(label) === -1) labels.push(label);
      }
      return labels.length > 0 ? labels.join("、") : "未知活动";
    }
    //#endregion

    //#region API（一个出口：统一 POST + 统一拆 {ok,value|error}）
    async function callApi(name, payload) {
      const url = API_PREFIX + name;
      let response = null;
      try {
        response = await fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload === undefined ? {} : payload),
          // 同源默认已带 cookie；显式写是为了反代改写路径时行为不变
          credentials: "same-origin",
        });
      } catch (error) {
        // 网络层失败与业务失败分开报：前者是"后端没挂上"，后者是"操作被拒"，用户该找的对象不同
        throw new Error("连不上后端（" + describeError(error) + "），请确认 dsh-archive-manager 宿主半已加载");
      }
      let body = null;
      try {
        body = await response.json();
      } catch (error) {
        body = null; // 空响应/反代错误页：留给下面统一报错，不当成成功
      }
      if (body === null || typeof body !== "object") {
        throw new Error("后端返回了非 JSON 响应（HTTP " + response.status + "）");
      }
      if (body.ok !== true) {
        const detail = body.error && typeof body.error === "object" ? body.error : {};
        const code = typeof detail.code === "string" ? detail.code : "";
        const message = typeof detail.message === "string" && detail.message.length > 0
          ? detail.message
          : "HTTP " + response.status;
        const failure = new Error(code.length > 0 ? message + "（" + code + "）" : message);
        failure.code = code; // 保留错误码，调用方按需分辨（如"会话仍在运行"）
        // 409 session-active 会在 error.activity 里带活动明细，界面要显示「正在运行：turn」。
        // 不带上它，用户只能看到一句「现在不能删」，不知道该等什么。
        failure.activity = detail.activity;
        // 永久删除/清空时宿主索引已清理但回收站负载删除失败：错误里携带已被宿主
        // 删除的会话 ID，失败分支也要把它们从侧栏会话列表移除并刷新真值。
        failure.removedSessionIds = detail.removedSessionIds;
        throw failure;
      }
      return body.value === undefined ? null : body.value;
    }
    //#endregion

    //#region 小渲染工厂（无 JSX：统一走 createElement）
    function el(type, props) {
      const children = Array.prototype.slice.call(arguments, 2);
      return react.createElement.apply(react, [type, props].concat(children));
    }

    function chipEl(label, value) {
      return el("span", { className: "dam-chip" }, label, el("b", { className: "dam-chipVal" }, value));
    }

    function loadingBox(text) {
      return el("div", { className: "dam-state", role: "status", "aria-live": "polite" },
        el("span", { className: "dam-spinner", "aria-hidden": "true" }),
        el("span", null, text));
    }

    function errorBox(message, onRetry) {
      return el("div", { className: "dam-state dam-stateErr", role: "alert" },
        el("span", { className: "dam-stateMsg" }, "加载失败：" + message),
        el("button", { className: "dam-btn", type: "button", onClick: onRetry }, "重试"));
    }

    function emptyBox(title, hint) {
      return el("div", { className: "dam-empty" },
        el("div", { className: "dam-emptyTitle" }, title),
        hint ? el("div", { className: "dam-emptyHint" }, hint) : null);
    }

    // 确认条：八处确认（恢复 / 移入回收站 / 还原 / 永久删除 / 全部移入 / 清空 /
    // 清理单条孤儿 / 批量清理孤儿）除文案与有无确认词之外结构完全一样，收成一个组件。
    //   panel=false → 行内条，挂在被操作的那一行下面
    //   panel=true  → 独立面板，作用于整个列表
    //   tone=danger → 不可逆动作的配色
    // error 一律**就地**渲染（不走 toast）：toast 会消失，用户回头只剩一个点不动的按钮。
    /**
     * @param {{
     *   tone?: "warn" | "danger",
     *   panel?: boolean,
     *   text: any,
     *   checkbox?: { label: string, checked: boolean, disabled: boolean, onChange: (checked: boolean) => void } | null,
     *   error?: string | null,
     *   word?: { value: string, placeholder: string, label?: string, disabled: boolean, onChange: (value: string) => void } | null,
     *   actions: Array<{ label: string, onClick: () => void, kind?: "primary" | "danger", disabled?: boolean }>,
     *   onCancel: () => void,
     *   cancelDisabled?: boolean,
     * }} props
     */
    function ConfirmStrip(props) {
      const dangerous = props.tone === "danger";
      const panel = props.panel === true;
      const children = [el("div", { className: "dam-confirmText", key: "text" }, props.text)];

      // 键盘：Escape 取消（root 上统一监听，输入框/按钮里按下的 Escape 会冒泡到这里）。
      // 只要确认条内按下 Escape 就先 preventDefault + stopPropagation 吞掉事件，避免冒泡到外层
      // 触发宿主/全局的 Escape 行为；写操作在途（cancelDisabled）时与取消按钮同一道闸：
      // 吞掉 Escape 但不调用 onCancel，避免中断在途请求的可见上下文。
      const onKeyDown = (event) => {
        if (event === null || event === undefined || event.key !== "Escape") return;
        event.preventDefault();
        if (typeof event.stopPropagation === "function") event.stopPropagation();
        if (props.cancelDisabled === true) return;
        props.onCancel();
      };

      if (props.checkbox) {
        const box = props.checkbox;
        children.push(el("label", { className: "dam-check", key: "check" },
          el("input", {
            type: "checkbox",
            checked: box.checked,
            disabled: box.disabled,
            onChange: (event) => box.onChange(event.target.checked),
          }),
          box.label));
      }
      if (props.error) {
        children.push(el("div", { className: "dam-confirmErr", role: "alert", key: "err" }, props.error));
      }

      const buttons = [];
      const wordProps = props.word ?? null;
      // 打开时把焦点移入确认条：有可用的确认词输入框就聚焦它，否则落在「取消」按钮上
      // （危险操作默认焦点在取消，避免回车误确认）；同一时刻只给一个控件 autoFocus。
      const wordAutoFocus = wordProps !== null && !wordProps.disabled;
      if (wordProps !== null) {
        const word = wordProps;
        buttons.push(el("input", {
          className: "dam-inp",
          type: "text",
          key: "word",
          value: word.value,
          placeholder: word.placeholder,
          // 显式 aria-label：placeholder 会在输入后消失，读屏器不该因此失去标签
          "aria-label": word.label ?? word.placeholder,
          disabled: word.disabled,
          autoFocus: wordAutoFocus,
          onChange: (event) => word.onChange(event.target.value),
        }));
      }
      for (const action of props.actions) {
        buttons.push(el("button", {
          className: "dam-btn " + (action.kind === "danger"
            ? "dam-btnSolidDanger"
            : (action.kind === "primary" ? "dam-btnPrimary" : "")),
          type: "button",
          key: "act-" + action.label,
          disabled: action.disabled === true,
          onClick: action.onClick,
        }, action.label));
      }
      buttons.push(el("button", {
        className: "dam-btn",
        type: "button",
        key: "cancel",
        disabled: props.cancelDisabled === true,
        autoFocus: !wordAutoFocus,
        onClick: props.onCancel,
      }, "取消"));

      if (panel) {
        children.push(el("div", { className: "dam-confirmRow", key: "acts" }, buttons));
        return el("div", { className: "dam-confirmPanel", onKeyDown: onKeyDown }, children);
      }
      children.push(el("div", { className: "dam-confirmActions", key: "acts" }, buttons));
      return el("div", { className: "dam-confirm" + (dangerous ? " dam-confirmDanger" : ""), onKeyDown: onKeyDown }, children);
    }
    //#endregion

    //#region 详情缓存 / 在途请求 controller（纯工厂：不依赖 React，直接可测）
    // 把「按详情 key 缓存成功详情 + 序号作废旧在途响应 + 软错误不缓存 + 重试先删缓存」
    // 从 ArchiveManagerPage 里抽出来。页面只负责把状态输出接回 setDetailState、
    // 请求接到 callApi("detail", ...)、存活判断接到 aliveRef.current。
    // key 由页面决定（归档 "session:<id>" / 回收站 "trash:<id>"）：controller 只按 key
    // 存取，两个列表出现相同 id 时也不会互相命中缓存。
    //   · 每次 open（含缓存命中）无条件推进序号：作废此前在途响应；
    //   · close（收起）也推进序号；
    //   · 只有 detailSoftError(value) === null 的响应才写缓存；软错误仍展示但不缓存；
    //   · retry 先删缓存再强制重新请求（硬/软错误重试都走它）；
    //   · isAlive() 为 false 后不再回调 onChange、也不写缓存。
    /**
     * @param {{
     *   fetchDetail: (key: string) => Promise<any>,
     *   isAlive?: () => boolean,
     *   onChange?: (state: { id: string, loading: boolean, value: any, error: string | null }) => void,
     * }} options
     */
    function createDetailController(options) {
      const config = options !== null && typeof options === "object" ? options : {};
      const fetchDetail = config.fetchDetail;
      if (typeof fetchDetail !== "function") {
        throw new TypeError("createDetailController 需要 fetchDetail 函数");
      }
      const isAlive = typeof config.isAlive === "function" ? config.isAlive : () => true;
      const onChange = typeof config.onChange === "function" ? config.onChange : () => {};
      const cache = Object.create(null);
      let seq = 0;

      function emit(state) {
        if (!isAlive()) return;
        onChange(state);
      }

      function open(key) {
        // 序号在最前面无条件递增：缓存命中也要作废此前在途的请求，
        // 否则旧请求后回来会覆盖这次展开，把界面卡在「正在读取」或旧内容上。
        const current = ++seq;
        if (!isAlive()) return undefined;
        const cached = cache[key];
        if (cached !== undefined) {
          const state = { id: key, loading: false, value: cached, error: null };
          emit(state);
          return state;
        }
        const loadingState = { id: key, loading: true, value: null, error: null };
        emit(loadingState);
        let request;
        try {
          request = Promise.resolve(fetchDetail(key));
        } catch (error) {
          request = Promise.reject(error);
        }
        request.then(
          (value) => {
            if (!isAlive() || current !== seq) return;
            // 只有不含软错误的响应才进缓存：解压多帧 zstd 很贵，同一行成功结果只解一次；
            // 软错误是读盘/解压的一时失败，缓存下来会让「重试」永远拿到同一份失败结果。
            if (detailSoftError(value) === null) cache[key] = value;
            emit({ id: key, loading: false, value: value, error: null });
          },
          (error) => {
            if (!isAlive() || current !== seq) return;
            emit({ id: key, loading: false, value: null, error: describeError(error) });
          },
        );
        return loadingState;
      }

      // 详情重试：先删缓存项再重新打开，确保拿到的是重新请求的结果而不是旧缓存
      function retry(key) {
        delete cache[key];
        return open(key);
      }

      function close() {
        seq += 1; // 收起时作废在途请求：回来时不得用旧结果覆盖新展开
      }

      function hasCached(key) {
        return cache[key] !== undefined;
      }

      return { open: open, retry: retry, close: close, hasCached: hasCached };
    }
    //#endregion

    //#region 数据加载 hook
    // 三个列表（归档 / 回收站 / 统计）原本各写一遍「序号挡旧响应 + 卸载防线 +
    // loading/error + 手动刷新」，约 90 行几乎逐字重复。收成一处之后，
    // 「旧响应不得覆盖新结果」「卸载后不 setState」这两条只在**这里**需要保证。
    /**
     * 拉一次 POST 端点，返回 { value, loading, error, reload }。
     *
     * 失败时**保留上一次的 value**：刷新失败不该把用户正在看的列表清空。
     * 只有成功响应才调用 onSuccess —— 归档列表要靠它记录「列表对应的查询词」。
     * @param {{
     *   aliveRef: { current: boolean },
     *   endpoint: string,
     *   body: Record<string, unknown>,
     *   deps: unknown[],
     *   enabled?: boolean,
     *   initialLoading?: boolean,
     *   onSuccess?: (value: any) => void,
     *   onError?: (message: string) => void,
     * }} options
     */
    function useEndpoint({ aliveRef, endpoint, body, deps, enabled = true, initialLoading = true, onSuccess, onError }) {
      const [state, setState] = useState({ value: null, loading: initialLoading, error: null });
      const [tick, setTick] = useState(0);
      const seqRef = useRef(0);
      // reloadQuiet 标记：本次 effect 不发 loading:true（后台自动刷新不闪「刷新中…」）
      const silentRef = useRef(false);
      // body 每帧重建，但只按 deps 重新请求：用 ref 取最新值，避免把 body 塞进依赖
      const bodyRef = useRef(body);
      bodyRef.current = body;
      const successRef = useRef(onSuccess);
      successRef.current = onSuccess;
      const errorRef = useRef(onError);
      errorRef.current = onError;
      const reload = useCallback(() => setTick((n) => n + 1), []);
      const reloadQuiet = useCallback(() => {
        silentRef.current = true;
        setTick((n) => n + 1);
      }, []);

      useEffect(() => {
        if (!enabled) {
          silentRef.current = false;
          return undefined;
        }
        // 在 effect 体里快照回调：它捕获的是「触发本次请求的那次渲染」的变量
        // （比如当时的 query），而不是响应回来时的最新值 —— 后者已经被下一次
        // 请求的序号作废，用它记账会把「列表对应哪个查询」记错。
        const onOk = successRef.current;
        const onFail = errorRef.current;
        const silent = silentRef.current;
        silentRef.current = false;
        const seq = ++seqRef.current;
        if (!silent) setState((prev) => ({ value: prev.value, loading: true, error: null }));
        callApi(endpoint, bodyRef.current)
          .then((value) => {
            if (!aliveRef.current || seq !== seqRef.current) return;
            setState({ value: value, loading: false, error: null });
            if (typeof onOk === "function") onOk(value);
          })
          .catch((error) => {
            if (!aliveRef.current || seq !== seqRef.current) return;
            const message = describeError(error);
            setState((prev) => ({ value: prev.value, loading: false, error: message }));
            if (typeof onFail === "function") onFail(message);
          });
        return undefined;
        // eslint-disable-next-line react-hooks/exhaustive-deps -- deps 由调用方声明（query / tab 等），body 走 ref
      }, [enabled, tick].concat(deps));

      return { value: state.value, loading: state.loading, error: state.error, reload, reloadQuiet };
    }
    //#endregion

    //#region 宿主工作区快照订阅（归档页自动刷新用）
    //
    // 宿主官方客户端把工作区状态暴露成带 getSnapshot/subscribe 的 store：
    // ctx.get("workspaces").list（ui-workspace 的 hooks 也直接用这个 store）。
    // 用户从侧栏归档/取消归档一个会话后 archivedSessionIds 变化，订阅能立刻
    // 把归档管理面板刷新出来，不必切走再切回。取不到这个服务（无 workspace UI
    // 的 profile 或宿主改内部结构）时不影响页面，仍由定时 + 聚焦兜底刷新。
    const runtime = { ctx: null, workspacesSource: null };

    /**
     * 从插件客户端 ctx 解析宿主服务：优先 ctx.get(name)，退化到同名属性。
     * @param {any} ctx
     * @param {string} name
     * @returns {any}
     */
    function getHostService(ctx, name) {
      try {
        if (ctx !== null && typeof ctx === "object" && typeof ctx.get === "function") {
          const service = ctx.get(name);
          if (service !== null && service !== undefined) return service;
        }
      } catch { /* 试属性兜底 */ }
      try {
        if (ctx !== null && typeof ctx === "object" && ctx[name] !== undefined) return ctx[name];
      } catch { /* ignore */ }
      return null;
    }

    /**
     * 从插件客户端 ctx 解析工作区列表 store；取不到返回 null。
     * @param {any} ctx
     * @returns {{ getSnapshot: () => any, subscribe: (listener: () => void) => (() => void) | void } | null}
     */
    function resolveWorkspacesSource(ctx) {
      const candidates = [];
      const workspaces = getHostService(ctx, "workspaces");
      if (workspaces !== null && workspaces.list !== undefined) candidates.push(workspaces.list);
      const ui = getHostService(ctx, "uiWorkspace");
      if (ui !== null && ui.workspaces !== null && ui.workspaces !== undefined && ui.workspaces.list !== undefined) {
        candidates.push(ui.workspaces.list);
      }
      for (const source of candidates) {
        if (source !== null && source !== undefined
          && typeof source.getSnapshot === "function"
          && typeof source.subscribe === "function") {
          return source;
        }
      }
      return null;
    }

    /**
     * 解析宿主客户端会话列表服务（ClientSessions，提供 refresh 与 handleSessionRemoved）。
     * 旧宿主或测试环境没有该服务时返回 null，调用方静默跳过同步。
     * @param {any} ctx
     * @returns {{ refresh?: Function, handleSessionRemoved?: Function } | null}
     */
    function resolveSessionsSource(ctx) {
      const service = getHostService(ctx, "sessions");
      if (service === null || typeof service !== "object") return null;
      if (typeof service.refresh !== "function" && typeof service.handleSessionRemoved !== "function") return null;
      return service;
    }

    /**
     * 刷新一次宿主会话列表（吞掉同步/异步异常，绝不阻断插件主流程）。
     * @param {any} ctx
     * @returns {Promise<void>}
     */
    async function refreshHostSessionsOnce(ctx) {
      const service = resolveSessionsSource(ctx);
      if (service === null || typeof service.refresh !== "function") return;
      try {
        const pending = service.refresh();
        if (pending !== null && pending !== undefined && typeof pending.then === "function") await pending;
      } catch { /* 刷新失败只影响侧栏及时性，不影响本插件的成功回执 */ }
    }

    /**
     * 非阻塞刷新宿主会话列表一次（面板挂载、移入回收站、批量移入、清理孤儿后使用）。
     * @param {any} ctx
     * @returns {Promise<void>}
     */
    function refreshHostSessions(ctx) {
      return refreshHostSessionsOnce(ctx);
    }

    /**
     * 永久删除/清空成功后同步宿主会话列表：先对每个被删 id 调 handleSessionRemoved
     * 做确定性移除（在途旧 refresh 会把这些 remove mutation 应用到旧基线，不会把
     * 已删会话带回来），再刷新一次与服务端真值对账。
     * @param {any} ctx
     * @param {string[]} sessionIds
     * @returns {Promise<void>}
     */
    async function syncSessionsAfterRemoval(ctx, sessionIds) {
      const service = resolveSessionsSource(ctx);
      if (service === null) return;
      const ids = Array.isArray(sessionIds) ? sessionIds : [];
      const seen = new Set();
      if (typeof service.handleSessionRemoved === "function") {
        for (const raw of ids) {
          if (typeof raw !== "string" || raw.length === 0 || seen.has(raw)) continue;
          seen.add(raw);
          try {
            service.handleSessionRemoved(raw);
          } catch { /* 单条移除失败交给后面的 refresh 对账 */ }
        }
      }
      await refreshHostSessionsOnce(ctx);
    }

    /**
     * 回收站还原成功后同步宿主会话列表：还原让会话重新出现在 session.list 里，
     * 需要 refresh 把基线补回来；连刷两次确保第一次若复用的是还原前已发出的
     * 在途请求，第二次一定能拿到还原后的新基线。
     * @param {any} ctx
     * @returns {Promise<void>}
     */
    async function syncSessionsAfterRestore(ctx) {
      const service = resolveSessionsSource(ctx);
      if (service === null || typeof service.refresh !== "function") return;
      await refreshHostSessionsOnce(ctx);
      await refreshHostSessionsOnce(ctx);
    }

    /**
     * 工作区快照签名：只取会改变归档列表内容的字段（归档集合 + 工作区
     * 归属/标题/目录/槽位），用于「事件来了但内容没变」时抑制无谓刷新。
     * @param {any} snapshot
     * @returns {string}
     */
    function workspaceSnapshotSignature(snapshot) {
      if (snapshot === null || typeof snapshot !== "object") return "";
      const archived = Array.isArray(snapshot.archivedSessionIds) ? snapshot.archivedSessionIds.join(",") : "";
      const items = Array.isArray(snapshot.items)
        ? snapshot.items.map((item) => {
            if (item === null || typeof item !== "object") return "";
            const id = item.workspaceId !== undefined ? item.workspaceId : (item.id !== undefined ? item.id : "");
            const title = typeof item.title === "string" ? item.title : "";
            const path = typeof item.path === "string" ? item.path : (typeof item.cwd === "string" ? item.cwd : "");
            const sessions = Array.isArray(item.sessionIds) ? item.sessionIds.join(",") : "";
            return id + "|" + title + "|" + path + "|" + sessions;
          }).join(";")
        : "";
      return archived + "||" + items;
    }

    /**
     * 页面是否处于不可见状态（后台标签页/最小化）。测试环境没有 document 时视为可见。
     * @returns {boolean}
     */
    function documentHidden() {
      return typeof document !== "undefined" && document !== null && document.hidden === true;
    }

    // ---- 确认条焦点捕获 / 还原 ----
    // 打开确认条前记下触发元素（document.activeElement），关闭后把焦点还回去。
    // 测试/非浏览器环境可能没有 document，DOM 也可能已卸载：一律静默跳过，不能影响确认流程。
    function captureActiveElement() {
      try {
        if (typeof document === "undefined" || document === null) return null;
        const active = document.activeElement;
        return active === undefined ? null : active;
      } catch {
        return null;
      }
    }

    function restoreFocusTo(element) {
      if (element === null || element === undefined) return;
      try {
        if (typeof element.focus !== "function") return;
        if (element.isConnected === false) return;
        element.focus();
      } catch {
        // DOM 缺失 / 元素已卸载：静默跳过
      }
    }
    //#endregion

    //#region 侧栏图标（sidebar.panellist 只给 { size, active }，label 由侧栏自己渲染）
    function ArchivePanelIcon(props) {
      const raw = props && Number(props.size);
      const size = Number.isFinite(raw) && raw > 0 ? raw : 18;
      return el("svg", {
        className: "dam-glyph",
        width: size,
        height: size,
        viewBox: "0 0 24 24",
        fill: "none",
        stroke: "currentColor", // 跟随侧栏的选中/悬停色，不写死颜色
        strokeWidth: 1.7,
        strokeLinecap: "round",
        strokeLinejoin: "round",
        "aria-hidden": "true",
        focusable: "false",
      },
        el("rect", { x: 3, y: 4, width: 18, height: 4, rx: 1.4 }),
        el("path", { d: "M5 8v10.6A1.4 1.4 0 0 0 6.4 20h11.2a1.4 1.4 0 0 0 1.4-1.4V8" }),
        el("path", { d: "M10 12.5h4" }));
    }
    //#endregion

    //#region 主面板
    function ArchiveManagerPage() {
      // ---- 卸载防线：所有 .then/.catch 回调先看它，卸载后一律不 setState ----
      //   注意 effect 体里要显式置回 true：StrictMode/热重载会「挂载→卸载→再挂载」走一遍，
      //   若只在清理函数里置 false，重挂载后标志永远为 false，所有请求会被静默丢弃、
      //   界面永久停在「正在加载」。所以置 true 放 effect 体，置 false 放清理函数。
      const aliveRef = useRef(true);
      useEffect(() => {
        aliveRef.current = true;
        return () => { aliveRef.current = false; };
      }, []);

      // ---- 相对时间的"现在" ----
      const [now, setNow] = useState(() => Date.now());
      useEffect(() => {
        const timer = setInterval(() => {
          if (aliveRef.current) setNow(Date.now());
        }, CLOCK_TICK_MS);
        return () => clearInterval(timer);
      }, []);

      // ---- tab ----
      const [tab, setTab] = useState("archive");
      const tabRefs = useRef({ archive: null, trash: null });
      const pendingTabFocusRef = useRef(false);

      // ---- toast（唯一出口：成功/失败都用它，避免"操作成功但界面没反应"） ----
      const [toast, setToast] = useState(null); // { kind: "ok" | "error", text }
      const toastTimerRef = useRef(null);
      const showToast = useCallback((kind, text) => {
        if (toastTimerRef.current !== null) clearTimeout(toastTimerRef.current);
        setToast({ kind: kind, text: text });
        toastTimerRef.current = setTimeout(() => {
          toastTimerRef.current = null;
          if (aliveRef.current) setToast(null);
        }, kind === "error" ? TOAST_ERR_MS : TOAST_MS);
      }, []);
      useEffect(() => () => {
        if (toastTimerRef.current !== null) {
          clearTimeout(toastTimerRef.current);
          toastTimerRef.current = null;
        }
      }, []);

      // ---- 归档列表 ----
      // 「当前列表实际对应哪个查询词」是批量确认面板的唯一就绪判据：搜索有防抖、
      // 请求还有往返，这段时间里 archiveTotal 说的还是上一次查询的范围，而确认
      // 面板会按当前 query 去删 —— 两者不一致时用户看到「51 条」实际删的可能是
      // 别的范围。宁可拦一下，也不许说的和做的不同。
      const [archiveQueryApplied, setArchiveQueryApplied] = useState(null);
      const [searchInput, setSearchInput] = useState(""); // 输入框即时值
      const [query, setQuery] = useState(""); // 防抖后真正发给后端的查询词
      const searchTimerRef = useRef(null);

      // 搜索防抖：连打期间不发请求；trim 后与已生效查询相同就不再排程（清空再回删不白跑）
      useEffect(() => {
        const next = searchInput.trim();
        if (next === query) return undefined;
        searchTimerRef.current = setTimeout(() => {
          searchTimerRef.current = null;
          if (aliveRef.current) setQuery(next);
        }, SEARCH_DEBOUNCE_MS);
        return () => {
          if (searchTimerRef.current !== null) {
            clearTimeout(searchTimerRef.current);
            searchTimerRef.current = null;
          }
        };
      }, [searchInput, query]);

      const archive = useEndpoint({
        aliveRef,
        endpoint: "list",
        // 空查询不发字段（契约 query? 可选），让后端走无过滤快路径
        body: { query: query.length > 0 ? query : undefined, limit: LIST_LIMIT },
        deps: [query],
        onSuccess: () => {
          // 只有成功响应才更新：失败时列表仍是旧结果，标成新查询会让批量面板误以为范围已跟上。
          // 这里读到的是**本次渲染**的 query —— useEndpoint 用序号丢弃过期响应，
          // 能走到这一步的响应一定对应最新一次查询。
          setArchiveQueryApplied(query);
        },
      });
      const archiveItems = archive.value === null
        ? null
        : (Array.isArray(archive.value.items) ? archive.value.items : []);
      const archiveTotal = archiveItems === null
        ? 0
        : (Number.isFinite(Number(archive.value.total)) ? Number(archive.value.total) : archiveItems.length);
      const archiveScannedAt = archive.value !== null && Number.isFinite(Number(archive.value.scannedAt))
        ? Number(archive.value.scannedAt)
        : null;
      const archiveLoading = archive.loading;
      const archiveError = archive.error;
      const archiveReload = archive.reload;

      // ---- 回收站 ----
      // 只在回收站 tab 可见时拉（进 tab 才付扫描成本）。破坏性操作后 reloadAll
      // 会把 tick 推进一次：即使此刻不可见也只是一次空转，下次进 tab 仍会重拉。
      const trash = useEndpoint({
        aliveRef,
        endpoint: "trash/list",
        body: {},
        deps: [tab],
        enabled: tab === "trash",
        onSuccess: () => {},
      });
      const trashEntries = trash.value === null
        ? null
        : (Array.isArray(trash.value.entries) ? trash.value.entries : []);
      const trashTotalBytes = trash.value !== null && Number.isFinite(Number(trash.value.totalBytes))
        && Number(trash.value.totalBytes) >= 0
        ? Number(trash.value.totalBytes)
        : 0;
      const trashLoading = trash.loading;
      const trashError = trash.error;
      // 回收站搜索（纯前端过滤已加载的条目，不发请求）：输入即时生效，空白 = 不过滤
      const [trashSearchInput, setTrashSearchInput] = useState("");
      const trashSearchQuery = trashSearchInput.trim();
      const visibleTrashEntries = filterTrashEntries(trashEntries, trashSearchQuery);

      // ---- 统计（失败不拖垮页面：仅顶部显示"统计不可用"） ----
      const [statsFailed, setStatsFailed] = useState(false);
      const stats = useEndpoint({
        aliveRef,
        endpoint: "stats",
        body: {},
        deps: [],
        initialLoading: false,
        onSuccess: () => setStatsFailed(false),
        onError: () => setStatsFailed(true),
      });

      // 后台自动刷新专用：静默重拉三个端点（不置 loading），避免每 5 秒把
      // 工具栏「刷新」按钮闪成「刷新中…」；手动刷新与写操作后的 reloadAll
      // 仍走普通 reload，保留可见的刷新中反馈。
      const archiveReloadQuiet = archive.reloadQuiet;
      const trashReloadQuiet = trash.reloadQuiet;
      const statsReloadQuiet = stats.reloadQuiet;
      const refreshAllQuiet = useCallback(() => {
        archiveReloadQuiet();
        trashReloadQuiet();
        statsReloadQuiet();
      }, [archiveReloadQuiet, trashReloadQuiet, statsReloadQuiet]);

      // ---- 详情（行内展开） ----
      // 缓存 / 在途序号 / 软错误不缓存 / 重试逻辑收在 createDetailController（文件内
      // 纯工厂，不依赖 React，可直接单测）；这里只把状态输出接回 setDetailState。
      // 详情 key 是复合 key：归档 "session:<sessionId>"、回收站 "trash:<trashedId>"。
      // 两个列表可能出现同一个 id，只用裸 id 会互相命中对方的缓存、请求也会发错字段。
      const [expandedId, setExpandedId] = useState(null); // 归档行展开的 sessionId
      const [expandedTrashId, setExpandedTrashId] = useState(null); // 回收站行展开的 trashedId（与归档分开）
      const [detailState, setDetailState] = useState(null); // { id: 复合 key, loading, value, error }
      const detailControllerRef = useRef(null);
      if (detailControllerRef.current === null) {
        detailControllerRef.current = createDetailController({
          fetchDetail: (key) => callApi("detail", detailRequestForKey(key)),
          isAlive: () => aliveRef.current,
          onChange: (state) => setDetailState(state),
        });
      }

      const openDetail = useCallback((key) => {
        detailControllerRef.current.open(key);
      }, []);

      // 详情重试：先删缓存项再重新打开，确保拿到的是重新请求的结果而不是旧缓存
      const retryDetail = useCallback((key) => {
        detailControllerRef.current.retry(key);
      }, []);

      // 当前可见 tab 展开的那一行对应的复合 key：切 tab 后只认当前列表，另一个列表的
      // 展开态不参与请求（key 变 null 时 effect 调 close 作废在途响应）。
      const detailOpenKey = tab === "archive"
        ? (expandedId === null ? null : archiveDetailKey(expandedId))
        : (expandedTrashId === null ? null : trashDetailKey(expandedTrashId));

      useEffect(() => {
        if (detailOpenKey === null) {
          detailControllerRef.current.close(); // 收起/切 tab 时作废在途请求：回来时不得用旧结果覆盖新展开
          return;
        }
        openDetail(detailOpenKey);
      }, [detailOpenKey, openDetail]);

      // ---- 二次确认 / 进行中 ----
      // confirm: { kind: "restore"|"trash"|"trashAll"|"trashRestore"|"purge"|"empty"|"orphans"|"orphansAll", id?, stopActivity?, query? }
      const [confirm, setConfirm] = useState(null);
      const [busyKey, setBusyKey] = useState(null); // 形如 "restore:<id>"；非 null 时全局锁按钮防连点
      const [emptyWord, setEmptyWord] = useState(""); // 清空回收站的确认词输入
      const [trashAllWord, setTrashAllWord] = useState(""); // 全部移入回收站的确认词输入
      // 确认面板内的就地错误（409 session-active / 批量残项 / 清孤儿失败都用它）：
      // 这类「现在不行，改个选项再试」的拒因必须留在面板里，
      // 走 toast 一闪而过等于没提示 —— 用户回头看到的还是一个点不动的按钮。
      const [confirmError, setConfirmError] = useState(null);
      const isBusy = busyKey !== null;
      // 打开确认条时的触发元素：beginConfirm 记录，关闭（confirm 回到 null）后还原焦点
      const confirmTriggerRef = useRef(null);

      // 换 tab 时收起确认条：避免在另一个列表上看到「永久删除」确认这种错位状态。
      // 同时收起两个列表的详情展开态：切走后行已不可见，展开态/在途详情响应不应跨 tab 存活。
      useEffect(() => {
        setConfirm(null);
        setEmptyWord("");
        setTrashAllWord("");
        setExpandedId(null);
        setExpandedTrashId(null);
      }, [tab]);

      // 打开确认的统一入口：记下当前焦点所在的触发元素（无 document / 读不到时为 null），
      // 所有行内与工具栏确认入口都收敛到这里，关闭后由下面的 effect 还回去。
      const beginConfirm = useCallback((next) => {
        confirmTriggerRef.current = captureActiveElement();
        setConfirm(next);
      }, []);

      // 确认面板关闭（finishOk / 取消 / 切 tab / 成功失败分支里所有 setConfirm(null)）后，
      // 把焦点还给仍连接的触发元素；元素已卸载（如切 tab 或行被刷新掉）时静默跳过。
      useEffect(() => {
        if (confirm !== null) return;
        const trigger = confirmTriggerRef.current;
        confirmTriggerRef.current = null;
        restoreFocusTo(trigger);
      }, [confirm]);

      // 换一条确认目标（或收起面板）时清掉上一条错误，避免错误串到别的条目上。
      // 只跟着 kind+id 走而不是 confirm 对象：勾选「先停止」会换一个新对象，
      // 但那是同一个面板，错误该留着让用户看清。
      const confirmKey = confirm === null ? "" : `${confirm.kind}|${confirm.id ?? ""}`;
      useEffect(() => {
        setConfirmError(null);
      }, [confirmKey]);

      const reloadAll = useCallback(() => {
        archiveReload();
        trash.reload();
        stats.reload();
      }, [archiveReload, trash.reload, stats.reload]);

      // 成功收尾：关确认条 + 报成功 + 刷新（不做乐观更新，见文件头决定③）
      const finishOk = useCallback((text) => {
        setConfirm(null);
        setEmptyWord("");
        setConfirmError(null);
        showToast("ok", text);
        reloadAll();
      }, [reloadAll, showToast]);

      // ---- 外部归档变化自动刷新 ----
      //
      // 两个触发源：
      //   1. 宿主 workspaces store 订阅：用户在侧栏归档/取消归档会话后
      //      archivedSessionIds 变化，立即刷新（取不到该 store 时自动退化）。
      //   2. 兜底：页面打开期间每 AUTO_REFRESH_MS 轮询一次；窗口重新可见/聚焦
      //      时也补刷一次（覆盖后台改盘/订阅遗漏）。
      // 暂停时机：确认面板打开（confirm !== null）或写操作在途（isBusy）时不刷
      // —— trashAll / empty 面板的条数、字节数与范围来自当前列表，后台刷新
      // 会让用户正在输入确认词时数字变化；页面不可见（hidden）时也不刷。
      // 条件解除后 hostTick 尚未处理会立即补刷一次。
      const [hostTick, setHostTick] = useState(0);
      const lastHostTickRef = useRef(0);
      // 写操作期间 confirm 通常非空（操作从确认条发起，成功后关闭、失败后保留），
      // 这里的 isBusy 是防御性冗余：万一将来有不在确认条内的写操作，也能暂停自动刷新。
      const refreshBlocked = confirm !== null || isBusy;

      // 面板挂载时同步一次宿主会话列表：顺带清掉旧版本遗留的侧栏幽灵行
      // （宿主会话列表服务缺失时 refreshHostSessions 内部静默跳过）。
      useEffect(() => {
        refreshHostSessions(runtime.ctx);
      }, []);

      useEffect(() => {
        // apply 时服务可能还没就绪（bundle 顺序不定）：组件挂载时再解析一次
        if (runtime.workspacesSource === null && runtime.ctx !== null) {
          runtime.workspacesSource = resolveWorkspacesSource(runtime.ctx);
        }
        const source = runtime.workspacesSource;
        if (source === null || source === undefined) return undefined;
        let previous;
        try {
          previous = workspaceSnapshotSignature(source.getSnapshot());
        } catch {
          previous = "";
        }
        let unsubscribe;
        try {
          unsubscribe = source.subscribe(() => {
            let next;
            try {
              next = workspaceSnapshotSignature(source.getSnapshot());
            } catch {
              return;
            }
            if (next === previous) return;
            previous = next;
            if (aliveRef.current) setHostTick((n) => n + 1);
          });
        } catch {
          return undefined;
        }
        return () => {
          if (typeof unsubscribe === "function") {
            try {
              unsubscribe();
            } catch {
              // 宿主注销异常不影响组件卸载
            }
          }
        };
      }, []);

      useEffect(() => {
        if (hostTick === 0 || hostTick === lastHostTickRef.current) return;
        if (refreshBlocked || documentHidden()) return;
        lastHostTickRef.current = hostTick;
        refreshAllQuiet();
      }, [hostTick, refreshBlocked, refreshAllQuiet]);

      useEffect(() => {
        const timer = setInterval(() => {
          if (!aliveRef.current) return;
          if (refreshBlocked || documentHidden()) return;
          setHostTick((n) => n + 1);
        }, AUTO_REFRESH_MS);
        return () => clearInterval(timer);
      }, [refreshBlocked]);

      useEffect(() => {
        if (typeof document === "undefined" || document === null) return undefined;
        const wake = () => {
          if (documentHidden() || refreshBlocked) return;
          setHostTick((n) => n + 1);
        };
        document.addEventListener("visibilitychange", wake);
        const win = typeof window !== "undefined" ? window : null;
        if (win !== null && typeof win.addEventListener === "function") win.addEventListener("focus", wake);
        return () => {
          document.removeEventListener("visibilitychange", wake);
          if (win !== null && typeof win.removeEventListener === "function") win.removeEventListener("focus", wake);
        };
      }, [refreshBlocked]);

      /**
       * 独占执行一次破坏性操作：全局只允许一个在途操作，结束后解锁。
       *
       * 七个操作（恢复 / 移入回收站 / 还原 / 永久删除 / 清空 / 全部移入 / 清理孤儿记录）原本
       * 各写一遍「isBusy 守卫 + setBusyKey + 三段 .then 里夹一次解锁」，约 60 行
       * 逐字重复。收在这里之后，「解锁只在仍挂载时执行」这条只写一次。
       * @param {string} key 形如 "restore:<id>"；非 null 期间所有按钮禁用
       * @param {() => Promise<unknown>} task
       * @returns {Promise<void>}
       */
      const runExclusive = useCallback(async (key, task) => {
        if (busyKey !== null) return;
        setBusyKey(key);
        try {
          await task();
        } finally {
          if (aliveRef.current) setBusyKey(null);
        }
      }, [busyKey]);

      // 单条操作失败一律写回确认条的就地错误（confirmError）：面板保持打开，
      // 用户能直接看到原因并重试或取消，不像 toast 一闪而过。
      const restoreArchived = useCallback((item) => runExclusive("restore:" + item.sessionId, async () => {
        try {
          await callApi("restore", { sessionId: item.sessionId });
        } catch (error) {
          if (!aliveRef.current) return;
          setConfirmError("恢复失败：" + describeError(error));
          return;
        }
        if (!aliveRef.current) return;
        if (expandedId === item.sessionId) setExpandedId(null); // 会话已离开归档集合，详情一并收起
        finishOk("已恢复「" + titleOf(item) + "」，会话已回到原工作区");
      }), [expandedId, finishOk, runExclusive]);

      const moveToTrash = useCallback((item, stopActivity) => runExclusive("trash:" + item.sessionId, async () => {
        setConfirmError(null);
        try {
          await callApi("trash", { sessionId: item.sessionId, stopActivity: stopActivity === true });
        } catch (error) {
          if (!aliveRef.current) return;
          // 409 session-active：会话还在跑。这不是失败到底，而是「勾个框就能继续」，
          // 所以确认面板保持打开、就地说明，并保留用户能不能自己再点一次的选择。
          // 走 finishOk 那种「关面板 + toast」会让人以为操作已经废了。
          if (error && error.code === "session-active") {
            setConfirmError("该会话有正在进行的活动：" + activityText(error.activity) + "。勾选「先停止…」后重试。");
            return;
          }
          setConfirmError("移入回收站失败：" + describeError(error));
          return;
        }
        if (!aliveRef.current) return;
        if (expandedId === item.sessionId) setExpandedId(null);
        // 日志已从 sessions/ 移走：刷新宿主会话列表，避免归档视图/侧栏继续显示旧摘要
        refreshHostSessions(runtime.ctx);
        // 软删后该行会从归档列表消失、只在回收站 tab 里管理（归档集合里的 id
        // 继续保留供还原，永久删除时由后端自动摘掉归档记录与工作区槽位）。
        // 这里把去哪儿找说清，免得用户以为没删掉。
        finishOk("已移入回收站：「" + titleOf(item) + "」。已从归档列表移走，可在回收站还原或永久删除；" +
          "永久删除后会一并摘掉归档记录与工作区槽位");
      }), [expandedId, finishOk, runExclusive]);

      const restoreFromTrash = useCallback((entry) => runExclusive("trashRestore:" + entry.trashedId, async () => {
        let value;
        try {
          value = await callApi("trash/restore", { trashedId: entry.trashedId });
        } catch (error) {
          if (!aliveRef.current) return;
          setConfirmError("还原失败：" + describeError(error));
          return;
        }
        if (!aliveRef.current) return;
        if (expandedTrashId === entry.trashedId) setExpandedTrashId(null); // 条目离开回收站，详情一并收起
        // 日志回到 sessions/：连刷两次宿主会话列表，把还原后的会话重新带回侧栏列表
        syncSessionsAfterRestore(runtime.ctx);
        // 半成功契约：文件已经搬回原位置，但重新归档失败（archiveError 非 null）。
        // 不能报「还原失败」（文件确实回来了），也不能假装完全成功：关面板、刷新真值，
        // 并用 toast 说清现状与下一步（到 DSH 侧栏重新归档）。
        const archiveError = trashRestoreArchiveError(value);
        if (archiveError !== null) {
          setConfirm(null);
          setConfirmError(null);
          reloadAll();
          showToast("error", "已从回收站还原「" + titleOf(entry) + "」，但没能恢复归档状态（" +
            describeError(archiveError) + "）。会话文件已回到原位置，可在 DSH 侧栏重新归档");
          return;
        }
        finishOk(trashRestoreSuccessText(entry, value));
      }), [expandedTrashId, finishOk, reloadAll, runExclusive, showToast]);

      // 永久删除：toast 必须报后端返回的**实际**释放字节数，不自己按列表里的 bytes 猜。
      // 后端删掉负载后会同步摘归档记录与工作区槽位；registry 不可用而没摘掉时，
      // recordCleanup.error 非 null，这里要如实说清并指路「清理孤儿记录」收尾。
      const purgeOne = useCallback((entry) => runExclusive("purge:" + entry.trashedId, async () => {
        let value;
        try {
          value = await callApi("trash/purge", { trashedId: entry.trashedId });
        } catch (error) {
          if (aliveRef.current && error && Array.isArray(error.removedSessionIds) && error.removedSessionIds.length > 0) {
            // 宿主删除已成功但回收站负载删除失败（条目仍保留）：会话列表必须同步移除，
            // 否则宿主要求的槽位/归档标记已清、客户端旧摘要还在，它会重新落进「未分组」。
            syncSessionsAfterRemoval(runtime.ctx, error.removedSessionIds);
          }
          if (!aliveRef.current) return;
          if (error && error.code === "session-live") {
            setConfirmError("永久删除失败：该会话仍被宿主加载（本次运行中打开或创建过），回收站条目已保留。请关闭该会话或重启 DSH 后重试。");
            return;
          }
          setConfirmError("永久删除失败：" + describeError(error));
          return;
        }
        if (!aliveRef.current) return;
        if (expandedTrashId === entry.trashedId) setExpandedTrashId(null); // 条目已永久删除，详情一并收起
        const data = value !== null && typeof value === "object" ? value : {};
        // 宿主会话列表里可能还留着已删会话的旧摘要：先确定性移除（含宿主返回的
        // 子会话 id），再刷新一次与真值对账，避免它落进侧栏「未分组」。
        const removedSessionIds = Array.isArray(data.removedSessionIds) && data.removedSessionIds.length > 0
          ? data.removedSessionIds
          : [typeof entry.sessionId === "string" && entry.sessionId.length > 0 ? entry.sessionId : entry.trashedId];
        syncSessionsAfterRemoval(runtime.ctx, removedSessionIds);
        const cleanup = data.recordCleanup !== null && typeof data.recordCleanup === "object" ? data.recordCleanup : null;
        const cleanupError = cleanup !== null && cleanup.error !== null && typeof cleanup.error === "object"
          ? cleanup.error
          : null;
        if (cleanupError !== null) {
          reloadAll();
          showToast("error", "已永久删除「" + titleOf(entry) + "」，" + releasedText(data.bytes) +
            "；但对应的归档记录与工作区槽位没能一并摘除（" + describeError(cleanupError) +
            "）。请到归档页点「清理孤儿记录」收尾");
          return;
        }
        const alsoCleaned = cleanup !== null && (cleanup.archiveRemoved === true
          || (Array.isArray(cleanup.slotsDetached) && cleanup.slotsDetached.length > 0));
        // 只印后端真值：拿不到数字就说"未回报"，绝不按列表里的 bytes 编一个数出来
        finishOk("已永久删除「" + titleOf(entry) + "」，" + releasedText(data.bytes) +
          (alsoCleaned ? "；对应的归档记录与工作区槽位已一并摘除" : ""));
      }), [expandedTrashId, finishOk, reloadAll, runExclusive, showToast]);

      const emptyTrash = useCallback(() => runExclusive("empty", async () => {
        let value;
        try {
          value = await callApi("trash/empty", { confirm: true });
        } catch (error) {
          if (!aliveRef.current) return;
          setConfirmError("清空回收站失败：" + describeError(error));
          return;
        }
        if (!aliveRef.current) return;
        const deleted = countText(value && value.deleted, "全部");
        // 后端逐条删、任一条失败不中断，最后回 failed:[{trashedId, code, message}]
        // （非 PluginError 的 code 为 "internal"，原始错误在宿主日志里）。
        // 有失败时**不能**报"已清空"：那是在撒谎，回收站里还留着东西。
        const failed = Array.isArray(value && value.failed) ? value.failed : [];
        // 每条负载删掉后后端会同步摘归档记录与工作区槽位；摘不掉的归
        // recordCleanupFailed（负载已删，记录留成可清理的孤儿）。
        const cleanups = Array.isArray(value && value.recordCleanups) ? value.recordCleanups : [];
        const cleanupFailed = Array.isArray(value && value.recordCleanupFailed) ? value.recordCleanupFailed : [];
        const recordsCleaned = cleanups.filter((entry) => entry !== null && typeof entry === "object"
          && entry.archiveRemoved === true).length;
        // 清空可能删掉了多条会话（含部分成功与记录摘除失败分支）：同步宿主会话列表
        const removedSessionIds = Array.isArray(value && value.removedSessionIds) ? value.removedSessionIds : [];
        syncSessionsAfterRemoval(runtime.ctx, removedSessionIds);
        if (failed.length > 0) {
          setConfirm(null);
          setEmptyWord("");
          setExpandedTrashId(null); // 回收站内容已变化，展开的详情一并收起
          reloadAll(); // 部分成功已改变了回收站内容，两个列表都要重读真值
          showToast("error",
            "清空回收站部分失败：已删除 " + deleted + " 个会话（" + releasedText(value && value.bytes) +
            "），还有 " + failed.length + " 个没删掉。第一条原因：" +
            describeError(failed[0] && failed[0].message) +
            (cleanupFailed.length > 0
              ? "。另有 " + cleanupFailed.length + " 条已删负载的归档记录没能摘除（第一条原因：" +
                describeError(cleanupFailed[0] && cleanupFailed[0].message) + "），请点「清理孤儿记录」收尾"
              : ""));
          return;
        }
        if (cleanupFailed.length > 0) {
          setConfirm(null);
          setEmptyWord("");
          setExpandedTrashId(null);
          reloadAll();
          showToast("error",
            "回收站已清空：" + deleted + " 个会话，" + releasedText(value && value.bytes) +
            "；但有 " + cleanupFailed.length + " 条归档记录与工作区槽位没能一并摘除（第一条原因：" +
            describeError(cleanupFailed[0] && cleanupFailed[0].message) +
            "）。请到归档页点「清理孤儿记录」收尾");
          return;
        }
        setExpandedTrashId(null);
        finishOk("已清空回收站：" + deleted + " 个会话，" + releasedText(value && value.bytes) +
          (recordsCleaned > 0 ? "；同步摘除 " + recordsCleaned + " 条归档记录与工作区槽位" : ""));
      }), [finishOk, reloadAll, runExclusive, showToast]);

      // ---- 清理孤儿记录（记录还在、日志已经没了）----
      //
      // 0.4.0 起后端一并清理两类残项：归档孤儿（归档集合里有、盘上没日志）
      // 与工作区鬼影槽位（workspace sessionIds 里挂着、盘上没日志、不归档）。
      // 已移入回收站的归档记录会被后端 collectArchived 过滤掉（不在归档列表
      // 显示），不会出现在本入口的目标集合里；清理只摘索引：不搬文件、不写
      // 回收站、也不永久删除回收站负载（那些由回收站 tab 的永久删除/清空管）。
      // 纯鬼影槽位的负载在回收站时归 skipped[{reason:"in-trash"}] —— 还原路径
      // 依赖那个槽位。
      //
      // 批量走 all:true，目标集合由后端按当前盘面重算 —— 与「全部移入」同理由：
      // 前端列表被 LIST_LIMIT 截过，把可见 id 发回去会静默漏清。
      const removeOrphans = useCallback((payload, key) => runExclusive(key, async () => {
        setConfirmError(null);
        let value;
        try {
          value = await callApi("orphans/remove", Object.assign({ confirm: true }, payload));
        } catch (error) {
          if (!aliveRef.current) return;
          // 整体失败（如 500 no-registry）：面板留着就地说明，一条都没摘。
          setConfirmError("清理孤儿记录失败：" + describeError(error) + "。本次没有改动归档集合。");
          return;
        }
        if (!aliveRef.current) return;
        const data = value !== null && typeof value === "object" ? value : {};
        const removed = Array.isArray(data.removed) ? data.removed : [];
        const skipped = Array.isArray(data.skipped) ? data.skipped : [];
        const failed = Array.isArray(data.failed) ? data.failed : [];
        // 摘掉缺日志记录后，侧栏里可能还剩旧摘要（尤其是历史幽灵行）：刷新一次对账
        refreshHostSessions(runtime.ctx);
        if (removed.length === 0 && skipped.length === 0 && failed.length === 0) {
          finishOk("当前没有日志缺失的记录，归档集合与工作区槽位都没有改动");
          return;
        }
        // 部分完成不能报「已全部清理」：后端逐条摘，有失败/跳过就如实说。
        if (failed.length > 0 || skipped.length > 0) {
          reloadAll();
          const parts = [];
          if (failed.length > 0) {
            parts.push(failed.length + " 条没摘掉（第一条原因：" +
              describeError(failed[0] && failed[0].message) + "）");
          }
          const inTrash = skipped.filter((entry) => entry && entry.reason === "in-trash");
          const notOrphan = skipped.length - inTrash.length;
          if (inTrash.length > 0) {
            parts.push(inTrash.length + " 条的负载还在回收站（先从回收站还原或永久删除）");
          }
          if (notOrphan > 0) {
            parts.push(notOrphan + " 条此刻已经不是缺日志条目（未改动）");
          }
          setConfirmError("已清理 " + removed.length + " 条；" + parts.join("；") + "。");
          showToast("error", "清理未完全完成：已清理 " + removed.length + " 条");
          return;
        }
        finishOk("已清理 " + removed.length +
          " 条日志缺失的记录（归档集合与工作区槽位都已摘掉；不进回收站，也没有还原入口）");
      }), [finishOk, reloadAll, runExclusive, showToast]);

      // ---- 全部移入回收站（批量软删）----
      //
      // 与单条的差别只有「目标集合」和「回执怎么读」，三条原则不变：
      //   ① 不做乐观更新：搬完后按后端真值重拉两个列表；
      //   ② 不回前端自己算的 id 列表：只发当前 query，目标集合由后端重算
      //      （前端列表被 LIST_LIMIT 截过，照它删会静默漏删）；
      //   ③ 部分完成必须如实播报：后端逐条回报 skipped/failed，有跳过就
      //      **不能**说「已全部移入」—— 那是在撒谎，用户会以为列表干净了。
      const trashAllArchived = useCallback((stopActivity, scopeQuery) => runExclusive("trashAll", async () => {
        setConfirmError(null);
        let value;
        try {
          value = await callApi("trash/all", {
            confirm: true,
            stopActivity: stopActivity === true,
            // 用点开面板那一刻钉下的范围，而不是此刻的 query
            query: scopeQuery.length > 0 ? scopeQuery : undefined,
          });
        } catch (error) {
          if (!aliveRef.current) return;
          // 整体失败（如 500）：面板留着就地说明，别让用户以为已经删了一半。
          // 批量软删对 registry 零依赖，不存在「搬到一半才发现拿不到 registry」的中间态。
          setConfirmError("全部移入回收站失败：" + describeError(error) + "。本次没有移动任何会话。");
          return;
        }
        if (!aliveRef.current) return;

        const data = value !== null && typeof value === "object" ? value : {};
        const trashed = countText(data.trashed, "—");
        const skipped = Array.isArray(data.skipped) ? data.skipped : [];
        const failed = Array.isArray(data.failed) ? data.failed : [];
        const released = releasedText(data.bytes);

        // 有失败 / 有跳过：都要在面板里说清，不能只弹 toast。
        // 拆分原因：活体跳过（可以改选项重试）、缺日志跳过（重试也没用）、
        // 失败（要人去看日志）。
        const activeSkips = skipped.filter((entry) => entry && entry.reason === "session-active");
        const noLogSkips = skipped.filter((entry) => entry && entry.reason === "no-log");
        const problems = [];
        if (failed.length > 0) {
          problems.push(failed.length + " 条删除失败（第一条原因：" +
            describeError(failed[0] && failed[0].message) + "）");
        }
        if (activeSkips.length > 0) {
          const kinds = [];
          for (const entry of activeSkips) {
            const text = activityText(entry && entry.activity);
            if (text.length > 0 && kinds.indexOf(text) === -1) kinds.push(text);
          }
          problems.push(activeSkips.length + " 条正在运行（" + (kinds.join("；") || "未知活动") + "），已跳过");
        }
        if (noLogSkips.length > 0) {
          problems.push(noLogSkips.length + " 条磁盘上没有日志，已跳过（请点右上角「清理孤儿记录」一次清掉）");
        }

        // 日志已从 sessions/ 移走：刷新宿主会话列表，避免侧栏继续显示旧摘要
        refreshHostSessions(runtime.ctx);
        reloadAll(); // 无论成败都重拉：盘上事实已经变了

        if (problems.length === 0) {
          setConfirm(null);
          setTrashAllWord("");
          setConfirmError(null);
          // 刚移入回收站的会话会从归档列表隐藏（归档集合仍保留 id 供还原，
          // 永久删除时由后端自动摘掉），只在回收站 tab 里显示。这里把预期说清。
          showToast("ok", "已把 " + trashed + " 个会话移入回收站，" + released +
            "；已从归档列表移走，可在回收站还原或永久删除");
          return;
        }
        // 有问题的情形：**不关面板**，就地展示明细，用户可以立刻重试
        // （比如勾上「先停止」再来一次）。走 toast 会一闪而过；关掉面板
        // 再往 confirmError 里写更是等于把说明扔了（面板不渲染就看不见）。
        setConfirmError(
          "已移入 " + trashed + " 条（" + released + "）。" + problems.join("；") + "。",
        );
        showToast("error", "全部移入未完全成功：已移入 " + trashed + " 条，另有 " +
          (skipped.length + failed.length) + " 条没动");
      }), [reloadAll, runExclusive, showToast]);

      // ---- tab 键盘导航（左/右切换，切完把焦点交给新 tab） ----
      const onTabKeyDown = useCallback((event) => {
        if (isBusy) return; // 写操作在途时禁止切 tab（与按钮 disabled 同一道闸）
        if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
        event.preventDefault();
        const next = tab === "archive" ? "trash" : "archive";
        pendingTabFocusRef.current = true;
        setTab(next);
      }, [tab, isBusy]);

      useEffect(() => {
        if (!pendingTabFocusRef.current) return;
        pendingTabFocusRef.current = false;
        const node = tabRefs.current[tab];
        if (node !== null && node !== undefined) node.focus();
      }, [tab]);

      //#region 渲染片段
      // 归档行与回收站行共用同一套详情面板：loading / 硬错误 / 成功（正文或空态/软错误）
      // 三态容器都带同一个 id（与行的 aria-controls 对应），文案与重试入口保持原样。
      const renderDetailPanel = (state, detailId, detailKey, displayId) => {
        if (state === null || (state.loading && state.value === null)) {
          return el("div", { className: "dam-detail", key: "detail", id: detailId },
            loadingBox("正在读取会话详情…"));
        }
        if (state.error !== null) {
          return el("div", { className: "dam-detail", key: "detail", id: detailId },
            errorBox(state.error, () => retryDetail(detailKey)));
        }
        const value = state.value && typeof state.value === "object" ? state.value : {};
        const message = typeof value.firstUserMessage === "string" && value.firstUserMessage.trim().length > 0
          ? value.firstUserMessage
          : null;
        const eventCount = Number(value.eventCount);
        // 后端走前缀解帧时没见过文件后半段，eventCount 只是下界。
        // 精确值印 "事件 N 条"，近似值必须印 "事件 ≥N 条" —— 把下界当准确值
        // 报出去就是在编数字。
        const exact = value.eventCountExact !== false;
        const eventText = Number.isFinite(eventCount)
          ? (exact ? "事件 " + countText(eventCount, "—") + " 条" : "事件 ≥" + countText(eventCount, "—") + " 条")
          : null;
        // 后端在解压/读盘失败时**仍回 ok:true**，把原因放在 value.error 里（日志坏了不是
        // 接口错误）。只按 firstUserMessage 为空来判断会把它误报成"会话没有发言"，
        // 所以先看 error，把真实原因说出来。
        const softError = detailSoftError(value);
        return el("div", { className: "dam-detail", key: "detail", id: detailId },
          el("div", { className: "dam-detailHead" },
            el("span", { className: "dam-detailLabel" }, "首条用户消息"),
            eventText !== null ? el("span", null, eventText) : null,
            el("span", { className: "dam-mono", title: displayId }, "ID " + shortId(displayId))),
          message !== null
            ? el("pre", { className: "dam-msg" }, message)
            : el("div", { className: "dam-hint" + (softError !== null ? " dam-detailHint" : "") },
                softError !== null
                  ? "读不出这个会话的正文：" + softError
                  : "该会话没有可读取的用户发言（日志格式可能已变更，或会话为空）",
                // 软错误不进缓存：给一个就地重试入口，重新请求解压/读盘
                softError !== null
                  ? el("button", {
                      className: "dam-btn",
                      type: "button",
                      onClick: () => retryDetail(detailKey),
                    }, "重试")
                  : null));
      };

      const toggleDetail = (sessionId) => {
        setExpandedId((prev) => (prev === sessionId ? null : sessionId));
      };

      const toggleTrashDetail = (trashedId) => {
        setExpandedTrashId((prev) => (prev === trashedId ? null : trashedId));
      };

      const renderArchiveRow = (item) => {
        const open = expandedId === item.sessionId;
        // 目录兜底文案刻意写成「该会话没有记录目录」而不是「无目录记录」：
        // 少了目录不代表这个会话没有在某个目录里跑过，只代表两个数据源
        // （workspace 归属 / projcache）都没留下记录，读数的人不该误会。
        const cwd = typeof item.cwd === "string" && item.cwd.length > 0 ? item.cwd : "（该会话没有记录目录）";
        const confirmHere = confirm !== null && confirm.id === item.sessionId ? confirm.kind : null;
        // 元信息按「可缺省」拼装：createdAt 可能拿不到（projcache 与文件
        // birthtime 都没有），那时连它前面的分隔符一起省掉，避免行尾挂一个孤零零的「·」
        const createdAt = Number(item.createdAt);
        const hasCreatedAt = Number.isFinite(createdAt) && createdAt > 0;
        const meta = [
          el("span", { className: "dam-cwd", title: cwd }, cwd),
          el("span", { className: "dam-sep", "aria-hidden": "true" }, "·"),
          el("span", { className: "dam-num", title: "会话日志占用" }, formatBytes(item.bytes)),
        ];
        if (hasCreatedAt) {
          meta.push(
            el("span", { className: "dam-sep", "aria-hidden": "true" }, "·"),
            el("span", { title: "创建于 " + formatDateTime(createdAt) }, formatRelative(createdAt, now)));
        }
        meta.push(
          el("span", { className: "dam-sep", "aria-hidden": "true" }, "·"),
          el("span", { title: "最后更新 " + formatDateTime(item.updatedAt) }, formatRelative(item.updatedAt, now)),
          item.pinned === true ? el("span", { className: "dam-badge" }, "已固定") : null,
          // 后端 hasLog=false 表示归档集合里有它、但磁盘上找不到日志（孤儿条目）：
          // 点「恢复」只是改索引、不会让会话回来，必须显式标出来。已移入回收站
          // 的归档记录已被后端从列表过滤（只在回收站 tab 显示），这里只会是真孤儿。
          item.hasLog === false
            ? el("span", { className: "dam-badge dam-badgeWarn", title: "索引里有它，但磁盘上找不到会话日志" }, "日志缺失")
            : null,
          typeof item.workspaceTitle === "string" && item.workspaceTitle.length > 0
            ? el("span", { className: "dam-badge", title: "所属工作区" }, item.workspaceTitle)
            : null);
        const rows = [
          el("div", { className: "dam-row", key: "row" },
            el("div", {
              className: "dam-rowMain",
              role: "button",
              tabIndex: 0,
              "aria-expanded": open ? "true" : "false",
              "aria-controls": "dam-detail-" + item.sessionId,
              title: open ? "收起详情" : "展开详情（首条用户消息）",
              onClick: () => toggleDetail(item.sessionId),
              onKeyDown: (event) => {
                if (event.key !== "Enter" && event.key !== " ") return;
                event.preventDefault();
                toggleDetail(item.sessionId);
              },
            },
              el("div", {
                className: "dam-rowTitle" + (item.hasTitle === false ? " dam-rowTitleUntitled" : ""),
                title: item.hasTitle === false ? "这个会话没有标题（没有用户消息）" : item.title,
              }, titleOf(item)),
              el("div", { className: "dam-rowMeta" }, meta)),
            el("div", { className: "dam-rowActions" },
              el("button", {
                className: "dam-btn dam-btnPrimary",
                type: "button",
                // 日志缺失的条目没有可恢复的内容：按钮保留但禁用，只留下「清理记录」这个真能生效的动作
                disabled: isBusy || item.hasLog === false,
                title: item.hasLog === false
                  ? "日志缺失，没有可恢复的内容；请用「清理记录」从归档集合里移除这条记录"
                  : undefined,
                "aria-label": "恢复「" + titleOf(item) + "」",
                onClick: () => beginConfirm({ kind: "restore", id: item.sessionId }),
              }, "恢复"),
              // 缺日志的条目没有文件可搬，点「移入回收站」必然 404 not-found，
              // 所以这行把它换成唯一真能生效的动作：只从归档集合摘掉这个 id。
              item.hasLog === false
                ? el("button", {
                    className: "dam-btn dam-btnDanger",
                    type: "button",
                    disabled: isBusy,
                    title: "这条记录磁盘上没有会话日志，只能从归档集合移除（不进回收站、不可还原）",
                    "aria-label": "清理记录「" + titleOf(item) + "」",
                    onClick: () => beginConfirm({ kind: "orphans", id: item.sessionId }),
                  }, "清理记录")
                : el("button", {
                    className: "dam-btn",
                    type: "button",
                    disabled: isBusy,
                    title: "移入回收站（软删：文件移到本插件回收站目录，可还原）",
                    "aria-label": "移入回收站「" + titleOf(item) + "」",
                    onClick: () => beginConfirm({ kind: "trash", id: item.sessionId, stopActivity: false }),
                  }, "移入回收站")))];

          // 详情面板：只有展开且详情确属这一行时才渲染，避免闪出上一行的内容
          if (open) {
            const detailKey = archiveDetailKey(item.sessionId);
            const state = detailState !== null && detailState.id === detailKey ? detailState : null;
            rows.push(renderDetailPanel(state, "dam-detail-" + item.sessionId, detailKey, item.sessionId));
          }

          if (confirmHere === "restore") {
            rows.push(el(ConfirmStrip, {
              key: "confirm",
              text: "恢复「" + titleOf(item) + "」？它只会从归档集合中移出、回到原工作区，不改动磁盘上的任何文件。",
              error: confirmError,
              cancelDisabled: isBusy,
              actions: [{
                label: busyKey === "restore:" + item.sessionId ? "恢复中…" : "确认恢复",
                kind: "primary",
                disabled: isBusy,
                onClick: () => restoreArchived(item),
              }],
              onCancel: () => setConfirm(null),
            }));
          }

          if (confirmHere === "trash") {
            rows.push(el(ConfirmStrip, {
              key: "confirm",
              text: "把「" + titleOf(item) + "」移入回收站？会话目录会整体移到本插件回收站（" + formatBytes(item.bytes) +
                "），之后可以还原，也可以永久删除。",
              checkbox: {
                label: "先停止该会话正在进行的活动",
                checked: confirm !== null && confirm.stopActivity === true,
                disabled: isBusy,
                onChange: (checked) => {
                  // 用户已经在按提示改选项了：立刻撤掉那条「勾选后再重试」的错误，
                  // 否则他勾完还看着一句让他勾选的话。
                  setConfirmError(null);
                  setConfirm((prev) => (prev === null ? prev : Object.assign({}, prev, { stopActivity: checked })));
                },
              },
              error: confirmError,
              cancelDisabled: isBusy,
              actions: [{
                label: busyKey === "trash:" + item.sessionId ? "移动中…" : "确认移入",
                kind: "primary",
                disabled: isBusy,
                onClick: () => moveToTrash(item, confirm !== null && confirm.stopActivity === true),
              }],
              onCancel: () => setConfirm(null),
            }));
          }

          if (confirmHere === "orphans") {
            rows.push(el(ConfirmStrip, {
              key: "confirm",
              tone: "danger",
              text: "把「" + titleOf(item) + "」这条日志缺失的记录清掉？" +
                "它磁盘上没有会话日志，所以这个操作不搬文件、不进回收站，也没有还原入口。" +
                "清理会同时摘掉归档集合里的 id 和工作区里残留的槽位；" +
                "回收站里的归档会话不出现在本列表，请到回收站还原或永久删除。",
              error: confirmError,
              cancelDisabled: isBusy,
              actions: [{
                label: busyKey === "orphans:" + item.sessionId ? "清理中…" : "确认清理",
                kind: "danger",
                disabled: isBusy,
                onClick: () => removeOrphans({ sessionId: item.sessionId }, "orphans:" + item.sessionId),
              }],
              onCancel: () => setConfirm(null),
            }));
          }

          return el("div", {
            className: "dam-item" + (open ? " dam-itemOpen" : ""),
            key: item.sessionId,
            role: "listitem",
          }, rows);
      };

      const renderTrashRow = (entry) => {
        // 与归档行一致的展开态：详情 key / 容器 id / 显示用 id 都由 trashedId 派生
        const open = expandedTrashId === entry.trashedId;
        const detailKey = trashDetailKey(entry.trashedId);
        const detailId = "dam-trash-detail-" + entry.trashedId;
        // 与归档行同一句兜底文案：回收站条目同样只代表「两个数据源都没记录目录」
        const cwd = typeof entry.cwd === "string" && entry.cwd.length > 0 ? entry.cwd : "（该会话没有记录目录）";
        const confirmHere = confirm !== null && confirm.id === entry.trashedId ? confirm.kind : null;
        const corrupt = entry.corrupt === true;
        const rows = [
          el("div", { className: "dam-row", key: "row" },
            el("div", {
              className: "dam-rowMain",
              role: "button",
              tabIndex: 0,
              "aria-expanded": open ? "true" : "false",
              "aria-controls": detailId,
              title: open ? "收起详情" : "展开详情（首条用户消息）",
              onClick: () => toggleTrashDetail(entry.trashedId),
              onKeyDown: (event) => {
                if (event.key !== "Enter" && event.key !== " ") return;
                event.preventDefault();
                toggleTrashDetail(entry.trashedId);
              },
            },
              el("div", {
                className: "dam-rowTitle" + (entry.hasTitle === false ? " dam-rowTitleUntitled" : ""),
                title: entry.hasTitle === false ? "这个会话没有标题（没有用户消息）" : entry.title,
              }, titleOf(entry)),
              el("div", { className: "dam-rowMeta" },
                el("span", { className: "dam-cwd", title: cwd }, cwd),
                el("span", { className: "dam-sep", "aria-hidden": "true" }, "·"),
                el("span", { className: "dam-num", title: "会话日志占用" }, formatBytes(entry.bytes)),
                el("span", { className: "dam-sep", "aria-hidden": "true" }, "·"),
                el("span", { title: "删除于 " + formatDateTime(entry.deletedAt) },
                  "删除于 " + formatRelative(entry.deletedAt, now)),
                entry.wasArchived === true
                  ? el("span", { className: "dam-badge dam-badgeWarn", title: "删除前处于归档状态" }, "原归档")
                  : null,
                // 后端在 meta.json 损坏/缺失时仍列出该目录（让用户能看见并清掉），置 corrupt=true
                corrupt
                  ? el("span", { className: "dam-badge dam-badgeWarn", title: "meta.json 缺失或损坏，只能永久删除" }, "元数据损坏")
                  : null)),
            el("div", { className: "dam-rowActions" },
              el("button", {
                className: "dam-btn",
                type: "button",
                // 元数据损坏/缺失时无法确定原位置，还原按钮保留但禁用；永久删除保持可用
                disabled: isBusy || corrupt,
                title: corrupt
                  ? "元数据缺失或损坏，无法确定原位置，只能永久删除"
                  : undefined,
                "aria-label": "还原「" + titleOf(entry) + "」",
                onClick: () => beginConfirm({ kind: "trashRestore", id: entry.trashedId }),
              }, "还原"),
              el("button", {
                className: "dam-btn dam-btnDanger",
                type: "button",
                disabled: isBusy,
                title: "永久删除：会话日志从磁盘彻底删除，不可恢复",
                "aria-label": "永久删除「" + titleOf(entry) + "」",
                onClick: () => beginConfirm({ kind: "purge", id: entry.trashedId }),
              }, "永久删除"))),
        ];

        // 详情面板：与归档行共用同一渲染函数；只有展开且详情确属这一行时才渲染
        if (open) {
          const state = detailState !== null && detailState.id === detailKey ? detailState : null;
          const displayId = typeof entry.sessionId === "string" && entry.sessionId.length > 0
            ? entry.sessionId
            : entry.trashedId;
          rows.push(renderDetailPanel(state, detailId, detailKey, displayId));
        }

        if (confirmHere === "trashRestore") {
          rows.push(el(ConfirmStrip, {
            key: "confirm",
            text: "从回收站还原「" + titleOf(entry) + "」？文件会回到原目录，并恢复为删除前的归档状态。",
            error: confirmError,
            cancelDisabled: isBusy,
            actions: [{
              label: busyKey === "trashRestore:" + entry.trashedId ? "还原中…" : "确认还原",
              kind: "primary",
              disabled: isBusy,
              onClick: () => restoreFromTrash(entry),
            }],
            onCancel: () => setConfirm(null),
          }));
        }

        if (confirmHere === "purge") {
          rows.push(el(ConfirmStrip, {
            key: "confirm",
            tone: "danger",
            text: [
              "永久删除「" + titleOf(entry) + "」？",
              el("b", { key: "b" }, "此操作不可恢复"),
              "——会话日志将从磁盘彻底删除（释放约 " + formatBytes(entry.bytes) +
                "），对应的归档记录与工作区槽位也会一并摘除，没有第二次机会。",
            ],
            error: confirmError,
            cancelDisabled: isBusy,
            actions: [{
              label: busyKey === "purge:" + entry.trashedId ? "删除中…" : "永久删除",
              kind: "danger",
              disabled: isBusy,
              onClick: () => purgeOne(entry),
            }],
            onCancel: () => setConfirm(null),
          }));
        }

        return el("div", {
          className: "dam-item" + (open ? " dam-itemOpen" : ""),
          key: entry.trashedId,
          role: "listitem",
        }, rows);
      };
      //#endregion

      // ---- 顶部统计 ----
      const statsValue = stats.value !== null && typeof stats.value === "object" ? stats.value : {};
      const statsArchived = Number(statsValue.archived);
      const statsTrashed = Number(statsValue.trashed);
      const statsTrashBytes = Number(statsValue.trashBytes);
      const statsTotal = Number(statsValue.totalSessions);
      const archiveCountValue = Number.isFinite(statsArchived) ? statsArchived : archiveTotal;
      const trashCountValue = Number.isFinite(statsTrashed)
        ? statsTrashed
        : (Array.isArray(trashEntries) ? trashEntries.length : 0);
      const trashBytesValue = Number.isFinite(statsTrashBytes) && statsTrashBytes >= 0
        ? statsTrashBytes
        : trashTotalBytes;
      const scannedHint = archiveScannedAt !== null
        ? "最近扫描 " + formatDateTime(archiveScannedAt)
        : "数据来自本机会话目录";

      const archiveCountText = archiveItems === null
        ? "正在扫描…"
        : archiveCountLabel(archiveItems.length, archiveTotal, query);

      const trashCountText = trashEntries === null
        ? "正在读取…"
        : trashCountLabel(visibleTrashEntries.length, trashEntries.length, formatBytes(trashBytesValue), trashSearchQuery);

      const renderArchiveTab = () => {
        const hasItems = Array.isArray(archiveItems) && archiveItems.length > 0;
        const children = [];

        children.push(el("div", { className: "dam-toolbar", key: "toolbar" },
          el("div", { className: "dam-search" },
            el("input", {
              className: "dam-inp dam-searchInp",
              // 刻意用 text 而不是 search：Chromium 会给 type=search 额外画一个
              // 原生清除按钮，与本插件自绘的那个并排出现（实测截图里两个 × 挨着），
              // 且原生那个的样式不跟主题。自绘的才能保证只有一处、可控可访问。
              type: "text",
              value: searchInput,
              placeholder: "搜索标题、目录或工作区…",
              "aria-label": "搜索归档会话",
              // 确认条打开或写操作在途时锁住搜索：输入把确认条所在行过滤掉的话，
              // 失败原因（confirmError）会暂时无处可见，confirm 悬挂还会让自动刷新一直暂停
              disabled: isBusy || confirm !== null,
              onChange: (event) => setSearchInput(event.target.value),
            }),
            searchInput.length > 0
              ? el("button", {
                  className: "dam-searchClear",
                  type: "button",
                  title: "清空搜索",
                  "aria-label": "清空搜索",
                  disabled: isBusy || confirm !== null,
                  onClick: () => {
                    setSearchInput("");
                    setQuery(""); // 清空立刻生效，不必等搜索防抖（SEARCH_DEBOUNCE_MS）
                  },
                }, "×")
              : null),
          el("div", { className: "dam-toolbarRight" },
            el("span", {
              className: "dam-hint",
              // 秒数从 AUTO_REFRESH_MS 换算，不写死第二份事实
              title: "列表来自本机会话目录；面板打开期间会在后台自动刷新（宿主归档变化即时刷新，另有 " +
                (AUTO_REFRESH_MS / 1000) + " 秒兜底轮询）",
            }, scannedHint),
            el("span", { className: "dam-hint" }, archiveCountText),
            el("button", {
              className: "dam-btn",
              type: "button",
              disabled: archiveLoading,
              onClick: () => archiveReload(),
            }, archiveLoading ? "刷新中…" : "刷新"),
            el("button", {
              className: "dam-btn",
              type: "button",
              // 孤儿条目可能不在当前可见列表里（LIST_LIMIT / 搜索过滤），目标由后端
              // 全量重算，所以不按 hasItems 禁用；只要没有别的操作在途就能点。
              disabled: isBusy,
              title: "清理「记录还在、日志已经没了」的残项：归档孤儿 + 工作区里残留的鬼影槽位（只摘索引，不搬文件、不进回收站）",
              onClick: () => {
                setConfirmError(null);
                beginConfirm({ kind: "orphansAll" });
              },
            }, "清理孤儿记录"),
            el("button", {
              className: "dam-btn dam-btnDanger",
              type: "button",
              // 有搜索词时按钮含义是「把这个筛选范围全部移走」，所以禁用判据
              // 也按「当前可见条目」算：筛选结果为空就没有可移的东西。
              disabled: isBusy || !hasItems,
              title: !hasItems
                ? (query.length > 0 ? "当前筛选结果为空" : "归档列表是空的")
                : (query.length > 0
                    ? "把当前搜索结果（" + archiveTotal + " 条）全部移入回收站"
                    : "把归档列表里的全部会话移入回收站"),
              onClick: () => {
                setTrashAllWord("");
                setConfirmError(null);
                // 把范围钉在点开那一刻的 query 上：点开之后再改搜索框/再触发
                // 防抖，面板说的和请求删的仍然是同一批，不会中途换目标。
                beginConfirm({ kind: "trashAll", stopActivity: false, query: query });
              },
            }, query.length > 0 ? "移走筛选结果" : "全部移入回收站"))));

        // 「全部移入回收站」确认面板：与清空回收站同款（要手输确认词才解锁），
        // 区别是它保留每个会话的原始位置信息，事后可逐条还原。
        //
        // 数量必须用 archiveTotal（后端按 query 过滤后的**全量**）而不是
        // archiveItems.length（被 LIST_LIMIT 截过的可见条数）：后端删的是整个
        // 筛选范围，按可见数播报就是在少报 —— 用户以为只删 200 条，实际删了 336。
        //
        // 但 archiveTotal 只有在上一次 list 响应回来之后才代表当前 query。
        // 搜索有 SEARCH_DEBOUNCE_MS（150ms）防抖 + 请求往返，这段时间里点开面板会拿到「上一次查询」
        // 的条数，而确认后删的是「当前查询」的范围 —— 说的和做的不同。
        // 所以这里先校验列表是否已跟上当前 query，没跟上就不给确认按钮。
        if (confirm !== null && confirm.kind === "trashAll") {
          // 范围用点开面板那一刻钉下的 query，不是此刻搜索框里的值
          const scopeQuery = typeof confirm.query === "string" ? confirm.query : "";
          const listSynced = archiveQueryApplied === scopeQuery;
          const targetCount = listSynced ? archiveTotal : 0;
          const visibleBytes = archiveItems.reduce((sum, item) => sum + (Number(item.bytes) || 0), 0);
          // 截断判定用「后端说全量比可见多」：两者都来自同一次响应，不会被
          // 上一次查询的残留数字带偏。
          const truncated = listSynced && archiveTotal > archiveItems.length;
          const scope = scopeQuery.length > 0
            ? "当前搜索「" + scopeQuery + "」命中的 " + targetCount + " 个会话"
            : "归档列表里的全部 " + targetCount + " 个会话";
          children.push(el(ConfirmStrip, {
            key: "trashAllConfirm",
            panel: true,
            tone: "danger",
            text: [
              listSynced
                ? "把" + scope + "移入回收站？会话目录会整体搬到本插件回收站" +
                  (truncated
                    ? "（列表里只显示前 " + archiveItems.length + " 条，约 " + formatBytes(visibleBytes) +
                      "；这次会处理筛选范围内的全部 " + targetCount + " 个）"
                    : "（共 " + formatBytes(visibleBytes) + "）") +
                  "，之后可以逐条还原，也可以永久删除。"
                : (scopeQuery === query
                    ? "列表还在按当前搜索更新，先等它列完再确认。"
                    : "搜索范围已经变了（现在搜的是「" + query + "」）。关掉这个面板，按新的范围重新打开。"),
              listSynced ? "确认请在下框输入「" + TRASH_ALL_CONFIRM_WORD + "」。" : null,
            ],
            checkbox: {
              label: "先停止这些会话正在进行的活动（不勾则跳过正在运行的会话）",
              checked: confirm.stopActivity === true,
              disabled: isBusy,
              onChange: (checked) => {
                setConfirmError(null);
                setConfirm((prev) => (prev === null ? prev : Object.assign({}, prev, { stopActivity: checked })));
              },
            },
            error: confirmError,
            // 范围没跟上时连确认词都不给填：否则会按旧条数删新范围
            word: {
              value: trashAllWord,
              placeholder: "输入「" + TRASH_ALL_CONFIRM_WORD + "」",
              label: "全部移入回收站确认词",
              disabled: isBusy || !listSynced,
              onChange: (value) => setTrashAllWord(value),
            },
            cancelDisabled: isBusy,
            actions: [{
              label: busyKey === "trashAll" ? "移动中…" : "确认全部移入",
              kind: "danger",
              disabled: isBusy || !listSynced || trashAllWord.trim() !== TRASH_ALL_CONFIRM_WORD,
              onClick: () => trashAllArchived(confirm.stopActivity === true, scopeQuery),
            }],
            onCancel: () => {
              setConfirm(null);
              setTrashAllWord("");
              setConfirmError(null);
            },
          }));
        }

        // 「清理孤儿记录」确认面板：目标是全量「记录还在、日志已经没了」的残项
        // （归档孤儿 + 工作区鬼影槽位），由后端按盘面重算，与当前搜索范围、
        // LIST_LIMIT 都无关，所以既不需要确认词，也不会误伤有日志的会话。
        // 仍要二次确认：摘掉后记录就从列表消失，没有还原入口。已移入回收站的
        // 归档会话不在本列表显示，也不在本入口目标集合里（走回收站 tab 处理）。
        if (confirm !== null && confirm.kind === "orphansAll") {
          children.push(el(ConfirmStrip, {
            key: "orphansAllConfirm",
            panel: true,
            tone: "danger",
            text: [
              "把所有日志缺失的记录清掉？（归档孤儿 + 工作区里残留的鬼影槽位）这些条目磁盘上找不到会话日志，",
              "所以只摘索引：不搬文件、不写回收站、也没有还原入口。",
              // 列表未加载时 orphanScopeText 不报可见条数（避免把「还没拿到」说成 0 条）；
              // 已加载时才给可见参考数，并始终说明最终目标由后端全量重算。
              orphanScopeText(archiveItems),
              "请到回收站还原或永久删除。",
            ],
            error: confirmError,
            cancelDisabled: isBusy,
            actions: [{
              label: busyKey === "orphansAll" ? "清理中…" : "确认清理",
              kind: "danger",
              disabled: isBusy,
              onClick: () => removeOrphans({ all: true }, "orphansAll"),
            }],
            onCancel: () => {
              setConfirm(null);
              setConfirmError(null);
            },
          }));
        }

        // 刷新失败但手里有旧列表：错误条置顶，列表照常可读可操作
        if (archiveError !== null && hasItems) {
          children.push(el("div", { className: "dam-state dam-stateErr", key: "errbar", role: "alert" },
            el("span", { className: "dam-stateMsg" }, "刷新失败：" + archiveError + "（下面是上一次的结果）"),
            el("button", {
              className: "dam-btn",
              type: "button",
              onClick: () => archiveReload(),
            }, "重试")));
        }

        if (archiveItems === null && archiveError === null) {
          children.push(el("div", { key: "loading" }, loadingBox("正在扫描归档会话…")));
        } else if (archiveError !== null && !hasItems) {
          children.push(el("div", { key: "error" },
            errorBox(archiveError, () => archiveReload())));
        } else if (!hasItems) {
          // 归档集合里的记录全在回收站时列表会是空的：必须指向回收站 tab，
          // 否则「还没有归档的会话」会被当成归档丢了/数据没了。
          const hiddenInTrash = Number.isFinite(statsTrashed) && statsTrashed > 0;
          children.push(el("div", { key: "empty" },
            emptyBox(
              query.length > 0 ? "没有匹配的归档会话" : (hiddenInTrash ? "没有可显示的归档会话" : "还没有归档的会话"),
              query.length > 0
                ? "换个关键词试试：搜索覆盖标题、目录与工作区名（不搜会话正文）。"
                : (hiddenInTrash
                    ? "回收站里有 " + statsTrashed + " 条会话：已移入回收站的归档会话只在「回收站」页显示，可到那里还原或永久删除。"
                    : "在 DSH 里把会话归档后，它们会出现在这里；恢复只改归档集合，不动磁盘文件。"))));
        } else {
          children.push(el("div", {
            className: "dam-list",
            key: "list",
            role: "list",
            "aria-busy": archiveLoading ? "true" : "false",
          }, archiveItems.map((item) => renderArchiveRow(item))));
        }

        return el("div", { className: "dam-tabPanel", role: "tabpanel", id: "dam-panel-archive", "aria-labelledby": "dam-tab-archive" }, children);
      };

      const renderTrashTab = () => {
        const entries = Array.isArray(trashEntries) ? trashEntries : [];
        const hasItems = entries.length > 0;
        // 搜索只过滤已加载的 entries（纯前端），清空回收站仍按全量 entries 计
        const matched = visibleTrashEntries;
        const hasMatches = matched.length > 0;
        // 与归档页同一道锁：确认条打开或写操作在途时锁住搜索框与清除按钮
        const searchLocked = isBusy || confirm !== null;
        const children = [];

        children.push(el("div", { className: "dam-toolbar", key: "toolbar" },
          el("div", { className: "dam-search" },
            el("input", {
              className: "dam-inp dam-searchInp",
              // 同归档页：用 text 不用 search，避免 Chromium 再画一个不跟主题的原生清除按钮
              type: "text",
              value: trashSearchInput,
              placeholder: "搜索标题、目录或会话 ID…",
              "aria-label": "搜索回收站会话",
              // 确认条打开或写操作在途时锁住搜索：避免把确认条所在行过滤掉后
              // 失败原因无处可见，confirm 悬挂还会让自动刷新一直暂停
              disabled: searchLocked,
              onChange: (event) => setTrashSearchInput(event.target.value),
            }),
            trashSearchInput.length > 0
              ? el("button", {
                  className: "dam-searchClear",
                  type: "button",
                  title: "清空搜索",
                  "aria-label": "清空搜索",
                  disabled: searchLocked,
                  onClick: () => setTrashSearchInput(""),
                }, "×")
              : null),
          el("div", { className: "dam-toolbarRight" },
            el("span", { className: "dam-hint" }, trashCountText),
            el("button", {
              className: "dam-btn",
              type: "button",
              disabled: trashLoading,
              onClick: () => trash.reload(),
            }, trashLoading ? "刷新中…" : "刷新"),
            el("button", {
              className: "dam-btn dam-btnDanger",
              type: "button",
              // 清空作用于全量条目，不受搜索过滤影响：可用性按全量条目数判断
              disabled: isBusy || !hasItems,
              title: hasItems ? "永久删除回收站内全部会话（需要输入确认词，不受当前搜索影响）" : "回收站是空的",
              onClick: () => {
                setEmptyWord("");
                beginConfirm({ kind: "empty" });
              },
            }, "清空回收站"))));

        // 清空回收站：输入确认词才解锁按钮（比"点两次"更能防手滑）。
        // 范围永远是回收站全量 entries（不受搜索影响），文案里说清全部 N 条。
        if (confirm !== null && confirm.kind === "empty") {
          children.push(el(ConfirmStrip, {
            key: "emptyConfirm",
            panel: true,
            tone: "danger",
            text: [
              "清空回收站会永久删除回收站里的全部 " + entries.length + " 个会话（占用 " +
                formatBytes(trashBytesValue) + "，不受当前搜索影响），并同步摘除它们在归档集合与工作区里的记录。",
              el("b", { key: "b" }, "此操作不可恢复"),
              "。确认请在下框输入「" + EMPTY_CONFIRM_WORD + "」。",
            ],
            error: confirmError,
            word: {
              value: emptyWord,
              placeholder: "输入「" + EMPTY_CONFIRM_WORD + "」",
              label: "清空回收站确认词",
              disabled: isBusy,
              onChange: (value) => setEmptyWord(value),
            },
            cancelDisabled: isBusy,
            actions: [{
              label: busyKey === "empty" ? "清理中…" : "永久删除全部",
              kind: "danger",
              disabled: isBusy || emptyWord.trim() !== EMPTY_CONFIRM_WORD,
              onClick: emptyTrash,
            }],
            onCancel: () => {
              setConfirm(null);
              setEmptyWord("");
            },
          }));
        }

        // 刷新失败但手里有上一次的回收站列表：与归档页同款错误条置顶，列表照常可读可操作
        if (trashError !== null && hasItems) {
          children.push(el("div", { className: "dam-state dam-stateErr", key: "errbar", role: "alert" },
            el("span", { className: "dam-stateMsg" }, "刷新失败：" + trashError + "（下面是上一次的结果）"),
            el("button", {
              className: "dam-btn",
              type: "button",
              onClick: () => trash.reload(),
            }, "重试")));
        }

        if (trashError !== null && !hasItems) {
          children.push(el("div", { key: "error" }, errorBox(trashError, () => trash.reload())));
        } else if (trashEntries === null) {
          children.push(el("div", { key: "loading" }, loadingBox("正在读取回收站…")));
        } else if (!hasItems) {
          children.push(el("div", { key: "empty" },
            emptyBox("回收站是空的", "从归档列表「移入回收站」的会话会出现在这里，可随时还原或永久删除。")));
        } else if (!hasMatches) {
          children.push(el("div", { key: "empty" },
            emptyBox("没有匹配的回收站条目", "换个关键词试试：搜索覆盖标题、目录与会话 ID。")));
        } else {
          children.push(el("div", {
            className: "dam-list",
            key: "list",
            role: "list",
            "aria-busy": trashLoading ? "true" : "false",
          }, matched.map((entry) => renderTrashRow(entry))));
        }

        return el("div", { className: "dam-tabPanel", role: "tabpanel", id: "dam-panel-trash", "aria-labelledby": "dam-tab-trash" }, children);
      };

      // ---- 整页 ----
      return el("div", { className: "dam-page" },
        el("div", { className: "dam-head" },
          el("div", { className: "dam-headText" },
            el("h1", { className: "dam-title" }, "归档管理"),
            el("p", { className: "dam-sub" },
              "恢复只把会话移出归档集合、回到原工作区；移入回收站的会话可还原，永久删除才会真正从磁盘抹掉。")),
          el("div", { className: "dam-chips" },
            chipEl("已归档", countText(archiveCountValue, "—")),
            chipEl("回收站", countText(trashCountValue, "—") + " · " + formatBytes(trashBytesValue)),
            Number.isFinite(statsTotal) ? chipEl("会话总数", countText(statsTotal, "—")) : null,
            statsFailed ? el("span", { className: "dam-hint" }, "统计不可用") : null)),

        el("div", { className: "dam-tabs", role: "tablist", "aria-label": "归档管理视图", onKeyDown: onTabKeyDown },
          el("button", {
            className: "dam-tab",
            type: "button",
            role: "tab",
            id: "dam-tab-archive",
            // 写操作在途时禁止切 tab：确认条挂在行内，切走会让在途操作失去可见上下文
            disabled: isBusy,
            "aria-selected": tab === "archive" ? "true" : "false",
            "aria-controls": "dam-panel-archive",
            tabIndex: tab === "archive" ? 0 : -1,
            ref: (node) => { tabRefs.current.archive = node; },
            onClick: () => setTab("archive"),
          }, "归档", el("span", { className: "dam-tabCount" }, countText(archiveCountValue, "—"))),
          el("button", {
            className: "dam-tab",
            type: "button",
            role: "tab",
            id: "dam-tab-trash",
            disabled: isBusy,
            "aria-selected": tab === "trash" ? "true" : "false",
            "aria-controls": "dam-panel-trash",
            tabIndex: tab === "trash" ? 0 : -1,
            ref: (node) => { tabRefs.current.trash = node; },
            onClick: () => setTab("trash"),
          }, "回收站", el("span", { className: "dam-tabCount" }, countText(trashCountValue, "—")))),

        tab === "archive" ? renderArchiveTab() : renderTrashTab(),

        toast !== null
          ? el("div", {
              className: "dam-toast " + (toast.kind === "error" ? "dam-toastErr" : "dam-toastOk"),
              role: toast.kind === "error" ? "alert" : "status",
              "aria-live": toast.kind === "error" ? "assertive" : "polite",
            }, toast.text)
          : null);
    }
    //#endregion

    const inject = ["slots"];

    function apply(ctx) {
      ensureCss();
      runtime.ctx = ctx;
      runtime.workspacesSource = resolveWorkspacesSource(ctx);
      // 侧栏图标（order 30：排在官方会话/插件/定时任务之后）
      ctx.slots.inject("sidebar.panellist", () =>
        ctx.slots.register(
          {
            name: "sidebar.panellist",
            id: "dsh-archive-manager",
            order: 30,
            label: () => "归档",
          },
          ArchivePanelIcon,
        ));
      // 主面板（key 与侧栏面板 id 同名，点击图标即切到此面板）
      ctx.slots.inject("main", () =>
        ctx.slots.register(
          {
            name: "main",
            key: "dsh-archive-manager",
          },
          ArchiveManagerPage,
        ));
    }

    exports.apply = apply;
    exports.inject = inject;
    // 纯函数导出（供测试/review 直接引用，不影响宿主只读 apply/inject 的用法）
    exports.__pure = Object.freeze({
      formatBytes: formatBytes,
      formatRelative: formatRelative,
      formatDateTime: formatDateTime,
      shortId: shortId,
      titleOf: titleOf,
      countText: countText,
      // 破坏性操作的成功文案依赖它：必须来自后端回报的字节数，不能编造
      releasedText: releasedText,
      // 409 session-active 的提示文案依赖它：activity 明细要压成一句人能读的话
      activityText: activityText,
      describeError: describeError,
      // 详情软错误判定 / 搜索命中计数 / 可见缺日志条数 / 还原文案与半成功判定（纯逻辑，便于单测）
      detailSoftError: detailSoftError,
      archiveCountLabel: archiveCountLabel,
      // 回收站搜索过滤 / 计数文案（纯前端过滤已加载条目）
      filterTrashEntries: filterTrashEntries,
      trashCountLabel: trashCountLabel,
      // 详情复合 key 与请求体映射（归档 session:<id> / 回收站 trash:<id>）
      archiveDetailKey: archiveDetailKey,
      trashDetailKey: trashDetailKey,
      detailRequestForKey: detailRequestForKey,
      countNoLogItems: countNoLogItems,
      orphanScopeText: orphanScopeText,
      trashRestoreArchiveError: trashRestoreArchiveError,
      trashRestoreSuccessText: trashRestoreSuccessText,
      workspaceSnapshotSignature: workspaceSnapshotSignature,
      resolveWorkspacesSource: resolveWorkspacesSource,
      resolveSessionsSource: resolveSessionsSource,
      refreshHostSessions: refreshHostSessions,
      syncSessionsAfterRemoval: syncSessionsAfterRemoval,
      syncSessionsAfterRestore: syncSessionsAfterRestore,
      // 详情缓存 / 在途请求 controller 工厂（不依赖 React，行为测试可直接调用）
      createDetailController: createDetailController,
    });
    // 内部件导出：ConfirmStrip 是纯组件、ArchiveManagerPage 是页面根组件，
    // 两者都只依赖 createElement，单测能直接渲染出元素树来断言结构。
    // 宿主只读 apply/inject，不看这里。
    exports.__internals = Object.freeze({
      ConfirmStrip: ConfirmStrip,
      ArchiveManagerPage: ArchiveManagerPage,
    });
    return module.exports;
  },
});
