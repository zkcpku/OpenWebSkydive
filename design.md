# OpenWebSkydive 设计准则（`design.md`）

本文档记录 OpenWebSkydive 的核心架构取舍、代码分层纪律与演进红线。无论是修改微内核、调整浏览器协议，还是编写单文件扩展，都以这里的八条准则为标尺。单页循环与类型参考见 [`docs/agent-loop.md`](./docs/agent-loop.md)（[English](./docs/agent-loop.en.md)），五章教学拆解与贯穿案例见 [`docs/README.md`](./docs/README.md)。

---

## 1. 核心前提：从“切回合”退回“管双流”

半双工 Coding Agent 有两种很成熟的主循环写法：一种是以 [Claude Agent SDK](https://code.claude.com/docs/en/agent-sdk/agent-loop) 为代表的阶段切面循环（外层 `while (true)` 按固定阶段推进，在回合前预取记忆、回合间注入 `<system-reminder>`、在 `PreToolUse` 里挂起等待审批）；另一种是以 [`pi` (`badlogic/pi-mono`)](https://github.com/badlogic/pi-mono) 为代表的单向事件时间线（`turn_start → toolcall_end → toolresult_end → turn_end`）。两者的共同前提都是“轮流说话、回合间隙世界静止”。

接入实时麦克风与动态网页后，这个前提不再成立：用户说话时页面在动，话没说完光标就要先走，看苗头不对随时会插话喊停。因此本项目的核心改动是**去掉外层回合锁，只管两条并发管道与一个单调递增的 `epoch`**：

<div align="center">
  <img src="./docs/assets/duplex-agent-loop-zh.svg" width="100%" alt="OpenWebSkydive 全双工 Agent 循环与插座点位" />
</div>

- **输入管道（观察）**：语音子句、网页关键帧、执行回执随时进入，经同步过滤（`bus.on("input")`）与单次请求投影（`bus.on("payload")`）后送往模型。
- **动作管道（执行）**：模型逐字符吐出单行指令，不等整段 JSON 闭合即增量产出 `begin / delta / ready`；遇到 `\n` 过同步阀门 `bus.on("action")`，浏览器键鼠走快轨，耗时自定义动词 `execute` 走后台慢轨。
- **`epoch`（单调递增的抢占序号）**：取代回合制里的 `turn_id`。平时补充说明（`coSpeak`）不改 `epoch`；一旦发生纠错打断（`steer`）或进入敏感页，`epoch` 立即加 `1`，所有携带旧 `epoch` 的半行指令、网络延迟分片与后台异步回调自动丢弃。

| 维度 | 阶段切面循环（如 Claude Agent SDK） | 单向事件流（如 `pi-mono`） | 全双工双流总线（`OpenWebSkydive`） |
| :--- | :--- | :--- | :--- |
| **推进单元** | `Turn`（`while (true)` 轮次，受 `maxTurns` 约束） | `turn_start ... turn_end` 事件闭环 | 单调递增 **`epoch`**（无外层 `while` 锁，`coSpeak` 同 `epoch` 叠加，`steer` 触发 `epoch++`） |
| **流上传输物** | 5 类消息（`System` / `Assistant` / `User` / `StreamEvent` / `Result`） | 10 类线性生命周期事件 | 上行 `Percept` + 下行行指令四态（`begin → delta → ready / cancelled`）+ 物理回执 `motor_ack` |
| **工具并发与触发** | 等 `tool_use` 块收齐；只读工具并发，写状态工具串行 | 等 `toolcall_end` 收齐参数后执行 | `\n` 即触发；浏览器动作走快轨，自定义动词 `execute` 走后台慢轨（可选 `sequential` 队列） |
| **权限与高危确认** | `PreToolUse` / `canUseTool` 可 `await` 挂起循环等人工确认 | `on("tool_call")` 里可 `await confirm()` | 主干禁 `await`；`on("action")` 同步把 `click` 改写成前端 `confirm 4000` 倒计时环，并自动跳过原 `execute` |
| **上下文与记忆** | 固定前缀缓存 + 回合间 `<system-reminder>` + `CLAUDE.md` + `PreCompact` | 拼装 `SOUL.md` 与历史，回合末写 JSONL 与 `MEMORY.md` | 开口预热视觉 `KV` + `on("payload")` 单次元数据投影（不写历史）+ `ContextLedger` 换窗 + `VFS` 跨窗文件 + `appendEntry` 零 Token 账本 |
| **插座与观测** | 阶段切面 Hooks + OTel / Trace | `Agent.subscribe()` 统一订阅 | 主干同步阀门 **`bus.on(...)`**（禁 `Promise`）与微任务故障隔离旁路 **`bus.tap(...)`** 分离 |

---

## 2. 分层纪律：什么代码该放哪一层

参照 `pi-mono` 将通用内核与具体产品解耦的做法，仓库严格按职责分成四层，**禁止下层偷塞上层概念，也禁止两个宿主重复实现同一套策略**：

| 层级 | 包路径 | 只准放什么 | 严禁放什么 |
| :--- | :--- | :--- | :--- |
| **L0 微内核** | [`packages/duplex-core`](./packages/duplex-core) | `epoch` / `generation` 围栏、`coSpeak` / `steer` / `followUp` 投递调度、逐字符行解析器、统一扩展插座 `bus.on(...)`、微任务旁路 `tap`、`DuplexSpanRecord` | 任何浏览器 DOM、坐标像素、HTTP/WebSocket 或特定模型协议 |
| **L1 浏览器协议** | [`packages/protocol`](./packages/protocol) | `DuplexAgent`、同构会话协调器 `HostSessionCoordinator`、34 个浏览器行指令、`norm1000` 坐标换算、`DisplayFrameFence`、无障碍树裁剪、`VFS`、窗口账本、标准与宿主扩展组合（`createHostDuplexExtensions` / `uiGroundingScaffoldExtension`） | Node.js 专属模块（必须保证能在浏览器侧边栏与服务端网关同构运行） |
| **L2 网关与接入** | [`packages/omni-gateway`](./packages/omni-gateway) | WebSocket/HTTP 会话桥接、`.ts`/`.mjs` 扩展自动发现与内存编译加载器、多模型后端适配器、SDK、YAML 工作流、MCP | 在会话层手写本该放进 `protocol` 的会话状态机、指令分支或安全正则 |
| **L3 浏览器端** | [`packages/chrome-extension`](./packages/chrome-extension) | CDP 截屏与键鼠派发、9 步无障碍树采集、补偿型页面锚点提取（`ui-grounding-collector.ts`）、双光标移动、逐字上屏、Shadow DOM 视觉标注与 `confirm` 倒计时圆环 | 绕过 `HostSessionCoordinator` 私自拼装另一套扩展与会话状态逻辑 |

---

## 3. 五个跨尺度共用的控制原语

参照 [`pi-agent-book`](https://github.com/Dante-dan/pi-agent-book) 第六章的归纳，全系统的实时控制统一收束到五个原语，不额外发明概念：

1. **唤醒（Wakeup）**：开口即预热视觉 KV 缓存，`200 ms` 韵律停顿切分子句（`CoSpeechClauseDetector`），静态画面靠 FNV-1a 指纹去重免重算。
2. **安全点（Safe Point）**：行指令以 `\n` 为单动作提交点；`followUp` 待办以 `isQuiescent`（无活跃流、无等待首包、无半行残留、无后台异步动词）为唯一放行点。
3. **取消（Cancel）**：通过标准 `AbortSignal`（`ctx.signal`）、解析器 `cancelled` 事件与浏览器 `nack_cancel` 尽快停下未完成工作。
4. **抢占（Preempt）**：`epoch++` 让在途动作与迟到回调自动过期；`DisplayFrameFence` 让旧画面或旧标签页上的滞后坐标点击自动失效。
5. **快慢路径分离（Fast/Slow Split）**：微秒级急停词匹配、密码页遮蔽、`< 0.1 ms` 动作改写与换行前光标预移走**快路径**；数百毫秒的多模态推理与外部网络请求走**慢路径**。

---

## 4. 八条工程准则

### 准则 1：先选最小的改变位置
动手加功能前按顺序往下找最轻的一层：**提示词（软偏好）→ YAML 工作流（固定步骤）→ 单文件扩展（宿主强制规则 / 自定义动词 / 跨窗口状态）→ 协议包 → 微内核**。只有证明现有扩展插座表达不了且跨领域通用时，才允许修改 `duplex-core`。

### 准则 2：主干流插座严禁 `await`
扩展统一通过 `bus.on(event, handler)` 介入生命周期。凡是串在实时主干上的插座——`"input"`、`"prompt"`、`"payload"`、`"action"`、`"verb_result"`、`"compact"`、`"preempt"`——必须同步返回（`"action"` 与 `"payload"` 返回 `Promise` 直接抛 `TypeError` 并单条拦截）。任何慢速网络或磁盘读写只能放进自定义动词的异步 `execute(params, ctx)` 或微任务旁路 `bus.tap(...)`。

### 准则 3：用“流上动作改写”替代“暂停世界等确认”
全双工流里不能挂起消费循环等用户点弹窗。遇到高风险动作，在 `bus.on("action")` 中同步返回 `{ action: "rewrite", command: { kind: "confirm", durationMs: 4000, ... } }`，把确认交互下沉到界面端的倒计时圆环。当 `rewrite` 改变了动作类型（`kind`）时，内核**必须自动跳过原动词的 `execute` 副作用**，保证“界面还在倒计时，后台绝不提前执行”。

### 准则 4：确定的算术与硬边界交给程序，不靠提示词自觉
- 坐标统一由模型输出 `0–1000` 相对位置（`norm1000`），由宿主代码乘回真实视口像素并裁剪边界；
- 密码管理页、无痕窗口必须在 `bus.on("input")` 进模型之前直接丢弃（`return null`），并在 DOM 层二次拒绝操作 `<input type="password">`，绝不靠提示词劝模型“请忽略密码”。

### 准则 5：分开存放“程序恢复状态”、“长期工作笔记”与“单次请求修饰”
- 扩展自己的开关与配置走 `appendEntry` / `getEntries`，支持 `/reload` 与 JSONL 恢复，**零模型 Token 开销**；
- 跨窗口保留的比价表、摘要笔记走会话内虚拟文件系统 `VFS`（如 `pins.md`）；
- 只在当前模式临时附加给模型的提示（如 `/guide` 只读领航标签）走 `bus.on("payload")`，关闭模式即刻消失，不污染持久历史。

### 准则 6：明确区分“补偿型部件”与“边界型部件”
- **补偿型部件**（门户导航栏锚点配额、ASR 同音词声调纠偏、默认收起冷门动词、EBNF 语法拐杖）是为了迁就当前端侧 4B 小模型的能力短板，必须保持模块化与可开关，随模型变强随时减薄；
- **边界型部件**（密码页遮蔽、`DisplayFrameFence` 画面过期拦截、`epoch` 抢占取消、`confirm` 高危倒计时确认、真实 DOM 独立验收）守的是物理延迟与外部风险边界，模型再强也不可移除。

### 准则 7：原地重配优先于销毁重建，热重载用 `generation++` 隔离旧回调
- 会话运行中更新视口尺寸、坐标空间、打字模式或扩展参数时，调用 `agent.reconfigure(...)` 原地更新上下文，避免把整个实例销毁再手工搬运 `VFS` 与日志；
- 执行 `/reload` 热重载扩展时，按逆序（LIFO）调用 `bus.on("dispose")`、中断旧 `ctx.signal`，并递增 `generation++` 静默丢弃旧扩展遗留的异步回调。

### 准则 8：查世界，不听汇报；诚实标出系统边界
- 文档与注释统一区分 **【内建】**（已实现并有测试）、**【扩展】**（由扩展接口承载）、**【边界】**（单靠本框架做不到的事，如无法撤回已发往远端服务器的非幂等 HTTP 请求、同进程扩展不构成操作系统沙箱）；
- 排障靠以 `epoch` 串起的 `DuplexSpanRecord` 与浏览器物理执行回执 `motor_ack`；
- 评测验收必须直接读取真实浏览器 DOM、表单值或 Shadow DOM 几何节点，绝不以模型自称“已完成”作为通过依据。

---

## 5. 反模式清单（代码审查红线）

在后续迭代中，遇到以下写法应直接退回重写：

| 反模式 | 为什么有害 | 正确做法 |
| :--- | :--- | :--- |
| 在 `bus.on("action")` 或 `bus.on("input")` 里做异步请求 | 直接造成实时字符流与语音流背压卡顿 | 慢请求放进 `registerVerb` 的 `execute`（带 `ctx.signal`）或 `bus.tap` |
| 在 `omni-gateway` 和 `chrome-extension` 两边复制同一段指令处理或扩展挂载代码 | 两端行为很快漂移，修一处漏一处 | 下沉到 `@openskydive/protocol` 的内置扩展或共享组合函数 |
| 在会话 `bootstrap` 时销毁 `DuplexAgent` 再手动拷贝恢复状态 | 容易丢掉预挂载扩展注册的动态动词和状态 | 调用 `agent.reconfigure(...)` 原地更新配置 |
| 用提示词“禁止访问敏感页面 / 禁止误点支付”充当安全方案 | 截图发进模型即已泄密；提示词注入可轻易绕过 | 输入侧 `on("input")` 返回 `null` 切断画面；输出侧 `on("action")` 强制改写为 `confirm` |
| 把扩展内部标志位拼进用户聊天历史来跨轮保存 | 白占上下文窗口、干扰小模型注意力、压缩后丢失 | 使用 `ctx.appendEntry` 与 `bus.getEntries` |
| 用生造学术名词或生硬直译包装简单工程机制 | 抬高阅读门槛，掩盖真实边界与简单的数据流 | 用直白中文讲清动作（输入流、动作流、插座、动作改写、过期拦截）；`epoch`、`generation`、`Span` 等无自然中文惯用词的标识符直接保留英文原词，不硬翻成「纪元号」「代数」 |
| 评测脚本只检查模型输出文本中是否包含目标指令 | 页面没点中、下拉框没展开也会误判通过 | 在真实 Chromium 页面里断言最终 DOM 状态与元素几何关系 |

---

## 6. 持续优化检查表

每次合入新特性或做代码清理时，按下面五问自检：

1. **能不能少写一层？** 这件事用扩展插座能做吗？能用扩展就别改 `protocol`，能放 `protocol` 就别塞进 `duplex-core`。
2. **有没有两个地方写同一件事？** 服务端网关会话（`SkydiveGatewaySession`）与浏览器直连会话（`DirectOmniSession`）是否共享同一套 `protocol` 扩展与工具函数？
3. **流会不会被卡住？** 新增逻辑在最坏网络抖动或扩展抛错时，主干解析与急停抢占还能保持 `< 1 ms` 吗？
4. **打断或重载后干不干净？** 用户半途喊“停”（`epoch++`）或热重载（`generation++`）时，有没有未绑 `ctx.signal` 的悬空请求或未释放监听器？
5. **模型变强后好不好拆？** 如果这是迁就当前小模型的补偿逻辑，它和核心循环解耦干净了吗？
