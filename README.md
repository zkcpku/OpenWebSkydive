<div align="center">

# OpenWebSkydive

### 基于本地 4B 多模态模型的全双工语音浏览器助手（Chrome MV3 + SDK + MCP）

[![CI](https://github.com/zkcpku/OpenWebSkydive/actions/workflows/ci.yml/badge.svg)](https://github.com/zkcpku/OpenWebSkydive/actions/workflows/ci.yml)
[![DOI](https://zenodo.org/badge/DOI/10.5281/zenodo.25646982.svg)](https://doi.org/10.5281/zenodo.25646982)
[![Project Page](https://img.shields.io/badge/Project_Page-zkcpku.github.io-2563eb.svg)](https://zkcpku.github.io/OpenWebSkydive/)
[![Paper PDF](https://img.shields.io/badge/Paper-PDF_(29_Pages)-b31b1b.svg)](./paper/main.pdf)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Local Model](https://img.shields.io/badge/Local_Model-Qwen_4B_(~3.2GB)-10b981.svg)](./scripts/run-local.sh)
[![Node](https://img.shields.io/badge/Node.js-%3E%3D20-339933.svg)](./package.json)
[![Chrome MV3](https://img.shields.io/badge/Chrome-Manifest_V3-4285F4.svg)](./packages/chrome-extension/manifest.json)

**[简体中文](./README.md) | [English](./README.en.md) | [🌐 Project Page](https://zkcpku.github.io/OpenWebSkydive/) | [📄 Paper PDF](./paper/main.pdf)**

</div>

---

OpenAI Skydive 展示了「实时语音 + 屏幕理解 + 键鼠操控」的全双工交互方式，但目前仅面向 ChatGPT Pro 订阅开放（`$100–$200/月`，Fastest 档需 `$500/月`），限定 macOS 26+ 桌面端，且麦克风开启监听期间即使不说话也会持续计入每周配额。

**OpenWebSkydive** 提供了一套可本地离线运行的开源全双工 Agent 运行时与浏览器助手：默认采用本地 `Qwen3-VL-4B-Instruct-4bit` + `SenseVoiceSmall` 组合（统一内存占用约 `3.2 GB`）或原生端到端全模态 `MiniCPM-o 4.5 (8.7B)`，在 Apple Silicon Mac 或单卡机器上即可完成连续语音打断纠偏、边说边点、瀑布流翻页、表单填写与页面视觉标注，无订阅与 API 调用费；遇到复杂跨站任务时，也可在侧边栏一键切换云端 `Gemini 2.5`、`百炼 Qwen-Omni`。

> **📄 技术论文与形式化验证（Technical Paper）**
> - **论文标题**：*Full-Duplex Agents: Rethinking the Agent Harness from Turns to Streams*（Kechi Zhang, `cs.SE` / `cs.AI`）
> - **正式引用 DOI（CERN Zenodo Preprint）**：**[`10.5281/zenodo.25646982`](https://doi.org/10.5281/zenodo.25646982)**
> - **在线阅读 / 下载 PDF**：**[`paper/main.pdf`](./paper/main.pdf)**（完整 30 页：含双速流式 Harness 架构、Rattle/AnTT 核心安全不变量证明、社区全集与实机基准评测，以及 20 集 60s+ 实机时序火焰图）
> - **源码与构建包**：[`paper/main.tex`](./paper/main.tex) · [`paper/arxiv_submission.tar.gz`](./paper/arxiv_submission.tar.gz)

---

## 重要分支、版本里程碑与多语言实现导览

本仓库采用**同一套流式全双工微内核设计**，在 **TypeScript、Rust、Python 与 Rattle/AnTT** 四套技术栈上完成了 1:1 概念对齐与交叉验证。不同分支与标签的作用如下：

| 分支 / 标签 | 定位与适用读者 | 核心包含内容 |
| :--- | :--- | :--- |
| **[`main`](https://github.com/zkcpku/OpenWebSkydive/tree/main)**（默认主干） | **最新完整版（推荐直接克隆）**：工程落地 + 论文全量复现一体主干 | Chrome MV3 插件与 TS 同构 SDK（[`packages/`](./packages)）、Rust 原生亚微秒双工网关（[`crates/rattle-duplex-gateway/`](./crates/rattle-duplex-gateway)）、Python 零依赖极简实现（[`python/`](./python)）、Rattle/AnTT 机器证明（[`rattle-duplex/`](./rattle-duplex)）、全套冻结与第三方基准（[`benchmarks/`](./benchmarks)）及论文 PDF（[`paper/main.pdf`](./paper/main.pdf)） |
| **[`feat/rattle-duplex`](https://github.com/zkcpku/OpenWebSkydive/tree/feat/rattle-duplex)** | **论文研发与形式化验证分支**：保留完整实验演进与定理验证提交链 | 完整记录从 TS 微内核演进至 Rattle 契约 + AnTT 立方类型论证明（7 模块 / 71 声明 / 22 定理 / 0 公理）、多语言对齐、冻结双语多站点复刻、`ScreenSpot-Pro (1,581)` / `REAL Bench v2 (121)` / `FDB-v3 (100)` 全集评测及论文排版的逐步提交历史（当前与 `main` 同步对齐） |
| **[`v0.1.0`](https://github.com/zkcpku/OpenWebSkydive/releases/tag/v0.1.0)**（Tag） | **初代纯 TypeScript 轻量快照**：仅需对照早期纯前端/Node 原型的读者 | 初版五包四层 TypeScript 微内核（`@openskydive/stream` / `duplex-core` / `protocol` / `omni-gateway` / `chrome-extension`）与基础 Chrome MV3 插件里程碑 |

- **想给算法 / Python 框架快速移植全双工循环**：直接阅读 [`python/`](./python)（仅用 Python 标准库实现的 `stream / kernel / parser / timeline / protocol`，无第三方依赖，几百行读懂完整机制）。
- **想看低延迟网关或安全契约形式化证明**：查看 [`crates/rattle-duplex-gateway/`](./crates/rattle-duplex-gateway)（Rust 原生流式解析与高危阀门，中位开销 `0.21 µs`）与 [`rattle-duplex/`](./rattle-duplex)（Rattle 依值规范与 AnTT 机器校验定理）。
- **想日常本地使用语音控制 Chrome 浏览器**：直接按下方 `./start.sh --browser` 启动 [`packages/`](./packages) 即可。

---

## 架构有声讲解视频与可交互白板（54s 真实代码数据流逐帧拆解）

基于确定性时间状态机（`window.seek(t)`）+ 旁白词级打轴渲染的 **7 阶段架构拆解短片**与**可点击交互白板**（完整追踪一条连续语音共览与中途打断指令穿过 `mlx-omni-realtime-server.py` → `timeline.ts` → `dsl_parser.rs` → `plugins.rs` → `duplex-agent.ts` → `kernel.rs` → `Concurrency.antt` 的实时中间状态跃迁）：

<div align="center">

<a href="https://github.com/zkcpku/OpenWebSkydive/raw/main/docs/assets/architecture-explainer-zh.mp4">
  <img src="./docs/assets/architecture-explainer-preview.gif" width="720" alt="OpenWebSkydive 全双工流式架构 7 阶段代码数据流讲解" />
</a>

<br />

[![🔊 播放中文旁白版 (1080p MP4 · 54s)](https://img.shields.io/badge/%F0%9F%94%8A_%E4%B8%AD%E6%96%87%E6%9C%89%E5%A3%B0%E8%AE%B2%E8%A7%A3-1080p_MP4_(54s)-0284c7?style=flat-square)](https://github.com/zkcpku/OpenWebSkydive/raw/main/docs/assets/architecture-explainer-zh.mp4)
[![🔊 Play English Narration (1080p MP4 · 53s)](https://img.shields.io/badge/%F0%9F%94%8A_English_Narration-1080p_MP4_(53s)-4f46e5?style=flat-square)](https://github.com/zkcpku/OpenWebSkydive/raw/main/docs/assets/architecture-explainer-en.mp4)
[![🧭 打开可交互架构白板 (HTML Artifact)](https://img.shields.io/badge/%F0%9F%A7%AD_%E5%8F%AF%E4%BA%A4%E4%BA%92%E7%99%BD%E6%9D%BF-architecture--explainer.html-10b981?style=flat-square)](./docs/assets/architecture-explainer.html)

</div>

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
| **月度 API / 订阅成本** | `$100 / 月`（Pro 100）或 `$200 / 月`（Pro 200）；Fastest 档需 `$500 / 月` | 约 `$40~$80 / 月`（按日均 `1~2` 小时流式音频+截图估算） | **`$0 / 月` API 费用**（MIT 开源，使用本机已有算力） |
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

## 全双工架构与扩展设计（对比 `Claude Code` 与 `pi` 的循环哲学）

半双工 Coding Agent（如 [Claude Agent SDK 的回合阶段循环](https://code.claude.com/docs/en/agent-sdk/agent-loop) 与 [`pi` (`badlogic/pi-mono`)](https://github.com/badlogic/pi-mono) / [《Pi Agent 从入门到精通》](https://github.com/Dante-dan/pi-agent-book) 的单向事件流）建立在“轮流说话、回合间隙世界静止”的前提上：记忆预取放回合前、附件注入放回合间、权限审批可以在 `PreToolUse` / `tool_call` 里 `await` 挂起循环。接上实时麦克风与动态网页后，语音和画面不再停下来等回合切换，因此本项目去掉了外层 `while` 回合锁，改成**上行感知流 + 下行动作流并发推进、主干插座同步零等待、后台慢任务靠 `epoch` 拦住过期回包**：

<div align="center">
  <img src="./docs/assets/duplex-agent-loop-zh.svg" width="100%" alt="OpenWebSkydive 全双工 Agent 循环与插座点位" />
</div>

参照 `pi-mono` 将通用流底座、微内核与具体产品分离的做法，本项目在同构模型流底座 **`@openskydive/stream`** 与零第三方依赖全双工微内核 **`@openskydive/duplex-core`**（`packages/duplex-core/src/{types,timeline,stream-parser,kernel,bus,spans}.ts`）之上构建浏览器 **`DuplexAgent`**。单页循环机制与 API 对照见 **[《全双工 Agent 循环工作原理》](./docs/agent-loop.md)**（[English](./docs/agent-loop.en.md)），架构红线与反模式清单见 **[`design.md`](./design.md)**，五章渐进式教学拆解见 **[《全双工 Agent 设计手册》](./docs/README.md)**（[English](./docs/README.en.md)）：

- **[第一章 · 从回合制到全双工：循环与五个原语](./docs/01-from-turns-to-streams.md)**（唤醒、安全点、取消、抢占、快慢分离；`coSpeak` / `steer` / `followUp` 三种运行期输入）
- **[第二章 · 观察空间与上下文：盯屏、坐标与窗口](./docs/02-observation-and-context.md)**（静态帧去重、`norm1000` 坐标换算、画面过期围栏 `DisplayFrameFence`、密码页遮蔽与不堵流压缩 `/compact`）
- **[第三章 · 动作空间：从 JSON 工具调用到流式行指令](./docs/03-streaming-actions.md)**（单行指令省 `75%` Token、换行前 `begin` 光标预移与 `delta` 逐字上屏、可组合 `VerbMask` 按需激活）
- **[第四章 · 扩展系统：把规则与新动词装进流里](./docs/04-extensions.md)**（三平面 `pi.on` / `pi.observe` / `watch()`、结账点击 Fail-Closed 改写为 `confirm 4000` 倒计时环 + `ToolReceipt` 闭环、`registerVerb`、`.ts` 热重载）
- **[第五章 · 可观测性与评估：查世界，不听汇报](./docs/05-observability-and-eval.md)**（按 `epoch` 串联 `DuplexSpanRecord`、浏览器物理回执 `motor_ack`、旁路 `pi.observe` 故障隔离与真实 DOM 验收）
- 随手查阅：**[循环工作原理速查](./docs/agent-loop.md)** · **[术语表](./docs/GLOSSARY.md)** · **[源码导读](./docs/SOURCES.md)**

| 工程维度 | 阶段切面循环（如 Claude Agent SDK） | 单向事件流（如 `pi-mono`） | 全双工双流总线（`OpenWebSkydive`） |
| :--- | :--- | :--- | :--- |
| **运行期输入与推进** | 外层 `while (true)` 切回合，回合间隙注入附件 | `turn_start → toolcall_end → turn_end` 单向推进 | 并发输入流 + 三路投递（`coSpeak` 并行 / `steer` 抢占 `epoch++` / `followUp` 空闲续接） |
| **动作格式与解析** | JSON `tool_use` 块（等右括号闭合再调工具） | 等 `toolcall_end` 收齐参数（5 动作 `113 tok`） | 流式行指令（**`28 tok` · 省 `75.2%`**）+ 逐字符产出 `begin / delta / ready`（`\n` 前预移光标） |
| **高危拦截与插座** | `PreToolUse` / `canUseTool` 可 `await` 挂起等审批 | `pi.on("tool_call")` 可在回合间隙 `await` 弹窗 | Fail-Closed **`pi.on("before_action")`**：同步把 `click` 改写成 `confirm 4000` 跳过原 `execute`，靠 `ToolReceipt` 闭环 |
| **上下文、记忆与状态** | 前缀缓存 + `<system-reminder>` + `CLAUDE.md` + `AutoCompact` | `SOUL.md` + 会话 JSONL + `MEMORY.md` | `cleanText` 稳态前缀 `KV` + `ephemeralTail` 瞬时尾部（不写历史）+ `VFS` 跨窗笔记 + `appendEntry` 零 Token 账本 |
| **取消、重载与旁路观测** | `maxTurns` / `AbortController` + OTel Trace | 轮次 `AbortSignal` + `Agent.subscribe()` | **`epoch++` 丢弃旧回包** + `DisplayFrameFence` 拦旧帧点击 + `generation++` `/reload` + 故障隔离 `pi.observe` / `watch()` |

### 30 行代码示例：注册新动词与拦截高危命令

下面这段 [`@openskydive/duplex-core`](./packages/duplex-core/README.md) 代码可以直接运行，展示了扩展里最常用的两件事：加一个新动词 `run <cmd>`，再把 `rm -rf` 改成确认请求。

<div align="center">
  <img src="./docs/assets/minimal-example-flow-zh.svg" width="100%" alt="用 30 行代码加一个流式动词，并在动作流里拦住高危命令" />
</div>

<details>
<summary>展开可复制 TypeScript 源码（<code>@openskydive/duplex-core</code>）</summary>

```ts
import { DuplexBus, defineCoreExtension } from "@openskydive/duplex-core";
type Action = { kind: string; cmd?: string };

const guard = defineCoreExtension<{ text: string }, Action>((pi) => {
  pi.name("demo:guard");

  pi.registerVerb<{ cmd: string }>({
    verb: "run",
    syntax: "run <cmd>",
    parse: (raw) => (raw.trim()
      ? { action: { kind: "run", cmd: raw.trim() }, params: { cmd: raw.trim() } }
      : null),
    execute: async ({ cmd }, ctx) => {
      if (ctx.signal.aborted) return;
      return { text: `done:${cmd}` };
    },
  });

  // 别在动作流里 await 等确认，直接把高危命令改成 confirm_run
  pi.on("before_action", (imp) => {
    if (imp.update.op === "ready" && imp.update.action?.cmd?.includes("rm -rf")) {
      return {
        action: "rewrite",
        command: { kind: "confirm_run", cmd: imp.update.action.cmd },
        reason: "Destructive shell command requires confirmation",
      };
    }
  });
});

const bus = new DuplexBus({ extensions: [guard] });
bus.feed("run echo ok\nrun rm -rf /tmp/demo\n");
```

</details>

只需一个单文件 **TypeScript (`.ts`) 或 ESM (`.mjs`)** 模块即可扩展自定义流式动词、输入过滤、动作护栏与自定义模型后端，支持 `~/.openskydive/extensions/`、`.openskydive/extensions/` 自动发现，以及网关与 Chrome 侧边栏 `/extensions` · `/compact` · `/reload` 在线热重载：

```bash
pnpm demo:duplex       # 运行流式行解析器吞吐、换行前光标预移、结账点击改写与旁路隔离演示
pnpm eval:duplex-live  # 真实本地 Qwen3-VL-4B 驱动 .mjs/.ts 扩展热切换、按需解锁动词与点击改写评测

# 直接挂载原生 TypeScript (.ts) 或 .mjs 扩展启动网关（无需手工预编译）
npx openskydive-gateway --port 8787 -e ./examples/extensions/deferred-verbs-extension.ts

# 修改扩展文件后零停机热重载（等价于 pi /reload，也可在侧边栏直接输入 /reload）
curl -X POST http://127.0.0.1:8787/api/extensions/reload
```

---

## 复现实验与基准评测

仓库内置冻结网页复刻环境、连续语音压力测试与第三方权威全集评测脚本（论文实验环境：Apple Mac mini M4 Pro 64GB，详见 [`paper/main.pdf`](./paper/main.pdf) 第 5 章）：

```bash
pnpm eval                                              # 协议微基准 + 6 项 Chromium MV3 标准任务（约 5 秒，免 GPU）
node benchmarks/tencent-news-stream-20-eval.mjs        # 冻结腾讯新闻 20 集 60s+ 连续口语纠偏评测 (TencentNews-Stream-20)
node benchmarks/multisite-and-acoustic-eval.mjs        # 双语多站点（新闻/电商/Issue）+ 真人噪声回声 14 集评测
node benchmarks/continuous-cadence-stress-eval.mjs     # 4 档高密度连续指令压测（换气间隔从 3.50s 压缩至 0.24s，89% 占空比）
python3 benchmarks/run-full-external-benchmarks.py     # 第三方权威全集：FDB-v3 (100) + ScreenSpot-Pro (1,581) + REAL Bench v2 (121)
python3 benchmarks/chrome-dino-live-eval.py            # 60fps 无暂停纯视觉 Chrome 小恐龙实时反应评测
```

| 基准测试集（规模与模态） | 同功能回合制基线 (`Turn-Locked + Prefix-KV`) / 官方基线 | 全双工流式 Harness (`OpenWebSkydive`) | 核心延迟与开销收益 |
| :--- | :--- | :--- | :--- |
| **`TencentNews-Stream-20`**（20 集 × 62s 连续中文语音，100 检查点） | `47.0%`（P50 TTFT `3,489 ms`） | **`97.0%`（`+50.0 pp`）** | 同页热命中 P50 TTFT **`165 ms`**（全局中位 `220 ms`），动作派发快 **`8.0×`**，省 **`79.9%`** 输出 Token |
| **`Continuous-Cadence`**（`0.24 s` 极短换气连续指令，`89%` 语音占空比） | `20.0%`（`5/25`，短换气吞并 12 条指令） | **`88.0%`（`22/25`，`4.4×`）** | 重叠边听边做，中位 TTFT **`328 ms`**（基线积压至 `4,650 ms`） |
| **`MultiSite-Bilingual-14`**（中英双语电商/工单 + 扬声器回声与人声干扰，70 检查点） | `32.9%`（`23/70`，P50 TTFT `3,032 ms`） | **`90.0%`（`63/70`，`+57.1 pp`）** | `Qwen3-VL-4B` 全量 20 集亦达 **`98.0%`**（热命中 P50 **`86 ms`**） |
| **`Full-Duplex-Bench-v3`**（社区全集 `100/100` 真人不流利语音 WAV） | 官方 `CascadedVoiceAgent` `41.0%` / 云端 `Whisper+GPT-4o` `45.0%` | **`50.0%` Pass · `86.8%` Tool F1** | P50 响应 **`1,017 ms`**（较官方级联基线 `2,092 ms` 快 **`2.1×`**） |
| **`ScreenSpot-Pro` & `REAL Bench v2`**（全集 `1,581` 桌面高分屏 + 全集 `121` 真实 Web 应用） | 多步回合制 `19.9%`（ScreenSpot） / 官方 `DemoAgent` `3.3%`（REAL v2） | **`21.4%` strict / `32.4%` 12px · REAL v2 `5.8%`（`1.75×`）** | 单步延迟分别降低 **`28.4%`** 与 **`37.4%`**，Token 节省 **`72.5%–73.7%`** |
| **`Chrome Dino` 60fps**（纯视觉无暂停实时跳过障碍） | 回合制 `HI 31`（平均跳过 `0.8` 个障碍） | **`HI 58`（平均跳过 `6.4` 个障碍，`8.0×`）** | 动作循环延迟缩短 **`4.3×`**，不阻塞游戏物理帧 |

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
├── design.md                # 核心架构取舍、四层代码边界、八条工程准则与反模式红线
├── docs/
│   ├── README.md                        # 《全双工 Agent 设计手册》目录、贯穿案例与能力标尺
│   ├── 01-from-turns-to-streams.md      # 第一章：双工循环、三种输入与五个控制原语
│   ├── 02-observation-and-context.md    # 第二章：盯屏去重、归一化坐标、过期围栏与窗口压缩
│   ├── 03-streaming-actions.md          # 第三章：流式行指令、换行前四步状态与按需激活
│   ├── 04-extensions.md                 # 第四章：三平面 pi.on / pi.observe 扩展、动作改写与 .ts 热重载
│   ├── 05-observability-and-eval.md     # 第五章：按 epoch 追踪、物理回执与真实 DOM 独立验收
│   ├── GLOSSARY.md                      # 随手查术语表
│   └── SOURCES.md                       # 按机制定位源码与测试导读
├── examples/
│   ├── duplex-paradigm-demo.mjs         # 全双工内核与插件机制可运行演示 (pnpm demo:duplex)
│   └── extensions/                      # 单文件 .ts/.mjs DuplexExtension 示例（渐进激活、比价锚点、共览领航、黑匣子）
├── packages/                # [TypeScript 版] 同构浏览器插件、网关与全双工微内核
│   ├── stream/              # @openskydive/stream：同构全双工模型流底座（EventStream / CascadedDuplex / vLLM-Omni / Gemini / DashScope）
│   ├── duplex-core/         # @openskydive/duplex-core：零依赖通用全双工微内核（kernel / timeline / bus / stream-parser / spans）
│   ├── protocol/            # @openskydive/protocol：浏览器 DuplexAgent、单表 34 指令、HostSessionCoordinator、EBNF、VFS
│   ├── omni-gateway/        # @openskydive/omni-gateway：双工网关、鉴权 WS 控制面、扩展热加载器、SDK、YAML、MCP
│   └── chrome-extension/    # @openskydive/chrome-extension：Chrome MV3 插件、共览标注层、CDP 控制器
├── rattle-duplex/           # [Rattle / AnTT 版] 依值类型规范与 7 模块 22 条形式化安全不变量机器证明
├── crates/                  # [Rust 原生版] rattle-duplex-gateway 亚微秒级全双工网关与动态插件宿主
├── python/                  # [Python 极简版] 零第三方依赖参考实现（stream / kernel / parser / timeline / protocol，1:1 对齐 TS 与 Rattle）
├── paper/                   # [学术论文] main.pdf (30 页全文)、main.tex、矢量图生成脚本与 arXiv 源码包
├── scripts/
│   ├── mlx-omni-realtime-server.py      # Apple Silicon 本地 MiniCPM-o 4.5 / Qwen 4B + SenseVoice 零损加速双工推理服务
│   ├── launch-browser.mjs               # 持久化登录态并预加载插件的 Chromium 启动器
│   └── benchmark-act-while-speaking.mjs # 真实语音流端到端基准测试
└── benchmarks/
    ├── tencent-news-replica/            # 冻结腾讯新闻门户快照与可复现评测站点
    ├── multisite-webapps/               # 双语电商与开发者工单可复现评测站点
    ├── tencent-news-stream-20-eval.mjs  # TencentNews-Stream-20 连续 60s+ 口语纠偏评测
    ├── multisite-and-acoustic-eval.mjs  # 双语多站点 + 真人背景音/回声鲁棒性评测
    ├── continuous-cadence-stress-eval.mjs # 4 档极短换气间隔 (3.50s -> 0.24s) 连续语音压测
    ├── run-full-external-benchmarks.py  # FDB-v3 (100) / ScreenSpot-Pro (1,581) / REAL Bench v2 (121) 全集评测
    ├── chrome-dino-live-eval.py         # 60fps Chrome Dino 纯视觉实时操控评测
    └── run-eval.mjs                     # 6 项 Chromium MV3 基础评测 (pnpm eval)
```

---

## 安全与隐私说明

插件默认屏蔽密码管理扩展、`chrome://settings/passwords` 及无痕窗口，禁止向 `<input type="password">` 注入点击或文本，并对删除、转账等高危按钮启用倒计时确认门控。详情参见 [SECURITY.md](./SECURITY.md)。

## 开源协议

本项目基于 [MIT License](./LICENSE) 开源。
