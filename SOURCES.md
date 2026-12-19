# 源码导读

**简体中文** | [English](./SOURCES.en.md)

读完概念后想核对“代码里到底是不是这么写的”，可以按下面这张表直接定位仓库中的实现文件和对应测试。

## 分层一览

本仓库参照 `pi-mono` 的单向分层哲学，按职责由底向上拆成五包四层：

0. **`packages/stream/`（L0）**：零 DOM/Node 全局依赖的同构双工模型流底座（`EventStream`、`DuplexProviderPort`、保护前缀 KV 缓存的 `CascadedDuplexProvider`、`VllmOmniProvider`、`GeminiLiveProvider`、`DashScopeOmniProvider`、`MockDuplexProvider`）。
1. **`packages/duplex-core/`（L1）**：零第三方依赖的通用双工微内核。不知道浏览器、DOM 或具体模型协议，只管 `epoch`、`TimelineLedger`、三种投递方式、逐字符行解析器、三平面扩展接口（`pi.on` + `pi.observe` + `watch()`）、可组合 `VerbMask` 与追踪 Span。
2. **`packages/protocol/`（L2）**：浏览器领域的 `DuplexAgent`、同构会话协调器 `HostSessionCoordinator`、单表 `BUILTIN_BROWSER_VERBS`、`norm1000` 坐标换算、画面过期拦截 `DisplayFrameFence`、虚拟文件系统 `VFS`、`ToolReceipt` 闭环以及默认扩展组合。
3. **`packages/omni-gateway/`（L3）**：WebSocket / HTTP 双工网关、鉴权 WS 控制面、`.ts` / `.mjs` 扩展自动发现与零临时文件加载器、TypeScript SDK、YAML 工作流与 MCP 服务。
4. **`packages/chrome-extension/`（L3）**：Chrome Manifest V3 侧边栏与内容脚本，复用 `@openskydive/stream` 与 `HostSessionCoordinator`，负责 CDP 截屏、9 步无障碍树提取、双光标移动、逐字输入、Shadow DOM 视觉标注与倒计时确认环。

## 按问题查源码

| 你想核验的机制 | 核心实现入口 | 对应测试文件 | 手册章节 |
| :--- | :--- | :--- | :--- |
| **`epoch`、`generation` 与三种输入（`coSpeak` / `steer` / `followUp`）** | [`packages/duplex-core/src/kernel.ts`](../packages/duplex-core/src/kernel.ts)（`advanceEpoch`、`deliverIntent`、`drainFollowUps`） | [`packages/duplex-core/test/duplex-core.test.ts`](../packages/duplex-core/test/duplex-core.test.ts) | [第一章](./01-from-turns-to-streams.md) |
| **双工事件总线 `DuplexBus` 与跨领域复用** | [`packages/duplex-core/src/bus.ts`](../packages/duplex-core/src/bus.ts) | [`packages/duplex-core/test/duplex-core.test.ts`](../packages/duplex-core/test/duplex-core.test.ts) | [第一章](./01-from-turns-to-streams.md)、[循环工作原理](./agent-loop.md) |
| **双端同构会话协调器 `HostSessionCoordinator` 与补偿型脚手架开关** | [`packages/protocol/src/host-session.ts`](../packages/protocol/src/host-session.ts)、[`packages/protocol/src/duplex-extensions.ts`](../packages/protocol/src/duplex-extensions.ts)（`uiGroundingScaffoldExtension`） | [`packages/protocol/test/duplex-agent.test.ts`](../packages/protocol/test/duplex-agent.test.ts) | [循环工作原理](./agent-loop.md) |
| **200ms 子句切分与“不对 / 停一下”语音急停检测** | [`packages/protocol/src/co-speech.ts`](../packages/protocol/src/co-speech.ts)（`CoSpeechClauseDetector`、`isSemanticAbortUtterance`） | [`packages/protocol/test/protocol.test.ts`](../packages/protocol/test/protocol.test.ts) | [第一章](./01-from-turns-to-streams.md) |
| **静态帧 FNV-1a 指纹去重与画面过期围栏 `DisplayFrameFence`** | [`packages/protocol/src/timing.ts`](../packages/protocol/src/timing.ts)、[`packages/protocol/src/fence.ts`](../packages/protocol/src/fence.ts) | [`packages/protocol/test/protocol.test.ts`](../packages/protocol/test/protocol.test.ts) | [第二章](./02-observation-and-context.md) |
| **三层上下文（`32 KiB` 环境说明书、`#序号` 确认账本、乐观锁 `VFS`）与四类慢动作背压法则** | [`packages/protocol/src/prompt.ts`](../packages/protocol/src/prompt.ts)（`buildSessionApplicationContext`、`buildBatchTruncationRecoveryPrompt`）、[`packages/protocol/src/host-session.ts`](../packages/protocol/src/host-session.ts)、[`packages/chrome-extension/src/cdp-controller.ts`](../packages/chrome-extension/src/cdp-controller.ts) | [`packages/protocol/test/protocol.test.ts`](../packages/protocol/test/protocol.test.ts) | [`design.md`](../design.md)、[第五章](./05-observability-and-eval.md) |
| **9 步无障碍树分层锚点提取与同音词拼音纠偏** | [`packages/protocol/src/ax-pruner.ts`](../packages/protocol/src/ax-pruner.ts)、[`packages/protocol/src/co-speech.ts`](../packages/protocol/src/co-speech.ts) | [`packages/chrome-extension/test/`](../packages/chrome-extension/test/) | [第二章](./02-observation-and-context.md) |
| **密码页 / 无痕窗口遮蔽 `vaultShieldExtension`** | [`packages/protocol/src/prompt.ts`](../packages/protocol/src/prompt.ts)（`checkForbiddenTarget`）、[`packages/protocol/src/duplex-extensions.ts`](../packages/protocol/src/duplex-extensions.ts) | [`packages/protocol/test/protocol.test.ts`](../packages/protocol/test/protocol.test.ts) | [第二章](./02-observation-and-context.md) |
| **会话内虚拟文件系统 `VFS` 与不堵流的窗口压缩 `/compact`** | [`packages/protocol/src/vfs.ts`](../packages/protocol/src/vfs.ts)、[`packages/protocol/src/context-window.ts`](../packages/protocol/src/context-window.ts) | [`packages/protocol/test/protocol.test.ts`](../packages/protocol/test/protocol.test.ts) | [第二章](./02-observation-and-context.md) |
| **逐字符行解析器（`<think>` 剥离、`CRLF`、代理对守卫、`begin`/`delta`/`ready`/`cancelled`）** | [`packages/duplex-core/src/stream-parser.ts`](../packages/duplex-core/src/stream-parser.ts)、[`packages/protocol/src/dsl.ts`](../packages/protocol/src/dsl.ts) | [`packages/duplex-core/test/duplex-core.test.ts`](../packages/duplex-core/test/duplex-core.test.ts)（含 1,000 种子随机分块测试） | [第三章](./03-streaming-actions.md) |
| **34 个内置动作语法、提示词生成与受限解码 EBNF** | [`packages/protocol/src/dsl.ts`](../packages/protocol/src/dsl.ts)、[`packages/protocol/src/prompt.ts`](../packages/protocol/src/prompt.ts) | [`packages/protocol/test/protocol.test.ts`](../packages/protocol/test/protocol.test.ts) | [第三章](./03-streaming-actions.md) |
| **三平面扩展接口（`pi.on` / `pi.observe` / `watch()`）、快捷键、动态切模型、可组合 `VerbMask` 与 `registerVerb`** | [`packages/duplex-core/src/types.ts`](../packages/duplex-core/src/types.ts)、[`packages/protocol/src/duplex-agent.ts`](../packages/protocol/src/duplex-agent.ts) | [`packages/duplex-core/test/duplex-core.test.ts`](../packages/duplex-core/test/duplex-core.test.ts) | [第四章](./04-extensions.md) |
| **`package.json` `"openskydive"` 插件包清单、零 `eval` 声明式扩展（`.ext.json`）与 `.ts` 热重载** | [`packages/omni-gateway/src/extension-loader.ts`](../packages/omni-gateway/src/extension-loader.ts)、[`packages/protocol/src/declarative-extension.ts`](../packages/protocol/src/declarative-extension.ts) | [`packages/omni-gateway/test/gateway.test.ts`](../packages/omni-gateway/test/gateway.test.ts)、[`packages/protocol/test/duplex-agent.test.ts`](../packages/protocol/test/duplex-agent.test.ts) | [第四章](./04-extensions.md) |
| **四个可直接运行的单文件扩展示例** | [`examples/extensions/pin-compare-extension.mjs`](../examples/extensions/pin-compare-extension.mjs)、[`deferred-verbs-extension.ts`](../examples/extensions/deferred-verbs-extension.ts)、[`guide-mode-extension.mjs`](../examples/extensions/guide-mode-extension.mjs)、[`flight-recorder-extension.mjs`](../examples/extensions/flight-recorder-extension.mjs) | [`packages/omni-gateway/test/gateway.test.ts`](../packages/omni-gateway/test/gateway.test.ts) | [第四章](./04-extensions.md) |
| **按 `epoch` 串联的 `DuplexSpanRecord`、Perfetto 火焰图导出与物理回执 `motor_ack`** | [`packages/duplex-core/src/spans.ts`](../packages/duplex-core/src/spans.ts)（`formatPerfettoTraceJson`）、[`packages/protocol/src/duplex-extensions.ts`](../packages/protocol/src/duplex-extensions.ts)（`causalSpanExtension`） | [`packages/duplex-core/test/duplex-core.test.ts`](../packages/duplex-core/test/duplex-core.test.ts) | [第五章](./05-observability-and-eval.md)、[循环工作原理](./agent-loop.md) |
| **仓库目录导航 `AGENTS.md` 与架构防退化准则 `design.md`** | [`AGENTS.md`](../AGENTS.md)、[`design.md`](../design.md) | [`packages/protocol/test/duplex-agent.test.ts`](../packages/protocol/test/duplex-agent.test.ts) | [循环工作原理](./agent-loop.md) |
| **Chromium MV3 独立 DOM 验收与端到端评测** | [`benchmarks/run-eval.mjs`](../benchmarks/run-eval.mjs)、[`benchmarks/hupu-explore-eval.mjs`](../benchmarks/hupu-explore-eval.mjs)、[`benchmarks/duplex-extension-live-eval.mjs`](../benchmarks/duplex-extension-live-eval.mjs) | `pnpm eval:fast`、`pnpm eval` | [第五章](./05-observability-and-eval.md) |

[返回目录](./README.md)
