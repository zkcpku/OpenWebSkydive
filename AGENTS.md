# AGENTS.md

Repository map for coding agents and contributors working in `OpenWebSkydive`. Treat this file as a table of contents: read the linked source-of-truth documents before modifying kernel, protocol, or extension code.

## 1. Architecture & Design Sources of Truth

- **[`design.md`](./design.md)**: Full-duplex agent system model, 1x bootstrap + 3-lane decoupled topology, 3-tier context lifecycle (`<= 32 KiB` application context, KV-cache-preserving `cleanText` + zero-history `ephemeralTail` via `pi.on("transform_outbound")`, optimistic-revision `VFS`), 4 slow-action & stale-world backpressure laws, triple orthogonal fencing, unidirectional four-layer package stack, and code-review redlines.
- **[`docs/agent-loop.md`](./docs/agent-loop.md)** ([English](./docs/agent-loop.en.md)): Single-page reference on how the full-duplex agent loop works (`epoch` fencing, 3-lane decoupled transport, 4 slow-action backpressure laws, streaming action stages, non-blocking guardrails, three state tiers, `pi.on` interception hooks, `pi.observe` / `watch()` observers, and 7-dimension comparison with turn-based Code Agents).
- **[`docs/README.md`](./docs/README.md)** ([English](./docs/README.en.md)): Five-chapter engineering handbook:
  - [`docs/01-from-turns-to-streams.md`](./docs/01-from-turns-to-streams.md) ([English](./docs/01-from-turns-to-streams.en.md)): Loop anatomy, `epoch`, `coSpeak` / `steer` / `followUp`, `isQuiescent`, and five control primitives.
  - [`docs/02-observation-and-context.md`](./docs/02-observation-and-context.md) ([English](./docs/02-observation-and-context.en.md)): FNV-1a static-frame dedupe, `norm1000` coordinate math, `DisplayFrameFence`, `vaultShield`, `VFS`, and `TimelineLedger` compaction.
  - [`docs/03-streaming-actions.md`](./docs/03-streaming-actions.md) ([English](./docs/03-streaming-actions.en.md)): Single-table 34-verb line DSL, pre-newline `begin` / `delta`, `<think>` stripping, and Composable `VerbMask` EBNF pruning.
  - [`docs/04-extensions.md`](./docs/04-extensions.md) ([English](./docs/04-extensions.en.md)): Three-Plane `pi.on(...)` + `pi.observe(...)` + `watch()` API, fail-closed `before_action` rewrite to `confirm 4000`, `registerVerb`, `appendEntry`, and `.ts` / `.mjs` hot `/reload`.
  - [`docs/05-observability-and-eval.md`](./docs/05-observability-and-eval.md) ([English](./docs/05-observability-and-eval.en.md)): `DuplexSpanRecord`, Perfetto trace export (`formatPerfettoTraceJson`, `GET /api/traces/perfetto`), Chrome `motor_ack`, and real Chromium DOM evaluation.
- **[`docs/SOURCES.md`](./docs/SOURCES.md)** ([English](./docs/SOURCES.en.md)) & **[`docs/GLOSSARY.md`](./docs/GLOSSARY.md)** ([English](./docs/GLOSSARY.en.md)): Exact mechanism-to-file index and terminology rules.
- **[`SECURITY.md`](./SECURITY.md)**: Password/incognito vault shield and two-stage destructive action gate.

## 2. Unidirectional Four-Layer Package Boundaries

1. **`L0` [`packages/stream`](./packages/stream)**: Isomorphic full-duplex model stream foundation (`pi-ai` counterpart: `EventStream`, `DuplexProviderPort`, `StreamProviderRegistry` / `registerStreamProvider` / `createStreamProvider`, `CascadedDuplexProvider` with KV-cache-preserving `cleanText` + `ephemeralTail`, latest-frame coalescing & post-click quiet period, `VllmOmniProvider`, `GeminiLiveProvider`, `DashScopeOmniProvider`, `MockDuplexProvider`). Zero DOM or Node-only built-ins.
2. **`L1` [`packages/duplex-core`](./packages/duplex-core)**: Zero-dependency, domain-agnostic full-duplex microkernel (`pi-agent-core` counterpart: `DuplexBus`, `DuplexKernelEngine`, `TimelineLedger`, `PrefixVerbStreamParser`, Three-Plane `pi.on` + `pi.observe` + `watch()`, `user_input` pre-router, `registerShortcut`, non-blocking `ui.setWidget / select / input / confirm`, live `setModel`, Composable `VerbMask`, `StaleExtensionContextError`, `DuplexSpanRecord`, `formatPerfettoTraceJson`). Never import DOM, pixel coordinates, HTTP/WS, or browser concepts here.
3. **`L2` [`packages/protocol`](./packages/protocol)**: Isomorphic browser agent protocol (`DuplexAgent`, `HostSessionCoordinator` with unified `getTransportPort` & `/model` hot-swap, CSP-safe `compileDeclarativeExtension`, single-table `BUILTIN_BROWSER_VERBS`, `norm1000`, `DisplayFrameFence`, `VFS`, closed-loop `ToolReceipt`, shared host/standard extensions). Runs identically in Node.js and Chrome MV3 without Node-only built-ins.
4. **`L3` Hosts ([`packages/omni-gateway`](./packages/omni-gateway) & [`packages/chrome-extension`](./packages/chrome-extension))**:
   - `omni-gateway`: Server/CLI/SDK/MCP runtime (`SkydiveGatewaySession`, zero-temp-file `.ts`/`.mjs` hot loader + `package.json` `"openskydive"` bundle discovery, YAML workflows, authenticated WS control plane).
   - `chrome-extension`: Chrome MV3 extension (`BrowserOmniRuntime` over `@openskydive/stream` + `HostSessionCoordinator`, `/ext import` declarative extension persistence, inline widget & prompt cards, `CdpTabController`, shared `dom-guardian.ts`, click-through Shadow DOM overlays, `confirm` countdown ring + `tool.receipt`, `Esc Esc` abort).

## 3. Non-Negotiable Coding Rules

- **Choose the smallest surface first**: Prompt -> YAML workflow -> single-file extension (`examples/extensions/`) -> `protocol` -> `duplex-core` -> `stream`.
- **Never `await` on synchronous inline hooks**: `pi.on("percept" | "before_prompt" | "transform_outbound" | "before_action" | "tool_result" | "before_compact" | "preempt")` must return synchronously (`< 1 ms`; `before_action` is **Fail-Closed**). Only `session_start` and LIFO `session_shutdown` may `await`. Put runtime async I/O inside `registerVerb.execute(params, ctx)` (honoring `ctx.signal`) or detached `pi.observe(...)`.
- **Rewrite instead of blocking on modals**: Intercept risky commands in `pi.on("before_action")` with `{ action: "rewrite", command: { kind: "confirm", ... } }`; never suspend the stream waiting for human input.
- **Keep three state tiers separate**: Per-call temporary hints use `ephemeralTail` / `pi.on("transform_outbound")`; cross-window notes use `VFS`; extension internal replay state uses zero-token `appendEntry` / `getEntries`.
- **Reconfigure in place**: Prefer `agent.reconfigure(...)` over tearing down and recreating `DuplexAgent`; isolate `/reload` via `generation++`, `StaleExtensionContextError`, and `await`-safe LIFO `pi.on("session_shutdown")`.

## 4. Fast Verification Commands

```bash
pnpm build          # Build all 5 workspace packages (stream, duplex-core, protocol, omni-gateway, chrome-extension)
pnpm test           # Run unit & integration suites across all packages including Chromium MV3 E2E
pnpm demo:duplex    # Run zero-GPU microkernel walkthrough (line parser, rewrite, preempt, observer isolation)
pnpm eval:fast      # Run protocol microbenchmarks + 6 real headless Chromium MV3 tasks (~5s)
```
