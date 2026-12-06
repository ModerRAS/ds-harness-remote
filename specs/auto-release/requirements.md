# 需求文档

## 介绍

这个 fork 的 GitHub Release 只在插件版本还没有对应 Release 时才会新建。版本号停在已经发布过的 `0.6.10-relay.N` 时，合并进 `main` 只会把构建产物盖到同一个 Release 上，网页上不会出现新版本，还要另外手工改版本并打 tag。

合并进 `main` 并通过 CI 之后，fork 自己把 relay 版本加一，推送这个版本提交，并在 GitHub Releases 上发布新 tag。不走上游的 `v*` tag，也不发布到 npm。

## 需求

### 需求 1 - 合并后出现新版本

**用户故事：** 作为 fork 的维护者，我希望功能 PR 合并进 `main` 并通过 CI 后，GitHub Releases 上自己出现一个更高的版本，而不用再手工打 tag。

#### 验收标准

1. While 当前插件版本是 `<base>-relay.N` 且这个 tag 已经发布，when `main` 上一次推送的 CI 成功且这次提交就是 `main` 的顶端，the fork release workflow shall 把版本改成 `<base>-relay.(N+1)`，把该提交推到 `main`，并创建同名 GitHub Release。
2. The fork release workflow shall 把新 Release 标为 Latest，tag 不得以 `v` 开头。
3. The fork release workflow shall 把插件包版本改成新版本后再挂到 Release 上，使桌面端安装这个包时能盖过上一版。
4. While 这次 CI 打出了 Android APK，when 创建新 Release，the fork release workflow shall 挂上这个 APK。
5. While 这次 CI 没有 Android APK 且上一版 Release 里有 APK，when 创建新 Release，the fork release workflow shall 沿用上一版 APK，并在说明里写明沿用。
6. The fork release workflow shall 不执行 `npm publish`。

### 需求 2 - 不重复发布，也不把上游版本改低

**用户故事：** 作为 fork 的维护者，我希望同一次提交不会发出两个版本，合并上游的正式版本号时也不会被改成更低的预发布号。

#### 验收标准

1. While 顶端提交里的插件版本还没有 Release，when 这次 CI 构建的就是这个提交，the fork release workflow shall 按该版本创建 Release，不得再把版本加一。
2. While 顶端提交就是当前版本的 Release 所指向的提交，when 这次 CI 再次成功，the fork release workflow shall 只更新该 Release 的构建产物。
3. While `main` 已经前进到更新的提交，when 旧提交的 CI 成功，the fork release workflow shall 跳过，由更新提交的 CI 负责发布。
4. While 插件版本不是 `<base>-relay.<正整数>` 且该版本已经有 Release，when `main` 又有新提交，the fork release workflow shall 不把版本改成带 `-relay` 的预发布号。
5. While 插件版本不是 `<base>-relay.<正整数>` 且还没有 Release，when 这次 CI 构建的就是顶端提交，the fork release workflow shall 按该版本创建 Release。
6. When 现有 Release 的 tag 不是 `main` 的祖先，或下一个 relay tag 已经存在，the fork release workflow shall 失败并停止，不得覆盖已有 tag。
7. When 仓库不是 `ModerRAS/ds-harness-remote`，the fork release workflow shall 不发布。

### 需求 3 - 版本号一起改

**用户故事：** 作为安装插件的人，我希望 Release 里的版本、仓库里的版本和插件运行时报告的版本是同一个。

#### 验收标准

1. When 自动把 relay 版本加一，the fork release workflow shall 同时修改根 `package.json`、根 `dsh-plugin.json`、`packages/plugin/package.json`、`packages/plugin/dsh-plugin.json`、`packages/plugin/src/version.ts`、`packages/tui/package.json` 里的依赖、`pnpm-lock.yaml` 里的 workspace 版本，以及 `packages/plugin/dist/index.js` 里的插件版本。
2. When 其中任一处的旧版本出现次数不是预期的一次，the fork release workflow shall 停止，不得推送只改了一部分的提交。
3. The fork release workflow shall 不修改 Android、iOS 与 TUI 包自身的版本号。
