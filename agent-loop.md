# 全双工 Agent 循环工作原理（How the Full-Duplex Agent Loop Works）

**简体中文** | [English](./agent-loop.en.md)

对照 [Claude Agent SDK 的《How the agent loop works》](https://code.claude.com/docs/en/agent-sdk/agent-loop) 与 [`pi` (`badlogic/pi-mono`)](https://github.com/badlogic/pi-mono) 的单向事件流，本文按同样的工程参考结构拆解 [`@openskydive/duplex-core`](../packages/duplex-core) 与 [`DuplexAgent`](../packages/protocol/src/duplex-agent.ts)：消息怎样进出总线、行指令与异步动词怎样并发执行、如何在不阻塞流的前提下做权限确认、上下文窗口怎样分层维护，以及扩展插座挂在哪些精确位置。

---

## 1. 循环速览（The loop at a glance）

在半双工 SDK 里，一次任务由外层 `while (true)` 切成一轮接一轮的 `Turn`：收到输入，等模型生成完整的 `AssistantMessage` 与 `tool_use` 块，挂起主循环跑完工具，把 `tool_result` 塞回下一轮，直到模型不再调用工具、产出 `ResultMessage` 并退出。

接上实时麦克风与动态网页后，外部世界不再停在回合间隙等模型。`DuplexBus` 去掉了外层 `while` 回合锁，把运行期拆成两条并发管道与一个单调递增的整数 `epoch`：

<div align="center">
  <img src="./assets/duplex-loop-glance-zh.svg" width="100%" alt="半双工回合循环与全双工双流循环速览对比" />
</div>

一个实时会话按下面五步持续运转：

1. **接收实时感知（Deliver percept）**：语音子句、网页关键帧或执行回执随时通过 `coSpeak()`、`steer()` 或 `followUp()` 进入总线。同步插座 `pi.on("percept")` 在 `< 1 ms` 内完成静态帧去重、敏感页丢弃与可组合动词掩码切换。
2. **投影单次请求（Project payload）**：若历史窗口接近水位，`TimelineLedger`（`ContextWindowLedger`）触发 `pi.on("before_compact")` 切入新窗。随后 `pi.on("before_prompt")` 与 `pi.on("transform_outbound")` 拼好系统提示词、活跃动词语法与当帧瞬时尾部（`ephemeralTail`，保护 `cleanText` 前缀 `KV` 缓存），发起流式推理。
3. **逐字符增量解析（Stream & parse）**：模型每吐出一小块字符，`bus.feed(delta, { sourceEpoch })` 先核对 `sourceEpoch === bus.epoch`，再由 `PrefixVerbStreamParser` 剥离 `<think>` 块，在换行符 `\n` 到达前产出 `begin`（提前移动光标）与 `delta`（逐字上屏），在 `\n` 到达瞬间产出 `ready`。
4. **同步阀门与快慢分轨（Gate & execute）**：每条动作经过 Fail-Closed 同步阀门 `pi.on("before_action")` 裁决（放行 `allow`、改写 `rewrite` 或拦截 `block`）。浏览器键鼠动作走快轨立即派发；自定义动词的异步 `execute(params, ctx)` 走后台慢轨，跑完后仅当 `(epoch, generation)` 未变才经 `pi.on("tool_result")` 回注观察流。
5. **热态待命而非退出（Hot standby）**：模型判断当前无需继续操作时输出单字符 `.`（`idle`）。当输出流、首包等待、半行缓冲与后台异步动词全部归零（`bus.isQuiescent === true`）时，总线自动放出排队的 `followUp` 任务，并保持热态监听下一句语音或画面变化。

---

## 2. `epoch`、子句与流推进（对比 `Turns and messages`）

半双工 SDK 用 `Turn 1..maxTurns` 给对话编号。全双工场景里用户边看边补条件、中途随时喊停，切不出首尾对齐的轮次，因此 `DuplexBus` 用单调递增的 **`epoch`** 回答唯一关键的问题：**“此刻到达执行器或回调入口的动作，依据的用户意图过时了吗？”**

以“在购物页挑一台 16G 内存笔记本，去结账页停住让我确认”为例，一次真实会话的推进过程如下：

1. **`epoch = 1`（首句触发）**：用户开口时后台预热当前网页截图的视觉 `KV`；停顿 `200 ms` 说出“往下翻翻，找 16G 内存的款式”，`bus.coSpeak(...)` 送入首条感知，模型流式输出 `scroll down 520\n`，页面开始滚动。
2. **`epoch = 1`（同 `epoch` 边说边补）**：页面滚动途中，用户补了一句“顺便看下机身重量”。`bus.coSpeak(...)` **不改变 `epoch`**，在途滚动不中断，新条件直接并入后续观察，模型接着输出 `pin 340,480 : 16G 1.24kg\n` 写入 `VFS` 笔记。
3. **`epoch = 2`（抢占纠偏）**：模型准备点击右侧广告位，刚吐出半行 `click 82`（尚未换行），用户喊出“不对，看左边那台！”。`bus.steer(...)` 立即将 `epoch` 加 `1` 升至 `2`：
   - 解析器当场清空半行 `click 82`，发出 `{ op: "cancelled", epoch: 2, reason: "steer" }`；
   - `epoch = 1` 期间仍在网络上传输的残余 `Token` 分片在 `bus.feed(delta, { sourceEpoch: 1 })` 入口直接丢弃；
   - `epoch = 1` 后台未跑完的异步动词收到 `ctx.signal` 中断信号，迟到返回值被静默拦截。
4. **`epoch = 2`（静默待命与空闲续接）**：模型点进左边商品的结账页，高危点击被 `pi.on("before_action")` 同步改写为前端 4 秒倒计时环 `confirm 4000` 并通过 `ToolReceipt` 闭环，随后模型输出 `.` 进入静默。当 `isQuiescent` 变为 `true` 时，先前通过 `bus.followUp(...)` 排队的收尾任务才会出队执行。

### 什么算“当前工作彻底收尾（`isQuiescent`）”

不能只看“模型停止吐字”就放行待办任务。`DuplexKernelEngine.isQuiescent` 同时检查四个条件：

| 条件 | 含义 | 漏掉会发生什么 |
| :--- | :--- | :--- |
| `!streamActive` | 模型当前没有正在输出的字符流 | 在模型说话中途撞车插入新任务 |
| `!awaitingTurn` | 没有已发出请求但尚未收到首包（TTFT）的调用 | 在首包网络等待期误判为空闲 |
| `!parserHasPendingLine` | 行解析器里没有尚未遇到 `\n` 的半截指令 | 把半截指令和下一阶段输入混在一起 |
| `inFlightEffects === 0` | 所有自定义动词的后台异步 `execute` 均已结束 | 前一步异步查库或写笔记还没落地就开始做总结 |

---

## 3. 核心流对象类型（对比 `Message types`）

Claude Agent SDK 向调用方产出五类消息（`SystemMessage`、`AssistantMessage`、`UserMessage`、`StreamEvent`、`ResultMessage`）。在 `@openskydive/duplex-core` 中，输入投递、流式动作与物理回执拆成五种精确类型的对象：

| 对象类型 | 产生时机 | 对应半双工 SDK 概念 | 关键字段 |
| :--- | :--- | :--- | :--- |
| `DuplexDeliverResult<TPercept>` | 调用 `coSpeak` / `steer` / `followUp` / `deliver` 时同步返回 | `UserMessage` 入队确认 | `mode`, `accepted`, `queued`, `epoch`, `droppedBy`, `discardedFollowUps` |
| `StreamActionUpdate<TAction, TPreview>` | 调用 `bus.feed()` 或 `bus.flush()` 时同步产出数组 | `StreamEvent` + `AssistantMessage` (`tool_use`) | `id`, `op` (`"begin"` \| `"delta"` \| `"ready"` \| `"cancelled"`), `epoch`, `preview`, `delta`, `action`, `reason` |
| `ToolResultEvent<TOutput>` | 自定义动词异步 `execute()`、`inspect` 或 `confirm` 回执落盘且通过 `(epoch, generation)` 校验时 | `UserMessage` (`tool_result`) | `verb`, `callId`, `epoch`, `status`, `output`, `details`, `partial`, `fenced`, `isError`, `suppressed` |
| `CoreMotorAck<TMeta>` | 浏览器或执行器完成一批物理动作回传 `bus.ackMotor()` 时 | 客户端执行回执 | `batchSeq`, `epoch`, `completedCount`, `durationMs`, `data` |
| `DuplexSpanRecord` | 挂载 `createCausalSpanExtension` 后按因果链自动汇总 | `ResultMessage` 统计 + Trace | `traceId`, `spanId`, `epoch`, `name`, `durationMs`, `status`, `attributes` |

在宿主代码里消费动作流时，按 `update.op` 分支处理四态即可：

```ts
import { DuplexBus } from "@openskydive/duplex-core";

const bus = new DuplexBus<{ text: string }, { kind: string; x?: number; y?: number }>({
  onActionUpdates(updates, epoch) {
    for (const u of updates) {
      if (u.op === "begin" && u.preview) {
        // 换行符 \n 到达前：提前把虚拟光标移向目标区域
      } else if (u.op === "delta" && u.delta) {
        // 参数逐字到达：输入框实时上屏字符
      } else if (u.op === "ready" && u.action) {
        // 遇到 \n 且通过同步阀门 pi.on("before_action")：正式派发动作（可能已被 rewrite）
        console.log(`[epoch=${epoch}] dispatch`, u.action);
      } else if (u.op === "cancelled") {
        // 被 pi.on("before_action") 拦截，或被 steer 抢占清空半行
        console.log(`[epoch=${epoch}] cancelled (${u.reason})`);
      }
    }
  },
});
```

---

## 4. 动作与动词执行（对比 `Tool execution`）

### 内建行指令与动态扩展动词

- **协议内建动词（`@openskydive/protocol`）**：面向浏览器交互提供 34 个紧凑单行指令，涵盖指针与键盘（`click`、`move`、`double`、`right`、`drag`、`type`、`press`、`scroll`、`select`）、导航与等待（`goto`、`back`、`forward`、`tab`、`wait`、`idle`）以及共览视觉标注（`box`、`circle`、`bg`、`label`、`platter`、`clear`、`confirm`）。每个单行指令平均仅占 `4-6` 个 Token，比等价 JSON `tool_use` 节省约 `67%-75%` 输出体积。
- **自定义扩展动词（`bus.registerVerb`）**：任何扩展可在挂载期或运行期注册新动词（如比价笔记 `pin`、文献核查 `cite`、机械臂限位 `reach`），同时声明 `syntax`、`ebnfRule`、换行前 `preview` 解析器与后台异步 `execute(params, ctx)`。

### 并行与串行策略（与 Claude Agent SDK 默认值相反）

在 Claude Agent SDK 中，自定义工具**默认串行执行**，只有显式标注 `readOnlyHint: true` 才会并发运行。

在全双工流里，如果让一个耗时 `400 ms` 的网络查询阻塞后续所有的光标移动和翻页，实时交互感会立刻断裂。因此 `DuplexBus` 采用了相反的默认设计：

| 模式 | 配置方式 | 行为与适用场景 |
| :--- | :--- | :--- |
| **快轨直通** | `registerVerb` 不传 `execute` | `\n` 过完 `pi.on("before_action")` 即刻产出 `ready` 交给前端执行器，耗时 `< 0.1 ms`（如 `click`、`scroll`、`box`）。 |
| **慢轨并行（默认）** | 提供 `execute`，`executionMode: "parallel"`（默认） | 遇到 `\n` 立即在后台启动异步任务，不阻塞后续行指令解析；通过 `ctx.emitProgress()` 流式回报进度。适合只读检索、外部查询、独立标注。 |
| **慢轨按动词串行** | 提供 `execute`，`executionMode: "sequential"` | 同一动词的多次调用按到达顺序排队执行；一旦发生 `steer` 抢占（`epoch++`）或 `/reload`（`generation++`），队列中尚未执行的旧项自动清空跳过。适合有序文件写入或状态机推进。 |

---

## 5. 控制循环运行方式（对比 `Control how the loop runs`）

### 围栏与安全边界（替代 `maxTurns`）

持续监听的会话没有固定轮次上限，改由三道硬围栏防止失控或误触：

| 机制 | 所在层 | 拦截的问题 |
| :--- | :--- | :--- |
| **`epoch` 单调递增围栏** | `duplex-core` | 拦住打断前残留在网络或异步任务里的旧指令与旧回包 |
| **`DisplayFrameFence` 画面帧围栏** | `protocol` | 页面刚发生滚动、导航或切走标签页时，拦住模型基于几百毫秒前旧截图算出的滞后坐标点击 |
| **`TimelineLedger`（`ContextWindowLedger`）水位换窗** | `duplex-core` / `protocol` | 防止多模态长会话撑爆本地显存或拖慢首包延迟 |

### 按需裁剪活跃动词（`setVerbMask` / `setActiveVerbs`）

端侧 `4B` 模型同时面对三十多个工具时容易混淆格式。扩展可以在 `pi.on("percept")` 中根据当前页面域名或任务模式调用可组合掩码 `ctx.setVerbMask({ allowOnly, unmaskDeferred })`（或宿主调用 `bus.setActiveVerbs(...)`），一次性同步收缩三处表面：系统提示词里的语法表、解码器的 `EBNF` 约束语法，以及流解析器允许放行的动词集合。未激活的动词若被模型误吐出，解析器会直接将其标为 `cancelled`。

### 不挂起流的权限与护栏模式（对比 `permissionMode` 与 `canUseTool`）

Claude Agent SDK 提供 `default`、`acceptEdits`、`plan`、`dontAsk`、`auto`、`bypassPermissions` 等模式，在需要人工确认时挂起 `canUseTool` 等待回调。全双工主干严禁 `await` 弹窗，同样的安全需求拆到三个零阻塞点位实现：

| 安全需求 | Claude Agent SDK 做法 | OpenWebSkydive 全双工做法 |
| :--- | :--- | :--- |
| **敏感源头隔离** | `disallowedTools` / 路径黑名单 | 在 `pi.on("percept")` 检测 `chrome://password-manager` 或无痕窗口，返回 `{ action: "suppress" }` 直接丢弃截图，并由 `dom-guardian.ts` 二次拒写 `input[type="password"]` |
| **只读领航模式（类 `plan`）** | `permissionMode: "plan"` | 开启 `/guide` 命令：用 `ctx.setVerbMask({ allowOnly })` 只保留视觉标注与滚动动词，并通过 `pi.on("transform_outbound")` 仅向当前请求临时附加领航说明（关闭即消失，不污染历史） |
| **高危动作人工确认** | `PreToolUse` / `canUseTool` `await` 审批 | 在 `pi.on("before_action")` 同步返回 `{ action: "rewrite", command: { kind: "confirm", durationMs: 4000, ... } }`，把点击变成页面上的 4 秒倒计时圆环，经 `ToolReceipt` 回传审批结果；用户喊“停”或双击 `Esc` 即刻取消 |
| **改写后防止后台偷跑** | 拒绝后不调工具函数 | 当 `rewrite` 改变了动作判别字段（如 `run` 改成 `confirm_run`）时，`DuplexBus` **自动跳过原动词的 `execute` 副作用**（也可通过 `skipExecute: boolean` 显式指定） |

---

## 6. 上下文窗口与三层状态（对比 `The context window`）

### 什么会占用模型上下文

全双工会话把“给模型看的内容”和“给扩展程序自己用的状态”严格分开，避免把内部标志位塞进聊天记录白烧 Token：

| 来源 | 何时进入请求 | Token 与延迟影响 |
| :--- | :--- | :--- |
| **系统提示词与活跃动词语法** | 每次请求固定前缀（`pi.on("before_prompt")`） | 体积小且稳定，直接命中本地 GPU `Prefix-KV` 缓存 |
| **当前网页关键帧** | 开口期提前预热；静态画面按 FNV-1a 指纹去重跳过 | 语音停顿前已完成视觉编码，实测子句热态首包 `158-398 ms` |
| **单次请求瞬时尾部（`ephemeralTail` / `transform_outbound`）** | 仅拼入当次发往模型的载荷，**发完即弃，不写历史** | 承载帧时间戳、标签页列表、分层 UI 锚点与临时模式提示，不破坏 `cleanText` 缓存 |
| **当前窗口交互历史（`TimelineLedger`）** | 随当前窗口内子句累积，超水位自动切窗 | 受窗口水位控制，不会无限膨胀 |
| **跨窗口工作文件（`VFS`）** | 存入会话内存文件系统（如 `pins.md`），按需读取摘要 | 跨窗口保留比价表与长任务进度，不被换窗冲掉 |
| **扩展恢复账本（`appendEntry`）** | 仅写入会话 JSONL 树与内存账本，**永不发给模型** | **零模型 Token 开销**，专供扩展在 `/reload` 或重连后恢复内部状态 |

### 不堵流的滚动窗口压缩（对比 `AutoCompact`）

当交互历史接近窗口阈值（或用户手动执行 `/compact`）时，`TimelineLedger`（`ContextWindowLedger`）触发 `pi.on("before_compact")` 收集各扩展需要保留的关键摘要，切入新窗口继续接收流式感知，不会因为后台生成长篇总结而卡死正在进行的语音监听。

---

## 7. 会话连续性、原地重配与热重载（对比 `Sessions and continuity`）

1. **原地重配（`agent.reconfigure`）**：运行中切换浏览器视口尺寸、坐标归一化模式或扩展开关时，直接调用 `agent.reconfigure(...)` 原地更新上下文，无需销毁实例再手动搬运 `VFS` 文件和已注册动词。
2. **零临时文件热重载（`/reload` 与 `generation++`）**：修改 `.ts` 或 `.mjs` 扩展后执行 `/reload`，内核按挂载逆序（LIFO）等待旧扩展的 `pi.on("session_shutdown")` 释放定时器与句柄，中断旧扩展关联的 `ctx.signal`，并将 `generation` 加 `1`；旧扩展尚未返回的残余异步回调会因 `generation` 不匹配被丢弃（直接调用过期上下文则抛出 `StaleExtensionContextError`）。
3. **跨重载与跨重启恢复（`appendEntry` / `getEntries`）**：扩展在运行期通过 `ctx.appendEntry("pin:item", data)` 记录结构化状态；初始化或挂载时调用 `bus.getEntries("pin:item")`（或传入 `initialEntriesJsonl`）即可原样重放恢复。

---

## 8. 同步插座与旁路观测全景（对比 `Hooks`）

下图展示了 `DuplexBus` 的双入口源码、全部同步插座与旁路通道，以及右侧 `Session Live Scope` 内完整的 10 步闭环：

<div align="center">
  <img src="./assets/duplex-agent-loop-zh.svg" width="100%" alt="OpenWebSkydive 10 步全双工循环与插座点位全景图" />
</div>

### 三平面拦截（`pi.on`）、旁路观测（`pi.observe`）与无损监视（`watch()`）速查表

主干上的运行期钩子全部在同一事件循环 Tick 内同步跑完（`before_action` 采用 **Fail-Closed** 安全门：抛错或误返回 `Promise` 会直接抛出 `TypeError` 并阻断该条动作）；慢速日志、指标上报与调用链收集统一挂到微任务隔离的 `pi.observe(...)` 或 `watch()` 上：

| 接口 | 事件 / 通道名 | 触发时机 | 返回值契约 |
| :--- | :--- | :--- | :--- |
| `pi.on` | `"session_start"` | 会话启动或 `/reload` 完成挂载时 | 允许 `await` 初始化外部连接或缓存 |
| `pi.on` | `"user_input"` | 用户提交文本或命令进入路由前 | 同步返回 `{ action: "continue" }`、`{ action: "transform", text }` 或 `{ action: "handled", output? }` |
| `pi.on` | `"percept"` | 新感知进入总线时（`① → ②`） | 返回修改后的感知，或 `{ action: "suppress" }` / `null` 丢弃 |
| `pi.on` | `"before_compact"` | 窗口超水位切窗或执行 `/compact` 时（`③`） | 返回需带入新窗口的简短摘要文本 |
| `pi.on` | `"before_prompt"`（兼容 `"prompt"`） | 组装系统提示词前缀时（`④`） | 返回拼接后的系统提示词字符串 |
| `pi.on` | `"transform_outbound"` | 单次请求发往模型前（`④`） | 返回当次载荷对象；返回 `null` 取消本次发送（禁 `Promise`） |
| `pi.on` | `"before_action"` | 行解析器产出 `begin` / `delta` / `ready` 时（`⑦`） | **Fail-Closed**：同步返回 `allow`、`{ action: "block", reason, preempt? }` 或 `{ action: "rewrite", command, skipExecute? }` |
| `pi.on` | `"tool_result"` | 异步动词、`inspect` 或 `confirm` 回执落盘前（`⑧ → ⑨`） | 返回 `ToolResultPatch` 字段补丁（如裁剪 `output` 或 `{ suppress: true }` / `{ suppressFeedback: true }`） |
| `pi.on` | `"preempt"` | `steer`、`review_cancelled` 或阀门触发 `epoch++` 时 | 同步清理扩展侧瞬态缓冲 |
| `pi.on` | `"session_shutdown"` | `/reload` 或会话销毁时 | 按逆序（LIFO）支持 `await` 刷盘并释放句柄 |
| `pi.observe` | `"percept"` / `"action"` / `"tool_result"` / `"preempt"` / `"motor_ack"` / `"model_switched"` / `"*"` | 对应主干节点完成后异步微任务触发 | 只读旁路观测；抛错自动隔离到 `observerErrors` |

---

## 9. 完整可运行示例（Put it all together）

下面这段零外部依赖的 TypeScript 示例把本文的核心机制串在了一起：注册一个异步动词 `run <cmd>`，在 `on("percept")` 拦截敏感页，在 `on("before_action")` 把 `rm -rf` 同步改写成 `confirm_run`（自动跳过原异步执行），再依次演示 `coSpeak` 并行补充、`steer` 抢占作废半行（`epoch++`）以及 `followUp` 在 `isQuiescent` 归零后自动续接：

```ts
import { DuplexBus, createCausalSpanExtension, defineCoreExtension } from "@openskydive/duplex-core";

type Percept = { text: string; url?: string };
type Action = { kind: string; cmd?: string; durationMs?: number };

const shellGuard = defineCoreExtension<Percept, Action>((pi) => {
  pi.name("demo:shell-guard");

  // 1. 输入过滤：敏感密码页直接丢弃，不送往模型
  pi.on("percept", (percept) => {
    if (percept.url?.startsWith("chrome://password-manager")) return { action: "suppress" };
    return percept;
  });

  // 2. 注册支持后台异步执行的流式动词：run <cmd>
  pi.registerVerb<{ cmd: string }>({
    verb: "run",
    syntax: "run <cmd>",
    parse: (raw) => (raw.trim() ? { action: { kind: "run", cmd: raw.trim() }, params: { cmd: raw.trim() } } : null),
    execute: async ({ cmd }, ctx) => {
      await new Promise((r) => setTimeout(r, 15));
      if (ctx.signal.aborted) return; // 被 steer(epoch++) 或 /reload 中断时立即退出
      ctx.appendEntry("shell:ran", { cmd, epoch: ctx.epoch }); // 零 Token 恢复账本
      return { text: `exit=0:${cmd}` };
    },
  });

  // 3. 同步动作阀门：禁止 await，直接把危险命令改写成前端倒计时确认
  pi.on("before_action", (imp) => {
    if (imp.update.op === "ready" && imp.update.action?.cmd?.includes("rm -rf")) {
      return {
        action: "rewrite",
        command: { kind: "confirm_run", cmd: imp.update.action.cmd, durationMs: 4000 },
        reason: "Destructive command requires countdown confirmation",
      }; // kind 从 "run" 变为 "confirm_run"，内核自动跳过上面的 execute()
    }
  });
});

const spans: string[] = [];
const bus = new DuplexBus<Percept, Action>({
  extensions: [shellGuard, createCausalSpanExtension({ onSpan: (s) => spans.push(s.name) })],
  onFollowUpDrained: (p, epoch) => console.log(`[followUp drained @ epoch=${epoch}]`, p.text),
});

// A. 正常子句进入（epoch = 1）
bus.coSpeak({ text: "先跑一下单元测试，再清理临时目录" });

// B. 流式吐出两条指令 + 一条还没换行的半截指令，并在运行期排入一条收尾待办 followUp：
//    第 1 条正常异步启动；第 2 条同步改写为 confirm_run；第 3 条停在半行缓冲
console.log(bus.feed("run pnpm test\nrun rm -rf /tmp/build\nrun curl http://wrong-host"));
bus.followUp({ text: "全部跑完后汇总测试报告" }); // queued: true

// C. 用户中途喊停纠偏：steer 立即令 epoch 升至 2，作废半行与旧异步任务（保留待办队列）
console.log("steer ->", bus.steer({ text: "不对，别发网络请求" }, { reason: "voice_barge_in", preserveFollowUps: true }));

// D. 旧 epoch=1 延迟到达的网络分片被自动丢弃（返回空数组 []）
console.log("stale chunk ->", bus.feed("-stale\n", { sourceEpoch: 1 }));

// E. 新 epoch=2 输出完成并收尾 flush；待异步任务归零（isQuiescent）后自动触发 followUp
bus.feed("run echo fixed\n");
bus.flush();
```

---

## 10. 从循环内核到完整 Agent 系统：七维全局对照

把视野从单次 `queryLoop` 放大到完整的工程级 Agent（涵盖压缩漏斗、脚手架与工作流、文件系统记忆、链路火焰图、后台子任务、模型协同设计与多端宿主架构），半双工编码 Agent（如 Claude Code、OpenClaw `pi-mono`、Codex）与全双工 `OpenWebSkydive` 在七个模块上一一对应：

| 全局模块 | 半双工 Code Agent 典型设计 | 全双工 `OpenWebSkydive` 对应设计 |
| :--- | :--- | :--- |
| **1. 多级上下文压缩与旁路调用** | **四级压缩漏斗**：超长工具输出落盘只留文件名（`persistToolResult`）-> `Snip/Collapse` -> `Microcompact`（清理旧工具结果，只留最近 N 条）-> `AutoCompact`（9 段结构化摘要，压缩后自动回挂最近已读文件、Plan 与已激活 Skill）；会话标题与批次摘要走旁路小模型。 | **帧级去重 + 瞬时尾部 + 水位切窗**：输入侧 FNV-1a 静态画面去重；当帧 UI 锚点与时间戳走 `ephemeralTail` / `pi.on("transform_outbound")` 单次投影（**用完即弃，保护 `cleanText` 前缀 KV**）；超水位由 `TimelineLedger` + `pi.on("before_compact")` 切新窗，靠 `VFS` 跨窗保留核心笔记；语音识别与声调纠偏走本地快路径旁路。 |
| **2. Scaffold（脚手架）与 Harness（工作流）** | 底座提供 `Skill / SlashCommand / Hook / Agent / Tool / Mode / Plugin` 六类声明式接口；上层垂直工作流（如自治实验闭环）用自定义工具加 `Stop` 钩子串成持续运行的 Harness。 | **`@openskydive/stream` + `duplex-core` + `protocol` 作通用脚手架**：暴露 `registerVerb`、`registerCommand`、`registerFlag`、`setVerbMask`、三平面 `pi.on` / `pi.observe` / `watch()`；上层通过单文件 `.ts`/`.mjs` 扩展（热重载 `/reload`）与 YAML 工作流拼出比价、领航、表单自动化等垂直 Harness。 |
| **3. 文件即真相（File-Centric Memory）** | 仓库根放精简目录地图 [`AGENTS.md`](../AGENTS.md) 指向 `docs/`；跨会话维护 `MEMORY.md` 索引与分类主题文件，靠回合末静默 Fork 子 Agent 或离线整理任务提纯记忆，不卡主对话。 | 仓库根同样采用 [`AGENTS.md`](../AGENTS.md) 地图索引；会话内用内存文件系统 **`VFS`**（如 `pins.md`）作跨窗口事实源，用 **`appendEntry`** JSONL 账本存扩展恢复状态（零 Token），重度整理放在 `isQuiescent` 空闲期或旁路完成。 |
| **4. 可观测体系（OTel + Langfuse + Perfetto）** | OpenTelemetry 三支柱记录 `llm_request`、`tool.blocked_on_user`、`ttft_ms` 等 Span，接入 Langfuse/LangSmith，并导出 Perfetto JSON 在时间轴上看首包与采样耗时。 | `createCausalSpanExtension` 按 `epoch` 采集 5 类 `DuplexSpanRecord`（含换行前光标预移提前量 `preNewlineHeadStartMs` 与等待抵扣 `sleepCreditSavedMs`），内建 **`formatPerfettoTraceJson(spans)`** 直接生成 4 轨道 Chrome / [Perfetto](https://ui.perfetto.dev) 火焰图与 `epoch++` 竖线标记。 |
| **5. 异步子任务与常驻在线模式** | 普通子 Agent 复用主 `query()` 循环并按表隔离上下文；一旦进入**常驻在线助手模式**，为防止同步子任务堵死主循环输入队列，必须强制所有子任务异步化（跑完经 `<task-notification>` 回推主循环）。 | **原生建立在全异步慢轨之上**：常驻助手碰到的“输入队列不能被阻塞”正是全双工的起点。慢动词默认 `executionMode: "parallel"` 后台并发运行，通过 `ctx.emitProgress` / `injectPercept` 回注观察流，并由 `(epoch, generation)` 自动挡住过期回包。 |
| **6. 模型与 Harness 协同演进（Co-design）** | 在“纯自由文本（难解析）”与“过重死板 Schema（时机太晚）”之间找结构化甜点；随模型能力增强主动拆掉早期向量库拐杖，退回轻巧的 `grep` 与基础原语。 | **动作甜点选在 `4-6` Token 单行指令 + 按需 `EBNF` 语法**（兼顾流式提前量与小模型准确率）；并在 [`design.md`](../design.md) 中严格区分**补偿型部件**（门户锚点配额、声调纠偏，随端侧模型变强随时减薄）与**边界型部件**（密码页遮蔽、画面围栏、倒计时确认，永久保留）。 |
| **7. `CLI + Server + SDK` 同构架构与屏幕操控** | 居中 `App Server / Engine` 通过标准协议同时驱动 CLI、桌面端、Web 与 IDE 插件；桌面 `Computer Use` 依赖点击穿透浮层与 `Esc` 全局急停热键。 | 四层五包同构：`stream` (L0) -> `duplex-core` (L1) -> `protocol` `HostSessionCoordinator` (L2) 居中，同时驱动 **`omni-gateway`**（WS 服务 / CLI / SDK / MCP，L3）与 **Chrome MV3 插件**（`BrowserOmniRuntime` + Shadow DOM 穿透标注层 + 语音 / 双击 `Esc` `0 ms` `epoch++` 急停，L3）。 |

### 10.1 上下文压缩漏斗 vs 入口分流与单次投影

文本工具输出偶发超长，塞进 `messages[]` 后再按四级漏斗清理即可；高频网页帧与每帧几十个 UI 锚点如果先进历史数组，几秒内就会挤满小模型窗口。因此在入口直接按生命周期拆成静止帧去重、当帧瞬时投影 `ephemeralTail`（`pi.on("transform_outbound")`）与干净子句历史（`cleanText`）三条支路：

<div align="center">
  <img src="./assets/ch1-compaction-zh.svg" width="100%" alt="第 1 章对比：事后四级压缩漏斗与入口分流单次投影" />
</div>

### 10.2 Agent Scaffold（脚手架）与 Harness（工作流）

底层脚手架提供正交的扩展原语，上层工作流把原语拼成垂直闭环。在全双工微内核里，脚手架原语收敛为流式动词注册、零等待同步阀门与 `.ts` / `.mjs` 热重载隔离：

<div align="center">
  <img src="./assets/ch2-scaffold-harness-zh.svg" width="100%" alt="第 2 章对比：Agent Scaffold 脚手架与 Harness 工作流" />
</div>

### 10.3 文件系统记忆（文件即真相）与三层状态隔离

仓库根目录统一放置精简的 [`AGENTS.md`](../AGENTS.md) 充当文档地图；运行期状态则严格拆成单次提示 `ephemeralTail`（`pi.on("transform_outbound")`）、跨窗笔记 `VFS` 与零 Token 恢复账本 `appendEntry`，并在 `bus.isQuiescent === true` 的安全点归并落盘：

<div align="center">
  <img src="./assets/ch3-file-memory-zh.svg" width="100%" alt="第 3 章对比：文件系统记忆与三层状态隔离" />
</div>

### 10.4 单轨串行瀑布图 vs 四轨并发 Perfetto 火焰图

没有离散轮次号以后，靠 `createCausalSpanExtension` 与 `formatPerfettoTraceJson`（网关同步暴露 `GET /api/traces/perfetto`）把上行感知、换行前预移、后台慢动词、物理回执画进 [Perfetto](https://ui.perfetto.dev) 的四条并行轨道，并用竖线标出每次 `steer` 触发的 `epoch++` 切面：

<div align="center">
  <img src="./assets/ch4-observability-zh.svg" width="100%" alt="第 4 章对比：单轨串行瀑布图与四轨并发 Perfetto 火焰图" />
</div>

### 10.5 常驻在线强制异步（`assistantForceAsync`）vs 原生慢轨校验门

半双工编码 Agent 一旦切入常驻在线助手模式，为避免同步子任务卡死输入队列，必须强制子任务转后台异步运行；全双工总线从起点就让输入流与慢动词并行解耦，并在回包入口核对 `(epoch, generation)` 丢弃打断前的旧结果：

<div align="center">
  <img src="./assets/ch5-async-workers-zh.svg" width="100%" alt="第 5 章对比：常驻模式强制异步与原生慢轨过期校验门" />
</div>

### 10.6 模型与 Harness 协同设计：甜点区与减法演进

动作格式选在 `4-6` Token 单行指令加按需 `EBNF` 约束，避开纯自由文本的不可控与长 JSON 的闭合等待；同时按 [`design.md`](../design.md) 准则 6 把迁就端侧小模型的补偿型部件与守住外部物理风险的边界型部件分开维护：

<div align="center">
  <img src="./assets/ch6-codesign-zh.svg" width="100%" alt="第 6 章对比：模型与 Harness 协同设计甜点区与减法准则" />
</div>

### 10.7 `CLI + Server + SDK` 多端拓扑与屏幕穿透操控

居中的同构会话协调器 `HostSessionCoordinator` 同时支撑服务端网关（WebSocket / CLI / SDK / MCP）与浏览器侧边栏直连模式，前端复用点击穿透的 Shadow DOM 标注层与语音 / 双击 `Esc` 急停机制：

<div align="center">
  <img src="./assets/ch7-topology-zh.svg" width="100%" alt="第 7 章对比：多端同构拓扑与屏幕点击穿透操控" />
</div>

### 10.8 慢动作与过期世界的四类背压容错法则（`design.md` §4）

在全双工执行中，「键鼠动作或本地探测还没跑完，第 `16 ms` 的新视频帧已经到达」是常态。系统按 [`design.md`](../design.md) 第四节执行四条确定性背压法则，宁可截断重算，绝不在过期坐标上盲目补点：

<div align="center">
  <img src="./assets/slow-action-backpressure-zh.svg" width="100%" alt="全双工 Agent 四类慢动作与过期帧背压容错机制" />
</div>

1. **在途键鼠与流式打字防连点（法则 A）**：执行器采用有界单通道串行队列（上限 `32` 批，超限报 `queue_full`；流式打字未收尾插进冲突指令报 `command_before_typing_completed`）；逐帧状态头携带 `Round-trip time` 与单调序号账本 `Confirmed commands`（如 `#42 click 320,240`），模型据此区分「动作仍在途中」与「确实未生效」。
2. **过期参考帧整批截断（法则 B）**：一旦非被动动作命中 `DisplayFrameFence` 过期（`stale_input_context` 或切屏缺图 `missing_display_picture`），立即截断并清空本批后续全部未执行动作，强制释放所有长按键（`releaseAllHeldInputs`），并在下一帧状态头附加恢复提示。
3. **本地 `inspect` 单飞与超时降级（法则 C）**：并发重入请求直接返回 `inspection_pending`；超过 `450 ms` 硬截止时间立即中断等待并返回 `inspection_timeout`，让模型退回直接看视频帧继续操作。
4. **`confirm` 冻结、`review_cancelled` 与滞后熔断（法则 D）**：`confirm` 倒计时期间原地冻结同批后续动作，按 `Esc` 或语音取消时回传 `review_cancelled` 清空同批尾队列；当参考帧落后实时画面超过 `15 s` 时触发 `lag_circuit_breaker` 熔断对齐新帧。

---

## 延伸阅读

- **仓库全局目录地图**：[`AGENTS.md`](../AGENTS.md)
- **五章渐进式工程拆解**：[《全双工 Agent 设计手册》](./README.md)（[第一章：循环与五个原语](./01-from-turns-to-streams.md) · [第二章：观察空间与上下文](./02-observation-and-context.md) · [第三章：流式行指令](./03-streaming-actions.md) · [第四章：扩展系统](./04-extensions.md) · [第五章：可观测性与验收](./05-observability-and-eval.md)）
- **架构红线与反模式清单**：[`design.md`](../design.md)
- **微内核 API 与最小示例**：[`packages/duplex-core/README.md`](../packages/duplex-core/README.md)
