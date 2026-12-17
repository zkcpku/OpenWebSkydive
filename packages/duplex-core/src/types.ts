/**
 * `@openskydive/duplex-core` — Core Type Definitions & Extension Contracts
 */

export type StreamStageOp = "begin" | "delta" | "ready" | "cancelled";
export type VerbExecutionMode = "parallel" | "sequential";

export interface StreamActionUpdate<TAction, TPreview = unknown> {
  id: string;
  op: StreamStageOp;
  epoch: number;
  rawLine?: string;
  preview?: TPreview;
  delta?: string;
  action?: TAction;
  reason?: string;
}

export interface CoreVerbSpec<
  TAction,
  TPercept,
  TPreview = unknown,
  TParams = Record<string, unknown>
> {
  /** Primary verb token (`O(1)` lookup at start of line, e.g. `"reach"`, `"pin"`, `"click"`). */
  verb: string;
  /** Optional short aliases (e.g. `["r"]`, `["c", "tap"]`). */
  aliases?: string[];
  /** Compact 1-line DSL syntax injected into prompt composition (`e.g. "pin X,Y : <note>"`). */
  syntax: string;
  /** Optional 1-sentence behavioral rule for the model. */
  guideline?: string;
  /** Optional EBNF rule body for constrained decoding (`XGrammar` / `Outlines`). */
  ebnfRule?: string;
  /** Pre-newline target extractor (`op: "begin"` emitted before `\n` arrives). */
  preview?: (partialArgs: string) => TPreview | null;
  /** Pre-newline streaming character delta flag (`op: "delta"` emitted character-by-character). */
  streamingDelta?: boolean;
  /** Synchronous `< 0.05 ms` line parser invoked on `\n`. */
  parse: (rawArgs: string, rawLine: string) => { action: TAction; params?: TParams; preview?: TPreview } | null;
  /**
   * Concurrency mode for async `execute` (`pi` `AgentTool.executionMode` counterpart):
   * - `"parallel"` (default): consecutive verb lines run without head-of-line blocking.
   * - `"sequential"`: queues async executions per verb in arrival order and skips queued items on preempt/reload.
   */
  executionMode?: VerbExecutionMode;
  /** Optional async side-effect / feedback handler (fenced by `(epoch, generation)` and linked to `AbortSignal`). */
  execute?: (
    params: TParams,
    ctx: CoreEffectContext<TPercept, TAction, TPreview>
  ) => void | TPercept | Promise<void | TPercept>;
}

export interface CoreImpulse<TAction, TPreview = unknown> {
  epoch: number;
  seq: number;
  update: StreamActionUpdate<TAction, TPreview>;
  rewrittenFrom?: TAction;
  rewriteReason?: string;
}

export type CoreValveDecision<TAction> =
  | void
  | undefined
  | { action: "allow" }
  | { action: "block"; reason: string; preempt?: boolean }
  | {
      action: "rewrite";
      command: TAction;
      reason?: string;
      /** Optional rewritten `params` forwarded to `spec.execute` when clamping parameters of the same verb. */
      params?: unknown;
      /**
       * Whether to skip `spec.execute` after rewriting (`true` skips, `false` runs).
       * When omitted, `DuplexBus` automatically skips `spec.execute` if the rewritten action's
       * discriminant (`kind` / `type` / `verb`) changed (e.g. rewriting `run` into `confirm_cmd`),
       * and keeps `spec.execute` when clamping parameters of the same verb (`reach -> reach`).
       */
      skipExecute?: boolean;
    };

export interface CorePreemptEvent<TAction, TPreview = unknown, TPercept = unknown> {
  epoch: number;
  previousEpoch: number;
  reason: string;
  cancelledUpdates: StreamActionUpdate<TAction, TPreview>[];
  /** Queued `followUp` payloads discarded by this abort. */
  discardedFollowUps?: TPercept[];
}

export interface CoreEffectResult {
  verb: string;
  epoch: number;
  fenced: boolean;
  durationMs: number;
  partial?: boolean;
  suppressed?: boolean;
  error?: string;
}

export interface CoreVerbResultEvent<TPercept> {
  verb: string;
  actionId: string;
  epoch: number;
  params: unknown;
  result: TPercept | undefined;
  partial: boolean;
  isError: boolean;
  error?: string;
}

export interface CoreMotorAck<TMeta = unknown> {
  batchSeq: number;
  epoch: number;
  completedCount: number;
  durationMs: number;
  data?: TMeta;
}

export interface CoreTapMap<TPercept, TAction, TPreview = unknown> {
  percept: TPercept;
  impulse: CoreImpulse<TAction, TPreview>;
  preempt: CorePreemptEvent<TAction, TPreview>;
  effect: CoreEffectResult;
  motor_ack: CoreMotorAck;
}

export type CoreTapChannel = keyof CoreTapMap<any, any, any>;

export type CoreWildcardTapEvent<TTapMap extends Record<string, any>> = {
  [K in keyof TTapMap & string]: { channel: K; payload: TTapMap[K] };
}[keyof TTapMap & string];

export interface DuplexEventBus {
  /** Subscribe to an inter-extension event (`pi.events.on` counterpart). Returns an unsubscribe function. */
  on<TPayload = unknown>(event: string, handler: (payload: TPayload) => void): () => void;
  /** Emit an inter-extension event synchronously (`pi.events.emit` counterpart). */
  emit<TPayload = unknown>(event: string, payload?: TPayload): void;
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
  error?: string;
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

export type DuplexUILevel = "info" | "warning" | "error";

export interface DuplexUIBindings {
  hasUI?: boolean;
  notify?: (message: string, level: DuplexUILevel, extensionName: string) => void;
  onStatusChange?: (statuses: Record<string, string>) => void;
}

export interface DuplexUIFacade {
  /** Whether an interactive host UI is attached (`false` in headless/CLI/MCP modes, `pi` `ctx.hasUI` counterpart). */
  readonly hasUI: boolean;
  /** Non-blocking host notification (`0 ms`, safe no-op in headless mode, `pi` `ctx.ui.notify` counterpart). */
  notify: (message: string, level?: DuplexUILevel) => void;
  /** Keyed status indicator allowing multiple extensions to coexist (`pi` `ctx.ui.setStatus` counterpart). Pass `undefined` to clear. */
  setStatus: (key: string, text: string | undefined) => void;
  /** Snapshot of all active extension status indicators. */
  getStatuses: () => Record<string, string>;
}

export interface DuplexVerbConflict {
  verb: string;
  winner: string;
  ignored: string;
}

export type DuplexFlagValue = boolean | string;

export interface DuplexFlagSpec {
  description?: string;
  type: "boolean" | "string";
  default?: DuplexFlagValue;
}

export interface DuplexFlagInfo {
  name: string;
  type: "boolean" | "string";
  description?: string;
  default?: DuplexFlagValue;
  value: DuplexFlagValue | undefined;
  extension: string;
}

export interface DuplexFlagConflict {
  flag: string;
  winner: string;
  ignored: string;
}

/**
 * Full-Duplex Intent Delivery Modes (contrasting with half-duplex `pi` `steer()` / `followUp()`):
 * - `"co-speech"`: simultaneous injection while output keeps streaming (zero preempt, zero turn wait).
 * - `"interrupt"`: `0 ms` `epoch++` preempt + immediate corrective injection (clears pending follow-ups by default).
 * - `"follow-up"`: queues until stream + in-flight verbs reach quiescence, or runs immediately if already quiescent.
 */
export type DuplexDeliveryMode = "co-speech" | "interrupt" | "follow-up";
export type DuplexQueueMode = "one-at-a-time" | "all";

export interface DuplexDeliverResult<TPercept> {
  mode: DuplexDeliveryMode;
  accepted: boolean;
  queued: boolean;
  percept: TPercept | null;
  epoch: number;
  droppedBy?: string;
  /** Any queued `followUp` payloads discarded when an `interrupt` delivery cleared the old epoch's queue. */
  discardedFollowUps?: TPercept[];
}

export interface CoreBusContext<TPercept, TAction, TPreview = unknown> {
  readonly epoch: number;
  readonly generation: number;
  /** `true` when no token stream, pending turn, partial line, or async verb is active. */
  readonly isQuiescent: boolean;
  /** Intent delivery mode of the active input (`"co-speech" | "interrupt" | "follow-up"`). */
  readonly deliveryMode: DuplexDeliveryMode;
  readonly state: Map<string, unknown>;
  readonly events: DuplexEventBus;
  /** Whether an interactive UI adapter is bound (`pi` `ctx.hasUI` counterpart). */
  readonly hasUI: boolean;
  /** Mode-adaptive non-blocking UI facade (`pi` `ctx.ui` counterpart; safe no-op in headless mode). */
  readonly ui: DuplexUIFacade;
  preempt: (reason: string) => CorePreemptEvent<TAction, TPreview>;
  injectPercept: (percept: TPercept, opts?: { allowAcrossEpochs?: boolean }) => {
    accepted: boolean;
    fenced: boolean;
  };
  /** Simultaneous co-speech input injection without interrupting output (`0 ms` zero-preempt). */
  coSpeak: (percept: TPercept) => DuplexDeliverResult<TPercept>;
  /** Corrective `0 ms` preempt (`epoch++`) + immediate input injection (`pi` `steer` counterpart). */
  steer: (percept: TPercept, reason?: string) => DuplexDeliverResult<TPercept>;
  /** Queues input until output + async verbs settle, or delivers immediately if idle (`pi` `followUp` counterpart). */
  followUp: (percept: TPercept) => DuplexDeliverResult<TPercept>;
  emitDsl: (dslScript: string) => StreamActionUpdate<TAction, TPreview>[];
  /** Appends a custom state record without entering the LLM context (`pi.appendEntry` counterpart). */
  appendEntry: <TData = unknown>(customType: string, data: TData) => DuplexJournalEntry<TData>;
  /** Reads persisted state entries for replay across `/reload` or session restore (`pi` `getEntries` counterpart). */
  getEntries: <TData = unknown>(customType?: string) => DuplexJournalEntry<TData>[];
  /** Reads a CLI or runtime extension flag value (`pi.getFlag` counterpart). */
  getFlag: (name: string) => DuplexFlagValue | undefined;
  /** Restricts active verb vocabulary across EBNF grammar, prompt, & stream (`null` restores all). */
  setActiveVerbs: (verbs: readonly string[] | null) => void;
  getActiveVerbs: () => string[] | null;
  /** Dynamically registers a new verb at runtime (`pi` `dynamic-tools` counterpart), emitting `"verbs:registered"`. */
  registerVerb: <TParams = Record<string, unknown>>(
    spec: CoreVerbSpec<TAction, TPercept, TPreview, TParams>
  ) => void;
}

export interface CoreEffectContext<TPercept, TAction, TPreview = unknown>
  extends CoreBusContext<TPercept, TAction, TPreview> {
  readonly actionId: string;
  /** `AbortSignal` aborted immediately when `preempt()` (`epoch++`) or `/reload` (`generation++`) fires. */
  readonly signal: AbortSignal;
  isStale: () => boolean;
  /**
   * Streams partial execution progress (`pi` `onUpdate` counterpart).
   * Scoped strictly to the running `execute()` invocation; calls after settlement, `preempt()`, or `/reload` are ignored.
   */
  emitProgress: (
    progress: TPercept,
    opts?: { injectPercept?: boolean }
  ) => { accepted: boolean; fenced: boolean };
}

export interface CoreTapObserverFn<TPercept, TAction, TPreview = unknown> {
  (
    channel: "*",
    observer: (
      event: CoreWildcardTapEvent<CoreTapMap<TPercept, TAction, TPreview>>,
      ctx: CoreBusContext<TPercept, TAction, TPreview>
    ) => unknown
  ): void;
  <K extends CoreTapChannel>(
    channel: K,
    observer: (
      payload: CoreTapMap<TPercept, TAction, TPreview>[K],
      ctx: CoreBusContext<TPercept, TAction, TPreview>
    ) => unknown
  ): void;
}

/**
 * Unified `bus.on(event, handler)` lifecycle socket (`pi.on(...)` counterpart).
 * Connects extension logic at the exact point in the full-duplex lifecycle:
 * - `"input"` (alias `"percept"`): synchronous input filter/transform (`return null` drops)
 * - `"prompt"`: system prompt composition
 * - `"payload"` (alias `"model_payload"`): ephemeral outbound model wire projection (`return null` drops packet)
 * - `"action"` (alias `"impulse"`): strictly synchronous (`< 0.1 ms`, no `Promise`) action gate (`allow` | `block` | `rewrite`)
 * - `"verb_result"`: sequential verb feedback patch/redaction (`return null` suppresses)
 * - `"compact"`: sliding-window compaction summary contribution
 * - `"preempt"`: synchronous notification when `epoch` advances
 * - `"dispose"`: LIFO resource cleanup on `/reload` or `dispose()`
 */
export interface CoreExtensionOnFn<
  TPercept,
  TImpulse,
  TCommand,
  TVerbResultEvent,
  TCompactInfo,
  TPreempt,
  TContext,
  TPayloadDefault = Record<string, unknown>
> {
  (
    event: "input" | "percept",
    handler: (percept: TPercept, ctx: TContext) => TPercept | null | undefined
  ): void;
  (
    event: "action" | "impulse",
    handler: (impulse: TImpulse, ctx: TContext) => CoreValveDecision<TCommand>
  ): void;
  (
    event: "verb_result",
    handler: (event: TVerbResultEvent, ctx: TContext) => any
  ): void;
  (event: "prompt", handler: (prompt: string, ctx: TContext) => string): void;
  <TPayload = TPayloadDefault>(
    event: "payload" | "model_payload",
    handler: (payload: TPayload, ctx: TContext) => TPayload | null | void | undefined
  ): void;
  (
    event: "compact",
    handler: (info: TCompactInfo, ctx: TContext) => string | void | undefined
  ): void;
  (event: "preempt", handler: (evt: TPreempt, ctx: TContext) => void): void;
  (event: "dispose", handler: () => void): void;
}

export type DuplexLifecycleSocketName =
  | "input"
  | "percept"
  | "action"
  | "impulse"
  | "verb_result"
  | "prompt"
  | "payload"
  | "model_payload"
  | "compact"
  | "preempt"
  | "dispose";

export interface CoreExtensionAPI<TPercept, TAction, TPreview = unknown> {
  name: (extensionName: string) => void;
  /** Unified lifecycle event socket (`pi.on(event, handler)` counterpart). */
  on: CoreExtensionOnFn<
    TPercept,
    CoreImpulse<TAction, TPreview>,
    TAction,
    CoreVerbResultEvent<TPercept>,
    string | undefined,
    CorePreemptEvent<TAction, TPreview>,
    CoreBusContext<TPercept, TAction, TPreview>
  >;
  /** Reload-safe inter-extension pub/sub bus (`pi.events` counterpart). */
  readonly events: DuplexEventBus;
  /** Mode-adaptive non-blocking UI facade (`pi` `ctx.ui` counterpart). */
  readonly ui: DuplexUIFacade;
  /** Appends a custom state record that survives `/reload` without entering model context (`pi.appendEntry` counterpart). */
  appendEntry: <TData = unknown>(customType: string, data: TData) => DuplexJournalEntry<TData>;
  /** Reads persisted custom state records during mount or `/reload` (`pi` `getEntries` counterpart). */
  getEntries: <TData = unknown>(customType?: string) => DuplexJournalEntry<TData>[];
  onPercept: (
    filter: (
      percept: TPercept,
      ctx: CoreBusContext<TPercept, TAction, TPreview>
    ) => TPercept | null | undefined
  ) => void;
  onImpulse: (
    valve: (
      impulse: CoreImpulse<TAction, TPreview>,
      ctx: CoreBusContext<TPercept, TAction, TPreview>
    ) => CoreValveDecision<TAction>
  ) => void;
  onVerbResult: (
    mutator: (
      event: CoreVerbResultEvent<TPercept>,
      ctx: CoreBusContext<TPercept, TAction, TPreview>
    ) => TPercept | null | void | undefined
  ) => void;
  tap: CoreTapObserverFn<TPercept, TAction, TPreview>;
  registerVerb: <TParams = Record<string, unknown>>(
    spec: CoreVerbSpec<TAction, TPercept, TPreview, TParams>
  ) => void;
  /** Register an interactive `/command` (`pi.registerCommand` counterpart, cleared/rebound cleanly on `/reload`). */
  registerCommand: (
    name: string,
    spec: DuplexCommandSpec<CoreBusContext<TPercept, TAction, TPreview>>
  ) => void;
  /** Register a CLI / runtime configuration flag (`pi.registerFlag` counterpart; first-mounted wins on conflict). */
  registerFlag: (name: string, spec: DuplexFlagSpec) => void;
  /** Read the effective value of a CLI / runtime flag (`pi.getFlag` counterpart). */
  getFlag: (name: string) => DuplexFlagValue | undefined;
  /** Restricts active verb vocabulary across EBNF grammar, prompt, & stream (`pi.setActiveTools` counterpart). */
  setActiveVerbs: (verbs: readonly string[] | null) => void;
  getActiveVerbs: () => string[] | null;
  onPrompt: (
    mutator: (prompt: string, ctx: CoreBusContext<TPercept, TAction, TPreview>) => string
  ) => void;
  onModelPayload: <TPayload = Record<string, unknown>>(
    mutator: (
      payload: TPayload,
      ctx: CoreBusContext<TPercept, TAction, TPreview>
    ) => TPayload | null | void | undefined
  ) => void;
  onCompact: (
    mutator: (
      note: string | undefined,
      ctx: CoreBusContext<TPercept, TAction, TPreview>
    ) => string | void | undefined
  ) => void;
  onPreempt: (
    listener: (
      evt: CorePreemptEvent<TAction, TPreview>,
      ctx: CoreBusContext<TPercept, TAction, TPreview>
    ) => void
  ) => void;
  /** Teardown hook invoked in LIFO order on `/reload` or `dispose()` (`pi` `session_shutdown` counterpart). */
  onDispose: (cleanup: () => void) => void;
}

export type CoreExtension<TPercept, TAction, TPreview = unknown> = (
  bus: CoreExtensionAPI<TPercept, TAction, TPreview>
) => void | (() => void);

export function defineCoreExtension<TPercept, TAction, TPreview = unknown>(
  ext: CoreExtension<TPercept, TAction, TPreview>
): CoreExtension<TPercept, TAction, TPreview> {
  return ext;
}

export function createLinkedExecutionSignal(parentSignal: AbortSignal): {
  signal: AbortSignal;
  cleanup: () => void;
} {
  const ac = new AbortController();
  if (parentSignal.aborted) {
    ac.abort(parentSignal.reason);
    return { signal: ac.signal, cleanup: () => {} };
  }
  const onAbort = () => ac.abort(parentSignal.reason);
  parentSignal.addEventListener("abort", onAbort, { once: true });
  return {
    signal: ac.signal,
    cleanup: () => parentSignal.removeEventListener("abort", onAbort),
  };
}
