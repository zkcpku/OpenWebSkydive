<div align="center">

# OpenWebSkydive

### 基于本地 4B 多模态模型的全双工语音浏览器助手（Chrome MV3 + SDK + MCP）

[![CI](https://github.com/zkcpku/OpenWebSkydive/actions/workflows/ci.yml/badge.svg)](https://github.com/zkcpku/OpenWebSkydive/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Local Model](https://img.shields.io/badge/Local_Model-Qwen_4B_(~3.2GB)-10b981.svg)](#一键本地启动)
[![Node](https://img.shields.io/badge/Node.js-%3E%3D20-339933.svg)](./package.json)
[![Chrome MV3](https://img.shields.io/badge/Chrome-Manifest_V3-4285F4.svg)](./packages/chrome-extension/manifest.json)

**[简体中文](./README.md) | [English](./README.en.md)**

</div>

---

OpenAI Skydive 展示了「实时语音 + 屏幕理解 + 键鼠操控」的全双工交互方式，但目前仅面向 ChatGPT Pro 订阅开放（`$100–$200/月`，Fastest 档需 `$500/月`），限定 macOS 26+ 桌面端，且麦克风开启监听期间即使不说话也会持续计入每周配额。

**OpenWebSkydive** 提供了一套可本地离线运行的开源实现：默认采用本地 `Qwen3-VL-4B-Instruct-4bit` + `SenseVoiceSmall` 组合（统一内存占用约 `3.2 GB`），在 8GB / 16GB Apple Silicon Mac 或单卡机器上即可完成日常网页浏览、瀑布流翻页、常规表单填写与页面视觉标注，无订阅与 API 调用费。遇到超出 `4B` 小模型能力的复杂跨站任务时，可在侧边栏按需切换至本地 `MiniCPM-o 4.5 (8.7B)` 或云端 `Gemini 2.5`、`百炼 Qwen-Omni`。

---

## 实机演示：本地 4B 模型语音刷小红书

<div align="center">

<a href="https://github.com/zkcpku/OpenWebSkydive/raw/main/docs/assets/real-shoot-38s.mp4">
  <img src="./docs/assets/real-shoot-demo.gif" width="340" alt="OpenWebSkydive 本地 Qwen 4B 语音浏览小红书实拍演示" />
</a>

<br />

[![🔊 播放 / 下载 38 秒有声实拍原片 (MP4 · 720p)](https://img.shields.io/badge/%F0%9F%94%8A_%E6%92%AD%E6%94%BE_38_%E7%A7%92%E6%9C%89%E5%A3%B0%E5%AE%9E%E6%8B%8D%E5%8E%9F%E7%89%87-MP4_(8.8_MB)-238636?style=flat-square)](https://github.com/zkcpku/OpenWebSkydive/raw/main/docs/assets/real-shoot-38s.mp4)

<sub>相机对屏实拍：右侧侧边栏运行本地 Apple Silicon <code>Qwen3-VL-4B</code> + <code>SenseVoiceSmall</code>，通过语音完成小红书列表滚动、候选框选与帖子打开。</sub>

</div>

---

## 一键本地启动

仓库内置了 `start.sh` 启动脚本，自动完成前端依赖安装、Chrome 插件构建、Python 虚拟环境初始化（支持 `uv` 或标准 `venv`）、国内网络自动切换 `hf-mirror.com` 镜像下载模型权重（约 `2.8 GB`），以及本地 `:8099` 全双工服务启动。

### 方式一：全自动启动（自动拉起预装好插件的浏览器）

适合首次体验，无需手动去 `chrome://extensions` 挂载插件，浏览器登录态会持久化保存在本地 `.chrome-user-data` 目录：

```bash
git clone https://github.com/zkcpku/OpenWebSkydive.git
cd OpenWebSkydive
./start.sh --browser
# 也可指定初始打开的网页，例如：./start.sh --url https://www.xiaohongshu.com
```

### 方式二：仅启动本地模型服务 + 挂载到你日常使用的 Chrome

如果你希望直接复用主力 Chrome 中已有的小红书、GitHub 或内网系统登录态：

```bash
./start.sh   # 或运行 pnpm start
```

然后在主力 Chrome / Edge / Arc 中挂载一次插件：
1. 打开 `chrome://extensions`，开启右上角 **开发者模式（Developer mode）**。
2. 点击 **加载已解压的扩展程序（Load unpacked）**，选择仓库下的 `packages/chrome-extension/dist`。
3. 点击浏览器工具栏上的 **OpenWebSkydive** 图标打开侧边栏（插件会自动识别 `:8099` 本地服务），点击 **Connect** 即可开始语音交互；若暂不跑本地模型，也可直接选 `⚡ Zero-Server Demo` 体验交互流程。

<details>
<summary><b>可选：切换 8.7B 原生音频模型或 Linux / NVIDIA GPU 部署</b></summary>

```bash
# macOS Apple Silicon (建议 16GB+ 内存)：切换原生端到端音频+视觉模型 MiniCPM-o 4.5
./start.sh --model mlx-community/MiniCPM-o-4_5-4bit --audio-mode native-omni

# Linux / Windows (NVIDIA GPU)：使用 vllm 启动同协议服务
vllm serve Qwen/Qwen3-VL-4B-Instruct --port 8099
# 或原生双工：vllm serve openbmb/MiniCPM-o-4_5 --omni --port 8099
```

</details>

---

## 成本与资源占用对比

<div align="center">
  <img src="./docs/assets/cost-comparison-zh.svg" width="100%" alt="不同方案月度成本与本地资源占用对比" />
</div>

| 维度 | OpenAI Skydive | 自建云端 Realtime API | OpenWebSkydive（本地默认配置） |
| :--- | :--- | :--- | :--- |
| **月度 API / 订阅成本** | `$100 / 月`（Pro 100）或 `$200 / 月`（Pro 200）；Fastest 档需 `$500 / 月` | 约 `$40–$80 / 月`（按日均 1–2 小时流式音频+截图估算） | **`$0 / 月` API 费用**（MIT 开源，使用本机已有算力） |
| **后台监听消耗机制** | 麦克风开启监听期间不说话也会计入周配额；超额按 `50–500 credits/分钟` 计费 | 持续上传音频分片与页面帧，按 Token 计费 | 仅在检测到有效语音子句时触发本地 GPU 推理，静音期无负载 |
| **本机资源占用** | 桌面客户端轻量（云端推理） | 浏览器插件轻量（云端推理） | 4-bit 量化权重 + 视觉缓存共占约 **`3.2 GB` 统一内存** |
| **系统与隐私边界** | 仅支持 macOS 26+；语音与屏幕上传云端 | 跨平台；语音与网页画面上传第三方接口 | 支持 macOS / Windows / Linux Chrome 内核；网页与 Cookie 留在本地 |
| **适用场景与上限** | 云端大模型通用推理能力强 | 取决于所选云端模型 | 适合高频浏览、翻页、常规填表与标注；复杂跨站规划建议在侧边栏切云端 API |

---

## 技术方案：如何让 4B 端侧模型兼顾延迟与准确率

端侧 `4B` 模型的视觉编码与长指令遵从能力有限，直接套用面向云端大模型的「整句录音 → 全屏截图 → JSON Tool Call」管线会出现明显延迟和坐标漂移。本项目从协议和前后端协同做了五项针对性设计：

<div align="center">
  <img src="./docs/assets/co-speech-timeline-zh.svg" width="100%" alt="子句级边说边执行与传统整句触发时序对比" />
</div>

1. **语音期投机预热（Co-Speech KV Pre-Warming）**：检测到用户开口（`speech_started`）时，后台提前将当前网页画面（`1120p` Lanczos 缩放）与系统提示词编码进 GPU `Prefix-KV` 缓存。子句停顿（约 `160–200 ms`）到达时无需重算视觉特征，实测单子句热态首包（TTFT）为 **`158–398 ms`**。
2. **行级 34 指令流式 DSL**：用 `4–6` 个 Token 的单行指令（如 `click 428,312`、`scroll down 520`、`box 210,180,640,420 #38bdf8`）替代冗长的 JSON 工具调用，输出体积减少约 `67%`。在换行符 `\n` 到达前即可提前移动虚拟光标，并按字符流式输入文本。
3. **高密度页面分层锚点（Stratified UI Grounding）**：针对小红书、虎扑等包含大量顶部导航链接的中文门户，自动限制导航栏采样配额，优先提取正文区可见文本几何中心与归一化包围盒（`rect=x1,y1,x2,y2`），并剔除屏外节点，降低小模型定位难度。
4. **同音词跨模态对齐与组件快路径**：结合当前页面可见词表对本地 `SenseVoiceSmall` 输出做零依赖声调拼音纠偏；下拉选择同时兼容原生 `<select>` 与 Radix / AntD / shadcn `[role="combobox"]` 组件，并支持 `<a target="_blank">` 新标签页自动跟随与 `back` 关闭返回。
5. **共览视觉标注与高危操作确认**：支持 Shadow DOM 框选（`box` / `platter`）、荧光笔高亮（`bg`）、画圈与文字标签（`circle` / `label`）；遇到删除、支付等 `.btn-danger` 按钮时强制弹出倒计时确认环（`confirm`），说出“不对 / 停一下”或双击 `Esc` 可立即中止动作。

---

## 全双工 Agent 工程范式（受 `pi` 启发的第一性原理设计）

[`pi` Agent (`badlogic/pi-mono`)](https://github.com/badlogic/pi-mono) 从半双工 ReAct 循环的第一性原理出发，证明了极简原语与单文件 `ExtensionAPI` 的生命力。但进入全双工多模态模型后，工程前提发生了变化：模型内部已原生具备持续视听与主动静默（`idle`）能力，外层框架不再需要管理 `Input ⇄ Output` 回合切换；真正的关键变成**用极短的前缀 DSL 释放解码速度、用 `O(1)` 增量解析器消除闭合等待、以及避免任何异步 Hook 阻塞实时双工流**。

<div align="center">
  <img src="./docs/assets/duplex-paradigm-zh.svg" width="100%" alt="半双工 ReAct 循环与全双工神经总线工程范式对比" />
</div>

围绕这一思想，本项目参照 `pi-mono`（`pi-agent-core` 与 `pi-coding-agent` 解耦）的分层结构，将浏览器运行时 **`DuplexAgent`** 直接构筑于零依赖领域无关双工微内核 **`@openskydive/duplex-core`**（`DuplexKernelEngine` + `DuplexBus` + `PrefixVerbStreamParser` + `defineCoreExtension`）之上。完整设计理念、流程图与数学形式化证明见文档系列：

- **[总纲：全双工神经总线设计哲学](./docs/DUPLEX_AGENT_PARADIGM.md)**（[English](./docs/DUPLEX_AGENT_PARADIGM.en.md)）
- **[卷 01：形式化数学基础与不变量证明](./docs/01-FORMAL-FOUNDATIONS.md)**（流转导自动机坍缩、`TTFMA` 时延下界、换行前 Fitts 重叠定理、双维栅栏格 $(\varepsilon, g)$）
- **[卷 02：谐波前缀流式 DSL 与零正则 O(1) 解析器](./docs/02-STREAMING-DSL-AND-PARSER.md)**（无空格谐波动词、分块同态不变性、动态 EBNF 掩码）
- **[卷 03：全双工 Extension 宿主架构与时延契约](./docs/03-EXTENSION-ARCHITECTURE.md)**（对标 `pi` 原语映射、`.ts`/`.mjs` AST 虚拟模块、动作嬗变）
- **[卷 04：因果纪元可观测性与跨领域全栈验证](./docs/04-OBSERVABILITY-AND-VERIFICATION.md)**（`DuplexSpanRecord`、机械臂/语音编程同构复用、四层验证金字塔）

| 工程维度 | 半双工 ReAct 范式（如 `pi` Agent） | 全双工神经总线范式（`OpenWebSkydive DuplexAgent`） |
| :--- | :--- | :--- |
| **控制流模型** | 外层 `while (hasToolCalls)` 显式切回合（运行期调 `prompt` 需进回合队列） | 并发感知-运动双流 $S_{\text{in}}(t) \parallel S_{\text{out}}(t)$ + **三态意图投递（`coSpeak` 边说边做并发 / `steer` `0 ms` 纠偏抢占 / `followUp` 稳态续接）** |
| **动作表达与解析** | JSON `Tool Call`（`Qwen3` 5 动作实测 `113 BPE tok`，需等 `}` 闭合） | 前缀动词与无空格谐波短动词（`m`/`c`/`tap`/`dc`/`t`/`s`/`.`，实测 **`28 BPE tok` · `-75.2%` · `4.0x` 解码提速**，首汉字上屏仅 `4 tok`）+ `O(1)` 34 动词全热路径零正则解析器（谐波短动词 **`0.22 µs/行` · `460万+ 行/秒`**，`\n` 前即触发光标预飞） |
| **扩展与拦截机制** | `await on("tool_call")`（可挂起循环等待确认） | **时间分层非阻塞原语**：`onPercept` 传入滤镜（支持 `ctx.deliveryMode` / `ctx.isQuiescent` 流相位感知与 `0 ms` 感知域渐进激活）、`onModelPayload` 零 `await` 出站包瞬态投影（对标 `pi` `context` / `before_provider_payload`，不污染持久日志）、`onImpulse` 零 `await` 同步阀门（动作嬗变自动阻断原高危动词副作用 + 单指令 Fail-Closed 异常隔离）、`onVerbResult` 闭环反馈重写 + `ctx.emitProgress`、`tap('*' \| 'motor_ack')` + `core:causal-spans`（采集 `preNewlineHeadStartMs` 换行前预飞提前量与 `motor_ack` 本体感觉回执）、`registerVerb` / `ctx.registerVerb` 双向流式新动词（主名/短别名首挂载冲突保护 + `ctx.signal` `0 ms` 中止 + `executionMode`）、`registerCommand`（含 `/co`、`/followup`、`/guide`）+ `registerFlag`/`getFlag`、`appendEntry`/`getEntries`/`initialEntriesJsonl` 精确按扩展归属的零 Token 事件溯源恢复、模式自适应 `ctx.hasUI`/`ctx.ui`、`setActiveVerbs` 全后端动态 EBNF 掩码、`onCompact`（`/compact`）、`onDispose` 与 `registerProvider` |
| **状态与热重载围栏** | 离散回合号 `turn_id` + `AbortController` | **双维单调围栏（`epoch` 因果纪元 × `generation` 挂载代数）** + `DisplayFrameFence` + `0 ms` 可中断物理执行队列，确定性 `SDK > CLI -e > 项目 > 全局` 挂载序与自动发现故障隔离（`loadErrors`） |

只需一个单文件 **TypeScript (`.ts`) 或 ESM (`.mjs`)** 模块即可扩展自定义流式 DSL 动词、感知滤镜、零等待运动阀门与自定义双工模型后端，支持全局 `~/.openskydive/extensions/`、项目 `.openskydive/extensions/` 自动发现，以及网关与 Chrome 侧边栏 `/extensions` · `/compact` · `/reload` 在线热重载（零临时文件，保留会话 VFS 记忆与因果纪元）：

```bash
pnpm demo:duplex       # 运行 O(1) 解析器吞吐、换行前光标预飞、零等待阀门嬗变与探针隔离演示
pnpm eval:duplex-live  # 真实本地 Qwen3-VL-4B 驱动 .mjs/.ts 插件热切换、感知解掩码与动作嬗变评测

# 直接挂载原生 TypeScript (.ts) 或 .mjs 扩展启动网关（无需手工预编译）
npx openskydive-gateway --port 8787 -e ./examples/extensions/deferred-verbs-extension.ts

# 修改扩展文件后零停机热重载（等价于 pi /reload，也可在侧边栏直接输入 /reload）
curl -X POST http://127.0.0.1:8787/api/extensions/reload
```

---

## 复现实验与基准评测

仓库内置自动化评测脚本，可在本地直接复现各项时延与准确率数据：

```bash
pnpm eval            # 协议微基准 + 6 项 Chromium MV3 标准任务（约 5 秒，免 GPU）
pnpm eval:hupu       # 12 项中文门户（虎扑）滚动、轮播拖拽、搜索、多标签页与视觉标注评测
pnpm bench:co-speech # 8.45 秒真实语音流驱动本地模型「边说边填表」端到端计时
```

| 评测项 | 整句触发基线 (`Turn-EOS`) | 本地 `Qwen3-VL-4B` + `SenseVoiceSmall` | 本地 `MiniCPM-o 4.5` (`8.7B`) |
| :--- | :--- | :--- | :--- |
| **单子句 GPU 首包 (TTFT)** | `339.0 – 864.3 ms`（整句结束后） | **`158.1 – 398.3 ms`**（说话期间已预热 KV） | `341.0 – 756.7 ms` |
| **首字符写入输入框时刻** | `9,854 ms`（语音结束后 `+1.4s`） | **`3,749 ms`（整句说完前 `-4.7s` 已开始输入）** | `4,120 ms`（提前 `-4.3s`） |
| **语音结束至表单提交完成等待** | `1,946 – 3,016 ms` | **`573 ms`（`0.57 秒`）** | `880 ms`（`0.88 秒`） |
| **MV3 标准评测 (`pnpm eval`)** | — | **`6 / 6 (100%)`** | **`6 / 6 (100%)`** |
| **门户探索与标注评测 (`pnpm eval:hupu`)** | — | **`12 / 12 (100%)`** | **`12 / 12 (100%)`** |

---

## SDK、YAML 工作流与 MCP 接入

除浏览器侧边栏外，网关包 `@openskydive/omni-gateway` 还提供三种编程接入方式，可直接驱动已登录的真实 Chrome：

1. **TypeScript SDK（兼容 Midscene 风格 API）**：

```ts
import { AgentOverChromeBridge } from "@openskydive/omni-gateway";

const agent = new AgentOverChromeBridge({ port: 8787 });
await agent.connectCurrentTab();
await agent.aiInput("算力租赁 Q4 集群", "报销项目名称", { clearFirst: true });
await agent.aiInput("2560", "报销金额", { clearFirst: true });
await agent.aiSelect("云计算与AI算力", "费用类别");
await agent.aiTap("提交报销单");
await agent.aiWaitFor("已提交");
await agent.destroy();
```

2. **声明式 YAML 工作流 CLI**：运行 `pnpm demo:yaml` 执行 `examples/expense-workflow.yaml`。
3. **MCP Server（接入 Cursor / Claude Desktop）**：

```json
{
  "mcpServers": {
    "openwebskydive": {
      "command": "node",
      "args": ["/ABS/PATH/TO/OpenWebSkydive/packages/omni-gateway/dist/src/cli.js", "mcp", "--port", "8787"]
    }
  }
}
```

---

## 目录结构

```text
OpenWebSkydive/
├── start.sh                 # 一键环境初始化、镜像探测、本地模型启动与浏览器挂载脚本
├── docs/
│   ├── DUPLEX_AGENT_PARADIGM.md         # 全双工 Agent 第一性原理总纲（含中英文版）
│   ├── 01-FORMAL-FOUNDATIONS.md         # 形式化自动机、TTFMA 下界与双维栅栏格数学证明
│   ├── 02-STREAMING-DSL-AND-PARSER.md   # 谐波前缀流式 DSL 与零正则 O(1) 解析器规范
│   ├── 03-EXTENSION-ARCHITECTURE.md     # 全双工 Extension 宿主架构与钩子时延契约
│   └── 04-OBSERVABILITY-AND-VERIFICATION.md # 因果纪元 Span 可观测性与跨领域验证体系
├── examples/
│   ├── duplex-paradigm-demo.mjs         # 全双工内核与插件机制可运行演示 (pnpm demo:duplex)
│   └── extensions/                      # 单文件 .ts/.mjs DuplexExtension 示例（渐进激活、比价锚点、共览领航、黑匣子）
├── packages/
│   ├── duplex-core/         # @openskydive/duplex-core：零依赖领域无关全双工微内核（DuplexBus + O(1) 前缀解析器）
│   ├── protocol/            # @openskydive/protocol：浏览器 DuplexAgent、谐波流式 DSL、提示词、EBNF、VFS
│   ├── omni-gateway/        # @openskydive/omni-gateway：双工网关、扩展热加载器、SDK、YAML、MCP
│   └── chrome-extension/    # @openskydive/chrome-extension：Chrome MV3 插件、共览标注层、CDP 控制器
├── scripts/
│   ├── mlx-omni-realtime-server.py      # Apple Silicon 本地 Qwen 4B + SenseVoice 双工推理服务
│   ├── launch-browser.mjs               # 持久化登录态并预加载插件的 Chromium 启动器
│   └── benchmark-act-while-speaking.mjs # 真实语音流端到端基准测试
└── benchmarks/
    ├── run-eval.mjs                     # 6 项 Chromium MV3 基础评测 (pnpm eval)
    ├── duplex-extension-live-eval.mjs   # 本地 4B 零样本驱动自定义 pin 动词与阀门嬗变评测 (pnpm eval:duplex-live)
    └── hupu-explore-eval.mjs            # 12 项门户浏览与视觉标注评测 (pnpm eval:hupu)
```

---

## 安全与隐私说明

插件默认屏蔽密码管理扩展、`chrome://settings/passwords` 及无痕窗口，禁止向 `<input type="password">` 注入点击或文本，并对删除、转账等高危按钮启用倒计时确认门控。详情参见 [SECURITY.md](./SECURITY.md)。

## 开源协议

本项目基于 [MIT License](./LICENSE) 开源。
