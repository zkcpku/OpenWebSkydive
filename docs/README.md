# 全双工 Agent 设计手册：从回合制到边听边动

**简体中文** | [English](./README.en.md)

**以 OpenWebSkydive 的实际源码为依据，拆解一个能边听、边看、边操作浏览器的 Agent 如何组织循环、上下文、动作、扩展与验收。**

大多数命令行或聊天 Agent 默认运行在**回合制**里：用户把话说完，模型思考并发出 JSON 工具调用，宿主执行工具，等结果回来再开始下一轮。[`pi`](https://github.com/badlogic/pi-mono) 与 [《Pi Agent 从入门到精通》(`pi-agent-book`)](https://github.com/Dante-dan/pi-agent-book) 把这套回合制 Coding Agent 拆解得非常清楚。

一旦把麦克风和实时屏幕接进来，前提就变了：用户开口时网页还在滚动，一句话没说完可能就要开始移动鼠标，看到模型点错位置会立刻插一句“不对，看右边那个”。如果继续套用“等整句说完 → 等 JSON 右花括号闭合 → 挂起循环等人工确认”的回合制结构，交互就会处处卡顿。

这本手册延续 `pi-agent-book` 的工程视角，不堆砌数学符号，只回答五个具体问题：全双工循环到底改了哪里、怎么看清动态屏幕而不烧空算力、怎么让动作不等闭合就先动起来、怎么在不阻塞流的前提下写扩展、以及没有轮次号以后怎么查事故和做评估。

## 开始阅读

| 章节 | 这一章解决什么问题 | 对应核心代码 |
| :--- | :--- | :--- |
| [第一章 从回合制到全双工：循环与五个原语](./01-from-turns-to-streams.md) | 回合制在语音和盯屏场景卡在哪三处？输入流和动作流同时跑时，唤醒、安全点、取消、抢占、快慢分离这五个原语怎么落地？`coSpeak`、`steer`、`followUp` 各走哪条路？`session.bootstrap` 与三路解耦流为什么不在回执里带截图？ | [`packages/duplex-core/src/kernel.ts`](../packages/duplex-core/src/kernel.ts)、[`packages/protocol/src/host-session.ts`](../packages/protocol/src/host-session.ts) |
| [第二章 观察空间与上下文：盯屏、坐标与窗口](./02-observation-and-context.md) | 屏幕一直在变，怎样既不漏关键变化又不重复编码静止画面？为什么坐标换算该交给程序？页面跳走后怎样按法则 B 整批截断过期动作并释放长按键？`32 KiB` 环境说明书、逐帧状态头与乐观锁 `VFS` 各管什么？ | [`packages/protocol/src/fence.ts`](../packages/protocol/src/fence.ts)、[`packages/protocol/src/vfs.ts`](../packages/protocol/src/vfs.ts) |
| [第三章 动作空间：从 JSON 工具调用到流式行指令](./03-streaming-actions.md) | 为什么 JSON 工具调用会拖慢实时操作？单行指令怎样在 `\n` 到达前提前移光标、逐字打字？执行端如何靠单通道队列与 `#序号` 确认账本防连点？工具变多后怎样按需激活？ | [`packages/duplex-core/src/stream-parser.ts`](../packages/duplex-core/src/stream-parser.ts)、[`packages/chrome-extension/src/cdp-controller.ts`](../packages/chrome-extension/src/cdp-controller.ts) |
| [第四章 扩展系统：把规则与新动词装进流里](./04-extensions.md) | 改提示词、写 YAML 工作流还是写扩展？三平面 `pi.on` / `pi.observe` / `watch()` 为什么在 `before_action` 采用 Fail-Closed 同步门禁？`confirm` 倒计时如何原地冻结队列并通过 `ToolReceipt` 闭环处理确认或 `Esc` 取消？ | [`packages/omni-gateway/src/extension-loader.ts`](../packages/omni-gateway/src/extension-loader.ts)、[`examples/extensions/`](../examples/extensions/) |
| [第五章 可观测性与评估：查世界，不听汇报](./05-observability-and-eval.md) | 没有离散轮次号以后，怎样用 `epoch` 串起 Perfetto 四轨火焰图与轻量物理回执 `motor_ack`？慢速 `inspect` 如何防重入并在超时时降级回纯视觉？怎样在真实 Chromium DOM 上独立验收？ | [`packages/duplex-core/src/spans.ts`](../packages/duplex-core/src/spans.ts)、[`benchmarks/run-eval.mjs`](../benchmarks/run-eval.mjs) |

想在一页内对照 Claude Agent SDK 快速掌握完整消息生命周期、并发策略与全部插座，可先读 **[《全双工 Agent 循环工作原理》(`agent-loop.md`)](./agent-loop.md)**（[English](./agent-loop.en.md)）；遇到陌生词可随时翻阅 **[术语表](./GLOSSARY.md)**；想按具体机制直接跳进实现文件，可查 **[源码导读](./SOURCES.md)**；参与代码演进与代码审查时，请对照根目录的 **[设计准则 (`design.md`)](../design.md)**。

## 贯穿案例

想象你打开购物网站挑选笔记本电脑，打开侧边栏对助手说：“往下翻翻，把 16G 内存、价格合适的款式记下来对比一下，挑好去结账页停住让我看一眼。”

要把这件事做好，Harness 需要配合模型解决一连串现场问题：

1. 你边看边补一句“顺便看下重量”时，不能把正在滚动的页面打断重来（`coSpeak` 边听边做）；
2. 你突然发现它点向广告位，喊出“不对，停一下”时，必须立刻撤掉还没落下的点击（`steer` 抢占，`epoch++`）；
3. 列表滚走以后，模型根据 300 毫秒前旧截图算出的点击坐标已经失效，不能误点新位置上的按钮（画面过期围栏 `DisplayFrameFence`）；
4. 记笔记需要一个轻量的 `pin X,Y : 备注` 动作，一边在网页上画圈标注，一边写进会话内的 `pins.md`；
5. 进入结账页后，哪怕模型受网页文案诱导发出了 `click`“立即支付”，宿主也必须在点击真正落到页面前把它拦住，改成 4 秒倒计时确认环（`confirm 4000`），给你按 `Esc` 取消的时间。

五章内容都会回到这个案例，逐步把对应零件装进系统；第四章对应的完整单文件扩展可以直接在 [`examples/extensions/pin-compare-extension.mjs`](../examples/extensions/pin-compare-extension.mjs) 中读到并运行。

## 动手验证（无需 GPU 或模型账号）

安装 Node.js 20+ 与 `pnpm` 后，在仓库根目录运行下面两条命令，几秒内即可跑通全书核心机制与真实无头浏览器评测：

```bash
# 1. 运行双工微内核演示：逐字符解析吞吐、换行前光标预移、结账点击改写与旁路探针隔离
pnpm demo:duplex

# 2. 运行协议微基准 + 6 项真实 Chromium MV3 任务验收（约 5 秒，免模型权重）
pnpm eval:fast
```

如果你手头有 Apple Silicon Mac（8GB 内存以上），运行 `./start.sh --browser` 可以直接拉起本地 `Qwen3-VL-4B` + `SenseVoiceSmall` 服务和预装插件的浏览器；也可以运行 `pnpm eval:duplex-live` 观察真实本地 4B 模型热加载 `.ts` / `.mjs` 扩展的过程。

## 三种能力标记

参照 `pi-agent-book` 的做法，正文明确区分三类内容，避免把“提示词愿望”说成“系统保证”：

- **【内建】**：当前仓库源码已经默认实现并有自动化测试覆盖的行为（例如静态帧去重、`epoch` 抢占作废、密码页遮蔽、`.ts` 扩展热重载）。
- **【扩展】**：内核留出了接口，需要挂载扩展才会生效的策略（例如购物比价 `pin` 动词、科研域名按需解锁 `cite` 动词、自定义审计日志导出）。
- **【边界】**：单靠 Agent 框架自身做不到、必须依赖浏览器内核、操作系统或远端服务端配合的真实限制（例如取消信号撤不回已经发出的网络支付请求；进程内扩展检查挡不住同进程恶意代码直接读写文件系统）。

## 致谢与延伸阅读

本手册的章节组织、概念拆解方式与“内建 / 扩展 / 边界”标尺，直接受以下作品启发：

- **[Dante-dan/pi-agent-book（《Pi Agent 从入门到精通》）](https://github.com/Dante-dan/pi-agent-book)**：特别是第六章关于观察与动作空间五个控制原语（唤醒、安全点、取消、抢占、快慢分离）的归纳，以及第五章关于扩展插座与补偿型 / 边界型部件的讨论。
- **[badlogic/pi-mono](https://github.com/badlogic/pi-mono)**：展示了把流传输底座（`pi-ai`）、内核（`pi-agent-core`）与具体产品运行时拆开、用单文件扩展承载策略的简洁设计。本项目的 `@openskydive/stream`、`@openskydive/duplex-core` 与 `@openskydive/protocol` 分层直接借鉴了这一思路。
