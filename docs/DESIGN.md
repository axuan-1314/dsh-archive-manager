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
| `lib/paths.js` | `DSH_HOME` 子路径定义、`sessionId` 白名单、路径边界判断、`PluginError` 与公开错误映射 `toPublicError`。 |
| `client.js` | 浏览器半：两个插槽注册、归档/回收站页签（搜索、展开详情）、确认组件 `ConfirmStrip`（Escape/自动聚焦/关闭回焦）、列表加载 hook `useEndpoint`、写操作互斥 `runExclusive`、详情缓存 controller `createDetailController`、自动刷新。 |
| `scripts/smoke-readonly.mjs` | 对 `DSH_HOME` 执行只读接口调用，并校验插件目录零变更；数据源缺失的断言按 SKIP 处理。 |
| `scripts/diagnose-readonly.mjs` | 对比只读调用前后 `sessions/`、`storages/` 与 `archive-manager/` 的文件与目录变化并归类到宿主活动或插件写盘。 |

## 数据来源

插件读取三类数据，任一可选来源缺失时按降级规则回落：

1. `<DSH_HOME>/storages/workspace.json`
   - `global.archivedSessionIds`：归档集合。
   - `global.pinnedSessionIds`：置顶集合。
   - `global.defaultWorkspaceId`：默认工作区 ID。
   - `tables.workspaces`：以工作区 ID 为键的对象（不是数组），每项包含 `title`、`sessionIds`；工作区目录取 `path`（storage v2），缺失时按 `defaultEnvironmentId` 从 `tables.environments[<id>].resources` 中取首个 `kind: "dir"` 的非空 `path`（DSH 0.4.0 storage v3）。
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
   - `bytes`、`hasLog`、`hasDir`：来自会话索引；`hasLog` 严格表示日志文件 `session.v4.jsonl.zstd` 存在，`hasDir` 表示会话目录存在；目录存在但无日志文件时 `hasLog: false`、`hasDir: true`、`bytes: 0`、`updatedAt: null`。扫描时跳过 `<sessionId>.restoring-<uuid>` 还原临时目录。
5. `query` 非空时对 `sessionId`、`title`、`cwd`、`workspaceTitle` 做小写子串匹配。
6. 归档集合里「盘上无目录 + 回收站有同名负载」的记录被过滤（只在回收站页签显示）；`stats.archived` 使用同一可见性口径。
7. 按 `updatedAt` 倒序排列，返回 `items`（默认最多 200 条，`limit` 上限 500）、`total` 与 `scannedAt`。

### 会话详情（`detail`）

请求体支持互斥的 `{ sessionId }`（归档/盘上会话）或 `{ trashedId }`（回收站条目）；显式 `null` 视为未提供，同时给出非 null 的两个字段返回 400。

1. `{ sessionId }`：用逐层 `readdir` 定位会话目录并 `stat` 日志文件，不建立全量索引；`hasLog !== true` 时直接返回软错误 `session log not found on disk`。
2. `{ trashedId }`：经 `assertInsideTrash` 与 `realpath` 校验后只读 `<DSH_HOME>/archive-manager/trash/<trashedId>/session/session.v4.jsonl.zstd`，不触碰 `sessions/`；条目、负载或日志缺失时返回同样的软错误，越界链接按 403 `forbidden-path` 拒绝。
3. 文件大小不超过 64 KB 时直接全量读取；否则读取前 64 KB 解帧调用 `readJsonlZstdPrefix`。
4. 前缀中取到首条用户消息时返回 `eventCountExact: false`，`eventCount` 只是前缀中的事件数；前缀中取不到首条消息时回落全量读取并返回 `eventCountExact: true`。
5. `firstUserText` 只采用 `source.kind === "user"`（或缺少 `source`）的用户消息，跳过注入消息与带 `<system-reminder>` 前缀的内容，默认截断到 400 字符。
6. 读盘或解码失败时仍返回 `ok: true`，错误信息放在 `value.error` 中（公开文案不含绝对路径与原始 fs 细节），界面会显示原因并提供「重试」。

### 软删（`trash`）

1. 校验 `sessionId` 白名单。
2. 只读 `workspace.json` 取得 `wasArchived` 与所属工作区路径。
3. 活动检查：
   - 探针不可用时记录警告后继续。
   - 带 `stopActivity: true` 时调用 `activity.stop(sessionId)` 后继续。
   - 否则调用 `activity.probe(sessionId)`；有活动时返回 409 `session-active`，错误对象附带 `activity` 明细，不移动任何文件。
4. `moveToTrash`：
   - 定位会话目录，不存在时抛出 `not-found`；只有空目录（`hasLog: false`）时仍可整体搬走（bytes 0）。
   - 先计算字节数、原始相对路径与标题，然后用不带 `recursive` 的 `mkdir(target)` 原子抢占 `trash/<sessionId>`；已存在时抛 `trash-exists`，不覆盖；同一会话并发软删只有一方成功。
   - `rename` 会话目录到 `trash/<sessionId>/session`；非 EXDEV 失败只清理本次请求创建的 target 目录。
   - `rename` 返回 `EXDEV` 时回退为复制、校验字节数、删除源目录；复制/校验失败只清理本次 target；删源失败时保留回收站副本，避免丢失唯一完整副本；清理本次临时路径失败时把 `cleanupError` 挂到原错并写入日志。
   - 移动成功后原子写入 `meta.json`（先写 `.tmp` 再 `rename`）。
5. **不写归档集合与工作区记录**。归档记录继续留在归档集合中但归档列表隐藏（只在回收站页签显示）；未归档会话（仅 API 可达）记录警告，其工作区槽位由宿主重启后自行过滤。

### 批量软删（`trash/all`）

1. 必须带 `confirm: true`，否则返回 400 `confirm-required`。
2. 用 `collectArchived(home, { query })` 在服务端重算目标集合，不接受前端传来的 ID 列表；`query` 与 `list` 使用同一套过滤与排序规则。
3. 逐条处理：
   - `hasLog === false` 记入 `skipped[{ reason: "no-log" }]`。
   - 活动检查同单条：`stopActivity: true` 时直接停止；否则有活动记入 `skipped[{ reason: "session-active", activity }]`。
   - 复用 `collectArchived` 的会话索引调用 `moveToTrash`；活动探针/停止抛错或单条移动失败都记入 `failed`（经公开错误映射）并继续处理其余条目，原始错误同时写入宿主 error 日志。
4. 返回 `requested`、`trashed`、`bytes`、`skipped`、`failed`；内部使用的 `trashedIds` 不返回给客户端。

### 恢复与回收站还原

- `restore`：先要求 `workspaceRegistry` 可用（缺失时 500 `no-registry`），再检查会话日志文件存在；盘上无日志（含只有空目录）时返回 409 `no-log`，不调用 `unarchiveSession`；正常时调用 `unarchiveSession(sessionId)`，返回 `sessionId` 与最新 `archivedSessionIds`。
- `trash/restore`：要求 `workspaceRegistry` 可用（在移动文件之前检查）。读取 `meta.json` 并校验：`relPath` 不得为绝对路径、不得越出 `sessions/` 真实根目录，且父目录及其祖先经 `realish` 后仍在根内（拒绝根内 junction/symlink 穿透）；非法 `meta.sessionId` 按 `trash-corrupt`；目标位置已存在返回 409 `target-exists`。跨盘（EXDEV）回退为复制到目标同目录的唯一 staging 临时目录、字节数校验后 `rename` 原子发布，失败只清本次 staging，不删除已存在目标。发布成功后删除回收站条目；若 `wasArchived` 为 `true`，调用 `archiveSession` 恢复归档状态：该调用失败不返回 500，而是返回 `ok: true` 与 `{ sessionId, archivedSessionIds, wasArchived: true, archiveError: { code, message } }` 部分成功回执。

### 永久删除与清空

- `trash/purge`：先校验条目路径位于回收站内且不是回收站根，并从 `meta.json` 读取 `sessionId`（缺失或非法时回落 `trashedId`）；再检查该会话及 `parentSession` 子孙是否仍被宿主加载（live 时返回 409 `session-live`，不删任何东西）。冷会话优先调用宿主 `workspaceRegistry.deleteSession(sessionId)`：宿主负责停止/加锁、删除剩余历史（含子会话/旁支）、移除 header 索引、归档/置顶集合与工作区槽位；宿主返回 `WorkspaceUnknownSessionError` 时继续走回退清理，其它拒绝错误返回 409 `host-delete-failed` 并保留回收站条目。宿主调用成功（或旧宿主没有该方法 / 返回 unknown）后才统计字节数并 `fs.rm` 删除回收站条目。成功响应保留 `recordCleanup: { archiveRemoved, slotsDetached, error }` 兼容字段（宿主路径按删除前记录的归档/槽位引用填值），并增量返回 `removedSessionIds`（宿主路径为返回的 root + 子孙；回退路径为 `[sessionId]`）。若宿主删除已成功但 `fs.rm` 回收站负载失败，条目仍保留，错误响应 `error.removedSessionIds` 会携带已被宿主删除的 ID，前端据此移除旧摘要并刷新会话列表。旧宿主没有 `deleteSession` 时回退到删除负载后 `unarchiveSession` + `detachSession`；registry 缺失时仍删文件并在 `recordCleanup.error` 回报 `no-registry`。
- `trash/empty`：必须带 `confirm: true`；逐条先执行 live 检查与宿主删除（失败条目保留在回收站并归入 `failed`，不删负载），成功后 `purgeTrashed`；单条失败不中断；原始异常写入宿主 error 日志，失败条目经 `toPublicError` 返回 `{ trashedId, code, message }`；同步回报 `recordCleanups[]`、`recordCleanupFailed[]` 与累积去重的 `removedSessionIds[]`。

### 清理孤儿记录（`orphans/remove`）

1. 必须带 `confirm: true`，且 `workspaceRegistry` 可用。
2. 用 `collectArchived` 计算两类目标：
   - **归档孤儿**：归档集合中 `hasLog === false` 的条目（含只有空目录没有日志文件的会话）。
   - **工作区残留槽位**：工作区 `sessionIds` 中磁盘上没有日志文件（`files.get(id)?.hasLog !== true`）的 ID。其中不在归档集合里的部分即历史软删残留的槽位。
3. 请求参数：`all: true` 时目标为两类集合的并集；否则使用 `sessionId` 或 `sessionIds` 数组，并逐个做白名单校验。
4. 逐条处理：
   - 既不是归档孤儿也不在工作区槽位表中时记入 `skipped[{ reason: "not-orphan" }]`。
   - 回收站中已存在同名目录时记入 `skipped[{ reason: "in-trash" }]`（还原路径依赖归档状态与工作区槽位）。
   - 归档孤儿调用 `unarchiveSession`；存在工作区槽位时调用 `registry.get(workspaceId).detachSession(sessionId)`。
   - 任一步失败记入 `failed` 并继续处理其余条目。
5. 返回 `removed`、`skipped`、`failed` 与最新 `archivedSessionIds`。
6. 不移动文件、不写入回收站、不删除 projcache。

### 统计（`stats`）

返回 `archived`（经 `filterArchivedIds` 过滤并按与 `list.total` 相同的可见性口径排除回收站隐藏记录后的归档数）、`trashed`、`trashBytes`、`totalSessions`（会话目录数，按目录计且不含还原 staging 目录）、`workspaces`（工作区数量）。

## 接口契约

- 前缀：`/api/dsh-archive-manager/`
- 方法：全部为 `POST`，请求体为 JSON 对象。
- 成功响应：`{ "ok": true, "value": ... }`；失败响应：`{ "ok": false, "error": { "code": "...", "message": "..." } }`。
- 所有响应带 `cache-control: no-store`。

| 路径 | 请求体 | 成功响应 `value` |
| --- | --- | --- |
| `list` | `{ query?: string, limit?: number }` | `{ items: ArchivedItem[], total: number, scannedAt: number }` |
| `detail` | `{ sessionId?: string, trashedId?: string }`（互斥；显式 `null` 视为未提供） | `{ firstUserMessage: string \| null, eventCount: number \| null, eventCountExact: boolean, header: object \| null, error?: string }` |
| `restore` | `{ sessionId: string }` | `{ sessionId: string, archivedSessionIds: string[] }`；盘上无日志返回 409 `no-log` |
| `orphans/remove` | `{ confirm: true, sessionId?: string, sessionIds?: string[], all?: boolean }` | `{ removed: string[], skipped: Array<{ sessionId: string, reason: "not-orphan" \| "in-trash" }>, failed: Array<{ sessionId: string, code: string, message: string }>, archivedSessionIds: string[] }` |
| `trash` | `{ sessionId: string, stopActivity?: boolean }` | `{ trashedId: string, bytes: number, wasArchived: boolean }` |
| `trash/list` | `{}` | `{ entries: TrashEntry[], totalBytes: number }` |
| `trash/all` | `{ confirm: true, query?: string, stopActivity?: boolean }` | `{ requested: number, trashed: number, bytes: number, skipped: Array<{ sessionId: string, reason: "session-active" \| "no-log", activity?: unknown[] }>, failed: Array<{ sessionId: string, code: string, message: string }> }` |
| `trash/restore` | `{ trashedId: string }` | `{ sessionId: string, archivedSessionIds: string[], wasArchived: boolean, archiveError: { code: string, message: string } \| null }` |
| `trash/purge` | `{ trashedId: string }` | `{ deleted: true, bytes: number, recordCleanup: { archiveRemoved: boolean, slotsDetached: string[], error: { code: string, message: string } \| null }, removedSessionIds: string[] }` |
| `trash/empty` | `{ confirm: true }` | `{ deleted: number, bytes: number, failed: Array<{ trashedId: string, code: string, message: string }>, recordCleanups: object[], recordCleanupFailed: object[], removedSessionIds: string[] }` |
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
  hasLog: boolean                  // 仅日志文件 session.v4.jsonl.zstd 存在时为 true
  hasDir: boolean                  // 会话目录存在时为 true（含只有空目录的情况）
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
| `bad-request` | 400 | 请求体不是合法 JSON 对象、`sessionId` 不合法、`detail` 同时给出 `sessionId` 与 `trashedId` 或缺少必要参数。 |
| `confirm-required` | 400 | `trash/all`、`trash/empty`、`orphans/remove` 缺少布尔值 `confirm: true`。 |
| `forbidden-path` | 403 | 目标路径不在允许的目录范围内（含 `relPath` 越界、经根内目录链接穿透、`detail { trashedId }` 回收站负载越界）。 |
| `not-found` | 404 | 会话日志目录或回收站条目不存在。 |
| `trash-exists` | 409 | 回收站中已存在同名条目（原子 `mkdir` 抢占失败）。 |
| `target-exists` | 409 | 还原目标位置已存在目录。 |
| `session-active` | 409 | 会话有正在进行的活动，错误对象附带 `activity` 数组。 |
| `session-live` | 409 | 会话（含 `parentSession` 子孙）仍被宿主加载，永久删除/清空回收站拒绝，回收站条目与日志不变。 |
| `host-delete-failed` | 409 | 宿主 `workspaceRegistry.deleteSession` 拒绝删除（仍被占用、停止超时、受限子会话等）；回收站条目保留，宿主可能已删除部分子会话日志。 |
| `no-log` | 409 | `restore` 的目标在盘上没有日志文件（含只有空目录），应改用 `orphans/remove` 清理记录。 |
| `no-registry`、`no-sessions`、`no-state`、`bad-state`、`trash-corrupt`、`no-workspace`、`copy-mismatch`、`internal` | 500 | 服务端状态或宿主能力缺失；公开错误消息不含内部绝对路径或原始 fs 细节，原始错误通过 `cause` 写入宿主日志。 |

错误响应只转发 `EXTRA_ERROR_FIELDS` 白名单中的附加字段（当前为 `activity`、`removedSessionIds`），普通异常仅返回 `internal error (details in the host log)`。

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

- 插件自身唯一可写目录为 `<DSH_HOME>/archive-manager/`；`sessions/` 下的原始日志只通过目录 `rename` 移入回收站，不直接删除（永久删除通过宿主 `workspaceRegistry.deleteSession` 清理剩余历史与子会话/旁支日志）。
- `sessionId` 白名单：`^[A-Za-z0-9_-]{1,128}$`。`assertSessionId` 用于请求入参，`isSafeSessionId` 用于过滤外部文件中的 ID。
- `isInside(parent, child)` 使用 `path.resolve` 后比较并补路径分隔符，避免 `C:\a\b2` 被误判为位于 `C:\a\b` 内。
- `realish` 对存在的路径取 `realpath`；不存在时逐级向上找到最近的已存在祖先，取其 `realpath` 再拼回剩余路径段，保证 Windows 8.3 短路径（如 `RUNNER~1`）与 junction 下同一棵树路径形态一致。
- `assertInsideTrash(home, candidate)` 是永久删除的最后一道检查：先校验回收站根目录 `realpath` 后位于插件根目录内（拒绝被替换成指向外部的链接），再校验目标 `realpath` 后位于回收站根目录内，且不能等于回收站根目录本身。
- 永久删除、清空、还原、还原目标检查、回收站同名检查均以 `assertInsideTrash` 或 `sessionId` 白名单为前提。
- `restoreFromTrash` 还原目标：`meta.relPath` 不得为绝对路径、按 `realish(sessionsRoot)` 解析后必须位于 sessions 真实根内且不能等于根自身；同时逐级检查父目录祖先经 `realish` 后仍在根内，拒绝根内 junction/symlink 穿透；`meta.sessionId` 若为字符串必须通过 `isSafeSessionId`，否则按 `trash-corrupt` 拒绝。
- `readTrashDetail`（`detail { trashedId }`）只读回收站条目内 `session/session.v4.jsonl.zstd`，经 `assertInsideTrash` 与 `realpath` 后再次校验仍在回收站真实根内。
- 公开错误统一走 `toPublicError`/`fail` 映射：`PluginError` 消息不包含绝对路径或原始 fs 细节，其它异常返回 `internal error (details in the host log)` 并把原错写入宿主 error 日志；`cleanupError` 附在原错上，即使主错是 4xx 也记日志。
- 活动探针在 provider 抛错时不吞异常（判断不了是否有活动就不移动文件，由路由层转为 5xx）；停止活动失败只逐条警告后继续，避免个别 provider 故障永久阻塞删除。
- 与归档集合相关的写入：
  - `restore`、`trash/restore`、`orphans/remove` 在动手前检查 `workspaceRegistry` 是否具备 `archiveSession` / `unarchiveSession`；缺失时返回 500 `no-registry`。
  - 软删（`trash`、`trash/all`）不写入 `workspaceRegistry`，registry 缺席时也可工作。
  - 永久删除/清空优先调用 `workspaceRegistry.deleteSession`（特性探测）；旧宿主没有该方法或返回 unknown 时回退到 `unarchiveSession` + entity `detachSession`。registry 缺席时仍可删除回收站负载，`recordCleanup.error` 回报 `no-registry`。
  - `trash/purge`、`trash/empty` 通过 `makeLiveProbe`（宿主 `sessions` 服务；存在带 `parentSession` 的活体会话时读取 `sessionPersistence` header 补全祖先链）检查 root 与子孙是否仍被加载；命中时返回 409 `session-live`，不删除日志且保留回收站条目。软删（`trash`、`trash/all`）不做 live 拒绝，仍只做活动检查。
- 降级路径下无活动探针时，软删记录警告后继续（已知限制，不静默忽略）；无 live 探针或探针抛错时同样记录警告并继续。

## 前端结构（`client.js`）

- 单文件、无构建步骤，通过宿主模块加载器运行，只 `require("react")`，不引入其他 `@deepseek-ai/*` 模块；`inject = ["slots"]`。
- 注册两个插槽：
  - `sidebar.panellist`：`id: "dsh-archive-manager"`、`order: 30`、`label: "归档"`，图标为内联 SVG（遵循 `currentColor` 与 `size` 属性）。
  - `main`：`key: "dsh-archive-manager"`，渲染 `ArchiveManagerPage`。
- API 请求统一走 `callApi`：相对路径 `api/dsh-archive-manager/...`（不带前导斜杠），`credentials: "same-origin"`，统一解析 `{ ok, value | error }`，保留错误码与 `activity` 明细。
- `ConfirmStrip`：八处确认共用（恢复、移入回收站、永久删除、回收站还原、全部移入、清空回收站、清理单条记录、批量清理）。`panel` 控制行内条或独立面板，`tone: "danger"` 控制危险配色，`checkbox`、`word`、`error`、`actions` 按需渲染；错误行就地显示在确认区域内。支持 Escape 取消（`cancelDisabled` 时吞掉事件但不取消）、打开时自动聚焦确认词输入框或取消按钮、关闭后焦点回到仍连接的触发元素（`beginConfirm` 记录）。
- `useEndpoint`：归档列表、回收站列表与统计共用。递增序号丢弃过期响应，卸载后不更新状态，失败时保留上一次的 `value`，仅成功响应触发 `onSuccess`；`reloadQuiet` 用于后台静默刷新不闪 loading。
- `runExclusive`：七个写操作共用，同一时间只允许一个写操作在途，结束后在仍挂载时解锁；写操作在途时禁止切换页签并锁定搜索框。
- `createDetailController`：详情缓存与在途请求 controller（页面内纯工厂，`__pure` 导出）：`session:<id>` / `trash:<id>` 复合缓存键，每次 open（含缓存命中）与 close 都递增序号作废旧响应，软错误不缓存，重试先删缓存再请求。
- 页面状态：
  - 归档查询有 150 ms 防抖；`archiveQueryApplied` 记录当前列表对应的查询词，用于批量移入面板的就绪校验；搜索命中超过 200 条时显示全量命中数与截断提示。
  - 批量移入在打开面板时固定 `query`；列表尚未跟上当前查询时禁用确认词输入框与确认按钮。
  - 回收站页签支持按标题/目录/会话 ID 过滤已加载条目（`filterTrashEntries`），行可展开详情并使用 `{ trashedId }` 请求 `detail`；归档与回收站缓存键隔离。
  - 归档页打开期间订阅宿主 workspaces 快照，侧栏归档/取消归档即时刷新；另有 5 秒兜底轮询与 window `focus`/`visibilitychange` 补刷；确认面板打开、写操作在途或页面隐藏时暂停。
  - 统计失败不阻塞页面，顶部显示「统计不可用」；单条操作失败在确认条内联显示原因。
  - 所有成功操作以 toast 显示结果并刷新列表；破坏性操作不采用乐观更新。
  - 宿主会话列表同步：解析客户端 `sessions` 服务（`refresh` / `handleSessionRemoved`，特性探测且吞掉异常）；面板挂载、单条移入回收站、批量移入与清理孤儿记录成功后刷新一次；永久删除/清空按 `removedSessionIds` 逐个 `handleSessionRemoved` 再刷新一次（在途旧响应会应用 remove mutation）；回收站还原后顺序刷新两次以覆盖在途旧基线并补回还原后的会话。
- 导出：`apply`、`inject`；`__pure`（纯函数与 `createDetailController`、`detailSoftError`、`archiveCountLabel`、`filterTrashEntries`、`trashCountLabel`、`orphanScopeText`、`trashRestoreArchiveError`、`trashRestoreSuccessText` 等）；`__internals`（`ConfirmStrip`、`ArchiveManagerPage`）。后两者供测试使用，宿主只读取 `apply` 与 `inject`。

## 缓存与性能约束

- `lib/store.js` 的展示字段缓存以 projcache 绝对路径为键，保存 `size`、`mtimeMs`、`ctimeMs` 与解析结果；三个 stat 字段任一变化即失效；上限 2000 条，按插入顺序淘汰；只存在于进程内，不落盘。`clearDisplayCache()` 供测试与排查使用。
- `lib/scan.js` 的会话扫描对同一 `home` 的并发调用共享同一个 Promise，完成后立即删除表项；不提供带 TTL 的缓存，保证 `list` / `stats` 反映当前磁盘状态。
- `detail` 的前缀读取大小为 64 KB；前缀读不到首条用户消息时回落全量读取。

## 已知边界

- 恢复、回收站还原、清理孤儿记录依赖宿主 `workspaceRegistry`；纯 headless 环境缺少该服务时返回 500 `no-registry`，永久删除仍可删除负载并回报 `no-registry`。旧宿主没有 `deleteSession` 时永久删除回退到 `unarchiveSession` + `detachSession`。
- `detail` 走前缀读取时 `eventCount` 是下界，必须结合 `eventCountExact: false` 展示为「事件 ≥N 条」。
- 标题只从 projcache 读取，缺失时以 `sessionId` 占位并标记 `hasTitle: false`；首条用户消息只在 `detail` 中按需解析。
- `createdAt` 缺少 projcache 字段时取文件 `birthtimeMs`；文件系统不记录创建时间时为空。
- 活体检查依赖宿主的 events 能力与 `workspace/session-activity` provider；探针不可用时软删记录警告后继续。
- 永久删除/清空回收站的内存 live 检查依赖宿主 `sessions` 服务（带 `parentSession` 的活体会话还需要 `sessionPersistence` 可读）；服务缺失或读取失败时降级为未发现活体会话并继续。
- 宿主 `deleteSession` 会连带删除仍存在的子会话/旁支日志，并把它们的 ID 一并放进 `removedSessionIds`；若宿主在中途拒绝，部分子会话日志可能已被删除，回执与文案会如实提示。
- 未归档会话（仅 API 可达）被软删后，其工作区槽位保留到宿主重启后由宿主过滤。
- 清理孤儿记录遇到负载仍在回收站中的条目会跳过，需先还原或永久删除。
- 列表默认最多返回 200 条，接口 `limit` 上限 500；批量移入与清理孤儿记录的目标集合由服务端全量重算。
- 不管理附件与 `session_projcache` 标题缓存；永久删除会通过宿主 `deleteSession` 清理仍存在的子会话/旁支日志，再释放回收站条目内的会话日志目录。
- 回收站不会自动过期。
