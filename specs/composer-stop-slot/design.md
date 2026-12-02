# 技术方案

对应 `specs/composer-stop-slot/requirements.md`。停止和发送的分工只改手机输入栏的布局，不改发送、排队、打断或停止的协议。

## 架构

Android 与 iOS 共用 `packages/app-core` 的输入栏。DS-Bot 用同一个 `ChatComposer`。Harmony 不引用这些组件。

```mermaid
flowchart LR
  subgraph row [输入卡片上方]
    stop[停止回复]
  end
  subgraph card [输入卡片]
    plus[+]
    input[输入]
    send[发送]
  end
  stop --> card
```

输入区贴在屏幕底部。停止条插在卡片上方，多出来的高度向上撑开，发送圆钮留在卡片右下角。

| 位置 | 改什么 |
| --- | --- |
| `composer-gate.ts` | `composerActionLayout`：末位永远是 `send`；回复或主机命令进行时 `stopRow` 为真 |
| `composer.tsx` | 末位只渲染发送。停止条在卡片外，文案用现有 `chat.stop` |
| `expanded-composer.tsx` | 底栏左侧停止、右侧发送。进行中的主机命令同样显示停止 |
| `chat-screen.tsx` | 展开输入传入 `commandRunning` |
| `styles.ts` | 停止改为靠左的胶囊，去掉和发送同形的圆钮样式 |

列表底部的「正在生成」状态不改。`sendDisabled` 仍由调用方计算：没有可发送内容时发送钮可见且不可用；有内容时仍走现有排队或打断。

## 点按

发送钮始终调用 `onSubmit`，不挂 `onStop`。草稿清空后它变为不可用，连点的第二下落在同一颗钮上，不会停止。

停止钮在另一行，`hitSlop` 不向下延伸。停止请求未确认时该钮不可用，并显示进行中。

## 测试

`composerActionLayout` 在 `chat-quote-and-composer.test.ts` 覆盖空闲、正在回复、正在执行主机命令。布局和文案不另写渲染测试。
