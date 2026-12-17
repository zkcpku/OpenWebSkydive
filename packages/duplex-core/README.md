# `@openskydive/duplex-core`

Zero-dependency, domain-agnostic **Full-Duplex Agent Kernel** (`DuplexBus`, `DuplexKernelEngine`, `PrefixVerbStreamParser`, `defineCoreExtension`) — designed from first principles as the full-duplex counterpart to [`@mariozechner/pi-agent-core`](https://github.com/badlogic/pi-mono) across browser automation, robotics kinematics, and real-time voice coding agents.

## Why Full-Duplex Models Need a Different Agent Kernel

Half-duplex ReAct agents (`pi`, Claude Code, OpenAI tool loops) revolve around an outer turn-switching loop (`while (hasToolCalls)`) and JSON `tool_call` serialization. Native full-duplex Omni models (`MiniCPM-o 4.5`, `Qwen3-Omni`, `Gemini Live`, `GPT-Realtime`) already internalize simultaneous listening, speaking, and learned silence (`idle` / `.`), inverting four core assumptions:

1. **Outer Loop $\to$ Concurrent Sensory-Motor Bus (`DuplexBus<TPercept, TAction>`) & Phase-Aware Delivery Triad (`coSpeak` / `steer` / `followUp` + `ctx.deliveryMode` / `ctx.isQuiescent` + `bus.onModelPayload`)**: `ingest(percept)` / `coSpeak(percept)` on $S_{\text{in}}(t)$ runs concurrently with `feed(tokenChunk)` on $S_{\text{out}}(t)$ without throwing `"already processing"`, `steer()` provides `0 ms` `epoch++` corrective preemption, `followUp()` waits across stream + async effects + TTFT for `isQuiescent`, and `onModelPayload` projects ephemeral outbound wire packets in `< 0.5 ms` without polluting persistent state.
2. **JSON Tool Calls $\to$ Prefix-Verb & Harmonic Streaming DSL (`PrefixVerbStreamParser`)**: 1-token harmonic short-verbs (`r420,180`, `t const x = 42;`, `.`) and multi-arg verbs (`pin 320,480 : note`) dispatched via zero-regex $O(1)$ slice scanning (`> 2M–4.6M lines/s`), emitting pre-newline `begin` previews and character-by-character `delta` chunks *before* `\n` arrives.
3. **`await on("tool_call")` $\to$ Time-Tiered Extension Primitives (`defineCoreExtension`)**:
   - `bus.onPercept`: `< 1 ms` synchronous afferent filter/reflex (`return null` short-circuits locally in `0 ms`; `ctx.emitDsl` drives actuators without an LLM round-trip).
   - `bus.onImpulse`: **`< 0.1 ms` strictly synchronous efferent valve** (returning a `Promise` throws `TypeError`; runtime exceptions fail-closed per action). Uses **Action Transmutation** (`rewrite`) to turn risky instantaneous actions into safe temporal/clamped actions without stalling token generation.
   - `bus.onVerbResult` + `ctx.emitProgress`: sequential feedback patching/suppression/error recovery (`pi` `tool_result` + `onUpdate` counterparts).
   - `bus.tap(channel | "*", fn)` + `bus.ackMotor(...)`: `queueMicrotask`-detached, fault-isolated side-channel observer (`percept`, `impulse`, `preempt`, `effect`, and proprioceptive `motor_ack` actuator receipts with `0 ms` backpressure).
   - `bus.registerVerb` / `ctx.registerVerb` + `bus.setActiveVerbs`: 1-line DSL verb registration with alias-aware first-mounted conflict precedence (`verbConflicts`), `executionMode: "parallel" | "sequential"`, `0 ms` `ctx.signal: AbortSignal`, and dynamic EBNF/prompt composition.
   - `bus.appendEntry` / `bus.getEntries` (`initialEntriesJsonl`), `ctx.hasUI` / `ctx.ui`, `bus.registerCommand`, `bus.registerFlag` / `bus.getFlag`, `bus.onCompact`, & `bus.onDispose`: zero-prompt-token event-sourced state replay across `/reload`, mode-adaptive UI facade, interactive slash commands (`/cmd:1` collision disambiguation), typed CLI/runtime flags (`flagConflicts` diagnostics), zero-blocking window compaction, and LIFO teardown.
4. **Turn ID $\to$ Dual Monotonic Fencing (`epoch` × `generation`)**: `preempt()` atomically advances `epoch++` to fence stale tokens/effects on barge-in, while `reloadExtensions()` advances `generation++` (`pi /reload` parity) without dropping live state.

See **[docs/DUPLEX_AGENT_PARADIGM.md](../../docs/DUPLEX_AGENT_PARADIGM.md)** ([English](../../docs/DUPLEX_AGENT_PARADIGM.en.md)) for the complete architectural essay.
