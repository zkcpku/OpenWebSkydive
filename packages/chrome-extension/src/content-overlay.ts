import type { DslCommand, InputScope, Point2D } from "@openskydive/protocol";
import type { BgToOverlayMessage, OverlayToBgMessage } from "./messages.js";

/**
 * Shadow-DOM isolated Skydive Visual & Guard Overlay (`content-overlay.ts`):
 * 1. `SharedControlCursors`: Spring/logarithmic AI Virtual Cursor + angle rotation + `TapBurst`
 *    (user's physical system mouse remains completely untouched!)
 * 2. `DesktopDrawing`: Frosted Liquid Glass `platter`, `box`, `circle`, `arc`, `line`, `label`
 *    with `GlassCloseSurface` hover button and `[[sf:...]]` inline vector icons
 * 3. `Inkwash`: Smooth SVG `pen` / `bg` highlighter / `eraser` with streaming `delta` points
 * 4. `ClickPausePill`: Interactive `confirm` countdown ring (`Tab` allow / `Esc` cancel)
 * 5. `InputGuard`: Detects genuine human physical mouse/keyboard clash or double-`Esc` -> emits `NACK`
 */
(() => {
  if ((window as any).__OPENSKYDIVE_OVERLAY_INSTALLED__) return;
  (window as any).__OPENSKYDIVE_OVERLAY_INSTALLED__ = true;

  const host = document.createElement("div");
  host.id = "openskydive-shadow-host";
  host.style.cssText =
    "all: initial; position: fixed; inset: 0; width: 100vw; height: 100vh; z-index: 2147483647; pointer-events: none; overflow: hidden;";
  const shadow = host.attachShadow({ mode: "open" });

  const style = document.createElement("style");
  style.textContent = `
    :host { all: initial; }
    .stage {
      position: fixed;
      inset: 0;
      width: 100vw;
      height: 100vh;
      pointer-events: none;
      font-family: -apple-system, BlinkMacSystemFont, "SF Pro Display", "Segoe UI", sans-serif;
      user-select: none;
    }
    svg.ink-canvas {
      position: absolute;
      inset: 0;
      width: 100%;
      height: 100%;
      overflow: visible;
      pointer-events: none;
    }
    .glass-platter {
      position: absolute;
      backdrop-filter: blur(12px) saturate(150%);
      -webkit-backdrop-filter: blur(12px) saturate(150%);
      background: linear-gradient(135deg, rgba(56, 189, 248, 0.12), rgba(99, 102, 241, 0.08));
      border: 1.5px solid rgba(56, 189, 248, 0.55);
      box-shadow: 0 10px 32px rgba(15, 23, 42, 0.22), inset 0 1px 0 rgba(255, 255, 255, 0.28);
      pointer-events: none;
      transition: opacity 160ms ease;
    }
    .glass-close-dot {
      position: absolute;
      top: -9px;
      right: -9px;
      width: 18px;
      height: 18px;
      border-radius: 50%;
      border: 1px solid rgba(148, 163, 184, 0.5);
      background: rgba(15, 23, 42, 0.9);
      color: #e2e8f0;
      font-size: 11px;
      line-height: 16px;
      text-align: center;
      cursor: pointer;
      pointer-events: auto;
      opacity: 0.72;
      transition: opacity 120ms ease, transform 120ms ease;
    }
    .glass-close-dot:hover {
      opacity: 1;
      transform: scale(1.15);
      border-color: #38bdf8;
      color: #38bdf8;
    }
    .glass-box {
      position: absolute;
      border-radius: 10px;
      box-shadow: 0 0 0 1px rgba(255,255,255,0.15) inset, 0 6px 20px rgba(14, 165, 233, 0.18);
      pointer-events: none;
    }
    .glass-label {
      position: absolute;
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 5px 11px;
      border-radius: 999px;
      background: rgba(15, 23, 42, 0.84);
      backdrop-filter: blur(10px);
      border: 1px solid rgba(56, 189, 248, 0.55);
      color: #f8fafc;
      font-size: 12.5px;
      line-height: 1.3;
      box-shadow: 0 6px 18px rgba(2, 6, 23, 0.45);
      white-space: nowrap;
      pointer-events: none;
    }
    .glass-label.emphasized { font-weight: 600; }
    .glass-label.headline { font-size: 13.5px; font-weight: 600; }
    .glass-label.title1, .glass-label.largetitle { font-size: 16px; font-weight: 700; }
    .clear-annotations-pill {
      position: fixed;
      top: 12px;
      right: 14px;
      padding: 5px 12px;
      border-radius: 999px;
      background: rgba(15, 23, 42, 0.86);
      border: 1px solid rgba(148, 163, 184, 0.35);
      color: #e2e8f0;
      font-size: 11.5px;
      cursor: pointer;
      pointer-events: auto;
      display: none;
      box-shadow: 0 4px 14px rgba(0, 0, 0, 0.35);
    }
    .clear-annotations-pill.visible { display: inline-flex; align-items: center; gap: 5px; }
    .clear-annotations-pill:hover { border-color: #38bdf8; color: #38bdf8; }
    .ai-cursor {
      position: absolute;
      left: 0;
      top: 0;
      width: 28px;
      height: 28px;
      transform: translate3d(-100px, -100px, 0);
      will-change: transform;
      pointer-events: none;
      opacity: 0;
      transition: opacity 180ms ease;
      filter: drop-shadow(0 4px 10px rgba(14, 165, 233, 0.55));
    }
    .ai-cursor.visible { opacity: 1; }
    .ai-cursor-arrow {
      transform-origin: 4px 4px;
      transition: transform 120ms cubic-bezier(0.22, 1, 0.36, 1);
    }
    .ai-cursor-badge {
      position: absolute;
      left: 18px;
      top: 16px;
      padding: 2px 8px;
      border-radius: 999px;
      background: linear-gradient(135deg, rgba(14, 165, 233, 0.95), rgba(99, 102, 241, 0.95));
      color: #fff;
      font-size: 10.5px;
      font-weight: 600;
      white-space: nowrap;
      box-shadow: 0 4px 12px rgba(15, 23, 42, 0.4);
    }
    .tap-burst {
      position: absolute;
      width: 34px;
      height: 34px;
      margin-left: -17px;
      margin-top: -17px;
      border-radius: 50%;
      border: 2.5px solid #38bdf8;
      background: rgba(56, 189, 248, 0.22);
      animation: skydive-burst 420ms cubic-bezier(0.16, 1, 0.3, 1) forwards;
      pointer-events: none;
    }
    @keyframes skydive-burst {
      0% { transform: scale(0.35); opacity: 1; }
      100% { transform: scale(1.85); opacity: 0; }
    }
    .confirm-pill {
      position: absolute;
      transform: translate(-50%, calc(-100% - 18px));
      min-width: 250px;
      max-width: 340px;
      padding: 10px 14px;
      border-radius: 14px;
      background: rgba(15, 23, 42, 0.94);
      backdrop-filter: blur(14px);
      border: 1.5px solid rgba(244, 63, 94, 0.75);
      color: #f8fafc;
      box-shadow: 0 12px 32px rgba(2, 6, 23, 0.65);
      pointer-events: auto;
      z-index: 10;
    }
    .confirm-header {
      display: flex;
      align-items: center;
      gap: 8px;
      font-size: 12px;
      font-weight: 600;
      color: #fda4af;
      margin-bottom: 6px;
    }
    .confirm-reason {
      font-size: 12px;
      color: #e2e8f0;
      margin-bottom: 9px;
      line-height: 1.35;
    }
    .confirm-actions {
      display: flex;
      gap: 8px;
    }
    .confirm-btn {
      flex: 1;
      padding: 5px 10px;
      border-radius: 8px;
      border: none;
      font-size: 11.5px;
      font-weight: 600;
      cursor: pointer;
    }
    .confirm-btn.allow { background: #10b981; color: #052e16; }
    .confirm-btn.cancel { background: rgba(244, 63, 94, 0.2); color: #fecdd3; border: 1px solid rgba(244, 63, 94, 0.5); }
    .nack-toast {
      position: fixed;
      bottom: 18px;
      left: 50%;
      transform: translateX(-50%);
      padding: 7px 16px;
      border-radius: 999px;
      background: rgba(15, 23, 42, 0.92);
      border: 1px solid rgba(251, 191, 36, 0.65);
      color: #fde68a;
      font-size: 12px;
      font-weight: 600;
      opacity: 0;
      transition: opacity 180ms ease;
      pointer-events: none;
    }
    .nack-toast.visible { opacity: 1; }
    .water-flow-aura {
      position: fixed;
      inset: 0;
      border: 2px solid rgba(56, 189, 248, 0.55);
      box-shadow: inset 0 0 22px rgba(56, 189, 248, 0.28), inset 0 0 4px rgba(99, 102, 241, 0.45);
      opacity: 0;
      transition: opacity 220ms ease;
      pointer-events: none;
    }
    .water-flow-aura.active { opacity: 1; }
    .picker-box {
      position: fixed;
      border: 2px dashed #38bdf8;
      background: rgba(56, 189, 248, 0.12);
      border-radius: 6px;
      pointer-events: none;
      display: none;
    }
    .picker-box.visible { display: block; }
    .picker-tip {
      position: fixed;
      padding: 4px 9px;
      border-radius: 6px;
      background: rgba(15, 23, 42, 0.94);
      border: 1px solid #38bdf8;
      color: #f8fafc;
      font-size: 11.5px;
      font-weight: 600;
      white-space: nowrap;
      pointer-events: none;
      display: none;
    }
    .picker-tip.visible { display: block; }
  `;

  const stage = document.createElement("div");
  stage.className = "stage";

  const glassLayer = document.createElement("div");
  const svgNS = "http://www.w3.org/2000/svg";
  const inkSvg = document.createElementNS(svgNS, "svg");
  inkSvg.setAttribute("class", "ink-canvas");

  const clearPill = document.createElement("button");
  clearPill.className = "clear-annotations-pill";
  clearPill.textContent = "✕ Clear AI Annotations";

  const cursorEl = document.createElement("div");
  cursorEl.className = "ai-cursor";
  cursorEl.innerHTML = `
    <div class="ai-cursor-arrow">
      <svg width="26" height="26" viewBox="0 0 26 26" fill="none">
        <path d="M4 3L22 11.5L13.2 14.2L10.5 23L4 3Z" fill="url(#skydiveGrad)" stroke="#ffffff" stroke-width="1.6" stroke-linejoin="round"/>
        <defs>
          <linearGradient id="skydiveGrad" x1="4" y1="3" x2="22" y2="23" gradientUnits="userSpaceOnUse">
            <stop stop-color="#38bdf8"/>
            <stop offset="1" stop-color="#6366f1"/>
          </linearGradient>
        </defs>
      </svg>
    </div>
    <div class="ai-cursor-badge">OpenSkydive</div>
  `;
  const cursorArrow = cursorEl.querySelector(".ai-cursor-arrow") as HTMLDivElement;
  const cursorBadge = cursorEl.querySelector(".ai-cursor-badge") as HTMLDivElement;

  const nackToast = document.createElement("div");
  nackToast.className = "nack-toast";

  const waterFlowAura = document.createElement("div");
  waterFlowAura.className = "water-flow-aura";

  const pickerBox = document.createElement("div");
  pickerBox.className = "picker-box";
  const pickerTip = document.createElement("div");
  pickerTip.className = "picker-tip";

  stage.append(waterFlowAura, glassLayer, inkSvg, clearPill, pickerBox, pickerTip, cursorEl, nackToast);
  shadow.append(style, stage);

  const attachRoot = () => {
    if (!document.documentElement.contains(host)) {
      document.documentElement.appendChild(host);
    }
  };
  attachRoot();

  // State
  let cursorPos: Point2D = { x: 200, y: 200 };
  let cursorAngle = 0;
  let activeConfirm: { commandId: string; el: HTMLElement; timer: number } | null = null;
  const streamingPaths = new Map<string, { pathEl: SVGPathElement; points: Point2D[] }>();

  // AI Lease state for conflict detection
  let aiLeaseUntil = 0;
  let aiLeaseScope: InputScope = "passive";
  let aiLeaseTarget: Point2D | null = null;
  let aiSessionActive = false;
  let pickerActive = false;
  let lastEscapeWallMs = 0;

  function sendToBg(msg: OverlayToBgMessage): void {
    chrome.runtime.sendMessage(msg).catch(() => {});
  }

  function showNackToast(text: string): void {
    nackToast.textContent = text;
    nackToast.classList.add("visible");
    window.setTimeout(() => nackToast.classList.remove("visible"), 1600);
  }

  function renderSfBadge(rawText: string): string {
    const sfIcons: Record<string, string> = {
      sparkles: "✦",
      waveform: "〰",
      "exclamationmark.triangle": "⚠",
      checkmark: "✓",
      info: "ℹ",
    };
    return rawText.replace(/\[\[sf:([\w.]+)\]\]/g, (_m, name) => sfIcons[name] ?? "◈");
  }

  function buildSmoothSvgPath(pts: Point2D[]): string {
    if (pts.length === 0) return "";
    if (pts.length === 1) return `M ${pts[0].x} ${pts[0].y} l 0.1 0.1`;
    let d = `M ${pts[0].x} ${pts[0].y}`;
    for (let i = 1; i < pts.length - 1; i++) {
      const midX = (pts[i].x + pts[i + 1].x) / 2;
      const midY = (pts[i].y + pts[i + 1].y) / 2;
      d += ` Q ${pts[i].x} ${pts[i].y} ${midX} ${midY}`;
    }
    const last = pts[pts.length - 1];
    d += ` L ${last.x} ${last.y}`;
    return d;
  }

  function updateClearButtonVisibility(): void {
    const hasShapes = glassLayer.childElementCount > 0 || inkSvg.childElementCount > 0;
    clearPill.classList.toggle("visible", hasShapes);
  }

  function clearAllAnnotations(notifyUserClear = false): void {
    glassLayer.replaceChildren();
    inkSvg.replaceChildren();
    streamingPaths.clear();
    updateClearButtonVisibility();
    if (notifyUserClear) {
      sendToBg({ type: "overlay.userClearedAnnotations" });
    }
  }

  clearPill.addEventListener("click", (e) => {
    e.stopPropagation();
    clearAllAnnotations(true);
  });

  function moveVirtualCursor(x: number, y: number, durationMs: number, badge?: string): void {
    attachRoot();
    cursorEl.classList.add("visible");
    if (badge !== undefined) {
      cursorBadge.textContent = badge || "OpenSkydive";
    }
    cursorEl.style.transition =
      durationMs <= 4
        ? "opacity 180ms ease"
        : `transform ${durationMs}ms cubic-bezier(0.22, 1, 0.36, 1), opacity 180ms ease`;
    cursorEl.style.transform = `translate3d(${x}px, ${y}px, 0)`;
    cursorPos = { x, y };
  }

  let lastBurstWallMs = 0;
  function spawnTapBurst(x: number, y: number): void {
    const now = performance.now();
    if (now - lastBurstWallMs < 65) return; // Coalesce compositor animations during >600/min click bursts
    lastBurstWallMs = now;
    const burst = document.createElement("div");
    burst.className = "tap-burst";
    burst.style.left = `${x}px`;
    burst.style.top = `${y}px`;
    stage.appendChild(burst);
    window.setTimeout(() => burst.remove(), 450);
  }

  function attachGlassCloseDot(container: HTMLElement): void {
    const dot = document.createElement("button");
    dot.className = "glass-close-dot";
    dot.title = "Dismiss annotation";
    dot.textContent = "×";
    dot.addEventListener("click", (e) => {
      e.stopPropagation();
      container.remove();
      updateClearButtonVisibility();
    });
    container.appendChild(dot);
  }

  function describeSvgArc(cx: number, cy: number, r: number, startDeg: number, endDeg: number): string {
    const toRad = (deg: number) => ((deg - 90) * Math.PI) / 180;
    const startX = cx + r * Math.cos(toRad(endDeg));
    const startY = cy + r * Math.sin(toRad(endDeg));
    const endX = cx + r * Math.cos(toRad(startDeg));
    const endY = cy + r * Math.sin(toRad(startDeg));
    const sweep = ((endDeg - startDeg) % 360 + 360) % 360;
    const largeArcFlag = sweep > 180 ? "1" : "0";
    return `M ${startX.toFixed(1)} ${startY.toFixed(1)} A ${r} ${r} 0 ${largeArcFlag} 0 ${endX.toFixed(1)} ${endY.toFixed(1)}`;
  }

  function deepElementFromPoint(x: number, y: number): Element | null {
    let curDoc: Document | ShadowRoot = document;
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

  function renderDrawCommand(id: string, cmd: DslCommand): void {
    attachRoot();
    if (cmd.kind === "clear") {
      clearAllAnnotations(false);
      return;
    }

    if (cmd.kind === "platter") {
      const el = document.createElement("div");
      el.className = "glass-platter";
      if (cmd.id) el.dataset.shapeId = cmd.id;
      const left = Math.min(cmd.x1, cmd.x2);
      const top = Math.min(cmd.y1, cmd.y2);
      el.style.left = `${left}px`;
      el.style.top = `${top}px`;
      el.style.width = `${Math.abs(cmd.x2 - cmd.x1)}px`;
      el.style.height = `${Math.abs(cmd.y2 - cmd.y1)}px`;
      el.style.borderRadius = `${cmd.radius}px`;
      el.style.borderColor = cmd.tint;
      attachGlassCloseDot(el);
      glassLayer.appendChild(el);
    } else if (cmd.kind === "box") {
      const el = document.createElement("div");
      el.className = "glass-box";
      if (cmd.id) el.dataset.shapeId = cmd.id;
      const left = Math.min(cmd.x1, cmd.x2);
      const top = Math.min(cmd.y1, cmd.y2);
      el.style.left = `${left}px`;
      el.style.top = `${top}px`;
      el.style.width = `${Math.abs(cmd.x2 - cmd.x1)}px`;
      el.style.height = `${Math.abs(cmd.y2 - cmd.y1)}px`;
      el.style.border = `${cmd.width ?? 2}px solid ${cmd.color}`;
      if (cmd.fillColor) {
        el.style.background = `${cmd.fillColor}26`;
      }
      attachGlassCloseDot(el);
      glassLayer.appendChild(el);
    } else if (cmd.kind === "circle") {
      const c = document.createElementNS(svgNS, "circle");
      if (cmd.id) c.setAttribute("data-shape-id", cmd.id);
      c.setAttribute("cx", String(cmd.cx));
      c.setAttribute("cy", String(cmd.cy));
      c.setAttribute("r", String(cmd.r));
      c.setAttribute("fill", "none");
      c.setAttribute("stroke", cmd.color);
      c.setAttribute("stroke-width", String(cmd.width ?? 2.5));
      inkSvg.appendChild(c);
    } else if (cmd.kind === "arc") {
      const a = document.createElementNS(svgNS, "path");
      if (cmd.id) a.setAttribute("data-shape-id", cmd.id);
      a.setAttribute("d", describeSvgArc(cmd.cx, cmd.cy, cmd.r, cmd.startDeg, cmd.endDeg));
      a.setAttribute("fill", "none");
      a.setAttribute("stroke", cmd.color);
      a.setAttribute("stroke-width", String(cmd.width ?? 2.8));
      a.setAttribute("stroke-linecap", "round");
      inkSvg.appendChild(a);
    } else if (cmd.kind === "line") {
      const p = document.createElementNS(svgNS, "path");
      if (cmd.id) p.setAttribute("data-shape-id", cmd.id);
      p.setAttribute("d", buildSmoothSvgPath(cmd.points));
      p.setAttribute("fill", "none");
      p.setAttribute("stroke", cmd.color);
      p.setAttribute("stroke-width", String(cmd.width ?? 2.5));
      p.setAttribute("stroke-linecap", "round");
      inkSvg.appendChild(p);
    } else if (cmd.kind === "label") {
      const el = document.createElement("div");
      el.className = `glass-label ${cmd.style}${cmd.emphasized ? " emphasized" : ""}`;
      if (cmd.id) el.dataset.shapeId = cmd.id;
      const clampedX = Math.max(8, Math.min(Math.max(8, window.innerWidth - 220), cmd.x));
      const clampedY = Math.max(8, Math.min(Math.max(8, window.innerHeight - 38), cmd.y));
      el.style.left = `${clampedX}px`;
      el.style.top = `${clampedY}px`;
      el.style.borderColor = cmd.color;
      el.textContent = renderSfBadge(cmd.text);
      attachGlassCloseDot(el);
      glassLayer.appendChild(el);
    } else if (cmd.kind === "ink") {
      if (cmd.tool === "eraser") {
        inkSvg.lastElementChild?.remove();
      } else {
        let entry = streamingPaths.get(id);
        if (!entry) {
          const pathEl = document.createElementNS(svgNS, "path");
          pathEl.setAttribute("fill", "none");
          inkSvg.appendChild(pathEl);
          entry = { pathEl, points: [] };
        }
        entry.points = cmd.points;
        entry.pathEl.setAttribute("d", buildSmoothSvgPath(cmd.points));
        entry.pathEl.setAttribute("stroke", cmd.color);
        entry.pathEl.setAttribute(
          "stroke-width",
          String(cmd.penWidth ?? (cmd.tool === "bg" ? 18 : 3.2))
        );
        entry.pathEl.setAttribute("stroke-opacity", cmd.tool === "bg" ? "0.34" : "0.92");
        entry.pathEl.setAttribute("stroke-linecap", "round");
        entry.pathEl.setAttribute("stroke-linejoin", "round");
        streamingPaths.delete(id);
      }
    }

    updateClearButtonVisibility();
  }

  function closeActiveConfirm(approved?: boolean): void {
    if (!activeConfirm) return;
    const { commandId, el, timer } = activeConfirm;
    window.clearTimeout(timer);
    el.remove();
    activeConfirm = null;
    if (approved !== undefined) {
      sendToBg({ type: "overlay.confirmDecision", commandId, approved });
    }
  }

  function openConfirmPrompt(
    commandId: string,
    x: number,
    y: number,
    durationMs: number,
    reason: string
  ): void {
    closeActiveConfirm(false);
    moveVirtualCursor(x, y, 120);
    spawnTapBurst(x, y);

    const pill = document.createElement("div");
    pill.className = "confirm-pill";
    pill.style.left = `${Math.max(140, Math.min(window.innerWidth - 140, x))}px`;
    pill.style.top = `${Math.max(95, y)}px`;
    pill.innerHTML = `
      <div class="confirm-header">⚠ Confirm Sensitive Action (${(durationMs / 1000).toFixed(1)}s)</div>
      <div class="confirm-reason"></div>
      <div class="confirm-actions">
        <button class="confirm-btn allow">Allow Now (Tab)</button>
        <button class="confirm-btn cancel">Cancel (Esc)</button>
      </div>
    `;
    (pill.querySelector(".confirm-reason") as HTMLElement).textContent = reason;

    pill.querySelector(".allow")?.addEventListener("click", (e) => {
      e.stopPropagation();
      closeActiveConfirm(true);
    });
    pill.querySelector(".cancel")?.addEventListener("click", (e) => {
      e.stopPropagation();
      closeActiveConfirm(false);
    });

    stage.appendChild(pill);
    // Auto-cancel if user doesn't approve before timeout (fail-safe default!)
    const timer = window.setTimeout(() => {
      closeActiveConfirm(false);
    }, Math.max(1500, durationMs));

    activeConfirm = { commandId, el: pill, timer };
  }

  // Domain-orthogonal Human Input Conflict Guard (`InputGuard`)
  window.addEventListener(
    "keydown",
    (e) => {
      if (activeConfirm) {
        if (e.key === "Tab") {
          e.preventDefault();
          e.stopPropagation();
          closeActiveConfirm(true);
          return;
        }
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          closeActiveConfirm(false);
          return;
        }
      }

      const now = performance.now();
      if (now < aiLeaseUntil && aiLeaseScope === "keyboard") {
        return; // AI's own synthetic key event
      }

      if (e.key === "Escape") {
        if (now - lastEscapeWallMs < 650) {
          lastEscapeWallMs = 0;
          aiSessionActive = false;
          showNackToast("⏹ Escape pressed twice — AI preempted (NACK)");
          sendToBg({ type: "overlay.humanConflict", scope: "escape", reason: "Escape pressed twice" });
          return;
        }
        lastEscapeWallMs = now;
      }

      if (aiSessionActive && now < aiLeaseUntil + 600 && aiLeaseScope === "keyboard") {
        aiSessionActive = false;
        showNackToast("⌨ Human keyboard takeover — Sent NACK");
        sendToBg({ type: "overlay.humanConflict", scope: "keyboard", reason: "Human keyboard input" });
      }
    },
    { capture: true }
  );

  window.addEventListener(
    "pointermove",
    (e) => {
      if (!pickerActive) return;
      const el = deepElementFromPoint(e.clientX, e.clientY);
      if (!el || host.contains(el)) return;
      const r = el.getBoundingClientRect();
      pickerBox.style.left = `${r.left}px`;
      pickerBox.style.top = `${r.top}px`;
      pickerBox.style.width = `${r.width}px`;
      pickerBox.style.height = `${r.height}px`;
      pickerBox.classList.add("visible");

      const tag = el.tagName.toLowerCase();
      const label = (
        el.getAttribute("aria-label") ||
        el.getAttribute("placeholder") ||
        (el.textContent || "").trim()
      ).slice(0, 28);
      pickerTip.textContent = `<${tag}> ${label ? `"${label}" ` : ""}@(${Math.round(r.left + r.width / 2)},${Math.round(r.top + r.height / 2)})`;
      pickerTip.style.left = `${Math.max(8, Math.min(window.innerWidth - 220, r.left))}px`;
      pickerTip.style.top = `${Math.max(8, r.top - 28)}px`;
      pickerTip.classList.add("visible");
    },
    { capture: true, passive: true }
  );

  window.addEventListener(
    "click",
    (e) => {
      if (!pickerActive) return;
      if (host.contains(e.target as Node)) return;
      e.preventDefault();
      e.stopPropagation();
      const el = deepElementFromPoint(e.clientX, e.clientY);
      pickerActive = false;
      pickerBox.classList.remove("visible");
      pickerTip.classList.remove("visible");
      if (el) {
        const r = el.getBoundingClientRect();
        const tag = el.tagName.toLowerCase();
        const label = (
          el.getAttribute("aria-label") ||
          el.getAttribute("placeholder") ||
          (el.textContent || "").trim()
        ).slice(0, 40);
        sendToBg({
          type: "overlay.elementPicked",
          cssX: Math.round(r.left + r.width / 2),
          cssY: Math.round(r.top + r.height / 2),
          tag,
          label,
        });
      }
    },
    { capture: true }
  );

  window.addEventListener(
    "pointerdown",
    (e) => {
      if (pickerActive) return;
      if (host.contains(e.target as Node)) return;
      const now = performance.now();
      if (now < aiLeaseUntil && aiLeaseTarget) {
        const dx = Math.abs(e.clientX - aiLeaseTarget.x);
        const dy = Math.abs(e.clientY - aiLeaseTarget.y);
        if (dx <= 8 && dy <= 8) {
          return; // AI's own CDP mouse click at leased target
        }
      }
      if (aiSessionActive) {
        aiSessionActive = false;
        showNackToast("🖱 Human pointer takeover — Sent NACK");
        sendToBg({
          type: "overlay.humanConflict",
          scope: "mouseButton",
          reason: `Human clicked at (${Math.round(e.clientX)},${Math.round(e.clientY)})`,
        });
      }
    },
    { capture: true, passive: true }
  );

  chrome.runtime.onMessage.addListener((msg: BgToOverlayMessage, _sender, sendResponse) => {
    switch (msg.type) {
      case "overlay.aiLease": {
        aiSessionActive = msg.scope !== "passive";
        aiLeaseScope = msg.scope;
        aiLeaseTarget = msg.target ?? null;
        aiLeaseUntil = performance.now() + msg.durationMs;
        break;
      }
      case "overlay.prepareClickAndAudit": {
        // Single-hop <0.05ms DOM Guardian probe (piercing Shadow DOM & same-origin iframes) + AI lease + TapBurst!
        if (msg.checkGuardian) {
          const el = deepElementFromPoint(msg.x, msg.y);
          if (el) {
            const input = el.closest("input");
            if (input && input.type === "password") {
              sendResponse({
                ok: true,
                action: "block",
                reason: "Password input field is shielded by Guardian",
              });
              return false;
            }
            const ctrl = el.closest('button, a, [role="button"], input[type="submit"], input[type="button"]');
            if (ctrl) {
              if (ctrl.getAttribute("data-skydive-guardian") === "block") {
                sendResponse({
                  ok: true,
                  action: "block",
                  reason: "Element explicitly shielded by data-skydive-guardian",
                });
                return false;
              }
              const label = (
                (ctrl.getAttribute("aria-label") || "") +
                " " +
                (ctrl.textContent || "") +
                " " +
                ((ctrl as HTMLInputElement).value || "")
              ).trim();
              const isDangerClass =
                ctrl.classList.contains("btn-danger") ||
                ctrl.getAttribute("data-skydive-guardian") === "confirm";
              if (
                isDangerClass ||
                /永久删除|删除重复|删除账单|确认删除|立即删除|销毁|清空数据|确认转账|立即支付|确认支付|delete\s+permanently|delete\s+duplicate|destroy|wire\s+transfer|pay\s+now|confirm\s+payment/i.test(
                  label
                )
              ) {
                sendResponse({
                  ok: true,
                  action: "require_confirm",
                  reason: "Unconfirmed click on high-risk control: " + label.slice(0, 36),
                });
                return false;
              }
            }
          }
        }
        aiSessionActive = true;
        aiLeaseScope = "mouseButton";
        aiLeaseTarget = { x: msg.x, y: msg.y };
        aiLeaseUntil = performance.now() + 280;
        moveVirtualCursor(msg.x, msg.y, 0);
        spawnTapBurst(msg.x, msg.y);
        sendResponse({ ok: true, action: "allow", reason: "" });
        return false;
      }
      case "overlay.cursorMove": {
        moveVirtualCursor(msg.x, msg.y, msg.durationMs, msg.taskBadge);
        break;
      }
      case "overlay.cursorAngle": {
        cursorAngle = msg.degrees;
        cursorArrow.style.transform = `rotate(${cursorAngle}deg)`;
        break;
      }
      case "overlay.clickBurst": {
        moveVirtualCursor(msg.x, msg.y, 0);
        spawnTapBurst(msg.x, msg.y);
        break;
      }
      case "overlay.drawCommand": {
        renderDrawCommand(msg.id, msg.command);
        break;
      }
      case "overlay.inkDelta": {
        let entry = streamingPaths.get(msg.id);
        if (!entry) {
          const pathEl = document.createElementNS(svgNS, "path");
          pathEl.setAttribute("fill", "none");
          pathEl.setAttribute("stroke", msg.color ?? "#f43f5e");
          pathEl.setAttribute("stroke-width", "3.2");
          pathEl.setAttribute("stroke-linecap", "round");
          inkSvg.appendChild(pathEl);
          entry = { pathEl, points: [] };
          streamingPaths.set(msg.id, entry);
        }
        entry.points.push(...msg.points);
        entry.pathEl.setAttribute("d", buildSmoothSvgPath(entry.points));
        updateClearButtonVisibility();
        break;
      }
      case "overlay.clearAll": {
        clearAllAnnotations(false);
        break;
      }
      case "overlay.confirmPrompt": {
        openConfirmPrompt(msg.commandId, msg.x, msg.y, msg.durationMs, msg.reason);
        break;
      }
      case "overlay.confirmCancel": {
        closeActiveConfirm(false);
        break;
      }
      case "overlay.taskBadge": {
        aiSessionActive = Boolean(msg.text);
        waterFlowAura.classList.toggle("active", Boolean(msg.text));
        if (msg.text) {
          cursorBadge.textContent = msg.text;
          cursorEl.classList.add("visible");
        } else {
          cursorBadge.textContent = "OpenSkydive";
        }
        break;
      }
      case "overlay.setPickerMode": {
        attachRoot();
        pickerActive = msg.enabled;
        if (!msg.enabled) {
          pickerBox.classList.remove("visible");
          pickerTip.classList.remove("visible");
        }
        break;
      }
    }
    sendResponse({ ok: true });
    return false;
  });
})();
