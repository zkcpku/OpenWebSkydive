import type {
  DuplexModelState,
  DuplexModelSwitchPatch,
  DuplexReasoningEffort,
  DuplexShortcutInfo,
  DuplexShortcutResult,
} from "@openskydive/duplex-core";
import {
  HostSessionCoordinator,
  bytesToBase64,
  type AVASTimingSnapshot,
  type AsyncDuplexExtension,
  type ClientToGatewayEvent,
  type DuplexDiagnostics,
  type DuplexExtension,
  type DuplexFlagValue,
  type DuplexUIBindings,
  type GatewayToClientEvent,
  type InspectProbeStatus,
  type OmniProviderKind,
  type OmniSessionConfig,
  type ReasoningEffort,
  type SpeechCommitStrategy,
  type ToolReceiptPayload,
  type VerbMaskRule,
  type VisionScalePreset,
} from "@openskydive/protocol";
import {
  createStreamProvider,
  type DuplexProviderPort,
} from "@openskydive/stream";
import type { BgToPanelEvent } from "./messages.js";

export type ExtensionConnectionMode =
  | "direct-mock"
  | "direct-vllm-omni"
  | "direct-gemini-live"
  | "direct-openai-sse"
  | "gateway-bridge";

export interface ExtensionSessionOptions {
  mode: ExtensionConnectionMode;
  gatewayUrl: string;
  omniEndpoint: string;
  apiKey: string;
  model: string;
  coordSpace: "pixel" | "norm1000";
  cursorPreset: "deliberate" | "balanced" | "fast";
  visionScale: VisionScalePreset;
  speechStrategy?: SpeechCommitStrategy;
  reasoningEffort: ReasoningEffort;
  audioOutput?: boolean;
  instantTyping: boolean;
  collapseSleep: boolean;
  strictGrammar: boolean;
  followActiveTab?: boolean;
  customInstructions: string;
  extensions?: Array<DuplexExtension | AsyncDuplexExtension>;
  flags?: Record<string, DuplexFlagValue>;
  ui?: DuplexUIBindings;
}

type FrameEvt = Extract<BgToPanelEvent, { type: "panel.screencastFrame" }>;

/**
 * Unified Client Runtime running inside the Chrome Extension Side Panel:
 * - Supports **Pure Standalone Extension Mode** (`direct-vllm-omni`, `direct-gemini-live`,
 *   `direct-openai-sse`, `direct-mock`) via `@openskydive/stream` (`0` duplicated provider code!)
 *   AND **Gateway Bridge Mode** (`gateway-bridge`) with authenticated WebSocket control RPCs.
 * - Delegates all sensory-motor routing, extension hooks, causal epochs, `ToolReceipt`s,
 *   and Perfetto telemetry to the shared isomorphic `HostSessionCoordinator`.
 */
export class BrowserOmniRuntime {
  private opts: ExtensionSessionOptions;
  private onEvent: (evt: GatewayToClientEvent) => void;
  private readonly host: HostSessionCoordinator;

  // Gateway Bridge WS + authenticated control RPC waiters
  private gatewayWs: WebSocket | null = null;
  private sentGatewayFrame = false;
  private latestBridgeFrame: FrameEvt | null = null;
  private gatewayReqSeq = 0;
  private pendingGatewayCommands = new Map<
    string,
    (res: { handled: boolean; name: string; output?: string }) => void
  >();
  private pendingGatewayDiagnostics = new Map<
    string,
    (diag: Record<string, unknown>) => void
  >();

  // Isomorphic `@openskydive/stream` provider instance for Direct Mode
  private directProvider: DuplexProviderPort | null = null;
  private lastUnconsumedAudioSince = 0;

  constructor(opts: ExtensionSessionOptions, onEvent: (evt: GatewayToClientEvent) => void) {
    const forceNorm1000 =
      opts.omniEndpoint?.includes(":8099") ||
      opts.omniEndpoint?.includes(":8199") ||
      opts.mode === "direct-gemini-live";
    this.opts = forceNorm1000 ? { ...opts, coordSpace: "norm1000" } : opts;
    this.onEvent = onEvent;
    this.host = new HostSessionCoordinator({
      idPrefix: "act",
      relayName: "extension:feedback-relay",
      coordSpace: this.opts.coordSpace,
      viewportWidth: 1280,
      viewportHeight: 800,
      instantTyping: this.opts.instantTyping,
      cursorPreset: this.opts.cursorPreset,
      reasoningEffort: this.opts.reasoningEffort,
      customInstructions: this.opts.customInstructions,
      flags: this.opts.flags,
      ui: this.opts.ui,
      userExtensions: this.opts.extensions,
      isLocalActive: () => this.opts.mode !== "gateway-bridge",
      getProviderMode: () => this.opts.mode,
      getTransportPort: () => this.directProvider,
      initialModel: {
        provider: this.opts.mode,
        model: this.opts.model || undefined,
        endpoint: this.opts.omniEndpoint || undefined,
        reasoningEffort: this.opts.reasoningEffort,
      },
      onClientEvent: (evt) => this.onEvent(evt),
      onSwitchModel: async (patch, nextState) => {
        if (patch.reasoningEffort !== undefined) {
          this.opts.reasoningEffort = patch.reasoningEffort as ReasoningEffort;
        }
        if (patch.model !== undefined) {
          this.opts.model = patch.model;
        }
        if (patch.endpoint !== undefined) {
          this.opts.omniEndpoint = patch.endpoint;
        }
        const prevMode = this.opts.mode;
        if (patch.provider !== undefined && patch.provider !== "gateway-bridge") {
          const clean = patch.provider.trim().toLowerCase();
          const mappedMode: ExtensionConnectionMode =
            clean === "vllm-omni-duplex" || clean === "direct-vllm-omni"
              ? "direct-vllm-omni"
              : clean === "gemini-live" || clean === "direct-gemini-live"
              ? "direct-gemini-live"
              : clean === "openai-compat-sse" ||
                clean === "cascaded-sse" ||
                clean === "direct-openai-sse"
              ? "direct-openai-sse"
              : clean === "mock" || clean === "direct-mock"
              ? "direct-mock"
              : (clean as ExtensionConnectionMode);
          this.opts.mode = mappedMode;
        }
        if (this.opts.mode === "gateway-bridge" && this.isGatewayConnected()) {
          const cmdParts = ["/model"];
          if (patch.provider) {
            cmdParts.push(patch.provider);
            if (patch.model) cmdParts.push(patch.model);
          } else if (patch.reasoningEffort) {
            cmdParts.push("effort", patch.reasoningEffort);
          }
          if (cmdParts.length > 1) {
            await this.executeGatewayCommand(cmdParts.join(" "));
          }
          return nextState;
        }
        const needsReconnect =
          this.directProvider !== null &&
          (this.opts.mode !== prevMode ||
            patch.provider !== undefined ||
            patch.model !== undefined ||
            patch.endpoint !== undefined);
        if (needsReconnect) {
          await this.connectDirectProvider(
            this.host.latestFrame?.width ?? 1280,
            this.host.latestFrame?.height ?? 800
          );
        }
        return {
          provider: this.opts.mode,
          model: this.opts.model || nextState.model,
          endpoint: this.opts.omniEndpoint || undefined,
          reasoningEffort: this.opts.reasoningEffort,
        };
      },
    });
  }

  getDuplexDiagnostics(): DuplexDiagnostics {
    return this.host.diagnostics();
  }

  getSpans() {
    return this.host.getSpans();
  }

  exportPerfettoTraceJson(): string {
    return this.host.exportPerfettoTraceJson("OpenWebSkydive Chrome Extension");
  }

  getCommands() {
    return this.host.kernel.getCommands();
  }

  async executeCommand(rawInput: string) {
    return this.host.executeCommand(rawInput);
  }

  getShortcuts(): DuplexShortcutInfo[] {
    return this.host.getShortcuts();
  }

  triggerShortcut(rawShortcut: string): Promise<DuplexShortcutResult> {
    return this.host.triggerShortcut(rawShortcut);
  }

  getModel(): DuplexModelState {
    return this.host.getModel();
  }

  setModel(patch: DuplexModelSwitchPatch, source = "panel"): Promise<DuplexModelState> {
    return this.host.setModel(patch, source);
  }

  setReasoningEffort(
    effort: DuplexReasoningEffort,
    source = "panel"
  ): Promise<DuplexModelState> {
    return this.host.setReasoningEffort(effort, source);
  }

  useExtension(ext: DuplexExtension | AsyncDuplexExtension): DuplexDiagnostics {
    this.opts.extensions = [...(this.opts.extensions ?? []), ext];
    return this.host.useExtension(ext);
  }

  async useExtensionAsync(
    ext: DuplexExtension | AsyncDuplexExtension
  ): Promise<DuplexDiagnostics> {
    this.opts.extensions = [...(this.opts.extensions ?? []), ext];
    return this.host.useExtensionAsync(ext);
  }

  reloadExtensions(
    userExtensions: ReadonlyArray<DuplexExtension | AsyncDuplexExtension>
  ): DuplexDiagnostics {
    this.opts.extensions = [...userExtensions];
    return this.host.reloadExtensions(userExtensions);
  }

  async reloadExtensionsAsync(
    userExtensions: ReadonlyArray<DuplexExtension | AsyncDuplexExtension>
  ): Promise<DuplexDiagnostics> {
    this.opts.extensions = [...userExtensions];
    return this.host.reloadExtensionsAsync(userExtensions);
  }

  setVerbMask(scopeOwner: string, rule: VerbMaskRule | null): DuplexDiagnostics {
    return this.host.setVerbMask(scopeOwner, rule);
  }

  setActiveVerbs(verbs: readonly string[] | null): DuplexDiagnostics {
    return this.host.setActiveVerbs(verbs);
  }

  getActiveVerbs(): readonly string[] | null {
    return this.host.getActiveVerbs();
  }

  setFlag(name: string, value: DuplexFlagValue): DuplexDiagnostics {
    return this.host.setFlag(name, value);
  }

  getFlag(name: string): DuplexFlagValue | undefined {
    return this.host.getFlag(name);
  }

  getFlags() {
    return this.host.getFlags();
  }

  isGatewayConnected(): boolean {
    return (
      this.opts.mode === "gateway-bridge" &&
      this.gatewayWs !== null &&
      this.gatewayWs.readyState === WebSocket.OPEN
    );
  }

  private resolveDirectProviderKind(): OmniProviderKind {
    switch (this.opts.mode) {
      case "direct-vllm-omni":
        return "vllm-omni-duplex";
      case "direct-gemini-live":
        return "gemini-live";
      case "direct-openai-sse":
        return "openai-compat-sse";
      default:
        return "mock";
    }
  }

  async start(viewportWidth = 1280, viewportHeight = 800): Promise<void> {
    this.host.resetSessionClock();
    this.lastUnconsumedAudioSince = 0;

    if (this.directProvider) {
      await this.directProvider.close().catch(() => {});
      this.directProvider = null;
    }
    if (this.gatewayWs) {
      this.clearGatewayWaiters();
      this.gatewayWs.close();
      this.gatewayWs = null;
    }

    if (this.opts.mode === "gateway-bridge") {
      await this.startGatewayBridge(viewportWidth, viewportHeight);
      return;
    }

    const seeded = this.host.latestFrame ?? this.latestBridgeFrame;
    const vpW = seeded?.width ?? viewportWidth;
    const vpH = seeded?.height ?? viewportHeight;

    this.host.reconfigure({
      coordSpace: this.opts.coordSpace,
      viewportWidth: vpW,
      viewportHeight: vpH,
      instantTyping: this.opts.instantTyping,
      cursorPreset: this.opts.cursorPreset,
      reasoningEffort: this.opts.reasoningEffort,
      customInstructions: this.opts.customInstructions,
      baseFlags: this.opts.flags,
      ui: this.opts.ui,
    });

    if (this.latestBridgeFrame && !this.host.latestFrame) {
      this.host.ingestFrame({
        frameSeq: this.latestBridgeFrame.frameSeq,
        captureTs: this.latestBridgeFrame.captureTs,
        tabGeneration: this.latestBridgeFrame.tabGeneration,
        width: this.latestBridgeFrame.width,
        height: this.latestBridgeFrame.height,
        jpegBase64: this.latestBridgeFrame.jpegBase64,
        url: this.latestBridgeFrame.url,
        title: this.latestBridgeFrame.title,
        incognito: this.latestBridgeFrame.incognito,
        openTabs: this.latestBridgeFrame.openTabs,
        uiGrounding: this.latestBridgeFrame.uiGrounding,
        deduped: false,
      });
    }

    await this.connectDirectProvider(vpW, vpH);
    this.host.emitVfsSnapshot();
  }

  private async connectDirectProvider(vpW: number, vpH: number): Promise<void> {
    if (this.directProvider) {
      await this.directProvider.close().catch(() => {});
      this.directProvider = null;
    }

    const systemPrompt = this.host.kernel.buildSystemPrompt({
      viewportWidth: vpW,
      viewportHeight: vpH,
      coordSpace: this.opts.coordSpace,
      cursorPreset: this.opts.cursorPreset,
      reasoningEffort: this.opts.reasoningEffort,
      customInstructions: this.opts.customInstructions,
    });
    const ebnfGrammar = this.host.kernel.buildEbnfGrammar();

    const provider = createStreamProvider(
      this.opts.mode,
      {
        pullEphemeralTail: () => this.host.pullEphemeralTail(true),
      },
      { inspectBeforeAct: this.opts.mode === "direct-mock" }
    );
    this.directProvider = provider;

    const providerKind = this.resolveDirectProviderKind();
    const info = await provider.connect(
      {
        provider: providerKind,
        endpoint: this.opts.omniEndpoint || undefined,
        apiKey: this.opts.apiKey || undefined,
        model: this.opts.model || undefined,
        coordSpace: this.opts.coordSpace,
        viewportWidth: vpW,
        viewportHeight: vpH,
        reasoningEffort: this.opts.reasoningEffort,
        visionScale: this.opts.visionScale,
        speechStrategy: this.opts.speechStrategy ?? "co-speech",
        audioOutput: this.opts.audioOutput,
        strictGrammar: this.opts.strictGrammar,
      },
      systemPrompt,
      {
        onTokenDelta: (delta, groundingTs) => {
          this.lastUnconsumedAudioSince = Date.now();
          this.host.feedModelTokens(delta, groundingTs);
        },
        onAudioOutputDelta: (pcm16Base64, sampleRate) => {
          this.lastUnconsumedAudioSince = 0;
          this.onEvent({ type: "audio.output.delta", pcm16Base64, sampleRate });
        },
        onAudioOutputClear: () => {
          this.onEvent({ type: "audio.output.clear" });
        },
        onUserTranscriptDelta: (delta, final) => {
          this.lastUnconsumedAudioSince = 0;
          this.host.ingestSpeechTranscript(delta, final);
        },
        onTurnCompleted: () => {
          this.lastUnconsumedAudioSince = 0;
          this.host.completeModelTurn();
        },
        onServerInterjection: (reason) => {
          if (reason !== "semantic_abort_barge_in") {
            this.host.preempt(reason);
          }
        },
        onError: (code, message) => {
          this.onEvent({ type: "error", code, message });
        },
      },
      ebnfGrammar
    );

    const effectiveModel =
      this.opts.mode === "direct-mock" ? "direct/openskydive-demo" : info.model;
    this.host.reconfigure({
      model: {
        provider: this.opts.mode,
        model: effectiveModel,
        endpoint: this.opts.omniEndpoint || undefined,
        reasoningEffort: this.opts.reasoningEffort,
      },
    });

    if (this.host.latestFrame) {
      this.host.projectAndDispatchFrame(this.host.latestFrame);
    }

    this.onEvent({
      type: "session.created",
      sessionId: `direct_${providerKind}`,
      provider: providerKind,
      model: effectiveModel,
      capabilities: {
        nativeFullDuplex: info.nativeFullDuplex,
        liveTyping: this.opts.instantTyping,
        videoInterleaved: info.videoInterleaved,
        guidedGrammar:
          this.opts.mode === "direct-mock"
            ? true
            : this.opts.mode === "direct-gemini-live"
            ? false
            : Boolean(this.opts.strictGrammar),
      },
    });
  }

  private clearGatewayWaiters(): void {
    this.pendingGatewayCommands.clear();
    this.pendingGatewayDiagnostics.clear();
  }

  private async startGatewayBridge(
    viewportWidth: number,
    viewportHeight: number
  ): Promise<void> {
    const url =
      this.opts.gatewayUrl.trim() ||
      "ws://127.0.0.1:8787/realtime/sd?protocol=openskydive-v1";
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(url);
      this.gatewayWs = ws;
      let opened = false;

      ws.onopen = () => {
        opened = true;
        const provider: OmniSessionConfig["provider"] =
          this.opts.omniEndpoint.includes("dashscope") ||
          this.opts.model.includes("qwen3-omni-flash") ||
          this.opts.model.includes("qwen3.5-omni")
            ? "dashscope-omni"
            : this.opts.omniEndpoint.includes("googleapis.com") ||
              this.opts.model.includes("gemini")
            ? "gemini-live"
            : this.opts.omniEndpoint.startsWith("ws")
            ? "vllm-omni-duplex"
            : this.opts.omniEndpoint.startsWith("http")
            ? "openai-compat-sse"
            : "mock";

        const boot: ClientToGatewayEvent = {
          type: "session.bootstrap",
          config: {
            provider,
            endpoint: this.opts.omniEndpoint || undefined,
            apiKey: this.opts.apiKey || undefined,
            model: this.opts.model || undefined,
            coordSpace: this.opts.coordSpace,
            viewportWidth,
            viewportHeight,
            instantTyping: this.opts.instantTyping,
            collapseSleep: this.opts.collapseSleep,
            cursorPreset: this.opts.cursorPreset,
            reasoningEffort: this.opts.reasoningEffort,
            visionScale: this.opts.visionScale,
            speechStrategy: this.opts.speechStrategy ?? "co-speech",
            audioOutput: this.opts.audioOutput,
            strictGrammar: this.opts.strictGrammar,
            customInstructions: this.opts.customInstructions || undefined,
          },
        };
        ws.send(JSON.stringify(boot));
        this.sentGatewayFrame = false;
        const f = this.latestBridgeFrame ?? this.host.latestFrame;
        if (f) {
          const initialFrameEvt: ClientToGatewayEvent = {
            type: "media.video.frame",
            frameSeq: f.frameSeq,
            captureTs: f.captureTs,
            tabGeneration: f.tabGeneration,
            width: f.width,
            height: f.height,
            jpegBase64: f.jpegBase64,
            url: f.url,
            title: f.title,
            incognito: f.incognito,
            openTabs: f.openTabs,
            uiGrounding: f.uiGrounding,
          };
          ws.send(JSON.stringify(initialFrameEvt));
          this.sentGatewayFrame = true;
        }
        resolve();
      };

      ws.onmessage = (ev) => {
        try {
          const parsed = JSON.parse(String(ev.data)) as GatewayToClientEvent;
          if (parsed.type === "session.command.result" && parsed.requestId) {
            const waiter = this.pendingGatewayCommands.get(parsed.requestId);
            if (waiter) {
              this.pendingGatewayCommands.delete(parsed.requestId);
              waiter({
                handled: parsed.handled,
                name: parsed.name,
                output: parsed.output,
              });
            }
          } else if (parsed.type === "session.diagnostics" && parsed.requestId) {
            const waiter = this.pendingGatewayDiagnostics.get(parsed.requestId);
            if (waiter) {
              this.pendingGatewayDiagnostics.delete(parsed.requestId);
              waiter(parsed.diagnostics);
            }
          }
          this.onEvent(parsed);
        } catch {
          // Ignore malformed JSON frames
        }
      };

      ws.onclose = () => {
        this.clearGatewayWaiters();
      };

      ws.onerror = () => {
        if (!opened) reject(new Error(`Cannot connect to Gateway Bridge at ${url}`));
      };
    });
  }

  /**
   * Executes a `/command` directly over the authenticated Gateway WebSocket (`session.command`).
   */
  async executeGatewayCommand(
    command: string,
    timeoutMs = 2500
  ): Promise<{ handled: boolean; name: string; output?: string } | null> {
    if (!this.isGatewayConnected()) return null;
    const requestId = `gw_cmd_${++this.gatewayReqSeq}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingGatewayCommands.delete(requestId);
        resolve(null);
      }, timeoutMs);
      this.pendingGatewayCommands.set(requestId, (res) => {
        clearTimeout(timer);
        resolve(res);
      });
      this.sendGateway({ type: "session.command", requestId, command });
    });
  }

  /**
   * Hot-reloads Gateway extensions over the authenticated Gateway WebSocket (`session.reload`).
   */
  async reloadGatewayExtensions(
    paths?: string[],
    timeoutMs = 3500
  ): Promise<Record<string, unknown> | null> {
    if (!this.isGatewayConnected()) return null;
    const requestId = `gw_reload_${++this.gatewayReqSeq}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingGatewayDiagnostics.delete(requestId);
        resolve(null);
      }, timeoutMs);
      this.pendingGatewayDiagnostics.set(requestId, (diag) => {
        clearTimeout(timer);
        resolve(diag);
      });
      this.sendGateway({ type: "session.reload", requestId, paths });
    });
  }

  /**
   * Updates the Gateway session `VerbMask` over the authenticated WebSocket (`session.verb_mask`).
   */
  async setGatewayVerbMask(
    verbs: string[] | null,
    rule?: VerbMaskRule | null,
    timeoutMs = 2500
  ): Promise<Record<string, unknown> | null> {
    if (!this.isGatewayConnected()) return null;
    const requestId = `gw_verbs_${++this.gatewayReqSeq}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingGatewayDiagnostics.delete(requestId);
        resolve(null);
      }, timeoutMs);
      this.pendingGatewayDiagnostics.set(requestId, (diag) => {
        clearTimeout(timer);
        resolve(diag);
      });
      this.sendGateway({
        type: "session.verb_mask",
        requestId,
        verbs,
        ...(rule !== undefined ? { rule } : {}),
      });
    });
  }

  /**
   * Queries live Gateway session diagnostics over the authenticated WebSocket (`session.diagnostics.request`).
   */
  async requestGatewayDiagnostics(
    timeoutMs = 2500
  ): Promise<Record<string, unknown> | null> {
    if (!this.isGatewayConnected()) return null;
    const requestId = `gw_diag_${++this.gatewayReqSeq}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingGatewayDiagnostics.delete(requestId);
        resolve(null);
      }, timeoutMs);
      this.pendingGatewayDiagnostics.set(requestId, (diag) => {
        clearTimeout(timer);
        resolve(diag);
      });
      this.sendGateway({ type: "session.diagnostics.request", requestId });
    });
  }

  onScreencastFrame(frame: FrameEvt): void {
    const deduped = Boolean(frame.unchanged);
    this.latestBridgeFrame = frame;

    if (this.opts.mode === "gateway-bridge") {
      this.host.kernel.timing.onFrameCaptured(
        deduped,
        Math.max(0, Date.now() - frame.captureTs)
      );
      if ((!deduped || !this.sentGatewayFrame) && this.gatewayWs?.readyState === WebSocket.OPEN) {
        this.sendGateway({
          type: "media.video.frame",
          frameSeq: frame.frameSeq,
          captureTs: frame.captureTs,
          tabGeneration: frame.tabGeneration,
          width: frame.width,
          height: frame.height,
          jpegBase64: frame.jpegBase64,
          url: frame.url,
          title: frame.title,
          incognito: frame.incognito,
          openTabs: frame.openTabs,
          uiGrounding: frame.uiGrounding,
        });
        this.sentGatewayFrame = true;
      }
      return;
    }

    this.host.ingestFrame({
      frameSeq: frame.frameSeq,
      captureTs: frame.captureTs,
      tabGeneration: frame.tabGeneration,
      width: frame.width,
      height: frame.height,
      jpegBase64: frame.jpegBase64,
      fingerprint: frame.fingerprint,
      url: frame.url,
      title: frame.title,
      incognito: frame.incognito,
      openTabs: frame.openTabs,
      uiGrounding: frame.uiGrounding,
      deduped,
    });
  }

  onMicAudioPacket(
    pcm16Buffer: ArrayBuffer,
    sampleRate: number,
    durationMs: number,
    rms: number,
    seq: number
  ): void {
    const rawBytes = new Uint8Array(pcm16Buffer);
    let b64 = bytesToBase64(rawBytes);
    if (this.opts.mode === "gateway-bridge") {
      this.sendGateway({
        type: "media.audio.append",
        seq,
        sampleRate,
        pcm16Base64: b64,
        durationMs,
        rms,
      });
      return;
    }

    const audioRes = this.host.ingestAudio({
      seq,
      sampleRate,
      pcm16Base64: b64,
      durationMs,
      rms,
    });
    if (!audioRes.accepted) return;
    b64 = audioRes.pcm16Base64;
    rms = audioRes.rms;

    const nowWall = Date.now();
    if (rms >= 0.024) {
      if (this.lastUnconsumedAudioSince === 0) {
        this.lastUnconsumedAudioSince = nowWall;
      } else if (nowWall - this.lastUnconsumedAudioSince > 45_000) {
        this.lastUnconsumedAudioSince = nowWall;
        this.onEvent({
          type: "error",
          code: "audio_watchdog_timeout",
          message:
            "Backend has not acknowledged active speech for 45s. Check connection or reconnect.",
        });
      }
    } else if (
      this.lastUnconsumedAudioSince > 0 &&
      nowWall - this.lastUnconsumedAudioSince < 4000
    ) {
      this.lastUnconsumedAudioSince = 0;
    }

    this.directProvider?.pushAudioChunk({
      seq,
      sampleRate,
      pcm16Base64: b64,
      durationMs,
      rms,
    });
  }

  commitAudio(): void {
    if (this.opts.mode === "gateway-bridge") {
      this.sendGateway({ type: "media.audio.commit" });
      return;
    }
    this.host.beginAudioCommit();
    this.directProvider?.commitAudio();
  }

  submitSteeringText(text: string): void {
    if (this.opts.mode === "gateway-bridge") {
      this.sendGateway({
        type: "input.text.steering",
        submissionId: `sub_${Date.now()}`,
        text,
      });
      return;
    }
    this.host.submitSteeringText(text);
  }

  followUpText(text: string) {
    if (this.opts.mode === "gateway-bridge") {
      this.sendGateway({ type: "session.followup", text });
    }
    return this.host.followUpText(text);
  }

  coSpeakText(text: string): { accepted: boolean; epoch: number } {
    if (this.opts.mode === "gateway-bridge") {
      this.sendGateway({ type: "session.cospeak", text });
    }
    return this.host.coSpeakText(text);
  }

  onCommandResults(res: Extract<BgToPanelEvent, { type: "panel.commandResults" }>): void {
    if (this.opts.mode === "gateway-bridge") {
      this.host.ackCommandResults(res, { emitTelemetry: false });
      this.sendGateway({
        type: "computer.command.results",
        batchSeq: res.batchSeq,
        completedLines: res.completedLines,
        heldModifiers: res.heldModifiers,
        cursor: res.cursor,
        executionMs: res.executionMs,
        sleepCreditSavedMs: res.sleepCreditSavedMs,
        skippedStaleCount: res.skippedStaleCount,
        truncatedReason: res.truncatedReason,
        droppedCount: res.droppedCount,
      });
      return;
    }
    this.host.ackCommandResults(res, { emitTelemetry: true });
  }

  onToolReceipt(receipt: ToolReceiptPayload): void {
    if (this.opts.mode === "gateway-bridge") {
      this.sendGateway({
        type: "tool.receipt",
        ...receipt,
      });
      return;
    }
    this.host.handleToolReceipt(receipt, {
      skipBackendFeedback: this.opts.mode === "direct-mock",
    });
  }

  getTimingSnapshot(): AVASTimingSnapshot {
    return this.host.kernel.timing.snapshot();
  }

  onHumanNack(nack: Extract<BgToPanelEvent, { type: "panel.humanNack" }>): void {
    if (this.opts.mode === "gateway-bridge") {
      this.sendGateway({
        type: "computer.input.nack",
        scope: nack.scope,
        retiredFrameTs: nack.retiredFrameTs,
        tabGeneration: nack.tabGeneration,
        reason: nack.reason,
      });
      return;
    }
    this.host.handleHumanNack(nack, {
      skipBackendFeedback: this.opts.mode === "direct-mock",
    });
  }

  onInspectResult(
    diffMarkdown: string,
    nodeCount: number,
    viewport?: { width: number; height: number },
    cssViewport?: { width: number; height: number },
    status?: InspectProbeStatus,
    elapsedMs?: number
  ): void {
    if (this.opts.mode === "gateway-bridge") {
      this.sendGateway({
        type: "tool.inspect.result",
        diffMarkdown,
        nodeCount,
        status,
        elapsedMs,
        viewport,
        cssViewport,
      });
      return;
    }
    this.host.handleInspectResult(diffMarkdown, nodeCount, viewport, {
      status,
      elapsedMs,
      skipCoordScaling: this.opts.mode === "direct-mock",
    });
  }

  onUserClearedAnnotations(): void {
    if (this.opts.mode === "gateway-bridge") {
      this.sendGateway({ type: "annotations.clear" });
      return;
    }
    this.host.handleAnnotationsCleared({
      skipBackendFeedback: this.opts.mode === "direct-mock",
    });
  }

  private sendGateway(evt: ClientToGatewayEvent): void {
    if (this.gatewayWs?.readyState === WebSocket.OPEN) {
      this.gatewayWs.send(JSON.stringify(evt));
    }
  }

  stop(): void {
    this.clearGatewayWaiters();
    if (this.opts.mode === "gateway-bridge") {
      this.sendGateway({ type: "session.stop" });
      this.gatewayWs?.close();
      this.gatewayWs = null;
      this.host.dispose();
      return;
    }
    this.host.preempt("stopped");
    void this.directProvider?.close().catch(() => {});
    this.directProvider = null;
    this.host.dispose();
  }
}
