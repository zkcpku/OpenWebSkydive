import {
  CoSpeechClauseDetector,
  DuplexAgent,
  bargeInReflexExtension,
  buildNackRecoveryPrompt,
  coPilotGuideExtension,
  defineDuplexExtension,
  formatPromptMetadata,
  frameDedupeExtension,
  guardianValveExtension,
  isSemanticAbortUtterance,
  scaleUiGroundingCoords,
  vaultShieldExtension,
  workspaceStateExtension,
  type AVASTimingSnapshot,
  type ClientToGatewayEvent,
  type CommandStreamUpdate,
  type DuplexDiagnostics,
  type DuplexExtension,
  type DuplexFlagValue,
  type DuplexUIBindings,
  type GatewayToClientEvent,
  type OmniSessionConfig,
  type PreemptEvent,
  type ReasoningEffort,
  type SpeechCommitStrategy,
  type SpokenTaskState,
  type VisionScalePreset,
} from "@openskydive/protocol";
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
  extensions?: DuplexExtension[];
  flags?: Record<string, DuplexFlagValue>;
  ui?: DuplexUIBindings;
}

function arrayBufferToBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let bin = "";
  for (let i = 0; i < bytes.byteLength; i++) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin);
}

function encodeBrowserPcmChunksToWavBase64(chunks: Uint8Array[], sampleRate: number): string {
  const totalBytes = chunks.reduce((acc, c) => acc + c.byteLength, 0);
  const wav = new Uint8Array(44 + totalBytes);
  const view = new DataView(wav.buffer);
  const writeAscii = (off: number, str: string) => {
    for (let i = 0; i < str.length; i++) wav[off + i] = str.charCodeAt(i);
  };
  writeAscii(0, "RIFF");
  view.setUint32(4, 36 + totalBytes, true);
  writeAscii(8, "WAVE");
  writeAscii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeAscii(36, "data");
  view.setUint32(40, totalBytes, true);

  let offset = 44;
  for (const c of chunks) {
    wav.set(c, offset);
    offset += c.byteLength;
  }
  return arrayBufferToBase64(wav.buffer);
}

type FrameEvt = Extract<BgToPanelEvent, { type: "panel.screencastFrame" }>;

/**
 * Unified Client Runtime running inside the Chrome Extension Side Panel:
 * - Supports **Pure Standalone Extension Mode** (zero Node.js backend! Connects straight to
 *   `vllm-omni` `ws://127.0.0.1:8099/v1/realtime?duplex=1` for `openbmb/MiniCPM-o-4_5` & `Qwen3-Omni`,
 *   or local `vLLM/Ollama` `/v1/chat/completions`, or local showcase demo)
 * - AND **Gateway Bridge Mode** (`ws://127.0.0.1:8787/realtime/sd` for DashScope `Qwen-Omni-Realtime`
 *   and remote CLI control).
 */
export class BrowserOmniRuntime {
  private opts: ExtensionSessionOptions;
  private onEvent: (evt: GatewayToClientEvent) => void;

  // Gateway Bridge WS
  private gatewayWs: WebSocket | null = null;
  private sentGatewayFrame = false;

  // Direct Mode state (powered by zero-Node-dep DuplexAgent sensory-motor kernel!)
  private directVllmWs: WebSocket | null = null;
  private directGeminiWs: WebSocket | null = null;
  private geminiSetupDone = false;
  private directFetchAbort: AbortController | null = null;
  private kernel: DuplexAgent;
  private latestFrame: FrameEvt | null = null;
  private lastUnconsumedAudioSince = 0;
  private lastInjectedFrameSeq = -1;
  private lastVideoInjectWallMs = 0;
  private lastInjectedUiGrounding = "";
  private lastGeminiGrounding = "";
  private vllmChunkPeriodMs = 1000;
  private vllmSupportsTextAppend = false;
  private vllmSupportsIdleImagePrewarm = false;
  private sessionStartWallMs = Date.now();
  private turnStartWallMs = 0;
  private reportedTurnTtft = false;
  private batchSeq = 0;
  private preemptSeq = 0;
  private inHostPreempt = false;
  private flagOverrides: Record<string, DuplexFlagValue> = {};
  private tokenOffset = 0;
  private recentConfirmedLines: string[] = [];
  private heldModifiers: string[] = [];
  private sseHistory: Array<{ role: "user" | "assistant"; text: string; frame?: FrameEvt }> = [];
  private clauseDetector = new CoSpeechClauseDetector({ strategy: "co-speech" });
  private pendingAudioClauses: string[] = [];
  private audioSampleRate = 16000;
  private mockTimers = new Set<number>();
  private mockVoiceTicks = 0;
  private mockVoiceFired = false;
  private pendingMockIntent: "fill" | "delete" | "inspect_only" | null = null;
  private cachedMockCoords: {
    title?: { x: number; y: number };
    amount?: { x: number; y: number };
    submit?: { x: number; y: number };
    delete?: { x: number; y: number };
  } = {};
  private currentTurnText = "";

  constructor(opts: ExtensionSessionOptions, onEvent: (evt: GatewayToClientEvent) => void) {
    const forceNorm1000 =
      opts.omniEndpoint?.includes(":8099") || opts.mode === "direct-gemini-live";
    this.opts = forceNorm1000 ? { ...opts, coordSpace: "norm1000" } : opts;
    this.onEvent = onEvent;
    this.kernel = this.createDirectKernel(1280, 800);
  }

  private get vfs() {
    return this.kernel.vfs;
  }

  private get ledger() {
    return this.kernel.ledger;
  }

  private get timing() {
    return this.kernel.timing;
  }

  private get activeTasks(): Map<string, SpokenTaskState> {
    return this.kernel.activeTasks;
  }

  getDuplexDiagnostics(): DuplexDiagnostics {
    return this.kernel.diagnostics();
  }

  getCommands() {
    return this.kernel.getCommands();
  }

  async executeCommand(rawInput: string) {
    const prevMutations = this.vfs.mutationCount;
    const res = await this.kernel.executeCommand(rawInput);
    if (this.vfs.mutationCount !== prevMutations) {
      this.emitVfsUpdate();
    }
    return res;
  }

  /**
   * Mounts an additional `DuplexExtension` onto the live BrowserOmniRuntime kernel
   * (zero downtime, preserves VFS, epoch, and active streams).
   */
  useExtension(ext: DuplexExtension): DuplexDiagnostics {
    this.opts.extensions = [...(this.opts.extensions ?? []), ext];
    this.kernel.use(ext);
    this.syncDirectUpstreamPrompt();
    return this.kernel.diagnostics();
  }

  /**
   * Hot-reloads all user `DuplexExtension` modules inside the browser runtime
   * while preserving built-in VaultShield, GuardianValve, and WorkspaceState extensions.
   */
  reloadExtensions(userExtensions: DuplexExtension[]): DuplexDiagnostics {
    this.opts.extensions = [...userExtensions];
    this.kernel.reloadExtensions(this.buildDirectExtensions());
    this.syncDirectUpstreamPrompt();
    return this.kernel.diagnostics();
  }

  /**
   * Dynamically restricts or restores active DSL verbs on the live session kernel
   * (`null` restores all built-in + custom verbs) and live-updates upstream EBNF/prompt.
   */
  setActiveVerbs(verbs: readonly string[] | null): DuplexDiagnostics {
    this.kernel.setActiveVerbs(verbs);
    return this.kernel.diagnostics();
  }

  getActiveVerbs(): readonly string[] | null {
    return this.kernel.getActiveVerbs();
  }

  setFlag(name: string, value: DuplexFlagValue): DuplexDiagnostics {
    const clean = name.trim().replace(/^--+/, "").toLowerCase();
    if (clean) {
      this.flagOverrides[clean] = value;
      this.kernel.setFlag(clean, value);
    }
    return this.kernel.diagnostics();
  }

  getFlag(name: string): DuplexFlagValue | undefined {
    return this.kernel.getFlag(name);
  }

  getFlags() {
    return this.kernel.getFlags();
  }

  private syncDirectUpstreamPrompt(): void {
    const updatedPrompt = this.kernel.buildSystemPrompt();
    if (this.directVllmWs && this.directVllmWs.readyState === WebSocket.OPEN) {
      const updatedEbnf = this.kernel.buildEbnfGrammar();
      this.directVllmWs.send(
        JSON.stringify({
          type: "session.update",
          session: {
            instructions: updatedPrompt,
            ...(this.opts.strictGrammar ? { guided_grammar: updatedEbnf } : {}),
          },
        })
      );
    }
    if (
      this.directGeminiWs &&
      this.directGeminiWs.readyState === WebSocket.OPEN &&
      this.geminiSetupDone
    ) {
      this.directGeminiWs.send(
        JSON.stringify({
          clientContent: {
            turns: [
              {
                role: "user",
                parts: [{ text: `[Runtime Verb & Policy Update]\n${updatedPrompt}` }],
              },
            ],
            turnComplete: false,
          },
        })
      );
    }
  }

  private buildDirectExtensions(): DuplexExtension[] {
    const feedbackRelay = defineDuplexExtension((bus) => {
      bus.name("extension:feedback-relay");
      bus.onPercept((percept) => {
        if (percept.kind === "feedback") {
          this.dispatchTextToDirectBackend(`[${percept.source}]:\n${percept.text}`, "", "feedback");
        }
        return percept;
      });
      bus.onPreempt((evt) => {
        if (!this.inHostPreempt) {
          this.syncKernelPreemptToDirect(evt);
        }
      });
    });

    return [
      vaultShieldExtension({
        onShielded: (reason) => {
          this.onEvent({
            type: "error",
            code: "forbidden_target_shielded",
            message: reason,
          });
        },
      }),
      frameDedupeExtension(),
      bargeInReflexExtension(),
      guardianValveExtension({
        enforceHighRiskConfirm: false,
        preemptOnBlock: false,
        onSafetyBlocked: (commandId, reason) => {
          const checkId = `chk_${commandId}`;
          this.onEvent({
            type: "computer.safety.started",
            checkId,
            commandId,
            reason,
          });
          this.onEvent({
            type: "computer.safety.finished",
            checkId,
            commandId,
            outcome: "blocked",
            explanation: reason,
          });
        },
      }),
      workspaceStateExtension({
        onTaskUpdated: (task) => this.onEvent({ type: "computer.label.updated", task }),
        onVfsUpdated: () => this.emitVfsUpdate(),
        onContextCompacted: (windowId, usedPercent, tokenPosition) =>
          this.onEvent({
            type: "context.window.updated",
            windowId,
            usedPercent,
            tokenPosition,
            resetTriggered: true,
          }),
      }),
      coPilotGuideExtension(),
      feedbackRelay,
      ...(this.opts.extensions ?? []),
    ];
  }

  private createDirectKernel(
    vpW: number,
    vpH: number,
    initialEntriesJsonl?: string
  ): DuplexAgent {
    const kernel = new DuplexAgent({
      idPrefix: "act",
      coordSpace: this.opts.coordSpace,
      viewportWidth: vpW,
      viewportHeight: vpH,
      instantTyping: this.opts.instantTyping,
      cursorPreset: this.opts.cursorPreset,
      reasoningEffort: this.opts.reasoningEffort,
      customInstructions: this.opts.customInstructions,
      flags: {
        ...(this.opts.flags ?? {}),
        ...this.flagOverrides,
      },
      ui: this.opts.ui,
      initialEntriesJsonl,
      extensions: this.buildDirectExtensions(),
      onThinkingDelta: (delta) => this.onEvent({ type: "transcript.delta", role: "thinking", delta }),
      onMotorUpdates: (updates) => this.dispatchDirectUpdates(updates),
      onCoSpeakDelivered: (percept) => {
        if (
          this.opts.mode !== "gateway-bridge" &&
          percept.kind === "steering_text" &&
          percept.text.trim()
        ) {
          const coText = percept.text;
          this.onEvent({ type: "transcript.delta", role: "user", delta: coText });
          this.ledger.appendText("user_text", coText);
          const enriched = `${this.buildMetadataHeader()}\n\n[Co-speech continuation — keep current action stream intact]:\n${coText}`;
          this.dispatchTextToDirectBackend(enriched, coText);
        }
      },
      onSteerDelivered: (percept) => {
        if (
          this.opts.mode !== "gateway-bridge" &&
          percept.kind === "steering_text" &&
          percept.text.trim()
        ) {
          const steerText = percept.text;
          this.turnStartWallMs = Date.now();
          this.reportedTurnTtft = false;
          this.timing.onUserSubmit(this.turnStartWallMs);
          this.timing.onInputAccepted();
          this.onEvent({ type: "transcript.delta", role: "user", delta: steerText });
          this.ledger.appendText("user_text", steerText);
          const enriched = `${this.buildMetadataHeader()}\n\nUser request:\n${steerText}`;
          this.dispatchTextToDirectBackend(enriched, steerText);
        }
      },
      onFollowUpDrained: (percept) => {
        if (percept.kind === "steering_text" && percept.text.trim()) {
          this.turnStartWallMs = Date.now();
          this.reportedTurnTtft = false;
          this.timing.onUserSubmit(this.turnStartWallMs);
          this.timing.onInputAccepted();
          this.onEvent({ type: "transcript.delta", role: "user", delta: percept.text });
          this.ledger.appendText("user_text", percept.text);
          const enriched = `${this.buildMetadataHeader()}\n\nUser request:\n${percept.text}`;
          this.dispatchTextToDirectBackend(enriched, percept.text);
        }
      },
    });
    const syncUpstream = () => {
      this.syncDirectUpstreamPrompt();
    };
    kernel.events.on("verbs:active_changed", syncUpstream);
    kernel.events.on("verbs:registered", syncUpstream);
    return kernel;
  }

  async start(viewportWidth = 1280, viewportHeight = 800): Promise<void> {
    this.sessionStartWallMs = Date.now();
    this.clauseDetector.setStrategy(this.opts.speechStrategy ?? "co-speech");

    if (this.opts.mode === "gateway-bridge") {
      await this.startGatewayBridge(viewportWidth, viewportHeight);
      return;
    }

    const vpW = this.latestFrame?.width ?? viewportWidth;
    const vpH = this.latestFrame?.height ?? viewportHeight;

    // Initialize zero-Node-dep DuplexAgent kernel for Direct Browser Mode while preserving pre-start journal/VFS/activeVerbs
    const prevEntriesJsonl = this.kernel.exportEntriesJsonl();
    const prevVfsFiles = this.kernel.vfs.list();
    const prevActiveVerbs = this.kernel.getActiveVerbs();
    this.kernel.dispose();
    this.kernel = this.createDirectKernel(vpW, vpH, prevEntriesJsonl || undefined);
    for (const vf of prevVfsFiles) {
      this.kernel.vfs.write(vf.path, vf.content);
    }
    if (this.kernel.getActiveVerbs() === null && prevActiveVerbs !== null) {
      this.kernel.setActiveVerbs(prevActiveVerbs);
    }
    if (this.latestFrame) {
      this.kernel.ingestPercept({
        kind: "frame",
        frameSeq: this.latestFrame.frameSeq,
        captureTs: this.latestFrame.captureTs,
        tabGeneration: this.latestFrame.tabGeneration,
        width: this.latestFrame.width,
        height: this.latestFrame.height,
        jpegBase64: this.latestFrame.jpegBase64,
        url: this.latestFrame.url,
        title: this.latestFrame.title,
        incognito: this.latestFrame.incognito,
        openTabs: this.latestFrame.openTabs,
        uiGrounding: this.latestFrame.uiGrounding,
        deduped: false,
      });
    }

    const systemPrompt = this.kernel.buildSystemPrompt({
      viewportWidth: vpW,
      viewportHeight: vpH,
      coordSpace: this.opts.coordSpace,
      cursorPreset: this.opts.cursorPreset,
      reasoningEffort: this.opts.reasoningEffort,
      customInstructions: this.opts.customInstructions,
    });

    if (this.opts.mode === "direct-vllm-omni") {
      await this.startDirectVllmOmni(systemPrompt);
    } else if (this.opts.mode === "direct-gemini-live") {
      await this.startDirectGeminiLive(systemPrompt);
    } else if (this.opts.mode === "direct-openai-sse") {
      this.onEvent({
        type: "session.created",
        sessionId: "direct_sse",
        provider: "openai-compat-sse",
        model: this.opts.model || "Qwen/Qwen3-Omni-30B-A3B-Instruct",
        capabilities: {
          nativeFullDuplex: false,
          liveTyping: this.opts.instantTyping,
          videoInterleaved: true,
          guidedGrammar: this.opts.strictGrammar,
        },
      });
      this.emitVfsUpdate();
    } else {
      this.onEvent({
        type: "session.created",
        sessionId: "direct_mock",
        provider: "mock",
        model: "direct/openskydive-demo",
        capabilities: {
          nativeFullDuplex: true,
          liveTyping: this.opts.instantTyping,
          videoInterleaved: true,
          guidedGrammar: true,
        },
      });
      this.emitVfsUpdate();
    }
  }

  private async startGatewayBridge(viewportWidth: number, viewportHeight: number): Promise<void> {
    const url = this.opts.gatewayUrl.trim() || "ws://127.0.0.1:8787/realtime/sd?protocol=openskydive-v1";
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(url);
      this.gatewayWs = ws;
      let opened = false;

      ws.onopen = () => {
        opened = true;
        const provider: OmniSessionConfig["provider"] =
          this.opts.omniEndpoint.includes("dashscope") || this.opts.model.includes("qwen3-omni-flash") || this.opts.model.includes("qwen3.5-omni")
            ? "dashscope-omni"
            : this.opts.omniEndpoint.includes("googleapis.com") || this.opts.model.includes("gemini")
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
        if (this.latestFrame) {
          const f = this.latestFrame;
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
          this.onEvent(parsed);
        } catch {
          // ignore
        }
      };

      ws.onerror = () => {
        if (!opened) reject(new Error(`Cannot connect to Gateway Bridge at ${url}`));
      };
    });
  }

  private async startDirectVllmOmni(systemPrompt: string): Promise<void> {
    const endpoint =
      this.opts.omniEndpoint.trim() || "ws://127.0.0.1:8099/v1/realtime?duplex=1";
    const model = this.opts.model.trim() || "openbmb/MiniCPM-o-4_5";

    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(endpoint);
      this.directVllmWs = ws;
      let settled = false;

      ws.onopen = () => {
        const modalities = this.opts.audioOutput ? ["text", "audio"] : ["text"];
        ws.send(
          JSON.stringify({
            type: "session.update",
            session: {
              model,
              instructions: systemPrompt,
              ...(this.opts.strictGrammar ? { guided_grammar: this.kernel.buildEbnfGrammar() } : {}),
              modalities,
              output_modalities: modalities,
              input_audio_format: "pcm16",
              output_audio_format: "pcm16",
              speech_strategy: this.opts.speechStrategy ?? "co-speech",
              extra_body: {
                silence_continuation: false,
                auto_response: true,
              },
            },
          })
        );
      };

      ws.onmessage = (ev) => {
        this.lastUnconsumedAudioSince = 0;
        let msg: any;
        try {
          msg = JSON.parse(String(ev.data));
        } catch {
          return;
        }
        const t = msg.type as string;
        if (t === "session.created" || t === "session.updated") {
          const caps = msg.session?.capabilities;
          if (caps?.chunk_period_ms) this.vllmChunkPeriodMs = caps.chunk_period_ms;
          const optMod = caps?.optional_input_modalities as string[] | undefined;
          this.vllmSupportsTextAppend = Array.isArray(optMod)
            ? optMod.includes("text")
            : model.toLowerCase().includes("minicpm");
          this.vllmSupportsIdleImagePrewarm = Array.isArray(optMod) && optMod.includes("image");

          if (!settled) {
            settled = true;
            if (this.vllmSupportsIdleImagePrewarm && this.latestFrame && ws.readyState === WebSocket.OPEN) {
              this.lastInjectedFrameSeq = this.latestFrame.frameSeq;
              this.lastVideoInjectWallMs = Date.now();
              ws.send(
                JSON.stringify({
                  type: "input_audio_buffer.append",
                  audio: "",
                  video_frames: [this.latestFrame.jpegBase64],
                  ui_grounding: this.latestFrame.uiGrounding,
                })
              );
            }
            this.onEvent({
              type: "session.created",
              sessionId: msg.session?.id || "vllm_omni_direct",
              provider: "vllm-omni-duplex",
              model: msg.session?.model || model,
              capabilities: {
                nativeFullDuplex: Boolean(caps),
                liveTyping: this.opts.instantTyping,
                videoInterleaved: true,
                guidedGrammar: Boolean(this.opts.strictGrammar),
              },
            });
            this.emitVfsUpdate();
            resolve();
          }
          return;
        }

        if (t === "response.audio.delta" || t === "response.output_audio.delta") {
          const audioB64 = msg.delta ?? msg.audio;
          if (audioB64) {
            this.onEvent({
              type: "audio.output.delta",
              pcm16Base64: String(audioB64),
              sampleRate: Number(msg.sample_rate_hz) || 24000,
            });
          }
        } else if (
          t === "response.output_text.delta" ||
          t === "response.text.delta" ||
          t === "response.output_audio_transcript.delta" ||
          t === "response.audio_transcript.delta"
        ) {
          if (msg.delta) this.handleDirectTokenDelta(msg.delta);
        } else if (
          t === "conversation.item.input_audio_transcription.delta" ||
          t === "conversation.item.input_audio_transcription.completed"
        ) {
          const tr = msg.transcript ?? msg.delta ?? msg.text;
          if (tr) {
            const prevMut = this.vfs.mutationCount;
            const trRes = this.kernel.ingestPercept({
              kind: "speech_transcript",
              text: String(tr),
              final: t.endsWith("completed"),
            });
            if (this.vfs.mutationCount !== prevMut) this.emitVfsUpdate();
            if (!trRes.accepted || !trRes.percept || trRes.percept.kind !== "speech_transcript") {
              return;
            }
            const cleanTr = trRes.percept.text;
            this.onEvent({ type: "transcript.delta", role: "user", delta: cleanTr });
          }
        } else if (t === "input_audio_buffer.speech_started") {
          if (!msg.co_speech_continuation) {
            this.preemptDirect("vllm_vad_barge_in");
          }
        } else if (t === "response.done") {
          this.handleDirectTurnDone();
        } else if (t === "error") {
          this.onEvent({
            type: "error",
            code: msg.code ?? "vllm_error",
            message: String(msg.error?.message ?? msg.message ?? msg.error),
          });
        }
      };

      ws.onerror = () => {
        if (!settled) {
          settled = true;
          reject(new Error(`Failed to connect directly to vLLM-Omni at ${endpoint}`));
        }
      };
    });
  }

  private async startDirectGeminiLive(systemPrompt: string): Promise<void> {
    const rawModel = this.opts.model.trim() || "models/gemini-2.5-flash-native-audio-latest";
    const normalizedModel =
      rawModel.startsWith("models/") || rawModel.startsWith("projects/")
        ? rawModel
        : `models/${rawModel}`;
    const isTextOnlyLiveModel =
      normalizedModel.includes("robotics") || normalizedModel.includes("transcribe");
    // Native-audio Gemini Live models reject responseModalities: ["TEXT"] with 1007;
    // always request ["AUDIO"] + skydive_dsl tool declaration, and mute local playback if Voice Out is off.
    const useAudioModality = !isTextOnlyLiveModel;

    let endpoint =
      this.opts.omniEndpoint.trim() ||
      "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";
    const key = this.opts.apiKey.trim();
    if (key && !endpoint.includes("key=")) {
      endpoint += `${endpoint.includes("?") ? "&" : "?"}key=${encodeURIComponent(key)}`;
    }

    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(endpoint);
      this.directGeminiWs = ws;
      this.geminiSetupDone = false;
      let settled = false;

      ws.onopen = () => {
        ws.send(
          JSON.stringify({
            setup: {
              model: normalizedModel,
              systemInstruction: {
                parts: [
                  {
                    text: useAudioModality
                      ? `${systemPrompt}\n\nIMPORTANT FOR GEMINI LIVE: Always execute browser actions by calling the \`skydive_dsl\` tool with exact newline-separated DSL commands (e.g. "click 320,240\\ntext hello"). Keep spoken replies brief.`
                      : systemPrompt,
                  },
                ],
              },
              generationConfig: {
                responseModalities: [useAudioModality ? "AUDIO" : "TEXT"],
                temperature: 0.1,
                mediaResolution:
                  this.opts.visionScale === "turbo" ? "MEDIA_RESOLUTION_LOW" : "MEDIA_RESOLUTION_MEDIUM",
              },
              inputAudioTranscription: {},
              ...(useAudioModality
                ? {
                    outputAudioTranscription: {},
                    tools: [
                      {
                        functionDeclarations: [
                          {
                            name: "skydive_dsl",
                            description:
                              "Execute OpenWebSkydive browser control DSL lines (1 command per line, e.g. 'click 320,240\\ntext hello').",
                            parameters: {
                              type: "OBJECT",
                              properties: {
                                dsl: {
                                  type: "STRING",
                                  description: "Newline-separated OpenWebSkydive DSL commands.",
                                },
                              },
                              required: ["dsl"],
                            },
                          },
                        ],
                      },
                    ],
                  }
                : {}),
            },
          })
        );
      };

      ws.onmessage = (ev) => {
        this.lastUnconsumedAudioSince = 0;
        let msg: any;
        try {
          msg = JSON.parse(String(ev.data));
        } catch {
          return;
        }
        if (msg.setupComplete !== undefined) {
          this.geminiSetupDone = true;
          if (!settled) {
            settled = true;
            this.onEvent({
              type: "session.created",
              sessionId: "gemini_live_direct",
              provider: "gemini-live",
              model: normalizedModel,
              capabilities: {
                nativeFullDuplex: true,
                liveTyping: this.opts.instantTyping,
                videoInterleaved: true,
                guidedGrammar: false,
              },
            });
            this.emitVfsUpdate();
            resolve();
          }
          return;
        }

        // Handle structured `skydive_dsl` tool calls from native-audio Gemini Live models
        if (Array.isArray(msg.toolCall?.functionCalls)) {
          const responses: any[] = [];
          for (const fc of msg.toolCall.functionCalls) {
            if (fc?.name === "skydive_dsl" && typeof fc.args?.dsl === "string") {
              const dslText = fc.args.dsl.endsWith("\n") ? fc.args.dsl : `${fc.args.dsl}\n`;
              this.handleDirectTokenDelta(dslText);
            }
            if (fc?.id) {
              responses.push({
                id: fc.id,
                name: fc.name || "skydive_dsl",
                response: { result: "executed" },
              });
            }
          }
          if (responses.length > 0 && ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ toolResponse: { functionResponses: responses } }));
          }
          this.handleDirectTurnDone();
        }

        const sc = msg.serverContent;
        if (sc) {
          if (sc.interrupted) {
            if ((this.opts.speechStrategy ?? "co-speech") === "co-speech") {
              this.onEvent({ type: "audio.output.clear" });
            } else {
              this.preemptDirect("gemini_vad_interrupted");
            }
          }
          if (sc.inputTranscription?.text) {
            const prevMut = this.vfs.mutationCount;
            const trRes = this.kernel.ingestPercept({
              kind: "speech_transcript",
              text: String(sc.inputTranscription.text),
            });
            if (this.vfs.mutationCount !== prevMut) this.emitVfsUpdate();
            if (trRes.accepted && trRes.percept?.kind === "speech_transcript") {
              const tr = trRes.percept.text;
              this.onEvent({ type: "transcript.delta", role: "user", delta: tr });
            }
          }
          if (sc.outputTranscription?.text) {
            if (useAudioModality) {
              this.onEvent({
                type: "transcript.delta",
                role: "assistant",
                delta: String(sc.outputTranscription.text),
              });
            } else {
              this.handleDirectTokenDelta(String(sc.outputTranscription.text));
            }
          }
          if (Array.isArray(sc.modelTurn?.parts)) {
            for (const p of sc.modelTurn.parts) {
              if (typeof p.text === "string" && p.text && !useAudioModality) {
                this.handleDirectTokenDelta(p.text);
              }
              if (
                this.opts.audioOutput &&
                p.inlineData?.data &&
                String(p.inlineData.mimeType || "").startsWith("audio/pcm")
              ) {
                const m = String(p.inlineData.mimeType).match(/rate=(\d+)/);
                this.onEvent({
                  type: "audio.output.delta",
                  pcm16Base64: String(p.inlineData.data),
                  sampleRate: m ? Number(m[1]) : 24000,
                });
              }
            }
          }
          if (sc.turnComplete) {
            this.handleDirectTurnDone();
          }
        }
      };

      ws.onerror = () => {
        if (!settled) {
          settled = true;
          reject(new Error(`Failed to connect directly to Gemini Live API (check API Key)`));
        }
      };
      ws.onclose = (ev) => {
        if (!settled) {
          settled = true;
          reject(new Error(`Gemini Live closed (${ev.code}): ${ev.reason || "check API key / model ID"}`));
        } else if (ev.code !== 1000) {
          this.onEvent({
            type: "error",
            code: `gemini_ws_${ev.code}`,
            message: ev.reason || `Gemini Live WebSocket closed (${ev.code})`,
          });
        }
      };
    });
  }

  onScreencastFrame(frame: FrameEvt): void {
    const deduped = Boolean(frame.unchanged);

    if (this.opts.mode === "gateway-bridge") {
      this.timing.onFrameCaptured(deduped, Math.max(0, Date.now() - frame.captureTs));
      this.latestFrame = frame;
      // Skip transmitting static duplicate JPEG frames over WS to save bandwidth & ViT prefill,
      // while always guaranteeing the initial frame reaches the Gateway after WS open.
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

    const res = this.kernel.ingestPercept({
      kind: "frame",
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
      deduped,
    });
    if (!res.accepted || !res.percept || res.percept.kind !== "frame") {
      return;
    }

    const effectiveFrame = {
      ...frame,
      jpegBase64: res.percept.jpegBase64,
      url: res.percept.url ?? frame.url,
      title: res.percept.title ?? frame.title,
      incognito: res.percept.incognito ?? frame.incognito,
      openTabs: res.percept.openTabs ?? frame.openTabs,
      uiGrounding: res.percept.uiGrounding ?? frame.uiGrounding,
    };

    if (
      res.percept.deduped &&
      this.latestFrame &&
      this.latestFrame.width === effectiveFrame.width &&
      this.latestFrame.height === effectiveFrame.height &&
      this.latestFrame.url === effectiveFrame.url &&
      this.latestFrame.uiGrounding === effectiveFrame.uiGrounding
    ) {
      // Refresh causal capture timestamp while keeping frameSeq stable so vllm-omni skips duplicate ViT prefill!
      this.latestFrame = { ...this.latestFrame, captureTs: effectiveFrame.captureTs };
      return;
    }

    this.latestFrame = effectiveFrame;

    // Skydive `LauncherVideo` / `warmupPicture` idle prewarm: stream changed frames while silent
    // so local MLX-Omni pre-warms ViT + System-Prompt KV BEFORE the user speaks a single word!
    const groundingChanged =
      Boolean(effectiveFrame.uiGrounding) &&
      effectiveFrame.uiGrounding !== this.lastInjectedUiGrounding;
    if (
      this.opts.mode === "direct-vllm-omni" &&
      this.vllmSupportsIdleImagePrewarm &&
      this.directVllmWs?.readyState === WebSocket.OPEN &&
      this.turnStartWallMs === 0 &&
      (groundingChanged || Date.now() - this.lastVideoInjectWallMs >= 200)
    ) {
      this.lastInjectedFrameSeq = effectiveFrame.frameSeq;
      this.lastVideoInjectWallMs = Date.now();
      this.lastInjectedUiGrounding = effectiveFrame.uiGrounding ?? "";
      this.directVllmWs.send(
        JSON.stringify({
          type: "input_audio_buffer.append",
          audio: "",
          video_frames: [effectiveFrame.jpegBase64],
          ui_grounding: effectiveFrame.uiGrounding,
        })
      );
    }
  }

  onMicAudioPacket(pcm16Buffer: ArrayBuffer, sampleRate: number, durationMs: number, rms: number, seq: number): void {
    let b64 = arrayBufferToBase64(pcm16Buffer);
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

    const audioRes = this.kernel.ingestPercept({
      kind: "audio",
      seq,
      sampleRate,
      pcm16Base64: b64,
      durationMs,
      rms,
    });
    if (!audioRes.accepted || !audioRes.percept || audioRes.percept.kind !== "audio") {
      return;
    }
    b64 = audioRes.percept.pcm16Base64;
    rms = audioRes.percept.rms;

    if (this.turnStartWallMs === 0 && rms > 0.02) {
      this.turnStartWallMs = Date.now();
      this.reportedTurnTtft = false;
      this.timing.onUserSubmit(this.turnStartWallMs);
    }

    // 30s unconsumed speech watchdog (only tracks active speech unacknowledged by backend; resets on silence or any backend event)
    const nowWall = Date.now();
    if (rms >= 0.024) {
      if (this.lastUnconsumedAudioSince === 0) {
        this.lastUnconsumedAudioSince = nowWall;
      } else if (nowWall - this.lastUnconsumedAudioSince > 45_000) {
        this.lastUnconsumedAudioSince = nowWall;
        this.onEvent({
          type: "error",
          code: "audio_watchdog_timeout",
          message: "Backend has not acknowledged active speech for 45s. Check connection or reconnect.",
        });
      }
    } else if (this.lastUnconsumedAudioSince > 0 && nowWall - this.lastUnconsumedAudioSince < 4000) {
      // Short silence after brief noise without speech turn: disarm watchdog
      this.lastUnconsumedAudioSince = 0;
    }

    if (this.opts.mode === "direct-vllm-omni") {
      if (!this.directVllmWs || this.directVllmWs.readyState !== WebSocket.OPEN) return;
      const now = Date.now();
      const socketClear = this.directVllmWs.bufferedAmount < 512 * 1024;
      const isQwen = (this.opts.model || "").toLowerCase().includes("qwen");
      const groundingChanged =
        Boolean(this.latestFrame?.uiGrounding) &&
        this.latestFrame?.uiGrounding !== this.lastGeminiGrounding;
      const attachVideo =
        socketClear &&
        this.latestFrame !== null &&
        (this.latestFrame.frameSeq !== this.lastInjectedFrameSeq || groundingChanged) &&
        now - this.lastVideoInjectWallMs >= Math.max(400, this.vllmChunkPeriodMs * 0.8);

      const payload: Record<string, any> = {
        type: "input_audio_buffer.append",
        audio: b64,
        input_audio_format: "pcm16",
        sample_rate_hz: sampleRate,
        duration_ms: durationMs,
        is_speech: rms > 0.022,
      };
      if (attachVideo && this.latestFrame) {
        this.lastInjectedFrameSeq = this.latestFrame.frameSeq;
        this.lastVideoInjectWallMs = now;
        if (this.latestFrame.uiGrounding) {
          this.lastGeminiGrounding = this.latestFrame.uiGrounding;
          payload.ui_grounding = this.latestFrame.uiGrounding;
        }
        if (!isQwen) {
          payload.video_frames = [this.latestFrame.jpegBase64];
        } else {
          this.directVllmWs.send(
            JSON.stringify({
              type: "conversation.item.create",
              ui_grounding: this.latestFrame.uiGrounding || undefined,
              item: {
                type: "message",
                role: "user",
                content: [
                  {
                    type: "input_image",
                    image_url: `data:image/jpeg;base64,${this.latestFrame.jpegBase64}`,
                  },
                ],
              },
            })
          );
        }
      }
      this.directVllmWs.send(JSON.stringify(payload));
      return;
    }

    if (this.opts.mode === "direct-gemini-live") {
      if (!this.directGeminiWs || this.directGeminiWs.readyState !== WebSocket.OPEN || !this.geminiSetupDone) return;
      this.directGeminiWs.send(
        JSON.stringify({
          realtimeInput: {
            audio: { mimeType: `audio/pcm;rate=${sampleRate || 16000}`, data: b64 },
          },
        })
      );
      const now = Date.now();
      if (
        this.latestFrame &&
        this.latestFrame.frameSeq !== this.lastInjectedFrameSeq &&
        now - this.lastVideoInjectWallMs >= 950 &&
        this.directGeminiWs.bufferedAmount < 512 * 1024
      ) {
        this.lastInjectedFrameSeq = this.latestFrame.frameSeq;
        this.lastVideoInjectWallMs = now;
        this.directGeminiWs.send(
          JSON.stringify({
            realtimeInput: {
              video: { mimeType: "image/jpeg", data: this.latestFrame.jpegBase64 },
            },
          })
        );
        if (this.latestFrame.uiGrounding && this.latestFrame.uiGrounding !== this.lastGeminiGrounding) {
          this.lastGeminiGrounding = this.latestFrame.uiGrounding;
          const scaled = scaleUiGroundingCoords(
            this.latestFrame.uiGrounding,
            this.opts.coordSpace,
            this.latestFrame.width,
            this.latestFrame.height
          );
          this.directGeminiWs.send(
            JSON.stringify({
              clientContent: {
                turns: [
                  {
                    role: "user",
                    parts: [{ text: `[Live UI Grounding @(x,y)]:\n${scaled}` }],
                  },
                ],
                turnComplete: false,
              },
            })
          );
        }
      }
      return;
    }

    if (this.opts.mode === "direct-openai-sse") {
      this.audioSampleRate = sampleRate;
      const slice = this.clauseDetector.pushFrame(
        new Uint8Array(pcm16Buffer),
        durationMs,
        rms
      );
      if (slice) {
        const wavB64 = encodeBrowserPcmChunksToWavBase64(slice.pcmFrames, this.audioSampleRate);
        this.enqueueOrDispatchDirectAudioClause(wavB64);
      }
      return;
    }

    // Direct Mock mode: act while user is still speaking after ~160ms of voice energy!
    if (rms > 0.025) {
      this.mockVoiceTicks += 1;
      if (this.mockVoiceTicks === 8 && !this.mockVoiceFired) {
        this.mockVoiceFired = true;
        this.onEvent({
          type: "transcript.delta",
          role: "user",
          delta: "帮我自动填写报销单并圈出重点…",
        });
        this.runDirectMockTurn("语音抢跑：自动填写报销单并圈出重点");
      }
    } else if (this.mockVoiceTicks > 0) {
      this.mockVoiceTicks = Math.max(0, this.mockVoiceTicks - 1);
      if (this.mockVoiceTicks === 0) this.mockVoiceFired = false;
    }
  }

  commitAudio(): void {
    if (this.opts.mode === "gateway-bridge") {
      this.sendGateway({ type: "media.audio.commit" });
      return;
    }
    this.turnStartWallMs = Date.now();
    this.reportedTurnTtft = false;

    if (this.opts.mode === "direct-vllm-omni") {
      if (this.directVllmWs?.readyState === WebSocket.OPEN) {
        this.directVllmWs.send(JSON.stringify({ type: "input_audio_buffer.commit", response_create: true }));
      }
    } else if (this.opts.mode === "direct-gemini-live") {
      if (this.directGeminiWs?.readyState === WebSocket.OPEN && this.geminiSetupDone) {
        this.directGeminiWs.send(JSON.stringify({ realtimeInput: { audioStreamEnd: true } }));
      }
    } else if (this.opts.mode === "direct-openai-sse") {
      const slice = this.clauseDetector.flush();
      if (!slice) return;
      const wavB64 = encodeBrowserPcmChunksToWavBase64(slice.pcmFrames, this.audioSampleRate);
      this.enqueueOrDispatchDirectAudioClause(wavB64);
    } else if (!this.mockVoiceFired) {
      this.runDirectMockTurn("语音指令：自动填写报销单");
    }
  }

  private enqueueOrDispatchDirectAudioClause(wavB64: string): void {
    if (this.directFetchAbort) {
      this.pendingAudioClauses.push(wavB64);
      return;
    }
    void this.streamDirectOpenAISse({ wavBase64: wavB64 });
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

    const semanticAbort = isSemanticAbortUtterance(text);
    if (!semanticAbort) {
      this.preemptDirect("user_steering");
    }
    this.turnStartWallMs = Date.now();
    this.reportedTurnTtft = false;
    this.timing.onUserSubmit(this.turnStartWallMs);
    this.timing.onInputAccepted();
    const prevMut = this.vfs.mutationCount;
    const steerRes = this.kernel.ingestPercept(
      {
        kind: "steering_text",
        submissionId: `sub_${Date.now()}`,
        text,
      },
      { deliveryMode: "interrupt" }
    );
    if (this.vfs.mutationCount !== prevMut) this.emitVfsUpdate();
    if (!steerRes.accepted || !steerRes.percept || steerRes.percept.kind !== "steering_text") {
      this.onEvent({ type: "transcript.delta", role: "user", delta: text });
      return;
    }
    const steerText = steerRes.percept.text;
    this.onEvent({ type: "transcript.delta", role: "user", delta: steerText });
    this.ledger.appendText("user_text", steerText);

    const enriched = `${this.buildMetadataHeader()}\n\nUser request:\n${steerText}`;
    this.dispatchTextToDirectBackend(enriched, steerText);
  }

  followUpText(text: string) {
    return this.kernel.followUp(text);
  }

  coSpeakText(text: string): { accepted: boolean; epoch: number } {
    const prevMut = this.vfs.mutationCount;
    const res = this.kernel.coSpeak(text);
    if (this.vfs.mutationCount !== prevMut) this.emitVfsUpdate();
    return { accepted: res.accepted, epoch: res.epoch };
  }

  onCommandResults(res: Extract<BgToPanelEvent, { type: "panel.commandResults" }>): void {
    this.timing.onBatchExecuted({
      actionCount: res.completedLines.length,
      readyToStartMs: res.readyToStartMs,
      executionMs: res.executionMs,
      sleepCreditSavedMs: res.sleepCreditSavedMs,
    });
    this.kernel.ackMotorBatch({
      batchSeq: res.batchSeq,
      completedLines: res.completedLines,
      executionMs: res.executionMs,
      sleepCreditSavedMs: res.sleepCreditSavedMs,
      skippedStaleCount: res.skippedStaleCount,
      heldModifiers: res.heldModifiers,
      cursor: res.cursor,
    });
    if (this.opts.mode === "gateway-bridge") {
      this.sendGateway({
        type: "computer.command.results",
        batchSeq: res.batchSeq,
        completedLines: res.completedLines,
        heldModifiers: res.heldModifiers,
        cursor: res.cursor,
        executionMs: res.executionMs,
        sleepCreditSavedMs: res.sleepCreditSavedMs,
      });
      return;
    }
    this.heldModifiers = res.heldModifiers;
    this.recentConfirmedLines.push(...res.completedLines);
    if (this.recentConfirmedLines.length > 16) {
      this.recentConfirmedLines.splice(0, this.recentConfirmedLines.length - 16);
    }
    this.onEvent({
      type: "frame.telemetry",
      captureTs: this.latestFrame?.captureTs ?? Date.now(),
      preemptSequence: this.preemptSeq,
      tokenOffset: this.tokenOffset,
      windowId: this.ledger.windowId,
      windowUsedPercent: this.ledger.usedPercent,
      providerMode: this.opts.mode,
      timing: this.timing.snapshot(),
    });
  }

  getTimingSnapshot(): AVASTimingSnapshot {
    return this.timing.snapshot();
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

    this.preemptDirect(`nack_${nack.scope}`, {
      scope: nack.scope,
      retiredFrameTs: nack.retiredFrameTs,
      tabGeneration: nack.tabGeneration,
    });
    this.heldModifiers = [];
    this.ledger.truncateLatestAssistantTail(this.recentConfirmedLines.slice(-4).join("\n"));
    const recovery = buildNackRecoveryPrompt(nack.scope, nack.retiredFrameTs, nack.reason);
    this.ledger.appendText("nack_receipt", recovery);
    if (this.opts.mode !== "direct-mock") {
      this.dispatchTextToDirectBackend(`${this.buildMetadataHeader()}\n\n${recovery}`, recovery, "feedback");
    }
  }

  onInspectResult(
    diffMarkdown: string,
    nodeCount: number,
    viewport?: { width: number; height: number },
    cssViewport?: { width: number; height: number }
  ): void {
    if (this.opts.mode === "gateway-bridge") {
      this.sendGateway({
        type: "tool.inspect.result",
        diffMarkdown,
        nodeCount,
        viewport,
        cssViewport,
      });
      return;
    }
    const vpW = Math.max(1, viewport?.width ?? this.latestFrame?.width ?? 1280);
    const vpH = Math.max(1, viewport?.height ?? this.latestFrame?.height ?? 800);
    const formattedDiff =
      this.opts.mode !== "direct-mock" && this.opts.coordSpace === "norm1000"
        ? diffMarkdown.replace(/@\((\d+),(\d+)\)/g, (_m, rx, ry) => {
            const nx = Math.max(0, Math.min(1000, Math.round((Number(rx) / vpW) * 1000)));
            const ny = Math.max(0, Math.min(1000, Math.round((Number(ry) / vpH) * 1000)));
            return `@(${nx},${ny})`;
          })
        : diffMarkdown;
    this.ledger.appendText("ax_inspect", formattedDiff);
    this.dispatchTextToDirectBackend(
      `${this.buildMetadataHeader(false)}\n\n[inspect AXTree (${nodeCount} nodes)]:\n${formattedDiff}`,
      formattedDiff,
      "feedback"
    );
  }

  onUserClearedAnnotations(): void {
    if (this.opts.mode === "gateway-bridge") {
      this.sendGateway({ type: "annotations.clear" });
      return;
    }
    if (this.opts.mode !== "direct-mock") {
      this.dispatchTextToDirectBackend(
        "User cleared desktop shapes, labels and ink. Tools reset. Start with absolute coordinates.",
        "",
        "feedback"
      );
    }
  }

  private dispatchTextToDirectBackend(
    enrichedPrompt: string,
    rawUserText: string,
    role: "user" | "feedback" = "user"
  ): void {
    const projected = this.kernel.prepareModelPayload({
      kind: "text_turn",
      role,
      text: enrichedPrompt,
      rawUserText,
    });
    if (!projected || projected.kind !== "text_turn") return;
    enrichedPrompt = projected.text;
    rawUserText = projected.rawUserText ?? rawUserText;
    role = projected.role;
    if (role === "user") {
      this.kernel.markTurnDispatched();
    }

    if (this.opts.mode === "direct-vllm-omni") {
      if (!this.directVllmWs || this.directVllmWs.readyState !== WebSocket.OPEN) return;
      if (this.vllmSupportsTextAppend && role === "user") {
        if (this.latestFrame && this.latestFrame.frameSeq !== this.lastInjectedFrameSeq) {
          const silent = arrayBufferToBase64(new ArrayBuffer(320));
          this.directVllmWs.send(
            JSON.stringify({
              type: "input_audio_buffer.append",
              audio: silent,
              sample_rate_hz: 16000,
              format: "pcm16",
              video_frames: [this.latestFrame.jpegBase64],
              ui_grounding: this.latestFrame.uiGrounding,
            })
          );
          this.lastInjectedFrameSeq = this.latestFrame.frameSeq;
        }
        // Send concise raw user request + latest ui_grounding so server's Speculative Prefix-KV hits in ~250ms!
        this.directVllmWs.send(
          JSON.stringify({
            type: "input.text.append",
            text: rawUserText || enrichedPrompt,
            ui_grounding: this.latestFrame?.uiGrounding,
          })
        );
      } else {
        const content: any[] = [{ type: "input_text", text: enrichedPrompt }];
        if (this.latestFrame) {
          content.push({
            type: "input_image",
            image_url: `data:image/jpeg;base64,${this.latestFrame.jpegBase64}`,
          });
          this.lastInjectedFrameSeq = this.latestFrame.frameSeq;
        }
        this.directVllmWs.send(
          JSON.stringify({
            type: "conversation.item.create",
            item: { type: "message", role: "user", content },
          })
        );
        this.directVllmWs.send(JSON.stringify({ type: "response.create" }));
      }
      return;
    }

    if (this.opts.mode === "direct-gemini-live") {
      if (!this.directGeminiWs || this.directGeminiWs.readyState !== WebSocket.OPEN || !this.geminiSetupDone) return;
      const parts: any[] = [{ text: enrichedPrompt }];
      if (this.latestFrame) {
        parts.push({
          inlineData: { mimeType: "image/jpeg", data: this.latestFrame.jpegBase64 },
        });
        this.lastInjectedFrameSeq = this.latestFrame.frameSeq;
      }
      this.directGeminiWs.send(
        JSON.stringify({
          clientContent: { turns: [{ role: "user", parts }], turnComplete: true },
        })
      );
      return;
    }

    if (this.opts.mode === "direct-openai-sse") {
      void this.streamDirectOpenAISse({ text: enrichedPrompt });
      return;
    }

    if (role === "feedback") {
      if (enrichedPrompt.includes("[inspect AXTree")) {
        const findPt = (re: RegExp) => {
          const line = enrichedPrompt.split("\n").find((l) => re.test(l));
          const m = line?.match(/@\((\d+),(\d+)\)/);
          return m ? { x: Number(m[1]), y: Number(m[2]) } : undefined;
        };
        this.cachedMockCoords = {
          title: findPt(/报销项目名称|Expense Item/i) ?? this.cachedMockCoords.title,
          amount: findPt(/报销金额|Amount/i) ?? this.cachedMockCoords.amount,
          submit: findPt(/提交报销单|Submit/i) ?? this.cachedMockCoords.submit,
          delete: findPt(/永久删除重复账单|Delete/i) ?? this.cachedMockCoords.delete,
        };
        const intent = this.pendingMockIntent;
        this.pendingMockIntent = null;
        if (intent === "fill") {
          this.emitMockFillChunks("自动填报 Q4 算力账单 ($2560)");
          return;
        }
        if (intent === "delete") {
          this.emitMockDeleteChunks();
          return;
        }
        this.streamMockChunks(["say : 已收到 9 步剪枝增量无障碍树快照\n", "stop\n"]);
      }
      return;
    }
    this.runDirectMockTurn(rawUserText);
  }

  private async streamDirectOpenAISse(input: { text?: string; wavBase64?: string }): Promise<void> {
    const endpoint =
      this.opts.omniEndpoint.trim() || "http://127.0.0.1:8000/v1/chat/completions";
    const model = this.opts.model.trim() || "Qwen/Qwen3-Omni-30B-A3B-Instruct";
    const frame = this.latestFrame ?? undefined;

      const sys = this.kernel.buildSystemPrompt({
        viewportWidth: frame?.width ?? 1280,
        viewportHeight: frame?.height ?? 800,
        coordSpace: this.opts.coordSpace,
        cursorPreset: this.opts.cursorPreset,
        reasoningEffort: this.opts.reasoningEffort,
        customInstructions: this.opts.customInstructions,
      });

    const messages: any[] = [{ role: "system", content: sys }];
    const visualCutoff = Math.max(0, this.sseHistory.length - 2);
    this.sseHistory.forEach((h, i) => {
      if (h.role === "assistant") {
        messages.push({ role: "assistant", content: h.text });
      } else {
        const parts: any[] = [{ type: "text", text: h.text }];
        if (h.frame && i >= visualCutoff) {
          parts.push({
            type: "image_url",
            image_url: { url: `data:image/jpeg;base64,${h.frame.jpegBase64}` },
          });
        }
        messages.push({ role: "user", content: parts });
      }
    });

    const curParts: any[] = [
      { type: "text", text: input.text ?? `${this.buildMetadataHeader()}\n(Voice audio attached)` },
    ];
    if (frame) {
      curParts.push({
        type: "image_url",
        image_url: { url: `data:image/jpeg;base64,${frame.jpegBase64}` },
      });
    }
    if (input.wavBase64) {
      curParts.push({
        type: "input_audio",
        input_audio: { data: input.wavBase64, format: "wav" },
      });
    }
    messages.push({ role: "user", content: curParts });

    const ac = new AbortController();
    this.directFetchAbort = ac;
    let reply = "";

    try {
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (this.opts.apiKey.trim()) {
        headers.Authorization = `Bearer ${this.opts.apiKey.trim()}`;
      }
      const isStrictCloudOpenAi =
        endpoint.includes("googleapis.com") || endpoint.includes("openai.com");
      const res = await fetch(endpoint, {
        method: "POST",
        headers,
        body: JSON.stringify({
          model,
          messages,
          stream: true,
          temperature: 0.1,
          max_tokens: 256,
          ...(this.opts.reasoningEffort === "none" && !isStrictCloudOpenAi
            ? { chat_template_kwargs: { enable_thinking: false } }
            : {}),
          ...(this.opts.strictGrammar && !isStrictCloudOpenAi
            ? { guided_grammar: this.kernel.buildEbnfGrammar() }
            : {}),
        }),
        signal: ac.signal,
      });

      if (!res.ok || !res.body) {
        const txt = await res.text().catch(() => res.statusText);
        this.onEvent({ type: "error", code: "sse_http_error", message: `HTTP ${res.status}: ${txt}` });
        return;
      }

      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = "";

      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        const lines = buf.split("\n");
        buf = lines.pop() ?? "";
        for (const l of lines) {
          const t = l.trim();
          if (!t.startsWith("data:")) continue;
          const data = t.slice(5).trim();
          if (data === "[DONE]") break;
          try {
            const parsed = JSON.parse(data);
            const delta = parsed.choices?.[0]?.delta?.content as string | undefined;
            if (delta) {
              reply += delta;
              this.handleDirectTokenDelta(delta, frame?.captureTs);
            }
          } catch {
            // partial
          }
        }
      }

      if (reply.trim()) {
        this.sseHistory.push({ role: "user", text: input.text ?? "(voice)", frame });
        this.sseHistory.push({ role: "assistant", text: reply });
        if (this.sseHistory.length > 16) this.sseHistory.splice(0, this.sseHistory.length - 16);
      }
      this.handleDirectTurnDone();
    } catch (err: any) {
      if (err?.name !== "AbortError") {
        this.onEvent({ type: "error", code: "sse_failed", message: String(err?.message ?? err) });
      }
    } finally {
      if (this.directFetchAbort === ac) {
        this.directFetchAbort = null;
        const nextWav = this.pendingAudioClauses.shift();
        if (nextWav) {
          this.turnStartWallMs = Date.now();
          this.reportedTurnTtft = false;
          void this.streamDirectOpenAISse({ wavBase64: nextWav });
        }
      }
    }
  }

  private runDirectMockTurn(userText: string): void {
    const lower = userText.toLowerCase();

    if (lower.includes("inspect") || lower.includes("树") || lower.includes("结构")) {
      this.pendingMockIntent = "inspect_only";
      this.streamMockChunks(["task v1 : 抓取 9 步剪枝无障碍树增量快照\n", "inspect\n"]);
      return;
    }
    if (lower.includes("clear") || lower.includes("清除")) {
      this.streamMockChunks(["clear\n", "say : 已清空屏幕毛玻璃与画笔批注\n", "stop\n"]);
      return;
    }
    if (lower.includes("闲聊") || lower.includes("天气")) {
      this.streamMockChunks(["<think>Background small talk; learned silence.</think>idle\n"]);
      return;
    }
    if (lower.includes("delete") || lower.includes("删除") || lower.includes("confirm")) {
      this.pendingMockIntent = "delete";
      this.streamMockChunks(["task v1 : 敏感删除门控预审\n", "inspect\n"]);
      return;
    }

    this.pendingMockIntent = "fill";
    this.streamMockChunks([`task v1 : ${userText.slice(0, 34)}\n`, "inspect\n"]);
  }

  private emitMockDeleteChunks(): void {
    const w = this.latestFrame?.width ?? 1280;
    const h = this.latestFrame?.height ?? 774;
    const x = this.cachedMockCoords.delete?.x ?? Math.round(w * 0.74);
    const y = this.cachedMockCoords.delete?.y ?? Math.round(h * 0.64);
    this.streamMockChunks([
      "<think>Destructive action requested; require ClickPausePill confirm ring.</think>",
      `box ${x - 105},${y - 24},${x + 105},${y + 24} #f43f5e id danger-zone\n`,
      `label ${x - 100},${y - 52} #f43f5e style callout emphasized : [[sf:exclamationmark.triangle]] 高危操作预审\n`,
      `confirm 3500 ${x},${y} : 即将永久删除账单记录（按 Tab 立即放行 / Esc 取消）\n`,
      "stop\n",
    ]);
  }

  private emitMockFillChunks(refinedTitle: string): void {
    const w = this.latestFrame?.width ?? 1280;
    const h = this.latestFrame?.height ?? 774;
    const titleInputX = this.cachedMockCoords.title?.x ?? Math.round(w * 0.28);
    const titleInputY = this.cachedMockCoords.title?.y ?? Math.round(h * 0.44);
    const amountInputX = this.cachedMockCoords.amount?.x ?? Math.round(w * 0.28);
    const amountInputY = this.cachedMockCoords.amount?.y ?? Math.round(h * 0.55);
    const submitBtnX = this.cachedMockCoords.submit?.x ?? Math.round(w * 0.14);
    const submitBtnY = this.cachedMockCoords.submit?.y ?? Math.round(h * 0.67);

    this.streamMockChunks([
      `<think>Refine v1 title, render Liquid Glass platter, stream LiveTyping, and patch VFS notes.</think>`,
      `task.title v1 : ${refinedTitle}\n`,
      `platter ${Math.round(w * 0.03)},${Math.round(h * 0.15)},${Math.round(w * 0.5)},${Math.round(h * 0.72)} tint #38bdf8 radius 18 id form-platter\n`,
      `label ${Math.round(w * 0.045)},${Math.round(h * 0.12)} #38bdf8 style headline emphasized : [[sf:waveform]] 双光标后台流式操作中\n`,
      `angle -15\n`,
      `move${titleInputX},${titleInputY}\n`,
      `click ${titleInputX},${titleInputY}\n`,
      `text Q4 MiniCPM-o `,
      `& Qwen3-Omni `,
      `GPU Cluster\n`,
      `sleep 180\n`,
      `move ${amountInputX},${amountInputY} 5200\n`,
      `click ${amountInputX},${amountInputY}\n`,
      `text 2560.00\n`,
      `bg ${submitBtnX - 70},${submitBtnY} ${submitBtnX + 70},${submitBtnY} #facc15\n`,
      `pen3 @4 ${submitBtnX - 78},${submitBtnY - 24} `,
      `${submitBtnX + 78},${submitBtnY - 24} `,
      `${submitBtnX + 78},${submitBtnY + 24} `,
      `${submitBtnX - 78},${submitBtnY + 24} `,
      `${submitBtnX - 78},${submitBtnY - 24} #10b981\n`,
      `click ${submitBtnX},${submitBtnY}\n`,
      `*** Begin Patch\n*** Add File: v1/notes.md\n+# Reimbursement v1\n+Item: Q4 MiniCPM-o & Qwen3-Omni GPU Cluster\n+Amount: $2,560.00\n*** End Patch\n`,
      `task.finish v1\n`,
      `angle 0\n`,
      `say : 已完成流式填表、荧光笔圈阅与 VFS 笔记归档\n`,
      `stop\n`,
    ]);
  }

  private streamMockChunks(chunks: string[]): void {
    const ts = this.latestFrame?.captureTs ?? Date.now();
    chunks.forEach((c, idx) => {
      const t = window.setTimeout(() => {
        this.mockTimers.delete(t);
        this.handleDirectTokenDelta(c, ts);
        if (idx === chunks.length - 1) this.handleDirectTurnDone();
      }, idx * 38);
      this.mockTimers.add(t);
    });
  }

  private handleDirectTokenDelta(delta: string, explicitCaptureTs?: number): void {
    this.lastUnconsumedAudioSince = Date.now();
    this.tokenOffset += new TextEncoder().encode(delta).byteLength;
    this.currentTurnText += delta;

    const captureTs = explicitCaptureTs ?? this.latestFrame?.captureTs ?? Date.now();
    const tabGen = this.latestFrame?.tabGeneration ?? 1;

    if (!this.reportedTurnTtft && this.turnStartWallMs > 0) {
      this.reportedTurnTtft = true;
      this.onEvent({
        type: "frame.telemetry",
        captureTs,
        ttftMs: Date.now() - this.turnStartWallMs,
        preemptSequence: this.preemptSeq,
        tokenOffset: this.tokenOffset,
        windowId: this.ledger.windowId,
        windowUsedPercent: this.ledger.usedPercent,
        providerMode: this.opts.mode,
        timing: this.timing.snapshot(),
      });
    }

    const res = this.kernel.feedTokens(delta, {
      groundingCaptureTs: captureTs,
      tabGeneration: tabGen,
    });
    if (res.updates.length > 0) this.dispatchDirectUpdates(res.updates);
  }

  private handleDirectTurnDone(): void {
    const captureTs = this.latestFrame?.captureTs ?? Date.now();
    const tabGen = this.latestFrame?.tabGeneration ?? 1;
    const tail = this.kernel.flushTokens({
      groundingCaptureTs: captureTs,
      tabGeneration: tabGen,
    });
    if (tail.updates.length > 0) this.dispatchDirectUpdates(tail.updates);

    if (this.currentTurnText.trim()) {
      this.currentTurnText = "";
      if (this.ledger.shouldAutoReset()) {
        const r = this.kernel.compactWindow();
        this.onEvent({
          type: "context.window.updated",
          windowId: r.newWindowId,
          usedPercent: this.ledger.usedPercent,
          tokenPosition: this.ledger.tokenPosition,
          resetTriggered: true,
        });
      } else {
        this.onEvent({
          type: "context.window.updated",
          windowId: this.ledger.windowId,
          usedPercent: this.ledger.usedPercent,
          tokenPosition: this.ledger.tokenPosition,
        });
      }
    }
    this.turnStartWallMs = 0;
  }

  private dispatchDirectUpdates(updates: CommandStreamUpdate[]): void {
    const out: CommandStreamUpdate[] = [];
    for (const u of updates) {
      if (u.op === "cancelled") {
        out.push(u);
        continue;
      }
      if (u.op === "ready" && u.command) {
        const cmd = u.command;
        if (
          cmd.kind === "idle" ||
          cmd.kind === "task" ||
          cmd.kind === "vfs" ||
          cmd.kind === "vfs_patch"
        ) {
          continue;
        }
        if (cmd.kind === "context") {
          if (cmd.op === "remaining") {
            this.dispatchTextToDirectBackend(
              `[context.remaining]: window=#${this.ledger.windowId}, used=${this.ledger.usedPercent}%, remainingTokens=${this.ledger.remainingTokens}`,
              "",
              "feedback"
            );
          }
          continue;
        }
        if (cmd.kind === "history") {
          const digest =
            cmd.op === "windows"
              ? this.ledger.formatWindowsDigest()
              : this.ledger.formatWindowItems(cmd.windowId);
          this.dispatchTextToDirectBackend(`[history.${cmd.op}]:\n${digest}`, "", "feedback");
          continue;
        }
        if (cmd.kind === "say") {
          this.onEvent({ type: "transcript.delta", role: "assistant", delta: `${cmd.text}\n` });
          continue;
        }
        if (cmd.kind === "stop") {
          for (const t of this.activeTasks.values()) {
            if (t.status === "active") {
              t.status = "completed";
              this.onEvent({ type: "computer.label.updated", task: t });
            }
          }
        }
      }
      out.push(u);
    }

    if (out.length > 0) {
      this.batchSeq += 1;
      this.onEvent({
        type: "computer.commands",
        batchSeq: this.batchSeq,
        preemptSequence: this.preemptSeq,
        updates: out,
      });
    }
  }

  private abortDirectTransport(): void {
    this.pendingAudioClauses = [];
    this.clauseDetector.reset();
    this.onEvent({ type: "audio.output.clear" });
    for (const t of this.mockTimers) window.clearTimeout(t);
    this.mockTimers.clear();
    if (this.directFetchAbort) {
      this.directFetchAbort.abort();
      this.directFetchAbort = null;
    }
    if (this.directVllmWs?.readyState === WebSocket.OPEN) {
      this.directVllmWs.send(JSON.stringify({ type: "response.cancel" }));
      this.directVllmWs.send(JSON.stringify({ type: "input_audio_buffer.clear" }));
    }
  }

  private syncKernelPreemptToDirect(evt: PreemptEvent): void {
    this.preemptSeq += 1;
    this.abortDirectTransport();
    const frameTs = evt.retiredFrameTs || (this.latestFrame?.captureTs ?? Date.now());
    this.batchSeq += 1;
    this.onEvent({
      type: "computer.commands",
      batchSeq: this.batchSeq,
      preemptSequence: this.preemptSeq,
      updates: [
        {
          id: `preempt_confirm_${this.preemptSeq}`,
          op: "ready",
          rawLine: "confirm.cancel",
          command: { kind: "confirm_cancel", scope: "passive" },
          inputFrameCaptureTs: frameTs,
          tabGeneration: evt.tabGeneration,
        },
      ],
    });
    this.onEvent({
      type: "frame.telemetry",
      captureTs: frameTs,
      preemptSequence: this.preemptSeq,
      tokenOffset: this.tokenOffset,
      windowId: this.ledger.windowId,
      windowUsedPercent: this.ledger.usedPercent,
      providerMode: this.opts.mode,
      timing: this.timing.snapshot(),
    });
  }

  private preemptDirect(
    reason: string,
    opts?: {
      scope?: "pointer" | "mouseButton" | "keyboard" | "navigation" | "drawing" | "passive" | "escape" | "system";
      retiredFrameTs?: number;
      tabGeneration?: number;
    }
  ): void {
    this.preemptSeq += 1;
    this.abortDirectTransport();
    const frameTs = opts?.retiredFrameTs ?? this.latestFrame?.captureTs ?? Date.now();
    const tabGen = opts?.tabGeneration ?? this.latestFrame?.tabGeneration ?? 1;
    this.inHostPreempt = true;
    let preemptEvt: PreemptEvent;
    try {
      preemptEvt = this.kernel.preempt(reason, {
        scope: opts?.scope ?? "system",
        retiredFrameTs: frameTs,
        tabGeneration: tabGen,
        confirmedCommandLines: this.recentConfirmedLines.slice(-4),
        invokeOnMotorUpdates: false,
      });
    } finally {
      this.inHostPreempt = false;
    }
    const cancelled = [...preemptEvt.cancelledUpdates];
    // Immediately dismiss any active ClickPausePill `confirm` countdown ring on the webpage!
    cancelled.push({
      id: `preempt_confirm_${this.preemptSeq}`,
      op: "ready",
      rawLine: "confirm.cancel",
      command: { kind: "confirm_cancel", scope: "passive" },
      inputFrameCaptureTs: frameTs,
      tabGeneration: tabGen,
    });
    this.batchSeq += 1;
    this.onEvent({
      type: "computer.commands",
      batchSeq: this.batchSeq,
      preemptSequence: this.preemptSeq,
      updates: cancelled,
    });
    this.onEvent({
      type: "frame.telemetry",
      captureTs: frameTs,
      preemptSequence: this.preemptSeq,
      tokenOffset: this.tokenOffset,
      windowId: this.ledger.windowId,
      windowUsedPercent: this.ledger.usedPercent,
      providerMode: this.opts.mode,
      timing: this.timing.snapshot(),
    });
  }

  private emitVfsUpdate(): void {
    this.onEvent({
      type: "vfs.updated",
      files: this.vfs.list().map((f) => ({
        path: f.path,
        revision: f.revision,
        preview: f.content.slice(0, 260),
      })),
    });
  }

  private buildMetadataHeader(includeUiGrounding = true): string {
    const header = formatPromptMetadata({
      sessionStartWallMs: this.sessionStartWallMs,
      frameCaptureTs: this.latestFrame?.captureTs ?? Date.now(),
      tabGeneration: this.latestFrame?.tabGeneration ?? 1,
      heldModifiers: this.heldModifiers,
      recentConfirmedCommands: this.recentConfirmedLines,
      activeTasks: Array.from(this.activeTasks.values()),
      openTabs: this.latestFrame?.openTabs,
      windowId: this.ledger.windowId,
      windowUsedPercent: this.ledger.usedPercent,
    });
    if (includeUiGrounding && this.latestFrame?.uiGrounding) {
      const scaled = scaleUiGroundingCoords(
        this.latestFrame.uiGrounding,
        this.opts.coordSpace,
        this.latestFrame.width,
        this.latestFrame.height
      );
      return `${header}\n[UI Grounding — exact interactive element centers @(x,y)]:\n${scaled}`;
    }
    return header;
  }

  private sendGateway(evt: ClientToGatewayEvent): void {
    if (this.gatewayWs?.readyState === WebSocket.OPEN) {
      this.gatewayWs.send(JSON.stringify(evt));
    }
  }

  stop(): void {
    if (this.opts.mode === "gateway-bridge") {
      this.sendGateway({ type: "session.stop" });
      this.gatewayWs?.close();
      this.gatewayWs = null;
      this.kernel.dispose();
      return;
    }
    this.preemptDirect("stopped");
    this.directVllmWs?.close();
    this.directVllmWs = null;
    this.directGeminiWs?.close();
    this.directGeminiWs = null;
    this.geminiSetupDone = false;
    this.kernel.dispose();
  }
}
