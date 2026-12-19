/**
 * Example Single-File Full-Duplex Extension: Zero-Backpressure Black-Box Flight Recorder
 * Usage:
 *   `openskydive-gateway -e ./examples/extensions/flight-recorder-extension.mjs --flight-log=/tmp/duplex.jsonl`
 *   (or `OPENSKYDIVE_FLIGHT_LOG=/tmp/duplex.jsonl`)
 *
 * Demonstrates:
 *   1. `pi.registerFlag("flight-log", ...)` (`pi.registerFlag` counterpart)
 *   2. `pi.observe("*", ...)` wildcard post-commit observer (`0 ms` backpressure on `S_out(t)`)
 *   3. `pi.registerCommand("flight", ...)` & `pi.registerCommand("perfetto", ...)` live telemetry & 4-track Perfetto exporter
 *   4. `pi.on("session_shutdown", async () => { await writeChain; })` `await`-safe LIFO flush on `/reload` & `close()`
 */

import fs from "node:fs/promises";
import {
  causalSpanExtension,
  defineDuplexExtension,
  formatPerfettoTraceJson,
} from "@openskydive/protocol";

export default defineDuplexExtension((pi) => {
  const spanRing = [];
  causalSpanExtension({
    onSpan: (span) => {
      spanRing.push(span);
      if (spanRing.length > 256) spanRing.shift();
    },
  })(pi);

  pi.name("user:flight-recorder-tap");
  pi.registerFlag("flight-log", {
    description: "Optional JSONL output file path for zero-backpressure flight telemetry",
    type: "string",
    default: "",
  });

  let writeChain = Promise.resolve();

  function resolveLogPath(ctx) {
    const flagged = ctx?.getFlag?.("flight-log") ?? pi.getFlag("flight-log");
    if (typeof flagged === "string" && flagged.trim()) return flagged.trim();
    return process.env.OPENSKYDIVE_FLIGHT_LOG || "";
  }

  function record(entry, ctx) {
    const line = JSON.stringify({
      ts: Date.now(),
      traceId: `skydive:epoch:${ctx.epoch}`,
      epoch: ctx.epoch,
      ...entry,
    });
    const ring = ctx.sharedState.get("flightRing") ?? [];
    ring.push(line);
    if (ring.length > 64) ring.shift();
    ctx.sharedState.set("flightRing", ring);

    const logPath = resolveLogPath(ctx);
    if (logPath) {
      writeChain = writeChain
        .then(() => fs.appendFile(logPath, `${line}\n`, "utf8"))
        .catch(() => {});
    }
    return writeChain;
  }

  pi.observe("*", async (evt, ctx) => {
    switch (evt.channel) {
      case "action": {
        const imp = evt.payload;
        if (imp.update.op === "ready" && imp.update.action) {
          await record(
            {
              event: "impulse",
              kind: imp.update.action.kind,
              rewrittenFrom: imp.rewrittenFrom?.kind,
            },
            ctx
          );
        }
        break;
      }
      case "preempt": {
        const p = evt.payload;
        await record({ event: "preempt", reason: p.reason }, ctx);
        break;
      }
      case "tool_result": {
        const r = evt.payload;
        await record(
          {
            event: "tool_result",
            verb: r.verb,
            status: r.status,
            fenced: r.fenced,
            durationMs: r.durationMs,
          },
          ctx
        );
        break;
      }
      case "motor_ack": {
        const ack = evt.payload;
        await record(
          {
            event: "motor_ack",
            batchSeq: ack.batchSeq,
            completedCount: ack.completedCount,
            executionMs: ack.durationMs,
            sleepCreditSavedMs: ack.sleepCreditSavedMs,
          },
          ctx
        );
        break;
      }
      default:
        break;
    }
  });

  pi.registerCommand("flight", {
    description: "Inspect recent zero-backpressure flight-recorder ring buffer entries",
    handler: (_args, ctx) => {
      const ring = ctx.sharedState.get("flightRing") ?? [];
      const tail = ring.slice(-5);
      return tail.length > 0
        ? `FlightRecorder (${ring.length} total):\n${tail.join("\n")}`
        : "FlightRecorder: 0 events recorded";
    },
  });

  pi.registerCommand("perfetto", {
    description: "Export collected causal spans as 4-track Perfetto JSON (/perfetto [output_path])",
    handler: async (args) => {
      const json = formatPerfettoTraceJson(spanRing, {
        processName: "OpenWebSkydive FlightRecorder",
      });
      const outPath = String(args ?? "").trim();
      if (outPath) {
        await fs.writeFile(outPath, json, "utf8");
        return `Exported ${spanRing.length} causal spans to ${outPath} (open in https://ui.perfetto.dev)`;
      }
      return json;
    },
  });

  pi.on("session_shutdown", async () => {
    await writeChain;
  });
});
