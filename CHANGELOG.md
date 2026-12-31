# 更新日志

本文件记录面向用户的版本变更，格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循语义化版本。

## [0.3.11] - 2027-01-01

### 修复
- 修复回收站「永久删除 / 清空回收站」后会话重新出现在 DSH 侧栏「未分组」的问题：永久删除优先调用宿主 `workspaceRegistry.deleteSession` 清理 header 索引、归档/置顶集合与工作区槽位，成功或宿主已不认识该会话后再删除回收站负载；`removedSessionIds` 随响应返回，前端逐个调用客户端会话列表的 `handleSessionRemoved` 并刷新列表；还原会话后刷新两次同步真值。
- 永久删除/清空回收站前检查会话及其 `parentSession` 子会话是否仍被宿主加载：命中时返回 409 `session-live` 并保留回收站条目；宿主 `deleteSession` 拒绝时返回 409 `host-delete-failed` 并保留条目与负载；旧宿主没有 `deleteSession` 时回退到 `unarchiveSession` + `detachSession`。
- 宿主 `deleteSession` 已成功但删除回收站负载失败时，错误回执仍携带 `removedSessionIds`，前端失败分支同步移除旧摘要并刷新会话列表。
- 回收站条目按 `meta.json` 中的 `sessionId`（缺失或非法时回落 `trashedId`）调用宿主删除；宿主删除会连带清理仍存在的子会话/旁支日志，并在回执中返回全部 `removedSessionIds`。

### 变更
- `trash/purge`、`trash/empty` 响应增量新增 `removedSessionIds`，保留原有 `recordCleanup` / `recordCleanups` / `recordCleanupFailed` 字段；前端在面板挂载、移入回收站、批量移入与清理孤儿记录后刷新宿主会话列表。
- 新增 `makeLiveProbe` 与 `readTrashedEntry`：分别用于检查宿主内存中仍加载的会话树、读取回收站条目对应的会话 ID。

### 升级提示
- 需要 DeepSeek Harness `>=0.3.0-0 <0.4.0 || >=0.4.0-0 <0.5.0-0`；升级后无需执行额外操作。
- 仍被宿主加载（本次运行中打开或创建过）的会话在永久删除或清空回收站时会返回 409 `session-live` 并保留回收站条目，请关闭该会话或重启 DSH 后重试。

## [0.3.10] - 2027-01-01

### 变更
- 发布流程统一为与 `dsh-tray-bridge` 一致的规范：`docs/RELEASING.md` 明确版本准备、插件索引更新、校验、标签与发布包、推送与 GitHub Release 步骤。
- 仓库自检脚本调整为 `scripts/check.mjs`（`npm run check`），同时检查仓库内 JS/MJS 语法与 JSON 文件；`npm test` 先执行自检再运行测试。
- 测试文件统一使用 `.test.mjs` 后缀；发布元数据检查扩展为校验 README、README.en 的版本号与安装包文件名、CHANGELOG 当前版本条目与发布流程文档。
- 兼容声明 `engines.dsh` 统一为 `>=0.3.0-0 <0.4.0 || >=0.4.0-0 <0.5.0-0`。
- 插件索引条目（`dsh-tray-bridge` 仓库 `index.json`）更新至 v0.3.10，插件简介与 `package.json` 描述保持一致。

### 升级提示
- 需要 DeepSeek Harness `>=0.3.0-0 <0.4.0 || >=0.4.0-0 <0.5.0-0`；升级后无需执行额外操作。

## [0.3.9] - 2027-01-01

### 修复
- 还原路径归一化在 Windows 8.3 短路径（例如 CI runner 的 `RUNNER~1` 临时目录）与目录 junction 下误判为越界：`realish` 改为对最近的已存在祖先取 `realpath` 再拼回剩余段，保证同一棵树下的路径形态一致。
- `assertInsideTrash` 额外校验回收站根目录位于插件根目录内，拒绝回收站目录被替换成指向外部的 junction/符号链接。

### 升级提示
- 需要 DeepSeek Harness `>=0.3.0-0 <0.5.0-0`；升级后无需执行额外操作。

## [0.3.8] - 2027-01-01

### 新增
- 回收站搜索与详情预览：回收站页签支持按标题、目录、会话 ID 过滤，计数显示「匹配 M 条 · 共 N 条 · 占用 X」；点击回收站行（或按 Enter/Space）可展开首条用户消息与事件数。
- `detail` 接口新增互斥的 `{ trashedId }` 请求形态，只读插件回收站内的会话负载；缺失负载返回 `ok: true` 与软错误 `session log not found on disk`。
- 确认条键盘与焦点操作：Escape 取消（写操作进行中时吞掉事件但不取消），打开时自动聚焦确认词输入框或取消按钮，关闭后焦点回到触发元素；支持确认条内键盘操作。
- 归档页自动刷新：订阅宿主工作区快照，侧栏归档或取消归档后立即同步；另有 5 秒兜底轮询与窗口聚焦/可见性补刷。确认面板打开、写操作进行中或页面不可见时暂停，后台刷新静默进行不闪 loading。
- 归档工具栏显示「最近扫描」时间；行操作按钮提供带条目标题的无障碍名称；详情面板与页签补齐 `aria-controls` / `aria-labelledby` 关联。
- 新增 `scripts/check-syntax.mjs`，`npm run check` 自动检查 `lib/`、`client.js`、`scripts/` 与 `test/` 全部 JS/MJS 文件。

### 变更
- 兼容范围扩展为 DeepSeek Harness `>=0.3.0-0 <0.5.0-0`；适配 DSH 0.4.0 storage v3（工作区目录从 `tables.environments` 解析）与 `workspace/session-stop` 的 `{ sessionIds }` 负载；`package.json` 移除不存在的 `icon.svg` 引用。
- `hasLog` 严格表示日志文件 `session.v4.jsonl.zstd` 存在；列表条目新增 `hasDir` 表示会话目录存在。只有空目录没有日志文件的会话同样显示为「日志缺失」并进入孤儿清理目标，工作区中指向空目录的槽位按残留槽位清理。
- 归档列表隐藏已移入回收站且盘上无目录的归档记录（只在回收站页签显示一份），`stats.archived` 同步排除；回收站永久删除或清空后自动摘除对应归档记录与工作区槽位。清理孤儿记录只摘索引，不再永久删除回收站负载（回收站负载只在回收站页签内处理）。
- `trash/restore` 响应新增 `wasArchived` 与 `archiveError`：文件已回原位但恢复归档状态失败时返回成功响应并如实回报 `archiveError`，不再整体返回 500。
- `trash/empty` 的 `failed` 条目为 `{ trashedId, code, message }`；`list` 条目新增 `hasDir` 字段。以上均为增量变更。
- 归档视角的「日志缺失」行禁用「恢复」，只保留「清理记录」；回收站元数据损坏的条目禁用「还原」，只能永久删除。
- 单条操作失败（恢复、移入回收站、还原、永久删除、清空回收站）改为在确认条内就地显示原因，并保留确认条供修改或重试。

### 修复
- 软删使用不带 `recursive` 的原子 `mkdir` 抢占回收站目标目录，同一会话并发软删只有一方成功，另一方返回 `trash-exists`，失败只清理本次请求创建的目录，避免误删另一方的负载。
- 回收站还原加固路径边界：`meta.relPath` 为绝对路径、越出 `sessions/` 真实根目录或经根内目录链接穿透到根外时按 `forbidden-path` 拒绝；非法 `meta.sessionId` 按 `trash-corrupt` 拒绝。
- 跨盘（EXDEV）还原改为复制到目标同目录的唯一临时目录、校验字节数后 `rename` 原子发布，失败只清理本次临时目录，绝不删除已存在的目标；软删跨盘复制失败不残留半成品，删源失败保留回收站副本。扫描跳过 `<sessionId>.restoring-<uuid>` 临时目录。
- 跨盘软删源目录删除失败时保留回收站副本；清理临时目录失败时把清理错误附着到原始错误并写入宿主日志。
- 批量软删中活动探针或停止活动抛错时归入 `failed` 并继续处理其余条目，同时记录原始错误日志，不再打断整批或误报「未移动任何会话」。
- 服务端 `restore` 在确认 `workspaceRegistry` 可用后校验日志文件存在，盘上无日志的 ID 返回 409 `no-log`，不调用 `unarchiveSession`，提示改用清理孤儿记录。
- 公开错误信息脱敏：`no-state`、`bad-state`、`no-sessions`、`target-exists` 及详情读取软错误不再包含绝对路径或原始 fs 细节，原始错误通过 `cause` 保留给宿主日志；`trash/empty` 单条失败与带 `cleanupError` 的 4xx 错误也会写入 error 日志。
- 详情缓存修复：软错误不写入缓存，重试先清除缓存再强制请求；每次展开（含缓存命中）都作废旧的在途响应，收起或切换页签也会作废在途请求；事件数近似值如实显示为「≥N」。
- 搜索命中超过 200 条时显示全量命中数并提示截断；写操作进行中禁止切换页签并锁定搜索框与清除按钮。
- 回收站有旧数据时刷新失败显示「刷新失败（下面是上一次的结果）」错误条与重试按钮；批量清理孤儿面板显示当前列表可见的日志缺失条数（列表尚未加载时不显示数字）；窄宽度下元信息可换行、徽标可省略显示。
- 只读脚本修复：`diagnose-readonly.mjs` 快照包含目录项并把 `<DSH_HOME>/archive-manager/` 下的文件与空目录变更正确归属为插件写盘；`smoke-readonly.mjs` 容忍归档为空、缺少 `sessions/` 根目录或没有展示数据来源的情况，按严格 `hasLog`/`hasDir` 与盘上目录数校验，并独立解析原始 `workspace.json` 的路径来源。
- 修正 `lib/paths.js`、`lib/batch.js`、`lib/trash.js`、`lib/store.js`、`lib/api.js` 与 `client.js` 中的过时注释。

### 升级提示
- 需要 DeepSeek Harness `>=0.3.0-0 <0.5.0-0`（继续支持 0.3.x 与 0.4.x）；Node.js 要求不变。
- 回收站中的归档记录只在回收站页签显示；永久删除后归档记录与工作区槽位会自动摘除。已有「日志缺失」记录可继续用「清理孤儿记录」清理，无需额外操作。
- `restore` 对盘上无日志的 ID 返回 409 `no-log`：这类记录请使用「清理孤儿记录」处理。

## [0.3.7] - 2026-12-17

### 新增
- 新增英文 README、`SECURITY.md` 与 `CONTRIBUTING.md`，补充非 DeepSeek 官方插件声明。
- 仓库启用 Windows CI（Node.js 22 / 24）。

### 变更
- 兼容性声明改用 `engines.dsh: ">=0.3.0-0 <0.4.0"`，移除旧的 `dsh.compatibility` 标记；DSH 在安装与启动时按该范围校验。
- README 安装方式统一为插件索引安装与发布包安装（插件索引位于 `dsh-tray-bridge` 仓库的 `index.json`），本地开发链接移至「开发与测试」章节。
- `package.json` 发布清单纳入 `README.en.md` 与 `SECURITY.md`。

### 修复
- 回收站路径校验在 Windows 8.3 短路径与目录 junction 下误判为越界：不存在目标的路径归一化改为取最近已存在祖先的真实路径后再拼接，并校验回收站根目录必须位于插件目录内。

### 升级提示
- 需要 DeepSeek Harness `>=0.3.0-0 <0.4.0`；升级后无需执行额外操作。

## [0.3.6] - 2026-12-17

### 变更
- 重写 README、架构文档（`docs/DESIGN.md`）与更新日志，统一功能、界面与安全边界描述。
- 新增 `docs/RELEASING.md` 发布流程说明与 MIT LICENSE 文件。
- 补充版本、更新日志与文档引用的一致性检查。

### 修复
- 多帧 zstd 测试不再依赖 Node.js 单帧解压 API 的旧行为，改为只验证插件自身的多帧解压结果。

### 升级提示
- 无需执行额外操作。

## [0.3.5] - 2026-11-08

### 修复
- 软删（移入回收站、全部移入、清理记录）不再把会话移出归档集合，避免已删除的会话重新出现在工作区会话列表。归档记录继续留在归档列表中并显示为「日志缺失」，在回收站永久删除后再通过「清理孤儿记录」移除。
- 软删不再依赖 `workspaceRegistry`，缺少该服务的 profile 也可以移入回收站；恢复、回收站还原与清理孤儿记录仍然需要 `workspaceRegistry`。
- 「清理孤儿记录」同时清理工作区残留槽位（工作区记录的 `sessionIds` 中存在、磁盘上没有日志且不在归档集合中的会话 ID），并跳过负载仍在回收站中的条目。
- 工作区记录中不符合会话 ID 白名单的 ID 不再进入清理目标，只记录警告。

### 变更
- 批量软删回执移除 `aborted` 与 `remaining` 字段；单条失败或跳过时逐条返回原因。

### 升级提示
- 软删后归档列表会出现一条「日志缺失」记录，这是预期状态；在回收站永久删除后，使用「清理孤儿记录」移除该记录及对应的工作区槽位。

## [0.3.4] - 2026-11-08

### 新增
- 清理日志缺失的归档记录：归档列表中「日志缺失」的行显示「清理记录」，工具栏新增「清理孤儿记录」。
- 新增 `POST /api/dsh-archive-manager/orphans/remove` 接口：必须带 `confirm: true`；支持单条 `sessionId`、`sessionIds` 或 `all: true`；目标集合由服务端按当前盘面重算；返回 `removed`、`skipped`、`failed` 与 `archivedSessionIds`。

### 升级提示
- 无需执行额外操作。

## [0.3.3] - 2026-11-08

### 修复
- 搜索框只保留一个清除按钮：输入框类型改为 `text`，避免浏览器额外绘制原生清除按钮。

## [0.3.2] - 2026-11-07

### 变更
- 重构前端实现：八处确认共用 `ConfirmStrip` 组件，列表加载共用 `useEndpoint`，写操作互斥共用 `runExclusive`；行为不变。
- 后端合并展示字段读取接口并移除未使用的导出；前端测试共用 `test/client-loader.js`。

## [0.3.1] - 2026-11-07

### 变更
- projcache 展示字段增加进程内缓存（按文件大小、mtime、ctime 校验，不落盘），减少列表加载时的 JSON 解析开销。
- 批量软删复用 `collectArchived` 已建立的会话索引，避免逐条重扫会话目录。
- `detail` 接口只读取会话日志前 64 KB 解帧，取得首条用户消息后返回；前缀中没有首条消息时回落全量读取。响应新增 `eventCountExact` 字段，前端据此显示「事件 N 条」或「事件 ≥N 条」。
- 单会话查找改为逐层读取目录并在命中后 `stat`，不再建立全量索引；同一 home 的并发扫描共享一次结果，不做 TTL 缓存。
- 前端搜索防抖由 250 ms 调整为 150 ms。

### 升级提示
- 无需执行额外操作。

## [0.3.0] - 2026-10-27

### 新增
- 一键全部移入回收站：归档页工具栏的「全部移入回收站」按钮（有搜索词时为「移走筛选结果」），需要输入确认词「全部移入」，可勾选「先停止这些会话正在进行的活动」。
- 新增 `POST /api/dsh-archive-manager/trash/all` 接口：必须带 `confirm: true`；`query` 可选；目标集合由服务端按 `query` 重算；返回 `requested`、`trashed`、`bytes`、`skipped`、`failed`。
- 批量软删逐条复用单条软删路径：正在运行的会话记入 `skipped`（`session-active`），磁盘上没有日志的条目记入 `skipped`（`no-log`），单条失败不中断整批并记入 `failed`。

### 升级提示
- 无需执行额外操作。

## [0.2.0] - 2026-10-27

### 安全
- 回退到 `webServer` 前缀路由时增加鉴权：调用 `connection.requestRejection`，未通过返回 401 `unauthorized` 或 403 `forbidden`；鉴权先于 404 与 405 检查。
- 宿主缺少 `connection.requestRejection` 时只记录一次警告。

### 修复
- 软删前检查会话活动（`workspace/session-activity`）：有活动时返回 409 `session-active` 并附带活动明细，不移动文件；带 `stopActivity: true` 时先请求停止活动再移动文件。
- 恢复与回收站还原等需要写入归档集合的端点在移动文件前检查 `workspaceRegistry`，缺失时返回 500 `no-registry`，不产生半完成状态。
- 回收站改为先移动会话目录、成功后再写 `meta.json`；移动失败时清理刚建立的目标目录，跨盘复制失败时清理半成品。
- 回收站条目的 `corrupt` 语义扩展为「条目不可还原」，新增 `corruptReason`：`meta-unreadable` / `missing-payload` / `null`。
- 修复按目录搜索：`cwd` 取值链改为 `workspace.path` → `projcache workingDirectory` → `null`，响应新增 `cwdSource`。
- `createdAt` 取值链改为 `projcache identity.createdAt` → 日志文件 `birthtimeMs` → `null`；归档列表增加创建时间列。
- `stats.archived` 与 `list.total` 使用同一套会话 ID 过滤规则。
- 标题统一去除 `system-reminder` 前缀并截断到 120 字符。
- 409 `session-active` 在确认面板内就地显示；勾选「先停止…」后清除错误。
- 目录缺失提示文案改为「该会话没有记录目录」；移除未使用的 `decodeDirHint`。

## [0.1.0] - 2026-10-27

### 新增
- 归档列表、搜索、恢复与详情（首条用户消息与事件数）。
- 回收站：移入、列表、还原、永久删除、清空。
- 宿主半提供 9 个 POST 接口：`list`、`detail`、`restore`、`trash`、`trash/list`、`trash/restore`、`trash/purge`、`trash/empty`、`stats`。
- 浏览器半单文件界面：侧栏 `sidebar.panellist`「归档」入口与 `main` 主面板的「归档 / 回收站」两个页签。
- 多帧 zstd 解码（`lib/zstd.js`）与路径、会话 ID 守卫（`lib/paths.js`）。
- 只读冒烟脚本 `scripts/smoke-readonly.mjs` 与诊断脚本 `scripts/diagnose-readonly.mjs`。
