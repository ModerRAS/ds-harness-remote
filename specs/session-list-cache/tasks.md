# 实施计划

对应 `specs/session-list-cache/requirements.md` 与 `specs/session-list-cache/design.md`。只改 DSH 插件进程内的 Harness `session/list`。不改手机、TUI、协议、`fixtures/` 和 Server，不升协议版本。

- [x] 1. 进程内目录的一次现读
- 新增 `packages/plugin/src/session-list-cache.ts` 的 `HarnessSessionCatalog`。用 `Map<sessionId, row>` 保存官方返回的行，并保留官方数组顺序。
- `read(callerSignal)`：目录已发布时返回浅拷贝；已有现读时等待同一次 Promise；没有现读时用目录自己的 `AbortSignal` 发 `session/list`，参数为 `{ args: { _request: {} } }`。
- 调用方取消或超时只拒绝该等待者。现读继续，成功且事件已接上时发布。
- DSH 返回 `ok: false` 或抛错时不发布。下一次 `read` 可以再现读。不得用空 `items` 当作成功。
- `stop` 中止现读并丢掉目录。不写磁盘，不写 DSH SessionStore。
- 在 `packages/plugin/tests/session-list-cache.test.ts` 覆盖：第二次读取不再 `dispatch`、两个并发读取只 `dispatch` 一次、调用方取消后现读仍完成、DSH 失败不发布且下一次会再试。失败时报出场景名并继续同组。
- _需求: 1.1，1.2，1.3，1.4，1.5，5.3，6.1，6.2，6.4，6.5

- [x] 2. 本机 `$events` 维护与失效
- 目录用 `localGateway.createPeer({ interactions: 'none' })` 建只读 Peer，打开 `$events`。这枚 Peer 不回答审批，也不复用连接上的 Peer。建不出来时不发布目录。
- 只有收到 `type: 'ready'` 才算事件已接上。现读成功但事件未接上时，结果只返回给调用方，不发布。
- 现读期间的事件先缓冲，官方快照写入后再按到达顺序套上，然后才发布。之后的事件直接改已发布目录。
- `api-session/added` 与 `updated` 在摘要含 `sessionId` 时插入或整行替换，新行加在末尾，未提到的字段保留。`removed` 删除。`status` 更新 `running`。`activity` 仅在新时间更晚时更新 `updatedAt`。归档、置顶、工作区成员不处理。
- 订阅结束、出错，或重连后没有新的 `ready`，丢弃目录并清空缓冲，进程内重试订阅。重试成功前不发布旧行。用代数避免失效前开始的现读在失效后发布。远端连接失败不触发这条丢弃。
- 同文件补测试：五种事件更新、现读期间的事件在发布后仍在、事件流结束会丢掉目录且下一次重新 `dispatch`、事件未 `ready` 时不发布。
- _需求: 3.1，3.2，3.3，3.4，3.5，3.6，4.1，4.2，4.3

- [x] 3. 挂到插件进程
- `HostPluginRuntime` 持有一份目录，放在 `localGateway` 旁边。插件启动时与 `attention.start` 一起启动；`close` 时 `stop` 并释放这枚 Peer。
- 没有 `createPeer` 时不建缓存。业务 `session/list` 保持现在的按调用现读。
- _需求: 1.1，1.5，3.5

- [x] 4. 整表请求走目录，过滤留在出站
- `HarnessRemoteBridge` 接受可选目录。未传入时保持现在的 `gateway.dispatch`，现有桥测试继续直接打到假 Gateway。
- `{ args: {} }`、`{ args: { _request: {} } }`、`{ args: { request: {} } }` 这三种空整表请求读目录，包回 `{ ok: true, value: { items } }`，再走现有 `filterSessionListProjections`。
- 带 `cursor` 或其他分页字段的请求原样 `dispatch`，不读目录，也不写入目录。
- `service.ts` 的 `__remoteCapabilityProbe` 与 `canUseIdleRemoteEvents` 里的 `session/list` 继续直接发给 Gateway。
- 调用方的连接 `lifetime` 和 60 秒超时仍只结束这次 RPC。目录现读用自己的 signal。
- 补测试：超过 2048 行时桥只返回最新根会话，目录内部仍保留全部行；带 `cursor` 的请求不读不写目录。`remote-session-tools.ts` 的工作区成员过滤留在原地。
- _需求: 2.1，2.2，2.3，2.4，2.5，5.1，5.2，6.2，6.3

- [x] 5. 上传解析工作区根读未裁剪目录
- `resolveSessionWorkspaceRoot` 在有目录时按 `sessionId` 从全部行里找 `cwd`，不先做 2048 行裁剪。调用方取消不取消目录现读。
- 没有目录时保持现在的 `gateway.dispatch('session/list', { args: { _request: {} } }, signal)`。
- 扩展 `packages/plugin/tests/workspace-upload-authority.test.ts`。
- _需求: 2.1，2.2

- [x] 6. 插件回归与已跟踪产物
- 跑 `pnpm --filter ./packages/plugin test` 与 `pnpm --filter ./packages/plugin check`。
- 按仓库门禁重建插件包。已跟踪的 Host 包 `packages/plugin/dist/index.js` 含这份目录；浏览器客户端包 `packages/plugin/dist/client.github.js` 不包含 Host 目录。过 `scripts/verify-dsh-plugin.mjs`。
- 不改 `docs/protocol.md`、`fixtures/`、`apps/server`、`packages/client-core`、`packages/app-core`。
- _需求: 1，2，3，4，5，6
