# Chapter 1. From Turns to Streams: Loop & Five Primitives

[简体中文](./01-from-turns-to-streams.md) | **English**

> **Reading path**: Start with the three stalls that break turn-based loops on live voice and moving screens (1.1), unpack the minimal full-duplex bus and `epoch` counter (1.2), compare the three runtime delivery modes (1.3), examine what cancellation and preemption can and cannot undo (1.4), and ground the whole chapter in five reusable control primitives (1.5).

---

## 1.1 Turn-taking is a convention, not a law of physics

A minimal CLI coding agent usually runs two nested `while` loops: an outer loop waiting for user input, and an inner loop calling the model, executing tools, and feeding tool results back until no tool call remains. [`pi`](https://github.com/badlogic/pi-mono) demonstrates how clean that structure is in a terminal: nothing moves until you press Enter, and files rarely rewrite themselves while a tool runs.

Return to our running shopping scenario: your microphone is open while you scroll a laptop store and say, *"Scroll down a bit, pin any 16GB model at a good price, and check the weight too."* A turn-based loop stalls in three places:

1. **Waiting for end-of-utterance (`Turn-EOS` wait)**: Humans naturally pause for `200 ms` between clauses to watch the page react. Waiting `700-800 ms` of silence before encoding the screenshot leaves the local GPU idle while you speak, then adds a cold vision-encoding delay after you finish.
2. **Waiting for the closing brace (JSON framing wait)**: Even after the model decides to click `(420, 310)`, emitting `{"name":"click","arguments":{"x":420,"y":310}}` forces the host to wait for the final `}` before parsing coordinates. On a local 4B model, twenty framing tokens cost hundreds of milliseconds.
3. **Waiting on `await` inside hooks (`await` stall)**: Turn-based extensions routinely call `await confirm("Click this button?")` inside a `tool_call` hook. Suspending a CLI loop is harmless; suspending a live audio/video consumer backs up incoming speech frames, viewport frames, and streaming tokens together.

<div align="center">
  <img src="./assets/duplex-paradigm-en.svg" width="100%" alt="Turn-Based Loop vs. Full-Duplex Stream Bus" />
</div>

Dropping the assumption that the world freezes between turns changes the harness contract: instead of slicing turns, the harness coordinates **two concurrent streams**, sending observations upstream (speech clauses, keyframes, execution receipts) while consuming actions downstream (cursor flight, clicks, live typing, overlays, or explicit silence).

---

## 1.2 Minimal anatomy of the full-duplex bus

**[Built-in]** OpenWebSkydive extracts the domain-agnostic skeleton of those two streams into zero-dependency [`@openskydive/duplex-core`](../packages/duplex-core/src/index.ts); browser-specific [`DuplexAgent`](../packages/protocol/src/duplex-agent.ts) is one domain harness mounted on top of it.

Stripped of TypeScript types, the inner engine fits in twenty lines:

```js
// Simplified from packages/duplex-core/src/bus.ts & kernel.ts
class DuplexBus {
  epoch = 1; // Monotonic integer counter; increments by 1 on every preemption

  // 1. Observation stream: environmental changes enter anytime and pass sync filters
  ingest(percept) {
    const clean = this.runInputFilters(percept, this.epoch);
    if (clean === null) return; // Drop password vaults or static duplicate frames
    this.sendToModel(clean);
  }

  // 2. Action stream: parse each token chunk incrementally without waiting for EOS
  feed(tokenChunk, sourceEpoch = this.epoch) {
    if (sourceEpoch < this.epoch) return []; // Drop late chunks from stale epochs
    for (const item of this.parser.feed(tokenChunk, this.epoch)) {
      const checked = this.runActionGuards(item); // Sync guard: allow, block, or rewrite
      if (checked) this.dispatchToEnvironment(checked);
    }
  }
}
```

One state variable carries the entire causal contract: **`epoch`**.

Turn-based agents rely on `turn_id` to group messages. In a continuous stream where you speak while the cursor moves, discrete turns disappear, yet the harness still has to answer a critical question: **"Does the click arriving at the browser right now still reflect valid intent?"**

`epoch` answers that question. As long as you add compatible details while the page scrolls, `epoch` stays unchanged. The instant you say *"No, stop"* or switch into a password vault tab, the kernel increments `epoch` by `1`. Partial lines in the parser buffer, delayed network chunks, and background async completions carrying `sourceEpoch < current epoch` are discarded at the gate.

When the model sees a new frame or partial clause and decides no action is warranted yet, it emits a single character `.` (`idle`) for **explicit silence**: acknowledging the observation while continuing to listen.

---

## 1.3 Three delivery modes when new input arrives mid-stream

Suppose you speak again while the agent is scrolling through laptops. Queueing everything until completion feels sluggish; aborting everything on a harmless side note feels brittle.

**[Built-in]** [`DuplexKernelEngine.deliverIntent`](../packages/duplex-core/src/kernel.ts) routes runtime input through three explicit delivery modes:

```mermaid
flowchart LR
  In["Runtime Input Arrives"] --> Mode{"Delivery Mode?"}
  Mode -->|"coSpeak (concurrent)"| Co["Keep current epoch<br/>Merge directly into stream"]
  Mode -->|"steer (0ms preempt)"| St["Increment epoch++ immediately<br/>Cancel partial line & in-flight work"]
  Mode -->|"followUp (after settle)"| Idle{"Currently isQuiescent?"}
  Idle -->|"Yes"| Now["Deliver immediately"]
  Idle -->|"No"| Queue["Enqueue until stream &<br/>async verbs settle"]
```

| Mode | Example in the shopping scenario | Effect on `epoch` & in-flight actions | Difference vs. `pi` |
| :--- | :--- | :--- | :--- |
| **`coSpeak`** | Mid-scroll side note: *"Check the weight too"* | `epoch` **unchanged**; scrolling continues uninterrupted | Not present in `pi` (turn-based loops cannot merge mid-decode) |
| **`steer`** | Cursor drifts toward an ad: *"No, the one on the right!"* | **Immediate `epoch++`**; cancels partial line and aborts stale work in `0 ms` | `pi`'s `steer` waits for the current tool batch to finish |
| **`followUp`** | `/followup Summarize the pinned models in 3 bullets when done` | Queued until output stream and async verbs settle (`isQuiescent`) | Matches `pi`'s `followUp` semantics |

A subtle detail matters here: **what defines `isQuiescent`?**

Checking only whether the line parser buffer is empty creates two race windows: first, the TTFT gap right after sending a model request before the first token arrives; second, the window after the model emits `pin 320,480 : Air\n.` while `pin`'s async handler is still writing notes. [`kernel.ts`](../packages/duplex-core/src/kernel.ts) checks all four conditions together:

```ts
// packages/duplex-core/src/kernel.ts
isQuiescent(parserHasPendingLine: boolean): boolean {
  return (
    !this.streamActive &&        // Model is not actively decoding tokens
    !this.awaitingTurn &&        // No outbound request waiting for first token
    !parserHasPendingLine &&     // Parser buffer holds no uncommitted partial line
    this.inFlightEffects === 0   // Zero background async verbs still running
  );
}
```

When an unpreserved `steer` preemption fires, queued `followUp` items from the old plan are cleared and returned in `discardedFollowUps` by default, preventing stale wrap-up steps from running after a change of direction.

---

## 1.4 What cancellation and preemption can and cannot do

What actually happens in code when you say *"Stop"*?

1. **[Built-in] Zero-round-trip voice abort reflex**: [`bargeInReflexExtension`](../packages/protocol/src/duplex-extensions.ts) inspects incoming transcripts inside `pi.on("percept")`. Matching phrases such as `"stop"`, `"cancel"`, `"不对"`, or `"停一下"` ([`isSemanticAbortUtterance`](../packages/protocol/src/co-speech.ts)) calls `ctx.preempt(...)` immediately without waiting for an LLM round-trip.
2. **[Built-in] Partial-line cancellation & `AbortSignal`**: The stream parser drops uncommitted characters and emits `op: "cancelled"`; in-flight async verbs receive `ctx.signal.aborted === true`; [`cdp-controller.ts`](../packages/chrome-extension/src/cdp-controller.ts) halts pending browser `wait` timers and live-typing queues.
3. **[Built-in] Visual KV warmup while you speak**: On `speech_started`, the local runtime pre-encodes the current viewport into the vision KV cache; when `CoSpeechClauseDetector` slices a `200 ms` prosodic pause, decoding starts against the warm cache (`158-398 ms` warm TTFT on the local 4B model).

**[Boundary]** Cancellation stops **actions not yet committed to the outside world**, not external side effects already executed:

- If the model has only emitted `c420,` (before `\n`), preemption prevents the click completely.
- If a checkout click was rewritten into a 4-second `confirm 4000` countdown ring (Chapter 4), speaking *"Stop"* or pressing `Esc` within those 4 seconds cancels the click cleanly.
- **[Boundary]** Once a raw click has already been dispatched via Chrome CDP and the page has sent a non-idempotent `POST /api/pay` request, neither `AbortSignal` nor `epoch++` can roll back the remote server. Destructive actions must be gated *before* actuation or backed by server-side idempotency/undo APIs.

---

## 1.5 Five reusable control primitives

Following Chapter 6 of `pi-agent-book`, live voice, browser control, background workers, and robotics share **five underlying control primitives**:

| Primitive | Core question | Implementation in OpenWebSkydive | Marker |
| :--- | :--- | :--- | :--- |
| **1. Wakeup** | How do external changes trigger work without busy-polling or dead air? | Speech-onset KV warmup + `200 ms` clause slicing (`CoSpeechClauseDetector`) | [Built-in] |
| **2. Safe Point** | Where can new input or tool switches land without tearing an action in half? | Newline `\n` boundaries for actions; `isQuiescent` for `followUp` drain | [Built-in] |
| **3. Cancel** | How do in-flight waits, typing queues, or HTTP calls stop promptly? | `ctx.signal` (`AbortSignal`), parser `cancelled` op, extension `nack_cancel` | [Built-in] / [Boundary] |
| **4. Preempt** | How do late remnants from superseded plans expire automatically? | Monotonic `epoch++` + `DisplayFrameFence` frame retirement | [Built-in] |
| **5. Fast/Slow Split** | How do sub-millisecond safety reflexes avoid waiting on `300 ms` VLM inference? | Fast path: sync `pi.on("percept")`, `< 0.1 ms` `pi.on("before_action")`, pre-`\n` cursor flight; Slow path: VLM inference & async `execute` | [Built-in] / [Extension] |

When turn-based coding agents add an always-on assistant mode, they hit the same non-blocking constraint and must force subagents asynchronous; `DuplexBus` starts with background parallel slow verbs as the default contract and gates completions on `(epoch, generation)`:

<div align="center">
  <img src="./assets/ch5-async-workers-en.svg" width="100%" alt="Always-On assistantForceAsync vs. Native Epoch-Fenced Slow Verbs" />
</div>

---

## 1.6 Wire topology: bootstrap once + three-lane decoupled runtime

In [`design.md`](../design.md) Section 2, a live session separates one-time session negotiation (`session.bootstrap`) from three decoupled runtime lanes:

1. **One-time bootstrap (`session.bootstrap`)**: Sends `reasoningEffort`, idempotent `submissionId`, pre-handshake `elapsedCreditMs` (deducted from the first `sleep`), client `capabilities` (`previews`, `canvases`, `ink`, `inspect`, `frameTelemetry`), the `<= 32 KiB` application context block, and optimistic-revision `stateSnapshot`. The bootstrap response establishes the channel without carrying model replies.
2. **Three decoupled runtime lanes**:
   - **Percept lane**: Live frames (`captureTs`, `tabGeneration`) and voice clauses stream continuously; fresh video frames serve directly as the visual outcome of prior actions.
   - **Streaming action lane**: Browser commands stream as `begin -> delta -> ready / cancelled` bound to `inputFrameCaptureTs`, while session-memory verbs (`task`, `vfs`, `context`, `history`) execute synchronously in `HostSessionCoordinator` memory without a client round-trip.
   - **Lightweight receipt lane**: `computer.command.results` reports only `#seq` completed lines, cursor position, held modifiers, and any `truncatedReason`, **never bundling screenshots** onto the control channel.

---

## Key takeaways

1. Turn-based loops stall on end-of-utterance, closing JSON braces, and `await` inside hooks; full-duplex replaces the turn lock with concurrent observation and action streams.
2. Monotonic `epoch` replaces discrete `turn_id`: incrementing `epoch` on preemption fences partial lines, delayed chunks, and stale async callbacks at the gate.
3. Runtime input splits into `coSpeak` (concurrent refinement), `steer` (`0 ms` `epoch++` preemption), and `followUp` (queued until `isQuiescent`).
4. Cancellation halts pending local actions, not remote non-idempotent side effects; high-risk actions require pre-actuation rewrite gates.

---

Next: [Chapter 2. Observation & Context: Watching Changes, Coordinates & Windows](./02-observation-and-context.en.md) · [Back to Index](./README.en.md)
