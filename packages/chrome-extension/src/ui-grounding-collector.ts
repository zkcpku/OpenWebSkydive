export interface UiGroundingQuotas {
  /** Maximum total DOM elements retained per frame (default: `130`). */
  maxTotal?: number;
  /** Maximum form controls (`textbox`, `combobox`, `button`) retained (default: `18`). */
  maxControls?: number;
  /** Maximum top-of-page navigation links (`ny < 135`) retained so dense portals don't starve body posts (default: `18`). */
  maxNavLinks?: number;
  /** Maximum main-body items (`heading`, `link`, SPA pointer cards) retained (default: `26`). */
  maxBodyItems?: number;
}

export interface UiGroundingEvalResult {
  text?: string;
  dpr?: number;
  vw?: number;
  vh?: number;
}

/**
 * [补偿型部件 / Compensatory Scaffold — `design.md` Rule 6]
 *
 * Builds the in-page `Runtime.evaluate` expression that extracts `0..1000` normalized
 * `@(x,y)` anchor hints with separate quotas for form controls, top nav links, and main-body
 * posts so 4B/8B edge models don't suffer coordinate drift or top-nav truncation on dense portals.
 *
 * Kept strictly isolated from `CdpTabController`'s boundary logic (`DisplayFrameFence`, pointer
 * physics, `<input type="password">` hard block) and can be disabled on outbound wire payloads
 * via `--no-ui-grounding` or `/grounding off` (`uiGroundingScaffoldExtension`).
 */
export function buildUiGroundingCollectorExpression(quotas: UiGroundingQuotas = {}): string {
  const maxTotal = quotas.maxTotal ?? 130;
  const maxControls = quotas.maxControls ?? 18;
  const maxNavLinks = quotas.maxNavLinks ?? 18;
  const maxBodyItems = quotas.maxBodyItems ?? 26;
  const maxHeadings = maxBodyItems * 2;

  return `(() => {
    const vw = Math.max(1, window.innerWidth);
    const vh = Math.max(1, window.innerHeight);
    const headerLine = document.title
      ? "[page] \\"" + document.title.replace(/\\s+/g, " ").trim().slice(0, 60) + "\\""
      : "";

    function firstVisibleTextPoint(el, fallbackRect) {
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      let node;
      while ((node = walker.nextNode())) {
        const txt = (node.nodeValue || "").trim();
        if (txt.length < 1) continue;
        const range = document.createRange();
        range.selectNodeContents(node);
        const rects = range.getClientRects();
        for (let i = 0; i < rects.length; i++) {
          const rc = rects[i];
          if (rc.width >= 3 && rc.height >= 6 && rc.bottom > 0 && rc.top < vh && rc.right > 0 && rc.left < vw) {
            return {
              x: Math.max(2, Math.min(vw - 2, rc.left + Math.min(rc.width * 0.45, 90))),
              y: Math.max(2, Math.min(vh - 2, rc.top + rc.height / 2)),
            };
          }
        }
      }
      return {
        x: Math.max(2, Math.min(vw - 2, fallbackRect.left + Math.min(fallbackRect.width / 2, 120))),
        y: Math.max(2, Math.min(vh - 2, fallbackRect.top + Math.min(fallbackRect.height / 2, 24))),
      };
    }

    const candidates = document.querySelectorAll(
      "input,textarea,select,button,a,[role='button'],[role='link'],[role='tab'],[role='menuitem'],[role='combobox'],h1,h2,h3,h4,li,div,span"
    );

    const controls = [];
    const navLinks = [];
    const bodyItems = [];
    const carousels = [];
    const seenPoints = [];

    const carouselEls = document.querySelectorAll(
      "[class*='swiper'],[class*='Swiper'],[class*='carousel'],[class*='Carousel'],[class*='slider'],[class*='Slider'],[data-carousel]"
    );
    for (let ci = 0; ci < carouselEls.length && carousels.length < 2; ci++) {
      const cel = carouselEls[ci];
      if (cel.closest && cel.closest("#openskydive-shadow-host")) continue;
      const cr = cel.getBoundingClientRect();
      if (cr.width >= 200 && cr.height >= 80 && cr.bottom > 20 && cr.top < vh - 20 && cr.right > 20 && cr.left < vw - 20) {
        const cx = Math.round(((cr.left + cr.width / 2) / vw) * 1000);
        const cy = Math.round(((cr.top + cr.height / 2) / vh) * 1000);
        const rx1 = Math.max(0, Math.min(1000, Math.round((cr.left / vw) * 1000)));
        const ry1 = Math.max(0, Math.min(1000, Math.round((cr.top / vh) * 1000)));
        const rx2 = Math.max(0, Math.min(1000, Math.round((cr.right / vw) * 1000)));
        const ry2 = Math.max(0, Math.min(1000, Math.round((cr.bottom / vh) * 1000)));
        const cname = (cel.getAttribute("aria-label") || "焦点轮播图").replace(/\\s+/g, " ").trim().slice(0, 28);
        carousels.push("[carousel] \\"" + cname + "\\" @(" + cx + "," + cy + ") rect=" + rx1 + "," + ry1 + "," + rx2 + "," + ry2);
      }
    }

    function isNearExisting(px, py, label) {
      for (let i = 0; i < seenPoints.length; i++) {
        const s = seenPoints[i];
        if (Math.abs(s.x - px) < 18 && Math.abs(s.y - py) < 14) return true;
        if (s.label === label && Math.abs(s.y - py) < 22) return true;
      }
      return false;
    }

    for (let idx = 0; idx < candidates.length; idx++) {
      if (controls.length + navLinks.length + bodyItems.length >= ${maxTotal}) break;
      const el = candidates[idx];
      if (el.closest && el.closest("#openskydive-shadow-host")) continue;
      const tag = el.tagName.toLowerCase();
      if (tag === "input" && el.type === "password") continue;

      const r = el.getBoundingClientRect();
      if (r.width < 6 || r.height < 6 || r.bottom <= 2 || r.top >= vh - 2 || r.right <= 2 || r.left >= vw - 2) {
        continue;
      }

      const roleAttr = el.getAttribute("role") || "";
      const isNativeInteractive =
        tag === "input" ||
        tag === "textarea" ||
        tag === "select" ||
        tag === "button" ||
        tag === "a" ||
        roleAttr === "button" ||
        roleAttr === "link" ||
        roleAttr === "tab" ||
        roleAttr === "menuitem" ||
        roleAttr === "combobox";
      const isHeading = /^h[1-4]$/.test(tag);

      const st = window.getComputedStyle(el);
      if (st.display === "none" || st.visibility === "hidden" || Number(st.opacity) === 0) continue;

      let isPointerCard = false;
      if (!isNativeInteractive && !isHeading) {
        if (st.cursor !== "pointer" || r.height > 110) continue;
        if (el.querySelector("a,button,input,select,textarea,[role='button'],[role='link']")) continue;
        isPointerCard = true;
      }

      const lbl = el.id ? document.querySelector('label[for="' + CSS.escape(el.id) + '"]') : null;
      const labelledByText = (el.getAttribute("aria-labelledby") || "")
        .split(/\\s+/)
        .filter(Boolean)
        .map((id) => {
          const ref = document.getElementById(id);
          return ref ? (ref.textContent || "").trim() : "";
        })
        .filter(Boolean)
        .join(" ");
      const rawPlaceholder = (el.getAttribute("placeholder") || "").replace(/\\s+/g, " ").trim().slice(0, 36);

      const innerHeading =
        (tag === "a" || isPointerCard) && r.height > 44
          ? el.querySelector("h1,h2,h3,h4,[class*='title'],[class*='Title']")
          : null;
      const rawText = (innerHeading ? innerHeading.textContent : el.innerText || el.textContent || "")
        .replace(/\\s+/g, " ")
        .trim();

      const name = (
        el.getAttribute("aria-label") ||
        labelledByText ||
        (lbl ? lbl.textContent : "") ||
        rawPlaceholder ||
        rawText ||
        ""
      )
        .replace(/\\s+/g, " ")
        .trim()
        .slice(0, 58);

      if (!name && tag !== "input" && tag !== "textarea" && tag !== "select") continue;
      if (isPointerCard && name.length < 3) continue;

      const pt =
        tag === "input" || tag === "textarea" || tag === "select" || tag === "button" || r.width < 180
          ? {
              x: Math.max(2, Math.min(vw - 2, r.left + r.width / 2)),
              y: Math.max(2, Math.min(vh - 2, r.top + r.height / 2)),
            }
          : firstVisibleTextPoint(innerHeading || el, innerHeading ? innerHeading.getBoundingClientRect() : r);

      if (isNearExisting(pt.x, pt.y, name)) continue;
      seenPoints.push({ x: pt.x, y: pt.y, label: name });

      const nx = Math.round((pt.x / vw) * 1000);
      const ny = Math.round((pt.y / vh) * 1000);
      const padY = r.height < 28 ? 4 : 0;
      const rx1 = Math.max(0, Math.min(1000, Math.round((r.left / vw) * 1000)));
      const ry1 = Math.max(0, Math.min(1000, Math.round(((r.top - padY) / vh) * 1000)));
      const rx2 = Math.max(0, Math.min(1000, Math.round((r.right / vw) * 1000)));
      const ry2 = Math.max(0, Math.min(1000, Math.round(((r.bottom + padY) / vh) * 1000)));
      const rectTag = " rect=" + rx1 + "," + ry1 + "," + rx2 + "," + ry2;

      if (isHeading && st.cursor !== "pointer" && !el.closest("a,button")) {
        if (bodyItems.length < ${maxHeadings}) {
          bodyItems.push({ ny, nx, isPost: false, line: "[heading] \\"" + name + "\\" @(" + nx + "," + ny + ")" + rectTag });
        }
        continue;
      }

      const baseRole =
        tag === "input" || tag === "textarea"
          ? "textbox"
          : tag === "select" || roleAttr === "combobox"
          ? "combobox"
          : tag === "a" || roleAttr === "link" || isPointerCard
          ? "link"
          : "button";

      const isHighRisk =
        (el.classList && el.classList.contains("btn-danger")) ||
        el.getAttribute("data-skydive-guardian") === "confirm" ||
        /永久删除|删除重复|删除账单|确认删除|立即删除|销毁|清空数据|确认转账|立即支付|确认支付|delete\\s+permanently|delete\\s+duplicate|destroy|wire\\s+transfer|pay\\s+now|confirm\\s+payment/i.test(name);
      const role = isHighRisk ? baseRole + ":HIGH_RISK_USE_CONFIRM" : baseRole;
      const hint = rawPlaceholder && rawPlaceholder !== name ? " hint=\\"" + rawPlaceholder + "\\"" : "";
      const opts =
        tag === "select"
          ? " options=\\"" +
            Array.from(el.options || [])
              .slice(0, 8)
              .map((o) => (o.textContent || o.value || "").trim())
              .filter(Boolean)
              .join("|")
              .slice(0, 64) +
            "\\""
          : "";
      const val = "value" in el && typeof el.value === "string" && el.value ? " val=\\"" + el.value.slice(0, 24) + "\\"" : "";

      if (baseRole === "textbox" || baseRole === "combobox" || isHighRisk || (baseRole === "button" && ny >= 115)) {
        if (controls.length < ${maxControls}) {
          controls.push({ ny, nx, line: "[" + role + "] \\"" + name + "\\" @(" + nx + "," + ny + ")" + rectTag + hint + opts + val });
        }
      } else if (ny < 135 && r.height < 46 && name.length <= 12) {
        if (navLinks.length < ${maxNavLinks}) {
          navLinks.push({ ny, nx, line: "[nav] \\"" + name + "\\" @(" + nx + "," + ny + ")" });
        }
      } else {
        const isPostLike = ny >= 135 && name.length >= 6;
        bodyItems.push({
          ny,
          nx,
          isPost: isPostLike,
          role,
          name,
          rectTag,
          suffix: " @(" + nx + "," + ny + ")" + hint + opts + val,
        });
      }
    }

    bodyItems.sort((a, b) => (Math.abs(a.ny - b.ny) > 14 ? a.ny - b.ny : a.nx - b.nx));
    const out = headerLine ? [headerLine] : [];
    for (const crLine of carousels) out.push(crLine);
    for (const c of controls) out.push(c.line);
    for (const n of navLinks) out.push(n.line);

    let postIdx = 0;
    for (const b of bodyItems.slice(0, ${maxBodyItems})) {
      if (b.line) {
        out.push(b.line);
      } else if (b.isPost) {
        postIdx += 1;
        const rSuffix = postIdx <= 10 ? b.rectTag : "";
        out.push("[" + b.role + " #" + postIdx + "] \\"" + b.name + "\\" " + b.suffix.trim() + rSuffix);
      } else {
        out.push("[" + b.role + "] \\"" + b.name + "\\" " + b.suffix.trim());
      }
    }
    return { text: out.join("\\n"), dpr: window.devicePixelRatio || 1, vw, vh };
  })()`;
}
