# 架构设计

dsh-archive-manager 是 DeepSeek Harness 的双半插件：

- **宿主半**（`lib/`，Node.js ESM）：读取 DSH 的会话存储与工作区状态，提供归档列表、详情、恢复、回收站与孤儿记录清理接口。
- **浏览器半**（`client.js`，单文件）：通过宿主模块加载器运行，注册侧栏入口与主面板，调用宿主半接口完成界面交互。

## 组件

| 文件 | 职责 |
| --- | --- |
| `lib/index.js` | 插件入口：解析 `DSH_HOME`，构造活体探针与路由，优先把路由挂到 `connection` 的 fetch 注册表，必要时回退到 `webServer` 前缀路由（`makeFallbackHandler`）。 |
| `lib/api.js` | 11 条 POST 路由的统一实现与错误响应映射。 |
| `lib/batch.js` | 批量软删编排：按查询重算目标集合，逐条复用单条软删，分类记录跳过与失败。 |
| `lib/activity.js` | 会话活动探针：通过 `workspace/session-activity` 查询活动，通过 `workspace/session-stop` 请求停止。 |
| `lib/scan.js` | 扫描 `sessions/` 目录，构建归档条目，读取单会话详情与统计；对并发扫描去重。 |
| `lib/store.js` | 只读 `workspace.json` 与 projcache 展示字段（标题、工作目录、创建时间），带进程内缓存。 |
| `lib/trash.js` | 回收站：移入、列出、还原、永久删除、清空。 |
| `lib/zstd.js` | 多帧 zstd 解帧、JSONL 解析、首条用户消息提取。 |
| `lib/paths.js` | `DSH_HOME` 子路径定义、`sessionId` 白名单、路径边界判断、`PluginError`。 |
| `client.js` | 浏览器半：两个插槽注册、归档/回收站页签、确认组件 `ConfirmStrip`、列表加载 hook `useEndpoint`、写操作互斥 `runExclusive`。 |
| `scripts/smoke-readonly.mjs` | 对 `DSH_HOME` 执行只读接口调用，并校验插件目录零变更。 |
| `scripts/diagnose-readonly.mjs` | 对比只读调用前后 `sessions/` 与 `storages/` 的文件变化并归类。 |

## 数据来源

插件读取三类数据，任一可选来源缺失时按降级规则回落：

1. `<DSH_HOME>/storages/workspace.json`
   - `global.archivedSessionIds`：归档集合。
   - `global.pinnedSessionIds`：置顶集合。
   - `global.defaultWorkspaceId`：默认工作区 ID。
   - `tables.workspaces`：以工作区 ID 为键的对象（不是数组），每项包含 `path`、`title`、`sessionIds`。
2. `<DSH_HOME>/storages/session_projcache/sessions/<sessionId>.json`
   - 标题：`record.rows.title.val`，次选 `record.rows.titleInput.val.first.text`；去除开头的 `<system-reminder>…</system-reminder>` 块并截断到 120 字符。
   - 工作目录：`record.rows.workingDirectory.val`。
   - 创建时间：`record.identity.createdAt`。
3. `<DSH_HOME>/sessions/<项目目录键>/<sessionId>/session.v4.jsonl.zstd`
   - 项目目录键由宿主自行编码，插件只按目录键读取，不解析也不还原。
   - 日志是多个独立 zstd 帧拼接的 JSONL，第一行是 `type: "session"` 的 header，其余为事件。

`workspace.json` 与 projcache 只读；归档状态与工作区槽位的修改一律通过宿主 `workspaceRegistry` 完成，避免绕过宿主的串行化与崩溃恢复逻辑。

## 数据流与关键流程

### 归档列表（`list`）

1. 读取 `workspace.json`，建立 `sessionId → workspace` 反向索引。
2. 扫描 `sessions/` 构建会话索引；并发扫描按 `home` 共享同一个 Promise，完成后立即删除表项，不设 TTL 缓存。
3. 用 `filterArchivedIds` 过滤归档集合中的非法 ID，并发读取每条会话的 projcache 展示字段。
4. 计算字段：
   - `cwd`：`workspace.path` → `projcache.rows.workingDirectory.val` → `null`，`cwdSource` 记录来源。
   - `createdAt`：`projcache.identity.createdAt` → 日志文件 `birthtimeMs` → `null`；不解压日志。
   - `updatedAt`：日志文件 `mtimeMs`。
   - `title`：projcache 标题，缺失时以 `sessionId` 占位并置 `hasTitle: false`。
   - `bytes`、`hasLog`：来自会话索引；日志目录存在但无日志文件时 `hasLog: true`、`bytes: 0`。
5. `query` 非空时对 `sessionId`、`title`、`cwd`、`workspaceTitle` 做小写子串匹配。
6. 按 `updatedAt` 倒序排列，返回 `items`（默认最多 200 条，`limit` 上限 500）、`total` 与 `scannedAt`。

### 会话详情（`detail`）

1. 用逐层 `readdir` 定位会话目录并 `stat` 日志文件，不建立全量索引。
2. 文件大小不超过 64 KB 时直接全量读取；否则读取前 64 KB 解帧调用 `readJsonlZstdPrefix`。
3. 前缀中取到首条用户消息时返回 `eventCountExact: false`，`eventCount` 只是前缀中的事件数；前缀中取不到首条消息时回落全量读取并返回 `eventCountExact: true`。
4. `firstUserText` 只采用 `source.kind === "user"`（或缺少 `source`）的用户消息，跳过注入消息与带 `<system-reminder>` 前缀的内容，默认截断到 400 字符。
5. 读盘或解码失败时仍返回 `ok: true`，错误信息放在 `value.error` 中，界面会显示具体原因。

### 软删（`trash`）

1. 校验 `sessionId` 白名单。
2. 只读 `workspace.json` 取得 `wasArchived` 与所属工作区路径。
3. 活动检查：
   - 探针不可用时记录警告后继续。
   - 带 `stopActivity: true` 时调用 `activity.stop(sessionId)` 后继续。
   - 否则调用 `activity.probe(sessionId)`；有活动时返回 409 `session-active`，错误对象附带 `activity` 明细，不移动任何文件。
4. `moveToTrash`：
   - 定位会话目录，不存在时抛出 `not-found`。
   - 回收站中已存在同名目录时抛出 `trash-exists`，不覆盖。
   - 先计算字节数、原始相对路径与标题；创建目标目录后 `rename` 会话目录到 `trash/<sessionId>/session`。
   - `rename` 返回 `EXDEV` 时回退为复制、校验字节数、删除源目录；复制失败时清理半成品。
   - 移动成功后原子写入 `meta.json`（先写 `.tmp` 再 `rename`）。
5. **不写归档集合与工作区记录**。归档会话继续留在归档集合中（归档列表显示为「日志缺失」），避免 `unarchiveSession` 把已删除会话放回工作区列表；未归档会话（仅 API 可达）记录警告，其工作区槽位由宿主重启后自行过滤。

### 批量软删（`trash/all`）

1. 必须带 `confirm: true`，否则返回 400 `confirm-required`。
2. 用 `collectArchived(home, { query })` 在服务端重算目标集合，不接受前端传来的 ID 列表；`query` 与 `list` 使用同一套过滤与排序规则。
3. 逐条处理：
   - `hasLog === false` 记入 `skipped[{ reason: "no-log" }]`。
   - 活动检查同单条：`stopActivity: true` 时直接停止；否则有活动记入 `skipped[{ reason: "session-active", activity }]`。
   - 复用 `collectArchived` 的会话索引调用 `moveToTrash`；单条失败记入 `failed` 并继续处理其余条目。
4. 返回 `requested`、`trashed`、`bytes`、`skipped`、`failed`；内部使用的 `trashedIds` 不返回给客户端。

### 恢复与回收站还原

- `restore`：要求 `workspaceRegistry` 可用，调用 `unarchiveSession(sessionId)`，返回 `sessionId` 与最新 `archivedSessionIds`。
- `trash/restore`：要求 `workspaceRegistry` 可用（在移动文件之前检查）。读取 `meta.json` 校验 `relPath` 与 `session/` 负载，目标位置已存在时返回 409 `target-exists`；`rename` 回原位后删除回收站条目；若 `wasArchived` 为 `true`，调用 `archiveSession` 恢复归档状态。

### 永久删除与清空

- `trash/purge`：校验条目路径位于回收站内且不是回收站根，统计字节数后 `fs.rm` 删除回收站条目。
- `trash/empty`：必须带 `confirm: true`；逐条调用 `purgeTrashed`，单条失败不中断，返回 `deleted`、`bytes`、`failed`。

### 清理孤儿记录（`orphans/remove`）

1. 必须带 `confirm: true`，且 `workspaceRegistry` 可用。
2. 用 `collectArchived` 计算两类目标：
   - **归档孤儿**：归档集合中 `hasLog === false` 的条目。
   - **工作区残留槽位**：工作区 `sessionIds` 中磁盘上没有日志目录的 ID。其中不在归档集合里的部分即历史软删残留的槽位。
3. 请求参数：`all: true` 时目标为两类集合的并集；否则使用 `sessionId` 或 `sessionIds` 数组，并逐个做白名单校验。
4. 逐条处理：
   - 既不是归档孤儿也不在工作区槽位表中时记入 `skipped[{ reason: "not-orphan" }]`。
   - 回收站中已存在同名目录时记入 `skipped[{ reason: "in-trash" }]`（还原路径依赖归档状态与工作区槽位）。
   - 归档孤儿调用 `unarchiveSession`；存在工作区槽位时调用 `registry.get(workspaceId).detachSession(sessionId)`。
   - 任一步失败记入 `failed` 并继续处理其余条目。
5. 返回 `removed`、`skipped`、`failed` 与最新 `archivedSessionIds`。
6. 不移动文件、不写入回收站、不删除 projcache。

### 统计（`stats`）

返回 `archived`（经 `filterArchivedIds` 过滤后的归档数，与 `list.total` 同源）、`trashed`、`trashBytes`、`totalSessions`（会话索引大小）、`workspaces`（工作区数量）。

## 接口契约

- 前缀：`/api/dsh-archive-manager/`
- 方法：全部为 `POST`，请求体为 JSON 对象。
- 成功响应：`{ "ok": true, "value": ... }`；失败响应：`{ "ok": false, "error": { "code": "...", "message": "..." } }`。
- 所有响应带 `cache-control: no-store`。

| 路径 | 请求体 | 成功响应 `value` |
| --- | --- | --- |
| `list` | `{ query?: string, limit?: number }` | `{ items: ArchivedItem[], total: number, scannedAt: number }` |
| `detail` | `{ sessionId: string }` | `{ firstUserMessage: string \| null, eventCount: number \| null, eventCountExact: boolean, header: object \| null, error?: string }` |
| `restore` | `{ sessionId: string }` | `{ sessionId: string, archivedSessionIds: string[] }` |
| `orphans/remove` | `{ confirm: true, sessionId?: string, sessionIds?: string[], all?: boolean }` | `{ removed: string[], skipped: Array<{ sessionId: string, reason: "not-orphan" \| "in-trash" }>, failed: Array<{ sessionId: string, code: string, message: string }>, archivedSessionIds: string[] }` |
| `trash` | `{ sessionId: string, stopActivity?: boolean }` | `{ trashedId: string, bytes: number, wasArchived: boolean }` |
| `trash/list` | `{}` | `{ entries: TrashEntry[], totalBytes: number }` |
| `trash/all` | `{ confirm: true, query?: string, stopActivity?: boolean }` | `{ requested: number, trashed: number, bytes: number, skipped: Array<{ sessionId: string, reason: "session-active" \| "no-log", activity?: unknown[] }>, failed: Array<{ sessionId: string, code: string, message: string }> }` |
| `trash/restore` | `{ trashedId: string }` | `{ sessionId: string, archivedSessionIds: string[] }` |
| `trash/purge` | `{ trashedId: string }` | `{ deleted: true, bytes: number }` |
| `trash/empty` | `{ confirm: true }` | `{ deleted: number, bytes: number, failed: Array<{ trashedId: string, message: string }> }` |
| `stats` | `{}` | `{ archived: number, trashed: number, trashBytes: number, totalSessions: number, workspaces: number }` |

```ts
interface ArchivedItem {
  sessionId: string
  title: string                    // 无缓存标题时为 sessionId 占位
  hasTitle: boolean
  cwd: string | null
  cwdSource: "workspace" | "projcache" | null
  workspaceId: string | null
  workspaceTitle: string | null
  createdAt: number | null         // 毫秒
  updatedAt: number | null         // 毫秒
  bytes: number
  pinned: boolean
  hasLog: boolean
}

interface TrashEntry {
  trashedId: string                // 回收站内条目名，默认等于原 sessionId
  sessionId: string
  title: string
  hasTitle: boolean
  cwd: string | null
  bytes: number
  deletedAt: number
  wasArchived: boolean
  corrupt: boolean                 // 条目不可还原
  corruptReason: "meta-unreadable" | "missing-payload" | null
}
```

### 错误码与 HTTP 状态码

| 错误码 | HTTP 状态码 | 说明 |
| --- | --- | --- |
| `bad-request` | 400 | 请求体不是合法 JSON 对象、`sessionId` 不合法或缺少必要参数。 |
| `confirm-required` | 400 | `trash/all`、`trash/empty`、`orphans/remove` 缺少布尔值 `confirm: true`。 |
| `forbidden-path` | 403 | 目标路径不在允许的目录范围内。 |
| `not-found` | 404 | 会话日志目录或回收站条目不存在。 |
| `trash-exists` | 409 | 回收站中已存在同名条目。 |
| `target-exists` | 409 | 还原目标位置已存在目录。 |
| `session-active` | 409 | 会话有正在进行的活动，错误对象附带 `activity` 数组。 |
| `no-registry`、`no-sessions`、`no-state`、`bad-state`、`trash-corrupt`、`no-workspace`、`copy-mismatch`、`internal` | 500 | 服务端状态或宿主能力缺失；错误消息不回传内部绝对路径，真实原因写入宿主日志。 |

错误响应只转发 `EXTRA_ERROR_FIELDS` 白名单中的附加字段（当前为 `activity`），普通异常仅返回 `internal error (details in the host log)`。

## 挂载与鉴权

- **优先路径**：`ctx.inject(["connection"])` 中调用 `connection.fetch.register(route)` 注册每条精确 fetch 路由。该路径经过宿主的 browser peer 鉴权（Host/Origin fence、已认证 peer、`principal.kind === "owner"`）。
- **回退路径**：没有 `connection` 或它没有 fetch 注册表时，向 `webServer.register({ kind: "prefix", path: "/api/dsh-archive-manager" })` 注册前缀路由。
  - 前缀不带尾斜杠，匹配 `pathname === prefix` 或以 `prefix + "/"` 开头。
  - 处理器顺序：先调用 `connection.requestRejection(req)` 鉴权（401 `unauthorized` 或 403 `forbidden`），再查路由（404 `not-found`），再校验方法（405 `method-not-allowed`），最后读取请求体并转交同一套路由处理器。
  - 必须自行鉴权的原因：宿主的 `/api` 前缀路由虽做鉴权，但 `webServer.match()` 按最长前缀分发，本插件的前缀 `/api/dsh-archive-manager` 比 `/api` 更长，请求不会到达宿主处理器。
  - `connection` 与 `requestRejection` 均在每次请求时读取，避免服务晚就绪时形成永久无鉴权；宿主没有 `requestRejection` 时只记录一次警告。
- 依赖全部通过 `ctx.inject` 按需获取，`inject` 导出为空数组，缺少某个服务的 profile 不会因此跳过整个插件。

## 回收站布局

```
<DSH_HOME>/archive-manager/trash/<sessionId>/
├─ meta.json
└─ session/          ← 原会话目录整体移入
```

`meta.json` 字段：`sessionId`、`title`、`cwd`、`deletedAt`、`wasArchived`、`relPath`（相对 `<DSH_HOME>/sessions` 的原始路径）、`bytes`、`copyFallback`。

## 路径与安全边界

- 插件唯一可写目录为 `<DSH_HOME>/archive-manager/`；`sessions/` 下的原始日志只通过目录 `rename` 移入回收站，不直接删除。
- `sessionId` 白名单：`^[A-Za-z0-9_-]{1,128}$`。`assertSessionId` 用于请求入参，`isSafeSessionId` 用于过滤外部文件中的 ID。
- `isInside(parent, child)` 使用 `path.resolve` 后比较并补路径分隔符，避免 `C:\a\b2` 被误判为位于 `C:\a\b` 内。
- `realish` 对存在的路径取 `realpath`，不存在时回落到 `resolve` 后的路径，用于统一比较。
- `assertInsideTrash(home, candidate)` 是永久删除的最后一道检查：目标 `realpath` 后必须位于回收站根目录内，且不能等于回收站根目录本身。
- 永久删除、清空、还原、还原目标检查、回收站同名检查均以 `assertInsideTrash` 或 `sessionId` 白名单为前提。
- 活动探针在 provider 抛错时不吞异常（判断不了是否有活动就不移动文件，由路由层转为 5xx）；停止活动失败只逐条警告后继续，避免个别 provider 故障永久阻塞删除。
- 与归档集合相关的写入：
  - `restore`、`trash/restore`、`orphans/remove` 在动手前检查 `workspaceRegistry` 是否具备 `archiveSession` / `unarchiveSession`；缺失时返回 500 `no-registry`。
  - 软删（`trash`、`trash/all`）不写入 `workspaceRegistry`，registry 缺席时也可工作。
- 降级路径下无活动探针时，软删记录警告后继续（已知限制，不静默忽略）。

## 前端结构（`client.js`）

- 单文件、无构建步骤，通过宿主模块加载器运行，只 `require("react")`，不引入其他 `@deepseek-ai/*` 模块；`inject = ["slots"]`。
- 注册两个插槽：
  - `sidebar.panellist`：`id: "dsh-archive-manager"`、`order: 30`、`label: "归档"`，图标为内联 SVG（遵循 `currentColor` 与 `size` 属性）。
  - `main`：`key: "dsh-archive-manager"`，渲染 `ArchiveManagerPage`。
- API 请求统一走 `callApi`：相对路径 `api/dsh-archive-manager/...`（不带前导斜杠），`credentials: "same-origin"`，统一解析 `{ ok, value | error }`，保留错误码与 `activity` 明细。
- `ConfirmStrip`：八处确认共用（恢复、移入回收站、永久删除、回收站还原、全部移入、清空回收站、清理单条记录、批量清理）。`panel` 控制行内条或独立面板，`tone: "danger"` 控制危险配色，`checkbox`、`word`、`error`、`actions` 按需渲染；错误行就地显示在确认区域内。
- `useEndpoint`：归档列表、回收站列表与统计共用。递增序号丢弃过期响应，卸载后不更新状态，失败时保留上一次的 `value`，仅成功响应触发 `onSuccess`。
- `runExclusive`：七个写操作共用，同一时间只允许一个写操作在途，结束后在仍挂载时解锁。
- 页面状态：
  - 归档查询有 150 ms 防抖；`archiveQueryApplied` 记录当前列表对应的查询词，用于批量移入面板的就绪校验。
  - 批量移入在打开面板时固定 `query`；列表尚未跟上当前查询时禁用确认词输入框与确认按钮。
  - 详情按 `sessionId` 缓存在内存中；展开行时按需请求 `detail`。
  - 统计失败不阻塞页面，顶部显示「统计不可用」。
  - 所有成功操作以 toast 显示结果并刷新列表；破坏性操作不采用乐观更新。
- 导出：`apply`、`inject`；`__pure`（`formatBytes`、`formatRelative`、`formatDateTime`、`shortId`、`titleOf`、`countText`、`releasedText`、`activityText`、`describeError`）；`__internals`（`ConfirmStrip`、`ArchiveManagerPage`）。后两者供测试使用，宿主只读取 `apply` 与 `inject`。

## 缓存与性能约束

- `lib/store.js` 的展示字段缓存以 projcache 绝对路径为键，保存 `size`、`mtimeMs`、`ctimeMs` 与解析结果；三个 stat 字段任一变化即失效；上限 2000 条，按插入顺序淘汰；只存在于进程内，不落盘。`clearDisplayCache()` 供测试与排查使用。
- `lib/scan.js` 的会话扫描对同一 `home` 的并发调用共享同一个 Promise，完成后立即删除表项；不提供带 TTL 的缓存，保证 `list` / `stats` 反映当前磁盘状态。
- `detail` 的前缀读取大小为 64 KB；前缀读不到首条用户消息时回落全量读取。

## 已知边界

- 恢复、回收站还原、清理孤儿记录依赖宿主 `workspaceRegistry`；纯 headless 环境缺少该服务时只能得到 500 `no-registry`。
- `detail` 走前缀读取时 `eventCount` 是下界，必须结合 `eventCountExact: false` 展示为「事件 ≥N 条」。
- 标题只从 projcache 读取，缺失时以 `sessionId` 占位并标记 `hasTitle: false`；首条用户消息只在 `detail` 中按需解析。
- `createdAt` 缺少 projcache 字段时取文件 `birthtimeMs`；文件系统不记录创建时间时为空。
- 活体检查依赖宿主的 events 能力与 `workspace/session-activity` provider；探针不可用时软删记录警告后继续。
- 未归档会话（仅 API 可达）被软删后，其工作区槽位保留到宿主重启后由宿主过滤。
- 清理孤儿记录遇到负载仍在回收站中的条目会跳过，需先还原或永久删除。
- 列表默认最多返回 200 条，接口 `limit` 上限 500；批量移入与清理孤儿记录的目标集合由服务端全量重算。
- 不管理附件；永久删除只释放回收站条目内的会话日志目录，不删除 projcache 或附件。
- 回收站不会自动过期。
