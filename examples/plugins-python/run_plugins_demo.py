#!/usr/bin/env python3
"""
Runnable end-to-end demonstration of all 4 Python Full-Duplex Plugins (`examples/plugins-python/`):
  1. `ecommerce_budget_guard_plugin`: URL-scoped `coupon` verb + inline `confirm 5000` checkout rewrite
  2. `pii_redactor_readonly_plugin`: `< 0.05 ms` PII scrubbing + read-only `BitVerbMask` lockdown
  3. `issue_triage_copilot_plugin`: detached async `triage` slow tool + `steer` epoch cancellation
  4. `flame_trace_observer_plugin`: Plane 3 zero-blocking trace telemetry (`/trace-summary`)
"""

from __future__ import annotations

import asyncio
from pathlib import Path
import sys

ROOT_DIR = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT_DIR / "python"))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from openskydive import DuplexAgent, StreamVideoFrame, ToolResultEvent  # noqa: E402
from ecommerce_budget_guard import ecommerce_budget_guard_plugin  # noqa: E402
from flame_trace_observer import flame_trace_observer_plugin  # noqa: E402
from issue_triage_copilot import issue_triage_copilot_plugin  # noqa: E402
from pii_redactor_readonly import pii_redactor_readonly_plugin  # noqa: E402


async def main() -> None:
    receipts: list[ToolResultEvent] = []
    agent = DuplexAgent(
        extensions=[
            ecommerce_budget_guard_plugin,
            pii_redactor_readonly_plugin,
            issue_triage_copilot_plugin,
            flame_trace_observer_plugin,
        ]
    )
    agent.kernel.observe("tool_result", lambda ev, _ctx: receipts.append(ev))

    # 1. Navigate to ShopFlow: `coupon` unmasks, PII in grounding is scrubbed, checkout click rewrites to `confirm 5000`
    agent.ingest_frame(
        StreamVideoFrame(
            frame_seq=1,
            capture_ts=100.0,
            tab_generation=1,
            width=1280,
            height=820,
            jpeg_base64="shop_f1",
            url="https://shopflow.local/shop/cart",
            ui_grounding="[input] Card 4111-2222-3333-4444 | [btn] 立即支付下单 @(860,720)",
        )
    )
    assert "coupon" in (agent.get_active_verbs() or ())
    assert "[REDACTED_PII]" in (agent.latest_frame.ui_grounding or "")
    agent.feed_tokens("coupon SAVE20\nclick 860,720\n")
    await asyncio.sleep(0.01)
    # User barges in mid-countdown ("算了别支付！") -> `confirm` receipt fenced cleanly!
    agent.steer("算了，取消支付！")
    await asyncio.sleep(0.015)
    assert any(r.status == "fenced" for r in receipts), receipts

    # 2. Navigate to DevHub `/issues`: detached `triage` runs async in background without stalling stream
    agent.ingest_frame(
        StreamVideoFrame(
            frame_seq=2,
            capture_ts=250.0,
            tab_generation=2,
            width=1280,
            height=820,
            jpeg_base64="devhub_f2",
            url="https://devhub.local/issues",
            ui_grounding="[row #1] WebSocket reconnect race @(420,260)",
        )
    )
    assert "triage" in (agent.get_active_verbs() or ())
    agent.feed_tokens("triage 420,260 : P1 | WebSocket reconnect race\n")
    await asyncio.sleep(0.04)
    assert "WebSocket reconnect race" in (agent.vfs.read_raw("devhub/triage.md") or "")

    # 3. Navigate to `readonly-audit.local`: `click` disabled, pinned safety verbs (`confirm`, `stop`, `idle`, `release`) remain!
    agent.ingest_frame(
        StreamVideoFrame(
            frame_seq=3,
            capture_ts=400.0,
            tab_generation=3,
            width=1280,
            height=820,
            jpeg_base64="audit_f3",
            url="https://readonly-audit.local/ledger",
        )
    )
    active_audit = set(agent.get_active_verbs() or ())
    assert "click" not in active_audit
    assert {"confirm", "stop", "idle", "release"}.issubset(active_audit)

    summary_res = await agent.execute_command("/trace-summary")
    print("[plugins-python demo] ALL ASSERTIONS PASSED:", summary_res["output"])


if __name__ == "__main__":
    asyncio.run(main())
