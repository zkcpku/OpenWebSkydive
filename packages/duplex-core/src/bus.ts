import {
  DuplexKernelEngine,
  didActionDiscriminantChange,
  type DuplexKernelStats,
  type ExtensionSourceMeta,
} from "./kernel.js";
import { PrefixVerbStreamParser } from "./stream-parser.js";
import {
  createLinkedExecutionSignal,
  type CoreBusContext,
  type CoreEffectContext,
  type CoreExtension,
  type CoreImpulse,
  type CoreMotorAck,
  type CorePreemptEvent,
  type CoreTapChannel,
  type CoreTapMap,
  type CoreTapObserverFn,
  type CoreVerbResultEvent,
  type CoreVerbSpec,
  type DuplexCommandInfo,
  type DuplexCommandResult,
  type DuplexDeliverResult,
  type DuplexDeliveryMode,
  type DuplexEventBus,
  type DuplexFlagInfo,
  type DuplexFlagValue,
  type DuplexJournalEntry,
  type DuplexQueueMode,
  type DuplexUIBindings,
  type DuplexVerbConflict,
  type StreamActionUpdate,
} from "./types.js";

export interface DuplexBusOptions<TPercept, TAction, TPreview = unknown> {
  idPrefix?: string;
  basePrompt?: string;
  baseEbnf?: string;
  ui?: DuplexUIBindings;
  flags?: Record<string, DuplexFlagValue>;
  initialEntriesJsonl?: string;
  followUpMode?: DuplexQueueMode;
  extensions?: CoreExtension<TPercept, TAction, TPreview>[];
  onActionUpdates?: (updates: StreamActionUpdate<TAction, TPreview>[], epoch: number) => void;
  onCoSpeakDelivered?: (percept: TPercept, epoch: number) => void;
  onSteerDelivered?: (percept: TPercept, epoch: number) => void;
  onFollowUpDrained?: (percept: TPercept, epoch: number) => void;
  onTapError?: (channel: CoreTapChannel, error: unknown, extensionName: string) => void;
  onExtensionError?: (hook: string, error: unknown, extensionName: string) => void;
}

export interface DuplexBusDiagnostics extends DuplexKernelStats {
  seq: number;
  motorAcks: number;
  inFlightEffects: number;
  followUpQueued: number;
  quiescent: boolean;
  verbs: string[];
  verbConflicts: DuplexVerbConflict[];
}

/**
 * Domain-agnostic Full-Duplex Session Bus (`DuplexBus<TPercept, TAction, TPreview>`).
 */
export class DuplexBus<TPercept, TAction, TPreview = unknown> {
  private impulseSeq = 0;
  private macroSeq = 0;
  private motorAckCount = 0;
  readonly kernel: DuplexKernelEngine<
    TPercept,
    CoreImpulse<TAction, TPreview>,
    TAction,
    CoreTapMap<TPercept, TAction, TPreview>,
    CorePreemptEvent<TAction, TPreview>,
    CoreBusContext<TPercept, TAction, TPreview>
  >;
  readonly state: Map<string, unknown>;
  readonly events: DuplexEventBus;
  readonly parser: PrefixVerbStreamParser<TAction, TPreview>;
  private readonly opts: DuplexBusOptions<TPercept, TAction, TPreview>;
  private verbSpecs = new Map<string, CoreVerbSpec<TAction, TPercept, TPreview, any>>();

  constructor(opts: DuplexBusOptions<TPercept, TAction, TPreview> = {}) {
    this.opts = opts;
    this.kernel = new DuplexKernelEngine({
      ui: opts.ui,
      flags: opts.flags,
      initialEntriesJsonl: opts.initialEntriesJsonl,
      followUpMode: opts.followUpMode,
      onTapError: (ch, err, ext) => opts.onTapError?.(ch as CoreTapChannel, err, ext),
      onExtensionError: opts.onExtensionError,
    });
    this.state = this.kernel.state;
    this.events = this.kernel.events;
    this.parser = new PrefixVerbStreamParser<TAction, TPreview>(opts.idPrefix ?? "act");
    if (opts.extensions) {
      for (const ext of opts.extensions) this.use(ext);
    }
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

  private mountVerbSpec(
    spec: CoreVerbSpec<TAction, TPercept, TPreview, any>,
    owner: ExtensionSourceMeta,
    isRuntimeUpdate: boolean
  ): void {
    const claim = this.kernel.claimVerb(spec.verb, spec.aliases, owner, isRuntimeUpdate);
    if (!claim.accepted) return;
    const effectiveSpec: CoreVerbSpec<TAction, TPercept, TPreview, any> =
      spec.aliases !== undefined ? { ...spec, aliases: claim.acceptedAliases } : spec;
    this.verbSpecs.set(claim.key, effectiveSpec);
    this.parser.registerVerb(effectiveSpec);
    if (isRuntimeUpdate) {
      this.events.emit("verbs:registered", { verb: claim.key });
    }
  }

  use(ext: CoreExtension<TPercept, TAction, TPreview>, fallbackName?: string): this {
    this.kernel.mountExtension(fallbackName || ext.name, (reg) =>
      ext({
        name: reg.setName,
        on: reg.on,
        events: reg.events,
        ui: reg.ui,
        appendEntry: reg.appendEntry,
        getEntries: reg.getEntries,
        onPercept: reg.addFilter,
        onImpulse: reg.addValve,
        onVerbResult: reg.addVerbResultMutator,
        tap: reg.addTap as CoreTapObserverFn<TPercept, TAction, TPreview>,
        registerVerb: (spec) => this.mountVerbSpec(spec, reg.meta, false),
        registerCommand: reg.addCommand,
        registerFlag: reg.addFlag,
        getFlag: reg.getFlag,
        setActiveVerbs: (verbs) => this.setActiveVerbs(verbs),
        getActiveVerbs: () => this.getActiveVerbs(),
        onPrompt: reg.addPromptMutator,
        onModelPayload: reg.addModelPayloadMutator,
        onCompact: reg.addCompactMutator,
        onPreempt: reg.addPreemptListener,
        onDispose: reg.addDisposeCleanup,
      })
    );
    return this;
  }

  compact(note?: string): string {
    const boundGen = this.kernel.generation;
    const extNotes = this.kernel.runCompactMutators(note, (extName) =>
      this.createContext(this.kernel.epoch, boundGen, extName)
    );
    const summary = [note?.trim(), ...extNotes].filter(Boolean).join(" | ");
    this.events.emit("window:compacted", { summary });
    return summary;
  }

  getCommands(): DuplexCommandInfo[] {
    return this.kernel.getCommands();
  }

  executeCommand(rawInput: string): Promise<DuplexCommandResult> {
    const boundGen = this.kernel.generation;
    return this.kernel.executeCommand(rawInput, (extName) =>
      this.createContext(this.kernel.epoch, boundGen, extName)
    );
  }

  reloadExtensions(extensions: CoreExtension<TPercept, TAction, TPreview>[]): this {
    this.kernel.clearExtensions();
    this.verbSpecs.clear();
    this.parser.clearVerbs();
    for (const ext of extensions) this.use(ext);
    return this;
  }

  dispose(): void {
    this.kernel.clearExtensions();
    this.verbSpecs.clear();
    this.parser.clearVerbs();
  }

  private createContext(
    boundEpoch: number,
    boundGeneration = this.kernel.generation,
    sourceName = "runtime",
    deliveryMode: DuplexDeliveryMode = "co-speech"
  ): CoreBusContext<TPercept, TAction, TPreview> {
    let activeEpoch = boundEpoch;
    const isGenerationStale = () => boundGeneration !== this.kernel.generation;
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
      state: this.state,
      events: this.events,
      get hasUI() {
        return self.kernel.hasUI;
      },
      ui: uiFacade,
      preempt: (reason) => {
        if (isGenerationStale()) {
          return {
            epoch: this.kernel.epoch,
            previousEpoch: this.kernel.epoch,
            reason,
            cancelledUpdates: [],
          };
        }
        const evt = this.preempt(reason);
        activeEpoch = this.kernel.epoch;
        return evt;
      },
      injectPercept: (percept, opts) => {
        if (isGenerationStale() || (!opts?.allowAcrossEpochs && activeEpoch !== this.kernel.epoch)) {
          return { accepted: false, fenced: true };
        }
        const res = this.ingest(percept);
        return { accepted: res.accepted, fenced: false };
      },
      coSpeak: (percept) => {
        if (isGenerationStale()) {
          return {
            mode: "co-speech",
            accepted: false,
            queued: false,
            percept: null,
            epoch: this.kernel.epoch,
            droppedBy: "generation_fenced",
          };
        }
        return this.coSpeak(percept);
      },
      steer: (percept, reason) => {
        if (isGenerationStale()) {
          return {
            mode: "interrupt",
            accepted: false,
            queued: false,
            percept: null,
            epoch: this.kernel.epoch,
            droppedBy: "generation_fenced",
          };
        }
        const res = this.steer(percept, reason);
        activeEpoch = this.kernel.epoch;
        return res;
      },
      followUp: (percept) => {
        if (isGenerationStale()) {
          return {
            mode: "follow-up",
            accepted: false,
            queued: false,
            percept: null,
            epoch: this.kernel.epoch,
            droppedBy: "generation_fenced",
          };
        }
        return this.followUp(percept);
      },
      emitDsl: (dslScript) => {
        if (isGenerationStale() || activeEpoch !== this.kernel.epoch) return [];
        return this.emitDsl(dslScript, { sourceEpoch: activeEpoch });
      },
      appendEntry: (customType, data) => this.kernel.appendEntry(customType, data, sourceName),
      getEntries: (customType) => this.kernel.getEntries(customType),
      getFlag: (name) => this.kernel.getFlag(name),
      setActiveVerbs: (verbs) => {
        if (!isGenerationStale()) this.kernel.setActiveVerbs(verbs);
      },
      getActiveVerbs: () => this.kernel.getActiveVerbs(),
      registerVerb: (spec) => {
        if (!isGenerationStale()) {
          this.mountVerbSpec(spec, { name: sourceName }, true);
        }
      },
    };
  }

  emitDsl(
    dslScript: string,
    opts?: { sourceEpoch?: number }
  ): StreamActionUpdate<TAction, TPreview>[] {
    if (opts?.sourceEpoch !== undefined && opts.sourceEpoch < this.kernel.epoch) {
      return [];
    }
    const epoch = this.kernel.epoch;
    const macroParser = this.parser.fork(`${this.opts.idPrefix ?? "act"}_ext_${++this.macroSeq}`);
    const normalized = dslScript.endsWith("\n") ? dslScript : `${dslScript}\n`;
    const parsedItems = [...macroParser.feed(normalized, epoch), ...macroParser.flush(epoch)];
    return this.routeParsed(parsedItems, epoch);
  }

  get isQuiescent(): boolean {
    return this.kernel.isQuiescent(this.parser.hasPendingLine);
  }

  markTurnDispatched(): void {
    this.kernel.awaitingTurn = true;
  }

  prepareModelPayload<TPayload>(payload: TPayload): TPayload | null {
    const boundGen = this.kernel.generation;
    return this.kernel.runModelPayloadMutators(payload, (extName) =>
      this.createContext(this.kernel.epoch, boundGen, extName)
    );
  }

  clearFollowUpQueue(): TPercept[] {
    return this.kernel.clearFollowUps();
  }

  private drainFollowUpsIfQuiescent(): void {
    this.kernel.drainFollowUps(
      () => this.isQuiescent,
      (percept, deliveryMode) => this.ingest(percept, { deliveryMode }),
      this.opts.onFollowUpDrained
    );
  }

  deliver(
    percept: TPercept,
    opts?: { mode?: DuplexDeliveryMode; reason?: string; preserveFollowUps?: boolean }
  ): DuplexDeliverResult<TPercept> {
    return this.kernel.deliverIntent(percept, {
      mode: opts?.mode,
      reason: opts?.reason,
      preserveFollowUps: opts?.preserveFollowUps,
      isIdleFn: () => this.isQuiescent,
      preemptFn: (reason, preserveFollowUps) => this.preempt(reason, { preserveFollowUps }),
      ingestFn: (p, deliveryMode) => this.ingest(p, { deliveryMode }),
      onCoSpeak: this.opts.onCoSpeakDelivered,
      onSteer: this.opts.onSteerDelivered,
      onFollowUp: this.opts.onFollowUpDrained,
    });
  }

  coSpeak(percept: TPercept): DuplexDeliverResult<TPercept> {
    return this.deliver(percept, { mode: "co-speech" });
  }

  steer(
    percept: TPercept,
    reasonOrOpts: string | { reason?: string; preserveFollowUps?: boolean } = "steer"
  ): DuplexDeliverResult<TPercept> {
    if (typeof reasonOrOpts === "string") {
      return this.deliver(percept, { mode: "interrupt", reason: reasonOrOpts });
    }
    return this.deliver(percept, {
      mode: "interrupt",
      reason: reasonOrOpts.reason ?? "steer",
      preserveFollowUps: reasonOrOpts.preserveFollowUps,
    });
  }

  followUp(percept: TPercept): DuplexDeliverResult<TPercept> {
    return this.deliver(percept, { mode: "follow-up" });
  }

  ingest(
    percept: TPercept,
    opts?: { deliveryMode?: DuplexDeliveryMode }
  ): { accepted: boolean; percept: TPercept | null; droppedBy?: string } {
    const boundGen = this.kernel.generation;
    const deliveryMode = opts?.deliveryMode ?? "co-speech";
    const ctxFactory = (extName: string) =>
      this.createContext(this.kernel.epoch, boundGen, extName, deliveryMode);
    const filtered = this.kernel.runFilters(percept, ctxFactory);
    if (!filtered.accepted || filtered.percept === null) {
      return filtered;
    }
    this.kernel.emitTap("percept", filtered.percept, ctxFactory);
    return filtered;
  }

  feed(
    tokenDelta: string,
    opts?: { sourceEpoch?: number }
  ): StreamActionUpdate<TAction, TPreview>[] {
    if (opts?.sourceEpoch !== undefined && opts.sourceEpoch < this.kernel.epoch) {
      return [];
    }
    if (tokenDelta.length > 0) {
      this.kernel.streamActive = true;
      this.kernel.awaitingTurn = false;
    }
    const epoch = this.kernel.epoch;
    const parsedItems = this.parser.feed(tokenDelta, epoch);
    return this.routeParsed(parsedItems, epoch);
  }

  flush(): StreamActionUpdate<TAction, TPreview>[] {
    this.kernel.streamActive = false;
    this.kernel.awaitingTurn = false;
    const epoch = this.kernel.epoch;
    const out = this.routeParsed(this.parser.flush(epoch), epoch);
    this.drainFollowUpsIfQuiescent();
    return out;
  }

  ackMotor<TMeta = unknown>(
    ack: Omit<CoreMotorAck<TMeta>, "epoch"> & { epoch?: number }
  ): CoreMotorAck<TMeta> {
    const epoch = ack.epoch ?? this.kernel.epoch;
    const boundGen = this.kernel.generation;
    const fullAck: CoreMotorAck<TMeta> = {
      ...ack,
      epoch,
    };
    this.motorAckCount += 1;
    this.kernel.emitTap("motor_ack", fullAck, (extName) =>
      this.createContext(epoch, boundGen, extName)
    );
    return fullAck;
  }

  private routeParsed(
    items: Array<{
      update: StreamActionUpdate<TAction, TPreview>;
      spec?: CoreVerbSpec<TAction, any, TPreview, any>;
      params?: unknown;
    }>,
    epoch: number
  ): StreamActionUpdate<TAction, TPreview>[] {
    if (items.length === 0) return [];
    const accepted: StreamActionUpdate<TAction, TPreview>[] = [];
    const boundGen = this.kernel.generation;
    const ctxCache = new Map<string, CoreBusContext<TPercept, TAction, TPreview>>();
    const getExtCtx = (extName: string) => {
      let cached = ctxCache.get(extName);
      if (!cached) {
        cached = this.createContext(epoch, boundGen, extName);
        ctxCache.set(extName, cached);
      }
      return cached;
    };
    const blockedIds = new Set<string>();

    for (const item of items) {
      if (blockedIds.has(item.update.id)) continue;

      if (item.spec && !this.kernel.isVerbActive(item.spec.verb, item.spec.aliases)) {
        blockedIds.add(item.update.id);
        accepted.push({
          id: item.update.id,
          op: "cancelled",
          epoch,
          rawLine: item.update.rawLine,
          reason: `Verb "${item.spec.verb}" is inactive in current mode`,
        });
        continue;
      }

      const impulse: CoreImpulse<TAction, TPreview> = {
        epoch,
        seq: ++this.impulseSeq,
        update: item.update,
      };
      let effectiveParams = item.params;
      let skipExecute = false;

      const valveOut = this.kernel.runValves(impulse, getExtCtx, (nextCmd, reason, meta) => {
        if (impulse.update.action !== undefined) {
          const prevAction = impulse.update.action;
          impulse.rewrittenFrom = impulse.rewrittenFrom ?? prevAction;
          impulse.rewriteReason = reason;
          impulse.update = { ...impulse.update, action: nextCmd };
          if (meta?.params !== undefined) {
            effectiveParams = meta.params;
          } else if (effectiveParams === undefined || effectiveParams === prevAction) {
            effectiveParams = nextCmd;
          }
          if (typeof meta?.skipExecute === "boolean") {
            skipExecute = meta.skipExecute;
          } else if (didActionDiscriminantChange(prevAction, nextCmd)) {
            skipExecute = true;
          }
        }
      });

      if (valveOut.blockedReason !== undefined) {
        blockedIds.add(item.update.id);
        accepted.push({
          id: item.update.id,
          op: "cancelled",
          epoch,
          rawLine: item.update.rawLine,
          reason: valveOut.blockedReason,
        });
        if (valveOut.preempt) {
          this.preempt(valveOut.blockedReason);
          break;
        }
        continue;
      }

      accepted.push(impulse.update);
      this.kernel.emitTap("impulse", impulse, getExtCtx);

      if (impulse.update.op === "ready" && item.spec?.execute && !skipExecute) {
        const spec = item.spec;
        const execParams = effectiveParams ?? {};
        const boundEpoch = epoch;
        const boundGeneration = this.kernel.generation;
        const parentSignal = this.kernel.scopeSignal;
        const { signal, cleanup } = createLinkedExecutionSignal(parentSignal);
        const startMs = Date.now();
        let settled = false;
        const isInvocationStale = () =>
          parentSignal.aborted ||
          boundEpoch !== this.kernel.epoch ||
          boundGeneration !== this.kernel.generation;
        const ownerName = this.kernel.getVerbOwnerName(spec.verb);
        const baseCtx = this.createContext(boundEpoch, boundGeneration, ownerName);
        const scopedCtxFactory = (extName: string) =>
          this.createContext(boundEpoch, boundGeneration, extName);
        const effectCtx: CoreEffectContext<TPercept, TAction, TPreview> = Object.assign(
          baseCtx,
          {
            actionId: impulse.update.id,
            signal,
            isStale: isInvocationStale,
            emitProgress: (progress: TPercept, opts?: { injectPercept?: boolean }) => {
              if (settled || isInvocationStale()) {
                return { accepted: false, fenced: true };
              }
              let suppressed = false;
              let accepted = true;
              if (opts?.injectPercept) {
                const patched = this.kernel.runVerbResultMutators<
                  TPercept,
                  CoreVerbResultEvent<TPercept>
                >(
                  {
                    verb: spec.verb,
                    actionId: impulse.update.id,
                    epoch: boundEpoch,
                    params: execParams,
                    result: progress,
                    partial: true,
                    isError: false,
                  },
                  "result",
                  scopedCtxFactory
                );
                suppressed = patched.suppressed;
                if (!suppressed && patched.value !== undefined) {
                  accepted = baseCtx.injectPercept(patched.value).accepted;
                } else if (suppressed) {
                  accepted = false;
                }
              }
              this.kernel.emitTap(
                "effect",
                {
                  verb: spec.verb,
                  epoch: boundEpoch,
                  fenced: false,
                  durationMs: Math.max(0, Date.now() - startMs),
                  partial: true,
                  suppressed,
                },
                scopedCtxFactory
              );
              return { accepted, fenced: false };
            },
          }
        );
        const runEffect = async () => {
          if (effectCtx.isStale()) {
            settled = true;
            cleanup();
            this.kernel.endEffect();
            this.drainFollowUpsIfQuiescent();
            this.kernel.emitTap(
              "effect",
              { verb: spec.verb, epoch: boundEpoch, fenced: true, durationMs: 0 },
              scopedCtxFactory
            );
            return;
          }
          try {
            const feedback = await spec.execute!(execParams, effectCtx);
            settled = true;
            const fenced = effectCtx.isStale();
            let suppressed = false;
            if (!fenced && feedback !== undefined) {
              const patched = this.kernel.runVerbResultMutators<
                TPercept,
                CoreVerbResultEvent<TPercept>
              >(
                {
                  verb: spec.verb,
                  actionId: impulse.update.id,
                  epoch: boundEpoch,
                  params: execParams,
                  result: feedback as TPercept,
                  partial: false,
                  isError: false,
                },
                "result",
                scopedCtxFactory
              );
              suppressed = patched.suppressed;
              if (!suppressed && patched.value !== undefined) {
                effectCtx.injectPercept(patched.value);
              }
            }
            this.kernel.emitTap(
              "effect",
              {
                verb: spec.verb,
                epoch: boundEpoch,
                fenced,
                durationMs: Date.now() - startMs,
                suppressed: suppressed || undefined,
              },
              scopedCtxFactory
            );
          } catch (err: any) {
            settled = true;
            const errMsg = String(err?.message ?? err);
            const fenced = effectCtx.isStale();
            if (!fenced) {
              const recovered = this.kernel.runVerbResultMutators<
                TPercept,
                CoreVerbResultEvent<TPercept>
              >(
                {
                  verb: spec.verb,
                  actionId: impulse.update.id,
                  epoch: boundEpoch,
                  params: execParams,
                  result: undefined,
                  partial: false,
                  isError: true,
                  error: errMsg,
                },
                "result",
                scopedCtxFactory
              );
              if (!recovered.suppressed && recovered.value !== undefined) {
                effectCtx.injectPercept(recovered.value);
              }
            }
            this.kernel.emitTap(
              "effect",
              {
                verb: spec.verb,
                epoch: boundEpoch,
                fenced,
                durationMs: Date.now() - startMs,
                error: errMsg,
              },
              scopedCtxFactory
            );
          } finally {
            settled = true;
            cleanup();
            this.kernel.endEffect();
            this.drainFollowUpsIfQuiescent();
          }
        };
        this.kernel.scheduleVerbEffect(spec.verb, spec.executionMode, runEffect);
      }
    }

    if (accepted.length > 0) {
      this.opts.onActionUpdates?.(accepted, epoch);
    }
    return accepted;
  }

  preempt(
    reason: string,
    opts?: { preserveFollowUps?: boolean }
  ): CorePreemptEvent<TAction, TPreview, TPercept> {
    const { previousEpoch, epoch, discardedFollowUps } = this.kernel.advanceEpoch(reason, opts);
    const cancelledUpdates = this.parser.cancelInFlight(reason, epoch);
    const evt: CorePreemptEvent<TAction, TPreview, TPercept> = {
      epoch,
      previousEpoch,
      reason,
      cancelledUpdates,
      discardedFollowUps,
    };
    const boundGen = this.kernel.generation;
    const ctxFactory = (extName: string) => this.createContext(epoch, boundGen, extName);
    this.kernel.notifyPreempt(evt, ctxFactory);
    this.kernel.emitTap("preempt", evt, ctxFactory);
    if (cancelledUpdates.length > 0) {
      this.opts.onActionUpdates?.(cancelledUpdates, epoch);
    }
    return evt;
  }

  buildSystemPrompt(baseOverride?: string): string {
    let prompt = baseOverride ?? this.opts.basePrompt ?? "";
    const activeSpecs = [...this.verbSpecs.values()].filter((s) =>
      this.kernel.isVerbActive(s.verb, s.aliases)
    );
    if (activeSpecs.length > 0) {
      const lines = ["DSL VERBS (1 command per line, zero JSON):"];
      for (const s of activeSpecs) {
        lines.push(s.guideline ? `- \`${s.syntax}\` — ${s.guideline}` : `- \`${s.syntax}\``);
      }
      prompt = prompt ? `${prompt}\n\n${lines.join("\n")}` : lines.join("\n");
    }
    const boundGen = this.kernel.generation;
    return this.kernel.applyPromptMutators(prompt, (extName) =>
      this.createContext(this.kernel.epoch, boundGen, extName)
    );
  }

  buildEbnfGrammar(): string {
    const rules: Array<{ name: string; body: string }> = [];
    for (const s of this.verbSpecs.values()) {
      if (s.ebnfRule?.trim() && this.kernel.isVerbActive(s.verb, s.aliases)) {
        rules.push({
          name: `${s.verb.replace(/[^a-zA-Z0-9_]/g, "_")}_cmd`,
          body: s.ebnfRule.trim(),
        });
      }
    }
    if (rules.length === 0) return this.opts.baseEbnf ?? "";
    const alt = rules.map((r) => r.name).join(" | ");
    const defs = rules.map((r) => `${r.name} ::= ${r.body}`).join("\n");
    if (!this.opts.baseEbnf) {
      return `root ::= line ("\\n" line)* ("\\n")?\nline ::= ${alt}\n${defs}`;
    }
    return `${this.opts.baseEbnf.replace(/^(line ::= .+)$/m, `$1 | ${alt}`)}\n${defs}`;
  }

  diagnostics(): DuplexBusDiagnostics {
    return {
      ...this.kernel.stats(),
      seq: this.impulseSeq,
      motorAcks: this.motorAckCount,
      inFlightEffects: this.kernel.inFlightCount,
      followUpQueued: this.kernel.followUpQueueLength,
      quiescent: this.isQuiescent,
      verbs: [...this.verbSpecs.keys()],
      verbConflicts: this.kernel.getVerbConflicts(),
    };
  }
}
