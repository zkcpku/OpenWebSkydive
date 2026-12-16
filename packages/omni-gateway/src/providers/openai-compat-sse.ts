import {
  CoSpeechClauseDetector,
  SKYDIVE_DSL_EBNF_GRAMMAR,
  type OmniSessionConfig,
} from "@openskydive/protocol";
import type {
  AdapterCallbacks,
  AdapterConnectResult,
  AudioChunkPacket,
  OmniRealtimeAdapter,
  VideoFramePacket,
} from "./types.js";

function encodePcmFramesToWavBase64(pcmFrames: Uint8Array[], sampleRate: number): string {
  const totalBytes = pcmFrames.reduce((acc, f) => acc + f.byteLength, 0);
  const header = Buffer.alloc(44);
  const byteRate = sampleRate * 2; // mono 16-bit
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + totalBytes, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // Mono
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(2, 32); // BlockAlign
  header.writeUInt16LE(16, 34); // BitsPerSample
  header.write("data", 36);
  header.writeUInt32LE(totalBytes, 40);
  return Buffer.concat([header, ...pcmFrames.map((f) => Buffer.from(f.buffer, f.byteOffset, f.byteLength))]).toString("base64");
}

interface HistoryTurn {
  role: "user" | "assistant";
  text: string;
  frame?: VideoFramePacket;
}

/**
 * Universal OpenAI-Compatible Streaming SSE Adapter (`/v1/chat/completions`)
 * Works with local open-source model servers:
 *  - vLLM / SGLang (`Qwen/Qwen3-Omni-30B-A3B-Instruct`, `openbmb/MiniCPM-o-4_5`,
 *    `xlangai/OpenCUA-7B`, `ByteDance-Seed/UI-TARS-1.5-7B`, `Qwen/Qwen3-VL-8B-Instruct`)
 *  - Ollama (`http://127.0.0.1:11434/v1/chat/completions`)
 *  - Any cloud OpenAI-compatible multimodal endpoint
 *
 * Implements bounded visual retention (only keeps images on the most recent 3 turns
 * to avoid visual prefill explosion, preserving full text/DSL history).
 */
export class OpenAICompatSseAdapter implements OmniRealtimeAdapter {
  private config!: OmniSessionConfig;
  private systemPrompt = "";
  private ebnfGrammar = SKYDIVE_DSL_EBNF_GRAMMAR;
  private callbacks: AdapterCallbacks | null = null;
  private latestFrame: VideoFramePacket | null = null;
  private clauseDetector = new CoSpeechClauseDetector({ strategy: "co-speech" });
  private pendingAudioClauses: string[] = [];
  private audioSampleRate = 16000;
  private history: HistoryTurn[] = [];
  private abortController: AbortController | null = null;
  private inFlight = false;

  async connect(
    config: OmniSessionConfig,
    systemPrompt: string,
    callbacks: AdapterCallbacks,
    ebnfGrammar?: string
  ): Promise<AdapterConnectResult> {
    this.config = config;
    this.systemPrompt = systemPrompt;
    if (ebnfGrammar) this.ebnfGrammar = ebnfGrammar;
    this.callbacks = callbacks;
    this.clauseDetector.setStrategy(config.speechStrategy ?? "co-speech");
    return {
      model: config.model?.trim() || "Qwen/Qwen3-Omni-30B-A3B-Instruct",
      nativeFullDuplex: true,
      videoInterleaved: true,
    };
  }

  updateSessionInstructions(systemPrompt: string, ebnfGrammar?: string): void {
    this.systemPrompt = systemPrompt;
    if (ebnfGrammar) this.ebnfGrammar = ebnfGrammar;
  }

  pushVideoFrame(frame: VideoFramePacket): void {
    this.latestFrame = frame;
  }

  pushAudioChunk(audio: AudioChunkPacket): void {
    this.audioSampleRate = audio.sampleRate || 16000;
    const pcm = Buffer.from(audio.pcm16Base64, "base64");
    const slice = this.clauseDetector.pushFrame(
      new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength),
      audio.durationMs,
      audio.rms
    );
    if (slice) {
      const wavB64 = encodePcmFramesToWavBase64(slice.pcmFrames, this.audioSampleRate);
      this.enqueueOrDispatchAudioClause(wavB64);
    }
  }

  commitAudio(): void {
    const slice = this.clauseDetector.flush();
    if (!slice) return;
    const wavB64 = encodePcmFramesToWavBase64(slice.pcmFrames, this.audioSampleRate);
    this.enqueueOrDispatchAudioClause(wavB64);
  }

  private enqueueOrDispatchAudioClause(wavB64: string): void {
    // Co-Speech Non-Destructive Queueing: NEVER abort Clause 1 while user continues speaking Clause 2!
    if (this.inFlight) {
      this.pendingAudioClauses.push(wavB64);
      return;
    }
    void this.streamCompletion({ wavBase64: wavB64 });
  }

  pushTextTurn(text: string): void {
    this.interrupt("steering_text");
    void this.streamCompletion({ text });
  }

  interrupt(_reason: string): void {
    this.pendingAudioClauses = [];
    this.clauseDetector.reset();
    if (this.abortController) {
      this.abortController.abort();
      this.abortController = null;
    }
    this.inFlight = false;
  }

  private async streamCompletion(input: { text?: string; wavBase64?: string }): Promise<void> {
    const endpoint =
      this.config.endpoint?.trim() || "http://127.0.0.1:8000/v1/chat/completions";
    const model = this.config.model?.trim() || "Qwen/Qwen3-Omni-30B-A3B-Instruct";
    const apiKey = this.config.apiKey?.trim() || process.env.OPENAI_API_KEY || "EMPTY";
    const groundingFrame = this.latestFrame ?? undefined;

    const messages: any[] = [{ role: "system", content: this.systemPrompt }];

    // Bounded visual history: retain screenshots only for the latest 2 historical turns
    const recentVisualCutoff = Math.max(0, this.history.length - 2);
    this.history.forEach((turn, idx) => {
      if (turn.role === "assistant") {
        messages.push({ role: "assistant", content: turn.text });
      } else {
        const parts: any[] = [{ type: "text", text: turn.text }];
        if (turn.frame && idx >= recentVisualCutoff) {
          parts.push({
            type: "image_url",
            image_url: { url: `data:image/jpeg;base64,${turn.frame.jpegBase64}` },
          });
        }
        messages.push({ role: "user", content: parts });
      }
    });

    const metaLine = groundingFrame
      ? `[Frame ts=${groundingFrame.captureTs} size=${groundingFrame.width}x${groundingFrame.height} url=${groundingFrame.url ?? ""}]`
      : "[No frame yet]";

    const currentParts: any[] = [
      {
        type: "text",
        text: input.text ? `${metaLine}\nUser: ${input.text}` : `${metaLine}\n(Streaming voice input attached)`,
      },
    ];
    if (groundingFrame) {
      currentParts.push({
        type: "image_url",
        image_url: { url: `data:image/jpeg;base64,${groundingFrame.jpegBase64}` },
      });
    }
    if (input.wavBase64) {
      currentParts.push({
        type: "input_audio",
        input_audio: { data: input.wavBase64, format: "wav" },
      });
    }
    messages.push({ role: "user", content: currentParts });

    const ac = new AbortController();
    this.abortController = ac;
    this.inFlight = true;
    let assistantReply = "";

    const isStrictCloudOpenAi =
      endpoint.includes("googleapis.com") || endpoint.includes("openai.com");
    try {
      const res = await fetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model,
          messages,
          stream: true,
          temperature: 0.1,
          max_tokens: 256,
          ...(this.config.reasoningEffort === "none" && !isStrictCloudOpenAi
            ? { chat_template_kwargs: { enable_thinking: false } }
            : {}),
          ...(this.config.strictGrammar && !isStrictCloudOpenAi
            ? { guided_grammar: this.ebnfGrammar }
            : {}),
        }),
        signal: ac.signal,
      });

      if (!res.ok || !res.body) {
        const errText = await res.text().catch(() => res.statusText);
        this.callbacks?.onError("http_sse_error", `HTTP ${res.status}: ${errText}`);
        return;
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let sseBuf = "";

      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        sseBuf += decoder.decode(value, { stream: true });
        const lines = sseBuf.split("\n");
        sseBuf = lines.pop() ?? "";

        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed.startsWith("data:")) continue;
          const payload = trimmed.slice(5).trim();
          if (payload === "[DONE]") break;
          try {
            const parsed = JSON.parse(payload);
            const delta = parsed.choices?.[0]?.delta?.content as string | undefined;
            if (delta) {
              assistantReply += delta;
              this.callbacks?.onTokenDelta(delta, groundingFrame?.captureTs);
            }
          } catch {
            // Ignore partial JSON lines
          }
        }
      }

      if (assistantReply.trim()) {
        this.history.push({
          role: "user",
          text: input.text ?? "(voice command)",
          frame: groundingFrame,
        });
        this.history.push({ role: "assistant", text: assistantReply });
        if (this.history.length > 20) {
          this.history.splice(0, this.history.length - 20);
        }
      }
      this.callbacks?.onTurnCompleted();
    } catch (err: any) {
      if (err?.name !== "AbortError") {
        this.callbacks?.onError("sse_stream_failed", String(err?.message ?? err));
      }
    } finally {
      if (this.abortController === ac) {
        this.inFlight = false;
        this.abortController = null;
        const nextClauseWav = this.pendingAudioClauses.shift();
        if (nextClauseWav) {
          void this.streamCompletion({ wavBase64: nextClauseWav });
        }
      }
    }
  }

  async close(): Promise<void> {
    this.interrupt("close");
  }
}
