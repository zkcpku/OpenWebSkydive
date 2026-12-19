# 第一章 从回合制到全双工：循环与五个原语

**简体中文** | [English](./01-from-turns-to-streams.en.md)

> **阅读路线**：先看回合制循环在语音和动态网页里卡在哪三处（1.1），再拆开全双工总线的最小结构与 `epoch`（1.2），接着对比运行中到达的三类输入该怎么分流（1.3），看清取消和抢占做得到什么、做不到什么（1.4），最后把这整章收束到五个跨场景共用的控制原语上（1.5）。

---

## 1.1 回合制是一种约定，不是物理定律

一个最简的命令行 Agent 往往长成两层 `while` 循环：外层等用户输入，内层调模型、跑工具、把工具输出塞回上下文，直到模型不再调用工具为止。`pi` 把这套结构写得非常干净：在终端改代码时，你不输入回车它就不动，工具跑完之前页面也不会自己长出新按钮。

可一旦回到目录里的贯穿案例，当你开着麦克风浏览购物网站，边滚屏边说“往下翻翻，把 16G 内存、价格合适的记下来，顺便看下重量”，回合制立刻撞上三处等待：

1. **等整句说完才启动（Turn-EOS 等待）**：人在看网页时常把一句话拆成两三个短句，中间停顿两百毫秒看屏幕反应。如果非等静音满 `700–800 ms` 才把录音和截图发给模型，你说话的那几秒里 GPU 完全闲着，说完还得再等一轮视觉编码。
2. **等右花括号闭合才动手（JSON 闭合等待）**：就算模型已经想好要点 `(420, 310)`，只要输出格式是 `{"name":"click","arguments":{"x":420,"y":310}}`，宿主就必须干等最后一个 `}` 到达才能解析参数。在本地 4B 模型上，这二十多个格式 Token 白白吃掉了几百毫秒。
3. **等工具或人工确认返回才继续（`await` 阻塞等待）**：回合制扩展习惯在 `tool_call` 里写 `await confirm("确定点击吗？")`。在命令行里，挂起主循环毫无问题；但在实时音视频流里，挂起消费循环会让后续到达的语音分片、屏幕帧和模型正在吐出的字符一起积压。

<div align="center">
  <img src="./assets/duplex-paradigm-zh.svg" width="100%" alt="回合制循环与全双工事件总线对比" />
</div>

把“轮流说话、世界静止”的假设拿掉以后，Harness 的职责就从“替模型切回合”变成了**管理两条同时流动的管道**：一条往模型送观察（语音子句、网页关键帧、执行回执），一条从模型接动作（移动、点击、输入、标注、静默）。

---

## 1.2 全双工总线的最小结构

**【内建】** 在本仓库里，这两条管道的公共骨架抽成了零第三方依赖的 [`@openskydive/duplex-core`](../packages/duplex-core/src/index.ts)，浏览器专用的 [`DuplexAgent`](../packages/protocol/src/duplex-agent.ts) 只是挂在它上面的一个具体领域配置。

去掉类型声明后，内核循环做的事用十几行伪代码就能看懂：

```js
// 简化自 packages/duplex-core/src/bus.ts 与 kernel.ts
class DuplexBus {
  epoch = 1; // 单调递增的整数序号，每次打断 +1

  // 1. 输入管道：环境变化随时进来，经过同步过滤后交给模型
  ingest(percept) {
    const clean = this.runInputFilters(percept, this.epoch);
    if (clean === null) return; // 例如敏感密码页或静止重复帧被直接拦截
    this.sendToModel(clean);
  }

  // 2. 动作管道：模型每吐出一小块字符，立刻增量解析，不等整段结束
  feed(tokenChunk, sourceEpoch = this.epoch) {
    if (sourceEpoch < this.epoch) return []; // 旧 epoch 的残余输出直接丢弃
    for (const item of this.parser.feed(tokenChunk, this.epoch)) {
      const checked = this.runActionGuards(item); // 同步检查：放行、拦截或改写
      if (checked) this.dispatchToEnvironment(checked);
    }
  }
}
```

这里最关键的变量只有一个：**`epoch`**。

回合制系统靠 `turn_id` 区分“这是第几轮对话”；全双工流里你边说模型边动，根本切不出整齐的轮次。但我们仍然需要回答一个生死攸关的问题：**“现在到达浏览器的这记点击，依据的意图还算数吗？”**

`epoch` 就是这个问题的答案。只要没有发生打断，你说补充要求、模型继续滚屏，大家都处在同一个 `epoch` 里；一旦你说出“不对，停一下”，或者打开了受保护的密码管理页，内核立刻把 `epoch` 加 `1`。所有还卡在半路的半行指令、网络延迟后才抵达的旧模型分片、以及后台刚跑完的旧异步任务，只要身上的 `sourceEpoch < 当前 epoch`，一律在入口处丢弃。

此外，当模型看到新画面或听到半句话，判断“现在还不该操作”时，不需要硬凑一句客套话，只需输出一个单字符 `.`（`idle`）表示**主动静默**（我看见了，继续听你说）。

---

## 1.3 运行中又来了一句话：三种投递方式

Agent 正在往下滚屏找电脑时，你又开口了。这句话该怎么处理？一刀切地“全部排队等跑完”或者“全部掐断重来”都会很别扭。

**【内建】** [`DuplexKernelEngine.deliverIntent`](../packages/duplex-core/src/kernel.ts) 按意图性质把运行期输入分成三种投递方式：

```mermaid
flowchart LR
  In["运行期新输入到达"] --> Mode{"投递方式?"}
  Mode -->|"coSpeak (边听边做)"| Co["保持当前 epoch 不变<br/>直接并入输入流"]
  Mode -->|"steer (抢占转向)"| St["立即递增 epoch++<br/>取消半行与在途动作后送入"]
  Mode -->|"followUp (空闲续接)"| Idle{"当前 isQuiescent?"}
  Idle -->|"是"| Now["直接送入输入流"]
  Idle -->|"否"| Queue["排入待办队列<br/>等流与异步动作收尾再取"]
```

拿贯穿案例对照一下，三种方式的区别一目了然：

| 投递方式 | 购物案例里的真实话语 | 对 `epoch` 与在途动作的影响 | 与 `pi` 同名概念的差异 |
| :--- | :--- | :--- | :--- |
| **`coSpeak`** | 正在滚屏时补一句：“顺便看下机身重量” | `epoch` **不变**，滚屏不中断，新条件直接并入后续观察 | `pi` 无此模式（回合制模型不能边生成边补条件） |
| **`steer`** | 看到光标移向广告，喊：“不对，看右边那台！” | **立即 `epoch++`**，无需等当前工具跑完，半行指令直接作废 | `pi` 的 `steer` 要等当前批次工具执行完，在安全点才注入 |
| **`followUp`** | 输入 `/followup 挑完把对比表整理成三行摘要` | 先入队；等当前输出流停稳且后台动词归零（`isQuiescent`）再触发 | 与 `pi` 的 `followUp` 一致，都在当前工作彻底收尾后续接 |

这里有一个很容易踩坑的细节：**什么叫“当前工作彻底收尾（`isQuiescent`）”？**

如果只看“解析器里没有半行字符”，就会在两个空档误放行 `followUp`：一是请求刚发给模型、首个 Token 还没回来的网络等待期（TTFT）；二是模型已经输出完 `pin 320,480 : Air\n.`，但 `pin` 的异步写盘或网络查询还在后台跑。因此在 [`kernel.ts`](../packages/duplex-core/src/kernel.ts) 中，`isQuiescent` 同时守住四个条件：

```ts
// packages/duplex-core/src/kernel.ts
isQuiescent(parserHasPendingLine: boolean): boolean {
  return (
    !this.streamActive &&        // 模型没有正在吐字符
    !this.awaitingTurn &&        // 没有已发出但尚未收到首包的请求
    !parserHasPendingLine &&     // 解析器里没有没换行的半截指令
    this.inFlightEffects === 0   // 没有还在后台运行的异步动词
  );
}
```

另外要注意：一旦发生未声明保留队列的 `steer` 抢占，之前排在 `followUp` 里的“挑完做摘要”默认会被一并清空并返回在 `discardedFollowUps` 里，因为大方向都已经改了，继续自动执行旧计划的收尾步骤往往会帮倒忙。

---

## 1.4 取消与抢占做得到什么、做不到什么

喊出一声“停”以后，代码里到底发生了几件事？

1. **【内建】语音急停快路径（免模型往返）**：[`bargeInReflexExtension`](../packages/protocol/src/duplex-extensions.ts) 在输入插座里直接检查短句。一旦识别到 `"不对"`、`"停一下"`、`"算了"`、`"stop"`、`"cancel"` 等急停词（[`isSemanticAbortUtterance`](../packages/protocol/src/co-speech.ts)），不等大模型推理，当场调用 `ctx.preempt(...)` 把 `epoch` 加 `1`。
2. **【内建】作废半行与触发 `AbortSignal`**：解析器清空还没换行的半截文本，发出 `op: "cancelled"`；所有正在运行的自定义异步动词都会通过 `ctx.signal`（标准 `AbortSignal`）收到中断信号；浏览器侧正在执行的 `wait` 等待或逐字打字队列也会被 [`cdp-controller.ts`](../packages/chrome-extension/src/cdp-controller.ts) 立即掐断。
3. **【内建】说话期间提前预热（减少唤醒等待）**：检测到开口（`speech_started`）时，后台提前把当前网页截图编码进本地模型的视觉 KV 缓存；等你停顿 `200 ms` 说完半句（[`CoSpeechClauseDetector`](../packages/protocol/src/co-speech.ts)），直接复用热缓存解码，实测把本地 4B 模型的首包延迟压到了 `158–398 ms`。

但这里必须把 **【边界】** 说清楚：**取消能拦住“还没发出去的动作”，撤不回“已经落到外部世界的副作用”。**

- 如果模型刚输出到 `c420,`（还没换行），抢占能让这记点击根本不发生；
- 如果这记点击落在结账页，被第四章要讲的护栏改写成了 4 秒倒计时环 `confirm 4000`，你在 4 秒内喊停或按 `Esc`，点击同样不会发生；
- **【边界】** 但如果一记普通点击已经通过 Chrome CDP 派发到了网页上，网页已经向远端服务器发出了没有幂等保护的 `POST /api/pay` 请求，客户端的 `AbortSignal` 和 `epoch++` 都无法让远端数据库回滚。正因为取消撤不回已发生的外部写入，高风险动作才必须在**发出之前**由宿主拦成倒计时确认，或者由服务端接口自身提供幂等键与撤销能力。

---

## 1.5 收束：五个跨场景共用的控制原语

`pi-agent-book` 在第六章指出：无论是终端异步任务、实时语音、桌面操控还是机器人闭环，底层其实都在反复组合**五个控制原语**。把 OpenWebSkydive 的实现放进这张表里，全书的骨架就清楚了：

| 控制原语 | 要解决的问题 | 在本仓库里的具体落点 | 状态标记 |
| :--- | :--- | :--- | :--- |
| **1. 唤醒（Wakeup）** | 外界变化怎样让系统在合适时机响应，而不是死等或瞎忙？ | 开口预热视觉 KV + `200 ms` 韵律停顿切分子句（`CoSpeechClauseDetector`） | 【内建】 |
| **2. 安全点（Safe Point）** | 新信息或模式切换插在哪里才不会把动作劈成两半？ | 行指令的换行符 `\n` 边界、`followUp` 等待的 `isQuiescent` 空闲态 | 【内建】 |
| **3. 取消（Cancel）** | 已经启动的等待、打字或网络请求怎样尽快停下？ | `ctx.signal`（`AbortSignal`）、解析器 `cancelled` 事件、插件 `nack_cancel` | 【内建】/【边界】 |
| **4. 抢占（Preempt）** | 新意图到来时怎样让沿途残留的旧动作自动失效？ | 单调递增 `epoch++` + 画面过期围栏 `DisplayFrameFence` | 【内建】 |
| **5. 快慢分离（Fast/Slow Split）** | 毫秒级急停和安全拦截怎样不被几百毫秒的模型推理拖慢？ | 快路径：`pi.on("percept")` 急停/遮蔽、`< 0.1 ms` `pi.on("before_action")` 护栏、双光标预移；慢路径：VLM 视觉推理与异步动词 | 【内建】/【扩展】 |

半双工编码 Agent 演化到常驻在线模式时，同样会被迫把耗时子任务强制改为后台异步运行，防止堵死输入队列；全双工总线从起点就把慢动词放在后台并发执行，并在回包入口核对 `(epoch, generation)` 自动丢弃过期结果：

<div align="center">
  <img src="./assets/ch5-async-workers-zh.svg" width="100%" alt="常驻模式强制异步与全双工原生慢轨校验门对比" />
</div>

理解了这五个原语，后面四章只是把它们分别装进“眼睛（第二章）”、“手脚（第三章）”、“插件插座（第四章）”和“事故黑匣子（第五章）”里。

---

## 1.6 传输结构：1 次建连握手 + 三路解耦微循环

在工程落地上，全双工会话按 [`design.md`](../design.md) 第二节拆成「一次性建连握手（`session.bootstrap`）」与「运行期三路解耦流」：

1. **建连瞬间（仅 1 次）**：一次性提交模型档位（`reasoningEffort`）、幂等请求号 `submissionId`、建连前已流逝等待抵扣 `elapsedCreditMs`、客户端能力位（`previews / canvases / ink / inspect / frameTelemetry`）、`32 KiB` 以内的本机环境说明书与乐观锁 `VFS` 快照（`stateSnapshot`），响应只返回会话标识，不夹带模型输出。
2. **运行期三路解耦**：
   - **感知路**：视频帧（带 `captureTs` 与 `tabGeneration`）和语音子句独立持续上送，真实画面本身充当动作后的视觉结果；
   - **动作路**：键鼠与画笔指令按 `begin -> delta -> ready / cancelled` 流式下发；纯内存工具（`task`、`vfs`、`context`、`history`）直接在 `HostSessionCoordinator` 内存就地闭合，不绕行客户端往返；
   - **轻量回执路**：`computer.command.results` 只回报 `#序号` 完成列表、最新光标坐标、长按修饰键和批次截断原因（`truncatedReason`），**绝不捆绑截图**，避免阻塞控制通道与重复消耗视觉 Token。

---

## 练习与参考答案

### 练习 1：选对投递方式
用户在让助手自动填写一张包含 5 个字段的报销单。填到第 2 个字段时：
- 场景 A：用户补了一句“备注栏记得写上 Q4 集群”。
- 场景 B：用户发现填错了报销单类型，立刻说“停，应该选差旅报销，不是采购报销”。
- 场景 C：用户说“这张单子全部填完以后，顺便帮我截个框标一下总金额”。

请问 A、B、C 分别应该走 `coSpeak`、`steer` 还是 `followUp`？如果把 B 误走成 `followUp` 会发生什么？

<details>
<summary><b>查看参考答案</b></summary>

- **场景 A** 选 `coSpeak`：前几个字段的填写方向没变，只需把补充信息送进当前流，不必掐断正在输入的字符。
- **场景 B** 选 `steer`：表单大类错了，继续填后面的字段全是无用功，必须立刻递增 `epoch` 取消在途输入并切换选项。如果误走成 `followUp`，助手会先把错误的采购报销单老老实实填完甚至点到下一步，最后才看到纠错指令。
- **场景 C** 选 `followUp`：标总金额依赖整张表单先填完算好合计，等当前流和在途动作进入 `isQuiescent` 空闲态后再触发最稳妥。

</details>

### 练习 2：为什么语音急停不交给大模型判断？
既然多模态模型自己能听懂“不对，停一下”，为什么还要在 `bargeInReflexExtension` 里用一段简单的同步规则先匹配急停词并触发 `ctx.preempt`？这是补偿型部件还是边界型部件？

<details>
<summary><b>查看参考答案</b></summary>

这是典型的**快慢路径分离**，而且属于**边界型部件**。即使未来模型再聪明，把音频或文本送进模型做一轮推理也要几十到几百毫秒；而屏幕上的光标可能再过 `20 ms` 就点下去了。本地同步匹配能在 `< 0.1 ms` 内把 `epoch` 加 `1` 并向浏览器发出取消信号，把物理刹车的反应时间从“推理尺度”压回“程序尺度”。对于复杂委婉的改口（例如“要不我们还是看看联想吧”），再由慢路径的模型推理去理解并调整动作，两者互补而不冲突。

</details>

---

## 带走几句话

1. 回合制卡在三处等待：等整句说完、等 JSON 右括号闭合、等 `await` 钩子返回；全双工把输入和动作拆成两条并发流来消除这三处停顿。
2. 没有离散轮次号以后，靠单调递增的 `epoch` 判断一个动作还算不算数：一旦抢占，`epoch` 加 `1`，旧 `epoch` 的半行指令与异步回调全部丢弃。
3. 运行期新输入按意图分三路：补充条件走 `coSpeak`，纠错急停走 `steer`，收尾待办走 `followUp`（等 `isQuiescent` 空闲态再放行）。
4. 取消能掐断未发出的动作与本地等待，但撤不回已经落到远端服务器的非幂等请求；高危动作必须在落地前拦截。
5. 唤醒、安全点、取消、抢占、快慢分离这五个原语，是理解后面所有浏览器视觉、流式指令和扩展设计的共同底座。

---

下一章：[第二章 观察空间与上下文：盯屏、坐标与窗口](./02-observation-and-context.md) · [返回目录](./README.md)
