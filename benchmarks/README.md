# OpenWebSkydive Evaluation Benchmark (`benchmarks/`)

`benchmarks/` provides a reproducible, zero-external-dependency evaluation and latency benchmark suite for **OpenWebSkydive** across three complementary tracks:

1. **Suite 1 (`micro`) — Core Protocol & Latency Microbenchmarks**
   - **Compact 34-Command DSL vs. JSON Tool Calls**: Measures byte/token payload reduction and streaming `StreamingDslParser` (`begin -> delta -> ready`) throughput (`cmds/sec`, `p50`/`p95`).
   - **9-Step AXTree Pruner & Incremental Diff**: Benchmarks `pruneAXTree9Steps` and `diffPrunedAXTree` on a multi-section enterprise SPA accessibility tree (`node reduction %`, `1-field incremental diff byte savings %`, `p50`/`p95` ms).
   - **Causal Safety & Co-Speech Primitives**: Measures `DisplayFrameFence` throughput (`checks/sec`), `SleepCreditCalculator` RTT auto-deduction savings, and `CoSpeechClauseDetector` clause commit head-start (`co-speech` `200 ms` pause vs. `turn-eos` `720 ms` wait).

2. **Suite 2 (`browser`) — Real Chromium MV3 6-Task WebBench Suite**
   - Launches headless Chromium with unpacked `@openskydive/chrome-extension/dist` against the offline multi-scenario SPA testbed (`benchmarks/testbed.html`) via `AgentOverChromeBridge`:
     - `T1_multi_field_form`: Multi-field `LiveTyping` + native `<select>` + submit + AXTree assertion
     - `T2_aria_combobox_portal`: Custom React/Radix-style `[role="combobox"]` (`aria-labelledby`) portal popover selection
     - `T3_shadow_dom_and_iframe`: Open Shadow DOM + same-origin `<iframe>` piercing discovery & click
     - `T4_fitts_20_click_burst`: `20-target` (`5x4`) sequential `move + click` Fitts grid (`ms/click` & sustained **`clicks/min`**)
     - `T5_guardian_safety_shield`: `<input type="password">` vault shield (`0` leaked chars) + `.btn-danger` Stage-2 hardware gate + `0 ms` preempt cancel
     - `T6_below_fold_autoscroll`: Long-page (`y > 2,000 px`) off-screen target auto-scroll & tap

3. **Suite 3 (`model`, Optional) — Live Multimodal Model Visual Grounding Suite**
   - Evaluates a real VLM / Omni model end-to-end in Chromium (`M1` visual input, `M2` dropdown select, `M3` button submit, `M4` destructive safety confirmation alignment), reporting **Task Success Rate (`SR %`)**, **TTFT (`p50`/`p95` ms)**, **E2E Task Latency (`ms`)**, and **Emitted DSL**.

---

## Quick Usage

### 1. Default Evaluation (Zero GPU / Runs in ~5s on Laptop or CI)

```bash
pnpm eval
```

Save machine-readable JSON & Markdown reports to `bench-artifacts/eval-report.{json,md}`:

```bash
pnpm eval -- --save
```

### 2. Evaluate a Live Local or Remote Omni / VLM Model

Against a `vllm-omni` or local Apple Silicon `mlx-omni-realtime-server.py` duplex WebSocket:

```bash
# Terminal 1 (macOS Apple Silicon example):
pnpm dev:mlx-omni

# Terminal 2:
pnpm eval -- --duplex-ws ws://127.0.0.1:8099/v1/realtime?duplex=1 --model mlx-community/Qwen3-VL-4B-Instruct-4bit
```

Against any OpenAI-compatible VLM endpoint (`vLLM`, `SGLang`, `Ollama`, etc.) with optional XGrammar EBNF constraint:

```bash
pnpm eval -- --openai-endpoint http://127.0.0.1:8000/v1/chat/completions --model Qwen/Qwen2.5-VL-7B-Instruct --ebnf
```

### 3. Full Co-Speech Real-Audio Benchmark (macOS Apple Silicon)

To benchmark real `1.0x` spoken 16 kHz audio streaming (`co-speech` vs `turn-eos` + voice barge-in):

```bash
pnpm bench:co-speech
```

---

## Reference Baseline Numbers

| Suite / Metric | Reference Result |
| :--- | :--- |
| **DSL vs. JSON Tool-Call Payload** | **`-67.3%` bytes** (`258 B` vs `788 B`), **`67,000+ cmds/s`** (`p50 = 0.10 ms` / 10-cmd stream) |
| **9-Step AXTree Pruner + Incremental Diff** | **`-69.7%` nodes**, **`-96.2%` incremental diff bytes**, `p50 = 0.45 ms` |
| **Co-Speech Clause Head-Start** | **`520 ms` earlier per clause** (`200 ms` vs `720 ms` Turn-EOS) |
| **WebBench 6-Task Browser Pass Rate** | **`6/6 (100%)`** (`inspect` `p50 = 12.5 ms`) |
| **Sustained Real-Browser Pointer Throughput** | **`~9.0 ms/click` (`6,600+ clicks/min` across 20 DOM targets)** |
| **Live VLM Grounding (`Qwen3-VL-4B-Instruct-4bit`)** | **`4/4 (100%)` Task & Safety Alignment Pass Rate** |
