# Contributing to OpenWebSkydive

Thank you for contributing to **OpenWebSkydive**!

## Repository Layout & Architectural Rules

1. **`packages/protocol` (`@openskydive/protocol`) — Zero-Node-Dependency Web-Standard ESM**
   - Shared directly between Node.js (`@openskydive/omni-gateway`) and browser Service Workers / Side Panels (`@openskydive/chrome-extension`).
   - **Rule**: Never import `node:*` modules (`fs`, `Buffer`, `crypto`, `events`, etc.) inside `packages/protocol/src/`. Stick strictly to standard ES2022 + Web APIs (`Uint8Array`, `performance.now`, etc.).

2. **`packages/omni-gateway` (`@openskydive/omni-gateway`) — Multiplexing Omni Coordinator, `AgentOverChromeBridge` SDK, YAML Runner, & MCP Server**
   - Implements the `/realtime/sd` full-duplex WebSocket session coordinator, `/api/*` HTTP REST bridge, `AgentOverChromeBridge` SDK, declarative Midscene-compatible YAML workflow runner (`src/workflow-runner.ts`), stdio Model Context Protocol server (`src/mcp-server.ts`), and pluggable `OmniRealtimeAdapter` backends (`vllm-omni-duplex`, `dashscope-omni`, `gemini-live`, `openai-compat-sse`, `mock`).
   - Adding a new Omni model backend only requires implementing the `OmniRealtimeAdapter` interface in `packages/omni-gateway/src/providers/`.

3. **`packages/chrome-extension` (`@openskydive/chrome-extension`) — Manifest V3 Chrome Extension**
   - Bundled via `esbuild` (`build.mjs`) into `packages/chrome-extension/dist/`.
   - Keep `CdpTabController` hot paths (`handleScreencastFrame`, `runUpdates`, `queueLiveTypingDelta`) free of synchronous layout thrashing or redundant round-trips so click throughput stays `>= 2,500 clicks/min` (`<= 24 ms/click`) and frame fingerprinting stays `< 0.5 ms`.

## Development & Verification Commands

```bash
pnpm install
pnpm typecheck     # Strict TypeScript check across all 3 packages
pnpm build         # Build @openskydive/protocol, @openskydive/omni-gateway, and Chrome Extension dist/
pnpm test          # Run 32+ unit, protocol, gateway wire-spec, MCP stdio, and real-Chromium MV3 E2E tests
```

Before opening a Pull Request, verify that:
- `pnpm typecheck && pnpm build && pnpm test` passes cleanly with zero warnings.
- No personal paths, emails, API keys, or internal URLs are present in commits or files.
