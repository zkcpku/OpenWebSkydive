"""
`flame_trace_observer.py` — Zero-Blocking Plane 3 Telemetry & Flame-Span Observer (Python).

Subscribes via `pi.observe("*")` off the critical motor path, recording microsecond timestamps
for every percept, action, tool receipt, and `steer` preemption, and exposing `/trace-summary`.
"""

from __future__ import annotations

import json
import time
from typing import Any, Dict, List

from openskydive import ExtensionAPI, ExtensionContext


def flame_trace_observer_plugin(pi: ExtensionAPI) -> None:
    pi.name("example:flame-trace-observer")
    boot_us = int(time.perf_counter() * 1_000_000)

    def _on_any_event(ev: Dict[str, Any], ctx: ExtensionContext) -> None:
        buf: List[Dict[str, Any]] = ctx.state.setdefault("trace_spans", [])
        buf.append(
            {
                "channel": ev.get("channel", "event"),
                "epoch": ctx.epoch,
                "generation": ctx.generation,
                "rel_us": int(time.perf_counter() * 1_000_000) - boot_us,
            }
        )
        if len(buf) > 512:
            del buf[: len(buf) - 512]

    def _cmd_trace_summary(_args: str, ctx: ExtensionContext) -> str:
        buf: List[Dict[str, Any]] = ctx.state.get("trace_spans", [])
        by_ch: Dict[str, int] = {}
        for item in buf:
            ch = str(item["channel"])
            by_ch[ch] = by_ch.get(ch, 0) + 1
        return json.dumps({"total_spans": len(buf), "by_channel": by_ch, "epoch": ctx.epoch})

    pi.observe("*", _on_any_event)
    pi.register_command("/trace-summary", _cmd_trace_summary, description="Summarize recorded Plane 3 trace spans")
