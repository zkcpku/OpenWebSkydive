import { defineCoreExtension, type CoreExtension } from "./types.js";

export type DuplexSpanStatus = "ok" | "error" | "fenced" | "cancelled";

/**
 * Vendor-neutral Epoch Span record (`pi` `observability.md` `SpanRecord` counterpart).
 * Tracks `epoch`-scoped traces without discrete `turn_id` assumptions, including
 * `preNewlineHeadStartMs` measuring pre-`\n` actuator head-start.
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
 * Zero-backpressure Epoch Span collector implemented over `bus.tap("*")` + `bus.on("dispose", ...)`.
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

    bus.on("dispose", () => {
      inFlightImpulses.clear();
    });
  });
}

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
  { tid: 3, label: "3. Async Verb Execute" },
  { tid: 4, label: "4. Motor Ack (Actuator)" },
];

/**
 * Converts `DuplexSpanRecord` items into Chrome Trace Event / Perfetto (`https://ui.perfetto.dev`) events,
 * placing concurrent streams onto dedicated tracks and rendering `epoch++` preempts as vertical markers.
 */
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
      args: { name: opts?.processName ?? "openskydive-duplex-bus" },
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

/** Serializes `DuplexSpanRecord` items as a Perfetto-ready JSON string (`{ "traceEvents": [...] }`). */
export function formatPerfettoTraceJson(
  spans: readonly DuplexSpanRecord[],
  opts?: { pid?: number; processName?: string }
): string {
  return JSON.stringify({ traceEvents: spansToChromeTraceEvents(spans, opts) });
}
