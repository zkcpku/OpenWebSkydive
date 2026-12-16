/**
 * Example Single-File Full-Duplex Extension: Co-Pilot Guide Mode (`guide-mode-extension.mjs`)
 *
 * The Full-Duplex counterpart to `pi` Agent's `plan-mode` extension:
 *   - In half-duplex `pi`, `plan-mode` calls `pi.setActiveTools(["read", "grep"])` between turns
 *     so the model can inspect without mutating files.
 *   - In a continuous Full-Duplex stream, `/guide on` toggles zero-await (`< 0.05 ms`) Action
 *     Transmutation on `S_out(t)`: every autonomous `click X,Y` emitted by the model is rewritten
 *     on the fly into a non-invasive `circle X,Y,26 #f59e0b` visual highlight showing the human
 *     *where* to click, without pausing speech or restarting the session.
 */

import { defineDuplexExtension } from "../../packages/protocol/dist/src/index.js";

export default defineDuplexExtension((bus) => {
  bus.name("user:guide-mode");

  bus.registerCommand("guide", {
    description: "Toggle Co-Pilot Guide Mode (/guide [on|strict|off])",
    handler: (args, ctx) => {
      const arg = args.trim().toLowerCase();
      if (arg === "strict") {
        ctx.state.set("guideMode", true);
        ctx.setActiveVerbs(["move", "scroll", "draw", "say", "idle", "pin"]);
        ctx.events.emit("guide:toggled", { enabled: true, strict: true });
        return "Guide Mode STRICT (EBNF logit mask pruned to non-mutating verbs)";
      }
      const prev = ctx.state.get("guideMode") === true;
      const next = arg === "on" ? true : arg === "off" ? false : !prev;
      ctx.state.set("guideMode", next);
      ctx.setActiveVerbs(null);
      ctx.events.emit("guide:toggled", { enabled: next, strict: false });
      return `Guide Mode ${next ? "ON (clicks transmuted to visual highlights)" : "OFF (autonomous motor active)"}`;
    },
  });

  bus.onImpulse((impulse, ctx) => {
    if (
      ctx.state.get("guideMode") === true &&
      impulse.update.op === "ready" &&
      impulse.update.command?.kind === "click"
    ) {
      const { x = 640, y = 400 } = impulse.update.command;
      return {
        action: "rewrite",
        reason: "Guide Mode active: transmuted physical click into visual highlight",
        command: {
          kind: "circle",
          cx: x,
          cy: y,
          r: 26,
          color: "#f59e0b",
          width: 3,
          scope: "drawing",
        },
      };
    }
  });
});
