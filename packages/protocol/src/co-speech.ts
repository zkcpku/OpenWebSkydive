/**
 * Skydive Co-Speech Clause-Streaming Detector & Semantic Barge-In Classifier (`@openskydive/protocol`)
 *
 * Enables Skydive Showcase's signature capability:
 *   "边说话边就开始干，上一句话还没说完就已经干完了"
 *   (Act-While-User-Speaks: commit actionable sub-sentence clauses on ~200ms prosodic breath
 *    pauses or syllable energy valleys WITHOUT aborting in-flight silent UI execution while
 *    the user continues speaking the next clause.)
 *
 * Pure Web-Standard ESM (zero Node.js dependencies — runs identically in Chrome Extension & Gateway).
 */

export type SpeechCommitStrategy = "co-speech" | "turn-eos";

export interface CoSpeechDetectorOptions {
  strategy?: SpeechCommitStrategy;
  /** RMS voice activity threshold (default: 0.016) */
  speechRmsThreshold?: number;
  /** Minimum voiced speech duration before a clause can commit (default: 340ms) */
  minClauseSpeechMs?: number;
  /** Inter-clause prosodic breath pause to slice a sub-utterance (default: 200ms in co-speech, 720ms in turn-eos) */
  clausePauseMs?: number;
  /** Maximum continuous non-stop speech before slicing on a syllable valley (default: 2200ms in co-speech) */
  maxContinuousSpeechMs?: number;
  /** Pre-speech rolling ring buffer duration so initial plosives are never clipped (default: 220ms) */
  preRollMs?: number;
}

export interface CommittedClauseSlice {
  clauseIndex: number;
  pcmFrames: Uint8Array[];
  speechDurationMs: number;
  pauseDurationMs: number;
  reason: "prosodic_pause" | "syllable_valley" | "manual_flush";
}

export type ReflexIntentKind = "abort" | "course_correction" | "normal";

export interface ReflexIntentResult {
  kind: ReflexIntentKind;
  replacementClause: string;
}

const ABORT_IMPERATIVE_REGEX =
  /(?:停一下|听一下取消|停下|先停|快停|等一下取消|等以下取消|等等取消|别删|别清|不要轻|别退订|别下单|别支付|不要删|不要清|不要下单|千万别点|千万别删|千万别清|千万别付|取消操作|取消删除|取消下单|取消支付|^[\s，,。！!？?哎啊等停先算了]*取消[\s。！!？?]*$|^[\s，,。！!？?哎啊]*(?:等一下|等以下|等等|算了)[，,、\s]*别点[了啦]?[\s。！!？?]*$|\bstop\b|\bcancel\b|\babort\b)/i;

const LEADING_REPAIR_PREFIX_REGEX =
  /^(?:[哎哦呃嗯，,、。！？\s]+|不对|不兑|说错了|看错了|点错了|搜错了|选错了|填错了|错了|算了|等一下|等等|先停下|先别发|别搜那个|不要这个|换一篇|换个频道|改成|换成|重新)+/;

const NON_ABORT_OPINION_REGEX =
  /(?:我觉得|挺好|有意思|不错|不用擦|不用管|不算|关于取消|取消政策|取消限购|取消资格|取消漫游|不着急|不确定|没有任何错误)/;

const REPLACEMENT_ACTION_REGEX =
  /(?:改成|换成|重新|擦掉|清除|退回|返回|切到|切换|点开|打开|点击|搜索|搜一下|框出|圈出|高亮|标黄|画一|摘录|收录|重点|标记|移到|悬停|指一下|输入|选择|往下|往上|加购|提交)/;

/**
 * Classifies a spoken clause into:
 *   - `"abort"`: standalone imperative barge-in (`epoch++` + `confirm.cancel`),
 *   - `"course_correction"`: leading self-repair marker + extracted replacement clause,
 *   - `"normal"`: regular command or conversational phrasing (`0%` false-positive on
 *     `"不，我觉得这篇写得挺好的"`, `"点开关于取消限购政策的新闻"`, `"移到第二条新闻悬停不要点开"`).
 */
export function classifyReflexIntent(transcript: string): ReflexIntentResult {
  const txt = transcript.trim();
  if (!txt) {
    return { kind: "normal", replacementClause: "" };
  }
  if (/(?:移到|悬停|指一下).*不要点/.test(txt)) {
    return { kind: "normal", replacementClause: txt };
  }
  if (NON_ABORT_OPINION_REGEX.test(txt)) {
    return { kind: "normal", replacementClause: txt };
  }

  const leadMatch = LEADING_REPAIR_PREFIX_REGEX.exec(txt);
  const hasReplacement = REPLACEMENT_ACTION_REGEX.test(txt);
  if (leadMatch && hasReplacement) {
    const tail = txt.slice(leadMatch[0].length).replace(/^[，,、。！？!?\s]+|[，,、。！？!?\s]+$/g, "");
    if (tail && REPLACEMENT_ACTION_REGEX.test(tail)) {
      return { kind: "course_correction", replacementClause: tail };
    }
    const tailFallback = txt
      .replace(LEADING_REPAIR_PREFIX_REGEX, "")
      .replace(/^[，,、。！？!?\s]+|[，,、。！？!?\s]+$/g, "");
    if (tailFallback) {
      return { kind: "course_correction", replacementClause: tailFallback };
    }
  }

  if (ABORT_IMPERATIVE_REGEX.test(txt) && !hasReplacement) {
    return { kind: "abort", replacementClause: "" };
  }
  return { kind: "normal", replacementClause: txt };
}

/**
 * Distinguishes true imperative abortive barge-in (`"停一下 / 千万别删 / 取消操作"`)
 * from conversational negation (`"不，我觉得这篇挺好的"`) or cooperative co-speech continuation.
 */
export function isSemanticAbortUtterance(transcript: string): boolean {
  const res = classifyReflexIntent(transcript);
  return res.kind === "abort" || res.kind === "course_correction";
}

/**
 * Reference-based acoustic echo guard for full-duplex `say` TTS playback:
 * Suppresses speaker-to-mic loopback whose CJK/alphanumeric characters overlap `>= 60%`
 * with active `say` output while passing genuine imperative barge-ins (`kind === "abort"`).
 */
export function isTtsAcousticEcho(
  transcript: string,
  lastTtsText: string,
  nowMonoMs: number,
  ttsUntilMonoMs: number
): boolean {
  if (!lastTtsText || nowMonoMs > ttsUntilMonoMs) {
    return false;
  }
  if (classifyReflexIntent(transcript).kind === "abort") {
    return false;
  }
  const cleanU = transcript.replace(/[^\u4e00-\u9fffA-Za-z0-9]/g, "").toLowerCase();
  const cleanT = lastTtsText.replace(/[^\u4e00-\u9fffA-Za-z0-9]/g, "").toLowerCase();
  if (cleanU.length < 3 || !cleanT) {
    return false;
  }
  if (cleanT.includes(cleanU)) {
    return true;
  }
  const tSet = new Set(cleanT);
  let hits = 0;
  for (const ch of cleanU) {
    if (tSet.has(ch)) hits += 1;
  }
  return hits / cleanU.length >= 0.6;
}

/**
 * Streaming prosodic clause slicer operating on 10ms–20ms PCM16 microphone packets.
 */
export class CoSpeechClauseDetector {
  private strategy: SpeechCommitStrategy;
  private speechRmsThreshold: number;
  private minClauseSpeechMs: number;
  private clausePauseMs: number;
  private maxContinuousSpeechMs: number;
  private maxPreRollFrames: number;

  private frames: Uint8Array[] = [];
  private speechDetected = false;
  private speechMs = 0;
  private silenceMs = 0;
  private valleyMs = 0;
  private peakRms = 0;
  private clauseCounter = 0;

  constructor(opts: CoSpeechDetectorOptions = {}) {
    this.strategy = opts.strategy ?? "co-speech";
    this.speechRmsThreshold = opts.speechRmsThreshold ?? 0.016;
    this.minClauseSpeechMs = opts.minClauseSpeechMs ?? 340;
    this.clausePauseMs =
      opts.clausePauseMs ?? (this.strategy === "co-speech" ? 200 : 720);
    // Also update CoSpeechClauseDetector default maxContinuousSpeechMs to 4500ms so 3s clauses don't mid-value split!
    const maxContinuousSpeechMs =
      opts.maxContinuousSpeechMs ??
      (this.strategy === "co-speech" ? 4500 : 30_000);
    this.maxContinuousSpeechMs = maxContinuousSpeechMs;
    const preRollMs = opts.preRollMs ?? 220;
    this.maxPreRollFrames = Math.max(4, Math.ceil(preRollMs / 10));
  }

  setStrategy(strategy: SpeechCommitStrategy): void {
    this.strategy = strategy;
    this.clausePauseMs = strategy === "co-speech" ? 200 : 720;
    this.maxContinuousSpeechMs = strategy === "co-speech" ? 4500 : 30_000;
  }

  get isUserSpeaking(): boolean {
    return this.speechDetected;
  }

  /**
   * Push a single PCM16 mono frame (`10ms` @ 16kHz = 320 bytes).
   * Returns a `CommittedClauseSlice` immediately when a sub-sentence clause boundary is reached,
   * while keeping the detector ready for the user's very next syllable with zero frame loss.
   */
  pushFrame(
    pcmBytes: Uint8Array,
    durationMs: number,
    rms: number
  ): CommittedClauseSlice | null {
    const copy = new Uint8Array(pcmBytes.byteLength);
    copy.set(pcmBytes);
    this.frames.push(copy);

    if (rms >= this.speechRmsThreshold) {
      this.speechDetected = true;
      this.speechMs += durationMs;
      this.silenceMs = 0;
      if (rms > this.peakRms) {
        this.peakRms = rms;
      }

      // Fast non-stop speech fallback: slice cleanly on a 50ms syllable energy valley after 2.2s
      if (
        this.strategy === "co-speech" &&
        this.speechMs >= this.maxContinuousSpeechMs &&
        rms < this.peakRms * 0.42
      ) {
        this.valleyMs += durationMs;
        if (this.valleyMs >= 50) {
          return this.emitSlice("syllable_valley");
        }
      } else {
        this.valleyMs = 0;
      }
      return null;
    }

    // Below voice threshold
    if (this.speechDetected) {
      this.silenceMs += durationMs;
      if (
        this.speechMs >= this.minClauseSpeechMs &&
        this.silenceMs >= this.clausePauseMs
      ) {
        return this.emitSlice("prosodic_pause");
      }
      return null;
    }

    // Idle background noise: maintain rolling pre-roll ring buffer
    while (this.frames.length > this.maxPreRollFrames) {
      this.frames.shift();
    }
    return null;
  }

  /**
   * Flush any remaining voiced audio (e.g. manual PTT release or end of stream).
   */
  flush(): CommittedClauseSlice | null {
    if (!this.speechDetected || this.frames.length === 0) {
      this.reset();
      return null;
    }
    return this.emitSlice("manual_flush");
  }

  reset(): void {
    this.frames = [];
    this.speechDetected = false;
    this.speechMs = 0;
    this.silenceMs = 0;
    this.valleyMs = 0;
    this.peakRms = 0;
  }

  private emitSlice(
    reason: CommittedClauseSlice["reason"]
  ): CommittedClauseSlice {
    this.clauseCounter += 1;
    const committed = this.frames;
    const speechDurationMs = this.speechMs;
    const pauseDurationMs = this.silenceMs;

    // Seed next clause with last 3 frames (30ms) so consecutive clause onset is never clipped
    this.frames = committed.slice(-3);
    this.speechDetected = false;
    this.speechMs = 0;
    this.silenceMs = 0;
    this.valleyMs = 0;
    this.peakRms = 0;

    return {
      clauseIndex: this.clauseCounter,
      pcmFrames: committed,
      speechDurationMs,
      pauseDurationMs,
      reason,
    };
  }
}

/** Isomorphic Web-Standard `Uint8Array -> Base64` encoder (safe for large buffers, zero Node Buffer dep). */
export function bytesToBase64(bytes: Uint8Array): string {
  let bin = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.byteLength; i += chunkSize) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(bin);
}

/** Isomorphic Web-Standard `Base64 -> Uint8Array` decoder. */
export function base64ToBytes(base64: string): Uint8Array {
  const bin = atob(base64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

/**
 * Wraps raw 16-bit mono PCM slices emitted by `CoSpeechClauseDetector` into a standard
 * 44-byte RIFF/WAVE container encoded as Base64 (isomorphic across Chrome MV3 & Node.js).
 */
export function encodePcm16ToWavBase64(
  pcmFrames: readonly Uint8Array[],
  sampleRate: number
): string {
  const totalBytes = pcmFrames.reduce((acc, c) => acc + c.byteLength, 0);
  const wav = new Uint8Array(44 + totalBytes);
  const view = new DataView(wav.buffer);
  const writeAscii = (off: number, str: string) => {
    for (let i = 0; i < str.length; i++) wav[off + i] = str.charCodeAt(i);
  };
  writeAscii(0, "RIFF");
  view.setUint32(4, 36 + totalBytes, true);
  writeAscii(8, "WAVE");
  writeAscii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // Mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeAscii(36, "data");
  view.setUint32(40, totalBytes, true);

  let offset = 44;
  for (const c of pcmFrames) {
    wav.set(c, offset);
    offset += c.byteLength;
  }
  return bytesToBase64(wav);
}
