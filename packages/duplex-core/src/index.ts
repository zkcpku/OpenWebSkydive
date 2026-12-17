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
  /**
   * Concurrency mode for async `execute` (`pi` `AgentTool.executionMode` counterpart):
   * - `"parallel"` (default): zero head-of-line blocking across consecutive verb lines.
   * - `"sequential"`: queues async executions in strict arrival order and skips queued items in 0 ms on preempt/reload.
   */
  executionMode?: VerbExecutionMode;
  /** Optional non-blocking side-effect / sensory feedback handler (automatically epoch-fenced & AbortSignal-linked). */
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
       * discriminant (`kind` / `type` / `verb`) changed (e.g. Action Transmutation `run -> confirm_cmd`),
       * and keeps `spec.execute` when clamping parameters of the same verb (`reach -> reach`).
       */
      skipExecute?: boolean;
    };

export interface CorePreemptEvent<TAction, TPreview = unknown, TPercept = unknown> {
  epoch: number;
  previousEpoch: number;
  reason: string;
  cancelledUpdates: StreamActionUpdate<TAction, TPreview>[];
  /** Queued `followUp` payloads discarded by this abort (`pi` `harness-v2` abort payload recovery parity). */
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
  /** Whether an interactive host UI (e.g. Chrome MV3 SidePanel) is attached (`false` in headless/CLI/MCP modes, `pi` `ctx.hasUI` counterpart). */
  readonly hasUI: boolean;
  /** Non-blocking host notification (`0 ms`, safe no-op in headless mode, `pi` `ctx.ui.notify` counterpart). */
  notify: (message: string, level?: DuplexUILevel) => void;
  /** Keyed status indicator allowing multiple extensions to coexist cleanly (`pi` `ctx.ui.setStatus` counterpart). Pass `undefined` to clear. */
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
 * Full-Duplex Intent Delivery Triad (contrasting with half-duplex `pi` `steer()` / `followUp()`):
 * - `"co-speech"`: simultaneous injection onto `S_in(t)` while `S_out(t)` keeps streaming (zero preempt, zero turn wait).
 * - `"interrupt"`: `0 ms` causal `epoch++` preempt + immediate corrective injection (clears pending follow-ups).
 * - `"follow-up"`: queues until `S_out(t)` reaches quiescence (`flush()` + zero in-flight verb effects), or runs immediately if already quiescent.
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
  /** Live continuous-time phase indicator: `true` when no token stream, pending turn, partial line, or async verb is active. */
  readonly isQuiescent: boolean;
  /** Intent delivery mode of the active percept (`"co-speech" | "interrupt" | "follow-up"`, `pi` `streamingBehavior` counterpart). */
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
  /** Simultaneous co-speech percept injection onto `S_in(t)` without interrupting `S_out(t)` (`0 ms` zero-preempt). */
  coSpeak: (percept: TPercept) => DuplexDeliverResult<TPercept>;
  /** Corrective `0 ms` preempt (`epoch++`) + immediate percept injection (`pi` `deliverAs: "steer"` counterpart). */
  steer: (percept: TPercept, reason?: string) => DuplexDeliverResult<TPercept>;
  /** Queues percept until `S_out(t)` reaches quiescence, or delivers immediately if idle (`pi` `deliverAs: "followUp"` counterpart). */
  followUp: (percept: TPercept) => DuplexDeliverResult<TPercept>;
  emitDsl: (dslScript: string) => StreamActionUpdate<TAction, TPreview>[];
  /** Appends an immutable event-sourced state record without entering the LLM context (`pi.appendEntry` counterpart). */
  appendEntry: <TData = unknown>(customType: string, data: TData) => DuplexJournalEntry<TData>;
  /** Reads persisted event-sourced entries for replay across `/reload` or session restore (`pi` `sessionManager.getEntries` counterpart). */
  getEntries: <TData = unknown>(customType?: string) => DuplexJournalEntry<TData>[];
  /** Reads a CLI or runtime extension flag value (`pi.getFlag` counterpart). */
  getFlag: (name: string) => DuplexFlagValue | undefined;
  /** Restricts active verb vocabulary across EBNF logit grammar, prompt, & stream (`null` restores all). */
  setActiveVerbs: (verbs: readonly string[] | null) => void;
  getActiveVerbs: () => string[] | null;
  /** Dynamically registers a new verb at runtime (`pi` `dynamic-tools.ts` counterpart), emitting `"verbs:registered"`. */
  registerVerb: <TParams = Record<string, unknown>>(
    spec: CoreVerbSpec<TAction, TPercept, TPreview, TParams>
  ) => void;
}

export interface CoreEffectContext<TPercept, TAction, TPreview = unknown>
  extends CoreBusContext<TPercept, TAction, TPreview> {
  readonly actionId: string;
  /** Zero-latency `AbortSignal` aborted immediately when `preempt()` (`epoch++`) or `/reload` (`generation++`) fires. */
  readonly signal: AbortSignal;
  isStale: () => boolean;
  /**
   * Streams partial execution progress (`pi` `AgentToolUpdateCallback` / `onUpdate` counterpart).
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

export interface CoreExtensionAPI<TPercept, TAction, TPreview = unknown> {
  name: (extensionName: string) => void;
  /** Reload-safe inter-extension pub/sub bus (`pi.events` counterpart). */
  readonly events: DuplexEventBus;
  /** Mode-adaptive non-blocking UI facade (`pi` `ctx.ui` counterpart). */
  readonly ui: DuplexUIFacade;
  /** Appends an event-sourced record that survives `/reload` without entering model context (`pi.appendEntry` counterpart). */
  appendEntry: <TData = unknown>(customType: string, data: TData) => DuplexJournalEntry<TData>;
  /** Reads persisted event-sourced records during mount or `/reload` (`pi` `getEntries` counterpart). */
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
  /**
   * Sequential post-execution verb result patch/redaction chain (`pi` `afterToolCall` / `tool_result` counterpart).
   * Return modified `TPercept` to transform feedback, `null` to suppress injection, or `undefined` to keep unchanged.
   */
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
  /** Restricts active verb vocabulary across EBNF logit grammar, prompt, & stream (`pi.setActiveTools` counterpart). */
  setActiveVerbs: (verbs: readonly string[] | null) => void;
  getActiveVerbs: () => string[] | null;
  onPrompt: (
    mutator: (prompt: string, ctx: CoreBusContext<TPercept, TAction, TPreview>) => string
  ) => void;
  /**
   * Zero-await outbound model wire projection (`pi` `context` + `before_provider_payload` counterpart).
   * Sequentially transforms or suppresses (`return null`) outbound model packets in `< 0.5 ms` without mutating
   * persistent VFS or event-sourced journal state. Returning a `Promise` throws `TypeError`.
   */
  onModelPayload: <TPayload = Record<string, unknown>>(
    mutator: (
      payload: TPayload,
      ctx: CoreBusContext<TPercept, TAction, TPreview>
    ) => TPayload | null | void | undefined
  ) => void;
  /** Zero-blocking sliding-window compaction hook (`pi` `session_before_compact` counterpart without stream stall). */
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
  /** Teardown hook invoked in LIFO order on `/reload` (`reloadExtensions`) or `dispose()` (`pi` `session_shutdown` counterpart). */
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

function nowMicros(): number {
  return typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now() * 1000
    : Date.now() * 1000;
}

function splitVerbHead(
  trimmed: string,
  verbs?: ReadonlyMap<string, unknown>
): { verbLower: string; rawArgs: string } {
  const len = trimmed.length;
  let i = 0;
  while (i < len) {
    const c = trimmed.charCodeAt(i);
    if (c === 32 || c === 9 || c === 58) break;
    i++;
  }
  const tokenLower = trimmed.slice(0, i).toLowerCase();
  if (!verbs || verbs.has(tokenLower)) {
    let j = i;
    while (j < len && (trimmed.charCodeAt(j) === 32 || trimmed.charCodeAt(j) === 9)) j++;
    if (j < len && trimmed.charCodeAt(j) === 58) {
      j++;
      while (j < len && (trimmed.charCodeAt(j) === 32 || trimmed.charCodeAt(j) === 9)) j++;
    }
    return { verbLower: tokenLower, rawArgs: trimmed.slice(j) };
  }

  // Spaceless 1-token harmonic verb + numeric coordinate fast path (e.g. `r420,180`, `m-12,8`)
  let k = 0;
  while (k < i) {
    const ch = tokenLower.charCodeAt(k);
    if ((ch >= 97 && ch <= 122) || ch === 95) k++;
    else break;
  }
  if (k > 0 && k < i) {
    const nextCode = trimmed.charCodeAt(k);
    if ((nextCode >= 48 && nextCode <= 57) || nextCode === 43 || nextCode === 45) {
      const alphaVerb = tokenLower.slice(0, k);
      if (verbs.has(alphaVerb)) {
        return { verbLower: alphaVerb, rawArgs: trimmed.slice(k) };
      }
    }
  }

  let j = i;
  while (j < len && (trimmed.charCodeAt(j) === 32 || trimmed.charCodeAt(j) === 9)) j++;
  if (j < len && trimmed.charCodeAt(j) === 58) {
    j++;
    while (j < len && (trimmed.charCodeAt(j) === 32 || trimmed.charCodeAt(j) === 9)) j++;
  }
  return { verbLower: tokenLower, rawArgs: trimmed.slice(j) };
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

  get hasPendingLine(): boolean {
    return this.insideThink || this.openTagHoldBuf.length > 0 || this.lineBuf.trim().length > 0;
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
    const { verbLower, rawArgs } = splitVerbHead(trimmed, this.verbs);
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
      update: StreamActionUpdate<TAction, any>;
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
      if (rem.includes("<")) {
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

    let cursor = 0;
    while (cursor < text.length) {
      const nlIdx = text.indexOf("\n", cursor);
      if (nlIdx === -1) {
        this.lineBuf += cursor === 0 ? text : text.slice(cursor);
        break;
      }
      if (nlIdx > cursor) {
        this.lineBuf += text.slice(cursor, nlIdx);
      }
      if (this.lineBuf.length > 0 && this.lineBuf.charCodeAt(this.lineBuf.length - 1) === 13) {
        this.lineBuf = this.lineBuf.slice(0, -1);
      }
      const pre = this.trySpeculative(epoch, true);
      if (pre) out.push(...pre);
      const raw = this.lineBuf;
      const trimmed = raw.trim();
      const id = this.activeId ?? `${this.idPrefix}_${++this.seq}`;
      const parsed = trimmed ? this.parseLine(raw) : null;
      if (parsed) {
        if (!this.activeId) {
          out.push({
            update: { id, op: "begin", epoch, rawLine: trimmed, preview: parsed.preview },
            spec: parsed.spec,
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
      cursor = nlIdx + 1;
    }

    if (this.lineBuf.length > 0) {
      const specUpdates = this.trySpeculative(epoch, false);
      if (specUpdates) out.push(...specUpdates);
    }
    return out;
  }

  private trySpeculative(
    epoch: number,
    isFinalizing = false
  ): Array<{
    update: StreamActionUpdate<TAction, TPreview>;
    spec?: CoreVerbSpec<TAction, any, TPreview, any>;
  }> | null {
    const leading = this.lineBuf.trimStart();
    if (leading.length < 2) return null;
    const { verbLower, rawArgs } = splitVerbHead(leading, this.verbs);
    if (!rawArgs && !leading.endsWith(" ")) return null;
    const spec = this.verbs.get(verbLower);
    if (!spec) return null;

    if (spec.streamingDelta) {
      const out: Array<{
        update: StreamActionUpdate<TAction, TPreview>;
        spec?: CoreVerbSpec<TAction, any, TPreview, any>;
      }> = [];
      if (!this.activeId) {
        this.activeId = `${this.idPrefix}_${++this.seq}`;
        out.push({ update: { id: this.activeId, op: "begin", epoch }, spec });
      }
      let safeLen = rawArgs.length;
      if (!isFinalizing && safeLen > 0) {
        if (rawArgs.charCodeAt(safeLen - 1) === 13) {
          safeLen -= 1;
        }
        if (safeLen > 0) {
          const tailCode = rawArgs.charCodeAt(safeLen - 1);
          if (tailCode >= 0xd800 && tailCode <= 0xdbff) {
            safeLen -= 1;
          }
        }
      }
      if (safeLen > this.emittedDeltaLen) {
        const delta = rawArgs.slice(this.emittedDeltaLen, safeLen);
        this.emittedDeltaLen = safeLen;
        out.push({ update: { id: this.activeId, op: "delta", epoch, delta }, spec });
      }
      return out.length > 0 ? out : null;
    }

    if (!this.activeId && spec.preview && rawArgs) {
      const pt = spec.preview(rawArgs);
      if (pt !== null && pt !== undefined) {
        this.activeId = `${this.idPrefix}_${++this.seq}`;
        return [{ update: { id: this.activeId, op: "begin", epoch, preview: pt }, spec }];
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

export interface DuplexKernelEngineOptions {
  ui?: DuplexUIBindings;
  /** Optional CLI / runtime extension flags (`pi` `--flag` / `registerFlag` counterpart). */
  flags?: Record<string, DuplexFlagValue>;
  /** Optional JSONL-serialized event-sourced journal entries loaded before extensions mount (`pi --continue` counterpart). */
  initialEntriesJsonl?: string;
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

interface ExtensionSourceMeta {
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

function didActionDiscriminantChange(prevAction: unknown, nextAction: unknown): boolean {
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

/**
 * Low-level Full-Duplex Extension & Causal Epoch Microkernel (`DuplexKernelEngine`).
 *
 * Powers both the domain-agnostic `DuplexBus<TPercept, TAction>` in `@openskydive/duplex-core`
 * and the browser-specialized `DuplexAgent` in `@openskydive/protocol` (mirroring how
 * `@mariozechner/pi-coding-agent` layers directly onto `@mariozechner/pi-agent-core`).
 *
 * Enforces the three non-blocking invariants of Full-Duplex Agent extensions:
 *   - Synchronous afferent `onPercept` filters (`return null` short-circuits locally)
 *   - Synchronous `< 0.1 ms` efferent `onImpulse` valves (runtime throws `TypeError` on `Promise`)
 *   - `queueMicrotask`-isolated, `try/catch`-guarded `tap` observers (`0 ms` backpressure)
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

  get epoch(): number {
    return this.currentEpoch;
  }

  /** Monotonic extension mount generation (advances on `/reload`, fencing stale extension callbacks). */
  get generation(): number {
    return this.currentGeneration;
  }

  /** Live `AbortSignal` scoped to the current `(epoch, generation)` pair; aborts in 0 ms on `preempt()` or `/reload`. */
  get scopeSignal(): AbortSignal {
    return this.scopeAbortController.signal;
  }

  advanceEpoch(reason = "epoch_preempted"): { previousEpoch: number; epoch: number } {
    const previousEpoch = this.currentEpoch;
    this.currentEpoch += 1;
    this.scopeAbortController.abort(reason);
    this.scopeAbortController = new AbortController();
    return { previousEpoch, epoch: this.currentEpoch };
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

  mountExtension(
    fallbackName: string | undefined,
    mountFn: (reg: {
      meta: ExtensionSourceMeta;
      setName: (name: string) => void;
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
    }) => void | (() => void)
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
    const returnedCleanup = mountFn({
      meta,
      setName: (n) => {
        if (n.trim()) meta.name = n.trim();
      },
      events: scopedEvents,
      ui: scopedUI,
      appendEntry: (customType, data) => this.appendEntry(customType, data, meta.name),
      getEntries: (customType) => this.getEntries(customType),
      addFilter: (fn) => this.filters.push({ meta, fn }),
      addValve: (fn) => this.valves.push({ meta, fn }),
      addVerbResultMutator: (fn) => this.verbResultMutators.push({ meta, fn }),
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
          // `pi` ExtensionRunner flag registry rule: when multiple extensions register the same flag, first-loaded wins!
          this.flagConflictList.push({ flag: clean, winner: existing.meta, ignored: meta });
          return;
        }
        this.flagSpecs.set(clean, { meta, spec: { ...spec } });
      },
      getFlag: (name) => this.getFlag(name),
      addPromptMutator: (fn) => this.promptMutators.push({ meta, fn }),
      addModelPayloadMutator: (fn) => this.modelPayloadMutators.push({ meta, fn }),
      addCompactMutator: (fn) => this.compactMutators.push({ meta, fn }),
      addPreemptListener: (fn) => this.preemptListeners.push({ meta, fn }),
      addDisposeCleanup: (fn) => this.disposeCleanups.push({ meta, fn }),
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
    // Exact invocation match (`foo` or `foo:2`) first; fallback to first-mounted `baseName` (`pi` first-wins)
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
        // Fail-safe (`pi` tool_call error policy): block unverified impulse without crashing the live stream
        return {
          blockedReason: `ImpulseValve "${valve.meta.name}" threw: ${String(err?.message ?? err)}`,
          preempt: false,
        };
      }
      if (decision && typeof (decision as unknown as Promise<unknown>).then === "function") {
        throw new TypeError(
          `Duplex ImpulseValve "${valve.meta.name}" returned a Promise. Full-duplex efferent valves MUST be synchronous (< 0.1ms) so token decoding never stalls; rewrite risky actions into temporal confirmations or move async work to bus.tap().`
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

export interface DuplexBusOptions<TPercept, TAction, TPreview = unknown> {
  idPrefix?: string;
  basePrompt?: string;
  baseEbnf?: string;
  ui?: DuplexUIBindings;
  /** Optional CLI / runtime extension flags (`pi` `--flag` / `registerFlag` counterpart). */
  flags?: Record<string, DuplexFlagValue>;
  /** Optional JSONL-serialized event-sourced journal entries loaded before extensions mount (`pi --continue` counterpart). */
  initialEntriesJsonl?: string;
  /** Controls how quiescent `followUp()` items drain (`"one-at-a-time"` default, matching `pi` `AgentOptions.followUpMode`). */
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
 * Domain-agnostic Full-Duplex Sensory-Motor Bus (`DuplexBus<TPercept, TAction, TPreview>`).
 */
export class DuplexBus<TPercept, TAction, TPreview = unknown> {
  private impulseSeq = 0;
  private macroSeq = 0;
  private motorAckCount = 0;
  private streamActive = false;
  private awaitingTurn = false;
  private inFlightEffects = 0;
  private drainingFollowUps = false;
  private followUpQueue: Array<{ percept: TPercept; generation: number }> = [];
  public followUpMode: DuplexQueueMode;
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
  private verbOwners = new Map<string, ExtensionSourceMeta>();
  private verbConflicts: Array<{
    verb: string;
    winner: ExtensionSourceMeta;
    ignored: ExtensionSourceMeta;
  }> = [];
  private verbSequentialTails = new Map<string, Promise<void>>();

  constructor(opts: DuplexBusOptions<TPercept, TAction, TPreview> = {}) {
    this.opts = opts;
    this.followUpMode = opts.followUpMode ?? "one-at-a-time";
    this.kernel = new DuplexKernelEngine({
      ui: opts.ui,
      flags: opts.flags,
      initialEntriesJsonl: opts.initialEntriesJsonl,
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
    const key = spec.verb.trim().toLowerCase();
    const existingOwner = this.verbOwners.get(key);
    if (!isRuntimeUpdate && existingOwner && existingOwner !== owner) {
      // `pi` ExtensionRunner tool registry rule: when two extensions register the same verb, first-loaded wins!
      this.verbConflicts.push({ verb: key, winner: existingOwner, ignored: owner });
      return;
    }
    const acceptedAliases: string[] = [];
    if (spec.aliases) {
      for (const rawAlias of spec.aliases) {
        const aliasKey = rawAlias.trim().toLowerCase();
        if (!aliasKey || aliasKey === key) continue;
        const aliasOwner = this.verbOwners.get(aliasKey);
        if (!isRuntimeUpdate && aliasOwner && aliasOwner !== owner) {
          this.verbConflicts.push({ verb: aliasKey, winner: aliasOwner, ignored: owner });
          continue;
        }
        this.verbOwners.set(aliasKey, owner);
        acceptedAliases.push(rawAlias.trim());
      }
    }
    const effectiveSpec: CoreVerbSpec<TAction, TPercept, TPreview, any> =
      spec.aliases !== undefined ? { ...spec, aliases: acceptedAliases } : spec;
    this.verbOwners.set(key, owner);
    this.verbSpecs.set(key, effectiveSpec);
    this.parser.registerVerb(effectiveSpec);
    if (isRuntimeUpdate) {
      this.events.emit("verbs:registered", { verb: key });
    }
  }

  use(ext: CoreExtension<TPercept, TAction, TPreview>, fallbackName?: string): this {
    this.kernel.mountExtension(fallbackName || ext.name, (reg) =>
      ext({
        name: reg.setName,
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

  /**
   * Executes zero-blocking compaction mutators across mounted extensions without stalling the live stream.
   */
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
    this.verbOwners.clear();
    this.verbConflicts = [];
    this.verbSequentialTails.clear();
    this.parser.clearVerbs();
    for (const ext of extensions) this.use(ext);
    return this;
  }

  /** Tears down all mounted extensions (aborting in-flight signals & firing LIFO `onDispose` hooks). */
  dispose(): void {
    this.kernel.clearExtensions();
    this.verbSpecs.clear();
    this.verbOwners.clear();
    this.verbConflicts = [];
    this.verbSequentialTails.clear();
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

  /**
   * Parses and dispatches a DSL script onto `S_out(t)` using an isolated macro parser
   * so concurrent async `ctx.emitDsl()` calls never collide with an in-flight partial
   * line on `this.parser`, while still passing every action through `onImpulse` valves.
   */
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
    return (
      !this.streamActive &&
      !this.awaitingTurn &&
      !this.parser.hasPendingLine &&
      this.inFlightEffects === 0
    );
  }

  /**
   * Marks an upstream model turn as in-flight across network TTFT until tokens arrive (`feed`)
   * or the turn completes/aborts (`flush` / `preempt`), ensuring `one-at-a-time` follow-ups wait
   * for the dispatched turn to finish rather than draining back-to-back before first token.
   */
  markTurnDispatched(): void {
    this.awaitingTurn = true;
  }

  prepareModelPayload<TPayload>(payload: TPayload): TPayload | null {
    const boundGen = this.kernel.generation;
    return this.kernel.runModelPayloadMutators(payload, (extName) =>
      this.createContext(this.kernel.epoch, boundGen, extName)
    );
  }

  clearFollowUpQueue(): TPercept[] {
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
        const res = this.ingest(next.percept, { deliveryMode: "follow-up" });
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
    percept: TPercept,
    opts?: { mode?: DuplexDeliveryMode; reason?: string; preserveFollowUps?: boolean }
  ): DuplexDeliverResult<TPercept> {
    const mode = opts?.mode ?? "co-speech";
    if (mode === "interrupt") {
      const preemptEvt = this.preempt(opts?.reason ?? "steer", {
        preserveFollowUps: opts?.preserveFollowUps,
      });
      const res = this.ingest(percept, { deliveryMode: "interrupt" });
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
        const res = this.ingest(percept, { deliveryMode: "follow-up" });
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
    const res = this.ingest(percept, { deliveryMode: "co-speech" });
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
  coSpeak(percept: TPercept): DuplexDeliverResult<TPercept> {
    return this.deliver(percept, { mode: "co-speech" });
  }

  /** Corrective `0 ms` preempt (`epoch++`) + immediate injection (`pi` `steer()` counterpart). */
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

  /** Quiescent continuation queued until `S_out(t)` + in-flight effects settle (`pi` `followUp()` counterpart). */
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
      this.streamActive = true;
      this.awaitingTurn = false;
    }
    const epoch = this.kernel.epoch;
    const parsedItems = this.parser.feed(tokenDelta, epoch);
    return this.routeParsed(parsedItems, epoch);
  }

  flush(): StreamActionUpdate<TAction, TPreview>[] {
    this.streamActive = false;
    this.awaitingTurn = false;
    const epoch = this.kernel.epoch;
    const out = this.routeParsed(this.parser.flush(epoch), epoch);
    this.drainFollowUpsIfQuiescent();
    return out;
  }

  /**
   * Records a physical actuator execution receipt (`motor_ack` proprioception) and notifies
   * `tap("motor_ack")` + `tap("*")` observers with zero backpressure on the real-time stream.
   */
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
        const ownerName =
          this.verbOwners.get(spec.verb.trim().toLowerCase())?.name ?? "runtime";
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
            this.inFlightEffects = Math.max(0, this.inFlightEffects - 1);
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
            this.inFlightEffects = Math.max(0, this.inFlightEffects - 1);
            this.drainFollowUpsIfQuiescent();
          }
        };
        this.inFlightEffects += 1;
        if (spec.executionMode === "sequential") {
          const verbKey = spec.verb.trim().toLowerCase();
          const prev = this.verbSequentialTails.get(verbKey) ?? Promise.resolve();
          const next = prev.then(runEffect, runEffect);
          this.verbSequentialTails.set(verbKey, next);
        } else {
          queueMicrotask(runEffect);
        }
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
    this.streamActive = false;
    this.awaitingTurn = false;
    const discardedFollowUps = opts?.preserveFollowUps
      ? []
      : this.followUpQueue.map((q) => q.percept);
    if (!opts?.preserveFollowUps) {
      this.followUpQueue = [];
    }
    const { previousEpoch, epoch } = this.kernel.advanceEpoch(reason);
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
      inFlightEffects: this.inFlightEffects,
      followUpQueued: this.followUpQueue.length,
      quiescent: this.isQuiescent,
      verbs: [...this.verbSpecs.keys()],
      verbConflicts: this.verbConflicts.map((c) => ({
        verb: c.verb,
        winner: c.winner.name,
        ignored: c.ignored.name,
      })),
    };
  }
}

export type DuplexSpanStatus = "ok" | "error" | "fenced" | "cancelled";

/**
 * Vendor-neutral Causal Epoch Span record (`pi` `observability.md` `SpanRecord` counterpart).
 * Replaces discrete half-duplex `turn_id` trees with continuous `epoch`-scoped traces,
 * including `preNewlineHeadStartMs` measuring pre-`\n` actuator head-start.
 */
export interface DuplexSpanRecord {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  epoch: number;
  generation: number;
  name:
    | "duplex.percept"
    | "duplex.impulse"
    | "duplex.verb.execute"
    | "duplex.motor.ack"
    | "duplex.epoch.preempt";
  startTime: number;
  endTime: number;
  durationMs: number;
  status: DuplexSpanStatus;
  attributes: Record<string, unknown>;
}

export interface CoreSpanExtensionOptions {
  name?: string;
  tracePrefix?: string;
  includePercepts?: boolean;
  onSpan: (span: DuplexSpanRecord) => unknown;
}

/**
 * Zero-backpressure Causal Epoch Span collector implemented purely over `bus.tap("*")` + `bus.onDispose`.
 * Emits vendor-neutral `DuplexSpanRecord` items ready for OpenTelemetry, Langfuse, or JSONL traces.
 */
export function createCoreSpanExtension<TPercept = unknown, TAction = unknown, TPreview = unknown>(
  opts: CoreSpanExtensionOptions
): CoreExtension<TPercept, TAction, TPreview> {
  const extName = opts.name ?? "core:causal-spans";
  const prefix = opts.tracePrefix ?? "duplex";
  const includePercepts = opts.includePercepts !== false;

  return defineCoreExtension<TPercept, TAction, TPreview>((bus) => {
    bus.name(extName);
    let spanSeq = 0;
    const inFlightImpulses = new Map<string, { startTime: number; deltaChunks: number; epoch: number }>();
    const makeTraceId = (epoch: number) => `${prefix}:epoch:${epoch}`;

    bus.tap("*", async (evt, ctx) => {
      const now = Date.now();
      switch (evt.channel) {
        case "percept": {
          if (!includePercepts) break;
          await opts.onSpan({
            traceId: makeTraceId(ctx.epoch),
            spanId: `sp_${++spanSeq}`,
            epoch: ctx.epoch,
            generation: ctx.generation,
            name: "duplex.percept",
            startTime: now,
            endTime: now,
            durationMs: 0,
            status: "ok",
            attributes: {
              deliveryMode: ctx.deliveryMode,
              quiescent: ctx.isQuiescent,
            },
          });
          break;
        }
        case "impulse": {
          const imp = evt.payload;
          const upd = imp.update;
          if (upd.op === "begin") {
            inFlightImpulses.set(upd.id, {
              startTime: now,
              deltaChunks: 0,
              epoch: imp.epoch,
            });
            break;
          }
          if (upd.op === "delta") {
            const cur = inFlightImpulses.get(upd.id);
            if (cur) cur.deltaChunks += 1;
            break;
          }
          const started = inFlightImpulses.get(upd.id);
          inFlightImpulses.delete(upd.id);
          const endTime = now;
          const startTime = started ? started.startTime : endTime;
          const headStartMs = started ? Math.max(0, endTime - startTime) : 0;
          await opts.onSpan({
            traceId: makeTraceId(imp.epoch),
            spanId: upd.id,
            epoch: imp.epoch,
            generation: ctx.generation,
            name: "duplex.impulse",
            startTime,
            endTime,
            durationMs: headStartMs,
            status: upd.op === "cancelled" ? "cancelled" : "ok",
            attributes: {
              op: upd.op,
              preNewlineHeadStartMs: headStartMs,
              deltaChunks: started?.deltaChunks ?? 0,
              rewritten: imp.rewrittenFrom !== undefined,
              rewriteReason: imp.rewriteReason,
              reason: upd.reason,
            },
          });
          break;
        }
        case "effect": {
          const eff = evt.payload;
          if (eff.partial) break;
          const dur = Math.max(0, eff.durationMs);
          await opts.onSpan({
            traceId: makeTraceId(eff.epoch),
            spanId: `sp_${++spanSeq}`,
            epoch: eff.epoch,
            generation: ctx.generation,
            name: "duplex.verb.execute",
            startTime: now - dur,
            endTime: now,
            durationMs: dur,
            status: eff.error ? "error" : eff.fenced ? "fenced" : "ok",
            attributes: {
              verb: eff.verb,
              fenced: eff.fenced,
              suppressed: eff.suppressed ?? false,
              error: eff.error,
            },
          });
          break;
        }
        case "motor_ack": {
          const ack = evt.payload;
          const dur = Math.max(0, ack.durationMs);
          await opts.onSpan({
            traceId: makeTraceId(ack.epoch),
            spanId: `sp_${++spanSeq}`,
            epoch: ack.epoch,
            generation: ctx.generation,
            name: "duplex.motor.ack",
            startTime: now - dur,
            endTime: now,
            durationMs: dur,
            status: "ok",
            attributes: {
              batchSeq: ack.batchSeq,
              completedCount: ack.completedCount,
              ...(ack.data !== undefined ? { data: ack.data } : {}),
            },
          });
          break;
        }
        case "preempt": {
          const p = evt.payload;
          inFlightImpulses.clear();
          await opts.onSpan({
            traceId: makeTraceId(p.previousEpoch),
            spanId: `sp_${++spanSeq}`,
            epoch: p.epoch,
            generation: ctx.generation,
            name: "duplex.epoch.preempt",
            startTime: now,
            endTime: now,
            durationMs: 0,
            status: "ok",
            attributes: {
              previousEpoch: p.previousEpoch,
              nextEpoch: p.epoch,
              reason: p.reason,
              cancelledCount: p.cancelledUpdates.length,
            },
          });
          break;
        }
      }
    });

    bus.onDispose(() => {
      inFlightImpulses.clear();
    });
  });
}
