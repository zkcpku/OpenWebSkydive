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
