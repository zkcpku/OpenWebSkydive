# 从半双工 ReAct 循环到全双工神经总线：受 `pi` 启发的全双工 Agent 第一性原理设计

> **语言 / Language**：**简体中文** | [English](./DUPLEX_AGENT_PARADIGM.en.md)
>
> 本文档阐述 OpenWebSkydive 中全双工 Agent 内核与单文件扩展体系的工程哲学与分层实现：遵循 `pi-mono` 将通用内核（`pi-agent-core`）与领域实现（`pi-coding-agent`）解耦的设计，浏览器运行时 [`DuplexAgent`](../packages/protocol/src/duplex-agent.ts) 直接构筑于零依赖、与领域无关的纯双工微内核 [`@openskydive/duplex-core`](../packages/duplex-core/src/index.ts)（`DuplexKernelEngine` + `DuplexBus<TPercept, TAction>` + `PrefixVerbStreamParser` + `defineCoreExtension`）之上，同一微内核可直接驱动机械臂、语音终端或浏览器控制。

<div align="center">
  <img src="./assets/duplex-paradigm-zh.svg" width="100%" alt="半双工 ReAct 循环与全双工神经总线工程范式对比" />
</div>

### 全双工 Agent 架构与形式化理论文档系列（Documentation Series）

| 篇章 | 文档入口 | 核心内容与配图 |
| :--- | :--- | :--- |
| **总纲** | **[DUPLEX_AGENT_PARADIGM.md](./DUPLEX_AGENT_PARADIGM.md)**（当前文档） | 从 `pi` 半双工 ReAct 到全双工感觉—运动总线的第一性原理演进与单文件扩展示例 |
| **卷 01** | **[01-FORMAL-FOUNDATIONS.md](./01-FORMAL-FOUNDATIONS.md)** | 流转导自动机坍缩命题、`TTFMA` 首动作时延下界、换行前 Fitts 流水线重叠定理、动作嬗变代数与双维单调栅栏格 $(\varepsilon, g)$ 无僵尸副作用证明（含 `formal-stream-lattice-zh.svg`） |
| **卷 02** | **[02-STREAMING-DSL-AND-PARSER.md](./02-STREAMING-DSL-AND-PARSER.md)** | 无空格谐波短动词、34 指令分类表、100% 零正则 `O(1)` 增量自动机、任意字节 / `CRLF` / UTF-16 代理对分块同态性与动态 EBNF 合成（含 `dsl-parser-pipeline-zh.svg`） |
| **卷 03** | **[03-EXTENSION-ARCHITECTURE.md](./03-EXTENSION-ARCHITECTURE.md)** | 对标 `pi` Extension Architecture：包分层、20 项原语映射表、AST 虚拟模块 `.ts`/`.mjs` 加载器、异步预演录制器与 Fail-Closed 阀门隔离契约（含 `extension-hooks-lifecycle-zh.svg`） |
| **卷 04** | **[04-OBSERVABILITY-AND-VERIFICATION.md](./04-OBSERVABILITY-AND-VERIFICATION.md)** | 厂商中立因果纪元 `DuplexSpanRecord`（`preNewlineHeadStartMs`）、机械臂 / 语音编程 / 浏览器三领域内核同构性与四层验证金字塔 |

---

## 一、向 `pi` 致敬：半双工时代的第一性原理极简主义

Mario Zechner 的 [`pi` (`badlogic/pi-mono`)](https://github.com/badlogic/pi-mono) 之所以令人欣赏，在于它拒绝了复杂冗长的 Agent 框架包装，直接回到**半双工 ReAct 循环**的第一性原理：

1. **极简动作原语**：只给模型最正交的 4 个基础工具（`read`、`write`、`edit`、`bash`）与极短的系统提示词，不堆砌花哨的胶水层。
2. **显式上下文所有权**：会话状态透明可控，没有黑盒后台记忆改写。
3. **单文件自扩展（`ExtensionAPI`）**：任何插件只是一个简单的 `export default function (pi: ExtensionAPI) { ... }` 文件，支持命令发现与 `/reload` 热重载。

但如果我们翻开 `pi` 内核源码（`packages/agent/src/agent-loop.ts` 与 `packages/coding-agent/src/core/extensions/types.ts`），会看到以 `pi` 为代表的经典架构建立在一个**半双工离散时间本体论（Half-Duplex Discrete-Turn Ontology）**之上：

- **双层嵌套回合循环与排队转向**：因为半双工模型在解码时既“聋”又“盲”，`pi` 的 `runLoop` 必须维护 `while (true)`（排空 `followUpMessages`）与内层 `while (hasMoreToolCalls || pendingMessages.length > 0)`（排空 `steeringMessages`）两层循环——用户中途打字纠偏（`deliverAs: "steer"`）必须等到当前轮 `streamAssistantResponse` 与 `executeToolCalls` 跑完才能插入下一轮，扩展也必须靠 `event.streamingBehavior === "steer"` 特判跳过慢操作。
- **JSON 闭合屏障与截断全废风险**：模型必须输出完整的 JSON `Tool Call` 等待右花括号 `}` 闭合后由 TypeBox 校验；一旦遇到 `stopReason === "length"`（Token 截断），整批半成品 JSON 调用只能通过 `failToolCallsFromTruncatedMessage` 全部作废。
- **回合间隙的“时间冻结”钩子**：在离散回合间隙调用 `await pi.on("tool_call")`（如 `permission-gate.ts` 中的 `await ctx.ui.select()` 或 `timed-confirm.ts` 中的 `await ctx.ui.confirm(..., { timeout: 5000 })`）在半双工场景下完全自洽；但一旦搬到持续视听的全双工流上，任何 `await` 都会直接造成解码与音频流背压死锁。

---

## 二、当模型进入全双工：四个工程前提的根本翻转

当我们面对原生全双工多模态模型（如 `MiniCPM-o 4.5`、`Qwen3-Omni` 或通过语音期投机预热驱动的端侧 `Qwen3-VL-4B`）时，底层物理规律变了：

### 1. 不再由 Harness 切换 Input / Output：`Turn Loop` $\to$ `Sensory-Motor Bus`

在全双工模型中，**何时倾听、何时保持静默（`idle` / Learned Silence）、何时边听用户补充边移动鼠标**，已经在模型内部与流式状态中完成。外层 Agent 框架如果再包一层“等用户说完 $\to$ 锁住输入 $\to$ 等模型吐完 $\to$ 执行工具”的回合循环，反而把全双工模型强行降级成了对讲机。

因此，`DuplexAgent` 彻底取消了外层回合循环，代之以两条持续并发的单向通道构成的**感知-运动神经总线（Sensory-Motor Bus）**：

- **感知传入流 $S_{\text{in}}(t)$（Afferent Stream）**：持续汇入屏幕帧（`frame`）、音频流（`audio`）、实时语音转写（`speech_transcript`）、人类物理抢占信号（`human_nack`）以及异步动作的回流反馈（`feedback`）。
- **动作传出流 $S_{\text{out}}(t)$（Efferent Stream）**：模型生成的每一个字符增量立即流入增量解析器与运动阀门，驱动光标预飞、逐字键入与图层渲染，两者互不阻塞：$S_{\text{in}}(t) \parallel S_{\text{out}}(t)$。

### 2. 让输出尽可能快：`JSON Tool Call` $\to$ `前缀行式动词 DSL + O(1) 解析器`

JSON Tool Call 将模型视为“发 RPC 请求的客户端”，而全双工 Agent 的输出本质上是**神经运动脉冲序列（Motor Spike Train）**。使用真实 `Qwen3-VL-4B` BPE 分词器对 5 组高频原子动作（`click`、`move`、`type`、`scroll`、`idle`）实测对比如下：

| 动作编码形式 | 5 动作总 BPE Token 数 | `idle` 静默开销 | 首字符上屏前需解码 Token 数 (TTFMA) | 解析闭合屏障 |
| :--- | ---: | ---: | ---: | :--- |
| **OpenAI JSON `tool_call`** | `113 tok` (`1.0x`) | `15 tok` | `22 tok`（必须等末尾 `"}}` 闭合） | 需等待 `}` 闭合 |
| **极简 JSON (`{"tool":...}`)** | `61 tok` (`1.9x`) | `5 tok` | `11 tok`（必须等末尾 `"}` 闭合） | 需等待 `}` 闭合 |
| **Skydive 前缀动词 DSL** | **`31 tok` (`3.6x`)** | **`1 tok`** (`idle`) | **`4 tok`**（`text 算` 即上屏，无需等行尾） | `\n` 前即发 `begin`/`delta` |
| **单字符谐波短动词 (`c`/`m`/`t`/`s`/`.`)** | **`28 tok` (`4.0x`, `-75.2%`)** | **`1 tok`** (`.`) | **`4 tok`**（`t 算` 即上屏，提早 `5.5x`） | **`0.40 µs/行` (`250万 行/秒`)** |

在全双工范式下，**语法必须服从水流的速度**：
- **前缀动词行式 DSL 与单 Token 谐波短动词（Harmonic Short-Verbs）**：标准形式仅占 `6–9` 个 BPE Token（`click 420,310`、`pin 320,480 : MacBook Air`），高频运动热路径与自定义动词全面支持单字符/无空格谐波坐标——`m512,384`、`c420,310`、`tap420,310`、`dc300,200`、`pin320,480:note`、`t 算力租赁`、`s-320`、`k Enter`、`.`（单 Token 静默心跳），总解码体积压缩 **`75.2%`（`4.0x` 解码提速）**。
- **$O(1)$ 动词索引 + 全动词零正则扫描增量解析器（[`dsl.ts`](../packages/protocol/src/dsl.ts)）**：首词字符扫描直接分发到动词表与扩展自定义动词 `Map`，34 个内置动词（含 `scroll`、`box`、`circle`、`label`、`confirm`、`task`、`vfs` 等）与坐标对全部采用纯 ASCII 算术扫描（零正则分配），并具备零分配 `<think>...</think>` 任意单字节分块前瞻剥离；34 动词混合流吞吐 **`840,000+ 行/秒`（`1.18 µs/行`）**，谐波短动词吞吐 **`2,500,000+ 行/秒`（`0.40 µs/行`）**。
- **四阶段换行前流式触发（`begin -> delta -> ready -> cancelled`）**：当模型刚吐出 `c 420,310 `、`pin 320,480 :` 或 `confirm 3000 640,420 :`、**换行符 `\n` 尚未生成时**，解析器已发出 `op: "begin", previewTarget: {x, y}` 让浏览器光标提前飞向目标点；`text` / `t` 指令仅需吐出前缀即可通过 `op: "delta"` 边解码边打字（首个汉字落盘仅需 `4 tok`，比 JSON 整包闭合的 `22 tok` 提早 `5.5x` 触发物理动作）。

### 3. 插件与 Hook 的重构：`await Hook` $\to$ `Filter / Valve / Tap` 时间分层

这是全双工 Agent 与半双工 Agent 在插件机制上最本质的差异：

> **全双工第一定律：在运动传出流 $S_{\text{out}}(t)$ 上，任何插件严禁 `await`。**

如果在 `on("tool_call")` 里 `await` 一个网络请求或弹窗确认，后续正在流式生成的 Token、语音合成（TTS）与光标轨迹都会发生背压堆积，等到恢复时页面早已变化。因此，`DuplexExtension` 将原本混在一起的“异步生命周期钩子”按时间预算严格拆解为四个原语：

| 扩展原语 | 所在流向 | 耗时预算与执行契约 | 工程职责与典型场景 |
| :--- | :--- | :--- | :--- |
| **`bus.onPercept(filter)`** | 传入流 $S_{\text{in}}(t)$ | 同步 `< 1 ms`；返回 `null` 即刻丢弃 | **传入滤镜**：密码库/无痕页屏蔽（`vaultShield`）、FNV-1a 静态帧去重（`frameDedupe`）、同音词纠偏、「不对/停一下」`0 ms` 反射式打断（`bargeInReflex`） |
| **`bus.onImpulse(valve)`** | 传出流 $S_{\text{out}}(t)$ | **严格同步 `< 0.1 ms`**（返回 `Promise` 抛 `TypeError`；运行时异常按 Fail-Closed 拦截单条指令且不断流） | **传出阀门**：安全拦截（`block`）或**动作嬗变（`rewrite`）**——例如结账页不挂起流等待确认，而是把瞬时 `click 820,740` 实时改写为时间态指令 `confirm 4000 820,740` |
| **`bus.onVerbResult(mutator)` + `ctx.emitProgress`** | 反馈闭环 $S_{\text{out}} \to S_{\text{in}}$ | 链式同步脱敏/改写；返回 `null` 静默抑制回流 | **动作结果脱敏与流式进度回传**（对标 `pi` `afterToolCall` / `tool_result` + `onUpdate`）：多个插件顺序累积补丁、抹除敏感回执或异常兜底恢复；执行期 `ctx.emitProgress(...)` 严格受调用生命周期与 `(epoch, generation)` 围栏约束 |
| **`bus.tap(channel \| "*", fn)` + `causalSpanExtension`** | 旁路隔离通道 / 因果追踪 | `queueMicrotask` 异步调度 + `try/catch` 异常隔离 | **全通道旁路探针与厂商中立因果纪元 Span**（对标 `pi` `hooks.observe()` + `observability.md`）：零依赖输出 `DuplexSpanRecord`（以 `epoch` 为 `traceId` 取代 `turn_id` 树，精确采集换行前抢跑提前量 `preNewlineHeadStartMs`、动作嬗变与 Chrome CDP `motor_ack` 本体感觉），对主干流延迟影响严格为 **`0 ms`** |
| **`bus.registerVerb(spec)` / `ctx.registerVerb(spec)`** | 双向感觉—运动环 | 同步解析 `< 0.05 ms` + 主词/短别名先挂载者生效冲突规则（`verbConflicts`）+ `ctx.signal` 抢占中止 | **单行双向新动词、运行时动态挂载与串并控制**（对标 `pi.registerTool` 优先级冲突诊断、`dynamic-tools` 与 `executionMode`）：多扩展同名主词或短别名均按先加载者生效并记录 `verbConflicts`、扩展动词可覆写内置动词、运行时可按需挂载，且 `ctx.signal` 在 `preempt()` 或 `/reload` 瞬间 `0 ms` 中止在途异步 I/O |
| **`bus.appendEntry` / `bus.getEntries` + `ctx.ui`** | 事件溯源账本 / 模式适配层 | `< 0.01 ms` 只追加不污染 LLM 上下文（支持 `initialEntriesJsonl` 构造期直读）+ 无界面模式安全空实现 | **事件溯源状态重放与多运行模式 UI 门面**（对标 `pi.appendEntry` + `sessionManager.getEntries` + `ctx.hasUI`/`ctx.ui`）：记录纯扩展事实（不进入 Prompt 消耗 Token），在 `/reload`、会话重举或 `initialEntriesJsonl` 恢复时零重载确定性重建状态（如 `coPilotGuideExtension` 恢复 `/guide strict`）；`ctx.ui.notify`/`setStatus` 在无头 CLI/MCP 及异步工厂预演期安全工作，在 Chrome MV3 侧边栏下实时渲染通知与状态徽章 |
| **`bus.registerCommand(name, spec)` + `bus.registerFlag(name, spec)`** | 交互控制面 / CLI 标志 | 按需触发（同名命令保留 `name:1`/`name:2` 别名；同名标志按先加载者生效并记录 `flagConflicts`） | **扩展斜杠命令与启动标志**（对标 `pi.registerCommand` + `pi.registerFlag`）：支持 `/pins`、`/guide on` 实时切换，以及 `--guide` / `--guide=strict` / `--custom-flag` 启动期注入（跨 `/reload` 保留值且与 `appendEntry` 事件溯源日志无缝叠加） |
| **`bus.onPrompt(mutator)` + `bus.onModelPayload(mutator)`** | 出站模型投影层 | `< 0.5 ms` 同步投影（禁 `Promise`，返回 `null` 仅丢弃出站包不污染本地日志） | **系统提示词拼装与瞬态出站包投影**（对标 `pi` `before_agent_start` + `context` + `before_provider_payload`）：如 `/guide` 激活时仅在出站 `text_turn` 上投影 `[CO-PILOT GUIDE MODE]`，`/guide off` 即刻消失且零历史污染 |
| **`coSpeak` / `steer` / `followUp` + `ctx.deliveryMode` / `ctx.isQuiescent`** | 传入流 $S_{\text{in}}(t)$ 调度 | `0 ms` 并发或跨 TTFT 稳态排空（抢占自动清空陈旧 `followUp`） | **全双工三态意图投递与流相位感知**（对标 `pi` `steer()`/`followUp()` 与 `streamingBehavior`）：`coSpeak` 边听边做并发注入、`steer` `0 ms` `epoch++` 纠偏抢占（`onPercept` 可据此跳过重型富化）、`followUp` 等待流与异步动词归于稳态（`isQuiescent`）后逐轮排空 |
| **`bus.setActiveVerbs(verbs)` / `ctx.setActiveVerbs(verbs)`** | 挂载期 + Logit + 传出流 | $O(1)$ 动态剪枝 EBNF `line ::=` + 流式门控 | **零回合渐进激活与词表收敛**（对标 `pi.setActiveTools` + `kimi-deferred-tools`）：支持挂载期掩码低频动词并由 `onPercept` 域名感知 `< 0.05 ms` 自动解掩码 |
| **`bus.onCompact(mutator)` / `bus.onDispose(fn)`** | 窗口压缩 / 热重载生命周期 | `< 0.5 ms` 零阻塞摘要结转 + LIFO 确定性资源回收 | **无损状态结转、生命周期清理与异步启动工厂**（对标 `pi` `session_before_compact` + `session_shutdown` + `async function(pi)`）：`/compact` 跨窗口保留结构化记忆；`/reload` 按 LIFO 逆序释放句柄；加载器原生支持 `export default async function(bus)` 启动期异步探测并录制成 `0 ms` 同步会话挂载，网关端支持 `bus.registerProvider` 热插拔全双工模型后端 |
| **`bus.events` (`DuplexEventBus`)** | 扩展间通信总线 | 同步内存发布订阅（`/reload` 自动退订防泄漏） | **跨插件解耦总线**（对标 `pi.events`）：如 `pin` 动词发出 `pin:added`，飞行记录仪或提示插件零耦合订阅 |

其中最具哲学意味的演进体现在两个经典 `pi` 插件的全双工重写上：
1. **`permission-gate.ts` + `timed-confirm.ts` $\to$ 动作嬗变（Action Transmutation）**：在半双工里，“向人类确认”是暂停控制流（`await ctx.ui.confirm()`）；而在全双工里时间永不停止，“确认”被表达为**具有时间宽度的运动指令**（`confirm 4000 X,Y : 原因`）——模型继续倾听，画面渲染 4 秒倒计时环，用户若说“算了”则由传入流反射弧 `0 ms` 取消，不说话则到期自然落盘。
2. **`plan-mode`（`pi.setActiveTools(["read", "grep"])`）$\to$ 双层共览领航模式（[`guide-mode-extension.mjs`](../examples/extensions/guide-mode-extension.mjs)）**：在半双工里切换只读规划模式只能在回合边界重配工具集；而在全双工里同时提供两道控制层——`/guide on` 通过 `onImpulse` 阀门在 `< 0.05 ms` 内将自主 `click X,Y` **实时嬗变**为视觉光圈 `circle X,Y,26 #f59e0b`，而 `/guide strict` 则调用 `ctx.setActiveVerbs(...)` 直接在解码端剪枝 EBNF Logit 掩码，从源头令破坏性动词概率归零。

### 4. 用双维单调围栏取代回合号：`Turn ID` $\to$ `Causal Epoch + Mount Generation`

半双工以 `turn_id` 划分历史；全双工没有离散回合，但必须同时解决“画面因果过期”与“扩展热重载残余回调”两类一致性问题：

`DuplexAgent` 维护双维单调围栏——**因果纪元 `epoch`** 与 **挂载代数 `generation`**（对标 `pi` `ExtensionRunner.invalidate()`）：
- 每当用户插话否定（`"不对，先停一下"`）、物理晃动鼠标产生冲突 `NACK`、页面发生跨站跳转或安全阀门触发拦截时，`agent.preempt()` 在 `0 ms` 内原子递增 `epoch++` 并推进 `retiredFrameTs`。
- 每当执行 `/reload` 热重载插件时，内核保留会话 `epoch` 不断流，同时原子递增 `generation++`；被卸载旧插件任何尚未完成的异步 `execute()`、`injectPercept()` 或 `emitDsl()` 都会因 `boundGeneration !== agent.generation` 被自动静默围栏，同时 `onPercept` / `onPrompt` / `events` 异常均经由内核故障隔离计数（`extensionErrors`），绝不冲垮实时音视频流。
- 任何携带旧纪元 `sourceEpoch < agent.epoch` 的在途残余 Token，或是在打断前启动、打断后才 `resolve` 的慢速异步扩展回调（如 `slowprobe`），都会被 `execCtx.isStale()` 自动围栏丢弃，绝不污染当前会话状态。

---

## 三、如何编写一个单文件全双工扩展（`defineDuplexExtension`）

延续 `pi` 的单文件插件体验，编写一个全双工扩展不需要继承任何基类，只需导出一个 `defineDuplexExtension((bus) => { ... })` 模块（完整可运行示例见 [`examples/extensions/pin-compare-extension.mjs`](../examples/extensions/pin-compare-extension.mjs)）：

```js
import { defineDuplexExtension } from "@openskydive/protocol";

export default defineDuplexExtension((bus) => {
  bus.name("user:pin-and-checkout-guard");

  // 1. 注册 1 行流式 DSL 新动词（自动注入 O(1) 解析器 + 系统提示词 + EBNF 语法）
  bus.registerVerb({
    verb: "pin",
    syntax: "pin X,Y : <item_note>",
    guideline: "将画面中感兴趣的商品或帖子锚定记录到比价笔记 pins.md，不打断当前浏览。",
    ebnfRule: '"pin " coord " : " [^\\n]+',
    // 换行符 \n 到达前即可提前移动虚拟光标（Pipeline Overlapping）
    preview: (partialArgs, { mapCoord }) => {
      const m = partialArgs.match(/^(-?\d+)\s*,\s*(-?\d+)\s*:/);
      return m ? mapCoord(Number(m[1]), Number(m[2])) : null;
    },
    parse: (rawArgs, { mapCoord }) => {
      const m = rawArgs.match(/^(-?\d+)\s*,\s*(-?\d+)\s*:\s*(.+)$/);
      if (!m) return null;
      const pt = mapCoord(Number(m[1]), Number(m[2]));
      return { params: { x: pt.x, y: pt.y, note: m[3].trim() }, previewTarget: pt };
    },
    async execute(params, ctx) {
      if (ctx.isStale()) return; // 若执行期间发生语音打断，自动受因果纪元围栏保护
      // 双向能力 1：向 S_out(t) 派生视觉锚点标注（自动受纪元围栏与 onImpulse 阀门保护）
      ctx.emitDsl(
        `circle ${params.x},${params.y},22 #38bdf8\nlabel ${params.x + 18},${params.y - 18} #38bdf8 style caption1 emphasized : [[sf:pin.fill]] ${params.note}`,
        { coordSpace: "pixel" }
      );
      // 双向能力 2：写入会话 VFS 并作为 feedback 感知事件流回 S_in(t)
      ctx.vfs.append("pins.md", `- @(${params.x},${params.y}) ${params.note}`);
      return `Pinned "${params.note}" to pins.md`;
    },
  });

  // 2. 传入滤镜：轻量标记当前是否处于结账页面 (< 0.02 ms)
  bus.onPercept((percept, ctx) => {
    if (percept.kind === "frame" && percept.url) {
      ctx.state.set("isCheckoutPage", /checkout|pay|billing/i.test(percept.url));
    }
    return percept;
  });

  // 3. 传出阀门：零 await 动作嬗变——结账页点击实时改写为 4 秒视觉倒计时确认环 (< 0.05 ms)
  bus.onImpulse((impulse, ctx) => {
    if (
      impulse.update.op === "ready" &&
      impulse.update.command?.kind === "click" &&
      ctx.state.get("isCheckoutPage") === true
    ) {
      const { x = 640, y = 400 } = impulse.update.command;
      return {
        action: "rewrite",
        command: {
          kind: "confirm",
          durationMs: 4000,
          x,
          y,
          reason: "结账页面点击已转为 4 秒倒计时确认",
          scope: "mouseButton",
        },
      };
    }
  });

  // 4. 旁路探针：微任务隔离统计，绝不阻塞主干 Token 流
  bus.tap("impulse", (_impulse, ctx) => {
    ctx.state.set("count", Number(ctx.state.get("count") ?? 0) + 1);
  });
});
```

### 加载方式与在线热重载（原生 `.ts` 支持 + `pi /reload` 等价机制）

1. **确定性加载优先级与故障隔离自动发现（对标 `pi` `DefaultResourceLoader`）**：按 `SDK 内存扩展 -> CLI 显式 -e 路径 -> 项目 .openskydive/extensions/ -> 全局 ~/.openskydive/extensions/` 严格定序挂载（先挂载者赢得主名/短别名所有权并优先执行中间件链）；自动发现目录中的单文件故障会被隔离记录到 `loadErrors`，绝不拖垮网关启动或 `/reload`。
2. **CLI 显式挂载与零依赖虚拟模块（原生支持 `.ts` 与 `.mjs`，对标 `pi` `virtualModules`）**：无论放置在项目外全局目录 `~/.openskydive/extensions/` 还是通过 `-e` 挂载，`.ts` 与 `.mjs`/`.js` 单文件扩展均可零 `node_modules` 直接 `import { defineDuplexExtension } from "@openskydive/protocol"`（及 `@openskydive/duplex-core` / `@openskydive/omni-gateway`），并原样保留 `import.meta.{url,dirname,filename}`：
   ```bash
   npx openskydive-gateway --port 8787 -e ./examples/extensions/deferred-verbs-extension.ts
   ```
3. **零回合感知域渐进激活与零阻塞窗口压缩（对标 `pi` `kimi-deferred-tools` + `custom-compaction`）**：
   - `bus.setActiveVerbs(...)` 支持挂载期默认掩码低频领域动词，再由 `onPercept` 在页面进入目标域名（如 `arxiv.org`）瞬间 `< 0.05 ms` 自动解掩码 EBNF 语法（相比半双工 `tool_search` 省去整整一轮额外 LLM 往返），或由 1-Token `use <domain>` 按需激活。
   - `bus.onCompact((evt, ctx) => summary)` 与 `/compact [focus]` 在不暂停 `60fps` 双工音视频流的前提下，以 `< 0.5 ms` 同步摘要形式把扩展结构化状态跨 `window_id` 结转。
4. **零停机热重载（保留会话 VFS 记忆与因果纪元 `epoch`，对标 `pi /reload`）**：
   - **Chrome 侧边栏交互式斜杠命令**：直接在侧边栏底部输入框输入 `/help` 查看全部内置与扩展斜杠命令，输入 `/co <补充意图>` 在不打断当前动作流的前提下并发注入补充指令，输入 `/followup <后续任务>` 将后续任务排入稳态续接队列，输入 `/extensions` 查看当前挂载的扩展、自定义动词与微秒级阀门耗时，输入 `/verbs [all|v1,v2,...]` 动态查看或收敛激活的 DSL 动词集并实时同步上游 EBNF，输入 `/compact` 零阻塞压缩滚动上下文窗口，或输入 `/reload` 原地热重载浏览器端与网关端扩展（保留 `VirtualFileSystem` 笔记与 `epoch`）。
   - **网关 HTTP / MCP 热重载**：调用 `POST http://127.0.0.1:8787/api/extensions/reload`、发送 `/reload` 命令或调用 MCP 工具 `openskydive_extensions`（`action: "reload"`），即可在不中断 WebSocket 会话的前提下热更新所有活动会话并向上游实时推送最新 `session.update` 语法与提示词。

---

## 四、内置标准扩展与验证方式

框架自身的核心能力同样遵循“自身即扩展”的原则，拆解为 7 个独立的内置 `DuplexExtension`（见 [`duplex-extensions.ts`](../packages/protocol/src/duplex-extensions.ts)）：

1. `core:vault-shield`（`onPercept`）：屏蔽 `1Password`、`Bitwarden`、密码设置页与无痕窗口，触发 `0 ms` 纪元抢占。
2. `core:frame-dedupe`（`onPercept`）：计算 `O(1)` 跨步 FNV-1a 指纹，标记静态重复帧跳过冗余视觉编码。
3. `core:barge-in-reflex`（`onPercept`）：识别中英文语义中止词（`"不对"`、`"停一下"`、`"cancel"`），在浏览器直连模式与网关模式下均通过统一的 `onPreempt` 传输桥在 `0 ms` 内同步中断上游模型生成、清空下游语音缓冲并唤醒/取消在途 CDP 物理动作；自定义 `onPercept` 反射亦可通过 `ctx.emitDsl(...)` + `return null` 本地闭环响应并跳过上游 LLM 推理往返。
4. `core:guardian-valve`（`onImpulse`）：同步拦截 `javascript:` 注入与敏感凭据外泄链接，并在高风险意图下自动将裸 `click` 嬗变为 `confirm`。
5. `core:workspace-state`（`onImpulse` + `registerCommand` + `tap`）：处理 `task.*` 语音任务别名、`vfs.*` / `*** Begin Patch` 虚拟文件系统、`context.new` 窗口压缩，以及内置 `/compact`、`/followup`、`/co` 斜杠命令。
6. `core:co-pilot-guide`（`registerFlag` + `registerCommand` + `onModelPayload` + `onImpulse` + `setActiveVerbs`）：浏览器端与网关端开箱即用的共览领航扩展，支持 `--guide` / `--guide=strict` 启动标志与 `/guide on`、`/guide strict`、`/guide off` 在线切换出站瞬态提示投影、动作嬗变或 EBNF Logit 掩码收敛。
7. `core:causal-spans`（`tap('*')`）：零阻塞厂商中立因果纪元 Span 追踪扩展（对标 `pi` `observability.md`），输出 `traceId = "skydive:epoch:N"` 结构化 Span 并精确记录换行前物理预飞行提前量 `preNewlineHeadStartMs`、阀门嬗变与 `motor_ack` 本体感觉回执。

可通过以下命令在本地直接运行演示与全套单元/端到端测试（单文件扩展样例见 [`examples/extensions/`](../examples/extensions/) 下的 `pin-compare-extension.mjs`、`domain-reflex-extension.mjs`、`flight-recorder-extension.mjs`、`guide-mode-extension.mjs`）：

```bash
pnpm demo:duplex       # 运行全双工解析吞吐、换行前光标预飞、阀门嬗变与探针故障隔离演示
pnpm test              # 运行 @openskydive/duplex-core + 协议内核 + 网关热重载 + Chromium MV3 全套测试
pnpm eval:duplex-live  # 驱动本地 Qwen3-VL-4B 零样本触发自定义 pin 动词与结账阀门嬗变端到端验证
```
