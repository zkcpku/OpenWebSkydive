import type { DuplexObserveFn, SessionLifecycleEvent } from "./types.js";

export type DuplexSpanStatus = "ok" | "error" | "fenced" | "cancelled";

/**
 * Vendor-neutral Causal Epoch Span record (`pi` `observability.md` counterpart).
 * Shared identically by generic `DuplexHarness` and browser `DuplexAgent` — zero duplicated span collectors.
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

export interface CausalSpanExtensionOptions {
  name?: string;
  tracePrefix?: string;
  includePercepts?: boolean;
  /** Optional filter skipping high-rate ambient chunks (e.g. raw 10ms audio or deduped frames). */
  shouldSkipPercept?: (percept: any) => boolean;
  onSpan: (span: DuplexSpanRecord) => unknown;
}

interface MinimalSpanHostAPI {
  name: (extensionName: string) => void;
  observe: DuplexObserveFn<any, any, any, any, any, any>;
  on: (
    event: "session_shutdown",
    handler: (evt: SessionLifecycleEvent, ctx: any) => void
  ) => void;
}

/**
 * Single Unified Zero-Backpressure Causal Span Collector (`createCausalSpanExtension`).
 *
 * Works identically on `DuplexHarness` (`@openskydive/duplex-core`) and `DuplexAgent`
 * (`@openskydive/protocol`), recording:
 *   - `duplex.percept`
 *   - `duplex.impulse` (with `preNewlineHeadStartMs` & `rewrittenFrom`)
 *   - `duplex.verb.execute` (including `confirmed`, `review_cancelled`, `inspection_timeout`, `fenced`)
 *   - `duplex.motor.ack` (marking `truncatedReason` batches as `"cancelled"`)
 *   - `duplex.epoch.preempt`
 */
export function createCausalSpanExtension<TExtensionFn = (pi: any) => void>(
  opts: CausalSpanExtensionOptions
): TExtensionFn {
  const extName = opts.name ?? "core:causal-spans";
  const prefix = opts.tracePrefix ?? "skydive";
  const includePercepts = opts.includePercepts !== false;

  const extension = (pi: MinimalSpanHostAPI) => {
    pi.name(extName);
    let spanSeq = 0;
    const inFlightActions = new Map<
      string,
      { startTime: number; deltaChunks: number; epoch: number }
    >();
    const makeTraceId = (epoch: number) => `${prefix}:epoch:${epoch}`;

    pi.observe("*", async (evt, ctx) => {
      const now = Date.now();
      switch (evt.channel) {
        case "percept": {
          if (!includePercepts) break;
          const p = evt.payload.percept;
          if (opts.shouldSkipPercept?.(p)) break;
          await opts.onSpan({
            traceId: makeTraceId(evt.payload.epoch),
            spanId: `sp_${++spanSeq}`,
            epoch: evt.payload.epoch,
            generation: ctx.generation,
            name: "duplex.percept",
            startTime: now,
            endTime: now,
            durationMs: 0,
            status: "ok",
            attributes: {
              kind: (p as { kind?: string })?.kind,
              deliveryMode: evt.payload.deliveryMode,
              quiescent: ctx.isQuiescent,
            },
          });
          break;
        }
        case "action": {
          const imp = evt.payload;
          const upd = imp.update;
          if (upd.op === "begin") {
            inFlightActions.set(upd.id, {
              startTime: imp.emittedAtMs || now,
              deltaChunks: 0,
              epoch: imp.epoch,
            });
            break;
          }
          if (upd.op === "delta") {
            const cur = inFlightActions.get(upd.id);
            if (cur) cur.deltaChunks += 1;
            break;
          }
          const started = inFlightActions.get(upd.id);
          inFlightActions.delete(upd.id);
          const endTime = imp.emittedAtMs || now;
          const startTime = started ? started.startTime : endTime;
          const headStartMs = started ? Math.max(0, endTime - startTime) : 0;
          const cmdObj = (upd.action ?? (upd as { command?: { kind?: string } }).command) as
            | { kind?: string }
            | undefined;
          const rewrittenObj = imp.rewrittenFrom as { kind?: string } | undefined;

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
              verb: imp.verb ?? cmdObj?.kind,
              kind: cmdObj?.kind,
              rewrittenFrom: rewrittenObj?.kind,
              rewriteReason: imp.rewriteReason,
              preNewlineHeadStartMs: headStartMs,
              deltaChunks: started?.deltaChunks ?? 0,
              reason: upd.reason,
            },
          });
          break;
        }
        case "tool_result": {
          const r = evt.payload;
          if (r.partial) break;
          const dur = Math.max(0, r.durationMs);
          const spanStatus: DuplexSpanStatus = r.isError
            ? "error"
            : r.fenced
              ? "fenced"
              : r.status === "review_cancelled" || r.status === "blocked"
                ? "cancelled"
                : "ok";
          await opts.onSpan({
            traceId: makeTraceId(r.epoch),
            spanId: `sp_${++spanSeq}`,
            epoch: r.epoch,
            generation: ctx.generation,
            name: "duplex.verb.execute",
            startTime: now - dur,
            endTime: now,
            durationMs: dur,
            status: spanStatus,
            attributes: {
              verb: r.verb,
              callId: r.callId,
              receiptStatus: r.status,
              fenced: r.fenced,
              suppressed: r.suppressed ?? false,
              error: r.error,
            },
          });
          break;
        }
        case "motor_ack": {
          const ack = evt.payload;
          const dur = Math.max(0, ack.durationMs);
          const ackStatus: DuplexSpanStatus = ack.truncatedReason
            ? "cancelled"
            : "ok";
          await opts.onSpan({
            traceId: makeTraceId(ack.epoch),
            spanId: `sp_${++spanSeq}`,
            epoch: ack.epoch,
            generation: ctx.generation,
            name: "duplex.motor.ack",
            startTime: now - dur,
            endTime: now,
            durationMs: dur,
            status: ackStatus,
            attributes: {
              batchSeq: ack.batchSeq,
              completedCount: ack.completedCount,
              sleepCreditSavedMs: ack.sleepCreditSavedMs,
              skippedStaleCount: ack.skippedStaleCount,
              truncatedReason: ack.truncatedReason,
              droppedCount: ack.droppedCount,
            },
          });
          break;
        }
        case "preempt": {
          const p = evt.payload;
          inFlightActions.clear();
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
        default:
          break;
      }
    });

    pi.on("session_shutdown", () => {
      inFlightActions.clear();
    });
  };

  return extension as unknown as TExtensionFn;
}

export { createCausalSpanExtension as createCoreSpanExtension };

export interface ChromeTraceEvent {
  name: string;
  cat?: string;
  ph: "X" | "i" | "M";
  ts?: number;
  dur?: number;
  pid: number;
  tid: number;
  s?: "t" | "p" | "g";
  args?: Record<string, unknown>;
}

const PERFETTO_TRACKS: ReadonlyArray<{ tid: number; label: string }> = [
  { tid: 1, label: "1. Percept Ingress" },
  { tid: 2, label: "2. Line Impulse (begin -> ready)" },
  { tid: 3, label: "3. Tool & Gate Receipts (inspect / confirm / verbs)" },
  { tid: 4, label: "4. Motor Ack (Actuator)" },
];

export function spansToChromeTraceEvents(
  spans: readonly DuplexSpanRecord[],
  opts?: { pid?: number; processName?: string }
): ChromeTraceEvent[] {
  const pid = opts?.pid ?? 1;
  const events: ChromeTraceEvent[] = [
    {
      name: "process_name",
      ph: "M",
      pid,
      tid: 0,
      args: { name: opts?.processName ?? "openskydive-duplex-harness" },
    },
    ...PERFETTO_TRACKS.map((t) => ({
      name: "thread_name",
      ph: "M" as const,
      pid,
      tid: t.tid,
      args: { name: t.label },
    })),
  ];

  for (const sp of spans) {
    const tsUs = Math.round(sp.startTime * 1000);
    const baseArgs: Record<string, unknown> = {
      traceId: sp.traceId,
      spanId: sp.spanId,
      epoch: sp.epoch,
      generation: sp.generation,
      status: sp.status,
      ...sp.attributes,
    };

    if (sp.name === "duplex.epoch.preempt") {
      events.push({
        name: `epoch++ -> ${sp.epoch}`,
        cat: "duplex,preempt",
        ph: "i",
        s: "p",
        ts: tsUs,
        pid,
        tid: 1,
        args: baseArgs,
      });
      continue;
    }

    if (sp.name === "duplex.percept") {
      events.push({
        name: sp.name,
        cat: "duplex,percept",
        ph: "i",
        s: "t",
        ts: tsUs,
        pid,
        tid: 1,
        args: baseArgs,
      });
      continue;
    }

    const tid =
      sp.name === "duplex.impulse" ? 2 : sp.name === "duplex.verb.execute" ? 3 : 4;
    const label =
      sp.name === "duplex.verb.execute" && typeof sp.attributes.verb === "string"
        ? `verb:${sp.attributes.verb}`
        : sp.name;

    events.push({
      name: label,
      cat: "duplex",
      ph: "X",
      ts: tsUs,
      dur: Math.max(1, Math.round(sp.durationMs * 1000)),
      pid,
      tid,
      args: baseArgs,
    });
  }

  return events;
}

export function formatPerfettoTraceJson(
  spans: readonly DuplexSpanRecord[],
  opts?: { pid?: number; processName?: string }
): string {
  return JSON.stringify({ traceEvents: spansToChromeTraceEvents(spans, opts) });
}
