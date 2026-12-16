# OpenWebSkydive

[![CI](https://github.com/zkcpku/OpenWebSkydive/actions/workflows/ci.yml/badge.svg)](https://github.com/zkcpku/OpenWebSkydive/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node](https://img.shields.io/badge/Node.js-%3E%3D20-339933.svg)](./package.json)
[![Chrome MV3](https://img.shields.io/badge/Chrome-Manifest_V3-4285F4.svg)](./packages/chrome-extension/manifest.json)

**[English](./README.md) | [简体中文](./README.zh-CN.md)**

**OpenWebSkydive** is an open-source, real-time **full-duplex voice + visual browser control agent** built as a **Chrome Manifest V3 Extension + Midscene-compatible Bridge SDK + YAML Runner + MCP Server**, powered by open-source **Omni multimodal models** (`MiniCPM-o 4.5`, `Qwen3-Omni`, `Qwen3-VL + SenseVoiceSmall`, `vLLM-Omni`, `SGLang`, `Ollama`, `Gemini Live`, or `DashScope Qwen-Omni-Realtime`).

Unlike turn-based browser agents that wait for end-of-speech (`EOS`), take slow screenshots, and decode verbose JSON tool calls, **OpenWebSkydive acts while you are still speaking** — pre-warming Prefix-KV & Vision caches mid-utterance, flying a non-focus-stealing virtual cursor before newline `\n` arrives, and streaming `LiveTyping` on every token delta.

---

## Architecture & Four Ways to Use

```text
OpenWebSkydive/
├── packages/
│   ├── protocol/          # @openskydive/protocol (Zero-Node-dep Web-Standard ESM)
│   │                      # 34-cmd Streaming DSL, Behavioral Prompt, EBNF, DisplayFrameFence,
│   │                      # sleepCredit, 9-step AXTree Pruner, VFS Begin-Patch, AVASTiming
│   ├── omni-gateway/      # @openskydive/omni-gateway
│   │                      # /realtime/sd Full-Duplex Coordinator, AgentOverChromeBridge SDK,
│   │                      # Declarative YAML Workflow CLI, & Zero-Dep stdio MCP Server
│   └── chrome-extension/  # @openskydive/chrome-extension (MV3 Unpacked Extension -> dist/)
│                          # Standalone Direct Omni Mode + Gateway Bridge + Replay Trace Export
├── scripts/
│   ├── mlx-omni-realtime-server.py     # Local Apple Silicon Metal GPU Duplex Omni Server
│   └── benchmark-act-while-speaking.mjs # Reproducible Real-Audio + Real-Chromium Co-Speech Benchmark
├── benchmarks/
│   ├── run-eval.mjs                    # Unified Evaluation Bench (`pnpm eval`: Micro + 6-Task WebBench + Live VLM)
│   ├── testbed.html                    # Offline Multi-Scenario SPA Testbed (Form, ARIA Combobox, Shadow/Iframe, Fitts Grid, Safety)
│   └── README.md                       # Benchmark documentation & CLI flags
└── examples/
    ├── playground.html                 # Interactive reimbursement, combobox & safety testbench
    ├── bridge-quickstart.mjs           # Node/TypeScript AgentOverChromeBridge demo
    └── expense-workflow.yaml           # Midscene-compatible declarative YAML workflow
```

1. **Chrome Extension Side Panel** (`packages/chrome-extension/dist`): 1-click presets for Local MLX (`Qwen3-VL` / `MiniCPM-o 4.5`), `vLLM-Omni`, `Gemini Live`, `DashScope`, or zero-GPU `Demo Mode`, with live `AVASTiming` telemetry and standalone HTML replay export.
2. **TypeScript / Node.js SDK (`AgentOverChromeBridge`)**: Drive your real logged-in Chrome browser (preserving cookies, SSO, extensions, and 2FA) with `aiTap`, `aiInput`, `aiSelect`, `aiScroll`, `aiWaitFor`, `aiAssert`, `aiQuery`, and `execDsl`.
3. **Declarative YAML Workflow Runner**: Execute automated web flows (`openskydive-gateway run workflow.yaml`) with `$ENV_VAR` interpolation and fast AXTree grounding.
4. **Model Context Protocol (MCP) Server**: Expose 8 live-browser tools (`openskydive_inspect`, `openskydive_tap`, `openskydive_input`, `openskydive_select`, `openskydive_scroll`, `openskydive_assert`, `openskydive_dsl`, `openskydive_preempt`) to Cursor, Claude Desktop, or any MCP client over `stdio`.

---

## End-to-End Latency Architecture

| Stage | Bottleneck in Turn-Based Agents | OpenWebSkydive Optimization |
| :--- | :--- | :--- |
| **1. Co-Speech Prefill** | Wait 800–1,500 ms after speech ends before prefilling system + vision prompt | **Speculative Prefix-KV + `VisionFeatureCache` Pre-Warming** *while the user is speaking* (`158–398 ms` clause TTFT on `Qwen3-VL-4B`; `341–756 ms` on `MiniCPM-o 4.5`) |
| **2. Audio Streaming** | Coarse 40–100 ms chunks + client VAD blocking | `10.0 ms` zero-copy Transferable `AudioWorklet` PCM16 packets + sub-utterance breath/clause dispatch (`~160 ms` pause) |
| **3. Continuous Vision** | Per-step screenshot polling + redundant static ViT prefill | `Page.startScreencast` + `warmupPicture` + O(1) strided FNV-1a frame deduplication + `Turbo (960px)` ViT scale |
| **4. Compact Action DSL** | 30–50 token JSON tool calls + `<think>` latency | **4–6 token line-based 34-command DSL** (`move 512,384`, `select 420,310 : Cloud`) + `Zero-Think` + optional XGrammar `SKYDIVE_DSL_EBNF_GRAMMAR` |
| **5. Pipeline Overlapping** | Wait for full action completion before moving or typing | Pre-newline speculative `begin` cursor flight (`previewTarget`) + micro-batched token `delta` `LiveTyping` (`<0.25 ms/char`) |
| **6. DOM & Pointer Fast-Path** | Multi-round-trip CDP hit-testing + slow `<select>` / Combobox clicks | `<3 ms` Shadow-DOM/iframe-piercing AXTree walk + native `<select>` & Radix/shadcn/AntD `[role="combobox"]` portal fast-path + off-screen auto-scroll (`2,784–4,530 clicks/min`) |
| **7. Causal Safety & Wait** | Stale clicks after page change; blind full `sleep` | `DisplayFrameFence` (`captureTs < retiredPictureTs` drop) + `sleepCredit` RTT auto-deduction + Stage-2 `.btn-danger` `ClickPausePill` + `0ms` voice/Esc barge-in (`NACK`) |
| **8. Telemetry & Replay** | Black-box latency | Built-in 12-stage `AVASTiming` profiler (`TTFT`, `TBT`, `Dedupe %`, `Overlap Saved`, `Actions/min`) + 1-click self-contained HTML trace export |

---

## Verified Co-Speech Benchmarks (`pnpm bench:co-speech`)

Measured on Apple Silicon Metal GPU with **real 1.0× wall-clock spoken 16 kHz audio** (`totalSpeechEndMs = 8,450 ms` across 3 clauses: Clause 1 ends at `2,800 ms`, Clause 2 ends at `6,190 ms`, Clause 3 ends at `8,450 ms`) driving the unpacked **`@openskydive/chrome-extension` MV3** in real Chromium:

| Milestone / Metric | Turn-EOS Baseline (`720 ms` wait) | `Qwen3-VL-4B` + `SenseVoiceSmall` (Speculative KV) | `MiniCPM-o 4.5` (`native-omni` 8.7B Raw Audio+Vision) |
| :--- | :--- | :--- | :--- |
| **Per-Clause GPU TTFT** | `339.0 – 864.3 ms` (after EOS) | **`158.1 – 398.3 ms`** (KV warmed *during speech*) | **`341.0 – 756.7 ms`** (`(<audio>./</audio>)` KV warmed *during speech*) |
| **First DOM char typed (`#expenseTitle`)** | `9,854 – 10,368 ms` (`+1.4s..+1.9s` after EOS) | **`3,749 ms` (`-4,701 ms` BEFORE speech ends)** | **`4,120 ms` (`-4,330 ms` BEFORE speech ends)** |
| **Clause 1 completed (`"算力租赁"`)** | `9,881 – 10,403 ms` | **`3,833 ms` (`-2,357 ms` before Clause 2 ends)** | **`4,193 ms` (`-1,997 ms` before Clause 2 ends)** |
| **Clause 2 completed (`"2560"`)** | `10,162 – 10,850 ms` | **`7,115 ms` (`-1,335 ms` before speech ends)** | **`7,758 ms` (`-692 ms` before speech ends)** |
| **Cross-Modal Homophone Grounding** | — | **`100%`** (Zero-dep Tonal Pinyin UI lexicon biasing) | **`100%`** (End-to-end raw audio + screen fusion) |
| **Post-speech wait until form submitted** | `1,946 – 3,016 ms` | **`573 ms` (`0.57s` sub-second)** | **`880 ms` (`0.88s` sub-second on 8.7B Omni)** |
| **CDP Action Throughput (`extension-e2e`)** | — | **`13.2 – 21.6 ms/click` (`2,784 – 4,530 clicks/min`)** | **`13.2 – 21.6 ms/click` (`2,784 – 4,530 clicks/min`)** |
| **Destructive Action Gate & Voice Barge-In** | — | **`confirm 5000` + `.btn-danger` Gate -> `"不对"` -> `0ms` cancel** | **`confirm 5000` + `.btn-danger` Gate -> `"不对"` -> `0ms` cancel** |

---

## Quickstart

### 1. Install, Build, Test & Run Evaluation Bench

```bash
git clone https://github.com/zkcpku/OpenWebSkydive.git
cd OpenWebSkydive
pnpm install
pnpm build
pnpm test
pnpm eval          # Runs Protocol Microbenchmarks + 6-Task Real-Chromium MV3 WebBench (~5s, zero GPU needed)
```

See [benchmarks/README.md](./benchmarks/README.md) for evaluating live VLM/Omni endpoints (`pnpm eval -- --duplex-ws ...` or `--openai-endpoint ...`).

### 2. Load the Chrome Extension

1. Open `chrome://extensions` in Chrome / Chromium / Edge / Arc / Brave.
2. Enable **Developer mode** (top-right).
3. Click **Load unpacked** and select `packages/chrome-extension/dist`.
4. Open `examples/playground.html` in a tab, click the **OpenWebSkydive** icon to open the Side Panel, choose a preset (`⚡ Zero-Server Demo`, `🍎 Local MLX · Qwen3-VL`, `🍎 Local MLX · MiniCPM-o 4.5`, `☁️ DashScope`, `✨ Gemini Live`, or `🖥 Local vLLM`), and click **Connect**.

---

## Connecting Omni Models & Workflows

### Option A: Local macOS Apple Silicon Metal GPU Duplex Server (`mlx-vlm`)

Run a 100% local, zero-API-key full-duplex Omni server on M1/M2/M3/M4 Metal GPU:

```bash
pnpm setup:mlx-omni   # One-time setup into .venv-mlx (macOS Apple Silicon)

# Mode 1: Ultra-low-latency SenseVoiceSmall + Qwen3-VL-4B-Instruct-4bit (~0.57s post-speech wait)
pnpm dev:mlx-omni

# Mode 2: Native End-to-End 8.7B Audio+Vision+Text MiniCPM-o 4.5 (~0.88s post-speech wait)
pnpm dev:mlx-omni -- --model mlx-community/MiniCPM-o-4_5-4bit --audio-mode native-omni
```

Select preset **`🍎 Local MLX · Qwen3-VL + SenseVoice`** or **`🍎 Local MLX · MiniCPM-o 4.5`** in the Side Panel (`⚙`).

### Option B: Linux / CUDA GPU with `vllm-omni` (`MiniCPM-o 4.5` or `Qwen3-Omni`)

```bash
vllm serve openbmb/MiniCPM-o-4_5 --omni --port 8099
# Or: vllm serve Qwen/Qwen3-Omni-30B-A3B-Instruct --omni --port 8099
```

Point **Direct vLLM-Omni Duplex** in the Side Panel to `ws://127.0.0.1:8099/v1/realtime?duplex=1` (no intermediate Node server needed), or enable **`EBNF`** (`SKYDIVE_DSL_EBNF_GRAMMAR`) on `/v1/chat/completions` for strict zero-drift syntax.

### Option C: Cloud Realtime APIs (`Gemini Live` or `DashScope Qwen-Omni-Realtime`)

- **Gemini Live (`BidiGenerateContent`)**: Select **`✨ Google Gemini Live`** in the Side Panel (`⚙`) and paste your `GEMINI_API_KEY` (connects straight from the extension; `Turbo` vision automatically uses `MEDIA_RESOLUTION_LOW` at 64 tokens/frame).
- **DashScope Qwen-Omni**: Run `DASHSCOPE_API_KEY=sk-xxx pnpm dev:gateway` and select **`☁️ DashScope Qwen-Omni`**.

### Option D: Midscene-Compatible `AgentOverChromeBridge` SDK & YAML CLI

```ts
import { AgentOverChromeBridge } from "@openskydive/omni-gateway";

const agent = new AgentOverChromeBridge({ port: 8787 });
await agent.connectCurrentTab();
await agent.aiInput("算力租赁 Q4 集群", "报销项目名称", { clearFirst: true });
await agent.aiInput("2560", "报销金额", { clearFirst: true });
await agent.aiSelect("云计算与AI算力", "费用类别"); // Works on BOTH <select> & Radix/AntD [role="combobox"]
await agent.aiTap("提交报销单");                   // Auto-scrolls off-screen targets into viewport
await agent.aiWaitFor("已提交");
await agent.aiAssert("$2560");
await agent.destroy();
```

Run the bundled SDK & YAML demos:

```bash
pnpm demo:bridge   # TypeScript SDK quickstart
pnpm demo:yaml     # Declarative YAML runner (examples/expense-workflow.yaml)
```

### Option E: Model Context Protocol (MCP) Server (`Cursor` / `Claude Desktop`)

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

## Complete 34-Command Streaming DSL Reference

| Category | DSL Syntax | Semantics |
| :--- | :--- | :--- |
| **Spoken Tasks** | `task v1 : <summary>` / `task.title v1 : <refined>` / `task.queue v2 : <next>` / `task.activate v2` / `task.finish v1` / `task.dismiss v1` | Early co-speech task lifecycle while the user is still speaking |
| **Pointer & Click** | `move X,Y [SPEED]` / `moveX,Y` / `move +DX,-DY` / `angle DEG` / `click [left\|right\|middle] [X,Y]` / `double_click` / `triple_click` / `drag X1,Y1 X2,Y2 ... [@SPEED]` | Logarithmic Fitts curve (`>5200 pt/s` = `0ms` teleport); non-focus-stealing CDP synthesis |
| **Keyboard, Select & Scroll** | `text <literal>` / `press <Key>` / `hotkey <Mod+Key>` / `select X,Y : <option>` / `hold <key\|left>` / `release [key]` / `scroll DY[,DX]` / `scrollDY` | Token-delta `LiveTyping`; native `<select>` + custom ARIA `[role="combobox"]` fast-path |
| **Navigation & Inspect** | `goto <https://...>` / `back` / `peek <tabId>` / `inspect` | Multi-tab switching (`tabGeneration++`) & 9-step pruned AXTree incremental diff |
| **Timing & Safety** | `sleep [MS]` / `wait <monotonic_s>` / `confirm MS X,Y : <reason>` / `confirm.cancel` | `sleepCredit` RTT auto-deduction & `ClickPausePill` human confirmation gate |
| **Co-Browsing Overlay** | `platter` / `box` / `circle` / `arc` / `line` / `polyline` / `label ... [[sf:icon]]` / `text1` / `pen`..`pen7` / `bg` / `eraser` / `clear` | Hardware-composited Shadow DOM glass & SVG ink annotations |
| **VFS & Context** | `vfs.list` / `vfs.read` / `vfs.write` / `vfs.search -- <q>` / `*** Begin Patch ... *** End Patch` / `context.remaining` / `context.new` / `history.windows` / `history.items` | Persistent session notes & rolling context-window compaction |
| **Duplex Control** | `say : <status>` / `idle` / `stop [summary]` / `hangup` | Learned silence (`idle`) on background chatter & turn completion |

---

## Security & Privacy

See [SECURITY.md](./SECURITY.md) for details on the built-in Password/Incognito Vault Shield, Two-Stage URL & DOM Guardian, and responsible vulnerability disclosure.

## License

Released under the [MIT License](./LICENSE).
