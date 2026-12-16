# `@openskydive/duplex-core`

Minimal, zero-dependency, domain-agnostic **Full-Duplex Agent Kernel** (~400 lines of TypeScript) — designed from first principles as the full-duplex counterpart to [`@mariozechner/pi-agent-core`](https://github.com/badlogic/pi-mono).

## Why Full-Duplex Models Need a Different Agent Kernel

Half-duplex ReAct agents (`pi`, Claude Code, OpenAI tool loops) revolve around an outer turn-switching loop (`while (hasToolCalls)`) and JSON `tool_call` serialization. Native full-duplex Omni models (`MiniCPM-o 4.5`, `Qwen3-Omni`, `Gemini Live`, `GPT-Realtime`) already internalize simultaneous listening, speaking, and learned silence (`idle` / `.`), inverting four core assumptions:

1. **Outer Loop $\to$ Concurrent Sensory-Motor Bus (`DuplexBus<TPercept, TAction>`)**: `ingest(percept)` on $S_{\text{in}}(t)$ runs concurrently with `feed(tokenChunk)` on $S_{\text{out}}(t)$ with zero turn-switching state machine.
2. **JSON Tool Calls $\to$ Prefix-Verb Streaming DSL (`PrefixVerbStreamParser`)**: 3–6 token single-line verbs (`reach 240,180,90`, `pin 320,480 : note`, `t const x = 42;`, `.`) dispatched via $O(1)$ verb-table lookup (`> 1M lines/s`), emitting pre-newline `begin` previews and character-by-character `delta` chunks *before* `\n` arrives.
3. **`await on("tool_call")` $\to$ Time-Tiered Extension Primitives (`defineCoreExtension`)**:
   - `bus.onPercept`: `< 1 ms` synchronous afferent filter/reflex (`return null` short-circuits locally in `0 ms`).
   - `bus.onImpulse`: **`< 0.1 ms` strictly synchronous efferent valve** (returning a `Promise` throws `TypeError`). Uses **Action Transmutation** (`rewrite`) to turn risky instantaneous actions into safe temporal/clamped actions without stalling token generation.
   - `bus.tap`: `queueMicrotask`-detached, fault-isolated side-channel observer (`0 ms` backpressure).
   - `bus.registerVerb`: 1-line DSL verb extension composing parser, prompt guidelines, EBNF grammar, and epoch-fenced async feedback.
4. **Turn ID $\to$ Monotonic Causal Epoch (`bus.epoch` + `bus.preempt()`)**: Barge-in atomically advances `epoch++`, cancelling partial lines and fencing stale tokens and late async callbacks.

See **[docs/DUPLEX_AGENT_PARADIGM.md](../../docs/DUPLEX_AGENT_PARADIGM.md)** for the complete architectural essay.
