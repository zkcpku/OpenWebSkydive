# OpenWebSkydive

[![CI](https://github.com/zkcpku/OpenWebSkydive/actions/workflows/ci.yml/badge.svg)](https://github.com/zkcpku/OpenWebSkydive/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node](https://img.shields.io/badge/Node.js-%3E%3D20-339933.svg)](./package.json)
[![Chrome MV3](https://img.shields.io/badge/Chrome-Manifest_V3-4285F4.svg)](./packages/chrome-extension/manifest.json)

**[English](./README.md) | [简体中文](./README.zh-CN.md)**

**OpenWebSkydive** 是一个开源的**全双工实时语音 + 视觉浏览器操控智能体（Full-Duplex Voice & Visual Browser Agent）**，集成了 **Chrome Manifest V3 浏览器插件、兼容 Midscene.js 风格的 `AgentOverChromeBridge` TypeScript SDK、声明式 YAML 工作流 CLI 以及零依赖 `stdio` MCP Server**，原生支持本地与云端开源 **Omni 多模态模型**（`MiniCPM-o 4.5`、`Qwen3-Omni`、`Qwen3-VL + SenseVoiceSmall`、`vLLM-Omni`、`SGLang`、`Ollama`、`Gemini Live`、`DashScope Qwen-Omni-Realtime`）。

不同于传统“等用户把整句话说完 → 截图轮询 → 解码冗长 JSON 工具调用”的回合制浏览器 Agent，**OpenWebSkydive 实现了真正的“边说话边执行”**：在用户仍在说话时即并行预热系统提示词与页面视觉的 Prefix-KV 缓存，按子句呼吸停顿（`~160ms`）实时派发动作，在换行符 `\n` 到达前提前起飞不抢占系统焦点的虚拟光标，并在每个 Token `delta` 到达瞬间流式注入 `LiveTyping` 字符。

---

## 四位一体使用形态（对标并扩展 Midscene 生态）

1. **Chrome MV3 侧边栏插件（`packages/chrome-extension/dist`）**：内置一键模型预设（本地 Apple Silicon MLX `Qwen3-VL` / `MiniCPM-o 4.5`、`vLLM-Omni`、`Gemini Live`、`DashScope`、免算力 `Demo` 模式），支持 Shadow DOM 独立虚拟光标、12 阶段 `AVASTiming` 时延遥测与单文件 HTML 回放导出。
2. **TypeScript / Node.js `AgentOverChromeBridge` SDK**：直接复用你已登录的真实 Chrome（完整保留 Cookie、SSO 登录态、插件与 2FA），提供 `aiTap`、`aiInput`、`aiSelect`、`aiScroll`、`aiWaitFor`、`aiAssert`、`aiQuery` 与 `execDsl`。
3. **声明式 YAML 工作流 CLI**：通过 `openskydive-gateway run workflow.yaml` 零代码编排自动化流程（支持 `$ENV_VAR` 环境变量注入与 `<3ms` AXTree 快速定位）。
4. **Model Context Protocol (MCP) Server**：通过零依赖 `stdio` 向 Cursor、Claude Desktop 等客户端暴露 8 个实时浏览器操控工具（`openskydive_inspect`、`openskydive_tap`、`openskydive_input`、`openskydive_select`、`openskydive_scroll`、`openskydive_assert`、`openskydive_dsl`、`openskydive_preempt`）。

---

## 核心时延优化架构

| 阶段 | 传统回合制 Agent 瓶颈 | OpenWebSkydive 优化方案 |
| :--- | :--- | :--- |
| **1. 语音期投机预热** | 等整句说完（800–1,500 ms VAD）才开始做视觉与 Prompt Prefill | **说话期间并行预热 `Prefix-KV + VisionFeatureCache`**（`Qwen3-VL-4B` 子句 TTFT **`158–398 ms`**；`MiniCPM-o 4.5` 子句 TTFT **`341–756 ms`**） |
| **2. 音频分片流** | 40–100 ms 粗粒度分片 + 客户端静音阻塞 | `10.0 ms` 零拷贝 `AudioWorklet` PCM16 流 + 子句级呼吸切分（`~160 ms` 停顿即触发上一子句动作） |
| **3. 连续视觉流** | 逐步截图轮询 + 静态画面重复进入 ViT 编码 | `Page.startScreencast` 合成器直推 + O(1) 跨步 FNV-1a 帧去重 + `Turbo (960px)` 视觉缩放 + Retina DPR 坐标自适应 |
| **4. 极简流式 DSL** | 30–50 Token 的 JSON 工具调用 + 强制 `<think>` 思考链 | **4–6 Token 行级 34 指令 DSL**（如 `move 512,384`、`select 420,310 : 云计算`）+ `Zero-Think` + 可选 XGrammar EBNF 强约束 |
| **5. 流水线重叠** | 必须等整行输出结束才开始移动鼠标或打字 | `\n` 到达前 `begin` 阶段提前起飞虚拟光标 + `delta` 阶段微批流式 `LiveTyping`（`<0.25 ms/字符`） |
| **6. DOM 与组件快路径** | 多次 CDP 往返命中测试 + 复杂下拉框点击慢 | `<3 ms` 穿透 Shadow DOM / 同源 iframe 的无障碍树遍历 + 原生 `<select>` 与 Radix/shadcn/AntD `[role="combobox"]` 浮层快路径 + 屏外元素自动滚动居中（实测 **`2,784–4,530 次点击/分钟`**） |
| **7. 因果栅栏与安全刹车** | 页面跳转后误点旧坐标；危险按钮直接触发 | `DisplayFrameFence` 自动丢弃过期帧指令 + `sleepCredit` 自动扣减网络/推理 RTT + `.btn-danger` 倒计时确认环 + 语音说 `"不对"` / 双击 `Esc` **`0ms` 紧急打断（`NACK`）** |

---

## 真实模型 + 真实 1.0× 语音 + 真实 Chromium 端到端实测（`pnpm bench:co-speech`）

在 Apple Silicon Metal GPU 上使用 **1.0× 真实语速 16 kHz 语音流**（全长 `8,450 ms`，含 3 个子句：子句 1 结束于 `2,800 ms`，子句 2 结束于 `6,190 ms`，整句结束于 `8,450 ms`）驱动真实 Chromium 中的 MV3 插件完成报销单填写与提交：

| 关键指标 | 传统整句结束基线（`turn-eos`） | `Qwen3-VL-4B` + `SenseVoiceSmall`（投机 KV） | `MiniCPM-o 4.5`（`8.7B` 原生端到端音频+视觉） |
| :--- | :--- | :--- | :--- |
| **单子句 GPU 首包时延（TTFT）** | `339.0 – 864.3 ms`（整句结束后） | **`158.1 – 398.3 ms`**（说话期间已完成 KV 预热） | **`341.0 – 756.7 ms`**（说话期间已完成音频前缀 KV 预热） |
| **首个字符落入输入框（`#expenseTitle`）** | `9,854 – 10,368 ms`（说完后 `+1.4s..+1.9s`） | **`3,749 ms`（整句说完前 `-4,701 ms` 已开始打字！）** | **`4,120 ms`（整句说完前 `-4,330 ms` 已开始打字！）** |
| **子句 1（`"算力租赁"`）填写完成** | `9,881 – 10,403 ms` | **`3,833 ms`（第 2 子句说完前 `-2,357 ms` 已填完！）** | **`4,193 ms`（第 2 子句说完前 `-1,997 ms` 已填完！）** |
| **子句 2（`"2560"`）填写完成** | `10,162 – 10,850 ms` | **`7,115 ms`（整句说完前 `-1,335 ms` 已填完！）** | **`7,758 ms`（整句说完前 `-692 ms` 已填完！）** |
| **跨模态同音词纠偏（`"算力租赁"`）** | — | **`100%`**（零依赖声调拼音 + 页面 UI 词表偏置） | **`100%`**（原生端到端原始音频 + 屏幕视觉联合理解） |
| **整句说完后到表单提交完毕等待时间** | `1,946 – 3,016 ms` | **`573 ms`（亚秒级 `0.57s`！）** | **`880 ms`（`8.7B` 原生 Omni 亚秒级 `0.88s`！）** |
| **危险按钮拦截与语音打断** | — | **`confirm 5000` + `.btn-danger` 门控 → 说 `"不对"` → `0ms` 撤销** | **`confirm 5000` + `.btn-danger` 门控 → 说 `"不对"` → `0ms` 撤销** |

---

## 快速上手

### 1. 安装、构建、测试与性能评测（Evaluation Bench）

```bash
git clone https://github.com/zkcpku/OpenWebSkydive.git
cd OpenWebSkydive
pnpm install
pnpm build
pnpm test
pnpm eval          # 一键运行协议微基准 + 6 项真实 Chromium MV3 WebBench 任务（约 5 秒，无需 GPU）
```

如需接入真实本地或远端多模态模型运行端到端视觉评测（`--duplex-ws` 或 `--openai-endpoint`），请参阅 [benchmarks/README.md](./benchmarks/README.md)。

### 2. 加载 Chrome 插件

1. 在 Chrome / Chromium / Edge / Arc 地址栏打开 `chrome://extensions`。
2. 开启右上角 **开发者模式（Developer mode）**。
3. 点击 **加载已解压的扩展程序（Load unpacked）**，选择目录：`packages/chrome-extension/dist`。
4. 打开 `examples/playground.html`，点击浏览器工具栏中的 **OpenWebSkydive** 图标打开侧边栏，在顶部预设中选择任一模式（免 GPU 的 `⚡ Zero-Server Demo` 或本地/云端 Omni 模型），点击 **Connect** 即可体验。

### 3. 启动本地开源 Omni 模型（macOS Apple Silicon 或 Linux `vllm-omni`）

```bash
# macOS Apple Silicon 一键安装 MLX 环境（首次运行）
pnpm setup:mlx-omni

# 方案 1：极速投机 KV 模式（SenseVoiceSmall + Qwen3-VL-4B-Instruct-4bit，说完后仅需 ~0.57s 完成提交）
pnpm dev:mlx-omni

# 方案 2：原生端到端 8.7B 语音+视觉 Omni 模式（MiniCPM-o 4.5，说完后仅需 ~0.88s 完成提交）
pnpm dev:mlx-omni -- --model mlx-community/MiniCPM-o-4_5-4bit --audio-mode native-omni
```

Linux / CUDA GPU 用户可直接使用 `vllm-omni` 启动原生双工服务：

```bash
vllm serve openbmb/MiniCPM-o-4_5 --omni --port 8099
```

---

## 安全与隐私保护

OpenWebSkydive 默认内置多层安全防护：自动屏蔽密码管理器（`1Password`、`Bitwarden`、`LastPass` 等）、`chrome://settings/passwords` 与无痕窗口，禁止向 `<input type="password">` 注入点击或文本，并对删除/支付等高危按钮强制启用 `ClickPausePill` 人工确认门控。详情请参阅 [SECURITY.md](./SECURITY.md)。

## 开源协议

本项目基于 [MIT License](./LICENSE) 开源。
