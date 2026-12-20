"""
`pii_redactor_readonly.py` — Inline PII Redactor & Read-Only Compliance Scope (Python).

Demonstrates:
  1. Plane 1 `percept` filter (`< 0.05 ms`): scrubs credit-card, mainland mobile, and API-token
     patterns from `ui_grounding` before any token reaches the streaming model or history ledger.
  2. Scoped `BitVerbMask` (`allow_only`): on `*audit*` / `*compliance*` domains, disables all
     mutating pointer/keyboard verbs (`click`, `text`, `press`) while Rattle/AnTT Theorem 6
     guarantees the 4 pinned safety verbs (`confirm`, `stop`, `idle`, `release`) stay active.
"""

from __future__ import annotations

from dataclasses import replace
import re
from typing import Any

from openskydive import ExtensionAPI, ExtensionContext, StreamVideoFrame, VerbMaskRule

AUDIT_DOMAIN_RE = re.compile(r"(readonly-audit|compliance\.local|\/audit\/)", re.IGNORECASE)
CARD_OR_PHONE_RE = re.compile(r"\b(?:\d{4}[-\s]?){3}\d{4}\b|\b1[3-9]\d{9}\b|sk-[A-Za-z0-9]{12,}")


def scrub_sensitive_text(raw: str) -> str:
    return CARD_OR_PHONE_RE.sub("[REDACTED_PII]", raw)


def pii_redactor_readonly_plugin(pi: ExtensionAPI) -> None:
    pi.name("example:pii-redactor-readonly")

    def _on_percept(percept: Any, ctx: ExtensionContext) -> Any:
        if isinstance(percept, StreamVideoFrame):
            url = percept.url or ""
            is_audit = bool(AUDIT_DOMAIN_RE.search(url))
            if is_audit != bool(ctx.state.get("audit_locked", False)):
                ctx.state["audit_locked"] = is_audit
                ctx.set_verb_mask(
                    VerbMaskRule(allow_only=("scroll", "box", "platter", "circle", "label", "clear", "say"))
                    if is_audit
                    else None
                )
            if percept.ui_grounding:
                cleaned = scrub_sensitive_text(percept.ui_grounding)
                if cleaned != percept.ui_grounding:
                    ctx.state["redactions"] = int(ctx.state.get("redactions", 0)) + 1
                    return replace(percept, ui_grounding=cleaned)
        return percept

    pi.on("percept", _on_percept)
