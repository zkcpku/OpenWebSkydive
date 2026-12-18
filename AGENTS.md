# AGENTS.md

Repository map for coding agents and contributors working in `OpenWebSkydive`. Treat this file as a table of contents: read the linked source-of-truth documents before modifying kernel, protocol, or extension code.

## 1. Architecture & Design Sources of Truth

- **[`design.md`](./design.md)**: Full-duplex agent system model, 1x bootstrap + 3-lane decoupled topology, 3-tier context lifecycle (`<= 32 KiB` application context, per-frame `on("payload")` header with `#seq` confirmed ledger, optimistic-revision `VFS`), 4 slow-action & stale-world backpressure laws, triple orthogonal fencing, four-layer package boundaries, and code-review redlines.
- **[`docs/agent-loop.md`](./docs/agent-loop.md)** ([English](./docs/agent-loop.en.md)): Single-page reference on how the full-duplex agent loop works (`epoch` fencing, 3-lane decoupled transport, 4 slow-action backpressure laws, streaming action stages, non-blocking guardrails, three state tiers, `bus.on` hooks, `bus.tap` observers, and 7-dimension comparison with turn-based Code Agents).
- **[`docs/README.md`](./docs/README.md)** ([English](./docs/README.en.md)): Five-chapter engineering handbook:
  - [`docs/01-from-turns-to-streams.md`](./docs/01-from-turns-to-streams.md) ([English](./docs/01-from-turns-to-streams.en.md)): Loop anatomy, `epoch`, `coSpeak` / `steer` / `followUp`, `isQuiescent`, and five control primitives.
  - [`docs/02-observation-and-context.md`](./docs/02-observation-and-context.md) ([English](./docs/02-observation-and-context.en.md)): FNV-1a static-frame dedupe, `norm1000` coordinate math, `DisplayFrameFence`, `vaultShield`, `VFS`, and `ContextLedger` compaction.
  - [`docs/03-streaming-actions.md`](./docs/03-streaming-actions.md) ([English](./docs/03-streaming-actions.en.md)): 34-verb single-line DSL, pre-newline `begin` / `delta`, `<think>` stripping, and `setActiveVerbs` EBNF pruning.
  - [`docs/04-extensions.md`](./docs/04-extensions.md) ([English](./docs/04-extensions.en.md)): Unified `bus.on(event, handler)` sockets, `rewrite` to `confirm 4000`, `registerVerb`, `appendEntry`, and `.ts` / `.mjs` hot `/reload`.
  - [`docs/05-observability-and-eval.md`](./docs/05-observability-and-eval.md) ([English](./docs/05-observability-and-eval.en.md)): `DuplexSpanRecord`, Perfetto trace export (`formatPerfettoTraceJson`, `GET /api/traces/perfetto`), Chrome `motor_ack`, and real Chromium DOM evaluation.
- **[`docs/SOURCES.md`](./docs/SOURCES.md)** ([English](./docs/SOURCES.en.md)) & **[`docs/GLOSSARY.md`](./docs/GLOSSARY.md)** ([English](./docs/GLOSSARY.en.md)): Exact mechanism-to-file index and terminology rules.
- **[`SECURITY.md`](./SECURITY.md)**: Password/incognito vault shield and two-stage destructive action gate.

## 2. Four-Layer Package Boundaries

1. **`L0` [`packages/duplex-core`](./packages/duplex-core)**: Zero-dependency, domain-agnostic full-duplex microkernel (`DuplexBus`, `DuplexKernelEngine`, `PrefixVerbStreamParser`, `DuplexSpanRecord`, `formatPerfettoTraceJson`). Never import DOM, pixel coordinates, HTTP/WS, or browser concepts here.
2. **`L1` [`packages/protocol`](./packages/protocol)**: Isomorphic browser agent protocol (`DuplexAgent`, `HostSessionCoordinator`, 34 line verbs, `norm1000`, `DisplayFrameFence`, `VFS`, `ContextLedger`, shared host/standard extensions). Must run identically in Node.js and browser MV3 sidepanel without Node-only built-ins.
3. **`L2` [`packages/omni-gateway`](./packages/omni-gateway)**: Server/CLI/SDK/MCP runtime (`SkydiveGatewaySession`, `.ts`/`.mjs` hot loader, provider adapters, YAML workflows). Do not duplicate session state machines or safety regexes that belong in `packages/protocol`.
4. **`L3` [`packages/chrome-extension`](./packages/chrome-extension)**: Chrome MV3 extension (`DirectOmniSession`, CDP input & screenshot, 9-step AX tree & stratified UI grounding, click-through Shadow DOM overlays, `confirm` countdown ring, `Esc Esc` abort). Share session orchestration via `HostSessionCoordinator`.

## 3. Non-Negotiable Coding Rules

- **Choose the smallest surface first**: Prompt -> YAML workflow -> single-file extension (`examples/extensions/`) -> `protocol` -> `duplex-core`.
- **Never `await` on synchronous bus sockets**: `bus.on("input" | "prompt" | "payload" | "action" | "verb_result" | "compact" | "preempt")` must return synchronously (`< 1 ms`). Put async I/O inside `registerVerb.execute(params, ctx)` (honoring `ctx.signal`) or detached `bus.tap(...)`.
- **Rewrite instead of blocking on modals**: Intercept risky commands in `bus.on("action")` with `{ action: "rewrite", command: { kind: "confirm", ... } }`; never suspend the stream waiting for human input.
- **Keep three state tiers separate**: Per-call temporary hints use `bus.on("payload")`; cross-window notes use `VFS`; extension internal replay state uses zero-token `appendEntry` / `getEntries`.
- **Reconfigure in place**: Prefer `agent.reconfigure(...)` over tearing down and recreating `DuplexAgent`; isolate `/reload` via `generation++` and LIFO `bus.on("dispose")`.

## 4. Fast Verification Commands

```bash
pnpm build          # Build all 4 workspace packages
pnpm test           # Run unit & integration suites across duplex-core, protocol, omni-gateway, chrome-extension
pnpm demo:duplex    # Run zero-GPU microkernel walkthrough (line parser, rewrite, preempt, tap isolation)
pnpm eval:fast      # Run protocol microbenchmarks + 6 real headless Chromium MV3 tasks (~5s)
```
