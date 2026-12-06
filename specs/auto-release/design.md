# 技术方案

## 架构

发布仍由 `.github/workflows/fork-release.yml` 在 CI 成功之后触发，只处理 `ModerRAS/ds-harness-remote` 的 `main` 推送。上游 `release.yml` 继续只在 `liguobao/ds-harness-remote` 的 `v*` tag 上发布到 npm，本 fork 不创建 `v*` tag，也不调用 `npm publish`。

决策和改版本放在 `.github/scripts/fork-auto-release.mjs`。工作流只负责检出、下载 CI 产物和设置 `FORK_AUTO_RELEASE=1`。插件测试会跑这个脚本的 `node --test`。

```mermaid
flowchart TD
  ci[main CI 成功] --> plan[读取 main 顶端版本和已有 tag]
  plan --> publish[版本还没有 Release: 直接发布]
  plan --> refresh[顶端就是已发布提交: 覆盖产物]
  plan --> bump[已发布的 relay 版本又有新提交: 版本加一]
  plan --> skip[旧 CI 或非 relay 版本: 跳过]
  bump --> push[推送版本提交到 main]
  push --> pack[把 CI 插件包里的版本改成新版本]
  publish --> release[创建 GitHub Release]
  pack --> release
  refresh --> upload[上传到现有 Release]
```

## 版本

当前 fork 版本形如 `0.6.10-relay.3`。自动发布只把末尾整数加一。`0.6.10-relay.9` 的下一版是 `0.6.10-relay.10`。替换时用版本边界，避免把 `relay.3` 写进 `relay.30`。

正式版本号（例如合并上游后的 `0.6.11`）按 semver 高于同号的 `-relay` 预发布。这种版本只在还没有 Release 时发布一次，之后不再自动改写。

版本提交信息含 `[fork-auto-release]` 和 `[skip ci]`。`GITHUB_TOKEN` 推送的提交本身不会再次触发工作流；`[skip ci]` 避免以后改用个人 token 时循环发布。Release 在同一次任务里创建。若推送成功但创建 Release 失败，重跑该任务时会看到顶端已是新版本且尚无 Release，于是用上一次 CI 的插件包改写版本后补发。

并发组 `fork-auto-release` 不取消排队中的运行。推送若不是快进，这次任务放弃，交给更新的 CI。

## 产物

插件包来自 CI 的 `dsh-remote-packages-<sha>`。版本需要加一时，解包后只改包内版本字符串再打包，不重新安装依赖。Android 包来自同一次 CI；没有新包时从上一版 Release 下载 `dsh-remote-android.apk`。说明列出上一版 tag 到这次功能提交之间、`main` 第一父链上的提交标题。

## 测试

`planRelease`、版本替换、打包改写和说明文本由 `.github/scripts/fork-auto-release.test.mjs` 覆盖。仓库里八处版本字符串的出现次数也在测试里核对。发布动作依赖 GitHub 上的 tag 和 CI 产物，不在单元测试里推送。
