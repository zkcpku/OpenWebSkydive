"""
`issue_triage_copilot.py` — Detached Async Slow-Tool Plugin for Developer Issue Trackers (Python).

Demonstrates dual-speed tool execution on `DevHub` (`/devhub` / `/issues`):
  - Fast visual highlight (`box` + `label`) is emitted inline (`< 1 ms`) on the active viewport.
  - Slow structured triage archiving runs as a detached `async def` background task (`mode="detach"`)
    respecting `signal.aborted` so user `steer` preemption (`epoch++`) cancels stale reports cleanly
    without ever blocking the full-duplex model stream.
"""

from __future__ import annotations

import asyncio
import re
from typing import Any, Dict, Mapping, Optional

from openskydive import CoreVerbSpec, ExtensionAPI, ExtensionContext, VerbMaskRule

DEVHUB_URL_RE = re.compile(r"(devhub|github\.com\/.*\/issues|\/issues)", re.IGNORECASE)


def issue_triage_copilot_plugin(pi: ExtensionAPI) -> None:
    pi.name("example:issue-triage-copilot")

    def _parse_triage(raw_args: str, _line: str, _verb: str) -> Optional[Dict[str, Any]]:
        if ":" not in raw_args:
            return None
        coord_part, note_part = raw_args.split(":", 1)
        nums = [int(x.strip()) for x in coord_part.split(",") if x.strip().lstrip("-").isdigit()]
        note = note_part.strip()
        if len(nums) != 2 or not note:
            return None
        params = {"x": nums[0], "y": nums[1], "note": note}
        return {
            "action": {"kind": "custom", "verb": "triage", "params": params},
            "params": params,
            "preview": (nums[0], nums[1]),
        }

    async def _exec_triage_detached(
        params: Mapping[str, Any],
        ctx: ExtensionContext,
    ) -> Optional[str]:
        x, y, note = int(params["x"]), int(params["y"]), str(params["note"])
        # Immediate visual callout before background enrichment
        ctx.emit_dsl(
            f"box {max(0, x - 110)},{max(0, y - 18)},{min(1000, x + 110)},{min(1000, y + 18)} #38bdf8\n"
            f"label {x},{max(16, y - 22)} #38bdf8 : {note[:28]}"
        )
        # Simulated slow ticket enrichment / repo lookup (`parallel` detached, never stalls LLM tokens!)
        await asyncio.sleep(0.025)
        if ctx.signal is not None and ctx.signal.aborted:
            return None
        if ctx.vfs is not None:
            ctx.vfs.append("devhub/triage.md", f"- [epoch={ctx.epoch}] ({x},{y}) {note}\n")
        return f"Triaged issue: {note}"

    pi.register_verb(
        CoreVerbSpec(
            verb="triage",
            tier="deferred",
            execution_mode="parallel",
            syntax="triage X,Y : <P0/P1 | concise summary>",
            guideline="Highlight an issue row and asynchronously append a triage record to devhub/triage.md.",
            parse=_parse_triage,
            execute=_exec_triage_detached,
        )
    )

    def _on_percept(percept: Any, ctx: ExtensionContext) -> Any:
        url = getattr(percept, "url", None) or ""
        is_devhub = bool(DEVHUB_URL_RE.search(url))
        if is_devhub != bool(ctx.state.get("devhub_active", False)):
            ctx.state["devhub_active"] = is_devhub
            ctx.set_verb_mask(VerbMaskRule(unmask_deferred=("triage",)) if is_devhub else None)
        return percept

    pi.on("percept", _on_percept)
