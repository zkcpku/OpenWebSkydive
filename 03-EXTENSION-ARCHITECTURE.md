# 全双工 Extension 宿主架构与钩子时延契约（对标 `pi` Extension Architecture）

> **系列导航**：[总纲：全双工神经总线设计哲学](./DUPLEX_AGENT_PARADIGM.md) · [01 形式化数学论证](./01-FORMAL-FOUNDATIONS.md) · [02 谐波流式 DSL 与零正则解析器](./02-STREAMING-DSL-AND-PARSER.md) · **03 扩展宿主架构与时延契约** · [04 因果纪元可观测性与跨领域验证](./04-OBSERVABILITY-AND-VERIFICATION.md)

本文直接对照 `pi-mono` 的 `packages/coding-agent/docs/extension-architecture.md` 与 `packages/agent/docs/hooks.md`，记录 OpenWebSkydive 全双工扩展系统的包分层、发现优先级、AST 虚拟模块加载器、注册/运行两阶段分离，以及每一类钩子的变换、阻断与故障隔离语义。

<div align="center">
  <img src="./assets/extension-hooks-lifecycle-zh.svg" width="100%" alt="DuplexExtension 宿主架构：AST 虚拟模块加载器与四级时间分层钩子闭环" />
</div>

---

## 1. 包边界与单向依赖关系

与 `pi` 将中立运行时（`pi-agent-core`）与完整扩展宿主（`pi-coding-agent`）解耦的设计严格一致，全双工体系分为三层，依赖关系严格单向且底层零外部依赖：

```text
@openskydive/omni-gateway  /  @openskydive/chrome-extension   （宿主层：AST 加载器、MCP/HTTP、CDP、Provider 注册表）
                           │
                           ▼
                @openskydive/protocol                         （浏览器协议层：DuplexAgent、34 动词 DSL、VFS、7 大内置扩展）
                           │
                           ▼
               @openskydive/duplex-core                       （通用微内核：DuplexKernelEngine、DuplexBus、零正则流解析器）
```

| 层级与包名 | 对标 `pi` 模块 | 核心职责 | 环境依赖 |
| :--- | :--- | :--- | :--- |
| `@openskydive/duplex-core` | `@mariozechner/pi-agent-core` | `DuplexKernelEngine`、`DuplexBus<TPercept, TAction>`、`(epoch, generation)` 栅栏、事件账本 `appendEntry`、标志注册表 `registerFlag`、因果 Span 追踪器 | **零依赖纯标准 ES2022**（可跑在机械臂、浏览器、Worker 或 Node） |
| `@openskydive/protocol` | `pi-coding-agent` 协议与核心工具集 | `DuplexAgent`、34 指令 Skydive DSL、动态 EBNF 编译器、`VirtualFileSystem`、7 个自举内置扩展 | 仅依赖 `@openskydive/duplex-core`（浏览器与 Node 同构） |
| `@openskydive/omni-gateway` | `pi-coding-agent` CLI / Loader / SDK | 单文件 `.ts`/`.mjs` AST 虚拟模块加载器、异步工厂预演录制器、可插拔双工 Provider、HTTP/WebSocket/MCP 服务 | Node.js `>= 20` |

---

## 2. 从 `pi` 半双工扩展原语到全双工原语的一一映射

当底层从离散回合循环切换为连续感觉—运动流时，`pi` 的核心扩展能力并未丢失，而是按实时预算重构为对应的非阻塞原语：

| `pi` 半双工原语 | 全双工 `DuplexExtension` 原语 | 关键机制演进 |
| :--- | :--- | :--- |
| `pi.on("input", ...)` + `streamingBehavior` | `bus.onPercept(filter)` + `ctx.deliveryMode` / `ctx.isQuiescent` | `< 1 ms` 同步过滤/改写；返回 `null` 可配合 `ctx.emitDsl` 在 `0 ms` 本地闭环反射，跳过整轮 LLM 推理 |
| `pi.on("context")` / `before_provider_payload` | `bus.onModelPayload(mutator)` | `< 0.5 ms` 禁 `Promise` 瞬态出站投影；仅修改发往模型的线载荷，不污染本地会话日志与 KV 缓存前缀 |
| `pi.on("before_agent_start")` | `bus.onPrompt(mutator)` | 动态拼装系统提示词（如注入工作区摘要或领域规范） |
| `await pi.on("tool_call")` | **`bus.onImpulse(valve)`** | **核心差异**：`< 0.1 ms` 硬同步契约（返回 `Promise` 抛 `TypeError`）；用**动作嬗变**（`click -> confirm 4000`）替代阻塞挂起 |
| `pi.registerTool(spec)` + `executionMode` | `bus.registerVerb(spec)` / `ctx.registerVerb(spec)` | 1 行流式语法（`~8 tok`）同时注册解析器、换行前 `preview`、提示词、EBNF 规则与带 `ctx.signal` 的异步 `execute` |
| `pi.on("afterToolCall")` / `tool_result` + `onUpdate` | `bus.onVerbResult(mutator)` + `ctx.emitProgress` | 顺序补丁累积/敏感回执脱敏/返回 `null` 静默抑制；执行期进度严格受单次调用与 `(epoch, generation)` 围栏约束 |
| `hooks.observe()` + `observability.md` | `bus.tap(channel \| "*", fn)` + `core:causal-spans` | `queueMicrotask` 强制剥离，主干延迟严格 `+0.00 ms`；输出以 `epoch` 为根的 `DuplexSpanRecord` |
| `agent.steer()` / `agent.followUp()` | **`coSpeak` / `steer` / `followUp` 三元组** | 新增全双工独有的 `coSpeak`（`/co` 零打断边说边动），保留 `steer`（`0 ms` 抢占及 `discardedFollowUps` 回收）与稳态 `followUp` |
| `pi.setActiveTools(names)` | `bus.setActiveVerbs(verbs)` / `ctx.setActiveVerbs(verbs)` | 同时剪枝解码端 EBNF Logit 掩码与流式解析门控，支持感知域 `0 ms` 自动解掩码 |
| `pi.registerCommand` / `pi.registerFlag` | `bus.registerCommand` / `bus.registerFlag` | 同名命令保留 `cmd:1`/`cmd:2` 消歧；同名标志先挂载者生效并记录 `flagConflicts`，跨 `/reload` 保值 |
| `pi.appendEntry` + `sessionManager.getEntries` | `bus.appendEntry` / `bus.getEntries` / `initialEntriesJsonl` | 按扩展名精确归因的事件溯源账本，不进入模型上下文（`0` Token 开销），支持构造期直读与 `/reload` 重放 |
| `ctx.hasUI` / `ctx.ui` | `ctx.hasUI` / `ctx.ui` (`notify`, `setStatus`) | 在无头 CLI/MCP 及异步预演期提供安全空实现，在 Chrome MV3 侧边栏实时渲染状态徽章与通知 |
| `session_before_compact` / `session_shutdown` | `bus.onCompact` / `bus.onDispose` | `/compact` `< 0.5 ms` 同步结转结构化状态；卸载或 `/reload` 时按 LIFO 逆序确定性回收资源 |
| `pi.registerProvider` | `bus.registerProvider`（网关层） | 插件化注册自定义全双工 WebSocket / 实时推理后端，支持 `/reload` 动态刷新 |

---

## 3. 资源发现优先级、AST 虚拟模块加载器与两阶段分离

### 3.1 确定性加载顺序与故障隔离

`loadDuplexExtensions`（`packages/omni-gateway/src/extension-loader.ts`）按确定性优先级解析并去重扩展来源：

```text
1. SDK 内存内联扩展 (extensions: [...])
2. CLI / 配置显式路径 (-e ./my-ext.ts)
3. 项目级自动发现目录 (<cwd>/.openskydive/extensions/)
4. 用户全局自动发现目录 (~/.openskydive/extensions/)
```

**顺序即组合语义**：越靠前的扩展越先执行 `onPercept` / `onImpulse` 变换链，并在 `registerVerb`（含谐波短别名 `aliases`）与 `registerFlag` 发生重名时赢得所有权，被忽略的后加载声明记入 `verbConflicts` / `flagConflicts` 供 `/extensions` 诊断。自动发现目录中的损坏文件会被捕获记入 `loadErrors`，绝不阻断网关启动或在线 `/reload`。

### 3.2 原生 `.ts` 与 `.mjs` 零依赖虚拟模块加载（对标 `pi` `jiti` `virtualModules`）

为了让开发者把单个 `.ts` 或 `.mjs` 文件直接放进 `~/.openskydive/extensions/`（无需在该目录初始化 `package.json` 或安装 `node_modules`）就能开箱运行，加载器通过 `compileExtensionModuleToDataUrl` 完成三步内存编译：

1. **按需 TypeScript 转译**：对 `.ts` / `.mts` 文件调用缓存的 TypeScript 编译器（无 `typescript` 依赖时自动回退至 Node 原生 `module.stripTypeScriptTypes`）生成 ES2022 模块代码；
2. **AST 模块说明符重写与 `import.meta` 保真**：基于 TypeScript AST 精确重写 `import` / `export ... from` / 动态 `import()` 说明符（避免误伤普通字符串字面量），将 `@openskydive/protocol`、`@openskydive/duplex-core` 与 `@openskydive/omni-gateway` 解析为宿主内置虚拟模块 URL，并将代码中的 `import.meta.url`、`import.meta.dirname`、`import.meta.filename` 还原为磁盘真实文件路径；
3. **零临时文件 Data URL 注入与热重载缓存击穿**：附加 `//# sourceURL=file:///...`（保证异常堆栈精确指向原文件行号），编码为 `data:text/javascript;base64,...` 直接导入，不在用户目录留下任何临时编译产物，且 `/reload` 时自动刷新模块图。

### 3.3 异步注册阶段与同步运行阶段分离（`resolveAsyncExtension`）

`pi` 允许 `export default async function(pi)` 在启动期做异步配置读取或外部探测，但全双工会话在运行期要求新会话挂载耗时 `< 0.05 ms`。为此，加载器在启动或 `/reload` 阶段通过 `resolveAsyncExtension` 提供一个**预演录制器（Staging Recorder）**：

```mermaid
sequenceDiagram
    participant Loader as ExtensionLoader (启动 / /reload)
    participant Stage as Staging Recorder
    participant Session as OmniSession / DuplexAgent (实时会话)

    Loader->>Stage: await asyncExtension(stagingBus)
    Note over Stage: 异步完成外部探测、读取标志 getFlag、<br/>记录 registerVerb / onImpulse / appendEntry
    Stage-->>Loader: 产出纯同步闭包 SyncDuplexExtension
    Loader->>Session: reloadExtensions([SyncDuplexExtension])
    Note over Session: < 0.05ms 原子推进 generation++，<br/>保留当前会话 epoch 与 VFS 不断流
```

---

## 4. 核心钩子执行与隔离契约速查

1. **`onPercept`（链式过滤 + 短路）**：按挂载顺序依次传入上一个滤镜输出的 `percept`；任一滤镜返回 `null` 即终止后续滤镜并记录 `droppedBy = extName`。若单个滤镜抛错，记录 `extensionErrors[extName]++` 并透传原 `percept` 保持感知流存活。
2. **`onImpulse`（链式重写 + Fail-Closed 安全隔离）**：
   - 若任一阀门返回 `{ action: "drop" }`，立即阻断该动作并退出链；
   - 若返回 `{ action: "rewrite", actionValue }`，后续阀门看到重写后的新动作，且 `rewrittenFrom` 保留原始动作供审计；
   - 若阀门违约返回 `Promise`（立即抛 `TypeError`）或在运行期抛出异常，内核记录 `extensionErrors[extName]++` 并**按单条指令 Fail-Closed 丢弃该脉冲**（宁可漏点一次鼠标，绝不放行未经安全阀门完成校验的动作，同时不中断后续 Token 流）。
3. **`onVerbResult`（顺序补丁累积）**：按挂载序依次修改异步动词回执；返回 `null` 时静默抑制向 $\mathcal{S}_{\text{in}}(t)$ 回流；单个钩子异常被捕获隔离，保留已累积结果。
4. **按扩展独立上下文归因（Per-Extension `ctx` Attribution）**：内核为每个挂载的扩展分配唯一名称（显式 `bus.name(...)` 或自动生成 `ext#N`），在全部 9 类钩子（`onPercept`、`onImpulse`、`onVerbResult`、`onPreempt`、`onPrompt`、`onModelPayload`、`onCompact`、`tap`、`command`）触发时动态绑定该扩展专属 `ctx`，确保 `appendEntry`、`ui.setStatus` 与异常计数器精确归属到源扩展。

---

## 5. 内置自举扩展与示例扩展索引

### 7 个内置核心扩展（`packages/protocol/src/duplex-extensions.ts`）

- `core:vault-shield`：屏蔽密码管理器与无痕窗口并触发 `0 ms` 抢占。
- `core:frame-dedupe`：`O(1)` 跨步 FNV-1a 视觉帧指纹去重（保留 SPA `uiGrounding` 变更）。
- `core:barge-in-reflex`：识别中英文口语打断词（如「不对」「停一下」「cancel」），驱动统一 `onPreempt` 桥中断上游模型与下游物理执行。
- `core:guardian-valve`：拦截 `javascript:` 与凭据外泄 URL，并在高危意图下将裸 `click` 嬗变为 `confirm`。
- `core:workspace-state`：驱动 `task.*`、`vfs.*`、`context.new` 及内置 `/compact`、`/followup`、`/co` 斜杠命令。
- `core:co-pilot-guide`：提供 `--guide` 标志与 `/guide on|strict|off` 共览领航模式（出站瞬态投影 + `click -> circle` 嬗变 + EBNF 严格剪枝）。
- `core:causal-spans`：基于 `tap("*")` 的零开销因果纪元 Span 采集器。

### 5 个单文件示例扩展（`examples/extensions/`）

- `pin-compare-extension.mjs`：自定义 `pin` 动词（含换行前光标预飞与双向 `ctx.emitDsl`）+ 结账页 `click -> confirm 4000` 阀门嬗变。
- `deferred-verbs-extension.ts`：原生 TypeScript 编写，演示 `arxiv.org` 感知域 `< 0.05 ms` 自动解掩码 `cite` 动词与 `onCompact` 跨窗口状态结转。
- `domain-reflex-extension.mjs`：展示领域同音词流式修正与「书签记一下」`0 ms` 免 LLM 本地反射闭环。
- `guide-mode-extension.mjs`：单行复用导出共览领航模式插件。
- `flight-recorder-extension.mjs`：基于微任务隔离 `tap` 的 JSONL 异步飞行记录黑匣子。
