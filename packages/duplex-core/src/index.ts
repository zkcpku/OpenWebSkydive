/**
 * `@openskydive/duplex-core` — Minimal, Domain-Agnostic Full-Duplex Agent Kernel
 *
 * Designed from first principles as the Full-Duplex counterpart to `@mariozechner/pi-agent-core`:
 *
 *   Half-Duplex (`pi` ReAct Loop):
 *     `while (hasToolCalls) { out = await llm(in); res = await runTools(out); }`
 *
 *   Full-Duplex (`DuplexBus` Sensory-Motor Bus):
 *     `S_in(t) ──► [onPercept Filters] ──► Omni Duplex Model ──► [PrefixVerbStreamParser] ──► [onImpulse Valves] ──► S_out(t)`
 *                                                    ▲                                                │
 *                                                    └────── epoch-fenced async verb feedback ────────┘
 *
 * Four Physical Laws of Full-Duplex Extensions:
 *   1. `onPercept` (`< 1 ms` sync afferent filter): transform or short-circuit incoming percepts (`return null`).
 *   2. `onImpulse` (`< 0.1 ms` ZERO-AWAIT efferent valve): `allow` | `block` | `rewrite` (Action Transmutation).
 *      Returning a `Promise` throws `TypeError` immediately so token generation never suffers backpressure.
 *   3. `tap` (`queueMicrotask` + fault-isolated side-channel): observe `percept` | `impulse` | `preempt` | `effect`
 *      with strictly 0 ms impact on the real-time stream.
 *   4. `epoch` (`Monotonic Causal Epoch`): `preempt()` atomically increments `epoch++`, cancelling partial lines
 *      and fencing stale tokens, stale async verb results, and stale `emitDsl` macro emissions.
 */

export type StreamStageOp = "begin" | "delta" | "ready" | "cancelled";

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
  /** Optional 1-token harmonic aliases (e.g. `["r"]`, `["c", "tap"]`). */
  aliases?: string[];
  /** Compact 1-line DSL syntax injected into prompt composition (`e.g. "pin X,Y : <note>"`). */
  syntax: string;
  /** Optional 1-sentence behavioral rule for the model. */
  guideline?: string;
  /** Optional EBNF rule body for constrained decoding (`XGrammar` / `Outlines`). */
  ebnfRule?: string;
  /** Pre-newline speculative target extractor (`op: "begin"` emitted BEFORE `\n` arrives). */
  preview?: (partialArgs: string) => TPreview | null;
  /** Pre-newline streaming delta extractor (`op: "delta"` emitted character-by-character). */
  streamingDelta?: boolean;
  /** Synchronous `< 0.05 ms` line parser invoked on `\n`. */
  parse: (rawArgs: string, rawLine: string) => { action: TAction; params?: TParams; preview?: TPreview } | null;
  /** Optional non-blocking side-effect / sensory feedback handler (automatically epoch-fenced). */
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
  | { action: "rewrite"; command: TAction; reason?: string };

export interface CorePreemptEvent<TAction, TPreview = unknown> {
  epoch: number;
  previousEpoch: number;
  reason: string;
  cancelledUpdates: StreamActionUpdate<TAction, TPreview>[];
}

export interface CoreEffectResult {
  verb: string;
  epoch: number;
  fenced: boolean;
  durationMs: number;
  error?: string;
}

export interface CoreTapMap<TPercept, TAction, TPreview = unknown> {
  percept: TPercept;
  impulse: CoreImpulse<TAction, TPreview>;
  preempt: CorePreemptEvent<TAction, TPreview>;
  effect: CoreEffectResult;
}

export type CoreTapChannel = keyof CoreTapMap<any, any, any>;

export interface CoreBusContext<TPercept, TAction, TPreview = unknown> {
  readonly epoch: number;
  readonly state: Map<string, unknown>;
  preempt: (reason: string) => CorePreemptEvent<TAction, TPreview>;
  injectPercept: (percept: TPercept, opts?: { allowAcrossEpochs?: boolean }) => {
    accepted: boolean;
    fenced: boolean;
  };
  emitDsl: (dslScript: string) => StreamActionUpdate<TAction, TPreview>[];
}

export interface CoreEffectContext<TPercept, TAction, TPreview = unknown>
  extends CoreBusContext<TPercept, TAction, TPreview> {
  readonly actionId: string;
  isStale: () => boolean;
}

export interface CoreExtensionAPI<TPercept, TAction, TPreview = unknown> {
  name: (extensionName: string) => void;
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
  tap: <K extends CoreTapChannel>(
    channel: K,
    observer: (
      payload: CoreTapMap<TPercept, TAction, TPreview>[K],
      ctx: CoreBusContext<TPercept, TAction, TPreview>
    ) => void | Promise<void>
  ) => void;
  registerVerb: <TParams = Record<string, unknown>>(
    spec: CoreVerbSpec<TAction, TPercept, TPreview, TParams>
  ) => void;
  onPrompt: (
    mutator: (prompt: string, ctx: CoreBusContext<TPercept, TAction, TPreview>) => string
  ) => void;
  onPreempt: (
    listener: (
      evt: CorePreemptEvent<TAction, TPreview>,
      ctx: CoreBusContext<TPercept, TAction, TPreview>
    ) => void
  ) => void;
}

export type CoreExtension<TPercept, TAction, TPreview = unknown> = (
  bus: CoreExtensionAPI<TPercept, TAction, TPreview>
) => void;

export function defineCoreExtension<TPercept, TAction, TPreview = unknown>(
  ext: CoreExtension<TPercept, TAction, TPreview>
): CoreExtension<TPercept, TAction, TPreview> {
  return ext;
}

function nowMicros(): number {
  return typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now() * 1000
    : Date.now() * 1000;
}

function splitVerbHead(trimmed: string): { verbLower: string; rawArgs: string } {
  const len = trimmed.length;
  let i = 0;
  while (i < len) {
    const c = trimmed.charCodeAt(i);
    if (c === 32 || c === 9 || c === 58) break;
    i++;
  }
  const verbLower = trimmed.slice(0, i).toLowerCase();
  let j = i;
  while (j < len && (trimmed.charCodeAt(j) === 32 || trimmed.charCodeAt(j) === 9)) j++;
  if (j < len && trimmed.charCodeAt(j) === 58) {
    j++;
    while (j < len && (trimmed.charCodeAt(j) === 32 || trimmed.charCodeAt(j) === 9)) j++;
  }
  return { verbLower, rawArgs: trimmed.slice(j) };
}

/** O(1) max-6-char tail check for partial `<think>` prefix across chunk boundaries (zero allocation when no `<` in tail). */
function trailingThinkPrefixLen(str: string, tag: string): number {
  const maxCheck = Math.min(str.length, tag.length - 1);
  for (let len = maxCheck; len >= 1; len--) {
    if (str.charCodeAt(str.length - len) === 60 && tag.startsWith(str.slice(str.length - len))) {
      return len;
    }
  }
  return 0;
}

/**
 * Domain-agnostic `O(1)` verb-indexed incremental DSL stream parser.
 * Strips `<think>...</think>` blocks on the fly (even split byte-by-byte across chunks)
 * and emits `begin` / `delta` / `ready` / `cancelled`.
 */
export class PrefixVerbStreamParser<TAction, TPreview = unknown> {
  private readonly verbs = new Map<string, CoreVerbSpec<TAction, any, TPreview, any>>();
  private lineBuf = "";
  private openTagHoldBuf = "";
  private thinkBuf = "";
  private activeId: string | null = null;
  private emittedDeltaLen = 0;
  private insideThink = false;
  private seq = 0;
  private readonly idPrefix: string;

  constructor(idPrefix = "act") {
    this.idPrefix = idPrefix;
  }

  /** Creates an isolated stream parser sharing the registered verb lookup table (for concurrent `emitDsl`). */
  fork(idPrefix: string): PrefixVerbStreamParser<TAction, TPreview> {
    const child = new PrefixVerbStreamParser<TAction, TPreview>(idPrefix);
    for (const [k, v] of this.verbs.entries()) {
      child.verbs.set(k, v);
    }
    return child;
  }

  registerVerb(spec: CoreVerbSpec<TAction, any, TPreview, any>): void {
    const primary = spec.verb.trim().toLowerCase();
    this.verbs.set(primary, spec);
    if (spec.aliases) {
      for (const alias of spec.aliases) {
        this.verbs.set(alias.trim().toLowerCase(), spec);
      }
    }
  }

  clearVerbs(): void {
    this.verbs.clear();
  }

  parseLine(
    rawLine: string
  ): {
    spec: CoreVerbSpec<TAction, any, TPreview, any>;
    action: TAction;
    params?: unknown;
    preview?: TPreview;
  } | null {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.charCodeAt(0) === 35) return null; // '#' comment
    const { verbLower, rawArgs } = splitVerbHead(trimmed);
    const spec = this.verbs.get(verbLower);
    if (!spec) return null;
    const parsed = spec.parse(rawArgs, rawLine);
    if (!parsed) return null;
    return { spec, ...parsed };
  }

  feed(
    chunk: string,
    epoch: number
  ): Array<{
    update: StreamActionUpdate<TAction, TPreview>;
    spec?: CoreVerbSpec<TAction, any, TPreview, any>;
    params?: unknown;
  }> {
    const out: Array<{
      update: StreamActionUpdate<TAction, TPreview>;
      spec?: CoreVerbSpec<TAction, any, TPreview, any>;
      params?: unknown;
    }> = [];
    if (!chunk) return out;

    let rem = this.openTagHoldBuf ? this.openTagHoldBuf + chunk : chunk;
    this.openTagHoldBuf = "";
    while (rem.length > 0) {
      if (this.insideThink) {
        const combined = this.thinkBuf ? this.thinkBuf + rem : rem;
        const closeIdx = combined.indexOf("</think>");
        if (closeIdx === -1) {
          const holdLen = trailingThinkPrefixLen(combined, "</think>");
          this.thinkBuf = holdLen > 0 ? combined.slice(combined.length - holdLen) : "";
          return out;
        }
        this.thinkBuf = "";
        this.insideThink = false;
        rem = combined.slice(closeIdx + 8);
        continue;
      }
      const openIdx = rem.indexOf("<think>");
      if (openIdx !== -1) {
        if (openIdx > 0) {
          out.push(...this.consumeClean(rem.slice(0, openIdx), epoch));
        }
        this.insideThink = true;
        this.thinkBuf = "";
        rem = rem.slice(openIdx + 7);
        continue;
      }
      const holdLen = trailingThinkPrefixLen(rem, "<think>");
      if (holdLen > 0) {
        this.openTagHoldBuf = rem.slice(rem.length - holdLen);
        rem = rem.slice(0, rem.length - holdLen);
        if (!rem) break;
      }
      out.push(...this.consumeClean(rem, epoch));
      rem = "";
    }
    return out;
  }

  private consumeClean(
    text: string,
    epoch: number
  ): Array<{
    update: StreamActionUpdate<TAction, TPreview>;
    spec?: CoreVerbSpec<TAction, any, TPreview, any>;
    params?: unknown;
  }> {
    const out: Array<{
      update: StreamActionUpdate<TAction, TPreview>;
      spec?: CoreVerbSpec<TAction, any, TPreview, any>;
      params?: unknown;
    }> = [];

    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (ch === "\n") {
        const pre = this.trySpeculative(epoch);
        if (pre) out.push(...pre);
        const raw = this.lineBuf.endsWith("\r") ? this.lineBuf.slice(0, -1) : this.lineBuf;
        const trimmed = raw.trim();
        const id = this.activeId ?? `${this.idPrefix}_${++this.seq}`;
        const parsed = trimmed ? this.parseLine(raw) : null;
        if (parsed) {
          if (!this.activeId) {
            out.push({
              update: { id, op: "begin", epoch, rawLine: trimmed, preview: parsed.preview },
            });
          }
          out.push({
            update: {
              id,
              op: "ready",
              epoch,
              rawLine: trimmed,
              preview: parsed.preview,
              action: parsed.action,
            },
            spec: parsed.spec,
            params: parsed.params,
          });
        } else if (this.activeId) {
          out.push({
            update: {
              id: this.activeId,
              op: "cancelled",
              epoch,
              rawLine: trimmed,
              reason: "Unrecognized DSL line",
            },
          });
        }
        this.lineBuf = "";
        this.activeId = null;
        this.emittedDeltaLen = 0;
        continue;
      }

      this.lineBuf += ch;
    }

    if (this.lineBuf.length > 0) {
      const specUpdates = this.trySpeculative(epoch);
      if (specUpdates) out.push(...specUpdates);
    }
    return out;
  }

  private trySpeculative(
    epoch: number
  ): Array<{ update: StreamActionUpdate<TAction, TPreview> }> | null {
    const leading = this.lineBuf.trimStart();
    if (leading.length < 2) return null;
    const { verbLower, rawArgs } = splitVerbHead(leading);
    if (!rawArgs && !leading.endsWith(" ")) return null;
    const spec = this.verbs.get(verbLower);
    if (!spec) return null;

    if (spec.streamingDelta) {
      const out: Array<{ update: StreamActionUpdate<TAction, TPreview> }> = [];
      if (!this.activeId) {
        this.activeId = `${this.idPrefix}_${++this.seq}`;
        out.push({ update: { id: this.activeId, op: "begin", epoch } });
      }
      if (rawArgs.length > this.emittedDeltaLen) {
        const delta = rawArgs.slice(this.emittedDeltaLen);
        this.emittedDeltaLen = rawArgs.length;
        out.push({ update: { id: this.activeId, op: "delta", epoch, delta } });
      }
      return out.length > 0 ? out : null;
    }

    if (!this.activeId && spec.preview && rawArgs) {
      const pt = spec.preview(rawArgs);
      if (pt !== null && pt !== undefined) {
        this.activeId = `${this.idPrefix}_${++this.seq}`;
        return [{ update: { id: this.activeId, op: "begin", epoch, preview: pt } }];
      }
    }
    return null;
  }

  flush(epoch: number) {
    if (this.openTagHoldBuf) {
      this.lineBuf += this.openTagHoldBuf;
      this.openTagHoldBuf = "";
    }
    this.thinkBuf = "";
    this.insideThink = false;
    return this.lineBuf.trim() ? this.consumeClean("\n", epoch) : [];
  }

  cancelInFlight(reason: string, epoch: number): StreamActionUpdate<TAction, TPreview>[] {
    const out: StreamActionUpdate<TAction, TPreview>[] = [];
    if (this.activeId) {
      out.push({
        id: this.activeId,
        op: "cancelled",
        epoch,
        rawLine: this.lineBuf.trim(),
        reason,
      });
    }
    this.lineBuf = "";
    this.openTagHoldBuf = "";
    this.thinkBuf = "";
    this.activeId = null;
    this.emittedDeltaLen = 0;
    this.insideThink = false;
    return out;
  }
}

export interface DuplexBusOptions<TPercept, TAction, TPreview = unknown> {
  idPrefix?: string;
  basePrompt?: string;
  baseEbnf?: string;
  extensions?: CoreExtension<TPercept, TAction, TPreview>[];
  onActionUpdates?: (updates: StreamActionUpdate<TAction, TPreview>[], epoch: number) => void;
  onTapError?: (channel: CoreTapChannel, error: unknown, extensionName: string) => void;
}

export interface DuplexBusDiagnostics {
  epoch: number;
  seq: number;
  extensions: string[];
  verbs: string[];
  valveCalls: number;
  meanValveUs: number;
  maxValveUs: number;
  tapErrors: number;
}

/**
 * Domain-agnostic Full-Duplex Sensory-Motor Bus (`DuplexBus<TPercept, TAction, TPreview>`).
 */
export class DuplexBus<TPercept, TAction, TPreview = unknown> {
  private currentEpoch = 1;
  private impulseSeq = 0;
  private macroSeq = 0;
  readonly state = new Map<string, unknown>();
  readonly parser: PrefixVerbStreamParser<TAction, TPreview>;
  private readonly opts: DuplexBusOptions<TPercept, TAction, TPreview>;

  private extensionNames: string[] = [];
  private filters: Array<{
    ext: string;
    fn: (
      p: TPercept,
      ctx: CoreBusContext<TPercept, TAction, TPreview>
    ) => TPercept | null | undefined;
  }> = [];
  private valves: Array<{
    ext: string;
    fn: (
      imp: CoreImpulse<TAction, TPreview>,
      ctx: CoreBusContext<TPercept, TAction, TPreview>
    ) => CoreValveDecision<TAction>;
  }> = [];
  private taps: Array<{ ext: string; channel: CoreTapChannel; fn: (p: any, ctx: any) => any }> = [];
  private verbSpecs = new Map<string, CoreVerbSpec<TAction, TPercept, TPreview, any>>();
  private promptMutators: Array<{
    ext: string;
    fn: (prompt: string, ctx: CoreBusContext<TPercept, TAction, TPreview>) => string;
  }> = [];
  private preemptListeners: Array<{
    ext: string;
    fn: (
      evt: CorePreemptEvent<TAction, TPreview>,
      ctx: CoreBusContext<TPercept, TAction, TPreview>
    ) => void;
  }> = [];

  private valveCalls = 0;
  private totalValveUs = 0;
  private maxValveUs = 0;
  private tapErrors = 0;

  constructor(opts: DuplexBusOptions<TPercept, TAction, TPreview> = {}) {
    this.opts = opts;
    this.parser = new PrefixVerbStreamParser<TAction, TPreview>(opts.idPrefix ?? "act");
    if (opts.extensions) {
      for (const ext of opts.extensions) this.use(ext);
    }
  }

  get epoch(): number {
    return this.currentEpoch;
  }

  use(ext: CoreExtension<TPercept, TAction, TPreview>, fallbackName?: string): this {
    let extName = fallbackName || ext.name || `ext_${this.extensionNames.length + 1}`;
    ext({
      name: (n) => {
        if (n.trim()) extName = n.trim();
      },
      onPercept: (fn) => this.filters.push({ ext: extName, fn }),
      onImpulse: (fn) => this.valves.push({ ext: extName, fn }),
      tap: (channel, fn) => this.taps.push({ ext: extName, channel, fn }),
      registerVerb: (spec) => {
        this.verbSpecs.set(spec.verb.trim().toLowerCase(), spec);
        this.parser.registerVerb(spec);
      },
      onPrompt: (fn) => this.promptMutators.push({ ext: extName, fn }),
      onPreempt: (fn) => this.preemptListeners.push({ ext: extName, fn }),
    });
    this.extensionNames.push(extName);
    return this;
  }

  reloadExtensions(extensions: CoreExtension<TPercept, TAction, TPreview>[]): this {
    this.extensionNames = [];
    this.filters = [];
    this.valves = [];
    this.taps = [];
    this.verbSpecs.clear();
    this.parser.clearVerbs();
    this.promptMutators = [];
    this.preemptListeners = [];
    for (const ext of extensions) this.use(ext);
    return this;
  }

  private createContext(boundEpoch: number): CoreBusContext<TPercept, TAction, TPreview> {
    return {
      epoch: boundEpoch,
      state: this.state,
      preempt: (reason) => this.preempt(reason),
      injectPercept: (percept, opts) => {
        if (!opts?.allowAcrossEpochs && boundEpoch !== this.currentEpoch) {
          return { accepted: false, fenced: true };
        }
        const res = this.ingest(percept);
        return { accepted: res.accepted, fenced: false };
      },
      emitDsl: (dslScript) => {
        if (boundEpoch !== this.currentEpoch) return [];
        return this.emitDsl(dslScript, { sourceEpoch: boundEpoch });
      },
    };
  }

  /**
   * Parses and dispatches a DSL script onto `S_out(t)` using an isolated macro parser
   * so concurrent async `ctx.emitDsl()` calls never collide with an in-flight partial
   * line on `this.parser`, while still passing every action through `onImpulse` valves.
   */
  emitDsl(
    dslScript: string,
    opts?: { sourceEpoch?: number }
  ): StreamActionUpdate<TAction, TPreview>[] {
    if (opts?.sourceEpoch !== undefined && opts.sourceEpoch < this.currentEpoch) {
      return [];
    }
    const epoch = this.currentEpoch;
    const macroParser = this.parser.fork(`${this.opts.idPrefix ?? "act"}_ext_${++this.macroSeq}`);
    const normalized = dslScript.endsWith("\n") ? dslScript : `${dslScript}\n`;
    const parsedItems = [...macroParser.feed(normalized, epoch), ...macroParser.flush(epoch)];
    return this.routeParsed(parsedItems, epoch);
  }

  private emitTap<K extends CoreTapChannel>(
    channel: K,
    payload: CoreTapMap<TPercept, TAction, TPreview>[K],
    epoch: number
  ): void {
    const matched = this.taps.filter((t) => t.channel === channel);
    if (matched.length === 0) return;
    const ctx = this.createContext(epoch);
    for (const entry of matched) {
      queueMicrotask(() => {
        try {
          const out = entry.fn(payload, ctx);
          if (out && typeof (out as Promise<void>).catch === "function") {
            (out as Promise<void>).catch((err) => {
              this.tapErrors += 1;
              this.opts.onTapError?.(channel, err, entry.ext);
            });
          }
        } catch (err) {
          this.tapErrors += 1;
          this.opts.onTapError?.(channel, err, entry.ext);
        }
      });
    }
  }

  ingest(percept: TPercept): { accepted: boolean; percept: TPercept | null; droppedBy?: string } {
    const epoch = this.currentEpoch;
    const ctx = this.createContext(epoch);
    let cur: TPercept | null = percept;
    for (const f of this.filters) {
      const next = f.fn(cur, ctx);
      if (next === null) return { accepted: false, percept: null, droppedBy: f.ext };
      if (next !== undefined) cur = next;
    }
    this.emitTap("percept", cur, epoch);
    return { accepted: true, percept: cur };
  }

  feed(
    tokenDelta: string,
    opts?: { sourceEpoch?: number }
  ): StreamActionUpdate<TAction, TPreview>[] {
    if (opts?.sourceEpoch !== undefined && opts.sourceEpoch < this.currentEpoch) {
      return [];
    }
    const epoch = this.currentEpoch;
    const parsedItems = this.parser.feed(tokenDelta, epoch);
    return this.routeParsed(parsedItems, epoch);
  }

  flush(): StreamActionUpdate<TAction, TPreview>[] {
    const epoch = this.currentEpoch;
    return this.routeParsed(this.parser.flush(epoch), epoch);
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
    const ctx = this.createContext(epoch);
    const blockedIds = new Set<string>();

    for (const item of items) {
      if (blockedIds.has(item.update.id)) continue;
      const impulse: CoreImpulse<TAction, TPreview> = {
        epoch,
        seq: ++this.impulseSeq,
        update: item.update,
      };
      let dropped = false;
      let preemptReason: string | null = null;

      for (const valve of this.valves) {
        const t0 = nowMicros();
        const decision = valve.fn(impulse, ctx);
        if (decision && typeof (decision as unknown as Promise<unknown>).then === "function") {
          throw new TypeError(
            `Duplex ImpulseValve "${valve.ext}" returned a Promise. Efferent valves MUST be synchronous (< 0.1ms); rewrite risky actions into temporal confirmations or use bus.tap().`
          );
        }
        const us = Math.max(0, nowMicros() - t0);
        this.valveCalls += 1;
        this.totalValveUs += us;
        if (us > this.maxValveUs) this.maxValveUs = us;

        if (!decision || decision.action === "allow") continue;
        if (decision.action === "block") {
          blockedIds.add(item.update.id);
          accepted.push({
            id: item.update.id,
            op: "cancelled",
            epoch,
            rawLine: item.update.rawLine,
            reason: decision.reason,
          });
          if (decision.preempt) preemptReason = decision.reason;
          dropped = true;
          break;
        }
        if (decision.action === "rewrite" && impulse.update.action !== undefined) {
          impulse.rewrittenFrom = impulse.rewrittenFrom ?? impulse.update.action;
          impulse.rewriteReason = decision.reason;
          impulse.update = { ...impulse.update, action: decision.command };
        }
      }

      if (preemptReason) {
        this.preempt(preemptReason);
        break;
      }
      if (dropped) continue;

      accepted.push(impulse.update);
      this.emitTap("impulse", impulse, epoch);

      if (impulse.update.op === "ready" && item.spec?.execute) {
        const spec = item.spec;
        const boundEpoch = epoch;
        const startMs = Date.now();
        const effectCtx: CoreEffectContext<TPercept, TAction, TPreview> = {
          ...this.createContext(boundEpoch),
          actionId: impulse.update.id,
          isStale: () => boundEpoch !== this.currentEpoch,
        };
        queueMicrotask(async () => {
          try {
            const feedback = await spec.execute!(item.params ?? {}, effectCtx);
            const fenced = effectCtx.isStale();
            if (!fenced && feedback !== undefined) {
              effectCtx.injectPercept(feedback as TPercept);
            }
            this.emitTap(
              "effect",
              { verb: spec.verb, epoch: boundEpoch, fenced, durationMs: Date.now() - startMs },
              boundEpoch
            );
          } catch (err: any) {
            this.emitTap(
              "effect",
              {
                verb: spec.verb,
                epoch: boundEpoch,
                fenced: effectCtx.isStale(),
                durationMs: Date.now() - startMs,
                error: String(err?.message ?? err),
              },
              boundEpoch
            );
          }
        });
      }
    }

    if (accepted.length > 0) {
      this.opts.onActionUpdates?.(accepted, epoch);
    }
    return accepted;
  }

  preempt(reason: string): CorePreemptEvent<TAction, TPreview> {
    const previousEpoch = this.currentEpoch;
    this.currentEpoch += 1;
    const cancelledUpdates = this.parser.cancelInFlight(reason, this.currentEpoch);
    const evt: CorePreemptEvent<TAction, TPreview> = {
      epoch: this.currentEpoch,
      previousEpoch,
      reason,
      cancelledUpdates,
    };
    const ctx = this.createContext(this.currentEpoch);
    for (const l of this.preemptListeners) l.fn(evt, ctx);
    this.emitTap("preempt", evt, this.currentEpoch);
    if (cancelledUpdates.length > 0) {
      this.opts.onActionUpdates?.(cancelledUpdates, this.currentEpoch);
    }
    return evt;
  }

  buildSystemPrompt(baseOverride?: string): string {
    let prompt = baseOverride ?? this.opts.basePrompt ?? "";
    if (this.verbSpecs.size > 0) {
      const lines = ["DSL VERBS (1 command per line, zero JSON):"];
      for (const s of this.verbSpecs.values()) {
        lines.push(s.guideline ? `- \`${s.syntax}\` — ${s.guideline}` : `- \`${s.syntax}\``);
      }
      prompt = prompt ? `${prompt}\n\n${lines.join("\n")}` : lines.join("\n");
    }
    const ctx = this.createContext(this.currentEpoch);
    for (const m of this.promptMutators) prompt = m.fn(prompt, ctx);
    return prompt;
  }

  buildEbnfGrammar(): string {
    const rules: Array<{ name: string; body: string }> = [];
    for (const s of this.verbSpecs.values()) {
      if (s.ebnfRule?.trim()) {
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
      epoch: this.currentEpoch,
      seq: this.impulseSeq,
      extensions: [...this.extensionNames],
      verbs: [...this.verbSpecs.keys()],
      valveCalls: this.valveCalls,
      meanValveUs:
        this.valveCalls > 0 ? Number((this.totalValveUs / this.valveCalls).toFixed(2)) : 0,
      maxValveUs: Number(this.maxValveUs.toFixed(2)),
      tapErrors: this.tapErrors,
    };
  }
}
