import {
  StreamClauseDetector,
  base64ToBytes,
  encodePcm16ToWavBase64,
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

interface CachedHistoryTurn {
  role: "user" | "assistant";
  /** Pure semantic content ONLY — never includes `ephemeralTail`, preserving 100% prefix KV cache. */
  cleanText: string;
  frame?: StreamVideoFrame;
}

export interface CascadedRequestInspection {
  model: string;
  messages: Array<Record<string, unknown>>;
  guided_grammar?: string;
  chat_template_kwargs?: Record<string, unknown>;
}

/**
 * KV-Cache-Preserving `CascadedDuplexProvider` (`OpenAICompatSseProvider`).
 *
 * Bridges any standard half-duplex `/v1/chat/completions` SSE endpoint (OpenAI, vLLM, SGLang,
 * Ollama, MLX, Qwen-VL, GPT-6.1 Terra) into a sub-second Full-Duplex loop via:
 *   1. **Append-Only Prefix KV-Cache Invariance**: `history[]` stores ONLY immutable `cleanText`
 *      and bounded recent keyframes (`maxRetainedVisualTurns = 2`); dynamic per-frame metadata
 *      (`Monotonic time`, `RTT`, `#seq Confirmed commands`, `UI Grounding`) is appended solely
 *      to the final wire message (`ephemeralTail`) and discarded immediately after send.
 *   2. **Latest-Frame Coalescing & Post-Click Quiet Period**: drops intermediate frames while
 *      a request is in flight or while the UI settles after a click (`clickQuietPeriodMs = 60 ms`),
 *      always picking the single newest changed frame.
 *   3. **200 ms Co-Speech Prosodic Slicing**: streams Clause 1 while the user speaks Clause 2.
 *   4. **True Window Reset (`resetWindow`)**: rotates `history[]` on `/compact` while carrying
 *      forward `carriedSummary` and `warmupFrame`.
 */
export class CascadedDuplexProvider implements DuplexProviderPort {
  readonly events = new EventStream<DuplexStreamEvent, void>();

  private readonly env: StreamProviderEnvironment;
  private config!: StreamSessionConfig;
  private systemPrompt = "";
  private ebnfGrammar = "";
  private callbacks: StreamProviderCallbacks | null = null;

  private latestFrame: StreamVideoFrame | null = null;
  private lastDispatchedFrameSeq = -1;
  private hasPendingChangedFrame = false;
  private quietUntilWallMs = 0;
  private autoLoopTimer: ReturnType<typeof setTimeout> | null = null;

  private readonly clauseDetector = new StreamClauseDetector({ strategy: "co-speech" });
  private pendingTurns: Array<{
    role: "user" | "feedback";
    cleanText?: string;
    ephemeralTail?: string;
    wavBase64?: string;
    isAutoFramePoll?: boolean;
  }> = [];
  private audioSampleRate = 16000;
  private history: CachedHistoryTurn[] = [];
  private abortController: AbortController | null = null;
  private inFlight = false;

  constructor(env: StreamProviderEnvironment = {}) {
    this.env = env;
  }

  async connect(
    config: StreamSessionConfig,
    systemPrompt: string,
    callbacks: StreamProviderCallbacks,
    ebnfGrammar?: string
  ): Promise<StreamConnectResult> {
    this.config = config;
    this.systemPrompt = systemPrompt;
    if (ebnfGrammar !== undefined) this.ebnfGrammar = ebnfGrammar;
    this.callbacks = callbacks;
    this.clauseDetector.setStrategy(config.speechStrategy ?? "co-speech");

    const info: StreamConnectResult = {
      model: config.model?.trim() || "Qwen/Qwen3-Omni-30B-A3B-Instruct",
      nativeFullDuplex: false,
      videoInterleaved: true,
    };
    this.events.push({ type: "session_ready", ...info });
    return info;
  }

  updateSessionInstructions(
    systemPromptOrUpdate: string | InstructionSyncUpdate,
    ebnfGrammar?: string
  ): void {
    if (typeof systemPromptOrUpdate === "string") {
      this.systemPrompt = systemPromptOrUpdate;
      if (ebnfGrammar !== undefined) this.ebnfGrammar = ebnfGrammar;
      return;
    }
    this.systemPrompt = systemPromptOrUpdate.fullPrompt;
    if (systemPromptOrUpdate.ebnfGrammar !== undefined) {
      this.ebnfGrammar = systemPromptOrUpdate.ebnfGrammar;
    } else if (ebnfGrammar !== undefined) {
      this.ebnfGrammar = ebnfGrammar;
    }
  }

  notifyActuation(
    kind: "click" | "type" | "scroll" | "other",
    quietPeriodMs?: number
  ): void {
    const settleMs =
      quietPeriodMs ??
      (kind === "click" ? (this.config?.clickQuietPeriodMs ?? 60) : 25);
    if (settleMs > 0) {
      this.quietUntilWallMs = Math.max(this.quietUntilWallMs, Date.now() + settleMs);
    }
  }

  pushVideoFrame(frame: StreamVideoFrame): void {
    // Latest-Frame Coalescing: overwrite stale queued frame in O(1)
    const changed =
      !frame.deduped &&
      (this.latestFrame === null ||
        frame.fingerprint === undefined ||
        frame.fingerprint !== this.latestFrame.fingerprint ||
        frame.url !== this.latestFrame.url);

    this.latestFrame = frame;
    if (changed && frame.frameSeq !== this.lastDispatchedFrameSeq) {
      this.hasPendingChangedFrame = true;
      this.scheduleAutoFrameMicroStep();
    }
  }

  private scheduleAutoFrameMicroStep(): void {
    const loopMs = this.config?.autoFrameLoopMs ?? 0;
    if (loopMs <= 0 || !this.hasPendingChangedFrame || this.inFlight) return;
    if (this.autoLoopTimer !== null) return;

    const now = Date.now();
    const settleRemaining = Math.max(0, this.quietUntilWallMs - now);
    const delayMs = Math.max(loopMs, settleRemaining);

    this.autoLoopTimer = setTimeout(() => {
      this.autoLoopTimer = null;
      if (!this.hasPendingChangedFrame || this.inFlight || !this.latestFrame) return;
      this.hasPendingChangedFrame = false;
      const pulledTail = this.env.pullEphemeralTail?.(this.latestFrame);
      void this.streamCompletion({
        role: "user",
        cleanText: "[Frame update]",
        ephemeralTail: pulledTail,
        isAutoFramePoll: true,
      });
    }, delayMs);
  }

  pushAudioChunk(audio: StreamAudioChunk): void {
    this.audioSampleRate = audio.sampleRate || 16000;
    const slice = this.clauseDetector.pushFrame(
      base64ToBytes(audio.pcm16Base64),
      audio.durationMs,
      audio.rms
    );
    if (slice) {
      const wavB64 = encodePcm16ToWavBase64(slice.pcmFrames, this.audioSampleRate);
      this.enqueueOrDispatch({
        role: "user",
        wavBase64: wavB64,
        ephemeralTail: this.env.pullEphemeralTail?.(this.latestFrame),
      });
    }
  }

  commitAudio(): void {
    const slice = this.clauseDetector.flush();
    if (!slice) return;
    const wavB64 = encodePcm16ToWavBase64(slice.pcmFrames, this.audioSampleRate);
    this.enqueueOrDispatch({
      role: "user",
      wavBase64: wavB64,
      ephemeralTail: this.env.pullEphemeralTail?.(this.latestFrame),
    });
  }

  pushTurn(turn: OutboundModelTurn): void {
    if (turn.frame) {
      this.latestFrame = turn.frame;
    }
    if (turn.role === "user") {
      this.interrupt("steering_text");
    }
    this.enqueueOrDispatch({
      role: turn.role,
      cleanText: turn.cleanText,
      ephemeralTail: turn.ephemeralTail,
    });
  }

  pushTextTurn(
    text: string,
    role: "user" | "feedback" = "user",
    ephemeralTail?: string
  ): void {
    this.pushTurn({ role, cleanText: text, ephemeralTail });
  }

  resetWindow(seed: WindowResetSeed): void {
    this.history = [];
    if (seed.warmupFrame) {
      this.latestFrame = seed.warmupFrame;
    }
    const summaryParts = [`[Window #${seed.windowId} Carried Summary]: ${seed.carriedSummary}`];
    if (seed.stateDigest?.trim()) {
      summaryParts.push(`[Workspace State]:\n${seed.stateDigest.trim()}`);
    }
    this.history.push({
      role: "user",
      cleanText: summaryParts.join("\n"),
      frame: seed.warmupFrame ?? undefined,
    });
    this.history.push({
      role: "assistant",
      cleanText: "idle\n",
    });
    this.callbacks?.onWindowResetAck?.(seed.windowId);
    this.events.push({ type: "window_reset_ack", windowId: seed.windowId });
  }

  interrupt(reason: string): void {
    this.pendingTurns = [];
    this.clauseDetector.reset();
    if (this.autoLoopTimer !== null) {
      clearTimeout(this.autoLoopTimer);
      this.autoLoopTimer = null;
    }
    if (this.abortController) {
      this.abortController.abort(reason);
      this.abortController = null;
    }
    this.inFlight = false;
  }

  /** Read-only snapshot of immutable history turns for KV-cache unit test verification. */
  getHistorySnapshot(): ReadonlyArray<Readonly<CachedHistoryTurn>> {
    return this.history;
  }

  private enqueueOrDispatch(item: {
    role: "user" | "feedback";
    cleanText?: string;
    ephemeralTail?: string;
    wavBase64?: string;
    isAutoFramePoll?: boolean;
  }): void {
    if (this.inFlight) {
      this.pendingTurns.push(item);
      return;
    }
    const settleWait = Math.max(0, this.quietUntilWallMs - Date.now());
    if (settleWait > 0 && item.isAutoFramePoll) {
      this.hasPendingChangedFrame = true;
      this.scheduleAutoFrameMicroStep();
      return;
    }
    void this.streamCompletion(item);
  }

  private async streamCompletion(input: {
    role: "user" | "feedback";
    cleanText?: string;
    ephemeralTail?: string;
    wavBase64?: string;
    isAutoFramePoll?: boolean;
  }): Promise<void> {
    const fetchFn = this.env.fetchImpl ?? globalThis.fetch;
    const endpoint =
      this.config.endpoint?.trim() || "http://127.0.0.1:8000/v1/chat/completions";
    const model = this.config.model?.trim() || "Qwen/Qwen3-Omni-30B-A3B-Instruct";
    const envApiKey =
      typeof process !== "undefined" ? process.env?.OPENAI_API_KEY : undefined;
    const apiKey = this.config.apiKey?.trim() || envApiKey?.trim() || "";
    const groundingFrame = this.latestFrame ?? undefined;
    if (groundingFrame) {
      this.lastDispatchedFrameSeq = groundingFrame.frameSeq;
      this.hasPendingChangedFrame = false;
    }

    const messages: Array<Record<string, unknown>> = [
      { role: "system", content: this.systemPrompt },
    ];

    const maxVisualTurns = this.config.maxRetainedVisualTurns ?? 2;
    const userTurnIndicesWithFrames: number[] = [];
    for (let i = 0; i < this.history.length; i++) {
      if (this.history[i].role === "user" && this.history[i].frame) {
        userTurnIndicesWithFrames.push(i);
      }
    }
    const retainedFrameIdxSet = new Set(
      userTurnIndicesWithFrames.slice(Math.max(0, userTurnIndicesWithFrames.length - maxVisualTurns))
    );

    for (let idx = 0; idx < this.history.length; idx++) {
      const turn = this.history[idx];
      if (turn.role === "assistant") {
        messages.push({ role: "assistant", content: turn.cleanText });
      } else {
        const parts: Array<Record<string, unknown>> = [
          { type: "text", text: turn.cleanText },
        ];
        if (turn.frame && retainedFrameIdxSet.has(idx)) {
          parts.push({
            type: "image_url",
            image_url: { url: `data:image/jpeg;base64,${turn.frame.jpegBase64}` },
          });
        }
        messages.push({ role: "user", content: parts });
      }
    }

    const cleanSemanticText = input.cleanText?.trim()
      ? input.role === "feedback"
        ? input.cleanText.trim()
        : `User: ${input.cleanText.trim()}`
      : "(Streaming voice input attached)";

    const frameTag = groundingFrame
      ? `[Frame ts=${groundingFrame.captureTs} size=${groundingFrame.width}x${groundingFrame.height} url=${groundingFrame.url ?? ""}]`
      : "[No frame yet]";

    const tailSection = input.ephemeralTail?.trim()
      ? `\n${input.ephemeralTail.trim()}`
      : "";
    const wireText = `${frameTag}${tailSection}\n${cleanSemanticText}`;

    const currentParts: Array<Record<string, unknown>> = [
      { type: "text", text: wireText },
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
    const reqStartMs = Date.now();
    let firstTokenAtMs = 0;
    let assistantReply = "";

    const isStrictCloudOpenAi =
      endpoint.includes("googleapis.com") || endpoint.includes("openai.com");

    try {
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
      };
      if (apiKey) {
        headers.Authorization = `Bearer ${apiKey}`;
      }
      const res = await fetchFn(endpoint, {
        method: "POST",
        headers,
        body: JSON.stringify({
          model,
          messages,
          stream: true,
          temperature: 0.1,
          max_tokens: 256,
          ...(this.config.reasoningEffort === "none" && !isStrictCloudOpenAi
            ? { chat_template_kwargs: { enable_thinking: false } }
            : {}),
          ...(this.config.strictGrammar && this.ebnfGrammar && !isStrictCloudOpenAi
            ? { guided_grammar: this.ebnfGrammar }
            : {}),
        }),
        signal: ac.signal,
      });

      if (!res.ok || !res.body) {
        const errText = await res.text().catch(() => res.statusText);
        const isBusy = res.status === 429 || /model_busy|rate_limit/i.test(errText);
        this.emitError("http_sse_error", `HTTP ${res.status}: ${errText}`, {
          recoverable: res.status >= 500 || isBusy,
          suggestFallbackSpeed: isBusy,
        });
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
            const parsed = JSON.parse(payload) as {
              choices?: Array<{ delta?: { content?: string } }>;
            };
            const delta = parsed.choices?.[0]?.delta?.content;
            if (delta) {
              if (firstTokenAtMs === 0) firstTokenAtMs = Date.now();
              assistantReply += delta;
              this.callbacks?.onTokenDelta(delta, groundingFrame?.captureTs);
              this.events.push({
                type: "token_delta",
                delta,
                groundingFrameTs: groundingFrame?.captureTs,
              });
            }
          } catch {
            // Ignore partial JSON chunks
          }
        }
      }

      const trimmedReply = assistantReply.trim();
      const isSilentIdle =
        input.isAutoFramePoll && (trimmedReply === "" || trimmedReply === "idle" || trimmedReply === ".");

      if (trimmedReply && !isSilentIdle) {
        this.history.push({
          role: "user",
          cleanText: cleanSemanticText,
          frame: groundingFrame,
        });
        this.history.push({
          role: "assistant",
          cleanText: assistantReply,
        });
        if (this.history.length > 24) {
          this.history.splice(0, this.history.length - 24);
        }
      }

      const durationMs = Math.max(0, Date.now() - reqStartMs);
      const ttftMs =
        firstTokenAtMs > 0 ? Math.max(0, firstTokenAtMs - reqStartMs) : undefined;
      this.callbacks?.onTurnCompleted({ ttftMs, durationMs });
      this.events.push({ type: "turn_completed", ttftMs, durationMs });
    } catch (err: unknown) {
      const name = (err as { name?: string })?.name;
      if (name !== "AbortError" && !ac.signal.aborted) {
        const msg = err instanceof Error ? err.message : String(err);
        this.emitError("sse_stream_failed", msg, { recoverable: true });
      }
    } finally {
      if (this.abortController === ac) {
        this.inFlight = false;
        this.abortController = null;
        const next = this.pendingTurns.shift();
        if (next) {
          void this.streamCompletion(next);
        } else if (this.hasPendingChangedFrame) {
          this.scheduleAutoFrameMicroStep();
        }
      }
    }
  }

  private emitError(
    code: string,
    message: string,
    meta?: { recoverable?: boolean; suggestFallbackSpeed?: boolean }
  ): void {
    this.callbacks?.onError(code, message, meta);
    this.events.push({
      type: "error",
      code,
      message,
      recoverable: meta?.recoverable,
      suggestFallbackSpeed: meta?.suggestFallbackSpeed,
    });
  }

  async close(): Promise<void> {
    this.interrupt("close");
    this.events.end();
  }
}

export { CascadedDuplexProvider as OpenAICompatSseProvider };
