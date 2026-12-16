import type { OmniSessionConfig } from "@openskydive/protocol";

export interface VideoFramePacket {
  frameSeq: number;
  captureTs: number;
  tabGeneration: number;
  width: number;
  height: number;
  jpegBase64: string;
  url?: string;
  title?: string;
  uiGrounding?: string;
}

export interface AudioChunkPacket {
  seq: number;
  sampleRate: number;
  pcm16Base64: string;
  durationMs: number;
  rms: number;
}

export interface AdapterCallbacks {
  onTokenDelta: (delta: string, groundingFrameTs?: number) => void;
  onAudioOutputDelta?: (pcm16Base64: string, sampleRate: number) => void;
  onAudioOutputClear?: () => void;
  onUserTranscriptDelta: (delta: string) => void;
  onTurnCompleted: () => void;
  onServerInterjection?: (reason: string) => void;
  onError: (code: string, message: string) => void;
}

export interface AdapterConnectResult {
  model: string;
  nativeFullDuplex: boolean;
  videoInterleaved: boolean;
}

export interface OmniRealtimeAdapter {
  connect(
    config: OmniSessionConfig,
    systemPrompt: string,
    callbacks: AdapterCallbacks,
    ebnfGrammar?: string
  ): Promise<AdapterConnectResult>;
  updateSessionInstructions?(systemPrompt: string, ebnfGrammar?: string): void;
  pushVideoFrame(frame: VideoFramePacket): void;
  pushAudioChunk(audio: AudioChunkPacket): void;
  commitAudio(): void;
  pushTextTurn(text: string, role?: "user" | "feedback"): void;
  interrupt(reason: string): void;
  close(): Promise<void>;
}

export type OmniProviderFactory = () => OmniRealtimeAdapter;
