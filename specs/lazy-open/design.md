# 技术方案

对应 `specs/lazy-open/requirements.md`。传输偏好保持用户已经保存的值。旧客户端继续走 `session/follow` 和 `session/page`，快照仍是现在的完整内容。

## 架构

改动落在现有进程里，不新开服务，不换传输。

```mermaid
sequenceDiagram
  participant Phone
  participant Server
  participant Plugin
  Phone->>Server: WebSocket 字节（hello 尚未完成）
  Server->>Server: 从这次收包重计 hello 截止，硬顶为接受后 60 秒
  Server->>Phone: hello.ack（未配置 TURN 时仍允许 LAN/P2P，回退时间缩短）
  Phone->>Plugin: session/outline（只要框架，可带 resume）
  Plugin->>Plugin: 向本地 Harness 读完整历史，只把框架发回
  Plugin->>Phone: 框架快照或 unchanged
  Note over Phone: 页面此时已打开
  Phone->>Plugin: session/follow（只接实时增量）
  Phone->>Plugin: session/bodies（从新到旧，展开的那条排最前）
  Plugin->>Phone: 只含对应行的正文
  Note over Phone: 前台服务仍连着时，后台增量写入同一份缓存
```

| 层 | 改什么 |
| --- | --- |
| `apps/server` | hello 续期；没配 TURN 时不广告 TURN，LAN/P2P 仍开启 |
| `packages/plugin` | 新增 `session/outline` 与 `session/bodies`。本地 Harness 仍走现有读历史接口 |
| `packages/client-core` | 新客户端用 `session/outline` 打开页面，再用 `session/bodies` 补正文 |
| `packages/app-core` | 框架先上屏、补齐队列、展开插队、后台写入现有缓存 |
| `packages/protocol` | 这两个新端点的请求和响应类型 |

中继服务器只转发密文。摘要和正文不改 relay2 帧格式。

## 需求 1：慢速 hello，以及没配 TURN 时仍保留直连

`gateway.ts` 里已有 `peerSocket(ws)`，可以读到底层 TCP 套接字。

连接接受时记下 `acceptedAt`，并按现有 `helloTimeoutMs`（默认 5 秒，环境变量 `DSH_SERVER_HELLO_TIMEOUT_MS`）启动截止计时。等待 hello 期间，套接字每收到一次数据，就把截止时间改成 `min(现在 + helloTimeoutMs, acceptedAt + 60_000)`。从接受起满 60 秒仍未完成 hello，关闭连接，错误帧为可重试的 `HELLO_TIMEOUT`，关闭码仍是 `4001`。一个字节都没来的连接仍按配置的 `helloTimeoutMs` 关闭，不把空连接占到 60 秒。

hello 完成、状态离开 `awaiting_hello` 后拆掉这个收包监听。认证失败、主动关闭的清理路径保持现状。

`hello.ack.webrtcEnabled`：协商结果里还有 `transport.lan`、`transport.p2p` 或 `transport.turn` 时为 true。没配 TURN 时 `transport.turn` 不会出现在协商集合里，但 LAN/P2P 仍为 true；客户端在 `webrtcEnabled === false` 时才会放弃 ICE、只走 Relay。没配 TURN 且仍有直连能力时，回退等待用 `DIRECT_ONLY_WEBRTC_FALLBACK_TIMEOUT_MS`（3 秒）。配了 TURN 时仍用 `WEBRTC_FALLBACK_TIMEOUT_MS`（12 秒）。心跳仍看积压和 `lastProgressAt`，这条不改。

## 需求 2 和 3：摘要快照，再按块补正文

### 框架接口

DSH 插件新增一次调用的 `session/outline`，专门给 App 拉框架。它不转发给本地 Harness。插件自己用现有的 `session/page`（更早一页）或一次内部的 `session/follow` 读出完整记录，算完 `followSnapshotHash`，再把框架发回手机。本地 Harness 的请求里没有新字段。

`session/follow` 和 `session/page` 保持现在的完整快照，给旧客户端和实时增量用。新客户端打开页面时不靠这两条拿历史正文。框架上屏后，新客户端再打开 `session/follow`，并带上框架响应里的 `resume`。哈希相同就只收到现有的 `unchanged` 桩和之后的实时增量，历史正文不会再走一遍中继。

### 摘要投影

投影只发生在 `session/outline` 的响应里。`session/bodies` 返回的是对应行的原文。

- 用户消息和助手可见正文原样保留。
- 已结束的思维链、工具调用、工具结果：正文换成一行摘要。先把空白折成单行，再截到 120 个字符。工具行保留工具名和完成状态。
- 仍在输出的那一轮留在 `session/follow` 的实时增量里，框架接口不把它收成摘要。
- 摘要行带稳定引用 `{ seq, index }`，供后面按条取回正文。

页面在这份摘要快照应用到消息列表时就算打开。正文下载不挡这个状态。

### 和现有缓存游标的关系

`resume.hash` 仍是摘要之前的 `records + header`。哈希相同则继续发现在的 `unchanged` 桩，手机画本地缓存。

哈希不同且客户端带了合法 `cursor` 时，摘要快照只带 `seq > cursor` 的记录，并带上新的完整哈希。游标之前有过改写时，这次对不上的旧行留在本地缓存里，直到用户清缓存或重新全量打开。没有 `cursor` 时发送现在这种窗口的摘要版。

### 正文块

新端点 `session/bodies`。请求是会话地址加上一组 `{ seq, index }`，一组最多 4 条，合计正文不超过 64 KiB。插件优先从这次 `session/outline` 读到的原始记录里取；不在内存里时按该 `seq` 向本地 Harness 再读一条。响应只含这些引用的正文。

手机在摘要上屏后，从最新一条已结束的摘要往旧排一个队列，同一时间只飞一个请求。用户展开某一条时，把该条插到队列最前；正在飞的那一组让它完成，下一组从这一条开始。失败时留下摘要，会话保持打开，再次展开会重新请求。到达后只替换对应消息的思维链或对应工具行的正文，不重排已有消息。

Codex 工具现有的 `dsh/historyDetail` 留着。Harness 这条新路径补上思维链和尚未拆出的工具正文。

## 需求 4：后台写入同一份缓存

Android 前台服务在连接期间本来就留着进程，重连计时也已经跨后台保持。这里不新开缓存，不改 `transportPreference`。

已打开会话的增量仍走现在的 reducer。列表变化时继续 `saveSessionMessagesSnapshot`。follow 游标前移时同时 `saveFollowResume`，这样下次打开能从游标之后接，而不是只靠第一次打开时写的哈希。进入后台时立刻把这份缓存 flush 到现有的 `remote-browse.enc`。后台期间连接断开只停接收，不删除该文件。

回到前台仍先 `resumeConnection`，再画缓存，然后按需求 2 从游标之后补。iOS / Harmony 进程被系统挂起后无法继续收包，进入后台时的那次 flush 仍然执行。

## 接口

`hello.ack` 字段不变。`webrtcEnabled` 跟协商到的直连能力走，不跟 TURN 是否配置走。

`session/outline` 是插件自己实现的一次调用：

```ts
request: {
  address: SessionAddress
  maxMessages?: number
  beforeSeq?: number
  resume?: { hash: string; cursor: number }
}
response: {
  type: 'snapshot'
  records: unknown[]
  cursor: number
  throughSeq: number
  hasMore: boolean
  snapshotHash: string
  unchanged?: true
}
```

`records` 里只有框架。`snapshotHash` 是投影前完整 `records + header` 的哈希，供随后的 `session/follow` 复用现有 `resume`。

`session/bodies`：

```ts
request: {
  address: SessionAddress
  items: Array<{ seq: number; index: number }>
}
response: {
  bodies: Array<{ seq: number; index: number; text: string }>
}
```

本地 Harness 看不到 `session/outline` 和 `session/bodies`。插件读历史时仍用它现有的 `session/page` 与 `session/follow`。

## 测试

- 服务器：收包后续期；满 60 秒返回可重试 `HELLO_TIMEOUT`；静默连接仍按配置超时；没配 TURN 但协商到 LAN 或 P2P 时 `webrtcEnabled` 为 true，回退 3 秒；只剩 relay 时为 false；配了 TURN 时为 true 且回退仍是 12 秒。
- 插件：`session/follow` 与 `session/page` 的快照与现在一致；`session/outline` 只含框架，已结束思维链和工具正文为一行且不超过 120 字；哈希相同仍是 `unchanged`；`session/bodies` 只返回请求的正文。
- 客户端：摘要上屏即离开加载态；队列从新到旧；展开插到下一组最前；失败留摘要；正文只替换那一行。
- 后台：进入后台会 flush；断线后缓存文件还在；传输偏好值不变。

## 发布

不打 `v*` 标签，不发 npm。插件版本号等要做安装包时再抬到高于官方 `0.6.9`。服务器改动只在需求 1，推到 fork `main` 后才会重建镜像。
