/**
 * `pii-redactor-extension.ts` — TypeScript DuplexExtension
 *
 * 1-to-1 counterpart to `examples/plugins-python/pii_redactor_readonly.py`:
 *   1. Scrubs card numbers, mobile numbers, and secret keys from `frame.uiGrounding` in `< 0.05 ms`
 *      before any token enters model context.
 *   2. Restricts `*readonly-audit*` / `*compliance.local*` domains to non-mutating visual verbs
 *      while Rattle/AnTT `PINNED_SAFETY_MASK` guarantees `confirm`, `stop`, `idle`, `release` stay active.
 */
import { defineDuplexExtension, type DuplexExtensionAPI } from "@openskydive/protocol";

const AUDIT_DOMAIN_RE = /(readonly-audit|compliance\.local|\/audit\/)/i;
const SENSITIVE_PII_RE = /\b(?:\d{4}[-\s]?){3}\d{4}\b|\b1[3-9]\d{9}\b|sk-[A-Za-z0-9]{12,}/g;

export default defineDuplexExtension((pi: DuplexExtensionAPI) => {
  pi.name("example:pii-redactor-readonly");

  pi.on("percept", (percept, ctx) => {
    if (percept.kind === "frame") {
      const isAudit = Boolean(percept.url && AUDIT_DOMAIN_RE.test(percept.url));
      if (isAudit !== (ctx.state.get("auditLocked") === true)) {
        ctx.state.set("auditLocked", isAudit);
        ctx.setVerbMask(
          isAudit
            ? { allowOnly: ["scroll", "box", "platter", "circle", "label", "clear", "say"] }
            : null
        );
      }
      if (percept.uiGrounding) {
        const cleaned = percept.uiGrounding.replace(SENSITIVE_PII_RE, "[REDACTED_PII]");
        if (cleaned !== percept.uiGrounding) {
          return { ...percept, uiGrounding: cleaned };
        }
      }
    }
    return percept;
  });
});
