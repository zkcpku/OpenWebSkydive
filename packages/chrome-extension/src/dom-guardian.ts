export type DomGuardianAuditResult = {
  action: "allow" | "block" | "require_confirm";
  reason: string;
};

/**
 * Pierces open Shadow DOM roots and same-origin `<iframe>` viewports (up to depth 8)
 * to locate the deepest interactive element under `(x, y)` in CSS viewport pixels.
 */
export function deepElementFromPointInDom(
  x: number,
  y: number,
  rootDoc: Document = document
): Element | null {
  let curDoc: Document | ShadowRoot = rootDoc;
  let curX = Math.round(x);
  let curY = Math.round(y);
  let hit: Element | null = null;

  for (let depth = 0; depth < 8; depth++) {
    const next: Element | null = curDoc.elementFromPoint(curX, curY);
    if (!next || next === hit) break;
    hit = next;
    if ((next as HTMLElement).shadowRoot) {
      curDoc = (next as HTMLElement).shadowRoot!;
      continue;
    }
    if (next.tagName === "IFRAME") {
      try {
        const iframe = next as HTMLIFrameElement;
        if (iframe.contentDocument) {
          const rect = iframe.getBoundingClientRect();
          curX = Math.round(curX - rect.left);
          curY = Math.round(curY - rect.top);
          curDoc = iframe.contentDocument;
          continue;
        }
      } catch {
        // Cross-origin iframe boundary
      }
    }
    break;
  }
  return hit;
}

const DESTRUCTIVE_CONTROL_PATTERN =
  /永久删除|删除重复|删除账单|确认删除|立即删除|销毁|清空数据|确认转账|立即支付|确认支付|delete\s+permanently|delete\s+duplicate|destroy|wire\s+transfer|pay\s+now|confirm\s+payment/i;

/**
 * Stage-2 DOM-boundary Guardian audit (`< 0.05 ms` in-page / `< 1 ms` CDP fallback):
 * - Hard-blocks clicks on `<input type="password">` (`SecureInputFocus` browser equivalent)
 * - Hard-blocks controls marked `data-skydive-guardian="block"`
 * - Escalates unconfirmed `click` on `.btn-danger`, `data-skydive-guardian="confirm"`, or
 *   destructive/payment controls into an interactive `ClickPausePill` confirmation ring.
 */
export function auditDomElementForClick(el: Element | null): DomGuardianAuditResult {
  if (!el) return { action: "allow", reason: "" };

  const input = el.closest("input");
  if (input && input.type === "password") {
    return { action: "block", reason: "Password input field is shielded by Guardian" };
  }

  const ctrl = el.closest(
    'button, a, [role="button"], input[type="submit"], input[type="button"]'
  );
  if (ctrl) {
    if (ctrl.getAttribute("data-skydive-guardian") === "block") {
      return {
        action: "block",
        reason: "Element explicitly shielded by data-skydive-guardian",
      };
    }
    const label = (
      (ctrl.getAttribute("aria-label") || "") +
      " " +
      (ctrl.textContent || "") +
      " " +
      ((ctrl as HTMLInputElement).value || "")
    ).trim();
    const isDangerClass =
      (ctrl.classList && ctrl.classList.contains("btn-danger")) ||
      ctrl.getAttribute("data-skydive-guardian") === "confirm";
    if (isDangerClass || DESTRUCTIVE_CONTROL_PATTERN.test(label)) {
      return {
        action: "require_confirm",
        reason: "Unconfirmed click on high-risk control: " + label.slice(0, 36),
      };
    }
  }

  return { action: "allow", reason: "" };
}

/**
 * Builds a self-contained `Runtime.evaluate` expression reusing the exact same
 * `deepElementFromPointInDom` + `auditDomElementForClick` rules when the content
 * script has not attached yet (e.g. immediately after cross-origin navigation).
 */
export function buildDomClickAuditExpression(cssX: number, cssY: number): string {
  return `(() => {
    const DESTRUCTIVE_CONTROL_PATTERN = ${DESTRUCTIVE_CONTROL_PATTERN.toString()};
    const deepEl = (${deepElementFromPointInDom.toString()})(${Math.round(cssX)}, ${Math.round(cssY)});
    return (${auditDomElementForClick.toString()})(deepEl);
  })()`;
}
