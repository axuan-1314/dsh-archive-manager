# dsh-archive-manager

**简体中文** | [English](README.en.md)

[![CI](https://github.com/axuan-1314/dsh-archive-manager/actions/workflows/ci.yml/badge.svg)](https://github.com/axuan-1314/dsh-archive-manager/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Latest Release](https://img.shields.io/github/v/release/axuan-1314/dsh-archive-manager)](https://github.com/axuan-1314/dsh-archive-manager/releases/latest)

DeepSeek Harness 归档管理插件：查看和搜索归档会话、恢复归档、管理回收站，并清理日志缺失的归档记录。

> [!NOTE]
> 非 DeepSeek 官方插件，与 DeepSeek 官方无关。

- 当前版本：0.3.7
- 适配环境：DeepSeek Harness `>=0.3.0-0 <0.4.0`；Node.js `^22.19.0` 或 `>=24.0.0`
- 发布包：[GitHub Releases](https://github.com/axuan-1314/dsh-archive-manager/releases/latest)
- 许可证：MIT

## 功能特性

- **归档列表**：显示归档会话的标题、目录、大小、创建时间、更新时间与所属工作区，按更新时间倒序排列。
- **搜索**：按标题、目录、工作区名或会话 ID 实时过滤，大小写不敏感。
- **恢复**：将会话移出归档集合，回到原工作区；只修改归档状态，不改动磁盘文件。
- **回收站**：移入回收站（软删）把会话日志目录整体移动到插件的回收站目录，支持还原、永久删除与清空回收站。
- **批量移入**：一次将整个归档集合或当前搜索结果移入回收站，需要输入确认词，可先停止或跳过正在运行的会话。
- **清理孤儿记录**：移除归档集合中日志已不存在的记录，同时清理工作区中指向已消失会话的残留槽位。
- **会话详情**：点击归档行展开首条用户消息与事件数；大日志只读取前 64 KB 前缀，前缀中找不到首条消息时回落全量读取。

## 安装

### 方式一：插件索引安装（推荐）

1. 打开 DSH **插件 → 实验性插件 → 自定义插件索引**。
2. 进入 **发现 → 添加索引源**，填写：
   ```
   git+https://github.com/axuan-1314/dsh-tray-bridge.git
   ```
   该仓库托管插件库索引 `index.json`，为公开仓库，可直接拉取，无需额外访问凭据。
3. 在发现页找到 **归档管理** 并安装。

### 方式二：发布包安装

1. 从 [Releases](https://github.com/axuan-1314/dsh-archive-manager/releases/latest) 下载：
   - `dsh-archive-manager-0.3.7.tgz`：安装包，包含运行所需文件；
   - `dsh-archive-manager-0.3.7.zip`：完整源码包，包含测试与文档。
2. 在 DSH **插件 → 添加插件** 中选择安装包 `dsh-archive-manager-0.3.7.tgz`，或填写该文件的绝对路径。

安装后左侧栏出现「归档」入口，主面板包含「归档」与「回收站」两个页签。

## 使用

### 归档页

- 顶部统计条显示「已归档」「回收站」「会话总数」。
- 工具栏包含搜索框、刷新、清理孤儿记录与全部移入回收站按钮；输入搜索词时按钮文案变为「移走筛选结果」。
- 每一行显示标题、目录、大小、创建时间、更新时间、固定标记、日志缺失标记与所属工作区，并提供「恢复」「移入回收站」操作；日志缺失的行以「清理记录」替代「移入回收站」。
- 点击行主体展开详情：显示首条用户消息、事件数与短 ID。走 64 KB 前缀读取时事件数显示为「事件 ≥N 条」，全量读取时显示为「事件 N 条」。

### 移入回收站

- 单条移入：会话日志目录整体移动到 `<DSH_HOME>/archive-manager/trash/<sessionId>/session/`，并写入 `meta.json`。
- 归档集合保持不变：被软删的会话继续留在归档集合中，归档列表显示为「日志缺失」，避免已删除的会话重新出现在工作区会话列表。在回收站中永久删除后，可通过「清理孤儿记录」移除该记录。
- 正在运行的会话：默认拒绝移动并在确认面板中显示当前活动（turn、job、reminder 等）；勾选「先停止该会话正在进行的活动」后先请求宿主停止活动，再移动文件。
- 批量移入：需要输入确认词「全部移入」；处理范围由服务端按当前查询重算，不受列表显示条数限制；勾选「先停止这些会话正在进行的活动」时先停止再移动，否则跳过正在运行的会话，并逐条报告跳过与失败原因。

### 回收站

- 列出回收站条目，包括标题、目录、大小、删除时间、「原归档」标记与「元数据损坏」标记。
- 「还原」把会话目录移回原位置，并在删除前处于归档状态时恢复归档状态。
- 「永久删除」只删除回收站内的该条目，不可恢复。
- 「清空回收站」逐条永久删除全部条目，需要输入确认词「清空」，部分失败时会报告失败条目。

### 清理孤儿记录

「清理孤儿记录」清理两类「记录还在、日志已经没了」的条目：

- 归档孤儿：会话 ID 在归档集合中，但磁盘上没有对应的会话目录。
- 工作区残留槽位：工作区记录的 `sessionIds` 中仍挂着、磁盘上没有日志、且不在归档集合中的会话 ID。

清理只修改归档集合与工作区记录，不移动文件、不写入回收站，也没有还原入口；负载仍在回收站中的条目会被跳过。

## 数据与安全边界

- 只读来源：`<DSH_HOME>/storages/workspace.json`（归档集合、置顶集合、工作区记录）、`<DSH_HOME>/storages/session_projcache/sessions/<sessionId>.json`（标题、工作目录、创建时间）与 `<DSH_HOME>/sessions/<项目目录键>/<sessionId>/session.v4.jsonl.zstd`（会话日志）。
- 唯一可写位置：`<DSH_HOME>/archive-manager/`。永久删除只作用于回收站目录内，原始日志只通过目录重命名移入回收站。
- 归档状态的修改通过宿主 `workspaceRegistry` 完成；恢复、回收站还原与清理孤儿记录需要该服务，缺失时返回 `no-registry`。软删对 `workspaceRegistry` 零依赖。
- 会话 ID 只允许 `[A-Za-z0-9_-]{1,128}`；回收站路径经过 `assertInsideTrash` 校验。
- 接口优先挂载到宿主 `connection` 的 fetch 路由（经过宿主 browser peer 鉴权）；没有 `connection` 时回退到 `webServer` 前缀路由，并在处理器开头调用 `connection.requestRejection` 鉴权，未通过返回 401 或 403。
- 不删除附件，也不删除 `session_projcache` 中的标题缓存。

完整的架构、接口契约与失败处理见 [docs/DESIGN.md](docs/DESIGN.md)。

## 文档

- [docs/DESIGN.md](docs/DESIGN.md)：架构、组件职责、数据来源、接口契约与安全边界。
- [docs/RELEASING.md](docs/RELEASING.md)：维护者发布流程。
- [CHANGELOG.md](CHANGELOG.md)：版本变更记录。
- [CONTRIBUTING.md](CONTRIBUTING.md)：贡献指南。
- [SECURITY.md](SECURITY.md)：安全策略与漏洞报告。

## 开发与测试

本地开发调试时，可在 DSH profile（`profiles/<profile>/package.json`）的 `dependencies` 中链接本仓库：

```json
"dsh-archive-manager": "link:<本地仓库绝对路径>"
```

确认 `dsh.profile.bundles` 包含 `dsh-archive-manager` 后，在该 profile 目录执行 `pnpm install`。

```bash
node --test                          # 单元测试
npm run check                        # 语法检查
node scripts/smoke-readonly.mjs      # 对 DSH_HOME（默认 ~/.dsh）执行只读冒烟
node scripts/diagnose-readonly.mjs   # 对比只读调用前后的文件变化
```

只读冒烟脚本读取 `DSH_HOME` 环境变量，未设置时使用 `~/.dsh`。脚本对 `DSH_HOME` 调用 `list`、`detail`、`stats` 等只读接口，并比对 `<DSH_HOME>/archive-manager/` 在调用前后的文件状态。

## 已知限制

- 恢复、回收站还原与清理孤儿记录依赖宿主 `workspaceRegistry`；没有该服务时返回 500 `no-registry`。
- 会话日志是不透明格式：列表只读文件元数据；详情只读取前 64 KB 解帧，前缀中没有首条用户消息时回落全量读取；不做全文索引，也不修改日志。
- 前缀读取时事件数只是下界，接口返回 `eventCountExact: false`。
- `createdAt` 在缺少 projcache 字段时取日志文件的 `birthtimeMs`；文件系统不记录创建时间时为空。
- 活动检查依赖宿主的 `workspace/session-activity` 事件；ctx 没有 events 能力时探针不可用，软删记录警告后继续，此时无法判断会话是否正在运行。
- 降级路径（无 `connection` 服务）依赖宿主的 `connection.requestRejection`；宿主没有该方法时记录一次警告，端点仍可访问。
- 归档列表默认最多返回 200 条（接口 `limit` 上限 500），可用搜索缩小范围；批量移入的目标集合不受该限制。
- 回收站不会自动过期，需要手动还原或永久删除。
- 软删未归档会话（仅 API 可达）时，其工作区槽位保留到宿主重启后再由宿主过滤。

## 许可证

[MIT](LICENSE)
