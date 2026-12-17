# 发布流程

面向维护者的发布检查单。版本号遵循语义化版本：破坏性变更升 major，新功能升 minor，修复、文档与内部整理升 patch。

## 1. 发布前

- [ ] `gh auth status` 已登录且有仓库写权限。
- [ ] 当前位于默认分支（`master`），工作区干净。
- [ ] 核对 README、README.en、docs 与仓库 About 的声明与实现一致。
- [ ] `npm test` 与 `npm run check` 通过，且 GitHub Actions CI（`windows-latest`，Node 22/24）通过。
- [ ] `npm pack --dry-run` 清单正常：包含 `lib/`、`client.js`、`cordis.patch.yml`、`docs/DESIGN.md`、`docs/RELEASING.md`、`CHANGELOG.md`、`README.md`、`README.en.md`、`SECURITY.md`、`LICENSE`，不含测试、脚本与临时文件。

## 2. 版本提交

1. 功能与修复提交使用 Conventional Commits：`feat(scope): ...`、`fix(scope): ...`、`docs: ...` 等。
2. 提交 `chore(release): prepare vX.Y.Z`，包含：
   - `package.json` 的 `version`；
   - `README.md` 的「当前版本」与发布包链接；
   - `CHANGELOG.md` 新增 `## [X.Y.Z] - YYYY-MM-DD` 段落；
   - 必要的文档与测试更新。
3. 在发布提交上创建注解 tag：

   ```bash
   git tag -a vX.Y.Z -m "dsh-archive-manager vX.Y.Z"
   ```

   本仓库没有 `index.json`，tag 直接打在 `prepare` 提交上。

## 3. 构建产物

```powershell
$Out = "<工作区>/release-vX.Y.Z"
New-Item -ItemType Directory -Force -Path $Out | Out-Null
npm pack --pack-destination $Out "<本仓库路径>"
git -C "<本仓库路径>" archive --format=zip --prefix="dsh-archive-manager-X.Y.Z/" -o (Join-Path $Out "dsh-archive-manager-X.Y.Z.zip") vX.Y.Z
Get-FileHash (Join-Path $Out "dsh-archive-manager-X.Y.Z.tgz") -Algorithm SHA256
Get-FileHash (Join-Path $Out "dsh-archive-manager-X.Y.Z.zip") -Algorithm SHA256
```

## 4. 推送与 Release

1. 推送默认分支与 tag：

   ```bash
   git push origin master
   git push origin refs/tags/vX.Y.Z
   ```

2. Release 说明直接复用 `CHANGELOG.md` 对应版本段落，保持同一文本。
3. 创建 Release 并上传附件：

   ```powershell
   gh release create vX.Y.Z <tgz> <zip> --title vX.Y.Z --notes-file <notes.md> --verify-tag
   ```

4. 更新仓库 About 描述，与 README 定位一致。

## 5. 发布后核验

- [ ] 远端默认分支与 tag 指向预期提交。
- [ ] Release 附件名称与大小正确。
- [ ] 远端 README、CHANGELOG 内容与本地一致。
- [ ] 本地 `origin/<默认分支>` 引用与远端一致。
