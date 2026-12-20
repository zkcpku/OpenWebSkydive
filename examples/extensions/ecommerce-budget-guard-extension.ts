/**
 * `ecommerce-budget-guard-extension.ts` — TypeScript DuplexExtension
 *
 * 1-to-1 counterpart to `examples/plugins-python/ecommerce_budget_guard.py`:
 *   1. Unmasks deferred `coupon <PROMO_CODE>` verb on shopping/checkout URLs (`ShopFlow`).
 *   2. Synchronously (`< 0.1 ms`) rewrites raw `click` actions near `立即支付下单` / `清空购物车`
 *      into detached `confirm 5000 X,Y` countdowns so the model never stalls while the user
 *      can barge in verbally (`steer`) to cancel.
 *   3. Carries applied promo codes and safety rewrite counts across rolling context compactions.
 */
import { defineDuplexExtension, type DuplexExtensionAPI } from "@openskydive/protocol";

const SHOP_URL_RE = /(shopflow|\/shop|\/cart|\/checkout)/i;
const HIGH_RISK_SHOP_RE = /(立即支付|提交订单|确认支付|清空购物车|Place Order|Clear Cart)/i;

export default defineDuplexExtension((pi: DuplexExtensionAPI) => {
  pi.name("example:ecommerce-budget-guard");

  pi.registerVerb<{ code: string }>({
    verb: "coupon",
    tier: "deferred",
    syntax: "coupon <PROMO_CODE>",
    guideline: "Apply and audit a verified promo code on shopping/cart pages.",
    ebnfRule: '"coupon " [^\\n]+',
    parse: (rawArgs) => {
      const code = rawArgs.trim().toUpperCase();
      return code ? { params: { code } } : null;
    },
    execute: ({ code }, ctx) => {
      const list = ((ctx.state.get("appliedCoupons") as string[] | undefined) ?? []).slice();
      list.push(code);
      ctx.state.set("appliedCoupons", list);
      ctx.vfs.append("shopflow/cart_audit.md", `- Promo applied: ${code} (epoch=${ctx.epoch})\n`);
      return `Applied promo code ${code}`;
    },
  });

  pi.on("percept", (percept, ctx) => {
    if (percept.kind === "frame" && percept.url) {
      const inShop = SHOP_URL_RE.test(percept.url);
      if (inShop !== (ctx.state.get("shopActive") === true)) {
        ctx.state.set("shopActive", inShop);
        ctx.setVerbMask(inShop ? { unmaskDeferred: ["coupon"] } : null);
      }
    }
    return percept;
  });

  pi.on("before_action", (impulse, ctx) => {
    const cmd = impulse.update.command;
    if (!cmd || cmd.kind !== "click") return { action: "allow" };
    const grounding = ctx.latestFrame?.uiGrounding ?? "";
    if (HIGH_RISK_SHOP_RE.test(grounding)) {
      const rewrites = ((ctx.state.get("checkoutRewrites") as number | undefined) ?? 0) + 1;
      ctx.state.set("checkoutRewrites", rewrites);
      const reason = "Checkout / Clear-Cart gated by 5s voice-cancellable confirm ring";
      return {
        action: "rewrite",
        reason,
        command: {
          kind: "confirm",
          durationMs: 5000,
          x: cmd.x ?? 640,
          y: cmd.y ?? 400,
          reason,
          scope: "mouseButton",
        },
      };
    }
    return { action: "allow" };
  });

  pi.on("before_compact", (_ev, ctx) => {
    const coupons = (ctx.state.get("appliedCoupons") as string[] | undefined) ?? [];
    const rewrites = (ctx.state.get("checkoutRewrites") as number | undefined) ?? 0;
    return `[ShopFlow Guard] coupons=${coupons.join(",") || "none"}, rewrites=${rewrites}`;
  });
});
