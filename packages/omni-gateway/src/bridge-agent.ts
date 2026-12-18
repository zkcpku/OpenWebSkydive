import type {
  DuplexDiagnostics,
  DuplexExtension,
  DuplexFlagValue,
  DuplexSpanRecord,
} from "@openskydive/protocol";
import {
  startOmniGatewayServer,
  type BridgeSessionSummary,
  type GatewayServerHandle,
} from "./index.js";

export interface AgentOverChromeBridgeOptions {
  /** Listening port for Chrome Extension Gateway Bridge connection (default: 8787, or 0 for dynamic). */
  port?: number;
  /** Listening host (default: '127.0.0.1'; set `allowRemoteAccess: true` for '0.0.0.0'). */
  host?: string;
  /** Allow cross-machine LAN connections by binding to '0.0.0.0' (default: false). */
  allowRemoteAccess?: boolean;
  /** Default timeout in ms when waiting for Chrome Extension connection (default: 30000). */
  serverListeningTimeout?: number;
  /** In-memory `DuplexExtension` plugins mounted onto every connected browser session. */
  extensions?: DuplexExtension[];
  /** File paths to `.mjs` / `.js` `DuplexExtension` modules (`-e ./ext.mjs`). */
  extensionPaths?: string[];
  /** Auto-discover `.openskydive/extensions/*.{mjs,js}` in `cwd` (default: true). */
  autoDiscoverExtensions?: boolean;
  /** Initial CLI / SDK extension flag values (`--guide`, `--custom-flag=value`). */
  flags?: Record<string, DuplexFlagValue>;
}

export interface LocatedAXTarget {
  found: boolean;
  role?: string;
  name?: string;
  point?: { x: number; y: number };
}

export interface QueriedAXItem {
  role: string;
  name: string;
  value?: string;
  point?: { x: number; y: number };
  raw: string;
}

export interface AiInputOptions {
  /** Select-all and clear existing text before typing `value` (default: false). */
  clearFirst?: boolean;
  /** Press `Enter` immediately after typing `value` (default: false). */
  pressEnter?: boolean;
}

export interface AiScrollOptions {
  direction?: "down" | "up" | "left" | "right";
  distance?: number;
}

export interface AiWaitForOptions {
  timeoutMs?: number;
  checkIntervalMs?: number;
}

/**
 * Midscene-inspired `AgentOverChromeBridge` SDK for OpenSkydive:
 * Lets Node.js / TypeScript scripts, E2E tests, and MCP tools drive the user's
 * live desktop Chrome browser (preserving cookies, extensions, SSO, and 2FA)
 * at Skydive speed (~15ms/click, 9-step pruned AXTree, Dual-Cursor overlays).
 */
export class AgentOverChromeBridge {
  private opts: Required<
    Pick<
      AgentOverChromeBridgeOptions,
      "port" | "host" | "allowRemoteAccess" | "serverListeningTimeout"
    >
  > &
    Pick<
      AgentOverChromeBridgeOptions,
      "extensions" | "extensionPaths" | "autoDiscoverExtensions" | "flags"
    >;
  private server: GatewayServerHandle | null = null;
  private boundSessionId: string | null = null;

  constructor(options: AgentOverChromeBridgeOptions = {}) {
    const allowRemote = Boolean(options.allowRemoteAccess);
    this.opts = {
      port: options.port ?? 8787,
      host: options.host ?? (allowRemote ? "0.0.0.0" : "127.0.0.1"),
      allowRemoteAccess: allowRemote,
      serverListeningTimeout: options.serverListeningTimeout ?? 30_000,
      extensions: options.extensions,
      extensionPaths: options.extensionPaths,
      autoDiscoverExtensions: options.autoDiscoverExtensions,
      flags: options.flags,
    };
  }

  get bridgeUrl(): string | null {
    return this.server?.url ?? null;
  }

  get port(): number | null {
    return this.server?.port ?? null;
  }

  private async ensureServer(): Promise<GatewayServerHandle> {
    if (!this.server) {
      this.server = await startOmniGatewayServer(this.opts.port, this.opts.host, {
        extensions: this.opts.extensions,
        extensionPaths: this.opts.extensionPaths,
        autoDiscoverExtensions: this.opts.autoDiscoverExtensions,
        flags: this.opts.flags,
      });
    }
    return this.server;
  }

  /**
   * Lists file paths of currently loaded disk `DuplexExtension` modules.
   */
  loadedExtensionPaths(): string[] {
    return this.server?.loadedExtensionPaths() ?? [];
  }

  /**
   * Lists any fault-isolated extension discovery errors recorded during startup or `/reload`.
   */
  extensionLoadErrors() {
    return this.server?.extensionLoadErrors() ?? [];
  }

  /**
   * Hot-reloads disk and in-memory `DuplexExtension` modules across all active sessions.
   */
  async reloadExtensions(
    extraExtensions?: DuplexExtension[]
  ) {
    if (extraExtensions) {
      this.opts.extensions = extraExtensions;
    }
    const srv = await this.ensureServer();
    return srv.reloadExtensions(this.opts.extensions);
  }

  /**
   * Executes an extension-registered slash command (`bus.registerCommand`) against the active session.
   */
  async executeCommand(
    command: string
  ): Promise<{ sessionId: string; handled: boolean; name: string; output?: string }> {
    const srv = await this.ensureServer();
    return srv.executeCommand(command, this.boundSessionId ?? undefined);
  }

  /**
   * Returns `DuplexAgent` kernel diagnostics for the bound (or latest) browser session,
   * falling back to the headless Gateway kernel when no browser tab is connected yet.
   */
  getDuplexDiagnostics(): DuplexDiagnostics | null {
    return this.server?.getDiagnostics(this.boundSessionId ?? undefined) ?? null;
  }

  /**
   * Returns collected `DuplexSpanRecord` items for the bound (or latest) browser session,
   * falling back to headless Gateway spans when no browser tab is connected yet.
   */
  getSpans(): readonly DuplexSpanRecord[] {
    return this.server?.getSpans(this.boundSessionId ?? undefined) ?? [];
  }

  /**
   * Exports collected causal spans as Chrome Trace Event Format JSON (`ui.perfetto.dev`).
   */
  exportPerfettoTraceJson(): string {
    return (
      this.server?.exportPerfettoTraceJson(this.boundSessionId ?? undefined) ??
      JSON.stringify({ traceEvents: [] })
    );
  }

  /**
   * Dynamically restricts or restores (`null`) active DSL verbs across live sessions & headless kernel.
   */
  async setActiveVerbs(verbs: readonly string[] | null): Promise<DuplexDiagnostics> {
    const srv = await this.ensureServer();
    return srv.setActiveVerbs(verbs, this.boundSessionId ?? undefined);
  }

  /**
   * Updates a registered `DuplexExtension` flag at runtime (`--guide`, `--profile`, etc.).
   */
  async setFlag(name: string, value: DuplexFlagValue): Promise<DuplexDiagnostics> {
    const srv = await this.ensureServer();
    return srv.setFlag(name, value, this.boundSessionId ?? undefined);
  }

  /**
   * Explicitly starts the local Bridge Server and returns its WebSocket URL.
   */
  async start(): Promise<string> {
    const srv = await this.ensureServer();
    return srv.url;
  }

  /**
   * Starts the local Bridge Server (if not started) and waits for the OpenSkydive
   * Chrome Extension to connect its active tab.
   */
  async connectCurrentTab(options?: { timeout?: number }): Promise<BridgeSessionSummary> {
    const srv = await this.ensureServer();
    const timeoutMs = options?.timeout ?? this.opts.serverListeningTimeout;
    const deadline = Date.now() + timeoutMs;

    while (Date.now() < deadline) {
      const sessions = srv.listSessions();
      const ready = [...sessions].reverse().find((s) => Boolean(s.url));
      if (ready) {
        this.boundSessionId = ready.sessionId;
        return ready;
      }
      await new Promise((r) => setTimeout(r, 40));
    }

    throw new Error(
      `Timed out after ${timeoutMs}ms waiting for OpenSkydive Chrome Extension to connect to ${srv.url}`
    );
  }

  /**
   * Connects to the Chrome Extension and navigates the bound tab to `url`,
   * waiting until CDP Screencast confirms the new URL is active.
   */
  async connectNewTabWithUrl(
    url: string,
    options?: { timeout?: number }
  ): Promise<BridgeSessionSummary> {
    await this.connectCurrentTab(options);
    await this.execDsl(`goto ${url}\n`, options?.timeout);
    const srv = await this.ensureServer();
    const sessions = srv.listSessions();
    return (
      sessions.find((s) => s.sessionId === this.boundSessionId) ??
      sessions[sessions.length - 1]
    );
  }

  /**
   * Executes compact Skydive DSL lines directly on the live Chrome tab and awaits completion.
   */
  async execDsl(
    dslScript: string,
    timeoutMs = 8000
  ): Promise<{ completedLines: string[]; executionMs: number; sleepCreditSavedMs: number }> {
    const srv = await this.ensureServer();
    return srv.dispatchDslAndWait(dslScript, this.boundSessionId ?? undefined, timeoutMs);
  }

  /**
   * Captures and returns the 9-step structurally pruned Blink Accessibility Tree
   * with exact `@(x,y)` coordinates in the current frame space.
   */
  async inspectAXTree(
    timeoutMs = 6000
  ): Promise<{ diffMarkdown: string; nodeCount: number }> {
    const srv = await this.ensureServer();
    return srv.inspectAXTree(this.boundSessionId ?? undefined, timeoutMs);
  }

  /**
   * Locates an element matching `targetText` inside the 9-step pruned AXTree
   * and returns its exact `@(x,y)` center coordinate and role in `<25ms`.
   */
  async aiLocate(targetText: string, preferredRoles?: string[]): Promise<LocatedAXTarget> {
    const { diffMarkdown } = await this.inspectAXTree();
    const needle = targetText.trim().toLowerCase();
    const candidates: Required<Pick<LocatedAXTarget, "found" | "role" | "name" | "point">>[] = [];

    for (const line of diffMarkdown.split("\n")) {
      if (line.toLowerCase().includes(needle)) {
        const coordMatch = line.match(/@\((-?\d+),(-?\d+)\)/);
        if (coordMatch) {
          const roleMatch = line.trim().match(/^-\s*\[([^\]]+)\]\s*(?:"([^"]*)"|(.+?))(?=\s+val=|\s+@\(|\s+\[|$)/);
          const parsedName = (roleMatch?.[2] ?? roleMatch?.[3] ?? "").trim();
          candidates.push({
            found: true,
            role: roleMatch?.[1] ?? "generic",
            name: parsedName || targetText,
            point: { x: Number(coordMatch[1]), y: Number(coordMatch[2]) },
          });
        }
      }
    }

    if (candidates.length === 0) return { found: false };
    if (preferredRoles && preferredRoles.length > 0) {
      const roleSet = new Set(preferredRoles.map((r) => r.toLowerCase()));
      const preferred = candidates.find((c) => roleSet.has(c.role.toLowerCase()));
      if (preferred) return preferred;
    }
    return candidates[0];
  }

  /**
   * Resolves `targetText` in the 9-step AXTree and automatically scrolls the page
   * if the matched element lies above or below the current viewport fold!
   */
  private async locateAndScrollIntoView(
    targetText: string,
    preferredRoles?: string[]
  ): Promise<LocatedAXTarget> {
    let located = await this.aiLocate(targetText, preferredRoles);
    if (!located.found || !located.point) return located;

    const srv = await this.ensureServer();
    const sessions = srv.listSessions();
    const cur =
      sessions.find((s) => s.sessionId === this.boundSessionId) ??
      sessions[sessions.length - 1];
    const vpW = cur?.viewport?.width ?? 1280;
    const vpH = cur?.viewport?.height ?? 800;
    const cssH = cur?.cssViewport?.height ?? vpH;
    const cssScaleY = cssH / Math.max(1, vpH);

    for (let step = 0; step < 4; step++) {
      if (!located.found || !located.point) break;
      if (located.point.y >= 24 && located.point.y <= vpH - 24) break;
      const dy = Math.round((located.point.y - vpH / 2) * cssScaleY);
      await this.execDsl(
        `move ${Math.round(vpW / 2)},${Math.round(vpH / 2)}\nscroll ${dy}\nsleep 45\n`
      );
      const afterScroll = await this.aiLocate(targetText, preferredRoles);
      if (afterScroll.found && afterScroll.point) {
        located = afterScroll;
      } else {
        break;
      }
    }
    return located;
  }

  /**
   * Instant single-element tap (`Instant Action`): locates `targetText` inside the
   * 9-step pruned AXTree (auto-scrolling if below the fold) and clicks its exact
   * `@(x,y)` center in <30ms when matched, or falls back to an AI steering turn.
   */
  async aiTap(targetText: string): Promise<{ matchedFastPath: boolean; point?: { x: number; y: number } }> {
    const located = await this.locateAndScrollIntoView(targetText, [
      "button",
      "link",
      "menuitem",
      "tab",
      "checkbox",
      "radio",
    ]);
    if (located.found && located.point) {
      await this.execDsl(`click ${located.point.x},${located.point.y}\n`);
      return { matchedFastPath: true, point: located.point };
    }
    await this.aiAct(`Click on: ${targetText}`);
    return { matchedFastPath: false };
  }

  /**
   * Midscene-compatible `aiInput`: locates `targetText` via 9-step AXTree (`<35ms`),
   * auto-scrolls if off-screen, clicks its center, optionally clears existing text,
   * and types `value` via `LiveTyping`.
   */
  async aiInput(
    value: string,
    targetText: string,
    options: AiInputOptions = {}
  ): Promise<{ matchedFastPath: boolean; point?: { x: number; y: number } }> {
    const located = await this.locateAndScrollIntoView(targetText, [
      "textbox",
      "searchbox",
      "spinbutton",
      "combobox",
    ]);
    if (located.found && located.point) {
      const selectAllCombo = process.platform === "darwin" ? "Meta+a" : "Control+a";
      const lines = [`click ${located.point.x},${located.point.y}`];
      if (options.clearFirst) {
        lines.push(`hotkey ${selectAllCombo}`, `press Backspace`);
      }
      if (value.length > 0) {
        lines.push(`text ${value.replace(/\r?\n/g, " ")}`);
      }
      if (options.pressEnter) {
        lines.push(`press Enter`);
      }
      await this.execDsl(`${lines.join("\n")}\n`);
      return { matchedFastPath: true, point: located.point };
    }
    await this.aiAct(`Type "${value}" into ${targetText}${options.pressEnter ? " and press Enter" : ""}`);
    return { matchedFastPath: false };
  }

  /**
   * Midscene-compatible `aiSelect`: locates a native `<select>` / `[combobox]` via the
   * 9-step pruned AXTree (`<30ms`) and selects the matching `<option>` (firing bubbling
   * `input` + `change` events for React/Vue/vanilla forms without OS menu blocking).
   */
  async aiSelect(
    optionTextOrValue: string,
    targetSelectLabel: string
  ): Promise<{ matchedFastPath: boolean; point?: { x: number; y: number } }> {
    const located = await this.locateAndScrollIntoView(targetSelectLabel, [
      "combobox",
      "listbox",
      "select",
      "popupbutton",
    ]);
    if (located.found && located.point) {
      await this.execDsl(`select ${located.point.x},${located.point.y} : ${optionTextOrValue}\n`);
      return { matchedFastPath: true, point: located.point };
    }
    await this.aiAct(`Select "${optionTextOrValue}" in ${targetSelectLabel}`);
    return { matchedFastPath: false };
  }

  /**
   * Midscene-compatible `aiKeyboardPress`: sends a single key (`Enter`, `Tab`, `Escape`)
   * or modifier chord (`Meta+a`, `Control+c`) directly to the attached Chrome tab.
   */
  async aiKeyboardPress(keyOrCombo: string): Promise<void> {
    const trimmed = keyOrCombo.trim();
    const cmd = trimmed.includes("+") ? `hotkey ${trimmed}\n` : `press ${trimmed}\n`;
    await this.execDsl(cmd);
  }

  /**
   * Midscene-compatible `aiScroll`: scrolls the viewport (or first moves to `targetText`)
   * in the requested direction and pixel distance.
   */
  async aiScroll(options: AiScrollOptions = {}, targetText?: string): Promise<void> {
    const dir = options.direction ?? "down";
    const dist = Math.max(1, Math.round(options.distance ?? 360));
    const dx = dir === "right" ? dist : dir === "left" ? -dist : 0;
    const dy = dir === "down" ? dist : dir === "up" ? -dist : 0;

    const lines: string[] = [];
    if (targetText) {
      const loc = await this.aiLocate(targetText);
      if (loc.found && loc.point) {
        lines.push(`move ${loc.point.x},${loc.point.y}`);
      }
    }
    lines.push(dx !== 0 ? `scroll ${dy},${dx}` : `scroll ${dy}`);
    await this.execDsl(`${lines.join("\n")}\n`);
  }

  /**
   * Midscene-compatible `aiWaitFor`: polls the 9-step pruned AXTree until `expected`
   * (substring or RegExp) appears on the live page, or throws on timeout.
   */
  async aiWaitFor(
    expected: string | RegExp,
    options: AiWaitForOptions = {}
  ): Promise<{ matchedLine: string; elapsedMs: number }> {
    const timeoutMs = options.timeoutMs ?? 8000;
    const intervalMs = options.checkIntervalMs ?? 150;
    const t0 = Date.now();
    const deadline = t0 + timeoutMs;

    while (Date.now() <= deadline) {
      const { diffMarkdown } = await this.inspectAXTree(Math.min(3000, timeoutMs));
      for (const line of diffMarkdown.split("\n")) {
        const ok =
          typeof expected === "string"
            ? line.toLowerCase().includes(expected.toLowerCase())
            : expected.test(line);
        if (ok) {
          return { matchedLine: line.trim(), elapsedMs: Date.now() - t0 };
        }
      }
      if (Date.now() + intervalMs > deadline) break;
      await new Promise((r) => setTimeout(r, intervalMs));
    }

    const lastSnap = await this.inspectAXTree(1500).catch(() => ({ diffMarkdown: "(unavailable)" }));
    throw new Error(
      `aiWaitFor timed out after ${timeoutMs}ms waiting for: ${String(expected)}\nLive AXTree:\n${lastSnap.diffMarkdown.slice(0, 600)}`
    );
  }

  /**
   * Midscene-compatible `aiBoolean`: checks in <25ms against the live 9-step pruned AXTree
   * whether `expected` (substring or RegExp) is currently visible on the page.
   */
  async aiBoolean(expected: string | RegExp): Promise<boolean> {
    const { diffMarkdown } = await this.inspectAXTree();
    return diffMarkdown.split("\n").some((line) =>
      typeof expected === "string"
        ? line.toLowerCase().includes(expected.toLowerCase())
        : expected.test(line)
    );
  }

  /**
   * Midscene-compatible `aiAssert`: verifies an expected UI condition against the live
   * 9-step pruned AXTree (passing in <25ms if already satisfied, or polling up to `timeoutMs`),
   * throwing a diagnostic assertion error with an AXTree excerpt on failure.
   */
  async aiAssert(
    expected: string | RegExp,
    errorMessage?: string,
    options: AiWaitForOptions = {}
  ): Promise<{ matchedLine: string; elapsedMs: number }> {
    const timeoutMs = options.timeoutMs ?? 2500;
    try {
      return await this.aiWaitFor(expected, {
        timeoutMs,
        checkIntervalMs: options.checkIntervalMs ?? 120,
      });
    } catch {
      const { diffMarkdown } = await this.inspectAXTree(2000).catch(() => ({
        diffMarkdown: "(AXTree unavailable)",
      }));
      const excerpt = diffMarkdown.split("\n").slice(0, 12).join("\n");
      const prefix = errorMessage ? `${errorMessage} — ` : "";
      throw new Error(
        `aiAssert failed: ${prefix}expected ${String(expected)} within ${timeoutMs}ms.\nLive AXTree excerpt:\n${excerpt}`
      );
    }
  }

  /**
   * Midscene-compatible `aiQuery`: extracts structured typed UI elements (`role`, `name`,
   * `value`, `@(x,y)` `point`) from the live 9-step pruned AXTree, optionally filtered
   * by role or text substring.
   */
  async aiQuery(filterRoleOrText?: string): Promise<QueriedAXItem[]> {
    const { diffMarkdown } = await this.inspectAXTree();
    const needle = filterRoleOrText?.trim().toLowerCase();
    const out: QueriedAXItem[] = [];

    for (const rawLine of diffMarkdown.split("\n")) {
      const trimmed = rawLine.trim();
      if (!trimmed.startsWith("- [")) continue;
      if (needle && !trimmed.toLowerCase().includes(needle)) continue;

      const roleMatch = trimmed.match(/^-\s*\[([^\]]+)\]\s*(?:"([^"]*)"|(.+?))?(?=\s+val=|\s+@\(|\s+\[|$)/);
      if (!roleMatch) continue;
      const coordMatch = trimmed.match(/@\((-?\d+),(-?\d+)\)/);
      const valMatch = trimmed.match(/\bval(?:ue)?="([^"]*)"/);
      out.push({
        role: roleMatch[1],
        name: (roleMatch[2] ?? roleMatch[3] ?? "").trim(),
        value: valMatch?.[1],
        point: coordMatch ? { x: Number(coordMatch[1]), y: Number(coordMatch[2]) } : undefined,
        raw: trimmed,
      });
    }
    return out;
  }

  /**
   * Triggers a natural-language Omni turn (`Auto Planning`) on the live Chrome tab.
   */
  async aiAct(instruction: string): Promise<void> {
    const srv = await this.ensureServer();
    await srv.submitPrompt(instruction, this.boundSessionId ?? undefined);
  }

  /**
   * Corrective `0 ms` preempt (`epoch++`) + immediate steering instruction (`pi.steer` counterpart).
   */
  async aiSteer(instruction: string): Promise<{ sessionId: string; epoch: number }> {
    const srv = await this.ensureServer();
    return srv.steer(instruction, this.boundSessionId ?? undefined);
  }

  /**
   * Simultaneous co-speech injection onto `S_in(t)` without preempting in-flight browser actions (`0 ms` epoch interrupt).
   */
  async aiCoSpeak(instruction: string): Promise<{ sessionId: string; accepted: boolean; epoch: number }> {
    const srv = await this.ensureServer();
    return srv.coSpeak(instruction, this.boundSessionId ?? undefined);
  }

  /**
   * Queues a non-interrupting follow-up instruction to run once the current stream & verbs reach quiescence (`pi.followUp` counterpart).
   */
  async aiFollowUp(instruction: string): Promise<{ sessionId: string; queued: boolean; epoch: number }> {
    const srv = await this.ensureServer();
    return srv.followUp(instruction, this.boundSessionId ?? undefined);
  }

  /**
   * Immediately preempts any in-flight AI actions and voice output.
   */
  preempt(reason = "AgentOverChromeBridge preempt"): boolean {
    return this.server?.preempt(reason, this.boundSessionId ?? undefined) ?? false;
  }

  /**
   * Cleanly closes the Bridge Server and releases all WebSocket sessions.
   */
  async destroy(): Promise<void> {
    if (this.server) {
      await this.server.close();
      this.server = null;
      this.boundSessionId = null;
    }
  }
}
