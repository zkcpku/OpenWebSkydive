/**
 * Causal `DisplayFrameFence` and `sleepCredit` network/inference RTT auto-deduction.
 */

export type FenceRejectionCode =
  | "stale_input_context"
  | "missing_display_picture"
  | "lag_circuit_breaker";

export class DisplayFrameFence {
  private retiredPictureTs = 0;
  private currentTabGeneration = 1;
  private awaitingFreshPicture = false;
  private latestObservedFrameTs = 0;

  get retiredTs(): number {
    return this.retiredPictureTs;
  }

  get tabGeneration(): number {
    return this.currentTabGeneration;
  }

  get hasCurrentPicture(): boolean {
    return !this.awaitingFreshPicture;
  }

  get latestFrameTs(): number {
    return this.latestObservedFrameTs;
  }

  /**
   * Marks the display/tab as awaiting a fresh post-switch frame before pointer/keyboard
   * commands may execute (`missing_display_picture` guard).
   */
  markAwaitingFreshPicture(): void {
    this.awaitingFreshPicture = true;
  }

  /**
   * Records arrival of a fresh display frame, clearing `awaitingFreshPicture` and
   * updating the latest observed frame timestamp for lag circuit-breaker checks.
   */
  observeFrame(captureTs: number, tabGeneration?: number): void {
    this.awaitingFreshPicture = false;
    if (captureTs > this.latestObservedFrameTs) {
      this.latestObservedFrameTs = captureTs;
    }
    if (tabGeneration !== undefined && tabGeneration > this.currentTabGeneration) {
      this.currentTabGeneration = tabGeneration;
    }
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
  advanceTabGeneration(latestTimestampMs?: number, opts?: { requireFreshPicture?: boolean }): number {
    this.currentTabGeneration += 1;
    if (latestTimestampMs !== undefined) {
      this.retireUpTo(latestTimestampMs);
    }
    if (opts?.requireFreshPicture) {
      this.awaitingFreshPicture = true;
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
   * or `{ stale: true, code, reason }` when the frame is stale, missing after display/tab switch,
   * or beyond `maxModelLagMs` behind live video (`lag_circuit_breaker`).
   */
  check(
    inputFrameCaptureTs: number,
    commandTabGeneration: number,
    opts?: { maxModelLagMs?: number }
  ): { stale: boolean; code?: FenceRejectionCode; reason?: string } {
    if (this.awaitingFreshPicture) {
      return {
        stale: true,
        code: "missing_display_picture",
        reason: "Skipped OpenSkydive command without a current display picture.",
      };
    }
    if (commandTabGeneration < this.currentTabGeneration) {
      return {
        stale: true,
        code: "stale_input_context",
        reason: `Skipped OpenSkydive command: stale tab generation (${commandTabGeneration} < ${this.currentTabGeneration}).`,
      };
    }
    if (inputFrameCaptureTs < this.retiredPictureTs) {
      return {
        stale: true,
        code: "stale_input_context",
        reason: `Skipped OpenSkydive command: stale input context (${inputFrameCaptureTs} < ${this.retiredPictureTs}).`,
      };
    }
    if (
      opts?.maxModelLagMs !== undefined &&
      opts.maxModelLagMs > 0 &&
      this.latestObservedFrameTs > 0 &&
      inputFrameCaptureTs > 0 &&
      this.latestObservedFrameTs - inputFrameCaptureTs > opts.maxModelLagMs
    ) {
      return {
        stale: true,
        code: "lag_circuit_breaker",
        reason: `The model has fallen too far behind the video (${this.latestObservedFrameTs - inputFrameCaptureTs}ms > ${opts.maxModelLagMs}ms).`,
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
 * (plus optional pre-bootstrap `elapsedCreditMs`) and deducts it from `sleep N` commands,
 * optionally folding consecutive sleeps (`collapseSleep: true` by default).
 */
export class SleepCreditCalculator {
  private state: SleepCreditTrackerState = {
    groundingCaptureTs: 0,
    creditUsedMs: 0,
    consecutiveSleptMs: 0,
  };
  private bootstrapCreditRemainingMs = 0;
  private readonly collapseSleep: boolean;

  constructor(collapseSleep = true) {
    this.collapseSleep = collapseSleep;
  }

  /**
   * Seeds initial elapsed milliseconds accumulated prior to `session.bootstrap` completion,
   * automatically deducted from the session's first `sleep` command(s).
   */
  seedBootstrapCredit(elapsedCreditMs: number): void {
    this.bootstrapCreditRemainingMs = Math.max(0, Math.floor(elapsedCreditMs));
  }

  get remainingBootstrapCreditMs(): number {
    return this.bootstrapCreditRemainingMs;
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
    const rttCredit = Math.max(0, totalElapsedSinceCapture - this.state.creditUsedMs);
    const rttApplied = Math.min(effectiveTargetMs, rttCredit);
    const afterRttMs = effectiveTargetMs - rttApplied;
    const bootstrapApplied = Math.min(afterRttMs, this.bootstrapCreditRemainingMs);
    this.bootstrapCreditRemainingMs -= bootstrapApplied;

    const creditAppliedMs = rttApplied + bootstrapApplied;
    const remainingMs = Math.max(0, effectiveTargetMs - creditAppliedMs);

    this.state.creditUsedMs += rttApplied;
    this.state.consecutiveSleptMs += creditAppliedMs + remainingMs;

    return {
      remainingMs,
      creditAppliedMs,
      log: `Sleep delay: ${remainingMs} ms (${creditAppliedMs} ms covered by request/reply).`,
    };
  }
}
