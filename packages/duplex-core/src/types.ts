export type StreamStageOp = "begin" | "delta" | "ready" | "cancelled";

export type VerbTier = "pinned" | "standard" | "deferred";
export type VerbExecutionKind = "actuate" | "gate_or_probe" | "effect";
export type VerbExecutionMode = "parallel" | "sequential";
export type DuplexDeliveryMode =
  | "ambient"
  | "co-speech"
  | "interrupt"
  | "follow-up"
  | "deferred-fact";
export type DuplexQueueMode = "one-at-a-time" | "all";
export type DuplexFlagValue = boolean | string;

export type ToolReceiptStatus =
  | "ok"
  | "confirmed"
  | "review_cancelled"
  | "inspection_pending"
  | "inspection_timeout"
  | "blocked"
  | "fenced"
  | "error";

export interface StreamActionUpdate<TAction, TPreview = unknown, TDelta = string> {
  id: string;
  op: StreamStageOp;
  epoch: number;
  rawLine?: string;
  preview?: TPreview;
  delta?: TDelta;
  action?: TAction;
  reason?: string;
}

export interface VerbDeltaState {
  prevCount: number;
  isFinalizing: boolean;
}

export type VerbDeltaExtractor<TDelta = string> = (
  rawArgs: string,
  state: VerbDeltaState,
  verbLower: string
) => { delta: TDelta; nextCount: number } | null;

export interface CoreVerbSpec<
  TAction,
  TPercept = unknown,
  TPreview = unknown,
  TParams = Record<string, unknown>,
  TDelta = string
> {
  verb: string;
  aliases?: readonly string[];
  syntax: string;
  guideline?: string;
  ebnfRule?: string;
  /** Visibility tier for composable `VerbMask` (`"standard"` default; `"pinned"` never masked; `"deferred"` hidden until unmasked). */
  tier?: VerbTier;
  /** Execution routing class (`"effect"` default when `execute` is present, else `"actuate"`). */
  executionKind?: VerbExecutionKind;
  /** Required client capability flag key (e.g. `"ink"`, `"canvases"`, `"inspect"`). */
  capability?: string;
  /** Speculative pre-newline target preview (`begin` stage before `\n` arrives). */
  preview?: (partialArgs: string, verbLower: string) => TPreview | null;
  /** Stream `delta` chunks before `\n` (`true` for raw text delta, or custom extractor for e.g. ink points). */
  streamingDelta?: boolean | VerbDeltaExtractor<TDelta>;
  /** Synchronous O(1) line parser invoked when `\n` arrives (`< 0.05 ms`). */
  parse: (
    rawArgs: string,
    rawLine: string,
    verbLower: string
  ) => { action: TAction; params?: TParams; preview?: TPreview } | null;
  /** Concurrency mode for async `execute` (`"parallel"` default, `"sequential"` FIFO queue). */
  executionMode?: VerbExecutionMode;
  /** Non-blocking side-effect handler invoked AFTER `before_action` policy gates approve. */
  execute?: (
    params: TParams,
    ctx: CoreEffectContext<TPercept, TAction, TPreview>
  ) => TPercept | void | Promise<TPercept | void>;
}

export interface CoreImpulse<TAction, TPreview = unknown, TDelta = string> {
  seq: number;
  epoch: number;
  update: StreamActionUpdate<TAction, TPreview, TDelta>;
  verb?: string;
  params?: unknown;
  rewrittenFrom?: TAction;
  rewriteReason?: string;
  emittedAtMs: number;
}

/**
 * Synchronous (`< 0.1 ms`) return contract for `pi.on("percept", ...)`.
 * Returning `null` or `{ action: "suppress" }` drops the percept before it enters the model stream.
 */
export type PerceptFilterResult<TPercept> =
  | TPercept
  | { action: "suppress"; reason?: string }
  | null
  | void
  | undefined;

export function isSuppressedPerceptResult(
  val: unknown
): val is null | { action: "suppress"; reason?: string } {
  if (val === null) return true;
  if (typeof val === "object" && val !== null) {
    const rec = val as Record<string, unknown>;
    if (rec.action === "suppress" && !("kind" in rec)) {
      return true;
    }
  }
  return false;
}

export interface DuplexUserInputEvent {
  text: string;
  source: "text" | "speech" | "command" | "api";
}

export type DuplexUserInputDecision =
  | void
  | { action: "continue" }
  | { action: "transform"; text: string }
  | { action: "handled"; output?: string };

/**
 * Synchronous (`< 0.1 ms`, Fail-Closed) decision returned by `pi.on("before_action", ...)`.
 */
export type BeforeActionDecision<TAction> =
  | void
  | { action: "allow" }
  | {
      action: "rewrite";
      command: TAction;
      params?: unknown;
      reason?: string;
      skipExecute?: boolean;
    }
  | {
      action: "block";
      reason: string;
      preempt?: boolean;
    };

export interface CorePreemptEvent<TAction, TPreview = unknown, TPercept = unknown> {
  epoch: number;
  previousEpoch: number;
  reason: string;
  cancelledUpdates: StreamActionUpdate<TAction, TPreview, any>[];
  discardedFollowUps: TPercept[];
}

/**
 * Unified Tool / Probe / Confirmation Receipt event passed through `pi.on("tool_result", ...)`
 * and emitted post-commit on `pi.observe(...)` (`tool_result` channel).
 */
export interface ToolResultEvent<TOutput = unknown> {
  verb: string;
  callId: string;
  epoch: number;
  params?: unknown;
  status: ToolReceiptStatus;
  output?: TOutput;
  details?: Record<string, unknown>;
  partial: boolean;
  fenced: boolean;
  isError: boolean;
  error?: string;
  durationMs: number;
  suppressed?: boolean;
}

/**
 * Field-by-field patch returned by `pi.on("tool_result", ...)` (`pi` `emitToolResult` parity).
 * Returning `null`, `{ suppress: true }`, or `{ suppressFeedback: true }` suppresses feedback injection.
 */
export type ToolResultPatch<TOutput = unknown> =
  | void
  | null
  | {
      output?: TOutput;
      status?: ToolReceiptStatus;
      details?: Record<string, unknown>;
      isError?: boolean;
      suppress?: boolean;
      suppressFeedback?: boolean;
    };

export interface CoreMotorAck<TMeta = Record<string, unknown>> {
  batchSeq: number;
  epoch: number;
  completedCount: number;
  completedLines?: string[];
  durationMs: number;
  sleepCreditSavedMs?: number;
  skippedStaleCount?: number;
  truncatedReason?: string;
  droppedCount?: number;
  data?: TMeta;
}

export interface CompactHookEvent {
  windowId: number;
  usedPercent: number;
  tokenPosition: number;
  requestedNote?: string;
}

export interface SessionLifecycleEvent {
  reason: "init" | "reload" | "close";
  generation: number;
}

/**
 * Scoped composable verb-mask rule owned by a single extension (`ctx.setVerbMask`).
 * - `allowOnly`: restricts active non-pinned verbs to this subset (intersected across extensions).
 * - `unmaskDeferred`: unlocks `"deferred"` tier verbs without clobbering other extensions' verbs!
 */
export interface VerbMaskRule {
  allowOnly?: readonly string[] | null;
  unmaskDeferred?: readonly string[];
}

export interface VerbMaskDelta {
  activeVerbs: string[] | null;
  addedVerbs: string[];
  removedVerbs: string[];
}

export type DuplexReasoningEffort =
  | "none"
  | "brief"
  | "minimal"
  | "low"
  | "medium"
  | "high"
  | "max";

export interface DuplexModelState {
  provider: string;
  model?: string;
  endpoint?: string;
  reasoningEffort?: DuplexReasoningEffort;
}

export interface DuplexModelSwitchPatch {
  provider?: string;
  model?: string;
  endpoint?: string;
  reasoningEffort?: DuplexReasoningEffort;
  reason?: string;
}

export interface DuplexModelController {
  getModelState: () => DuplexModelState;
  setModel: (
    patch: DuplexModelSwitchPatch,
    extension: string
  ) => DuplexModelState | Promise<DuplexModelState>;
  setReasoningEffort?: (
    effort: DuplexReasoningEffort,
    extension: string
  ) => DuplexModelState | Promise<DuplexModelState>;
}

/**
 * Single canonical post-commit observation union (`pi` Public Observation Plane).
 * Shared identically by `pi.observe(...)` and `session.watch()`.
 */
export type DuplexObserveMap<
  TPercept = unknown,
  TAction = unknown,
  TPreview = unknown,
  TOutput = unknown,
  TMotorMeta = Record<string, unknown>
> = {
  percept: {
    epoch: number;
    deliveryMode: DuplexDeliveryMode;
    percept: TPercept;
  };
  action: CoreImpulse<TAction, TPreview, any>;
  tool_result: ToolResultEvent<TOutput>;
  motor_ack: CoreMotorAck<TMotorMeta>;
  preempt: CorePreemptEvent<TAction, TPreview, TPercept>;
  window_compact: {
    previousWindowId: number;
    newWindowId: number;
    carriedSummary: string;
    tokenPosition: number;
  };
  state_updated: {
    revision: number;
    reason: string;
  };
  model_switched: {
    previous: DuplexModelState;
    current: DuplexModelState;
    reason?: string;
    extension: string;
  };
};

export type DuplexObserveChannel = keyof DuplexObserveMap;

export type DuplexWildcardEvent<
  TPercept = unknown,
  TAction = unknown,
  TPreview = unknown,
  TOutput = unknown,
  TMotorMeta = Record<string, unknown>
> = {
  [K in DuplexObserveChannel]: {
    channel: K;
    payload: DuplexObserveMap<TPercept, TAction, TPreview, TOutput, TMotorMeta>[K];
  };
}[DuplexObserveChannel];

export interface DuplexObserveFn<
  TContext,
  TPercept = unknown,
  TAction = unknown,
  TPreview = unknown,
  TOutput = unknown,
  TMotorMeta = Record<string, unknown>
> {
  (
    observer: (
      event: DuplexWildcardEvent<TPercept, TAction, TPreview, TOutput, TMotorMeta>,
      ctx: TContext
    ) => unknown
  ): void;
  (
    channel: "*",
    observer: (
      event: DuplexWildcardEvent<TPercept, TAction, TPreview, TOutput, TMotorMeta>,
      ctx: TContext
    ) => unknown
  ): void;
  <K extends DuplexObserveChannel>(
    channel: K,
    observer: (
      payload: DuplexObserveMap<TPercept, TAction, TPreview, TOutput, TMotorMeta>[K],
      ctx: TContext
    ) => unknown
  ): void;
}

export interface DuplexWidgetAction {
  id: string;
  label: string;
  command: string;
}

export interface DuplexWidgetSpec {
  title?: string;
  lines?: string[];
  markdown?: string;
  tone?: "info" | "accent" | "success" | "warning" | "danger" | "error";
  placement?: "above-input" | "below-status";
  actions?: DuplexWidgetAction[];
  extension?: string;
}

export interface DuplexPromptOptions {
  message?: string;
  placeholder?: string;
  defaultValue?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface DuplexWatchSnapshot<TSnapshotExtra = Record<string, unknown>> {
  epoch: number;
  generation: number;
  quiescent: boolean;
  inFlightEffects: number;
  followUpQueued: number;
  activeVerbs: string[] | null;
  statuses: Record<string, string>;
  widgets: Record<string, DuplexWidgetSpec>;
  shortcuts: string[];
  model: DuplexModelState;
  extra?: TSnapshotExtra;
}

export interface DuplexWatchHandle<
  TEvent,
  TSnapshotExtra = Record<string, unknown>
> {
  readonly snapshot: DuplexWatchSnapshot<TSnapshotExtra>;
  start: (listener: (event: TEvent) => void) => void;
  unsubscribe: () => void;
}

export interface DuplexDeliverResult<TPercept> {
  mode: DuplexDeliveryMode;
  accepted: boolean;
  queued: boolean;
  preempted: boolean;
  epoch: number;
  percept: TPercept | null;
  droppedBy?: string;
}

export interface DuplexEventBus {
  on: <TPayload = unknown>(
    event: string,
    handler: (payload: TPayload) => void
  ) => () => void;
  emit: <TPayload = unknown>(event: string, payload?: TPayload) => void;
}

export interface DuplexJournalEntry<TData = unknown> {
  id: string;
  customType: string;
  data: TData;
  extension: string;
  epoch: number;
  generation: number;
  ts: number;
}

export type DuplexNotifyLevel = "info" | "warning" | "error";

export interface DuplexUIBindings {
  hasUI?: boolean;
  notify?: (message: string, level: DuplexNotifyLevel, extension: string) => void;
  setStatus?: (key: string, text: string | undefined, extension: string) => void;
  setWidget?: (
    key: string,
    widget: DuplexWidgetSpec | undefined,
    extension: string
  ) => void;
  select?: (
    title: string,
    options: readonly string[],
    opts: DuplexPromptOptions | undefined,
    extension: string
  ) => Promise<string | undefined>;
  input?: (
    title: string,
    opts: DuplexPromptOptions | undefined,
    extension: string
  ) => Promise<string | undefined>;
  confirm?: (
    title: string,
    opts: DuplexPromptOptions | undefined,
    extension: string
  ) => Promise<boolean>;
}

export interface DuplexUIFacade {
  readonly hasUI: boolean;
  notify: (message: string, level?: DuplexNotifyLevel) => void;
  setStatus: (key: string, text: string | undefined) => void;
  getStatuses: () => Record<string, string>;
  setWidget: (key: string, widget: DuplexWidgetSpec | undefined) => void;
  getWidgets: () => Record<string, DuplexWidgetSpec>;
  select: (
    title: string,
    options: readonly string[],
    opts?: DuplexPromptOptions
  ) => Promise<string | undefined>;
  input: (
    title: string,
    placeholderOrOpts?: string | DuplexPromptOptions,
    opts?: DuplexPromptOptions
  ) => Promise<string | undefined>;
  confirm: (
    title: string,
    messageOrOpts?: string | DuplexPromptOptions,
    opts?: DuplexPromptOptions
  ) => Promise<boolean>;
}

export interface DuplexFlagSpec {
  description: string;
  type: "boolean" | "string";
  default?: DuplexFlagValue;
}

export interface DuplexFlagInfo {
  name: string;
  extension: string;
  description: string;
  type: "boolean" | "string";
  default?: DuplexFlagValue;
  value: DuplexFlagValue | undefined;
}

export interface DuplexFlagConflict {
  flag: string;
  winnerExtension: string;
  ignoredExtension: string;
}

export interface DuplexCommandSpec<TContext> {
  description?: string;
  handler: (args: string, ctx: TContext) => string | void | Promise<string | void>;
}

export interface DuplexCommandInfo {
  name: string;
  description?: string;
  extension: string;
}

export interface DuplexCommandResult {
  handled: boolean;
  name: string;
  output?: string;
}

export interface DuplexShortcutSpec<TContext> {
  description?: string;
  handler: (ctx: TContext) => string | void | Promise<string | void>;
}

export interface DuplexShortcutInfo {
  shortcut: string;
  description?: string;
  extension: string;
}

export interface DuplexShortcutConflict {
  shortcut: string;
  winnerExtension: string;
  ignoredExtension: string;
}

export interface DuplexShortcutResult {
  handled: boolean;
  shortcut: string;
  extension?: string;
  output?: string;
}

export function normalizeShortcutChord(rawShortcut: string): string {
  const parts = rawShortcut
    .trim()
    .toLowerCase()
    .split(/\s*\+\s*/)
    .filter(Boolean);
  if (parts.length === 0) return "";
  const mods = new Set<string>();
  let key = "";
  for (const part of parts) {
    if (part === "cmd" || part === "meta" || part === "super" || part === "command") {
      mods.add("meta");
    } else if (part === "ctrl" || part === "control") {
      mods.add("ctrl");
    } else if (part === "mod" || part === "cmdorctrl") {
      mods.add("mod");
    } else if (part === "alt" || part === "opt" || part === "option") {
      mods.add("alt");
    } else if (part === "shift") {
      mods.add("shift");
    } else if (part === "esc") {
      key = "escape";
    } else if (part === "spacebar") {
      key = "space";
    } else {
      key = part;
    }
  }
  if (!key) return "";
  const orderedMods = ["mod", "ctrl", "meta", "alt", "shift"].filter((m) => mods.has(m));
  return [...orderedMods, key].join("+");
}

export interface DuplexVerbConflict {
  token: string;
  kind: "verb" | "alias";
  winnerExtension: string;
  ignoredExtension: string;
}

/**
 * Thrown when a stale closure from a disposed `/reload` generation invokes methods on `ctx`
 * (`pi` `assertActive()` stale-closure guard parity).
 */
export class StaleExtensionContextError extends Error {
  readonly extensionName: string;
  readonly staleGeneration: number;
  readonly currentGeneration: number;

  constructor(extensionName: string, staleGeneration: number, currentGeneration: number) {
    super(
      `Extension "${extensionName}" accessed stale context from generation #${staleGeneration} ` +
        `(active generation is #${currentGeneration}). Cancel timers/listeners inside pi.on("session_shutdown").`
    );
    this.name = "StaleExtensionContextError";
    this.extensionName = extensionName;
    this.staleGeneration = staleGeneration;
    this.currentGeneration = currentGeneration;
  }
}

export interface CoreBusContext<TPercept, TAction, TPreview = unknown> {
  readonly epoch: number;
  readonly generation: number;
  readonly isQuiescent: boolean;
  readonly deliveryMode: DuplexDeliveryMode;
  /** Per-extension isolated transient state map (cleared cleanly on `/reload`). */
  readonly state: Map<string, unknown>;
  /** Shared cross-extension runtime state map for explicit coordination. */
  readonly sharedState: Map<string, unknown>;
  readonly events: DuplexEventBus;
  readonly hasUI: boolean;
  readonly ui: DuplexUIFacade;
  appendEntry: <TData = unknown>(customType: string, data: TData) => DuplexJournalEntry<TData>;
  getEntries: <TData = unknown>(customType?: string) => DuplexJournalEntry<TData>[];
  getFlag: (name: string) => DuplexFlagValue | undefined;
  preempt: (reason: string) => CorePreemptEvent<TAction, TPreview, TPercept>;
  injectPercept: (
    percept: TPercept,
    opts?: { allowAcrossEpochs?: boolean }
  ) => { accepted: boolean; fenced: boolean };
  coSpeak: (percept: TPercept) => DuplexDeliverResult<TPercept>;
  steer: (percept: TPercept, reason?: string) => DuplexDeliverResult<TPercept>;
  followUp: (percept: TPercept) => DuplexDeliverResult<TPercept>;
  recordDeferredFact: <TData = unknown>(
    customType: string,
    data: TData
  ) => DuplexJournalEntry<TData>;
  emitDsl: (dslScript: string) => StreamActionUpdate<TAction, TPreview, any>[];
  /** Scoped composable verb mask owned by this extension (`allowOnly` ∩ `unmaskDeferred`). */
  setVerbMask: (rule: VerbMaskRule | null) => VerbMaskDelta;
  setActiveVerbs: (verbs: readonly string[] | null) => void;
  getActiveVerbs: () => string[] | null;
  registerVerb: <TParams = Record<string, unknown>>(
    spec: CoreVerbSpec<TAction, TPercept, TPreview, TParams, any>
  ) => void;
  getModel: () => DuplexModelState;
  setModel: (patch: DuplexModelSwitchPatch) => Promise<DuplexModelState>;
  setReasoningEffort: (effort: DuplexReasoningEffort) => Promise<DuplexModelState>;
}

export interface CoreEffectContext<TPercept, TAction, TPreview = unknown>
  extends CoreBusContext<TPercept, TAction, TPreview> {
  readonly callId: string;
  readonly signal: AbortSignal;
  isStale: () => boolean;
  emitProgress: (
    progress: TPercept,
    opts?: { injectFeedback?: boolean }
  ) => { accepted: boolean; fenced: boolean };
}

/**
 * Clean Three-Plane `pi.on(event, handler)` Hook Signature:
 * - Plane A (Sync `< 0.1 ms`, returning Promise throws `TypeError`):
 *   `"percept"` | `"user_input"` | `"before_action"` (Fail-Closed!) | `"transform_outbound"` | `"before_prompt"` (`"prompt"`)
 * - Plane B (Semantic Lifecycle Reducers):
 *   `"session_start"` | `"tool_result"` (field-patch merge!) | `"before_compact"` | `"preempt"` | `"session_shutdown"` (`await`-safe!)
 */
export interface DuplexExtensionOnFn<
  TPercept,
  TImpulse,
  TAction,
  TOutput,
  TCompactEvent,
  TPreemptEvent,
  TContext,
  TOutboundPayload = unknown
> {
  (
    event: "percept",
    handler: (percept: TPercept, ctx: TContext) => PerceptFilterResult<TPercept>
  ): void;
  (
    event: "user_input",
    handler: (event: DuplexUserInputEvent, ctx: TContext) => DuplexUserInputDecision
  ): void;
  (
    event: "before_action",
    handler: (impulse: TImpulse, ctx: TContext) => BeforeActionDecision<TAction>
  ): void;
  (
    event: "transform_outbound",
    handler: (
      payload: TOutboundPayload,
      ctx: TContext
    ) => TOutboundPayload | null | void | undefined
  ): void;
  (
    event: "before_prompt" | "prompt",
    handler: (currentPrompt: string, ctx: TContext) => string | void | undefined
  ): void;
  (
    event: "session_start",
    handler: (event: SessionLifecycleEvent, ctx: TContext) => void | Promise<void>
  ): void;
  (
    event: "tool_result",
    handler: (
      event: ToolResultEvent<TOutput>,
      ctx: TContext
    ) => ToolResultPatch<TOutput>
  ): void;
  (
    event: "before_compact",
    handler: (event: TCompactEvent, ctx: TContext) => string | void | undefined
  ): void;
  (
    event: "preempt",
    handler: (event: TPreemptEvent, ctx: TContext) => void
  ): void;
  (
    event: "session_shutdown",
    handler: (event: SessionLifecycleEvent, ctx: TContext) => void | Promise<void>
  ): void;
}

export type DuplexHookName =
  | "percept"
  | "user_input"
  | "before_action"
  | "transform_outbound"
  | "before_prompt"
  | "prompt"
  | "session_start"
  | "tool_result"
  | "before_compact"
  | "preempt"
  | "session_shutdown";

export interface CoreExtensionAPI<TPercept, TAction, TPreview = unknown> {
  name: (extensionName: string) => void;
  on: DuplexExtensionOnFn<
    TPercept,
    CoreImpulse<TAction, TPreview, any>,
    TAction,
    TPercept,
    CompactHookEvent,
    CorePreemptEvent<TAction, TPreview, TPercept>,
    CoreBusContext<TPercept, TAction, TPreview>,
    unknown
  >;
  observe: DuplexObserveFn<
    CoreBusContext<TPercept, TAction, TPreview>,
    TPercept,
    TAction,
    TPreview,
    TPercept
  >;
  readonly events: DuplexEventBus;
  readonly ui: DuplexUIFacade;
  appendEntry: <TData = unknown>(customType: string, data: TData) => DuplexJournalEntry<TData>;
  getEntries: <TData = unknown>(customType?: string) => DuplexJournalEntry<TData>[];
  registerVerb: <TParams = Record<string, unknown>>(
    spec: CoreVerbSpec<TAction, TPercept, TPreview, TParams, any>
  ) => void;
  registerCommand: (
    name: string,
    spec: DuplexCommandSpec<CoreBusContext<TPercept, TAction, TPreview>>
  ) => void;
  registerShortcut: (
    shortcut: string,
    spec: DuplexShortcutSpec<CoreBusContext<TPercept, TAction, TPreview>>
  ) => void;
  registerFlag: (name: string, spec: DuplexFlagSpec) => void;
  getFlag: (name: string) => DuplexFlagValue | undefined;
  setVerbMask: (rule: VerbMaskRule | null) => VerbMaskDelta;
  setActiveVerbs: (verbs: readonly string[] | null) => void;
  getActiveVerbs: () => string[] | null;
}

export type CoreExtension<TPercept = unknown, TAction = unknown, TPreview = unknown> = (
  pi: CoreExtensionAPI<TPercept, TAction, TPreview>
) => void | (() => void) | Promise<void | (() => void)>;

export function defineCoreExtension<
  TPercept = unknown,
  TAction = unknown,
  TPreview = unknown
>(
  ext: CoreExtension<TPercept, TAction, TPreview>
): CoreExtension<TPercept, TAction, TPreview> {
  return ext;
}

export function createLinkedExecutionSignal(
  parentSignals: ReadonlyArray<AbortSignal>
): { signal: AbortSignal; cleanup: () => void } {
  const ac = new AbortController();
  const cleanups: Array<() => void> = [];

  for (const parent of parentSignals) {
    if (parent.aborted) {
      ac.abort(parent.reason);
      return { signal: ac.signal, cleanup: () => {} };
    }
    const onAbort = () => ac.abort(parent.reason);
    parent.addEventListener("abort", onAbort, { once: true });
    cleanups.push(() => parent.removeEventListener("abort", onAbort));
  }

  return {
    signal: ac.signal,
    cleanup: () => {
      while (cleanups.length > 0) {
        cleanups.pop()!();
      }
    },
  };
}
