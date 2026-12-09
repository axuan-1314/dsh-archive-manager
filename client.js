// dsh-archive-manager 客户端部分 —— 归档管理面板（「归档 / 回收站」两个 tab）。
//
// 职责（单文件）：
//   · sidebar.panellist（id=dsh-archive-manager, order=30, label="归档"）：侧栏图标。
//   · main（key=dsh-archive-manager）：主面板。
//       归档 tab —— 搜索（150ms 防抖）、列表（标题 · 目录 · 大小 · 相对时间 · 所属工作区）、
//         行内展开详情（首条用户消息 + 事件数）、「恢复」二次确认、「移入回收站」二次确认
//         （附「先停止该会话的活动」勾选，对应契约的 stopActivity）。
//       回收站 tab —— 列表、「还原」、「永久删除」二次确认（文案写明不可恢复）、
//         右上「清空回收站」（必须手输确认词「清空」才解锁按钮）。
//       顶部统计条（stats 端点）；所有破坏性操作成功后 toast 报**实际释放字节数**并刷新两个列表。
//
// 几处复用（都在本文件内，不跨插件）：
//   · ConfirmStrip —— 八处确认共用一个组件，靠 props 区分文案/确认词/配色
//   · useEndpoint  —— 三个列表共用一套「序号挡旧响应 + 卸载防线 + 刷新」
//   · runExclusive —— 七个破坏性操作共用「全局只允许一个在途 + 结束后解锁」
//
// 几个非显然的决定（理由都写在实现处）：
//   ① 单文件、不 import 任何 @deepseek-ai/*：react 由官方模块表内置 require，插件只声明 inject=["slots"]。
//   ② fetch 用相对路径 "api/dsh-archive-manager/..."（**不带前导斜杠**）：页面被反代到子路径时
//      同样成立；同源请求自动带 cookie，不手拼域名也不手拼 /api 绝对路径。
//   ③ 不做乐观更新：归档集合与回收站目录是同一份盘上事实，一律「先写后端 → 再按后端真值刷新」。
//      宁可稍慢刷新，也不要显示"已恢复"却发现会话未变动。
//   ④ 破坏性操作一律行内二次确认，不用 window.confirm：主面板是内嵌 web 面板，原生弹窗脱离主题、
//      也不能在按钮旁写清"释放多少字节 / 不可恢复"，而行内确认条两件事都能做到。
//   ⑤ 卸载防线：所有异步回调先读 aliveRef，卸载后不再 setState；列表/详情请求另配递增序号，
//      只认最后一次（搜索连打时旧响应不得覆盖新结果）。这两条集中在 useEndpoint。
//   ⑥ 详情按 sessionId 缓存在内存：detail 端点要按魔数切帧解压多帧 zstd（见 docs/DESIGN.md），
//      同一行反复展开不应重复承担这份开销。
window.__ModuleLoader__.load({
  id: "dsh-archive-manager",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;

    const react = require("react");
    const { useState, useEffect, useRef, useCallback } = react;

    //#region 常量（契约阈值集中放这里，改口径只改一处）
    const API_PREFIX = "api/dsh-archive-manager/"; // 相对路径：不带前导斜杠
    // 显示字段缓存命中后，一次 list 通常很快；150ms 足以合并连续输入，
    // 又不会明显增加搜索延迟
    const SEARCH_DEBOUNCE_MS = 150;
    const LIST_LIMIT = 200; // 单次最多拉多少条（后端可再收紧）；超出部分如实提示走搜索
    const TOAST_MS = 4200;
    const TOAST_ERR_MS = 7000;
    const CLOCK_TICK_MS = 30000; // 相对时间每隔半分钟重算一次（"3 分钟前"不该停在打开页面那一刻）
    const EMPTY_CONFIRM_WORD = "清空"; // 清空回收站的确认词
    // 「全部移入回收站」的确认词。比清空回收站多一个字：这条动作一次搬走整个
    // 归档集合（几十到几百条），比清空回收站更需要防止误操作。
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
      ".dam-tab:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.1));color:var(--dsw-alias-label-primary,#e6e6e6)}",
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
      ".dam-searchClear:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.14));" +
        "color:var(--dsw-alias-label-primary,#e6e6e6)}",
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
      // 无标题条目：颜色弱化 + 斜体，用于区分「用户实际输入的标题」与「没有标题」
      ".dam-rowTitleUntitled{font-weight:500;font-style:italic;color:var(--dsw-alias-label-tertiary,#7c7c82)}",
      ".dam-rowMeta{display:flex;align-items:center;gap:6px;font-size:12px;min-width:0;" +
        "color:var(--dsw-alias-label-secondary,#a0a0a6)}",
      ".dam-cwd{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11.5px;max-width:42%;" +
        "overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
      ".dam-sep{color:var(--dsw-alias-label-tertiary,#7c7c82)}",
      ".dam-num{font-variant-numeric:tabular-nums}",
      ".dam-badge{font-size:11px;padding:0 6px;border-radius:99px;white-space:nowrap;" +
        "background:var(--dsw-alias-bg-l2,rgba(128,128,128,.18));color:var(--dsw-alias-label-secondary,#a0a0a6)}",
      ".dam-badgeWarn{background:rgba(209,160,63,.18);color:var(--dsw-alias-state-warn-label,#d1a03f)}",
      ".dam-rowActions{display:flex;gap:6px;flex:none}",
      ".dam-detail{border-top:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.18));padding:10px 12px;" +
        "display:flex;flex-direction:column;gap:6px;background:var(--dsw-alias-bg-l2,rgba(0,0,0,.14))}",
      ".dam-detailHead{display:flex;align-items:center;gap:10px;flex-wrap:wrap;font-size:12px;" +
        "color:var(--dsw-alias-label-secondary,#a0a0a6)}",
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

    //#region 纯函数（无副作用，便于单元测试与复用）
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
    // 后端在没有缓存标题时把 title 填成 sessionId 并置 hasTitle=false（空会话的
    // projcache 里 title.val 与 titleInput.first 都可能为 null）。这种情况下
    // uuid 不是用户命名的标题，应显式标成「无标题」而不是当作标题显示。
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
    // 后端没回报数字时明说没拿到，绝不用列表里那份 bytes 代替实际释放量。
    function releasedText(bytes) {
      const n = Number(bytes);
      if (!Number.isFinite(n) || n < 0) return "释放字节数未由后端回报";
      return "释放 " + formatBytes(n);
    }

    // 把后端 409 带回的 activity 明细转换成可读文本（如 "turn"、"turn、tool"）。
    // 为什么按 kind 取：宿主的 waterfall 条目形状可能变，但「在跑什么」这件事
    // 一定体现在 kind 上；取不到 kind 就退到 JSON 摘要，再不行返回「未知活动」——
    // 宁可显示粗略，也不能在这里抛异常导致确认面板无法渲染。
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
        // 网络层失败与业务失败分开报：前者表示"后端未加载"，后者表示"操作被拒"，用户应采取的措施不同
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
      if (props.word) {
        const word = props.word;
        buttons.push(el("input", {
          className: "dam-inp",
          type: "text",
          key: "word",
          value: word.value,
          placeholder: word.placeholder,
          // 显式 aria-label：placeholder 会在输入后消失，读屏器不该因此失去标签
          "aria-label": word.label ?? word.placeholder,
          disabled: word.disabled,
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
        onClick: props.onCancel,
      }, "取消"));

      if (panel) {
        children.push(el("div", { className: "dam-confirmRow", key: "acts" }, buttons));
        return el("div", { className: "dam-confirmPanel" }, children);
      }
      children.push(el("div", { className: "dam-confirmActions", key: "acts" }, buttons));
      return el("div", { className: "dam-confirm" + (dangerous ? " dam-confirmDanger" : "") }, children);
    }
    //#endregion

    //#region 数据加载 hook
    // 三个列表（归档 / 回收站 / 统计）共用这一套「序号挡旧响应 + 卸载防线 +
    // loading/error + 手动刷新」逻辑，使「旧响应不得覆盖新结果」「卸载后不
    // setState」这两条只在**这里**保证。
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
      // body 每帧重建，但只按 deps 重新请求：用 ref 取最新值，避免把 body 塞进依赖
      const bodyRef = useRef(body);
      bodyRef.current = body;
      const successRef = useRef(onSuccess);
      successRef.current = onSuccess;
      const errorRef = useRef(onError);
      errorRef.current = onError;
      const reload = useCallback(() => setTick((n) => n + 1), []);

      useEffect(() => {
        if (!enabled) return undefined;
        // 在 effect 体里快照回调：它捕获的是「触发本次请求的那次渲染」的变量
        // （比如当时的 query），而不是响应回来时的最新值 —— 后者已经被下一次
        // 请求的序号作废，用它记账会把「列表对应哪个查询」记错。
        const onOk = successRef.current;
        const onFail = errorRef.current;
        const seq = ++seqRef.current;
        setState((prev) => ({ value: prev.value, loading: true, error: null }));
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

      return { value: state.value, loading: state.loading, error: state.error, reload };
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
      // 「当前列表实际对应哪个查询词」是批量确认面板唯一的就绪判据：搜索有防抖、
      // 请求有往返，这段时间里 archiveTotal 仍是上一次查询的范围，而确认面板
      // 会按当前 query 处理 —— 两者不一致时，用户看到的数量与实际范围可能不同。
      // 因此必须先校验列表已同步。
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

      // ---- 详情（行内展开） ----
      const [expandedId, setExpandedId] = useState(null);
      const [detailState, setDetailState] = useState(null); // { id, loading, value, error }
      const detailCacheRef = useRef(Object.create(null));
      const detailSeqRef = useRef(0);

      const openDetail = useCallback((sessionId) => {
        const cached = detailCacheRef.current[sessionId];
        if (cached !== undefined) {
          setDetailState({ id: sessionId, loading: false, value: cached, error: null });
          return;
        }
        const seq = ++detailSeqRef.current;
        setDetailState({ id: sessionId, loading: true, value: null, error: null });
        callApi("detail", { sessionId: sessionId })
          .then((value) => {
            if (!aliveRef.current || seq !== detailSeqRef.current) return;
            detailCacheRef.current[sessionId] = value; // 解压多帧 zstd 很贵：同一行只解一次
            setDetailState({ id: sessionId, loading: false, value: value, error: null });
          })
          .catch((error) => {
            if (!aliveRef.current || seq !== detailSeqRef.current) return;
            setDetailState({ id: sessionId, loading: false, value: null, error: describeError(error) });
          });
      }, []);

      useEffect(() => {
        if (expandedId === null) {
          detailSeqRef.current += 1; // 收起时作废在途请求：回来时不得用旧结果覆盖新展开
          return;
        }
        openDetail(expandedId);
      }, [expandedId, openDetail]);

      // ---- 二次确认 / 进行中 ----
      // confirm: { kind: "restore"|"trash"|"trashAll"|"trashRestore"|"purge"|"empty"|"orphans"|"orphansAll", id?, stopActivity?, query? }
      const [confirm, setConfirm] = useState(null);
      const [busyKey, setBusyKey] = useState(null); // 形如 "restore:<id>"；非 null 时全局锁按钮防连点
      const [emptyWord, setEmptyWord] = useState(""); // 清空回收站的确认词输入
      const [trashAllWord, setTrashAllWord] = useState(""); // 全部移入回收站的确认词输入
      // 确认面板内的就地错误（409 session-active / 批量跳过或失败 / 清理孤儿记录失败都用它）：
      // 这类「现在不行，改个选项再试」的拒因必须留在面板里，
      // 走 toast 一闪而过等于没提示 —— 用户回头看到的还是一个点不动的按钮。
      const [confirmError, setConfirmError] = useState(null);
      const isBusy = busyKey !== null;

      // 换 tab 时收起确认条：避免在另一个列表上看到"确认永久删除"这种错位状态
      useEffect(() => {
        setConfirm(null);
        setEmptyWord("");
        setTrashAllWord("");
      }, [tab]);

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

      /**
       * 独占执行一次破坏性操作：全局只允许一个在途操作，结束后解锁。
       *
       * 七个操作（恢复 / 移入回收站 / 还原 / 永久删除 / 清空 / 全部移入 / 清理孤儿记录）共用
       * 这一函数，保证「全局同时只允许一个在途操作」以及「解锁只在仍挂载时执行」
       * 只写一次。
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

      const restoreArchived = useCallback((item) => runExclusive("restore:" + item.sessionId, async () => {
        try {
          await callApi("restore", { sessionId: item.sessionId });
        } catch (error) {
          if (!aliveRef.current) return;
          showToast("error", "恢复失败：" + describeError(error));
          return;
        }
        if (!aliveRef.current) return;
        if (expandedId === item.sessionId) setExpandedId(null); // 会话已离开归档集合，详情一并收起
        finishOk("已恢复「" + titleOf(item) + "」，会话已回到原工作区");
      }), [expandedId, finishOk, runExclusive, showToast]);

      const moveToTrash = useCallback((item, stopActivity) => runExclusive("trash:" + item.sessionId, async () => {
        setConfirmError(null);
        try {
          await callApi("trash", { sessionId: item.sessionId, stopActivity: stopActivity === true });
        } catch (error) {
          if (!aliveRef.current) return;
          // 409 session-active：会话仍在运行。这不是最终失败，勾选「先停止」后即可
          // 继续，因此确认面板保持打开并就地说明，让用户可以重试。若走 finishOk
          // 那种「关面板 + toast」，用户会误以为操作已失败。
          if (error && error.code === "session-active") {
            setConfirmError("该会话有正在进行的活动：" + activityText(error.activity) + "。勾选「先停止…」后重试。");
            return;
          }
          showToast("error", "移入回收站失败：" + describeError(error));
          return;
        }
        if (!aliveRef.current) return;
        if (expandedId === item.sessionId) setExpandedId(null);
        // 软删不摘归档集合（摘了会把会话放回工作区列表）：归档行会
        // 留在列表里变成「日志缺失」，等回收站永久删除后再「清理记录」收尾。
        // 这里把预期一次说清，避免用户误以为没有删掉。
        finishOk("已移入回收站：「" + titleOf(item) + "」。负载可在回收站还原或永久删除；" +
          "列表里会先留一条「日志缺失」记录，永久删除后再点「清理记录」摘掉");
      }), [expandedId, finishOk, runExclusive, showToast]);

      const restoreFromTrash = useCallback((entry) => runExclusive("trashRestore:" + entry.trashedId, async () => {
        try {
          await callApi("trash/restore", { trashedId: entry.trashedId });
        } catch (error) {
          if (!aliveRef.current) return;
          showToast("error", "还原失败：" + describeError(error));
          return;
        }
        if (!aliveRef.current) return;
        finishOk("已从回收站还原「" + titleOf(entry) + "」，会话回到归档状态（可在归档页恢复）");
      }), [finishOk, runExclusive, showToast]);

      // 永久删除：toast 必须报后端返回的**实际**释放字节数，不自己按列表里的 bytes 猜
      const purgeOne = useCallback((entry) => runExclusive("purge:" + entry.trashedId, async () => {
        let value;
        try {
          value = await callApi("trash/purge", { trashedId: entry.trashedId });
        } catch (error) {
          if (!aliveRef.current) return;
          showToast("error", "永久删除失败：" + describeError(error));
          return;
        }
        if (!aliveRef.current) return;
        // 只印后端真值：拿不到数字就说"未回报"，绝不按列表里的 bytes 编一个数出来
        finishOk("已永久删除「" + titleOf(entry) + "」，" + releasedText(value && value.bytes));
      }), [finishOk, runExclusive, showToast]);

      const emptyTrash = useCallback(() => runExclusive("empty", async () => {
        let value;
        try {
          value = await callApi("trash/empty", { confirm: true });
        } catch (error) {
          if (!aliveRef.current) return;
          showToast("error", "清空回收站失败：" + describeError(error));
          return;
        }
        if (!aliveRef.current) return;
        const deleted = countText(value && value.deleted, "全部");
        // 后端逐条删、任一条失败不中断，最后回 failed:[{trashedId,message}]。
        // 有失败时**不能**报"已清空"：回收站里仍有条目。
        const failed = Array.isArray(value && value.failed) ? value.failed : [];
        if (failed.length > 0) {
          setConfirm(null);
          setEmptyWord("");
          reloadAll(); // 部分成功已改变了回收站内容，两个列表都要重读真值
          showToast("error",
            "清空回收站部分失败：已删除 " + deleted + " 个会话（" + releasedText(value && value.bytes) +
            "），还有 " + failed.length + " 个没删掉。第一条原因：" +
            describeError(failed[0] && failed[0].message));
          return;
        }
        finishOk("已清空回收站：" + deleted + " 个会话，" + releasedText(value && value.bytes));
      }), [finishOk, reloadAll, runExclusive, showToast]);

      // ---- 清理孤儿记录（记录还在、日志已经没了）----
      //
      // 后端一并清理两类残留记录：归档孤儿（归档集合里有、盘上没日志）
      // 与工作区残留槽位（workspace sessionIds 里有、盘上没日志、不在归档集合）。
      // 负载还在回收站里的条目会被后端跳过（reason:"in-trash"）：还原路径
      // 依赖归档态与工作区槽位，此刻摘掉索引，还原出来的会话将不可见。
      //
      // 批量走 all:true，目标集合由后端按当前盘面重算 —— 与「全部移入」同理由：
      // 前端列表被 LIST_LIMIT 截断，把可见 id 发回去会静默漏清。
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
            parts.push(inTrash.length + " 条的负载还在回收站（先还原或永久删除，再来清理记录）");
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
      //      （前端列表被 LIST_LIMIT 截断，照它删会静默漏删）；
      //   ③ 部分完成必须如实播报：后端逐条回报 skipped/failed，有跳过就
      //      **不能**说「已全部移入」—— 否则用户会误以为列表已清空。
      const trashAllArchived = useCallback((stopActivity, scopeQuery) => runExclusive("trashAll", async () => {
        setConfirmError(null);
        let value;
        try {
          value = await callApi("trash/all", {
            confirm: true,
            stopActivity: stopActivity === true,
            // 使用点开面板时固定的范围，而不是此刻的 query
            query: scopeQuery.length > 0 ? scopeQuery : undefined,
          });
        } catch (error) {
          if (!aliveRef.current) return;
          // 500 no-registry 这类整体失败：面板留着就地说明，别让用户以为
          // 已经删了一半。此时一条都没搬（后端在动文件前就失败了）。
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
        // 拆分原因：活动跳过（可以改选项重试）、缺日志跳过（重试也没用）、
        // 失败（需要查看宿主日志）。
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

        reloadAll(); // 无论成败都重拉：盘上事实已经变了

        if (problems.length === 0) {
          setConfirm(null);
          setTrashAllWord("");
          setConfirmError(null);
          // 软删不摘归档集合：刚删的行会以「日志缺失」状态留在列表里，
          // 这是预期状态（会话继续隐藏，等回收站清掉后由「清理孤儿记录」收尾）。
          // 这里说明预期，避免用户把「仍在列表里」误认为没有删掉。
          showToast("ok", "已把 " + trashed + " 个会话移入回收站，" + released +
            "；可在回收站还原或永久删除（列表里留下的「日志缺失」行属正常，永久删除后可清理）");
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
        if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
        event.preventDefault();
        const next = tab === "archive" ? "trash" : "archive";
        pendingTabFocusRef.current = true;
        setTab(next);
      }, [tab]);

      useEffect(() => {
        if (!pendingTabFocusRef.current) return;
        pendingTabFocusRef.current = false;
        const node = tabRefs.current[tab];
        if (node !== null && node !== undefined) node.focus();
      }, [tab]);

      //#region 渲染片段
      const toggleDetail = (sessionId) => {
        setExpandedId((prev) => (prev === sessionId ? null : sessionId));
      };

      const renderArchiveRow = (item) => {
        const open = expandedId === item.sessionId;
        // 目录兜底文案刻意写成「该会话没有记录目录」而不是「无目录记录」：
        // 少了目录不代表这个会话没有在某个目录里运行过，只代表两个数据源
        // （workspace 归属 / projcache）都没有记录，避免读者误解。
        const cwd = typeof item.cwd === "string" && item.cwd.length > 0 ? item.cwd : "（该会话没有记录目录）";
        const confirmHere = confirm !== null && confirm.id === item.sessionId ? confirm.kind : null;
        // 元信息按「可缺省」拼装：createdAt 可能拿不到（projcache 与文件
        // birthtime 都没有），同时省略它前面的分隔符，避免行尾出现多余的「·」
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
          // 后端 hasLog=false 表示归档集合里有它、但磁盘上找不到日志（孤儿条目）。
          // 这种条目点「恢复」只是改索引、不会让会话回来，必须显式标出来。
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
                disabled: isBusy,
                onClick: () => setConfirm({ kind: "restore", id: item.sessionId }),
              }, "恢复"),
              // 缺日志的条目没有文件可搬，点「移入回收站」必然返回 404 not-found，
              // 所以这一行将其替换为唯一有效的操作：只从归档集合摘掉这个 id。
              item.hasLog === false
                ? el("button", {
                    className: "dam-btn dam-btnDanger",
                    type: "button",
                    disabled: isBusy,
                    title: "这条记录磁盘上没有会话日志，只能从归档集合移除（不进回收站、不可还原）",
                    onClick: () => setConfirm({ kind: "orphans", id: item.sessionId }),
                  }, "清理记录")
                : el("button", {
                    className: "dam-btn",
                    type: "button",
                    disabled: isBusy,
                    title: "移入回收站（软删：文件移到本插件回收站目录，可还原）",
                    onClick: () => setConfirm({ kind: "trash", id: item.sessionId, stopActivity: false }),
                  }, "移入回收站")))];

          // 详情面板：只有展开且详情确属这一行时才渲染，避免闪出上一行的内容
          if (open) {
            const state = detailState !== null && detailState.id === item.sessionId ? detailState : null;
            if (state === null || (state.loading && state.value === null)) {
              rows.push(el("div", { className: "dam-detail", key: "detail" }, loadingBox("正在读取会话详情…")));
            } else if (state.error !== null) {
              rows.push(el("div", { className: "dam-detail", key: "detail" },
                errorBox(state.error, () => openDetail(item.sessionId))));
            } else {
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
              const softError = typeof value.error === "string" && value.error.trim().length > 0
                ? value.error.trim()
                : null;
              rows.push(el("div", { className: "dam-detail", key: "detail", id: "dam-detail-" + item.sessionId },
                el("div", { className: "dam-detailHead" },
                  el("span", { className: "dam-detailLabel" }, "首条用户消息"),
                  eventText !== null ? el("span", null, eventText) : null,
                  el("span", { className: "dam-mono", title: item.sessionId }, "ID " + shortId(item.sessionId))),
                message !== null
                  ? el("pre", { className: "dam-msg" }, message)
                  : el("div", { className: "dam-hint" },
                      softError !== null
                        ? "读不出这个会话的正文：" + softError
                        : "该会话没有可读取的用户发言（日志格式可能已变更，或会话为空）")));
            }
          }

          if (confirmHere === "restore") {
            rows.push(el(ConfirmStrip, {
              key: "confirm",
              text: "恢复「" + titleOf(item) + "」？它只会从归档集合中移出、回到原工作区，不改动磁盘上的任何文件。",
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
                  // 用户正在按提示修改选项：立即清除「勾选后重试」的错误提示，
                  // 避免勾选后仍显示该提示。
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
                "若它的负载还在回收站里，会被跳过（先还原或永久删除再清）。",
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
        // 与归档行同一句兜底文案：回收站条目同样只代表「两个数据源都没记录目录」
        const cwd = typeof entry.cwd === "string" && entry.cwd.length > 0 ? entry.cwd : "（该会话没有记录目录）";
        const confirmHere = confirm !== null && confirm.id === entry.trashedId ? confirm.kind : null;
        const rows = [
          el("div", { className: "dam-row", key: "row" },
            el("div", { className: "dam-rowMain", style: { cursor: "default" } },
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
                entry.corrupt === true
                  ? el("span", { className: "dam-badge dam-badgeWarn", title: "meta.json 缺失或损坏，只能永久删除" }, "元数据损坏")
                  : null)),
            el("div", { className: "dam-rowActions" },
              el("button", {
                className: "dam-btn",
                type: "button",
                disabled: isBusy,
                onClick: () => setConfirm({ kind: "trashRestore", id: entry.trashedId }),
              }, "还原"),
              el("button", {
                className: "dam-btn dam-btnDanger",
                type: "button",
                disabled: isBusy,
                title: "永久删除：会话日志从磁盘彻底删除，不可恢复",
                onClick: () => setConfirm({ kind: "purge", id: entry.trashedId }),
              }, "永久删除"))),
        ];

        if (confirmHere === "trashRestore") {
          rows.push(el(ConfirmStrip, {
            key: "confirm",
            text: "从回收站还原「" + titleOf(entry) + "」？文件会回到原目录，并恢复为删除前的归档状态。",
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
              "——会话日志将从磁盘彻底删除（释放约 " + formatBytes(entry.bytes) + "），没有第二次机会。",
            ],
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
          className: "dam-item dam-itemOpen",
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
        : "数据来自本地会话目录";

      const archiveCountText = (() => {
        if (archiveItems === null) return "正在扫描…";
        const shown = archiveItems.length;
        if (query.length > 0) return "匹配 " + shown + " 条";
        if (archiveTotal > shown) return "共 " + archiveTotal + " 条 · 已列出 " + shown + " 条（用搜索缩小范围）";
        return "共 " + archiveTotal + " 条";
      })();

      const trashCountText = trashEntries === null
        ? "正在读取…"
        : "共 " + trashEntries.length + " 条 · 占用 " + formatBytes(trashBytesValue);

      const renderArchiveTab = () => {
        const hasItems = Array.isArray(archiveItems) && archiveItems.length > 0;
        const children = [];

        children.push(el("div", { className: "dam-toolbar", key: "toolbar" },
          el("div", { className: "dam-search" },
            el("input", {
              className: "dam-inp dam-searchInp",
              // 刻意用 text 而不是 search：Chromium 会为 type=search 额外绘制原生
              // 清除按钮，与本插件自绘的按钮并排出现，且原生按钮样式不跟随主题。
              // 自绘可保证只有一处清除入口，并保持可控与可访问。
              type: "text",
              value: searchInput,
              placeholder: "搜索标题、目录或工作区…",
              "aria-label": "搜索归档会话",
              onChange: (event) => setSearchInput(event.target.value),
            }),
            searchInput.length > 0
              ? el("button", {
                  className: "dam-searchClear",
                  type: "button",
                  title: "清空搜索",
                  "aria-label": "清空搜索",
                  onClick: () => {
                    setSearchInput("");
                    setQuery(""); // 清空立刻生效，不必等防抖计时
                  },
                }, "×")
              : null),
          el("div", { className: "dam-toolbarRight" },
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
              title: "清理「记录还在、日志已经没了」的条目：归档孤儿 + 工作区残留槽位（只修改索引，不进回收站）",
              onClick: () => {
                setConfirmError(null);
                setConfirm({ kind: "orphansAll" });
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
                    ? "把当前搜索结果（" + archiveItems.length + " 条）全部移入回收站"
                    : "把归档列表里的全部会话移入回收站"),
              onClick: () => {
                setTrashAllWord("");
                setConfirmError(null);
                // 把范围固定在点开那一刻的 query 上：点开之后再修改搜索框或触发
                // 防抖，面板显示的范围与请求处理的范围仍然一致，不会中途改变目标。
                setConfirm({ kind: "trashAll", stopActivity: false, query: query });
              },
            }, query.length > 0 ? "移走筛选结果" : "全部移入回收站"))));

        // 「全部移入回收站」确认面板：与清空回收站相同（需手动输入确认词解锁），
        // 区别是它保留每个会话的原始位置信息，事后可逐条还原。
        //
        // 数量必须用 archiveTotal（后端按 query 过滤后的**全量**）而不是
        // archiveItems.length（被 LIST_LIMIT 截断后的可见条数）：后端处理的是
        // 整个筛选范围，按可见数播报会少报实际数量。
        //
        // 但 archiveTotal 只有在上一次 list 响应回来之后才代表当前 query。
        // 搜索有防抖 + 请求往返，这段时间里点开面板会拿到「上一次查询」
        // 的条数，而确认后处理的是「当前查询」的范围，两者不一致。
        // 所以这里先校验列表是否已跟上当前 query，没跟上就不显示确认按钮。
        if (confirm !== null && confirm.kind === "trashAll") {
          // 范围使用点开面板那一刻固定的 query，不是此刻搜索框里的值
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
            // 范围未同步时不允许填写确认词：否则会按旧数量处理新范围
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

        // 「清理孤儿记录」确认面板：目标是全量「记录还在、日志已经没了」的残留记录
        // （归档孤儿 + 工作区残留槽位），由后端按盘面重算，与当前搜索范围、
        // LIST_LIMIT 都无关，因此不需要确认词，也不会影响有日志的会话。
        // 仍需要二次确认：清理后记录从列表消失，没有还原入口。负载还在回收站
        // 里的条目后端会跳过（还原路径依赖归档态与槽位）。
        if (confirm !== null && confirm.kind === "orphansAll") {
          children.push(el(ConfirmStrip, {
            key: "orphansAllConfirm",
            panel: true,
            tone: "danger",
            text: [
              "把所有日志缺失的记录清掉？（归档孤儿 + 工作区残留槽位）这些条目磁盘上找不到会话日志，",
              "所以只修改索引记录：不搬文件、不写回收站、也没有还原入口。数量由后端全量重算，",
              "不受当前搜索范围影响；有日志的会话不会被改动。负载还在回收站里的条目会被跳过。",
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
          children.push(el("div", { key: "empty" },
            emptyBox(
              query.length > 0 ? "没有匹配的归档会话" : "还没有归档的会话",
              query.length > 0
                ? "换个关键词试试：搜索覆盖标题、目录与工作区名（不搜会话正文）。"
                : "在 DSH 里把会话归档后，它们会出现在这里；恢复只改归档集合，不动磁盘文件。")));
        } else {
          children.push(el("div", {
            className: "dam-list",
            key: "list",
            role: "list",
            "aria-busy": archiveLoading ? "true" : "false",
          }, archiveItems.map((item) => renderArchiveRow(item))));
        }

        return el("div", { className: "dam-tabPanel", role: "tabpanel", id: "dam-panel-archive", "aria-label": "归档" }, children);
      };

      const renderTrashTab = () => {
        const entries = Array.isArray(trashEntries) ? trashEntries : [];
        const hasItems = entries.length > 0;
        const children = [];

        children.push(el("div", { className: "dam-toolbar", key: "toolbar" },
          el("span", { className: "dam-hint" }, trashCountText),
          el("div", { className: "dam-toolbarRight" },
            el("button", {
              className: "dam-btn",
              type: "button",
              disabled: trashLoading,
              onClick: () => trash.reload(),
            }, trashLoading ? "刷新中…" : "刷新"),
            el("button", {
              className: "dam-btn dam-btnDanger",
              type: "button",
              disabled: isBusy || !hasItems,
              title: hasItems ? "永久删除回收站内全部会话（需要输入确认词）" : "回收站是空的",
              onClick: () => {
                setEmptyWord("");
                setConfirm({ kind: "empty" });
              },
            }, "清空回收站"))));

        // 清空回收站：输入确认词才解锁按钮（比"点两次"更能防止误操作）
        if (confirm !== null && confirm.kind === "empty") {
          children.push(el(ConfirmStrip, {
            key: "emptyConfirm",
            panel: true,
            tone: "danger",
            text: [
              "清空回收站会永久删除 " + entries.length + " 个会话（" + formatBytes(trashBytesValue) + "）。",
              el("b", { key: "b" }, "此操作不可恢复"),
              "。确认请在下框输入「" + EMPTY_CONFIRM_WORD + "」。",
            ],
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

        if (trashError !== null && !hasItems) {
          children.push(el("div", { key: "error" }, errorBox(trashError, () => trash.reload())));
        } else if (trashEntries === null) {
          children.push(el("div", { key: "loading" }, loadingBox("正在读取回收站…")));
        } else if (!hasItems) {
          children.push(el("div", { key: "empty" },
            emptyBox("回收站是空的", "从归档列表「移入回收站」的会话会出现在这里，可随时还原或永久删除。")));
        } else {
          children.push(el("div", {
            className: "dam-list",
            key: "list",
            role: "list",
            "aria-busy": trashLoading ? "true" : "false",
          }, entries.map((entry) => renderTrashRow(entry))));
        }

        return el("div", { className: "dam-tabPanel", role: "tabpanel", id: "dam-panel-trash", "aria-label": "回收站" }, children);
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
    // 纯函数导出（供测试直接引用，不影响宿主只读 apply/inject 的用法）
    exports.__pure = Object.freeze({
      formatBytes: formatBytes,
      formatRelative: formatRelative,
      formatDateTime: formatDateTime,
      shortId: shortId,
      titleOf: titleOf,
      countText: countText,
      // 破坏性操作的成功文案依赖它：必须来自后端回报的字节数，不能编造
      releasedText: releasedText,
      // 409 session-active 的提示文案依赖它：activity 明细要转换成可读文本
      activityText: activityText,
      describeError: describeError,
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
