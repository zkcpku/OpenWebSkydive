# 第五章 可观测性与评估：查世界，不听汇报

**简体中文** | [English](./05-observability-and-eval.en.md)

> **阅读路线**：先解决没有离散轮次号以后“出了事故怎么串起整条证据链”（5.1）；再看旁路观察 `pi.observe` 怎样做到写慢日志也不拖慢主干流（5.2）；接着用同一套微内核跑通浏览器、语音改代码和机械臂限位三个场景，检验抽象有没有夹带私货（5.3）；最后落实 `pi-agent-book` 第七章的核心准则：评估对象是“模型 + Harness”，验收要查真实世界状态，不听模型口头汇报（5.4）。

---

## 5.1 没有轮次号以后，怎么查事故现场？

在回合制 Agent 里查问题很直观：打开日志翻到第 4 轮（`turn_id = 4`），看这一轮喂了什么提示词、模型调了什么工具、工具返回了什么报错。

到了全双工流里，用户第 1 秒开口、第 2 秒模型开始预移光标、第 2.3 秒用户补了半句 `coSpeak`、第 2.8 秒护栏把结账点击改写成了倒计时、第 3.1 秒用户喊“停”触发抢占。所有事件交织在一条时间线上，没有整齐的“第几轮”。更麻烦的是：**模型吐出了 `click 420,310\n`，不代表浏览器真的点下去了**，中间可能被护栏改写了，可能被画面过期围栏拦了，也可能在浏览器排队时被用户按 `Esc` 掐掉了。

**【内建】** 为了让事故现场随时能还原，系统用两样东西替代传统的轮次日志：

### 1. 以 `epoch` 分组的追踪记录 `DuplexSpanRecord`

[`causalSpanExtension`](../packages/protocol/src/duplex-extensions.ts)（底层复用 [`createCausalSpanExtension`](../packages/duplex-core/src/spans.ts)）把同一个 `epoch` 内发生的所有关键节点串在同一个 `traceId`（如 `skydive:epoch:3`）下面：

| Span 名称 | 记录什么事实 | 关键诊断字段 |
| :--- | :--- | :--- |
| `duplex.percept` | 一条非静默输入进入当前 `epoch` | `kind`、`deliveryMode`（`co-speech` / `interrupt` / `follow-up`）、`quiescent` |
| `duplex.impulse` | 一行动作从 `begin` 预移到 `ready` 或 `cancelled` 的全过程 | `preNewlineHeadStartMs`（换行前提前移动了多少毫秒）、`rewrittenFrom`（是否被护栏改写及原因） |
| `duplex.verb.execute` | 自定义异步动词的实际运行耗时与结局 | `verb`、`durationMs`、`fenced`（结果回来时是否因 `epoch` 已变而被丢弃）、`error` |
| `duplex.motor.ack` | 浏览器真正执行完一批物理动作后发回的回执 | `batchSeq`、`completedCount`、`executionMs`、`sleepCreditSavedMs` |
| `duplex.epoch.preempt` | 为什么发生抢占并把 `epoch` 加 `1` | `previousEpoch`、`nextEpoch`、`reason`、`cancelledCount`（当场作废了几条半行指令） |

排查“为什么刚才那一下没点上去？”时，不再靠猜：翻开 `skydive:epoch:3` 的几条 Span，一眼就能看清它是在解析阶段 `cancelled` 了、在护栏里 `rewrittenFrom: "click"` 改成了确认环、还是根本没收到浏览器的 `duplex.motor.ack` 回执。需要看多流并发时间线时，直接调用内建的 `formatPerfettoTraceJson(spans)`（或对运行中的网关执行 `curl -s http://127.0.0.1:8787/api/traces/perfetto > trace.json`）即可导出标准 Chrome Trace / [Perfetto (`ui.perfetto.dev`)](https://ui.perfetto.dev) JSON，把上行感知、换行前预移、后台慢动词、物理回执四条并发轨道与 `epoch++` 抢占竖线画在同一张火焰图上：

<div align="center">
  <img src="./assets/ch4-observability-zh.svg" width="100%" alt="单轨串行瀑布图与四轨并发 Perfetto 火焰图对比" />
</div>

### 2. 动作发出去不算完：物理回执 `motor_ack` 与等待时间折算

在浏览器里执行一串动作（比如平滑移动光标、点击、等动画 300 毫秒）需要真实物理时间。

- **执行回执 `motor_ack` 与批次截断归因（`truncatedReason`）**：Chrome 插件每跑完一批指令，都会把实际跑完的 `#序号` 指令、光标坐标、长按修饰键以及是否触发慢动作截断（`stale_input_context`、`review_cancelled`、`queue_full`、`command_before_typing_completed`、`lag_circuit_breaker`）回传给协调器，绝不捆绑截图。
- **推理与建连耗时自动抵扣 `sleep` 等待（[`SleepCreditCalculator`](../packages/protocol/src/fence.ts)）**：如果模型请求等待页面动画 `sleep 500`，而模型解码这行指令（或建连握手 `elapsedCreditMs`）已经花了 `320 ms`，插件只补足剩下的 `180 ms`，并把省下的 `320 ms` 记入 `sleepCreditSavedMs`，既不抢跑也不死等双倍时间。
- **慢速本地探测 `inspect` 单飞与超时降级（[`design.md`](../design.md) 法则 C）**：大型页面抓取无障碍树若未完成又被重入请求，立即短路返回 `inspection_pending`；超过 `450 ms` 硬截止时间立即返回 `inspection_timeout`，让模型放弃等待结构化树、直接退回看实时视频帧操作：

<div align="center">
  <img src="./assets/slow-action-backpressure-zh.svg" width="100%" alt="全双工 Agent 四类慢动作与过期帧背压容错机制" />
</div>

---

## 5.2 旁路观察 `pi.observe`：慢日志绝不能反压快动作

假设你写了一个黑匣子扩展（如 [`examples/extensions/flight-recorder-extension.mjs`](../examples/extensions/flight-recorder-extension.mjs)），把每一条 Span 实时写进本地 `.jsonl` 文件，或者通过 HTTP 发给远端 Langfuse / OpenTelemetry 收集器。如果磁盘偶发卡顿 100 毫秒，甚至远端收集器挂了抛异常，能影响正在进行的语音浏览吗？

**绝对不能。**

**【内建】** 这就是为什么内核把“改变行为的拦截插座 `pi.on(...)`”和“只看不改的观测旁路 `pi.observe(...)`”严格分开：

```ts
// 简化自 packages/duplex-core/src/kernel.ts
emitObservation(channel, payload, ctxFactory) {
  for (const entry of this.observers) {
    // 放进微任务异步派发，主干动作流耗时严格为 0
    queueMicrotask(async () => {
      try {
        await entry.observer(payload, ctxFactory(entry.owner));
      } catch (err) {
        // 慢 I/O 报错只记入该扩展自己的诊断计数，绝不往主循环冒泡
        this.recordExtensionError(`observe:${channel}`, err, entry.owner.name);
      }
    });
  }
}
```

哪怕某个 `pi.observe("*")` 观察者在里面 `await` 慢网络请求，甚至直接 `throw new Error("disk full")`，主干上的光标移动、打字和急停抢占也不会受到一丝拖累，错误还会按扩展名字精确记在 `diagnostics().errorsByExtension` 名下，一眼定位是谁坏了。

---

## 5.3 检验内核有没有夹带私货：三个领域的同构验证

设计 `@openskydive/duplex-core` 时，我们给自己定了一条检验标准：如果这个微内核真的抓住了全双工交互的本质原语，那它在**不引入一行浏览器 DOM 代码**的前提下，应该能直接拿去驱动完全不同的实时场景。

**【内建】** 在 [`packages/duplex-core/test/duplex-core.test.ts`](../packages/duplex-core/test/duplex-core.test.ts) 与 [`examples/duplex-paradigm-demo.mjs`](../examples/duplex-paradigm-demo.mjs) 中，同一套 `DuplexBus` 跑通了三个时间尺度各异的闭环：

| 场景 | 输入流喂什么 | 行指令长什么样 | `pi.on("before_action")` 护栏管什么 | 抢占 `epoch++` 发生时干什么 |
| :--- | :--- | :--- | :--- | :--- |
| **1. 浏览器共览（毫秒至秒级）** | 网页帧 + 语音子句 | `c420,310`、`pin 320,480 : Air` | 结账页把 `click` 改写成 `confirm 4000` 倒计时 | 作废半行指令、撤掉未点下的确认环 |
| **2. 语音辅助改代码（秒级）** | 口述需求 + 测试输出 | `edit src/a.ts`、`run rm -rf ...` | 把危险 `run rm -rf` 改写成待确认命令并自动跳过 `run.execute` | 通过 `ctx.signal` 终止正在跑的长耗时单测 |
| **3. 机械臂高频控制（十毫秒级）** | 关节位置与力矩读数 | `joint 120,-40,85 speed=900` | 在 `< 0.05 ms` 内把超速 `speed=900` 钳位回安全上限 `speed=200` | 急停按钮触发 `epoch++`，半途轨迹点立即全部丢弃 |

三个场景拼装的代码不同，但底层的 `epoch` 过期丢弃、逐字符解析、不阻塞改写和旁路追踪完全是同一份几百行的内核代码。落回浏览器产品本身时，居中的 `HostSessionCoordinator` 同样以一份同构会话逻辑同时驱动网关服务端（WebSocket / CLI / SDK / MCP）与 Chrome MV3 侧边栏直连模式：

<div align="center">
  <img src="./assets/ch7-topology-zh.svg" width="100%" alt="多端同构拓扑与屏幕点击穿透操控对比" />
</div>

---

## 5.4 评估：查真实网页状态，不听模型自我汇报

`pi-agent-book` 第七章有一句非常扎心的提醒：**“评估对象是模型加 Harness；验证器要查世界，不听汇报。”**

在浏览器 Agent 里，“听模型汇报”尤其危险：模型输出完 `click 512,640\n` 后接着输出一句 `say 已经帮您成功提交报销单了！`，可实际上因为下拉框没展开，表单根本没提交上去。如果评测脚本只检查模型输出里有没有 `click` 或有没有说“成功”，拿到的 `100%` 通过率全是水分。

**【内建】** 本仓库把验证拆成由快到慢、全部**直接检查外部真实状态**的四层，你在本地随时可以跑：

```mermaid
flowchart TB
  L1["第 1 层：解析与微内核不变量 (pnpm test · ~4s)<br/>1,000 组随机切块差分测试 + 抢占/热重载围栏断言"] --> L2["第 2 层：无头 Chromium MV3 真实 DOM 验收 (pnpm eval:fast · ~5s)<br/>6 项标准网页任务：查真实 input.value / 下拉选中值 / 提交后 DOM 状态"]
  L2 --> L3["第 3 层：高密度中文门户与共览标注验收 (pnpm eval:hupu)<br/>12 项任务：瀑布流滚动、轮播拖拽、新标签页跟随、Shadow DOM 画框核验"]
  L3 --> L4["第 4 层：真实本地 4B 模型 + 语音流端到端评测 (pnpm bench:co-speech / eval:duplex-live)<br/>实测开口预热首包延迟、边说边填表提前量与 .ts 扩展零样本调用"]
```

打开 [`benchmarks/run-eval.mjs`](../benchmarks/run-eval.mjs) 可以看到，每一道题跑完后，验证脚本都是直接进 Playwright 无头浏览器的真实页面读取 `document.querySelector(...)` 的表单值、选中态、或者 Shadow DOM 标注层里实际渲染出来的 SVG 节点几何属性。模型自己说“点中了”不算数，网页状态真变了才算数。

同时，做回归对比时建议始终把两项指标分开看：

- **准确率指标**（如 `6/6`、`12/12` 任务完成率，以及护栏对敏感页/危险点击的拦截率）：检验边界有没有守住；
- **流式体感指标**（如子句热态首包 `TTFT`、换行前光标预移提前量 `preNewlineHeadStartMs`、说完话到表单真正提交完的等待毫秒数）：防止某次改动虽然没把功能改坏，却悄悄退化回了“等整句说完才动”的慢吞吞体验。

---

## 练习与参考答案

### 练习 1：从 Span 还原现场
你在排障日志里看到同一个会话连续出现了下面四条记录：
1. `skydive:epoch:5` / `duplex.impulse`：`id="act_9"`, `op="ready"`, `kind="confirm"`, `rewrittenFrom="click"`, `preNewlineHeadStartMs=38`
2. `skydive:epoch:5` / `duplex.epoch.preempt`：`previousEpoch=5`, `nextEpoch=6`, `reason="voice_barge_in:算了先不买"`
3. `skydive:epoch:5` / `duplex.verb.execute`：`verb="pin"`, `durationMs=120`, `status="fenced"`
4. 没有出现 `epoch=5` 对应确认完成后的点击执行回执。

请还原这短短一秒钟里界面上发生了什么？`pin` 的返回文字有没有被塞进模型下一轮上下文里？

<details>
<summary><b>查看参考答案</b></summary>

1. 模型原本想直接点击某个位置（`click`），在换行符到达前 `38 ms` 光标已经提前移了过去；换行后被护栏插件在流上改写成了倒计时确认环（`confirm`）。
2. 在倒计时还没走完时，用户开口说了“算了先不买”，语音急停快路径当场把 `epoch` 从 `5` 推到了 `6`，撤掉了确认环，因此最终没有发生真实点击。
3. 与此同时，`epoch = 5` 时启动过一个耗时 `120 ms` 的 `pin` 异步动词，等它跑完准备回注结果时当前已经是 `epoch = 6` 了，所以被标记为 `status="fenced"` 丢弃，它的返回文字**没有**混进新的模型上下文里。

</details>

### 练习 2：怎样设计防作弊的验收条件？
你要评测“把页面滚到最底部的评论区，找到点赞数最高的一条评论并用 `box` 框出来”这道题。如果验收脚本只判断“页面发生过 `scroll` 且 Shadow DOM 里存在一个 `<rect>` 框”，会漏掉什么典型失败？应该怎么写验收条件？

<details>
<summary><b>查看参考答案</b></summary>

如果只查“滚过且画了框”，模型随便往下滚 100 像素（根本没到评论区），然后在屏幕正中央瞎画一个框就能混过关。可靠的独立验收应当直接向浏览器查询被测目标元素（最高赞评论 DOM 节点）当前的真实 `getBoundingClientRect()`，检查：
1. 该评论节点当前确实进入了视口可见区域；
2. Shadow DOM 里画出的标注框矩形与该评论节点的真实包围盒中心落入合理重合范围（IoU 或中心点偏差阈值内）。

</details>

---

## 带走几句话

1. 全双工流里没有轮次号，靠 `epoch` 把输入、换行前预移、护栏改写、异步动词和浏览器物理回执 `motor_ack` 串成完整证据链。
2. 只读观察一律走 `pi.observe` 微任务旁路：慢日志、写磁盘或远端上报就算挂了，也不能给实时动作流增加一毫秒背压。
3. 同一个 `@openskydive/duplex-core` 微内核能原样跑通网页共览、语音改代码和机械臂限速，说明五个控制原语不依赖特定业务外壳。
4. 验收永远查真实世界状态（DOM 值、页面跳转、标注几何位置），不听模型口头汇报，并同时盯住任务完成率与流式延迟两根标尺。

---

上一章：[第四章 扩展系统：把规则与新动词装进流里](./04-extensions.md) · 附录：[术语表](./GLOSSARY.md) · [源码导读](./SOURCES.md) · [返回目录](./README.md)
