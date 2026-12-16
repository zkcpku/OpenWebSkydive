import WebSocket from "ws";
import { isSemanticAbortUtterance, type OmniSessionConfig } from "@openskydive/protocol";
import type {
  AdapterCallbacks,
  AdapterConnectResult,
  AudioChunkPacket,
  OmniRealtimeAdapter,
  VideoFramePacket,
} from "./types.js";

/**
 * Native Full-Duplex Adapter for open-source `vllm-omni` (`WS /v1/realtime?duplex=1`)
 * serving `openbmb/MiniCPM-o-4_5` (`Omni-Flow` time-aligned audio+video+text)
 * and `Qwen/Qwen3-Omni-30B-A3B` (`qwen3_omni_duplex.yaml`).
 *
 * Reference wire contract: vllm-project/vllm-omni `realtime_duplex_api.md`
 * - Start server:
 *   `vllm-omni serve openbmb/MiniCPM-o-4_5 --omni --deploy-config vllm_omni/deploy/minicpmo_4_5.yaml --port 8099`
 */
export class VllmOmniDuplexAdapter implements OmniRealtimeAdapter {
  private ws: WebSocket | null = null;
  private callbacks: AdapterCallbacks | null = null;
  private latestFrame: VideoFramePacket | null = null;
  private lastInjectedFrameSeq = -1;
  private lastVideoInjectWallMs = 0;
  private chunkPeriodMs = 1000;
  private supportsTextAppend = false;
  private supportsIdleImagePrewarm = false;
  private supportsAppendVideoFrames = true;
  private supportsBargeIn = true;
  private activeGroundingTs = 0;
  private strictGrammar = false;

  updateSessionInstructions(systemPrompt: string, ebnfGrammar?: string): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(
        JSON.stringify({
          type: "session.update",
          session: {
            instructions: systemPrompt,
            ...(this.strictGrammar && ebnfGrammar ? { guided_grammar: ebnfGrammar } : {}),
          },
        })
      );
    }
  }

  async connect(
    config: OmniSessionConfig,
    systemPrompt: string,
    callbacks: AdapterCallbacks,
    ebnfGrammar?: string
  ): Promise<AdapterConnectResult> {
    this.callbacks = callbacks;
    this.strictGrammar = Boolean(config.strictGrammar);
    const rawEndpoint =
      config.endpoint?.trim() || "ws://127.0.0.1:8099/v1/realtime?duplex=1";
    const model = config.model?.trim() || "openbmb/MiniCPM-o-4_5";

    const headers: Record<string, string> = {};
    if (config.apiKey?.trim()) {
      headers.Authorization = `Bearer ${config.apiKey.trim()}`;
    }

    return new Promise<AdapterConnectResult>((resolve, reject) => {
      const ws = new WebSocket(rawEndpoint, { headers });
      this.ws = ws;
      let settled = false;

      const timeout = setTimeout(() => {
        if (!settled) {
          settled = true;
          ws.close();
          reject(new Error(`Timed out connecting to vLLM-Omni at ${rawEndpoint}`));
        }
      }, 10_000);

      ws.on("open", () => {
        const modalities = config.audioOutput ? ["text", "audio"] : ["text"];
        const isQwen = model.toLowerCase().includes("qwen");
        this.supportsAppendVideoFrames = !isQwen;
        ws.send(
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
      });

      ws.on("message", (raw) => {
        let evt: Record<string, any>;
        try {
          evt = JSON.parse(raw.toString());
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
            resolve({
              model: evt.session?.model || model,
              nativeFullDuplex: Boolean(caps),
              videoInterleaved: true,
            });
          }
          return;
        }

        this.handleServerEvent(evt);
      });

      ws.on("error", (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timeout);
          reject(err);
        } else {
          this.callbacks?.onError("vllm_omni_ws_error", err.message);
        }
      });

      ws.on("close", () => {
        this.ws = null;
      });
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
          this.callbacks?.onTokenDelta(delta, this.activeGroundingTs || undefined);
        }
        break;
      }
      case "response.audio.delta":
      case "response.output_audio.delta": {
        const audioB64 = (evt.delta ?? evt.audio) as string | undefined;
        if (audioB64) {
          this.callbacks?.onAudioOutputDelta?.(audioB64, Number(evt.sample_rate_hz) || 24000);
        }
        break;
      }
      case "conversation.item.input_audio_transcription.delta":
      case "conversation.item.input_audio_transcription.completed": {
        const txt = (evt.transcript ?? evt.delta ?? evt.text) as string | undefined;
        if (txt) {
          this.callbacks?.onUserTranscriptDelta(txt);
          if (isSemanticAbortUtterance(txt)) {
            this.callbacks?.onServerInterjection?.("semantic_abort_barge_in");
          }
        }
        break;
      }
      case "response.listen": {
        // Model natively chose to stay silent on this unit (Learned Silence!)
        break;
      }
      case "input_audio_buffer.speech_started": {
        // In Co-Speech mode, if the user continues speaking their next clause (`co_speech_continuation`),
        // do NOT abort silent UI execution of the prior clause!
        if (!evt.co_speech_continuation) {
          this.callbacks?.onServerInterjection?.("server_vad_barge_in");
        }
        break;
      }
      case "response.done": {
        this.callbacks?.onTurnCompleted();
        break;
      }
      case "error": {
        const msg = evt.error?.message ?? evt.message ?? evt.error ?? "Unknown vLLM-Omni error";
        this.callbacks?.onError(evt.code ?? "vllm_omni_error", String(msg));
        break;
      }
    }
  }

  pushVideoFrame(frame: VideoFramePacket): void {
    this.latestFrame = frame;
    if (
      this.supportsIdleImagePrewarm &&
      this.ws?.readyState === WebSocket.OPEN &&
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

  pushAudioChunk(audio: AudioChunkPacket): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;

    const now = Date.now();
    // Video queue backpressure circuit breaker (`bufferedAmount < 512 KB`)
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
      if (this.latestFrame.uiGrounding) {
        payload.ui_grounding = this.latestFrame.uiGrounding;
      }
      if (this.supportsAppendVideoFrames) {
        // MiniCPM-o 4.5 native omni camera track on unit-closing append
        payload.video_frames = [this.latestFrame.jpegBase64];
      } else {
        // Qwen3-Omni Realtime GA contract (vllm-omni #6592 / #7223): discrete `input_image` item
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
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    if (this.latestFrame) {
      this.activeGroundingTs = this.latestFrame.captureTs;
    }
    this.ws.send(
      JSON.stringify({
        type: "input_audio_buffer.commit",
        response_create: true,
      })
    );
  }

  pushTextTurn(text: string, role: "user" | "feedback" = "user"): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;

    const frameContext = this.latestFrame
      ? `\n[Frame ts=${this.latestFrame.captureTs} viewport=${this.latestFrame.width}x${this.latestFrame.height} url=${this.latestFrame.url ?? ""}]`
      : "";
    if (this.latestFrame) {
      this.activeGroundingTs = this.latestFrame.captureTs;
    }

    if (this.supportsTextAppend && role === "user") {
      // If we also have an un-injected frame, send a tiny silent audio packet carrying the frame first
      if (this.latestFrame && this.latestFrame.frameSeq !== this.lastInjectedFrameSeq) {
        const silentPcm = Buffer.alloc(320).toString("base64"); // 10ms @ 16kHz PCM16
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
      const userReqMarker = "\nUser request:\n";
      const reqIdx = text.indexOf(userReqMarker);
      const conciseText =
        this.supportsIdleImagePrewarm && reqIdx !== -1
          ? text.slice(reqIdx + userReqMarker.length).trim()
          : `${text}${frameContext}`;
      this.ws.send(
        JSON.stringify({
          type: "input.text.append",
          text: conciseText,
          ui_grounding: this.latestFrame?.uiGrounding,
        })
      );
      return;
    }

    // Standard OpenAI-Realtime item creation fallback (supported by Qwen3-Omni & Tier 1)
    const content: any[] = [{ type: "input_text", text: `${text}${frameContext}` }];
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

  interrupt(_reason: string): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    if (this.supportsBargeIn) {
      this.ws.send(JSON.stringify({ type: "barge_in" }));
      this.ws.send(JSON.stringify({ type: "response.cancel" }));
      this.ws.send(JSON.stringify({ type: "output_audio_buffer.clear" }));
      this.ws.send(JSON.stringify({ type: "input_audio_buffer.clear" }));
    }
  }

  async close(): Promise<void> {
    if (!this.ws) return;
    const sock = this.ws;
    this.ws = null;
    if (sock.readyState === WebSocket.OPEN) {
      sock.send(JSON.stringify({ type: "session.close" }));
    }
    sock.close();
  }
}
