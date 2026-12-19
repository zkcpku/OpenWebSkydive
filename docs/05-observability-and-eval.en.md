# Chapter 5. Observability & Evaluation: Inspect the World, Not Self-Reports

[简体中文](./05-observability-and-eval.md) | **English**

> **Reading path**: Reconstruct interleaved stream incidents without turn IDs using `epoch`-grouped spans and Perfetto timelines (5.1), isolate slow telemetry sinks in `pi.observe` microtasks (5.2), verify domain-agnostic microkernel reuse across browser, voice coding, and robotics plus dual-host topology (5.3), and evaluate `Model + Harness` against real browser DOM state rather than self-reported speech (5.4).

---

## 5.1 Post-mortem debugging when `turn_id` no longer exists

In a turn-based agent, debugging means inspecting `turn_id = 4` in the log. In a live full-duplex stream, the user speaks at `1.0s`, cursor flight begins at `2.0s`, a `coSpeak` clause merges at `2.3s`, a checkout click is rewritten to `confirm` at `2.8s`, and a spoken *"Stop"* preempts at `3.1s`. Worse, **seeing `click 420,310\n` in the model output never proves the browser actually clicked**: a `pi.on("before_action")` guard, `DisplayFrameFence`, or human `Esc` may have intercepted it.

**[Built-in]** OpenWebSkydive replaces turn logs with two ground-truth mechanisms:

### 1. `epoch`-grouped `DuplexSpanRecord` & 4-track Perfetto export

[`causalSpanExtension`](../packages/protocol/src/duplex-extensions.ts) (built on [`createCausalSpanExtension`](../packages/duplex-core/src/spans.ts)) groups every event under `traceId = "skydive:epoch:<N>"`:

| Span name | Fact recorded | Key diagnostic attributes |
| :--- | :--- | :--- |
| `duplex.percept` | Non-silent input accepted into `epoch` | `kind`, `deliveryMode` (`co-speech` / `interrupt` / `follow-up`), `quiescent` |
| `duplex.impulse` | Action lifecycle from `begin` flight to `ready` or `cancelled` | `preNewlineHeadStartMs`, `rewrittenFrom`, `rewriteReason` |
| `duplex.verb.execute` | Async custom verb duration and fate | `verb`, `durationMs`, `fenced` (dropped due to `epoch` change), `error` |
| `duplex.motor.ack` | Physical browser receipt after CDP batch completes | `batchSeq`, `completedCount`, `executionMs`, `sleepCreditSavedMs` |
| `duplex.epoch.preempt` | Why preemption incremented `epoch++` | `previousEpoch`, `nextEpoch`, `reason`, `cancelledCount` |

To inspect multi-stream concurrency visually, call `formatPerfettoTraceJson(spans)` (or run `curl -s http://127.0.0.1:8787/api/traces/perfetto > trace.json` against a live gateway) and open the file in [Perfetto (`ui.perfetto.dev`)](https://ui.perfetto.dev):

<div align="center">
  <img src="./assets/ch4-observability-en.svg" width="100%" alt="Serial Turn Waterfall vs. 4-Track Concurrent Perfetto Timeline" />
</div>

### 2. Physical `motor_ack` receipts & `SleepCreditCalculator`

- **Proprioceptive `motor_ack` & `truncatedReason` attribution**: The Chrome extension reports `#seq` completed lines, cursor coordinates, held modifiers, and any slow-action truncation code (`stale_input_context`, `review_cancelled`, `queue_full`, `command_before_typing_completed`, `lag_circuit_breaker`) without bundling screenshots.
- **Inference & bootstrap RTT deducted from `sleep` ([`SleepCreditCalculator`](../packages/protocol/src/fence.ts))**: If the model emits `sleep 500` after `320 ms` of decoding RTT (or pre-bootstrap `elapsedCreditMs`), the extension sleeps only the remaining `180 ms` and logs `sleepCreditSavedMs = 320`.
- **Slow local `inspect` single-flight & `450 ms` vision fallback ([`design.md`](../design.md) Law C)**: Re-entrant `inspect` requests return `inspection_pending` immediately, while exceeding the `450 ms` deadline returns `inspection_timeout` so the model falls back to live video frames directly:

<div align="center">
  <img src="./assets/slow-action-backpressure-en.svg" width="100%" alt="Four Slow-Action and Stale-World Backpressure Laws" />
</div>

---

## 5.2 Detached `pi.observe`: slow telemetry never backpressures fast actions

Writing JSONL flight logs to disk ([`examples/extensions/flight-recorder-extension.mjs`](../examples/extensions/flight-recorder-extension.mjs)) or posting spans to a remote collector can stall or throw. **[Built-in]** `DuplexKernelEngine` strictly separates inline `pi.on(...)` hooks from detached `pi.observe(...)` microtask observers:

```ts
// Simplified from packages/duplex-core/src/kernel.ts
emitObservation(channel, payload, ctxFactory) {
  for (const entry of this.observers) {
    // Dispatched on a microtask: +0.00 ms backpressure on the hot action path
    queueMicrotask(async () => {
      try {
        await entry.observer(payload, ctxFactory(entry.owner));
      } catch (err) {
        this.observerErrorCount += 1;
        this.recordExtensionError(`observe:${channel}`, err, entry.owner.name);
      }
    });
  }
}
```

Even if a `pi.observe("*")` sink stalls for `100 ms` or throws `"disk full"`, cursor motion, typing deltas, and `0 ms` preemption continue unaffected, with faults attributed in `diagnostics().errorsByExtension`.

---

## 5.3 Testing abstraction honesty: 3 domains & isomorphic dual-host topology

**[Built-in]** Without importing a single DOM type, [`packages/duplex-core/test/duplex-core.test.ts`](../packages/duplex-core/test/duplex-core.test.ts) runs the exact same `DuplexBus` across three timescales:

| Domain | Percept stream | Line DSL example | `pi.on("before_action")` guard | On `epoch++` preempt |
| :--- | :--- | :--- | :--- | :--- |
| **1. Browser co-browsing (`ms-s`)** | Viewport frames + speech clauses | `c420,310`, `pin 320,480 : Air` | Rewrites checkout `click` to `confirm 4000` | Cancels partial line & retracts confirm ring |
| **2. Voice coding (`s`)** | Spoken intent + test output | `edit src/a.ts`, `run rm -rf ...` | Rewrites `run rm -rf` to `confirm_cmd` & skips `run.execute` | Aborts running test subprocess via `ctx.signal` |
| **3. Robotic arm control (`10 ms`)** | Joint angles & torque readings | `joint 120,-40,85 speed=900` | Clamps overspeed `speed=900` to `speed=200` in `< 0.05 ms` | Drops pending trajectory waypoints immediately |

Within OpenWebSkydive itself, isomorphic [`HostSessionCoordinator`](../packages/protocol/src/host-session.ts) drives both `omni-gateway` (WebSocket / CLI / SDK / MCP) and the Chrome MV3 sidepanel without duplicating session logic:

<div align="center">
  <img src="./assets/ch7-topology-en.svg" width="100%" alt="CLI + Server + SDK Isomorphic Topology & Click-Through Computer Use" />
</div>

---

## 5.4 Evaluation: inspect external DOM truth, never model self-reports

Following Chapter 7 of `pi-agent-book`: **evaluate `Model + Harness` together, and verify world state rather than verbal claims.** A browser agent can emit `click 512,640\n` followed by `say Expense report submitted!` even when a closed combobox prevented submission.

**[Built-in]** OpenWebSkydive verifies real external state across four progressive layers:

```mermaid
flowchart TB
  L1["Layer 1: Parser & Microkernel Invariants (pnpm test · ~4s)<br/>1,000-seed chunk-split differential fuzz + epoch/reload fence assertions"] --> L2["Layer 2: Headless Chromium MV3 DOM Suite (pnpm eval:fast · ~5s)<br/>6 WebBench tasks verifying real input.value, select state & Shadow DOM"]
  L2 --> L3["Layer 3: High-Density Portal & Annotation Suite (pnpm eval:hupu)<br/>12 tasks: feed scroll, carousel drag, child-tab return & SVG geometry checks"]
  L3 --> L4["Layer 4: Live Local 4B GPU + Spoken Audio E2E (pnpm bench:co-speech / eval:duplex-live)<br/>Warm TTFT, act-while-speaking head start & live .ts extension hot-reload"]
```

Track **task accuracy** (`6/6`, `12/12`, safety block rate) alongside **streaming latency metrics** (clause warm `TTFT`, `preNewlineHeadStartMs`, and end-of-speech to DOM completion) so regressions back toward turn-based waiting are caught immediately.

---

## Key takeaways

1. Monotonic `epoch` ties percepts, pre-newline cursor flight, action rewrites, async verbs, and Chrome `motor_ack` receipts into a 4-track Perfetto timeline.
2. Read-only telemetry belongs in `pi.observe` microtasks so slow I/O or exceptions add `+0.00 ms` backpressure.
3. `@openskydive/duplex-core` runs browser, voice-coding, and robotics loops unchanged, while `HostSessionCoordinator` unifies server and extension hosts.
4. Graders inspect real Playwright/Chromium DOM state and Shadow DOM geometry rather than trusting `say` transcripts.

---

Previous: [Chapter 4. Extension System](./04-extensions.en.md) · Reference: [Glossary](./GLOSSARY.en.md) · [Source Guide](./SOURCES.en.md) · [Back to Index](./README.en.md)
