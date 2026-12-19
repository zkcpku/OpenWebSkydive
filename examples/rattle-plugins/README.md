# Rattle-Duplex Example Plugins (`examples/rattle-plugins/`)

This directory contains four production-tested plugins mounted by `crates/rattle-duplex-gateway`, demonstrating both **zero-`eval` declarative manifests (`.json`)** and **Turing-complete cross-process NDJSON worker plugins (`.mjs` / `.py`)** under LIFO hot-reload (`POST /api/reload`):

| Plugin File | Mode | URL Scope | Capabilities Demonstrated |
|---|---|---|---|
| [01-hupu-copilot.json](01-hupu-copilot.json) | Declarative JSON | `*hupu*\|*127.0.0.1*` | Unmasks custom streaming verbs `digest` (expands to `box` + `label` + `vfs.write hupu/digest.md`) and `spotlight`; injects 18-token `EXTENSION DSL VERBS` block |
| [02-danger-confirm-guard.json](02-danger-confirm-guard.json) | Declarative JSON | `*` | Plane A synchronous safety guard (`10.7 µs`) rewriting raw `click` near destructive controls (`清空`, `删除`, `HIGH_RISK`) into `confirm 5000 X,Y` |
| [03-hupu-topic-radar.mjs](03-hupu-topic-radar.mjs) | Node.js NDJSON Worker | `*hupu*\|*127.0.0.1*` | Persistent stdio RPC plugin (`102 µs` round-trip): implements custom `radar CX,CY : <entity>` verb, logs entity tracking into `hupu/radar.md`, and suppresses ad/tracker `goto` URLs |
| [04-readonly-audit-scope.json](04-readonly-audit-scope.json) | Declarative JSON | `*readonly-audit.local*` | Demonstrates `restrict_core: true` `BitVerbMask` lattice: disables `click`/`text`/`press` on read-only audit pages while preserving annotations and `PINNED_SAFETY_MASK` (`confirm`, `stop`, `idle`, `release`) |

## Quick Commands

```bash
# Start gateway with all 4 plugins mounted
./crates/rattle-duplex-gateway/target/release/rattle-duplex-gateway \
  --listen 127.0.0.1:8199 \
  --upstream "ws://127.0.0.1:8099/v1/realtime?duplex=1" \
  --plugin-dir ./examples/rattle-plugins

# Trigger LIFO hot-reload (Theorem 12: exact base-state recovery + generation++)
curl -X POST http://127.0.0.1:8199/api/reload

# Inspect live epoch, verb lattice, VFS, and TTFT telemetry
curl -s http://127.0.0.1:8199/api/telemetry | jq .
```
