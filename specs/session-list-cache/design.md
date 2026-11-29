# 技术方案

对应 `specs/session-list-cache/requirements.md`。只改 DSH 插件进程内的 Harness `session/list`。手机、协议和 Server 不改。对外仍是现在过滤之后的那份列表。

## 架构

缓存属于插件进程，不属于某条远端连接。现读和 `$events` 用一枚专用的只读 owner Peer，连接断开或单次 RPC 超时都不取消它。

```mermaid
sequenceDiagram
  participant Phone
  participant Bridge as HarnessRemoteBridge
  participant Catalog as 进程内目录
  participant DSH as 官方 Gateway
  Phone->>Bridge: session/list
  Bridge->>Catalog: 读取全部行
  alt 目录有效
    Catalog-->>Bridge: 内存中的行
  else 正在现读或尚未读取
    Catalog->>DSH: session/list（专用 Peer，不绑这条连接）
    Note over Phone,Bridge: 连接失败或 60 秒超时只结束这次调用
    DSH-->>Catalog: 官方会话行
    Catalog->>Catalog: 套上现读期间缓冲的事件后再发布
  end
  Bridge->>Bridge: 按现有规则裁剪后返回
  Bridge-->>Phone: 与现在相同形状的列表
  DSH-->>Catalog: $events added / updated / removed / status / activity
  Catalog->>Catalog: 改同一份内存目录
```

| 位置 | 改什么 |
| --- | --- |
| `packages/plugin/src/session-list-cache.ts` | 新的进程内目录：一次现读、事件更新、失效 |
| `packages/plugin/src/service.ts` | 创建这份目录，随插件启动和关闭 |
| `packages/plugin/src/harness-remote-bridge.ts` | 业务 `session/list` 改读目录，返回前仍走现有过滤 |
| `packages/plugin/src/workspace-upload-authority.ts` | 查会话工作区根时读这份未裁剪的目录 |
| `packages/plugin/tests/session-list-cache.test.ts` | 现读合并、连接取消、事件更新和失效 |

`__remoteCapabilityProbe` 仍由 `service.ts` 直接发给 Gateway。`$events` 首帧不可用时，`canUseIdleRemoteEvents` 里那次确认 API 是否存在的 `session/list` 也继续直接发给 Gateway，不进入这份目录，避免一次探测触发冷扫描。

## 需求 1：一份内存目录

`HarnessSessionCatalog` 放在 `RemoteHostService` 上，整个进程一个。内部用 `Map<sessionId, row>` 保存官方返回的行，并保留官方数组的顺序。

`read(caller?)` 的规则：

- 目录已发布：立刻返回当前行的浅拷贝。
- 已有现读：调用方等待同一次 Promise，不再 `dispatch`。
- 没有现读：用目录自己的 Peer 发 `session/list`，参数是 `{ args: { _request: {} } }`。成功后发布；失败则不发布，下一次 `read` 可以再现读。

没有 `createPeer` 时不建缓存，`session/list` 保持现在的按调用现读。目录只活在这个对象里，不写文件，不写 DSH SessionStore。插件 `stop` 时中止现读并丢掉引用。

## 需求 2：读出之后再过滤

目录里保存官方 Peer 返回的全部行，包含它已经按可见性筛过的结果。调用方拿到行之后再过滤。

- 手机和远程工具的 `session/list`：`HarnessRemoteBridge` 取完全部行，包回现在的 `{ ok: true, value: { items } }`，然后照旧执行 `filterSessionListProjections`。超过 2048 行时丢掉子会话、只留最新根会话、裁剪投影、抬回标题，这些都留在这条出站路径上。
- 上传解析工作区根：在未裁剪的行里按 `sessionId` 找 `cwd`。这样被 2048 行预算裁掉的会话仍能解析根目录。
- 远程工具按工作区成员过滤的逻辑留在 `remote-session-tools.ts`。它拿到的仍是桥已经过滤过的列表，再按工作区成员留下根会话。

## 需求 3 和 4：本机事件维护，对不上就丢弃

目录启动时用 `localGateway.createPeer({ interactions: 'none' })` 建一枚只读 Peer，打开 `$events`。这枚 Peer 不回答审批，也不复用连接上的 Peer。`interactions: 'none'` 建不出来时不发布目录。

只有收到 `type: 'ready'` 才算事件已接上。现读成功后，若此时事件未接上，这次结果只返回给调用方，不发布为目录。

事件接上之后：

| 事件 | 目录动作 |
| --- | --- |
| `api-session/added`、`api-session/updated` | 摘要里有 `sessionId` 时插入或整行替换；新行加在末尾 |
| `api-session/removed` | 按 `sessionId` 删除 |
| `api-session/status` | 更新该行的 `running` |
| `api-session/activity` | 新时间更晚时更新 `updatedAt` |

归档、置顶、工作区成员不处理。

现读开始后到达的事件先进入缓冲。官方快照写入后，再按到达顺序套上这些事件，然后才发布。套完之后的事件直接改已发布的目录。

订阅结束、出错，或重连后迟迟没有新的 `ready`，就把目录标为无效并清空缓冲。下一次业务读取重新现读。订阅在插件进程内自行重试；重试成功前不发布旧行。

## 需求 5：对外形状不变

桥上的成功响应仍经过 `filterSessionListProjections`。手机 `hostDescribe` 继续调用 `session/list`，热目录时这次调用不再进入 DSH。

DSH 现读返回 `ok: false` 或抛错时，不发布目录，并把这次失败交给还在等待的调用方。不得用空 `items` 当作成功。

## 需求 6：连接失败不影响装载

现读的 `AbortSignal` 只跟目录对象绑定。调用方的连接 `lifetime`、断开、替换，以及桥上现有的 60 秒 `DEFAULT_CALL_TIMEOUT_MS`，都只结束该调用方的等待。

调用方取消或超时后，现读 Promise 继续。成功且事件仍接上时发布目录。下一次 `session/list` 若现读还在就等待它，若已发布就直接返回。因此手机第一次可能在自己的 RPC 超时里失败，同一次冷扫描不会被取消；下一次连接用已经装好的目录。

DSH 现读失败不发布。这和调用方取消分开：取消发生时现读仍在进行，DSH 失败时现读已经结束且目录保持空。

## 原版协议兼容

这是插件进程内的读取优化。线协议保持 [protocol.md](../../docs/protocol.md) 现有的 `harness.remote.call` + `session/list`。不升协议版本，不改 schema、`fixtures/`、Server、手机和 TUI。已退役的 ApiProxy 路径保持退役。

现有客户端继续发送整表请求。手机是 `{ args: { _request: {} } }`，桥的现有测试还有 `{ args: {} }`。这两种空请求都表示整表，由目录应答，响应仍经过现在的 `filterSessionListProjections`。字段、2048 行预算、投影裁剪、标题抬回和失败码都与现在相同。`remote.session.events.v1` 的含义不变：客户端仍可按该能力停止轮询；没有该能力的旧客户端继续按原间隔轮询整表，热目录时这些轮询不再进入 DSH。

官方 `session/list` 还有可选 `cursor`。带 `cursor` 或其他分页字段的请求原样交给 Gateway，不读目录，也不把这一页写入目录。整表目录只服务上面两种空请求。

事件更新只改目录里已有行的对应字段，或按事件摘要插入、删除行。未提到的字段留着。官方原顺序保留，新建行加在末尾；超过 2048 行时仍按现有规则用 `updatedAt` 取最新根会话。目录不新增客户端必须识别的字段或能力。

## 测试

在 `packages/plugin/tests/session-list-cache.test.ts` 用假的 Gateway 覆盖同一组场景，失败时报出场景名并继续同组：

- 第二次读取不再 `dispatch`；两个并发读取只 `dispatch` 一次。
- 调用方取消和超时后现读仍完成，随后的读取拿到这些行。
- 超过 2048 行时，桥的响应只留最新根会话，目录内部仍保留官方返回的全部行。
- `added`、`updated`、`removed`、`status`、更晚的 `activity` 改已发布的目录。
- 现读期间到达的事件在发布后仍然反映在目录里。
- 事件流结束会丢掉目录，下一次读取重新 `dispatch`。
- 事件尚未 `ready` 时，现读成功也不发布。
- DSH 失败不发布，下一次读取会再试。
- `__remoteCapabilityProbe` 不读目录也不写目录。
- 带 `cursor` 的 `session/list` 原样交给 Gateway，不读目录，也不写入目录。

不把会话标题、正文或投影写进日志。
