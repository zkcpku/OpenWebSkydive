# Chapter 3. Action Space: From JSON Tool Calls to Streaming Line DSL

[简体中文](./03-streaming-actions.md) | **English**

> **Reading path**: Measure the real BPE token and framing cost of JSON tool calls on live streams (3.1), tour the single-line verb categories and 1-token short aliases (3.2), trace the four pre- and post-newline action stages (3.3), harden the parser against arbitrary TCP/SSE chunk splits (3.4), and scope active verbs + EBNF grammars dynamically (3.5).

---

## 3.1 Why JSON tool calls hurt real-time actuation

JSON tool calls are convenient for turn-based APIs, but impose two steep penalties on a local 4B full-duplex browser agent:

1. **Heavy BPE framing tax**: Expressing five routine actions (`move`, `click`, `text`, `scroll`, `idle`) in OpenAI `tool_calls` JSON consumes **`113` tokens** on the `Qwen3-VL-4B` tokenizer (`{"type":"function","function":{"name":...,"arguments":"{\"x\":...}"}}`). The equivalent line DSL takes **`28-31` tokens** (`-75.2%`), saving roughly 80 tokens of pure syntax on edge GPUs.
2. **Closing-brace latency**: Typing a 30-character note via `{"name":"type","arguments":{"text":"..."}}` remains invalid JSON until the trailing `"}}` arrives, and ad-hoc partial JSON parsers remain brittle around escaped quotes `\"`.

<div align="center">
  <img src="./assets/dsl-parser-pipeline-en.svg" width="100%" alt="Streaming Line DSL & Character-Code Parser Pipeline" />
</div>

Because almost every browser action is a flat verb plus coordinates or text, OpenWebSkydive follows Unix line discipline: **one action per line, delimited by `\n`.**

---

## 3.2 One line, one action: categories & short aliases

**[Built-in]** [`packages/protocol/src/dsl.ts`](../packages/protocol/src/dsl.ts) defines 34 built-in commands across five groups:

| Group | Standard verb examples | Short aliases | Purpose |
| :--- | :--- | :--- | :--- |
| **Pointer & Scroll** | `move 420,310`, `click 420,310`, `scroll down 480` | `m420,310`, `c420,310`, `s d 480` | Cursor flight, click/double-click/right-click/drag, 4-way scroll |
| **Keyboard & Input** | `text Q4 GPU cluster`, `press Enter`, `hotkey Meta+f` | `t Q4 GPU cluster`, `k Enter` | Live per-character typing, keys, shortcuts, native `<select>` |
| **Navigation & Pacing** | `goto https://...`, `back`, `wait 500`, `idle` | `.` (`idle`) | URL navigation, child-tab return, credit-adjusted wait, explicit silence |
| **Overlays & Confirm** | `box 200,180,640,420 #38bdf8`, `circle`, `label`, `confirm 4000 820,740 : Checkout` | None | Click-through Shadow DOM annotations and countdown confirmation ring |
| **Tasks & VFS** | `task compare : Laptops`, `vfs.append pins.md : ...`, `context.new ...` | None | Spoken task state, in-memory `VFS` edits, proactive window rollover |

Spaceless short forms like `c420,310` align with BPE tokenization: `t Hello` lands its first character on the page at **token #4**, whereas JSON `tool_calls` waits until **token #22**. Multi-line edits use explicit `*** Begin Patch ... *** End Patch` delimiters so single-line actions stay zero-wait.

---

## 3.3 Four stages around the newline (`begin / delta / ready / cancelled`)

**[Built-in]** [`PrefixVerbStreamParser`](../packages/duplex-core/src/stream-parser.ts) emits up to four lifecycle updates for the same line `id`:

```mermaid
stateDiagram-v2
  [*] --> begin : "Coordinates parsed before \\n (e.g. click 420,310)"
  begin --> delta : "Subsequent characters on text commands"
  [*] --> delta : "text command streams from first character"
  begin --> ready : "Newline \\n reached; full line complete"
  delta --> ready : "Newline \\n reached; typing complete"
  begin --> cancelled : "Preempted mid-line (epoch++)"
  delta --> cancelled : "Preempted mid-line (epoch++)"
```

1. **`op: "begin"` (pre-newline cursor flight)**: As soon as `click 420,310` finishes its digits, `preview` maps `(420, 310)` and glides the visual cursor toward the target *before* `\n` is decoded, giving both a latency head start (`preNewlineHeadStartMs`) and visual intent preview. Reversible cursor motion is safe before `\n`; irreversible mouse-down waits for `ready`.
2. **`op: "delta"` (live typing)**: Each decoded character of `t 16GB Air comparison` appends immediately into the focused field.
3. **`op: "ready"` (guarded commit)**: On `\n` (or `flush`), the parsed action enters `pi.on("before_action")` before dispatching to the browser or `verb.execute`.
4. **`op: "cancelled"` (clean rollback)**: Mid-line preemption emits `cancelled` with the same `id` so the UI retracts any preview cursor.

On the browser side ([`cdp-controller.ts`](../packages/chrome-extension/src/cdp-controller.ts)), `CdpTabController` enforces [`design.md`](../design.md) Law A via a bounded single-actor serial queue (max `32` batches -> `queue_full`; conflicting command mid-`LiveTyping` -> `command_before_typing_completed`), paired with `Round-trip time` and monotonic `#seq` entries in `Confirmed commands` (`#41 move 320,240`, `#42 click 320,240`) so the model never double-clicks while a glide is still in flight.

---

## 3.4 Three chunk-boundary hazards in production streams

WebSocket and SSE frames can split at **any byte offset**. **[Built-in]** [`stream-parser.ts`](../packages/duplex-core/src/stream-parser.ts) guards three tricky boundaries and verifies chunk invariance across 1,000 randomized fuzz seeds (1-byte feed vs. random chunks vs. whole buffer):

1. **Cross-chunk `<think>...</think>` stripping**: A 12-character sliding lookahead strips reasoning blocks cleanly even when `<thi` arrives in one packet and `nk>` in the next.
2. **Cross-chunk `CRLF` (`\r\n`) folding**: `pendingCarriageReturn` absorbs a leading `\n` when the previous chunk ended on `\r`, preventing duplicate `ready` events.
3. **UTF-16 surrogate pair guard (`0xD800-0xDBFF`)**: Holds an isolated trailing high surrogate until its low surrogate arrives in the next chunk so Emoji and CJK supplementary characters never corrupt into `U+FFFD` during `delta` typing.

Using character-code range checks instead of regexes on the hot path sustains **2.3M to 4.6M lines/sec** (`0.22-0.43 us/line`) on a single core.

---

## 3.5 Dynamic verb masking (`setActiveVerbs`) & model co-design

Exposing fifty specialized verbs at once dilutes a 4B model's logits. **[Built-in] + [Extension]** Mirroring `pi`'s `setActiveTools`, OpenWebSkydive pairs host `bus.setActiveVerbs(verbs)` and composable extension **`ctx.setVerbMask(...)`** with live EBNF regeneration:

- **Lean default verb set**: Keep core navigation/pointer verbs plus `use <capability>` active by default.
- **Zero-turn URL unmasking**: In [`examples/extensions/deferred-verbs-extension.ts`](../examples/extensions/deferred-verbs-extension.ts), `pi.on("percept")` inspects `frame.url` and calls `ctx.setVerbMask({ unmaskDeferred: ["cite", "tag"] })` in `< 0.05 ms` when entering `arxiv.org` or `scholar.google.com` (composing cleanly with read-only `allowOnly` masks), avoiding an extra `tool_search` turn.
- **Synchronized EBNF grammar**: [`buildEbnfGrammar`](../packages/duplex-core/src/bus.ts) prunes inactive verbs from the constrained decoding grammar while [`design.md`](../design.md) Rule 6 keeps compensating small-model scaffolds separate from permanent permission boundaries:

<div align="center">
  <img src="./assets/ch6-codesign-en.svg" width="100%" alt="Model & Harness Co-Design: Streaming Line DSL Sweet Spot & Subtraction" />
</div>

---

## Key takeaways

1. Replacing JSON tool calls with a single-line verb DSL cuts BPE tokens by `75.2%` and eliminates closing-brace stalls.
2. Four streaming stages (`begin`, `delta`, `ready`, `cancelled`) start reversible cursor motion and live typing before `\n` while keeping side-effectful clicks gated on `ready`.
3. Production stream parsers must stay invariant across `<think>` tags, `CRLF` splits, and UTF-16 surrogate pairs.
4. `setActiveVerbs` keeps both the system prompt and constrained EBNF grammar lean per domain or mode.

---

Previous: [Chapter 2. Observation & Context](./02-observation-and-context.en.md) · Next: [Chapter 4. Extension System](./04-extensions.en.md) · [Back to Index](./README.en.md)
