"""
`ecommerce_budget_guard.py` — E-Commerce Checkout Guard & Deferred Promo Plugin (Python).

Demonstrates all three hook planes on a stateful shopping portal (`ShopFlow`):
  1. Plane 1 (`percept` + `before_action`, sync `< 0.1 ms`):
     - Automatically unmasks the deferred `coupon <CODE>` verb when `frame.url` enters `/shop`.
     - Intercepts raw `click` actions near checkout / clear-cart controls (`立即支付下单`, `清空购物车`,
       `Confirm Order`) and rewrites them into a detached 5-second `confirm 5000 X,Y` safety ring
       so the model never stalls while the user retains mid-countdown voice abort (`steer`).
  2. Plane 2 (`register_verb` + `before_compact`):
     - Executes `coupon <CODE>` by logging the applied promo into `shopflow/cart_audit.md`.
     - Carries audited promo and checkout guard counts across rolling `TimelineLedger` resets.
  3. Plane 3 (`observe`):
     - Emits non-blocking UI status badges whenever a high-risk click is intercepted.
"""

from __future__ import annotations

import re
from typing import Any, Dict, Mapping, Optional

from openskydive import CoreVerbSpec, ExtensionAPI, ExtensionContext, VerbMaskRule

SHOP_URL_RE = re.compile(r"(shopflow|\/shop|\/cart|\/checkout)", re.IGNORECASE)
HIGH_RISK_SHOP_RE = re.compile(r"(立即支付|提交订单|确认支付|清空购物车|Place Order|Clear Cart)", re.IGNORECASE)


def ecommerce_budget_guard_plugin(pi: ExtensionAPI) -> None:
    pi.name("example:ecommerce-budget-guard")

    def _parse_coupon(raw_args: str, _line: str, _verb: str) -> Optional[Dict[str, Any]]:
        code = raw_args.strip().upper()
        if not code:
            return None
        params = {"code": code}
        return {"action": {"kind": "custom", "verb": "coupon", "params": params}, "params": params}

    def _exec_coupon(params: Mapping[str, Any], ctx: ExtensionContext) -> str:
        code = str(params["code"])
        applied = list(ctx.state.get("applied_coupons", []))
        applied.append(code)
        ctx.state["applied_coupons"] = applied
        if ctx.vfs is not None:
            ctx.vfs.append("shopflow/cart_audit.md", f"- Promo applied: {code} (epoch={ctx.epoch})\n")
        return f"Applied promo code {code}"

    pi.register_verb(
        CoreVerbSpec(
            verb="coupon",
            tier="deferred",
            syntax="coupon <PROMO_CODE>",
            guideline="Record and apply a verified promo code on shopping/cart pages.",
            parse=_parse_coupon,
            execute=_exec_coupon,
        )
    )

    def _on_percept(percept: Any, ctx: ExtensionContext) -> Any:
        url = getattr(percept, "url", None) or (percept.get("url") if isinstance(percept, Mapping) else None)
        if isinstance(url, str):
            in_shop = bool(SHOP_URL_RE.search(url))
            if in_shop != bool(ctx.state.get("shop_active", False)):
                ctx.state["shop_active"] = in_shop
                ctx.set_verb_mask(VerbMaskRule(unmask_deferred=("coupon",)) if in_shop else None)
        return percept

    def _on_before_action(impulse: Any, ctx: ExtensionContext) -> Dict[str, Any]:
        cmd = impulse.update.action if hasattr(impulse, "update") else getattr(impulse, "action", None)
        if not isinstance(cmd, Mapping) or cmd.get("kind") != "click":
            return {"action": "allow"}
        frame = ctx.latest_frame
        grounding = getattr(frame, "ui_grounding", "") if frame is not None else ""
        if HIGH_RISK_SHOP_RE.search(grounding or ""):
            rewrites = int(ctx.state.get("checkout_rewrites", 0)) + 1
            ctx.state["checkout_rewrites"] = rewrites
            reason = "Checkout / Clear-Cart gated by 5s voice-cancellable confirm ring"
            return {
                "action": "rewrite",
                "reason": reason,
                "command": {
                    "kind": "confirm",
                    "duration_ms": 5000,
                    "x": int(cmd.get("x", 500)),
                    "y": int(cmd.get("y", 500)),
                    "reason": reason,
                    "scope": "mouseButton",
                },
            }
        return {"action": "allow"}

    def _on_before_compact(_ev: Any, ctx: ExtensionContext) -> Dict[str, str]:
        coupons = ctx.state.get("applied_coupons", [])
        rewrites = ctx.state.get("checkout_rewrites", 0)
        return {"summary": f"[ShopFlow Guard] coupons={coupons}, safety_rewrites={rewrites}"}

    pi.on("percept", _on_percept)
    pi.on("before_action", _on_before_action)
    pi.on("before_compact", _on_before_compact)
    pi.observe(
        "action",
        lambda ev, ctx: ctx.ui.set_status("shop-guard", f"rewrites={ctx.state.get('checkout_rewrites', 0)}"),
    )
