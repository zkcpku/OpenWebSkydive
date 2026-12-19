import {
  createSilentPcm16Base64,
  isStreamSemanticAbort,
} from "../clause-audio.js";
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
 * Isomorphic Cloud Realtime Omni Provider for Alibaba Cloud DashScope (`Qwen-Omni-Realtime`).
 * Zero Node.js `Buffer` dependency — runs identically in browser and Node hosts.
 */
export class DashScopeOmniProvider implements DuplexProviderPort {
  readonly events = new EventStream<DuplexStreamEvent, void>();

  private readonly env: StreamProviderEnvironment;
  private ws: IsomorphicWebSocket | null = null;
  private callbacks: StreamProviderCallbacks | null = null;
  private hasSentFirstAudio = false;
  private lastImageSentWallMs = 0;
  private latestFrame: StreamVideoFrame | null = null;
  private activeGroundingTs = 0;
  private coordSpace: "pixel" | "norm1000" = "pixel";
  private lastSentUiGrounding = "";

  constructor(env: StreamProviderEnvironment = {}) {
    this.env = env;
  }

  updateSessionInstructions(
    systemPromptOrUpdate: string | InstructionSyncUpdate
  ): void {
    const fullPrompt =
      typeof systemPromptOrUpdate === "string"
        ? systemPromptOrUpdate
        : systemPromptOrUpdate.fullPrompt;
    if (this.ws && this.ws.readyState === WS_READY_STATE_OPEN) {
      this.ws.send(
        JSON.stringify({
          event_id: `evt_${Date.now()}`,
          type: "session.update",
          session: { instructions: fullPrompt },
        })
      );
    }
  }

  async connect(
    config: StreamSessionConfig,
    systemPrompt: string,
    callbacks: StreamProviderCallbacks
  ): Promise<StreamConnectResult> {
    this.callbacks = callbacks;
    this.coordSpace = config.coordSpace ?? "pixel";
    const model = config.model?.trim() || "qwen3-omni-flash-realtime";
    const envKey =
      typeof process !== "undefined" ? process.env?.DASHSCOPE_API_KEY : undefined;
    const apiKey = config.apiKey?.trim() || envKey || "";
    if (!apiKey) {
      throw new Error(
        "DashScope Omni requires an API key (config.apiKey or DASHSCOPE_API_KEY)"
      );
    }

    const baseEndpoint =
      config.endpoint?.trim() ||
      `wss://dashscope.aliyuncs.com/api-ws/v1/realtime?model=${encodeURIComponent(model)}`;

    const wsFactory = this.env.webSocketFactory ?? defaultBrowserWebSocketFactory;

    return new Promise<StreamConnectResult>((resolve, reject) => {
      let settled = false;
      const sock = wsFactory(baseEndpoint, {
        headers: { Authorization: `Bearer ${apiKey}` },
        onOpen: () => {
          sock.send(
            JSON.stringify({
              event_id: `evt_${Date.now()}`,
              type: "session.update",
              session: {
                modalities: config.audioOutput ? ["text", "audio"] : ["text"],
                instructions: systemPrompt,
                input_audio_format: "pcm",
                output_audio_format: "pcm",
                input_audio_transcription: { model: "qwen3-asr-flash-realtime" },
                ...(config.visionScale === "turbo"
                  ? { video: { aggregation: "normal" } }
                  : {}),
                turn_detection: {
                  type: "semantic_vad",
                  threshold: 0.5,
                  silence_duration_ms: 300,
                },
              },
            })
          );
        },
        onMessage: (rawText) => {
          let evt: Record<string, any>;
          try {
            evt = JSON.parse(rawText);
          } catch {
            return;
          }
          const t = evt.type as string;
          if ((t === "session.created" || t === "session.updated") && !settled) {
            settled = true;
            const info: StreamConnectResult = {
              model,
              nativeFullDuplex: true,
              videoInterleaved: true,
            };
            this.events.push({ type: "session_ready", ...info });
            resolve(info);
            return;
          }

          if (t === "input_audio_buffer.speech_started") {
            const isCoSpeech = (config.speechStrategy ?? "co-speech") === "co-speech";
            if (isCoSpeech || evt.co_speech_continuation) {
              this.callbacks?.onAudioOutputClear?.();
              this.events.push({ type: "audio_clear", reason: "co_speech" });
            } else {
              this.callbacks?.onServerInterjection?.("dashscope_speech_started");
              this.events.push({
                type: "server_interjection",
                reason: "dashscope_speech_started",
              });
            }
          } else if (t === "response.audio.delta" || t === "response.output_audio.delta") {
            if (evt.delta) {
              const rate = Number(evt.sample_rate_hz) || 24000;
              this.callbacks?.onAudioOutputDelta?.(evt.delta, rate);
              this.events.push({
                type: "audio_delta",
                pcm16Base64: evt.delta,
                sampleRate: rate,
              });
            }
          } else if (t === "response.text.delta" || t === "response.audio_transcript.delta") {
            if (evt.delta) {
              const ts = this.activeGroundingTs || undefined;
              this.callbacks?.onTokenDelta(evt.delta, ts);
              this.events.push({ type: "token_delta", delta: evt.delta, groundingFrameTs: ts });
            }
          } else if (t === "conversation.item.input_audio_transcription.completed") {
            const transcript = String(evt.transcript ?? "");
            if (transcript) {
              this.callbacks?.onUserTranscriptDelta(transcript, true);
              this.events.push({ type: "user_transcript", text: transcript, final: true });
              if (isStreamSemanticAbort(transcript)) {
                this.interrupt("semantic_voice_abort");
                this.callbacks?.onServerInterjection?.("semantic_voice_abort");
                this.events.push({
                  type: "server_interjection",
                  reason: "semantic_voice_abort",
                });
              }
            }
          } else if (t === "response.done") {
            this.callbacks?.onTurnCompleted();
            this.events.push({ type: "turn_completed" });
          } else if (t === "error") {
            this.emitError(
              String(evt.error?.code ?? "dashscope_error"),
              String(evt.error?.message ?? JSON.stringify(evt.error))
            );
          }
        },
        onError: (err) => {
          if (!settled) {
            settled = true;
            reject(err);
          } else {
            this.emitError("dashscope_ws_error", err.message);
          }
        },
        onClose: () => {
          this.ws = null;
        },
      });
      this.ws = sock;
    });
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
    if (!this.ws || this.ws.readyState !== WS_READY_STATE_OPEN) return;
    if (!this.hasSentFirstAudio || frame.jpegBase64.length > 256_000) return;
    const now = Date.now();
    if (now - this.lastImageSentWallMs < 950) return;

    this.lastImageSentWallMs = now;
    this.activeGroundingTs = frame.captureTs;
    this.ws.send(
      JSON.stringify({
        event_id: `img_${frame.frameSeq}`,
        type: "input_image_buffer.append",
        image: frame.jpegBase64,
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
          event_id: `grd_${frame.frameSeq}`,
          type: "conversation.item.create",
          item: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: `[Live UI Grounding @(x,y)]:\n${scaled}` }],
          },
        })
      );
    }
  }

  pushAudioChunk(audio: StreamAudioChunk): void {
    if (!this.ws || this.ws.readyState !== WS_READY_STATE_OPEN) return;
    this.hasSentFirstAudio = true;
    this.ws.send(
      JSON.stringify({
        event_id: `aud_${audio.seq}`,
        type: "input_audio_buffer.append",
        audio: audio.pcm16Base64,
      })
    );
    if (this.latestFrame && Date.now() - this.lastImageSentWallMs >= 950) {
      this.pushVideoFrame(this.latestFrame);
    }
  }

  commitAudio(): void {
    // DashScope `semantic_vad` commits audio automatically
  }

  pushTurn(turn: OutboundModelTurn): void {
    if (!this.ws || this.ws.readyState !== WS_READY_STATE_OPEN) return;
    if (turn.frame) this.latestFrame = turn.frame;
    if (!this.hasSentFirstAudio) {
      this.ws.send(
        JSON.stringify({
          type: "input_audio_buffer.append",
          audio: createSilentPcm16Base64(320),
        })
      );
      this.hasSentFirstAudio = true;
    }
    if (this.latestFrame) {
      this.activeGroundingTs = this.latestFrame.captureTs;
      this.ws.send(
        JSON.stringify({
          type: "input_image_buffer.append",
          image: this.latestFrame.jpegBase64,
        })
      );
    }
    const composed = turn.ephemeralTail?.trim()
      ? `${turn.ephemeralTail.trim()}\n\n${turn.cleanText}`
      : turn.cleanText;
    this.ws.send(
      JSON.stringify({
        type: "conversation.item.create",
        item: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: composed }],
        },
      })
    );
    this.ws.send(JSON.stringify({ type: "response.create" }));
  }

  pushTextTurn(
    text: string,
    role: "user" | "feedback" = "user",
    ephemeralTail?: string
  ): void {
    this.pushTurn({ role, cleanText: text, ephemeralTail });
  }

  resetWindow(seed: WindowResetSeed): void {
    if (!this.ws || this.ws.readyState !== WS_READY_STATE_OPEN) return;
    if (seed.warmupFrame) this.latestFrame = seed.warmupFrame;
    this.ws.send(
      JSON.stringify({
        type: "conversation.item.create",
        item: {
          type: "message",
          role: "user",
          content: [
            {
              type: "input_text",
              text: `[Window #${seed.windowId} Compacted]: ${seed.carriedSummary}`,
            },
          ],
        },
      })
    );
    this.callbacks?.onWindowResetAck?.(seed.windowId);
    this.events.push({ type: "window_reset_ack", windowId: seed.windowId });
  }

  interrupt(_reason: string): void {
    if (!this.ws || this.ws.readyState !== WS_READY_STATE_OPEN) return;
    this.ws.send(JSON.stringify({ type: "response.cancel" }));
    this.ws.send(JSON.stringify({ type: "input_audio_buffer.clear" }));
  }

  private emitError(code: string, message: string): void {
    this.callbacks?.onError(code, message, { recoverable: true });
    this.events.push({ type: "error", code, message, recoverable: true });
  }

  async close(): Promise<void> {
    this.ws?.close();
    this.ws = null;
    this.events.end();
  }
}
