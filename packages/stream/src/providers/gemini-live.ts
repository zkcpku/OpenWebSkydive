import { isStreamSemanticAbort } from "../clause-audio.js";
import { EventStream } from "../event-stream.js";
import type {
  DuplexProviderPort,
  DuplexStreamEvent,
  InstructionSyncUpdate,
  OutboundModelTurn,
  StreamAudioChunk,
  StreamConnectResult,
  StreamProviderCallbacks,
  StreamProviderEnvironment,
  StreamSessionConfig,
  StreamVideoFrame,
  WindowResetSeed,
} from "../types.js";
import {
  WS_READY_STATE_OPEN,
  defaultBrowserWebSocketFactory,
  type IsomorphicWebSocket,
} from "../ws-transport.js";

function scaleGroundingInline(
  raw: string,
  coordSpace: "pixel" | "norm1000",
  vpW: number,
  vpH: number
): string {
  if (coordSpace !== "norm1000" || vpW <= 0 || vpH <= 0) return raw;
  return raw.replace(/@\((\d+),\s*(\d+)\)/g, (_m, xs, ys) => {
    const nx = Math.max(0, Math.min(1000, Math.round((Number(xs) / vpW) * 1000)));
    const ny = Math.max(0, Math.min(1000, Math.round((Number(ys) / vpH) * 1000)));
    return `@(${nx},${ny})`;
  });
}

/**
 * Isomorphic Native Full-Duplex Provider for Google Gemini Multimodal Live (`BidiGenerateContent`).
 *
 * Uses compact `deltaNotice` updates on verb-mask changes instead of spamming full 5 KB prompts.
 */
export class GeminiLiveProvider implements DuplexProviderPort {
  readonly events = new EventStream<DuplexStreamEvent, void>();

  private readonly env: StreamProviderEnvironment;
  private ws: IsomorphicWebSocket | null = null;
  private callbacks: StreamProviderCallbacks | null = null;
  private setupDone = false;
  private latestFrame: StreamVideoFrame | null = null;
  private lastVideoSentWallMs = 0;
  private activeGroundingTs = 0;
  private audioOutputEnabled = false;
  private isCoSpeech = true;
  private coordSpace: "pixel" | "norm1000" = "pixel";
  private lastSentUiGrounding = "";
  private lastInstructionDigest = "";

  constructor(env: StreamProviderEnvironment = {}) {
    this.env = env;
  }

  updateSessionInstructions(
    systemPromptOrUpdate: string | InstructionSyncUpdate
  ): void {
    if (!this.ws || this.ws.readyState !== WS_READY_STATE_OPEN || !this.setupDone) return;
    const notice =
      typeof systemPromptOrUpdate === "string"
        ? `[Runtime Policy Update]\n${systemPromptOrUpdate}`
        : systemPromptOrUpdate.deltaNotice ?? `[Runtime Policy Update]\n${systemPromptOrUpdate.fullPrompt}`;
    if (notice === this.lastInstructionDigest) return;
    this.lastInstructionDigest = notice;

    this.ws.send(
      JSON.stringify({
        clientContent: {
          turns: [{ role: "user", parts: [{ text: notice }] }],
          turnComplete: false,
        },
      })
    );
  }

  async connect(
    config: StreamSessionConfig,
    systemPrompt: string,
    callbacks: StreamProviderCallbacks
  ): Promise<StreamConnectResult> {
    this.callbacks = callbacks;
    this.audioOutputEnabled = Boolean(config.audioOutput);
    this.isCoSpeech = (config.speechStrategy ?? "co-speech") === "co-speech";
    this.coordSpace = config.coordSpace ?? "pixel";

    const rawModel = config.model?.trim() || "models/gemini-2.5-flash-native-audio-latest";
    const normalizedModel =
      rawModel.startsWith("models/") || rawModel.startsWith("projects/")
        ? rawModel
        : `models/${rawModel}`;
    const isTextOnlyLiveModel =
      normalizedModel.includes("robotics") || normalizedModel.includes("transcribe");
    const useAudioModality = !isTextOnlyLiveModel;

    const envKey =
      typeof process !== "undefined" ? process.env?.GEMINI_API_KEY : undefined;
    const apiKey = config.apiKey?.trim() || envKey || "";
    let endpoint =
      config.endpoint?.trim() ||
      "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";

    const headers: Record<string, string> = {};
    if (apiKey) {
      if (endpoint.includes("aiplatform.googleapis.com")) {
        headers.Authorization = `Bearer ${apiKey}`;
      } else if (!endpoint.includes("key=")) {
        endpoint += `${endpoint.includes("?") ? "&" : "?"}key=${encodeURIComponent(apiKey)}`;
      }
    }

    const wsFactory = this.env.webSocketFactory ?? defaultBrowserWebSocketFactory;

    return new Promise<StreamConnectResult>((resolve, reject) => {
      let settled = false;
      const timeout = setTimeout(() => {
        if (!settled) {
          settled = true;
          this.ws?.close();
          reject(
            new Error(
              `Timed out waiting for Gemini Live setupComplete at ${endpoint.split("?")[0]}`
            )
          );
        }
      }, 10_000);

      const sock = wsFactory(endpoint, {
        headers,
        onOpen: () => {
          const setupPayload: Record<string, any> = {
            setup: {
              model: normalizedModel,
              systemInstruction: {
                parts: [
                  {
                    text: useAudioModality
                      ? `${systemPrompt}\n\nIMPORTANT FOR GEMINI LIVE: Always execute browser actions by calling the \`skydive_dsl\` tool with exact newline-separated DSL commands.`
                      : systemPrompt,
                  },
                ],
              },
              generationConfig: {
                responseModalities: [useAudioModality ? "AUDIO" : "TEXT"],
                temperature: 0.1,
                mediaResolution:
                  config.visionScale === "turbo"
                    ? "MEDIA_RESOLUTION_LOW"
                    : "MEDIA_RESOLUTION_MEDIUM",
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
                              "Execute OpenWebSkydive browser control DSL commands (1 command per line).",
                            parameters: {
                              type: "OBJECT",
                              properties: {
                                dsl: { type: "STRING" },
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
          };
          sock.send(JSON.stringify(setupPayload));
        },
        onMessage: (rawText) => {
          let msg: Record<string, any>;
          try {
            msg = JSON.parse(rawText);
          } catch {
            return;
          }
          if (msg.setupComplete !== undefined) {
            this.setupDone = true;
            if (!settled) {
              settled = true;
              clearTimeout(timeout);
              const info: StreamConnectResult = {
                model: normalizedModel,
                nativeFullDuplex: true,
                videoInterleaved: true,
              };
              this.events.push({ type: "session_ready", ...info });
              resolve(info);
            }
            return;
          }
          this.handleServerMessage(msg);
        },
        onError: (err) => {
          if (!settled) {
            settled = true;
            clearTimeout(timeout);
            reject(err);
          } else {
            this.emitError("gemini_live_ws_error", err.message);
          }
        },
        onClose: () => {
          this.ws = null;
          this.setupDone = false;
        },
      });
      this.ws = sock;
    });
  }

  private handleServerMessage(msg: Record<string, any>): void {
    if (Array.isArray(msg.toolCall?.functionCalls)) {
      const responses: Array<Record<string, unknown>> = [];
      for (const fc of msg.toolCall.functionCalls) {
        if (fc?.name === "skydive_dsl" && typeof fc.args?.dsl === "string") {
          const dsl = fc.args.dsl.endsWith("\n") ? fc.args.dsl : `${fc.args.dsl}\n`;
          const ts = this.activeGroundingTs || undefined;
          this.callbacks?.onTokenDelta(dsl, ts);
          this.events.push({ type: "token_delta", delta: dsl, groundingFrameTs: ts });
        }
        if (fc?.id) {
          responses.push({
            id: fc.id,
            name: fc.name || "skydive_dsl",
            response: { result: "executed" },
          });
        }
      }
      if (responses.length > 0 && this.ws?.readyState === WS_READY_STATE_OPEN) {
        this.ws.send(JSON.stringify({ toolResponse: { functionResponses: responses } }));
      }
      this.callbacks?.onTurnCompleted();
      this.events.push({ type: "turn_completed" });
    }

    const sc = msg.serverContent;
    if (sc) {
      if (sc.interrupted) {
        if (this.isCoSpeech) {
          this.callbacks?.onAudioOutputClear?.();
          this.events.push({ type: "audio_clear", reason: "co_speech_interrupted" });
        } else {
          this.callbacks?.onServerInterjection?.("gemini_vad_interrupted");
          this.events.push({ type: "server_interjection", reason: "gemini_vad_interrupted" });
        }
      }
      if (sc.inputTranscription?.text) {
        const transcript = String(sc.inputTranscription.text);
        this.callbacks?.onUserTranscriptDelta(transcript);
        this.events.push({ type: "user_transcript", text: transcript });
        if (isStreamSemanticAbort(transcript)) {
          this.callbacks?.onServerInterjection?.("semantic_voice_abort");
          this.events.push({ type: "server_interjection", reason: "semantic_voice_abort" });
        }
      }
      if (sc.outputTranscription?.text && !Array.isArray(sc.modelTurn?.parts)) {
        const delta = String(sc.outputTranscription.text);
        const ts = this.activeGroundingTs || undefined;
        this.callbacks?.onTokenDelta(delta, ts);
        this.events.push({ type: "token_delta", delta, groundingFrameTs: ts });
      }
      const parts = sc.modelTurn?.parts;
      if (Array.isArray(parts)) {
        for (const p of parts) {
          if (typeof p.text === "string" && p.text && !sc.outputTranscription?.text) {
            const ts = this.activeGroundingTs || undefined;
            this.callbacks?.onTokenDelta(p.text, ts);
            this.events.push({ type: "token_delta", delta: p.text, groundingFrameTs: ts });
          }
          const inline = p.inlineData;
          if (
            this.audioOutputEnabled &&
            inline?.data &&
            String(inline.mimeType || "").startsWith("audio/pcm")
          ) {
            const rateMatch = String(inline.mimeType).match(/rate=(\d+)/);
            const rate = rateMatch ? Number(rateMatch[1]) : 24000;
            const b64 = String(inline.data);
            this.callbacks?.onAudioOutputDelta?.(b64, rate);
            this.events.push({ type: "audio_delta", pcm16Base64: b64, sampleRate: rate });
          }
        }
      }
      if (sc.turnComplete) {
        this.callbacks?.onTurnCompleted();
        this.events.push({ type: "turn_completed" });
      }
    }

    if (msg.error) {
      this.emitError(
        String(msg.error.code ?? "gemini_live_error"),
        String(msg.error.message ?? JSON.stringify(msg.error))
      );
    }
  }

  pushVideoFrame(frame: StreamVideoFrame): void {
    if (frame.deduped) {
      this.latestFrame = this.latestFrame
        ? { ...this.latestFrame, captureTs: frame.captureTs }
        : frame;
      if (this.activeGroundingTs > 0) {
        this.activeGroundingTs = Math.max(this.activeGroundingTs, frame.captureTs);
      }
      return;
    }
    this.latestFrame = frame;
    if (!this.ws || this.ws.readyState !== WS_READY_STATE_OPEN || !this.setupDone) return;
    const now = Date.now();
    if (now - this.lastVideoSentWallMs < 950) return;
    if (this.ws.bufferedAmount > 512 * 1024) return;

    this.lastVideoSentWallMs = now;
    this.activeGroundingTs = frame.captureTs;
    this.ws.send(
      JSON.stringify({
        realtimeInput: {
          video: {
            mimeType: "image/jpeg",
            data: frame.jpegBase64,
          },
        },
      })
    );
    if (frame.uiGrounding && frame.uiGrounding !== this.lastSentUiGrounding) {
      this.lastSentUiGrounding = frame.uiGrounding;
      const scaled = scaleGroundingInline(
        frame.uiGrounding,
        this.coordSpace,
        frame.width,
        frame.height
      );
      this.ws.send(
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

  pushAudioChunk(audio: StreamAudioChunk): void {
    if (!this.ws || this.ws.readyState !== WS_READY_STATE_OPEN || !this.setupDone) return;
    this.ws.send(
      JSON.stringify({
        realtimeInput: {
          audio: {
            mimeType: `audio/pcm;rate=${audio.sampleRate || 16000}`,
            data: audio.pcm16Base64,
          },
        },
      })
    );
    if (this.latestFrame && Date.now() - this.lastVideoSentWallMs >= 950) {
      this.pushVideoFrame(this.latestFrame);
    }
  }

  commitAudio(): void {
    if (!this.ws || this.ws.readyState !== WS_READY_STATE_OPEN || !this.setupDone) return;
    this.ws.send(
      JSON.stringify({
        realtimeInput: {
          audioStreamEnd: true,
        },
      })
    );
  }

  pushTurn(turn: OutboundModelTurn): void {
    if (!this.ws || this.ws.readyState !== WS_READY_STATE_OPEN || !this.setupDone) return;
    if (turn.frame) this.latestFrame = turn.frame;
    const composed = turn.ephemeralTail?.trim()
      ? `${turn.ephemeralTail.trim()}\n\n${turn.cleanText}`
      : turn.cleanText;
    const parts: Array<Record<string, unknown>> = [{ text: composed }];
    if (this.latestFrame) {
      this.activeGroundingTs = this.latestFrame.captureTs;
      parts.push({
        inlineData: {
          mimeType: "image/jpeg",
          data: this.latestFrame.jpegBase64,
        },
      });
    }
    this.ws.send(
      JSON.stringify({
        clientContent: {
          turns: [{ role: "user", parts }],
          turnComplete: true,
        },
      })
    );
  }

  pushTextTurn(
    text: string,
    role: "user" | "feedback" = "user",
    ephemeralTail?: string
  ): void {
    this.pushTurn({ role, cleanText: text, ephemeralTail });
  }

  resetWindow(seed: WindowResetSeed): void {
    if (!this.ws || this.ws.readyState !== WS_READY_STATE_OPEN || !this.setupDone) return;
    if (seed.warmupFrame) this.latestFrame = seed.warmupFrame;
    this.ws.send(
      JSON.stringify({
        clientContent: {
          turns: [
            {
              role: "user",
              parts: [
                {
                  text: `[Window #${seed.windowId} Compacted]: ${seed.carriedSummary}`,
                },
              ],
            },
          ],
          turnComplete: false,
        },
      })
    );
    this.callbacks?.onWindowResetAck?.(seed.windowId);
    this.events.push({ type: "window_reset_ack", windowId: seed.windowId });
  }

  interrupt(_reason: string): void {
    // Gemini Live natively cancels active output on next clientContent or speech start
  }

  private emitError(code: string, message: string): void {
    this.callbacks?.onError(code, message, { recoverable: true });
    this.events.push({ type: "error", code, message, recoverable: true });
  }

  async close(): Promise<void> {
    if (!this.ws) {
      this.events.end();
      return;
    }
    const sock = this.ws;
    this.ws = null;
    this.setupDone = false;
    if (sock.readyState === WS_READY_STATE_OPEN) {
      sock.close();
    }
    this.events.end();
  }
}
