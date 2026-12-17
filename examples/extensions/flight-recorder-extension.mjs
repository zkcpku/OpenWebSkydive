/**
 * Example Single-File Full-Duplex Extension: Zero-Backpressure Black-Box Flight Recorder
 * Usage: `OPENSKYDIVE_FLIGHT_LOG=/tmp/duplex.jsonl npx openskydive-gateway -e ./examples/extensions/flight-recorder-extension.mjs`
 *
 * Demonstrates `bus.tap` (microtask-detached, error-isolated side-channel observer):
 *   Subscribes to `impulse`, `preempt`, and `verb_result` events and writes structured
 *   JSONL telemetry asynchronously without adding 1 µs of backpressure to `S_out(t)`.
 */

import fs from "node:fs/promises";
import { defineDuplexExtension } from "../../packages/protocol/dist/src/index.js";

export default defineDuplexExtension((bus) => {
  bus.name("user:flight-recorder-tap");
  const logPath = process.env.OPENSKYDIVE_FLIGHT_LOG || "";

  async function record(entry, ctx) {
    const line = JSON.stringify({ ts: Date.now(), epoch: ctx.epoch, ...entry });
    const ring = ctx.state.get("flightRing") ?? [];
    ring.push(line);
    if (ring.length > 64) ring.shift();
    ctx.state.set("flightRing", ring);
    if (logPath) {
      await fs.appendFile(logPath, `${line}\n`, "utf8");
    }
  }

  bus.tap("impulse", async (impulse, ctx) => {
    if (impulse.update.op === "ready" && impulse.update.command) {
      await record(
        {
          event: "impulse",
          kind: impulse.update.command.kind,
          rewrittenFrom: impulse.rewrittenFrom?.kind,
        },
        ctx
      );
    }
  });

  bus.tap("preempt", async (evt, ctx) => {
    await record({ event: "preempt", reason: evt.reason, scope: evt.scope }, ctx);
  });

  bus.tap("verb_result", async (res, ctx) => {
    await record(
      { event: "verb_result", verb: res.verb, fenced: res.fenced, durationMs: res.durationMs },
      ctx
    );
  });

  bus.tap("motor_ack", async (ack, ctx) => {
    await record(
      {
        event: "motor_ack",
        batchSeq: ack.batchSeq,
        completedCount: ack.completedLines.length,
        executionMs: ack.executionMs,
        sleepCreditSavedMs: ack.sleepCreditSavedMs,
      },
      ctx
    );
  });
});
