# 实施计划

对应 `specs/media-cache/requirements.md` 与 `specs/media-cache/design.md`。不新增 RPC，不改 Noise 和现有请求形状。确认本计划之前不改实现。

- [x] 1. 抽出 ACP / CodeX 的内容哈希编号
- 在 `packages/plugin` 增加一个函数：规范 base64 解码后做 SHA-256，ACP 编号为 `agy-image:sha256:<hex>.<ext>`，CodeX 编号为 `codex-image:sha256:<hex>`。
- 实时 prompt 与历史回放都调用它，去掉 `crypto.randomUUID()` 和 `emittedCount` 编号，也去掉 `hash(attachmentSeed:index)`。
- 虚拟会话关闭后，`session/attachment` 仍按该编号从该会话历史装入；其他会话拒绝。
- 补插件测试：同字节同号、异字节异号、实时与回放一致、关连接后再读、跨会话拒绝。
- _需求: 5.1，5.2，5.3，5.4，5.5

- [x] 2. 消息文件索引缺失时回看该会话日志
- `resolveMessageFilePayload` 未命中时，只扫描该会话的 `session/events` 与最多 10 页 `session/page`，用现有 `observe` 重建引用。
- 日志没有该 `sha256` 和文件名、大小不符、符号链接或越界时仍拒绝。
- 同一次桥接里同一会话只扫描一次。
- 补插件测试覆盖命中、未引用拒绝和大小不符。
- _需求: 6.1，6.2，6.3，6.4

- [x] 3. 增加与消息快照分离的加密媒体缓存
- 在 `packages/app-core` 用现有浏览密钥和独立 AAD 写 `remote-media.enc`。
- 键按设计文档的三种：附件编号、消息文件哈希、工作区路径加字节数和修改时间。
- 单条遵守现有预览上限，总容量 64 MiB，LRU。校验失败、解密失败的条目删除。传输失败不写入。
- 不把正文放进 `sanitizeCachedMessage` 的消息快照，也不打日志。
- 补测试：同范围重连命中、换主机不命中、损坏密文未命中、超限不写入、传输失败不落盘。
- _需求: 2.1，2.2，2.3，2.4，2.5，2.6，7.1，7.2，7.3

- [x] 4. 图片视图先画缓存，重连不抹掉
- `sessionChatImageLoader` 先读持久缓存，再向当前连接读取。代次不符时不得丢弃缓存命中。
- `ChatImageView` 在加载器变化时保留上一张已校验图片；读取成功才替换；断线失败保持原图；主机明确拒绝才撤下。
- 明确拒绝只留在当前连接内存，手动重试或范围变化时再读。
- 补加载器测试，不写界面文案测试。
- _需求: 1.1，1.2，1.3，1.4，1.5，2.2，4.1，4.2，4.3

- [x] 5. 文件预览和文件大小跨同一主机重连
- `WorkspaceFileViewer` 先画缓存；连上后按大小和修改时间决定是否重读正文；断线时不把预览收成错误页。
- `FileStatCache` 改为 `scope + sessionId + 路径`。同一主机重连不清空成功结果；传输失败不记为缺失；`disconnect` 和切换主机时清空。
- `SubmittedFileStack` 在连接闪断时不把已解析的大小清成空。
- 补缓存与 stat 测试。
- _需求: 3.1，3.2，3.3，3.4，3.5，3.6，3.7

- [x] 7. DSH 桌面按主机留下附件和文件预览
- `RemoteMediaCache` 按 `deviceId` 放在客户端运行时里，重连和更换 `RemoteClientCore` 时不丢。
- `session/attachment` 成功写入；历史和 follow 里的内联图片一并写入。传输失败交回缓存；明确拒绝删除。
- `disconnectRemote()` 仍把 `session/attachment` 交给断开前的 Gateway，其它调用保持 `remote/disconnected`。
- `fileviewer.stat` / `fileviewer.readRange` 按路径、大小和修改时间缓存；换主机、退出远程和关闭运行时时清空。
- 补 Gateway 与缓存测试。官方 Harness 图片编号不改。
- _需求: 8.1，8.2，8.3，8.4，8.5，8.6

- [x] 6. 鸿蒙使用同一套键，并放行断线时的失败
- 成功字节写入沙箱中的有界加密文件；`teardownConnection` 不清除成功结果。
- 新连接建立时清空空结果和 `fetchedAttachments`，附件编号不变时 `imageFor` 继续返回已有字节。
- 历史重新折叠后用缓存填回图片，而不是等用户点重试。
- _需求: 4.4，2.3，1.4
