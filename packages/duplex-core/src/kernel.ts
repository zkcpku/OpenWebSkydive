import type {
  CoreValveDecision,
  DuplexCommandInfo,
  DuplexCommandResult,
  DuplexCommandSpec,
  DuplexDeliverResult,
  DuplexDeliveryMode,
  DuplexEventBus,
  DuplexFlagConflict,
  DuplexFlagInfo,
  DuplexFlagSpec,
  DuplexFlagValue,
  DuplexJournalEntry,
  DuplexLifecycleSocketName,
  DuplexQueueMode,
  DuplexUIBindings,
  DuplexUIFacade,
  DuplexVerbConflict,
  VerbExecutionMode,
} from "./types.js";

function nowMicros(): number {
  return typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now() * 1000
    : Date.now() * 1000;
}

export interface DuplexKernelEngineOptions {
  ui?: DuplexUIBindings;
  /** Optional CLI / runtime extension flags (`pi` `--flag` / `registerFlag` counterpart). */
  flags?: Record<string, DuplexFlagValue>;
  /** Optional JSONL-serialized custom journal entries loaded before extensions mount (`pi --continue` counterpart). */
  initialEntriesJsonl?: string;
  /** Queue drain policy for `followUp` items (`"one-at-a-time"` default). */
  followUpMode?: DuplexQueueMode;
  onTapError?: (channel: string, error: unknown, extensionName: string) => void;
  onExtensionError?: (hook: string, error: unknown, extensionName: string) => void;
}

export interface DuplexKernelStats {
  epoch: number;
  generation: number;
  extensions: string[];
  commands: string[];
  flags: Record<string, DuplexFlagValue | undefined>;
  flagConflicts: DuplexFlagConflict[];
  activeVerbs: string[] | null;
  valveCalls: number;
  meanValveUs: number;
  maxValveUs: number;
  tapErrors: number;
  extensionErrors: number;
  errorsByExtension: Record<string, number>;
  entryCount: number;
  statuses: Record<string, string>;
}

export interface ExtensionSourceMeta {
  name: string;
}

export type DuplexContextSource<TContext> = TContext | ((extensionName: string) => TContext);

function resolveHookCtx<TContext>(
  ctxOrFactory: DuplexContextSource<TContext>,
  extensionName: string
): TContext {
  return typeof ctxOrFactory === "function"
    ? (ctxOrFactory as (extensionName: string) => TContext)(extensionName)
    : ctxOrFactory;
}

export function didActionDiscriminantChange(prevAction: unknown, nextAction: unknown): boolean {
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

export interface KernelMountRegistry<
  TPercept,
  TImpulse,
  TCommand,
  TPreempt,
  TContext
> {
  meta: ExtensionSourceMeta;
  setName: (name: string) => void;
  on: (event: DuplexLifecycleSocketName, handler: (...args: any[]) => any) => void;
  events: DuplexEventBus;
  ui: DuplexUIFacade;
  appendEntry: <TData = unknown>(customType: string, data: TData) => DuplexJournalEntry<TData>;
  getEntries: <TData = unknown>(customType?: string) => DuplexJournalEntry<TData>[];
  addFilter: (fn: (percept: TPercept, ctx: TContext) => TPercept | null | undefined) => void;
  addValve: (fn: (impulse: TImpulse, ctx: TContext) => CoreValveDecision<TCommand>) => void;
  addVerbResultMutator: (fn: (event: any, ctx: TContext) => any) => void;
  addTap: (channel: string, fn: (payload: any, ctx: TContext) => void | Promise<void>) => void;
  addCommand: (name: string, spec: DuplexCommandSpec<TContext>) => void;
  addFlag: (name: string, spec: DuplexFlagSpec) => void;
  getFlag: (name: string) => DuplexFlagValue | undefined;
  addPromptMutator: (fn: (prompt: string, ctx: TContext) => string) => void;
  addModelPayloadMutator: (fn: (payload: any, ctx: TContext) => any) => void;
  addCompactMutator: (fn: (info: any, ctx: TContext) => string | void | undefined) => void;
  addPreemptListener: (fn: (evt: TPreempt, ctx: TContext) => void) => void;
  addDisposeCleanup: (fn: () => void) => void;
}

/**
 * Shared Full-Duplex Extension, Verb-Registry, Quiescence & Fencing Microkernel (`DuplexKernelEngine`).
 *
 * Powers both the domain-agnostic `DuplexBus<TPercept, TAction>` in `@openskydive/duplex-core`
 * and the browser-specialized `DuplexAgent` in `@openskydive/protocol` — eliminating duplicated
 * verb conflict precedence, sequential execution queues, and follow-up quiescence scheduling.
 */
export class DuplexKernelEngine<
  TPercept,
  TImpulse,
  TCommand,
  TTapMap extends Record<string, any>,
  TPreempt,
  TContext
> {
  private currentEpoch = 1;
  private currentGeneration = 1;
  readonly state = new Map<string, unknown>();
  readonly events: DuplexEventBus;

  private readonly eventMap = new Map<
    string,
    Set<{ meta?: ExtensionSourceMeta; fn: (payload: any) => void }>
  >();
  private extensionEventCleanups: Array<() => void> = [];
  private extensionMetas: ExtensionSourceMeta[] = [];
  private activeVerbSet: Set<string> | null = null;
  private filters: Array<{
    meta: ExtensionSourceMeta;
    fn: (percept: TPercept, ctx: TContext) => TPercept | null | undefined;
  }> = [];
  private valves: Array<{
    meta: ExtensionSourceMeta;
    fn: (impulse: TImpulse, ctx: TContext) => CoreValveDecision<TCommand>;
  }> = [];
  private verbResultMutators: Array<{
    meta: ExtensionSourceMeta;
    fn: (event: any, ctx: TContext) => any;
  }> = [];
  private taps: Array<{
    meta: ExtensionSourceMeta;
    channel: string;
    fn: (payload: any, ctx: TContext) => void | Promise<void>;
  }> = [];
  private commandList: Array<{
    baseName: string;
    meta: ExtensionSourceMeta;
    description?: string;
    handler: (args: string, ctx: TContext) => string | void | Promise<string | void>;
  }> = [];
  private flagSpecs = new Map<
    string,
    { meta: ExtensionSourceMeta; spec: DuplexFlagSpec }
  >();
  private flagValues = new Map<string, DuplexFlagValue>();
  private flagConflictList: Array<{
    flag: string;
    winner: ExtensionSourceMeta;
    ignored: ExtensionSourceMeta;
  }> = [];
  private promptMutators: Array<{
    meta: ExtensionSourceMeta;
    fn: (prompt: string, ctx: TContext) => string;
  }> = [];
  private modelPayloadMutators: Array<{
    meta: ExtensionSourceMeta;
    fn: (payload: any, ctx: TContext) => any;
  }> = [];
  private compactMutators: Array<{
    meta: ExtensionSourceMeta;
    fn: (info: any, ctx: TContext) => string | void | undefined;
  }> = [];
  private preemptListeners: Array<{
    meta: ExtensionSourceMeta;
    fn: (evt: TPreempt, ctx: TContext) => void;
  }> = [];
  private disposeCleanups: Array<{
    meta: ExtensionSourceMeta;
    fn: () => void;
  }> = [];

  // Shared Verb Conflict & Sequential Execution Registry (single source of truth for DuplexBus + DuplexAgent)
  private verbOwners = new Map<string, ExtensionSourceMeta>();
  private verbConflictList: Array<{
    verb: string;
    winner: ExtensionSourceMeta;
    ignored: ExtensionSourceMeta;
  }> = [];
  private verbSequentialTails = new Map<string, Promise<void>>();

  // Shared Stream Phase, In-Flight Effect Counter & Quiescent Follow-Up Scheduler
  public streamActive = false;
  public awaitingTurn = false;
  private activeEffects = 0;
  private drainingFollowUps = false;
  private followUpItems: Array<{ percept: TPercept; generation: number }> = [];
  public followUpMode: DuplexQueueMode;

  private journalEntries: DuplexJournalEntry<any>[] = [];
  private entrySeq = 0;
  private statusMap = new Map<string, string>();
  private uiBindings: DuplexUIBindings;
  private readonly errorsByExt = new Map<string, number>();

  private valveCalls = 0;
  private totalValveUs = 0;
  private maxValveUs = 0;
  private tapErrors = 0;
  private extensionErrors = 0;
  private scopeAbortController = new AbortController();
  private readonly opts: DuplexKernelEngineOptions;

  constructor(opts: DuplexKernelEngineOptions = {}) {
    this.opts = opts;
    this.uiBindings = opts.ui ?? {};
    this.followUpMode = opts.followUpMode ?? "one-at-a-time";
    if (opts.flags) {
      this.setFlags(opts.flags);
    }
    this.events = {
      on: (event, handler) => this.subscribeEvent(event, handler),
      emit: (event, payload) => {
        const set = this.eventMap.get(event);
        if (!set) return;
        for (const entry of [...set]) {
          try {
            entry.fn(payload);
          } catch (err) {
            this.recordExtensionError(entry.meta?.name ?? "event_bus", `events:${event}`, err);
          }
        }
      },
    };
    if (opts.initialEntriesJsonl?.trim()) {
      this.importEntriesJsonl(opts.initialEntriesJsonl);
    }
  }

  private subscribeEvent(
    event: string,
    handler: (payload: any) => void,
    meta?: ExtensionSourceMeta
  ): () => void {
    let set = this.eventMap.get(event);
    if (!set) {
      set = new Set();
      this.eventMap.set(event, set);
    }
    const item = { meta, fn: handler };
    set.add(item);
    return () => {
      set?.delete(item);
    };
  }

  private recordExtensionError(extName: string, hook: string, err: unknown): void {
    this.extensionErrors += 1;
    this.errorsByExt.set(extName, (this.errorsByExt.get(extName) ?? 0) + 1);
    this.opts.onExtensionError?.(hook, err, extName);
  }

  // ── Shared Verb Ownership, Conflict Precedence & Sequential Execution ────

  claimVerb(
    verb: string,
    aliases: readonly string[] | undefined,
    owner: ExtensionSourceMeta,
    isRuntimeUpdate: boolean
  ): { accepted: boolean; key: string; acceptedAliases: string[] } {
    const key = verb.trim().toLowerCase();
    if (!key || /\s/.test(key)) {
      throw new Error(`Invalid Duplex DSL verb "${verb}": verb must be a single token.`);
    }
    const existingOwner = this.verbOwners.get(key);
    if (!isRuntimeUpdate && existingOwner && existingOwner !== owner) {
      this.verbConflictList.push({ verb: key, winner: existingOwner, ignored: owner });
      return { accepted: false, key, acceptedAliases: [] };
    }
    const acceptedAliases: string[] = [];
    if (aliases) {
      for (const rawAlias of aliases) {
        const cleanAlias = rawAlias.trim().toLowerCase();
        if (!cleanAlias || /\s/.test(cleanAlias) || cleanAlias === key) continue;
        const aliasOwner = this.verbOwners.get(cleanAlias);
        if (!isRuntimeUpdate && aliasOwner && aliasOwner !== owner) {
          this.verbConflictList.push({ verb: cleanAlias, winner: aliasOwner, ignored: owner });
          continue;
        }
        this.verbOwners.set(cleanAlias, owner);
        acceptedAliases.push(rawAlias.trim());
      }
    }
    this.verbOwners.set(key, owner);
    return { accepted: true, key, acceptedAliases };
  }

  getVerbOwnerName(verb: string): string {
    return this.verbOwners.get(verb.trim().toLowerCase())?.name ?? "runtime";
  }

  getVerbConflicts(): DuplexVerbConflict[] {
    return this.verbConflictList.map((c) => ({
      verb: c.verb,
      winner: c.winner.name,
      ignored: c.ignored.name,
    }));
  }

  get inFlightCount(): number {
    return this.activeEffects;
  }

  beginEffect(): void {
    this.activeEffects += 1;
  }

  endEffect(): void {
    this.activeEffects = Math.max(0, this.activeEffects - 1);
  }

  scheduleVerbEffect(
    verb: string,
    mode: VerbExecutionMode | undefined,
    runTask: () => Promise<void>
  ): void {
    this.beginEffect();
    if (mode === "sequential") {
      const verbKey = verb.trim().toLowerCase();
      const prev = this.verbSequentialTails.get(verbKey) ?? Promise.resolve();
      const next = prev.then(runTask, runTask);
      this.verbSequentialTails.set(verbKey, next);
    } else {
      queueMicrotask(runTask);
    }
  }

  // ── Shared Quiescence & Intent Delivery Scheduler (`coSpeak` / `steer` / `followUp`) ──

  isQuiescent(hasPendingParserLine: boolean): boolean {
    return (
      !this.streamActive &&
      !this.awaitingTurn &&
      !hasPendingParserLine &&
      this.activeEffects === 0
    );
  }

  get followUpQueueLength(): number {
    return this.followUpItems.length;
  }

  clearFollowUps(): TPercept[] {
    const items = this.followUpItems.map((q) => q.percept);
    this.followUpItems = [];
    return items;
  }

  drainFollowUps(
    isIdleFn: () => boolean,
    ingestFn: (percept: TPercept, mode: DuplexDeliveryMode) => { accepted: boolean; percept: TPercept | null },
    onDrained?: (percept: TPercept, epoch: number) => void
  ): void {
    if (this.drainingFollowUps || !isIdleFn() || this.followUpItems.length === 0) {
      return;
    }
    this.drainingFollowUps = true;
    try {
      while (isIdleFn() && this.followUpItems.length > 0) {
        const next = this.followUpItems.shift()!;
        const res = ingestFn(next.percept, "follow-up");
        if (res.accepted && res.percept !== null) {
          onDrained?.(res.percept, this.currentEpoch);
        }
        if (this.followUpMode === "one-at-a-time") {
          break;
        }
      }
    } finally {
      this.drainingFollowUps = false;
    }
  }

  deliverIntent(
    percept: TPercept,
    opts: {
      mode?: DuplexDeliveryMode;
      reason?: string;
      preserveFollowUps?: boolean;
      isIdleFn: () => boolean;
      preemptFn: (reason: string, preserveFollowUps?: boolean) => { discardedFollowUps?: TPercept[] };
      ingestFn: (
        percept: TPercept,
        mode: DuplexDeliveryMode
      ) => { accepted: boolean; percept: TPercept | null; droppedBy?: string };
      onCoSpeak?: (percept: TPercept, epoch: number) => void;
      onSteer?: (percept: TPercept, epoch: number) => void;
      onFollowUp?: (percept: TPercept, epoch: number) => void;
    }
  ): DuplexDeliverResult<TPercept> {
    const mode = opts.mode ?? "co-speech";
    if (mode === "interrupt") {
      const preemptEvt = opts.preemptFn(opts.reason ?? "steer", opts.preserveFollowUps);
      const res = opts.ingestFn(percept, "interrupt");
      if (res.accepted && res.percept !== null) {
        opts.onSteer?.(res.percept, this.currentEpoch);
        if (opts.preserveFollowUps) {
          this.awaitingTurn = true;
        }
      } else if (opts.preserveFollowUps) {
        this.followUpItems = [];
      }
      return {
        mode,
        accepted: res.accepted,
        queued: false,
        percept: res.percept,
        epoch: this.currentEpoch,
        droppedBy: res.droppedBy,
        discardedFollowUps: preemptEvt.discardedFollowUps,
      };
    }
    if (mode === "follow-up") {
      if (opts.isIdleFn() && this.followUpItems.length === 0) {
        const res = opts.ingestFn(percept, "follow-up");
        if (res.accepted && res.percept !== null) {
          opts.onFollowUp?.(res.percept, this.currentEpoch);
        }
        return {
          mode,
          accepted: res.accepted,
          queued: false,
          percept: res.percept,
          epoch: this.currentEpoch,
          droppedBy: res.droppedBy,
        };
      }
      this.followUpItems.push({ percept, generation: this.currentGeneration });
      return {
        mode,
        accepted: true,
        queued: true,
        percept,
        epoch: this.currentEpoch,
      };
    }
    const res = opts.ingestFn(percept, "co-speech");
    if (res.accepted && res.percept !== null) {
      opts.onCoSpeak?.(res.percept, this.currentEpoch);
    }
    return {
      mode: "co-speech",
      accepted: res.accepted,
      queued: false,
      percept: res.percept,
      epoch: this.currentEpoch,
      droppedBy: res.droppedBy,
    };
  }

  // ── UI, Flags & Event-Sourced Journal ─────────────────────────────────────

  setUIBindings(ui: DuplexUIBindings): void {
    this.uiBindings = ui;
  }

  private normalizeFlagName(name: string): string {
    return name.trim().replace(/^-+/, "").toLowerCase();
  }

  setFlag(name: string, value: DuplexFlagValue | undefined): void {
    const clean = this.normalizeFlagName(name);
    if (!clean || /\s/.test(clean)) {
      throw new Error(`Invalid Duplex flag "${name}": flag name must be a single token.`);
    }
    if (value === undefined) {
      this.flagValues.delete(clean);
    } else {
      this.flagValues.set(clean, value);
    }
  }

  setFlags(flags: Record<string, DuplexFlagValue>): void {
    for (const [k, v] of Object.entries(flags)) {
      const clean = this.normalizeFlagName(k);
      if (clean && !/\s/.test(clean) && (typeof v === "boolean" || typeof v === "string")) {
        this.flagValues.set(clean, v);
      }
    }
  }

  getFlag(name: string): DuplexFlagValue | undefined {
    const clean = this.normalizeFlagName(name);
    if (!clean) return undefined;
    const registered = this.flagSpecs.get(clean);
    if (this.flagValues.has(clean)) {
      const raw = this.flagValues.get(clean)!;
      if (registered?.spec.type === "boolean" && typeof raw === "string") {
        const lower = raw.trim().toLowerCase();
        if (lower === "true" || lower === "1") return true;
        if (lower === "false" || lower === "0") return false;
      }
      return raw;
    }
    return registered?.spec.default;
  }

  getFlags(): DuplexFlagInfo[] {
    const out: DuplexFlagInfo[] = [];
    for (const [name, entry] of this.flagSpecs.entries()) {
      out.push({
        name,
        type: entry.spec.type,
        description: entry.spec.description,
        default: entry.spec.default,
        value: this.getFlag(name),
        extension: entry.meta.name,
      });
    }
    return out;
  }

  get hasUI(): boolean {
    if (typeof this.uiBindings.hasUI === "boolean") return this.uiBindings.hasUI;
    return Boolean(this.uiBindings.notify || this.uiBindings.onStatusChange);
  }

  createUIFacade(
    sourceName = "runtime",
    boundGeneration = this.currentGeneration
  ): DuplexUIFacade {
    const self = this;
    return {
      get hasUI() {
        return self.hasUI;
      },
      notify: (message, level = "info") => {
        if (boundGeneration !== self.currentGeneration) return;
        try {
          self.uiBindings.notify?.(message, level, sourceName);
        } catch (err) {
          self.recordExtensionError(sourceName, "ui.notify", err);
        }
      },
      setStatus: (key, text) => {
        if (boundGeneration !== self.currentGeneration) return;
        const cleanKey = key.trim();
        if (!cleanKey) return;
        if (text === undefined || text === "") {
          self.statusMap.delete(cleanKey);
        } else {
          self.statusMap.set(cleanKey, text);
        }
        try {
          self.uiBindings.onStatusChange?.(self.getStatuses());
        } catch (err) {
          self.recordExtensionError(sourceName, "ui.setStatus", err);
        }
      },
      getStatuses: () => self.getStatuses(),
    };
  }

  getStatuses(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [k, v] of this.statusMap.entries()) out[k] = v;
    return out;
  }

  appendEntry<TData = unknown>(
    customType: string,
    data: TData,
    extensionName = "runtime"
  ): DuplexJournalEntry<TData> {
    const cleanType = customType.trim();
    if (!cleanType) {
      throw new Error("Duplex appendEntry requires a non-empty customType.");
    }
    const entry: DuplexJournalEntry<TData> = {
      id: `entry_${++this.entrySeq}`,
      customType: cleanType,
      data,
      extension: extensionName,
      epoch: this.currentEpoch,
      generation: this.currentGeneration,
      ts: Date.now(),
    };
    this.journalEntries.push(entry);
    this.events.emit("journal:appended", entry);
    return entry;
  }

  getEntries<TData = unknown>(customType?: string): DuplexJournalEntry<TData>[] {
    const filterType = customType?.trim();
    const matched = filterType
      ? this.journalEntries.filter((e) => e.customType === filterType)
      : this.journalEntries;
    return matched.map((e) => ({ ...e }));
  }

  exportEntriesJsonl(): string {
    return this.journalEntries.map((e) => JSON.stringify(e)).join("\n");
  }

  importEntriesJsonl(jsonl: string): number {
    let imported = 0;
    for (const rawLine of jsonl.split(/\r?\n/)) {
      const trimmed = rawLine.trim();
      if (!trimmed) continue;
      const parsed = JSON.parse(trimmed) as DuplexJournalEntry<any>;
      if (parsed && typeof parsed.customType === "string" && parsed.customType.trim()) {
        this.entrySeq += 1;
        if (typeof parsed.id === "string" && parsed.id.startsWith("entry_")) {
          const idNum = Number(parsed.id.slice(6));
          if (Number.isFinite(idNum) && idNum > this.entrySeq) {
            this.entrySeq = idNum;
          }
        }
        this.journalEntries.push({
          id: parsed.id || `entry_${this.entrySeq}`,
          customType: parsed.customType.trim(),
          data: parsed.data,
          extension: parsed.extension || "restored",
          epoch: typeof parsed.epoch === "number" ? parsed.epoch : this.currentEpoch,
          generation:
            typeof parsed.generation === "number" ? parsed.generation : this.currentGeneration,
          ts: typeof parsed.ts === "number" ? parsed.ts : Date.now(),
        });
        imported += 1;
      }
    }
    return imported;
  }

  // ── Epoch & Generation Monotonic Fencing ──────────────────────────────────

  get epoch(): number {
    return this.currentEpoch;
  }

  get generation(): number {
    return this.currentGeneration;
  }

  get scopeSignal(): AbortSignal {
    return this.scopeAbortController.signal;
  }

  advanceEpoch(
    reason = "epoch_preempted",
    opts?: { preserveFollowUps?: boolean }
  ): { previousEpoch: number; epoch: number; discardedFollowUps: TPercept[] } {
    this.streamActive = false;
    this.awaitingTurn = false;
    const discardedFollowUps = opts?.preserveFollowUps ? [] : this.clearFollowUps();
    const previousEpoch = this.currentEpoch;
    this.currentEpoch += 1;
    this.scopeAbortController.abort(reason);
    this.scopeAbortController = new AbortController();
    return { previousEpoch, epoch: this.currentEpoch, discardedFollowUps };
  }

  setActiveVerbs(verbs: readonly string[] | null): void {
    if (verbs === null) {
      this.activeVerbSet = null;
    } else {
      const next = new Set<string>();
      for (const v of verbs) {
        const clean = v.trim().toLowerCase();
        if (clean) next.add(clean);
      }
      this.activeVerbSet = next;
    }
    this.events.emit("verbs:active_changed", this.getActiveVerbs());
  }

  getActiveVerbs(): string[] | null {
    return this.activeVerbSet ? [...this.activeVerbSet] : null;
  }

  isVerbActive(verb: string, aliases?: readonly string[]): boolean {
    if (this.activeVerbSet === null) return true;
    if (this.activeVerbSet.has(verb.trim().toLowerCase())) return true;
    if (aliases) {
      for (const a of aliases) {
        if (this.activeVerbSet.has(a.trim().toLowerCase())) return true;
      }
    }
    return false;
  }

  // ── Extension Mounting & Lifecycle Sockets ────────────────────────────────

  mountExtension(
    fallbackName: string | undefined,
    mountFn: (
      reg: KernelMountRegistry<TPercept, TImpulse, TCommand, TPreempt, TContext>
    ) => void | (() => void)
  ): ExtensionSourceMeta {
    const meta: ExtensionSourceMeta = {
      name: fallbackName || `ext_${this.extensionMetas.length + 1}`,
    };
    const mountGeneration = this.currentGeneration;
    const scopedEvents: DuplexEventBus = {
      on: (event, handler) => {
        const off = this.subscribeEvent(event, handler, meta);
        this.extensionEventCleanups.push(off);
        return off;
      },
      emit: (event, payload) => this.events.emit(event, payload),
    };
    const self = this;
    const scopedUI: DuplexUIFacade = {
      get hasUI() {
        return self.hasUI;
      },
      notify: (msg, level = "info") =>
        self.createUIFacade(meta.name, mountGeneration).notify(msg, level),
      setStatus: (key, text) =>
        self.createUIFacade(meta.name, mountGeneration).setStatus(key, text),
      getStatuses: () => self.getStatuses(),
    };

    const addFilter = (fn: (percept: TPercept, ctx: TContext) => TPercept | null | undefined) => {
      this.filters.push({ meta, fn });
    };
    const addValve = (fn: (impulse: TImpulse, ctx: TContext) => CoreValveDecision<TCommand>) => {
      this.valves.push({ meta, fn });
    };
    const addVerbResultMutator = (fn: (event: any, ctx: TContext) => any) => {
      this.verbResultMutators.push({ meta, fn });
    };
    const addPromptMutator = (fn: (prompt: string, ctx: TContext) => string) => {
      this.promptMutators.push({ meta, fn });
    };
    const addModelPayloadMutator = (fn: (payload: any, ctx: TContext) => any) => {
      this.modelPayloadMutators.push({ meta, fn });
    };
    const addCompactMutator = (fn: (info: any, ctx: TContext) => string | void | undefined) => {
      this.compactMutators.push({ meta, fn });
    };
    const addPreemptListener = (fn: (evt: TPreempt, ctx: TContext) => void) => {
      this.preemptListeners.push({ meta, fn });
    };
    const addDisposeCleanup = (fn: () => void) => {
      this.disposeCleanups.push({ meta, fn });
    };

    const dispatchSocket = (
      event: DuplexLifecycleSocketName,
      handler: (...args: any[]) => any
    ): void => {
      switch (event) {
        case "input":
        case "percept":
          addFilter(handler as any);
          break;
        case "action":
        case "impulse":
          addValve(handler as any);
          break;
        case "verb_result":
          addVerbResultMutator(handler as any);
          break;
        case "prompt":
          addPromptMutator(handler as any);
          break;
        case "payload":
        case "model_payload":
          addModelPayloadMutator(handler as any);
          break;
        case "compact":
          addCompactMutator(handler as any);
          break;
        case "preempt":
          addPreemptListener(handler as any);
          break;
        case "dispose":
          addDisposeCleanup(handler as () => void);
          break;
        default:
          throw new Error(`Unknown Duplex lifecycle socket "${String(event)}".`);
      }
    };

    const returnedCleanup = mountFn({
      meta,
      setName: (n) => {
        if (n.trim()) meta.name = n.trim();
      },
      on: dispatchSocket,
      events: scopedEvents,
      ui: scopedUI,
      appendEntry: (customType, data) => this.appendEntry(customType, data, meta.name),
      getEntries: (customType) => this.getEntries(customType),
      addFilter,
      addValve,
      addVerbResultMutator,
      addTap: (channel, fn) => this.taps.push({ meta, channel, fn }),
      addCommand: (name, spec) => {
        const clean = name.trim().replace(/^\/+/, "").toLowerCase();
        if (!clean || /\s/.test(clean)) {
          throw new Error(`Invalid Duplex command "${name}": command name must be a single token.`);
        }
        this.commandList.push({
          baseName: clean,
          meta,
          description: spec.description,
          handler: spec.handler,
        });
      },
      addFlag: (name, spec) => {
        const clean = this.normalizeFlagName(name);
        if (!clean || /\s/.test(clean)) {
          throw new Error(`Invalid Duplex flag "${name}": flag name must be a single token.`);
        }
        const existing = this.flagSpecs.get(clean);
        if (existing && existing.meta !== meta) {
          this.flagConflictList.push({ flag: clean, winner: existing.meta, ignored: meta });
          return;
        }
        this.flagSpecs.set(clean, { meta, spec: { ...spec } });
      },
      getFlag: (name) => this.getFlag(name),
      addPromptMutator,
      addModelPayloadMutator,
      addCompactMutator,
      addPreemptListener,
      addDisposeCleanup,
    });
    if (typeof returnedCleanup === "function") {
      this.disposeCleanups.push({ meta, fn: returnedCleanup });
    }
    this.extensionMetas.push(meta);
    return meta;
  }

  clearExtensions(): void {
    this.currentGeneration += 1;
    this.scopeAbortController.abort("extension_reloaded");
    this.scopeAbortController = new AbortController();
    const cleanups = this.disposeCleanups;
    this.disposeCleanups = [];
    for (let i = cleanups.length - 1; i >= 0; i--) {
      const item = cleanups[i];
      try {
        item.fn();
      } catch (err) {
        this.recordExtensionError(item.meta.name, "onDispose", err);
      }
    }
    for (const off of this.extensionEventCleanups) off();
    this.extensionEventCleanups = [];
    this.extensionMetas = [];
    this.filters = [];
    this.valves = [];
    this.verbResultMutators = [];
    this.taps = [];
    this.commandList = [];
    this.flagSpecs.clear();
    this.flagConflictList = [];
    this.promptMutators = [];
    this.modelPayloadMutators = [];
    this.compactMutators = [];
    this.preemptListeners = [];
    this.verbOwners.clear();
    this.verbConflictList = [];
    this.verbSequentialTails.clear();
    if (this.statusMap.size > 0) {
      this.statusMap.clear();
      try {
        this.uiBindings.onStatusChange?.({});
      } catch {
        // Ignore host UI listener errors during teardown
      }
    }
  }

  runCompactMutators<TInfo>(info: TInfo, ctx: DuplexContextSource<TContext>): string[] {
    const notes: string[] = [];
    for (const m of this.compactMutators) {
      try {
        const out = m.fn(info, resolveHookCtx(ctx, m.meta.name));
        if (typeof out === "string" && out.trim()) {
          notes.push(out.trim());
        }
      } catch (err) {
        this.recordExtensionError(m.meta.name, "onCompact", err);
      }
    }
    return notes;
  }

  private resolveRegisteredCommands(): Array<{
    name: string;
    baseName: string;
    ext: string;
    description?: string;
    handler: (args: string, ctx: TContext) => string | void | Promise<string | void>;
  }> {
    const counts = new Map<string, number>();
    for (const cmd of this.commandList) {
      counts.set(cmd.baseName, (counts.get(cmd.baseName) ?? 0) + 1);
    }
    const seen = new Map<string, number>();
    const taken = new Set<string>();
    return this.commandList.map((cmd) => {
      const occ = (seen.get(cmd.baseName) ?? 0) + 1;
      seen.set(cmd.baseName, occ);
      let invName = (counts.get(cmd.baseName) ?? 0) > 1 ? `${cmd.baseName}:${occ}` : cmd.baseName;
      if (taken.has(invName)) {
        let suffix = occ;
        do {
          suffix += 1;
          invName = `${cmd.baseName}:${suffix}`;
        } while (taken.has(invName));
      }
      taken.add(invName);
      return {
        name: invName,
        baseName: cmd.baseName,
        ext: cmd.meta.name,
        description: cmd.description,
        handler: cmd.handler,
      };
    });
  }

  getCommands(): DuplexCommandInfo[] {
    return this.resolveRegisteredCommands().map((entry) => ({
      name: entry.name,
      description: entry.description,
      extension: entry.ext,
    }));
  }

  async executeCommand(
    rawInput: string,
    ctx: DuplexContextSource<TContext>
  ): Promise<DuplexCommandResult> {
    const trimmed = rawInput.trim().replace(/^\/+/, "");
    if (!trimmed) return { handled: false, name: "" };
    const spaceIdx = trimmed.search(/\s/);
    const name = (spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx)).toLowerCase();
    const args = spaceIdx === -1 ? "" : trimmed.slice(spaceIdx + 1).trim();
    const resolved = this.resolveRegisteredCommands();
    const entry =
      resolved.find((c) => c.name === name) ?? resolved.find((c) => c.baseName === name);
    if (!entry) return { handled: false, name };
    try {
      const out = await entry.handler(args, resolveHookCtx(ctx, entry.ext));
      return {
        handled: true,
        name: entry.name,
        output: typeof out === "string" ? out : undefined,
      };
    } catch (err: any) {
      this.recordExtensionError(entry.ext, `command:${entry.name}`, err);
      const errMsg = String(err?.message ?? err);
      return {
        handled: true,
        name: entry.name,
        error: errMsg,
        output: `[Command Error (${entry.ext})]: ${errMsg}`,
      };
    }
  }

  runFilters(
    percept: TPercept,
    ctx: DuplexContextSource<TContext>
  ): { accepted: boolean; percept: TPercept | null; droppedBy?: string } {
    let cur: TPercept | null = percept;
    for (const f of this.filters) {
      try {
        const next = f.fn(cur, resolveHookCtx(ctx, f.meta.name));
        if (next === null) return { accepted: false, percept: null, droppedBy: f.meta.name };
        if (next !== undefined) cur = next;
      } catch (err) {
        this.recordExtensionError(f.meta.name, "onPercept", err);
      }
    }
    if (cur === null || cur === undefined) {
      return { accepted: false, percept: null };
    }
    return { accepted: true, percept: cur };
  }

  runValves(
    impulse: TImpulse,
    ctx: DuplexContextSource<TContext>,
    onRewrite: (
      nextCommand: TCommand,
      reason?: string,
      meta?: { params?: unknown; skipExecute?: boolean }
    ) => void
  ): { blockedReason?: string; preempt?: boolean } {
    if (this.valves.length === 0) return {};
    for (const valve of this.valves) {
      const valveCtx = resolveHookCtx(ctx, valve.meta.name);
      const t0 = nowMicros();
      let decision: CoreValveDecision<TCommand>;
      try {
        decision = valve.fn(impulse, valveCtx);
      } catch (err: any) {
        const us = Math.max(0, nowMicros() - t0);
        this.valveCalls += 1;
        this.totalValveUs += us;
        if (us > this.maxValveUs) this.maxValveUs = us;
        this.recordExtensionError(valve.meta.name, "onImpulse", err);
        return {
          blockedReason: `ImpulseValve "${valve.meta.name}" threw: ${String(err?.message ?? err)}`,
          preempt: false,
        };
      }
      if (decision && typeof (decision as unknown as Promise<unknown>).then === "function") {
        throw new TypeError(
          `Duplex ImpulseValve "${valve.meta.name}" returned a Promise. Full-duplex action valves MUST be synchronous (< 0.1ms) so token decoding never stalls; rewrite risky actions into temporal confirmations or move async work to bus.tap().`
        );
      }
      const us = Math.max(0, nowMicros() - t0);
      this.valveCalls += 1;
      this.totalValveUs += us;
      if (us > this.maxValveUs) this.maxValveUs = us;

      if (!decision || decision.action === "allow") continue;
      if (decision.action === "block") {
        return { blockedReason: decision.reason, preempt: Boolean(decision.preempt) };
      }
      if (decision.action === "rewrite") {
        onRewrite(decision.command, decision.reason, {
          params: decision.params,
          skipExecute: decision.skipExecute,
        });
      }
    }
    return {};
  }

  runVerbResultMutators<TResult, TEvent extends Record<string, any>>(
    initialEvent: TEvent,
    resultKey: keyof TEvent,
    ctx: DuplexContextSource<TContext>
  ): { value: TResult | undefined; suppressed: boolean } {
    let curEvent = { ...initialEvent };
    for (const m of this.verbResultMutators) {
      try {
        const out = m.fn(curEvent, resolveHookCtx(ctx, m.meta.name));
        if (out === null) {
          return { value: undefined, suppressed: true };
        }
        if (out !== undefined) {
          curEvent = { ...curEvent, [resultKey]: out };
        }
      } catch (err) {
        this.recordExtensionError(m.meta.name, "onVerbResult", err);
      }
    }
    return { value: curEvent[resultKey] as TResult | undefined, suppressed: false };
  }

  emitTap<K extends keyof TTapMap & string>(
    channel: K,
    payload: TTapMap[K],
    ctx: DuplexContextSource<TContext>
  ): void {
    if (this.taps.length === 0) return;
    const matched = this.taps.filter((t) => t.channel === channel || t.channel === "*");
    if (matched.length === 0) return;
    for (const entry of matched) {
      const arg = entry.channel === "*" ? { channel, payload } : payload;
      const tapCtx = resolveHookCtx(ctx, entry.meta.name);
      queueMicrotask(() => {
        try {
          const out = entry.fn(arg, tapCtx);
          if (out && typeof (out as Promise<void>).catch === "function") {
            (out as Promise<void>).catch((err) => {
              this.tapErrors += 1;
              this.opts.onTapError?.(channel, err, entry.meta.name);
            });
          }
        } catch (err) {
          this.tapErrors += 1;
          this.opts.onTapError?.(channel, err, entry.meta.name);
        }
      });
    }
  }

  applyPromptMutators(prompt: string, ctx: DuplexContextSource<TContext>): string {
    let out = prompt;
    for (const m of this.promptMutators) {
      try {
        out = m.fn(out, resolveHookCtx(ctx, m.meta.name));
      } catch (err) {
        this.recordExtensionError(m.meta.name, "onPrompt", err);
      }
    }
    return out;
  }

  runModelPayloadMutators<TPayload>(
    payload: TPayload,
    ctx: DuplexContextSource<TContext>
  ): TPayload | null {
    if (this.modelPayloadMutators.length === 0) return payload;
    let current: any = payload;
    for (const m of this.modelPayloadMutators) {
      let out: any;
      try {
        out = m.fn(current, resolveHookCtx(ctx, m.meta.name));
      } catch (err) {
        this.recordExtensionError(m.meta.name, "onModelPayload", err);
        continue;
      }
      if (out && typeof (out as Promise<unknown>).then === "function") {
        throw new TypeError(
          `Duplex ModelPayloadMutator "${m.meta.name}" returned a Promise. Outbound model wire projections MUST be synchronous (< 0.5ms) so real-time video/audio/text packets never stall.`
        );
      }
      if (out === null) {
        return null;
      }
      if (out !== undefined) {
        current = out;
      }
    }
    return current as TPayload;
  }

  notifyPreempt(evt: TPreempt, ctx: DuplexContextSource<TContext>): void {
    for (const l of this.preemptListeners) {
      try {
        l.fn(evt, resolveHookCtx(ctx, l.meta.name));
      } catch (err) {
        this.recordExtensionError(l.meta.name, "onPreempt", err);
      }
    }
  }

  stats(): DuplexKernelStats {
    const errorsByExtension: Record<string, number> = {};
    for (const [k, v] of this.errorsByExt.entries()) {
      errorsByExtension[k] = v;
    }
    const flags: Record<string, DuplexFlagValue | undefined> = {};
    for (const k of this.flagSpecs.keys()) {
      flags[k] = this.getFlag(k);
    }
    for (const [k, v] of this.flagValues.entries()) {
      if (!(k in flags)) flags[k] = v;
    }
    return {
      epoch: this.currentEpoch,
      generation: this.currentGeneration,
      extensions: this.extensionMetas.map((m) => m.name),
      commands: this.resolveRegisteredCommands().map((c) => c.name),
      flags,
      flagConflicts: this.flagConflictList.map((c) => ({
        flag: c.flag,
        winner: c.winner.name,
        ignored: c.ignored.name,
      })),
      activeVerbs: this.getActiveVerbs(),
      valveCalls: this.valveCalls,
      meanValveUs:
        this.valveCalls > 0 ? Number((this.totalValveUs / this.valveCalls).toFixed(2)) : 0,
      maxValveUs: Number(this.maxValveUs.toFixed(2)),
      tapErrors: this.tapErrors,
      extensionErrors: this.extensionErrors,
      errorsByExtension,
      entryCount: this.journalEntries.length,
      statuses: this.getStatuses(),
    };
  }
}
