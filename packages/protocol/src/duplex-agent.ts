import {
  DuplexKernelEngine,
  type BeforeActionDecision,
  type CompactHookEvent,
  type DuplexCommandInfo,
  type DuplexCommandResult,
  type DuplexCommandSpec,
  type DuplexDeliverResult,
  type DuplexDeliveryMode,
  type DuplexEventBus,
  type DuplexExtensionOnFn,
  type DuplexFlagConflict,
  type DuplexFlagInfo,
  type DuplexFlagSpec,
  type DuplexFlagValue,
  type DuplexJournalEntry,
  type DuplexModelController,
  type DuplexModelState,
  type DuplexModelSwitchPatch,
  type DuplexObserveChannel,
  type DuplexObserveFn,
  type DuplexQueueMode,
  type DuplexReasoningEffort,
  type DuplexShortcutConflict,
  type DuplexShortcutInfo,
  type DuplexShortcutResult,
  type DuplexShortcutSpec,
  type DuplexUIBindings,
  type DuplexUIFacade,
  type DuplexUserInputEvent,
  type DuplexVerbConflict,
  type DuplexWatchHandle,
  type DuplexWidgetSpec,
  type DuplexWildcardEvent,
  type ExtensionSourceMeta,
  type ToolReceiptStatus,
  type ToolResultEvent,
  type VerbExecutionMode,
  type VerbMaskDelta,
  type VerbMaskRule,
} from "@openskydive/duplex-core";
import {
  listStreamProviders,
  registerStreamProvider,
  unregisterStreamProvider,
  type DuplexProviderFactory,
} from "@openskydive/stream";
import {
  ContextWindowLedger,
  type WindowResetSummary,
} from "./context-window.js";
import {
  BUILTIN_BROWSER_VERBS,
  StreamingDslParser,
  getBuiltinBrowserVerbForCommand,
  type CustomVerbDefinition,
} from "./dsl.js";
import type {
  AVASTimingSnapshot,
  BatchTruncationReason,
  ClientCapabilityFlags,
  CommandStreamUpdate,
  CoordinateSpace,
  CursorSpeedPreset,
  DslCommand,
  InputScope,
  PeekTabSummary,
  Point2D,
  ReasoningEffort,
  SpokenTaskState,
} from "./events.js";
import { DisplayFrameFence } from "./fence.js";
import {
  SKYDIVE_DSL_EBNF_GRAMMAR,
  buildFilteredSkydiveEbnfGrammar,
  buildNackRecoveryPrompt,
  buildSkydiveBrowserSystemPrompt,
} from "./prompt.js";
import { AVASTimingProfiler } from "./timing.js";
import { VirtualFileSystem } from "./vfs.js";

/**
 * ============================================================================
 * THE FULL-DUPLEX AGENT PARADIGM (`DuplexAgent` V2)
 *
 * Built on `@openskydive/duplex-core` (`DuplexKernelEngine` + `PrefixVerbStreamParser`):
 *
 * 1. Continuous Dual-Stream (`S_in(t) || S_out(t)`) with Zero Turn-Blocking Locks.
 * 2. Declarative 34-Verb Metadata Table + Composable Scoped `VerbMask` (`allowOnly` ∩ `unmaskDeferred`).
 * 3. Clean Three-Plane `pi`-Style Extension Architecture:
 *    - Plane A (Sync `< 0.1 ms`): `pi.on("percept" | "before_action" | "transform_outbound" | "prompt")`
 *    - Plane B (Semantic Lifecycle Reducers): `pi.on("session_start" | "tool_result" | "before_compact" | "preempt" | "session_shutdown")`
 *    - Plane C (Detached Post-Commit Observation): `pi.observe(...)` + gapless `agent.watch()`
 * 4. Monotonic Causal Epochs (`epoch`) & Reload Generations (`generation`) with `assertActive()`
 *    stale-closure poisoning (`StaleExtensionContextError`).
 * ============================================================================
 */

export type DuplexFramePercept = {
  kind: "frame";
  frameSeq: number;
  captureTs: number;
  tabGeneration: number;
  width: number;
  height: number;
  jpegBase64: string;
  url?: string;
  title?: string;
  incognito?: boolean;
  openTabs?: PeekTabSummary[];
  uiGrounding?: string;
  deduped?: boolean;
  fingerprint?: number;
};

export type DuplexPercept =
  | DuplexFramePercept
  | {
      kind: "audio";
      seq: number;
      sampleRate: number;
      pcm16Base64: string;
      durationMs: number;
      rms: number;
    }
  | {
      kind: "speech_transcript";
      text: string;
      final?: boolean;
    }
  | {
      kind: "steering_text";
      submissionId?: string;
      text: string;
    }
  | {
      kind: "human_nack";
      scope: InputScope | "escape";
      retiredFrameTs: number;
      tabGeneration: number;
      reason: string;
    }
  | {
      kind: "feedback";
      source: string;
      text: string;
      epoch?: number;
      isError?: boolean;
      data?: unknown;
    };

export interface DuplexImpulse {
  seq: number;
  epoch: number;
  batchSeq: number;
  verb?: string;
  update: CommandStreamUpdate;
  rewrittenFrom?: DslCommand;
  rewriteReason?: string;
  emittedAtMs: number;
}

export type ImpulseDecision = BeforeActionDecision<DslCommand>;

export interface PreemptEvent {
  epoch: number;
  previousEpoch: number;
  reason: string;
  scope: InputScope | "escape" | "system";
  retiredFrameTs: number;
  tabGeneration: number;
  cancelledUpdates: CommandStreamUpdate[];
  recoveryPrompt: string;
  /** Queued `followUp` payloads discarded by this abort (`pi` `harness-v2` parity). */
  discardedFollowUps: DuplexPercept[];
}

export interface DuplexMotorAckMeta extends Record<string, unknown> {
  heldModifiers?: string[];
  cursor?: Point2D;
}

/**
 * Proprioceptive actuation receipt emitted when physical motor commands finish executing
 * on the target environment (e.g. Chrome CDP `computer.command.results`).
 */
export interface DuplexMotorAck {
  batchSeq: number;
  epoch: number;
  completedLines: string[];
  executionMs: number;
  sleepCreditSavedMs: number;
  skippedStaleCount?: number;
  truncatedReason?: BatchTruncationReason;
  droppedCount?: number;
  heldModifiers?: string[];
  cursor?: Point2D;
}

export type DuplexCompactEvent = CompactHookEvent;

export type DuplexModelPayload =
  | {
      kind: "text_turn";
      role: "user" | "feedback";
      /** Pure KV-cacheable turn text persisted in history (`cleanText`). */
      text: string;
      rawUserText?: string;
      /** Zero-history per-frame `PromptMetadata` + `[UI Grounding]` attached only to live wire tail. */
      ephemeralTail?: string;
      providerMeta?: Record<string, unknown>;
    }
  | {
      kind: "video_frame";
      frameSeq: number;
      captureTs: number;
      tabGeneration: number;
      width: number;
      height: number;
      jpegBase64: string;
      url?: string;
      title?: string;
      incognito?: boolean;
      openTabs?: PeekTabSummary[];
      uiGrounding?: string;
      providerMeta?: Record<string, unknown>;
    };

export interface DuplexHookContext {
  readonly epoch: number;
  readonly generation: number;
  readonly isQuiescent: boolean;
  readonly deliveryMode: DuplexDeliveryMode;
  readonly fence: DisplayFrameFence;
  readonly vfs: VirtualFileSystem;
  readonly ledger: ContextWindowLedger;
  readonly timing: AVASTimingProfiler;
  /** Per-extension isolated transient state map (cleared on `/reload`). */
  readonly state: Map<string, unknown>;
  /** Shared cross-extension session state map (persists across `/reload`). */
  readonly sharedState: Map<string, unknown>;
  readonly events: DuplexEventBus;
  readonly hasUI: boolean;
  readonly ui: DuplexUIFacade;
  readonly activeTasks: Map<string, SpokenTaskState>;
  readonly latestFrame: DuplexFramePercept | null;
  readonly lastUserIntentText: string;
  isHighRiskIntent: () => boolean;
  preempt: (
    reason: string,
    scope?: InputScope | "escape" | "system",
    retiredFrameTs?: number
  ) => PreemptEvent;
  injectPercept: (
    percept: DuplexPercept,
    opts?: { allowAcrossEpochs?: boolean }
  ) => { accepted: boolean; fenced: boolean };
  coSpeak: (perceptOrText: DuplexPercept | string) => DuplexDeliverResult<DuplexPercept>;
  steer: (
    perceptOrText: DuplexPercept | string,
    reason?: string
  ) => DuplexDeliverResult<DuplexPercept>;
  followUp: (perceptOrText: DuplexPercept | string) => DuplexDeliverResult<DuplexPercept>;
  recordDeferredFact: <TData = unknown>(
    customType: string,
    data: TData
  ) => DuplexJournalEntry<TData>;
  emitDsl: (
    dslScript: string,
    opts?: {
      coordSpace?: CoordinateSpace;
      groundingCaptureTs?: number;
      tabGeneration?: number;
    }
  ) => CommandStreamUpdate[];
  appendEntry: <TData = unknown>(customType: string, data: TData) => DuplexJournalEntry<TData>;
  getEntries: <TData = unknown>(customType?: string) => DuplexJournalEntry<TData>[];
  getFlag: (name: string) => DuplexFlagValue | undefined;
  /** Scoped composable verb mask owned by this extension (`allowOnly` ∩ `unmaskDeferred`). */
  setVerbMask: (rule: VerbMaskRule | null) => VerbMaskDelta;
  setActiveVerbs: (verbs: readonly string[] | null) => void;
  getActiveVerbs: () => string[] | null;
  registerVerb: <TParams extends object = Record<string, unknown>>(
    spec: DuplexVerbSpec<TParams>
  ) => void;
  compactWindow: (customNote?: string) => WindowResetSummary;
  getModel: () => DuplexModelState;
  setModel: (patch: DuplexModelSwitchPatch) => Promise<DuplexModelState>;
  setReasoningEffort: (effort: DuplexReasoningEffort) => Promise<DuplexModelState>;
}

export interface DuplexVerbExecutionContext extends DuplexHookContext {
  readonly commandId: string;
  readonly callId: string;
  readonly inputFrameCaptureTs: number;
  readonly tabGeneration: number;
  readonly signal: AbortSignal;
  isStale: () => boolean;
  emitProgress: (
    progressText: string,
    opts?: { injectFeedback?: boolean }
  ) => { accepted: boolean; fenced: boolean };
}

export interface DuplexVerbSpec<TParams extends object = Record<string, unknown>>
  extends CustomVerbDefinition<TParams> {
  executionMode?: VerbExecutionMode;
  execute?: (
    params: TParams,
    ctx: DuplexVerbExecutionContext
  ) => void | string | Promise<void | string>;
}

export interface DuplexExtensionAPI {
  name: (extensionName: string) => void;
  on: DuplexExtensionOnFn<
    DuplexPercept,
    DuplexImpulse,
    DslCommand,
    string,
    DuplexCompactEvent,
    PreemptEvent,
    DuplexHookContext,
    DuplexModelPayload
  >;
  observe: DuplexObserveFn<
    DuplexHookContext,
    DuplexPercept,
    DslCommand,
    Point2D,
    string,
    DuplexMotorAckMeta
  >;
  readonly events: DuplexEventBus;
  readonly ui: DuplexUIFacade;
  appendEntry: <TData = unknown>(customType: string, data: TData) => DuplexJournalEntry<TData>;
  getEntries: <TData = unknown>(customType?: string) => DuplexJournalEntry<TData>[];
  registerVerb: <TParams extends object = Record<string, unknown>>(
    spec: DuplexVerbSpec<TParams>
  ) => void;
  registerCommand: (name: string, spec: DuplexCommandSpec<DuplexHookContext>) => void;
  registerShortcut: (shortcut: string, spec: DuplexShortcutSpec<DuplexHookContext>) => void;
  registerFlag: (name: string, spec: DuplexFlagSpec) => void;
  getFlag: (name: string) => DuplexFlagValue | undefined;
  setVerbMask: (rule: VerbMaskRule | null) => VerbMaskDelta;
  setActiveVerbs: (verbs: readonly string[] | null) => void;
  getActiveVerbs: () => string[] | null;
  registerProvider: (name: string, factory: DuplexProviderFactory) => void;
  unregisterProvider: (name: string) => boolean;
  listProviders: () => string[];
}

export type DuplexExtension = (bus: DuplexExtensionAPI) => void | (() => void);
export type AsyncDuplexExtension = (
  bus: DuplexExtensionAPI
) => void | (() => void) | Promise<void | (() => void)>;

export function defineDuplexExtension(ext: DuplexExtension): DuplexExtension;
export function defineDuplexExtension(ext: AsyncDuplexExtension): AsyncDuplexExtension;
export function defineDuplexExtension<T extends AsyncDuplexExtension>(ext: T): T {
  return ext;
}

export interface DuplexAgentOptions {
  idPrefix?: string;
  coordSpace?: CoordinateSpace;
  viewportWidth?: number;
  viewportHeight?: number;
  instantTyping?: boolean;
  cursorPreset?: CursorSpeedPreset;
  reasoningEffort?: ReasoningEffort;
  capabilities?: ClientCapabilityFlags;
  customInstructions?: string;
  ledgerOptions?: { maxWindowTokens?: number; contextResetPercent?: number };
  extensions?: ReadonlyArray<DuplexExtension | AsyncDuplexExtension>;
  flags?: Record<string, DuplexFlagValue>;
  initialEntriesJsonl?: string;
  followUpMode?: DuplexQueueMode;
  ui?: DuplexUIBindings;
  modelController?: DuplexModelController;
  initialModel?: DuplexModelState;
  extensionHostBindings?: Record<string, unknown>;
  onThinkingDelta?: (delta: string) => void;
  onMotorUpdates?: (updates: CommandStreamUpdate[], epoch: number) => void;
  onCustomVerbCompleted?: (verb: string, rawLine: string | undefined, epoch: number) => void;
  onCoSpeakDelivered?: (percept: DuplexPercept, epoch: number) => void;
  onSteerDelivered?: (percept: DuplexPercept, epoch: number) => void;
  onFollowUpDrained?: (percept: DuplexPercept, epoch: number) => void;
  onObserverError?: (
    channel: DuplexObserveChannel | string,
    error: unknown,
    extensionName: string
  ) => void;
  onExtensionError?: (hook: string, error: unknown, extensionName: string) => void;
}

export interface FeedTokensResult {
  epoch: number;
  batchSeq: number;
  updates: CommandStreamUpdate[];
  impulses: DuplexImpulse[];
  blocked: Array<{ commandId: string; rawLine?: string; reason: string }>;
  rewritten: Array<{ commandId: string; fromKind: string; toKind: string; reason?: string }>;
}

export interface IngestPerceptResult {
  accepted: boolean;
  percept: DuplexPercept | null;
  droppedBy?: string;
}

export interface DuplexDiagnostics {
  epoch: number;
  generation: number;
  batchSeq: number;
  extensions: string[];
  customVerbs: string[];
  verbConflicts: DuplexVerbConflict[];
  commands: string[];
  shortcuts: string[];
  shortcutConflicts: DuplexShortcutConflict[];
  flags: Record<string, DuplexFlagValue | undefined>;
  flagConflicts: DuplexFlagConflict[];
  activeVerbs: string[] | null;
  valveCalls: number;
  maxValveUs: number;
  meanValveUs: number;
  tapErrors: number;
  observerErrors: number;
  extensionErrors: number;
  errorsByExtension: Record<string, number>;
  entryCount: number;
  motorBatchesAcked: number;
  inFlightVerbs: number;
  followUpQueued: number;
  quiescent: boolean;
  statuses: Record<string, string>;
  widgets: Record<string, DuplexWidgetSpec>;
  model: DuplexModelState;
  vfsDigest: string;
  windowId: number;
  windowUsedPercent: number;
  timing: AVASTimingSnapshot;
}

const DEFAULT_HIGH_RISK_REGEX =
  /(delete|remove|pay|transfer|purchase|checkout|wipe|revoke|publish|转账|支付|删除|清空|注销|付款)/i;

export function isHighRiskText(text: string): boolean {
  return DEFAULT_HIGH_RISK_REGEX.test(text);
}

/**
 * Returns `true` for host-executed session/memory DSL commands that do NOT require
 * remote browser pointer/keyboard actuation.
 */
export function isHostEffectCommand(cmd: DslCommand): boolean {
  return (
    cmd.kind === "idle" ||
    cmd.kind === "task" ||
    cmd.kind === "vfs" ||
    cmd.kind === "vfs_patch" ||
    cmd.kind === "context" ||
    cmd.kind === "history"
  );
}

/** Backward-compatible alias for `isHostEffectCommand`. */
export const isKernelOnlyCommand = isHostEffectCommand;

export interface DuplexReconfigureOptions {
  coordSpace?: CoordinateSpace;
  viewportWidth?: number;
  viewportHeight?: number;
  instantTyping?: boolean;
  cursorPreset?: DuplexAgentOptions["cursorPreset"];
  reasoningEffort?: DuplexAgentOptions["reasoningEffort"];
  capabilities?: ClientCapabilityFlags;
  customInstructions?: string;
  flags?: Record<string, DuplexFlagValue>;
}

const BUILTIN_OWNER_META: ExtensionSourceMeta = {
  name: "builtin",
  generation: 0,
  active: true,
};

const BUILTIN_VERB_TOKEN_SET: ReadonlySet<string> = (() => {
  const set = new Set<string>();
  for (const meta of BUILTIN_BROWSER_VERBS) {
    set.add(meta.verb.toLowerCase());
    for (const a of meta.aliases) {
      set.add(a.toLowerCase());
    }
  }
  return set;
})();

/**
 * Minimal, first-principles Full-Duplex Browser Agent (`DuplexAgent` V2),
 * built directly on top of `DuplexKernelEngine` (`@openskydive/duplex-core`).
 * Zero Node.js or DOM globals — runs identically in Chrome MV3 and Node.js Gateways.
 */
export class DuplexAgent {
  private currentBatchSeq = 0;
  readonly kernel: DuplexKernelEngine<
    DuplexPercept,
    DuplexImpulse,
    DslCommand,
    string,
    PreemptEvent,
    DuplexHookContext,
    DuplexModelPayload,
    Point2D
  >;
  readonly fence = new DisplayFrameFence();
  readonly vfs = new VirtualFileSystem();
  readonly ledger: ContextWindowLedger;
  readonly timing = new AVASTimingProfiler();
  /** Shared cross-extension runtime state map (`ctx.sharedState`). */
  readonly sharedState: Map<string, unknown>;
  /** Alias for `sharedState` for host-level coordination. */
  readonly state: Map<string, unknown>;
  readonly events: DuplexEventBus;
  readonly activeTasks = new Map<string, SpokenTaskState>();

  private readonly parser: StreamingDslParser;
  private opts: DuplexAgentOptions;
  private currentFrame: DuplexFramePercept | null = null;
  private recentUserIntentText = "";
  private customVerbs = new Map<string, DuplexVerbSpec<any>>();
  private primaryCustomVerbs = new Map<string, DuplexVerbSpec<any>>();
  private customVerbOwners = new Map<string, ExtensionSourceMeta>();
  private macroSeq = 0;
  private motorAckCount = 0;
  private followUpSeq = 0;
  private nextDurableTaskId = 1;

  constructor(opts: DuplexAgentOptions = {}) {
    this.opts = {
      coordSpace: "norm1000",
      viewportWidth: 1280,
      viewportHeight: 800,
      instantTyping: true,
      idPrefix: "act",
      ...opts,
    };

    this.kernel = new DuplexKernelEngine({
      ui: this.opts.ui,
      modelController: this.opts.modelController,
      initialModel: this.opts.initialModel ?? {
        provider: "default",
        ...(this.opts.reasoningEffort ? { reasoningEffort: this.opts.reasoningEffort } : {}),
      },
      flags: this.opts.flags,
      initialEntriesJsonl: this.opts.initialEntriesJsonl,
      followUpMode: opts.followUpMode,
      ledgerOptions: opts.ledgerOptions ?? { maxWindowTokens: 16_384, contextResetPercent: 80 },
      onObserverError: (channel, err, extName) =>
        this.opts.onObserverError?.(channel, err, extName),
      onExtensionError: (hook, err, extName) =>
        this.opts.onExtensionError?.(hook, err, extName),
    });

    this.sharedState = this.kernel.sharedState;
    this.state = this.kernel.sharedState;
    this.events = this.kernel.events;
    this.ledger = this.kernel.ledger;

    this.parser = new StreamingDslParser({
      idPrefix: this.opts.idPrefix,
      coordSpace: this.opts.coordSpace,
      viewportWidth: this.opts.viewportWidth,
      viewportHeight: this.opts.viewportHeight,
      enableLiveTyping: this.opts.instantTyping !== false,
      enableSpeculativePreviews: this.opts.capabilities?.previews !== false,
      customVerbs: this.customVerbs,
      onThinkingDelta: this.opts.onThinkingDelta,
    });

    this.registerBuiltinVerbsInKernel();
    this.applyCapabilityMask(this.opts.capabilities);

    if (opts.extensions) {
      for (const ext of opts.extensions) {
        this.use(ext);
      }
      void this.kernel.emitSessionStart("init", (meta) =>
        this.createHookContext(this.kernel.epoch, meta)
      );
    }
  }

  private registerBuiltinVerbsInKernel(): void {
    for (const meta of BUILTIN_BROWSER_VERBS) {
      this.kernel.claimVerb(meta.verb, meta.aliases, BUILTIN_OWNER_META, {
        tier: meta.tier,
        capability: meta.capability,
      });
    }
  }

  private applyCapabilityMask(caps?: ClientCapabilityFlags): void {
    const disabled: string[] = [];
    if (caps?.canvases === false) disabled.push("canvases");
    if (caps?.ink === false) disabled.push("ink");
    if (caps?.inspect === false) disabled.push("inspect");
    this.kernel.setDisabledCapabilities(disabled);
    this.parser.updateContext({
      enableSpeculativePreviews: caps?.previews !== false,
    });
  }

  get followUpMode(): DuplexQueueMode {
    return this.kernel.followUpMode;
  }

  set followUpMode(mode: DuplexQueueMode) {
    this.kernel.followUpMode = mode;
  }

  get epoch(): number {
    return this.kernel.epoch;
  }

  get generation(): number {
    return this.kernel.generation;
  }

  get batchSeq(): number {
    return this.currentBatchSeq;
  }

  get latestFrame(): DuplexFramePercept | null {
    return this.currentFrame;
  }

  get lastUserIntentText(): string {
    return this.recentUserIntentText;
  }

  get isQuiescent(): boolean {
    return this.kernel.isQuiescent(this.parser.hasPendingLine);
  }

  setVerbMask(scopeOwner: string, rule: VerbMaskRule | null): VerbMaskDelta {
    return this.kernel.setScopedVerbMask(scopeOwner, rule);
  }

  setActiveVerbs(verbs: readonly string[] | null): this {
    this.kernel.setActiveVerbs(verbs);
    return this;
  }

  getActiveVerbs(): string[] | null {
    return this.kernel.getActiveVerbs();
  }

  setUIBindings(ui: DuplexUIBindings): this {
    this.kernel.setUIBindings(ui);
    return this;
  }

  setModelController(controller: DuplexModelController | undefined): this {
    this.kernel.setModelController(controller);
    return this;
  }

  getModel(): DuplexModelState {
    return this.kernel.getModelState();
  }

  async setModel(patch: DuplexModelSwitchPatch, source = "runtime"): Promise<DuplexModelState> {
    if (patch.reasoningEffort !== undefined) {
      this.opts.reasoningEffort = patch.reasoningEffort as ReasoningEffort;
    }
    return this.kernel.setModel(patch, source, (meta) =>
      this.createHookContext(this.kernel.epoch, meta)
    );
  }

  async setReasoningEffort(
    effort: DuplexReasoningEffort,
    source = "runtime"
  ): Promise<DuplexModelState> {
    this.opts.reasoningEffort = effort as ReasoningEffort;
    return this.kernel.setReasoningEffort(effort, source, (meta) =>
      this.createHookContext(this.kernel.epoch, meta)
    );
  }

  setFlag(name: string, value: DuplexFlagValue | undefined): this {
    this.kernel.setFlag(name, value);
    return this;
  }

  getFlag(name: string): DuplexFlagValue | undefined {
    return this.kernel.getFlag(name);
  }

  getFlags(): DuplexFlagInfo[] {
    return this.kernel.getFlags();
  }

  appendEntry<TData = unknown>(
    customType: string,
    data: TData,
    extensionName = "runtime"
  ): DuplexJournalEntry<TData> {
    return this.ledger.appendEntry(
      customType,
      data,
      extensionName,
      this.kernel.epoch,
      this.kernel.generation
    );
  }

  getEntries<TData = unknown>(customType?: string): DuplexJournalEntry<TData>[] {
    return this.ledger.getEntries(customType);
  }

  exportEntriesJsonl(): string {
    return this.ledger.exportEntriesJsonl();
  }

  importEntriesJsonl(jsonl: string): number {
    return this.ledger.importEntriesJsonl(jsonl);
  }

  /**
   * Gapless live session watcher (`pi` `harness-v2` `lane.watch()` parity).
   */
  watch(): DuplexWatchHandle<
    DuplexWildcardEvent<DuplexPercept, DslCommand, Point2D, string, DuplexMotorAckMeta>,
    { windowId: number; windowUsedPercent: number; vfsRevision: number }
  > {
    return this.kernel.watch(this.parser.hasPendingLine, {
      windowId: this.ledger.windowId,
      windowUsedPercent: this.ledger.usedPercent,
      vfsRevision: this.vfs.revision,
    });
  }

  /**
   * Records proprioceptive actuation completion from the physical motor executor
   * (`computer.command.results`) onto `events`, `observe("motor_ack")`, and `watch()`.
   */
  ackMotorBatch(ack: Omit<DuplexMotorAck, "epoch">): DuplexMotorAck {
    const epoch = this.kernel.epoch;
    const fullAck: DuplexMotorAck = {
      ...ack,
      epoch,
    };
    this.motorAckCount += 1;
    this.events.emit("motor:batch_executed", fullAck);
    this.kernel.emitObservation(
      "motor_ack",
      {
        batchSeq: fullAck.batchSeq,
        epoch,
        completedCount: fullAck.completedLines.length,
        completedLines: fullAck.completedLines,
        durationMs: fullAck.executionMs,
        sleepCreditSavedMs: fullAck.sleepCreditSavedMs,
        skippedStaleCount: fullAck.skippedStaleCount,
        truncatedReason: fullAck.truncatedReason,
        droppedCount: fullAck.droppedCount,
        data: {
          heldModifiers: fullAck.heldModifiers,
          cursor: fullAck.cursor,
        },
      },
      (meta) => this.createHookContext(epoch, meta)
    );
    return fullAck;
  }

  /**
   * Routes any tool, probe (`inspect`), confirmation gate (`confirm`), or VFS/memory receipt
   * through the field-by-field `pi.on("tool_result")` reducer chain and `pi.observe("tool_result")`.
   */
  recordToolReceipt(params: {
    verb: string;
    callId: string;
    status: ToolReceiptStatus;
    output?: string;
    details?: Record<string, unknown>;
    verbParams?: unknown;
    partial?: boolean;
    fenced?: boolean;
    isError?: boolean;
    error?: string;
    durationMs?: number;
    epoch?: number;
    injectFeedback?: boolean;
  }): ToolResultEvent<string> {
    const epoch = params.epoch ?? this.kernel.epoch;
    const initial: ToolResultEvent<string> = {
      verb: params.verb,
      callId: params.callId,
      epoch,
      params: params.verbParams,
      status: params.status,
      output: params.output,
      details: params.details,
      partial: Boolean(params.partial),
      fenced: Boolean(params.fenced),
      isError: Boolean(params.isError),
      error: params.error,
      durationMs: Math.max(0, params.durationMs ?? 0),
    };

    const reduced = params.fenced
      ? initial
      : this.kernel.runToolResultReducers(initial, (meta) =>
          this.createHookContext(epoch, meta)
        );

    if (
      params.injectFeedback &&
      !reduced.fenced &&
      !reduced.suppressed &&
      typeof reduced.output === "string" &&
      reduced.output.trim()
    ) {
      this.coSpeak({
        kind: "feedback",
        source: params.verb,
        text: reduced.output.trim(),
        epoch,
        isError: reduced.isError || undefined,
      });
    }

    this.kernel.emitObservation("tool_result", reduced, (meta) =>
      this.createHookContext(epoch, meta)
    );
    return reduced;
  }

  private mountVerbSpec(
    spec: DuplexVerbSpec<any>,
    owner: ExtensionSourceMeta,
    isRuntimeUpdate: boolean
  ): void {
    const claim = this.kernel.claimVerb(spec.verb, spec.aliases, owner, {
      isRuntimeUpdate,
      tier: spec.tier,
      capability: spec.capability,
      allowBuiltinOverride: true,
    });
    if (!claim.accepted) return;
    const effectiveSpec: DuplexVerbSpec<any> =
      spec.aliases !== undefined ? { ...spec, aliases: claim.acceptedAliases } : spec;
    this.primaryCustomVerbs.set(claim.key, effectiveSpec);
    this.customVerbOwners.set(claim.key, owner);
    this.customVerbs.set(claim.key, effectiveSpec);
    for (const cleanAlias of claim.acceptedAliases) {
      this.customVerbs.set(cleanAlias.toLowerCase(), effectiveSpec);
    }
    this.parser.registerVerb(effectiveSpec);
    if (isRuntimeUpdate) {
      this.events.emit("verbs:registered", { verb: claim.key });
    }
  }

  private buildExtensionAPI(reg: Parameters<Parameters<typeof this.kernel.mountExtension>[1]>[0]): DuplexExtensionAPI {
    return Object.assign(
      {
        name: reg.setName,
        on: reg.on as DuplexExtensionAPI["on"],
        observe: reg.observe as DuplexExtensionAPI["observe"],
        events: reg.events,
        ui: reg.ui,
        appendEntry: reg.appendEntry,
        getEntries: reg.getEntries,
        registerVerb: (spec: DuplexVerbSpec<any>) => this.mountVerbSpec(spec, reg.meta, false),
        registerCommand: reg.addCommand,
        registerShortcut: reg.addShortcut,
        registerFlag: reg.addFlag,
        getFlag: reg.getFlag,
        setVerbMask: reg.setVerbMask,
        setActiveVerbs: (verbs: readonly string[] | null) => {
          this.setActiveVerbs(verbs);
        },
        getActiveVerbs: () => this.getActiveVerbs(),
        registerProvider: registerStreamProvider,
        unregisterProvider: unregisterStreamProvider,
        listProviders: listStreamProviders,
      },
      this.opts.extensionHostBindings ?? {}
    );
  }

  /**
   * Mounts a synchronous or async `DuplexExtension` directly onto `DuplexKernelEngine`.
   */
  use(extension: DuplexExtension | AsyncDuplexExtension, fallbackName?: string): this {
    this.kernel.mountExtension(fallbackName || extension.name, (reg) =>
      extension(this.buildExtensionAPI(reg))
    );
    return this;
  }

  /**
   * Mounts an async `DuplexExtension` (`await`-safe without any fake `stagingBus`).
   */
  async useAsync(
    extension: DuplexExtension | AsyncDuplexExtension,
    fallbackName?: string
  ): Promise<this> {
    await this.kernel.mountExtensionAsync(fallbackName || extension.name, (reg) =>
      extension(this.buildExtensionAPI(reg))
    );
    return this;
  }

  /**
   * Advances the rolling context window (`window_id++`), promotes temporary spoken task aliases
   * (`v1 -> 1`) to durable window-surviving IDs, and collects `before_compact` digests (`0 ms` stall).
   */
  compactWindow(customNote?: string): WindowResetSummary {
    // Promote temporary spoken aliases (`v1`, `v2`) to durable numeric IDs so `v1` is free in the new window
    for (const [alias, task] of [...this.activeTasks.entries()]) {
      if (/^v\d+$/i.test(alias)) {
        this.activeTasks.delete(alias);
        if (task.status === "active" || task.status === "queued") {
          const durableAlias = String(this.nextDurableTaskId++);
          const promoted: SpokenTaskState = { ...task, alias: durableAlias };
          this.activeTasks.set(durableAlias, promoted);
          this.events.emit("task:promoted", { fromAlias: alias, task: promoted });
        }
      }
    }

    const evt: DuplexCompactEvent = {
      windowId: this.ledger.windowId,
      usedPercent: this.ledger.usedPercent,
      tokenPosition: this.ledger.tokenPosition,
      requestedNote: customNote,
    };
    const extNotes = this.kernel.runCompactReducers(evt, (meta) =>
      this.createHookContext(this.kernel.epoch, meta)
    );
    const combined = [customNote?.trim(), ...extNotes].filter(Boolean).join(" | ");
    const summary = this.ledger.resetWindow(
      combined,
      this.currentFrame?.frameSeq,
      this.kernel.epoch
    );
    this.events.emit("window:compacted", summary);
    this.kernel.emitObservation(
      "window_compact",
      {
        previousWindowId: summary.previousWindowId,
        newWindowId: summary.newWindowId,
        carriedSummary: summary.carriedSummary,
        tokenPosition: summary.tokenPosition,
      },
      (meta) => this.createHookContext(this.kernel.epoch, meta)
    );
    return summary;
  }

  getCommands(): DuplexCommandInfo[] {
    return this.kernel.getCommands();
  }

  executeCommand(rawInput: string): Promise<DuplexCommandResult> {
    return this.kernel.executeCommand(rawInput, (meta) =>
      this.createHookContext(this.kernel.epoch, meta)
    );
  }

  getShortcuts(): DuplexShortcutInfo[] {
    return this.kernel.getShortcuts();
  }

  triggerShortcut(rawShortcut: string): Promise<DuplexShortcutResult> {
    return this.kernel.triggerShortcut(rawShortcut, (meta) =>
      this.createHookContext(this.kernel.epoch, meta)
    );
  }

  routeUserInput(event: DuplexUserInputEvent): {
    handled: boolean;
    text: string;
    output?: string;
    handledBy?: string;
  } {
    return this.kernel.runUserInputRouters(event, (meta) =>
      this.createHookContext(this.kernel.epoch, meta)
    );
  }

  private resetCustomVerbTables(): void {
    this.customVerbs.clear();
    this.primaryCustomVerbs.clear();
    this.customVerbOwners.clear();
    this.registerBuiltinVerbsInKernel();
    this.parser.updateContext({ customVerbs: this.customVerbs });
  }

  /**
   * Hot-reloads extensions synchronously while preserving causal `epoch`, VFS, ledger, and frame grounding.
   */
  reloadExtensions(extensions: ReadonlyArray<DuplexExtension | AsyncDuplexExtension>): this {
    void this.kernel.clearExtensionsSync(
      (meta) => this.createHookContext(this.kernel.epoch, meta),
      { preserveBuiltinVerbs: BUILTIN_VERB_TOKEN_SET }
    );
    this.resetCustomVerbTables();
    for (const ext of extensions) {
      this.use(ext);
    }
    void this.kernel.emitSessionStart("reload", (meta) =>
      this.createHookContext(this.kernel.epoch, meta)
    );
    return this;
  }

  /**
   * Awaits LIFO `session_shutdown` handlers, reloads extensions (supporting async startup),
   * and emits `session_start("reload")`.
   */
  async reloadExtensionsAsync(
    extensions: ReadonlyArray<DuplexExtension | AsyncDuplexExtension>
  ): Promise<this> {
    await this.kernel.emitSessionShutdown("reload", (meta) =>
      this.createHookContext(this.kernel.epoch, meta)
    );
    await this.kernel.clearExtensionsSync(
      (meta) => this.createHookContext(this.kernel.epoch, meta),
      { preserveBuiltinVerbs: BUILTIN_VERB_TOKEN_SET, skipShutdownHandlers: true }
    );
    this.resetCustomVerbTables();
    for (const ext of extensions) {
      await this.useAsync(ext);
    }
    await this.kernel.emitSessionStart("reload", (meta) =>
      this.createHookContext(this.kernel.epoch, meta)
    );
    return this;
  }

  dispose(): void {
    void this.kernel.clearExtensionsSync(
      (meta) => this.createHookContext(this.kernel.epoch, meta),
      { preserveBuiltinVerbs: BUILTIN_VERB_TOKEN_SET }
    );
    this.resetCustomVerbTables();
  }

  async disposeAsync(): Promise<void> {
    await this.kernel.emitSessionShutdown("close", (meta) =>
      this.createHookContext(this.kernel.epoch, meta)
    );
    await this.kernel.clearExtensionsSync(
      (meta) => this.createHookContext(this.kernel.epoch, meta),
      { preserveBuiltinVerbs: BUILTIN_VERB_TOKEN_SET, skipShutdownHandlers: true }
    );
    this.resetCustomVerbTables();
  }

  /**
   * Updates viewport, coordinate space, typing mode, capability flags, prompt options, and flags
   * in place without tearing down mounted extensions, dynamic verbs, VFS files, or journal entries.
   */
  reconfigure(patch: DuplexReconfigureOptions): this {
    if (patch.viewportWidth !== undefined) this.opts.viewportWidth = patch.viewportWidth;
    if (patch.viewportHeight !== undefined) this.opts.viewportHeight = patch.viewportHeight;
    if (patch.coordSpace !== undefined) this.opts.coordSpace = patch.coordSpace;
    if (patch.instantTyping !== undefined) this.opts.instantTyping = patch.instantTyping;
    if ("cursorPreset" in patch) this.opts.cursorPreset = patch.cursorPreset;
    if ("reasoningEffort" in patch) this.opts.reasoningEffort = patch.reasoningEffort;
    if ("customInstructions" in patch) this.opts.customInstructions = patch.customInstructions;
    if ("capabilities" in patch) {
      this.opts.capabilities = patch.capabilities;
      this.applyCapabilityMask(patch.capabilities);
    }
    if (patch.flags) {
      for (const [k, v] of Object.entries(patch.flags)) {
        this.kernel.setFlag(k, v);
      }
    }
    this.parser.updateContext({
      ...(patch.viewportWidth !== undefined ? { viewportWidth: patch.viewportWidth } : {}),
      ...(patch.viewportHeight !== undefined ? { viewportHeight: patch.viewportHeight } : {}),
      ...(patch.coordSpace !== undefined ? { coordSpace: patch.coordSpace } : {}),
      ...(patch.instantTyping !== undefined ? { enableLiveTyping: patch.instantTyping !== false } : {}),
    });
    return this;
  }

  updateViewport(
    viewportWidth: number,
    viewportHeight: number,
    coordSpace?: CoordinateSpace
  ): void {
    this.reconfigure({
      viewportWidth,
      viewportHeight,
      ...(coordSpace ? { coordSpace } : {}),
    });
  }

  private createHookContext(
    boundEpoch: number,
    meta: ExtensionSourceMeta,
    deliveryMode: DuplexDeliveryMode = this.kernel.deliveryMode
  ): DuplexHookContext {
    let activeEpoch = boundEpoch;
    const assertActive = () => this.kernel.assertExtensionActive(meta);
    const uiFacade = this.kernel.createUIFacade(meta.name);
    const extState = this.kernel.getExtensionState(meta.name);
    const self = this;

    return {
      get epoch() {
        return activeEpoch;
      },
      generation: meta.generation,
      get isQuiescent() {
        return self.isQuiescent;
      },
      deliveryMode,
      fence: this.fence,
      vfs: this.vfs,
      ledger: this.ledger,
      timing: this.timing,
      state: extState,
      sharedState: this.sharedState,
      events: this.events,
      get hasUI() {
        return self.kernel.hasUI;
      },
      ui: uiFacade,
      activeTasks: this.activeTasks,
      get latestFrame() {
        return self.currentFrame;
      },
      get lastUserIntentText() {
        return self.recentUserIntentText;
      },
      isHighRiskIntent: () => DEFAULT_HIGH_RISK_REGEX.test(self.recentUserIntentText),
      preempt: (reason, scope = "system", retiredFrameTs) => {
        assertActive();
        const evt = this.preempt(reason, { scope, retiredFrameTs });
        activeEpoch = this.kernel.epoch;
        return evt;
      },
      injectPercept: (percept, opts) => {
        assertActive();
        if (!opts?.allowAcrossEpochs && activeEpoch !== this.kernel.epoch) {
          return { accepted: false, fenced: true };
        }
        const stamped =
          percept.kind === "feedback" ? { ...percept, epoch: activeEpoch } : percept;
        const res = this.coSpeak(stamped);
        return { accepted: res.accepted, fenced: false };
      },
      coSpeak: (perceptOrText) => {
        assertActive();
        return this.coSpeak(perceptOrText);
      },
      steer: (perceptOrText, reason) => {
        assertActive();
        const res = this.steer(perceptOrText, reason);
        activeEpoch = this.kernel.epoch;
        return res;
      },
      followUp: (perceptOrText) => {
        assertActive();
        return this.followUp(perceptOrText);
      },
      recordDeferredFact: (customType, data) => {
        assertActive();
        return this.appendEntry(customType, data, meta.name);
      },
      emitDsl: (dslScript, emitOpts) => {
        assertActive();
        if (activeEpoch !== this.kernel.epoch) {
          return [];
        }
        return this.emitDsl(dslScript, emitOpts);
      },
      appendEntry: (customType, data) => {
        assertActive();
        return this.appendEntry(customType, data, meta.name);
      },
      getEntries: (customType) => {
        assertActive();
        return this.getEntries(customType);
      },
      getFlag: (name) => {
        assertActive();
        return this.kernel.getFlag(name);
      },
      setVerbMask: (rule) => {
        assertActive();
        return this.kernel.setScopedVerbMask(meta.name, rule);
      },
      setActiveVerbs: (verbs) => {
        assertActive();
        this.kernel.setActiveVerbs(verbs);
      },
      getActiveVerbs: () => {
        assertActive();
        return this.kernel.getActiveVerbs();
      },
      registerVerb: (spec) => {
        assertActive();
        this.mountVerbSpec(spec, meta, true);
      },
      compactWindow: (customNote) => {
        assertActive();
        return this.compactWindow(customNote);
      },
      getModel: () => {
        assertActive();
        return this.getModel();
      },
      setModel: (patch) => {
        assertActive();
        return this.setModel(patch, meta.name);
      },
      setReasoningEffort: (effort) => {
        assertActive();
        return this.setReasoningEffort(effort, meta.name);
      },
    };
  }

  private resolveStreamUpdateVerb(upd: CommandStreamUpdate): string | undefined {
    if (upd.typingDelta !== undefined) return "text";
    if (upd.inkPointsDelta !== undefined) return "ink";
    const cmd = upd.command;
    if (!cmd) return undefined;
    if (cmd.kind === "custom") return cmd.verb;
    const builtin = getBuiltinBrowserVerbForCommand(cmd);
    return builtin?.verb ?? cmd.kind;
  }

  private isStreamUpdateVerbActive(upd: CommandStreamUpdate): { active: boolean; verbName?: string } {
    const verbName = this.resolveStreamUpdateVerb(upd);
    if (!verbName) return { active: true };
    return {
      active: this.kernel.isVerbActive(verbName),
      verbName,
    };
  }

  /**
   * Parses and dispatches a DSL script directly onto `S_out(t)`, passing every
   * command through registered `customVerbs` and synchronous `before_action` valves.
   */
  emitDsl(
    dslScript: string,
    opts?: {
      coordSpace?: CoordinateSpace;
      groundingCaptureTs?: number;
      tabGeneration?: number;
      invokeOnMotorUpdates?: boolean;
    }
  ): CommandStreamUpdate[] {
    const boundEpoch = this.kernel.epoch;
    const captureTs = opts?.groundingCaptureTs ?? this.currentFrame?.captureTs ?? Date.now();
    const tabGen =
      opts?.tabGeneration ?? this.currentFrame?.tabGeneration ?? this.fence.tabGeneration;
    if (this.fence.check(captureTs, tabGen).stale) {
      return [];
    }
    const macroParser = new StreamingDslParser({
      idPrefix: `${this.opts.idPrefix ?? "act"}_ext_${++this.macroSeq}`,
      coordSpace: opts?.coordSpace ?? this.opts.coordSpace ?? "norm1000",
      viewportWidth: this.currentFrame?.width ?? this.opts.viewportWidth ?? 1280,
      viewportHeight: this.currentFrame?.height ?? this.opts.viewportHeight ?? 800,
      enableLiveTyping: this.opts.instantTyping !== false,
      enableSpeculativePreviews: this.opts.capabilities?.previews !== false,
      customVerbs: this.customVerbs,
    });
    const normalized = dslScript.endsWith("\n") ? dslScript : `${dslScript}\n`;
    const rawUpdates = [
      ...macroParser.feed(normalized, captureTs, tabGen),
      ...macroParser.flush(captureTs, tabGen),
    ];
    if (rawUpdates.length === 0) return [];
    const res = this.processParsedUpdates(rawUpdates);
    if (res.updates.length > 0 && opts?.invokeOnMotorUpdates !== false) {
      this.opts.onMotorUpdates?.(res.updates, boundEpoch);
    }
    return res.updates;
  }

  markTurnDispatched(): void {
    this.kernel.markTurnDispatched();
  }

  prepareModelPayload<TPayload extends DuplexModelPayload = DuplexModelPayload>(
    payload: TPayload
  ): TPayload | null {
    const out = this.kernel.runOutboundTransformers(payload, (meta) =>
      this.createHookContext(this.kernel.epoch, meta)
    );
    return out as TPayload | null;
  }

  private normalizePerceptOrText(perceptOrText: DuplexPercept | string): DuplexPercept {
    if (typeof perceptOrText === "string") {
      return {
        kind: "steering_text",
        submissionId: `fu_${++this.followUpSeq}`,
        text: perceptOrText,
      };
    }
    return perceptOrText;
  }

  private drainFollowUpsIfQuiescent(): void {
    const drained = this.kernel.drainFollowUps(this.parser.hasPendingLine);
    for (const item of drained) {
      const res = this.ingestPercept(item, { deliveryMode: "follow-up" });
      if (res.accepted && res.percept) {
        this.opts.onFollowUpDrained?.(res.percept, this.kernel.epoch);
      }
    }
  }

  /**
   * Unified Full-Duplex Intent Delivery (`ambient` | `co-speech` | `interrupt` | `follow-up` | `deferred-fact`).
   */
  deliver(
    perceptOrText: DuplexPercept | string,
    opts?: { mode?: DuplexDeliveryMode; reason?: string }
  ): DuplexDeliverResult<DuplexPercept> {
    const mode = opts?.mode ?? "co-speech";
    const percept = this.normalizePerceptOrText(perceptOrText);

    if (mode === "deferred-fact") {
      this.appendEntry("deferred-fact", percept, "deliver");
      return {
        mode,
        accepted: true,
        queued: false,
        preempted: false,
        epoch: this.kernel.epoch,
        percept,
      };
    }

    if (mode === "interrupt") {
      this.preempt(opts?.reason ?? "steer");
      const res = this.ingestPercept(percept, { deliveryMode: "interrupt" });
      if (res.accepted && res.percept) {
        this.opts.onSteerDelivered?.(res.percept, this.kernel.epoch);
      }
      return {
        mode,
        accepted: res.accepted,
        queued: false,
        preempted: true,
        epoch: this.kernel.epoch,
        percept: res.percept,
        droppedBy: res.droppedBy,
      };
    }

    if (mode === "follow-up") {
      if (this.isQuiescent) {
        const res = this.ingestPercept(percept, { deliveryMode: "follow-up" });
        if (res.accepted && res.percept) {
          this.opts.onFollowUpDrained?.(res.percept, this.kernel.epoch);
        }
        return {
          mode,
          accepted: res.accepted,
          queued: false,
          preempted: false,
          epoch: this.kernel.epoch,
          percept: res.percept,
          droppedBy: res.droppedBy,
        };
      }
      this.kernel.enqueueFollowUp(percept);
      return {
        mode,
        accepted: true,
        queued: true,
        preempted: false,
        epoch: this.kernel.epoch,
        percept,
      };
    }

    // `"co-speech"` or `"ambient"`
    const res = this.ingestPercept(percept, { deliveryMode: mode });
    if (mode === "co-speech" && res.accepted && res.percept) {
      this.opts.onCoSpeakDelivered?.(res.percept, this.kernel.epoch);
    }
    return {
      mode,
      accepted: res.accepted,
      queued: false,
      preempted: false,
      epoch: this.kernel.epoch,
      percept: res.percept,
      droppedBy: res.droppedBy,
    };
  }

  coSpeak(perceptOrText: DuplexPercept | string): DuplexDeliverResult<DuplexPercept> {
    return this.deliver(perceptOrText, { mode: "co-speech" });
  }

  steer(
    perceptOrText: DuplexPercept | string,
    reason = "steer"
  ): DuplexDeliverResult<DuplexPercept> {
    return this.deliver(perceptOrText, { mode: "interrupt", reason });
  }

  followUp(perceptOrText: DuplexPercept | string): DuplexDeliverResult<DuplexPercept> {
    return this.deliver(perceptOrText, { mode: "follow-up" });
  }

  ingestPercept(
    percept: DuplexPercept,
    opts?: { deliveryMode?: DuplexDeliveryMode }
  ): IngestPerceptResult {
    const deliveryMode =
      opts?.deliveryMode ??
      (percept.kind === "frame" || percept.kind === "audio" ? "ambient" : "co-speech");
    const prevMode = this.kernel.deliveryMode;
    const prevMutations = this.vfs.mutationCount;
    this.kernel.deliveryMode = deliveryMode;

    try {
      const ctxSource = (meta: ExtensionSourceMeta) =>
        this.createHookContext(this.kernel.epoch, meta, deliveryMode);
      const filtered = this.kernel.runPerceptFilters(percept, ctxSource);
      if (!filtered.accepted || !filtered.percept) {
        return filtered;
      }
      const current = filtered.percept;

      switch (current.kind) {
        case "frame":
          if (current.tabGeneration > this.fence.tabGeneration) {
            this.fence.syncTabGeneration(
              current.tabGeneration,
              this.currentFrame ? current.captureTs : undefined
            );
          }
          this.currentFrame = current;
          this.parser.updateContext({
            viewportWidth: current.width,
            viewportHeight: current.height,
          });
          break;
        case "speech_transcript":
        case "steering_text":
          if (current.text.trim()) {
            this.recentUserIntentText = current.text.trim();
          }
          break;
        case "human_nack":
          this.preempt(current.reason, {
            scope: current.scope,
            retiredFrameTs: current.retiredFrameTs,
            tabGeneration: current.tabGeneration,
          });
          break;
        default:
          break;
      }

      const epochAfter = this.kernel.epoch;
      this.kernel.emitObservation(
        "percept",
        {
          epoch: epochAfter,
          deliveryMode,
          percept: current,
        },
        (meta) => this.createHookContext(epochAfter, meta, deliveryMode)
      );
      return { accepted: true, percept: current };
    } finally {
      this.kernel.deliveryMode = prevMode;
      if (this.vfs.mutationCount !== prevMutations) {
        this.notifyVfsStateUpdated("percept", this.kernel.epoch);
      }
    }
  }

  feedTokens(
    tokenDelta: string,
    opts?: {
      groundingCaptureTs?: number;
      tabGeneration?: number;
      sourceEpoch?: number;
    }
  ): FeedTokensResult {
    if (opts?.sourceEpoch !== undefined && opts.sourceEpoch < this.kernel.epoch) {
      return {
        epoch: this.kernel.epoch,
        batchSeq: this.currentBatchSeq,
        updates: [],
        impulses: [],
        blocked: [],
        rewritten: [],
      };
    }

    const captureTs = opts?.groundingCaptureTs ?? this.currentFrame?.captureTs ?? Date.now();
    const tabGen =
      opts?.tabGeneration ?? this.currentFrame?.tabGeneration ?? this.fence.tabGeneration;

    const fenceCheck = this.fence.check(captureTs, tabGen);
    if (fenceCheck.stale) {
      return {
        epoch: this.kernel.epoch,
        batchSeq: this.currentBatchSeq,
        updates: [],
        impulses: [],
        blocked: [{ commandId: "fenced", reason: fenceCheck.reason ?? "Stale frame fenced" }],
        rewritten: [],
      };
    }

    if (tokenDelta) {
      this.kernel.beginStreaming();
      this.kernel.markTurnCompleted();
      this.timing.onTokenDelta();
      this.ledger.appendText("assistant_dsl", tokenDelta, this.kernel.epoch);
    }

    const rawUpdates = this.parser.feed(tokenDelta, captureTs, tabGen);
    const out = this.processParsedUpdates(rawUpdates);
    if (
      out.updates.some(
        (u) => u.op === "ready" && (u.command?.kind === "idle" || u.command?.kind === "stop")
      ) &&
      !this.parser.hasPendingLine
    ) {
      this.kernel.endStreaming();
      this.kernel.markTurnCompleted();
      this.drainFollowUpsIfQuiescent();
    }
    return out;
  }

  flushTokens(opts?: { groundingCaptureTs?: number; tabGeneration?: number }): FeedTokensResult {
    this.kernel.endStreaming();
    this.kernel.markTurnCompleted();
    const captureTs = opts?.groundingCaptureTs ?? this.currentFrame?.captureTs ?? Date.now();
    const tabGen =
      opts?.tabGeneration ?? this.currentFrame?.tabGeneration ?? this.fence.tabGeneration;
    const fenceCheck = this.fence.check(captureTs, tabGen);
    if (fenceCheck.stale) {
      this.parser.cancelInFlight("Stale flush discarded", captureTs, tabGen);
      this.drainFollowUpsIfQuiescent();
      return {
        epoch: this.kernel.epoch,
        batchSeq: this.currentBatchSeq,
        updates: [],
        impulses: [],
        blocked: [],
        rewritten: [],
      };
    }
    const rawUpdates = this.parser.flush(captureTs, tabGen);
    const out = this.processParsedUpdates(rawUpdates);
    this.drainFollowUpsIfQuiescent();
    return out;
  }

  private processParsedUpdates(rawUpdates: CommandStreamUpdate[]): FeedTokensResult {
    const epoch = this.kernel.epoch;
    if (rawUpdates.length === 0) {
      return {
        epoch,
        batchSeq: this.currentBatchSeq,
        updates: [],
        impulses: [],
        blocked: [],
        rewritten: [],
      };
    }

    const batchSeq = ++this.currentBatchSeq;
    const acceptedUpdates: CommandStreamUpdate[] = [];
    const impulses: DuplexImpulse[] = [];
    const blocked: Array<{ commandId: string; rawLine?: string; reason: string }> = [];
    const rewritten: Array<{
      commandId: string;
      fromKind: string;
      toKind: string;
      reason?: string;
    }> = [];

    const ctxCache = new Map<string, DuplexHookContext>();
    const getExtCtx = (meta: ExtensionSourceMeta) => {
      const key = `${meta.generation}:${meta.name}`;
      let cached = ctxCache.get(key);
      if (!cached) {
        cached = this.createHookContext(epoch, meta);
        ctxCache.set(key, cached);
      }
      return cached;
    };

    const blockedIds = new Set<string>();

    for (const upd of rawUpdates) {
      if (blockedIds.has(upd.id)) continue;

      const activeCheck = this.isStreamUpdateVerbActive(upd);
      if (!activeCheck.active) {
        blockedIds.add(upd.id);
        const reason = `Verb "${activeCheck.verbName ?? "unknown"}" is inactive in current mode`;
        blocked.push({ commandId: upd.id, rawLine: upd.rawLine, reason });
        const cancelledUpd: CommandStreamUpdate = {
          id: upd.id,
          op: "cancelled",
          rawLine: upd.rawLine,
          inputFrameCaptureTs: upd.inputFrameCaptureTs,
          tabGeneration: upd.tabGeneration,
          reason,
        };
        acceptedUpdates.push(cancelledUpd);
        this.kernel.emitObservation(
          "action",
          {
            seq: batchSeq,
            epoch,
            verb: activeCheck.verbName,
            update: {
              id: cancelledUpd.id,
              op: "cancelled",
              epoch,
              rawLine: cancelledUpd.rawLine,
              reason,
            },
            emittedAtMs: Date.now(),
          },
          getExtCtx
        );
        continue;
      }

      const initialImpulse: DuplexImpulse = {
        seq: batchSeq,
        epoch,
        batchSeq,
        verb: activeCheck.verbName,
        update: upd,
        emittedAtMs: Date.now(),
      };

      const valveOut = this.kernel.runBeforeActionValves(
        initialImpulse,
        (imp) => imp.update.command,
        (imp, nextCmd, origCmd, reason) => {
          const prevCmd = imp.update.command;
          if (prevCmd) {
            rewritten.push({
              commandId: upd.id,
              fromKind: prevCmd.kind,
              toKind: nextCmd.kind,
              reason,
            });
          }
          return {
            ...imp,
            rewrittenFrom: imp.rewrittenFrom ?? origCmd,
            rewriteReason: reason,
            update: {
              ...imp.update,
              command: nextCmd,
            },
          };
        },
        getExtCtx
      );

      if (!valveOut.allowed) {
        const blockReason = valveOut.blockReason ?? "Blocked by policy valve";
        blockedIds.add(upd.id);
        blocked.push({
          commandId: upd.id,
          rawLine: upd.rawLine,
          reason: blockReason,
        });
        const cancelledUpd: CommandStreamUpdate = {
          id: upd.id,
          op: "cancelled",
          rawLine: upd.rawLine,
          inputFrameCaptureTs: upd.inputFrameCaptureTs,
          tabGeneration: upd.tabGeneration,
          reason: blockReason,
        };
        acceptedUpdates.push(cancelledUpd);
        this.kernel.emitObservation(
          "action",
          {
            seq: batchSeq,
            epoch,
            verb: activeCheck.verbName,
            update: {
              id: cancelledUpd.id,
              op: "cancelled",
              epoch,
              rawLine: cancelledUpd.rawLine,
              reason: blockReason,
            },
            emittedAtMs: initialImpulse.emittedAtMs,
          },
          getExtCtx
        );
        if (valveOut.preemptRequested) {
          this.preempt(blockReason, { scope: "system" });
          break;
        }
        continue;
      }

      const finalImpulse = valveOut.impulse;
      if (finalImpulse.update.op === "begin" && finalImpulse.update.previewTarget) {
        this.timing.onSpeculativeBegin();
      } else if (finalImpulse.update.op === "ready" && finalImpulse.update.command) {
        this.timing.onCommandReady(finalImpulse.update.inputFrameCaptureTs);
      }

      acceptedUpdates.push(finalImpulse.update);
      impulses.push(finalImpulse);

      this.kernel.emitObservation(
        "action",
        {
          seq: batchSeq,
          epoch,
          verb: finalImpulse.verb ?? finalImpulse.update.command?.kind,
          rewrittenFrom: finalImpulse.rewrittenFrom,
          rewriteReason: finalImpulse.rewriteReason,
          update: {
            id: finalImpulse.update.id,
            op: finalImpulse.update.op,
            epoch,
            rawLine: finalImpulse.update.rawLine,
            preview: finalImpulse.update.previewTarget,
            delta: finalImpulse.update.typingDelta,
            action: finalImpulse.update.command,
            reason: finalImpulse.update.reason,
          },
          emittedAtMs: finalImpulse.emittedAtMs,
        },
        getExtCtx
      );

      // Execute host-memory & custom `"effect"` verbs ONLY AFTER `before_action` policy gates approve!
      if (finalImpulse.update.op === "ready" && finalImpulse.update.command && !valveOut.skipExecute) {
        const readyCmd = finalImpulse.update.command;
        if (readyCmd.kind === "custom") {
          this.dispatchCustomVerbExecution(finalImpulse.update, epoch);
        } else {
          this.executeApprovedBuiltinEffect(finalImpulse.update, readyCmd, epoch);
        }
      }
    }

    return {
      epoch: this.kernel.epoch,
      batchSeq,
      updates: acceptedUpdates,
      impulses,
      blocked,
      rewritten,
    };
  }

  /**
   * Executes built-in host session/memory `"effect"` verbs (`task`, `stop`, `vfs`, `vfs_patch`,
   * `context`, `history`) AFTER `before_action` security gates approve, routing outputs and
   * patch anchor errors through `recordToolReceipt` (`pi.on("tool_result")`).
   */
  private executeApprovedBuiltinEffect(
    update: CommandStreamUpdate,
    cmd: Exclude<DslCommand, { kind: "custom" }>,
    boundEpoch: number
  ): void {
    const startMs = Date.now();
    const prevMutations = this.vfs.mutationCount;

    switch (cmd.kind) {
      case "task": {
        const existing = this.activeTasks.get(cmd.alias);
        const nextStatus: SpokenTaskState["status"] =
          cmd.op === "finish"
            ? "completed"
            : cmd.op === "dismiss"
              ? "cancelled"
              : cmd.op === "queue"
                ? "queued"
                : "active";
        const updated: SpokenTaskState = {
          alias: cmd.alias,
          summary: cmd.summary || existing?.summary || cmd.alias,
          status: nextStatus,
          createdAt: existing?.createdAt ?? Date.now(),
        };
        this.activeTasks.set(cmd.alias, updated);
        this.events.emit("task:updated", updated);
        break;
      }

      case "stop": {
        for (const task of this.activeTasks.values()) {
          if (task.status === "active") {
            task.status = "completed";
            this.events.emit("task:updated", task);
          }
        }
        break;
      }

      case "vfs": {
        if (cmd.op === "write" && cmd.path && cmd.content !== undefined) {
          this.vfs.write(cmd.path, cmd.content);
          this.recordToolReceipt({
            verb: "vfs.write",
            callId: update.id,
            status: "ok",
            verbParams: { path: cmd.path },
            durationMs: Date.now() - startMs,
            epoch: boundEpoch,
            injectFeedback: false,
          });
        } else if (cmd.op === "append" && cmd.path && cmd.content !== undefined) {
          this.vfs.append(cmd.path, cmd.content);
          this.recordToolReceipt({
            verb: "vfs.append",
            callId: update.id,
            status: "ok",
            verbParams: { path: cmd.path },
            durationMs: Date.now() - startMs,
            epoch: boundEpoch,
            injectFeedback: false,
          });
        } else if (cmd.op === "read" && cmd.path) {
          const text = this.vfs.read(cmd.path, cmd.offset, cmd.limit);
          this.recordToolReceipt({
            verb: "vfs.read",
            callId: update.id,
            status: "ok",
            output: text,
            verbParams: { path: cmd.path, offset: cmd.offset, limit: cmd.limit },
            durationMs: Date.now() - startMs,
            epoch: boundEpoch,
            injectFeedback: true,
          });
        } else if (cmd.op === "search" && cmd.content) {
          const text = this.vfs.search(cmd.content);
          this.recordToolReceipt({
            verb: "vfs.search",
            callId: update.id,
            status: "ok",
            output: text,
            verbParams: { query: cmd.content },
            durationMs: Date.now() - startMs,
            epoch: boundEpoch,
            injectFeedback: true,
          });
        } else if (cmd.op === "list") {
          const listing = this.vfs
            .list(cmd.path)
            .map((f) => `${f.path} (rev ${f.revision}): ${f.content.slice(0, 80)}`)
            .join("\n");
          this.recordToolReceipt({
            verb: "vfs.list",
            callId: update.id,
            status: "ok",
            output: listing || "(empty VFS)",
            verbParams: { prefix: cmd.path },
            durationMs: Date.now() - startMs,
            epoch: boundEpoch,
            injectFeedback: true,
          });
        }
        break;
      }

      case "vfs_patch": {
        const res = this.vfs.applyPatch(cmd.patchText);
        if (res.errors.length > 0) {
          const errText = `VFS patch failed: ${res.errors.join("; ")}`;
          this.recordToolReceipt({
            verb: "vfs.patch",
            callId: update.id,
            status: "error",
            isError: true,
            error: errText,
            output: errText,
            durationMs: Date.now() - startMs,
            epoch: boundEpoch,
            injectFeedback: true,
          });
        } else {
          this.recordToolReceipt({
            verb: "vfs.patch",
            callId: update.id,
            status: "ok",
            details: { applied: res.applied },
            durationMs: Date.now() - startMs,
            epoch: boundEpoch,
            injectFeedback: false,
          });
        }
        break;
      }

      case "context": {
        if (cmd.op === "new") {
          this.compactWindow(cmd.summary || "Context compacted");
        } else if (cmd.op === "remaining") {
          const text = `window=#${this.ledger.windowId}, used=${this.ledger.usedPercent}%, remainingTokens=${this.ledger.remainingTokens}`;
          this.recordToolReceipt({
            verb: "context.remaining",
            callId: update.id,
            status: "ok",
            output: text,
            durationMs: Date.now() - startMs,
            epoch: boundEpoch,
            injectFeedback: true,
          });
        }
        break;
      }

      case "history": {
        const digest =
          cmd.op === "windows"
            ? this.ledger.formatWindowsDigest()
            : this.ledger.formatWindowItems(cmd.windowId);
        this.recordToolReceipt({
          verb: `history.${cmd.op}`,
          callId: update.id,
          status: "ok",
          output: digest,
          verbParams: { windowId: cmd.windowId },
          durationMs: Date.now() - startMs,
          epoch: boundEpoch,
          injectFeedback: true,
        });
        break;
      }

      default:
        break;
    }

    if (this.vfs.mutationCount !== prevMutations) {
      this.notifyVfsStateUpdated(`verb:${cmd.kind}`, boundEpoch);
    }
  }

  notifyVfsStateUpdated(reason: string, epoch = this.kernel.epoch): void {
    this.events.emit("vfs:updated", { revision: this.vfs.revision, reason });
    this.kernel.emitObservation(
      "state_updated",
      { revision: this.vfs.revision, reason },
      (meta) => this.createHookContext(epoch, meta)
    );
  }

  private dispatchCustomVerbExecution(update: CommandStreamUpdate, boundEpoch: number): void {
    const cmd = update.command;
    if (!cmd || cmd.kind !== "custom") return;
    const spec = this.customVerbs.get(cmd.verb.toLowerCase());
    if (!spec?.execute) {
      this.opts.onCustomVerbCompleted?.(cmd.verb, update.rawLine, boundEpoch);
      return;
    }

    const ownerMeta =
      this.customVerbOwners.get(spec.verb.trim().toLowerCase()) ?? {
        name: "custom",
        generation: this.kernel.generation,
        active: true,
      };
    const hookCtx = this.createHookContext(boundEpoch, ownerMeta);
    const ctxSource = (meta: ExtensionSourceMeta) => this.createHookContext(boundEpoch, meta);
    let prevMut = this.vfs.mutationCount;

    this.kernel.executeBoundedEffect<DuplexVerbExecutionContext, void | string>({
      verb: spec.verb,
      callId: update.id,
      boundEpoch,
      params: cmd.params,
      executionMode: spec.executionMode,
      defaultProgressFeedback: false,
      extraIsStale: () =>
        !ownerMeta.active ||
        this.fence.check(update.inputFrameCaptureTs, update.tabGeneration).stale,
      buildExecContext: ({ signal, isStale, emitProgress }) =>
        Object.assign(hookCtx, {
          commandId: update.id,
          callId: update.id,
          inputFrameCaptureTs: update.inputFrameCaptureTs,
          tabGeneration: update.tabGeneration,
          signal,
          isStale,
          emitProgress,
        }),
      execute: (execCtx) => {
        prevMut = this.vfs.mutationCount;
        return spec.execute!(cmd.params, execCtx);
      },
      mapOutput: (rawOut) => {
        const text = typeof rawOut === "string" ? rawOut : undefined;
        return {
          output: text,
          injectFeedback: text !== undefined,
        };
      },
      onDeliverResult: (reduced, _isPartial, injectFeedback) => {
        if (injectFeedback && typeof reduced.output === "string" && reduced.output.trim()) {
          return this.coSpeak({
            kind: "feedback",
            source: spec.verb,
            text: reduced.output.trim(),
            epoch: boundEpoch,
            isError: reduced.isError || undefined,
          }).accepted;
        }
        return true;
      },
      onCompleted: () => {
        if (this.vfs.mutationCount !== prevMut) {
          this.notifyVfsStateUpdated(`custom:${spec.verb}`, boundEpoch);
        }
        this.opts.onCustomVerbCompleted?.(spec.verb, update.rawLine, boundEpoch);
      },
      onSettled: () => this.drainFollowUpsIfQuiescent(),
      ctxSource,
    });
  }

  /**
   * Atomically advances the monotonic causal `epoch`, cancels in-flight parser state,
   * retires stale display frames, truncates uncommitted ledger tail tokens, and
   * notifies `pi.on("preempt")` + `pi.observe("preempt")` + `watch()`.
   */
  preempt(
    reason: string,
    opts?: {
      scope?: InputScope | "escape" | "system";
      retiredFrameTs?: number;
      tabGeneration?: number;
      confirmedCommandLines?: string[];
      invokeOnMotorUpdates?: boolean;
    }
  ): PreemptEvent {
    const retireTs = opts?.retiredFrameTs ?? this.currentFrame?.captureTs;
    if (retireTs !== undefined) {
      this.fence.retireUpTo(retireTs);
    }
    const effectiveRetireTs = retireTs ?? 0;
    if (opts?.tabGeneration !== undefined && opts.tabGeneration > this.fence.tabGeneration) {
      this.fence.advanceTabGeneration(effectiveRetireTs);
    }

    const cancelledUpdates = this.parser.cancelInFlight(
      reason,
      effectiveRetireTs,
      this.fence.tabGeneration
    );

    const confirmed = opts?.confirmedCommandLines ?? [];
    this.ledger.truncateUnconfirmedAssistantTail(confirmed, this.kernel.epoch);

    const recoveryPrompt = buildNackRecoveryPrompt(
      opts?.scope === "system" ? "escape" : opts?.scope ?? "escape",
      effectiveRetireTs,
      reason
    );

    const evt = this.kernel.advanceEpoch(
      reason,
      (epoch, previousEpoch, discardedFollowUps) => ({
        epoch,
        previousEpoch,
        reason,
        scope: opts?.scope ?? "system",
        retiredFrameTs: effectiveRetireTs,
        tabGeneration: this.fence.tabGeneration,
        cancelledUpdates,
        recoveryPrompt,
        discardedFollowUps,
      }),
      (meta) => this.createHookContext(this.kernel.epoch, meta)
    );

    this.kernel.emitObservation(
      "preempt",
      {
        epoch: evt.epoch,
        previousEpoch: evt.previousEpoch,
        reason: evt.reason,
        cancelledUpdates: evt.cancelledUpdates.map((u) => ({
          id: u.id,
          op: u.op,
          epoch: evt.epoch,
          rawLine: u.rawLine,
          reason: u.reason,
        })),
        discardedFollowUps: evt.discardedFollowUps,
      },
      (meta) => this.createHookContext(evt.epoch, meta)
    );

    if (opts?.invokeOnMotorUpdates !== false && cancelledUpdates.length > 0) {
      this.opts.onMotorUpdates?.(cancelledUpdates, evt.epoch);
    }
    return evt;
  }

  buildSystemPrompt(
    overrides: Partial<Parameters<typeof buildSkydiveBrowserSystemPrompt>[0]> = {}
  ): string {
    let prompt = buildSkydiveBrowserSystemPrompt({
      viewportWidth: this.opts.viewportWidth ?? 1280,
      viewportHeight: this.opts.viewportHeight ?? 800,
      coordSpace: this.opts.coordSpace ?? "norm1000",
      cursorPreset: this.opts.cursorPreset,
      reasoningEffort: this.opts.reasoningEffort,
      capabilities: this.opts.capabilities,
      vfsMemoryDigest: this.vfs.snapshotDigest(),
      customInstructions: this.opts.customInstructions,
      ...overrides,
    });

    const activeCustomSpecs = [...this.primaryCustomVerbs.values()].filter((spec) =>
      this.kernel.isVerbActive(spec.verb)
    );
    if (activeCustomSpecs.length > 0) {
      const verbLines: string[] = ["", "EXTENSION DSL VERBS (1 command per line, zero JSON):"];
      for (const spec of activeCustomSpecs) {
        verbLines.push(
          spec.guideline ? `- \`${spec.syntax}\` — ${spec.guideline}` : `- \`${spec.syntax}\``
        );
      }
      prompt += `\n${verbLines.join("\n")}`;
    }

    const activeVerbs = this.kernel.getActiveVerbs();
    if (activeVerbs !== null) {
      prompt += `\n\nACTIVE VERB SCOPE: Emit ONLY [${activeVerbs.join(", ")}]. All other verbs are temporarily disabled.`;
    }

    return this.kernel.runPromptMutators(prompt, (meta) =>
      this.createHookContext(this.kernel.epoch, meta)
    );
  }

  buildEbnfGrammar(): string {
    const extraRules: Array<{ ruleName: string; body: string }> = [];
    for (const spec of this.primaryCustomVerbs.values()) {
      if (spec.ebnfRule?.trim() && this.kernel.isVerbActive(spec.verb)) {
        const safeName = `${spec.verb.replace(/[^a-zA-Z0-9_]/g, "_")}_ext_cmd`;
        extraRules.push({ ruleName: safeName, body: spec.ebnfRule.trim() });
      }
    }
    const hasActiveScope = this.kernel.getActiveVerbs() !== null;
    if (!hasActiveScope && extraRules.length === 0) return SKYDIVE_DSL_EBNF_GRAMMAR;
    return buildFilteredSkydiveEbnfGrammar(
      hasActiveScope ? (v) => this.kernel.isVerbActive(v) : null,
      extraRules
    );
  }

  diagnostics(): DuplexDiagnostics {
    const k = this.kernel.stats();
    return {
      epoch: k.epoch,
      generation: k.generation,
      batchSeq: this.currentBatchSeq,
      extensions: k.extensions,
      customVerbs: Array.from(this.primaryCustomVerbs.keys()),
      verbConflicts: this.kernel.getVerbConflicts(),
      commands: k.commands,
      shortcuts: k.shortcuts,
      shortcutConflicts: k.shortcutConflicts,
      flags: k.flags,
      flagConflicts: k.flagConflicts,
      activeVerbs: k.activeVerbs,
      valveCalls: k.valveCalls,
      maxValveUs: k.maxValveUs,
      meanValveUs: k.meanValveUs,
      tapErrors: k.observerErrors,
      observerErrors: k.observerErrors,
      extensionErrors: k.extensionErrors,
      errorsByExtension: k.errorsByExtension,
      entryCount: k.entryCount,
      motorBatchesAcked: this.motorAckCount,
      inFlightVerbs: this.kernel.inFlightEffects,
      followUpQueued: this.kernel.followUpQueuedCount,
      quiescent: this.isQuiescent,
      statuses: k.statuses,
      widgets: k.widgets,
      model: k.model,
      vfsDigest: this.vfs.snapshotDigest(),
      windowId: this.ledger.windowId,
      windowUsedPercent: this.ledger.usedPercent,
      timing: this.timing.snapshot(),
    };
  }
}
