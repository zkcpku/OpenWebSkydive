# Rattle-Duplex Example Plugins (`examples/rattle-plugins/`)

This directory contains four production-tested plugins mounted by `crates/rattle-duplex-gateway`, demonstrating both **zero-`eval` declarative manifests (`.json`)** and **Turing-complete cross-process NDJSON worker plugins (`.mjs` / `.py`)** under LIFO hot-reload (`POST /api/reload`):

| Plugin File | Mode | URL Scope | Capabilities Demonstrated |
|---|---|---|---|
| [01-qqnews-copilot.json](01-qqnews-copilot.json) | Declarative JSON | `*qq.com*\|*127.0.0.1*` | Unmasks custom streaming verbs `digest` (expands to `box` + `label` + `vfs.write qqnews/digest.md`) and `spotlight`; injects compact `EXTENSION DSL VERBS` block |
| [02-danger-confirm-guard.json](02-danger-confirm-guard.json) | Declarative JSON | `*` | Inline synchronous safety guard (`~10 µs`) rewriting raw `click` near destructive controls (`清空`, `删除`, `退订全部`) into detached `confirm 5000 X,Y` |
| [03-qqnews-topic-radar.mjs](03-qqnews-topic-radar.mjs) | Node.js NDJSON Worker | `*qq.com*\|*127.0.0.1*` | Persistent stdio RPC plugin (`~100 µs` round-trip): implements custom `radar CX,CY : <entity>` verb, logs entity tracking into `qqnews/radar.md`, and suppresses ad/tracker `goto` URLs |
| [04-readonly-audit-scope.json](04-readonly-audit-scope.json) | Declarative JSON | `*readonly-audit.local*` | Demonstrates `restrict_core: true` `BitVerbMask`: disables `click`/`text`/`press` on read-only audit pages while preserving annotations and `PINNED_SAFETY_MASK` (`confirm`, `stop`, `idle`, `release`) |

## Quick Commands

```bash
# Start gateway with all 4 plugins mounted
./crates/rattle-duplex-gateway/target/release/rattle-duplex-gateway \
  --listen 127.0.0.1:8199 \
  --upstream "ws://127.0.0.1:8099/v1/realtime?duplex=1" \
  --plugin-dir ./examples/rattle-plugins

# Trigger LIFO hot-reload (exact base-state recovery + generation++)
curl -X POST http://127.0.0.1:8199/api/reload

# Inspect live epoch, verb mask, VFS, and TTFT telemetry
curl -s http://127.0.0.1:8199/api/telemetry | jq .
```
