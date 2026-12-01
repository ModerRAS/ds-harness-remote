# 技术方案

对应 `specs/media-cache/requirements.md`。不新增 RPC，不改 Noise、中继帧和 `session/attachment`、`workspaceFiles/*` 的请求形状。桌面端 DSH 自己的渲染器不在本仓库里，Host 只保证同一编号在重连后还能读到。

## 架构

```mermaid
sequenceDiagram
  participant View as 图片或文件视图
  participant Cache as 本机加密媒体缓存
  participant Host as Remote Host
  View->>Cache: 按浏览范围 + 会话 + 稳定键读取
  alt 命中且身份未变
    Cache-->>View: 已校验字节，立即绘制
  else 未命中或文件身份已变
    View->>Host: 现有 session/attachment 或 workspaceFiles 读取
    Host-->>View: 字节，或明确拒绝
    View->>Cache: 只在校验成功时写入
  end
  Note over View: 重连不清除已绘制的字节
  Note over Host: ACP/CodeX 编号是内容哈希；消息文件索引空了就回看该会话日志
```

| 层 | 改什么 |
| --- | --- |
| `packages/app-core` | 独立的加密媒体缓存；图片和文件预览先读缓存；重连不抹掉已显示内容；文件大小不再按连接代次作废 |
| `apps/harmony` | 同一套键。成功字节留下；新连接清掉空结果和「已尝试」标记 |
| `packages/plugin` | ACP / CodeX 附件编号改为内容哈希；消息文件索引缺失时只扫描该会话日志 |

浏览快照继续剥掉 `data:` URI。图片字节不进那份有 1.5M 字符上限的消息 JSON，避免一次快照把缓存和正文绑死。

## 缓存键

浏览范围沿用 `browseScope`：服务器、账号、主机 `deviceId` 与 `identityKey`。

| 种类 | 键 | 何时算同一份 |
| --- | --- | --- |
| 会话图片、消息图片 | `scope + sessionId + attachmentId` | 编号相同即同一份。官方 Harness 用日志里的编号；CodeX / ACP 用下面的内容哈希 |
| 消息附件 | `scope + sessionId + sha256 + 文件名` | 路径里的内容哈希，不用连接编号 |
| 工作区文件 | `scope + sessionId + 规范化路径 + 字节数 + mtime` | 路径相同但大小或修改时间变了，就是新文件 |

工作区路径只做现有的 Host 路径规范化，不接受 URL、NUL 和越界段。缓存记录另存「该路径最近一次成功身份」，断线时用它直接画；连上之后先 `stat`，身份相同则不再读正文。

## 客户端存储

新文件与浏览快照分开，例如 `remote-media.enc`，用现有 `encryptFrame` / `decryptFrame` 和设备上的浏览密钥，AAD 用独立字符串 `dsh-remote-private-media-v1`。媒体文件损坏只导致未命中，不影响消息快照。

单条不超过现有预览上限（图片和文本 8 MiB，PDF 16 MiB，与 `MAX_PREVIEW_BYTES` / `MAX_PDF_PREVIEW_BYTES` 一致）。总容量 64 MiB，按最近最少使用淘汰。超过上限的对象不写入。

记录里只放校验后的媒体类型、字节数、可选宽高、工作区身份和正文。写入前走现有的图片魔数与尺寸校验；文本、PDF、Office 结果走现有预览器的校验。解密失败、校验失败的条目删除。

负缓存不落盘。传输失败、超时、连接被替换不写入。主机明确「不属于此会话 / 不存在」只留在当前连接的内存里，用户点重试或浏览范围变化时丢掉。换主机或换账号时，查找自然落空；淘汰只在容量满或条目损坏时进行，不在重连时整表清空。

`ChatImageView` 把上一张已校验 URI 留在组件状态里，键是 `sessionId + attachmentId`，没有附件编号时用工作区路径。加载器身份变化时不先 `setResult(undefined)`。新读取成功后再替换；失败且已有图片则保持。

`sessionChatImageLoader` 的顺序：已有合法 `data:` URI 则校验并写入缓存；否则读持久缓存；只有缓存没有时才向当前连接读取。连接代次不一致时不得把已有缓存判废。向主机读取时仍要求当前连接和当前会话，避免把字节写到另一个会话名下。

`FileStatCache` 的键改为 `scope + sessionId + 路径`。同一主机重连不调用 `clear()`。`disconnect()` 和切换主机时清空。传输失败不记为 `missing`。`SubmittedFileStack` 在 `connected` 变为 false 时不清空已经解析的大小。

`WorkspaceFileViewer` 打开时先画缓存。依赖里不把连接代次当作「必须重读并先清空」的条件。连上之后按需求 3 做身份复核。

鸿蒙沿用 `attachmentId → 字节` 的内存表，并把成功结果写入应用沙箱里的有界加密文件，键与上表相同。`teardownConnection()` 不再把成功结果清掉。新连接建立时清空 `fetchedAttachments` 和空字符串条目，保留非空字节。历史折叠之后仍用 `imageFor` 填回。

## Host

ACP 与 CodeX 的内存表仍可以在虚拟会话关闭时清空。编号稳定之后，下一次 `session/attachment` 会按同一编号从历史装回。

ACP 编号：

```text
agy-image:sha256:<64位小写十六进制>.<ext>
```

摘要是规范 base64 解码后的原始字节。`jpg` / `png` / `webp` / `gif` 仍由媒体类型决定。实时 `session/prompt` 和 `history-events` 回放调用同一个函数。`startsWith('agy-image:')` 的归属检查保持不变。

CodeX 编号：

```text
codex-image:sha256:<64位小写十六进制>
```

不再使用 `hash(attachmentSeed:index)`。`hydrateImageAttachments` 走同一投影函数，因此重连后的编号和客户端缓存一致。其他会话的编号仍然拒绝。

消息文件：`resolveMessageFilePayload` 在索引未命中、且路径通过现有 `isMessageFilePath` 时，用与 `findSessionAttachmentReference` 相同的有界方式读取该会话的 `session/events` 和 `session/page`（最多 10 页、每页 200 条），只 `observe` 日志里的文件附件，然后再查索引。仍然没有则 `WORKSPACE_PATH_DENIED`。随后的 `lstat`、字节数一致、realpath、拒绝符号链接保持现状。同一次桥接生命周期内，扫过的会话不再重复扫描。

## 测试

按仓库测试政策，只测行为，不测文案和像素。

- 相同字节得到相同 ACP / CodeX 编号；不同字节不同；实时投影与历史回放一致。
- 虚拟会话关闭后，用原编号仍能取回属于该会话的图片；其他会话的编号被拒绝。
- 消息文件索引清空后，日志里有的引用能读到，日志里没有的路径被拒绝，大小不符被拒绝。
- 客户端：同一键在代次变化后命中；传输失败不落盘；明确拒绝可被重试清掉；另一浏览范围不命中；超限不写入；损坏密文当作未命中。
- 文件大小：同一主机重连保留成功结果；传输失败不记成缺失。

## DSH 桌面

官方渲染器不在本仓库里。它通过插件换上的 Gateway 读 `session/attachment`，通过 `fileviewer.*` 读文件。缓存放在 `ClientModeRuntime` 里，按 `deviceId` 分开，和历史快照缓存一起活过 `RemoteClientCore` 替换。

`disconnectRemote()` 之后，只有 `session/attachment` 仍转给断开前的 Gateway。Gateway 先向主机读；传输失败就交回缓存；主机明确拒绝才删缓存。`session/page`、`session/history` 和 `session/follow` 里带正文的图片顺便写入同一缓存，这样官方界面第一次只靠内联字节看过图，重连后再按编号来取也能命中。

文件预览按路径记住 `stat` 和分片。新的 `stat` 若字节数或修改时间变了，丢掉旧分片。`clearClientAuthorization()` 和运行时关闭会清空，重连不会。

## 不改的部分

`session/attachment` 与工作区读取的请求和响应不增字段。官方 Harness 已经持久化的图片编号保持原样，客户端直接拿它当键。预览体积上限、允许的媒体类型、会话归属检查都不放宽。
