# OpenWebSkydive 全双工 Agent 架构与工程准则（`design.md`）

本文档定义全双工多模态 Agent 的核心系统模型、通信拓扑、慢动作背压容错机制、分层职责与代码审查红线。修改微内核、调整浏览器协议、实现执行器或编写单文件扩展，均以本文档为准绳。单页循环速查见 [`docs/agent-loop.md`](./docs/agent-loop.md)（[English](./docs/agent-loop.en.md)），五章渐进式工程拆解见 [`docs/README.md`](./docs/README.md)（[English](./docs/README.en.md)）。

---

## 1. 核心前提：当物理世界在工具执行期间继续流动

半双工 Coding Agent（如 [Claude Agent SDK](https://code.claude.com/docs/en/agent-sdk/agent-loop) 的阶段切面 `while (true)` 循环，或 [`pi` (`badlogic/pi-mono`)](https://github.com/badlogic/pi-mono) 的 `turn_start -> toolcall_end -> turn_end` 单向事件流）建立在一个隐含假设之上：**模型思考和工具执行期间，外部世界处于静止等待状态**。因此它们可以等整段 JSON 工具参数闭合后再调用函数，可以在 `PreToolUse` 或 `on("tool_call")` 里 `await` 人工弹窗，也可以把每次工具执行后的新鲜快照直接捆绑进工具返回值。

接入实时麦克风与 `60 fps` 动态界面后，该假设彻底失效：
- 用户开口说话的同时页面动画在走，话未说完光标就要提前移动；
- 鼠标滑行需要 `30~50 ms`，抓一次大型 DOM 树需要上百毫秒，而第 `16 ms` 的新视频帧已经发往模型；
- 用户看到光标走偏，随时会插话改口或直接动手抢回鼠标。

因此，全双工 Agent 必须**去掉外层回合锁，改为管理并发演进的感知流、动作流、回执流与单调递增的抢占序号 `epoch`**：

<div align="center">
  <img src="./docs/assets/duplex-agent-loop-zh.svg" width="100%" alt="OpenWebSkydive 全双工 Agent 循环与插座点位" />
</div>

| 维度 | 阶段切面循环（如 Claude Agent SDK） | 单向事件流（如 `pi-mono`） | 全双工三路解耦总线（`OpenWebSkydive`） |
| :--- | :--- | :--- | :--- |
| **时间假设与推进单元** | 世界随 `Turn` 停顿，受 `maxTurns` 约束 | 线性 `turn_start ... turn_end` 闭环 | 世界连续演进；靠单调递增 **`epoch`** 标记意图边界（`coSpeak` 同 `epoch` 叠加，`steer` 触发 `epoch++`） |
| **动作编码与触发时刻** | JSON `tool_use` 块收齐后触发 | 等 `toolcall_end` 收齐参数后执行 | 单行紧凑指令逐字符流出 `begin -> delta -> ready / cancelled`，`\n` 前即可预移光标与逐字上屏 |
| **视觉结果与工具回执** | 工具返回值内直接附带最新文本或截图 | `toolresult_end` 携带完整执行输出进入下一轮 | **感知与回执解耦**：回执只报「动作已注入 + 最新光标坐标」，真实视觉结果由独立视频流自然送达 |
| **权限与高危确认** | `PreToolUse` / `canUseTool` 可 `await` 挂起循环 | `on("tool_call")` 可 `await confirm()` | 主干严禁 `await`；`pi.on("before_action")` 同步 **Fail-Closed** 改写为前端 `confirm` 倒计时圆环并经 `tool.receipt` 闭环 |
| **上下文与记忆分层** | 固定前缀 + 回合间 `<system-reminder>` + `PreCompact` | 拼装 `SOUL.md` 与历史，回合末落盘 JSONL | 建连环境说明书 + `ephemeralTail` / `pi.on("transform_outbound")` 零历史状态头（严格保护 `cleanText` 前缀 KV 缓存）+ 乐观锁 `VFS` + `appendEntry` 零 Token 账本 |
| **慢动作与过期保护** | 工具串行等待完成，无画面过期问题 | `AbortSignal` 取消当前工具调用 | 四类慢动作背压法则：序号账本防连点、过期帧整批截断、探测超时退回纯视觉、落后熔断 |

---

## 2. 通信拓扑：1 次建连握手 + 持续三路解耦流

全双工会话在传输结构上严格拆分为「一次性建连握手」与「运行期三路并行微循环」，避免每次动作都重传静态配置或把大体积图像塞进控制回执：

### 2.1 建连瞬间（`session.bootstrap`，每会话 1 次）
客户端在会话启动（或断线热恢复）时一次性提交宿主机环境与能力声明，服务端或本地协调器仅返回会话标识与协商后的能力集，**建连响应本身不包含任何模型推理输出**：
- **调度与幂等参数**：目标模型、推理强度档位（`reasoningEffort: "none" | "brief"`，`"none"` 对应零思考首包直出）、请求幂等号 `submissionId`、建连前已消耗的等待抵扣额度 `elapsedCreditMs`（自动从首个 `sleep` 指令中扣减）。
- **客户端能力开关（Capabilities）**：声明执行端是否支持半成品流式预览（`previews`，即 `begin / delta`）、结构化矢量画布（`canvases`）、光栅画笔流（`ink`）、按需无障碍树抓取（`inspect`）以及逐帧推理遥测回传（`frameTelemetry`）。
- **环境说明书与跨会话状态**：本机环境说明书（见 3.1 节）以及带乐观锁版本号 `stateRevision` 的任务与 `VFS` 快照。

### 2.2 运行期微循环（感知、动作、回执三路解耦）
通道建立后，上行与下行按职责拆成互不阻塞的三路信号：
1. **感知上行路（Percepts）**：
   - 画面帧流（携带单调帧号 `frameSeq`、采集时间戳 `captureTs`、标签页切换代次 `tabGeneration`，静态画面经 `FNV-1a` 指纹去重免推）；
   - 原生音频分片或 `200 ms` 韵律停顿切分出的语音子句（不等整句说完即可触发第一阶段准备动作或中途纠偏）；
   - 补充文本输入与逐帧动态状态头。
2. **动作下行路（Streaming Actions）**：
   - 键鼠与视觉标注指令（`computer.commands`）按 `begin -> delta -> ready / cancelled` 四阶段流式下发，每条指令强制绑定其决策参考帧的采集时间戳 `inputFrameCaptureTs` 与 `tabGeneration`；
   - **纯内存工具就地闭合**：`task`（口头任务立项与状态流转）、`vfs` / `vfs_patch`（虚拟文件读写）、`context`（切窗压缩）、`history`（历史分页回查）直接在 `HostSessionCoordinator` 内存中同步完成并把结果喂回模型，**不绕行客户端 IPC 或网络往返**。
3. **回执与探测上行路（Receipts & Local Probes）**：
   - **轻量物理回执（`computer.command.results`）**：只汇报批次号、已执行指令列表、当前鼠标坐标、当前长按修饰键、`sleepCredit` 抵扣毫秒数，以及是否因画面过期或人工拒绝触发了批次截断（`truncatedReason`），**绝不捆绑截图**；
   - **人工抢占回执（`computer.input.nack`）**：用户物理移动鼠标、敲击键盘或双击 `Esc` 时立即上报冲突作用域与最新退役帧水位 `retiredFrameTs`；
   - **按需本地探测与门控回执（`tool.inspect.result` + `tool.receipt`）**：独立回传 9 步裁剪后的无障碍树增量 Diff（或 `inspection_pending` / `inspection_timeout` 降级状态），以及 `confirm` 人工放行（`confirmed`）或拒绝（`review_cancelled` 立即递增 `epoch++` 并清空排队批次）的三态闭环回执。

---

## 3. 三层上下文与状态生命周期分离

把静态环境说明、毫秒级瞬时状态和长期笔记混在同一个 `messages[]` 数组里，会导致 KV 缓存频繁失效、上下文迅速膨胀以及切窗后状态丢失。全双工 Agent 将上下文严格拆成生命周期正交的三层（外加一层对模型不可见的扩展账本）：

| 层级 | 名称与载体 | 更新频率 | 容量与淘汰边界 | 核心内容 |
| :--- | :--- | :--- | :--- | :--- |
| **第 1 层** | **建连环境说明书**<br>（`Session Application Context`） | 会话启动或 `reconfigure()` 时更新 | 硬上限 **`32,768 Bytes`**（超限直接报错提示精简自定义指令） | 按固定四段拼装：① 视口尺寸与 `norm1000` / 像素坐标换算说明；② 当前启用的动作与画笔工具白名单；③ 初始 `VFS` 摘要；④ 用户自定义指令（Custom Instructions） |
| **第 2 层** | **逐帧瞬时状态尾**<br>（`ephemeralTail` + `pi.on("transform_outbound")`） | 随每帧或每次发包动态生成 | **零历史留存**（仅附加在当次请求末尾，`cleanText` 历史前缀保持 100% 字节不变） | 当前时间与单调时钟 `Monotonic time`、基准帧时刻 `Frame time`、实测 EWMA 往返时延 `Round-trip time`、长按修饰键 `Held modifiers`、带 `#序号` 的已执行动作账本 `Confirmed commands`、后台标签页与 UI 锚点 |
| **第 3 层** | **跨窗口状态快照**<br>（`VFS` + `activeTasks`） | 模型调用 `vfs.*` / `task.*` 或扩展写入时递增 `revision` | 跨 `/compact` 切窗与重连持久保留；支持乐观锁版本校验 | 全局记忆（`memory.md`、`preferences.md`）、任务私有笔记（`v1/notes.md`）与单调递增的全局状态版本号 `revision` |
| **附层** | **扩展事件账本**<br>（`appendEntry` / `getEntries`） | 扩展开关或内部状态变更时追加 | **零模型 Token 开销**；跨 `/reload` 热重载与 JSONL 会话恢复保留 | 扩展自有模式位（如 `/guide` 开关、录屏缓冲游标） |

---

## 4. 慢动作与过期世界的四类背压容错法则

在全双工流式执行中，「工具或键鼠动作尚未跑完，新视频帧或新语音已经到达」是常态。系统的核心容错原则是：**宁可果断截断并依据新画面重算，绝不在过期坐标上盲目补点，也绝不挂死主循环**。

<div align="center">
  <img src="./docs/assets/slow-action-backpressure-zh.svg" width="100%" alt="全双工 Agent 四类慢动作与过期帧背压容错机制" />
</div>

### 法则 A：键鼠动作在途或流式打字未敲完（防「以为没点上而连点」）
例如光标滑行耗时 `40 ms` 或长文本正在逐字符注入，而第 `16 ms` 采集的新画面里按钮尚未变色：
1. **单通道 Actor 串行队列 + 满队列拒收**：客户端执行器（`CdpTabController`）是严格单通道串行队列，设队列积压硬上限（默认 `32` 批，超限立即返回 `truncatedReason: "queue_full"` 拒收新批次）；若前一条流式 `text` 尚未收尾（未收到对应 `ready`）就插进冲突键鼠动作，立即排空打字缓冲并截断后续冲突指令，返回 `command_before_typing_completed`。
2. **靠 `Round-trip time` + `#seq` 单调确认账本抑制重发**：协调器为每条确认落盘的物理动作分配会话内单调递增序号（如 `#41 move 320,240`、`#42 click 320,240`）填入逐帧状态头的 `Confirmed commands`。模型看到 `#42 click` 尚未出现在确认列表且距发出不足一个 `Round-trip time`，即可判断动作仍在途中，输出 `idle` 等待而非重发第二次点击。

### 法则 B：动作送达太晚，参考画面已过期（整批截断 + 释放长按键 + 警告先看新图）
若因网络抖动、页面跳转、切屏或人工干预导致指令携带的 `inputFrameCaptureTs < retiredPictureTs`（或 `tabGeneration` 落后，或刚切换标签页尚无有效画面 `missing_display_picture`）：
1. **当场丢弃并整批截断**：只要批次中某条非被动动作（非 `inspect / say / vfs / task / clear`）命中画面过期围栏，执行器**不仅跳过该条动作，而且立即截断并清空本批次排在后面的全部未执行动作**（严防前置 `click` 因过期跳过，紧随其后的 `text` 却敲进错误的旧焦点）。
2. **强制释放所有按键并注入恢复提示**：执行器立即调用 `releaseAllHeldInputs()` 释放所有长按修饰键与鼠标键，上报 `truncatedReason: "stale_input_context"`（或 `"missing_display_picture"`）。`HostSessionCoordinator` 收到回执后立即向模型注入硬性恢复提示，要求依据最新画面重新决策，禁止盲目重放被跳过的指令序列。

### 法则 C：本地慢速探测工具 `inspect` 来不及抓完（单飞防重入 + 超时退回纯视觉）
复杂单页应用的无障碍树提取与序列化可能耗时上百毫秒，远慢于视频帧率：
1. **挂起期防重入（`inspection_pending`）**：执行器维护 `inspectionDeadlineMs` 单飞锁。抓取尚未完成期间若再次收到 `inspect`，立即短路回传 `status: "inspection_pending"`，防止并发重入拖垮页面主线程。
2. **超时果断降级（`inspection_timeout`）**：为单次 `inspect` 设定硬截止时间（默认 `450 ms`）。一旦超时未返回，立即解除动作队列等待并回传 `status: "inspection_timeout"`，通知模型放弃等待结构化树、直接依据实时视频帧继续操作。

### 法则 D：安全审查（Guardian）或人工确认环（`confirm`）未审完与全局落后熔断
1. **原地冻结后续动作**：遇到 `confirm MILLISECONDS X,Y` 倒计时圆环或安全审查时，串行执行器原地挂起当前动作及同批后续队列，直到用户放行或倒计时走完。
2. **拒绝或打断即全队列熔断并闭环（`review_cancelled` + `tool.receipt`）**：若用户按 `Esc`、说出急停词或审查拒绝，执行器立即递增本地 `executionEpoch++` 清空本批及后续排队批次、释放长按键，并上报 `tool.receipt(status: "review_cancelled")` 触发宿主 `epoch++` 抢占与恢复反馈。
3. **全局落后熔断（`lag_circuit_breaker`）**：若网络拥塞或本地推理过载导致指令参考帧落后当前最新画面超过最大容忍阈值（默认 `5000 ms`），触发滞后熔断，清空过期积压队列并强制对齐最新关键帧。

---

## 5. 三重正交围栏与五个控制原语

### 5.1 三重正交围栏（管住不同维度的「过期」）
全双工系统里同时存在「人改主意了」「扩展刚热重载了」「网页画面翻篇了」三种互不等价的失效场景，必须用三个正交计数分别拦截：
1. **`epoch`（意图抢占围栏）**：用户插话纠偏（`steer`）、物理抢鼠标（`NACK`）、命中急停词或进入密码页时原子加 `1`。所有携带旧 `epoch` 的在途 Token、半行预览和后台异步动词回调在出口处 O(1) 作废。补充说明（`coSpeak`）不递增 `epoch`。
2. **`generation`（扩展热重载围栏）**：执行 `/reload` 热更新扩展时原子加 `1`，按逆序（LIFO）`await` 执行旧扩展 `pi.on("session_shutdown")` 并触发 `AbortSignal`，旧扩展遗留的异步回调因 `generation` 不匹配被静默丢弃（直接调用过期上下文则抛出 `StaleExtensionContextError`），但不断开用户当前正在进行的对话。
3. **`DisplayFrameFence`（物理画面围栏：`retiredPictureTs` + `tabGeneration`）**：即使 `epoch` 未变，只要网络延迟或页面导航使动作绑定的 `inputFrameCaptureTs` 落后于客户端退役帧水位，执行端照样按法则 B 整批截断。

### 5.2 五个跨尺度控制原语
参照 [`pi-agent-book`](https://github.com/Dante-dan/pi-agent-book) 第六章归纳，全系统的并发控制统一收束到五个原语：
1. **唤醒（Wakeup）**：开口即预热视觉 `KV` 缓存，`200 ms` 韵律停顿切分子句（`CoSpeechClauseDetector`），静态画面靠 `FNV-1a` 指纹去重免重算。
2. **安全点（Safe Point）**：单条动作以 `\n` 为解析提交点；`followUp` 待办队列以 `isQuiescent`（无活跃流、无等待首包、无半行残留、无在途异步动词）为唯一放行点。
3. **取消（Cancel）**：通过级联 `AbortSignal`（`ctx.signal`）、解析器 `cancelled` 事件与客户端 `confirm.cancel` 立即停下未完成工作。
4. **抢占（Preempt）**：靠 `epoch++` 与 `DisplayFrameFence` 让在途旧动作在出口自动失效，无需跨线程加锁。
5. **快慢路径分离（Fast/Slow Split）**：`< 0.1 ms` 急停词匹配、密码页遮蔽、动作改写与换行前光标预移走同步快路径；耗时探测、外部请求与多模态推理走异步慢路径。

---

## 6. 四层同构包边界与八条工程准则

### 6.1 四层包职责边界
参照 `pi-mono` 将通用内核与领域宿主分离的做法，仓库按依赖单向分层，**严禁下层引入上层概念，也严禁网关与插件双端复制同一套协议状态机**：

| 层级 | 包路径 | 只准放什么 | 严禁放什么 |
| :--- | :--- | :--- | :--- |
| **L0 同构流底座** | [`packages/stream`](./packages/stream) | `EventStream`、`DuplexProviderPort`、`CascadedDuplexProvider`（保护 `cleanText` KV 缓存 + 最新帧合并 + 点击后静默期）、`VllmOmniProvider`、`GeminiLiveProvider`、`DashScopeOmniProvider`、`MockDuplexProvider` | 会话记忆、DSL 解析或任何 DOM / Node 专属全局变量 |
| **L1 全双工微内核** | [`packages/duplex-core`](./packages/duplex-core) | `epoch` / `generation` 围栏、`TimelineLedger`、`PrefixVerbStreamParser`、三平面扩展接口（`pi.on` + `pi.observe` + `watch()`）、可组合 `VerbMask`、`StaleExtensionContextError`、`DuplexSpanRecord` 与 Perfetto 导出 | 任何浏览器 DOM、像素坐标、HTTP/WebSocket 或特定模型协议 |
| **L2 浏览器协议** | [`packages/protocol`](./packages/protocol) | `DuplexAgent`、同构协调器 `HostSessionCoordinator`、单表 `BUILTIN_BROWSER_VERBS`、三层上下文拼装与 `32 KiB` 校验、`DisplayFrameFence`、`SleepCreditCalculator`、乐观锁 `VFS`、无障碍树裁剪、`ToolReceipt` 与标准扩展 | Node.js 专属内置模块（必须在 Chrome MV3 与 Node.js 同构运行） |
| **L3 宿主执行端** | [`packages/omni-gateway`](./packages/omni-gateway)<br>[`packages/chrome-extension`](./packages/chrome-extension) | 网关（WS/HTTP 桥接、鉴权 WS 控制面、`.ts`/`.mjs` 热加载器、SDK、YAML、MCP）与 Chrome MV3 插件（`BrowserOmniRuntime` 复用 `@openskydive/stream`、`CdpTabController`、共享 `dom-guardian.ts`、Shadow DOM 标注与 `confirm` 确认环） | 在宿主侧重复拷贝模型协议状态机或绕过 `HostSessionCoordinator` 私自维护会话状态 |

### 6.2 八条工程准则
1. **先选最小的改变位置**：按 **提示词 -> YAML 工作流 -> 单文件扩展 -> `protocol` -> `duplex-core` -> `stream`** 顺序向下找最轻的一层；只有跨领域通用且现有插座无法表达时才修改 `duplex-core`。
2. **主干流钩子严禁 `await`**：串在实时主干上的 `pi.on("percept" | "before_prompt" | "transform_outbound" | "before_action" | "tool_result" | "before_compact" | "preempt")` 必须同步返回（`before_action` 采用 **Fail-Closed** 安全门：抛错或返回 `Promise` 直接阻断该条动作）；仅生命周期 `session_start` 与逆序 `session_shutdown` 允许 `await`，运行期异步 I/O 只能放进 `registerVerb.execute` 或旁路 `pi.observe(...)`。
3. **用「流上动作改写 + 执行端冻结 + `ToolReceipt` 闭环」替代「挂起主循环等弹窗」**：高风险点击在 `pi.on("before_action")` 中同步改写为 `{ action: "rewrite", command: { kind: "confirm", durationMs: 4000, ... } }`，自动跳过原动词 `execute` 副作用，交由执行端倒计时圆环原地冻结队列并通过 `tool.receipt` 回传确认或取消。
4. **确定的算术与硬边界交给代码**：坐标换算（`norm1000` 转视口像素）、`32 KiB` 环境说明书上限、密码页/无痕窗口遮蔽（`pi.on("percept")` 返回 `{ action: "suppress" }` + `dom-guardian.ts` 二次拒写 `input[type=password]`）一律由确定性代码执行，不靠提示词自觉。
5. **严格遵守三层上下文与零 Token 账本分工**：建连环境走 `buildSessionApplicationContext`，逐帧瞬时状态走 `ephemeralTail` / `pi.on("transform_outbound")`，跨窗工作笔记走乐观锁 `VFS`，扩展自有状态走 `appendEntry / getEntries`。
6. **区分「补偿型部件」与「边界型部件」**：门户导航锚点配额、同音词纠偏、冷门动词折叠、EBNF 语法掩码属于迁就端侧小模型的**补偿型部件**，保持可开关以便随模型升级减薄；密码遮蔽、三重围栏、四类慢动作背压法则、`confirm` 确认环与真实 DOM 验收属于物理与风险**边界型部件**，模型再强也不可移除。
7. **原地重配优先于销毁重建**：运行期变更视口尺寸、坐标空间、打字模式或扩展参数时，调用 `agent.reconfigure(...)` 原地更新，严禁销毁重建导致丢失动态动词与 `VFS` 状态。
8. **查世界，不听汇报；诚实标出系统边界**：文档与注释明确区分 **【内建】**、**【扩展】**、**【边界】**；排障以 `epoch` 串联的 `DuplexSpanRecord`（Perfetto 四轨时序图）与轻量物理回执 `motor_ack` 为准；评测必须在真实 Chromium DOM 上独立断言。

---

## 7. 反模式清单与代码审查红线

| 反模式 | 为什么有害 | 正确做法 |
| :--- | :--- | :--- |
| 命中 `DisplayFrameFence` 过期或 `confirm` 被拒后只跳过单条指令，继续跑同批后续动作 | 前置点击未生效，后续 `text` 或 `hotkey` 会盲目打进错误的旧焦点 | 立即截断本批剩余全部未执行动作，释放所有长按键，并回传 `truncatedReason` 触发恢复提示 |
| 在 `computer.command.results` 回执里捆绑整张新截图 | 阻塞控制通道、重复消耗视觉 Token，且与连续视频帧冲突 | 回执只报 `#seq` 完成列表、光标坐标与长按修饰键；真实画面由视频流独立上送 |
| 本地 `inspect` 无防重入锁、无超时上限 | 大型页面无障碍树卡顿会堵死串行执行器，重入请求加剧主线程阻塞 | 加 `inspection_pending` 单飞锁与 `450 ms` `inspection_timeout` 硬超时，超时即退回纯视觉 |
| 在 `pi.on("before_action")` 或 `pi.on("percept")` 里 `await` 网络或磁盘 | 直接卡停实时字符流与语音子句消费（`before_action` 会触发 Fail-Closed 直接阻断动作） | 慢操作放进 `registerVerb.execute`（绑 `ctx.signal`）或旁路 `pi.observe(...)` |
| 在 `omni-gateway` 与 `chrome-extension` 各写一套恢复提示或确认序号逻辑 | 双端行为迅速漂移，修一处漏一处 | 统一下沉到 `@openskydive/protocol` 的 `HostSessionCoordinator` |
| 把逐帧 `RTT`、已确认动作或扩展开关直接 `push` 进对话历史 | 破坏前缀缓存、撑爆上下文窗口、切窗后丢失扩展状态 | 逐帧状态走 `ephemeralTail` / `pi.on("transform_outbound")` 瞬时投影；扩展状态走 `appendEntry` |
| 用生造词或硬译包装工程机制 | 抬高阅读门槛并掩盖数据流 | 用直白中文描述动作；`epoch`、`generation`、`Span`、`Token`、`VFS`、`RTT` 保留英文原词 |

---

## 8. 持续演进五问自检表

每次合入新特性或清理代码前，按下面五问自检：

1. **能不能少写一层？** 用扩展插座能解决的事绝不改 `protocol`，能在 `protocol` 解决的事绝不塞进 `duplex-core`。
2. **有没有双端重复代码？** 网关会话（`SkydiveGatewaySession`）与浏览器直连运行时（`BrowserOmniRuntime`）是否共享同一套 `@openskydive/stream` 流底座与 `HostSessionCoordinator` 协调逻辑？
3. **慢动作会不会拖死主循环或误点旧画面？** 网络抖动、DOM 卡顿或人工拒绝确认时，是否正确触发批次截断、长按键释放与恢复提示？
4. **打断或热重载后干不干净？** `epoch++` 或 `/reload`（`generation++`）时，是否所有异步任务均已绑定 `ctx.signal` 且监听器已逆序销毁？
5. **模型变强后好不好拆？** 若新增的是迁就端侧小模型的补偿逻辑，是否保持了单点开关且未侵入核心循环？
