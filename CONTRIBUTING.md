# 贡献指南

感谢愿意改进 dsh-archive-manager！提交 Issue 或 Pull Request 前请先阅读以下约定。

## 开发环境

- Node.js `^22.19.0` 或 `>=24.0.0`（ESM，零运行时依赖，无构建步骤）
- 适配的 DeepSeek Harness（兼容声明见 `package.json` 的 `dsh.compatibility`）

## 本地验证

```powershell
npm test                            # 全部单元测试（node --test）
npm run check                       # 语法检查
npm pack --dry-run                  # 检查发布包文件清单
```

提交 PR 前请确保以上检查通过；如改动涉及行为变化，请补充或更新 `test/` 下对应测试。

## 代码约定

- 2 空格缩进、双引号、分号；使用 ESM，不使用 TypeScript，不引入构建步骤。
- **不新增运行时依赖**（仅使用 Node.js 内置模块）；`client.js` 运行在浏览器端，不要在其中 import Node 内置模块。
- 宿主半（`lib/`）负责数据读取、归档集合修改与回收站操作；浏览器半（`client.js`，单文件）只通过宿主接口与界面插槽交互。
- 只允许写入 `<DSH_HOME>/archive-manager/`；回收站相关路径必须经过 `lib/paths.js` 的边界校验，不要新增绕过校验的写文件逻辑。
- 会话 ID 只允许 `[A-Za-z0-9_-]{1,128}`；新增接口须沿用宿主 `connection` 路由鉴权或回退路由的 `connection.requestRejection` 校验。
- 文档与示例请使用通用占位符（如 `<DSH_HOME>`、`<sessionId>`），不要写入个人路径、用户名、会话原文、token 或日志原文。
- 面向用户的变更请同步更新 `README.md`、`README.en.md`、`docs/` 与 `CHANGELOG.md`；提交信息沿用现有风格（`feat:` / `fix:` / `docs:` / `test:` / `chore:` 等）。

## 提交 Pull Request

1. 从 `master` 创建独立分支，保持改动聚焦；
2. 确认 `npm test`、`npm run check` 与 `npm pack --dry-run` 通过；
3. 在 PR 描述中说明变更内容、原因、验证方式与兼容性影响（涉及接口、回收站、归档集合写入或权限校验时请特别注明）；
4. 本仓库启用 CI（`windows-latest`，Node 22/24），请确认工作流通过。

## 安全相关

发现安全问题时请不要公开开 Issue，按 [SECURITY.md](SECURITY.md) 的方式私密报告。
