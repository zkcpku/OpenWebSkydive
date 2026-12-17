<div align="center">

# OpenWebSkydive

### Local 4B Multimodal Full-Duplex Voice Browser Agent (Chrome MV3 + SDK + MCP)

[![CI](https://github.com/zkcpku/OpenWebSkydive/actions/workflows/ci.yml/badge.svg)](https://github.com/zkcpku/OpenWebSkydive/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Local Model](https://img.shields.io/badge/Local_Model-Qwen_4B_(~3.2GB_RAM)-10b981.svg)](#one-command-local-quickstart)
[![Node](https://img.shields.io/badge/Node.js-%3E%3D20-339933.svg)](./package.json)
[![Chrome MV3](https://img.shields.io/badge/Chrome-Manifest_V3-4285F4.svg)](./packages/chrome-extension/manifest.json)

**[简体中文](./README.md) | [English](./README.en.md)**

</div>

---

OpenAI Skydive demonstrated full-duplex voice + screen co-browsing, but currently requires a ChatGPT Pro subscription (`$100–$200/mo`, or `$500/mo` for the `Fastest` tier), macOS 26+, and continuously counts background listening time against weekly quotas.

**OpenWebSkydive** is an open-source implementation designed to run offline on consumer hardware. By default, it pairs `Qwen3-VL-4B-Instruct-4bit` with `SenseVoiceSmall` (~`3.2 GB` unified memory on Apple Silicon) for everyday feed browsing, scrolling, form filling, and visual page annotations with zero API fees — while allowing 1-click fallback to local `MiniCPM-o 4.5 (8.7B)` or cloud APIs (`Gemini 2.5`, `DashScope Qwen-Omni`) for complex multi-site workflows.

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

## Full-Duplex Agent Paradigm (`pi`-Inspired First-Principles Architecture)

[`pi` (`badlogic/pi-mono`)](https://github.com/badlogic/pi-mono) showed how clean a half-duplex ReAct coding agent becomes when distilled to minimal primitives and single-file extensions. Full-duplex Omni models invert four physical assumptions of that loop: the model already internalizes turn-taking and silence (`idle` / `.`), JSON tool calls stall actuation waiting for `}`, `await`-based tool hooks create stream backpressure, and discrete turn IDs break under continuous co-speech.

<div align="center">
  <img src="./docs/assets/duplex-paradigm-en.svg" width="100%" alt="Half-Duplex ReAct Loop vs. Full-Duplex Sensory-Motor Bus" />
</div>

Mirroring `pi-mono`'s split between `@mariozechner/pi-agent-core` and `@mariozechner/pi-coding-agent`, OpenWebSkydive layers its browser runtime **`DuplexAgent`** + **`defineDuplexExtension`** directly onto a standalone zero-dependency **`@openskydive/duplex-core`** microkernel (`DuplexKernelEngine`, `DuplexBus`, `PrefixVerbStreamParser`, `defineCoreExtension`) — see the **[English overview](./docs/DUPLEX_AGENT_PARADIGM.en.md)** ([中文总纲](./docs/DUPLEX_AGENT_PARADIGM.md)) and the 4-part formal & architectural monograph series ([01 Formal Foundations](./docs/01-FORMAL-FOUNDATIONS.md) · [02 Streaming DSL & O(1) Parser](./docs/02-STREAMING-DSL-AND-PARSER.md) · [03 Extension Architecture](./docs/03-EXTENSION-ARCHITECTURE.md) · [04 Causal Observability & Verification](./docs/04-OBSERVABILITY-AND-VERIFICATION.md)):

- **Concurrent Sensory-Motor Bus (`S_in(t) ∥ S_out(t)`) & Intent Delivery Triad (`coSpeak` / `steer` / `followUp`)**: Replaces the outer `while (hasToolCalls)` turn switcher — simultaneous `coSpeak` injection mid-stream, `0 ms` `epoch++` corrective `steer`, and quiescent `followUp` draining once token stream + async verbs settle.
- **Prefix-Streaming Verb DSL, Spaceless Harmonic Short-Verbs & 100% Zero-Regex `O(1)` Parser**: `-75.2%` BPE tokens (`4.0x` decode speedup: `28 tok` vs `113 tok` on `Qwen3-VL-4B` BPE across 5 core actions, and `4 tok` vs `22 tok` before first typed CJK character), parsed at **`0.22 µs/line` (`4.60M lines/s`)** on hot harmonic verbs (`m`/`c`/`tap`/`dc`/`t`/`s`/`.`) and **`1.09M lines/s`** across all 34 mixed verbs with pre-newline cursor `begin` flight and `LiveTyping` `delta` streaming.
- **Time-Tiered Non-Blocking Extension Primitives**:
  - `bus.onPercept` (`< 1 ms` sync afferent filter with `ctx.deliveryMode` & `ctx.isQuiescent` phase awareness): vault shielding, FNV-1a frame deduplication, homophone repair, `0 ms` voice barge-in reflex, and zero-turn domain-triggered verb unmasking (`deferred-verbs-extension.ts`).
  - `bus.onModelPayload` (`< 0.5 ms` zero-`await` outbound wire projection): ephemeral `[CO-PILOT GUIDE MODE]` / privacy packet projection (`pi` `context` + `before_provider_payload` counterpart) without polluting persistent VFS or ledger state.
  - `bus.onImpulse` (`< 0.1 ms` zero-`await` efferent valve; `Promise` throws `TypeError`, runtime faults fail-closed per-action): **Action Transmutation** rewrites risky instantaneous `click` / `run` commands into temporal `confirm 4000 X,Y` visual countdowns while automatically skipping the original verb's destructive side-effect without stalling token decoding.
  - `bus.onVerbResult` + `ctx.emitProgress` + `bus.tap('*' | 'motor_ack')` + `causalSpanExtension`: closed-loop feedback redaction/recovery, invocation-scoped progress updates, and vendor-neutral causal epoch spans (`preNewlineHeadStartMs` pre-`\n` flight head-start + physical Chrome CDP **`motor_ack`** proprioception).
  - `bus.registerVerb` / `ctx.registerVerb`: extends the parser, system prompt, and EBNF grammar in ~8 tokens with alias-aware first-mounted conflict precedence (`verbConflicts`), `executionMode: "parallel" | "sequential"`, `0 ms` `ctx.signal: AbortSignal`, and **bidirectional sensory-motor execution** (`ctx.emitDsl(...)` + `feedback`).
  - `bus.registerCommand` (`/co`, `/followup`, `/guide`, `/compact`), `bus.registerFlag` / `bus.getFlag` (`--guide`, `--flight-log`), `bus.appendEntry` / `bus.getEntries` (`initialEntriesJsonl`), `ctx.hasUI` / `ctx.ui`, `bus.setActiveVerbs`, `bus.onCompact`, `bus.onDispose`, & `bus.registerProvider`: CLI/runtime extension flags (`flagConflicts`), extension-attributed zero-prompt-token event-sourced state replay across `/reload`, mode-adaptive SidePanel status badges, live multi-provider EBNF/instruction sync, LIFO teardown, and pluggable full-duplex model adapters.
- **AST-Exact `.ts` / `.mjs` Loader + Dual Monotonic Fencing (`epoch` × `generation`)**: Auto-discovers `.openskydive/extensions`, `~/.openskydive/extensions`, `settings.json` `"extensions"`, or `-e ./ext.ts` (`--no-extensions` to isolate) in deterministic `SDK > CLI -e > project > global` order with fault-isolated `loadErrors`, `0 ms`-interruptible physical CDP timers, and live `/help`, `/co`, `/followup`, `/verbs`, `/extensions`, `/guide`, `/compact`, & `/reload` (`pnpm demo:duplex`, `pnpm eval:duplex-live`).

---

## Verified Benchmarks

```bash
pnpm eval            # Protocol microbenchmarks + 6-task Chromium MV3 WebBench (~5s, no GPU needed)
pnpm eval:hupu       # 12-case dense portal browsing, carousel drag, search & visual annotation suite
pnpm bench:co-speech # Real 8.45s spoken utterance co-speech benchmark on Apple Silicon Metal
```

| Metric | Turn-EOS Baseline | Local `Qwen3-VL-4B` + `SenseVoiceSmall` | Local `MiniCPM-o 4.5` (`8.7B`) |
| :--- | :--- | :--- | :--- |
| **Warm Clause GPU TTFT** | `339.0 – 864.3 ms` (after EOS) | **`158.1 – 398.3 ms`** (KV pre-warmed during speech) | `341.0 – 756.7 ms` |
| **Post-speech wait to form submit** | `1,946 – 3,016 ms` | **`573 ms` (`0.57s`)** | `880 ms` (`0.88s`) |
| **MV3 WebBench (`pnpm eval`)** | — | **`6 / 6 (100%)`** | **`6 / 6 (100%)`** |
| **Portal & Annotation Suite (`pnpm eval:hupu`)** | — | **`12 / 12 (100%)`** | **`12 / 12 (100%)`** |

---

## Security & License

See [SECURITY.md](./SECURITY.md) for the Password/Incognito Vault Shield and Two-Stage Destructive Action Gate. Released under the [MIT License](./LICENSE).
