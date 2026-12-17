# From Half-Duplex ReAct Loops to a Full-Duplex Cybernetic Bus: A `pi`-Inspired First-Principles Agent Paradigm

> **Language**: [简体中文](./DUPLEX_AGENT_PARADIGM.md) | **English**
>
> Mirroring [`pi-mono`](https://github.com/badlogic/pi-mono)'s clean separation between `@mariozechner/pi-agent-core` and `@mariozechner/pi-coding-agent`, OpenWebSkydive layers its browser runtime [`DuplexAgent`](../packages/protocol/src/duplex-agent.ts) directly onto a zero-dependency, domain-agnostic microkernel: [`@openskydive/duplex-core`](../packages/duplex-core/src/index.ts) (`DuplexKernelEngine`, `DuplexBus<TPercept, TAction>`, `PrefixVerbStreamParser`, `defineCoreExtension`).

<div align="center">
  <img src="./assets/duplex-paradigm-en.svg" width="100%" alt="Half-Duplex ReAct Loop vs. Full-Duplex Sensory-Motor Bus" />
</div>

### Deep-Dive Documentation Series

- **[DUPLEX_AGENT_PARADIGM.en.md](./DUPLEX_AGENT_PARADIGM.en.md)** ([简体中文总纲](./DUPLEX_AGENT_PARADIGM.md)): First-principles paradigm shift from `pi`'s half-duplex ReAct loop to a continuous Sensory-Motor Bus.
- **[01-FORMAL-FOUNDATIONS.md](./01-FORMAL-FOUNDATIONS.md)**: Mathematical formalization & proofs — Mealy automaton collapse, `TTFMA` prefix-decidability lower bounds, Pre-Newline Fitts Flight Overlap Theorem, zero-`await` queueing stability, Action Transmutation side-effect safety, and the 2D monotonic fencing lattice $(\varepsilon, g) \in \mathbb{N}^+ \times \mathbb{N}^+$.
- **[02-STREAMING-DSL-AND-PARSER.md](./02-STREAMING-DSL-AND-PARSER.md)**: Spaceless harmonic short-verbs, 34-verb reference, 100% zero-regex `O(1)` streaming transducer, chunk-partition homomorphism (`<think>`, `CRLF`, UTF-16 surrogate pairs), and live EBNF logit masking.
- **[03-EXTENSION-ARCHITECTURE.md](./03-EXTENSION-ARCHITECTURE.md)**: Full-duplex extension host vs. `pi` (`@openskydive/duplex-core` $\leftrightarrow$ `pi-agent-core`), zero-install `.ts`/`.mjs` AST virtual module loader, async staging recorder, and hook isolation contracts.
- **[04-OBSERVABILITY-AND-VERIFICATION.md](./04-OBSERVABILITY-AND-VERIFICATION.md)**: Vendor-neutral causal epoch spans (`DuplexSpanRecord` & `preNewlineHeadStartMs`), cross-domain kernel portability (robotics, voice coding, browser), and the 4-tier verification pyramid.

---

## 1. Homage to `pi`: First-Principles Minimalism in Half-Duplex Time

Mario Zechner's [`pi` (`badlogic/pi-mono`)](https://github.com/badlogic/pi-mono) demonstrated what happens when you strip away agent framework bloat and return to the physical reality of a **half-duplex LLM**:

1. **Minimal Orthogonal Primitives**: Just four tools (`read`, `write`, `edit`, `bash`) and a terse system prompt instead of sprawling orchestration layers.
2. **Explicit State Ownership**: Transparent context management without opaque background memory rewriters.
3. **Single-File Self-Extension (`ExtensionAPI`)**: Any plugin is a plain `export default function (pi: ExtensionAPI) { ... }` file supporting auto-discovery and live `/reload`.

Yet inspecting `pi`'s actual kernel (`packages/agent/src/agent-loop.ts` and `packages/coding-agent/src/core/extensions/types.ts`) reveals how deeply classic ReAct harnesses rest on a **Discrete Turn Ontology (Half-Duplex Assumption)**:
- **Nested Turn Loops & Deferred Steering**: Because a half-duplex model is deaf and blind while streaming tokens, `pi`'s `runLoop` requires two nested loops — `while (true)` (draining `followUpMessages`) wrapping `while (hasMoreToolCalls || pendingMessages.length > 0)` (draining `steeringMessages`). Mid-stream user corrections (`deliverAs: "steer"`) must wait until the current turn finishes, and extensions check `event.streamingBehavior === "steer"` to skip slow shell hooks.
- **JSON Framing & Truncation Fragility**: Every tool call must buffer until its closing `}`; if `stopReason === "length"` hits the token cap mid-JSON, `failToolCallsFromTruncatedMessage` must discard the entire batch.
- **Stop-the-World Hooks**: Suspending execution inside `await pi.on("tool_call")` (`permission-gate.ts` `await ctx.ui.select()` or `timed-confirm.ts` `await ctx.ui.confirm(..., { timeout: 5000 })`) works cleanly between discrete turns, but causes immediate stream backpressure on continuous full-duplex audio/motor channels.

---

## 2. When the Model Becomes Full-Duplex: Four Inverted Engineering Laws

Native full-duplex Omni models (`MiniCPM-o 4.5`, `Qwen3-Omni`, or edge `Qwen3-VL-4B` driven by co-speech KV pre-warming) inhabit **Continuous Stream Time**. Wrapping a full-duplex model inside a turn-taking `while` loop degrades it back into a walkie-talkie. Returning to first principles yields four architectural inversions:

### Law 1: No Outer Turn Switcher (`Turn Loop` $\to$ `Sensory-Motor Bus`)

Turn-taking, barge-in awareness, and **Learned Silence** (`idle` / `.`) already live inside the model's streaming weights. `DuplexBus` eliminates the outer `Input ⇄ Output` state machine in favor of two concurrent unidirectional channels ($S_{\text{in}}(t) \parallel S_{\text{out}}(t)$):
- **Afferent Stream $S_{\text{in}}(t)$ (`ingest`)**: Screen frames, audio chunks, live prosodic speech clauses, physical pointer `NACK`s, and async verb `feedback` flow continuously into the model.
- **Efferent Stream $S_{\text{out}}(t)$ (`feed`)**: Every decoded character flows immediately through an $O(1)$ stream parser and synchronous safety valves to drive cursor trajectories, DOM typing, or robotic actuators.

### Law 2: Output Must Never Delay the Model (`JSON RPC` $\to$ `Harmonic Prefix-Verb DSL + O(1) Parser`)

A `Tool Call` treats the model like an RPC client serializing JSON packets; a full-duplex agent treats output as a **motor-nerve spike train**. Measured on the real `Qwen3-VL-4B` BPE tokenizer across 5 core actions (`click`, `move`, `type`, `scroll`, `idle`):

| Representation | Total BPE Tokens (5 actions) | `idle` / Silence Cost | Tokens Before 1st Typed Char (TTFMA) | Parser Framing |
| :--- | ---: | ---: | ---: | :--- |
| **OpenAI JSON `tool_call`** | `113 tok` (`1.0x`) | `15 tok` | `22 tok` (waits for `"}}`) | Waits for closing `}` |
| **Minimal JSON (`{"tool":...}`)** | `61 tok` (`1.9x`) | `5 tok` | `11 tok` (waits for `"}`) | Waits for closing `}` |
| **Skydive Prefix Verb DSL** | **`31 tok` (`3.6x`)** | **`1 tok`** (`idle`) | **`4 tok`** (`text 算` $\to$ `delta`) | Pre-newline `begin` / `delta` |
| **Harmonic Short-Verbs (`c`/`m`/`t`/`s`/`.`)** | **`28 tok` (`4.0x`, `-75.2%`)** | **`1 tok`** (`.`) | **`4 tok`** (`t 算` $\to$ `delta`, `5.5x` earlier) | **`0.40 µs/line` (`2.50M lines/s`)** |

- **Pre-Newline Pipeline Overlapping & Spaceless Harmonic Coordinates**: When the model emits `c420,310`, `tap420,310`, `dc300,200`, or `pin320,480:note`, `PrefixVerbStreamParser` / `StreamingDslParser` dispatches `op: "begin", previewTarget: {x, y}` via 100% zero-regex ASCII scanning *before* `\n` is even decoded; `t <text>` streams character-by-character `op: "delta"` chunks (`4 tok` vs `22 tok` — `5.5x` earlier first-character DOM actuation than JSON).
- **Chunk-Boundary Invariance**: Zero-allocation `<think>...</think>` prefix lookahead strips reasoning traces cleanly even when split 1 byte per WebSocket frame.

### Law 3: Rethinking Hooks & Plugins (`await Hook` $\to$ `Filter / Valve / Tap` Time Tiers)

> **First Law of Full-Duplex Extensions: Never `await` on the efferent stream $S_{\text{out}}(t)$.**

Pausing $S_{\text{out}}(t)$ behind an async hook stalls downstream tokens, TTS audio, and pointer interpolation while the world moves on. `DuplexKernelEngine` splits extensions by strict latency budget:

| Extension Primitive | Stream | Latency Contract | Cybernetic Role |
| :--- | :--- | :--- | :--- |
| **`bus.onPercept(filter)`** | $S_{\text{in}}(t)$ | Sync `< 1 ms`; `return null` drops/short-circuits | **Spinal Afferent Filter / Reflex**: vault shielding, FNV-1a static frame dedupe, ASR homophone repair, `0 ms` local voice reflexes |
| **`bus.onImpulse(valve)`** | $S_{\text{out}}(t)$ | **Strictly Sync `< 0.1 ms`** (`Promise` throws `TypeError`; runtime exceptions fail-closed per-action without stream stall) | **Efferent Safety Valve**: `block` or **Action Transmutation (`rewrite`)** |
| **`bus.onVerbResult(mutator)` + `ctx.emitProgress`** | $S_{\text{out}} \to S_{\text{in}}$ | Sequential sync patch chain; `return null` suppresses feedback | **Closed-Loop Feedback Redaction & Streaming Progress** (`pi` `afterToolCall` / `tool_result` + `onUpdate` counterparts): sequential patch accumulation, secret redaction, error recovery, and invocation-scoped `(epoch, generation)`-fenced `ctx.emitProgress(...)` |
| **`bus.tap(channel \| "*", fn)` + `causalSpanExtension`** | Side-channel / Causal Tracing | `queueMicrotask` + `try/catch` + `.catch()` isolated | **Wildcard, Proprioceptive & Causal Epoch Span Tap** (`pi` `hooks.observe()` + `observability.md` counterparts): emits vendor-neutral `DuplexSpanRecord` items (`traceId = "...:epoch:N"`, `preNewlineHeadStartMs` pre-`\n` flight telemetry, Action Transmutation, and `motor_ack` physical Chrome CDP execution receipts) with `0 ms` backpressure |
| **`bus.registerVerb(spec)` / `ctx.registerVerb(spec)`** | Bidirectional | Sync parse `< 0.05 ms` + verb/alias first-mounted conflict rule (`verbConflicts`) + `ctx.signal` abort | **1-Line Verb, Deterministic Verb & Alias Conflict Precedence & Concurrency Control** (`pi.registerTool` first-loaded precedence + `dynamic-tools` + `executionMode` counterparts): first-loaded extension wins across both primary verbs and harmonic aliases (`verbConflicts` diagnostic), extension verbs override built-ins, runtime `ctx.registerVerb` triggers live `session.update`, and `ctx.signal` aborts in `0 ms` on `preempt()` or `/reload` |
| **`bus.appendEntry` / `bus.getEntries` + `ctx.ui`** | Event-Sourced Journal / Mode UI | Sync `< 0.01 ms` (`initialEntriesJsonl` pre-mount replay, `0` prompt tokens) + headless-safe no-op | **Event-Sourced State Replay & Mode-Adaptive UI Facade** (`pi.appendEntry` + `getEntries` + `ctx.hasUI`/`ctx.ui` counterparts): appends immutable facts outside LLM token context so extensions deterministically replay state across `/reload`, session re-bootstrap, and `initialEntriesJsonl` restore (e.g. `coPilotGuideExtension` replaying `/guide strict`), while `ctx.ui.notify`/`setStatus` stage cleanly in async factories, safely no-op in headless CLI/MCP, and render live status badges in Chrome MV3 SidePanel |
| **`bus.registerCommand(name, spec)` + `bus.registerFlag(name, spec)`** | Control Plane / CLI Flags | Zero LLM round-trip (`name:1`/`name:2` command aliases + first-mounted `flagConflicts`) | **Interactive Slash Commands & CLI Flags** (`pi.registerCommand` + `pi.registerFlag` counterparts): `/pins`, `/guide on`, and `--guide` / `--guide=strict` / `--custom-flag` across CLI, async loader staging, Bridge SDK, MCP, Gateway `/api/extensions`, and Chrome SidePanel |
| **`bus.onPrompt(mutator)` + `bus.onModelPayload(mutator)`** | Outbound Model Wire | `< 0.5 ms` sync projection (rejects `Promise`, `null` drops wire packet without mutating state) | **Prompt Composition & Ephemeral Wire Projection** (`pi` `before_agent_start` + `context` + `before_provider_payload` counterparts): projects `[CO-PILOT GUIDE MODE]` onto outbound `text_turn` packets ONLY while `/guide` is active, ceasing immediately on `/guide off` with zero ledger pollution |
| **`coSpeak` / `steer` / `followUp` + `ctx.deliveryMode` / `ctx.isQuiescent`** | $S_{\text{in}}(t)$ Delivery | `0 ms` simultaneous or TTFT-aware quiescent drain (auto-cleared on `preempt`) | **Full-Duplex Intent Delivery Triad & Phase Awareness** (`pi` `steer()`/`followUp()` + `streamingBehavior` counterparts): `coSpeak` injects simultaneously mid-stream, `steer` triggers `0 ms` `epoch++` corrective preemption (allowing `onPercept` to skip slow enrichment), and `followUp` queues across stream + async verbs + TTFT until `isQuiescent` |
| **`bus.setActiveVerbs(verbs)` / `ctx.setActiveVerbs(verbs)`** | Mount + Logit + Stream | $O(1)$ live EBNF `line ::=` pruning + stream gate | **Zero-Turn Deferred & Mode Vocabulary Control** (`pi.setActiveTools` + `kimi-deferred-tools` counterpart): masks specialized verbs at mount time and unmasks them in `< 0.05 ms` via `onPercept` domain detection (zero extra `tool_search` turns!) or `use <domain>` |
| **`bus.onCompact(mutator)` / `bus.onDispose(fn)`** | Window / Lifecycle | Sync `< 0.5 ms` compaction + LIFO teardown + async startup staging (`registerProvider` on Gateway) | **Zero-Blocking Compaction, LIFO Teardown, Async Extension Factories (`export default async function(bus)`) & Pluggable Providers** (`pi` `session_before_compact` + `session_shutdown` + `async` factory + `registerProvider` counterparts) |
| **`bus.events` (`DuplexEventBus`)** | Inter-Extension | Sync pub/sub (auto-unsubscribed on `/reload`) | **Decoupled Extension Bus** (`pi.events` counterpart): e.g. `pin:added`, `guide:toggled`, `window:compacted` |

Two classic `pi` extensions illustrate continuous-time control in Full-Duplex:
1. **`permission-gate.ts` + `timed-confirm.ts` $\to$ Temporal Confirmation (`confirm 4000 X,Y`)**: Instead of halting the stream with `await ctx.ui.confirm()`, a checkout valve rewrites an instantaneous `click 820,675` into a temporal `confirm 4000 820,675 : Order Checkout` countdown ring in `< 0.05 ms`. The model keeps listening; saying *"wait, cancel"* aborts it via the afferent reflex in `0 ms`.
2. **`plan-mode` (`pi.setActiveTools`) $\to$ Two-Stage Co-Pilot Guide Mode ([`guide-mode-extension.mjs`](../examples/extensions/guide-mode-extension.mjs))**: `/guide on` transmutes autonomous `click X,Y` into `circle X,Y,26 #f59e0b` highlights in `< 0.05 ms` on $S_{\text{out}}(t)$, while `/guide strict` calls `ctx.setActiveVerbs(...)` to prune mutating verbs directly out of the live EBNF logit mask.

### Law 4: Dual Monotonic Fencing Replaces Discrete Turn IDs (`turn_id` $\to$ `epoch++` & `generation++`)

Every voice barge-in (`"不对，停一下"`), physical mouse `NACK`, or cross-origin navigation calls `preempt()`, atomically advancing `epoch++`, `DisplayFrameFence`, and `0 ms`-interruptible physical CDP timers (`move` / `sleep` / `wait`). Meanwhile, hot-reloading extensions (`/reload`) preserves `epoch` without dropping the live session while advancing `generation++` (`pi` `ExtensionRunner.invalidate` counterpart), fencing any pending async `execute()`, `injectPercept()`, or `emitDsl()` from unloaded extensions, enforcing deterministic `SDK > CLI -e > project > global` load precedence, and isolating both broken discovered modules (`loadErrors`) and runtime hook exceptions (`extensionErrors`) so user extensions can never crash the real-time media stream.

---

## 3. Single-File `.ts` / `.mjs` Extensions & Live `/reload` (Across CLI, Gateway, MCP & Chrome MV3)

See [`examples/extensions/`](../examples/extensions/) (`deferred-verbs-extension.ts`, `pin-compare-extension.mjs`, `domain-reflex-extension.mjs`, `flight-recorder-extension.mjs`, `guide-mode-extension.mjs`):

```bash
pnpm demo:duplex       # BPE token-tax, 2.5M lines/s parser, valve transmutation & tap fault isolation
pnpm test              # @openskydive/duplex-core (robotics/coding/torture) + protocol + gateway + MV3 E2E
pnpm eval:duplex-live  # Live local Qwen3-VL-4B zero-shot custom `pin` verb + checkout transmutation

# Mount native TypeScript (.ts) or ESM (.mjs) extensions from ~/.openskydive/extensions/, .openskydive/extensions/, or -e
# (@openskydive/{protocol,duplex-core,omni-gateway} resolve as zero-install virtual modules, preserving import.meta.{url,dirname,filename}):
npx openskydive-gateway --port 8787 -e ./examples/extensions/deferred-verbs-extension.ts
```

Inside the Chrome MV3 SidePanel steering bar, type `/help` to list all built-in and extension slash commands, `/co <text>` for zero-preempt simultaneous co-speech injection, `/followup <text>` to queue quiescent follow-up tasks, `/extensions` to inspect live `DuplexKernelEngine` diagnostics (`epoch`, `generation`, `activeVerbs`, valve latency, isolated fault counters), `/verbs [all | v1,v2,...]` to dynamically inspect or restrict active DSL verbs with live EBNF sync, `/guide on | strict | off` to toggle built-in `core:co-pilot-guide` Co-Pilot Guide Mode out of the box, `/compact [focus]` for zero-blocking window compaction, or `/reload` to hot-swap extensions while preserving `VirtualFileSystem` memory and `epoch`.

---

## 4. Self-Bootstrapped Core Extensions (`duplex-extensions.ts`)

Every built-in browser capability runs on the exact same `DuplexExtension` bus via 7 self-contained extensions:
1. `core:vault-shield` (`onPercept`): shields `1Password`, `Bitwarden`, password managers, and incognito windows with `0 ms` epoch preemption.
2. `core:frame-dedupe` (`onPercept`): `O(1)` strided FNV-1a fingerprinting to mark static frames while preserving SPA `uiGrounding` updates.
3. `core:barge-in-reflex` (`onPercept`): detects Chinese/English semantic abort phrases (`"不对"`, `"停一下"`, `"cancel"`) and triggers `0 ms` transport + physical CDP interruption via `onPreempt`.
4. `core:guardian-valve` (`onImpulse`): blocks `javascript:` / credential exfiltration URLs and transmutes high-risk raw `click` impulses into `confirm` countdown rings (`< 0.1 ms`).
5. `core:workspace-state` (`onImpulse` + `registerCommand` + `tap`): manages `task.*` spoken task handles, `vfs.*` / `*** Begin Patch` VFS files, `context.new` window compaction, and built-in `/compact`, `/followup`, and `/co` commands.
6. `core:co-pilot-guide` (`registerFlag` + `registerCommand` + `onModelPayload` + `onImpulse` + `setActiveVerbs`): `--guide` / `/guide on|strict|off` co-pilot mode with ephemeral outbound `[CO-PILOT GUIDE MODE]` wire projection, `< 0.05 ms` `click -> circle` transmutation, and strict EBNF verb pruning.
7. `core:causal-spans` (`tap('*')`): vendor-neutral causal epoch span tracer (`DuplexSpanRecord` with `traceId = "skydive:epoch:N"`, `preNewlineHeadStartMs` pre-`\n` flight telemetry, Action Transmutation, and `motor_ack` proprioception).
