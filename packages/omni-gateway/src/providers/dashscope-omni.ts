import WebSocket from "ws";
import {
  isSemanticAbortUtterance,
  scaleUiGroundingCoords,
  type OmniSessionConfig,
} from "@openskydive/protocol";
import type {
  AdapterCallbacks,
  AdapterConnectResult,
  AudioChunkPacket,
  OmniRealtimeAdapter,
  VideoFramePacket,
} from "./types.js";

/**
 * Cloud Realtime Omni Adapter for Alibaba Cloud Model Studio (DashScope)
 * `Qwen-Omni-Realtime` (`qwen3.8-omni-flash-realtime` / `qwen3-omni-flash-realtime`).
 *
 * Streams continuous 16kHz PCM16 (`input_audio_buffer.append`) + 1fps browser JPEG frames
 * (`input_image_buffer.append`) over a single persistent WebSocket with `server_vad`.
 */
export class DashScopeOmniAdapter implements OmniRealtimeAdapter {
  private ws: WebSocket | null = null;
  private callbacks: AdapterCallbacks | null = null;
  private hasSentFirstAudio = false;
  private lastImageSentWallMs = 0;
  private latestFrame: VideoFramePacket | null = null;
  private activeGroundingTs = 0;
  private coordSpace: "pixel" | "norm1000" = "pixel";
  private lastSentUiGrounding = "";

  updateSessionInstructions(systemPrompt: string): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(
        JSON.stringify({
          event_id: `evt_${Date.now()}`,
          type: "session.update",
          session: {
            instructions: systemPrompt,
          },
        })
      );
    }
  }

  async connect(
    config: OmniSessionConfig,
    systemPrompt: string,
    callbacks: AdapterCallbacks
  ): Promise<AdapterConnectResult> {
    this.callbacks = callbacks;
    this.coordSpace = config.coordSpace ?? "pixel";
    const model = config.model?.trim() || "qwen3-omni-flash-realtime";
    const apiKey = config.apiKey?.trim() || process.env.DASHSCOPE_API_KEY || "";
    if (!apiKey) {
      throw new Error("DashScope Omni requires an API key (config.apiKey or DASHSCOPE_API_KEY)");
    }

    const baseEndpoint =
      config.endpoint?.trim() ||
      `wss://dashscope.aliyuncs.com/api-ws/v1/realtime?model=${encodeURIComponent(model)}`;

    return new Promise<AdapterConnectResult>((resolve, reject) => {
      const ws = new WebSocket(baseEndpoint, {
        headers: {
          Authorization: `Bearer ${apiKey}`,
        },
      });
      this.ws = ws;
      let settled = false;

      ws.on("open", () => {
        ws.send(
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
                ? { video: { aggregation: "normal" } } // 4x vision token reduction on Qwen3.8/3.5-Omni-Realtime!
                : {}),
              turn_detection: {
                type: "semantic_vad",
                threshold: 0.5,
                silence_duration_ms: 300,
              },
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
        const t = evt.type as string;
        if ((t === "session.created" || t === "session.updated") && !settled) {
          settled = true;
          resolve({
            model,
            nativeFullDuplex: true,
            videoInterleaved: true,
          });
          return;
        }

        if (t === "input_audio_buffer.speech_started") {
          const isCoSpeech = (config.speechStrategy ?? "co-speech") === "co-speech";
          if (isCoSpeech || evt.co_speech_continuation) {
            this.callbacks?.onAudioOutputClear?.();
          } else {
            this.callbacks?.onServerInterjection?.("dashscope_speech_started");
          }
        } else if (t === "response.audio.delta" || t === "response.output_audio.delta") {
          if (evt.delta) {
            this.callbacks?.onAudioOutputDelta?.(evt.delta, Number(evt.sample_rate_hz) || 24000);
          }
        } else if (t === "response.text.delta" || t === "response.audio_transcript.delta") {
          if (evt.delta) {
            this.callbacks?.onTokenDelta(evt.delta, this.activeGroundingTs || undefined);
          }
        } else if (t === "conversation.item.input_audio_transcription.completed") {
          const transcript = String(evt.transcript ?? "");
          if (transcript) {
            this.callbacks?.onUserTranscriptDelta(transcript);
            if (isSemanticAbortUtterance(transcript)) {
              this.interrupt("semantic_voice_abort");
              this.callbacks?.onServerInterjection?.("semantic_voice_abort");
            }
          }
        } else if (t === "response.done") {
          this.callbacks?.onTurnCompleted();
        } else if (t === "error") {
          this.callbacks?.onError(
            evt.error?.code ?? "dashscope_error",
            evt.error?.message ?? JSON.stringify(evt.error)
          );
        }
      });

      ws.on("error", (err) => {
        if (!settled) {
          settled = true;
          reject(err);
        } else {
          this.callbacks?.onError("dashscope_ws_error", err.message);
        }
      });
    });
  }

  pushVideoFrame(frame: VideoFramePacket): void {
    this.latestFrame = frame;
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    // DashScope requires >=1 audio packet first and Base64 image <= 256 KB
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
      const scaled = scaleUiGroundingCoords(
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

  pushAudioChunk(audio: AudioChunkPacket): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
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
    // In `semantic_vad` / `server_vad` mode, DashScope commits audio+image buffers automatically on speech end;
    // sending manual `input_audio_buffer.commit` on an already-committed buffer triggers an empty-buffer error.
  }

  pushTextTurn(text: string): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    if (!this.hasSentFirstAudio) {
      // Prime 10ms silence so image buffer can be attached immediately
      this.ws.send(
        JSON.stringify({
          type: "input_audio_buffer.append",
          audio: Buffer.alloc(320).toString("base64"),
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
    this.ws.send(
      JSON.stringify({
        type: "conversation.item.create",
        item: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text }],
        },
      })
    );
    this.ws.send(JSON.stringify({ type: "response.create" }));
  }

  interrupt(_reason: string): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    this.ws.send(JSON.stringify({ type: "response.cancel" }));
    this.ws.send(JSON.stringify({ type: "input_audio_buffer.clear" }));
  }

  async close(): Promise<void> {
    this.ws?.close();
    this.ws = null;
  }
}
