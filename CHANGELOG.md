# 更新日志

本文件记录面向用户的版本变更，格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循语义化版本。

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
