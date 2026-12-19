# `openskydive` (Python) — Minimalist Full-Duplex Agent Stream Harness

Zero-dependency Python 3.10+ reference implementation of the **Full-Duplex Agent Stream Harness**, written for ML / algorithm researchers with crystal-clear `dataclasses` + `asyncio` while maintaining **100% conceptual and behavioral parity** with the TypeScript (`packages/*`) and Rattle / Rust (`rattle-duplex/` & `crates/rattle-duplex-gateway/`) implementations.

---

## 1. Three-Language Mutual Verification Matrix

| Layer / Concept | TypeScript (`packages/*`) | Rattle / AnTT & Rust (`rattle-duplex/`, `crates/`) | Python (`python/openskydive/`) |
| :--- | :--- | :--- | :--- |
| **L0 Stream Port & Prefix KV-Cache** | `@openskydive/stream` (`EventStream`, `OutboundModelTurn`: `cleanText` vs. `ephemeralTail`) | `crates/rattle-duplex-gateway/src/gateway.rs` (`Prefix clean_text` + ephemeral frame tail) | [`stream.py`](./openskydive/stream.py) (`EventStream`, `OutboundModelTurn`, `DuplexProviderPort`) |
| **L1 Safety Lattice & Signals** | `@openskydive/duplex-core/src/types.ts` (`VerbMaskRule`, `StaleExtensionContextError`) | `rattle-duplex/crate/src/lib.rt` & `VerbLattice.antt` (`PINNED_SAFETY_MASK = 0x0F`, `BitVerbMask`) | [`types.py`](./openskydive/types.py) (`PINNED_SAFETY_MASK = 0x0F`, `BitVerbMask`, `ExecutionSignal`) |
| **L1 O(1) Stream DSL Parser** | `@openskydive/duplex-core/src/stream-parser.ts` (`PrefixVerbStreamParser`) | `crates/rattle-duplex-gateway/src/dsl_parser.rs` (`StreamDslParser`) | [`parser.py`](./openskydive/parser.py) (`PrefixVerbStreamParser`, `split_verb_head`) |
| **L1 Streaming Timeline & Journal** | `@openskydive/duplex-core/src/timeline.ts` (`TimelineLedger`) | `Epoch.antt` + `kernel.rs` (causal epoch watermark & tail rollback) | [`timeline.py`](./openskydive/timeline.py) (`TimelineLedger`, `truncate_unconfirmed_assistant_tail`) |
| **L1 Three-Plane Microkernel & Dual-Speed Harness** | `@openskydive/duplex-core/src/{kernel.ts, spans.ts}` (`DuplexKernelEngine`, `DuplexHarness`) | `Valve.antt`, `Revertible.antt`, `kernel.rs` (fail-closed `< 0.1 ms` sync valve, LIFO unwind) | [`kernel.py`](./openskydive/kernel.py) (`DuplexKernelEngine`, `DuplexHarness`, `spans_to_perfetto_trace`) |
| **L2 Browser Protocol, VFS, Fence & Declarative Plugins** | `@openskydive/protocol` (`BUILTIN_BROWSER_VERBS`, `DisplayFrameFence`, `VirtualFileSystem`, `DuplexAgent`) | `rattle-duplex/crate/src/lib.rt` (`Norm1000`) & `plugins.rs` (`examples/rattle-plugins/*.json`) | [`protocol.py`](./openskydive/protocol.py) (`BUILTIN_BROWSER_VERBS`, `Norm1000`, `DisplayFrameFence`, `VirtualFileSystem`, `compile_declarative_extension`, `DuplexAgent`) |

---

## 2. 25-Line Quickstart

```python
import asyncio
from openskydive import CoreVerbSpec, DuplexAgent, ExtensionAPI, StreamVideoFrame

def radar_plugin(pi: ExtensionAPI) -> None:
    pi.name("qqnews-radar")
    # Plane 1 (< 0.1 ms sync): rewrite raw clicks on destructive UI into detached 5s confirm gates
    pi.on("before_action", lambda imp, ctx: (
        {"action": "rewrite", "command": {"kind": "confirm", "duration_ms": 5000, "x": imp.params.get("x"), "y": imp.params.get("y")}}
        if imp.verb == "click" and ctx.latest_frame and "清空" in (ctx.latest_frame.ui_grounding or "")
        else {"action": "allow"}
    ))
    # Dual-speed slow tool: runs detached off-loop (`asyncio.Task`), never stalling inline fast verbs!
    pi.register_verb(CoreVerbSpec(
        verb="radar", syntax="radar <channel>",
        parse=lambda arg, _l, _v: {"action": {"kind": "custom", "verb": "radar"}, "params": {"ch": arg}} if arg else None,
        execute=lambda p, _ctx: asyncio.sleep(0.05, result=f"[Radar:{p['ch']}] hot topics ready"),
    ))

async def main() -> None:
    agent = DuplexAgent(extensions=[radar_plugin])
    agent.ingest_frame(StreamVideoFrame(1, 1000.0, 1, 1280, 800, "jpg", url="https://news.qq.com", ui_grounding="[btn] 清空记录"))
    agent.feed_tokens("<think>先扫热点再移动光标</think>radar tech\nm512,384\nclick 860,640\n")
    await asyncio.sleep(0.01)
    agent.steer("停一下，先别点清空！")  # epoch 1 -> 2: fences in-flight confirm & radar receipts!

asyncio.run(main())
```

---

## 3. Running Tests & Tencent News Demo

Zero third-party packages are required (runs on standard library Python 3.10+):

```bash
# Run full 3-way parity test suite
python3 -m unittest discover -s python/tests -v

# Run end-to-end Tencent News (`news.qq.com`) demo loading `examples/rattle-plugins/*.json`
python3 python/examples/tencent_news_demo.py
```
