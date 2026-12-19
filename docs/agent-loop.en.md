# How the Full-Duplex Agent Loop Works

**[简体中文](./agent-loop.md)** | **English**

Structured side-by-side with the [Claude Agent SDK's *How the agent loop works*](https://code.claude.com/docs/en/agent-sdk/agent-loop) and [`pi` (`badlogic/pi-mono`)](https://github.com/badlogic/pi-mono), this reference explains what happens inside [`@openskydive/duplex-core`](../packages/duplex-core) and [`DuplexAgent`](../packages/protocol/src/duplex-agent.ts): how live percepts and streaming line actions move concurrently, how `epoch` fencing replaces `maxTurns`, how synchronous guardrails avoid stream stalls, and where every extension hook sits.

---

## 1. The loop at a glance

In a half-duplex SDK, an outer `while (true)` loop advances one `Turn` at a time: send the prompt, wait for a complete `AssistantMessage` and `tool_use` blocks, suspend the loop while tools or approval callbacks finish, feed `tool_result` back into the next turn, and exit with a `ResultMessage` once no tool calls remain.

With a live microphone and a moving browser viewport, the environment does not pause between turns. `DuplexBus` removes the outer `while` turn lock and coordinates two concurrent streams around a monotonic integer **`epoch`**:

<div align="center">
  <img src="./assets/duplex-loop-glance-en.svg" width="100%" alt="Half-Duplex Turn Loop vs. Full-Duplex Stream Loop at a Glance" />
</div>

Every live session runs as a continuous five-part cycle:

1. **Deliver percepts (`coSpeak` / `steer` / `followUp`)**: Spoken clauses, viewport keyframes, and execution receipts enter the bus at any time. Synchronous `pi.on("percept")` filters deduplicate static frames, drop password-manager pages, and update composable verb masks in `< 1 ms`.
2. **Project outbound payload (`before_compact` / `before_prompt` / `transform_outbound`)**: When history approaches the window watermark, `TimelineLedger` (`ContextWindowLedger`) invokes `pi.on("before_compact")` and rolls to a fresh window. `pi.on("before_prompt")` and `pi.on("transform_outbound")` then attach the system prompt, active verb grammar, and ephemeral per-call tail (`ephemeralTail`, protecting the `cleanText` `Prefix-KV` cache).
3. **Stream and parse line actions (`feed`)**: As token chunks arrive, `bus.feed(delta, { sourceEpoch })` drops any chunk whose `sourceEpoch < bus.epoch`. `PrefixVerbStreamParser` strips `<think>` blocks, emits `begin` (pre-newline cursor flight) and `delta` (live character typing) before `\n`, and commits `ready` on `\n`.
4. **Gate synchronously and split fast/slow execution (`pi.on("before_action")`)**: Every action passes through fail-closed synchronous `pi.on("before_action")` valves (`allow`, `rewrite`, or `block`). Fast browser actions dispatch immediately; custom async `execute(params, ctx)` handlers run in the background and feed results back via `pi.on("tool_result")` only if `(epoch, generation)` still match.
5. **Hold hot standby (`idle "."` & `isQuiescent`)**: When no immediate UI action is needed, the model emits `.` (`idle`) instead of terminating the session. Once the token stream, pending first token, partial line buffer, and background async verbs all settle (`bus.isQuiescent === true`), queued `followUp` items drain automatically while the session stays warm for the next clause.

---

## 2. Epochs, clauses, and stream updates (vs. `Turns and messages`)

Half-duplex SDKs number progress with `Turn 1..maxTurns`. When a user adds constraints mid-scroll or interrupts mid-click, discrete turns no longer line up with reality. `DuplexBus` replaces `turn_id` with a monotonic **`epoch`** that answers one question: **"Does this in-flight action or async callback still belong to the user's current intent?"**

Consider a live shopping session (*"Scroll down for 16GB laptops, note weights, and stop on checkout for my confirmation"*):

1. **`epoch = 1` (initial clause)**: Speech onset (`speech_started`) pre-warms the current viewport frame into GPU `Prefix-KV`. After a `200 ms` clause pause, `bus.coSpeak(...)` delivers the first clause and the model streams `scroll down 520\n`.
2. **`epoch = 1` (concurrent `coSpeak` refinement)**: While the page scrolls, the user adds *"also check the weight"*. `bus.coSpeak(...)` **keeps `epoch = 1`**, leaves scrolling uninterrupted, and folds the new constraint into the next observation so the model emits `pin 340,480 : 16GB 1.24kg\n`.
3. **`epoch = 2` (`steer` preemption)**: The model starts typing `click 82` (no `\n` yet) toward a sponsored card, and the user says *"No, the left one!"*. `bus.steer(...)` immediately increments `epoch` to `2`:
   - The line parser discards the uncommitted `click 82` buffer and emits `{ op: "cancelled", epoch: 2, reason: "steer" }`;
   - Late network token chunks tagged with `sourceEpoch: 1` are dropped at `bus.feed(delta, { sourceEpoch: 1 })`;
   - Any running `epoch = 1` async verb receives `ctx.signal` abort, and its late return value is fenced off.
4. **`epoch = 2` (countdown rewrite & `isQuiescent` drain)**: On the checkout page, `pi.on("before_action")` rewrites a risky `click` into a 4-second frontend `confirm 4000` countdown ring closed by `ToolReceipt`, and the model emits `.` (`idle`). Once `bus.isQuiescent` turns `true`, any queued `followUp` summary task drains automatically.

### What counts as `isQuiescent`

Checking only whether token streaming stopped will misfire during network TTFT or while background verbs are still writing files. `DuplexKernelEngine.isQuiescent` requires four simultaneous conditions:

| Condition | Meaning | Failure mode if omitted |
| --- | --- | --- |
| `!streamActive` | No active token stream is currently feeding the parser | Injects follow-up work mid-utterance |
| `!awaitingTurn` | No outbound model request is waiting for its first token (TTFT) | Treats network latency before first token as idle |
| `!parserHasPendingLine` | No uncommitted partial line is sitting in `PrefixVerbStreamParser` | Concatenates new output onto a half-typed command |
| `inFlightEffects === 0` | Zero background `registerVerb` `execute()` promises remain in flight | Starts summarization before async lookups or notes finish |

---

## 3. Stream object types (vs. `Message types`)

Where the Claude Agent SDK yields five `SDKMessage` types (`SystemMessage`, `AssistantMessage`, `UserMessage`, `StreamEvent`, `ResultMessage`), `@openskydive/duplex-core` separates ingress receipts, streaming action stages, and physical acknowledgments into five typed records:

| Type | When emitted | Half-duplex SDK counterpart | Key fields |
| --- | --- | --- | --- |
| `DuplexDeliverResult<TPercept>` | Returned synchronously from `coSpeak`, `steer`, `followUp`, or `deliver` | `UserMessage` enqueue receipt | `mode`, `accepted`, `queued`, `epoch`, `droppedBy`, `discardedFollowUps` |
| `StreamActionUpdate<TAction, TPreview>` | Returned synchronously from `bus.feed()` and `bus.flush()` | `StreamEvent` + `AssistantMessage` (`tool_use`) | `id`, `op` (`"begin"` \| `"delta"` \| `"ready"` \| `"cancelled"`), `epoch`, `preview`, `delta`, `action`, `reason` |
| `ToolResultEvent<TOutput>` | Fired when an async verb `execute()`, `inspect`, or `confirm` receipt settles under `(epoch, generation)` | `UserMessage` (`tool_result`) | `verb`, `callId`, `epoch`, `status`, `output`, `details`, `partial`, `fenced`, `isError`, `suppressed` |
| `CoreMotorAck<TMeta>` | Emitted when the browser/actuator reports completion via `bus.ackMotor()` | Client execution receipt | `batchSeq`, `epoch`, `completedCount`, `durationMs`, `data` |
| `DuplexSpanRecord` | Collected automatically by `createCausalSpanExtension` | `ResultMessage` usage + OTel trace | `traceId`, `spanId`, `epoch`, `name`, `durationMs`, `status`, `attributes` |

Host runtimes consume the four streaming action stages with a plain `switch` or `if` branch on `update.op`:

```ts
import { DuplexBus } from "@openskydive/duplex-core";

const bus = new DuplexBus<{ text: string }, { kind: string; x?: number; y?: number }>({
  onActionUpdates(updates, epoch) {
    for (const u of updates) {
      if (u.op === "begin" && u.preview) {
        // Before \n arrives: glide the virtual cursor toward the target coordinates
      } else if (u.op === "delta" && u.delta) {
        // Streaming argument characters: type live into the focused input
      } else if (u.op === "ready" && u.action) {
        // \n reached and passed sync pi.on("before_action"): dispatch (possibly rewritten) action
        console.log(`[epoch=${epoch}] dispatch`, u.action);
      } else if (u.op === "cancelled") {
        // Blocked by pi.on("before_action") or cleared mid-line by steer (epoch++)
        console.log(`[epoch=${epoch}] cancelled (${u.reason})`);
      }
    }
  },
});
```

---

## 4. Action and verb execution (vs. `Tool execution`)

### Built-in browser line DSL vs. dynamic custom verbs

- **Built-in protocol verbs (`@openskydive/protocol`)**: 34 single-line browser verbs covering pointer/keyboard (`click`, `move`, `double`, `right`, `drag`, `type`, `press`, `scroll`, `select`), navigation (`goto`, `back`, `forward`, `tab`, `wait`, `idle`), and co-browsing overlays (`box`, `circle`, `bg`, `label`, `platter`, `clear`, `confirm`). Each line takes `4-6` tokens, cutting output token volume by `67%-75%` compared with JSON `tool_use` framing.
- **Custom extension verbs (`bus.registerVerb`)**: Extensions register domain verbs (such as `pin`, `cite`, or `reach`) with a one-line `syntax`, optional `ebnfRule`, optional pre-newline `preview`, synchronous `parse`, and optional async `execute(params, ctx)`.

### Parallel vs. sequential execution (inverted default from Claude Agent SDK)

In the Claude Agent SDK, custom tools **default to sequential execution** and opt into concurrency with `readOnlyHint: true`.

On a live voice + screen bus, letting a `400 ms` lookup block subsequent cursor moves or scrolls causes immediate head-of-line stutter. `DuplexBus` therefore inverts the default:

| Path | Configuration | Runtime behavior |
| --- | --- | --- |
| **Fast inline path** | `registerVerb` without `execute` | Emits `ready` immediately on `\n` after `pi.on("before_action")` in `< 0.1 ms` (`click`, `scroll`, `box`). |
| **Slow parallel path (default)** | `execute` with `executionMode: "parallel"` (default) | Starts async work immediately on `\n` without blocking subsequent lines; streams updates via `ctx.emitProgress()`. Ideal for lookups and independent side effects. |
| **Slow per-verb sequential path** | `execute` with `executionMode: "sequential"` | Queues invocations of that verb in arrival order and automatically drops queued items on `steer` (`epoch++`) or `/reload` (`generation++`). Ideal for ordered file writes. |

---

## 5. Control how the loop runs (vs. `Control how the loop runs`)

### Fences and bounds (replacing `maxTurns`)

Instead of capping discrete turns with `maxTurns`, continuous sessions bound stale actions and context growth with three deterministic mechanisms:

| Mechanism | Layer | What it prevents |
| --- | --- | --- |
| **Monotonic `epoch` fence** | `duplex-core` | Drops late network token chunks and background verb callbacks left over from an interrupted intent |
| **`DisplayFrameFence`** | `protocol` | Rejects coordinate clicks computed against a screenshot that scrolled, resized, or switched tabs before arrival |
| **`TimelineLedger` (`ContextWindowLedger`) watermark** | `duplex-core` / `protocol` | Rolls the sliding multimodal window before prompt growth degrades local GPU TTFT |

### Vocabulary pruning (`setVerbMask` / `setActiveVerbs`)

Small `4B` local models lose accuracy when every tool schema stays active at once. Extensions call composable `ctx.setVerbMask({ allowOnly, unmaskDeferred })` inside `pi.on("percept")` (or hosts call `bus.setActiveVerbs(...)`) to narrow three surfaces at once: the prompt's verb list, the decoder's `EBNF` grammar, and the stream parser's allowed verbs. Any inactive verb emitted by the model is immediately marked `cancelled`.

### Non-blocking guardrails and permission patterns (vs. `permissionMode` & `canUseTool`)

The Claude Agent SDK provides `default`, `acceptEdits`, `plan`, `dontAsk`, `auto`, and `bypassPermissions`, awaiting `canUseTool` when human approval is required. Because awaiting a modal inside a live stream stalls audio and video frames, OpenWebSkydive expresses permissions through synchronous inline hooks:

| Safety goal | Claude Agent SDK mechanism | OpenWebSkydive full-duplex mechanism |
| --- | --- | --- |
| **Sensitive source isolation** | `disallowedTools` / path deny rules | `pi.on("percept")` returns `{ action: "suppress" }` on `chrome://password-manager` or incognito tabs before pixels reach the model, backed by `dom-guardian.ts` refusal on `input[type="password"]` |
| **Read-only co-pilot mode (like `plan`)** | `permissionMode: "plan"` | `/guide` command restricts `ctx.setVerbMask({ allowOnly })` to visual annotations + scrolling and injects a temporary hint via `pi.on("transform_outbound")` without polluting saved history |
| **Human confirmation on risky actions** | `await` inside `PreToolUse` / `canUseTool` | `pi.on("before_action")` synchronously returns `{ action: "rewrite", command: { kind: "confirm", durationMs: 4000, ... } }`, rendering a 4s countdown ring closed via `ToolReceipt` and cancelable by voice or `Esc Esc` |
| **Preventing side effects after rewrite** | Rejected call never invokes tool handler | When `rewrite` changes the action discriminant (`run` -> `confirm_run`), `DuplexBus` **automatically skips the original verb's `execute()`** (overridable via `skipExecute`) |

---

## 6. The context window and three state tiers (vs. `The context window`)

### What consumes context

OpenWebSkydive separates model-visible tokens from extension-internal state so bookkeeping flags never bloat the conversation window:

| Source | Lifecycle | Context & latency impact |
| --- | --- | --- |
| **System prompt & active verb syntax** | Prefix composed via `pi.on("before_prompt")` | Small static prefix; cached in GPU `Prefix-KV` |
| **Viewport keyframe** | Pre-warmed on speech onset; static frames skipped via FNV-1a hash | Encoded while the user is still speaking (`158-398 ms` warm clause TTFT) |
| **Single-call ephemeral tail (`ephemeralTail` / `transform_outbound`)** | Attached to one outbound model call only; **never persisted to history** | Carries frame timestamp, open tab list, UI anchors, and mode tags without breaking `cleanText` KV cache |
| **Rolling window history (`TimelineLedger`)** | Accumulates within the current window up to watermark | Bounded automatically across long sessions |
| **Session virtual filesystem (`VFS`)** | In-memory files (such as `pins.md`) surviving window rollovers | Preserves comparison tables and notes across compactions |
| **Extension journal (`appendEntry`)** | Stored in the session JSONL tree only; **never sent to the model** | **Zero token cost**; replays extension state across `/reload` and restarts |

### Non-stalling rolling compaction (vs. `AutoCompact`)

When `TimelineLedger` (`ContextWindowLedger`) crosses its token/turn watermark (or `/compact` runs), `pi.on("before_compact")` collects concise state summaries from mounted extensions and opens a fresh window without pausing live percept ingestion.

---

## 7. Sessions, in-place reconfigure, and hot reload (vs. `Sessions and continuity`)

1. **In-place reconfiguration (`agent.reconfigure`)**: Updating viewport dimensions, coordinate space, or extension options mutates the running session context in place instead of tearing down `DuplexAgent` and losing `VFS` files or dynamic verbs.
2. **Zero-temp-file hot reload (`/reload` & `generation++`)**: Reloading `.ts` or `.mjs` extensions awaits old `pi.on("session_shutdown")` hooks in LIFO order, aborts old `ctx.signal` handles, and increments `generation++` so late callbacks from unloaded extensions are ignored (or throw `StaleExtensionContextError` if invoked directly).
3. **Zero-token state replay (`appendEntry` / `getEntries`)**: Extensions persist state transitions with `ctx.appendEntry("pin:item", data)` and replay them via `bus.getEntries("pin:item")` (or `initialEntriesJsonl`) on reload or reconnect.

---

## 8. Three-Plane hooks, observers & watch (vs. `Hooks`)

The full 10-step architecture below shows `DuplexBus`'s dual entrypoints, every synchronous `pi.on(...)` valve and microtask `pi.observe(...)` channel, and their exact positions around `Session Live Scope`:

<div align="center">
  <img src="./assets/duplex-agent-loop-en.svg" width="100%" alt="OpenWebSkydive 10-Step Full-Duplex Agent Loop and Hook Sockets" />
</div>

### Three-Plane hook, observer & watch reference table

All runtime `pi.on(...)` hooks run synchronously in the caller's tick (`before_action` is **fail-closed**: throwing or returning a `Promise` throws a `TypeError` and blocks that action). Slow telemetry, logging, and span exporters attach via `pi.observe(...)` or `watch()`:

| Surface | Event / Channel | When it fires | Return contract |
| --- | --- | --- | --- |
| `pi.on` | `"session_start"` | Session startup or after `/reload` mount | Optional `Promise` for async initialization |
| `pi.on` | `"user_input"` | Raw user prompt or `/command` before routing | Sync `{ action: "continue" }`, `{ action: "transform", text }`, or `{ action: "handled", output? }` |
| `pi.on` | `"percept"` | Percept enters the bus (`① -> ②`) | Modified percept, or `{ action: "suppress" }` / `null` to drop |
| `pi.on` | `"before_compact"` | Window watermark rollover or `/compact` (`③`) | Optional summary string carried into the new window |
| `pi.on` | `"before_prompt"` (`"prompt"`) | System prompt prefix composition (`④`) | Updated system prompt string |
| `pi.on` | `"transform_outbound"` | Outbound single-call wire projection (`④`) | Updated payload object, or `null` to cancel call (no `Promise`) |
| `pi.on` | `"before_action"` | Line parser emits `begin`, `delta`, or `ready` (`⑦`) | **Fail-closed**: sync `allow`, `{ action: "block", reason, preempt? }`, or `{ action: "rewrite", command, skipExecute? }` |
| `pi.on` | `"tool_result"` | Async verb, `inspect`, or `confirm` receipt settles (`⑧ -> ⑨`) | Field-by-field `ToolResultPatch` (`output`, `{ suppress: true }` / `{ suppressFeedback: true }`) |
| `pi.on` | `"preempt"` | `steer`, `review_cancelled`, or valve advances `epoch++` | Sync cleanup of extension transient buffers |
| `pi.on` | `"session_shutdown"` | `/reload` or session disposal | `await`-safe LIFO teardown of writers, timers, and handles |
| `pi.observe` | `"percept"`, `"action"`, `"tool_result"`, `"preempt"`, `"motor_ack"`, `"model_switched"`, `"*"` | Detached microtask after the corresponding step | Read-only observer; thrown errors isolated to `observerErrors` |

---

## 9. Put it all together

This zero-dependency TypeScript script combines the core loop concepts into one runnable `@openskydive/duplex-core` session: registering an async `run <cmd>` verb, dropping password-manager pages in `on("percept")`, rewriting `rm -rf` into `confirm_run` in `on("before_action")` (automatically skipping `execute`), preempting a half-typed command with `steer` (`epoch++`), ignoring late chunks from the old `epoch`, and draining a queued `followUp` once `isQuiescent` settles:

```ts
import { DuplexBus, createCausalSpanExtension, defineCoreExtension } from "@openskydive/duplex-core";

type Percept = { text: string; url?: string };
type Action = { kind: string; cmd?: string; durationMs?: number };

const shellGuard = defineCoreExtension<Percept, Action>((pi) => {
  pi.name("demo:shell-guard");

  // 1. Input filter: drop password-manager frames before they reach the model
  pi.on("percept", (percept) => {
    if (percept.url?.startsWith("chrome://password-manager")) return { action: "suppress" };
    return percept;
  });

  // 2. Register a streaming verb with background async execution: run <cmd>
  pi.registerVerb<{ cmd: string }>({
    verb: "run",
    syntax: "run <cmd>",
    parse: (raw) => (raw.trim() ? { action: { kind: "run", cmd: raw.trim() }, params: { cmd: raw.trim() } } : null),
    execute: async ({ cmd }, ctx) => {
      await new Promise((r) => setTimeout(r, 15));
      if (ctx.signal.aborted) return; // Exit immediately on steer (epoch++) or /reload
      ctx.appendEntry("shell:ran", { cmd, epoch: ctx.epoch }); // Zero-token replay ledger
      return { text: `exit=0:${cmd}` };
    },
  });

  // 3. Sync action valve: never await; rewrite destructive commands into countdown confirmation
  pi.on("before_action", (imp) => {
    if (imp.update.op === "ready" && imp.update.action?.cmd?.includes("rm -rf")) {
      return {
        action: "rewrite",
        command: { kind: "confirm_run", cmd: imp.update.action.cmd, durationMs: 4000 },
        reason: "Destructive command requires countdown confirmation",
      }; // Discriminant changed ("run" -> "confirm_run"), so execute() is skipped automatically
    }
  });
});

const spans: string[] = [];
const bus = new DuplexBus<Percept, Action>({
  extensions: [shellGuard, createCausalSpanExtension({ onSpan: (s) => spans.push(s.name) })],
  onFollowUpDrained: (p, epoch) => console.log(`[followUp drained @ epoch=${epoch}]`, p.text),
});

// A. Deliver initial spoken clause (epoch = 1)
bus.coSpeak({ text: "Run unit tests first, then clean temp build files" });

// B. Stream two complete lines plus one uncommitted partial line, and queue a followUp mid-run:
//    Line 1 starts async; Line 2 is rewritten to confirm_run; Line 3 waits in the line buffer
console.log(bus.feed("run pnpm test\nrun rm -rf /tmp/build\nrun curl http://wrong-host"));
bus.followUp({ text: "Summarize test results once everything settles" }); // queued: true

// C. User barges in mid-line: steer bumps epoch to 2, cancels "run curl ...", and aborts epoch 1 effects
console.log("steer ->", bus.steer({ text: "Stop, skip the network call" }, { reason: "voice_barge_in", preserveFollowUps: true }));

// D. Late network chunk from epoch = 1 is dropped at the gate (returns [])
console.log("stale chunk ->", bus.feed("-stale\n", { sourceEpoch: 1 }));

// E. Stream epoch = 2 action and flush; once async work finishes (isQuiescent), followUp drains
bus.feed("run echo fixed\n");
bus.flush();
```

---

## 10. Holistic 7-dimension comparison across the full agent stack

Zooming out from the inner loop to a complete production agent system (compaction funnel, scaffold vs. harness, file-centric memory, flamegraph profiling, background workers, model co-design, and multi-host topology), turn-based Code Agents (Claude Code, OpenClaw `pi-mono`, Codex) map onto full-duplex `OpenWebSkydive` across seven architectural dimensions:

| System dimension | Turn-based Code Agent pattern | Full-duplex `OpenWebSkydive` counterpart |
| --- | --- | --- |
| **1. Multi-stage compaction & sidecar calls** | **Four-stage funnel**: spill oversized tool outputs to disk (`persistToolResult`) -> `Snip/Collapse` -> `Microcompact` (evict stale tool outputs, keep recent N) -> `AutoCompact` (9-section summary + re-attach recent files, active plan, and skills); run session titles and batch summaries on sidecar models. | **Frame dedupe + ephemeral projection + watermark rollover**: FNV-1a drops duplicate frames on ingress; per-frame UI anchors and timestamps ride `ephemeralTail` / `pi.on("transform_outbound")` (**single-call only, protecting `cleanText` Prefix-KV**); `TimelineLedger` + `pi.on("before_compact")` roll windows while `VFS` preserves notes; fast local ASR + pinyin alignment run off the main loop. |
| **2. Scaffold vs. Harness & 6 extension surfaces** | Scaffold exposes declarative `Skill / SlashCommand / Hook / Agent / Tool / Mode / Plugin` surfaces; domain harnesses (such as autonomous experiment loops) combine custom tools with `Stop` hooks to keep iterating. | **`@openskydive/stream` + `duplex-core` + `protocol` act as the Scaffold**: exposing `registerVerb`, `registerCommand`, `registerFlag`, `setVerbMask`, and three-plane `pi.on` / `pi.observe` / `watch()`; single-file `.ts`/`.mjs` extensions (`/reload`) and YAML workflows build domain Harnesses (comparison pinning, read-only co-pilot, form automation). |
| **3. File-centric memory (`files as truth`)** | Keep a concise root [`AGENTS.md`](../AGENTS.md) table-of-contents pointing into `docs/`; persist cross-session `MEMORY.md` indices + typed topic files, extracting memories via background end-of-turn subagents or offline consolidation. | Root [`AGENTS.md`](../AGENTS.md) map + in-session **`VFS`** (`pins.md`) for cross-window working truth + zero-token **`appendEntry`** JSONL journal for extension state replay, scheduling heavy consolidation only when `isQuiescent` is `true`. |
| **4. Observability (OTel, Langfuse & Perfetto)** | OTel traces/metrics/logs (`llm_request`, `tool.blocked_on_user`, `ttft_ms`) exported to Langfuse/LangSmith plus Perfetto timeline JSON (`ui.perfetto.dev`). | `createCausalSpanExtension` records `epoch`-grouped `DuplexSpanRecord` items (`preNewlineHeadStartMs`, `sleepCreditSavedMs`, `fenced`), and built-in **`formatPerfettoTraceJson(spans)`** exports 4-track Chrome / [Perfetto](https://ui.perfetto.dev) timelines with vertical `epoch++` preempt markers. |
| **5. Background workers & always-on assistant mode** | Subagents reuse `query()` with isolated context tables; once switched into **always-on assistant mode**, subagents must be forced asynchronous so they never block the main input queue, reporting back via `<task-notification>`. | **Starts where always-on mode converges**: non-blocking input is the baseline contract. Slow verbs default to `executionMode: "parallel"` in the background, stream updates via `ctx.emitProgress` / `injectPercept`, and drop stale completions automatically via `(epoch, generation)`. |
| **6. Model & Agent co-design** | Aim for the structural sweet spot between unstructured prose and rigid late schemas; delete early RAG crutches in favor of lightweight `grep` as models improve. | **Action sweet spot at `4-6` token line DSL + scoped `EBNF`**, paired with [`design.md`](../design.md) Rule 6 separating **compensating parts** (portal anchor quotas, pinyin repair, removable as small models improve) from **boundary parts** (`vaultShield`, `DisplayFrameFence`, `confirm` ring). |
| **7. `CLI + Server + SDK` topology & Computer Use** | Central `App Server / Harness` serves CLI, desktop, web, and IDEs over a unified protocol; desktop `Computer Use` relies on click-through overlays and global `Esc` abort hotkeys. | Four-layer five-package isomorphic stack: `stream` (L0) -> `duplex-core` (L1) -> `protocol` `HostSessionCoordinator` (L2) drive both **`omni-gateway`** (WS server / CLI / SDK / MCP, L3) and the **Chrome MV3 extension** (`BrowserOmniRuntime` + click-through Shadow DOM overlays + voice / `Esc Esc` `0 ms` `epoch++` abort, L3). |

### 10.1 Compaction funnel vs. ingress split & ephemeral payload

Occasional verbose CLI tool outputs can enter `messages[]` first and get pruned in four stages later; continuous browser frames and dozens of per-frame UI anchors would flood a small model's context within seconds. Splitting static-frame dedupe, single-call `ephemeralTail` (`pi.on("transform_outbound")`) headers, and clean `cleanText` clause history at ingress avoids history bloat upfront:

<div align="center">
  <img src="./assets/ch1-compaction-en.svg" width="100%" alt="Chapter 1: Post-Hoc 4-Stage Compaction vs. Ingress Split & Ephemeral Payload" />
</div>

### 10.2 Agent Scaffold vs. domain Harness composition

Both paradigms separate the reusable base engine (Scaffold) from domain workflows (Harness). In `DuplexBus`, the scaffold centers on streaming line verbs, zero-await synchronous valves, and `generation++`-isolated `.ts` / `.mjs` hot reload:

<div align="center">
  <img src="./assets/ch2-scaffold-harness-en.svg" width="100%" alt="Chapter 2: Agent Scaffold vs. Domain Harness Composition" />
</div>

### 10.3 File-centric memory vs. three-tier stream state

A concise root [`AGENTS.md`](../AGENTS.md) acts as the repository map, while runtime state splits cleanly into single-call `ephemeralTail` (`pi.on("transform_outbound")`) hints, cross-window `VFS` files (`pins.md`), and zero-token `appendEntry` JSONL replay journals consolidated only when `bus.isQuiescent === true`:

<div align="center">
  <img src="./assets/ch3-file-memory-en.svg" width="100%" alt="Chapter 3: File-Centric Memory vs. Three-Tier Stream State" />
</div>

### 10.4 Serial turn waterfall vs. 4-track Perfetto timeline

Without discrete `turn_id` boundaries, `createCausalSpanExtension` and `formatPerfettoTraceJson` (also served live at `GET /api/traces/perfetto` on the gateway) place percepts, pre-newline impulses, async verbs, and browser motor receipts onto four concurrent [Perfetto](https://ui.perfetto.dev) tracks sliced by vertical `epoch++` preempt markers:

<div align="center">
  <img src="./assets/ch4-observability-en.svg" width="100%" alt="Chapter 4: Serial Turn Waterfall vs. 4-Track Concurrent Perfetto Timeline" />
</div>

### 10.5 Always-on `assistantForceAsync` vs. epoch-fenced slow verbs

When a turn-based CLI evolves into an always-on assistant, subagents must be forced asynchronous so they stop blocking the input queue. `DuplexBus` starts with decoupled parallel slow verbs by default and fences late completions against `(epoch, generation)`:

<div align="center">
  <img src="./assets/ch5-async-workers-en.svg" width="100%" alt="Chapter 5: Always-On assistantForceAsync vs. Native Epoch-Fenced Slow Verbs" />
</div>

### 10.6 Model & Harness co-design: sweet spot and subtraction

Single-line `4-6` token verbs with scoped `EBNF` hit the streaming sweet spot between unparsed prose and `113`-token closing-brace JSON, while [`design.md`](../design.md) Rule 6 isolates removable `4B`-model crutches from permanent physical safety boundaries:

<div align="center">
  <img src="./assets/ch6-codesign-en.svg" width="100%" alt="Chapter 6: Model & Harness Co-Design Sweet Spot and Subtraction" />
</div>

### 10.7 `CLI + Server + SDK` topology & click-through Computer Use

An isomorphic `HostSessionCoordinator` powers both `omni-gateway` (WS server, CLI, SDK, MCP) and the Chrome MV3 extension, pairing click-through Shadow DOM overlays with `0 ms` voice and `Esc Esc` preemption:

<div align="center">
  <img src="./assets/ch7-topology-en.svg" width="100%" alt="Chapter 7: CLI + Server + SDK Topology & Click-Through Computer Use" />
</div>

### 10.8 Four slow-action & stale-world backpressure laws (`design.md` Section 4)

In full-duplex execution, new `16 ms` video frames routinely arrive before a `40 ms` pointer glide, a `200 ms` DOM inspection, or a `4000 ms` confirmation ring finishes. OpenWebSkydive enforces four deterministic backpressure laws ([`design.md`](../design.md) Section 4):

<div align="center">
  <img src="./assets/slow-action-backpressure-en.svg" width="100%" alt="Four Slow-Action and Stale-World Backpressure Laws" />
</div>

1. **Law A (In-flight pointer/typing & `#seq` ledger)**: `CdpTabController` runs a bounded single-actor serial queue (max `32` batches -> `queue_full`; conflicting command mid-`LiveTyping` -> `command_before_typing_completed`), while `HostSessionCoordinator` numbers executed lines monotonically (`#41 move 320,240`, `#42 click 320,240`) alongside `Round-trip time` so the model emits `idle` instead of double-clicking within 1 RTT.
2. **Law B (Stale reference frame truncates entire batch)**: When any non-passive command hits `DisplayFrameFence` (`stale_input_context` or `missing_display_picture`), the actuator flushes the **entire remaining batch**, calls `releaseAllHeldInputs()`, and attaches a one-shot recovery warning onto the next outgoing frame header.
3. **Law C (`inspect` single-flight & `450 ms` vision fallback)**: Re-entrant calls return `inspection_pending` immediately; exceeding the `450 ms` deadline returns `inspection_timeout` so the model falls back to live video frames without stalling the queue.
4. **Law D (`confirm` freeze, `review_cancelled` & lag breaker)**: `confirm` freezes downstream commands until approved; pressing `Esc` or speaking an abort phrase emits `review_cancelled` and clears the batch tail; falling `> 15 s` behind live video trips `lag_circuit_breaker`.

---

## Next steps

- **Repository map for agents & contributors**: [`AGENTS.md`](../AGENTS.md)
- **Five-chapter deep dive**: [Full-Duplex Agent Handbook](./README.en.md) ([01. Loop & Five Primitives](./01-from-turns-to-streams.en.md) · [02. Observation & Context](./02-observation-and-context.en.md) · [03. Streaming Line DSL](./03-streaming-actions.en.md) · [04. Extension System](./04-extensions.en.md) · [05. Observability & Evaluation](./05-observability-and-eval.en.md))
- **Architectural invariants & anti-patterns**: [`design.md`](../design.md)
- **Microkernel package reference**: [`packages/duplex-core/README.md`](../packages/duplex-core/README.md)
