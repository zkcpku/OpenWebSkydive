# 谐波前缀流式 DSL 与零正则 O(1) 增量解析器设计规范

> **系列导航**：[总纲：全双工神经总线设计哲学](./DUPLEX_AGENT_PARADIGM.md) · [01 形式化数学论证](./01-FORMAL-FOUNDATIONS.md) · **02 谐波流式 DSL 与零正则解析器** · [03 扩展宿主架构与时延契约](./03-EXTENSION-ARCHITECTURE.md) · [04 因果纪元可观测性与跨领域验证](./04-OBSERVABILITY-AND-VERIFICATION.md)

本文面向协议设计者、端侧多模态推理工程师与自定义扩展开发者，详细说明全双工 Agent 如何通过**谐波前缀动词语法（Harmonic Prefix-Verb DSL）**与**100% 零正则 `O(1)` 增量解析器**同时消除解码端 Token 税与宿主端解析等待。核心实现位于 `packages/duplex-core/src/index.ts`（`PrefixVerbStreamParser`）与 `packages/protocol/src/{dsl.ts,dsl-parser.ts}`（`parseDslLine` / `StreamingDslParser`）。

<div align="center">
  <img src="./assets/dsl-parser-pipeline-zh.svg" width="100%" alt="谐波前缀流式 DSL 与 100% 零正则 O(1) 增量转导自动机架构" />
</div>

---

## 1. 语法设计四原则：让输出服从全双工水流的速度

在半双工模型中，输出语法优先服务于 RPC 序列化规范（如 JSON Schema / XML Tool Call）；而在全双工模型中，每多吐出 1 个语法噪音 Token（如 `{"arguments":`），模型语音响应与手部动作就要多停顿 `8–18 ms`。Skydive 流式 DSL 遵循四条语法准则：

1. **严格左因子化（Left-Factored Verb-First）**：每行第一个 Token 必须是动作判别子（如 `click`、`c`、`pin`、`.`），解析器在收到第 1 个 Token 时即可确定动作类别与安全作用域，无需向右回看。
2. **单 Token 无空格谐波折叠（Spaceless Harmonic Folding）**：针对最高频指针与视口动作，提供单字符/短前缀别名并允许**省略动词与首个数字坐标之间的空格**（例如 `m512,384`、`c420,310`、`tap420,310`、`dc300,200`、`s-320`、`pin320,480:Air M4`），同时严格保留含数字尾缀的合法动词名（如 `h2`、`v3d` 不会被误拆为动词 `h` + 参数 `2`）。
3. **自由文本右置无转义（Unescaped Tail Payload）**：所有自由文本参数（键入内容、语音播报、标注说明）统一置于行尾或 `:` 分隔符之后直至 `\n` 结束（如 `t 算力租赁 "Q4" 集群\n`），模型无需对双引号、反斜杠或代码片段做二次 JSON 字符串转义，彻底杜绝小模型常见的转义破坏错误。
4. **单 Token 主动静默（Learned Silence `.`）**：全双工模型在持续监听画面变化但判断无需介入时，只需输出单个句号 `.`（或 `idle`，仅占 `1` 个 BPE Token），以最低算力维持双工心跳。

---

## 2. 完整指令集分类与谐波短动词速查表

协议层内置 34 个正交指令，覆盖物理键鼠操控、共览视觉标注、时间态安全门控、口语任务句柄与虚拟文件系统：

| 语义分类 | 标准前缀语法 | 无空格谐波短动词 | `\n` 前流式能力 | 说明 |
| :--- | :--- | :--- | :--- | :--- |
| **指针操控** | `move X,Y` / `move +dX,+dY` | `m512,384` | `begin` 预飞 | 移动虚拟光标（支持像素或 `norm1000` 归一化坐标） |
| **点击交互** | `click X,Y` / `double_click X,Y` / `right_click X,Y` | `c420,310` / `tap420,310` / `dc300,200` / `rc300,200` | `begin` 预飞 | 左键单击、双击、右键菜单 |
| **拖拽与按住** | `drag X1,Y1 X2,Y2` / `mouse_down` / `mouse_up` | — | `begin` 起点预飞 | 轮播图滑动、滑块拖动与精细拖拽 |
| **流式键入** | `text <content>` | `t <content>` | **`delta` 逐码点上屏** | 第 4 个 Token 起按字符实时键入，支持任意中英文与符号 |
| **按键与选择** | `press <Key>` / `select X,Y : <Option>` | `k Enter` / `k Control+a` | `begin` 预飞 | 快捷键组合、原生 `<select>` 与 ARIA `combobox` 选择 |
| **视口与导航** | `scroll down\|up N [@X,Y]` / `goto <url>` / `back` / `reload` | `s320`（下滚）/ `s-320`（上滚） | — | 局部容器精准滚动、跨页导航与新标签页回退 |
| **共览视觉层** | `box X1,Y1,X2,Y2 [#hex]` / `circle X,Y,R` / `label X,Y : 文本` / `bg` / `draw` / `platter` / `clear` | — | `begin` 锚点预览 | Shadow DOM 液态玻璃框选、水墨荧光笔、编号徽章与清空 |
| **时间态安全** | `confirm <ms> X,Y : <reason>` | — | `begin` 预飞 | 渲染可语音打断的倒计时确认环（高危点击嬗变目标） |
| **静默与节拍** | `idle` / `sleep <ms>` / `wait <ms>` / `say <speech>` | `.`（单 Token 静默） | — | 主动静默监听、扣除网络 RTT 的精确休眠与共览语音播报 |
| **工作区记忆** | `vfs.write <path> : <line>` / `*** Begin Patch ... *** End Patch` / `context.new : <summary>` | — | 多行块状态机 | 会话内虚拟文件读写、多行差异补丁与上下文窗口滚动压缩 |

---

## 3. 100% 零正则 `O(1)` 流式转导自动机内部机制

在早期原型中，用正则表达式逐行匹配 34 种语法变体在极端分块流下会产生高频临时字符串与回溯开销。现行内核在 `PrefixVerbStreamParser`（通用微内核）与 `StreamingDslParser`（浏览器协议层）中均实现了**全热路径零正则扫描**：

```mermaid
stateDiagram-v2
    [*] --> LineScan
    LineScan --> ThinkHold: 行首匹配 "<think>" 前缀 (≤12B 缓冲)
    ThinkHold --> LineScan: 扫描到闭合 "</think>"
    ThinkScan: 跨任意 1 字节分块剥离思维链

    LineScan --> PatchBlock: 行首等于 "*** Begin Patch"
    PatchBlock --> LineScan: 行等于 "*** End Patch" → 发射 ready(vfs.patch)

    LineScan --> PreviewEmitted: 未见 \n 但已解析完整坐标前缀\n发射 op="begin" (previewTarget)
    LineScan --> LiveTyping: 识别 text / t 前缀\n逐码点发射 op="delta" (含代理对守卫)
    PreviewEmitted --> LineScan: 遇到 \r 或 \n → 发射 op="ready"
    LiveTyping --> LineScan: 遇到 \r 或 \n → 发射 op="ready"

    LineScan --> Cancelled: preempt() 推进 epoch++\n立即发射 op="cancelled" 并清零缓冲
    PreviewEmitted --> Cancelled: preempt() 推进 epoch++
    LiveTyping --> Cancelled: preempt() 推进 epoch++
```

### 3.1 无空格谐波动词与数字尾缀动词的精确消歧

解析器通过纯字符码扫描函数 `extractVerbAndRest(trimmed)` 拆分首词：

1. 若首字符为 `.` 且整行仅为 `.`，`O(1)` 直接映射为静默动作 `idle`。
2. 否则扫描连续 ASCII 字母段 `alphaPrefix`（`a–z` / `A–Z`）：
   - 若紧随其后为空白符或行尾（如 `click 420,310`），直接命中动词哈希表；
   - 若紧随其后为 `+`、`-` 或数字 `0–9`（如 `c420,310`、`s-320`、`tap420,310`、`pin320,480:note`），先查询整段完整 token（直至空白或 `:`）是否已注册为含数字动词（如用户注册了 `h2` 或 `vec3`）：**若完整名已注册则优先保留完整动词名**；仅当完整名未注册而纯字母前缀 `alphaPrefix` 已注册且剩余部分以合法有符号数字开头时，才无损拆分为 `(verb = alphaPrefix, args = rest)`。

### 3.2 三大流式边界硬化（1,000 随机种子差分模糊验证）

1. **`<think>...</think>` 任意单字节分块剥离**：无需缓存整段响应，仅当缓冲区处于 `<think>` 的合法真前缀（最长 7 字节）或闭合标签 `</think>` 的跨块真后缀（最长 12 字节）时暂留前缀，其余字符零拷贝直通。
2. **`CRLF`（`\r\n`）跨块切分折叠**：当块 $c_i$ 以 `\r` 结尾而块 $c_{i+1}$ 以 `\n` 开头时，`pendingCarriageReturn` 状态位确保在 $c_i$ 末尾即时触发 `ready`（零额外等待），并在 $c_{i+1}$ 开头跳过紧邻的 `\n`，避免产生伪空行或重复提交。
3. **UTF-16 高低代理项（Surrogate Pair）跨块保护**：JavaScript 字符串按 UTF-16 码元切分时，4 字节字符（如 `🚀 = \uD83D\uDE80` 或中日韩扩展区汉字）可能被网络流劈在两个 chunk 之间。`LiveTyping` 在发射 `op: "delta"` 前检查末位码元：若落在 `0xD800–0xDBFF` 区间则暂存于 `pendingHighSurrogate`，待下一块低代理项 `0xDC00–0xDFFF` 到达后合并为完整 Unicode 标量值再发射，确保前端输入框永远不会出现乱码替换符 `U+FFFD`。

---

## 4. 受限解码 EBNF 动态合成与感知域零回合词表剪枝

为了在 `4B` 端侧小模型上实现接近 `100%` 的语法合规率，系统支持将当前激活的内置动词与扩展自定义动词实时编译为 `XGrammar` / `Outlines` 兼容的 GBNF / EBNF 文法（`buildGrammar()` / `buildSkydiveGrammar()`）：

```ebnf
root ::= think_opt line ("\n" line)* "\n"?
line ::= move_cmd | click_cmd | text_cmd | scroll_cmd | idle_cmd | pin_ext_cmd | ...
idle_cmd ::= "idle" | "."
click_cmd ::= ("click" | "c" | "tap") " "? coord
pin_ext_cmd ::= ("pin" | "p") " "? coord " "? ":" " "? [^\n]+
```

与半双工框架必须额外花费一轮 `tool_search` 往返才能激活低频工具不同，全双工内核通过 `setActiveVerbs(verbs)` 同时作用于两处：

1. **解码源头剪枝**：立即重算 `line ::=` 产生式并通过网关 `session.update` 推送至上游推理后端，在 Logit 采样阶段将未激活动词的生成概率归零；
2. **解析侧双重门控**：流式解析器同步拦截不在 `activeVerbs` 集合中的动词（含其全部短别名）。

典型工程应用见 `examples/extensions/deferred-verbs-extension.ts`：挂载期默认隐藏学术引用动词 `cite`，当用户浏览至 `arxiv.org` 页面时，`onPercept` 在 `< 0.05 ms` 内自动解掩码 `cite`，**省去整整一轮 LLM 工具搜索往返延迟**。
