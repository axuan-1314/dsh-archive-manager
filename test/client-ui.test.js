// 前端交互行为测试：409 就地提示、创建时间列、目录兜底文案、批量操作确认闸门。
//
// 为什么不并入 client.test.js：那份文件只覆盖纯函数边界，
// 这里单独组织断言集合；两者都只读 client.js、不写文件，
// 共用 ./client-loader.js 加载器。
//
// 分两类：纯函数直接取值验证；渲染路径依赖 react，无法在纯函数层测试，
// 但「错误行是否接入确认面板」「确认闸门是否接上」用源码断言防止回退。
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { loadClient } from "./client-loader.js";

const client = await loadClient();
const pure = client.__pure;

test("activityText 把 409 的 activity 明细转成可读文本", () => {
  // 真实形状：宿主探针给 [{kind:"turn"}]，一个会话可能有多个并发条目
  assert.equal(pure.activityText([{ kind: "turn" }]), "turn");
  assert.equal(pure.activityText([{ kind: "turn" }, { kind: "tool" }]), "turn、tool");
  // 重复的 kind 只报一次：用户要知道"在跑什么"，不需要知道跑了几份
  assert.equal(pure.activityText([{ kind: "turn" }, { kind: "turn" }]), "turn");
  // 字符串条目（探针形态变化时的兜底）
  assert.equal(pure.activityText(["turn"]), "turn");
});

test("activityText 在拿不到明细时不抛错、不输出 undefined", () => {
  assert.equal(pure.activityText(null), "未知活动");
  assert.equal(pure.activityText(undefined), "未知活动");
  assert.equal(pure.activityText([]), "未知活动");
  assert.equal(pure.activityText([{}]), "未知活动");
  // 空 kind / 空白 kind 不算有效标签
  assert.equal(pure.activityText([{ kind: "   " }]), "未知活动");
  assert.equal(pure.activityText([null, undefined]), "未知活动");
});

test("activityText 对未知对象形状退到 JSON 摘要而不是抛错", () => {
  const text = pure.activityText([{ type: "weird", n: 1 }]);
  assert.equal(typeof text, "string");
  assert.equal(text.includes("undefined"), false);
});

test("确认面板接入就地错误行（409 错误不依赖瞬时 toast）", async () => {
  const source = await readFile(join(import.meta.dirname, "..", "client.js"), "utf8");
  // catch 里必须按错误码分流，且只有 session-active 会写进 confirmError
  assert.match(source, /error\.code === "session-active"/, "moveToTrash 的 catch 必须判断 session-active");
  assert.match(source, /setConfirmError\(/, "必须有 confirmError 状态");
  // 错误行由 ConfirmStrip 统一渲染（六处确认共用）。它必须真的是面板的一部分：
  // 在组件里于「勾选框之后、动作按钮之前」渲染，而不是被调用方摆到面板外面。
  assert.match(source, /dam-confirmErr/, "必须渲染错误行（带样式类）");
  const strip = source.slice(source.indexOf("function ConfirmStrip"));
  const stripEnd = strip.indexOf("//#endregion");
  assert.ok(stripEnd > 0, "ConfirmStrip 必须可定位");
  const body = strip.slice(0, stripEnd);
  const errAt = body.indexOf("dam-confirmErr");
  const actsAt = body.indexOf('"acts"');
  assert.ok(errAt > 0, "ConfirmStrip 里必须有错误行");
  assert.ok(errAt < actsAt, "错误行必须排在动作按钮之前（在面板内，不在面板外）");

  // 单条「移入回收站」的确认必须把这个错误传进去 —— 传了才会就地显示
  const trashBlock = source.slice(source.indexOf('confirmHere === "trash"'));
  const trashEnd = trashBlock.indexOf("return el(\"div\", {");
  assert.ok(trashEnd > 0, "确认面板块必须可定位");
  assert.match(trashBlock.slice(0, trashEnd), /error: confirmError/,
    "移入回收站的确认必须把 confirmError 交给 ConfirmStrip");
});

test("归档行显示创建时间那一列（createdAt 缺失时连分隔符一起省）", async () => {
  const source = await readFile(join(import.meta.dirname, "..", "client.js"), "utf8");
  assert.match(source, /item\.createdAt/, "归档行必须读 item.createdAt");
  assert.match(source, /创建于 /, "创建时间要有可读的 title 文案");
  // 条件渲染：createdAt 无效时不 push 那一段（含它前面的「·」）
  assert.match(source, /hasCreatedAt/, "必须按可用性条件渲染");
  // 兜底文案按契约改成「该会话没有记录目录」
  assert.equal(source.includes("（无目录记录）"), false, "旧的兜底文案必须换掉");
  assert.match(source, /（该会话没有记录目录）/);
});

// ---- 批量软删：一键「全部移入回收站」 ----

test("批量软删按钮接入确认词闸门，不能单击直接删除", async () => {
  const source = await readFile(join(import.meta.dirname, "..", "client.js"), "utf8");
  // 必须有独立的确认词常量（与清空回收站的「清空」区分开）
  assert.match(source, /TRASH_ALL_CONFIRM_WORD = "/, "必须声明批量操作的确认词");
  // 确认按钮的 disabled 必须依赖输入值等于确认词 —— 这是防止误触的唯一闸门
  assert.match(source, /trashAllWord\.trim\(\) !== TRASH_ALL_CONFIRM_WORD/, "未输对确认词时确认按钮必须禁用");
  // 面板里要能勾「先停止」，与单条语义一致；确认时要把「点开那一刻的范围」
  // 一起传下去，否则面板开着时改搜索框会让说的范围和删的范围不一致
  assert.match(source, /confirm\.kind === "trashAll"/, "必须有独立的确认面板分支");
  assert.match(source, /trashAllArchived\(confirm\.stopActivity === true, scopeQuery\)/,
    "确认按钮要把 stopActivity 与固定的范围一起传下去");
});

test("批量软删只发 confirm/query/stopActivity，不把前端列表当删除名单", async () => {
  const source = await readFile(join(import.meta.dirname, "..", "client.js"), "utf8");
  const block = source.slice(source.indexOf("const trashAllArchived"));
  const end = block.indexOf("// ---- tab 键盘导航");
  assert.ok(end > 0, "批量处理函数必须可定位");
  const body = block.slice(0, end);
  // 请求体必须带 confirm:true（后端缺它就 400）
  assert.match(body, /confirm: true/, "必须显式发 confirm:true");
  // 关键：不得发 sessionIds 数组。前端列表被 LIST_LIMIT 截过，照它删会漏删
  assert.equal(/sessionIds/.test(body), false, "不得把前端 id 列表发给后端当删除名单");
  // 范围必须来自调用方固定的 scopeQuery，而不是函数内实时读 query
  assert.match(body, /query: scopeQuery\.length > 0 \? scopeQuery : undefined/,
    "只发点开面板时固定的 query，目标集合由后端重算");
});

test("批量软删的部分完成必须如实播报（有跳过就不能说全部成功）", async () => {
  const source = await readFile(join(import.meta.dirname, "..", "client.js"), "utf8");
  const block = source.slice(source.indexOf("const trashAllArchived"));
  const body = block.slice(0, block.indexOf("// ---- tab 键盘导航"));
  // 三类残留都要单独识别并报出来
  assert.match(body, /reason === "session-active"/, "活动跳过要单独识别");
  assert.match(body, /reason === "no-log"/, "缺日志跳过要单独识别");
  // 有跳过或失败时走 confirmError（就地显示，不随 toast 消失），且不关面板
  assert.match(body, /setConfirmError\(/, "跳过或失败必须写进确认面板的就地错误行");
  // 成功分支以 problems.length === 0 判定、并在其内部收尾（setConfirm(null) + return）。
  // 问题分支在 return 之后，那里绝不能再关面板 —— 关了就地错误就渲染不出来。
  const successBranch = body.slice(body.indexOf("if (problems.length === 0)"));
  const afterSuccessReturn = successBranch.slice(successBranch.indexOf("return;"));
  assert.ok(afterSuccessReturn.length > 0, "成功分支必须以 return 收尾");
  assert.equal(/setConfirm\(null\)/.test(afterSuccessReturn), false,
    "有跳过或失败时不得关掉面板（关了面板就地错误就渲染不出来）");
  // 成功路径才播报「已把 N 个会话移入回收站」
  assert.match(body, /已把 " \+ trashed \+ " 个会话移入回收站/, "成功文案要带实际条数");
  // 释放字节数必须来自后端 value.bytes
  assert.match(body, /releasedText\(data\.bytes\)/, "释放字节数必须取后端回报值");
});

test("批量确认面板按筛选全量报数，不按被截断的可见条数少报", async () => {
  const source = await readFile(join(import.meta.dirname, "..", "client.js"), "utf8");
  const block = source.slice(source.indexOf('confirm.kind === "trashAll"'));
  assert.ok(block.length > 0, "确认面板必须可定位");
  // 目标条数必须取 archiveTotal（后端按 query 过滤后的全量）
  assert.match(block, /const targetCount = listSynced \? archiveTotal : 0/,
    "必须按筛选后的全量报数");
  assert.equal(/const targetCount = archiveItems\.length/.test(source), false,
    "不得按被 LIST_LIMIT 截断的可见条数报数");
  // 截断说明必须基于同一次响应里的 total 与可见条数
  assert.match(block, /archiveTotal > archiveItems\.length/, "有截断时必须显式说明");
});

test("列表还没跟上当前搜索时不许确认（说的范围必须等于删的范围）", async () => {
  const source = await readFile(join(import.meta.dirname, "..", "client.js"), "utf8");
  // 必须有「列表对应的查询词」这一状态，并在成功响应里才更新
  assert.match(source, /setArchiveQueryApplied\(query\)/, "成功响应后要记录列表对应的查询词");
  const block = source.slice(source.indexOf('confirm.kind === "trashAll"'));
  assert.match(block, /const listSynced = archiveQueryApplied === scopeQuery/,
    "必须校验列表是否已跟上点开面板时的范围");
  // 没跟上时，确认词输入框与确认按钮都要禁用（否则会按旧条数删新范围）。
  // 统一由 ConfirmStrip 渲染后，这两者分别由 word.disabled 与 actions[].disabled 表达。
  assert.match(block, /disabled: isBusy \|\| !listSynced,/, "范围未就绪时确认词输入框必须禁用");
  assert.match(block, /disabled: isBusy \|\| !listSynced \|\| trashAllWord\.trim\(\) !== TRASH_ALL_CONFIRM_WORD/,
    "范围未就绪时确认按钮必须禁用");
  // 面板点开后改搜索，要明确告诉用户重开，而不是让人干等
  assert.match(block, /搜索范围已经变了/, "范围漂移时必须给出可执行的提示");
  // 范围要在点开那一刻钉进 confirm 对象，之后改搜索不改变这次操作的目标
  assert.match(source, /setConfirm\(\{ kind: "trashAll", stopActivity: false, query: query \}\)/,
    "点开面板时必须固定当时的 query");
});

test("近似事件数必须显示成「≥N」，不得把下界当准确值报出去", async () => {
  const source = await readFile(join(import.meta.dirname, "..", "client.js"), "utf8");
  // 后端走 64KB 前缀解帧时 eventCountExact=false，前端必须读这个字段
  assert.match(source, /value\.eventCountExact !== false/, "必须读 eventCountExact 判断精度");
  // 两档文案都要在：精确「事件 N 条」、近似「事件 ≥N 条」
  assert.match(source, /"事件 " \+ countText\(eventCount, "—"\) \+ " 条"/, "精确档文案");
  assert.match(source, /"事件 ≥" \+ countText\(eventCount, "—"\) \+ " 条"/, "近似档必须带 ≥ 号");
  // 详情行不能再直接用「事件 N 条」的旧写法（绕过精度判断）
  assert.equal(/el\("span", null, "事件 " \+ countText/.test(source), false,
    "不得绕过 eventText 直接印事件数");
});
