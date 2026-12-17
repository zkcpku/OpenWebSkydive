/**
 * Causal `DisplayFrameFence` and `sleepCredit` network/inference RTT auto-deduction.
 */
export class DisplayFrameFence {
  private retiredPictureTs = 0;
  private currentTabGeneration = 1;

  get retiredTs(): number {
    return this.retiredPictureTs;
  }

  get tabGeneration(): number {
    return this.currentTabGeneration;
  }

  /**
   * Advances the causal retirement watermark (e.g. on human physical input
   * conflict, double-Escape, or explicit steering interruption).
   */
  retireUpTo(timestampMs: number): void {
    if (timestampMs > this.retiredPictureTs) {
      this.retiredPictureTs = timestampMs;
    }
  }

  /**
   * Bumps tab/navigation generation (e.g. cross-origin navigation or tab switch),
   * invalidating in-flight actions grounded on a previous page state.
   */
  advanceTabGeneration(latestTimestampMs?: number): number {
    this.currentTabGeneration += 1;
    if (latestTimestampMs !== undefined) {
      this.retireUpTo(latestTimestampMs);
    }
    return this.currentTabGeneration;
  }

  /**
   * Monotonically synchronizes `tabGeneration` to an observed upstream tab generation
   * (e.g. on initial frame ingest after reconnect or multi-tab jumps).
   */
  syncTabGeneration(targetGeneration: number, latestTimestampMs?: number): number {
    if (targetGeneration > this.currentTabGeneration) {
      this.currentTabGeneration = targetGeneration;
      if (latestTimestampMs !== undefined) {
        this.retireUpTo(latestTimestampMs);
      }
    }
    return this.currentTabGeneration;
  }

  /**
   * Returns `{ stale: false }` if the command's grounding frame is still causally valid,
   * or `{ stale: true, reason }` matching Skydive's stale-frame rejection semantics.
   */
  check(
    inputFrameCaptureTs: number,
    commandTabGeneration: number
  ): { stale: boolean; reason?: string } {
    if (commandTabGeneration < this.currentTabGeneration) {
      return {
        stale: true,
        reason: `Skipped OpenSkydive command: stale tab generation (${commandTabGeneration} < ${this.currentTabGeneration}).`,
      };
    }
    if (inputFrameCaptureTs < this.retiredPictureTs) {
      return {
        stale: true,
        reason: `Skipped OpenSkydive command: stale input context (${inputFrameCaptureTs} < ${this.retiredPictureTs}).`,
      };
    }
    return { stale: false };
  }
}

export interface SleepCreditTrackerState {
  groundingCaptureTs: number;
  creditUsedMs: number;
  consecutiveSleptMs: number;
}

/**
 * Tracks network + inference RTT already elapsed since `groundingCaptureTs`
 * and deducts it from `sleep N` commands (`sleepCredit`), optionally folding
 * consecutive sleeps (`collapseSleep: true` by default).
 */
export class SleepCreditCalculator {
  private state: SleepCreditTrackerState = {
    groundingCaptureTs: 0,
    creditUsedMs: 0,
    consecutiveSleptMs: 0,
  };
  private readonly collapseSleep: boolean;

  constructor(collapseSleep = true) {
    this.collapseSleep = collapseSleep;
  }

  onNonSleepAction(): void {
    this.state.consecutiveSleptMs = 0;
  }

  computeDelay(
    requestedMs: number,
    groundingCaptureTs: number,
    nowMs: number
  ): { remainingMs: number; creditAppliedMs: number; log: string } {
    if (groundingCaptureTs !== this.state.groundingCaptureTs) {
      this.state = {
        groundingCaptureTs,
        creditUsedMs: 0,
        consecutiveSleptMs: 0,
      };
    }

    const effectiveTargetMs = this.collapseSleep
      ? Math.max(0, requestedMs - this.state.consecutiveSleptMs)
      : Math.max(0, requestedMs);

    const totalElapsedSinceCapture =
      groundingCaptureTs > 0 ? Math.max(0, nowMs - groundingCaptureTs) : 0;
    const availableCredit = Math.max(
      0,
      totalElapsedSinceCapture - this.state.creditUsedMs
    );

    const creditAppliedMs = Math.min(effectiveTargetMs, availableCredit);
    const remainingMs = Math.max(0, effectiveTargetMs - creditAppliedMs);

    this.state.creditUsedMs += creditAppliedMs;
    this.state.consecutiveSleptMs += creditAppliedMs + remainingMs;

    return {
      remainingMs,
      creditAppliedMs,
      log: `Sleep delay: ${remainingMs} ms (${creditAppliedMs} ms covered by request/reply).`,
    };
  }
}
