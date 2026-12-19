import type { StreamSpeechStrategy } from "./clause-audio.js";
import type { EventStream } from "./event-stream.js";
import type { IsomorphicWebSocketFactory } from "./ws-transport.js";

export type StreamCoordSpace = "pixel" | "norm1000";
export type StreamReasoningEffort =
  | "none"
  | "brief"
  | "low"
  | "medium"
  | "high"
  | "max";
export type StreamVisionScale = "hd" | "turbo";

export interface StreamSessionConfig {
  provider: string;
  endpoint?: string;
  apiKey?: string;
  model?: string;
  coordSpace?: StreamCoordSpace;
  viewportWidth?: number;
  viewportHeight?: number;
  reasoningEffort?: StreamReasoningEffort;
  visionScale?: StreamVisionScale;
  speechStrategy?: StreamSpeechStrategy;
  audioOutput?: boolean;
  strictGrammar?: boolean;
  /**
   * Optional autonomous changed-frame micro-loop interval (ms) for cascaded public-API providers.
   * When `> 0`, `CascadedDuplexProvider` automatically dispatches changed settled frames on a
   * persistent connection even without new text/voice turns (`@Alezander9` loop parity).
   */
  autoFrameLoopMs?: number;
  /**
   * Post-click settle quiet period (`ms`, default `60 ms`) during which transient mid-animation
   * frames are coalesced so only the newest settled frame is sent to the model.
   */
  clickQuietPeriodMs?: number;
  /** Maximum historical turns retaining embedded base64 images in cascaded history (default `2`). */
  maxRetainedVisualTurns?: number;
}

export interface StreamVideoFrame {
  frameSeq: number;
  captureTs: number;
  tabGeneration: number;
  width: number;
  height: number;
  jpegBase64: string;
  url?: string;
  title?: string;
  uiGrounding?: string;
  fingerprint?: number;
  deduped?: boolean;
}

export interface StreamAudioChunk {
  seq: number;
  sampleRate: number;
  pcm16Base64: string;
  durationMs: number;
  rms: number;
}

/**
 * Outbound turn payload separating KV-cacheable `cleanText` from transient `ephemeralTail`.
 *
 * - `cleanText`: pure user intent or tool/NACK receipt persisted in append-only turn history
 *   so historical prefix tokens remain 100% byte-identical across subsequent requests.
 * - `ephemeralTail`: transient per-frame `PromptMetadata` (`Monotonic time`, real `RTT`,
 *   `#seq Confirmed commands`, `Held modifiers`, `[UI Grounding @(x,y)]`) attached ONLY to
 *   the tail of the live wire request and NEVER stored in historical messages.
 */
export interface OutboundModelTurn {
  role: "user" | "feedback";
  cleanText: string;
  ephemeralTail?: string;
  frame?: StreamVideoPacketOverride;
}

export interface StreamVideoPacketOverride extends StreamVideoFrame {}

export interface InstructionSyncUpdate {
  fullPrompt: string;
  /** Compact 1-line delta (e.g. `[Active verbs updated: +cite, +tag]`) avoiding 5 KB chat spam on Gemini Live. */
  deltaNotice?: string;
  ebnfGrammar?: string;
}

export interface WindowResetSeed {
  windowId: number;
  carriedSummary: string;
  stateDigest?: string;
  warmupFrame?: StreamVideoFrame | null;
}

export interface StreamConnectResult {
  model: string;
  nativeFullDuplex: boolean;
  videoInterleaved: boolean;
  chunkPeriodMs?: number;
}

export type DuplexStreamEvent =
  | ({ type: "session_ready" } & StreamConnectResult)
  | { type: "token_delta"; delta: string; groundingFrameTs?: number }
  | { type: "audio_delta"; pcm16Base64: string; sampleRate: number }
  | { type: "audio_clear"; reason: string }
  | { type: "user_transcript"; text: string; final?: boolean }
  | { type: "server_interjection"; reason: string }
  | { type: "turn_completed"; ttftMs?: number; durationMs?: number }
  | { type: "window_reset_ack"; windowId: number }
  | {
      type: "error";
      code: string;
      message: string;
      recoverable?: boolean;
      suggestFallbackSpeed?: boolean;
    };

export interface StreamProviderCallbacks {
  onTokenDelta: (delta: string, groundingFrameTs?: number) => void;
  onAudioOutputDelta?: (pcm16Base64: string, sampleRate: number) => void;
  onAudioOutputClear?: () => void;
  onUserTranscriptDelta: (delta: string, final?: boolean) => void;
  onTurnCompleted: (stats?: { ttftMs?: number; durationMs?: number }) => void;
  onServerInterjection?: (reason: string) => void;
  onWindowResetAck?: (windowId: number) => void;
  onError: (
    code: string,
    message: string,
    meta?: { recoverable?: boolean; suggestFallbackSpeed?: boolean }
  ) => void;
}

export interface StreamProviderEnvironment {
  webSocketFactory?: IsomorphicWebSocketFactory;
  fetchImpl?: typeof fetch;
  /** Optional dynamic pull callback returning fresh `ephemeralTail` for autonomous frame/audio micro-steps. */
  pullEphemeralTail?: (frame: StreamVideoFrame | null) => string | undefined;
}

/**
 * Isomorphic Full-Duplex Model Stream Port (`@openskydive/stream`, `pi-ai` counterpart).
 *
 * Owns zero session state, zero DSL parsing, and zero DOM/Node globals.
 * Implemented identically by native bidirectional WebSocket/WebRTC models (`VllmOmniProvider`,
 * `GeminiLiveProvider`, `DashScopeOmniProvider`) and `CascadedDuplexProvider` (which wraps any
 * standard half-duplex SSE/Responses API into a sub-second latest-frame + co-speech loop).
 */
export interface DuplexProviderPort {
  readonly events?: EventStream<DuplexStreamEvent, void>;
  connect(
    config: StreamSessionConfig,
    systemPrompt: string,
    callbacks: StreamProviderCallbacks,
    ebnfGrammar?: string
  ): Promise<StreamConnectResult>;
  updateSessionInstructions?(
    systemPromptOrUpdate: string | InstructionSyncUpdate,
    ebnfGrammar?: string
  ): void;
  pushVideoFrame(frame: StreamVideoFrame): void;
  pushAudioChunk(audio: StreamAudioChunk): void;
  commitAudio(): void;
  /** Unified outbound turn supporting KV-cacheable `cleanText` + zero-history `ephemeralTail`. */
  pushTurn?(turn: OutboundModelTurn): void;
  /** Legacy compatibility helper delegating to `pushTurn`. */
  pushTextTurn(text: string, role?: "user" | "feedback", ephemeralTail?: string): void;
  /** Signals physical actuation so cascaded frame loops respect the post-click settle quiet period. */
  notifyActuation?(
    kind: "click" | "type" | "scroll" | "other",
    quietPeriodMs?: number
  ): void;
  /** Rotates the active model context window on `/compact` or `contextResetPercent` watermark. */
  resetWindow?(seed: WindowResetSeed): void;
  interrupt(reason: string): void;
  close(): Promise<void>;
}

export type DuplexProviderFactory = (
  env?: StreamProviderEnvironment
) => DuplexProviderPort;
