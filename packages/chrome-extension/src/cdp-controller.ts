import {
  DisplayFrameFence,
  SleepCreditCalculator,
  computeFastFrameFingerprint,
  computePointerMoveDurationMs,
  diffPrunedAXTree,
  pruneAXTree9Steps,
  type CommandStreamUpdate,
  type CursorSpeedPreset,
  type DslCommand,
  type PeekTabSummary,
  type Point2D,
  type PrunedAXNode,
  type RawAXNode,
  type VisionScalePreset,
} from "@openskydive/protocol";
import type { BgToOverlayMessage, BgToPanelEvent } from "./messages.js";

/**
 * Extracts exact `(width, height)` from a Base64-encoded JPEG in <0.02ms
 * by decoding only the header prefix first (aligned to 4-char Base64 boundary).
 */
export function readJpegDimensions(base64Jpeg: string): { width: number; height: number } | null {
  const parseBinaryHeader = (bin: string): { width: number; height: number } | null => {
    const len = bin.length;
    if (len < 4 || bin.charCodeAt(0) !== 0xff || bin.charCodeAt(1) !== 0xd8) {
      return null;
    }
    let offset = 2;
    while (offset + 9 < len) {
      if (bin.charCodeAt(offset) !== 0xff) {
        offset++;
        continue;
      }
      const marker = bin.charCodeAt(offset + 1);
      if (marker === 0xff) {
        offset++;
        continue;
      }
      if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
        const height = (bin.charCodeAt(offset + 5) << 8) | bin.charCodeAt(offset + 6);
        const width = (bin.charCodeAt(offset + 7) << 8) | bin.charCodeAt(offset + 8);
        return { width, height };
      }
      if (marker === 0xd9 || marker === 0xda) break;
      const segLen = (bin.charCodeAt(offset + 2) << 8) | bin.charCodeAt(offset + 3);
      if (segLen < 2) break;
      offset += 2 + segLen;
    }
    return null;
  };

  try {
    const headChars = Math.min(base64Jpeg.length, 8192) & ~3;
    if (headChars >= 16) {
      const fast = parseBinaryHeader(atob(base64Jpeg.slice(0, headChars)));
      if (fast) return fast;
    }
    return parseBinaryHeader(atob(base64Jpeg));
  } catch {
    return null;
  }
}

const KEY_DEFINITIONS: Record<string, { key: string; code: string; keyCode: number; text?: string }> = {
  Enter: { key: "Enter", code: "Enter", keyCode: 13, text: "\r" },
  Tab: { key: "Tab", code: "Tab", keyCode: 9 },
  Escape: { key: "Escape", code: "Escape", keyCode: 27 },
  Backspace: { key: "Backspace", code: "Backspace", keyCode: 8 },
  Delete: { key: "Delete", code: "Delete", keyCode: 46 },
  Space: { key: " ", code: "Space", keyCode: 32, text: " " },
  ArrowUp: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
  ArrowDown: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
  ArrowLeft: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
  ArrowRight: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
  Home: { key: "Home", code: "Home", keyCode: 36 },
  End: { key: "End", code: "End", keyCode: 35 },
  PageUp: { key: "PageUp", code: "PageUp", keyCode: 33 },
  PageDown: { key: "PageDown", code: "PageDown", keyCode: 34 },
};

function modifierBit(mod: string): number {
  const m = mod.toLowerCase();
  if (m === "alt" || m === "option") return 1;
  if (m === "ctrl" || m === "control") return 2;
  if (m === "meta" || m === "cmd" || m === "command") return 4;
  if (m === "shift") return 8;
  return 0;
}

/**
 * Full-Duplex Chrome DevTools Protocol (`chrome.debugger`) Controller:
 * - Lazy CDP attach + Site Isolation cross-origin re-attach guard (Midscene pattern)
 * - Continuous `Page.startScreencast` + initial `warmupPicture` screenshot
 * - Exact JPEG image pixel -> CSS viewport coordinate mapper
 * - Background non-focus-stealing `Input.dispatchMouseEvent` / `Input.insertText` / `Input.dispatchKeyEvent`
 * - `DisplayFrameFence` causal lock + `SleepCreditCalculator` RTT deduction
 * - 9-step Blink AXTree pruner + incremental DFS diff (`inspect`)
 */
export class CdpTabController {
  private attachedTabId: number | null = null;
  private isScreencasting = false;
  private activeVisionScale: VisionScalePreset | null = null;
  private visionScale: VisionScalePreset = "hd";
  private frameSeq = 0;
  private lastFrameFingerprint = 0;
  private latestFrameImageSize = { width: 1280, height: 800 };
  private latestCssViewport = { width: 1280, height: 800 };
  private frameSpaceByCaptureTs = new Map<
    number,
    { imgW: number; imgH: number; cssW: number; cssH: number }
  >();
  private cursorCss: Point2D = { x: 240, y: 200 };
  private lastDispatchedMouseCss: Point2D | null = null;
  private cursorPreset: CursorSpeedPreset = "balanced";
  private fence = new DisplayFrameFence();
  private sleepCalc = new SleepCreditCalculator(true);
  private sessionStartMonoMs = Date.now();
  private heldModifiers = new Set<string>();
  private heldButtons = new Set<"left" | "right" | "middle">();
  private prevPrunedAx: PrunedAXNode | null = null;
  private pendingConfirms = new Map<string, (approved: boolean) => void>();
  private pendingSleepWaiters = new Set<() => void>();
  private executionEpoch = 0;
  private lastActionWallMs = 0;
  private parentOpenerTabId: number | null = null;
  private pendingChildFollowTabId: number | null = null;
  private followActiveTab = true;
  private attachChain: Promise<unknown> = Promise.resolve();
  private actionQueue: Promise<void> = Promise.resolve();
  private pendingTypingBuf = "";
  private typingDrainPromise: Promise<void> | null = null;
  private cachedTabMeta = { url: "", title: "", incognito: false };
  private cachedOpenTabs: PeekTabSummary[] = [];
  private cachedUiGrounding = "";
  private lastUiGroundingWallMs = 0;
  private uiGroundingInFlight = false;
  private cachedDpr = 1;
  private cachedDomViewport: { width: number; height: number } | null = null;
  private activeTaskBadgeText: string | null = null;
  private lastPreemptSequence = 0;
  private emitToPanel: (evt: BgToPanelEvent) => void;

  constructor(emitToPanel: (evt: BgToPanelEvent) => void) {
    this.emitToPanel = emitToPanel;

    chrome.debugger.onEvent.addListener((source, method, params: any) => {
      if (source.tabId !== this.attachedTabId) return;
      if (method === "Page.screencastFrame" && params) {
        this.handleScreencastFrame(source.tabId!, params);
      } else if (method === "Page.frameNavigated" && !params?.frame?.parentId) {
        this.fence.advanceTabGeneration(Date.now());
        this.prevPrunedAx = null;
        this.lastFrameFingerprint = 0;
        this.lastDispatchedMouseCss = null;
        void this.refreshTabCache();
        void this.refreshUiGrounding();
        // Re-sample UI grounding after SPA / XHR feed hydration settles (e.g. hupu / zhihu / github)
        setTimeout(() => void this.refreshUiGrounding(), 650);
        setTimeout(() => void this.refreshUiGrounding(), 1600);
        if (this.activeTaskBadgeText) {
          setTimeout(() => {
            if (this.activeTaskBadgeText) {
              this.sendOverlay({ type: "overlay.taskBadge", text: this.activeTaskBadgeText });
            }
          }, 120);
        }
      }
    });

    chrome.debugger.onDetach.addListener((source) => {
      if (source.tabId === this.attachedTabId) {
        const returnTabId = this.parentOpenerTabId;
        this.parentOpenerTabId = null;
        this.isScreencasting = false;
        this.activeVisionScale = null;
        this.attachedTabId = null;
        if (returnTabId !== null) {
          this.fence.advanceTabGeneration(Date.now());
          void this.attachToTab(returnTabId).catch(() => {
            this.emitToPanel({
              type: "panel.status",
              attached: false,
              tabId: null,
              message: "Debugger detached",
            });
          });
          return;
        }
        this.emitToPanel({
          type: "panel.status",
          attached: false,
          tabId: null,
          message: "Debugger detached",
        });
      }
    });

    // Event-driven tab metadata cache (`0.00 ms` lookup inside 60fps screencast hot path!)
    chrome.tabs.onUpdated.addListener(() => void this.refreshTabCache());
    chrome.tabs.onActivated.addListener((activeInfo) => {
      void this.refreshTabCache();
      if (
        this.attachedTabId !== null &&
        this.followActiveTab &&
        activeInfo.tabId !== this.attachedTabId &&
        activeInfo.tabId !== this.pendingChildFollowTabId
      ) {
        void this.followUserActivatedTab(activeInfo.tabId);
      }
    });
    chrome.tabs.onRemoved.addListener(() => void this.refreshTabCache());

    // Midscene-style Popup / `target="_blank"` Auto-Follow (with OAuth popup close auto-return!)
    chrome.tabs.onCreated.addListener((tab) => {
      const openedByAiClick = Date.now() - this.lastActionWallMs < 2200;
      if (
        this.attachedTabId !== null &&
        tab.id !== undefined &&
        tab.id !== this.attachedTabId &&
        (tab.openerTabId === this.attachedTabId || openedByAiClick)
      ) {
        const previousParentTabId = this.attachedTabId;
        this.pendingChildFollowTabId = tab.id;
        this.fence.advanceTabGeneration(Date.now());
        if (tab.active === false) {
          void chrome.tabs.update(tab.id, { active: true }).catch(() => {});
        }
        void this.followOpenedChildTab(tab.id, previousParentTabId);
      }
    });
  }

  private async followUserActivatedTab(targetTabId: number): Promise<void> {
    if (targetTabId === this.attachedTabId || targetTabId === this.pendingChildFollowTabId) {
      return;
    }
    try {
      const t = await chrome.tabs.get(targetTabId).catch(() => null);
      if (
        !t ||
        !t.url ||
        targetTabId === this.attachedTabId ||
        targetTabId === this.pendingChildFollowTabId ||
        t.url.startsWith("chrome://") ||
        t.url.startsWith("chrome-extension://") ||
        t.url.startsWith("devtools://")
      ) {
        return;
      }
      this.parentOpenerTabId = null;
      this.fence.advanceTabGeneration(Date.now());
      await this.attachToTab(targetTabId);
    } catch {
      // Ignore transient tab activation errors
    }
  }

  private async followOpenedChildTab(newTabId: number, openerTabId: number): Promise<void> {
    try {
      await this.waitForTabComplete(newTabId, 3000);
      const t = await chrome.tabs.get(newTabId).catch(() => null);
      if (!t || !t.url || t.url.startsWith("chrome://") || t.url.startsWith("chrome-extension://")) {
        return;
      }
      await this.attachToTab(newTabId);
      this.parentOpenerTabId = openerTabId;
    } catch {
      // Keep original attached tab if child popup immediately closed
    } finally {
      if (this.pendingChildFollowTabId === newTabId) {
        this.pendingChildFollowTabId = null;
      }
    }
  }

  get tabId(): number | null {
    return this.attachedTabId;
  }

  configure(opts: {
    cursorPreset?: CursorSpeedPreset;
    collapseSleep?: boolean;
    visionScale?: VisionScalePreset;
    followActiveTab?: boolean;
  }): void {
    if (opts.cursorPreset) this.cursorPreset = opts.cursorPreset;
    if (opts.collapseSleep !== undefined) {
      this.sleepCalc = new SleepCreditCalculator(opts.collapseSleep);
    }
    if (opts.visionScale && opts.visionScale !== this.visionScale) {
      this.visionScale = opts.visionScale;
      this.lastFrameFingerprint = 0;
    }
    if (opts.followActiveTab !== undefined) this.followActiveTab = opts.followActiveTab;
  }

  async prewarmActiveTabMetadata(): Promise<void> {
    await this.refreshTabCache();
  }

  private async refreshTabCache(): Promise<void> {
    try {
      const windowTabs = await chrome.tabs.query({ currentWindow: true });
      const tabId = this.attachedTabId;
      if (tabId) {
        const cur = windowTabs.find((t) => t.id === tabId) ?? (await chrome.tabs.get(tabId).catch(() => null));
        if (cur) {
          this.cachedTabMeta = {
            url: cur.url || "",
            title: cur.title || "",
            incognito: Boolean(cur.incognito),
          };
        }
      }
      this.cachedOpenTabs = windowTabs
        .filter((t) => t.id !== undefined && !t.url?.startsWith("chrome://") && !t.url?.startsWith("chrome-extension://"))
        .slice(0, 8)
        .map((t) => ({
          tabId: t.id!,
          title: t.title || "Untitled",
          url: t.url || "",
          active: t.id === tabId,
        }));
    } catch {
      // Ignore transient tab query errors
    }
  }

  async attachToTab(explicitTabId?: number): Promise<number> {
    const run = this.attachChain.then(
      () => this.attachToTabInternal(explicitTabId),
      () => this.attachToTabInternal(explicitTabId)
    );
    this.attachChain = run.catch(() => {});
    return run;
  }

  private async attachToTabInternal(explicitTabId?: number): Promise<number> {
    this.lastPreemptSequence = 0;
    let targetTabId = explicitTabId;
    const isAttachableUrl = (u?: string) =>
      Boolean(u && !u.startsWith("chrome://") && !u.startsWith("chrome-extension://"));

    if (!targetTabId) {
      const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      if (active?.id && isAttachableUrl(active.url)) {
        targetTabId = active.id;
      } else if (this.attachedTabId) {
        const existing = await chrome.tabs.get(this.attachedTabId).catch(() => null);
        if (existing?.id && isAttachableUrl(existing.url)) {
          targetTabId = existing.id;
        }
      }
      if (!targetTabId) {
        const allTabs = await chrome.tabs.query({});
        const candidate = allTabs
          .filter((t) => t.id !== undefined && isAttachableUrl(t.url))
          .sort((a, b) => (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0))[0];
        if (!candidate?.id) {
          throw new Error("No attachable web tab found. Open an http:// or https:// page first.");
        }
        targetTabId = candidate.id;
      }
    }

    let tab = await chrome.tabs.get(targetTabId);
    const initialUrl = tab.url || tab.pendingUrl || "";
    if (!initialUrl || initialUrl === "about:blank") {
      await this.waitForTabComplete(targetTabId, 3000);
      tab = await chrome.tabs.get(targetTabId);
    }
    if (!isAttachableUrl(tab.url || tab.pendingUrl)) {
      throw new Error(`Cannot attach CDP to restricted URL (${tab.url || tab.pendingUrl}). Open a regular web page first.`);
    }

    // Wait briefly if tab is mid-transition on `about:blank` (Midscene PR #2492 Site Isolation guard)
    if (tab.status === "loading" && (!tab.url || tab.url === "about:blank")) {
      await this.waitForTabComplete(targetTabId, 4000);
    }

    if (this.attachedTabId && this.attachedTabId !== targetTabId) {
      await this.detach();
    }

    let freshlyAttached = false;
    if (this.attachedTabId !== targetTabId) {
      try {
        await chrome.debugger.attach({ tabId: targetTabId }, "1.3");
        freshlyAttached = true;
      } catch (err: any) {
        if (!/already attached/i.test(String(err?.message ?? ""))) {
          throw err;
        }
      }
      this.attachedTabId = targetTabId;
      this.cachedUiGrounding = "";
      this.cachedDomViewport = null;
      this.uiGroundingInFlight = false;
      this.lastFrameFingerprint = 0;
      this.sessionStartMonoMs = Date.now();
    }

    this.prevPrunedAx = null;
    // Parallelize overlay injection + CDP domain enablement (4x faster attach!)
    await Promise.all([
      chrome.scripting
        .executeScript({
          target: { tabId: targetTabId },
          files: ["content-overlay.js"],
        })
        .catch(() => {}),
      this.sendCdp("Page.enable"),
      this.sendCdp("DOM.enable"),
      this.sendCdp("Runtime.enable"),
      this.sendCdp("Emulation.setFocusEmulationEnabled", { enabled: true }).catch(() => {}),
      this.refreshTabCache(),
    ]);
    await this.startScreencastAndWarmup();
    if (freshlyAttached) {
      // Refresh UI grounding & frame once Chrome's ~180ms debugger infobar slide-down finishes
      setTimeout(() => {
        if (this.attachedTabId === targetTabId) {
          void this.captureWarmupFrame();
        }
      }, 240);
    }

    this.emitToPanel({
      type: "panel.status",
      attached: true,
      tabId: targetTabId,
      url: this.cachedTabMeta.url || tab.url,
      message: "CDP Screencast & Dual-Cursor ready",
    });

    return targetTabId;
  }

  private async waitForTabComplete(tabId: number, timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const t = await chrome.tabs.get(tabId).catch(() => null);
      if (!t || (t.status === "complete" && t.url !== "about:blank")) return;
      await new Promise((r) => setTimeout(r, 60));
    }
  }

  private computeVisionScaleParams(cssW: number, cssH: number): {
    targetScale: number;
    maxWidth: number;
    maxHeight: number;
    quality: number;
  } {
    const boundW = this.visionScale === "turbo" ? 960 : 1600;
    const boundH = this.visionScale === "turbo" ? 680 : 1080;
    const quality = this.visionScale === "turbo" ? 80 : 88;
    const targetScale = Math.min(1, boundW / Math.max(1, cssW), boundH / Math.max(1, cssH));
    return {
      targetScale,
      maxWidth: Math.round(cssW * targetScale),
      maxHeight: Math.round(cssH * targetScale),
      quality,
    };
  }

  private async startScreencastAndWarmup(): Promise<void> {
    if (!this.attachedTabId) return;
    const [metrics] = await Promise.all([
      this.sendCdp<any>("Page.getLayoutMetrics").catch(() => null),
      this.refreshTabCache(),
      this.refreshUiGrounding(true),
    ]);
    const cssW = Math.round(
      this.cachedDomViewport?.width ||
        metrics?.cssLayoutViewport?.clientWidth ||
        metrics?.cssVisualViewport?.clientWidth ||
        1280
    );
    const cssH = Math.round(
      this.cachedDomViewport?.height ||
        metrics?.cssLayoutViewport?.clientHeight ||
        metrics?.cssVisualViewport?.clientHeight ||
        800
    );
    this.latestCssViewport = { width: cssW, height: cssH };

    const { maxWidth, maxHeight, quality } = this.computeVisionScaleParams(cssW, cssH);

    // Fast reconnect path: if already screencasting at the same scale, skip stop+start!
    if (!this.isScreencasting || this.activeVisionScale !== this.visionScale) {
      if (this.isScreencasting) {
        await this.sendCdp("Page.stopScreencast").catch(() => {});
        this.isScreencasting = false;
      }

      await this.sendCdp("Page.startScreencast", {
        format: "jpeg",
        quality,
        maxWidth,
        maxHeight,
        everyNthFrame: this.visionScale === "turbo" ? 3 : 2,
      }).catch((err: any) => {
        if (!String(err?.message ?? err).includes("Screencast is already active")) {
          throw err;
        }
      });
      this.isScreencasting = true;
      this.activeVisionScale = this.visionScale;
    }

    // Emit immediate `warmupPicture` at the exact same resolution scale as `Page.startScreencast`
    await this.captureWarmupFrame();
  }

  async captureWarmupFrame(): Promise<void> {
    const tabId = this.attachedTabId;
    if (!tabId) return;
    try {
      const [metrics] = await Promise.all([
        this.sendCdp<any>("Page.getLayoutMetrics"),
        this.refreshTabCache(),
        this.refreshUiGrounding(true),
      ]);

      const cssW = Math.round(
        this.cachedDomViewport?.width ||
          metrics?.cssLayoutViewport?.clientWidth ||
          metrics?.cssVisualViewport?.clientWidth ||
          1280
      );
      const cssH = Math.round(
        this.cachedDomViewport?.height ||
          metrics?.cssLayoutViewport?.clientHeight ||
          metrics?.cssVisualViewport?.clientHeight ||
          800
      );
      this.latestCssViewport = { width: cssW, height: cssH };

      const { targetScale, quality } = this.computeVisionScaleParams(cssW, cssH);
      const dpr = Math.max(1, this.cachedDpr);
      const shot = await this.sendCdp<{ data: string }>("Page.captureScreenshot", {
        format: "jpeg",
        quality,
        clip: {
          x: 0,
          y: 0,
          width: cssW,
          height: cssH,
          scale: targetScale / dpr,
        },
      });

      const dims = readJpegDimensions(shot.data) ?? {
        width: Math.round(cssW * targetScale),
        height: Math.round(cssH * targetScale),
      };
      this.latestFrameImageSize = dims;
      this.frameSeq += 1;
      const fp = computeFastFrameFingerprint(shot.data);
      this.lastFrameFingerprint = fp;
      const warmupCaptureTs = Date.now();
      this.recordFrameSpace(warmupCaptureTs, dims.width, dims.height, cssW, cssH);

      this.emitToPanel({
        type: "panel.screencastFrame",
        frameSeq: this.frameSeq,
        captureTs: warmupCaptureTs,
        tabGeneration: this.fence.tabGeneration,
        width: dims.width,
        height: dims.height,
        cssWidth: cssW,
        cssHeight: cssH,
        jpegBase64: shot.data,
        fingerprint: fp,
        unchanged: false,
        url: this.cachedTabMeta.url,
        title: this.cachedTabMeta.title,
        incognito: this.cachedTabMeta.incognito,
        openTabs: this.cachedOpenTabs,
        uiGrounding: this.cachedUiGrounding,
      });
    } catch {
      // Ignore transient capture error during navigation
    }
  }

  /**
   * Zero-IPC 60fps Screencast hot path (`0.00 ms` metadata lookup + O(1) FNV-1a deduplication):
   * - Fires `Page.screencastFrameAck` non-blocking
   * - Reads pre-cached `cachedTabMeta` & `cachedOpenTabs` (no `await chrome.tabs.*` per frame!)
   * - Flags `unchanged` frames so downstream Omni models skip redundant ViT prefill
   */
  private handleScreencastFrame(_tabId: number, params: any): void {
    void this.sendCdp("Page.screencastFrameAck", { sessionId: params.sessionId }).catch(() => {});

    const data = params.data as string;
    const meta = params.metadata ?? {};
    const cssW = Math.round(
      this.cachedDomViewport?.width || meta.deviceWidth || this.latestCssViewport.width
    );
    const cssH = Math.round(
      this.cachedDomViewport?.height || meta.deviceHeight || this.latestCssViewport.height
    );
    this.latestCssViewport = { width: cssW, height: cssH };

    const dims = readJpegDimensions(data) ?? { width: cssW, height: cssH };
    this.latestFrameImageSize = dims;
    this.frameSeq += 1;

    const fp = computeFastFrameFingerprint(data);
    const unchanged = fp !== 0 && fp === this.lastFrameFingerprint;
    this.lastFrameFingerprint = fp;

    // Keep UI grounding synced on user scroll, SPA tab switches, and async feed renders
    if (!unchanged && Date.now() - this.lastUiGroundingWallMs >= 700) {
      void this.refreshUiGrounding();
    }

    const captureTs = meta.timestamp ? Math.round(meta.timestamp * 1000) : Date.now();
    // Guard against monotonic vs wall clock skew in Chromium screencast metadata
    const normalizedCaptureTs =
      Math.abs(Date.now() - captureTs) < 60_000 ? captureTs : Date.now();
    this.recordFrameSpace(normalizedCaptureTs, dims.width, dims.height, cssW, cssH);

    this.emitToPanel({
      type: "panel.screencastFrame",
      frameSeq: this.frameSeq,
      captureTs: normalizedCaptureTs,
      tabGeneration: this.fence.tabGeneration,
      width: dims.width,
      height: dims.height,
      cssWidth: cssW,
      cssHeight: cssH,
      jpegBase64: data,
      fingerprint: fp,
      unchanged,
      url: this.cachedTabMeta.url,
      title: this.cachedTabMeta.title,
      incognito: this.cachedTabMeta.incognito,
      openTabs: this.cachedOpenTabs,
      uiGrounding: this.cachedUiGrounding,
    });
  }

  /**
   * Fast (<3ms) Stratified Portal-Grade DOM Interactive & Feed Map in `0..1000` viewport space.
   * Balances inputs/buttons, top navbar links (`<=16`), and main-content feed/post links (`<=48`,
   * numbered `#1, #2...` in visual reading order with exact visible-text click coordinates) so
   * dense portals like `hupu.com` / `zhihu.com` / `github.com` never truncate main-body posts!
   */
  private async refreshUiGrounding(force = false): Promise<void> {
    const targetTabId = this.attachedTabId;
    if (!targetTabId || (this.uiGroundingInFlight && !force)) return;
    this.uiGroundingInFlight = true;
    this.lastUiGroundingWallMs = Date.now();
    try {
      const res = await (chrome.debugger.sendCommand(
        { tabId: targetTabId },
        "Runtime.evaluate",
        {
        returnByValue: true,
        expression: `(() => {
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

          // Detect horizontal carousels / hero banners for swipe (drag) grounding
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
            if (controls.length + navLinks.length + bodyItems.length >= 130) break;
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

            // Support SPA post/article cards implemented as <div/li/span style="cursor:pointer">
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

            // Prefer nested heading/title text on multi-line feed cards over noisy metadata counters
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
              if (bodyItems.length < 52) {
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
              if (controls.length < 18) {
                controls.push({ ny, nx, line: "[" + role + "] \\"" + name + "\\" @(" + nx + "," + ny + ")" + rectTag + hint + opts + val });
              }
            } else if (ny < 135 && r.height < 46 && name.length <= 12) {
              if (navLinks.length < 18) {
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
          for (const b of bodyItems.slice(0, 26)) {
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
        })()`,
      }) as Promise<{ result?: { value?: { text?: string; dpr?: number; vw?: number; vh?: number } } }>);
      if (this.attachedTabId !== targetTabId) return;
      const val = res?.result?.value;
      if (val && typeof val.text === "string") {
        this.cachedUiGrounding = val.text;
        if (typeof val.dpr === "number" && val.dpr > 0) {
          this.cachedDpr = val.dpr;
        }
        if (typeof val.vw === "number" && val.vw > 0 && typeof val.vh === "number" && val.vh > 0) {
          this.cachedDomViewport = { width: Math.round(val.vw), height: Math.round(val.vh) };
        }
      }
    } catch {
      // Ignore transient navigation errors
    } finally {
      if (this.attachedTabId === targetTabId) {
        this.uiGroundingInFlight = false;
      }
    }
  }

  private recordFrameSpace(
    captureTs: number,
    imgW: number,
    imgH: number,
    cssW: number,
    cssH: number
  ): void {
    this.frameSpaceByCaptureTs.set(captureTs, { imgW, imgH, cssW, cssH });
    if (this.frameSpaceByCaptureTs.size > 48) {
      const oldestKey = this.frameSpaceByCaptureTs.keys().next().value;
      if (oldestKey !== undefined) {
        this.frameSpaceByCaptureTs.delete(oldestKey);
      }
    }
  }

  /**
   * Maps image-pixel coordinates from the screencast JPEG frame space
   * into exact CSS viewport points expected by `Input.dispatchMouseEvent` and DOM overlays.
   * Binds to `captureTs`'s exact `{ imgW, imgH, cssW, cssH }` when available so cross-frame
   * DPR/scale transitions never skew coordinates in flight.
   */
  private imageToCssPoint(imgX: number, imgY: number, captureTs?: number): Point2D {
    const bound = captureTs !== undefined ? this.frameSpaceByCaptureTs.get(captureTs) : undefined;
    const cssW = bound?.cssW ?? this.latestCssViewport.width;
    const cssH = bound?.cssH ?? this.latestCssViewport.height;
    const imgW = bound?.imgW ?? this.latestFrameImageSize.width;
    const imgH = bound?.imgH ?? this.latestFrameImageSize.height;
    const scaleX = cssW / Math.max(1, imgW);
    const scaleY = cssH / Math.max(1, imgH);
    return {
      x: Math.max(0, Math.min(cssW - 1, Math.round(imgX * scaleX))),
      y: Math.max(0, Math.min(cssH - 1, Math.round(imgY * scaleY))),
    };
  }

  private sendOverlay(msg: BgToOverlayMessage): void {
    if (!this.attachedTabId) return;
    chrome.tabs.sendMessage(this.attachedTabId, msg).catch(() => {});
  }

  /**
   * Ensures AI lease reaches the Content Script's `InputGuard` BEFORE CDP injects
   * synthetic mouse/key events into Blink, preventing false-positive human conflict NACKs.
   */
  private async sendOverlaySync(msg: BgToOverlayMessage): Promise<void> {
    if (!this.attachedTabId) return;
    await chrome.tabs.sendMessage(this.attachedTabId, msg).catch(() => {});
  }

  private async sendCdp<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T> {
    if (!this.attachedTabId) {
      await this.attachToTab();
    }
    const tabId = this.attachedTabId!;
    try {
      return (await chrome.debugger.sendCommand({ tabId }, method, params)) as T;
    } catch (err: any) {
      const msg = String(err?.message ?? err);
      if (msg.includes("not attached") || msg.includes("detached")) {
        await chrome.debugger.attach({ tabId }, "1.3");
        if (!this.isScreencasting) {
          await this.startScreencastAndWarmup();
        }
        return (await chrome.debugger.sendCommand({ tabId }, method, params)) as T;
      }
      throw err;
    }
  }

  onHumanConflict(scope: any, reason: string): void {
    const now = Date.now();
    this.fence.retireUpTo(now);
    this.executionEpoch += 1;
    void this.releaseAllHeldInputs();
    this.cancelPendingConfirms();
    this.cancelPendingSleeps();

    this.emitToPanel({
      type: "panel.humanNack",
      scope,
      retiredFrameTs: now,
      tabGeneration: this.fence.tabGeneration,
      reason,
    });
  }

  onConfirmDecision(commandId: string, approved: boolean): void {
    const resolver = this.pendingConfirms.get(commandId);
    if (resolver) {
      this.pendingConfirms.delete(commandId);
      resolver(approved);
    }
  }

  preemptAll(_reason: string): void {
    this.fence.retireUpTo(Date.now());
    this.executionEpoch += 1;
    void this.releaseAllHeldInputs();
    this.cancelPendingConfirms();
    this.cancelPendingSleeps();
  }

  private cancelPendingConfirms(): void {
    this.sendOverlay({ type: "overlay.confirmCancel" });
    for (const resolve of this.pendingConfirms.values()) {
      resolve(false);
    }
    this.pendingConfirms.clear();
  }

  private cancelPendingSleeps(): void {
    for (const wake of this.pendingSleepWaiters) {
      wake();
    }
    this.pendingSleepWaiters.clear();
  }

  private sleepInterruptible(ms: number, epoch: number): Promise<void> {
    if (ms <= 0 || epoch !== this.executionEpoch) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.pendingSleepWaiters.delete(finish);
        resolve();
      };
      const timer = setTimeout(finish, ms);
      this.pendingSleepWaiters.add(finish);
    });
  }

  /**
   * Serialized actor-style execution queue (`DesktopControl.SkydiveActions` equivalent),
   * with immediate 0ms speculative `begin` cursor dispatch (`Pipeline Overlapping`) and
   * micro-batched `LiveTyping` coalescing (`<0.25 ms/char`).
   */
  enqueueBatch(batchSeq: number, updates: CommandStreamUpdate[], preemptSequence?: number): void {
    const enqueuedAt = Date.now();
    if (preemptSequence !== undefined && preemptSequence > this.lastPreemptSequence) {
      this.lastPreemptSequence = preemptSequence;
      this.executionEpoch += 1;
      this.pendingTypingBuf = "";
      void this.releaseAllHeldInputs();
      this.cancelPendingConfirms();
      this.cancelPendingSleeps();
      for (const upd of updates) {
        if (upd.inputFrameCaptureTs > 0) {
          this.fence.retireUpTo(upd.inputFrameCaptureTs);
        }
      }
    }
    const epochAtEnqueue = this.executionEpoch;

    // Out-of-band 0ms preemption: unblock any awaiting `confirm` ClickPausePill countdown immediately!
    if (updates.some((u) => u.op === "cancelled" || u.command?.kind === "confirm_cancel")) {
      this.pendingTypingBuf = "";
      this.cancelPendingConfirms();
    }

    // Immediate 0ms visual cursor launch on genuinely pre-newline speculative `begin` updates!
    const readyIdsInBatch = new Set(updates.filter((u) => u.op === "ready").map((u) => u.id));
    for (const upd of updates) {
      if (upd.op === "begin" && upd.previewTarget && !readyIdsInBatch.has(upd.id)) {
        if (!this.fence.check(upd.inputFrameCaptureTs, upd.tabGeneration).stale) {
          const cssPt = this.imageToCssPoint(
            upd.previewTarget.x,
            upd.previewTarget.y,
            upd.inputFrameCaptureTs
          );
          this.sendOverlay({
            type: "overlay.cursorMove",
            x: cssPt.x,
            y: cssPt.y,
            durationMs: this.cursorPreset === "fast" ? 0 : 75,
          });
        }
      }
    }

    this.actionQueue = this.actionQueue
      .then(() => this.runUpdates(batchSeq, updates, epochAtEnqueue, enqueuedAt))
      .catch(() => {});
  }

  private queueLiveTypingDelta(delta: string, epoch: number): void {
    this.pendingTypingBuf += delta;
    if (this.typingDrainPromise) return;
    this.typingDrainPromise = (async () => {
      await this.sendOverlaySync({ type: "overlay.aiLease", scope: "keyboard", durationMs: 320 });
      while (this.pendingTypingBuf.length > 0) {
        if (epoch !== this.executionEpoch) {
          this.pendingTypingBuf = "";
          break;
        }
        const chunk = this.pendingTypingBuf;
        this.pendingTypingBuf = "";
        await this.sendCdp("Input.insertText", { text: chunk });
      }
      this.typingDrainPromise = null;
    })().catch(() => {
      this.typingDrainPromise = null;
    });
  }

  private async flushLiveTyping(): Promise<void> {
    if (this.typingDrainPromise) {
      await this.typingDrainPromise;
    }
  }

  private async runUpdates(
    batchSeq: number,
    updates: CommandStreamUpdate[],
    epoch: number,
    enqueuedAt: number
  ): Promise<void> {
    const startedAt = Date.now();
    const readyToStartMs = Math.max(0, startedAt - enqueuedAt);
    const completedLines: string[] = [];
    let skippedStaleCount = 0;
    let sleepCreditSavedMs = 0;

    for (let i = 0; i < updates.length; i++) {
      const upd = updates[i];
      if (epoch !== this.executionEpoch) break;

      if (upd.op === "cancelled") {
        this.pendingTypingBuf = "";
        await this.flushLiveTyping();
        await this.releaseAllHeldInputs();
        this.cancelPendingConfirms();
        continue;
      }

      // 1. Frame-level causal fence check (`DisplayFrameFence`)
      // Passive commands (`inspect`, `say`, `vfs`, `task`) and `clear` never mis-click stale coordinates.
      const bypassFence = upd.command?.scope === "passive" || upd.command?.kind === "clear";
      const fenceCheck = this.fence.check(upd.inputFrameCaptureTs, upd.tabGeneration);
      if (!bypassFence && fenceCheck.stale) {
        skippedStaleCount += 1;
        continue;
      }

      if (upd.op === "begin") {
        // Already launched in 0ms inside `enqueueBatch`!
        continue;
      }

      if (upd.op === "delta") {
        if (upd.typingDelta) {
          this.queueLiveTypingDelta(upd.typingDelta, epoch);
        }
        if (upd.inkPointsDelta && upd.inkPointsDelta.length > 0) {
          const cssPts = upd.inkPointsDelta.map((p) =>
            this.imageToCssPoint(p.x, p.y, upd.inputFrameCaptureTs)
          );
          this.sendOverlay({ type: "overlay.inkDelta", id: upd.id, points: cssPts });
        }
        continue;
      }

      if (upd.op === "ready" && upd.command) {
        await this.flushLiveTyping();
        if (epoch !== this.executionEpoch) break;

        // Lookahead Action Chaining: skip speculative `begin` entries to see if the next
        // executable command is an immediate `click`, collapsing redundant intermediate IPC!
        let nextReadyCmd: DslCommand | undefined;
        if (upd.command.kind === "move") {
          for (let j = i + 1; j < updates.length; j++) {
            if (updates[j].op === "begin") continue;
            if (updates[j].op === "ready") nextReadyCmd = updates[j].command;
            break;
          }
        }
        const nextIsImmediateClick = nextReadyCmd?.kind === "click";

        const saved = await this.performCommand(
          upd.id,
          upd.command,
          upd.inputFrameCaptureTs,
          epoch,
          nextIsImmediateClick
        );
        sleepCreditSavedMs += saved;
        if (upd.rawLine) completedLines.push(upd.rawLine.trim());
      }
    }

    await this.flushLiveTyping();
    if (completedLines.length > 0) {
      void this.refreshUiGrounding();
    }

    if (completedLines.length > 0 || skippedStaleCount > 0) {
      this.emitToPanel({
        type: "panel.commandResults",
        batchSeq,
        completedLines,
        skippedStaleCount,
        heldModifiers: Array.from(this.heldModifiers),
        cursor: this.cursorCss,
        readyToStartMs,
        executionMs: Date.now() - startedAt,
        sleepCreditSavedMs,
      });
    }
  }

  private currentModifierMask(): number {
    let mask = 0;
    for (const m of this.heldModifiers) mask |= modifierBit(m);
    return mask;
  }

  private async releaseAllHeldInputs(): Promise<void> {
    if (!this.attachedTabId) {
      this.heldModifiers.clear();
      this.heldButtons.clear();
      return;
    }
    for (const btn of this.heldButtons) {
      await this.sendCdp("Input.dispatchMouseEvent", {
        type: "mouseReleased",
        x: this.cursorCss.x,
        y: this.cursorCss.y,
        button: btn,
        clickCount: 1,
      }).catch(() => {});
    }
    this.heldButtons.clear();

    for (const key of this.heldModifiers) {
      const def = KEY_DEFINITIONS[key];
      await this.sendCdp("Input.dispatchKeyEvent", {
        type: "keyUp",
        key,
        code: def?.code ?? key,
      }).catch(() => {});
    }
    this.heldModifiers.clear();
  }

  private async performCommand(
    id: string,
    cmd: DslCommand,
    captureTs: number,
    epoch: number,
    nextIsImmediateClick = false
  ): Promise<number> {
    if (cmd.kind !== "sleep") {
      this.sleepCalc.onNonSleepAction();
    }
    if (cmd.kind === "click" || cmd.kind === "press" || cmd.kind === "hotkey") {
      this.lastActionWallMs = Date.now();
    }

    switch (cmd.kind) {
      case "move": {
        const dest = cmd.relative
          ? {
              x: Math.max(0, Math.min(this.latestCssViewport.width - 1, this.cursorCss.x + cmd.x)),
              y: Math.max(0, Math.min(this.latestCssViewport.height - 1, this.cursorCss.y + cmd.y)),
            }
          : this.imageToCssPoint(cmd.x, cmd.y, captureTs);
        const dist = Math.hypot(dest.x - this.cursorCss.x, dest.y - this.cursorCss.y);
        const dur = computePointerMoveDurationMs(dist, cmd.speed, this.cursorPreset);

        if (nextIsImmediateClick && dur === 0) {
          // Zero-IPC fast path: `click` immediately follows in the same batch and will
          // move virtual cursor + register AI lease + dispatch mouse events in 1 pipelined hop!
          this.cursorCss = dest;
          return 0;
        }

        this.sendOverlay({ type: "overlay.aiLease", scope: "pointer", target: dest, durationMs: dur + 120 });
        this.sendOverlay({ type: "overlay.cursorMove", x: dest.x, y: dest.y, durationMs: dur });
        if (dur > 0) await this.sleepInterruptible(dur, epoch);
        if (epoch !== this.executionEpoch) return 0;

        this.cursorCss = dest;
        if (!nextIsImmediateClick) {
          await this.sendCdp("Input.dispatchMouseEvent", {
            type: "mouseMoved",
            x: dest.x,
            y: dest.y,
            modifiers: this.currentModifierMask(),
          });
          this.lastDispatchedMouseCss = dest;
        }
        return 0;
      }

      case "angle": {
        this.sendOverlay({ type: "overlay.cursorAngle", degrees: cmd.degrees });
        return 0;
      }

      case "click": {
        const target =
          cmd.x !== undefined && cmd.y !== undefined
            ? this.imageToCssPoint(cmd.x, cmd.y, captureTs)
            : this.cursorCss;
        this.cursorCss = target;

        // Single-hop <0.5ms Content-Script DOM Guardian probe + AI lease + TapBurst!
        const checkGuardian = !id.endsWith("_exec");
        let prepRes: { ok?: boolean; action?: "allow" | "block" | "require_confirm"; reason?: string } | null = null;
        if (this.attachedTabId) {
          prepRes = await chrome.tabs
            .sendMessage(this.attachedTabId, {
              type: "overlay.prepareClickAndAudit",
              x: target.x,
              y: target.y,
              button: cmd.button,
              checkGuardian,
            } satisfies BgToOverlayMessage)
            .catch(() => null);
        }

        // Fallback to CDP hit-test only if content script wasn't reachable yet
        const domCheck =
          prepRes && prepRes.action
            ? { action: prepRes.action, reason: prepRes.reason ?? "" }
            : checkGuardian
            ? await this.auditDomClickTarget(target.x, target.y)
            : { action: "allow" as const, reason: "" };

        if (domCheck.action === "block") {
          const checkId = `guard_${id}`;
          this.emitToPanel({
            type: "panel.guardianEvent",
            checkId,
            commandId: id,
            stage: "started",
            reason: domCheck.reason,
          });
          this.emitToPanel({
            type: "panel.guardianEvent",
            checkId,
            commandId: id,
            stage: "finished",
            outcome: "blocked",
            reason: domCheck.reason,
          });
          return 0;
        }

        if (domCheck.action === "require_confirm") {
          const checkId = `guard_${id}`;
          this.emitToPanel({
            type: "panel.guardianEvent",
            checkId,
            commandId: id,
            stage: "started",
            reason: domCheck.reason,
          });
          const approved = await new Promise<boolean>((resolve) => {
            this.pendingConfirms.set(id, resolve);
            this.sendOverlay({
              type: "overlay.confirmPrompt",
              commandId: id,
              x: target.x,
              y: target.y,
              durationMs: 3500,
              reason: `🛡 Guardian: ${domCheck.reason}`,
            });
          });
          this.emitToPanel({
            type: "panel.guardianEvent",
            checkId,
            commandId: id,
            stage: "finished",
            outcome: approved ? "allowed" : "blocked",
            reason: domCheck.reason,
          });
          if (!approved || epoch !== this.executionEpoch) {
            return 0;
          }
          await this.sendOverlaySync({
            type: "overlay.aiLease",
            scope: "mouseButton",
            target,
            durationMs: 280,
          });
        }

        // FIFO-pipelined CDP dispatch: sends mouseMoved (if cursor moved) + mousePressed + mouseReleased
        // back-to-back onto Blink's ordered InputHandler queue in a single compositor round-trip!
        const modMask = this.currentModifierMask();
        const cdpPipeline: Promise<unknown>[] = [];
        if (
          !this.lastDispatchedMouseCss ||
          this.lastDispatchedMouseCss.x !== target.x ||
          this.lastDispatchedMouseCss.y !== target.y
        ) {
          cdpPipeline.push(
            this.sendCdp("Input.dispatchMouseEvent", {
              type: "mouseMoved",
              x: target.x,
              y: target.y,
              modifiers: modMask,
            })
          );
          this.lastDispatchedMouseCss = target;
        }

        const btnMask = cmd.button === "right" ? 2 : cmd.button === "middle" ? 4 : 1;
        for (let c = 1; c <= cmd.count; c++) {
          const pressStep: Promise<unknown>[] = [...cdpPipeline];
          cdpPipeline.length = 0;
          pressStep.push(
            this.sendCdp("Input.dispatchMouseEvent", {
              type: "mousePressed",
              x: target.x,
              y: target.y,
              button: cmd.button,
              buttons: btnMask,
              pointerType: "mouse",
              clickCount: c,
              modifiers: modMask,
            })
          );
          await Promise.all(pressStep);
          await this.sendCdp("Input.dispatchMouseEvent", {
            type: "mouseReleased",
            x: target.x,
            y: target.y,
            button: cmd.button,
            buttons: 0,
            pointerType: "mouse",
            clickCount: c,
            modifiers: modMask,
          });
        }
        return 0;
      }

      case "drag": {
        const pts = cmd.waypoints.map((p) => this.imageToCssPoint(p.x, p.y, captureTs));
        const start = pts[0];
        this.cursorCss = start;
        await this.sendOverlaySync({
          type: "overlay.aiLease",
          scope: "mouseButton",
          target: start,
          durationMs: 1200,
        });
        this.sendOverlay({ type: "overlay.cursorMove", x: start.x, y: start.y, durationMs: 30 });
        await this.sendCdp("Input.dispatchMouseEvent", {
          type: "mouseMoved",
          x: start.x,
          y: start.y,
          pointerType: "mouse",
        });
        await this.sendCdp("Input.dispatchMouseEvent", {
          type: "mousePressed",
          x: start.x,
          y: start.y,
          button: "left",
          buttons: 1,
          clickCount: 1,
          pointerType: "mouse",
        });
        this.heldButtons.add("left");

        for (let i = 1; i < pts.length; i++) {
          const prev = pts[i - 1];
          const next = pts[i];
          const steps = 8;
          for (let s = 1; s <= steps; s++) {
            if (epoch !== this.executionEpoch) return 0;
            const ix = Math.round(prev.x + ((next.x - prev.x) * s) / steps);
            const iy = Math.round(prev.y + ((next.y - prev.y) * s) / steps);
            this.cursorCss = { x: ix, y: iy };
            this.sendOverlay({ type: "overlay.cursorMove", x: ix, y: iy, durationMs: 12 });
            await this.sendCdp("Input.dispatchMouseEvent", {
              type: "mouseMoved",
              x: ix,
              y: iy,
              button: "left",
              buttons: 1,
              pointerType: "mouse",
            });
            await new Promise((r) => setTimeout(r, 12));
          }
        }

        const end = pts[pts.length - 1];
        await this.sendCdp("Input.dispatchMouseEvent", {
          type: "mouseReleased",
          x: end.x,
          y: end.y,
          button: "left",
          buttons: 0,
          clickCount: 1,
          pointerType: "mouse",
        });
        this.heldButtons.delete("left");
        setTimeout(() => {
          void this.refreshUiGrounding();
        }, 120);
        return 0;
      }

      case "scroll": {
        const vw = Math.max(1, this.latestCssViewport.width);
        const vh = Math.max(1, this.latestCssViewport.height);
        let target: Point2D;
        if (cmd.x !== undefined && cmd.y !== undefined) {
          target = this.imageToCssPoint(cmd.x, cmd.y, captureTs);
          this.cursorCss = target;
        } else if (
          this.cursorCss.y < 120 ||
          this.cursorCss.y > vh - 60 ||
          this.cursorCss.x < 80 ||
          this.cursorCss.x > vw * 0.7
        ) {
          // Avoid firing wheel events onto fixed top navbars or sticky right sidebars
          target = { x: Math.round(vw * 0.42), y: Math.round(vh * 0.52) };
        } else {
          target = this.cursorCss;
        }

        const effDy = cmd.dy !== 0 && Math.abs(cmd.dy) <= 15 ? cmd.dy * 100 : cmd.dy;
        const effDx = cmd.dx !== 0 && Math.abs(cmd.dx) <= 15 ? cmd.dx * 100 : cmd.dx;

        this.sendOverlay({
          type: "overlay.aiLease",
          scope: "pointer",
          target,
          durationMs: 260,
        });

        const beforeRes = await this.sendCdp<{
          result?: { value?: { docTop: number; docLeft: number; innerSum: number } };
        }>("Runtime.evaluate", {
          returnByValue: true,
          expression: `(() => {
            const se = document.scrollingElement || document.documentElement;
            const docTop = se ? se.scrollTop : window.scrollY;
            const docLeft = se ? se.scrollLeft : window.scrollX;
            let innerSum = 0;
            let el = document.elementFromPoint(${target.x}, ${target.y});
            while (el && el !== document.body && el !== document.documentElement) {
              innerSum += el.scrollTop + el.scrollLeft;
              el = el.parentElement;
            }
            return { docTop, docLeft, innerSum };
          })()`,
        }).catch(() => null);
        const beforeScroll = beforeRes?.result?.value ?? { docTop: 0, docLeft: 0, innerSum: 0 };

        await this.sendCdp("Input.dispatchMouseEvent", {
          type: "mouseWheel",
          x: target.x,
          y: target.y,
          deltaX: effDx,
          deltaY: effDy,
        });

        // Verify wheel took effect in full; if clamped/lagging in compositor smooth-scroll or swallowed by a sticky overlay, snap deterministically
        await this.sendCdp("Runtime.evaluate", {
          returnByValue: true,
          expression: `(() => {
            const se = document.scrollingElement || document.documentElement;
            const afterDocTop = se ? se.scrollTop : window.scrollY;
            const afterDocLeft = se ? se.scrollLeft : window.scrollX;
            let afterInnerSum = 0;
            let cur = document.elementFromPoint(${target.x}, ${target.y});
            let innerScrollable = null;
            while (cur && cur !== document.body && cur !== document.documentElement) {
              afterInnerSum += cur.scrollTop + cur.scrollLeft;
              if (!innerScrollable) {
                const st = window.getComputedStyle(cur);
                const canY = /(auto|scroll|overlay)/.test(st.overflowY) && cur.scrollHeight > cur.clientHeight + 8;
                const canX = /(auto|scroll|overlay)/.test(st.overflowX) && cur.scrollWidth > cur.clientWidth + 8;
                if (
                  (canY && ((${effDy} > 0 && cur.scrollTop + cur.clientHeight < cur.scrollHeight - 2) || (${effDy} < 0 && cur.scrollTop > 2))) ||
                  (canX && ((${effDx} > 0 && cur.scrollLeft + cur.clientWidth < cur.scrollWidth - 2) || (${effDx} < 0 && cur.scrollLeft > 2)))
                ) {
                  innerScrollable = cur;
                }
              }
              cur = cur.parentElement;
            }
            const docDeltaY = afterDocTop - (${beforeScroll.docTop});
            const docDeltaX = afterDocLeft - (${beforeScroll.docLeft});
            const innerDelta = afterInnerSum - (${beforeScroll.innerSum});
            if (Math.abs(innerDelta) >= 2) return true;
            if (Math.abs(docDeltaY) >= 1 || Math.abs(docDeltaX) >= 1) {
              if (se) {
                const maxTop = Math.max(0, se.scrollHeight - se.clientHeight);
                const maxLeft = Math.max(0, se.scrollWidth - se.clientWidth);
                const wantTop = Math.max(0, Math.min(maxTop, (${beforeScroll.docTop}) + (${effDy})));
                const wantLeft = Math.max(0, Math.min(maxLeft, (${beforeScroll.docLeft}) + (${effDx})));
                if (Math.abs(se.scrollTop - wantTop) > 4 || Math.abs(se.scrollLeft - wantLeft) > 4) {
                  se.scrollTo({ left: wantLeft, top: wantTop, behavior: "instant" });
                }
              }
              return true;
            }
            if (innerScrollable) {
              innerScrollable.scrollBy({ left: ${effDx}, top: ${effDy}, behavior: "instant" });
              return true;
            }
            if (se) {
              se.scrollBy({ left: ${effDx}, top: ${effDy}, behavior: "instant" });
            } else {
              window.scrollBy(${effDx}, ${effDy});
            }
            return true;
          })()`,
        }).catch(() => {});

        setTimeout(() => {
          void this.refreshUiGrounding();
        }, 90);
        return 0;
      }

      case "hold": {
        const lower = cmd.target.toLowerCase();
        if (lower === "left" || lower === "right" || lower === "middle") {
          this.heldButtons.add(lower);
          await this.sendOverlaySync({
            type: "overlay.aiLease",
            scope: "mouseButton",
            target: this.cursorCss,
            durationMs: 500,
          });
          await this.sendCdp("Input.dispatchMouseEvent", {
            type: "mousePressed",
            x: this.cursorCss.x,
            y: this.cursorCss.y,
            button: lower,
            clickCount: 1,
            pointerType: "mouse",
          });
        } else {
          this.heldModifiers.add(cmd.target);
        }
        return 0;
      }

      case "release": {
        if (!cmd.target) {
          await this.releaseAllHeldInputs();
        } else {
          const lower = cmd.target.toLowerCase() as "left" | "right" | "middle";
          if (this.heldButtons.has(lower)) {
            this.heldButtons.delete(lower);
            await this.sendCdp("Input.dispatchMouseEvent", {
              type: "mouseReleased",
              x: this.cursorCss.x,
              y: this.cursorCss.y,
              button: lower,
              clickCount: 1,
            });
          }
          this.heldModifiers.delete(cmd.target);
        }
        return 0;
      }

      case "text": {
        // Enforce Skydive's invariant: clear held modifiers before literal text insertion
        if (this.heldModifiers.size > 0) {
          this.heldModifiers.clear();
        }
        const remainder = cmd.text.slice(cmd.alreadyStreamedLength ?? 0);
        if (remainder.length > 0) {
          await this.sendOverlaySync({ type: "overlay.aiLease", scope: "keyboard", durationMs: 260 });
          await this.sendCdp("Input.insertText", { text: remainder });
        }
        return 0;
      }

      case "press": {
        await this.sendOverlaySync({ type: "overlay.aiLease", scope: "keyboard", durationMs: 260 });
        await this.dispatchKeyCombo([cmd.key]);
        return 0;
      }

      case "select": {
        const target = this.imageToCssPoint(cmd.x, cmd.y, captureTs);
        this.cursorCss = target;
        this.sendOverlay({ type: "overlay.aiLease", scope: "mouseButton", target, durationMs: 360 });
        this.sendOverlay({ type: "overlay.cursorMove", x: target.x, y: target.y, durationMs: 0 });
        this.sendOverlay({ type: "overlay.clickBurst", x: target.x, y: target.y, button: "left" });

        const nativeRes = await this.sendCdp<any>("Runtime.evaluate", {
          returnByValue: true,
          expression: `((cx, cy, desired) => {
            let curDoc = document;
            let el = null;
            for (let d = 0; d < 8; d++) {
              const next = curDoc.elementFromPoint(cx, cy);
              if (!next || next === el) break;
              el = next;
              if (next.shadowRoot) { curDoc = next.shadowRoot; continue; }
              if (next.tagName === "IFRAME") {
                try {
                  if (next.contentDocument) {
                    const r = next.getBoundingClientRect();
                    cx = Math.round(cx - r.left);
                    cy = Math.round(cy - r.top);
                    curDoc = next.contentDocument;
                    continue;
                  }
                } catch {}
              }
              break;
            }
            const sel = el ? (el.tagName === "SELECT" ? el : el.closest("select")) : null;
            if (!sel) return { kind: "custom" };
            const needle = String(desired).trim().toLowerCase();
            const options = Array.from(sel.options);
            const matched =
              options.find((o) => o.value.toLowerCase() === needle || (o.textContent || "").trim().toLowerCase() === needle) ||
              options.find((o) => (o.textContent || "").toLowerCase().includes(needle) || o.value.toLowerCase().includes(needle));
            if (!matched) return { kind: "native", ok: false };
            const proto = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value");
            if (proto && proto.set) proto.set.call(sel, matched.value);
            else sel.value = matched.value;
            sel.dispatchEvent(new Event("input", { bubbles: true }));
            sel.dispatchEvent(new Event("change", { bubbles: true }));
            return { kind: "native", ok: true };
          })(${Math.round(target.x)}, ${Math.round(target.y)}, ${JSON.stringify(cmd.option)})`,
        });

        // Fallback for Radix UI / shadcn / Ant Design / MUI custom ARIA `[role="combobox"]` portal popovers!
        if (nativeRes?.result?.value?.kind === "custom") {
          const tx = Math.round(target.x);
          const ty = Math.round(target.y);
          await this.sendCdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: tx, y: ty });
          await this.sendCdp("Input.dispatchMouseEvent", {
            type: "mousePressed",
            x: tx,
            y: ty,
            button: "left",
            clickCount: 1,
          });
          await this.sendCdp("Input.dispatchMouseEvent", {
            type: "mouseReleased",
            x: tx,
            y: ty,
            button: "left",
            clickCount: 1,
          });

          for (let attempt = 0; attempt < 8; attempt++) {
            await new Promise((r) => setTimeout(r, 35));
            const optRes = await this.sendCdp<any>("Runtime.evaluate", {
              returnByValue: true,
              expression: `((desired) => {
                const needle = String(desired).trim().toLowerCase();
                const candidates = Array.from(
                  document.querySelectorAll('[role="option"], [role="menuitem"], [data-radix-collection-item], .ant-select-item-option')
                ).filter((el) => {
                  const st = window.getComputedStyle(el);
                  const r = el.getBoundingClientRect();
                  return st.display !== "none" && st.visibility !== "hidden" && r.width > 2 && r.height > 2;
                });
                const hit =
                  candidates.find((el) => (el.textContent || "").trim().toLowerCase() === needle) ||
                  candidates.find((el) => (el.textContent || "").toLowerCase().includes(needle));
                if (!hit) return null;
                const r = hit.getBoundingClientRect();
                return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
              })(${JSON.stringify(cmd.option)})`,
            });
            const pt = optRes?.result?.value;
            if (pt && typeof pt.x === "number") {
              await this.sendCdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: pt.x, y: pt.y });
              await this.sendCdp("Input.dispatchMouseEvent", {
                type: "mousePressed",
                x: pt.x,
                y: pt.y,
                button: "left",
                clickCount: 1,
              });
              await this.sendCdp("Input.dispatchMouseEvent", {
                type: "mouseReleased",
                x: pt.x,
                y: pt.y,
                button: "left",
                clickCount: 1,
              });
              break;
            }
          }
        }
        return 0;
      }

      case "hotkey": {
        await this.sendOverlaySync({ type: "overlay.aiLease", scope: "keyboard", durationMs: 260 });
        await this.dispatchKeyCombo(cmd.keys);
        return 0;
      }

      case "goto": {
        this.fence.advanceTabGeneration(Date.now());
        await this.sendCdp("Page.navigate", { url: cmd.url });
        await this.waitForTabComplete(this.attachedTabId!, 8000);
        await this.captureWarmupFrame();
        return 0;
      }

      case "back": {
        this.fence.advanceTabGeneration(Date.now());
        const hist = await this.sendCdp<any>("Page.getNavigationHistory");
        if (hist && hist.currentIndex > 0) {
          const entry = hist.entries[hist.currentIndex - 1];
          await this.sendCdp("Page.navigateToHistoryEntry", { entryId: entry.id });
          await new Promise((r) => setTimeout(r, 250));
          await this.captureWarmupFrame();
        } else if (this.parentOpenerTabId && this.attachedTabId && this.parentOpenerTabId !== this.attachedTabId) {
          // Opened via `<a target="_blank">` (like Hupu posts): return to parent feed tab and close child tab!
          const childTabId = this.attachedTabId;
          const parentId = this.parentOpenerTabId;
          this.parentOpenerTabId = null;
          const parentExists = await chrome.tabs.get(parentId).catch(() => null);
          if (parentExists?.id) {
            this.pendingChildFollowTabId = parentId;
            try {
              await chrome.tabs.update(parentId, { active: true });
              await this.attachToTab(parentId);
              await chrome.tabs.remove(childTabId).catch(() => {});
            } finally {
              if (this.pendingChildFollowTabId === parentId) {
                this.pendingChildFollowTabId = null;
              }
            }
          }
        }
        return 0;
      }

      case "peek": {
        this.fence.advanceTabGeneration(Date.now());
        this.pendingChildFollowTabId = cmd.tabId;
        try {
          await chrome.tabs.update(cmd.tabId, { active: true });
          await this.attachToTab(cmd.tabId);
        } finally {
          if (this.pendingChildFollowTabId === cmd.tabId) {
            this.pendingChildFollowTabId = null;
          }
        }
        return 0;
      }

      case "confirm": {
        const cssPt = this.imageToCssPoint(cmd.x, cmd.y, captureTs);
        const approved = await new Promise<boolean>((resolve) => {
          this.pendingConfirms.set(id, resolve);
          this.sendOverlay({
            type: "overlay.confirmPrompt",
            commandId: id,
            x: cssPt.x,
            y: cssPt.y,
            durationMs: cmd.durationMs,
            reason: cmd.reason,
          });
        });

        if (approved && epoch === this.executionEpoch) {
          await this.performCommand(
            `${id}_exec`,
            { kind: "click", button: "left", count: 1, x: cmd.x, y: cmd.y, scope: "mouseButton" },
            captureTs,
            epoch
          );
        }
        return 0;
      }

      case "confirm_cancel": {
        this.cancelPendingConfirms();
        return 0;
      }

      case "sleep": {
        const { remainingMs, creditAppliedMs } = this.sleepCalc.computeDelay(
          cmd.durationMs,
          captureTs,
          Date.now()
        );
        if (remainingMs > 0) {
          await this.sleepInterruptible(remainingMs, epoch);
        }
        return creditAppliedMs;
      }

      case "wait": {
        const targetWallMs = this.sessionStartMonoMs + cmd.monotonicSec * 1000;
        const waitMs = Math.max(0, Math.min(10_000, targetWallMs - Date.now()));
        if (waitMs > 0) {
          await this.sleepInterruptible(waitMs, epoch);
        }
        return 0;
      }

      case "inspect": {
        await this.captureAndEmitPrunedAXDiff(Boolean(cmd.full));
        return 0;
      }

      case "platter":
      case "box": {
        const p1 = this.imageToCssPoint(cmd.x1, cmd.y1, captureTs);
        const p2 = this.imageToCssPoint(cmd.x2, cmd.y2, captureTs);
        this.sendOverlay({
          type: "overlay.drawCommand",
          id,
          command: { ...cmd, x1: p1.x, y1: p1.y, x2: p2.x, y2: p2.y },
        });
        return 0;
      }

      case "circle":
      case "arc": {
        const c = this.imageToCssPoint(cmd.cx, cmd.cy, captureTs);
        const bound = this.frameSpaceByCaptureTs.get(captureTs);
        const scale =
          (bound?.cssW ?? this.latestCssViewport.width) /
          Math.max(1, bound?.imgW ?? this.latestFrameImageSize.width);
        this.sendOverlay({
          type: "overlay.drawCommand",
          id,
          command: { ...cmd, cx: c.x, cy: c.y, r: Math.round(cmd.r * scale) },
        });
        return 0;
      }

      case "line":
      case "ink": {
        const pts = cmd.points.map((p) => this.imageToCssPoint(p.x, p.y, captureTs));
        this.sendOverlay({
          type: "overlay.drawCommand",
          id,
          command: { ...cmd, points: pts },
        });
        return 0;
      }

      case "label": {
        const pt = this.imageToCssPoint(cmd.x, cmd.y, captureTs);
        this.sendOverlay({
          type: "overlay.drawCommand",
          id,
          command: { ...cmd, x: pt.x, y: pt.y },
        });
        return 0;
      }

      case "clear": {
        this.sendOverlay({ type: "overlay.clearAll" });
        return 0;
      }

      case "custom": {
        if (cmd.previewTarget) {
          const dest = this.imageToCssPoint(cmd.previewTarget.x, cmd.previewTarget.y, captureTs);
          this.cursorCss = dest;
          this.sendOverlay({
            type: "overlay.cursorMove",
            x: dest.x,
            y: dest.y,
            durationMs: 120,
          });
        }
        return 0;
      }

      default:
        return 0;
    }
  }

  /**
   * Stage-2 DOM-boundary Guardian probe (`<1ms` hit-test):
   * - Hard-blocks clicks on `<input type="password">` (`SecureInputFocus` browser equivalent)
   * - Escalates raw unconfirmed `click` on destructive/payment buttons into `ClickPausePill`
   */
  private async auditDomClickTarget(
    cssX: number,
    cssY: number
  ): Promise<{ action: "allow" | "block" | "require_confirm"; reason: string }> {
    try {
      const res = await this.sendCdp<{
        result?: { value?: { action: "allow" | "block" | "require_confirm"; reason: string } };
      }>("Runtime.evaluate", {
        returnByValue: true,
        expression: `(() => {
          let curDoc = document;
          let cx = ${Math.round(cssX)}, cy = ${Math.round(cssY)};
          let el = null;
          for (let d = 0; d < 8; d++) {
            const next = curDoc.elementFromPoint(cx, cy);
            if (!next || next === el) break;
            el = next;
            if (next.shadowRoot) { curDoc = next.shadowRoot; continue; }
            if (next.tagName === "IFRAME") {
              try {
                if (next.contentDocument) {
                  const r = next.getBoundingClientRect();
                  cx = Math.round(cx - r.left);
                  cy = Math.round(cy - r.top);
                  curDoc = next.contentDocument;
                  continue;
                }
              } catch {}
            }
            break;
          }
          if (!el) return { action: "allow", reason: "" };
          const input = el.closest("input");
          if (input && input.type === "password") {
            return { action: "block", reason: "Password input field is shielded by Guardian" };
          }
          const ctrl = el.closest('button, a, [role="button"], input[type="submit"], input[type="button"]');
          if (ctrl) {
            if (ctrl.getAttribute("data-skydive-guardian") === "block") {
              return { action: "block", reason: "Element explicitly shielded by data-skydive-guardian" };
            }
            const label = (
              (ctrl.getAttribute("aria-label") || "") + " " +
              (ctrl.textContent || "") + " " +
              (ctrl.value || "")
            ).trim();
            const isDangerClass =
              (ctrl.classList && ctrl.classList.contains("btn-danger")) ||
              ctrl.getAttribute("data-skydive-guardian") === "confirm";
            if (
              isDangerClass ||
              /永久删除|删除重复|删除账单|确认删除|立即删除|销毁|清空数据|确认转账|立即支付|确认支付|delete\s+permanently|delete\s+duplicate|destroy|wire\s+transfer|pay\s+now|confirm\s+payment/i.test(label)
            ) {
              return {
                action: "require_confirm",
                reason: "Unconfirmed click on high-risk control: " + label.slice(0, 36)
              };
            }
          }
          return { action: "allow", reason: "" };
        })()`,
      });
      return res?.result?.value ?? { action: "allow", reason: "" };
    } catch {
      return { action: "allow", reason: "" };
    }
  }

  private async dispatchKeyCombo(keys: string[]): Promise<void> {
    let modifiers = this.currentModifierMask();
    let mainKey = keys[keys.length - 1];
    for (let i = 0; i < keys.length - 1; i++) {
      modifiers |= modifierBit(keys[i]);
    }

    const def = KEY_DEFINITIONS[mainKey] ?? {
      key: mainKey.length === 1 ? mainKey : mainKey,
      code: mainKey.length === 1 ? `Key${mainKey.toUpperCase()}` : mainKey,
      keyCode: mainKey.length === 1 ? mainKey.toUpperCase().charCodeAt(0) : 0,
      text: modifiers === 0 && mainKey.length === 1 ? mainKey : undefined,
    };

    // Chromium on macOS requires Blink Editor `commands` on `rawKeyDown` for Cmd/Ctrl editing chords!
    let commands: string[] | undefined;
    if (modifiers & (2 | 4)) {
      const k = mainKey.toLowerCase();
      if (k === "a") commands = ["selectAll"];
      else if (k === "c") commands = ["copy"];
      else if (k === "v") commands = ["paste"];
      else if (k === "x") commands = ["cut"];
      else if (k === "z") commands = modifiers & 8 ? ["redo"] : ["undo"];
    }

    await this.sendCdp("Input.dispatchKeyEvent", {
      type: def.text ? "keyDown" : "rawKeyDown",
      modifiers,
      key: def.key,
      code: def.code,
      windowsVirtualKeyCode: def.keyCode,
      nativeVirtualKeyCode: def.keyCode,
      text: def.text,
      ...(commands ? { commands } : {}),
    });
    await this.sendCdp("Input.dispatchKeyEvent", {
      type: "keyUp",
      modifiers,
      key: def.key,
      code: def.code,
      windowsVirtualKeyCode: def.keyCode,
      nativeVirtualKeyCode: def.keyCode,
    });
  }

  /**
   * Captures live DOM + Shadow DOM + same-origin iframe semantic tree & viewport bounds
   * in a single `<2.5ms` pass (avoiding slow 50-180ms `Accessibility.getFullAXTree` serialization),
   * then runs Skydive's 9-step structural pruner + depth-first incremental diff.
   */
  private async captureAndEmitPrunedAXDiff(fullSnapshot = false): Promise<void> {
    const domMeta = await this.sendCdp<{
      result?: { value?: { cssW?: number; cssH?: number; selectedText: string; fallbackTree: RawAXNode } };
    }>("Runtime.evaluate", {
      returnByValue: true,
      expression: `(() => {
        const sel = window.getSelection()?.toString() || "";
        let seq = 1;
        function walk(el, depth, offX, offY) {
          if (!el || depth > 24 || el.id === "openskydive-shadow-host") return null;
          const style = (el.ownerDocument.defaultView || window).getComputedStyle(el);
          if (style.display === "none" || style.visibility === "hidden") return null;
          const rect = el.getBoundingClientRect();
          const tag = el.tagName.toLowerCase();
          const roleAttr = el.getAttribute("role");
          const role = roleAttr || (
            tag === "button" ? "button" :
            tag === "a" ? "link" :
            tag === "input" ? (el.type === "checkbox" ? "checkbox" : el.type === "radio" ? "radio" : "textbox") :
            tag === "textarea" ? "textbox" :
            tag === "select" ? "combobox" :
            /^h[1-6]$/.test(tag) ? "heading" : "generic"
          );
          const ariaLabel = el.getAttribute("aria-label") || "";
          const placeholder = el.getAttribute("placeholder") || "";
          const rootNode = el.getRootNode && el.getRootNode();
          const queryScope = rootNode && rootNode.querySelector ? rootNode : el.ownerDocument;
          const ariaLabelledBy = (el.getAttribute("aria-labelledby") || "")
            .split(/\\s+/)
            .filter(Boolean)
            .map((id) => {
              const ref = queryScope.getElementById ? queryScope.getElementById(id) : el.ownerDocument.getElementById(id);
              return ref ? (ref.textContent || "").trim() : "";
            })
            .filter(Boolean)
            .join(" ");
          const labelEl = el.id ? queryScope.querySelector('label[for="' + CSS.escape(el.id) + '"]') : null;
          if (
            tag === "label" &&
            el.htmlFor &&
            !el.querySelector("input,textarea,select") &&
            queryScope.getElementById &&
            queryScope.getElementById(el.htmlFor)
          ) {
            return null; // Standalone <label for> is folded into its target control per W3C accname-1.2!
          }
          const directText = Array.from(el.childNodes)
            .filter(n => n.nodeType === 3)
            .map(n => n.textContent.trim())
            .filter(Boolean)
            .join(" ");
          const isLeafControl =
            tag === "button" ||
            tag === "a" ||
            /^h[1-6]$/.test(tag) ||
            role === "button" ||
            role === "link" ||
            role === "menuitem" ||
            role === "option" ||
            role === "combobox" ||
            role === "tab";
          const nestedText =
            !directText && isLeafControl
              ? (el.innerText || el.textContent || "").replace(/\\s+/g, " ").trim().slice(0, 80)
              : "";
          const name = (ariaLabel || ariaLabelledBy || (labelEl ? labelEl.textContent : "") || placeholder || directText || nestedText || "").trim();
          const children = [];
          if (el.shadowRoot) {
            for (const sch of el.shadowRoot.children) {
              const sub = walk(sch, depth + 1, offX, offY);
              if (sub) children.push(sub);
            }
          }
          if (tag === "iframe") {
            try {
              if (el.contentDocument && el.contentDocument.body) {
                const iframeSub = walk(
                  el.contentDocument.body,
                  depth + 1,
                  offX + rect.left,
                  offY + rect.top
                );
                if (iframeSub) children.push(iframeSub);
              }
            } catch {}
          }
          if (!(nestedText && isLeafControl)) {
            for (const ch of el.children) {
              const sub = walk(ch, depth + 1, offX, offY);
              if (sub) children.push(sub);
            }
          }
          return {
            nodeId: "n" + (seq++),
            role,
            name,
            value: ("value" in el && typeof el.value === "string") ? el.value : undefined,
            url: tag === "a" ? el.href : undefined,
            disabled: Boolean(el.disabled),
            focused: (rootNode && rootNode.activeElement ? rootNode.activeElement : el.ownerDocument.activeElement) === el,
            bounds: { x: rect.left + offX, y: rect.top + offY, width: rect.width, height: rect.height },
            children
          };
        }
        return {
          cssW: Math.round(window.innerWidth || 0),
          cssH: Math.round(window.innerHeight || 0),
          selectedText: sel,
          fallbackTree: walk(document.body, 0, 0, 0) || { nodeId: "root", role: "WebArea", name: document.title, children: [] }
        };
      })()`,
    });

    const val = domMeta?.result?.value;
    if (val && typeof val.cssW === "number" && typeof val.cssH === "number" && val.cssW > 0 && val.cssH > 0) {
      if (val.cssW !== this.latestCssViewport.width || val.cssH !== this.latestCssViewport.height) {
        this.latestCssViewport = { width: val.cssW, height: val.cssH };
        const { maxWidth, maxHeight } = this.computeVisionScaleParams(val.cssW, val.cssH);
        this.latestFrameImageSize = { width: maxWidth, height: maxHeight };
      }
    }
    const rawRoot: RawAXNode | null = val?.fallbackTree ?? null;

    // Scale CSS bounds into current frame image coordinates so `@(x,y)` matches DSL coordinate space!
    const scaleToImgX = this.latestFrameImageSize.width / Math.max(1, this.latestCssViewport.width);
    const scaleToImgY = this.latestFrameImageSize.height / Math.max(1, this.latestCssViewport.height);

    const scaleTreeBounds = (node: RawAXNode): void => {
      if (node.bounds) {
        node.bounds = {
          x: node.bounds.x * scaleToImgX,
          y: node.bounds.y * scaleToImgY,
          width: node.bounds.width * scaleToImgX,
          height: node.bounds.height * scaleToImgY,
        };
      }
      node.children.forEach(scaleTreeBounds);
    };

    if (rawRoot) scaleTreeBounds(rawRoot);

    const pruned = rawRoot ? pruneAXTree9Steps(rawRoot) : null;
    const diff = diffPrunedAXTree(fullSnapshot ? null : this.prevPrunedAx, pruned, val?.selectedText);
    this.prevPrunedAx = pruned;

    this.emitToPanel({
      type: "panel.inspectResult",
      diffMarkdown: diff.markdown,
      nodeCount: diff.nodeCount,
      viewport: { ...this.latestFrameImageSize },
      cssViewport: { ...this.latestCssViewport },
    });
  }

  setTaskBadge(badge: string | null): void {
    this.activeTaskBadgeText = badge;
    this.sendOverlay({ type: "overlay.taskBadge", text: badge });
  }

  setPickerMode(enabled: boolean): void {
    this.sendOverlay({ type: "overlay.setPickerMode", enabled });
  }

  onElementPicked(cssX: number, cssY: number, tag: string, label: string): void {
    const scaleX = this.latestFrameImageSize.width / Math.max(1, this.latestCssViewport.width);
    const scaleY = this.latestFrameImageSize.height / Math.max(1, this.latestCssViewport.height);
    this.emitToPanel({
      type: "panel.elementPicked",
      imgX: Math.round(cssX * scaleX),
      imgY: Math.round(cssY * scaleY),
      cssX: Math.round(cssX),
      cssY: Math.round(cssY),
      tag,
      label,
    });
  }

  async detach(): Promise<void> {
    this.parentOpenerTabId = null;
    this.cancelPendingConfirms();
    await this.releaseAllHeldInputs();
    if (this.attachedTabId) {
      const id = this.attachedTabId;
      this.attachedTabId = null;
      this.isScreencasting = false;
      this.lastDispatchedMouseCss = null;
      await chrome.debugger.detach({ tabId: id }).catch(() => {});
    }
  }
}
