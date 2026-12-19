# `@openskydive/duplex-core`

Zero-dependency, domain-agnostic **Full-Duplex Agent Microkernel**, built as the continuous-stream counterpart to [`@mariozechner/pi-agent-core`](https://github.com/badlogic/pi-mono) and the [Claude Agent SDK loop](https://code.claude.com/docs/en/agent-sdk/agent-loop) for browser co-browsing, voice-guided coding, and robotics control.

<div align="center">
  <img src="../../docs/assets/duplex-loop-glance-en.svg" width="100%" alt="Half-Duplex Turn Loop vs. Full-Duplex Stream Loop at a Glance" />
</div>

## Module Layout

| File | Responsibility |
| :--- | :--- |
| [`src/types.ts`](./src/types.ts) | Core interfaces, delivery modes (`co-speech` / `interrupt` / `follow-up`), Composable `VerbMask`, `StaleExtensionContextError`, and Three-Plane `pi.on` + `pi.observe` + `watch()` types |
| [`src/timeline.ts`](./src/timeline.ts) | `TimelineLedger` (`ContextWindowLedger`): sliding token/media window accounting, `truncateUnconfirmedAssistantTail`, `appendEntry` / `getEntries` JSONL journal |
| [`src/stream-parser.ts`](./src/stream-parser.ts) | `PrefixVerbStreamParser`: zero-regex character-code line parser (`begin` → `delta` → `ready` → `cancelled`), `<think>` lookahead & unclosed recovery, `CRLF` folding, and UTF-16 surrogate guard |
| [`src/kernel.ts`](./src/kernel.ts) | `DuplexKernelEngine`: monotonic `epoch` & `/reload` `generation` fences, fail-closed `before_action`, `isQuiescent` follow-up scheduler, Composable `VerbMask`, `await`-safe LIFO `session_shutdown`, and fault-isolated `observe` + `watch()` |
| [`src/bus.ts`](./src/bus.ts) | `DuplexBus<TPercept, TAction, TPreview>`: domain-agnostic full-duplex event bus combining the kernel, stream parser, prompt builder, and EBNF composer |
| [`src/spans.ts`](./src/spans.ts) | `createCausalSpanExtension` & `formatPerfettoTraceJson`: vendor-neutral `DuplexSpanRecord` collector rooted at `epoch` plus Chrome Trace / Perfetto JSON export |

## Minimal Example

<div align="center">
  <img src="../../docs/assets/minimal-example-flow-en.svg" width="100%" alt="Registering a Streaming Verb and Rewriting Risky Commands in 30 Lines" />
</div>

<details open>
<summary>Copyable TypeScript source</summary>

```ts
import { DuplexBus, defineCoreExtension } from "@openskydive/duplex-core";
type Action = { kind: string; cmd?: string };

const guard = defineCoreExtension<{ text: string }, Action>((pi) => {
  pi.name("demo:guard");

  pi.registerVerb<{ cmd: string }>({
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

  // Don't await a prompt on the stream: rewrite risky commands to confirm_run
  pi.on("before_action", (imp) => {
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

Read **[How the Full-Duplex Agent Loop Works](../../docs/agent-loop.en.md)** ([中文](../../docs/agent-loop.md)), the five-chapter engineering handbook in **[docs/README.en.md](../../docs/README.en.md)** ([中文](../../docs/README.md)), and **[design.md](../../design.md)**.
