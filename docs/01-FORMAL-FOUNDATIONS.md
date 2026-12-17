# 全双工 Agent 形式化基础：流转导自动机、前缀可判定性与非阻塞不变量证明

> **系列导航**：[总纲：全双工神经总线设计哲学](./DUPLEX_AGENT_PARADIGM.md) · **01 形式化数学论证** · [02 谐波流式 DSL 与零正则解析器](./02-STREAMING-DSL-AND-PARSER.md) · [03 扩展宿主架构与时延契约](./03-EXTENSION-ARCHITECTURE.md) · [04 因果纪元可观测性与跨领域验证](./04-OBSERVABILITY-AND-VERIFICATION.md)

本文面向系统架构师与 Agent 框架研发人员，从离散事件系统、形式语言可判定性、实时排队论与偏序格代数四个维度，对全双工智能体微内核 `@openskydive/duplex-core` 及浏览器运行时 `DuplexAgent` 的核心设计给出严格的形式化定义与数学证明。

<div align="center">
  <img src="./assets/formal-stream-lattice-zh.svg" width="100%" alt="全双工形式化模型：首动作时延下界流水线重叠与双维单调栅栏格" />
</div>

---

## 1. 控制流本体论：从半双工交替自动机到全双工并发流转导器

### 定义 1.1（半双工 ReAct 交替自动机 $M_{\text{HD}}$）

以 `pi`（`packages/agent/src/agent-loop.ts`）为代表的经典半双工 Agent 运行时可形式化为一个受互斥相位锁 $\mu(t) \in \{\text{LISTEN}, \text{DECODE}, \text{TOOL}\}$ 约束的离散回合 Mealy 自动机：

$$M_{\text{HD}} = (H, \Sigma_{\text{in}}, \Sigma_{\text{call}}, \Sigma_{\text{res}}, \delta_{\text{turn}})$$

在第 $k$ 个离散回合 $[t_k, t_{k+1})$ 内，系统严格串行经历三个互斥阶段：

1. **感知截断阶段（$\mu = \text{LISTEN}$）**：累积用户语音或文本直至检测到整句结束判据（Turn-EOS，静音阈值 $T_{\text{EOS}} \ge 720\text{ ms}$），组装历史上下文 $H_k$。
2. **盲解码阶段（$\mu = \text{DECODE}$）**：调用单向生成流 $f_{\text{LLM}}(H_k) \to (y_1, y_2, \dots, y_N)$。此阶段模型无法消费新到达的环境帧或补充语音；中途到达的纠偏消息只能暂存至回合队列（`steeringQueue`），等待当前轮工具执行完毕后在回合边界排空。
3. **工具阻塞阶段（$\mu = \text{TOOL}$）**：等待完整结构化调用闭合后执行 `await on("tool_call")` 与 `await tool.execute()`，将回执拼回 $H_{k+1}$ 开启第 $k+1$ 轮 Prefill。

### 定义 1.2（全双工并发感觉—运动转导器 $M_{\text{FD}}$）

当底层多模态模型（如 `MiniCPM-o 4.5`、`Qwen3-Omni` 或带语音期投机 KV 预热的端侧 `Qwen3-VL-4B`）在模型内部原生维护跨模态状态 $z(t)$ 并具备主动静默符号 `.`（`idle`）时，外层互斥锁 $\mu(t)$ 退化为冗余约束。我们将全双工 Agent 定义为连续时间域 $t \in \mathbb{R}_{\ge 0}$ 上的并发流转导系统：

$$M_{\text{FD}} = \bigl(\mathcal{S}_{\text{in}}(t), \mathcal{S}_{\text{out}}(t), \Lambda, \Phi_{\text{in}}, \Pi_{\text{wire}}, \mathcal{T}_{\text{DSL}}, \Psi_{\text{out}}\bigr)$$

其中：

- $\mathcal{S}_{\text{in}}(t) = \{(p_i, t_i)\}_{i \ge 1}$ 为**传入感知事件流（Afferent Stream）**，承载视觉帧 `frame`、音频分片 `audio`、子句级语音转写 `speech_transcript`、物理抢占信号 `human_nack` 与异步回执 `feedback`；
- $\mathcal{S}_{\text{out}}(t) = \{(\delta_j, t'_j)\}_{j \ge 1}$ 为**传出运动脉冲流（Efferent Stream）**，承载模型实时解码的字符增量；
- $\Lambda = (\varepsilon, g) \in \mathbb{N}^+ \times \mathbb{N}^+$ 为**双维单调栅栏状态**（因果纪元 $\varepsilon$ 与扩展挂载代数 $g$）；
- 两条流满足非阻塞并发不变量：$\mathcal{S}_{\text{in}}(t) \parallel \mathcal{S}_{\text{out}}(t)$，即任意时刻 $t$ 对 $\mathcal{S}_{\text{in}}(t)$ 的写入不获取 $\mathcal{S}_{\text{out}}(t)$ 的排他锁，反之亦然。

```mermaid
flowchart LR
    subgraph HD["半双工离散自动机 M_HD (互斥锁 μ(t))"]
        direction LR
        H1["LISTEN\n等整句静音 ≥720ms"] --> H2["DECODE\n盲吐完整 JSON AST"]
        H2 --> H3["TOOL\nawait Hook + 执行"]
        H3 -->|turn++ 重跑 Prefill| H1
    end

    subgraph FD["全双工并发转导器 M_FD (S_in(t) ∥ S_out(t))"]
        direction TB
        SIn["S_in(t) 持续视听输入"] --> Percept["Φ_in: onPercept (<1ms)"]
        Percept --> Wire["Π_wire: onModelPayload (<0.5ms)"]
        Wire --> Omni["双工模型状态 z(t)\n(含单 Token '.' 主动静默)"]
        Omni --> Parser["T_DSL: 零正则 O(1) 流解析器"]
        Parser --> Valve["Ψ_out: onImpulse (<0.1ms)"]
        Valve --> Act["物理执行器 (begin/delta/ready)"]
        Act -.->|异步回执经 (ε,g) 栅栏| SIn
    end
```

### 命题 1.1（外层回合切换器的恒正停滞开销）

设全双工模型原生首包延迟为 $T_{\text{TTFT}}$，单 Token 解码间隔为 $t_{\text{tok}} > 0$。若在全双工模型外继续套用半双工回合包装器 $M_{\text{HD}}$，则每次用户口语指令到物理执行器产生首次响应的端到端延迟至少增加严格正的串行停滞项：

$$\Delta T_{\text{stall}} = (T_{\text{EOS}} - T_{\text{clause}}) + (N_{\text{JSON}} - k_{\text{prefix}}) \cdot t_{\text{tok}} + T_{\text{await}} > 0$$

**证明**：在子句级全双工流中，韵律停顿阈值 $T_{\text{clause}} = 200\text{ ms} < T_{\text{EOS}} = 720\text{ ms}$，仅输入触发一项即消除 $520\text{ ms}$ 静音空等；同时 $M_{\text{HD}}$ 要求观察完整闭合 Token 序列长度 $N_{\text{JSON}}$ 后才进入 `TOOL` 阶段，而前缀可判定流在第 $k_{\text{prefix}} < N_{\text{JSON}}$ 个 Token 处即可触发物理动作，且传出阀门规定 $T_{\text{await}} = 0$。三项非负且前两项严格为正，故 $\Delta T_{\text{stall}} > 0$ 恒成立。$\square$

---

## 2. 输出编码形式语言学：前缀可判定性与首动作时延下界（TTFMA）

### 定义 2.1（首物理动作触发时延 $\text{TTFMA}$ 与 $k$-前缀可判定文法）

给定词表 $\mathcal{V}$ 上的动作语言 $\mathcal{L} \subseteq \mathcal{V}^*$ 及映射到物理动作空间 $\mathcal{A}$ 的语义解释函数 $\llbracket \cdot \rrbracket: \mathcal{L} \to \mathcal{A}$。对于流式生成的 Token 序列 $w = v_1 v_2 \dots v_N \in \mathcal{L}$：

- 定义**首物理动作触发指数** $k^*(w) \in \{1, \dots, N\}$ 为无需观察后续后缀 $v_{k^*+1 \dots N}$ 即可唯一确定首个合法物理子动作（如目标坐标 $(x, y)$ 或首键入字符 $c_1$）的最小前缀长度：
  $$k^*(w) = \min \Bigl\{ k \le N \;\Big|\; \forall u, u' \in \mathcal{V}^*, \; w_{1..k}u \in \mathcal{L} \land w_{1..k}u' \in \mathcal{L} \implies \pi_1(\llbracket w_{1..k}u \rrbracket) = \pi_1(\llbracket w_{1..k}u' \rrbracket) \Bigr\}$$
- 对应的**首物理动作触发时延（Time-To-First-Motor-Actuation）**定义为：
  $$\text{TTFMA}(w) = T_{\text{TTFT}} + k^*(w) \cdot t_{\text{tok}}$$

### 定理 2.1（树形括号闭合 JSON 的后缀锁定下界 vs. 左因子化前缀动词文法的常数前缀上界）

1. **JSON Tool Call 的后缀锁定性**：在标准 JSON Schema 校验语义下，形如 `{"name":"text","arguments":{"content":"算力租赁"}}` 的工具调用字符串，其合法性依赖最外层右花括号 `}}` 闭合且中途未出现语法破坏字符或截断，因此标准全包解析器的触发指数满足 $k^*_{\text{JSON}}(w) = N$（在 `Qwen3-VL-4B` BPE 分词器上实测 $N = 22$ Token）。若发生长度截断（$|w'| < N$），整条动作收益归零。
2. **左因子化前缀动词 DSL 的常数阶可判定性**：将语法设计为左因子化（Left-Factored）前缀形式 `VERB ARGS \n`（如谐波短动词 `t 算力租赁\n`、`c420,310\n`、`pin320,480:MacBook Air\n`）：
   - 动作判别子在 **第 1 个 Token** 即唯一确定（如 `c`、`m`、`t`、`.`）；
   - 流式键入动词 `t <text>` 在吐出首个内容字符时满足 $k^*_{\text{DSL}}(w) = 4 \ll 22$，提早 **$5.5\times$** 触发物理键入；
   - 复合标注动词 `pin X,Y : <note>` 在分隔符 `:` 到达瞬间即可唯一锁定二维坐标 $(X, Y)$，无需等待长文本 `<note>` 解码完毕。

### 定理 2.2（换行前物理飞行流水线重叠定理 / Pre-Newline Fitts Overlap Theorem）

设带载荷动词 $w = \text{verb}\; X,Y : \text{payload}\;\text{\textbackslash n}$，其中坐标前缀 `verb X,Y :` 占 $k_{\text{coord}}$ 个 Token，后续文本载荷 `payload\n` 占 $N - k_{\text{coord}}$ 个 Token，对应解码耗时 $T_{\text{tail}} = (N - k_{\text{coord}}) \cdot t_{\text{tok}}$。设屏幕当前指针位置到目标点 $(X, Y)$（距离 $d$，目标宽度 $W$）的物理移动时间服从 Fitts 定律：

$$T_{\text{Fitts}}(d, W) = a + b \log_2\!\left(1 + \frac{d}{W}\right)$$

在换行前预飞行机制（`op: "begin"`）下，解析器在观察到第 $k_{\text{coord}}$ 个 Token 时立即驱动物理指针起飞，并在第 $N$ 个 Token（`\n`）到达时落盘执行点击或锚定（`op: "ready"`）。则总端到端动作完成时间 $T_{\text{complete}}$ 相比行尾触发模式净节省的物理时间（即因果追踪记录的 `preNewlineHeadStartMs`）为：

$$\Delta T_{\text{saved}} = \min\!\bigl(T_{\text{tail}}, \; T_{\text{Fitts}}(d, W)\bigr) > 0$$

特别是当 $T_{\text{tail}} \ge T_{\text{Fitts}}(d, W)$ 时，物理指针飞行耗时被完全隐藏在 LLM 尾部 Token 解码阴影之内，行尾 `\n` 到达后的剩余物理移动等待降为 **$0\text{ ms}$**。$\square$

### 实测 BPE 编码压缩率核验（`Qwen3-VL-4B` 真机分词器）

对 5 组高频原子动作序列（点击 `(420,310)`、移动 `(512,384)`、输入 `算力租赁`、向下滚动 `320`、静默心跳 `idle`）在 `Qwen3-VL-4B` 官方 BPE 词表上的精确计数（可通过 `pnpm demo:duplex` 实时复现）：

| 编码范式 | 样本编码示例 | 5 动作总 Token 数 | 相对解码加速比 | 静默心跳成本 | 首动作触发 Token 数 $k^*$ |
| :--- | :--- | ---: | ---: | ---: | ---: |
| OpenAI JSON `tool_call` | `{"name":"click","arguments":{"x":420,"y":310}}` | `113 tok` | `1.00x` | `15 tok` | `22 tok` |
| 极简 JSON 对象 | `{"tool":"click","x":420,"y":310}` | `61 tok` | `1.85x` | `5 tok` | `11 tok` |
| 标准前缀动词 DSL | `click 420,310` / `idle` | `31 tok` | `3.65x` | `1 tok` | `4 tok` |
| **无空格谐波短动词 DSL** | `c420,310` / `m512,384` / `t 算力租赁` / `.` | **`28 tok`** | **`4.04x`（`-75.2%`）** | **`1 tok`** | **`4 tok`** |

---

## 3. 零正则流式自动机的分块同态不变性（Chunk-Partition Homomorphism）

真实网络与推理引擎输出的 Token 分片边界具有完全随机性：一个 `<think>` 标签、`CRLF`（`\r\n`）换行符乃至一个 4 字节 UTF-16 表情符号代理对（High Surrogate `0xD800–0xDBFF` + Low Surrogate `0xDC00–0xDFFF`）都可能在任意位置被劈成两半。

### 定理 3.1（任意分块切分同态不变性）

设完整输出码元流为 $S \in \Sigma^*$，任意分块划分为 $\mathcal{P} = (c_1, c_2, \dots, c_m)$ 满足字符串拼接 $\bigsqcup_{i=1}^m c_i = S$（含极端单码元划分 $|c_i| = 1$）。`PrefixVerbStreamParser` 与 `StreamingDslParser` 实现的状态转导函数 $\mathcal{T}$ 满足：

1. **已完成动作序列严格同态**：
   $$\pi_{\text{ready}}\!\bigl(\mathcal{T}(c_1) \cdots \mathcal{T}(c_m)\,\mathcal{T}_{\text{flush}}()\bigr) \equiv \pi_{\text{ready}}\!\bigl(\mathcal{T}(S)\,\mathcal{T}_{\text{flush}}()\bigr)$$
2. **流式键入增量拼接无损性（含 UTF-16 代理对完整性）**：对于任意 `text` / `t` 指令，分块过程中发出的所有 `op: "delta"` 载荷拼接结果严格等于整行解析文本，且任意单个 `delta` 字符串均不包含孤立的半个合法代理对：
   $$\bigsqcup_{u \in \pi_{\text{delta}}(\mathcal{T}(c_1)\cdots\mathcal{T}(c_m))} u.\text{delta} \equiv \text{payload}(S)$$
3. **线性时间与零回溯复杂度**：每个码元至多进入常数状态位一次，总时间复杂度严格为 $\Theta(|S|)$，最坏单行耗时 $O(|L|)$（无正则表达式引擎指数级或二次方回溯风险）。

**证明概要**：自动机维护四个正交边界寄存器——（a）12 字节滚动前缀缓冲用于跨块匹配 `<think>` 与 `</think>`；（b）布尔位 `pendingCarriageReturn` 在块尾遇到 `\r` 时立即完成当前行并在下一块首字符为 `\n` 时精准吞掉冗余换行；（c）单码元寄存器 `pendingHighSurrogate` 在 `delta` 发射前拦截块尾落单的 `0xD800–0xDBFF` 高代理项，待下一块首码元到达后再原子配对发射；（d）首词扫描后仅对新增尾部做增量偏移处理。上述状态转移关于字符串连接满足半群同态律 $(q_0 \cdot c_1) \cdot c_2 = q_0 \cdot (c_1 c_2)$，证毕。该定理同时通过 `packages/duplex-core/test/duplex-core.test.ts`（Domain 14）中 **1,000 组随机种子差分模糊测试**实证核验。$\square$

---

## 4. 实时排队稳定性与时间分层扩展演算

### 命题 4.1（60fps 视听流下的零 `await` 稳定性判据）

设传入感知事件到达率为 $\lambda_{\text{in}}$（`60 fps` 视频帧 + `50 Hz` 音频分片，峰值 $\lambda_{\text{in}} \approx 110\text{ events/s}$，平均到达间隔 $9.1\text{ ms}$），模型流式动作脉冲峰值到达率为 $\lambda_{\text{out}}$（端侧 4B 量化模型约 `80–140 tok/s`，最短单行指令约 `3–4 tok`，即峰值 $\lambda_{\text{out}} \approx 35\text{ lines/s}$）。

若挂载 $K$ 个扩展，定义四层扩展原语的单次执行上界：

| 扩展层 | 数学签名 | 硬时延上界 | 异步契约 |
| :--- | :--- | :---: | :--- |
| 传入滤镜 `onPercept` | $\Phi_{\text{in}}: \mathcal{P} \times \mathcal{C} \to \mathcal{P} \cup \{\bot\}$ | $\tau_{\text{in}} < 1.0\text{ ms}$ | 同步纯变换/短路（返回 `null` 即 `0 ms` 终止上送） |
| 出站投影 `onModelPayload` | $\Pi_{\text{wire}}: \mathcal{M} \times \mathcal{C} \to \mathcal{M} \cup \{\bot\}$ | $\tau_{\text{wire}} < 0.5\text{ ms}$ | 严禁返回 `Promise`（违者抛 `TypeError` 并隔离） |
| 传出阀门 `onImpulse` | $\Psi_{\text{out}}: \mathcal{I} \times \mathcal{C} \to \{\text{allow}, \text{drop}, \text{rewrite}(a')\}$ | $\tau_{\text{valve}} < 0.1\text{ ms}$ | **严禁返回 `Promise`**；异常按单条指令 Fail-Closed 拦截 |
| 旁路探针 `tap` | $\Theta: \mathcal{E} \to \text{Unit}$ | 主干耗时 $= 0\text{ ms}$ | 强制剥离至 `queueMicrotask` 独立队列并捕获全部异常 |

则主干线程总服务占用率满足：

$$\rho = \lambda_{\text{in}} K \tau_{\text{in}} + \lambda_{\text{out}} K \tau_{\text{valve}} \ll 1$$

当 $K = 7$（全套内置标准扩展）且实测单次阀门均值 $\bar{\tau}_{\text{valve}} \approx 0.02\text{ ms}$ 时，传出主干占用率 $\rho_{\text{out}} < 0.05\%$，排队等待延迟渐近于 $0$。反之，若允许任一传出钩子执行半双工风格的 `await confirm()`（典型人类响应 $L_{\text{human}} \in [2000, 5000]\text{ ms}$），则 $\rho \gg 1$，不仅造成后续数百个流式 Token 背压堆积，更使排空时刻的页面帧时间戳满足 $t_{\text{now}} - t_{\text{frame}} > L_{\text{human}}$，导致后续坐标点击全部落在过期 DOM 上。

### 定理 4.1（动作嬗变与判别子改变副作用阻断安全性）

在全双工范式中，需要人类二次确认的高危操作通过**时间态提升（Temporal Lifting）**将控制流挂起 `Promise<boolean>` 映射为传出流上的时间态动作值：

$$\Psi_{\text{out}}\bigl(\text{click}(x, y)\bigr) = \text{rewrite}\bigl(\text{confirm}(4000, x, y)\bigr)$$

设原动词 $v$ 绑定了异步副作用函数 $\text{execute}_v$（如自定义动词 `purge` 会调用后端删除接口），其解析产物动作为 $a$，经 $K$ 个 `onImpulse` 阀门顺序作用后的终态动作为 $a^{(K)}$。定义动作判别子提取函数 $\text{disc}(a) = a.\text{kind} \ ?? \ a.\text{type} \ ?? \ a.\text{verb}$。内核强制执行如下安全守卫（见 `packages/duplex-core/src/index.ts` 中 `didActionDiscriminantChange`）：

$$\text{RunExecute}(v, a, a^{(K)}) \iff \neg\text{dropped} \;\land\; \neg\text{skipExecute} \;\land\; \bigl(\text{disc}(a^{(K)}) = \text{disc}(a)\bigr)$$

因此：
1. **同动词参数钳制**（如机械臂限位 `reach(x,y,z) -> reach(x',y',z')`）：$\text{disc}(a^{(K)}) = \text{disc}(a) = \text{"reach"}$，副作用正常以钳制后安全参数执行；
2. **跨动词安全嬗变**（如 `purge -> confirm_cmd` 或 `/guide on` 下 `click -> circle`）：$\text{disc}(a^{(K)}) \neq \text{disc}(a)$，原高危动词的异步副作用 $\text{execute}_v$ 被**自动静默阻断**，从根源上消除「视觉上改成了确认框、后台却已偷偷删库」的状态分裂漏洞。$\square$

---

## 5. 双维单调栅栏乘积格 $(\varepsilon, g) \in \mathbb{N}^+ \times \mathbb{N}^+$ 与无僵尸副作用定理

全双工系统不存在 `turn_id`，但同时面临两类正交的并发失效源：**环境因果过期**（用户插话喊停或页面跳转）与**代码代数过期**（开发者执行 `/reload` 热替换了扩展代码）。

### 定义 5.1（因果纪元 $\varepsilon$ 与挂载代数 $g$ 的正交转移算子）

内核状态维护单调递增二元组 $(\varepsilon(t), g(t)) \in \mathbb{N}^+ \times \mathbb{N}^+$，初始为 $(1, 1)$，仅支持两种原子跃迁：

1. **因果抢占算子 $\text{Preempt}$**：$(\varepsilon, g) \mapsto (\varepsilon + 1, g)$，同时触发旧纪元关联的所有 `AbortController.abort()`；
2. **热重载算子 $\text{Reload}$**：$(\varepsilon, g) \mapsto (\varepsilon, g + 1)$，按挂载逆序（LIFO）同步调用旧代扩展的 `onDispose()`，在**保持当前会话因果纪元 $\varepsilon$ 与虚拟文件系统 `VFS` 不断流**的前提下挂载新代扩展。

### 定理 5.1（无僵尸副作用定理 / Zero-Zombie Side-Effects Theorem）

设任意扩展钩子或异步动词执行体在时刻 $t_0$ 启动时绑定快照坐标 $(\varepsilon_0, g_0) = (\varepsilon(t_0), g(t_0))$，并在时刻 $t_1 > t_0$ 尝试通过上下文提交副作用 `op`（包括 `injectPercept`、`emitDsl`、`emitProgress` 或 `execute` 返回值回流）。内核栅栏谓词定义为：

$$\text{Valid}_{t_1}(\varepsilon_0, g_0) \iff \bigl(g_0 = g(t_1)\bigr) \;\land\; \bigl(\varepsilon_0 = \varepsilon(t_1) \lor \text{allowAcrossEpochs}\bigr)$$

由于 $\varepsilon(t)$ 与 $g(t)$ 均为严格单调非减函数（$\forall t_1 > t_0,\; \varepsilon(t_1) \ge \varepsilon(t_0) \land g(t_1) \ge g(t_0)$），一旦在 $(t_0, t_1]$ 区间内发生任意一次抢占（使 $\varepsilon(t_1) > \varepsilon_0$）或任意一次 `/reload`（使 $g(t_1) > g_0$），必有 $\text{Valid}_{t_1}(\varepsilon_0, g_0) = \text{false}$ 永久成立（不存在 ABA 回绕问题）。故任何旧纪元残余异步任务或已卸载扩展的悬挂 Promise 均无法向当前活动会话写入任何运动指令或感知污染。$\square$

---

## 6. 三态意图投递演算与稳态排空活性（Liveness & Safety）

### 定义 6.1（连续流稳态谓词 $\text{Quiescent}(t)$）

定义总线在时刻 $t$ 的运行配置为 $\sigma(t) = (\text{streamActive}, \text{awaitingTurn}, \text{lineBuf}, E_{\text{flight}}, Q_{\text{fu}})$，其中 $E_{\text{flight}}$ 为在途异步动词集合，$Q_{\text{fu}}$ 为待排空 `followUp` FIFO 队列。定义**流稳态谓词（Quiescence Predicate）**为：

$$\text{Quiescent}(t) \iff \neg\text{streamActive}(t) \;\land\; \neg\text{awaitingTurn}(t) \;\land\; \bigl(\text{lineBuf}(t) = \epsilon\bigr) \;\land\; \bigl(|E_{\text{flight}}(t)| = 0\bigr)$$

```mermaid
stateDiagram-v2
    [*] --> Quiescent: 初始空闲 (Quiescent = true)
    Quiescent --> AwaitingTTFT: steer / followUp 立即上送\n(awaitingTurn = true)
    Quiescent --> Streaming: pushTokenDelta\n(streamActive = true)
    AwaitingTTFT --> Streaming: 收到首个模型 Token\n(awaitingTurn = false)
    Streaming --> EffectPending: endTurn / flush 且 |E_flight| > 0
    Streaming --> Quiescent: endTurn / flush 且 |E_flight| = 0\n(自动排空下一条 followUp)
    EffectPending --> Quiescent: 最后一个异步动词结算\n(自动排空下一条 followUp)
    AwaitingTTFT --> Quiescent: preempt 硬中止 (清空并返回 discardedFollowUps)
    Streaming --> Quiescent: preempt 硬中止 (ε++, 取消半行与在途信号)
```

### 小步操作语义（Small-Step Operational Semantics）

三态投递算子 `deliver(p, mode)` 遵循如下精确转换规则：

1. **伴随同声态 `mode = "co-speech"`（`/co` / `coSpeak`）**：
   $$\frac{\Phi_{\text{in}}(p) = p' \neq \bot}{\langle \varepsilon, \sigma \rangle \xrightarrow{\text{deliver}(p, \text{co-speech})} \langle \varepsilon, \sigma[\text{emit}(p')] \rangle}$$
   不递增 $\varepsilon$，不打断正在解码的 $\mathcal{S}_{\text{out}}(t)$，亦不清空 $Q_{\text{fu}}$。
2. **纠偏抢占态 `mode = "interrupt"`（`steer`）**：
   - 默认模式（替换目标）：原子执行 $\varepsilon \mapsto \varepsilon + 1$，清空旧纪元队列 $Q_{\text{fu}}$ 并将被丢弃载荷作为 `discardedFollowUps` 原样返还调用方（对标 `pi` `harness-v2` 中止载荷回收语义），随后立即上送 $p$。
   - 保序纠偏模式（`preserveFollowUps: true`）：原子执行 $\varepsilon \mapsto \varepsilon + 1$，保留 $Q_{\text{fu}}$ 并置 $\text{awaitingTurn} = \text{true}$，确保 $Q_{\text{fu}}$ 在新纠偏轮跨网络 TTFT 及解码完成前绝不提前抢跑。
3. **稳态续接态 `mode = "follow-up"`（`/followup`）**：
   - 若 $\text{Quiescent}(t) \land Q_{\text{fu}} = \emptyset$：立即上送并置 $\text{awaitingTurn} = \text{true}$；
   - 若 $\neg\text{Quiescent}(t) \lor Q_{\text{fu}} \neq \emptyset$：入队 $Q_{\text{fu}} \leftarrow Q_{\text{fu}} \cdot [p]$，并在每次 `flush()` / `endTurn()` 及异步动词 `finally` 结算点自动检测 $\text{Quiescent}(t)$ 按 `one-at-a-time`（或 `all`）策略唤醒下一阶段任务。

**安全性与活性结论**：由于 `awaitingTurn` 跨越了从请求发出到首个响应 Token 到达之间的网络空窗期，且 $|E_{\text{flight}}|$ 覆盖了所有异步副作用生命周期，`followUp` 既不会在模型思考间隙误触发（Safety），也必定在最后一个流增量或异步动词结束的同一事件循环 Tick 内确定性排空（Liveness）。
