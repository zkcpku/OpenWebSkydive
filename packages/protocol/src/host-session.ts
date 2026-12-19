import {
  formatPerfettoTraceJson,
  type DuplexCommandResult,
  type DuplexFlagInfo,
  type DuplexFlagValue,
  type DuplexModelState,
  type DuplexModelSwitchPatch,
  type DuplexReasoningEffort,
  type DuplexShortcutInfo,
  type DuplexShortcutResult,
  type DuplexSpanRecord,
  type DuplexUIBindings,
  type VerbMaskDelta,
  type VerbMaskRule,
} from "@openskydive/duplex-core";
import type { DuplexProviderPort } from "@openskydive/stream";
import { isSemanticAbortUtterance } from "./co-speech.js";
import {
  DuplexAgent,
  isHighRiskText,
  isHostEffectCommand,
  type AsyncDuplexExtension,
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
  ClientCapabilityFlags,
  CommandStreamUpdate,
  CoordinateSpace,
  CursorSpeedPreset,
  GatewayToClientEvent,
  InputScope,
  InspectProbeStatus,
  OmniSessionConfig,
  Point2D,
  ReasoningEffort,
  ToolReceiptPayload,
} from "./events.js";
import {
  buildBatchTruncationRecoveryPrompt,
  formatPromptMetadata,
  scaleAxDiffCoords,
  scaleUiGroundingCoords,
} from "./prompt.js";

const UTF8_ENCODER = new TextEncoder();

export interface DispatchedTextTurn {
  /** Combined legacy text (`ephemeralTail + cleanText`) for backward-compatible string listeners. */
  text: string;
  /** Pure KV-cacheable turn body persisted in append-only history (`0` timestamp/grounding churn). */
  cleanText: string;
  /** Transient per-frame `PromptMetadata` + `[UI Grounding]` attached ONLY to live wire tail. */
  ephemeralTail?: string;
  rawUserText: string;
  role: "user" | "feedback";
}

export interface HostInstructionUpdate {
  fullPrompt: string;
  ebnfGrammar: string;
  deltaNotice?: string;
}

export interface HostWindowCompactedEvent {
  previousWindowId: number;
  windowId: number;
  carriedSummary: string;
  stateDigest: string;
  warmupFrame: DuplexFramePercept | null;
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
  capabilities?: ClientCapabilityFlags;
  customInstructions?: string;
  flags?: Record<string, DuplexFlagValue>;
  ui?: DuplexUIBindings;
  initialEntriesJsonl?: string;
  userExtensions?: ReadonlyArray<DuplexExtension | AsyncDuplexExtension>;
  extensionHostBindings?: Record<string, unknown>;
  /** Maximum causal spans retained in the in-memory Perfetto ring buffer (default: `512`). */
  maxTraceSpans?: number;
  /** Returns `false` when the host delegates events over an external bridge (e.g. `gateway-bridge` mode). */
  isLocalActive?: () => boolean;
  /** Current provider label reported in `frame.telemetry` events (`"mock"`, `"vllm-omni-duplex"`, etc.). */
  getProviderMode: () => string;
  /** Emits a `GatewayToClientEvent` to the connected client WS or browser side panel. */
  onClientEvent: (evt: GatewayToClientEvent) => void;
  /**
   * Optional live `DuplexProviderPort` getter (`@openskydive/stream`).
   * When supplied, `HostSessionCoordinator` binds `pushTurn`, `pushVideoFrame`, `interrupt`,
   * `updateSessionInstructions`, `resetWindow`, and `notifyActuation` automatically without
   * duplicating transport callback glue across hosts.
   */
  getTransportPort?: () => DuplexProviderPort | null | undefined;
  /** Initial model metadata exposed on `ctx.getModel()` and `diagnostics().model`. */
  initialModel?: DuplexModelState;
  /** Optional host callback invoked on `ctx.setModel(...)` / `/model` to hot-swap active transport. */
  onSwitchModel?: (
    patch: DuplexModelSwitchPatch,
    nextState: DuplexModelState,
    source: string
  ) => Promise<DuplexModelState | void> | DuplexModelState | void;
  /** Forwards a projected `text_turn` (`user` or `feedback`) to the active upstream model backend. */
  onDispatchTextTurn?: (turn: DispatchedTextTurn) => void;
  /** Forwards a projected `video_frame` to the active upstream model backend. */
  onDispatchVideoFrame?: (frame: DuplexFramePercept) => void;
  /** Cancels in-flight upstream model generation / buffered audio when preempted. */
  onAbortTransport?: (reason: string) => void;
  /** Notifies the upstream backend when active verbs, extensions, or system prompt change live. */
  onInstructionsUpdated?: (
    systemPrompt: string,
    ebnfGrammar: string,
    update: HostInstructionUpdate
  ) => void;
  /** Notifies the upstream backend when `/compact` or `context.new` rotates the active window. */
  onWindowCompacted?: (event: HostWindowCompactedEvent) => void;
  /** Signals physical motor actuation so cascaded frame loops respect the post-click quiet period. */
  onMotorActuated?: (kind: "click" | "type" | "scroll" | "other") => void;
}

export interface IngestFrameOutcome {
  accepted: boolean;
  deduped: boolean;
  staticRefreshOnly: boolean;
  frame: DuplexFramePercept | null;
  projected: Extract<DuplexModelPayload, { kind: "video_frame" }> | null;
}

interface PendingConfirmGate {
  commandId: string;
  rawLine?: string;
  reason: string;
  x: number;
  y: number;
  startedAtMs: number;
  epoch: number;
}

/**
 * Isomorphic Host Session Coordinator (`@openskydive/protocol`).
 *
 * Shared identically by `SkydiveGatewaySession` (`omni-gateway`) and `BrowserOmniRuntime`
 * (`chrome-extension`), enforcing:
 *   - Clean separation of KV-cacheable `cleanText` vs zero-history `ephemeralTail`
 *   - Closed-loop `ToolReceipt` (`confirm` `confirmed`/`review_cancelled` + `inspect`)
 *   - Real EWMA round-trip latency measurement (`rttMs`)
 *   - Live provider window resets on `/compact` & `context.new`
 */
export class HostSessionCoordinator {
  readonly kernel: DuplexAgent;
  private readonly opts: HostSessionCoordinatorOptions;
  private userExtensions: Array<DuplexExtension | AsyncDuplexExtension>;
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
  private readonly batchDispatchedWallMs = new Map<number, number>();
  private readonly pendingConfirmGates = new Map<string, PendingConfirmGate>();
  private smoothedRttMs = 45;
  private modelState: DuplexModelState;

  constructor(opts: HostSessionCoordinatorOptions) {
    this.opts = opts;
    this.coordSpace = opts.coordSpace ?? "pixel";
    this.userExtensions = [...(opts.userExtensions ?? [])];
    this.maxTraceSpans = Math.max(16, opts.maxTraceSpans ?? 512);
    this.modelState = {
      provider: opts.initialModel?.provider ?? opts.getProviderMode(),
      ...(opts.initialModel?.model !== undefined ? { model: opts.initialModel.model } : {}),
      ...(opts.initialModel?.endpoint !== undefined ? { endpoint: opts.initialModel.endpoint } : {}),
      reasoningEffort: opts.initialModel?.reasoningEffort ?? opts.reasoningEffort,
    };

    this.kernel = new DuplexAgent({
      idPrefix: opts.idPrefix ?? "act",
      coordSpace: this.coordSpace,
      viewportWidth: opts.viewportWidth ?? 1280,
      viewportHeight: opts.viewportHeight ?? 800,
      instantTyping: opts.instantTyping !== false,
      cursorPreset: opts.cursorPreset,
      reasoningEffort: opts.reasoningEffort,
      capabilities: opts.capabilities,
      customInstructions: opts.customInstructions,
      flags: { ...(opts.flags ?? {}) },
      ui: opts.ui,
      initialModel: this.modelState,
      modelController: {
        getModelState: () => ({
          ...this.modelState,
          provider: this.modelState.provider ?? this.opts.getProviderMode(),
        }),
        setModel: async (patch, source) => {
          const candidate: DuplexModelState = {
            ...this.modelState,
            ...(patch.provider !== undefined ? { provider: patch.provider } : {}),
            ...(patch.model !== undefined ? { model: patch.model } : {}),
            ...(patch.endpoint !== undefined ? { endpoint: patch.endpoint } : {}),
            ...(patch.reasoningEffort !== undefined
              ? { reasoningEffort: patch.reasoningEffort }
              : {}),
          };
          if (patch.reasoningEffort !== undefined) {
            this.kernel.reconfigure({
              reasoningEffort: patch.reasoningEffort as ReasoningEffort,
            });
          }
          const switched = await this.opts.onSwitchModel?.(patch, candidate, source);
          this.modelState = switched ? { ...candidate, ...switched } : candidate;
          if (!patch.provider && !patch.model && !patch.endpoint && patch.reasoningEffort !== undefined) {
            this.syncUpstreamInstructions(`[Reasoning effort updated: ${patch.reasoningEffort}]`);
          }
          return { ...this.modelState };
        },
      },
      initialEntriesJsonl: opts.initialEntriesJsonl,
      extensions: this.buildExtensions(),
      extensionHostBindings: opts.extensionHostBindings,
      onThinkingDelta: (delta) =>
        this.opts.onClientEvent({ type: "transcript.delta", role: "thinking", delta }),
      onMotorUpdates: (updates) => this.routeKernelUpdates(updates),
      onCustomVerbCompleted: (verb, rawLine) => {
        this.recordConfirmedLines([rawLine?.trim() || verb]);
      },
      onCoSpeakDelivered: (percept) => {
        if (!this.isLocalActive() || percept.kind !== "steering_text" || !percept.text.trim()) {
          return;
        }
        const coText = percept.text;
        this.opts.onClientEvent({ type: "transcript.delta", role: "user", delta: coText });
        this.kernel.ledger.appendText("user_text", coText, this.kernel.epoch);
        this.checkAutoWindowCompaction();
        const cleanBody = `[Co-speech continuation — keep current action stream intact]:\n${coText}`;
        this.dispatchProjectedTextTurn(cleanBody, "user", coText, this.buildMetadataHeader());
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

    this.kernel.events.on<VerbMaskDelta>("verbs:active_changed", (delta) => {
      const parts: string[] = [];
      if (delta.addedVerbs.length > 0) {
        parts.push(`+${delta.addedVerbs.join(", +")}`);
      }
      if (delta.removedVerbs.length > 0) {
        parts.push(`-${delta.removedVerbs.join(", -")}`);
      }
      const deltaNotice =
        parts.length > 0 ? `[Active verbs updated: ${parts.join("; ")}]` : undefined;
      this.syncUpstreamInstructions(deltaNotice);
    });
    this.kernel.events.on<{ verb: string }>("verbs:registered", ({ verb }) => {
      this.syncUpstreamInstructions(`[New DSL verb unlocked: ${verb}]`);
    });
    this.kernel.events.on<{
      previousWindowId: number;
      newWindowId: number;
      carriedSummary: string;
    }>("window:compacted", (summary) => {
      this.deliverWindowCompacted({
        previousWindowId: summary.previousWindowId,
        windowId: summary.newWindowId,
        carriedSummary: summary.carriedSummary,
        stateDigest: this.kernel.vfs.snapshotDigest(),
        warmupFrame: this.currentFrame,
      });
    });
  }

  private deliverTextTurn(turn: DispatchedTextTurn): void {
    if (this.opts.onDispatchTextTurn) {
      this.opts.onDispatchTextTurn(turn);
      return;
    }
    const port = this.opts.getTransportPort?.();
    if (!port) return;
    if (port.pushTurn) {
      port.pushTurn({
        role: turn.role,
        cleanText: turn.cleanText,
        ephemeralTail: turn.ephemeralTail,
      });
    } else {
      port.pushTextTurn(turn.text, turn.role, turn.ephemeralTail);
    }
  }

  private deliverVideoFrame(frame: DuplexFramePercept): void {
    if (this.opts.onDispatchVideoFrame) {
      this.opts.onDispatchVideoFrame(frame);
      return;
    }
    this.opts.getTransportPort?.()?.pushVideoFrame({
      frameSeq: frame.frameSeq,
      captureTs: frame.captureTs,
      tabGeneration: frame.tabGeneration,
      width: frame.width,
      height: frame.height,
      jpegBase64: frame.jpegBase64,
      url: frame.url,
      title: frame.title,
      uiGrounding: frame.uiGrounding,
      fingerprint: frame.fingerprint,
      deduped: frame.deduped,
    });
  }

  private deliverAbortTransport(reason: string): void {
    if (this.opts.onAbortTransport) {
      this.opts.onAbortTransport(reason);
      return;
    }
    this.opts.getTransportPort?.()?.interrupt(reason);
  }

  private deliverInstructionsUpdated(
    fullPrompt: string,
    ebnfGrammar: string,
    update: HostInstructionUpdate
  ): void {
    if (this.opts.onInstructionsUpdated) {
      this.opts.onInstructionsUpdated(fullPrompt, ebnfGrammar, update);
      return;
    }
    this.opts.getTransportPort?.()?.updateSessionInstructions?.(update, ebnfGrammar);
  }

  private deliverWindowCompacted(evt: HostWindowCompactedEvent): void {
    if (this.opts.onWindowCompacted) {
      this.opts.onWindowCompacted(evt);
      return;
    }
    this.opts.getTransportPort?.()?.resetWindow?.({
      windowId: evt.windowId,
      carriedSummary: evt.carriedSummary,
      stateDigest: evt.stateDigest,
      warmupFrame: evt.warmupFrame,
    });
  }

  private deliverMotorActuated(kind: "click" | "type" | "scroll" | "other"): void {
    if (this.opts.onMotorActuated) {
      this.opts.onMotorActuated(kind);
      return;
    }
    this.opts.getTransportPort?.()?.notifyActuation?.(kind);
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
    this.kernel.ledger.appendText("user_text", userText, this.kernel.epoch);
    this.checkAutoWindowCompaction();
    const cleanBody = `User request:\n${userText}`;
    this.dispatchProjectedTextTurn(cleanBody, "user", userText, this.buildMetadataHeader());
  }

  private buildExtensions(): Array<DuplexExtension | AsyncDuplexExtension> {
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

  get rttMs(): number {
    return Math.round(this.smoothedRttMs);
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
    this.batchDispatchedWallMs.clear();
    this.pendingConfirmGates.clear();
  }

  peekPendingRecoveryNotice(): string | null {
    return this.pendingRecoveryNotice;
  }

  /**
   * Pulls a fresh projected `ephemeralTail` (`PromptMetadata` + optional `[UI Grounding]`)
   * for autonomous video/audio micro-steps in `@openskydive/stream` providers.
   */
  pullEphemeralTail(includeUiGrounding = true): string | undefined {
    const rawHeader = this.buildMetadataHeader(includeUiGrounding);
    const projected = this.kernel.prepareModelPayload({
      kind: "text_turn",
      role: "feedback",
      text: "",
      ephemeralTail: rawHeader,
    });
    return projected?.kind === "text_turn" ? projected.ephemeralTail : rawHeader;
  }

  /**
   * Applies bootstrap idempotency (`submissionId`) and optimistic-lock VFS + `activeTasks`
   * `stateSnapshot` / `stateCheckpoint` synchronization during `session.bootstrap`.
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
        const res = this.kernel.vfs.restoreStateSnapshot(config.stateSnapshot, {
          activeTasks: this.kernel.activeTasks,
        });
        snapshotApplied = res.applied;
        if (snapshotApplied) {
          this.emitVfsSnapshot();
          for (const task of this.kernel.activeTasks.values()) {
            this.opts.onClientEvent({ type: "computer.label.updated", task });
          }
        }
      }
    }

    return {
      duplicateSubmission: false,
      snapshotApplied,
      vfsRevision: this.kernel.vfs.revision,
    };
  }

  exportWorkspaceSnapshot() {
    return this.kernel.vfs.exportStateSnapshot(this.kernel.activeTasks.values());
  }

  private recordSubmissionId(submissionId: string): void {
    this.acceptedSubmissionIds.add(submissionId);
    if (this.acceptedSubmissionIds.size > 256) {
      const oldest = this.acceptedSubmissionIds.values().next().value;
      if (oldest !== undefined) this.acceptedSubmissionIds.delete(oldest);
    }
  }

  private recordConfirmedLines(lines: readonly string[]): void {
    if (lines.length === 0) return;
    const numbered = lines.map((line) => `#${++this.confirmedCommandSeq} ${line}`);
    this.recentConfirmedLines.push(...lines);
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

  reconfigure(
    patch: DuplexReconfigureOptions & {
      baseFlags?: Record<string, DuplexFlagValue>;
      ui?: DuplexUIBindings;
      model?: DuplexModelState;
    }
  ): void {
    if (patch.coordSpace !== undefined) {
      this.coordSpace = patch.coordSpace;
    }
    if (patch.reasoningEffort !== undefined) {
      this.modelState = { ...this.modelState, reasoningEffort: patch.reasoningEffort };
    }
    if (patch.model) {
      this.modelState = { ...this.modelState, ...patch.model };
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

  syncUpstreamInstructions(deltaNotice?: string): void {
    const fullPrompt = this.kernel.buildSystemPrompt();
    const ebnfGrammar = this.kernel.buildEbnfGrammar();
    this.deliverInstructionsUpdated(fullPrompt, ebnfGrammar, {
      fullPrompt,
      ebnfGrammar,
      deltaNotice,
    });
  }

  useExtension(ext: DuplexExtension | AsyncDuplexExtension): DuplexDiagnostics {
    this.userExtensions.push(ext);
    this.kernel.use(ext);
    this.syncUpstreamInstructions();
    return this.kernel.diagnostics();
  }

  async useExtensionAsync(
    ext: DuplexExtension | AsyncDuplexExtension
  ): Promise<DuplexDiagnostics> {
    this.userExtensions.push(ext);
    await this.kernel.useAsync(ext);
    this.syncUpstreamInstructions();
    return this.kernel.diagnostics();
  }

  reloadExtensions(
    userExtensions: ReadonlyArray<DuplexExtension | AsyncDuplexExtension>
  ): DuplexDiagnostics {
    this.userExtensions = [...userExtensions];
    this.kernel.reloadExtensions(this.buildExtensions());
    this.syncUpstreamInstructions();
    return this.kernel.diagnostics();
  }

  async reloadExtensionsAsync(
    userExtensions: ReadonlyArray<DuplexExtension | AsyncDuplexExtension>
  ): Promise<DuplexDiagnostics> {
    this.userExtensions = [...userExtensions];
    await this.kernel.reloadExtensionsAsync(this.buildExtensions());
    this.syncUpstreamInstructions();
    return this.kernel.diagnostics();
  }

  setVerbMask(scopeOwner: string, rule: VerbMaskRule | null): DuplexDiagnostics {
    this.kernel.setVerbMask(scopeOwner, rule);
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
    const routed = this.kernel.routeUserInput({ text: rawInput, source: "command" });
    if (routed.handled) {
      return {
        handled: true,
        name: routed.handledBy ?? "user_input",
        output: routed.output,
      };
    }
    const effectiveInput = routed.text;
    const prevMutations = this.kernel.vfs.mutationCount;
    const res = await this.kernel.executeCommand(effectiveInput);
    if (this.kernel.vfs.mutationCount !== prevMutations) {
      this.emitVfsSnapshot();
    }
    if (res.handled) {
      return res;
    }

    // Built-in `/model` command fallback (`pi` `/model` parity)
    const trimmed = effectiveInput.trim();
    if (trimmed.startsWith("/")) {
      const tokens = trimmed.slice(1).trim().split(/\s+/).filter(Boolean);
      const head = tokens[0]?.toLowerCase() ?? "";
      if (head === "model") {
        if (tokens.length === 1) {
          const m = this.getModel();
          return {
            handled: true,
            name: "model",
            output: `provider=${m.provider ?? "unknown"} model=${m.model ?? "default"} effort=${m.reasoningEffort ?? "default"}`,
          };
        }
        if (tokens[1].toLowerCase() === "effort" && tokens[2]) {
          const effort = tokens[2].toLowerCase() as DuplexReasoningEffort;
          const next = await this.setReasoningEffort(effort, "command:/model");
          return {
            handled: true,
            name: "model",
            output: `Switched reasoningEffort -> ${next.reasoningEffort}`,
          };
        }
        const provider = tokens[1];
        const model = tokens[2];
        const endpoint = tokens[3];
        const next = await this.setModel(
          {
            provider,
            ...(model ? { model } : {}),
            ...(endpoint ? { endpoint } : {}),
            reason: "command:/model",
          },
          "command:/model"
        );
        return {
          handled: true,
          name: "model",
          output: `Switched model -> provider=${next.provider ?? provider} model=${next.model ?? "default"}`,
        };
      }
    }
    return res;
  }

  getShortcuts(): DuplexShortcutInfo[] {
    return this.kernel.getShortcuts();
  }

  async triggerShortcut(rawShortcut: string): Promise<DuplexShortcutResult> {
    const prevMutations = this.kernel.vfs.mutationCount;
    const out = await this.kernel.triggerShortcut(rawShortcut);
    if (this.kernel.vfs.mutationCount !== prevMutations) {
      this.emitVfsSnapshot();
    }
    return out;
  }

  getModel(): DuplexModelState {
    return this.kernel.getModel();
  }

  setModel(patch: DuplexModelSwitchPatch, source = "host"): Promise<DuplexModelState> {
    return this.kernel.setModel(patch, source);
  }

  setReasoningEffort(
    effort: DuplexReasoningEffort,
    source = "host"
  ): Promise<DuplexModelState> {
    return this.kernel.setReasoningEffort(effort, source);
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
      rttMs: Math.round(this.smoothedRttMs),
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

  /**
   * Projects and dispatches an outbound model turn, preserving KV-cacheable `cleanText`
   * separately from zero-history `ephemeralTail` (`PromptMetadata` + `[UI Grounding]`).
   */
  dispatchProjectedTextTurn(
    cleanText: string,
    role: "user" | "feedback",
    rawUserText = "",
    ephemeralTail?: string
  ): boolean {
    const projected = this.kernel.prepareModelPayload({
      kind: "text_turn",
      role,
      text: cleanText,
      rawUserText,
      ephemeralTail,
    });
    if (!projected || projected.kind !== "text_turn") return false;
    if (projected.role === "user") {
      this.kernel.markTurnDispatched();
    }
    const finalClean = projected.text;
    const finalTail = projected.ephemeralTail?.trim() ? projected.ephemeralTail : undefined;
    const combinedText = finalTail ? `${finalTail}\n\n${finalClean}` : finalClean;
    this.deliverTextTurn({
      text: combinedText,
      cleanText: finalClean,
      ephemeralTail: finalTail,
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
    this.deliverVideoFrame({
      ...frame,
      jpegBase64: projected.jpegBase64,
      url: projected.url ?? frame.url,
      title: projected.title ?? frame.title,
      uiGrounding: projected.uiGrounding,
    });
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
      this.currentFrame = { ...this.currentFrame, captureTs: effectiveFrame.captureTs, deduped: true };
      this.deliverVideoFrame(this.currentFrame);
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
    const isSpeech = audio.rms > 0.016;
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
    this.kernel.ledger.appendMediaSpan({
      audioFrames: 1,
      isSpeech,
      epoch: this.kernel.epoch,
    });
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
    this.kernel.ledger.appendMediaSpan({
      frameSeq: this.currentFrame?.frameSeq,
      audioFrames: 10,
      isSpeech: true,
      epoch: this.kernel.epoch,
    });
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
    const routed = this.kernel.routeUserInput({ text, source: "text" });
    if (routed.handled) {
      if (routed.output) {
        this.opts.onClientEvent({
          type: "transcript.delta",
          role: "assistant",
          delta: `${routed.output}\n`,
        });
      }
      return false;
    }
    const effectiveInputText = routed.text;
    const effectiveSubId = submissionId ?? `sub_${Date.now()}`;
    if (!isSemanticAbortUtterance(effectiveInputText)) {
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
        text: effectiveInputText,
      },
      { deliveryMode: "interrupt" }
    );
    if (this.kernel.vfs.mutationCount !== prevMut) {
      this.emitVfsSnapshot();
    }
    if (!steerRes.accepted || !steerRes.percept || steerRes.percept.kind !== "steering_text") {
      this.opts.onClientEvent({ type: "transcript.delta", role: "user", delta: effectiveInputText });
      return false;
    }
    const steerText = steerRes.percept.text;
    this.opts.onClientEvent({ type: "transcript.delta", role: "user", delta: steerText });
    this.kernel.ledger.appendText("user_text", steerText, this.kernel.epoch);
    this.checkAutoWindowCompaction();

    const cleanBody = `User request:\n${steerText}`;
    return this.dispatchProjectedTextTurn(
      cleanBody,
      "user",
      steerText,
      this.buildMetadataHeader()
    );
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
      if (upd.op === "begin") {
        // Only send speculative `begin` over the wire if it carries a cursor previewTarget or will stream deltas
        outbound.push(upd);
        continue;
      }
      if (upd.op === "ready" && upd.command) {
        const cmd = upd.command;
        if (isHostEffectCommand(cmd)) {
          continue;
        }
        // Custom `"effect"` verbs run on the host inside `DuplexAgent` — never send a fake `ready` motor command to CDP!
        if (cmd.kind === "custom") {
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
        if (cmd.kind === "confirm") {
          this.pendingConfirmGates.set(upd.id, {
            commandId: upd.id,
            rawLine: upd.rawLine,
            reason: cmd.reason,
            x: cmd.x,
            y: cmd.y,
            startedAtMs: Date.now(),
            epoch: this.kernel.epoch,
          });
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
        if (cmd.kind === "click" || cmd.kind === "select" || cmd.kind === "drag") {
          this.deliverMotorActuated("click");
        } else if (cmd.kind === "text" || cmd.kind === "press" || cmd.kind === "hotkey") {
          this.deliverMotorActuated("type");
        } else if (cmd.kind === "scroll") {
          this.deliverMotorActuated("scroll");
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
    this.batchDispatchedWallMs.set(this.batchSequence, Date.now());
    if (this.batchDispatchedWallMs.size > 64) {
      const oldest = this.batchDispatchedWallMs.keys().next().value;
      if (oldest !== undefined) this.batchDispatchedWallMs.delete(oldest);
    }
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
    this.pendingConfirmGates.clear();
    this.deliverAbortTransport(evt.reason);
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
    this.pendingConfirmGates.clear();
    this.deliverAbortTransport(reason);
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
    const sentAt = this.batchDispatchedWallMs.get(res.batchSeq);
    if (sentAt !== undefined) {
      this.batchDispatchedWallMs.delete(res.batchSeq);
      const sampleRtt = Math.max(1, Date.now() - sentAt - Math.max(0, res.executionMs));
      this.smoothedRttMs = this.smoothedRttMs * 0.7 + sampleRtt * 0.3;
    }

    const wasTruncated =
      Boolean(res.truncatedReason) ||
      (res.skippedStaleCount !== undefined && res.skippedStaleCount > 0);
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
      truncatedReason: res.truncatedReason,
      droppedCount: res.droppedCount,
      heldModifiers: this.heldModifiers,
      cursor: res.cursor,
    });
    this.recordConfirmedLines(res.completedLines);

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

  /**
   * Closed-loop `confirm` receipt handler (`confirmed` vs `review_cancelled`).
   *
   * - `approved === true` (`confirmed`): records the confirmed gate in `Confirmed commands`,
   *   runs `pi.on("tool_result")`, and notifies the model if quiescent.
   * - `approved === false` (`review_cancelled`): immediately preempts `epoch++`, releases
   *   `heldModifiers`, fires `pi.on("tool_result")`, and dispatches causal recovery feedback
   *   so the model NEVER stalls or blindly replays declined actions!
   */
  handleConfirmDecision(
    commandId: string,
    approved: boolean,
    opts?: {
      reason?: string;
      droppedCount?: number;
      elapsedMs?: number;
      skipBackendFeedback?: boolean;
    }
  ): string {
    const gate = this.pendingConfirmGates.get(commandId);
    this.pendingConfirmGates.delete(commandId);
    const gateReason = opts?.reason ?? gate?.reason ?? "Sensitive action confirmation";
    const durationMs =
      opts?.elapsedMs ?? (gate ? Math.max(0, Date.now() - gate.startedAtMs) : 0);

    if (approved) {
      this.deliverMotorActuated("click");
      const confirmedLine = gate?.rawLine || `confirm (${gateReason})`;
      this.recordConfirmedLines([`${confirmedLine} [confirmed]`]);
      const msg = `[confirm status=confirmed]: User approved "${gateReason}". The confirmed click was executed.`;
      const reduced = this.kernel.recordToolReceipt({
        verb: "confirm",
        callId: commandId,
        status: "confirmed",
        output: msg,
        details: { reason: gateReason, x: gate?.x, y: gate?.y },
        durationMs,
        epoch: gate?.epoch ?? this.kernel.epoch,
        injectFeedback: false,
      });
      this.kernel.ledger.appendText("tool_receipt", msg, this.kernel.epoch);
      return reduced.output ?? msg;
    }

    // Declined (`Esc`): release modifiers, immediately preempt `epoch++`, and dispatch recovery!
    this.heldModifiers = [];
    const recoveryMsg = buildBatchTruncationRecoveryPrompt("review_cancelled", {
      droppedCount: opts?.droppedCount,
    });
    this.pendingRecoveryNotice = recoveryMsg;
    this.preempt("review_cancelled", {
      scope: "escape",
      confirmedCommandLines: this.recentConfirmedLines.slice(-4),
    });

    const reduced = this.kernel.recordToolReceipt({
      verb: "confirm",
      callId: commandId,
      status: "review_cancelled",
      output: recoveryMsg,
      details: { reason: gateReason, droppedCount: opts?.droppedCount ?? 0 },
      durationMs,
      epoch: this.kernel.epoch,
      injectFeedback: false,
    });
    this.kernel.ledger.appendText("tool_receipt", recoveryMsg, this.kernel.epoch);

    if (
      !opts?.skipBackendFeedback &&
      !reduced.suppressed &&
      typeof reduced.output === "string" &&
      reduced.output.trim()
    ) {
      this.dispatchProjectedTextTurn(
        reduced.output,
        "feedback",
        reduced.output,
        this.buildMetadataHeader(false, { consumeRecoveryNotice: true })
      );
    }
    return reduced.output ?? recoveryMsg;
  }

  /**
   * Unified `ToolReceiptPayload` router (`confirm`, `inspect`, or custom client probes).
   */
  handleToolReceipt(
    receipt: ToolReceiptPayload,
    opts?: { skipBackendFeedback?: boolean }
  ): string {
    if (receipt.verb === "confirm") {
      return this.handleConfirmDecision(
        receipt.callId,
        receipt.status === "confirmed" || receipt.status === "ok",
        {
          reason: receipt.reason,
          droppedCount: receipt.droppedCount,
          elapsedMs: receipt.elapsedMs,
          skipBackendFeedback: opts?.skipBackendFeedback,
        }
      );
    }
    if (receipt.verb === "inspect") {
      const probeStatus: InspectProbeStatus =
        receipt.status === "inspection_pending" || receipt.status === "inspection_timeout"
          ? receipt.status
          : "ok";
      return this.handleInspectResult(
        receipt.output ?? "",
        receipt.nodeCount ?? 0,
        receipt.cssViewport ?? receipt.viewport,
        {
          callId: receipt.callId,
          status: probeStatus,
          elapsedMs: receipt.elapsedMs,
          skipBackendFeedback: opts?.skipBackendFeedback,
        }
      );
    }
    const reduced = this.kernel.recordToolReceipt({
      verb: receipt.verb,
      callId: receipt.callId,
      status: receipt.status,
      output: receipt.output,
      durationMs: receipt.elapsedMs,
      isError: receipt.status === "error",
      injectFeedback: false,
    });
    if (
      !opts?.skipBackendFeedback &&
      !reduced.suppressed &&
      typeof reduced.output === "string" &&
      reduced.output.trim()
    ) {
      this.dispatchProjectedTextTurn(
        `[${receipt.verb}]:\n${reduced.output}`,
        "feedback",
        reduced.output,
        this.buildMetadataHeader(false)
      );
    }
    return reduced.output ?? "";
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
    this.kernel.ledger.appendText("nack_receipt", preemptEvt.recoveryPrompt, preemptEvt.epoch);
    if (!opts?.skipBackendFeedback) {
      this.dispatchProjectedTextTurn(
        preemptEvt.recoveryPrompt,
        "feedback",
        preemptEvt.recoveryPrompt,
        this.buildMetadataHeader()
      );
    }
    return preemptEvt;
  }

  handleInspectResult(
    diffMarkdown: string,
    nodeCount: number,
    viewport?: { width: number; height: number },
    opts?: {
      callId?: string;
      status?: InspectProbeStatus;
      elapsedMs?: number;
      defaultViewport?: { width: number; height: number };
      skipCoordScaling?: boolean;
      skipBackendFeedback?: boolean;
    }
  ): string {
    const status = opts?.status ?? "ok";
    const callId = opts?.callId ?? `inspect_${Date.now()}`;

    if (status === "inspection_pending") {
      const msg =
        "[inspect status=inspection_pending]: Previous AXTree inspection is still running; do not re-issue inspect yet. Use the live video frame.";
      const reduced = this.kernel.recordToolReceipt({
        verb: "inspect",
        callId,
        status: "inspection_pending",
        output: msg,
        durationMs: opts?.elapsedMs ?? 0,
        injectFeedback: false,
      });
      this.kernel.ledger.appendText("ax_inspect", msg, this.kernel.epoch);
      if (!opts?.skipBackendFeedback && !reduced.suppressed) {
        this.dispatchProjectedTextTurn(
          reduced.output ?? msg,
          "feedback",
          msg,
          this.buildMetadataHeader(false)
        );
      }
      return reduced.output ?? msg;
    }

    if (status === "inspection_timeout") {
      const elapsedSuffix = opts?.elapsedMs !== undefined ? ` (${opts.elapsedMs}ms)` : "";
      const msg = `[inspect status=inspection_timeout${elapsedSuffix}]: AXTree inspection exceeded deadline; fall back to live video frames directly.`;
      const reduced = this.kernel.recordToolReceipt({
        verb: "inspect",
        callId,
        status: "inspection_timeout",
        output: msg,
        durationMs: opts?.elapsedMs ?? 0,
        injectFeedback: false,
      });
      this.kernel.ledger.appendText("ax_inspect", msg, this.kernel.epoch);
      if (!opts?.skipBackendFeedback && !reduced.suppressed) {
        this.dispatchProjectedTextTurn(
          reduced.output ?? msg,
          "feedback",
          msg,
          this.buildMetadataHeader(false)
        );
      }
      return reduced.output ?? msg;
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

    const reduced = this.kernel.recordToolReceipt({
      verb: "inspect",
      callId,
      status: "ok",
      output: formattedDiff,
      details: { nodeCount, viewport: { width: vpW, height: vpH } },
      durationMs: opts?.elapsedMs ?? 0,
      injectFeedback: false,
    });
    const finalDiff = reduced.output ?? formattedDiff;
    this.kernel.ledger.appendText("ax_inspect", finalDiff, this.kernel.epoch);
    if (!opts?.skipBackendFeedback && !reduced.suppressed) {
      this.dispatchProjectedTextTurn(
        `[inspect AXTree (${nodeCount} nodes)]:\n${finalDiff}`,
        "feedback",
        finalDiff,
        this.buildMetadataHeader(false)
      );
    }
    return finalDiff;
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

  async disposeAsync(): Promise<void> {
    await this.kernel.disposeAsync();
  }
}
