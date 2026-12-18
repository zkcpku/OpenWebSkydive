# Full-Duplex Agent Handbook: From Turns to Streams

**[简体中文](./README.md)** | **English**

**A code-grounded engineering guide to building, extending, and evaluating a voice + screen browser agent that listens, watches, and acts simultaneously.**

Most CLI and chat agents run inside a **turn-based loop**: wait for the user to finish speaking, ask the LLM for a JSON tool call, run the tool, feed the result back, and repeat. [`pi`](https://github.com/badlogic/pi-mono) and [`pi-agent-book`](https://github.com/Dante-dan/pi-agent-book) show how clean that half-duplex design can be when stripped down to minimal primitives.

Connecting a live microphone and a moving browser viewport breaks the turn-based contract in three places: waiting for end-of-utterance wastes speech time, waiting for closing `}` stalls cursor movement and typing, and calling `await` inside a tool hook freezes the live stream.

Following the style of `pi-agent-book`, this handbook avoids abstract formalism and explains how OpenWebSkydive solves real engineering problems in code, marking every mechanism clearly as **[Built-in]**, **[Extension]**, or **[Boundary]**.

## Chapter Map

| Chapter | Core Questions Answered | Key Source Files |
| :--- | :--- | :--- |
| [01. From Turns to Streams: Loop & Five Primitives](./01-from-turns-to-streams.en.md) | Where does turn-based ReAct stall on live voice + screen? How do Wakeup, Safe Point, Cancel, Preempt, and Fast/Slow Split map onto `DuplexKernelEngine`? How do `coSpeak`, `steer`, and `followUp` differ? | [`packages/duplex-core/src/kernel.ts`](../packages/duplex-core/src/kernel.ts), [`packages/duplex-core/src/bus.ts`](../packages/duplex-core/src/bus.ts) |
| [02. Observation & Context: Watching Changes, Coordinates & Windows](./02-observation-and-context.en.md) | How do we catch UI changes without re-encoding static frames? Why convert `0-1000` coordinates in code instead of asking the model to do pixel math? How do `DisplayFrameFence`, `vaultShield`, `VFS`, and `/compact` work? | [`packages/protocol/src/timing.ts`](../packages/protocol/src/timing.ts), [`packages/protocol/src/context-window.ts`](../packages/protocol/src/context-window.ts) |
| [03. Action Space: From JSON Tool Calls to Streaming Line DSL](./03-streaming-actions.en.md) | Why does JSON framing cost `4x` tokens and block pre-newline cursor flight? How do `begin`, `delta`, `ready`, and `cancelled` work across `<think>`, `CRLF`, and UTF-16 surrogates? How does `setActiveVerbs` keep small models focused? | [`packages/duplex-core/src/stream-parser.ts`](../packages/duplex-core/src/stream-parser.ts), [`packages/protocol/src/dsl.ts`](../packages/protocol/src/dsl.ts) |
| [04. Extension System: Putting Rules & Verbs into the Stream](./04-extensions.en.md) | Prompt vs. YAML workflow vs. extension: what is the smallest change? How does the unified `bus.on(event, handler)` socket work, why is `await` forbidden inside `on("action")`, and how do we rewrite risky clicks into `confirm 4000` countdowns? | [`packages/omni-gateway/src/extension-loader.ts`](../packages/omni-gateway/src/extension-loader.ts), [`examples/extensions/`](../examples/extensions/) |
| [05. Observability & Evaluation: Inspect the World, Not Self-Reports](./05-observability-and-eval.en.md) | Without turn IDs, how does monotonic `epoch` tie together `DuplexSpanRecord` traces and Chrome `motor_ack` receipts? How does the same microkernel run browser co-browsing, voice coding, and robot arm clamping? | [`packages/duplex-core/src/spans.ts`](../packages/duplex-core/src/spans.ts), [`benchmarks/run-eval.mjs`](../benchmarks/run-eval.mjs) |

- **[How the Full-Duplex Agent Loop Works (`agent-loop.en.md`)](./agent-loop.en.md)** ([中文](./agent-loop.md)): Single-page SDK loop reference structured side-by-side with the Claude Agent SDK loop guide.
- **[Repository Map (`AGENTS.md`)](../AGENTS.md)**: Concise table-of-contents map of package boundaries, verification commands, and reading paths.
- **[Design Principles (`design.md`)](../design.md)**: Architectural invariants, layer boundaries, and code-review anti-patterns.
- **[Glossary](./GLOSSARY.en.md)**: Quick definitions of terms used across the handbook.
- **[Source Guide](./SOURCES.en.md)**: Jump directly from any mechanism to its exact implementation file and test suite.

## Try It Locally (No GPU Required)

```bash
# Run the microkernel walkthrough: O(1) line parser, pre-newline cursor flight, action rewrite, and tap isolation
pnpm demo:duplex

# Run protocol microbenchmarks + 6 headless Chromium MV3 tasks (~5s)
pnpm eval:fast
```
