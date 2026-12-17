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
 * Native Full-Duplex Adapter for Google Gemini Multimodal Live API (`BidiGenerateContent`).
 * Supports both Google AI Studio (`?key=...`) and Vertex AI (`LlmBidiService/BidiGenerateContent`):
 * - `Turbo` vision scale maps to `MEDIA_RESOLUTION_LOW` (64 tokens/frame!) for ultra-fast TTFT
 * - Continuous 16kHz PCM16 audio (`realtimeInput.audio`) + ~1fps JPEG (`realtimeInput.video`)
 * - 24kHz PCM16 voice output (`serverContent.modelTurn.parts[].inlineData`) + native `interrupted` barge-in
 */
export class GeminiLiveAdapter implements OmniRealtimeAdapter {
  private ws: WebSocket | null = null;
  private callbacks: AdapterCallbacks | null = null;
  private setupDone = false;
  private latestFrame: VideoFramePacket | null = null;
  private lastVideoSentWallMs = 0;
  private activeGroundingTs = 0;
  private audioOutputEnabled = false;
  private isCoSpeech = true;
  private coordSpace: "pixel" | "norm1000" = "pixel";
  private lastSentUiGrounding = "";

  updateSessionInstructions(systemPrompt: string): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN && this.setupDone) {
      this.ws.send(
        JSON.stringify({
          clientContent: {
            turns: [
              {
                role: "user",
                parts: [{ text: `[Runtime Verb & Policy Update]\n${systemPrompt}` }],
              },
            ],
            turnComplete: false,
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

    const apiKey = config.apiKey?.trim() || process.env.GEMINI_API_KEY || "";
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

    return new Promise<AdapterConnectResult>((resolve, reject) => {
      const ws = new WebSocket(endpoint, { headers });
      this.ws = ws;
      let settled = false;

      const timeout = setTimeout(() => {
        if (!settled) {
          settled = true;
          ws.close();
          reject(new Error(`Timed out waiting for Gemini Live setupComplete at ${endpoint.split("?")[0]}`));
        }
      }, 10_000);

      ws.on("open", () => {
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
                config.visionScale === "turbo" ? "MEDIA_RESOLUTION_LOW" : "MEDIA_RESOLUTION_MEDIUM",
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
        ws.send(JSON.stringify(setupPayload));
      });

      ws.on("message", (raw) => {
        let msg: Record<string, any>;
        try {
          msg = JSON.parse(raw.toString());
        } catch {
          return;
        }

        if (msg.setupComplete !== undefined) {
          this.setupDone = true;
          if (!settled) {
            settled = true;
            clearTimeout(timeout);
            resolve({
              model: normalizedModel,
              nativeFullDuplex: true,
              videoInterleaved: true,
            });
          }
          return;
        }

        this.handleServerMessage(msg);
      });

      ws.on("error", (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timeout);
          reject(err);
        } else {
          this.callbacks?.onError("gemini_live_ws_error", err.message);
        }
      });

      ws.on("close", () => {
        this.ws = null;
        this.setupDone = false;
      });
    });
  }

  private handleServerMessage(msg: Record<string, any>): void {
    if (Array.isArray(msg.toolCall?.functionCalls)) {
      const responses: any[] = [];
      for (const fc of msg.toolCall.functionCalls) {
        if (fc?.name === "skydive_dsl" && typeof fc.args?.dsl === "string") {
          const dsl = fc.args.dsl.endsWith("\n") ? fc.args.dsl : `${fc.args.dsl}\n`;
          this.callbacks?.onTokenDelta(dsl, this.activeGroundingTs || undefined);
        }
        if (fc?.id) {
          responses.push({
            id: fc.id,
            name: fc.name || "skydive_dsl",
            response: { result: "executed" },
          });
        }
      }
      if (responses.length > 0 && this.ws?.readyState === WebSocket.OPEN) {
        this.ws.send(JSON.stringify({ toolResponse: { functionResponses: responses } }));
      }
      this.callbacks?.onTurnCompleted();
    }

    const sc = msg.serverContent;
    if (sc) {
      if (sc.interrupted) {
        if (this.isCoSpeech) {
          this.callbacks?.onAudioOutputClear?.();
        } else {
          this.callbacks?.onServerInterjection?.("gemini_vad_interrupted");
        }
      }
      if (sc.inputTranscription?.text) {
        const transcript = String(sc.inputTranscription.text);
        this.callbacks?.onUserTranscriptDelta(transcript);
        if (isSemanticAbortUtterance(transcript)) {
          this.callbacks?.onServerInterjection?.("semantic_voice_abort");
        }
      }
      if (sc.outputTranscription?.text && !Array.isArray(sc.modelTurn?.parts)) {
        this.callbacks?.onTokenDelta(
          String(sc.outputTranscription.text),
          this.activeGroundingTs || undefined
        );
      }
      const parts = sc.modelTurn?.parts;
      if (Array.isArray(parts)) {
        for (const p of parts) {
          if (typeof p.text === "string" && p.text && !sc.outputTranscription?.text) {
            this.callbacks?.onTokenDelta(p.text, this.activeGroundingTs || undefined);
          }
          const inline = p.inlineData;
          if (
            this.audioOutputEnabled &&
            inline?.data &&
            String(inline.mimeType || "").startsWith("audio/pcm")
          ) {
            const rateMatch = String(inline.mimeType).match(/rate=(\d+)/);
            const rate = rateMatch ? Number(rateMatch[1]) : 24000;
            this.callbacks?.onAudioOutputDelta?.(String(inline.data), rate);
          }
        }
      }
      if (sc.turnComplete) {
        this.callbacks?.onTurnCompleted();
      }
    }

    if (msg.error) {
      this.callbacks?.onError(
        String(msg.error.code ?? "gemini_live_error"),
        String(msg.error.message ?? JSON.stringify(msg.error))
      );
    }
  }

  pushVideoFrame(frame: VideoFramePacket): void {
    this.latestFrame = frame;
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN || !this.setupDone) return;
    const now = Date.now();
    // Gemini Live processes video at ~1 FPS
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
      const scaled = scaleUiGroundingCoords(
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

  pushAudioChunk(audio: AudioChunkPacket): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN || !this.setupDone) return;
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
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN || !this.setupDone) return;
    this.ws.send(
      JSON.stringify({
        realtimeInput: {
          audioStreamEnd: true,
        },
      })
    );
  }

  pushTextTurn(text: string): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN || !this.setupDone) return;
    const parts: any[] = [{ text }];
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

  interrupt(_reason: string): void {
    // In Gemini Live, any subsequent `clientContent` or user speech interrupts active model generation
  }

  async close(): Promise<void> {
    if (!this.ws) return;
    const sock = this.ws;
    this.ws = null;
    this.setupDone = false;
    if (sock.readyState === WebSocket.OPEN) {
      sock.close();
    }
  }
}
