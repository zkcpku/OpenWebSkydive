import {
  DuplexKernelEngine,
  type DuplexKernelStats,
  type ExtensionSourceMeta,
} from "./kernel.js";
import {
  PrefixVerbStreamParser,
  type ParsedStreamEntry,
} from "./stream-parser.js";
import type { TimelineLedger, TimelineLedgerOptions, WindowResetSummary } from "./timeline.js";
import {
  type CoreBusContext,
  type CoreEffectContext,
  type CoreExtension,
  type CoreExtensionAPI,
  type CoreImpulse,
  type CoreMotorAck,
  type CorePreemptEvent,
  type CoreVerbSpec,
  type DuplexCommandInfo,
  type DuplexCommandResult,
  type DuplexDeliverResult,
  type DuplexDeliveryMode,
  type DuplexEventBus,
  type DuplexFlagInfo,
  type DuplexFlagValue,
  type DuplexJournalEntry,
  type DuplexModelController,
  type DuplexModelState,
  type DuplexModelSwitchPatch,
  type DuplexObserveChannel,
  type DuplexObserveFn,
  type DuplexQueueMode,
  type DuplexReasoningEffort,
  type DuplexShortcutInfo,
  type DuplexShortcutResult,
  type DuplexUIBindings,
  type DuplexUserInputEvent,
  type DuplexVerbConflict,
  type DuplexWatchHandle,
  type DuplexWildcardEvent,
  type StreamActionUpdate,
  type VerbMaskDelta,
  type VerbMaskRule,
} from "./types.js";

export interface DuplexHarnessOptions<TPercept, TAction, TPreview = unknown> {
  idPrefix?: string;
  basePrompt?: string;
  baseEbnf?: string;
  ui?: DuplexUIBindings;
  modelController?: DuplexModelController;
  initialModel?: DuplexModelState;
  flags?: Record<string, DuplexFlagValue>;
  initialEntriesJsonl?: string;
  followUpMode?: DuplexQueueMode;
  ledgerOptions?: TimelineLedgerOptions;
  extensions?: CoreExtension<TPercept, TAction, TPreview>[];
  onActionUpdates?: (
    updates: StreamActionUpdate<TAction, TPreview, any>[],
    epoch: number
  ) => void;
  onCoSpeakDelivered?: (percept: TPercept, epoch: number) => void;
  onSteerDelivered?: (percept: TPercept, epoch: number) => void;
  onFollowUpDrained?: (percept: TPercept, epoch: number) => void;
  onObserverError?: (
    channel: DuplexObserveChannel,
    error: unknown,
    extensionName: string
  ) => void;
  onExtensionError?: (
    hook: string,
    error: unknown,
    extensionName: string
  ) => void;
}

export interface DuplexHarnessDiagnostics extends DuplexKernelStats {
  seq: number;
  motorAcks: number;
  inFlightEffects: number;
  followUpQueued: number;
  quiescent: boolean;
  verbs: string[];
  verbConflicts: DuplexVerbConflict[];
  windowId: number;
  windowUsedPercent: number;
}

/**
 * Domain-agnostic Full-Duplex Session Harness (`DuplexHarness<TPercept, TAction, TPreview>`).
 */
export class DuplexHarness<TPercept, TAction, TPreview = unknown> {
  private impulseSeq = 0;
  private macroSeq = 0;
  private motorAckCount = 0;

  readonly kernel: DuplexKernelEngine<
    TPercept,
    CoreImpulse<TAction, TPreview, any>,
    TAction,
    TPercept,
    CorePreemptEvent<TAction, TPreview, TPercept>,
    CoreBusContext<TPercept, TAction, TPreview>,
    unknown,
    TPreview
  >;
  readonly sharedState: Map<string, unknown>;
  readonly ledger: TimelineLedger;
  readonly events: DuplexEventBus;
  readonly parser: PrefixVerbStreamParser<TAction, TPreview, any>;

  private readonly opts: DuplexHarnessOptions<TPercept, TAction, TPreview>;
  private readonly verbSpecs = new Map<
    string,
    CoreVerbSpec<TAction, TPercept, TPreview, any, any>
  >();
  private readonly runtimeMeta: ExtensionSourceMeta = {
    name: "runtime",
    generation: 1,
    active: true,
  };

  constructor(opts: DuplexHarnessOptions<TPercept, TAction, TPreview> = {}) {
    this.opts = opts;
    this.kernel = new DuplexKernelEngine({
      ui: opts.ui,
      modelController: opts.modelController,
      initialModel: opts.initialModel,
      flags: opts.flags,
      initialEntriesJsonl: opts.initialEntriesJsonl,
      followUpMode: opts.followUpMode,
      ledgerOptions: opts.ledgerOptions,
      onObserverError: (ch, err, ext) =>
        opts.onObserverError?.(ch as DuplexObserveChannel, err, ext),
      onExtensionError: opts.onExtensionError,
    });
    this.sharedState = this.kernel.sharedState;
    this.ledger = this.kernel.ledger;
    this.events = this.kernel.events;
    this.parser = new PrefixVerbStreamParser<TAction, TPreview, any>(
      opts.idPrefix ?? "act"
    );
    if (opts.extensions) {
      for (const ext of opts.extensions) this.use(ext);
    }
  }

  get epoch(): number {
    return this.kernel.epoch;
  }

  get generation(): number {
    return this.kernel.generation;
  }

  get isQuiescent(): boolean {
    return this.kernel.isQuiescent(this.parser.hasPendingLine);
  }

  get followUpMode(): DuplexQueueMode {
    return this.kernel.followUpMode;
  }

  set followUpMode(mode: DuplexQueueMode) {
    this.kernel.followUpMode = mode;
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

  appendEntry<TData = unknown>(
    customType: string,
    data: TData,
    extensionName = "runtime"
  ): DuplexJournalEntry<TData> {
    return this.ledger.appendEntry(
      customType,
      data,
      extensionName,
      this.epoch,
      this.generation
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

  private mountVerbSpec(
    spec: CoreVerbSpec<TAction, TPercept, TPreview, any, any>,
    owner: ExtensionSourceMeta,
    isRuntimeUpdate: boolean
  ): void {
    const claim = this.kernel.claimVerb(spec.verb, spec.aliases, owner, {
      isRuntimeUpdate,
      tier: spec.tier,
      capability: spec.capability,
    });
    if (!claim.accepted) return;
    const effectiveSpec: CoreVerbSpec<TAction, TPercept, TPreview, any, any> =
      spec.aliases !== undefined
        ? { ...spec, aliases: claim.acceptedAliases }
        : spec;
    this.verbSpecs.set(claim.key, effectiveSpec);
    this.parser.registerVerb(effectiveSpec);
    if (isRuntimeUpdate) {
      this.events.emit("verbs:registered", { verb: claim.key });
    }
  }

  private buildExtensionAPI(
    reg: Parameters<
      Parameters<typeof this.kernel.mountExtension>[1]
    >[0]
  ): CoreExtensionAPI<TPercept, TAction, TPreview> {
    return {
      name: reg.setName,
      on: reg.on,
      observe: reg.observe as DuplexObserveFn<
        CoreBusContext<TPercept, TAction, TPreview>,
        TPercept,
        TAction,
        TPreview,
        TPercept
      >,
      events: reg.events,
      ui: reg.ui,
      appendEntry: reg.appendEntry,
      getEntries: reg.getEntries,
      registerVerb: (spec) => this.mountVerbSpec(spec, reg.meta, false),
      registerCommand: reg.addCommand,
      registerShortcut: reg.addShortcut,
      registerFlag: reg.addFlag,
      getFlag: reg.getFlag,
      setVerbMask: reg.setVerbMask,
      setActiveVerbs: (verbs) => {
        this.kernel.setActiveVerbs(verbs);
      },
      getActiveVerbs: () => this.kernel.getActiveVerbs(),
    };
  }

  use(
    ext: CoreExtension<TPercept, TAction, TPreview>,
    fallbackName?: string
  ): this {
    this.kernel.mountExtension(fallbackName || ext.name, (reg) =>
      ext(this.buildExtensionAPI(reg))
    );
    return this;
  }

  async useAsync(
    ext: CoreExtension<TPercept, TAction, TPreview>,
    fallbackName?: string
  ): Promise<this> {
    await this.kernel.mountExtensionAsync(fallbackName || ext.name, (reg) =>
      ext(this.buildExtensionAPI(reg))
    );
    return this;
  }

  reloadExtensions(
    extensions: readonly CoreExtension<TPercept, TAction, TPreview>[]
  ): DuplexHarnessDiagnostics {
    void this.kernel.clearExtensionsSync((meta) => this.createScopedContext(meta));
    this.verbSpecs.clear();
    this.parser.clearVerbs();
    for (const ext of extensions) {
      this.use(ext);
    }
    void this.kernel.emitSessionStart("reload", (meta) =>
      this.createScopedContext(meta)
    );
    return this.diagnostics();
  }

  async reloadExtensionsAsync(
    extensions: readonly CoreExtension<TPercept, TAction, TPreview>[]
  ): Promise<DuplexHarnessDiagnostics> {
    await this.kernel.emitSessionShutdown("reload", (meta) =>
      this.createScopedContext(meta)
    );
    await this.kernel.clearExtensionsSync(
      (meta) => this.createScopedContext(meta),
      { skipShutdownHandlers: true }
    );
    this.verbSpecs.clear();
    this.parser.clearVerbs();
    for (const ext of extensions) {
      await this.useAsync(ext);
    }
    await this.kernel.emitSessionStart("reload", (meta) =>
      this.createScopedContext(meta)
    );
    return this.diagnostics();
  }

  private createScopedContext(
    meta: ExtensionSourceMeta,
    boundEpoch = this.epoch
  ): CoreBusContext<TPercept, TAction, TPreview> {
    const harness = this;
    const uiFacade = this.kernel.createUIFacade(meta.name, () =>
      this.kernel.assertExtensionActive(meta)
    );

    return {
      get epoch() {
        return harness.epoch;
      },
      get generation() {
        return harness.generation;
      },
      get isQuiescent() {
        return harness.isQuiescent;
      },
      get deliveryMode() {
        return harness.kernel.deliveryMode;
      },
      get state() {
        harness.kernel.assertExtensionActive(meta);
        return harness.kernel.getExtensionState(meta.name);
      },
      get sharedState() {
        harness.kernel.assertExtensionActive(meta);
        return harness.sharedState;
      },
      get events() {
        harness.kernel.assertExtensionActive(meta);
        return harness.events;
      },
      get hasUI() {
        return harness.kernel.hasUI;
      },
      ui: uiFacade,
      appendEntry: (customType, data) => {
        harness.kernel.assertExtensionActive(meta);
        return harness.appendEntry(customType, data, meta.name);
      },
      getEntries: (customType) => {
        harness.kernel.assertExtensionActive(meta);
        return harness.getEntries(customType);
      },
      getFlag: (name) => {
        harness.kernel.assertExtensionActive(meta);
        return harness.getFlag(name);
      },
      preempt: (reason) => {
        harness.kernel.assertExtensionActive(meta);
        return harness.preempt(reason);
      },
      injectPercept: (percept, opts) => {
        harness.kernel.assertExtensionActive(meta);
        if (!opts?.allowAcrossEpochs && harness.epoch !== boundEpoch) {
          return { accepted: false, fenced: true };
        }
        const res = harness.coSpeak(percept);
        return { accepted: res.accepted, fenced: false };
      },
      coSpeak: (percept) => {
        harness.kernel.assertExtensionActive(meta);
        return harness.coSpeak(percept);
      },
      steer: (percept, reason) => {
        harness.kernel.assertExtensionActive(meta);
        return harness.steer(percept, reason);
      },
      followUp: (percept) => {
        harness.kernel.assertExtensionActive(meta);
        return harness.followUp(percept);
      },
      recordDeferredFact: (customType, data) => {
        harness.kernel.assertExtensionActive(meta);
        return harness.appendEntry(customType, data, meta.name);
      },
      emitDsl: (dslScript) => {
        harness.kernel.assertExtensionActive(meta);
        if (harness.epoch !== boundEpoch) return [];
        const child = harness.parser.fork(`macro_${++harness.macroSeq}`);
        const entries = [
          ...child.feed(dslScript, boundEpoch),
          ...child.flush(boundEpoch),
        ];
        return harness.processParsedEntries(entries, boundEpoch).updates;
      },
      setVerbMask: (rule) => {
        harness.kernel.assertExtensionActive(meta);
        return harness.kernel.setScopedVerbMask(meta.name, rule);
      },
      setActiveVerbs: (verbs) => {
        harness.kernel.assertExtensionActive(meta);
        harness.setActiveVerbs(verbs);
      },
      getActiveVerbs: () => {
        harness.kernel.assertExtensionActive(meta);
        return harness.getActiveVerbs();
      },
      registerVerb: (spec) => {
        harness.kernel.assertExtensionActive(meta);
        harness.mountVerbSpec(spec, meta, true);
      },
      getModel: () => {
        harness.kernel.assertExtensionActive(meta);
        return harness.kernel.getModelState();
      },
      setModel: (patch: DuplexModelSwitchPatch) => {
        harness.kernel.assertExtensionActive(meta);
        return harness.kernel.setModel(patch, meta.name, (m) =>
          harness.createScopedContext(m, boundEpoch)
        );
      },
      setReasoningEffort: (effort: DuplexReasoningEffort) => {
        harness.kernel.assertExtensionActive(meta);
        return harness.kernel.setReasoningEffort(effort, meta.name, (m) =>
          harness.createScopedContext(m, boundEpoch)
        );
      },
    };
  }

  ingest(
    percept: TPercept,
    mode: DuplexDeliveryMode = "co-speech"
  ): { accepted: boolean; percept: TPercept | null; droppedBy?: string } {
    this.runtimeMeta.generation = this.generation;
    const prevMode = this.kernel.deliveryMode;
    this.kernel.deliveryMode = mode;
    try {
      const filtered = this.kernel.runPerceptFilters(percept, (m) =>
        this.createScopedContext(m)
      );
      if (!filtered.accepted || filtered.percept === null) {
        return filtered;
      }
      this.kernel.emitObservation(
        "percept",
        {
          epoch: this.epoch,
          deliveryMode: mode,
          percept: filtered.percept,
        },
        (m) => this.createScopedContext(m)
      );
      return filtered;
    } finally {
      this.kernel.deliveryMode = prevMode;
    }
  }

  coSpeak(percept: TPercept): DuplexDeliverResult<TPercept> {
    const res = this.ingest(percept, "co-speech");
    if (res.accepted && res.percept !== null) {
      this.opts.onCoSpeakDelivered?.(res.percept, this.epoch);
    }
    return {
      mode: "co-speech",
      accepted: res.accepted,
      queued: false,
      preempted: false,
      epoch: this.epoch,
      percept: res.percept,
      droppedBy: res.droppedBy,
    };
  }

  steer(
    percept: TPercept,
    reasonOrOpts: string | { reason?: string; preserveFollowUps?: boolean } = "user_steer"
  ): DuplexDeliverResult<TPercept> {
    const reason =
      typeof reasonOrOpts === "string"
        ? reasonOrOpts
        : reasonOrOpts.reason ?? "user_steer";
    const preserveFollowUps =
      typeof reasonOrOpts === "object" ? Boolean(reasonOrOpts.preserveFollowUps) : false;
    this.preempt(reason, [], { preserveFollowUps });
    const res = this.ingest(percept, "interrupt");
    if (res.accepted && res.percept !== null) {
      this.opts.onSteerDelivered?.(res.percept, this.epoch);
    }
    return {
      mode: "interrupt",
      accepted: res.accepted,
      queued: false,
      preempted: true,
      epoch: this.epoch,
      percept: res.percept,
      droppedBy: res.droppedBy,
    };
  }

  followUp(percept: TPercept): DuplexDeliverResult<TPercept> {
    if (this.isQuiescent) {
      const res = this.ingest(percept, "follow-up");
      if (res.accepted && res.percept !== null) {
        this.opts.onFollowUpDrained?.(res.percept, this.epoch);
      }
      return {
        mode: "follow-up",
        accepted: res.accepted,
        queued: false,
        preempted: false,
        epoch: this.epoch,
        percept: res.percept,
        droppedBy: res.droppedBy,
      };
    }
    this.kernel.enqueueFollowUp(percept);
    return {
      mode: "follow-up",
      accepted: true,
      queued: true,
      preempted: false,
      epoch: this.epoch,
      percept,
    };
  }

  private drainFollowUpsIfQuiescent(): void {
    const drained = this.kernel.drainFollowUps(this.parser.hasPendingLine);
    for (const item of drained) {
      const res = this.ingest(item, "follow-up");
      if (res.accepted && res.percept !== null) {
        this.opts.onFollowUpDrained?.(res.percept, this.epoch);
      }
    }
  }

  feedTokens(
    tokenChunk: string,
    sourceEpochOrOpts: number | { sourceEpoch?: number } = this.epoch
  ): {
    epoch: number;
    updates: StreamActionUpdate<TAction, TPreview, any>[];
    impulses: CoreImpulse<TAction, TPreview, any>[];
    blocked: Array<{ id: string; reason: string }>;
  } {
    const sourceEpoch =
      typeof sourceEpochOrOpts === "number"
        ? sourceEpochOrOpts
        : sourceEpochOrOpts.sourceEpoch ?? this.epoch;
    if (sourceEpoch !== this.epoch) {
      return { epoch: this.epoch, updates: [], impulses: [], blocked: [] };
    }
    this.kernel.beginStreaming();
    this.ledger.appendText("assistant_dsl", tokenChunk, sourceEpoch);
    const entries = this.parser.feed(tokenChunk, sourceEpoch);
    return this.processParsedEntries(entries, sourceEpoch);
  }

  feed(
    tokenChunk: string,
    sourceEpochOrOpts: number | { sourceEpoch?: number } = this.epoch
  ) {
    return this.feedTokens(tokenChunk, sourceEpochOrOpts);
  }

  flushTokens(sourceEpochOrOpts: number | { sourceEpoch?: number } = this.epoch): {
    epoch: number;
    updates: StreamActionUpdate<TAction, TPreview, any>[];
    impulses: CoreImpulse<TAction, TPreview, any>[];
    blocked: Array<{ id: string; reason: string }>;
  } {
    const sourceEpoch =
      typeof sourceEpochOrOpts === "number"
        ? sourceEpochOrOpts
        : sourceEpochOrOpts.sourceEpoch ?? this.epoch;
    this.kernel.endStreaming();
    this.kernel.markTurnCompleted();
    if (sourceEpoch !== this.epoch) {
      this.drainFollowUpsIfQuiescent();
      return { epoch: this.epoch, updates: [], impulses: [], blocked: [] };
    }
    const entries = this.parser.flush(sourceEpoch);
    const out = this.processParsedEntries(entries, sourceEpoch);
    this.drainFollowUpsIfQuiescent();
    return out;
  }

  flush(sourceEpochOrOpts: number | { sourceEpoch?: number } = this.epoch) {
    return this.flushTokens(sourceEpochOrOpts);
  }

  private processParsedEntries(
    entries: Array<ParsedStreamEntry<TAction, TPreview, any>>,
    boundEpoch: number
  ): {
    epoch: number;
    updates: StreamActionUpdate<TAction, TPreview, any>[];
    impulses: CoreImpulse<TAction, TPreview, any>[];
    blocked: Array<{ id: string; reason: string }>;
  } {
    const updates: StreamActionUpdate<TAction, TPreview, any>[] = [];
    const impulses: CoreImpulse<TAction, TPreview, any>[] = [];
    const blocked: Array<{ id: string; reason: string }> = [];
    const maskedCommandIds = new Set<string>();

    for (const entry of entries) {
      if (boundEpoch !== this.epoch) break;

      if (entry.spec && !this.kernel.isVerbActive(entry.spec.verb)) {
        if (maskedCommandIds.has(entry.update.id)) continue;
        maskedCommandIds.add(entry.update.id);
        const maskedReason = `Verb "${entry.spec.verb}" is masked out of active verbs`;
        const cancelled: StreamActionUpdate<TAction, TPreview, any> = {
          id: entry.update.id,
          op: "cancelled",
          epoch: boundEpoch,
          rawLine: entry.update.rawLine,
          reason: maskedReason,
        };
        updates.push(cancelled);
        blocked.push({ id: entry.update.id, reason: maskedReason });
        continue;
      }

      const rawImpulse: CoreImpulse<TAction, TPreview, any> = {
        seq: ++this.impulseSeq,
        epoch: boundEpoch,
        update: entry.update,
        verb: entry.spec?.verb,
        params: entry.params,
        emittedAtMs: Date.now(),
      };

      const gated = this.kernel.runBeforeActionValves(
        rawImpulse,
        (imp) => imp.update.action,
        (imp, nextCmd, origCmd, reason, nextParams) => ({
          ...imp,
          update: { ...imp.update, action: nextCmd },
          params: nextParams !== undefined ? nextParams : imp.params,
          rewrittenFrom: imp.rewrittenFrom ?? origCmd,
          rewriteReason: reason ?? imp.rewriteReason,
        }),
        (m) => this.createScopedContext(m, boundEpoch)
      );

      if (!gated.allowed) {
        const reason = gated.blockReason ?? "Blocked by before_action policy";
        blocked.push({ id: entry.update.id, reason });
        const cancelled: StreamActionUpdate<TAction, TPreview, any> = {
          id: entry.update.id,
          op: "cancelled",
          epoch: boundEpoch,
          rawLine: entry.update.rawLine,
          reason,
        };
        updates.push(cancelled);
        this.kernel.emitObservation(
          "action",
          { ...gated.impulse, update: cancelled },
          (m) => this.createScopedContext(m, boundEpoch)
        );
        if (gated.preemptRequested) {
          this.preempt(reason);
          break;
        }
        continue;
      }

      const finalImpulse = gated.impulse;
      impulses.push(finalImpulse);
      updates.push(finalImpulse.update);
      this.kernel.emitObservation("action", finalImpulse, (m) =>
        this.createScopedContext(m, boundEpoch)
      );

      if (
        finalImpulse.update.op === "ready" &&
        entry.spec?.execute &&
        !gated.skipExecute
      ) {
        this.dispatchVerbEffect(
          entry.spec,
          finalImpulse.update.id,
          finalImpulse.params,
          boundEpoch
        );
      }
    }

    if (updates.length > 0) {
      this.opts.onActionUpdates?.(updates, boundEpoch);
    }
    return { epoch: this.epoch, updates, impulses, blocked };
  }

  private dispatchVerbEffect(
    spec: CoreVerbSpec<TAction, TPercept, TPreview, any, any>,
    callId: string,
    params: unknown,
    boundEpoch: number
  ): void {
    const genAtSchedule = this.generation;
    const baseCtx = this.createScopedContext(
      spec.verb
        ? { name: `verb:${spec.verb}`, generation: genAtSchedule, active: true }
        : this.runtimeMeta,
      boundEpoch
    );
    const ctxSource = (m: ExtensionSourceMeta) => this.createScopedContext(m, boundEpoch);

    this.kernel.executeBoundedEffect<CoreEffectContext<TPercept, TAction, TPreview>, TPercept | void>({
      verb: spec.verb,
      callId,
      boundEpoch,
      params,
      executionMode: spec.executionMode,
      defaultProgressFeedback: true,
      buildExecContext: ({ signal, isStale, emitProgress }) => ({
        ...baseCtx,
        callId,
        signal,
        isStale,
        emitProgress,
      }),
      execute: (effectCtx) => spec.execute!(params, effectCtx),
      mapOutput: (raw) => ({
        output: raw as TPercept | undefined,
        injectFeedback: raw !== undefined,
      }),
      onDeliverResult: (reduced, _isPartial, injectFeedback) => {
        if (injectFeedback && reduced.output !== undefined) {
          return this.coSpeak(reduced.output).accepted;
        }
        return true;
      },
      onSettled: () => this.drainFollowUpsIfQuiescent(),
      ctxSource,
    });
  }

  preempt(
    reason: string,
    confirmedLines: readonly string[] = [],
    opts?: { preserveFollowUps?: boolean }
  ): CorePreemptEvent<TAction, TPreview, TPercept> {
    const cancelled = this.parser.cancelInFlight(reason, this.epoch);
    const preemptedEpoch = this.epoch;
    this.ledger.truncateUnconfirmedAssistantTail(confirmedLines, preemptedEpoch);

    const evt = this.kernel.advanceEpoch(
      reason,
      (nextEpoch, prevEpoch, discardedFollowUps) => ({
        epoch: nextEpoch,
        previousEpoch: prevEpoch,
        reason,
        cancelledUpdates: cancelled,
        discardedFollowUps,
      }),
      (m) => this.createScopedContext(m),
      opts
    );
    if (cancelled.length > 0) {
      this.opts.onActionUpdates?.(cancelled, evt.previousEpoch);
    }
    this.kernel.emitObservation("preempt", evt, (m) => this.createScopedContext(m));
    return evt;
  }

  ackMotorBatch<TMeta = Record<string, unknown>>(
    ack: Omit<CoreMotorAck<TMeta>, "epoch">
  ): CoreMotorAck<TMeta> {
    this.motorAckCount += 1;
    const full: CoreMotorAck<TMeta> = {
      ...ack,
      epoch: this.epoch,
    };
    this.kernel.emitObservation("motor_ack", full, (m) =>
      this.createScopedContext(m)
    );
    return full;
  }

  ackMotor<TMeta = Record<string, unknown>>(
    ack: Omit<CoreMotorAck<TMeta>, "epoch">
  ): CoreMotorAck<TMeta> {
    return this.ackMotorBatch(ack);
  }

  compactWindow(requestedNote?: string, warmupFrameSeq?: number): WindowResetSummary {
    const extNotes = this.kernel.runCompactReducers(
      {
        windowId: this.ledger.windowId,
        usedPercent: this.ledger.usedPercent,
        tokenPosition: this.ledger.tokenPosition,
        requestedNote,
      },
      (m) => this.createScopedContext(m)
    );
    const summaryParts = [
      requestedNote?.trim() || "Rolling context window compacted",
      ...extNotes,
    ];
    const snap = this.ledger.resetWindow(
      summaryParts.join("\n"),
      warmupFrameSeq,
      this.epoch
    );
    this.kernel.emitObservation(
      "window_compact",
      {
        previousWindowId: snap.previousWindowId,
        newWindowId: snap.newWindowId,
        carriedSummary: snap.carriedSummary,
        tokenPosition: snap.tokenPosition,
      },
      (m) => this.createScopedContext(m)
    );
    return snap;
  }

  buildSystemPrompt(): string {
    const verbLines: string[] = [];
    for (const spec of this.verbSpecs.values()) {
      if (!this.kernel.isVerbActive(spec.verb)) continue;
      verbLines.push(
        spec.guideline ? `- \`${spec.syntax}\` — ${spec.guideline}` : `- \`${spec.syntax}\``
      );
    }
    const base = [
      this.opts.basePrompt?.trim() ?? "",
      verbLines.length > 0 ? `Active Verbs:\n${verbLines.join("\n")}` : "",
    ]
      .filter(Boolean)
      .join("\n\n");
    return this.kernel.runPromptMutators(base, (m) => this.createScopedContext(m));
  }

  buildEbnfGrammar(): string {
    const rules: string[] = [];
    for (const spec of this.verbSpecs.values()) {
      if (!this.kernel.isVerbActive(spec.verb) || !spec.ebnfRule) continue;
      rules.push(spec.ebnfRule);
    }
    if (!this.opts.baseEbnf && rules.length === 0) return "";
    if (rules.length === 0) return this.opts.baseEbnf ?? "";
    return [this.opts.baseEbnf ?? "", `ext_cmd ::= ${rules.join(" | ")}`]
      .filter(Boolean)
      .join("\n");
  }

  getCommands(): DuplexCommandInfo[] {
    return this.kernel.getCommands();
  }

  executeCommand(rawInput: string): Promise<DuplexCommandResult> {
    return this.kernel.executeCommand(rawInput, (m) => this.createScopedContext(m));
  }

  getShortcuts(): DuplexShortcutInfo[] {
    return this.kernel.getShortcuts();
  }

  triggerShortcut(rawShortcut: string): Promise<DuplexShortcutResult> {
    return this.kernel.triggerShortcut(rawShortcut, (m) => this.createScopedContext(m));
  }

  routeUserInput(event: DuplexUserInputEvent): {
    handled: boolean;
    text: string;
    output?: string;
    handledBy?: string;
  } {
    return this.kernel.runUserInputRouters(event, (m) => this.createScopedContext(m));
  }

  setModelController(controller: DuplexModelController | undefined): this {
    this.kernel.setModelController(controller);
    return this;
  }

  getModel(): DuplexModelState {
    return this.kernel.getModelState();
  }

  setModel(patch: DuplexModelSwitchPatch, source = "runtime"): Promise<DuplexModelState> {
    return this.kernel.setModel(patch, source, (m) => this.createScopedContext(m));
  }

  setReasoningEffort(effort: DuplexReasoningEffort, source = "runtime"): Promise<DuplexModelState> {
    return this.kernel.setReasoningEffort(effort, source, (m) => this.createScopedContext(m));
  }

  watch(): DuplexWatchHandle<
    DuplexWildcardEvent<TPercept, TAction, TPreview, TPercept, any>
  > {
    return this.kernel.watch(this.parser.hasPendingLine);
  }

  diagnostics(): DuplexHarnessDiagnostics {
    return {
      ...this.kernel.stats(),
      seq: this.impulseSeq,
      motorAcks: this.motorAckCount,
      inFlightEffects: this.kernel.inFlightEffects,
      followUpQueued: this.kernel.followUpQueuedCount,
      quiescent: this.isQuiescent,
      verbs: [...this.verbSpecs.keys()],
      verbConflicts: this.kernel.getVerbConflicts(),
      windowId: this.ledger.windowId,
      windowUsedPercent: this.ledger.usedPercent,
    };
  }
}

export {
  DuplexHarness as DuplexBus,
  type DuplexHarnessOptions as DuplexBusOptions,
  type DuplexHarnessDiagnostics as DuplexBusDiagnostics,
};
