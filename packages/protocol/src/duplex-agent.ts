import {
  DuplexKernelEngine,
  createLinkedExecutionSignal,
  type DuplexCommandInfo,
  type DuplexCommandResult,
  type DuplexCommandSpec,
  type DuplexDeliverResult,
  type DuplexDeliveryMode,
  type DuplexEventBus,
  type DuplexFlagConflict,
  type DuplexFlagInfo,
  type DuplexFlagSpec,
  type DuplexFlagValue,
  type DuplexJournalEntry,
  type DuplexQueueMode,
  type DuplexUIBindings,
  type DuplexUIFacade,
  type DuplexVerbConflict,
  type VerbExecutionMode,
} from "@openskydive/duplex-core";
import {
  ContextWindowLedger,
  type WindowResetSummary,
} from "./context-window.js";
import {
  StreamingDslParser,
  type CustomVerbDefinition,
} from "./dsl.js";
import type {
  AVASTimingSnapshot,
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
 * THE FULL-DUPLEX AGENT PARADIGM (`DuplexAgent` Kernel)
 *
 * First-principles departure from half-duplex ReAct loops (`pi` / Turn-EOS):
 *
 * 1. Continuous Dual-Stream (`S_in(t) || S_out(t)`):
 *    Half-duplex agents own `Input <-> Output` turn switching (`while (toolCalls)`).
 *    Full-duplex Omni models internalize turn-taking (`idle` + continuous listening).
 *    The harness is no longer a turn loop — it is a concurrent Sensory-Motor Bus.
 *
 * 2. Prefix-Streaming Verb DSL & O(1) Parser (Replaces JSON `Tool Call`):
 *    Waiting for closing `}` in JSON schemas stalls actuation. Actions stream as
 *    4-6 token lines (`begin -> delta -> ready -> cancelled`), moving pointers
 *    and typing characters *before* newline `\n` arrives.
 *
 * 3. Non-Blocking Extension Primitives (Replaces `await on("tool_call")`):
 *    - `onPercept` (Afferent Filter, sync): shields, deduplicates, or enriches S_in(t).
 *    - `onImpulse` (Efferent Valve, strictly sync <0.1ms, ZERO `await`): allows,
 *      blocks, or *transmutes* instantaneous commands into temporal ones (e.g.
 *      rewriting `click` -> `confirm 5000` instead of pausing the token stream).
 *    - `tap` (Detached Observer, microtask-isolated): telemetry, logging, & traces
 *      with zero backpressure or failure propagation onto the real-time hot path.
 *    - `registerVerb` (1-line DSL Grammar + Epoch-Fenced Async Feedback): extends
 *      the motor vocabulary in ~8 prompt tokens instead of 200-token JSON schemas.
 *
 * 4. Monotonic Causal Epochs (`epoch` + `DisplayFrameFence`):
 *    Replaces discrete turn IDs. Every barge-in or page navigation atomically
 *    increments `epoch++`, fencing out stale tokens and late async callbacks in O(1).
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
      data?: unknown;
    };

export interface DuplexImpulse {
  epoch: number;
  batchSeq: number;
  update: CommandStreamUpdate;
  rewrittenFrom?: DslCommand;
  rewriteReason?: string;
  emittedAtMs: number;
}

export type ImpulseDecision =
  | void
  | { action: "allow" }
  | {
      action: "rewrite";
      command: DslCommand;
      reason?: string;
    }
  | {
      action: "block";
      reason: string;
      preempt?: boolean;
    };

export interface PreemptEvent {
  epoch: number;
  previousEpoch: number;
  reason: string;
  scope: InputScope | "escape" | "system";
  retiredFrameTs: number;
  tabGeneration: number;
  cancelledUpdates: CommandStreamUpdate[];
  recoveryPrompt: string;
  /** Queued `followUp` payloads discarded by this abort (`pi` `harness-v2` abort payload recovery parity). */
  discardedFollowUps: DuplexPercept[];
}

export interface VerbExecutionResult {
  verb: string;
  epoch: number;
  fenced: boolean;
  durationMs: number;
  output?: string;
  partial?: boolean;
  suppressed?: boolean;
  error?: string;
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
  heldModifiers?: string[];
  cursor?: Point2D;
}

export interface DuplexVerbResultEvent {
  verb: string;
  commandId: string;
  epoch: number;
  params: Record<string, unknown>;
  output?: string;
  partial: boolean;
  isError: boolean;
  error?: string;
}

export interface DuplexHookContext {
  readonly epoch: number;
  readonly generation: number;
  /** Live continuous-time phase indicator: `true` when no token stream, pending turn, partial line, or async verb is active. */
  readonly isQuiescent: boolean;
  /** Intent delivery mode of the active percept (`"co-speech" | "interrupt" | "follow-up"`, `pi` `streamingBehavior` counterpart). */
  readonly deliveryMode: DuplexDeliveryMode;
  readonly fence: DisplayFrameFence;
  readonly vfs: VirtualFileSystem;
  readonly ledger: ContextWindowLedger;
  readonly timing: AVASTimingProfiler;
  readonly state: Map<string, unknown>;
  /** Reload-safe inter-extension pub/sub bus (`pi.events` counterpart). */
  readonly events: DuplexEventBus;
  /** Whether an interactive UI host (e.g. Chrome MV3 SidePanel) is attached (`pi` `ctx.hasUI` counterpart). */
  readonly hasUI: boolean;
  /** Mode-adaptive non-blocking UI facade (`pi` `ctx.ui` counterpart; safe no-op in headless mode). */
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
  /** Simultaneous co-speech percept/text injection onto `S_in(t)` without interrupting `S_out(t)` (`0 ms` zero-preempt). */
  coSpeak: (
    perceptOrText: DuplexPercept | string
  ) => DuplexDeliverResult<DuplexPercept>;
  /** Corrective `0 ms` preempt (`epoch++`) + immediate percept/text injection (`pi` `deliverAs: "steer"` counterpart). */
  steer: (
    perceptOrText: DuplexPercept | string,
    reason?: string
  ) => DuplexDeliverResult<DuplexPercept>;
  /** Queues percept/text until `S_out(t)` + async verbs settle, or delivers immediately if quiescent (`pi` `deliverAs: "followUp"` counterpart). */
  followUp: (
    perceptOrText: DuplexPercept | string
  ) => DuplexDeliverResult<DuplexPercept>;
  /**
   * Emits composite motor / Liquid-Glass visual DSL lines onto `S_out(t)`.
   * Automatically causal-epoch-fenced (`returns []` if `epoch` advanced) and
   * routed through synchronous `onImpulse` safety valves before `onMotorUpdates`.
   */
  emitDsl: (
    dslScript: string,
    opts?: {
      coordSpace?: CoordinateSpace;
      groundingCaptureTs?: number;
      tabGeneration?: number;
    }
  ) => CommandStreamUpdate[];
  /** Appends an immutable event-sourced state record without entering the LLM prompt (`pi.appendEntry` counterpart). */
  appendEntry: <TData = unknown>(customType: string, data: TData) => DuplexJournalEntry<TData>;
  /** Reads persisted event-sourced records across `/reload` or session restore (`pi` `sessionManager.getEntries` counterpart). */
  getEntries: <TData = unknown>(customType?: string) => DuplexJournalEntry<TData>[];
  /** Reads a CLI / runtime extension flag value (`pi.getFlag` counterpart). */
  getFlag: (name: string) => DuplexFlagValue | undefined;
  /** Dynamically restricts active DSL verbs across EBNF logit mask & motor stream (`pi.setActiveTools` counterpart). */
  setActiveVerbs: (verbs: readonly string[] | null) => void;
  getActiveVerbs: () => string[] | null;
  /** Dynamically registers a new DSL verb at runtime (`pi` `dynamic-tools.ts` counterpart), emitting `"verbs:registered"`. */
  registerVerb: <TParams extends object = Record<string, unknown>>(
    spec: DuplexVerbSpec<TParams>
  ) => void;
  /** Advances the rolling context window while preserving structured extension state via `onCompact` (`0 ms` stream stall). */
  compactWindow: (customNote?: string) => WindowResetSummary;
}

export interface DuplexVerbExecutionContext extends DuplexHookContext {
  readonly commandId: string;
  readonly inputFrameCaptureTs: number;
  readonly tabGeneration: number;
  /** Zero-latency `AbortSignal` aborted immediately when `preempt()` (`epoch++`) or `/reload` (`generation++`) fires. */
  readonly signal: AbortSignal;
  isStale: () => boolean;
  /**
   * Streams partial execution progress (`pi` `AgentToolUpdateCallback` / `onUpdate` counterpart).
   * Scoped strictly to the running `execute()` invocation; calls after settlement, `preempt()`, or `/reload` are ignored.
   */
  emitProgress: (
    progressText: string,
    opts?: { injectFeedback?: boolean }
  ) => { accepted: boolean; fenced: boolean };
}

export interface DuplexVerbSpec<TParams extends object = Record<string, unknown>>
  extends CustomVerbDefinition<TParams> {
  /**
   * Concurrency mode for async `execute` (`pi` `AgentTool.executionMode` counterpart):
   * - `"parallel"` (default): zero head-of-line blocking across consecutive verb lines.
   * - `"sequential"`: queues async executions in strict arrival order and skips queued items in 0 ms on preempt/reload.
   */
  executionMode?: VerbExecutionMode;
  /**
   * Non-blocking execution handler invoked when the verb reaches `ready`.
   * May be synchronous or async; async side-effects via `ctx.injectPercept`
   * are automatically fenced and `ctx.signal` aborts immediately on preempt/reload.
   */
  execute?: (
    params: TParams,
    ctx: DuplexVerbExecutionContext
  ) => void | string | Promise<void | string>;
}

export type PerceptFilter = (
  percept: DuplexPercept,
  ctx: DuplexHookContext
) => DuplexPercept | null | undefined;

export type ImpulseValve = (
  impulse: DuplexImpulse,
  ctx: DuplexHookContext
) => ImpulseDecision;

export type VerbResultMutator = (
  event: DuplexVerbResultEvent,
  ctx: DuplexHookContext
) => string | null | void | undefined;

export interface TapEventMap {
  percept: DuplexPercept;
  impulse: DuplexImpulse;
  preempt: PreemptEvent;
  verb_result: VerbExecutionResult;
  motor_ack: DuplexMotorAck;
}

export type TapChannel = keyof TapEventMap;
export type WildcardTapEvent = {
  [K in TapChannel]: { channel: K; payload: TapEventMap[K] };
}[TapChannel];

export type StreamTap<K extends TapChannel = TapChannel> = (
  payload: TapEventMap[K],
  ctx: DuplexHookContext
) => unknown;

export interface DuplexTapFn {
  (
    channel: "*",
    observer: (event: WildcardTapEvent, ctx: DuplexHookContext) => unknown
  ): void;
  <K extends TapChannel>(channel: K, observer: StreamTap<K>): void;
}

export type PromptMutator = (
  currentPrompt: string,
  ctx: DuplexHookContext
) => string;

export type DuplexModelPayload =
  | {
      kind: "text_turn";
      role: "user" | "feedback";
      text: string;
      rawUserText?: string;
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

export type ModelPayloadMutator = (
  payload: DuplexModelPayload,
  ctx: DuplexHookContext
) => DuplexModelPayload | null | void | undefined;

export interface DuplexCompactEvent {
  windowId: number;
  usedPercent: number;
  tokenPosition: number;
  requestedNote?: string;
}

export type CompactMutator = (
  event: DuplexCompactEvent,
  ctx: DuplexHookContext
) => string | void | undefined;

export type PreemptListener = (
  event: PreemptEvent,
  ctx: DuplexHookContext
) => void;

export interface DuplexExtensionAPI {
  /** Assign a human-readable identifier for diagnostics and hot-reload. */
  name: (extensionName: string) => void;
  /** Reload-safe inter-extension pub/sub bus (`pi.events` counterpart). */
  readonly events: DuplexEventBus;
  /** Mode-adaptive non-blocking UI facade (`pi` `ctx.ui` counterpart). */
  readonly ui: DuplexUIFacade;
  /** Appends an immutable event-sourced state record without entering the LLM prompt (`pi.appendEntry` counterpart). */
  appendEntry: <TData = unknown>(customType: string, data: TData) => DuplexJournalEntry<TData>;
  /** Reads persisted event-sourced records during mount or `/reload` (`pi` `getEntries` counterpart). */
  getEntries: <TData = unknown>(customType?: string) => DuplexJournalEntry<TData>[];
  /** Synchronous sensory filter (`< 1 ms`) on the afferent stream `S_in(t)`. Return `null` to drop/shield. */
  onPercept: (filter: PerceptFilter) => void;
  /** Strictly synchronous (`< 0.1 ms`, ZERO `await`) motor valve on `S_out(t)`. */
  onImpulse: (valve: ImpulseValve) => void;
  /**
   * Sequential post-execution verb result patch/redaction chain (`pi` `afterToolCall` / `tool_result` counterpart).
   * Return modified string to transform feedback, `null` to suppress injection, or `undefined` to keep unchanged.
   */
  onVerbResult: (mutator: VerbResultMutator) => void;
  /** Detached zero-backpressure side-channel observer (`"*"` | `percept` | `impulse` | `preempt` | `verb_result` | `motor_ack`). */
  tap: DuplexTapFn;
  /** Register a 1-line streaming DSL verb into the O(1) parser, system prompt, and EBNF grammar. */
  registerVerb: <TParams extends object = Record<string, unknown>>(
    spec: DuplexVerbSpec<TParams>
  ) => void;
  /** Register an interactive `/command` (`pi.registerCommand` counterpart). */
  registerCommand: (name: string, spec: DuplexCommandSpec<DuplexHookContext>) => void;
  /** Register a CLI / runtime configuration flag (`pi.registerFlag` counterpart; first-mounted wins on conflict). */
  registerFlag: (name: string, spec: DuplexFlagSpec) => void;
  /** Read the effective value of a CLI / runtime flag (`pi.getFlag` counterpart). */
  getFlag: (name: string) => DuplexFlagValue | undefined;
  /** Dynamically restricts active DSL verbs across EBNF logit mask & motor stream (`pi.setActiveTools` counterpart). */
  setActiveVerbs: (verbs: readonly string[] | null) => void;
  getActiveVerbs: () => string[] | null;
  /** Compose compact domain guidelines into the system prompt. */
  onPrompt: (mutator: PromptMutator) => void;
  /**
   * Zero-await outbound model wire projection (`pi` `context` + `before_provider_payload` counterpart).
   * Transforms or suppresses (`return null`) outbound `text_turn` / `video_frame` packets in `< 0.5 ms`
   * without mutating persistent VFS, journal, or ledger state. Returning a `Promise` throws `TypeError`.
   */
  onModelPayload: (mutator: ModelPayloadMutator) => void;
  /** Zero-blocking sliding-window compaction hook (`pi` `session_before_compact` counterpart without stream stall). */
  onCompact: (mutator: CompactMutator) => void;
  /** Synchronous cleanup hook fired immediately when causal `epoch` advances. */
  onPreempt: (listener: PreemptListener) => void;
  /** Teardown hook invoked in LIFO order on `/reload` (`reloadExtensions`) or `dispose()` (`pi` `session_shutdown` counterpart). */
  onDispose: (cleanup: () => void) => void;
}

export type DuplexExtension = (bus: DuplexExtensionAPI) => void | (() => void);
export type AsyncDuplexExtension = (
  bus: DuplexExtensionAPI
) => void | (() => void) | Promise<void | (() => void)>;

/**
 * Identity helper for authoring typed single-file Full-Duplex Extensions
 * (supports both synchronous mount factories and async startup factories staged by `loadDuplexExtensions`, `pi` parity).
 */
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
  customInstructions?: string;
  ledgerOptions?: { maxWindowTokens?: number; contextResetPercent?: number };
  extensions?: DuplexExtension[];
  /** Optional CLI / runtime extension flags (`pi` `--flag` / `registerFlag` counterpart). */
  flags?: Record<string, DuplexFlagValue>;
  /** Optional JSONL-serialized event-sourced journal entries loaded before extensions mount (`pi --continue` counterpart). */
  initialEntriesJsonl?: string;
  /** Controls how quiescent `followUp()` items drain (`"one-at-a-time"` default, matching `pi` `AgentOptions.followUpMode`). */
  followUpMode?: DuplexQueueMode;
  /** Optional mode-specific UI bindings (e.g. Chrome MV3 SidePanel notifications & status indicators). */
  ui?: DuplexUIBindings;
  /** Optional host-level extension bindings (e.g. `OmniGateway` `registerProvider` / `unregisterProvider`). */
  extensionHostBindings?: Record<string, unknown>;
  onThinkingDelta?: (delta: string) => void;
  onMotorUpdates?: (updates: CommandStreamUpdate[], epoch: number) => void;
  onCoSpeakDelivered?: (percept: DuplexPercept, epoch: number) => void;
  onSteerDelivered?: (percept: DuplexPercept, epoch: number) => void;
  onFollowUpDrained?: (percept: DuplexPercept, epoch: number) => void;
  onTapError?: (channel: TapChannel, error: unknown, extensionName: string) => void;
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
  flags: Record<string, DuplexFlagValue | undefined>;
  flagConflicts: DuplexFlagConflict[];
  activeVerbs: string[] | null;
  valveCalls: number;
  maxValveUs: number;
  meanValveUs: number;
  tapErrors: number;
  extensionErrors: number;
  errorsByExtension: Record<string, number>;
  entryCount: number;
  motorBatchesAcked: number;
  inFlightVerbs: number;
  followUpQueued: number;
  quiescent: boolean;
  statuses: Record<string, string>;
  vfsDigest: string;
  windowId: number;
  windowUsedPercent: number;
  timing: AVASTimingSnapshot;
}

const DEFAULT_HIGH_RISK_REGEX =
  /(delete|remove|pay|transfer|purchase|checkout|wipe|revoke|publish|转账|支付|删除|清空|注销|付款)/i;

/**
 * Minimal, first-principles Full-Duplex Browser Agent (`DuplexAgent`),
 * built directly on top of `DuplexKernelEngine` (`@openskydive/duplex-core`) —
 * mirroring `@mariozechner/pi-coding-agent` layered onto `@mariozechner/pi-agent-core`.
 * Zero Node.js dependencies — runs identically in Chrome MV3 and Node.js Gateways.
 */
export class DuplexAgent {
  private currentBatchSeq = 0;
  readonly kernel: DuplexKernelEngine<
    DuplexPercept,
    DuplexImpulse,
    DslCommand,
    TapEventMap,
    PreemptEvent,
    DuplexHookContext
  >;
  readonly fence = new DisplayFrameFence();
  readonly vfs = new VirtualFileSystem();
  readonly ledger: ContextWindowLedger;
  readonly timing = new AVASTimingProfiler();
  readonly state: Map<string, unknown>;
  readonly events: DuplexEventBus;
  readonly activeTasks = new Map<string, SpokenTaskState>();

  private readonly parser: StreamingDslParser;
  private opts: DuplexAgentOptions;
  private currentFrame: DuplexFramePercept | null = null;
  private recentUserIntentText = "";
  private customVerbs = new Map<string, DuplexVerbSpec<any>>();
  private primaryCustomVerbs = new Map<string, DuplexVerbSpec<any>>();
  private verbOwners = new Map<string, { name: string }>();
  private verbConflicts: Array<{
    verb: string;
    winner: { name: string };
    ignored: { name: string };
  }> = [];
  private verbSequentialTails = new Map<string, Promise<void>>();
  private macroSeq = 0;
  private motorAckCount = 0;
  private streamActive = false;
  private awaitingTurn = false;
  private inFlightVerbs = 0;
  private drainingFollowUps = false;
  private followUpSeq = 0;
  private followUpQueue: Array<{ percept: DuplexPercept; generation: number }> = [];
  public followUpMode: DuplexQueueMode;

  constructor(opts: DuplexAgentOptions = {}) {
    this.followUpMode = opts.followUpMode ?? "one-at-a-time";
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
      flags: this.opts.flags,
      initialEntriesJsonl: this.opts.initialEntriesJsonl,
      onTapError: (channel, err, extName) =>
        this.opts.onTapError?.(channel as TapChannel, err, extName),
      onExtensionError: (hook, err, extName) =>
        this.opts.onExtensionError?.(hook, err, extName),
    });
    this.state = this.kernel.state;
    this.events = this.kernel.events;
    this.ledger = new ContextWindowLedger(
      opts.ledgerOptions ?? { maxWindowTokens: 16_384, contextResetPercent: 0.8 }
    );
    this.parser = new StreamingDslParser({
      idPrefix: this.opts.idPrefix,
      coordSpace: this.opts.coordSpace,
      viewportWidth: this.opts.viewportWidth,
      viewportHeight: this.opts.viewportHeight,
      enableLiveTyping: this.opts.instantTyping !== false,
      customVerbs: this.customVerbs,
      onThinkingDelta: this.opts.onThinkingDelta,
    });

    if (opts.extensions) {
      for (const ext of opts.extensions) {
        this.use(ext);
      }
    }
  }

  get epoch(): number {
    return this.kernel.epoch;
  }

  get generation(): number {
    return this.kernel.generation;
  }

  setActiveVerbs(verbs: readonly string[] | null): this {
    this.kernel.setActiveVerbs(verbs);
    return this;
  }

  getActiveVerbs(): string[] | null {
    return this.kernel.getActiveVerbs();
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

  setUIBindings(ui: DuplexUIBindings): this {
    this.kernel.setUIBindings(ui);
    return this;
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
    return this.kernel.appendEntry(customType, data, extensionName);
  }

  getEntries<TData = unknown>(customType?: string): DuplexJournalEntry<TData>[] {
    return this.kernel.getEntries(customType);
  }

  exportEntriesJsonl(): string {
    return this.kernel.exportEntriesJsonl();
  }

  importEntriesJsonl(jsonl: string): number {
    return this.kernel.importEntriesJsonl(jsonl);
  }

  /**
   * Records proprioceptive actuation completion from the physical motor executor
   * (`computer.command.results`) onto `events` and detached `tap("motor_ack")` observers (`0 ms` stall).
   */
  ackMotorBatch(ack: Omit<DuplexMotorAck, "epoch">): DuplexMotorAck {
    const epoch = this.kernel.epoch;
    const boundGen = this.kernel.generation;
    const fullAck: DuplexMotorAck = {
      ...ack,
      epoch,
    };
    this.motorAckCount += 1;
    this.events.emit("motor:batch_executed", fullAck);
    this.kernel.emitTap("motor_ack", fullAck, (extName) =>
      this.createHookContext(epoch, boundGen, extName)
    );
    return fullAck;
  }

  private mountVerbSpec(
    spec: DuplexVerbSpec<any>,
    owner: { name: string },
    isRuntimeUpdate: boolean
  ): void {
    const key = spec.verb.trim().toLowerCase();
    if (!key || /\s/.test(key)) {
      throw new Error(`Invalid Duplex DSL verb "${spec.verb}": verb must be a single token.`);
    }
    const existingOwner = this.verbOwners.get(key);
    if (!isRuntimeUpdate && existingOwner && existingOwner !== owner) {
      // `pi` ExtensionRunner tool registry rule: when two extensions register the same verb, first-loaded wins!
      this.verbConflicts.push({ verb: key, winner: existingOwner, ignored: owner });
      return;
    }
    const acceptedAliases: string[] = [];
    if (spec.aliases) {
      for (const alias of spec.aliases) {
        const cleanAlias = alias.trim().toLowerCase();
        if (!cleanAlias || /\s/.test(cleanAlias) || cleanAlias === key) continue;
        const aliasOwner = this.verbOwners.get(cleanAlias);
        if (!isRuntimeUpdate && aliasOwner && aliasOwner !== owner) {
          this.verbConflicts.push({ verb: cleanAlias, winner: aliasOwner, ignored: owner });
          continue;
        }
        this.verbOwners.set(cleanAlias, owner);
        acceptedAliases.push(alias.trim());
      }
    }
    const effectiveSpec: DuplexVerbSpec<any> =
      spec.aliases !== undefined ? { ...spec, aliases: acceptedAliases } : spec;
    this.verbOwners.set(key, owner);
    this.primaryCustomVerbs.set(key, effectiveSpec);
    this.customVerbs.set(key, effectiveSpec);
    for (const cleanAlias of acceptedAliases) {
      this.customVerbs.set(cleanAlias.toLowerCase(), effectiveSpec);
    }
    this.parser.registerVerb(effectiveSpec);
    if (isRuntimeUpdate) {
      this.events.emit("verbs:registered", { verb: key });
    }
  }

  /**
   * Mounts a `DuplexExtension` onto the live `@openskydive/duplex-core` sensory-motor bus.
   */
  use(extension: DuplexExtension, fallbackName?: string): this {
    this.kernel.mountExtension(fallbackName || extension.name, (reg) =>
      extension(
        Object.assign(
          {
            name: reg.setName,
            events: reg.events,
            ui: reg.ui,
            appendEntry: reg.appendEntry,
            getEntries: reg.getEntries,
            onPercept: reg.addFilter,
            onImpulse: reg.addValve,
            onVerbResult: reg.addVerbResultMutator,
            tap: reg.addTap as DuplexTapFn,
            registerVerb: (spec: DuplexVerbSpec<any>) => this.mountVerbSpec(spec, reg.meta, false),
            registerCommand: reg.addCommand,
            registerFlag: reg.addFlag,
            getFlag: reg.getFlag,
            setActiveVerbs: (verbs: readonly string[] | null) => this.setActiveVerbs(verbs),
            getActiveVerbs: () => this.getActiveVerbs(),
            onPrompt: reg.addPromptMutator,
            onModelPayload: reg.addModelPayloadMutator,
            onCompact: reg.addCompactMutator,
            onPreempt: reg.addPreemptListener,
            onDispose: reg.addDisposeCleanup,
          },
          this.opts.extensionHostBindings ?? {}
        )
      )
    );
    return this;
  }

  /**
   * Advances the rolling context window (`window_id++`) while synchronously collecting
   * structured state digests from mounted `onCompact` extension hooks (`0 ms` stream stall).
   */
  compactWindow(customNote?: string): WindowResetSummary {
    const evt: DuplexCompactEvent = {
      windowId: this.ledger.windowId,
      usedPercent: this.ledger.usedPercent,
      tokenPosition: this.ledger.tokenPosition,
      requestedNote: customNote,
    };
    const boundGen = this.kernel.generation;
    const extNotes = this.kernel.runCompactMutators(evt, (extName) =>
      this.createHookContext(this.kernel.epoch, boundGen, extName)
    );
    const combined = [customNote?.trim(), ...extNotes].filter(Boolean).join(" | ");
    const summary = this.ledger.resetWindow(combined || undefined);
    this.events.emit("window:compacted", summary);
    return summary;
  }

  getCommands(): DuplexCommandInfo[] {
    return this.kernel.getCommands();
  }

  executeCommand(rawInput: string): Promise<DuplexCommandResult> {
    const boundGen = this.kernel.generation;
    return this.kernel.executeCommand(rawInput, (extName) =>
      this.createHookContext(this.kernel.epoch, boundGen, extName)
    );
  }

  /**
   * Hot-reloads the extension set in-place while preserving live causal epoch,
   * VFS notes, context ledger, frame grounding, and custom state (`pi /reload` equivalent).
   */
  reloadExtensions(extensions: DuplexExtension[]): this {
    this.kernel.clearExtensions();
    this.customVerbs.clear();
    this.primaryCustomVerbs.clear();
    this.verbOwners.clear();
    this.verbConflicts = [];
    this.verbSequentialTails.clear();
    this.parser.updateContext({ customVerbs: this.customVerbs });

    for (const ext of extensions) {
      this.use(ext);
    }
    return this;
  }

  /** Tears down all mounted extensions (aborting in-flight signals & firing LIFO `onDispose` hooks). */
  dispose(): void {
    this.kernel.clearExtensions();
    this.customVerbs.clear();
    this.primaryCustomVerbs.clear();
    this.verbOwners.clear();
    this.verbConflicts = [];
    this.verbSequentialTails.clear();
    this.parser.updateContext({ customVerbs: this.customVerbs });
  }

  updateViewport(
    viewportWidth: number,
    viewportHeight: number,
    coordSpace?: CoordinateSpace
  ): void {
    this.opts.viewportWidth = viewportWidth;
    this.opts.viewportHeight = viewportHeight;
    if (coordSpace) this.opts.coordSpace = coordSpace;
    this.parser.updateContext({
      viewportWidth,
      viewportHeight,
      ...(coordSpace ? { coordSpace } : {}),
    });
  }

  private createHookContext(
    boundEpoch = this.kernel.epoch,
    boundGeneration = this.kernel.generation,
    sourceName = "runtime",
    deliveryMode: DuplexDeliveryMode = "co-speech"
  ): DuplexHookContext {
    let activeEpoch = boundEpoch;
    const isGenStale = () => boundGeneration !== this.kernel.generation;
    const uiFacade = this.kernel.createUIFacade(sourceName, boundGeneration);
    const self = this;
    return {
      get epoch() {
        return activeEpoch;
      },
      generation: boundGeneration,
      get isQuiescent() {
        return self.isQuiescent;
      },
      deliveryMode,
      fence: this.fence,
      vfs: this.vfs,
      ledger: this.ledger,
      timing: this.timing,
      state: this.state,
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
        if (isGenStale()) {
          return {
            epoch: this.kernel.epoch,
            previousEpoch: this.kernel.epoch,
            reason,
            scope,
            retiredFrameTs: retiredFrameTs ?? 0,
            tabGeneration: this.fence.tabGeneration,
            cancelledUpdates: [],
            recoveryPrompt: "",
            discardedFollowUps: [],
          };
        }
        const evt = this.preempt(reason, { scope, retiredFrameTs });
        activeEpoch = this.kernel.epoch;
        return evt;
      },
      injectPercept: (percept, opts) => {
        if (isGenStale() || (!opts?.allowAcrossEpochs && activeEpoch !== this.kernel.epoch)) {
          return { accepted: false, fenced: true };
        }
        const stamped =
          percept.kind === "feedback" ? { ...percept, epoch: activeEpoch } : percept;
        const res = this.ingestPercept(stamped);
        return { accepted: res.accepted, fenced: false };
      },
      coSpeak: (perceptOrText) => {
        if (isGenStale()) {
          return {
            mode: "co-speech",
            accepted: false,
            queued: false,
            percept: null,
            epoch: this.kernel.epoch,
            droppedBy: "generation_fenced",
          };
        }
        return this.coSpeak(perceptOrText);
      },
      steer: (perceptOrText, reason) => {
        if (isGenStale()) {
          return {
            mode: "interrupt",
            accepted: false,
            queued: false,
            percept: null,
            epoch: this.kernel.epoch,
            droppedBy: "generation_fenced",
          };
        }
        const res = this.steer(perceptOrText, reason);
        activeEpoch = this.kernel.epoch;
        return res;
      },
      followUp: (perceptOrText) => {
        if (isGenStale()) {
          return {
            mode: "follow-up",
            accepted: false,
            queued: false,
            percept: null,
            epoch: this.kernel.epoch,
            droppedBy: "generation_fenced",
          };
        }
        return this.followUp(perceptOrText);
      },
      emitDsl: (dslScript, emitOpts) => {
        if (isGenStale() || activeEpoch !== this.kernel.epoch) {
          return [];
        }
        return this.emitDsl(dslScript, emitOpts);
      },
      appendEntry: (customType, data) => this.kernel.appendEntry(customType, data, sourceName),
      getEntries: (customType) => this.kernel.getEntries(customType),
      getFlag: (name) => this.kernel.getFlag(name),
      setActiveVerbs: (verbs) => {
        if (!isGenStale()) this.kernel.setActiveVerbs(verbs);
      },
      getActiveVerbs: () => this.kernel.getActiveVerbs(),
      registerVerb: (spec) => {
        if (!isGenStale()) {
          this.mountVerbSpec(spec, { name: sourceName }, true);
        }
      },
      compactWindow: (customNote) => this.compactWindow(customNote),
    };
  }

  private isStreamUpdateVerbActive(upd: CommandStreamUpdate): { active: boolean; verbName?: string } {
    if (this.kernel.getActiveVerbs() === null) return { active: true };
    if (upd.typingDelta !== undefined) {
      return { active: this.kernel.isVerbActive("text", ["t"]), verbName: "text" };
    }
    if (upd.inkPointsDelta !== undefined) {
      return { active: this.kernel.isVerbActive("ink", ["pen", "bg", "draw"]), verbName: "ink" };
    }
    const cmd = upd.command;
    if (!cmd) return { active: true };
    switch (cmd.kind) {
      case "custom": {
        const spec = this.primaryCustomVerbs.get(cmd.verb.toLowerCase());
        return { active: this.kernel.isVerbActive(cmd.verb, spec?.aliases), verbName: cmd.verb };
      }
      case "move":
        return { active: this.kernel.isVerbActive("move", ["m"]), verbName: "move" };
      case "click":
        return {
          active: this.kernel.isVerbActive("click", ["c", "tap", "double_click", "dc", "triple_click"]),
          verbName: "click",
        };
      case "scroll":
        return { active: this.kernel.isVerbActive("scroll", ["s"]), verbName: "scroll" };
      case "text":
        return { active: this.kernel.isVerbActive("text", ["t"]), verbName: "text" };
      case "press":
        return { active: this.kernel.isVerbActive("press", ["k"]), verbName: "press" };
      case "idle":
        return { active: this.kernel.isVerbActive("idle", ["."]), verbName: "idle" };
      case "confirm_cancel":
        return { active: this.kernel.isVerbActive("confirm.cancel", ["confirm"]), verbName: "confirm.cancel" };
      case "vfs":
        return { active: this.kernel.isVerbActive("vfs", [`vfs.${cmd.op}`]), verbName: `vfs.${cmd.op}` };
      case "vfs_patch":
        return { active: this.kernel.isVerbActive("vfs.patch", ["vfs_patch", "vfs"]), verbName: "vfs.patch" };
      case "task":
        return { active: this.kernel.isVerbActive("task", [`task.${cmd.op}`]), verbName: `task.${cmd.op}` };
      case "context":
        return {
          active: this.kernel.isVerbActive("context", [`context.${cmd.op}`, "newcontext"]),
          verbName: `context.${cmd.op}`,
        };
      case "history":
        return { active: this.kernel.isVerbActive("history", [`history.${cmd.op}`]), verbName: `history.${cmd.op}` };
      case "platter":
      case "box":
      case "circle":
      case "arc":
      case "line":
      case "label":
      case "ink":
      case "clear":
        return { active: this.kernel.isVerbActive(cmd.kind, ["draw"]), verbName: cmd.kind };
      default:
        return { active: this.kernel.isVerbActive(cmd.kind), verbName: cmd.kind };
    }
  }

  /**
   * Parses and dispatches a DSL script directly onto `S_out(t)`, passing every
   * command through registered `customVerbs` and synchronous `onImpulse` valves.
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
    const tabGen = opts?.tabGeneration ?? this.currentFrame?.tabGeneration ?? this.fence.tabGeneration;
    if (this.fence.check(captureTs, tabGen).stale) {
      return [];
    }
    const macroParser = new StreamingDslParser({
      idPrefix: `${this.opts.idPrefix ?? "act"}_ext_${++this.macroSeq}`,
      coordSpace: opts?.coordSpace ?? this.opts.coordSpace ?? "norm1000",
      viewportWidth: this.currentFrame?.width ?? this.opts.viewportWidth ?? 1280,
      viewportHeight: this.currentFrame?.height ?? this.opts.viewportHeight ?? 800,
      enableLiveTyping: this.opts.instantTyping !== false,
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

  get isQuiescent(): boolean {
    return (
      !this.streamActive &&
      !this.awaitingTurn &&
      !this.parser.hasPendingLine &&
      this.inFlightVerbs === 0
    );
  }

  /**
   * Marks an upstream model turn as in-flight across network TTFT until tokens arrive (`feedTokens`)
   * or the turn completes/aborts (`flushTokens` / `preempt`), ensuring `one-at-a-time` follow-ups
   * wait for the dispatched turn to finish rather than draining prematurely during TTFT.
   */
  markTurnDispatched(): void {
    this.awaitingTurn = true;
  }

  prepareModelPayload<TPayload extends DuplexModelPayload = DuplexModelPayload>(
    payload: TPayload
  ): TPayload | null {
    const boundGen = this.kernel.generation;
    return this.kernel.runModelPayloadMutators(payload, (extName) =>
      this.createHookContext(this.kernel.epoch, boundGen, extName)
    );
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

  clearFollowUpQueue(): DuplexPercept[] {
    const items = this.followUpQueue.map((q) => q.percept);
    this.followUpQueue = [];
    return items;
  }

  private drainFollowUpsIfQuiescent(): void {
    if (this.drainingFollowUps || !this.isQuiescent || this.followUpQueue.length === 0) {
      return;
    }
    this.drainingFollowUps = true;
    try {
      while (this.isQuiescent && this.followUpQueue.length > 0) {
        const next = this.followUpQueue.shift()!;
        const res = this.ingestPercept(next.percept, { deliveryMode: "follow-up" });
        if (res.accepted && res.percept !== null) {
          this.opts.onFollowUpDrained?.(res.percept, this.kernel.epoch);
        }
        if (this.followUpMode === "one-at-a-time") {
          break;
        }
      }
    } finally {
      this.drainingFollowUps = false;
    }
  }

  /**
   * Unified Full-Duplex Intent Delivery (`co-speech` | `interrupt` | `follow-up`).
   */
  deliver(
    perceptOrText: DuplexPercept | string,
    opts?: { mode?: DuplexDeliveryMode; reason?: string; preserveFollowUps?: boolean }
  ): DuplexDeliverResult<DuplexPercept> {
    const percept = this.normalizePerceptOrText(perceptOrText);
    const mode = opts?.mode ?? "co-speech";
    if (mode === "interrupt") {
      const preemptEvt = this.preempt(opts?.reason ?? "steer", {
        preserveFollowUps: opts?.preserveFollowUps,
      });
      const res = this.ingestPercept(percept, { deliveryMode: "interrupt" });
      if (res.accepted && res.percept !== null) {
        this.opts.onSteerDelivered?.(res.percept, this.kernel.epoch);
        if (opts?.preserveFollowUps) {
          this.awaitingTurn = true;
        }
      } else if (opts?.preserveFollowUps) {
        this.followUpQueue = [];
      }
      return {
        mode,
        accepted: res.accepted,
        queued: false,
        percept: res.percept,
        epoch: this.kernel.epoch,
        droppedBy: res.droppedBy,
        discardedFollowUps: preemptEvt.discardedFollowUps,
      };
    }
    if (mode === "follow-up") {
      if (this.isQuiescent && this.followUpQueue.length === 0) {
        const res = this.ingestPercept(percept, { deliveryMode: "follow-up" });
        if (res.accepted && res.percept !== null) {
          this.opts.onFollowUpDrained?.(res.percept, this.kernel.epoch);
        }
        return {
          mode,
          accepted: res.accepted,
          queued: false,
          percept: res.percept,
          epoch: this.kernel.epoch,
          droppedBy: res.droppedBy,
        };
      }
      this.followUpQueue.push({ percept, generation: this.kernel.generation });
      return {
        mode,
        accepted: true,
        queued: true,
        percept,
        epoch: this.kernel.epoch,
      };
    }
    const res = this.ingestPercept(percept, { deliveryMode: "co-speech" });
    if (res.accepted && res.percept !== null) {
      this.opts.onCoSpeakDelivered?.(res.percept, this.kernel.epoch);
    }
    return {
      mode: "co-speech",
      accepted: res.accepted,
      queued: false,
      percept: res.percept,
      epoch: this.kernel.epoch,
      droppedBy: res.droppedBy,
    };
  }

  /** Simultaneous co-speech injection onto `S_in(t)` without interrupting `S_out(t)`. */
  coSpeak(perceptOrText: DuplexPercept | string): DuplexDeliverResult<DuplexPercept> {
    return this.deliver(perceptOrText, { mode: "co-speech" });
  }

  /** Corrective `0 ms` preempt (`epoch++`) + immediate injection (`pi` `steer()` counterpart). */
  steer(
    perceptOrText: DuplexPercept | string,
    reasonOrOpts: string | { reason?: string; preserveFollowUps?: boolean } = "steer"
  ): DuplexDeliverResult<DuplexPercept> {
    if (typeof reasonOrOpts === "string") {
      return this.deliver(perceptOrText, { mode: "interrupt", reason: reasonOrOpts });
    }
    return this.deliver(perceptOrText, {
      mode: "interrupt",
      reason: reasonOrOpts.reason ?? "steer",
      preserveFollowUps: reasonOrOpts.preserveFollowUps,
    });
  }

  /** Quiescent continuation queued until `S_out(t)` + in-flight verbs settle (`pi` `followUp()` counterpart). */
  followUp(perceptOrText: DuplexPercept | string): DuplexDeliverResult<DuplexPercept> {
    return this.deliver(perceptOrText, { mode: "follow-up" });
  }

  /**
   * Ingests a sensory `DuplexPercept` on the afferent stream `S_in(t)`.
   * Runs synchronous `onPercept` filters and schedules detached `tap("percept")` observers.
   */
  ingestPercept(
    percept: DuplexPercept,
    opts?: { deliveryMode?: DuplexDeliveryMode }
  ): IngestPerceptResult {
    const boundGen = this.kernel.generation;
    const deliveryMode = opts?.deliveryMode ?? "co-speech";
    const ctxFactory = (extName: string) =>
      this.createHookContext(this.kernel.epoch, boundGen, extName, deliveryMode);
    const filtered = this.kernel.runFilters(percept, ctxFactory);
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

    this.kernel.emitTap("percept", current, ctxFactory);
    return { accepted: true, percept: current };
  }

  /**
   * Streams raw model output tokens through the O(1) incremental DSL parser and
   * synchronous `onImpulse` Valves on the efferent stream `S_out(t)` with ZERO blocking.
   */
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
    const tabGen = opts?.tabGeneration ?? this.currentFrame?.tabGeneration ?? this.fence.tabGeneration;

    // Causal DisplayFrameFence check before parsing/dispatching stale frames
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
      this.streamActive = true;
      this.awaitingTurn = false;
      this.timing.onTokenDelta();
      this.ledger.appendText("assistant_dsl", tokenDelta);
    }

    const rawUpdates = this.parser.feed(tokenDelta, captureTs, tabGen);
    const out = this.processParsedUpdates(rawUpdates);
    if (
      out.updates.some(
        (u) => u.op === "ready" && (u.command?.kind === "idle" || u.command?.kind === "stop")
      ) &&
      !this.parser.hasPendingLine
    ) {
      this.streamActive = false;
      this.awaitingTurn = false;
      this.drainFollowUpsIfQuiescent();
    }
    return out;
  }

  /**
   * Flushes any trailing un-terminated DSL line at clause/utterance completion.
   */
  flushTokens(opts?: { groundingCaptureTs?: number; tabGeneration?: number }): FeedTokensResult {
    this.streamActive = false;
    this.awaitingTurn = false;
    const captureTs = opts?.groundingCaptureTs ?? this.currentFrame?.captureTs ?? Date.now();
    const tabGen = opts?.tabGeneration ?? this.currentFrame?.tabGeneration ?? this.fence.tabGeneration;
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
    const boundGen = this.kernel.generation;
    const ctxCache = new Map<string, DuplexHookContext>();
    const getExtCtx = (extName: string) => {
      let cached = ctxCache.get(extName);
      if (!cached) {
        cached = this.createHookContext(epoch, boundGen, extName);
        ctxCache.set(extName, cached);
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
        acceptedUpdates.push({
          id: upd.id,
          op: "cancelled",
          rawLine: upd.rawLine,
          inputFrameCaptureTs: upd.inputFrameCaptureTs,
          tabGeneration: upd.tabGeneration,
          reason,
        });
        continue;
      }

      const impulse: DuplexImpulse = {
        epoch,
        batchSeq,
        update: upd,
        emittedAtMs: Date.now(),
      };

      const valveOut = this.kernel.runValves(impulse, getExtCtx, (nextCmd, reason) => {
        if (impulse.update.command) {
          const prevCmd = impulse.update.command;
          impulse.rewrittenFrom = impulse.rewrittenFrom ?? prevCmd;
          impulse.rewriteReason = reason;
          impulse.update = {
            ...impulse.update,
            command: nextCmd,
          };
          rewritten.push({
            commandId: upd.id,
            fromKind: prevCmd.kind,
            toKind: nextCmd.kind,
            reason,
          });
        }
      });

      if (valveOut.blockedReason !== undefined) {
        blockedIds.add(upd.id);
        blocked.push({
          commandId: upd.id,
          rawLine: upd.rawLine,
          reason: valveOut.blockedReason,
        });
        acceptedUpdates.push({
          id: upd.id,
          op: "cancelled",
          rawLine: upd.rawLine,
          inputFrameCaptureTs: upd.inputFrameCaptureTs,
          tabGeneration: upd.tabGeneration,
          reason: valveOut.blockedReason,
        });
        if (valveOut.preempt) {
          this.preempt(valveOut.blockedReason, { scope: "system" });
          break;
        }
        continue;
      }

      acceptedUpdates.push(impulse.update);
      impulses.push(impulse);
      this.kernel.emitTap("impulse", impulse, getExtCtx);

      // Dispatch custom extension verb execution non-blockingly when `ready`
      if (impulse.update.op === "ready" && impulse.update.command?.kind === "custom") {
        this.dispatchCustomVerbExecution(impulse.update, epoch);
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

  private dispatchCustomVerbExecution(update: CommandStreamUpdate, boundEpoch: number): void {
    const cmd = update.command;
    if (!cmd || cmd.kind !== "custom") return;
    const spec = this.customVerbs.get(cmd.verb.toLowerCase());
    if (!spec?.execute) return;

    const boundGeneration = this.kernel.generation;
    const parentSignal = this.kernel.scopeSignal;
    const { signal, cleanup } = createLinkedExecutionSignal(parentSignal);
    const startMs = Date.now();
    let settled = false;
    const isInvocationStale = () =>
      parentSignal.aborted ||
      boundEpoch !== this.kernel.epoch ||
      boundGeneration !== this.kernel.generation ||
      this.fence.check(update.inputFrameCaptureTs, update.tabGeneration).stale;
    const ownerName =
      this.verbOwners.get(spec.verb.trim().toLowerCase())?.name ?? "runtime";
    const hookCtx = this.createHookContext(boundEpoch, boundGeneration, ownerName);
    const scopedCtxFactory = (extName: string) =>
      this.createHookContext(boundEpoch, boundGeneration, extName);
    const execCtx: DuplexVerbExecutionContext = Object.assign(hookCtx, {
      commandId: update.id,
      inputFrameCaptureTs: update.inputFrameCaptureTs,
      tabGeneration: update.tabGeneration,
      signal,
      isStale: isInvocationStale,
      emitProgress: (progressText: string, opts?: { injectFeedback?: boolean }) => {
        if (settled || isInvocationStale()) {
          return { accepted: false, fenced: true };
        }
        let finalOut: string | undefined = progressText;
        let suppressed = false;
        let accepted = true;
        if (opts?.injectFeedback) {
          const patched = this.kernel.runVerbResultMutators<string, DuplexVerbResultEvent>(
            {
              verb: spec.verb,
              commandId: update.id,
              epoch: boundEpoch,
              params: cmd.params,
              output: progressText,
              partial: true,
              isError: false,
            },
            "output",
            scopedCtxFactory
          );
          suppressed = patched.suppressed;
          finalOut = patched.value;
          if (!suppressed && typeof finalOut === "string" && finalOut.trim()) {
            accepted = hookCtx.injectPercept({
              kind: "feedback",
              source: spec.verb,
              text: finalOut.trim(),
            }).accepted;
          } else if (suppressed) {
            accepted = false;
          }
        }
        this.kernel.emitTap(
          "verb_result",
          {
            verb: spec.verb,
            epoch: boundEpoch,
            fenced: false,
            durationMs: Math.max(0, Date.now() - startMs),
            output: suppressed ? undefined : finalOut,
            partial: true,
            suppressed: suppressed || undefined,
          },
          scopedCtxFactory
        );
        return { accepted, fenced: false };
      },
    });

    const runVerb = async () => {
      if (execCtx.isStale()) {
        settled = true;
        cleanup();
        this.inFlightVerbs = Math.max(0, this.inFlightVerbs - 1);
        this.drainFollowUpsIfQuiescent();
        this.kernel.emitTap(
          "verb_result",
          {
            verb: spec.verb,
            epoch: boundEpoch,
            fenced: true,
            durationMs: 0,
          },
          scopedCtxFactory
        );
        return;
      }
      try {
        const out = await spec.execute!(cmd.params, execCtx);
        settled = true;
        const fenced = execCtx.isStale();
        let finalOut = typeof out === "string" ? out : undefined;
        let suppressed = false;
        if (!fenced && finalOut !== undefined) {
          const patched = this.kernel.runVerbResultMutators<string, DuplexVerbResultEvent>(
            {
              verb: spec.verb,
              commandId: update.id,
              epoch: boundEpoch,
              params: cmd.params,
              output: finalOut,
              partial: false,
              isError: false,
            },
            "output",
            scopedCtxFactory
          );
          suppressed = patched.suppressed;
          finalOut = patched.value;
          if (!suppressed && typeof finalOut === "string" && finalOut.trim()) {
            execCtx.injectPercept({
              kind: "feedback",
              source: spec.verb,
              text: finalOut.trim(),
            });
          }
        }
        this.kernel.emitTap(
          "verb_result",
          {
            verb: spec.verb,
            epoch: boundEpoch,
            fenced,
            durationMs: Math.max(0, Date.now() - startMs),
            output: suppressed ? undefined : finalOut,
            suppressed: suppressed || undefined,
          },
          scopedCtxFactory
        );
      } catch (err: any) {
        settled = true;
        const errMsg = String(err?.message ?? err);
        const fenced = execCtx.isStale();
        if (!fenced) {
          const recovered = this.kernel.runVerbResultMutators<string, DuplexVerbResultEvent>(
            {
              verb: spec.verb,
              commandId: update.id,
              epoch: boundEpoch,
              params: cmd.params,
              output: undefined,
              partial: false,
              isError: true,
              error: errMsg,
            },
            "output",
            scopedCtxFactory
          );
          if (!recovered.suppressed && typeof recovered.value === "string" && recovered.value.trim()) {
            execCtx.injectPercept({
              kind: "feedback",
              source: spec.verb,
              text: recovered.value.trim(),
            });
          }
        }
        this.kernel.emitTap(
          "verb_result",
          {
            verb: spec.verb,
            epoch: boundEpoch,
            fenced,
            durationMs: Math.max(0, Date.now() - startMs),
            error: errMsg,
          },
          scopedCtxFactory
        );
      } finally {
        settled = true;
        cleanup();
        this.inFlightVerbs = Math.max(0, this.inFlightVerbs - 1);
        this.drainFollowUpsIfQuiescent();
      }
    };

    this.inFlightVerbs += 1;
    if (spec.executionMode === "sequential") {
      const verbKey = spec.verb.trim().toLowerCase();
      const prev = this.verbSequentialTails.get(verbKey) ?? Promise.resolve();
      const next = prev.then(runVerb, runVerb);
      this.verbSequentialTails.set(verbKey, next);
    } else {
      queueMicrotask(runVerb);
    }
  }

  /**
   * Atomically advances the monotonic causal `epoch`, cancels in-flight parser state,
   * retires stale display frames, truncates uncommitted ledger tail tokens, and
   * notifies synchronous `onPreempt` listeners + detached `tap("preempt")` observers.
   */
  preempt(
    reason: string,
    opts?: {
      scope?: InputScope | "escape" | "system";
      retiredFrameTs?: number;
      tabGeneration?: number;
      confirmedCommandLines?: string[];
      invokeOnMotorUpdates?: boolean;
      preserveFollowUps?: boolean;
    }
  ): PreemptEvent {
    this.streamActive = false;
    this.awaitingTurn = false;
    const discardedFollowUps = opts?.preserveFollowUps
      ? []
      : this.followUpQueue.map((q) => q.percept);
    if (!opts?.preserveFollowUps) {
      this.followUpQueue = [];
    }
    const { previousEpoch, epoch } = this.kernel.advanceEpoch(reason);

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
    this.ledger.truncateLatestAssistantTail(confirmed.join("\n"));

    const recoveryPrompt = buildNackRecoveryPrompt(
      opts?.scope === "system" ? "escape" : opts?.scope ?? "escape",
      effectiveRetireTs,
      reason
    );

    const evt: PreemptEvent = {
      epoch,
      previousEpoch,
      reason,
      scope: opts?.scope ?? "system",
      retiredFrameTs: effectiveRetireTs,
      tabGeneration: this.fence.tabGeneration,
      cancelledUpdates,
      recoveryPrompt,
      discardedFollowUps,
    };

    const boundGen = this.kernel.generation;
    const ctxFactory = (extName: string) => this.createHookContext(epoch, boundGen, extName);
    this.kernel.notifyPreempt(evt, ctxFactory);
    this.kernel.emitTap("preempt", evt, ctxFactory);
    if (opts?.invokeOnMotorUpdates !== false && cancelledUpdates.length > 0) {
      this.opts.onMotorUpdates?.(cancelledUpdates, epoch);
    }
    return evt;
  }

  /**
   * Composes the Skydive behavioral system prompt together with 1-line custom
   * extension verb syntax specs and `onPrompt` mutators.
   */
  buildSystemPrompt(
    overrides: Partial<Parameters<typeof buildSkydiveBrowserSystemPrompt>[0]> = {}
  ): string {
    let prompt = buildSkydiveBrowserSystemPrompt({
      viewportWidth: this.opts.viewportWidth ?? 1280,
      viewportHeight: this.opts.viewportHeight ?? 800,
      coordSpace: this.opts.coordSpace ?? "norm1000",
      cursorPreset: this.opts.cursorPreset,
      reasoningEffort: this.opts.reasoningEffort,
      vfsMemoryDigest: this.vfs.snapshotDigest(),
      customInstructions: this.opts.customInstructions,
      ...overrides,
    });

    const activeCustomSpecs = [...this.primaryCustomVerbs.values()].filter((spec) =>
      this.kernel.isVerbActive(spec.verb, spec.aliases)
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

    const boundGen = this.kernel.generation;
    return this.kernel.applyPromptMutators(prompt, (extName) =>
      this.createHookContext(this.kernel.epoch, boundGen, extName)
    );
  }

  /**
   * Composes the guided decoding EBNF grammar including any active custom extension verbs
   * and dynamically pruning inactive verb rules when `setActiveVerbs` is enabled.
   */
  buildEbnfGrammar(): string {
    const extraRules: Array<{ ruleName: string; body: string }> = [];
    for (const spec of this.primaryCustomVerbs.values()) {
      if (spec.ebnfRule?.trim() && this.kernel.isVerbActive(spec.verb, spec.aliases)) {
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
      verbConflicts: this.verbConflicts.map((c) => ({
        verb: c.verb,
        winner: c.winner.name,
        ignored: c.ignored.name,
      })),
      commands: k.commands,
      flags: k.flags,
      flagConflicts: k.flagConflicts,
      activeVerbs: k.activeVerbs,
      valveCalls: k.valveCalls,
      maxValveUs: k.maxValveUs,
      meanValveUs: k.meanValveUs,
      tapErrors: k.tapErrors,
      extensionErrors: k.extensionErrors,
      errorsByExtension: k.errorsByExtension,
      entryCount: k.entryCount,
      motorBatchesAcked: this.motorAckCount,
      inFlightVerbs: this.inFlightVerbs,
      followUpQueued: this.followUpQueue.length,
      quiescent: this.isQuiescent,
      statuses: k.statuses,
      vfsDigest: this.vfs.snapshotDigest(),
      windowId: this.ledger.windowId,
      windowUsedPercent: this.ledger.usedPercent,
      timing: this.timing.snapshot(),
    };
  }
}
