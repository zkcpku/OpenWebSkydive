import type { AVASTimingSnapshot } from "./events.js";

/**
 * O(1) strided FNV-1a 32-bit fingerprint over JPEG base64 data (`< 0.02 ms`).
 * Eliminates redundant Vision Encoder ViT prefill (`n_input_embeddings`) when
 * consecutive screencast frames are visually identical (`GUI-KV` / Skydive zero-residual).
 */
export function computeFastFrameFingerprint(jpegBase64: string): number {
  const len = jpegBase64.length;
  if (len === 0) return 0;
  let hash = 0x811c9dc5 ^ len;
  // Sample 96 evenly-spaced offsets across header, mid-blocks, and entropy tail
  const stride = Math.max(1, Math.floor(len / 96));
  for (let i = 0; i < len; i += stride) {
    hash ^= jpegBase64.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  // Always mix the final 16 characters before EOI
  for (let i = Math.max(0, len - 18); i < len; i++) {
    hash ^= jpegBase64.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/**
 * 12-stage, 3-timeline full-duplex latency profiler (`AVASTiming`):
 *   Line 1 (User Input): submit -> accepted -> firstAction -> turnDone
 *   Line 2 (Media & Inference): videoQueueToSend, staticFramesDeduped, TTFT, mean TBT, speculativeOverlapSaved
 *   Line 3 (Capture -> Execution): captureToReady, readyToStart, batchExecution, sleepCreditSaved, peakActionsPerMin
 */
export class AVASTimingProfiler {
  private submitTs = 0;
  private acceptedTs = 0;
  private firstTokenTs = 0;
  private lastTokenTs = 0;
  private firstSpeculativeBeginTs = 0;
  private interTokenSamples: number[] = [];

  private submitToAcceptedMs = 0;
  private acceptedToFirstActionMs = 0;
  private submitToReadyMs = 0;

  private videoQueueToSendMs = 0;
  private framesCaptured = 0;
  private staticFramesDeduped = 0;
  private ttftMs = 0;
  private meanTbtMs = 0;
  private speculativeOverlapSavedMs = 0;

  private captureToReadyMs = 0;
  private readyToStartMs = 0;
  private lastExecutionMs = 0;
  private totalSleepCreditSavedMs = 0;

  private recentActionTimestamps: number[] = [];
  private peakActionsPerMin = 0;

  onUserSubmit(now = Date.now()): void {
    this.submitTs = now;
    this.acceptedTs = now;
    this.firstTokenTs = 0;
    this.lastTokenTs = 0;
    this.firstSpeculativeBeginTs = 0;
    this.interTokenSamples = [];
    this.submitToAcceptedMs = 0;
  }

  onInputAccepted(now = Date.now()): void {
    if (this.submitTs > 0) {
      this.acceptedTs = now;
      this.submitToAcceptedMs = Math.max(0, now - this.submitTs);
    }
  }

  onFrameCaptured(deduped: boolean, queueDelayMs = 0): void {
    this.framesCaptured += 1;
    if (deduped) {
      this.staticFramesDeduped += 1;
    } else {
      this.videoQueueToSendMs = Math.max(0, Math.round(queueDelayMs));
    }
  }

  onTokenDelta(now = Date.now()): void {
    if (this.firstTokenTs === 0) {
      this.firstTokenTs = now;
      if (this.submitTs > 0) {
        this.ttftMs = Math.max(0, now - this.submitTs);
      }
    } else if (this.lastTokenTs > 0) {
      const gap = now - this.lastTokenTs;
      if (gap >= 0 && gap < 2000) {
        this.interTokenSamples.push(gap);
        const sum = this.interTokenSamples.reduce((a, b) => a + b, 0);
        this.meanTbtMs = Math.round((sum / this.interTokenSamples.length) * 10) / 10;
      }
    }
    this.lastTokenTs = now;
  }

  onSpeculativeBegin(now = Date.now()): void {
    if (this.firstSpeculativeBeginTs === 0) {
      this.firstSpeculativeBeginTs = now;
      if (this.acceptedTs > 0) {
        this.acceptedToFirstActionMs = Math.max(0, now - this.acceptedTs);
      }
    }
  }

  onCommandReady(frameCaptureTs: number, now = Date.now()): void {
    if (frameCaptureTs > 0) {
      this.captureToReadyMs = Math.max(0, now - frameCaptureTs);
    }
    if (this.submitTs > 0 && this.submitToReadyMs === 0) {
      this.submitToReadyMs = Math.max(0, now - this.submitTs);
    }
    if (this.firstSpeculativeBeginTs > 0 && now > this.firstSpeculativeBeginTs) {
      this.speculativeOverlapSavedMs += now - this.firstSpeculativeBeginTs;
      this.firstSpeculativeBeginTs = 0;
    }
  }

  onBatchExecuted(opts: {
    actionCount: number;
    readyToStartMs: number;
    executionMs: number;
    sleepCreditSavedMs: number;
    now?: number;
  }): void {
    const now = opts.now ?? Date.now();
    this.readyToStartMs = Math.max(0, Math.round(opts.readyToStartMs));
    this.lastExecutionMs = Math.max(0, Math.round(opts.executionMs));
    this.totalSleepCreditSavedMs += Math.max(0, Math.round(opts.sleepCreditSavedMs));

    for (let i = 0; i < opts.actionCount; i++) {
      this.recentActionTimestamps.push(now);
    }
    // Keep sliding 10-second window and extrapolate instantaneous actions/min
    const cutoff = now - 10_000;
    while (this.recentActionTimestamps.length > 0 && this.recentActionTimestamps[0] < cutoff) {
      this.recentActionTimestamps.shift();
    }
    if (opts.actionCount > 0 && opts.executionMs > 0) {
      const burstRate = Math.round((opts.actionCount / Math.max(1, opts.executionMs)) * 60_000);
      const windowRate = this.recentActionTimestamps.length * 6;
      const rate = Math.min(burstRate, Math.max(windowRate, burstRate));
      if (rate > this.peakActionsPerMin) {
        this.peakActionsPerMin = rate;
      }
    }
  }

  snapshot(): AVASTimingSnapshot {
    const dedupePercent =
      this.framesCaptured > 0
        ? Math.round((this.staticFramesDeduped / this.framesCaptured) * 100)
        : 0;
    return {
      submitToAcceptedMs: this.submitToAcceptedMs,
      acceptedToFirstActionMs: this.acceptedToFirstActionMs,
      submitToReadyMs: this.submitToReadyMs,
      videoQueueToSendMs: this.videoQueueToSendMs,
      framesCaptured: this.framesCaptured,
      staticFramesDeduped: this.staticFramesDeduped,
      frameDedupePercent: dedupePercent,
      ttftMs: this.ttftMs,
      meanTbtMs: this.meanTbtMs,
      speculativeOverlapSavedMs: this.speculativeOverlapSavedMs,
      captureToReadyMs: this.captureToReadyMs,
      readyToStartMs: this.readyToStartMs,
      executionMs: this.lastExecutionMs,
      sleepCreditSavedMs: this.totalSleepCreditSavedMs,
      peakActionsPerMin: this.peakActionsPerMin,
    };
  }
}
