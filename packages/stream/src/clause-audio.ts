/**
 * Pure isomorphic (`Uint8Array`) Base64, PCM16-to-WAV, Co-Speech prosodic clause slicer,
 * and semantic spoken-abort reflex utilities.
 *
 * Runs identically in Chrome MV3 Service Workers / SidePanels and Node.js without `Buffer`.
 */

export function bytesToBase64(bytes: Uint8Array): string {
  const B = (globalThis as unknown as { Buffer?: { from(b: Uint8Array): { toString(enc: string): string } } }).Buffer;
  if (B) {
    return B.from(bytes).toString("base64");
  }
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

export function base64ToBytes(b64: string): Uint8Array {
  const B = (globalThis as unknown as { Buffer?: { from(s: string, enc: string): Uint8Array } }).Buffer;
  if (B) {
    const buf = B.from(b64, "base64");
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

export function createSilentPcm16Base64(byteLength = 320): string {
  return bytesToBase64(new Uint8Array(byteLength));
}

export function encodePcm16ToWavBase64(
  pcmChunks: readonly Uint8Array[],
  sampleRate = 16000,
  numChannels = 1
): string {
  let dataLen = 0;
  for (const c of pcmChunks) dataLen += c.byteLength;

  const wav = new Uint8Array(44 + dataLen);
  const view = new DataView(wav.buffer);
  const writeAscii = (offset: number, s: string) => {
    for (let i = 0; i < s.length; i++) wav[offset + i] = s.charCodeAt(i);
  };

  const bitsPerSample = 16;
  const byteRate = (sampleRate * numChannels * bitsPerSample) / 8;
  const blockAlign = (numChannels * bitsPerSample) / 8;

  writeAscii(0, "RIFF");
  view.setUint32(4, 36 + dataLen, true);
  writeAscii(8, "WAVE");
  writeAscii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitsPerSample, true);
  writeAscii(36, "data");
  view.setUint32(40, dataLen, true);

  let offset = 44;
  for (const chunk of pcmChunks) {
    wav.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytesToBase64(wav);
}

const SEMANTIC_ABORT_RE =
  /(?:^|[\s,，。!！?？;；])(?:不对|先停一下|停一下|等一下|算了|别点了?|取消操作|取消|停止|停下|no\s*,?\s*wait|stop\s+now|stop\s+that|cancel\s+that|abort|never\s*mind)(?:$|[\s,，。!！?？;；])/i;

export function isStreamSemanticAbort(text: string): boolean {
  const clean = text.trim();
  if (!clean) return false;
  if (/^(?:stop|cancel|abort|停|别点|算了|取消)[!！。.\s]*$/i.test(clean)) {
    return true;
  }
  return SEMANTIC_ABORT_RE.test(clean);
}

export type StreamSpeechStrategy = "co-speech" | "turn-eos" | "turn-vad";

export interface ClauseDetectorOptions {
  strategy?: StreamSpeechStrategy;
  rmsThreshold?: number;
  minSpeechMs?: number;
  coSpeechPauseMs?: number;
  turnVadSilenceMs?: number;
  maxClauseMs?: number;
}

export interface AudioClauseSlice {
  pcmFrames: Uint8Array[];
  speechMs: number;
  totalMs: number;
  reason: "prosodic_pause" | "turn_end_silence" | "max_duration" | "manual_flush";
}

/**
 * Prosodic micro-pause slicer (`200 ms` default in `"co-speech"` mode vs `850 ms` in `"turn-vad"`),
 * enabling cascaded models to begin acting on Clause 1 while the user continues speaking Clause 2.
 */
export class StreamClauseDetector {
  private strategy: StreamSpeechStrategy;
  private readonly rmsThreshold: number;
  private readonly minSpeechMs: number;
  private readonly coSpeechPauseMs: number;
  private readonly turnVadSilenceMs: number;
  private readonly maxClauseMs: number;

  private frames: Uint8Array[] = [];
  private speechMs = 0;
  private trailingSilenceMs = 0;
  private totalMs = 0;

  constructor(opts: ClauseDetectorOptions = {}) {
    this.strategy = opts.strategy ?? "co-speech";
    this.rmsThreshold = opts.rmsThreshold ?? 0.018;
    this.minSpeechMs = opts.minSpeechMs ?? 240;
    this.coSpeechPauseMs = opts.coSpeechPauseMs ?? 200;
    this.turnVadSilenceMs = opts.turnVadSilenceMs ?? 850;
    this.maxClauseMs = opts.maxClauseMs ?? 3600;
  }

  setStrategy(strategy: StreamSpeechStrategy): void {
    this.strategy = strategy;
  }

  getStrategy(): StreamSpeechStrategy {
    return this.strategy;
  }

  pushFrame(pcmBytes: Uint8Array, durationMs: number, rms: number): AudioClauseSlice | null {
    const isSpeech = rms >= this.rmsThreshold;
    if (!isSpeech && this.speechMs === 0) {
      return null;
    }

    this.frames.push(pcmBytes);
    this.totalMs += durationMs;

    if (isSpeech) {
      this.speechMs += durationMs;
      this.trailingSilenceMs = 0;
    } else {
      this.trailingSilenceMs += durationMs;
    }

    const pauseTarget =
      this.strategy === "co-speech" ? this.coSpeechPauseMs : this.turnVadSilenceMs;

    if (this.speechMs >= this.minSpeechMs && this.trailingSilenceMs >= pauseTarget) {
      return this.take(
        this.strategy === "co-speech" ? "prosodic_pause" : "turn_end_silence"
      );
    }

    if (this.speechMs >= this.minSpeechMs && this.totalMs >= this.maxClauseMs) {
      return this.take("max_duration");
    }

    return null;
  }

  flush(): AudioClauseSlice | null {
    if (this.speechMs === 0 || this.frames.length === 0) {
      this.reset();
      return null;
    }
    return this.take("manual_flush");
  }

  reset(): void {
    this.frames = [];
    this.speechMs = 0;
    this.trailingSilenceMs = 0;
    this.totalMs = 0;
  }

  private take(reason: AudioClauseSlice["reason"]): AudioClauseSlice {
    const slice: AudioClauseSlice = {
      pcmFrames: this.frames,
      speechMs: this.speechMs,
      totalMs: this.totalMs,
      reason,
    };
    this.reset();
    return slice;
  }
}
