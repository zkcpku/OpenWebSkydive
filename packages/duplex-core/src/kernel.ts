import {
  TimelineLedger,
  type TimelineLedgerOptions,
} from "./timeline.js";
import {
  StaleExtensionContextError,
  createLinkedExecutionSignal,
  isSuppressedPerceptResult,
  normalizeShortcutChord,
  type BeforeActionDecision,
  type CompactHookEvent,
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
  type DuplexHookName,
  type DuplexJournalEntry,
  type DuplexModelController,
  type DuplexModelState,
  type DuplexModelSwitchPatch,
  type DuplexObserveChannel,
  type DuplexObserveMap,
  type DuplexPromptOptions,
  type DuplexQueueMode,
  type DuplexReasoningEffort,
  type DuplexShortcutConflict,
  type DuplexShortcutInfo,
  type DuplexShortcutResult,
  type DuplexShortcutSpec,
  type DuplexUIBindings,
  type DuplexUIFacade,
  type DuplexUserInputDecision,
  type DuplexUserInputEvent,
  type DuplexVerbConflict,
  type DuplexWatchHandle,
  type DuplexWatchSnapshot,
  type DuplexWidgetSpec,
  type DuplexWildcardEvent,
  type PerceptFilterResult,
  type SessionLifecycleEvent,
  type ToolReceiptStatus,
  type ToolResultEvent,
  type ToolResultPatch,
  type VerbExecutionMode,
  type VerbMaskDelta,
  type VerbMaskRule,
  type VerbTier,
} from "./types.js";

function nowMicros(): number {
  return typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now() * 1000
    : Date.now() * 1000;
}

function isPromiseLike(val: unknown): val is PromiseLike<unknown> {
  return (
    val !== null &&
    (typeof val === "object" || typeof val === "function") &&
    typeof (val as { then?: unknown }).then === "function"
  );
}

export function didActionDiscriminantChange(
  prevAction: unknown,
  nextAction: unknown
): boolean {
  if (
    !prevAction ||
    typeof prevAction !== "object" ||
    !nextAction ||
    typeof nextAction !== "object"
  ) {
    return false;
  }
  for (const key of ["kind", "type", "verb"] as const) {
    const prevTag = (prevAction as Record<string, unknown>)[key];
    const nextTag = (nextAction as Record<string, unknown>)[key];
    if (typeof prevTag === "string" || typeof nextTag === "string") {
      return prevTag !== nextTag;
    }
  }
  return false;
}

export interface ExtensionSourceMeta {
  name: string;
  generation: number;
  active: boolean;
}

export type DuplexContextSource<TContext> =
  | TContext
  | ((meta: ExtensionSourceMeta) => TContext);

function resolveHookCtx<TContext>(
  ctxOrFactory: DuplexContextSource<TContext>,
  meta: ExtensionSourceMeta
): TContext {
  return typeof ctxOrFactory === "function"
    ? (ctxOrFactory as (meta: ExtensionSourceMeta) => TContext)(meta)
    : ctxOrFactory;
}

export interface RegisteredVerbMetadata {
  verb: string;
  aliases: string[];
  tier: VerbTier;
  capability?: string;
  owner: ExtensionSourceMeta;
}

export type ConcurrentWatermarkVerdict =
  | "accepted"
  | "stale_epoch"
  | "unloaded_generation"
  | "future_watermark";

export interface DuplexKernelEngineOptions {
  ui?: DuplexUIBindings;
  modelController?: DuplexModelController;
  initialModel?: DuplexModelState;
  flags?: Record<string, DuplexFlagValue>;
  initialEntriesJsonl?: string;
  followUpMode?: DuplexQueueMode;
  ledgerOptions?: TimelineLedgerOptions;
  onObserverError?: (
    channel: string,
    error: unknown,
    extensionName: string
  ) => void;
  onExtensionError?: (
    hook: string,
    error: unknown,
    extensionName: string
  ) => void;
}

export interface DuplexKernelStats {
  epoch: number;
  generation: number;
  extensions: string[];
  commands: string[];
  shortcuts: string[];
  shortcutConflicts: DuplexShortcutConflict[];
  flags: Record<string, DuplexFlagValue | undefined>;
  flagConflicts: DuplexFlagConflict[];
  activeVerbs: string[] | null;
  valveCalls: number;
  meanValveUs: number;
  maxValveUs: number;
  tapErrors: number;
  observerErrors: number;
  extensionErrors: number;
  errorsByExtension: Record<string, number>;
  entryCount: number;
  statuses: Record<string, string>;
  widgets: Record<string, DuplexWidgetSpec>;
  model: DuplexModelState;
}

export interface KernelExtensionMountRegistry<
  TPercept,
  TImpulse,
  TAction,
  TOutput,
  TPreempt,
  TContext,
  TOutboundPayload = unknown
> {
  readonly meta: ExtensionSourceMeta;
  setName: (name: string) => void;
  on: (event: DuplexHookName, handler: (...args: any[]) => any) => void;
  observe: (
    channelOrObserver: string | ((evt: any, ctx: TContext) => unknown),
    maybeObserver?: (payload: any, ctx: TContext) => unknown
  ) => void;
  readonly events: DuplexEventBus;
  readonly ui: DuplexUIFacade;
  appendEntry: <TData = unknown>(customType: string, data: TData) => DuplexJournalEntry<TData>;
  getEntries: <TData = unknown>(customType?: string) => DuplexJournalEntry<TData>[];
  addCommand: (name: string, spec: DuplexCommandSpec<TContext>) => void;
  addShortcut: (shortcut: string, spec: DuplexShortcutSpec<TContext>) => void;
  addFlag: (name: string, spec: DuplexFlagSpec) => void;
  getFlag: (name: string) => DuplexFlagValue | undefined;
  setVerbMask: (rule: VerbMaskRule | null) => VerbMaskDelta;
}

interface ActiveWatcher {
  buffering: boolean;
  buffer: DuplexWildcardEvent<any, any, any, any, any>[];
  listener: ((evt: DuplexWildcardEvent<any, any, any, any, any>) => void) | null;
}

/**
 * Shared Full-Duplex Extension, Composable VerbMask, Quiescence & Fencing Microkernel (`DuplexKernelEngine`).
 *
 * Implements `pi` (`ExtensionRunner` + `harness-v2`) principles adapted for 60fps real-time streams:
 *   1. Two-phase declarative extension mounting (`mountExtension` + `mountExtensionAsync`) with zero fake `stagingBus`.
 *   2. Per-extension isolated `state` maps + `assertActive()` stale-closure poisoning on `/reload`.
 *   3. Three-Plane hook separation:
 *      - Plane A: Sync `< 0.1 ms` `percept` / Fail-Closed `before_action` / `transform_outbound` / `prompt`
 *      - Plane B: Semantic reducers `session_start` / field-patched `tool_result` / `before_compact` / `preempt` / `await`-safe LIFO `session_shutdown`
 *      - Plane C: Detached post-commit `observe(...)` + gapless `watch()`
 *   4. Composable Scoped `VerbMask` (`pinned` ∪ (`⋂ allowOnly` ∩ (`standard` ∪ `⋃ unmaskDeferred`))) with delta tracking.
 */
export class DuplexKernelEngine<
  TPercept,
  TImpulse,
  TAction,
  TOutput,
  TPreempt,
  TContext,
  TOutboundPayload = unknown,
  TPreview = unknown
> {
  private currentEpoch = 1;
  private currentGeneration = 1;
  readonly sharedState = new Map<string, unknown>();

  /**
   * Unified concurrent watermark admission gate (`Concurrency.antt` Theorems 18-20):
   * Deterministically rejects late receipts or orphaned worker callbacks when either
   * `eventEpoch < currentEpoch` or `eventGeneration < currentGeneration`, even if an
   * external plugin teardown partially failed during hot-reload.
   */
  admitConcurrentEvent(
    eventEpoch: number,
    eventGeneration: number
  ): ConcurrentWatermarkVerdict {
    if (eventEpoch < this.currentEpoch) {
      return "stale_epoch";
    }
    if (eventGeneration < this.currentGeneration) {
      return "unloaded_generation";
    }
    if (eventEpoch === this.currentEpoch && eventGeneration === this.currentGeneration) {
      return "accepted";
    }
    return "future_watermark";
  }
  readonly ledger: TimelineLedger;
  readonly events: DuplexEventBus;

  private readonly extensionStates = new Map<string, Map<string, unknown>>();
  private readonly eventMap = new Map<
    string,
    Set<{ meta?: ExtensionSourceMeta; fn: (payload: any) => void }>
  >();
  private extensionEventCleanups: Array<() => void> = [];
  private extensionMetas: ExtensionSourceMeta[] = [];

  // Hook & observer tables
  private perceptFilters: Array<{
    meta: ExtensionSourceMeta;
    fn: (percept: TPercept, ctx: TContext) => PerceptFilterResult<TPercept>;
  }> = [];
  private userInputRouters: Array<{
    meta: ExtensionSourceMeta;
    fn: (evt: DuplexUserInputEvent, ctx: TContext) => DuplexUserInputDecision;
  }> = [];
  private beforeActionValves: Array<{
    meta: ExtensionSourceMeta;
    fn: (impulse: TImpulse, ctx: TContext) => BeforeActionDecision<TAction>;
  }> = [];
  private outboundTransformers: Array<{
    meta: ExtensionSourceMeta;
    fn: (
      payload: TOutboundPayload,
      ctx: TContext
    ) => TOutboundPayload | null | void | undefined;
  }> = [];
  private promptMutators: Array<{
    meta: ExtensionSourceMeta;
    fn: (prompt: string, ctx: TContext) => string | void | undefined;
  }> = [];
  private sessionStartHandlers: Array<{
    meta: ExtensionSourceMeta;
    fn: (evt: SessionLifecycleEvent, ctx: TContext) => void | Promise<void>;
  }> = [];
  private toolResultReducers: Array<{
    meta: ExtensionSourceMeta;
    fn: (evt: ToolResultEvent<TOutput>, ctx: TContext) => ToolResultPatch<TOutput>;
  }> = [];
  private compactReducers: Array<{
    meta: ExtensionSourceMeta;
    fn: (evt: CompactHookEvent, ctx: TContext) => string | void | undefined;
  }> = [];
  private preemptListeners: Array<{
    meta: ExtensionSourceMeta;
    fn: (evt: TPreempt, ctx: TContext) => void;
  }> = [];
  private shutdownHandlers: Array<{
    meta: ExtensionSourceMeta;
    fn: (evt: SessionLifecycleEvent, ctx: TContext) => void | Promise<void>;
  }> = [];
  private observers: Array<{
    meta: ExtensionSourceMeta;
    channel: string;
    fn: (payload: any, ctx: TContext) => unknown;
  }> = [];

  private commandList: Array<{
    baseName: string;
    effectiveName: string;
    meta: ExtensionSourceMeta;
    description?: string;
    handler: (args: string, ctx: TContext) => string | void | Promise<string | void>;
  }> = [];

  private shortcutSpecs = new Map<
    string,
    { meta: ExtensionSourceMeta; spec: DuplexShortcutSpec<TContext> }
  >();
  private shortcutConflictList: DuplexShortcutConflict[] = [];

  private flagSpecs = new Map<
    string,
    { meta: ExtensionSourceMeta; spec: DuplexFlagSpec }
  >();
  private flagValues = new Map<string, DuplexFlagValue>();
  private flagConflictList: DuplexFlagConflict[] = [];

  // Verb & Composable VerbMask registries
  private verbTokenOwners = new Map<string, ExtensionSourceMeta>();
  private verbConflictList: DuplexVerbConflict[] = [];
  private registeredVerbs = new Map<string, RegisteredVerbMetadata>();
  private disabledCapabilities = new Set<string>();
  private scopedVerbMasks = new Map<string, VerbMaskRule>();
  private cachedEffectiveVerbs: Set<string> | null = null;

  // Live watch subscribers (`pi` `lane.watch()` parity)
  private readonly watchers = new Set<ActiveWatcher>();

  // Quiescence & sequential verb fibers
  private streamingActive = false;
  private awaitingTurnCompletion = false;
  private activeEffectCount = 0;
  private activeDeliveryMode: DuplexDeliveryMode = "co-speech";
  private followUpQueueMode: DuplexQueueMode = "one-at-a-time";
  private followUpItems: TPercept[] = [];
  private readonly sequentialChains = new Map<string, Promise<void>>();

  // Abort controllers for zero-latency cancellation
  private epochAbort = new AbortController();
  private generationAbort = new AbortController();

  // UI, model & telemetry metrics
  private uiBindings: DuplexUIBindings = {};
  private modelController?: DuplexModelController;
  private fallbackModelState: DuplexModelState = { provider: "mock" };
  private readonly statusPills = new Map<string, string>();
  private readonly widgetCards = new Map<string, DuplexWidgetSpec>();
  private valveCalls = 0;
  private totalValveUs = 0;
  private maxValveUs = 0;
  private observerErrors = 0;
  private extensionErrors = 0;
  private readonly errorsByExtension = new Map<string, number>();

  private readonly opts: DuplexKernelEngineOptions;

  constructor(opts: DuplexKernelEngineOptions = {}) {
    this.opts = opts;
    this.ledger = new TimelineLedger(opts.ledgerOptions);
    if (opts.ui) this.uiBindings = { ...opts.ui };
    if (opts.modelController) this.modelController = opts.modelController;
    if (opts.initialModel) this.fallbackModelState = { ...opts.initialModel };
    if (opts.followUpMode) this.followUpQueueMode = opts.followUpMode;
    if (opts.flags) {
      for (const [k, v] of Object.entries(opts.flags)) {
        this.setFlag(k, v);
      }
    }
    if (opts.initialEntriesJsonl) {
      this.ledger.importEntriesJsonl(opts.initialEntriesJsonl);
    }

    this.events = {
      on: (event, handler) => {
        let set = this.eventMap.get(event);
        if (!set) {
          set = new Set();
          this.eventMap.set(event, set);
        }
        const entry = { fn: handler as (payload: any) => void };
        set.add(entry);
        return () => {
          set?.delete(entry);
        };
      },
      emit: (event, payload) => {
        const set = this.eventMap.get(event);
        if (!set) return;
        for (const item of [...set]) {
          try {
            item.fn(payload);
          } catch (err) {
            this.recordExtensionError(
              `events:${event}`,
              err,
              item.meta?.name ?? "event-bus"
            );
          }
        }
      },
    };
  }

  get epoch(): number {
    return this.currentEpoch;
  }

  get generation(): number {
    return this.currentGeneration;
  }

  get epochSignal(): AbortSignal {
    return this.epochAbort.signal;
  }

  get generationSignal(): AbortSignal {
    return this.generationAbort.signal;
  }

  get deliveryMode(): DuplexDeliveryMode {
    return this.activeDeliveryMode;
  }

  set deliveryMode(mode: DuplexDeliveryMode) {
    this.activeDeliveryMode = mode;
  }

  get followUpMode(): DuplexQueueMode {
    return this.followUpQueueMode;
  }

  set followUpMode(mode: DuplexQueueMode) {
    this.followUpQueueMode = mode;
  }

  get inFlightEffects(): number {
    return this.activeEffectCount;
  }

  get followUpQueuedCount(): number {
    return this.followUpItems.length;
  }

  assertExtensionActive(meta: ExtensionSourceMeta): void {
    if (!meta.active || meta.generation !== this.currentGeneration) {
      throw new StaleExtensionContextError(
        meta.name,
        meta.generation,
        this.currentGeneration
      );
    }
  }

  getExtensionState(extensionName: string): Map<string, unknown> {
    let map = this.extensionStates.get(extensionName);
    if (!map) {
      map = new Map<string, unknown>();
      this.extensionStates.set(extensionName, map);
    }
    return map;
  }

  isQuiescent(hasPendingParserLine = false): boolean {
    return (
      !this.streamingActive &&
      !this.awaitingTurnCompletion &&
      !hasPendingParserLine &&
      this.activeEffectCount === 0
    );
  }

  beginStreaming(): void {
    this.streamingActive = true;
  }

  endStreaming(): void {
    this.streamingActive = false;
  }

  markTurnDispatched(): void {
    this.awaitingTurnCompletion = true;
  }

  markTurnCompleted(): void {
    this.awaitingTurnCompletion = false;
  }

  beginEffect(): void {
    this.activeEffectCount += 1;
  }

  endEffect(): void {
    this.activeEffectCount = Math.max(0, this.activeEffectCount - 1);
  }

  enqueueFollowUp(percept: TPercept): void {
    this.followUpItems.push(percept);
  }

  drainFollowUps(hasPendingParserLine = false): TPercept[] {
    if (this.followUpItems.length === 0 || !this.isQuiescent(hasPendingParserLine)) {
      return [];
    }
    if (this.followUpQueueMode === "all") {
      return this.followUpItems.splice(0, this.followUpItems.length);
    }
    const next = this.followUpItems.shift();
    return next !== undefined ? [next] : [];
  }

  setUIBindings(ui: DuplexUIBindings): void {
    this.uiBindings = { ...ui };
  }

  setModelController(controller: DuplexModelController | undefined): void {
    this.modelController = controller;
  }

  getModelState(): DuplexModelState {
    if (this.modelController) {
      return { ...this.modelController.getModelState() };
    }
    return { ...this.fallbackModelState };
  }

  async setModel(
    patch: DuplexModelSwitchPatch,
    extensionName: string,
    ctxSource: DuplexContextSource<TContext>
  ): Promise<DuplexModelState> {
    const previous = this.getModelState();
    let current: DuplexModelState;
    if (this.modelController) {
      current = await this.modelController.setModel(patch, extensionName);
    } else {
      this.fallbackModelState = {
        ...this.fallbackModelState,
        ...(patch.provider !== undefined ? { provider: patch.provider } : {}),
        ...(patch.model !== undefined ? { model: patch.model } : {}),
        ...(patch.endpoint !== undefined ? { endpoint: patch.endpoint } : {}),
        ...(patch.reasoningEffort !== undefined
          ? { reasoningEffort: patch.reasoningEffort }
          : {}),
      };
      current = { ...this.fallbackModelState };
    }
    this.events.emit("model:switched", {
      previous,
      current,
      reason: patch.reason,
      extension: extensionName,
    });
    this.emitObservation(
      "model_switched",
      {
        previous,
        current,
        reason: patch.reason,
        extension: extensionName,
      },
      ctxSource
    );
    return current;
  }

  async setReasoningEffort(
    effort: DuplexReasoningEffort,
    extensionName: string,
    ctxSource: DuplexContextSource<TContext>
  ): Promise<DuplexModelState> {
    if (this.modelController?.setReasoningEffort) {
      const previous = this.getModelState();
      const current = await this.modelController.setReasoningEffort(effort, extensionName);
      this.events.emit("model:switched", {
        previous,
        current,
        reason: `reasoningEffort=${effort}`,
        extension: extensionName,
      });
      this.emitObservation(
        "model_switched",
        {
          previous,
          current,
          reason: `reasoningEffort=${effort}`,
          extension: extensionName,
        },
        ctxSource
      );
      return current;
    }
    return this.setModel(
      { reasoningEffort: effort, reason: `reasoningEffort=${effort}` },
      extensionName,
      ctxSource
    );
  }

  private wrapUiPrompt<T>(
    run: (effectiveOpts?: DuplexPromptOptions) => Promise<T>,
    fallbackValue: T,
    opts?: DuplexPromptOptions
  ): Promise<T> {
    const linkedSignals: AbortSignal[] = [this.generationSignal];
    if (opts?.signal) linkedSignals.push(opts.signal);
    const { signal, cleanup } = createLinkedExecutionSignal(linkedSignals);
    if (signal.aborted) {
      cleanup();
      return Promise.resolve(fallbackValue);
    }

    return new Promise<T>((resolve) => {
      let done = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (val: T) => {
        if (done) return;
        done = true;
        if (timer !== undefined) clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        cleanup();
        resolve(val);
      };
      const onAbort = () => finish(fallbackValue);
      signal.addEventListener("abort", onAbort, { once: true });
      if (opts?.timeoutMs && opts.timeoutMs > 0) {
        timer = setTimeout(() => finish(fallbackValue), opts.timeoutMs);
      }
      run({ ...opts, signal }).then(finish, () => finish(fallbackValue));
    });
  }

  createUIFacade(extensionName: string, guard?: () => void): DuplexUIFacade {
    const engine = this;
    return {
      get hasUI() {
        return Boolean(engine.uiBindings.hasUI);
      },
      notify: (message, level = "info") => {
        guard?.();
        engine.uiBindings.notify?.(message, level, extensionName);
      },
      setStatus: (key, text) => {
        guard?.();
        const cleanKey = key.trim();
        if (!cleanKey) return;
        if (text === undefined || text === "") {
          engine.statusPills.delete(cleanKey);
          engine.uiBindings.setStatus?.(cleanKey, undefined, extensionName);
        } else {
          engine.statusPills.set(cleanKey, text);
          engine.uiBindings.setStatus?.(cleanKey, text, extensionName);
        }
      },
      getStatuses: () => Object.fromEntries(engine.statusPills.entries()),
      setWidget: (key, widget) => {
        guard?.();
        const cleanKey = key.trim();
        if (!cleanKey) return;
        if (!widget) {
          engine.widgetCards.delete(cleanKey);
          engine.uiBindings.setWidget?.(cleanKey, undefined, extensionName);
        } else {
          const stamped: DuplexWidgetSpec = { ...widget, extension: extensionName };
          engine.widgetCards.set(cleanKey, stamped);
          engine.uiBindings.setWidget?.(cleanKey, stamped, extensionName);
        }
      },
      getWidgets: () => Object.fromEntries(engine.widgetCards.entries()),
      select: (title, options, opts) => {
        guard?.();
        if (!engine.uiBindings.select) return Promise.resolve(undefined);
        return engine.wrapUiPrompt(
          (eff) => engine.uiBindings.select!(title, options, eff, extensionName),
          undefined,
          opts
        );
      },
      input: (title, placeholderOrOpts, maybeOpts) => {
        guard?.();
        const opts: DuplexPromptOptions | undefined =
          typeof placeholderOrOpts === "string"
            ? { ...maybeOpts, placeholder: placeholderOrOpts }
            : placeholderOrOpts;
        if (!engine.uiBindings.input) return Promise.resolve(opts?.defaultValue);
        return engine.wrapUiPrompt(
          (eff) => engine.uiBindings.input!(title, eff, extensionName),
          undefined,
          opts
        );
      },
      confirm: (title, messageOrOpts, maybeOpts) => {
        guard?.();
        const opts: DuplexPromptOptions | undefined =
          typeof messageOrOpts === "string"
            ? { ...maybeOpts, message: messageOrOpts }
            : messageOrOpts;
        if (!engine.uiBindings.confirm) return Promise.resolve(false);
        return engine.wrapUiPrompt(
          (eff) => engine.uiBindings.confirm!(title, eff, extensionName),
          false,
          opts
        );
      },
    };
  }

  get hasUI(): boolean {
    return Boolean(this.uiBindings.hasUI);
  }

  getWidgets(): Record<string, DuplexWidgetSpec> {
    return Object.fromEntries(this.widgetCards.entries());
  }

  // --- Flags ---

  registerExtensionFlag(
    name: string,
    spec: DuplexFlagSpec,
    meta: ExtensionSourceMeta
  ): void {
    const clean = name.trim().replace(/^--+/, "").toLowerCase();
    if (!clean) return;
    const existing = this.flagSpecs.get(clean);
    if (existing) {
      this.flagConflictList.push({
        flag: clean,
        winnerExtension: existing.meta.name,
        ignoredExtension: meta.name,
      });
      return;
    }
    this.flagSpecs.set(clean, { meta, spec });
  }

  setFlag(name: string, value: DuplexFlagValue | undefined): void {
    const clean = name.trim().replace(/^--+/, "").toLowerCase();
    if (!clean) return;
    if (value === undefined) {
      this.flagValues.delete(clean);
    } else {
      this.flagValues.set(clean, value);
    }
  }

  getFlag(name: string): DuplexFlagValue | undefined {
    const clean = name.trim().replace(/^--+/, "").toLowerCase();
    if (!clean) return undefined;
    const specEntry = this.flagSpecs.get(clean);
    if (this.flagValues.has(clean)) {
      const raw = this.flagValues.get(clean)!;
      if (specEntry?.spec.type === "boolean" && typeof raw === "string") {
        const lower = raw.trim().toLowerCase();
        if (lower === "true" || lower === "1") return true;
        if (lower === "false" || lower === "0") return false;
      }
      return raw;
    }
    return specEntry?.spec.default;
  }

  getFlags(): DuplexFlagInfo[] {
    const out: DuplexFlagInfo[] = [];
    for (const [name, { meta, spec }] of this.flagSpecs.entries()) {
      out.push({
        name,
        extension: meta.name,
        description: spec.description,
        type: spec.type,
        default: spec.default,
        value: this.getFlag(name),
      });
    }
    return out;
  }

  // --- Verbs & Composable Scoped `VerbMask` ---

  claimVerb(
    verb: string,
    aliases: readonly string[] | undefined,
    owner: ExtensionSourceMeta,
    opts?: {
      isRuntimeUpdate?: boolean;
      tier?: VerbTier;
      capability?: string;
      allowBuiltinOverride?: boolean;
    }
  ): { accepted: boolean; key: string; acceptedAliases: string[] } {
    const key = verb.trim().toLowerCase();
    if (!key) return { accepted: false, key: "", acceptedAliases: [] };

    const existingOwner = this.verbTokenOwners.get(key);
    if (
      existingOwner &&
      existingOwner !== owner &&
      !(opts?.allowBuiltinOverride && existingOwner.name === "builtin")
    ) {
      this.verbConflictList.push({
        token: key,
        kind: "verb",
        winnerExtension: existingOwner.name,
        ignoredExtension: owner.name,
      });
      return { accepted: false, key, acceptedAliases: [] };
    }
    this.verbTokenOwners.set(key, owner);

    const acceptedAliases: string[] = [];
    if (aliases) {
      for (const rawAlias of aliases) {
        const cleanAlias = rawAlias.trim().toLowerCase();
        if (!cleanAlias || cleanAlias === key) continue;
        const aliasOwner = this.verbTokenOwners.get(cleanAlias);
        if (
          aliasOwner &&
          aliasOwner !== owner &&
          !(opts?.allowBuiltinOverride && aliasOwner.name === "builtin")
        ) {
          this.verbConflictList.push({
            token: cleanAlias,
            kind: "alias",
            winnerExtension: aliasOwner.name,
            ignoredExtension: owner.name,
          });
          continue;
        }
        this.verbTokenOwners.set(cleanAlias, owner);
        acceptedAliases.push(cleanAlias);
      }
    }

    this.registeredVerbs.set(key, {
      verb: key,
      aliases: acceptedAliases,
      tier: opts?.tier ?? "standard",
      capability: opts?.capability,
      owner,
    });
    this.recomputeEffectiveVerbs();
    return { accepted: true, key, acceptedAliases };
  }

  setDisabledCapabilities(disabled: Iterable<string>): VerbMaskDelta {
    const prev = this.getActiveVerbsSnapshotSet();
    this.disabledCapabilities = new Set(
      [...disabled].map((c) => c.trim().toLowerCase()).filter(Boolean)
    );
    this.recomputeEffectiveVerbs();
    return this.computeVerbDelta(prev);
  }

  /**
   * Updates the scoped `VerbMaskRule` for `scopeOwner` (`extensionName` or `"host:manual"`),
   * recomputes the composable intersection/union mask, and emits `"verbs:active_changed"` with
   * exact `{ activeVerbs, addedVerbs, removedVerbs }` delta if the active set changed.
   */
  setScopedVerbMask(scopeOwner: string, rule: VerbMaskRule | null): VerbMaskDelta {
    const prev = this.getActiveVerbsSnapshotSet();
    const cleanScope = scopeOwner.trim() || "host:manual";
    if (
      !rule ||
      ((rule.allowOnly === undefined || rule.allowOnly === null) &&
        (!rule.unmaskDeferred || rule.unmaskDeferred.length === 0))
    ) {
      this.scopedVerbMasks.delete(cleanScope);
    } else {
      this.scopedVerbMasks.set(cleanScope, {
        allowOnly: rule.allowOnly
          ? rule.allowOnly.map((v) => v.trim().toLowerCase()).filter(Boolean)
          : null,
        unmaskDeferred: rule.unmaskDeferred
          ? rule.unmaskDeferred.map((v) => v.trim().toLowerCase()).filter(Boolean)
          : undefined,
      });
    }
    this.recomputeEffectiveVerbs();
    const delta = this.computeVerbDelta(prev);
    if (delta.addedVerbs.length > 0 || delta.removedVerbs.length > 0) {
      this.events.emit("verbs:active_changed", delta);
    }
    return delta;
  }

  /**
   * Host-level convenience setter (`/verbs ...` command or explicit override) stored in `"host:manual"`.
   */
  setActiveVerbs(verbs: readonly string[] | null): VerbMaskDelta {
    if (verbs === null) {
      const prev = this.getActiveVerbsSnapshotSet();
      this.scopedVerbMasks.delete("host:manual");
      for (const [scope, rule] of [...this.scopedVerbMasks.entries()]) {
        if (rule.unmaskDeferred && rule.unmaskDeferred.length > 0) {
          this.scopedVerbMasks.set(scope, { unmaskDeferred: rule.unmaskDeferred });
        } else {
          this.scopedVerbMasks.delete(scope);
        }
      }
      this.recomputeEffectiveVerbs();
      const delta = this.computeVerbDelta(prev);
      if (delta.addedVerbs.length > 0 || delta.removedVerbs.length > 0) {
        this.events.emit("verbs:active_changed", delta);
      }
      return delta;
    }
    const normalized = verbs.map((v) => v.trim().toLowerCase()).filter(Boolean);
    return this.setScopedVerbMask("host:manual", {
      allowOnly: normalized,
      unmaskDeferred: normalized,
    });
  }

  getActiveVerbs(): string[] | null {
    const manual = this.scopedVerbMasks.get("host:manual");
    if (manual?.allowOnly && this.scopedVerbMasks.size === 1 && this.disabledCapabilities.size === 0) {
      return [...manual.allowOnly];
    }
    if (!this.cachedEffectiveVerbs) return null;
    return [...this.cachedEffectiveVerbs];
  }

  isVerbActive(verbOrAlias: string): boolean {
    const clean = verbOrAlias.trim().toLowerCase();
    if (!clean) return false;

    // Resolve alias -> canonical verb metadata if registered
    let meta = this.registeredVerbs.get(clean);
    if (!meta) {
      for (const candidate of this.registeredVerbs.values()) {
        if (candidate.aliases.includes(clean)) {
          meta = candidate;
          break;
        }
      }
    }

    if (meta?.capability && this.disabledCapabilities.has(meta.capability.toLowerCase())) {
      return false;
    }
    if (meta?.tier === "pinned") {
      return true;
    }
    if (!this.cachedEffectiveVerbs) {
      return meta ? meta.tier !== "deferred" : true;
    }
    if (this.cachedEffectiveVerbs.has(clean)) return true;
    if (meta && this.cachedEffectiveVerbs.has(meta.verb)) return true;
    return false;
  }

  private getActiveVerbsSnapshotSet(): Set<string> {
    if (!this.cachedEffectiveVerbs) {
      const defaults = new Set<string>();
      for (const m of this.registeredVerbs.values()) {
        if (
          m.tier !== "deferred" &&
          (!m.capability || !this.disabledCapabilities.has(m.capability.toLowerCase()))
        ) {
          defaults.add(m.verb);
        }
      }
      return defaults;
    }
    return new Set(this.cachedEffectiveVerbs);
  }

  private computeVerbDelta(prev: Set<string>): VerbMaskDelta {
    const next = this.getActiveVerbsSnapshotSet();
    const addedVerbs: string[] = [];
    const removedVerbs: string[] = [];
    for (const v of next) {
      if (!prev.has(v)) addedVerbs.push(v);
    }
    for (const v of prev) {
      if (!next.has(v)) removedVerbs.push(v);
    }
    return {
      activeVerbs: this.getActiveVerbs(),
      addedVerbs,
      removedVerbs,
    };
  }

  private recomputeEffectiveVerbs(): void {
    const hasDeferredVerbs = [...this.registeredVerbs.values()].some(
      (v) => v.tier === "deferred"
    );
    if (
      this.scopedVerbMasks.size === 0 &&
      this.disabledCapabilities.size === 0 &&
      !hasDeferredVerbs
    ) {
      this.cachedEffectiveVerbs = null;
      return;
    }

    const unmaskedDeferred = new Set<string>();
    const allowLists: Set<string>[] = [];

    for (const rule of this.scopedVerbMasks.values()) {
      if (rule.unmaskDeferred) {
        for (const d of rule.unmaskDeferred) unmaskedDeferred.add(d);
      }
      if (rule.allowOnly && rule.allowOnly.length > 0) {
        allowLists.push(new Set(rule.allowOnly));
      }
    }

    const effective = new Set<string>();

    if (this.registeredVerbs.size === 0 && allowLists.length > 0) {
      // Fallback when verbs haven't registered metadata yet
      const base = allowLists[0];
      for (const token of base) {
        if (allowLists.every((s) => s.has(token))) {
          effective.add(token);
        }
      }
      this.cachedEffectiveVerbs = effective;
      return;
    }

    for (const meta of this.registeredVerbs.values()) {
      if (
        meta.capability &&
        this.disabledCapabilities.has(meta.capability.toLowerCase())
      ) {
        continue;
      }
      if (meta.tier === "pinned") {
        effective.add(meta.verb);
        continue;
      }
      if (meta.tier === "deferred" && !unmaskedDeferred.has(meta.verb)) {
        const aliasUnmasked = meta.aliases.some((a) => unmaskedDeferred.has(a));
        if (!aliasUnmasked) continue;
      }
      if (allowLists.length > 0) {
        const allowedEverywhere = allowLists.every(
          (set) =>
            set.has(meta.verb) || meta.aliases.some((alias) => set.has(alias))
        );
        if (!allowedEverywhere) continue;
      }
      effective.add(meta.verb);
    }

    // Also keep any explicitly allowed external verb tokens specified in `allowLists`
    if (allowLists.length === 1 && this.scopedVerbMasks.has("host:manual")) {
      for (const tok of allowLists[0]) {
        const known = this.registeredVerbs.get(tok);
        if (!known) effective.add(tok);
      }
    }

    this.cachedEffectiveVerbs = effective;
  }

  getVerbConflicts(): DuplexVerbConflict[] {
    return [...this.verbConflictList];
  }

  // --- Two-Phase Extension Mounting (Sync + Async) ---

  private createMountRegistry(
    fallbackName: string | undefined
  ): {
    meta: ExtensionSourceMeta;
    registry: KernelExtensionMountRegistry<
      TPercept,
      TImpulse,
      TAction,
      TOutput,
      TPreempt,
      TContext,
      TOutboundPayload
    >;
  } {
    const meta: ExtensionSourceMeta = {
      name:
        fallbackName?.trim() ||
        `ext_${this.currentGeneration}_${this.extensionMetas.length + 1}`,
      generation: this.currentGeneration,
      active: true,
    };
    this.extensionMetas.push(meta);

    const engine = this;
    const scopedEvents: DuplexEventBus = {
      on: (event, handler) => {
        let set = engine.eventMap.get(event);
        if (!set) {
          set = new Set();
          engine.eventMap.set(event, set);
        }
        const entry = { meta, fn: handler as (payload: any) => void };
        set.add(entry);
        const off = () => set?.delete(entry);
        engine.extensionEventCleanups.push(off);
        return off;
      },
      emit: (event, payload) => engine.events.emit(event, payload),
    };

    const uiFacade = this.createUIFacade(meta.name, () => this.assertExtensionActive(meta));

    const registry: KernelExtensionMountRegistry<
      TPercept,
      TImpulse,
      TAction,
      TOutput,
      TPreempt,
      TContext,
      TOutboundPayload
    > = {
      meta,
      setName: (n: string) => {
        const clean = n.trim();
        if (clean) meta.name = clean;
      },
      on: (event: DuplexHookName, handler: (...args: any[]) => any) => {
        switch (event) {
          case "percept":
            engine.perceptFilters.push({ meta, fn: handler });
            break;
          case "user_input":
            engine.userInputRouters.push({ meta, fn: handler });
            break;
          case "before_action":
            engine.beforeActionValves.push({ meta, fn: handler });
            break;
          case "transform_outbound":
            engine.outboundTransformers.push({ meta, fn: handler });
            break;
          case "before_prompt":
          case "prompt":
            engine.promptMutators.push({ meta, fn: handler });
            break;
          case "session_start":
            engine.sessionStartHandlers.push({ meta, fn: handler });
            break;
          case "tool_result":
            engine.toolResultReducers.push({ meta, fn: handler });
            break;
          case "before_compact":
            engine.compactReducers.push({ meta, fn: handler });
            break;
          case "preempt":
            engine.preemptListeners.push({ meta, fn: handler });
            break;
          case "session_shutdown":
            engine.shutdownHandlers.push({ meta, fn: handler });
            break;
          default:
            throw new Error(`Unknown Duplex hook "${String(event)}" in extension "${meta.name}"`);
        }
      },
      observe: (channelOrObserver, maybeObserver) => {
        if (typeof channelOrObserver === "function") {
          engine.observers.push({
            meta,
            channel: "*",
            fn: channelOrObserver,
          });
          return;
        }
        if (typeof maybeObserver === "function") {
          engine.observers.push({
            meta,
            channel: channelOrObserver,
            fn: maybeObserver,
          });
        }
      },
      events: scopedEvents,
      ui: uiFacade,
      appendEntry: <TData = unknown>(customType: string, data: TData) =>
        engine.ledger.appendEntry(
          customType,
          data,
          meta.name,
          engine.currentEpoch,
          engine.currentGeneration
        ),
      getEntries: <TData = unknown>(customType?: string) =>
        engine.ledger.getEntries<TData>(customType),
      addCommand: (name, spec) => {
        const baseName = name.trim().replace(/^\/+/, "").toLowerCase();
        if (!baseName) return;
        const collisions = engine.commandList.filter((c) => c.baseName === baseName).length;
        const effectiveName = collisions === 0 ? baseName : `${baseName}:${collisions}`;
        engine.commandList.push({
          baseName,
          effectiveName,
          meta,
          description: spec.description,
          handler: spec.handler,
        });
      },
      addShortcut: (shortcut, spec) => {
        const normalized = normalizeShortcutChord(shortcut);
        if (!normalized) return;
        const existing = engine.shortcutSpecs.get(normalized);
        if (existing) {
          engine.shortcutConflictList.push({
            shortcut: normalized,
            winnerExtension: existing.meta.name,
            ignoredExtension: meta.name,
          });
          return;
        }
        engine.shortcutSpecs.set(normalized, { meta, spec });
      },
      addFlag: (name, spec) => engine.registerExtensionFlag(name, spec, meta),
      getFlag: (name) => engine.getFlag(name),
      setVerbMask: (rule) => engine.setScopedVerbMask(meta.name, rule),
    };

    return { meta, registry };
  }

  mountExtension(
    fallbackName: string | undefined,
    invoker: (
      reg: KernelExtensionMountRegistry<
        TPercept,
        TImpulse,
        TAction,
        TOutput,
        TPreempt,
        TContext,
        TOutboundPayload
      >
    ) => void | (() => void) | Promise<void | (() => void)>
  ): ExtensionSourceMeta {
    const { meta, registry } = this.createMountRegistry(fallbackName);
    try {
      const cleanupOrPromise = invoker(registry);
      if (isPromiseLike(cleanupOrPromise)) {
        void cleanupOrPromise.then(
          (cleanup) => {
            if (typeof cleanup === "function" && meta.active) {
              this.shutdownHandlers.push({ meta, fn: () => cleanup() });
            }
          },
          (err) => this.recordExtensionError("mount_async", err, meta.name)
        );
      } else if (typeof cleanupOrPromise === "function") {
        this.shutdownHandlers.push({ meta, fn: () => cleanupOrPromise() });
      }
    } catch (err) {
      this.recordExtensionError("mount", err, meta.name);
    }
    return meta;
  }

  async mountExtensionAsync(
    fallbackName: string | undefined,
    invoker: (
      reg: KernelExtensionMountRegistry<
        TPercept,
        TImpulse,
        TAction,
        TOutput,
        TPreempt,
        TContext,
        TOutboundPayload
      >
    ) => void | (() => void) | Promise<void | (() => void)>
  ): Promise<ExtensionSourceMeta> {
    const { meta, registry } = this.createMountRegistry(fallbackName);
    try {
      const cleanup = await invoker(registry);
      if (typeof cleanup === "function" && meta.active) {
        this.shutdownHandlers.push({ meta, fn: () => cleanup() });
      }
    } catch (err) {
      this.recordExtensionError("mount_async", err, meta.name);
    }
    return meta;
  }

  async emitSessionStart(
    reason: "init" | "reload",
    ctxSource: DuplexContextSource<TContext>
  ): Promise<void> {
    const evt: SessionLifecycleEvent = {
      reason,
      generation: this.currentGeneration,
    };
    for (const { meta, fn } of [...this.sessionStartHandlers]) {
      if (!meta.active) continue;
      try {
        await fn(evt, resolveHookCtx(ctxSource, meta));
      } catch (err) {
        this.recordExtensionError("session_start", err, meta.name);
      }
    }
  }

  /**
   * Runs LIFO `session_shutdown` handlers (both sync & async) before invalidating closures.
   */
  async emitSessionShutdown(
    reason: "reload" | "close",
    ctxSource: DuplexContextSource<TContext>
  ): Promise<void> {
    const evt: SessionLifecycleEvent = {
      reason,
      generation: this.currentGeneration,
    };
    for (let i = this.shutdownHandlers.length - 1; i >= 0; i--) {
      const { meta, fn } = this.shutdownHandlers[i];
      try {
        await fn(evt, resolveHookCtx(ctxSource, meta));
      } catch (err) {
        this.recordExtensionError("session_shutdown", err, meta.name);
      }
    }
  }

  /**
   * Synchronous teardown path (compatible with sync `reloadExtensions` callers while still
   * scheduling any async shutdown flushes cleanly).
   */
  clearExtensionsSync(
    ctxSource: DuplexContextSource<TContext>,
    opts?: { preserveBuiltinVerbs?: ReadonlySet<string>; skipShutdownHandlers?: boolean }
  ): Promise<void> {
    const pendingAsync: Promise<unknown>[] = [];
    if (!opts?.skipShutdownHandlers) {
      const evt: SessionLifecycleEvent = {
        reason: "reload",
        generation: this.currentGeneration,
      };
      for (let i = this.shutdownHandlers.length - 1; i >= 0; i--) {
        const { meta, fn } = this.shutdownHandlers[i];
        try {
          const res = fn(evt, resolveHookCtx(ctxSource, meta));
          if (isPromiseLike(res)) {
            pendingAsync.push(
              Promise.resolve(res).catch((err) =>
                this.recordExtensionError("session_shutdown", err, meta.name)
              )
            );
          }
        } catch (err) {
          this.recordExtensionError("session_shutdown", err, meta.name);
        }
      }
    }

    this.resetExtensionTables(opts?.preserveBuiltinVerbs);
    return pendingAsync.length > 0 ? Promise.all(pendingAsync).then(() => {}) : Promise.resolve();
  }

  private resetExtensionTables(preserveBuiltinVerbs?: ReadonlySet<string>): void {
    // Poison all old extension metas (`assertActive()` stale-closure guard!)
    for (const meta of this.extensionMetas) {
      meta.active = false;
    }
    this.currentGeneration += 1;
    this.generationAbort.abort(`reload_gen_${this.currentGeneration}`);
    this.generationAbort = new AbortController();

    while (this.extensionEventCleanups.length > 0) {
      this.extensionEventCleanups.pop()!();
    }

    this.extensionMetas = [];
    this.extensionStates.clear();
    this.perceptFilters = [];
    this.userInputRouters = [];
    this.beforeActionValves = [];
    this.outboundTransformers = [];
    this.promptMutators = [];
    this.sessionStartHandlers = [];
    this.toolResultReducers = [];
    this.compactReducers = [];
    this.preemptListeners = [];
    this.shutdownHandlers = [];
    this.observers = [];
    this.commandList = [];
    this.shortcutSpecs.clear();
    this.shortcutConflictList = [];
    this.flagSpecs.clear();
    this.flagConflictList = [];
    this.verbConflictList = [];
    this.statusPills.clear();
    this.widgetCards.clear();
    this.sequentialChains.clear();

    // Clear non-manual extension verb masks
    for (const key of [...this.scopedVerbMasks.keys()]) {
      if (key !== "host:manual") {
        this.scopedVerbMasks.delete(key);
      }
    }

    if (preserveBuiltinVerbs && preserveBuiltinVerbs.size > 0) {
      for (const [k, owner] of [...this.verbTokenOwners.entries()]) {
        if (owner.name !== "builtin" && !preserveBuiltinVerbs.has(k)) {
          this.verbTokenOwners.delete(k);
        }
      }
      for (const [k, meta] of [...this.registeredVerbs.entries()]) {
        if (meta.owner.name !== "builtin" && !preserveBuiltinVerbs.has(k)) {
          this.registeredVerbs.delete(k);
        }
      }
    } else {
      this.verbTokenOwners.clear();
      this.registeredVerbs.clear();
    }
    this.recomputeEffectiveVerbs();
  }

  // --- Plane A: Synchronous Hot-Path Valves (`< 0.1 ms`, ZERO Promise) ---

  runPerceptFilters(
    percept: TPercept,
    ctxSource: DuplexContextSource<TContext>
  ): { accepted: boolean; percept: TPercept | null; droppedBy?: string } {
    let current: TPercept = percept;
    for (const { meta, fn } of this.perceptFilters) {
      try {
        const res = fn(current, resolveHookCtx(ctxSource, meta));
        if (isPromiseLike(res)) {
          throw new TypeError(
            `Async Promise returned from synchronous pi.on("percept") in "${meta.name}". Use async Verb execute() or pi.observe() instead.`
          );
        }
        if (isSuppressedPerceptResult(res)) {
          return { accepted: false, percept: null, droppedBy: meta.name };
        }
        if (res !== undefined) {
          current = res as TPercept;
        }
      } catch (err) {
        this.recordExtensionError("percept", err, meta.name);
      }
    }
    return { accepted: true, percept: current };
  }

  /**
   * Synchronous user-input pre-router (`pi.on("user_input")` — `pi` `input` hook parity).
   * Allows extensions to transform raw user prompts/commands or handle them locally before routing.
   */
  runUserInputRouters(
    event: DuplexUserInputEvent,
    ctxSource: DuplexContextSource<TContext>
  ): {
    handled: boolean;
    text: string;
    output?: string;
    handledBy?: string;
  } {
    let currentText = event.text;
    for (const { meta, fn } of this.userInputRouters) {
      try {
        const res = fn({ ...event, text: currentText }, resolveHookCtx(ctxSource, meta));
        if (isPromiseLike(res)) {
          throw new TypeError(
            `Async Promise returned from synchronous pi.on("user_input") in "${meta.name}".`
          );
        }
        if (!res || res.action === "continue") continue;
        if (res.action === "transform") {
          currentText = res.text;
          continue;
        }
        if (res.action === "handled") {
          return {
            handled: true,
            text: currentText,
            output: res.output,
            handledBy: meta.name,
          };
        }
      } catch (err) {
        this.recordExtensionError("user_input", err, meta.name);
      }
    }
    return { handled: false, text: currentText };
  }

  /**
   * FAIL-CLOSED `before_action` gate (`pi` `emitToolCall` parity):
   * Any thrown exception or accidental Promise return immediately blocks the action!
   */
  runBeforeActionValves(
    impulse: TImpulse,
    extractCommand: (imp: TImpulse) => TAction | undefined,
    cloneWithCommand: (
      imp: TImpulse,
      nextCmd: TAction,
      origCmd: TAction | undefined,
      reason?: string,
      nextParams?: unknown
    ) => TImpulse,
    ctxSource: DuplexContextSource<TContext>
  ): {
    allowed: boolean;
    impulse: TImpulse;
    rewritten: boolean;
    skipExecute: boolean;
    blockReason?: string;
    preemptRequested?: boolean;
  } {
    if (this.beforeActionValves.length === 0) {
      return {
        allowed: true,
        impulse,
        rewritten: false,
        skipExecute: false,
      };
    }

    const t0 = nowMicros();
    let currentImpulse = impulse;
    const initialCmd = extractCommand(impulse);
    let rewritten = false;
    let skipExecute = false;

    try {
      for (const { meta, fn } of this.beforeActionValves) {
        let decision: BeforeActionDecision<TAction>;
        try {
          decision = fn(currentImpulse, resolveHookCtx(ctxSource, meta));
          if (isPromiseLike(decision)) {
            throw new TypeError(
              `Async Promise returned from synchronous pi.on("before_action") in "${meta.name}".`
            );
          }
        } catch (err) {
          // FAIL-CLOSED: security/policy valve fault MUST block execution!
          this.recordExtensionError("before_action", err, meta.name);
          const msg = err instanceof Error ? err.message : String(err);
          return {
            allowed: false,
            impulse: currentImpulse,
            rewritten,
            skipExecute: true,
            blockReason: `Policy valve "${meta.name}" faulted: ${msg}`,
            preemptRequested: false,
          };
        }

        if (!decision || decision.action === "allow") continue;

        if (decision.action === "block") {
          return {
            allowed: false,
            impulse: currentImpulse,
            rewritten,
            skipExecute: true,
            blockReason: decision.reason,
            preemptRequested: Boolean(decision.preempt),
          };
        }

        if (decision.action === "rewrite") {
          const prevCmd = extractCommand(currentImpulse);
          const changedKind = didActionDiscriminantChange(prevCmd, decision.command);
          if (decision.skipExecute !== undefined) {
            skipExecute = skipExecute || decision.skipExecute;
          } else if (changedKind) {
            skipExecute = true;
          }
          currentImpulse = cloneWithCommand(
            currentImpulse,
            decision.command,
            initialCmd,
            decision.reason,
            decision.params
          );
          rewritten = true;
        }
      }

      return {
        allowed: true,
        impulse: currentImpulse,
        rewritten,
        skipExecute,
      };
    } finally {
      const elapsedUs = Math.max(0, nowMicros() - t0);
      this.valveCalls += 1;
      this.totalValveUs += elapsedUs;
      if (elapsedUs > this.maxValveUs) this.maxValveUs = elapsedUs;
    }
  }

  runOutboundTransformers(
    payload: TOutboundPayload,
    ctxSource: DuplexContextSource<TContext>
  ): TOutboundPayload | null {
    let current = payload;
    for (const { meta, fn } of this.outboundTransformers) {
      try {
        const res = fn(current, resolveHookCtx(ctxSource, meta));
        if (isPromiseLike(res)) {
          throw new TypeError(
            `Async Promise returned from synchronous pi.on("transform_outbound") in "${meta.name}".`
          );
        }
        if (res === null) return null;
        if (res !== undefined) current = res;
      } catch (err) {
        if (err instanceof TypeError && err.message.includes("transform_outbound")) {
          this.recordExtensionError("transform_outbound", err, meta.name);
          return null;
        }
        this.recordExtensionError("transform_outbound", err, meta.name);
      }
    }
    return current;
  }

  runPromptMutators(
    basePrompt: string,
    ctxSource: DuplexContextSource<TContext>
  ): string {
    let current = basePrompt;
    for (const { meta, fn } of this.promptMutators) {
      try {
        const next = fn(current, resolveHookCtx(ctxSource, meta));
        if (isPromiseLike(next)) {
          throw new TypeError(
            `Async Promise returned from synchronous pi.on("prompt") in "${meta.name}".`
          );
        }
        if (typeof next === "string") current = next;
      } catch (err) {
        this.recordExtensionError("prompt", err, meta.name);
      }
    }
    return current;
  }

  // --- Plane B: Semantic Lifecycle Reducers ---

  /**
   * Field-by-field `tool_result` reducer chain (`pi` `emitToolResult` parity).
   * Extensions can independently enrich `details`, adjust `status`, or redact/suppress `output`
   * across ALL verbs (`inspect`, `confirm`, `vfs`, `task`, `history`, and custom verbs).
   */
  runToolResultReducers(
    initial: ToolResultEvent<TOutput>,
    ctxSource: DuplexContextSource<TContext>
  ): ToolResultEvent<TOutput> {
    let current: ToolResultEvent<TOutput> = {
      ...initial,
      details: initial.details ? { ...initial.details } : undefined,
    };

    for (const { meta, fn } of this.toolResultReducers) {
      try {
        const patch = fn(current, resolveHookCtx(ctxSource, meta));
        if (isPromiseLike(patch)) {
          throw new TypeError(
            `Async Promise returned from pi.on("tool_result") in "${meta.name}".`
          );
        }
        if (patch === null) {
          current = { ...current, suppressed: true };
          continue;
        }
        if (patch && typeof patch === "object") {
          if ("output" in patch && patch.output !== undefined) {
            current.output = patch.output;
          }
          if (patch.status !== undefined) {
            current.status = patch.status;
          }
          if (patch.isError !== undefined) {
            current.isError = patch.isError;
          }
          if (patch.suppress !== undefined) {
            current.suppressed = patch.suppress;
          }
          if (patch.suppressFeedback !== undefined) {
            current.suppressed = patch.suppressFeedback;
          }
          if (patch.details) {
            current.details = { ...(current.details ?? {}), ...patch.details };
          }
        }
      } catch (err) {
        this.recordExtensionError("tool_result", err, meta.name);
      }
    }
    return current;
  }

  runCompactReducers(
    event: CompactHookEvent,
    ctxSource: DuplexContextSource<TContext>
  ): string[] {
    const notes: string[] = [];
    for (const { meta, fn } of this.compactReducers) {
      try {
        const res = fn(event, resolveHookCtx(ctxSource, meta));
        if (typeof res === "string" && res.trim()) {
          notes.push(`[${meta.name}] ${res.trim()}`);
        }
      } catch (err) {
        this.recordExtensionError("before_compact", err, meta.name);
      }
    }
    return notes;
  }

  advanceEpoch(
    reason: string,
    buildPreemptEvent: (
      epoch: number,
      previousEpoch: number,
      discardedFollowUps: TPercept[]
    ) => TPreempt,
    ctxSource: DuplexContextSource<TContext>,
    opts?: { preserveFollowUps?: boolean }
  ): TPreempt {
    const previousEpoch = this.currentEpoch;
    this.currentEpoch += 1;
    this.streamingActive = false;
    this.awaitingTurnCompletion = false;

    const discarded = opts?.preserveFollowUps
      ? []
      : this.followUpItems.splice(0, this.followUpItems.length);
    this.epochAbort.abort(reason);
    this.epochAbort = new AbortController();

    const evt = buildPreemptEvent(this.currentEpoch, previousEpoch, discarded);
    for (const { meta, fn } of this.preemptListeners) {
      try {
        fn(evt, resolveHookCtx(ctxSource, meta));
      } catch (err) {
        this.recordExtensionError("preempt", err, meta.name);
      }
    }
    return evt;
  }

  scheduleVerbEffect(
    verbName: string,
    mode: VerbExecutionMode | undefined,
    task: () => Promise<void>
  ): void {
    if (mode === "sequential") {
      const prev = this.sequentialChains.get(verbName) ?? Promise.resolve();
      const next = prev.then(task, task);
      this.sequentialChains.set(verbName, next);
      return;
    }
    void Promise.resolve().then(task);
  }

  /**
   * Shared bounded async effect executor used by both `DuplexHarness` and `DuplexAgent`
   * (eliminating duplicated `(epoch, generation)` AbortSignal linking, progress streaming,
   * `tool_result` reducer dispatch, and quiescent follow-up draining).
   */
  executeBoundedEffect<TExecCtx, TRawOut>(opts: {
    verb: string;
    callId: string;
    boundEpoch: number;
    params?: unknown;
    executionMode?: VerbExecutionMode;
    defaultProgressFeedback?: boolean;
    extraIsStale?: () => boolean;
    buildExecContext: (helpers: {
      signal: AbortSignal;
      isStale: () => boolean;
      emitProgress: (
        progress: TOutput,
        progressOpts?: { injectFeedback?: boolean }
      ) => { accepted: boolean; fenced: boolean };
    }) => TExecCtx;
    execute: (ctx: TExecCtx) => TRawOut | Promise<TRawOut>;
    mapOutput: (raw: TRawOut) => { output?: TOutput; injectFeedback: boolean };
    onDeliverResult: (
      reduced: ToolResultEvent<TOutput>,
      isPartial: boolean,
      injectFeedback: boolean
    ) => boolean;
    onCompleted?: () => void;
    onSettled: () => void;
    ctxSource: DuplexContextSource<TContext>;
  }): void {
    const startMs = Date.now();
    const { signal, cleanup } = createLinkedExecutionSignal([
      this.epochSignal,
      this.generationSignal,
    ]);
    const genAtSchedule = this.currentGeneration;
    let settled = false;
    this.beginEffect();

    const isStale = () =>
      signal.aborted ||
      this.currentEpoch !== opts.boundEpoch ||
      this.currentGeneration !== genAtSchedule ||
      Boolean(opts.extraIsStale?.());

    const emitProgress = (
      progress: TOutput,
      progressOpts?: { injectFeedback?: boolean }
    ): { accepted: boolean; fenced: boolean } => {
      if (settled || isStale()) {
        return { accepted: false, fenced: true };
      }
      const reduced = this.runToolResultReducers(
        {
          verb: opts.verb,
          callId: opts.callId,
          epoch: opts.boundEpoch,
          params: opts.params,
          status: "ok",
          output: progress,
          partial: true,
          fenced: false,
          isError: false,
          durationMs: Math.max(0, Date.now() - startMs),
        },
        opts.ctxSource
      );
      const defaultInject = opts.defaultProgressFeedback ?? true;
      const inject = !reduced.suppressed && (progressOpts?.injectFeedback ?? defaultInject);
      const accepted = reduced.suppressed
        ? false
        : opts.onDeliverResult(reduced, true, inject);
      this.emitObservation("tool_result", reduced, opts.ctxSource);
      return { accepted, fenced: false };
    };

    const execCtx = opts.buildExecContext({ signal, isStale, emitProgress });

    const runTask = async () => {
      if (isStale()) {
        settled = true;
        cleanup();
        this.endEffect();
        opts.onSettled();
        this.emitObservation(
          "tool_result",
          {
            verb: opts.verb,
            callId: opts.callId,
            epoch: opts.boundEpoch,
            params: opts.params,
            status: "fenced",
            partial: false,
            fenced: true,
            isError: false,
            durationMs: 0,
          },
          opts.ctxSource
        );
        return;
      }

      try {
        const rawOut = await opts.execute(execCtx);
        settled = true;
        const fenced = isStale();
        const mapped = opts.mapOutput(rawOut);
        let finalEvt: ToolResultEvent<TOutput> = {
          verb: opts.verb,
          callId: opts.callId,
          epoch: opts.boundEpoch,
          params: opts.params,
          status: fenced ? "fenced" : "ok",
          output: fenced ? undefined : mapped.output,
          partial: false,
          fenced,
          isError: false,
          durationMs: Math.max(0, Date.now() - startMs),
        };
        if (!fenced) {
          finalEvt = this.runToolResultReducers(finalEvt, opts.ctxSource);
          if (!finalEvt.suppressed) {
            opts.onDeliverResult(finalEvt, false, mapped.injectFeedback);
          }
        }
        this.emitObservation("tool_result", finalEvt, opts.ctxSource);
        if (!fenced) {
          opts.onCompleted?.();
        }
      } catch (err) {
        settled = true;
        const fenced = isStale();
        const errMsg = err instanceof Error ? err.message : String(err);
        let errEvt: ToolResultEvent<TOutput> = {
          verb: opts.verb,
          callId: opts.callId,
          epoch: opts.boundEpoch,
          params: opts.params,
          status: fenced ? "fenced" : "error",
          partial: false,
          fenced,
          isError: true,
          error: errMsg,
          durationMs: Math.max(0, Date.now() - startMs),
        };
        if (!fenced) {
          errEvt = this.runToolResultReducers(errEvt, opts.ctxSource);
          if (!errEvt.suppressed) {
            opts.onDeliverResult(errEvt, false, true);
          }
        }
        this.emitObservation("tool_result", errEvt, opts.ctxSource);
      } finally {
        settled = true;
        cleanup();
        this.endEffect();
        opts.onSettled();
      }
    };

    this.scheduleVerbEffect(opts.verb, opts.executionMode, runTask);
  }

  // --- Interactive Slash Commands & Shortcuts ---

  getShortcuts(): DuplexShortcutInfo[] {
    const out: DuplexShortcutInfo[] = [];
    for (const [shortcut, { meta, spec }] of this.shortcutSpecs.entries()) {
      out.push({
        shortcut,
        description: spec.description,
        extension: meta.name,
      });
    }
    return out;
  }

  getShortcutConflicts(): DuplexShortcutConflict[] {
    return [...this.shortcutConflictList];
  }

  async triggerShortcut(
    rawShortcut: string,
    ctxSource: DuplexContextSource<TContext>
  ): Promise<DuplexShortcutResult> {
    const normalized = normalizeShortcutChord(rawShortcut);
    if (!normalized) return { handled: false, shortcut: "" };
    const matched = this.shortcutSpecs.get(normalized);
    if (!matched) {
      return { handled: false, shortcut: normalized };
    }
    try {
      const out = await matched.spec.handler(resolveHookCtx(ctxSource, matched.meta));
      return {
        handled: true,
        shortcut: normalized,
        extension: matched.meta.name,
        output: typeof out === "string" ? out : undefined,
      };
    } catch (err) {
      this.recordExtensionError(`shortcut:${normalized}`, err, matched.meta.name);
      const msg = err instanceof Error ? err.message : String(err);
      return {
        handled: true,
        shortcut: normalized,
        extension: matched.meta.name,
        output: `Shortcut ${normalized} failed: ${msg}`,
      };
    }
  }

  getCommands(): DuplexCommandInfo[] {
    return this.commandList.map((c) => ({
      name: c.effectiveName,
      description: c.description,
      extension: c.meta.name,
    }));
  }

  async executeCommand(
    rawInput: string,
    ctxSource: DuplexContextSource<TContext>
  ): Promise<DuplexCommandResult> {
    const trimmed = rawInput.trim();
    if (!trimmed.startsWith("/")) {
      return { handled: false, name: "" };
    }
    const body = trimmed.slice(1).trim();
    if (!body) return { handled: false, name: "" };
    const spaceIdx = body.search(/\s/);
    const cmdName = (spaceIdx === -1 ? body : body.slice(0, spaceIdx)).toLowerCase();
    const args = spaceIdx === -1 ? "" : body.slice(spaceIdx + 1).trim();

    // Match exact `effectiveName`, or last-registered `baseName` when unsuffixed
    let matched = this.commandList.find((c) => c.effectiveName === cmdName);
    if (!matched) {
      for (let i = this.commandList.length - 1; i >= 0; i--) {
        if (this.commandList[i].baseName === cmdName) {
          matched = this.commandList[i];
          break;
        }
      }
    }
    if (!matched) {
      return { handled: false, name: cmdName };
    }

    try {
      const out = await matched.handler(args, resolveHookCtx(ctxSource, matched.meta));
      return {
        handled: true,
        name: matched.effectiveName,
        output: typeof out === "string" ? out : undefined,
      };
    } catch (err) {
      this.recordExtensionError(`command:${matched.effectiveName}`, err, matched.meta.name);
      const msg = err instanceof Error ? err.message : String(err);
      return {
        handled: true,
        name: matched.effectiveName,
        output: `Command /${matched.effectiveName} failed: ${msg}`,
      };
    }
  }

  // --- Plane C: Detached Post-Commit Observation (`pi.observe`) & Gapless `watch()` ---

  emitObservation<K extends DuplexObserveChannel>(
    channel: K,
    payload: DuplexObserveMap<TPercept, TAction, TPreview, TOutput, any>[K],
    ctxSource: DuplexContextSource<TContext>
  ): void {
    const wildcardEvt = {
      channel,
      payload,
    } as DuplexWildcardEvent<TPercept, TAction, TPreview, TOutput, any>;

    // 1. Synchronous delivery to live `watch()` subscribers (or buffer during handshake!)
    if (this.watchers.size > 0) {
      for (const w of this.watchers) {
        if (w.buffering) {
          w.buffer.push(wildcardEvt);
        } else {
          try {
            w.listener?.(wildcardEvt);
          } catch {
            // Watcher errors never affect kernel
          }
        }
      }
    }

    // 2. Zero-backpressure microtask delivery to extension `pi.observe(...)` handlers
    if (this.observers.length === 0) return;
    const genAtEmit = this.currentGeneration;
    for (const obs of this.observers) {
      if (obs.channel !== "*" && obs.channel !== channel) continue;
      queueMicrotask(() => {
        if (!obs.meta.active || obs.meta.generation !== genAtEmit) return;
        try {
          const arg = obs.channel === "*" ? wildcardEvt : payload;
          const res = obs.fn(arg, resolveHookCtx(ctxSource, obs.meta));
          if (isPromiseLike(res)) {
            Promise.resolve(res).catch((err) =>
              this.recordObserverError(channel, err, obs.meta.name)
            );
          }
        } catch (err) {
          this.recordObserverError(channel, err, obs.meta.name);
        }
      });
    }
  }

  watch<TSnapshotExtra = Record<string, unknown>>(
    hasPendingParserLine = false,
    extra?: TSnapshotExtra
  ): DuplexWatchHandle<
    DuplexWildcardEvent<TPercept, TAction, TPreview, TOutput, any>,
    TSnapshotExtra
  > {
    const snapshot: DuplexWatchSnapshot<TSnapshotExtra> = {
      epoch: this.currentEpoch,
      generation: this.currentGeneration,
      quiescent: this.isQuiescent(hasPendingParserLine),
      inFlightEffects: this.activeEffectCount,
      followUpQueued: this.followUpItems.length,
      activeVerbs: this.getActiveVerbs(),
      statuses: Object.fromEntries(this.statusPills.entries()),
      widgets: Object.fromEntries(this.widgetCards.entries()),
      shortcuts: [...this.shortcutSpecs.keys()],
      model: this.getModelState(),
      extra,
    };

    const watcher: ActiveWatcher = {
      buffering: true,
      buffer: [],
      listener: null,
    };
    this.watchers.add(watcher);

    return {
      snapshot,
      start: (listener) => {
        watcher.listener = listener;
        while (watcher.buffer.length > 0) {
          const buffered = watcher.buffer.shift()!;
          try {
            listener(buffered);
          } catch {
            // Ignore watcher callback errors
          }
        }
        watcher.buffering = false;
      },
      unsubscribe: () => {
        watcher.buffering = false;
        watcher.buffer.length = 0;
        watcher.listener = null;
        this.watchers.delete(watcher);
      },
    };
  }

  private recordObserverError(
    channel: string,
    err: unknown,
    extensionName: string
  ): void {
    this.observerErrors += 1;
    this.errorsByExtension.set(
      extensionName,
      (this.errorsByExtension.get(extensionName) ?? 0) + 1
    );
    this.opts.onObserverError?.(channel, err, extensionName);
  }

  recordExtensionError(
    hook: string,
    err: unknown,
    extensionName: string
  ): void {
    this.extensionErrors += 1;
    this.errorsByExtension.set(
      extensionName,
      (this.errorsByExtension.get(extensionName) ?? 0) + 1
    );
    this.opts.onExtensionError?.(hook, err, extensionName);
  }

  stats(): DuplexKernelStats {
    return {
      epoch: this.currentEpoch,
      generation: this.currentGeneration,
      extensions: this.extensionMetas.map((m) => m.name),
      commands: this.commandList.map((c) => `/${c.effectiveName}`),
      shortcuts: [...this.shortcutSpecs.keys()],
      shortcutConflicts: [...this.shortcutConflictList],
      flags: Object.fromEntries(
        [...this.flagSpecs.keys()].map((k) => [k, this.getFlag(k)])
      ),
      flagConflicts: [...this.flagConflictList],
      activeVerbs: this.getActiveVerbs(),
      valveCalls: this.valveCalls,
      meanValveUs:
        this.valveCalls > 0
          ? Math.round((this.totalValveUs / this.valveCalls) * 100) / 100
          : 0,
      maxValveUs: Math.round(this.maxValveUs * 100) / 100,
      tapErrors: this.observerErrors,
      observerErrors: this.observerErrors,
      extensionErrors: this.extensionErrors,
      errorsByExtension: Object.fromEntries(this.errorsByExtension.entries()),
      entryCount: this.ledger.entryCount,
      statuses: Object.fromEntries(this.statusPills.entries()),
      widgets: Object.fromEntries(this.widgetCards.entries()),
      model: this.getModelState(),
    };
  }
}
