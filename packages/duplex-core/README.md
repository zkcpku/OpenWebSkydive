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

<div align="center">
  <img src="../../docs/assets/minimal-example-flow-en.svg" width="100%" alt="Code Anatomy of a Full-Duplex Extension: Streaming Verbs & Zero-Await Rewrite" />
</div>

<details open>
<summary>Copyable TypeScript source</summary>

```ts
import { DuplexBus, defineCoreExtension } from "@openskydive/duplex-core";
type Action = { kind: string; cmd?: string };

const guard = defineCoreExtension<{ text: string }, Action>((bus) => {
  bus.name("demo:guard");

  bus.registerVerb<{ cmd: string }>({
    verb: "run",
    syntax: "run <cmd>",
    parse: (raw) => (raw.trim()
      ? { action: { kind: "run", cmd: raw.trim() }, params: { cmd: raw.trim() } }
      : null),
    execute: async ({ cmd }, ctx) => {
      if (ctx.signal.aborted) return;
      return { text: `done:${cmd}` };
    },
  });

  // Never `await` on the action stream: rewrite risky commands synchronously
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

</details>

Read the full engineering guide in **[docs/README.md](../../docs/README.md)** ([English](../../docs/README.en.md)) and **[design.md](../../design.md)**.
