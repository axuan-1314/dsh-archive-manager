# 发布流程

本文档描述维护者发布新版本时的标准步骤。

## 1. 准备版本

1. 更新 `package.json` 的 `version`。
2. 更新 `README.md` 与 `README.en.md` 中的当前版本号及安装包文件名。
3. 在 `CHANGELOG.md` 顶部新增当前版本条目，按「新增 / 变更 / 修复 / 升级提示」记录面向用户的变更与升级步骤。
4. 更新 `docs/DESIGN.md` 中涉及版本行为的说明（如有变化）。

## 2. 更新插件索引

本仓库的插件索引条目维护在 `dsh-tray-bridge` 仓库根目录的 `index.json`。

1. 先提交版本、变更日志与文档改动，提交信息使用 `chore(release): prepare vX.Y.Z`。
2. 在 `dsh-tray-bridge` 仓库更新 `index.json` 中 `dsh-archive-manager` 的最新版本记录：
   - `version` 与 `package.json` 一致；
   - `engines.dsh` 与 `package.json` 一致；
   - `source.commit` 指向前一步生成的发布提交（40 位提交 SHA）；
   - `publishTimestamp` 为当前 Unix 时间戳；
   - 插件标题与简介使用正式、简洁的描述。
3. 在 `dsh-tray-bridge` 仓库单独提交 `index.json`，提交信息使用 `chore(index): publish dsh-archive-manager vX.Y.Z`。

## 3. 校验

```bash
npm test
node scripts/check.mjs
npm pack --dry-run
```

确认测试与自检均无失败，打包清单仅包含发布所需文件且不含测试与内部文档。

## 4. 标签与发布包

1. 在发布提交上打注解标签：

   ```bash
   git tag -a vX.Y.Z -m "dsh-archive-manager vX.Y.Z"
   ```

2. 生成发布产物：

   ```bash
   npm pack --pack-destination <输出目录>
   git archive --format=zip --prefix=dsh-archive-manager-X.Y.Z/ -o <输出目录>/dsh-archive-manager-X.Y.Z.zip vX.Y.Z
   ```

## 5. 推送与 GitHub Release

1. 推送主分支与标签：

   ```bash
   git push origin master
   git push origin vX.Y.Z
   ```

2. 创建 GitHub Release，标题使用 `vX.Y.Z`，说明包含：
   - 版本概览
   - 新增、变更、修复
   - 升级提示
   - 下载附件说明
3. 上传 `dsh-archive-manager-X.Y.Z.tgz` 与 `dsh-archive-manager-X.Y.Z.zip`。
