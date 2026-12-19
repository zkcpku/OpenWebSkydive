# Glossary

[简体中文](./GLOSSARY.md) | **English**

| Term | Meaning in this handbook |
| :--- | :--- |
| **Agent** | A closed-loop system combining a model, context state, and action interfaces to observe an environment, act, and observe resulting changes. |
| **Harness** | The host runtime around the model responsible for streaming audio/frames, parsing DSL actions, enforcing safety fences, and managing extensions (`@openskydive/stream`, `@openskydive/duplex-core`, `@openskydive/protocol`, `@openskydive/omni-gateway`, and `@openskydive/chrome-extension`). |
| **Half-Duplex (Turn-based)** | Alternating execution where the user finishes speaking, the model emits a complete tool call, the host runs the tool, and only then the next turn begins. |
| **Full-Duplex** | Concurrent observation (voice clauses, viewport frames, motor receipts) and actuation (cursor flight, clicks, live typing, overlays, speech) without waiting for the other side to finish. |
| **`epoch`** | Monotonic integer counter replacing `turn_id`. Increments by `1` on every preemption (spoken abort, `steer` override, or vault shield), invalidating partial lines, late network chunks, and async callbacks from older `epoch` values. |
| **`generation`** | Monotonic counter incremented on extension mount and `/reload`, isolating timers or async callbacks leaked by unloaded extension instances. |
| **`coSpeak`** | Concurrent runtime delivery mode that merges follow-on spoken context into the active stream **without incrementing `epoch`** or cancelling in-flight actions. |
| **`steer`** | Preemptive runtime delivery mode that **increments `epoch` in `0 ms`**, cancels uncommitted partial lines, aborts stale async verbs, and takes over immediately. |
| **`followUp`** | Deferred runtime delivery mode queued until the active stream and all background async verbs finish (`isQuiescent === true`). |
| **`isQuiescent`** | Stable idle point where the model is neither streaming nor awaiting TTFT, the parser holds no partial line, and zero async `verb.execute` tasks remain in flight. |
| **Safe Point** | A boundary where new context or verb-mask changes can apply cleanly, such as a `200 ms` prosodic clause pause, a newline `\n`, or `isQuiescent`. |
| **Line DSL** | Compact single-line action format (`click 420,310`, short form `c420,310`, or `t GPU cluster`) delimited by `\n` instead of nested JSON braces. |
| **Explicit Silence (`idle` / `.`)** | Single-character `.` output indicating the model observed the latest frame or clause and intentionally chose not to act yet. |
| **`begin / delta / ready / cancelled`** | Four streaming stages of a single DSL line: pre-newline cursor flight (`begin`), per-character live typing (`delta`), post-newline guarded execution (`ready`), and mid-line abort (`cancelled`). |
| **`norm1000`** | Normalized `0-1000` viewport coordinate space converted into clamped CSS pixels by deterministic host code. |
| **`DisplayFrameFence`** | Freshness fence binding model actions to `inputFrameCaptureTs` and `tabGeneration` so clicks grounded on navigated or scrolled-away frames are dropped. |
| **`pi.on(event, handler)`** | Inline extension surface covering synchronous hot-path events (`"percept"`, `"before_prompt"`, `"transform_outbound"`, `"before_action"`, `"tool_result"`, `"before_compact"`, `"preempt"`) plus `await`-capable `"session_start"` and LIFO `"session_shutdown"`. |
| **Action Rewrite** | Fail-closed synchronous transformation inside `pi.on("before_action")` that replaces a risky command (such as checkout `click`) with a safe alternative (`confirm 4000`) in `< 0.2 ms`, skips the original verb's `execute` side effect, and closes the loop via `ToolReceipt`. |
| **`appendEntry`** | Zero-token JSONL journal entry persisted by extensions to replay modes and UI status across `/reload` and session restores without entering model prompts. |
| **`pi.observe` & `watch()`** | `pi.observe` runs detached microtask observers (`queueMicrotask`) for logging, metrics, and span export with `+0.00 ms` backpressure; `agent.watch()` streams a gapless initial snapshot followed by live deltas for UI panels. |
| **`motor_ack`** | Lightweight physical execution receipt (never bundling screenshots) returned by the Chrome extension after completing a CDP batch, recording `#seq` lines, cursor position, held modifiers, `executionMs`, and `sleepCreditSavedMs`. |
| **`BatchTruncationReason`** | Deterministic backpressure status returned when an actuator flushes remaining commands in a batch (`stale_input_context`, `missing_display_picture`, `review_cancelled`, `queue_full`, `command_before_typing_completed`, or `lag_circuit_breaker`). |
| **Compensating vs. Boundary Parts** | Compensating parts (nav anchor quotas, pinyin repair, EBNF verb pruning) offset small-model limitations and shrink as models improve; boundary parts (`vaultShield`, `DisplayFrameFence`, `epoch++` cancel, `confirm` ring, DOM grading) guard physical/security boundaries permanently. |

[Back to Index](./README.en.md)
