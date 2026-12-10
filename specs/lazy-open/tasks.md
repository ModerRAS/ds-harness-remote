# 实施计划

对应 `specs/lazy-open/requirements.md` 与 `specs/lazy-open/design.md`。传输偏好不改。不打 `v*` 标签，不发 npm。`session/outline` 与 `session/bodies` 走现有 Noise 隧道，中继只转发密文。

- [x] 1. 慢速 hello 按收包续期
- 在 `apps/server/src/gateway.ts` 的等待 hello 阶段记下 `acceptedAt`，并用已有的 `peerSocket` 监听底层套接字数据。
- 每收到一次数据，把截止时间改成 `min(现在 + helloTimeoutMs, acceptedAt + 60_000)`。一个字节都没来时仍按配置的 `helloTimeoutMs` 关闭。
- 满 60 秒仍未完成 hello 时，发送可重试的 `HELLO_TIMEOUT`，关闭码 `4001`。hello 完成或连接关闭后拆掉监听。
- 心跳仍只看积压和 `lastProgressAt`，不改现有慢读队列。
- 补服务器测试：收包后续期、60 秒硬顶、静默连接仍按配置超时。
- _需求: 1.1，1.2，1.5

- [x] 2. 没配 TURN 时仍允许 LAN/P2P 直连
- `webrtcEnabled` 在协商结果含有 `transport.lan`、`transport.p2p` 或 `transport.turn` 时为 true。没配 TURN 时不广告 `transport.turn`，但 LAN/P2P 保持 true，回退用 `DIRECT_ONLY_WEBRTC_FALLBACK_TIMEOUT_MS`（3 秒）。只剩 relay 时才为 false。
- 配了 TURN 时回退等待保持 `WEBRTC_FALLBACK_TIMEOUT_MS`（12 秒）。
- `apps/server/tests/server.test.ts` 断言：无 TURN 但声明了 p2p 或 lan 时 `webrtcEnabled` 为 true；只剩 relay 时为 false；配了 TURN 时仍为 true。
- _需求: 1.3，1.4

- [x] 3. 定 `session/outline` 与 `session/bodies` 的类型
- 在 `packages/protocol` 增加这两个端点的请求和响应类型，形状以 `design.md` 的接口一节为准。
- `snapshotHash` 继续用现有 `followSnapshotHash`，覆盖投影前的 `records + header`。
- 本地 Harness 的请求类型不增加这两个端点。
- _需求: 2.1，3.1

- [x] 4. 插件实现 `session/outline`
- 在 `packages/plugin` 把 `session/outline` 做成一次调用，不放进转发给本地 Harness 的端点表。
- 插件用现有 `session/page` 或内部 `session/follow` 读出完整记录，算哈希，再投影成框架。
- 框架保留用户消息和助手可见正文。已结束的思维链、工具调用、工具结果收成一行、最多 120 字，并带 `{ seq, index }`。工具行保留工具名和完成状态。
- 仍在输出的那一轮不放进框架。哈希相同返回现有的 `unchanged` 桩。哈希不同且带了合法 `cursor` 时只返回 `seq > cursor` 的框架记录。
- `session/follow` 与 `session/page` 的响应保持现在的完整快照。
- 补插件测试覆盖以上分支。
- _需求: 2.1，2.2，2.4，2.5，2.6

- [x] 5. 插件实现 `session/bodies`
- 一次最多 4 条，合计正文不超过 64 KiB。响应只含请求的 `{ seq, index, text }`。
- 优先从同一次 `session/outline` 留下的原始记录取正文；不在内存里时按 `seq` 向本地 Harness 再读一条。
- 未知引用返回该项失败，不影响同组其他项。补插件测试。
- _需求: 3.1，3.3，3.4

- [x] 6. 客户端先拉框架再接实时增量
- `packages/client-core` 增加 `session/outline` 与 `session/bodies` 调用。打开 Harness 会话时先调 `session/outline`，有缓存则带上现有 `resume`。
- 框架应用到消息列表后即结束加载态。随后打开 `session/follow`，带上框架响应里的哈希和游标，只接收实时增量。
- 旧的 `session/follow` 直连路径留给不调用 `session/outline` 的客户端。
- _需求: 2.3，2.4，2.5，2.6

- [x] 7. 手机从新到旧补正文，展开插队
- 在 `packages/app-core` 识别框架行上的 `{ seq, index }`。摘要上屏后，从最新一条已结束的摘要往旧排队，同一时间只飞一个 `session/bodies`。
- 用户展开仍是摘要的思维链或工具行时，把该条插到下一组最前。正在飞的那一组让它完成。
- 失败时保留摘要，会话保持打开，再次展开重新请求。正文到达只替换对应行，不重排已有消息。
- Codex 现有的 `dsh/historyDetail` 保持不动。
- _需求: 2.3，3.1，3.2，3.3，3.4

- [x] 8. 后台把同一份缓存继续写下去
- 已打开会话在后台仍接收增量。列表变化时继续 `saveSessionMessagesSnapshot`，游标前移时同时 `saveFollowResume`。
- 进入后台时立刻 flush 到现有的 `remote-browse.enc`。后台断线不删除该文件。
- 回到前台仍先 `resumeConnection`，再画缓存，然后按 `session/outline` 从游标之后补。
- 不读写 `transportPreference`。补测试：后台 flush、断线后缓存还在、传输偏好不变。
- _需求: 4.1，4.2，4.3，4.4

- [x] 9. 核对构建与回归
- 跑服务器测试、插件里 `session/outline` 与 `session/bodies` 的测试、客户端框架上屏与补齐队列的测试。
- 重新构建插件包，使已跟踪的 `packages/plugin/dist/index.js` 与 `dist/client.github.js` 含 `session/outline`。
- 不提交、不推送，除非另行要求。
- _需求: 1，2，3，4
