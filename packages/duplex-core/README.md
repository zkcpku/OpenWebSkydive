# `@openskydive/duplex-core`

Zero-dependency, domain-agnostic **Full-Duplex Agent Microkernel** — built as the continuous-stream counterpart to [`@mariozechner/pi-agent-core`](https://github.com/badlogic/pi-mono) for browser co-browsing, voice-guided coding, and robotics control.

## Module Layout

| File | Responsibility |
| :--- | :--- |
| [`src/types.ts`](./src/types.ts) | Core interfaces, delivery modes (`co-speech` / `interrupt` / `follow-up`), and unified `bus.on(event, handler)` socket types |
| [`src/stream-parser.ts`](./src/stream-parser.ts) | `PrefixVerbStreamParser`: zero-regex character-code line parser (`begin` → `delta` → `ready` → `cancelled`), `<think>` lookahead stripping, `CRLF` folding, and UTF-16 surrogate guard |
| [`src/kernel.ts`](./src/kernel.ts) | `DuplexKernelEngine`: monotonic `epoch` & `/reload` `generation` fences, `isQuiescent` follow-up scheduler, verb ownership & `sequential` queues, `appendEntry` journal, and fault-isolated `tap` dispatch |
| [`src/bus.ts`](./src/bus.ts) | `DuplexBus<TPercept, TAction, TPreview>`: domain-agnostic full-duplex event bus combining the kernel, stream parser, prompt builder, and EBNF composer |
| [`src/spans.ts`](./src/spans.ts) | `createCoreSpanExtension`: vendor-neutral `DuplexSpanRecord` collector rooted at `epoch` |

## Minimal Example

```ts
import { DuplexBus, defineCoreExtension } from "@openskydive/duplex-core";

const guard = defineCoreExtension<{ text: string }, { kind: string; cmd?: string }>((bus) => {
  bus.name("demo:guard");

  bus.registerVerb<{ cmd: string }>({
    verb: "run",
    syntax: "run <cmd>",
    parse: (raw) => (raw.trim() ? { action: { kind: "run", cmd: raw.trim() }, params: { cmd: raw.trim() } } : null),
    execute: async ({ cmd }, ctx) => {
      if (ctx.signal.aborted) return;
      return { text: `done:${cmd}` };
    },
  });

  // Never `await` on the action stream: rewrite risky commands synchronously instead
  bus.on("action", (imp) => {
    if (imp.update.op === "ready" && imp.update.action?.cmd?.includes("rm -rf")) {
      return {
        action: "rewrite",
        command: { kind: "confirm_run", cmd: imp.update.action.cmd },
        reason: "Destructive shell command requires confirmation",
      };
    }
  });
});

const bus = new DuplexBus({ extensions: [guard] });
bus.feed("run echo ok\nrun rm -rf /tmp/demo\n");
```

<div align="center">
  <img src="../../docs/assets/minimal-example-flow-en.svg" width="100%" alt="Minimal Example Walkthrough: How Two Streamed Lines Flow Through DuplexBus" />
</div>

1. **Line-Incremental Parsing (`\n` Safe Point)**: `bus.feed(...)` accepts arbitrary token chunks and commits `{ op: "ready" }` as soon as each `\n` arrives — without waiting for closing JSON braces.
2. **Path ① — Safe Fast Path (`run echo ok`)**: `bus.on("action")` returns `void` synchronously (`< 0.01 ms`); `run.execute` runs asynchronously in the background (bound to `ctx.signal`) and re-injects `{ text: "done:echo ok" }` into the input stream if `epoch` has not advanced.
3. **Path ② — Synchronous Action Rewrite (`run rm -rf /tmp/demo`)**: Instead of `await`-stalling the live stream on a confirmation dialog, `bus.on("action")` synchronously rewrites `kind: "run"` → `kind: "confirm_run"`. Because `kind` changed, `DuplexBus` **automatically skips `run.execute`** (`rm -rf` never runs) while emitting `confirm_run` downstream with zero backpressure.

Read the full engineering guide in **[docs/README.md](../../docs/README.md)** ([English](../../docs/README.en.md)) and **[design.md](../../design.md)**.
