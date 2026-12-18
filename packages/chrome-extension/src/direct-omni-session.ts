import {
  CoSpeechClauseDetector,
  HostSessionCoordinator,
  bytesToBase64,
  encodePcm16ToWavBase64,
  scaleUiGroundingCoords,
  type AVASTimingSnapshot,
  type ClientToGatewayEvent,
  type DuplexDiagnostics,
  type DuplexExtension,
  type DuplexFlagValue,
  type DuplexFramePercept,
  type DuplexUIBindings,
  type GatewayToClientEvent,
  type OmniSessionConfig,
  type ReasoningEffort,
  type SpeechCommitStrategy,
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

type FrameEvt = Extract<BgToPanelEvent, { type: "panel.screencastFrame" }>;

const SILENT_PCM_320B_B64 = bytesToBase64(new Uint8Array(320));

/**
 * Unified Client Runtime running inside the Chrome Extension Side Panel:
 * - Supports **Pure Standalone Extension Mode** (`direct-vllm-omni`, `direct-gemini-live`,
 *   `direct-openai-sse`, `direct-mock`) AND **Gateway Bridge Mode** (`gateway-bridge`),
 * - Delegates all sensory-motor routing, extension hooks, causal epochs, and telemetry
 *   to the shared isomorphic `HostSessionCoordinator` (`design.md` §2).
 */
export class BrowserOmniRuntime {
  private opts: ExtensionSessionOptions;
  private onEvent: (evt: GatewayToClientEvent) => void;
  private readonly host: HostSessionCoordinator;

  // Gateway Bridge WS
  private gatewayWs: WebSocket | null = null;
  private sentGatewayFrame = false;
  private latestBridgeFrame: FrameEvt | null = null;

  // Direct Mode transport handles
  private directVllmWs: WebSocket | null = null;
  private directGeminiWs: WebSocket | null = null;
  private geminiSetupDone = false;
  private directFetchAbort: AbortController | null = null;
  private lastUnconsumedAudioSince = 0;
  private lastInjectedFrameSeq = -1;
  private lastVideoInjectWallMs = 0;
  private lastInjectedUiGrounding = "";
  private lastGeminiGrounding = "";
  private vllmChunkPeriodMs = 1000;
  private vllmSupportsTextAppend = false;
  private vllmSupportsIdleImagePrewarm = false;
  private sseHistory: Array<{ role: "user" | "assistant"; text: string; frame?: DuplexFramePercept }> = [];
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

  constructor(opts: ExtensionSessionOptions, onEvent: (evt: GatewayToClientEvent) => void) {
    const forceNorm1000 =
      opts.omniEndpoint?.includes(":8099") || opts.mode === "direct-gemini-live";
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
      onClientEvent: (evt) => this.onEvent(evt),
      onDispatchTextTurn: ({ text, rawUserText, role }) => {
        this.sendTextToDirectTransport(text, rawUserText, role);
      },
      onAbortTransport: () => {
        this.abortDirectTransport();
      },
      onInstructionsUpdated: (systemPrompt, ebnfGrammar) => {
        this.syncDirectUpstreamPrompt(systemPrompt, ebnfGrammar);
      },
    });
  }

  getDuplexDiagnostics(): DuplexDiagnostics {
    return this.host.diagnostics();
  }

  getCommands() {
    return this.host.kernel.getCommands();
  }

  async executeCommand(rawInput: string) {
    return this.host.executeCommand(rawInput);
  }

  useExtension(ext: DuplexExtension): DuplexDiagnostics {
    this.opts.extensions = [...(this.opts.extensions ?? []), ext];
    return this.host.useExtension(ext);
  }

  reloadExtensions(userExtensions: DuplexExtension[]): DuplexDiagnostics {
    this.opts.extensions = [...userExtensions];
    return this.host.reloadExtensions(userExtensions);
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

  private syncDirectUpstreamPrompt(
    updatedPrompt = this.host.kernel.buildSystemPrompt(),
    updatedEbnf = this.host.kernel.buildEbnfGrammar()
  ): void {
    if (this.directVllmWs && this.directVllmWs.readyState === WebSocket.OPEN) {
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

  async start(viewportWidth = 1280, viewportHeight = 800): Promise<void> {
    this.host.resetSessionClock();
    this.clauseDetector.setStrategy(this.opts.speechStrategy ?? "co-speech");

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

    const systemPrompt = this.host.kernel.buildSystemPrompt({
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
      this.host.emitVfsSnapshot();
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
      this.host.emitVfsSnapshot();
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
          this.opts.omniEndpoint.includes("dashscope") ||
          this.opts.model.includes("qwen3-omni-flash") ||
          this.opts.model.includes("qwen3.5-omni")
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
              ...(this.opts.strictGrammar ? { guided_grammar: this.host.kernel.buildEbnfGrammar() } : {}),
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
            const frame = this.host.latestFrame;
            if (this.vllmSupportsIdleImagePrewarm && frame && ws.readyState === WebSocket.OPEN) {
              const projected = this.host.projectFrame(frame);
              if (projected) {
                this.lastInjectedFrameSeq = frame.frameSeq;
                this.lastVideoInjectWallMs = Date.now();
                ws.send(
                  JSON.stringify({
                    type: "input_audio_buffer.append",
                    audio: "",
                    video_frames: [projected.jpegBase64],
                    ui_grounding: projected.uiGrounding,
                  })
                );
              }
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
            this.host.emitVfsSnapshot();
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
            this.host.ingestSpeechTranscript(String(tr), t.endsWith("completed"));
          }
        } else if (t === "input_audio_buffer.speech_started") {
          if (!msg.co_speech_continuation) {
            this.host.preempt("vllm_vad_barge_in");
          }
        } else if (t === "response.done") {
          this.host.completeModelTurn();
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
            this.host.emitVfsSnapshot();
            resolve();
          }
          return;
        }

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
          this.host.completeModelTurn();
        }

        const sc = msg.serverContent;
        if (sc) {
          if (sc.interrupted) {
            if ((this.opts.speechStrategy ?? "co-speech") === "co-speech") {
              this.onEvent({ type: "audio.output.clear" });
            } else {
              this.host.preempt("gemini_vad_interrupted");
            }
          }
          if (sc.inputTranscription?.text) {
            this.host.ingestSpeechTranscript(String(sc.inputTranscription.text));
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
            this.host.completeModelTurn();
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
    this.latestBridgeFrame = frame;

    if (this.opts.mode === "gateway-bridge") {
      this.host.kernel.timing.onFrameCaptured(deduped, Math.max(0, Date.now() - frame.captureTs));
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

    const res = this.host.ingestFrame({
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
    if (!res.accepted || res.staticRefreshOnly || !res.frame) {
      return;
    }

    const projected = res.projected;
    const groundingChanged =
      Boolean(projected?.uiGrounding) &&
      projected?.uiGrounding !== this.lastInjectedUiGrounding;
    if (
      this.opts.mode === "direct-vllm-omni" &&
      this.vllmSupportsIdleImagePrewarm &&
      projected &&
      this.directVllmWs?.readyState === WebSocket.OPEN &&
      !this.host.isTurnInProgress &&
      (groundingChanged || Date.now() - this.lastVideoInjectWallMs >= 200)
    ) {
      this.lastInjectedFrameSeq = projected.frameSeq;
      this.lastVideoInjectWallMs = Date.now();
      this.lastInjectedUiGrounding = projected.uiGrounding ?? "";
      this.directVllmWs.send(
        JSON.stringify({
          type: "input_audio_buffer.append",
          audio: "",
          video_frames: [projected.jpegBase64],
          ui_grounding: projected.uiGrounding,
        })
      );
    }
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
          message: "Backend has not acknowledged active speech for 45s. Check connection or reconnect.",
        });
      }
    } else if (this.lastUnconsumedAudioSince > 0 && nowWall - this.lastUnconsumedAudioSince < 4000) {
      this.lastUnconsumedAudioSince = 0;
    }

    const latestFrame = this.host.latestFrame;

    if (this.opts.mode === "direct-vllm-omni") {
      if (!this.directVllmWs || this.directVllmWs.readyState !== WebSocket.OPEN) return;
      const now = Date.now();
      const socketClear = this.directVllmWs.bufferedAmount < 512 * 1024;
      const isQwen = (this.opts.model || "").toLowerCase().includes("qwen");
      const projectedFrame = latestFrame ? this.host.projectFrame(latestFrame) : null;
      const groundingChanged =
        Boolean(projectedFrame?.uiGrounding) &&
        projectedFrame?.uiGrounding !== this.lastGeminiGrounding;
      const attachVideo =
        socketClear &&
        projectedFrame !== null &&
        (projectedFrame.frameSeq !== this.lastInjectedFrameSeq || groundingChanged) &&
        now - this.lastVideoInjectWallMs >= Math.max(400, this.vllmChunkPeriodMs * 0.8);

      const payload: Record<string, any> = {
        type: "input_audio_buffer.append",
        audio: b64,
        input_audio_format: "pcm16",
        sample_rate_hz: sampleRate,
        duration_ms: durationMs,
        is_speech: rms > 0.022,
      };
      if (attachVideo && projectedFrame) {
        this.lastInjectedFrameSeq = projectedFrame.frameSeq;
        this.lastVideoInjectWallMs = now;
        if (projectedFrame.uiGrounding) {
          this.lastGeminiGrounding = projectedFrame.uiGrounding;
          payload.ui_grounding = projectedFrame.uiGrounding;
        }
        if (!isQwen) {
          payload.video_frames = [projectedFrame.jpegBase64];
        } else {
          this.directVllmWs.send(
            JSON.stringify({
              type: "conversation.item.create",
              ui_grounding: projectedFrame.uiGrounding || undefined,
              item: {
                type: "message",
                role: "user",
                content: [
                  {
                    type: "input_image",
                    image_url: `data:image/jpeg;base64,${projectedFrame.jpegBase64}`,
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
      const projectedFrame = latestFrame ? this.host.projectFrame(latestFrame) : null;
      if (
        projectedFrame &&
        projectedFrame.frameSeq !== this.lastInjectedFrameSeq &&
        now - this.lastVideoInjectWallMs >= 950 &&
        this.directGeminiWs.bufferedAmount < 512 * 1024
      ) {
        this.lastInjectedFrameSeq = projectedFrame.frameSeq;
        this.lastVideoInjectWallMs = now;
        this.directGeminiWs.send(
          JSON.stringify({
            realtimeInput: {
              video: { mimeType: "image/jpeg", data: projectedFrame.jpegBase64 },
            },
          })
        );
        if (projectedFrame.uiGrounding && projectedFrame.uiGrounding !== this.lastGeminiGrounding) {
          this.lastGeminiGrounding = projectedFrame.uiGrounding;
          const scaled = scaleUiGroundingCoords(
            projectedFrame.uiGrounding,
            this.opts.coordSpace,
            projectedFrame.width,
            projectedFrame.height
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
      const slice = this.clauseDetector.pushFrame(rawBytes, durationMs, rms);
      if (slice) {
        const wavB64 = encodePcm16ToWavBase64(slice.pcmFrames, this.audioSampleRate);
        this.enqueueOrDispatchDirectAudioClause(wavB64);
      }
      return;
    }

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
    this.host.beginAudioCommit();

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
      const wavB64 = encodePcm16ToWavBase64(slice.pcmFrames, this.audioSampleRate);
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
    this.host.submitSteeringText(text);
  }

  followUpText(text: string) {
    return this.host.followUpText(text);
  }

  coSpeakText(text: string): { accepted: boolean; epoch: number } {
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
    status?: import("@openskydive/protocol").InspectProbeStatus,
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

  private sendTextToDirectTransport(
    enrichedPrompt: string,
    rawUserText: string,
    role: "user" | "feedback"
  ): void {
    const latestFrame = this.host.latestFrame;
    const projectedFrame = latestFrame ? this.host.projectFrame(latestFrame) : null;

    if (this.opts.mode === "direct-vllm-omni") {
      if (!this.directVllmWs || this.directVllmWs.readyState !== WebSocket.OPEN) return;
      if (this.vllmSupportsTextAppend && role === "user") {
        if (projectedFrame && projectedFrame.frameSeq !== this.lastInjectedFrameSeq) {
          this.directVllmWs.send(
            JSON.stringify({
              type: "input_audio_buffer.append",
              audio: SILENT_PCM_320B_B64,
              sample_rate_hz: 16000,
              format: "pcm16",
              video_frames: [projectedFrame.jpegBase64],
              ui_grounding: projectedFrame.uiGrounding,
            })
          );
          this.lastInjectedFrameSeq = projectedFrame.frameSeq;
        }
        this.directVllmWs.send(
          JSON.stringify({
            type: "input.text.append",
            text: rawUserText || enrichedPrompt,
            ui_grounding: projectedFrame?.uiGrounding,
          })
        );
      } else {
        const content: any[] = [{ type: "input_text", text: enrichedPrompt }];
        if (projectedFrame) {
          content.push({
            type: "input_image",
            image_url: `data:image/jpeg;base64,${projectedFrame.jpegBase64}`,
          });
          this.lastInjectedFrameSeq = projectedFrame.frameSeq;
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
      if (projectedFrame) {
        parts.push({
          inlineData: { mimeType: "image/jpeg", data: projectedFrame.jpegBase64 },
        });
        this.lastInjectedFrameSeq = projectedFrame.frameSeq;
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
    const frame = this.host.latestFrame ?? undefined;

    const sys = this.host.kernel.buildSystemPrompt({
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
      { type: "text", text: input.text ?? `${this.host.buildMetadataHeader()}\n(Voice audio attached)` },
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
            ? { guided_grammar: this.host.kernel.buildEbnfGrammar() }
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
      this.host.completeModelTurn();
    } catch (err: any) {
      if (err?.name !== "AbortError") {
        this.onEvent({ type: "error", code: "sse_failed", message: String(err?.message ?? err) });
      }
    } finally {
      if (this.directFetchAbort === ac) {
        this.directFetchAbort = null;
        const nextWav = this.pendingAudioClauses.shift();
        if (nextWav) {
          this.host.markTurnStarted();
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
    const frame = this.host.latestFrame;
    const w = frame?.width ?? 1280;
    const h = frame?.height ?? 774;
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
    const frame = this.host.latestFrame;
    const w = frame?.width ?? 1280;
    const h = frame?.height ?? 774;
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
    const ts = this.host.latestFrame?.captureTs ?? Date.now();
    chunks.forEach((c, idx) => {
      const t = window.setTimeout(() => {
        this.mockTimers.delete(t);
        this.handleDirectTokenDelta(c, ts);
        if (idx === chunks.length - 1) this.host.completeModelTurn();
      }, idx * 38);
      this.mockTimers.add(t);
    });
  }

  private handleDirectTokenDelta(delta: string, explicitCaptureTs?: number): void {
    this.lastUnconsumedAudioSince = Date.now();
    this.host.feedModelTokens(delta, explicitCaptureTs);
  }

  private abortDirectTransport(): void {
    this.pendingAudioClauses = [];
    this.clauseDetector.reset();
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
      this.host.dispose();
      return;
    }
    this.host.preempt("stopped");
    this.directVllmWs?.close();
    this.directVllmWs = null;
    this.directGeminiWs?.close();
    this.directGeminiWs = null;
    this.geminiSetupDone = false;
    this.host.dispose();
  }
}
