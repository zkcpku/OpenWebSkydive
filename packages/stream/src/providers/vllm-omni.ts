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

/**
 * Isomorphic Native Full-Duplex Provider for `vllm-omni` (`WS /v1/realtime?duplex=1`)
 * serving `openbmb/MiniCPM-o-4_5` (`Omni-Flow`) and `Qwen/Qwen3-Omni-30B-A3B`.
 *
 * Runs identically in Node.js Gateways and Chrome MV3 SidePanels — eliminating
 * dual-copied WebSocket logic and ensuring consistent 4-message barge-in cancellation.
 */
export class VllmOmniProvider implements DuplexProviderPort {
  readonly events = new EventStream<DuplexStreamEvent, void>();

  private readonly env: StreamProviderEnvironment;
  private ws: IsomorphicWebSocket | null = null;
  private callbacks: StreamProviderCallbacks | null = null;
  private latestFrame: StreamVideoFrame | null = null;
  private lastInjectedFrameSeq = -1;
  private lastVideoInjectWallMs = 0;
  private chunkPeriodMs = 1000;
  private supportsTextAppend = false;
  private supportsIdleImagePrewarm = false;
  private supportsAppendVideoFrames = true;
  private supportsBargeIn = true;
  private activeGroundingTs = 0;
  private strictGrammar = false;

  constructor(env: StreamProviderEnvironment = {}) {
    this.env = env;
  }

  updateSessionInstructions(
    systemPromptOrUpdate: string | InstructionSyncUpdate,
    ebnfGrammar?: string
  ): void {
    const fullPrompt =
      typeof systemPromptOrUpdate === "string"
        ? systemPromptOrUpdate
        : systemPromptOrUpdate.fullPrompt;
    const grammar =
      typeof systemPromptOrUpdate === "string"
        ? ebnfGrammar
        : (systemPromptOrUpdate.ebnfGrammar ?? ebnfGrammar);

    if (this.ws && this.ws.readyState === WS_READY_STATE_OPEN) {
      this.ws.send(
        JSON.stringify({
          type: "session.update",
          session: {
            instructions: fullPrompt,
            ...(this.strictGrammar && grammar ? { guided_grammar: grammar } : {}),
          },
        })
      );
    }
  }

  async connect(
    config: StreamSessionConfig,
    systemPrompt: string,
    callbacks: StreamProviderCallbacks,
    ebnfGrammar?: string
  ): Promise<StreamConnectResult> {
    this.callbacks = callbacks;
    this.strictGrammar = Boolean(config.strictGrammar);
    const rawEndpoint =
      config.endpoint?.trim() || "ws://127.0.0.1:8099/v1/realtime?duplex=1";
    const model = config.model?.trim() || "openbmb/MiniCPM-o-4_5";

    const headers: Record<string, string> = {};
    if (config.apiKey?.trim()) {
      headers.Authorization = `Bearer ${config.apiKey.trim()}`;
    }
    const wsFactory = this.env.webSocketFactory ?? defaultBrowserWebSocketFactory;

    return new Promise<StreamConnectResult>((resolve, reject) => {
      let settled = false;
      const timeout = setTimeout(() => {
        if (!settled) {
          settled = true;
          this.ws?.close();
          reject(new Error(`Timed out connecting to vLLM-Omni at ${rawEndpoint}`));
        }
      }, 10_000);

      const sock = wsFactory(rawEndpoint, {
        headers,
        onOpen: () => {
          const modalities = config.audioOutput ? ["text", "audio"] : ["text"];
          const isQwen = model.toLowerCase().includes("qwen");
          this.supportsAppendVideoFrames = !isQwen;
          sock.send(
            JSON.stringify({
              type: "session.update",
              session: {
                model,
                instructions: systemPrompt,
                modalities,
                output_modalities: modalities,
                input_audio_format: "pcm16",
                output_audio_format: "pcm16",
                speech_strategy: config.speechStrategy ?? "co-speech",
                ...(config.strictGrammar && ebnfGrammar
                  ? { guided_grammar: ebnfGrammar }
                  : {}),
                ...(isQwen
                  ? {
                      omni: {
                        input_image_evs: true,
                        input_image_max_items: 2,
                        input_image_sample: 1,
                      },
                    }
                  : {
                      extra_body: {
                        silence_continuation: false,
                        auto_response: true,
                      },
                    }),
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
          const type = evt.type as string | undefined;
          if (type === "session.created" || type === "session.updated") {
            const caps = evt.session?.capabilities;
            if (caps) {
              if (typeof caps.chunk_period_ms === "number") {
                this.chunkPeriodMs = caps.chunk_period_ms;
              }
              this.supportsBargeIn = caps.supports_barge_in !== false;
              const optModalities = caps.optional_input_modalities as string[] | undefined;
              this.supportsTextAppend = Array.isArray(optModalities)
                ? optModalities.includes("text")
                : model.toLowerCase().includes("minicpm");
              this.supportsIdleImagePrewarm =
                Array.isArray(optModalities) && optModalities.includes("image");
            }
            if (!settled) {
              settled = true;
              clearTimeout(timeout);
              const res: StreamConnectResult = {
                model: evt.session?.model || model,
                nativeFullDuplex: Boolean(caps),
                videoInterleaved: true,
                chunkPeriodMs: this.chunkPeriodMs,
              };
              this.events.push({ type: "session_ready", ...res });
              resolve(res);
            }
            return;
          }
          this.handleServerEvent(evt);
        },
        onError: (err) => {
          if (!settled) {
            settled = true;
            clearTimeout(timeout);
            reject(err);
          } else {
            this.emitError("vllm_omni_ws_error", err.message, true);
          }
        },
        onClose: () => {
          this.ws = null;
        },
      });
      this.ws = sock;
    });
  }

  private handleServerEvent(evt: Record<string, any>): void {
    const type = evt.type as string;
    switch (type) {
      case "response.output_text.delta":
      case "response.text.delta":
      case "response.output_audio_transcript.delta":
      case "response.audio_transcript.delta": {
        const delta = evt.delta as string | undefined;
        if (delta) {
          const ts = this.activeGroundingTs || undefined;
          this.callbacks?.onTokenDelta(delta, ts);
          this.events.push({ type: "token_delta", delta, groundingFrameTs: ts });
        }
        break;
      }
      case "response.audio.delta":
      case "response.output_audio.delta": {
        const audioB64 = (evt.delta ?? evt.audio) as string | undefined;
        if (audioB64) {
          const rate = Number(evt.sample_rate_hz) || 24000;
          this.callbacks?.onAudioOutputDelta?.(audioB64, rate);
          this.events.push({ type: "audio_delta", pcm16Base64: audioB64, sampleRate: rate });
        }
        break;
      }
      case "conversation.item.input_audio_transcription.delta":
      case "conversation.item.input_audio_transcription.completed": {
        const txt = (evt.transcript ?? evt.delta ?? evt.text) as string | undefined;
        const isFinal = type.endsWith(".completed");
        if (txt) {
          this.callbacks?.onUserTranscriptDelta(txt, isFinal);
          this.events.push({ type: "user_transcript", text: txt, final: isFinal });
          if (isStreamSemanticAbort(txt)) {
            this.callbacks?.onServerInterjection?.("semantic_abort_barge_in");
            this.events.push({
              type: "server_interjection",
              reason: "semantic_abort_barge_in",
            });
          }
        }
        break;
      }
      case "response.listen": {
        break;
      }
      case "input_audio_buffer.speech_started": {
        if (!evt.co_speech_continuation) {
          this.callbacks?.onServerInterjection?.("server_vad_barge_in");
          this.events.push({ type: "server_interjection", reason: "server_vad_barge_in" });
        }
        break;
      }
      case "response.done": {
        this.callbacks?.onTurnCompleted();
        this.events.push({ type: "turn_completed" });
        break;
      }
      case "error": {
        const msg =
          evt.error?.message ?? evt.message ?? evt.error ?? "Unknown vLLM-Omni error";
        const code = String(evt.code ?? evt.error?.code ?? "vllm_omni_error");
        this.emitError(code, String(msg), true, /model_busy|rate_limit/i.test(code));
        break;
      }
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
    if (
      this.supportsIdleImagePrewarm &&
      this.ws?.readyState === WS_READY_STATE_OPEN &&
      this.lastInjectedFrameSeq === -1
    ) {
      this.lastInjectedFrameSeq = frame.frameSeq;
      this.lastVideoInjectWallMs = Date.now();
      this.activeGroundingTs = frame.captureTs;
      this.ws.send(
        JSON.stringify({
          type: "input_audio_buffer.append",
          audio: "",
          video_frames: [frame.jpegBase64],
          ui_grounding: frame.uiGrounding,
        })
      );
    }
  }

  pushAudioChunk(audio: StreamAudioChunk): void {
    if (!this.ws || this.ws.readyState !== WS_READY_STATE_OPEN) return;

    const now = Date.now();
    const socketClear = this.ws.bufferedAmount < 512 * 1024;
    const attachVideo =
      socketClear &&
      this.latestFrame !== null &&
      this.latestFrame.frameSeq !== this.lastInjectedFrameSeq &&
      now - this.lastVideoInjectWallMs >= Math.max(400, this.chunkPeriodMs * 0.8);

    const payload: Record<string, any> = {
      type: "input_audio_buffer.append",
      audio: audio.pcm16Base64,
      input_audio_format: "pcm16",
      sample_rate_hz: audio.sampleRate,
      duration_ms: audio.durationMs,
      is_speech: audio.rms > 0.018,
    };

    if (attachVideo && this.latestFrame) {
      this.lastInjectedFrameSeq = this.latestFrame.frameSeq;
      this.lastVideoInjectWallMs = now;
      this.activeGroundingTs = this.latestFrame.captureTs;
      const pulledTail = this.env.pullEphemeralTail?.(this.latestFrame);
      if (this.latestFrame.url) {
        payload.url = this.latestFrame.url;
      }
      if (pulledTail || this.latestFrame.uiGrounding) {
        payload.ui_grounding = pulledTail ?? this.latestFrame.uiGrounding;
      }
      if (this.supportsAppendVideoFrames) {
        payload.video_frames = [this.latestFrame.jpegBase64];
      } else {
        this.ws.send(
          JSON.stringify({
            type: "conversation.item.create",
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

    this.ws.send(JSON.stringify(payload));
  }

  commitAudio(): void {
    if (!this.ws || this.ws.readyState !== WS_READY_STATE_OPEN) return;
    if (this.latestFrame) {
      this.activeGroundingTs = this.latestFrame.captureTs;
    }
    const pulledTail = this.env.pullEphemeralTail?.(this.latestFrame);
    this.ws.send(
      JSON.stringify({
        type: "input_audio_buffer.commit",
        response_create: true,
        ...(pulledTail ? { metadata_header: pulledTail } : {}),
      })
    );
  }

  pushTurn(turn: OutboundModelTurn): void {
    if (!this.ws || this.ws.readyState !== WS_READY_STATE_OPEN) return;
    if (turn.frame) {
      this.latestFrame = turn.frame;
    }
    const frameContext = this.latestFrame
      ? `\n[Frame ts=${this.latestFrame.captureTs} viewport=${this.latestFrame.width}x${this.latestFrame.height} url=${this.latestFrame.url ?? ""}]`
      : "";
    if (this.latestFrame) {
      this.activeGroundingTs = this.latestFrame.captureTs;
    }

    const composedText = turn.ephemeralTail?.trim()
      ? `${turn.ephemeralTail.trim()}\n\n${turn.cleanText}`
      : turn.cleanText;

    if (this.supportsTextAppend && turn.role === "user") {
      if (this.latestFrame && this.latestFrame.frameSeq !== this.lastInjectedFrameSeq) {
        const silentPcm = createSilentPcm16Base64(320);
        this.ws.send(
          JSON.stringify({
            type: "input_audio_buffer.append",
            audio: silentPcm,
            sample_rate_hz: 16000,
            format: "pcm16",
            video_frames: [this.latestFrame.jpegBase64],
            ui_grounding: this.latestFrame.uiGrounding,
          })
        );
        this.lastInjectedFrameSeq = this.latestFrame.frameSeq;
      }
      const conciseText = this.supportsIdleImagePrewarm
        ? turn.cleanText.trim()
        : `${composedText}${frameContext}`;
      this.ws.send(
        JSON.stringify({
          type: "input.text.append",
          text: conciseText,
          ui_grounding: this.latestFrame?.uiGrounding,
        })
      );
      return;
    }

    const content: Array<Record<string, unknown>> = [
      { type: "input_text", text: `${composedText}${frameContext}` },
    ];
    if (this.latestFrame) {
      content.push({
        type: "input_image",
        image_url: `data:image/jpeg;base64,${this.latestFrame.jpegBase64}`,
      });
      this.lastInjectedFrameSeq = this.latestFrame.frameSeq;
    }
    this.ws.send(
      JSON.stringify({
        type: "conversation.item.create",
        item: {
          type: "message",
          role: "user",
          content,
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
    if (seed.warmupFrame) {
      this.latestFrame = seed.warmupFrame;
      this.lastInjectedFrameSeq = -1;
    }
    this.ws.send(
      JSON.stringify({
        type: "session.window_reset",
        window_id: seed.windowId,
        carried_summary: seed.carriedSummary,
        state_digest: seed.stateDigest,
      })
    );
    this.callbacks?.onWindowResetAck?.(seed.windowId);
    this.events.push({ type: "window_reset_ack", windowId: seed.windowId });
  }

  interrupt(_reason: string): void {
    if (!this.ws || this.ws.readyState !== WS_READY_STATE_OPEN) return;
    if (this.supportsBargeIn) {
      this.ws.send(JSON.stringify({ type: "barge_in" }));
      this.ws.send(JSON.stringify({ type: "response.cancel" }));
      this.ws.send(JSON.stringify({ type: "output_audio_buffer.clear" }));
      this.ws.send(JSON.stringify({ type: "input_audio_buffer.clear" }));
    }
  }

  private emitError(
    code: string,
    message: string,
    recoverable?: boolean,
    suggestFallbackSpeed?: boolean
  ): void {
    this.callbacks?.onError(code, message, { recoverable, suggestFallbackSpeed });
    this.events.push({
      type: "error",
      code,
      message,
      recoverable,
      suggestFallbackSpeed,
    });
  }

  async close(): Promise<void> {
    if (!this.ws) {
      this.events.end();
      return;
    }
    const sock = this.ws;
    this.ws = null;
    if (sock.readyState === WS_READY_STATE_OPEN) {
      sock.send(JSON.stringify({ type: "session.close" }));
    }
    sock.close();
    this.events.end();
  }
}
