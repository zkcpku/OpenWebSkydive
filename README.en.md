<div align="center">

# OpenWebSkydive

### Local 4B Multimodal Full-Duplex Voice Browser Agent (Chrome MV3 + SDK + MCP)

[![CI](https://github.com/zkcpku/OpenWebSkydive/actions/workflows/ci.yml/badge.svg)](https://github.com/zkcpku/OpenWebSkydive/actions/workflows/ci.yml)
[![DOI](https://zenodo.org/badge/DOI/10.5281/zenodo.25646982.svg)](https://doi.org/10.5281/zenodo.25646982)
[![Project Page](https://img.shields.io/badge/Project_Page-zkcpku.github.io-2563eb.svg)](https://zkcpku.github.io/OpenWebSkydive/)
[![Paper PDF](https://img.shields.io/badge/Paper-PDF_(29_Pages)-b31b1b.svg)](./paper/main.pdf)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Local Model](https://img.shields.io/badge/Local_Model-Qwen_4B_(~3.2GB_RAM)-10b981.svg)](#one-command-local-quickstart)
[![Node](https://img.shields.io/badge/Node.js-%3E%3D20-339933.svg)](./package.json)
[![Chrome MV3](https://img.shields.io/badge/Chrome-Manifest_V3-4285F4.svg)](./packages/chrome-extension/manifest.json)

**[简体中文](./README.md) | [English](./README.en.md) | [🌐 Project Page](https://zkcpku.github.io/OpenWebSkydive/) | [📄 Paper PDF](./paper/main.pdf)**

</div>

---

OpenAI Skydive demonstrated full-duplex voice + screen co-browsing, but currently requires a ChatGPT Pro subscription (`$100–$200/mo`, or `$500/mo` for the `Fastest` tier), macOS 26+, and continuously counts background listening time against weekly quotas.

**OpenWebSkydive** is an open-source full-duplex stream agent harness and browser co-pilot designed to run offline on consumer hardware. By default, it pairs `Qwen3-VL-4B-Instruct-4bit` + `SenseVoiceSmall` (~`3.2 GB` unified memory on Apple Silicon) or native omni-modal `MiniCPM-o 4.5 (8.7B)` for continuous mid-speech interruption, co-speech browsing, form filling, and visual page annotations with zero API fees — while allowing 1-click fallback to cloud APIs (`Gemini 2.5`, `DashScope Qwen-Omni`).

> **📄 Technical Paper & Formal Proofs**
> - **Title**: *Full-Duplex Agents: Rethinking the Agent Harness from Turns to Streams* (Kechi Zhang, `cs.SE` / `cs.AI`)
> - **Official Citable DOI (CERN Zenodo Preprint)**: **[`10.5281/zenodo.25646982`](https://doi.org/10.5281/zenodo.25646982)**
> - **Read / Download PDF**: **[`paper/main.pdf`](./paper/main.pdf)** (30 pages: dual-speed stream harness architecture, Rattle/AnTT formal safety proofs, full-split community & live evaluations, and all 20 full-episode 60s+ real-machine flame charts)
> - **LaTeX Source & Bundle**: [`paper/main.tex`](./paper/main.tex) · [`paper/arxiv_submission.tar.gz`](./paper/arxiv_submission.tar.gz)

---

## Branches, Release Tags & Multi-Language Layout

This repository implements **one unified full-duplex microkernel architecture** across **four aligned stacks** (TypeScript, native Rust, zero-dependency Python, and Rattle/AnTT cubical type theory):

| Branch / Tag | Purpose & Target Audience | Included Components |
| :--- | :--- | :--- |
| **[`main`](https://github.com/zkcpku/OpenWebSkydive/tree/main)** *(default)* | **Complete Production + Paper Trunk (Recommended)** | Isomorphic TypeScript SDK & Chrome MV3 extension ([`packages/`](./packages)), native Rust sub-microsecond gateway ([`crates/rattle-duplex-gateway/`](./crates/rattle-duplex-gateway)), zero-dependency Python runtime ([`python/`](./python)), Rattle/AnTT proofs ([`rattle-duplex/`](./rattle-duplex)), frozen & community benchmarks ([`benchmarks/`](./benchmarks)), and compiled paper PDF ([`paper/main.pdf`](./paper/main.pdf)) |
| **[`feat/rattle-duplex`](https://github.com/zkcpku/OpenWebSkydive/tree/feat/rattle-duplex)** | **Research, Formal Verification & Paper Branch** | Full commit history of the AnTT/Rattle formalization (7 modules, 71 declarations, 22 axiom-free theorems), Rust/Python/TS parity, frozen multi-site replicas, full-split `ScreenSpot-Pro (1,581)` / `REAL Bench v2 (121)` / `FDB-v3 (100)` evaluations, and ACL LaTeX build scripts (synced with `main`) |
| **[`v0.1.0`](https://github.com/zkcpku/OpenWebSkydive/releases/tag/v0.1.0)** *(tag)* | **Initial Pure-TypeScript Snapshot** | Lightweight milestone containing only the original 5-package TypeScript MV3 extension and gateway before the Rust/Python/AnTT and paper additions |

---

## Architecture Explainer Video & Interactive Whiteboard (53s Codebase Trace)

Built with a deterministic `window.seek(t)` canvas state machine locked to neural voice timestamps, tracing a real co-speech + mid-countdown barge-in session across all 7 runtime modules (`mlx-omni-realtime-server.py` → `timeline.ts` → `dsl_parser.rs` → `plugins.rs` → `duplex-agent.ts` → `kernel.rs` → `Concurrency.antt`):

<div align="center">

<a href="https://github.com/zkcpku/OpenWebSkydive/raw/main/docs/assets/architecture-explainer-en.mp4">
  <img src="./docs/assets/architecture-explainer-preview.gif" width="720" alt="OpenWebSkydive Full-Duplex Architecture 7-Stage Codebase Trace" />
</a>

<br />

[![🔊 Play English Narration (1080p MP4 · 53s)](https://img.shields.io/badge/%F0%9F%94%8A_Play_English_Narration-1080p_MP4_(53s)-4f46e5?style=flat-square)](https://github.com/zkcpku/OpenWebSkydive/raw/main/docs/assets/architecture-explainer-en.mp4)
[![🔊 播放中文旁白版 (1080p MP4 · 54s)](https://img.shields.io/badge/%F0%9F%94%8A_Mandarin_Narration-1080p_MP4_(54s)-0284c7?style=flat-square)](https://github.com/zkcpku/OpenWebSkydive/raw/main/docs/assets/architecture-explainer-zh.mp4)
[![🧭 Interactive HTML Whiteboard](https://img.shields.io/badge/%F0%9F%A7%AD_Interactive_Whiteboard-architecture--explainer.html-10b981?style=flat-square)](./docs/assets/architecture-explainer.html)

</div>

---

## Live Camera Demo (Local 4B Model Voice-Browsing Xiaohongshu)

<div align="center">

<a href="https://github.com/zkcpku/OpenWebSkydive/raw/main/docs/assets/real-shoot-38s.mp4">
  <img src="./docs/assets/real-shoot-demo.gif" width="340" alt="OpenWebSkydive Local 4B Voice Browsing Demo" />
</a>

<br />

[![🔊 Play / Download 38s Video with Voice Audio (MP4 · 8.8 MB)](https://img.shields.io/badge/%F0%9F%94%8A_Play_38s_Video_with_Audio-MP4_(720p)-238636?style=flat-square)](https://github.com/zkcpku/OpenWebSkydive/raw/main/docs/assets/real-shoot-38s.mp4)

</div>

---

## One-Command Local Quickstart

`./start.sh` automatically installs dependencies, builds the MV3 extension, sets up `.venv-mlx` (`uv` or `python3 -m venv`), downloads the 4-bit weights (~`2.8 GB`), starts the local `:8099` duplex server, and optionally launches Chromium with the extension pre-loaded:

```bash
git clone https://github.com/zkcpku/OpenWebSkydive.git
cd OpenWebSkydive

# Option A: Start local 4B server + auto-open Chromium with the extension pre-loaded
./start.sh --browser

# Option B: Start local 4B server only (load packages/chrome-extension/dist in your daily Chrome)
./start.sh
```

---

## Cost & Resource Comparison

| Dimension | OpenAI Skydive | Cloud Realtime API | OpenWebSkydive (Default Local 4B) |
| :--- | :--- | :--- | :--- |
| **Monthly API / Plan Cost** | `$100–$200 / mo` (`$500 / mo` for `Fastest`) | `~$40–$80 / mo` (1–2h/day audio + screen tokens) | **`$0 / mo` API cost** (MIT open source, runs on local GPU) |
| **Background Listening** | Counts against weekly quota even while silent | Continuous audio/frame token billing | Zero GPU/API usage while silent; runs inference per spoken clause |
| **Local Memory Footprint** | Cloud inference | Cloud inference | **`~3.2 GB` unified memory** (`Qwen3-VL-4B-4bit` + `SenseVoiceSmall`) |
| **Platform & Privacy** | macOS 26+ only; cloud audio/screen streaming | Cross-platform; cloud streaming | macOS / Windows / Linux Chromium; pages & cookies stay local |
| **Best Fit & Trade-off** | Strong frontier reasoning | Depends on cloud model | Fast & free for daily browsing/forms/annotations; switch to cloud in sidebar for hard tasks |

---

## Full-Duplex Architecture & Extensions (Compared with `Claude Code` & `pi`)

Half-duplex coding agents such as the [Claude Agent SDK phase loop](https://code.claude.com/docs/en/agent-sdk/agent-loop) and [`pi` (`badlogic/pi-mono`)](https://github.com/badlogic/pi-mono) / [`pi-agent-book`](https://github.com/Dante-dan/pi-agent-book) assume the world pauses between turns: memory runs pre-turn, attachments inject between turns, and permission hooks (`PreToolUse` / `tool_call`) can `await` a prompt. Live audio and a moving browser viewport remove that between-turn gap, so OpenWebSkydive drops the outer `while` turn lock in favor of **concurrent percept and action streams, three-plane extension hooks (`pi.on` / `pi.observe` / `watch()`), and monotonic `epoch` fencing**:

<div align="center">
  <img src="./docs/assets/duplex-agent-loop-en.svg" width="100%" alt="OpenWebSkydive Full-Duplex Agent Loop and Hook Sockets" />
</div>

Mirroring `pi-mono`'s split between `@mariozechner/pi-ai`, `@mariozechner/pi-agent-core`, and `@mariozechner/pi-coding-agent`, OpenWebSkydive layers **`DuplexAgent`** onto an isomorphic stream foundation **`@openskydive/stream`** and a standalone zero-dependency **`@openskydive/duplex-core`** microkernel (`packages/duplex-core/src/{types,timeline,stream-parser,kernel,bus,spans}.ts`). Read **[How the Full-Duplex Agent Loop Works (`docs/agent-loop.en.md`)](./docs/agent-loop.en.md)** ([中文](./docs/agent-loop.md)), **[`design.md`](./design.md)** for core architectural invariants, and the **[Full-Duplex Agent Handbook](./docs/README.en.md)** ([中文目录](./docs/README.md)):

- **[01. From Turns to Streams: Loop & Five Primitives](./docs/01-from-turns-to-streams.en.md)**: Wakeup, Safe Point, Cancel, Preempt, and Fast/Slow Split; `coSpeak` (concurrent), `steer` (`0 ms` `epoch++` preempt), and `followUp` (`isQuiescent` drain).
- **[02. Observation & Context: Watching Changes, Coordinates & Windows](./docs/02-observation-and-context.en.md)**: FNV-1a static-frame dedupe, `norm1000` coordinate mapping in code, `DisplayFrameFence` against stale-frame clicks, `vaultShield`, `VFS` notes, and non-stalling `/compact`.
- **[03. Action Space: From JSON Tool Calls to Streaming Line DSL](./docs/03-streaming-actions.en.md)**: `-75.2%` BPE tokens (`28 tok` vs `113 tok`), pre-newline `begin` cursor flight & `delta` LiveTyping, `<think>` / `CRLF` / UTF-16 chunk boundaries, and composable `VerbMask` EBNF pruning.
- **[04. Extension System: Putting Rules & Verbs into the Stream](./docs/04-extensions.en.md)**: Three-plane **`pi.on` / `pi.observe` / `watch()`** API (`"percept"`, `"before_prompt"`, `"transform_outbound"`, `"before_action"`, `"tool_result"`, `"before_compact"`, `"preempt"`, `"session_start"`, `"session_shutdown"`), fail-closed action rewrite (`click` -> `confirm 4000` + `ToolReceipt`), `registerVerb`, `appendEntry` state replay, and zero-temp-file `.ts` / `.mjs` `/reload`.
- **[05. Observability & Evaluation: Inspect the World, Not Self-Reports](./docs/05-observability-and-eval.en.md)**: Epoch-rooted `DuplexSpanRecord` traces, Chrome `motor_ack` receipts, detached `pi.observe` fault isolation, multi-domain reuse, and real Chromium DOM verification.
- Reference: **[Agent Loop Reference](./docs/agent-loop.en.md)** · **[Repository Map (`AGENTS.md`)](./AGENTS.md)** · **[Glossary](./docs/GLOSSARY.en.md)** · **[Source Guide](./docs/SOURCES.en.md)**

| Dimension | Phase Turn Loop (Claude Agent SDK) | Linear Event Flow (`pi-mono`) | Full-Duplex Stream Bus (`OpenWebSkydive`) |
| :--- | :--- | :--- | :--- |
| **Live Ingress & Progress** | Outer `while (true)` turn loop; between-turn attachments | `turn_start -> toolcall_end -> turn_end` sequence | Concurrent percept stream + 3 modes (`coSpeak` parallel, `steer` `epoch++`, `followUp` on `isQuiescent`) |
| **Action Wire & Parsing** | JSON `tool_use` blocks (waits for closing `}` before dispatch) | Waits for `toolcall_end` (`113 tok` for 5 actions) | Streaming line DSL (**`28 tok` · `-75.2%`**) + per-char `begin / delta / ready` (pre-`\n` cursor flight) |
| **Guardrails & Hooks** | `PreToolUse` / `canUseTool` can `await` human approval | `pi.on("tool_call")` can `await` a prompt | Fail-closed **`pi.on("before_action")`**: rewrites `click` into `confirm 4000`, skips `execute`, and closes loop via `ToolReceipt` |
| **Context, Memory & State** | Prompt cache + `<system-reminder>` + `CLAUDE.md` + `AutoCompact` | `SOUL.md` + session JSONL + `MEMORY.md` | KV-invariant `cleanText` + zero-history `ephemeralTail` + `VFS` files + zero-token `appendEntry` journal |
| **Cancel, Reload & Observers** | `maxTurns` / `AbortController` + OTel traces | Turn `AbortSignal` + `Agent.subscribe()` | **`epoch++` stale drop** + `DisplayFrameFence` + `generation++` `/reload` + `pi.observe` / `watch()` |

### 30-Line `DuplexBus` Example

A runnable [`@openskydive/duplex-core`](./packages/duplex-core/README.md) extension that registers a `run <cmd>` verb and turns `rm -rf` commands into confirmation requests:

<div align="center">
  <img src="./docs/assets/minimal-example-flow-en.svg" width="100%" alt="Registering a Streaming Verb and Rewriting Risky Commands in 30 Lines" />
</div>

<details>
<summary>Copyable TypeScript source (<code>@openskydive/duplex-core</code>)</summary>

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

  // Don't await a prompt on the stream: rewrite risky commands to confirm_run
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

---

## Verified Benchmarks

Full evaluation suites (measured on an Apple Mac mini M4 Pro 64 GB; see [`paper/main.pdf`](./paper/main.pdf) §5 for complete tables and traces):

```bash
pnpm eval                                              # Protocol microbenchmarks + 6-task Chromium MV3 WebBench (~5s, no GPU needed)
node benchmarks/tencent-news-stream-20-eval.mjs        # Frozen multi-page news portal: 20 continuous 62s spoken streams (100 checkpoints)
node benchmarks/multisite-and-acoustic-eval.mjs        # Bilingual multi-site (news, e-commerce, issue tracker) + speaker echo & noise (70 checkpoints)
node benchmarks/continuous-cadence-stress-eval.mjs     # 4-tier back-to-back speech cadence sweep (3.50s -> 0.24s breath gaps, 89% duty cycle)
python3 benchmarks/run-full-external-benchmarks.py     # Full official splits: FDB-v3 (100) + ScreenSpot-Pro (1,581) + REAL Bench v2 (121)
python3 benchmarks/chrome-dino-live-eval.py            # Pure-visual unpaused 60fps Chrome Dino real-time reflex benchmark
```

| Benchmark Suite | Feature-Matched Turn-Locked (`+Prefix-KV`) / Official Baseline | Full-Duplex Stream Harness (`OpenWebSkydive`) | Latency & Token Efficiency |
| :--- | :--- | :--- | :--- |
| **`TencentNews-Stream-20`** (20 × 62s streams, 100 checkpoints) | `47.0%` (`3,489 ms` P50 TTFT) | **`97.0%` (`+50.0 pp`)** | **`165 ms`** warm same-page P50 TTFT (`220 ms` overall P50), **`8.0×`** faster dispatch, **`-79.9%`** output tokens |
| **`Continuous-Cadence`** (`0.24 s` breath gaps, `89%` speech duty) | `20.0%` (`5/25`, merges 12 back-to-back clauses) | **`88.0%` (`22/25`, `4.4×`)** | **`328 ms`** P50 TTFT under continuous overlapped execution (vs. `4,650 ms` turn-locked) |
| **`MultiSite-Bilingual-14`** (EN/ZH e-commerce & issue tracker + echo, 70 checkpoints) | `32.9%` (`23/70`, `3,032 ms` P50 TTFT) | **`90.0%` (`63/70`, `+57.1 pp`)** | `Qwen3-VL-4B` also reaches **`98.0%`** across all 20 news streams at **`86 ms`** warm P50 TTFT |
| **`Full-Duplex-Bench-v3`** (All `100/100` human disfluent WAVs) | Official `CascadedVoiceAgent` `41.0%` / `Whisper+GPT-4o` `45.0%` | **`50.0%` Pass · `86.8%` Tool F1** | **`1,017 ms`** P50 latency (**`2.1×`** faster than official local cascaded `2,092 ms`) |
| **`ScreenSpot-Pro (1,581)` & `REAL Bench v2 (121)`** (100% full official splits) | 5-step Turn-Locked `19.9%` / Official `DemoAgent` `3.3%` | **`21.4%` strict (`32.4%` 12px) · REAL v2 `5.8%` (`1.75×`)** | **`28.4%–37.4%`** lower step latency and **`72.5%–73.7%`** fewer tokens |
| **`Chrome Dino` 60fps** (Unpaused pure-visual obstacle clearance) | Turn-Locked `HI 31` (`0.8` obstacles cleared) | **`HI 58` (`6.4` obstacles cleared, `8.0×`)** | **`4.3×`** tighter perception-action loop without freezing game physics |

---

## Security & License

See [SECURITY.md](./SECURITY.md) for the Password/Incognito Vault Shield and Two-Stage Destructive Action Gate. Released under the [MIT License](./LICENSE).
