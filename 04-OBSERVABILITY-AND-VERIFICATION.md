# 因果纪元可观测性（Causal Spans）、跨领域内核复用与全栈验证体系

> **系列导航**：[总纲：全双工神经总线设计哲学](./DUPLEX_AGENT_PARADIGM.md) · [01 形式化数学论证](./01-FORMAL-FOUNDATIONS.md) · [02 谐波流式 DSL 与零正则解析器](./02-STREAMING-DSL-AND-PARSER.md) · [03 扩展宿主架构与时延契约](./03-EXTENSION-ARCHITECTURE.md) · **04 因果纪元可观测性与跨领域验证**

本文对应 `pi` 的 `packages/agent/docs/observability.md` 设计思想，阐述全双工系统如何在不引入任何第三方 SDK 依赖且主干延迟严格为 `0 ms` 的前提下追踪连续流因果链，展示 `@openskydive/duplex-core` 在机械臂、语音编程与浏览器三个领域的同构复用，并给出完整的可复现验证矩阵。

---

## 1. 为什么传统 `Turn -> ToolCall` 追踪树无法描述全双工流

在半双工 Agent 中，OpenTelemetry 追踪树天然以 `RunSpan -> TurnSpan -> ToolCallSpan` 嵌套：每一轮输入、模型输出和工具执行都有明确的起止括号。但在全双工流中：

1. 用户边说话（`coSpeak`），模型边移动鼠标（`op: "begin"`），同时上一句触发的异步 `pin` 动词正在后台写 `pins.md`；
2. 物理指针在换行符 `\n` 到达**之前**已经提前起飞，传统在工具调用结束时才打点的 Span 丢失了关键的**换行前流水线重叠收益**；
3. 一旦发生语音打断（`preempt`），真正决定动作生效边界的不是「第几轮对话」，而是动作所属的**因果纪元 `epoch`**。

### 厂商中立因果纪元模型（`DuplexSpanRecord`）

`createCoreSpanExtension`（`@openskydive/duplex-core`）与内置 `core:causal-spans` 扩展完全基于旁路 `bus.tap("*")` 构建，以**因果纪元 `traceId = "<prefix>:epoch:<N>"`** 取代回合树，实时产出零依赖纯 JSON 结构 `DuplexSpanRecord`：

```mermaid
gantt
    title 单因果纪元 (skydive-epoch-1) 内的全双工并发 Span 时间轴 (ms)
    dateFormat X
    axisFormat %s

    section S_in 感知与反馈
    percept 视觉帧与语音子句        :p1, 0, 2
    percept 异步 pin 回执回流       :p2, 68, 70

    section S_out 脉冲与预飞
    begin 光标预飞 (headStart 36ms) :active, b1, 12, 48
    impulse 放行 pin (0.04ms)       :i1, 48, 50
    impulse 嬗变 click 转 confirm   :crit, i2, 54, 56

    section 物理回执与副作用
    verb_exec 写入 pins.md          :v1, 49, 68
    motor_ack CDP 物理落盘          :m1, 55, 63
```

每条 `DuplexSpanRecord` 包含的核心观测维度如下：

| 字段 | 类型 | 物理含义 |
| :--- | :--- | :--- |
| `traceId` | `string` | 因果纪元根标识（如 `"skydive:epoch:2"`），同一纪元内并发感知、脉冲与物理回执自动归组 |
| `kind` | `percept` / `impulse` / `verb_exec` / `preempt` / `compact` / `motor_ack` | 覆盖传入、传出、异步副作用、纪元抢占、窗口压缩与物理本体感觉六大事件面 |
| `status` | `ok` / `rewritten` / `dropped` / `fenced` / `error` | 区分正常放行、阀门嬗变、安全拦截、因 `epoch` 或 `generation` 过期被围栏丢弃与执行报错 |
| `preNewlineHeadStartMs` | `number`（可选） | **全双工核心指标**：从 `op: "begin"` 提前驱动物理执行器起飞到 `\n` 触发 `op: "ready"` 抢回的毫秒数 |
| `parentSpanId` | `string`（可选） | 将 `verb_exec` 子跨度精确关联回触发它的 `impulse` 跨度 |

---

## 2. `@openskydive/duplex-core` 的跨领域同构性验证

如同 `pi-agent-core` 不绑定具体 CLI 一样，`@openskydive/duplex-core` 不包含任何 DOM、`chrome.*` 或浏览器概念。任意实时人机交互领域只需实例化 `DuplexBus<TPercept, TAction, TPreview>` 即可获得完整的谐波流解析、时间分层扩展与双维栅栏能力：

### 领域 A：六自由度机械臂实时轨迹控制（Robotics）

- **`TPercept`**：深度相机点云障碍物框 + 人类口令（如「再往左一点」「停」）；
- **`registerVerb("reach")`**：模型流式输出 `reach 120,340,210 : pick_cup`，冒号到达瞬间 `preview` 提前解算逆运动学（IK）驱动机械臂预移；
- **`onImpulse` 阀门**：当激光雷达 `onPercept` 检测到前方进入安全半径时，在 `< 0.05 ms` 内同步将高速 `reach` 钳制降速或嬗变为悬停指令 `hold_position`，绝不因 `await` 造成控制环失步。

### 领域 B：全双工语音终端编程助手（Voice Coding Agent）

- **`TPercept`**：实时语音子句 + 终端 stdout/stderr 流；
- **流式动词**：`edit src/app.ts` 配合 `streamingDelta: true` 边听开发者口述边在编辑器中逐字符流式预览代码修改；高危命令 `run rm -rf dist` 由 `onImpulse` 阀门原地嬗变为带倒计时的 `confirm_cmd`（且自动阻断原 `run` 的 shell 执行副作用）。

### 领域 C：浏览器全双工共览助手（`OpenWebSkydive DuplexAgent`）

- 在 `@openskydive/protocol` 中绑定 34 个网页操控与液态玻璃标注动词，同时运行于 **Chrome MV3 Service Worker 直连模式**与 **Node.js `OmniGateway`（HTTP / WebSocket / SDK / MCP）网关模式**。

---

## 3. 全栈自动化验证体系与实测基线

全双工系统对并发竞态、流分块边界与延迟退化高度敏感。仓库建立了从纯数学模糊测试到真机 GPU 大模型闭环的四层验证金字塔：

```mermaid
flowchart TB
    L4["第 4 层: 端侧真机大模型闭环 (eval:duplex-live / eval:hupu) - Qwen3-VL-4B 零样本 pin、.ts 热重载与 12 项门户交互"]
    L3["第 3 层: 真实 Chromium MV3 基准 (eval:fast) - 挂载真实 MV3 插件 · 6 大 WebBench 100% 通过 · 8.14ms/click"]
    L2["第 2 层: 协议与双工网关集成测试 (38 项) - vLLM-Omni / Gemini 协议桥、AST 虚拟模块 .ts/.mjs 加载、MCP 三态投递"]
    L1["第 1 层: 微内核定理与 1000 种子差分模糊测试 (17 项) - CRLF / UTF-16 代理对 / think 标签任意切分同态不变性"]

    L1 --> L2 --> L3 --> L4
```

### 一键复现命令与通过判据

| 验证层级 | 执行命令 | 覆盖范围与硬性断言指标 |
| :--- | :--- | :--- |
| **构建与类型检查** | `pnpm build && pnpm typecheck` | 4 个工作区包 + MV3 产物构建 + 单文件 `.ts` 扩展严格 `--noEmit` 零错误 |
| **56 套件单测与集成** | `pnpm test` | `duplex-core` (`17`) + `protocol` (`22`) + `omni-gateway` (`16`) + `chrome-extension` (`1`) = **`56/56` 全绿** |
| **全双工范式演示** | `pnpm demo:duplex` | 实测 `Qwen3` BPE `-75.2%`、谐波解析 **`2.33M+ lines/s`**、`\n` 前预飞、阀门嬗变与事件溯源恢复 |
| **标准 WebBench** | `pnpm eval:fast` | 多字段 `LiveTyping`、ARIA `combobox`、Shadow DOM + `<iframe>`、Fitts 点击、密码盾拦截 **`6/6 (100%)`** |
| **本地 4B 插件实测** | `pnpm eval:duplex-live` | 真机 `Qwen3-VL-4B` 通过 3 阶段：`.mjs` `pin` + 结账嬗变、`arxiv` `0 ms` 解掩码 `cite`、`0 ms` 语音抢占 |
| **门户共览 12 场景** | `pnpm eval:hupu` | 自动拉起本地 MLX 服务完成导航切换、轮播拖拽、液态玻璃框选、荧光笔、新标签跟随与高危确认 **`12/12`** |
