<div align="center">

# OpenWebSkydive

### 用本地 4B Qwen 模型，`¥0` 复刻 `$500/月` 的 OpenAI Skydive 全双工语音操控浏览器

[![CI](https://github.com/zkcpku/OpenWebSkydive/actions/workflows/ci.yml/badge.svg)](https://github.com/zkcpku/OpenWebSkydive/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Local Model](https://img.shields.io/badge/%E6%9C%AC%E5%9C%B0%E6%A8%A1%E5%9E%8B-Qwen_4B_(~3.2GB_%E5%86%85%E5%AD%98)-10b981.svg)](#3-分钟本地零成本启动)
[![Annual Cost](https://img.shields.io/badge/%E4%BD%BF%E7%94%A8%E6%88%90%E6%9C%AC-%C2%A50_%2F_%E5%B9%B4_(0_API_%E8%B4%A6%E5%8D%95)-059669.svg)](#成本对比本地-qwen-4b-vs-openai-skydive)
[![Chrome MV3](https://img.shields.io/badge/Chrome-Manifest_V3-4285F4.svg)](./packages/chrome-extension/manifest.json)

**[简体中文](./README.md) | [English](./README.en.md)**

</div>

---

OpenAI 发布的 **Skydive** 展示了下一代交互形态：边说话、边看屏幕、边替你操控电脑与网页。但它的价格与使用门槛极高——**ChatGPT Plus (`$20/月`) 根本不开放**，最低需订阅 **Pro 100 (`$100/月`)** 或 **Pro 200 (`$200/月`)**，想要 **Fastest 极速档更被锁死在 `$500/月`（约 `¥43,200/年`）的 Pro 500**；更致命的是，只要开启麦克风挂在后台看帖，**不说话也在按秒扣减每周额度**，超额后最高每分钟燃烧 `500 credits`，且仅限 macOS 26+。

**OpenWebSkydive** 把这套体验彻底开源并搬回了你的本地电脑：默认驱动**本地 4B 级 Qwen 全双工语音视觉管线**（`Qwen3-VL-4B-Instruct-4bit` + `SenseVoiceSmall`，兼容 `Qwen-Omni` / `MiniCPM-o 4.5`），**统一内存仅占约 `3.2 GB`**。一台普通的 8GB / 16GB MacBook Air 即可完全离线满速运行，**`0` 订阅费、`0` Token 账单、挂机一整天不花一分钱**，登录态与屏幕画面 `100%` 留在本地。

---

## 真机实拍：本地 4B 开源模型纯语音刷小红书

<div align="center">

<a href="https://github.com/zkcpku/OpenWebSkydive/raw/main/docs/assets/real-shoot-38s.mp4">
  <img src="./docs/assets/real-shoot-demo.gif" width="350" alt="OpenWebSkydive 本地 Qwen 4B 纯语音刷小红书 38 秒真机实拍" />
</a>

<br />

[![🔊 点击观看 / 下载 38 秒高清有声实拍原片 (MP4 · 720p 30fps)](https://img.shields.io/badge/%F0%9F%94%8A_%E7%82%B9%E5%87%BB%E6%92%AD%E6%94%BE_38_%E7%A7%92%E6%9C%89%E5%A3%B0%E5%AE%9E%E6%8B%8D%E5%8E%9F%E7%89%87-MP4_(8.8_MB)-10b981?style=for-the-badge)](https://github.com/zkcpku/OpenWebSkydive/raw/main/docs/assets/real-shoot-38s.mp4)

<sub>相机对屏一镜到底实拍：右侧侧边栏运行本地 Apple Silicon <code>Qwen 4B</code> 模型，全程免动手纯语音在小红书瀑布流中翻页、视觉框选定位帖子、点进详情与返回。</sub>

</div>

---

## 成本对比：本地 Qwen 4B vs. OpenAI Skydive

<div align="center">
  <img src="./docs/assets/cost-comparison-zh.svg" width="100%" alt="OpenWebSkydive 本地 Qwen 4B 与 OpenAI Skydive 年度成本与挂机消耗对比图" />
</div>

> 定价依据：OpenAI 官方帮助中心《Using Skydive in ChatGPT》与 API 定价页。OpenAI 官方文档明确说明：*“Listening in the background counts even when you’re not speaking”*（后台静默听音期间即使不说话也会持续计入用量）。

| 对比维度 | OpenAI Skydive (官方闭源) | 自建云端 Realtime API | **OpenWebSkydive (本项目 · 本地 4B)** |
| :--- | :--- | :--- | :--- |
| **月度 / 年度订阅门槛** | `$100 – $500 / 月`（`¥8,640 – ¥43,200 / 年`） | 按量计费（日均 2h 约 `¥6,300+ / 年`） | **`¥0 / 年`（MIT 完全开源免费）** |
| **极速响应档位 (`Fastest`)** | **仅限 `$500/月` Pro 500 独占**，低档位加钱也无法开启 | 视跨国网络 RTT 波动（常 `> 800 ms`） | **本地 Metal / CUDA 直连，说话同步预热 KV，说完 `0.57 秒` 完成** |
| **后台挂机看帖成本** | **不说话也在扣减周配额**；超额 `50 – 500 credits/分钟` | 持续上传音频帧与屏幕截图按秒计费 | **`¥0.00 / 分钟`；不说话时 GPU 零占用，24 小时常驻零焦虑** |
| **硬件与显存需求** | 强依赖云端算力 | 强依赖云端算力 | **仅占 `~3.2 GB` 内存**，8GB / 16GB M1–M4 Mac 或普通独显即可流畅跑 |
| **操作系统与地区限制** | **锁死 macOS 26+**；无 Win/Linux；欧洲/英国锁区 | 需自行维护海外代理与鉴权 | **macOS / Windows / Linux 全平台 Chrome / Edge / Arc 通用** |
| **数据与账号隐私** | 屏幕画面与麦克风语音实时上传云端 | 屏幕截图与语音上传第三方 API | **100% 本机闭环**：小红书、网银、企业内网、Cookie 绝不出本机 |
| **多模型自由切换** | 绑定单一闭源后台 | 绑定单一接口 | 默认本地 `Qwen 4B`，支持一键切 `MiniCPM-o 4.5`、`Gemini Live`、`百炼 Qwen-Omni` |

---

## 为什么一个 4B 本地小模型，能稳准快操控复杂中文网页？

很多人直觉认为：`4B` 参数的端侧模型看图点网页会“既慢又点不准”。OpenWebSkydive 没有把原始 HTML 或冗长 JSON 工具调用硬塞给小模型，而是专门为 **4B 端侧模型**设计了一套全双工协同底座：

<div align="center">
  <img src="./docs/assets/co-speech-timeline-zh.svg" width="100%" alt="OpenWebSkydive 边说话边执行时序实测对比图" />
</div>

1. **说话期间投机预热（Co-Speech Speculative KV）**：传统 Agent 等你整句说完再花 `1–2 秒` 编码网页截图；OpenWebSkydive 在你张嘴说话的前半秒就已在后台预热好当前 `1120p` 高清网页画面的视觉 `Prefix-KV`，子句呼吸停顿（`~160 ms`）瞬间即可解码动作，热态首包仅 **`158 – 398 ms`**。
2. **极简 34 指令流式 DSL（省掉 67% 输出 Token）**：摒弃动辄 40 个 Token 的 JSON Tool Call 与漫长 `<think>`，模型只需输出 `4–6` 个 Token 的单行指令（如 `click 428,312`、`scroll down 520`、`box 210,180 640,420 #38bdf8`）。换行符 `\n` 到达前虚拟光标已提前起飞，每个 Token 增量实时流式打字（`< 0.25 ms/字符`）。
3. **高密度门户分层锚点（Stratified UI Grounding）**：针对小红书、虎扑、淘宝、复杂 SaaS 后台等动辄上百个链接的高密度中文页面，自动将顶部导航折叠限流，提取正文区可见文字几何中心与 `norm1000` 归一化包围盒（`rect=x1,y1,x2,y2`），并过滤屏外幽灵节点，让 `4B` 模型指哪打哪。
4. **声调拼音跨模态纠偏 + 原生组件快路径**：本地 `SenseVoiceSmall` 识别出的同音词（如把页面上的“算力租赁”听偏）会自动结合当前屏幕可见词表做零依赖声调拼音对齐；下拉框同时打通原生 `<select>` 与 Radix / AntD / shadcn `[role="combobox"]` 浮层快路径，并支持 `<a target="_blank">` 新标签页自动跟随与 `back` 一键退回原帖。
5. **Skydive 同款视觉共览标注 + 0ms 语音急停**：内置硬件加速 Shadow DOM 毛玻璃聚光框（`platter` / `box`）、水墨荧光笔高亮（`bg`）、画圈批注（`circle` + `label`）、轮播图拖拽（`drag`）以及会话笔记（`vfs.write`）；遇到删除/支付等 `.btn-danger` 高危按钮自动弹出倒计时确认环，随时说一句 **“不对 / 停一下”** 或连按两下 `Esc` 即可 **`0 ms` 紧急撤销**。

---

## 3 分钟本地零成本启动

### 第一步：克隆与构建项目

```bash
git clone https://github.com/zkcpku/OpenWebSkydive.git
cd OpenWebSkydive
pnpm install
pnpm build
```

### 第二步：启动本地 Qwen 4B 全双工推理服务

**macOS (Apple Silicon M1 / M2 / M3 / M4，推荐默认方案)**：

```bash
# 首次运行自动创建 .venv-mlx 并下载 Qwen3-VL-4B-Instruct-4bit 与 SenseVoiceSmall（约占 3.2 GB 内存）
pnpm setup:mlx-omni

# 启动本地 Metal GPU 全双工实时服务 (ws://127.0.0.1:8099/v1/realtime?duplex=1)
pnpm dev:mlx-omni
```

> 如果你的 Mac 内存充足（16GB+），也可以一键体验 `8.7B` 原生端到端音频+视觉模型：
> `pnpm dev:mlx-omni -- --model mlx-community/MiniCPM-o-4_5-4bit --audio-mode native-omni`
>
> **Linux / Windows (NVIDIA GPU)** 用户可直接通过 `vllm-omni` 启动同协议服务：
> `vllm serve Qwen/Qwen3-VL-4B-Instruct --port 8099` 或 `vllm serve openbmb/MiniCPM-o-4_5 --omni --port 8099`

### 第三步：加载 Chrome 浏览器插件开玩

1. 在 Chrome / Edge / Arc 地址栏输入 `chrome://extensions`，打开右上角 **开发者模式（Developer mode）**。
2. 点击左上角 **加载已解压的扩展程序（Load unpacked）**，选择项目下的 `packages/chrome-extension/dist` 目录。
3. 打开小红书、虎扑或内置演练场 `examples/playground.html`，点击浏览器右上角 **OpenWebSkydive** 图标呼出侧边栏：
   - 零配置免模型试玩：选择 **`⚡ Zero-Server Demo`**；
   - 本地 4B 零成本实战：选择 **`🍎 Local MLX · Qwen3-VL + SenseVoice`**，点击 **Connect**，直接对着麦克风说话即可操控页面！

---

## 实测基准数据

所有评测脚本均在仓库内开源，可随时本地复现：

```bash
pnpm eval          # 协议微基准 + 6 项真实 Chromium MV3 端到端任务（约 5 秒，免 GPU）
pnpm eval:hupu     # 12 项高密度中文门户（虎扑）探索、滚动、轮播拖拽、毛玻璃框选与荧光笔标注实测
pnpm bench:co-speech # 真实 1.0× 语音流驱动本地 4B / 8.7B 模型「边说话边填表」端到端计时
```

| 评测套件与指标 | 传统回合制基线 (`Turn-EOS`) | **本地 `Qwen 4B` 全双工管线** | 本地 `MiniCPM-o 4.5` (`8.7B`) |
| :--- | :--- | :--- | :--- |
| **热态单子句 GPU 首包 (TTFT)** | `339.0 – 864.3 ms`（说完后才算） | **`158.1 – 398.3 ms`**（说话时已预热） | `341.0 – 756.7 ms` |
| **首个字符落入输入框时刻** | `9,854 ms`（说完后苦等 `+1.4s`） | **`3,749 ms`（整句说完前 `-4.7s` 已开打）** | `4,120 ms`（提前 `-4.3s`） |
| **整句说完到报销单提交完毕等待** | `1,946 – 3,016 ms` | **`573 ms`（`0.57 秒` 亚秒级收尾）** | `880 ms`（`0.88 秒`） |
| **Chromium MV3 WebBench (`pnpm eval`)** | — | **`6 / 6 (100%)`** | **`6 / 6 (100%)`** |
| **高密度门户探索与视觉标注 (`pnpm eval:hupu`)** | — | **`12 / 12 (100%)`** | **`12 / 12 (100%)`** |
| **CDP 点击吞吐率** | — | **`2,784 – 4,530 次点击/分钟`** | **`2,784 – 4,530 次点击/分钟`** |

---

## 四种工程接入方式（插件 + SDK + YAML + MCP）

除了侧边栏语音操控，OpenWebSkydive 还是一套完整的浏览器自动化基础设施，直接复用你**已登录的真实 Chrome**（保留小红书、GitHub、企业 SSO 登录态与 2FA，免去 Playwright 无头浏览器反复扫码）：

1. **Chrome MV3 侧边栏插件**（`packages/chrome-extension/dist`）：内置本地 `Qwen 4B`、`MiniCPM-o 4.5`、`Google Gemini 2.5 Flash / Live`、`阿里云百炼 Qwen-Omni` 一键切换，支持 12 阶段 `AVASTiming` 时延面板与单文件 HTML 轨迹回放导出。
2. **兼容 Midscene 风格的 TypeScript SDK（`AgentOverChromeBridge`）**：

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

3. **声明式 YAML 工作流 CLI**：运行 `pnpm demo:yaml`（执行 `examples/expense-workflow.yaml`），零代码编排业务巡检与表单自动化。
4. **零依赖 `stdio` MCP Server**：接入 Cursor 或 Claude Desktop，暴露 `openskydive_inspect`、`openskydive_tap`、`openskydive_input`、`openskydive_dsl` 等 8 个实时真机浏览器工具：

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

## 仓库目录结构

```text
OpenWebSkydive/
├── packages/
│   ├── protocol/          # @openskydive/protocol：34 指令流式 DSL、提示词、EBNF、AXTree 剪枝、帧因果栅栏
│   ├── omni-gateway/      # @openskydive/omni-gateway：全双工网关、AgentOverChromeBridge SDK、YAML CLI、MCP
│   └── chrome-extension/  # @openskydive/chrome-extension：Chrome MV3 侧边栏插件、毛玻璃/水墨标注层、CDP 控制器
├── scripts/
│   ├── mlx-omni-realtime-server.py      # Apple Silicon 本地 Qwen 4B + SenseVoice 全双工 Metal 服务端
│   └── benchmark-act-while-speaking.mjs # 真实语音「边说边动」端到端基准测试
├── benchmarks/
│   ├── run-eval.mjs                     # 6 项 Chromium MV3 标准评测套件 (pnpm eval)
│   └── hupu-explore-eval.mjs            # 12 项复杂中文门户探索与共览标注评测 (pnpm eval:hupu)
└── docs/assets/                         # 实拍演示视频、成本对比图与时序架构图
```

---

## 安全与隐私防护

OpenWebSkydive 默认开启硬件级本地隐私与安全门控：
- **密码库与无痕自动屏蔽**：遇到 `1Password`、`Bitwarden`、`chrome://settings/passwords` 及无痕窗口自动阻断采集与注入，禁止触碰 `<input type="password">`。
- **高危操作强制人工确认**：对删除、转账、提交订单等危险按钮强制触发 `ClickPausePill` 倒计时确认环，支持语音急停。详情参见 [SECURITY.md](./SECURITY.md)。

## 开源协议

本项目基于 [MIT License](./LICENSE) 协议开源。如果这个项目帮你省下了每年几千上万元的订阅费，欢迎点一颗 **Star ⭐️** 支持开源端侧智能体生态！
