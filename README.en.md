<div align="center">

# OpenWebSkydive

### Replicate `$500/mo` OpenAI Skydive for `$0` Locally with a 4B Qwen Model

[![CI](https://github.com/zkcpku/OpenWebSkydive/actions/workflows/ci.yml/badge.svg)](https://github.com/zkcpku/OpenWebSkydive/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Local Model](https://img.shields.io/badge/Local_Model-Qwen_4B_(~3.2GB_RAM)-10b981.svg)](#quickstart)
[![Annual Cost](https://img.shields.io/badge/Cost-%240_%2F_yr_(Zero_API_Bills)-059669.svg)](#cost-comparison-local-qwen-4b-vs-openai-skydive)
[![Chrome MV3](https://img.shields.io/badge/Chrome-Manifest_V3-4285F4.svg)](./packages/chrome-extension/manifest.json)

**[简体中文](./README.md) | [English](./README.en.md)**

</div>

---

**OpenWebSkydive** is an open-source, real-time **full-duplex voice + visual browser control agent** built as a **Chrome Manifest V3 Extension + Midscene-compatible Bridge SDK + YAML Runner + MCP Server**. By default, it runs locally on a lightweight **4B Qwen multimodal stack** (`Qwen3-VL-4B-Instruct-4bit` + `SenseVoiceSmall`, using only **`~3.2 GB` unified RAM** on an Apple Silicon MacBook) — delivering co-speech browsing, Liquid Glass visual annotations, and `0.57s` post-speech action completion at **`$0/month`**, with optional 1-click switching to `MiniCPM-o 4.5 (8.7B)`, `vLLM-Omni`, `Google Gemini 2.5 Flash / Live`, or `DashScope Qwen-Omni-Realtime`.

---

## Real-Camera Live Demo (Local 4B Model Voice-Browsing Xiaohongshu)

<div align="center">

<a href="https://github.com/zkcpku/OpenWebSkydive/raw/main/docs/assets/real-shoot-38s.mp4">
  <img src="./docs/assets/real-shoot-demo.gif" width="350" alt="OpenWebSkydive Local 4B Voice Browsing Real Camera Demo" />
</a>

<br />

[![🔊 Watch / Download Full 38s HD Video with Voice Audio (MP4 · 8.8 MB)](https://img.shields.io/badge/%F0%9F%94%8A_Watch_Full_38s_Video_with_Audio-MP4_(720p_30fps)-10b981?style=for-the-badge)](https://github.com/zkcpku/OpenWebSkydive/raw/main/docs/assets/real-shoot-38s.mp4)

</div>

---

## Cost Comparison: Local Qwen 4B vs. OpenAI Skydive

| Dimension | OpenAI Skydive (Proprietary) | Self-Built Cloud Realtime API | **OpenWebSkydive (Local 4B)** |
| :--- | :--- | :--- | :--- |
| **Annual Subscription** | `$1,200 – $6,000 / yr` (Pro 100 / 200 / 500; excluded from `$20` Plus) | `~$880+ / yr` (`gpt-realtime-2.1` @ 2h/day) | **`$0 / yr` (MIT Open Source)** |
| **`Fastest` Speed Tier** | Locked exclusively to **`$500/mo` Pro 500** | Cloud RTT dependent | **Included locally (`0.57s` post-speech completion)** |
| **Background Listening Cost** | Drains weekly quota even when silent; `50–500 credits/min` overage | Continuous audio + frame token billing | **`$0.00 / min` (0 GPU load while silent)** |
| **Memory Footprint** | Cloud-only | Cloud-only | **`~3.2 GB` RAM** (runs on 8GB/16GB M1–M4 Macs) |
| **OS & Privacy** | Locked to macOS 26+; screen & mic streamed to cloud | Cloud upload required | **macOS / Windows / Linux Chrome; 100% on-device privacy** |

---

## End-to-End Latency Architecture

| Stage | Bottleneck in Turn-Based Agents | OpenWebSkydive Optimization |
| :--- | :--- | :--- |
| **1. Co-Speech Prefill** | Wait 800–1,500 ms after speech ends before prefilling system + vision prompt | **Speculative Prefix-KV + `VisionFeatureCache` Pre-Warming** *while the user is speaking* (`158–398 ms` clause TTFT on `Qwen3-VL-4B`; `341–756 ms` on `MiniCPM-o 4.5`) |
| **2. Audio Streaming** | Coarse 40–100 ms chunks + client VAD blocking | `10.0 ms` zero-copy Transferable `AudioWorklet` PCM16 packets + sub-utterance breath/clause dispatch (`~160 ms` pause) |
| **3. Continuous Vision** | Per-step screenshot polling + redundant static ViT prefill | `Page.startScreencast` + `1120p` Lanczos HD scaling + stratified portal DOM grounding (`rect=x1,y1,x2,y2`) |
| **4. Compact Action DSL** | 30–50 token JSON tool calls + `<think>` latency | **4–6 token line-based 34-command DSL** (`click 512,384`, `scroll down 520`, `box ...`) — 67% fewer tokens than JSON |
| **5. Pipeline Overlapping** | Wait for full action completion before moving or typing | Pre-newline speculative `begin` cursor flight + micro-batched token `delta` `LiveTyping` (`<0.25 ms/char`) |
| **6. Causal Safety & Barge-In** | Stale clicks after page change; blind destructive clicks | `DisplayFrameFence` + `.btn-danger` `ClickPausePill` confirmation gate + `0ms` voice/Esc barge-in (`NACK`) |

---

## Verified Benchmarks (`pnpm bench:co-speech` & `pnpm eval:hupu`)

| Milestone / Metric | Turn-EOS Baseline (`720 ms` wait) | `Qwen3-VL-4B` + `SenseVoiceSmall` (Local 4B) | `MiniCPM-o 4.5` (`8.7B` Native Omni) |
| :--- | :--- | :--- | :--- |
| **Per-Clause GPU TTFT** | `339.0 – 864.3 ms` (after EOS) | **`158.1 – 398.3 ms`** (KV warmed *during speech*) | **`341.0 – 756.7 ms`** |
| **First DOM char typed (`#expenseTitle`)** | `9,854 – 10,368 ms` (`+1.4s..+1.9s` after EOS) | **`3,749 ms` (`-4,701 ms` BEFORE speech ends)** | **`4,120 ms` (`-4,330 ms` BEFORE speech ends)** |
| **Post-speech wait until form submitted** | `1,946 – 3,016 ms` | **`573 ms` (`0.57s` sub-second)** | **`880 ms` (`0.88s` sub-second)** |
| **Chromium MV3 WebBench (`pnpm eval`)** | — | **`6 / 6 (100%)`** | **`6 / 6 (100%)`** |
| **Dense Portal & Annotation Suite (`pnpm eval:hupu`)** | — | **`12 / 12 (100%)`** | **`12 / 12 (100%)`** |

---

## Quickstart

```bash
git clone https://github.com/zkcpku/OpenWebSkydive.git
cd OpenWebSkydive
pnpm install
pnpm build
pnpm eval          # Protocol Microbenchmarks + 6-Task Real-Chromium MV3 WebBench (~5s, zero GPU needed)

# Start local Apple Silicon Metal 4B Duplex Server (~3.2 GB RAM, zero API keys):
pnpm setup:mlx-omni
pnpm dev:mlx-omni
```

Load `packages/chrome-extension/dist` as an unpacked extension at `chrome://extensions`, open the **OpenWebSkydive** Side Panel, select **`🍎 Local MLX · Qwen3-VL + SenseVoice`** (or `⚡ Zero-Server Demo` / `🌐 Google Gemini 2.5 Flash` / `🔊 Google Gemini Live`), and click **Connect**.

---

## Security & License

See [SECURITY.md](./SECURITY.md) for the Password/Incognito Vault Shield and Two-Stage Destructive Action Gate. Released under the [MIT License](./LICENSE).
