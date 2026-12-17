/**
 * Example Single-File Full-Duplex Extension (`openskydive-gateway -e ./examples/extensions/pin-compare-extension.mjs`)
 *
 * Inspired by `pi` extensions, adapted for continuous full-duplex streams:
 *   1. `registerVerb`: adds a 1-line DSL verb (`pin X,Y : <note>`) in ~8 prompt tokens
 *      with pre-newline cursor flight (`preview`) and epoch-fenced async feedback.
 *   2. `bus.on("input", ...)`: tags incoming frames when entering a checkout page.
 *   3. `bus.on("action", ...)`: zero-await (`< 0.05 ms`) guard that rewrites raw `click`
 *      into a `confirm 4000` countdown ring on checkout pages instead of pausing the stream.
 *   4. `bus.tap("impulse", ...)`: detached non-blocking observer for audit counts.
 */

import { defineDuplexExtension } from "@openskydive/protocol";

export default defineDuplexExtension((bus) => {
  bus.name("user:pin-and-checkout-guard");

  bus.registerVerb({
    verb: "pin",
    aliases: ["p"],
    syntax: "pin X,Y : <item_note>",
    guideline: "Pin an item on screen into comparison notes (`pins.md`) without leaving the feed.",
    ebnfRule: '("pin" | "p") " "? coord " "? ":" " "? [^\\n]+',
    scope: "drawing",
    preview: (partialArgs, { mapCoord }) => {
      const m = partialArgs.match(/^(-?\d+)\s*,\s*(-?\d+)\s*:/);
      return m ? mapCoord(Number(m[1]), Number(m[2])) : null;
    },
    parse: (rawArgs, { mapCoord }) => {
      const m = rawArgs.match(/^(-?\d+)\s*,\s*(-?\d+)\s*:\s*(.+)$/);
      if (!m) return null;
      const pt = mapCoord(Number(m[1]), Number(m[2]));
      return {
        params: { x: pt.x, y: pt.y, note: m[3].trim() },
        previewTarget: pt,
      };
    },
    async execute(params, ctx) {
      if (ctx.isStale()) return;
      ctx.emitDsl(
        [
          `circle ${params.x},${params.y},22 #38bdf8`,
          `label ${params.x + 18},${Math.max(18, params.y - 18)} #38bdf8 style caption1 emphasized : [[sf:pin.fill]] ${params.note}`,
        ].join("\n"),
        { coordSpace: "pixel" }
      );
      ctx.vfs.append("pins.md", `- @(${params.x},${params.y}) ${params.note}`);
      ctx.events.emit("pin:added", { x: params.x, y: params.y, note: params.note });
      return `Pinned "${params.note}" to pins.md`;
    },
  });

  bus.registerCommand("pins", {
    description: "Show or clear comparison notes in pins.md (/pins [clear])",
    handler: (args, ctx) => {
      if (args.trim().toLowerCase() === "clear") {
        ctx.vfs.write("pins.md", "");
        return "Cleared pins.md";
      }
      const raw = ctx.vfs.readRaw("pins.md")?.trim();
      return raw || "(pins.md is empty)";
    },
  });

  bus.on("input", (percept, ctx) => {
    if (percept.kind === "frame" && percept.url) {
      ctx.state.set("isCheckoutPage", /checkout|pay|billing/i.test(percept.url));
    }
    return percept;
  });

  bus.on("action", (impulse, ctx) => {
    if (
      impulse.update.op === "ready" &&
      impulse.update.command?.kind === "click" &&
      ctx.state.get("isCheckoutPage") === true
    ) {
      const { x = 640, y = 400 } = impulse.update.command;
      return {
        action: "rewrite",
        reason: "Checkout page click rewritten to countdown confirmation",
        command: {
          kind: "confirm",
          durationMs: 4000,
          x,
          y,
          reason: "结账页面点击已转为 4 秒倒计时确认",
          scope: "mouseButton",
        },
      };
    }
  });

  bus.tap("impulse", (impulse, ctx) => {
    const count = Number(ctx.state.get("observedImpulses") ?? 0) + 1;
    ctx.state.set("observedImpulses", count);
    void impulse;
  });
});
