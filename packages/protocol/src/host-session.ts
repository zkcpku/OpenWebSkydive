import {
  formatPerfettoTraceJson,
  type DuplexCommandResult,
  type DuplexFlagInfo,
  type DuplexFlagValue,
  type DuplexSpanRecord,
  type DuplexUIBindings,
} from "@openskydive/duplex-core";
import { isSemanticAbortUtterance } from "./co-speech.js";
import {
  DuplexAgent,
  isHighRiskText,
  isKernelOnlyCommand,
  type DuplexDiagnostics,
  type DuplexExtension,
  type DuplexFramePercept,
  type DuplexModelPayload,
  type DuplexReconfigureOptions,
  type PreemptEvent,
} from "./duplex-agent.js";
import { createHostDuplexExtensions } from "./duplex-extensions.js";
import type {
  BatchTruncationReason,
  CommandStreamUpdate,
  CoordinateSpace,
  CursorSpeedPreset,
  GatewayToClientEvent,
  InputScope,
  InspectProbeStatus,
  OmniSessionConfig,
  Point2D,
  ReasoningEffort,
} from "./events.js";
import {
  buildBatchTruncationRecoveryPrompt,
  formatPromptMetadata,
  scaleAxDiffCoords,
  scaleUiGroundingCoords,
} from "./prompt.js";

const UTF8_ENCODER = new TextEncoder();

export interface DispatchedTextTurn {
  text: string;
  rawUserText: string;
  role: "user" | "feedback";
}

export interface HostSessionCoordinatorOptions {
  idPrefix?: string;
  relayName?: string;
  coordSpace?: CoordinateSpace;
  viewportWidth?: number;
  viewportHeight?: number;
  instantTyping?: boolean;
  cursorPreset?: CursorSpeedPreset;
  reasoningEffort?: ReasoningEffort;
  customInstructions?: string;
  flags?: Record<string, DuplexFlagValue>;
  ui?: DuplexUIBindings;
  initialEntriesJsonl?: string;
  userExtensions?: readonly DuplexExtension[];
  extensionHostBindings?: Record<string, unknown>;
  /** Maximum causal spans retained in the in-memory Perfetto ring buffer (default: `512`). */
  maxTraceSpans?: number;
  /** Returns `false` when the host delegates events over an external bridge (e.g. `gateway-bridge` mode). */
  isLocalActive?: () => boolean;
  /** Current provider label reported in `frame.telemetry` events (`"mock"`, `"vllm-omni-duplex"`, etc.). */
  getProviderMode: () => string;
  /** Emits a `GatewayToClientEvent` to the connected client WS or browser side panel. */
  onClientEvent: (evt: GatewayToClientEvent) => void;
  /** Forwards a projected `text_turn` (`user` or `feedback`) to the active upstream model backend. */
  onDispatchTextTurn: (turn: DispatchedTextTurn) => void;
  /** Forwards a projected `video_frame` to the active upstream model backend. */
  onDispatchVideoFrame?: (frame: DuplexFramePercept) => void;
  /** Cancels in-flight upstream model generation / buffered audio when preempted. */
  onAbortTransport: (reason: string) => void;
  /** Notifies the upstream backend when active verbs, extensions, or system prompt change live. */
  onInstructionsUpdated?: (systemPrompt: string, ebnfGrammar: string) => void;
}

export interface IngestFrameOutcome {
  accepted: boolean;
  deduped: boolean;
  staticRefreshOnly: boolean;
  frame: DuplexFramePercept | null;
  projected: Extract<DuplexModelPayload, { kind: "video_frame" }> | null;
}

/**
 * Isomorphic Host Session Coordinator (`@openskydive/protocol`).
 *
 * Eliminates dual-host state and routing drift between `SkydiveGatewaySession` (`omni-gateway`)
 * and `BrowserOmniRuntime` (`chrome-extension`) (`design.md` §2 & Anti-Pattern #2).
 * Zero Node.js or Chrome-specific dependencies.
 */
export class HostSessionCoordinator {
  readonly kernel: DuplexAgent;
  private readonly opts: HostSessionCoordinatorOptions;
  private userExtensions: DuplexExtension[];
  private coordSpace: CoordinateSpace;
  private flagOverrides: Record<string, DuplexFlagValue> = {};
  private currentFrame: DuplexFramePercept | null = null;
  private sessionStartWallMs = Date.now();
  private turnStartWallMs = 0;
  private reportedTurnTtft = false;
  private currentTurnText = "";
  private batchSequence = 0;
  private preemptSeq = 0;
  private inHostPreempt = false;
  private utf8TokenOffset = 0;
  private confirmedCommandSeq = 0;
  private recentConfirmedLines: string[] = [];
  private recentConfirmedNumberedLines: string[] = [];
  private heldModifiers: string[] = [];
  private pendingRecoveryNotice: string | null = null;
  private acceptedSubmissionIds = new Set<string>();
  private spanRing: DuplexSpanRecord[] = [];
  private readonly maxTraceSpans: number;

  constructor(opts: HostSessionCoordinatorOptions) {
    this.opts = opts;
    this.coordSpace = opts.coordSpace ?? "pixel";
    this.userExtensions = [...(opts.userExtensions ?? [])];
    this.maxTraceSpans = Math.max(16, opts.maxTraceSpans ?? 512);

    this.kernel = new DuplexAgent({
      idPrefix: opts.idPrefix ?? "act",
      coordSpace: this.coordSpace,
      viewportWidth: opts.viewportWidth ?? 1280,
      viewportHeight: opts.viewportHeight ?? 800,
      instantTyping: opts.instantTyping !== false,
      cursorPreset: opts.cursorPreset,
      reasoningEffort: opts.reasoningEffort,
      customInstructions: opts.customInstructions,
      flags: { ...(opts.flags ?? {}) },
      ui: opts.ui,
      initialEntriesJsonl: opts.initialEntriesJsonl,
      extensions: this.buildExtensions(),
      extensionHostBindings: opts.extensionHostBindings,
      onThinkingDelta: (delta) =>
        this.opts.onClientEvent({ type: "transcript.delta", role: "thinking", delta }),
      onMotorUpdates: (updates) => this.routeKernelUpdates(updates),
      onCoSpeakDelivered: (percept) => {
        if (!this.isLocalActive() || percept.kind !== "steering_text" || !percept.text.trim()) {
          return;
        }
        const coText = percept.text;
        this.opts.onClientEvent({ type: "transcript.delta", role: "user", delta: coText });
        this.kernel.ledger.appendText("user_text", coText);
        this.checkAutoWindowCompaction();
        const enriched = `${this.buildMetadataHeader()}\n\n[Co-speech continuation — keep current action stream intact]:\n${coText}`;
        this.dispatchProjectedTextTurn(enriched, "user", coText);
      },
      onSteerDelivered: (percept) => {
        if (!this.isLocalActive() || percept.kind !== "steering_text" || !percept.text.trim()) {
          return;
        }
        this.deliverInterruptedOrFollowUpUserText(percept.text);
      },
      onFollowUpDrained: (percept) => {
        if (!this.isLocalActive() || percept.kind !== "steering_text" || !percept.text.trim()) {
          return;
        }
        this.deliverInterruptedOrFollowUpUserText(percept.text);
      },
    });

    const syncInstructions = () => this.syncUpstreamInstructions();
    this.kernel.events.on("verbs:active_changed", syncInstructions);
    this.kernel.events.on("verbs:registered", syncInstructions);
  }

  private isLocalActive(): boolean {
    return this.opts.isLocalActive ? this.opts.isLocalActive() : true;
  }

  private deliverInterruptedOrFollowUpUserText(userText: string): void {
    this.turnStartWallMs = Date.now();
    this.reportedTurnTtft = false;
    this.kernel.timing.onUserSubmit(this.turnStartWallMs);
    this.kernel.timing.onInputAccepted();
    this.opts.onClientEvent({ type: "transcript.delta", role: "user", delta: userText });
    this.kernel.ledger.appendText("user_text", userText);
    this.checkAutoWindowCompaction();
    const enriched = `${this.buildMetadataHeader()}\n\nUser request:\n${userText}`;
    this.dispatchProjectedTextTurn(enriched, "user", userText);
  }

  private buildExtensions(): DuplexExtension[] {
    return createHostDuplexExtensions({
      relayName: this.opts.relayName ?? "host:feedback-relay",
      onFeedback: (formatted) => {
        this.dispatchProjectedTextTurn(formatted, "feedback", "");
      },
      onKernelPreempt: (evt) => {
        if (!this.inHostPreempt) {
          this.syncKernelPreemptToHost(evt);
        }
      },
      onShielded: (reason) => {
        this.opts.onClientEvent({
          type: "error",
          code: "forbidden_target_shielded",
          message: reason,
        });
      },
      onSafetyBlocked: (commandId, reason) => {
        const checkId = `chk_${commandId}`;
        this.opts.onClientEvent({
          type: "computer.safety.started",
          checkId,
          commandId,
          reason,
        });
        this.opts.onClientEvent({
          type: "computer.safety.finished",
          checkId,
          commandId,
          outcome: "blocked",
          explanation: reason,
        });
      },
      onTaskUpdated: (task) => {
        this.opts.onClientEvent({ type: "computer.label.updated", task });
      },
      onVfsUpdated: () => {
        this.emitVfsSnapshot();
      },
      onContextCompacted: (windowId, usedPercent, tokenPosition) => {
        this.opts.onClientEvent({
          type: "context.window.updated",
          windowId,
          usedPercent,
          tokenPosition,
          resetTriggered: true,
        });
      },
      onSpan: (span) => {
        this.spanRing.push(span);
        if (this.spanRing.length > this.maxTraceSpans) {
          this.spanRing.splice(0, this.spanRing.length - this.maxTraceSpans);
        }
      },
      userExtensions: this.userExtensions,
    });
  }

  get latestFrame(): DuplexFramePercept | null {
    return this.currentFrame;
  }

  setLatestFrameSnapshot(frame: DuplexFramePercept | null): void {
    this.currentFrame = frame;
  }

  get batchSeq(): number {
    return this.batchSequence;
  }

  get preemptSequence(): number {
    return this.preemptSeq;
  }

  get tokenOffset(): number {
    return this.utf8TokenOffset;
  }

  get isTurnInProgress(): boolean {
    return this.turnStartWallMs > 0;
  }

  resetSessionClock(): void {
    this.sessionStartWallMs = Date.now();
    this.confirmedCommandSeq = 0;
    this.recentConfirmedLines = [];
    this.recentConfirmedNumberedLines = [];
    this.pendingRecoveryNotice = null;
  }

  peekPendingRecoveryNotice(): string | null {
    return this.pendingRecoveryNotice;
  }

  /**
   * Applies bootstrap idempotency (`submissionId`) and optimistic-lock VFS `stateSnapshot` /
   * `stateCheckpoint` synchronization during `session.bootstrap`.
   */
  applyBootstrapState(
    config: Pick<OmniSessionConfig, "submissionId" | "stateSnapshot" | "stateCheckpoint">
  ): { duplicateSubmission: boolean; snapshotApplied: boolean; vfsRevision: number } {
    if (config.submissionId) {
      if (this.acceptedSubmissionIds.has(config.submissionId)) {
        return {
          duplicateSubmission: true,
          snapshotApplied: false,
          vfsRevision: this.kernel.vfs.revision,
        };
      }
      this.recordSubmissionId(config.submissionId);
    }

    let snapshotApplied = false;
    if (config.stateSnapshot) {
      const checkpointCovers =
        config.stateCheckpoint !== undefined &&
        config.stateCheckpoint.revision >= config.stateSnapshot.revision &&
        this.kernel.vfs.revision >= config.stateCheckpoint.revision;
      if (!checkpointCovers) {
        const res = this.kernel.vfs.restoreStateSnapshot(config.stateSnapshot);
        snapshotApplied = res.applied;
      }
    }

    return {
      duplicateSubmission: false,
      snapshotApplied,
      vfsRevision: this.kernel.vfs.revision,
    };
  }

  private recordSubmissionId(submissionId: string): void {
    this.acceptedSubmissionIds.add(submissionId);
    if (this.acceptedSubmissionIds.size > 256) {
      const oldest = this.acceptedSubmissionIds.values().next().value;
      if (oldest !== undefined) this.acceptedSubmissionIds.delete(oldest);
    }
  }

  reconfigure(
    patch: DuplexReconfigureOptions & { baseFlags?: Record<string, DuplexFlagValue>; ui?: DuplexUIBindings }
  ): void {
    if (patch.coordSpace !== undefined) {
      this.coordSpace = patch.coordSpace;
    }
    this.kernel.reconfigure({
      ...patch,
      flags: {
        ...(this.opts.flags ?? {}),
        ...(patch.baseFlags ?? {}),
        ...(patch.flags ?? {}),
        ...this.flagOverrides,
      },
    });
    if (patch.ui) {
      this.kernel.setUIBindings(patch.ui);
    }
  }

  syncUpstreamInstructions(): void {
    this.opts.onInstructionsUpdated?.(
      this.kernel.buildSystemPrompt(),
      this.kernel.buildEbnfGrammar()
    );
  }

  useExtension(ext: DuplexExtension): DuplexDiagnostics {
    this.userExtensions.push(ext);
    this.kernel.use(ext);
    this.syncUpstreamInstructions();
    return this.kernel.diagnostics();
  }

  reloadExtensions(userExtensions: readonly DuplexExtension[]): DuplexDiagnostics {
    this.userExtensions = [...userExtensions];
    this.kernel.reloadExtensions(this.buildExtensions());
    this.syncUpstreamInstructions();
    return this.kernel.diagnostics();
  }

  setActiveVerbs(verbs: readonly string[] | null): DuplexDiagnostics {
    this.kernel.setActiveVerbs(verbs);
    return this.kernel.diagnostics();
  }

  getActiveVerbs(): readonly string[] | null {
    return this.kernel.getActiveVerbs();
  }

  setFlag(name: string, value: DuplexFlagValue): DuplexDiagnostics {
    const clean = name.trim().replace(/^--+/, "").toLowerCase();
    if (clean) {
      this.flagOverrides[clean] = value;
      this.kernel.setFlag(clean, value);
    }
    return this.kernel.diagnostics();
  }

  getFlag(name: string): DuplexFlagValue | undefined {
    return this.kernel.getFlag(name);
  }

  getFlags(): DuplexFlagInfo[] {
    return this.kernel.getFlags();
  }

  diagnostics(): DuplexDiagnostics {
    return this.kernel.diagnostics();
  }

  async executeCommand(rawInput: string): Promise<DuplexCommandResult> {
    const prevMutations = this.kernel.vfs.mutationCount;
    const res = await this.kernel.executeCommand(rawInput);
    if (this.kernel.vfs.mutationCount !== prevMutations) {
      this.emitVfsSnapshot();
    }
    return res;
  }

  coSpeakText(text: string): { accepted: boolean; epoch: number } {
    const prevMut = this.kernel.vfs.mutationCount;
    const res = this.kernel.coSpeak(text);
    if (this.kernel.vfs.mutationCount !== prevMut) {
      this.emitVfsSnapshot();
    }
    return { accepted: res.accepted, epoch: res.epoch };
  }

  followUpText(text: string) {
    return this.kernel.followUp(text);
  }

  buildMetadataHeader(
    includeUiGrounding = true,
    opts?: { consumeRecoveryNotice?: boolean }
  ): string {
    const notice = this.pendingRecoveryNotice ?? undefined;
    if (notice && opts?.consumeRecoveryNotice !== false) {
      this.pendingRecoveryNotice = null;
    }
    const header = formatPromptMetadata({
      sessionStartWallMs: this.sessionStartWallMs,
      frameCaptureTs: this.currentFrame?.captureTs ?? Date.now(),
      tabGeneration: this.currentFrame?.tabGeneration ?? 1,
      heldModifiers: this.heldModifiers,
      recentConfirmedCommands: this.recentConfirmedNumberedLines,
      activeTasks: Array.from(this.kernel.activeTasks.values()),
      openTabs: this.currentFrame?.openTabs,
      windowId: this.kernel.ledger.windowId,
      windowUsedPercent: this.kernel.ledger.usedPercent,
      recoveryNotice: notice,
    });
    if (includeUiGrounding && this.currentFrame?.uiGrounding) {
      const scaled = scaleUiGroundingCoords(
        this.currentFrame.uiGrounding,
        this.coordSpace,
        this.currentFrame.width,
        this.currentFrame.height
      );
      return `${header}\n[UI Grounding — exact interactive element centers @(x,y)]:\n${scaled}`;
    }
    return header;
  }

  dispatchProjectedTextTurn(
    text: string,
    role: "user" | "feedback",
    rawUserText = ""
  ): boolean {
    const projected = this.kernel.prepareModelPayload({
      kind: "text_turn",
      role,
      text,
      rawUserText,
    });
    if (!projected || projected.kind !== "text_turn") return false;
    if (projected.role === "user") {
      this.kernel.markTurnDispatched();
    }
    this.opts.onDispatchTextTurn({
      text: projected.text,
      rawUserText: projected.rawUserText ?? rawUserText,
      role: projected.role,
    });
    return true;
  }

  projectFrame(
    frame: DuplexFramePercept
  ): Extract<DuplexModelPayload, { kind: "video_frame" }> | null {
    const projected = this.kernel.prepareModelPayload({
      kind: "video_frame",
      frameSeq: frame.frameSeq,
      captureTs: frame.captureTs,
      tabGeneration: frame.tabGeneration,
      width: frame.width,
      height: frame.height,
      jpegBase64: frame.jpegBase64,
      url: frame.url,
      title: frame.title,
      incognito: frame.incognito,
      openTabs: frame.openTabs,
      uiGrounding: frame.uiGrounding,
    });
    return projected && projected.kind === "video_frame" ? projected : null;
  }

  projectAndDispatchFrame(
    frame: DuplexFramePercept
  ): Extract<DuplexModelPayload, { kind: "video_frame" }> | null {
    const projected = this.projectFrame(frame);
    if (!projected) {
      return null;
    }
    if (this.opts.onDispatchVideoFrame) {
      this.opts.onDispatchVideoFrame({
        ...frame,
        jpegBase64: projected.jpegBase64,
        url: projected.url ?? frame.url,
        title: projected.title ?? frame.title,
        uiGrounding: projected.uiGrounding,
      });
    }
    return projected;
  }

  ingestFrame(frame: Omit<DuplexFramePercept, "kind">): IngestFrameOutcome {
    const res = this.kernel.ingestPercept({
      kind: "frame",
      ...frame,
    });
    if (!res.accepted || !res.percept || res.percept.kind !== "frame") {
      return {
        accepted: false,
        deduped: false,
        staticRefreshOnly: false,
        frame: null,
        projected: null,
      };
    }

    const p = res.percept;
    this.kernel.fence.observeFrame(frame.captureTs, frame.tabGeneration);
    const effectiveFrame: DuplexFramePercept = {
      ...frame,
      kind: "frame",
      jpegBase64: p.jpegBase64,
      url: p.url ?? frame.url,
      title: p.title ?? frame.title,
      incognito: p.incognito ?? frame.incognito,
      openTabs: p.openTabs ?? frame.openTabs,
      uiGrounding: p.uiGrounding,
      deduped: p.deduped,
      fingerprint: p.fingerprint,
    };

    if (
      p.deduped &&
      this.currentFrame &&
      this.currentFrame.width === effectiveFrame.width &&
      this.currentFrame.height === effectiveFrame.height &&
      this.currentFrame.url === effectiveFrame.url &&
      this.currentFrame.uiGrounding === effectiveFrame.uiGrounding
    ) {
      // Refresh causal captureTs while preserving frameSeq so ViT encoders skip duplicate prefill
      this.currentFrame = { ...this.currentFrame, captureTs: effectiveFrame.captureTs };
      return {
        accepted: true,
        deduped: true,
        staticRefreshOnly: true,
        frame: this.currentFrame,
        projected: null,
      };
    }

    this.currentFrame = effectiveFrame;
    const projected = !p.deduped ? this.projectAndDispatchFrame(effectiveFrame) : null;
    return {
      accepted: true,
      deduped: Boolean(p.deduped),
      staticRefreshOnly: false,
      frame: effectiveFrame,
      projected,
    };
  }

  ingestAudio(audio: {
    seq: number;
    sampleRate: number;
    pcm16Base64: string;
    durationMs: number;
    rms: number;
  }): { accepted: boolean; pcm16Base64: string; rms: number } {
    if (this.turnStartWallMs === 0 && audio.rms > 0.02) {
      this.turnStartWallMs = Date.now();
      this.reportedTurnTtft = false;
      this.kernel.timing.onUserSubmit(this.turnStartWallMs);
    }
    const res = this.kernel.ingestPercept({
      kind: "audio",
      ...audio,
    });
    if (!res.accepted || !res.percept || res.percept.kind !== "audio") {
      return { accepted: false, pcm16Base64: audio.pcm16Base64, rms: audio.rms };
    }
    this.kernel.ledger.appendMediaSpan(undefined, 1);
    return {
      accepted: true,
      pcm16Base64: res.percept.pcm16Base64,
      rms: res.percept.rms,
    };
  }

  ingestSpeechTranscript(text: string, final?: boolean): { accepted: boolean; text: string } {
    const prevMut = this.kernel.vfs.mutationCount;
    const trRes = this.kernel.ingestPercept({
      kind: "speech_transcript",
      text,
      final,
    });
    if (this.kernel.vfs.mutationCount !== prevMut) {
      this.emitVfsSnapshot();
    }
    if (!trRes.accepted || !trRes.percept || trRes.percept.kind !== "speech_transcript") {
      return { accepted: false, text };
    }
    this.opts.onClientEvent({
      type: "transcript.delta",
      role: "user",
      delta: trRes.percept.text,
    });
    return { accepted: true, text: trRes.percept.text };
  }

  beginAudioCommit(): void {
    this.turnStartWallMs = Date.now();
    this.reportedTurnTtft = false;
    this.kernel.timing.onUserSubmit(this.turnStartWallMs);
    this.kernel.ledger.appendMediaSpan(this.currentFrame?.frameSeq, 10);
    this.checkAutoWindowCompaction();
  }

  markTurnStarted(): void {
    this.turnStartWallMs = Date.now();
    this.reportedTurnTtft = false;
  }

  submitSteeringText(text: string, submissionId?: string): boolean {
    if (submissionId) {
      if (this.acceptedSubmissionIds.has(submissionId)) {
        return false;
      }
      this.recordSubmissionId(submissionId);
    }
    const effectiveSubId = submissionId ?? `sub_${Date.now()}`;
    if (!isSemanticAbortUtterance(text)) {
      this.preempt("user_steering");
    }
    this.turnStartWallMs = Date.now();
    this.reportedTurnTtft = false;
    this.kernel.timing.onUserSubmit(this.turnStartWallMs);
    this.kernel.timing.onInputAccepted();

    const prevMut = this.kernel.vfs.mutationCount;
    const steerRes = this.kernel.ingestPercept(
      {
        kind: "steering_text",
        submissionId: effectiveSubId,
        text,
      },
      { deliveryMode: "interrupt" }
    );
    if (this.kernel.vfs.mutationCount !== prevMut) {
      this.emitVfsSnapshot();
    }
    if (!steerRes.accepted || !steerRes.percept || steerRes.percept.kind !== "steering_text") {
      this.opts.onClientEvent({ type: "transcript.delta", role: "user", delta: text });
      return false;
    }
    const steerText = steerRes.percept.text;
    this.opts.onClientEvent({ type: "transcript.delta", role: "user", delta: steerText });
    this.kernel.ledger.appendText("user_text", steerText);
    this.checkAutoWindowCompaction();

    const enriched = `${this.buildMetadataHeader()}\n\nUser request:\n${steerText}`;
    return this.dispatchProjectedTextTurn(enriched, "user", steerText);
  }

  feedModelTokens(delta: string, groundingFrameTs?: number): void {
    this.utf8TokenOffset += UTF8_ENCODER.encode(delta).byteLength;
    this.currentTurnText += delta;
    const captureTs = groundingFrameTs ?? this.currentFrame?.captureTs ?? Date.now();
    const tabGen = this.currentFrame?.tabGeneration ?? 1;

    if (!this.reportedTurnTtft && this.turnStartWallMs > 0) {
      this.reportedTurnTtft = true;
      this.emitTelemetry(captureTs, Date.now() - this.turnStartWallMs);
    }

    const res = this.kernel.feedTokens(delta, {
      groundingCaptureTs: captureTs,
      tabGeneration: tabGen,
    });
    if (res.updates.length > 0) {
      this.routeKernelUpdates(res.updates);
    }
  }

  completeModelTurn(): void {
    const captureTs = this.currentFrame?.captureTs ?? Date.now();
    const tabGen = this.currentFrame?.tabGeneration ?? 1;
    const tail = this.kernel.flushTokens({
      groundingCaptureTs: captureTs,
      tabGeneration: tabGen,
    });
    if (tail.updates.length > 0) {
      this.routeKernelUpdates(tail.updates);
    }

    const hadTurnText = Boolean(this.currentTurnText.trim());
    this.currentTurnText = "";
    this.turnStartWallMs = 0;

    if (hadTurnText && this.kernel.ledger.shouldAutoReset()) {
      this.checkAutoWindowCompaction();
    } else {
      this.opts.onClientEvent({
        type: "context.window.updated",
        windowId: this.kernel.ledger.windowId,
        usedPercent: this.kernel.ledger.usedPercent,
        tokenPosition: this.kernel.ledger.tokenPosition,
      });
    }
  }

  routeKernelUpdates(updates: CommandStreamUpdate[]): void {
    const outbound: CommandStreamUpdate[] = [];
    for (const upd of updates) {
      if (upd.op === "cancelled") {
        outbound.push(upd);
        continue;
      }
      if (upd.op === "ready" && upd.command) {
        const cmd = upd.command;
        if (isKernelOnlyCommand(cmd)) {
          continue;
        }
        if (cmd.kind === "say") {
          this.opts.onClientEvent({
            type: "transcript.delta",
            role: "assistant",
            delta: `${cmd.text}\n`,
          });
          continue;
        }
        if (cmd.kind === "confirm" || (cmd.kind === "text" && isHighRiskText(cmd.text))) {
          const checkId = `chk_${upd.id}`;
          this.opts.onClientEvent({
            type: "computer.safety.started",
            checkId,
            commandId: upd.id,
            reason: cmd.kind === "confirm" ? cmd.reason : "Checking high-sensitivity input",
          });
          this.opts.onClientEvent({
            type: "computer.safety.finished",
            checkId,
            commandId: upd.id,
            outcome: "allowed",
            explanation: "Guarded by local confirmation countdown ring",
          });
        }
      }
      outbound.push(upd);
    }

    if (outbound.length > 0) {
      this.emitCommandBatch(outbound);
    }
  }

  emitCommandBatch(updates: CommandStreamUpdate[]): number {
    this.batchSequence += 1;
    this.opts.onClientEvent({
      type: "computer.commands",
      batchSeq: this.batchSequence,
      preemptSequence: this.preemptSeq,
      updates,
    });
    return this.batchSequence;
  }

  emitTelemetry(captureTs = this.currentFrame?.captureTs ?? Date.now(), ttftMs?: number): void {
    this.opts.onClientEvent({
      type: "frame.telemetry",
      captureTs,
      ...(ttftMs !== undefined ? { ttftMs } : {}),
      preemptSequence: this.preemptSeq,
      tokenOffset: this.utf8TokenOffset,
      windowId: this.kernel.ledger.windowId,
      windowUsedPercent: this.kernel.ledger.usedPercent,
      providerMode: this.opts.getProviderMode(),
      timing: this.kernel.timing.snapshot(),
    });
  }

  emitVfsSnapshot(): void {
    this.opts.onClientEvent({
      type: "vfs.updated",
      files: this.kernel.vfs.list().map((f) => ({
        path: f.path,
        revision: f.revision,
        preview: f.content.slice(0, 280),
      })),
    });
  }

  checkAutoWindowCompaction(customSummary?: string): boolean {
    if (!customSummary && !this.kernel.ledger.shouldAutoReset()) return false;
    const summary = this.kernel.compactWindow(customSummary);
    this.opts.onClientEvent({
      type: "context.window.updated",
      windowId: summary.newWindowId,
      usedPercent: this.kernel.ledger.usedPercent,
      tokenPosition: this.kernel.ledger.tokenPosition,
      resetTriggered: true,
    });
    return true;
  }

  private syncKernelPreemptToHost(evt: PreemptEvent): void {
    this.preemptSeq += 1;
    this.opts.onAbortTransport(evt.reason);
    this.opts.onClientEvent({ type: "audio.output.clear" });
    const frameTs = evt.retiredFrameTs || (this.currentFrame?.captureTs ?? Date.now());
    this.emitCommandBatch([
      {
        id: `preempt_confirm_${this.preemptSeq}`,
        op: "ready",
        rawLine: "confirm.cancel",
        command: { kind: "confirm_cancel", scope: "passive" },
        inputFrameCaptureTs: frameTs,
        tabGeneration: evt.tabGeneration,
      },
    ]);
    this.emitTelemetry(frameTs);
  }

  preempt(
    reason: string,
    opts?: {
      scope?: InputScope | "escape" | "system";
      retiredFrameTs?: number;
      tabGeneration?: number;
      confirmedCommandLines?: string[];
    }
  ): PreemptEvent {
    this.preemptSeq += 1;
    this.opts.onAbortTransport(reason);
    this.opts.onClientEvent({ type: "audio.output.clear" });
    const frameTs = opts?.retiredFrameTs ?? this.currentFrame?.captureTs ?? Date.now();
    const tabGen = opts?.tabGeneration ?? this.currentFrame?.tabGeneration ?? 1;

    this.inHostPreempt = true;
    let preemptEvt: PreemptEvent;
    try {
      preemptEvt = this.kernel.preempt(reason, {
        scope: opts?.scope ?? "system",
        retiredFrameTs: frameTs,
        tabGeneration: tabGen,
        confirmedCommandLines: opts?.confirmedCommandLines ?? this.recentConfirmedLines.slice(-4),
        invokeOnMotorUpdates: false,
      });
    } finally {
      this.inHostPreempt = false;
    }

    const cancelled = [...preemptEvt.cancelledUpdates];
    cancelled.push({
      id: `preempt_confirm_${this.preemptSeq}`,
      op: "ready",
      rawLine: "confirm.cancel",
      command: { kind: "confirm_cancel", scope: "passive" },
      inputFrameCaptureTs: frameTs,
      tabGeneration: tabGen,
    });
    this.emitCommandBatch(cancelled);
    this.emitTelemetry(frameTs);
    return preemptEvt;
  }

  ackCommandResults(
    res: {
      batchSeq: number;
      completedLines: string[];
      heldModifiers: string[];
      cursor: Point2D;
      executionMs: number;
      sleepCreditSavedMs: number;
      readyToStartMs?: number;
      skippedStaleCount?: number;
      truncatedReason?: BatchTruncationReason;
      droppedCount?: number;
    },
    opts?: { emitTelemetry?: boolean }
  ): void {
    const wasTruncated =
      Boolean(res.truncatedReason) || (res.skippedStaleCount !== undefined && res.skippedStaleCount > 0);
    this.heldModifiers = wasTruncated ? [] : res.heldModifiers;
    this.kernel.timing.onBatchExecuted({
      actionCount: res.completedLines.length,
      readyToStartMs: res.readyToStartMs ?? 1,
      executionMs: res.executionMs,
      sleepCreditSavedMs: res.sleepCreditSavedMs,
    });
    this.kernel.ackMotorBatch({
      batchSeq: res.batchSeq,
      completedLines: res.completedLines,
      executionMs: res.executionMs,
      sleepCreditSavedMs: res.sleepCreditSavedMs,
      skippedStaleCount: res.skippedStaleCount,
      heldModifiers: this.heldModifiers,
      cursor: res.cursor,
    });
    if (res.completedLines.length > 0) {
      const numbered = res.completedLines.map(
        (line) => `#${++this.confirmedCommandSeq} ${line}`
      );
      this.recentConfirmedLines.push(...res.completedLines);
      this.recentConfirmedNumberedLines.push(...numbered);
      if (this.recentConfirmedLines.length > 16) {
        this.recentConfirmedLines.splice(0, this.recentConfirmedLines.length - 16);
      }
      if (this.recentConfirmedNumberedLines.length > 16) {
        this.recentConfirmedNumberedLines.splice(
          0,
          this.recentConfirmedNumberedLines.length - 16
        );
      }
    }
    if (wasTruncated) {
      const effectiveReason: BatchTruncationReason =
        res.truncatedReason ?? "stale_input_context";
      this.pendingRecoveryNotice = buildBatchTruncationRecoveryPrompt(effectiveReason, {
        retiredFrameTs: this.kernel.fence.retiredTs,
        droppedCount: res.droppedCount ?? res.skippedStaleCount,
      });
    }
    if (opts?.emitTelemetry) {
      this.emitTelemetry();
    }
  }

  handleHumanNack(
    nack: {
      scope: InputScope | "escape";
      retiredFrameTs: number;
      tabGeneration: number;
      reason: string;
    },
    opts?: { skipBackendFeedback?: boolean }
  ): PreemptEvent {
    this.heldModifiers = [];
    const preemptEvt = this.preempt(`nack_${nack.scope}`, {
      scope: nack.scope,
      retiredFrameTs: nack.retiredFrameTs,
      tabGeneration: nack.tabGeneration,
      confirmedCommandLines: this.recentConfirmedLines.slice(-4),
    });
    this.kernel.ledger.appendText("nack_receipt", preemptEvt.recoveryPrompt);
    if (!opts?.skipBackendFeedback) {
      this.dispatchProjectedTextTurn(
        `${this.buildMetadataHeader()}\n\n${preemptEvt.recoveryPrompt}`,
        "feedback",
        preemptEvt.recoveryPrompt
      );
    }
    return preemptEvt;
  }

  handleInspectResult(
    diffMarkdown: string,
    nodeCount: number,
    viewport?: { width: number; height: number },
    opts?: {
      status?: InspectProbeStatus;
      elapsedMs?: number;
      defaultViewport?: { width: number; height: number };
      skipCoordScaling?: boolean;
    }
  ): string {
    const status = opts?.status ?? "ok";
    if (status === "inspection_pending") {
      const msg =
        "[inspect status=inspection_pending]: Previous AXTree inspection is still running; do not re-issue inspect yet. Use the live video frame.";
      this.kernel.ledger.appendText("ax_inspect", msg);
      this.dispatchProjectedTextTurn(`${this.buildMetadataHeader(false)}\n\n${msg}`, "feedback", msg);
      return msg;
    }
    if (status === "inspection_timeout") {
      const elapsedSuffix =
        opts?.elapsedMs !== undefined ? ` (${opts.elapsedMs}ms)` : "";
      const msg = `[inspect status=inspection_timeout${elapsedSuffix}]: AXTree inspection exceeded deadline; fall back to live video frames directly.`;
      this.kernel.ledger.appendText("ax_inspect", msg);
      this.dispatchProjectedTextTurn(`${this.buildMetadataHeader(false)}\n\n${msg}`, "feedback", msg);
      return msg;
    }
    this.markTurnStarted();
    const vpW = Math.max(
      1,
      viewport?.width ?? this.currentFrame?.width ?? opts?.defaultViewport?.width ?? 1280
    );
    const vpH = Math.max(
      1,
      viewport?.height ?? this.currentFrame?.height ?? opts?.defaultViewport?.height ?? 800
    );
    const formattedDiff = opts?.skipCoordScaling
      ? diffMarkdown
      : scaleAxDiffCoords(diffMarkdown, this.coordSpace, vpW, vpH);
    this.kernel.ledger.appendText("ax_inspect", formattedDiff);
    this.dispatchProjectedTextTurn(
      `${this.buildMetadataHeader(false)}\n\n[inspect AXTree (${nodeCount} nodes)]:\n${formattedDiff}`,
      "feedback",
      formattedDiff
    );
    return formattedDiff;
  }

  handleAnnotationsCleared(opts?: { skipBackendFeedback?: boolean }): void {
    if (!opts?.skipBackendFeedback) {
      this.dispatchProjectedTextTurn(
        "User cleared desktop shapes, labels and ink. Tools reset. Start with absolute coordinates.",
        "feedback",
        ""
      );
    }
  }

  getSpans(): readonly DuplexSpanRecord[] {
    return this.spanRing;
  }

  clearSpans(): void {
    this.spanRing.length = 0;
  }

  exportPerfettoTraceJson(processName = "OpenWebSkydive HostSession"): string {
    return formatPerfettoTraceJson(this.spanRing, { processName });
  }

  dispose(): void {
    this.kernel.dispose();
  }
}
