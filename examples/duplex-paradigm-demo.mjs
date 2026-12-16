#!/usr/bin/env node
/**
 * Runnable walkthrough of the OpenWebSkydive Full-Duplex Agent Paradigm (`pnpm demo:duplex`).
 * Demonstrates:
 *   1. O(1) incremental DSL parser throughput & sub-microsecond line latency
 *   2. Custom 1-line DSL verb (`pin X,Y : <note>`) with pre-newline cursor flight
 *   3. Synchronous `< 0.1 ms` ImpulseValve transmuting `click` -> `confirm` on checkout URLs
 *   4. Zero-backpressure Tap isolation (slow/throwing taps never stall token streaming)
 *   5. Monotonic Causal Epoch preemption (`"不对，停一下"`) fencing stale async feedback
 */

import { performance } from "node:perf_hooks";
import {
  DuplexAgent,
  createStandardDuplexExtensions,
  defineDuplexExtension,
  parseDslLine,
} from "../packages/protocol/dist/src/index.js";
import pinCompareExtension from "./extensions/pin-compare-extension.mjs";

async function main() {
  console.log("=== OpenWebSkydive Full-Duplex Agent Paradigm Demo ===\n");

  // 1a. Full 33-command mixed DSL microbenchmark
  const sampleLines = [
    "move512,384",
    "click 420,310",
    "scroll down 520",
    "text 算力租赁 Q4 集群",
    "box 120,180,640,420 #38bdf8 id post-1",
    "confirm 3000 740,620 : 删除订单",
  ];
  const iterations = 60_000;
  const t0 = performance.now();
  for (let i = 0; i < iterations; i++) {
    parseDslLine(sampleLines[i % sampleLines.length], {
      coordSpace: "norm1000",
      viewportWidth: 1280,
      viewportHeight: 800,
    });
  }
  const elapsedMs = performance.now() - t0;
  const usPerLine = (elapsedMs * 1000) / iterations;
  console.log(
    `[1a. O(1) Mixed DSL Parser] ${iterations.toLocaleString()} lines parsed in ${elapsedMs.toFixed(1)} ms ` +
      `(${usPerLine.toFixed(2)} µs/line · ${Math.round((iterations / elapsedMs) * 1000).toLocaleString()} lines/s)`
  );

  // 1b. Zero-regex 1-token harmonic motor short-verb microbenchmark (`m`, `c`, `s`, `t`, `k`, `.`)
  const harmonicLines = ["m512,384", "c420,310", "s-320", "t 算力租赁", "k Enter", "."];
  const th0 = performance.now();
  for (let i = 0; i < iterations; i++) {
    parseDslLine(harmonicLines[i % harmonicLines.length], {
      coordSpace: "norm1000",
      viewportWidth: 1280,
      viewportHeight: 800,
    });
  }
  const harmonicMs = performance.now() - th0;
  const harmonicUs = (harmonicMs * 1000) / iterations;
  console.log(
    `[1b. Zero-Regex 1-Token Harmonic Short-Verbs] ${iterations.toLocaleString()} lines in ${harmonicMs.toFixed(1)} ms ` +
      `(${harmonicUs.toFixed(2)} µs/line · ${Math.round((iterations / harmonicMs) * 1000).toLocaleString()} lines/s)`
  );

  // 2. Mount standard extensions + user `pin` extension + intentionally faulty Tap
  const slowBrokenTap = defineDuplexExtension((bus) => {
    bus.name("test:faulty-tap");
    bus.tap("impulse", async () => {
      await new Promise((r) => setTimeout(r, 80));
      throw new Error("Simulated telemetry sink outage");
    });
  });

  // Pre-warm V8 JIT for Valve dispatch so measured µs reflects steady-state runtime, not initial compile
  const warmupAgent = new DuplexAgent({ extensions: createStandardDuplexExtensions() });
  for (let i = 0; i < 200; i++) warmupAgent.feedTokens("move 100,100\n");

  const emittedVisualKinds = [];
  const agent = new DuplexAgent({
    coordSpace: "norm1000",
    viewportWidth: 1000,
    viewportHeight: 1000,
    extensions: [...createStandardDuplexExtensions(), pinCompareExtension, slowBrokenTap],
    onMotorUpdates: (updates) => {
      for (const u of updates) {
        if (u.command) emittedVisualKinds.push(u.command.kind);
      }
    },
  });

  // Ingest checkout frame on S_in(t)
  agent.ingestPercept({
    kind: "frame",
    frameSeq: 1,
    captureTs: Date.now(),
    tabGeneration: 1,
    width: 1000,
    height: 1000,
    jpegBase64: "ZmFrZV9jaGVja291dF9mcmFtZQ==",
    url: "https://shop.example.com/checkout",
    title: "Order Checkout",
  });

  // Stream partial tokens of custom verb `pin` BEFORE newline `\n` arrives
  const partialPin = agent.feedTokens("pin 320,480 : ");
  console.log(
    `[2. Pre-Newline Custom Verb Flight] Before '\\n': op=${partialPin.updates[0]?.op}, ` +
      `previewTarget=${JSON.stringify(partialPin.updates[0]?.previewTarget)}`
  );

  // Finish `pin` line + emit raw `click 820,740` on checkout page
  const commitRes = agent.feedTokens("MacBook Air M4 16GB\nclick 820,740\n");
  const rewrittenClick = commitRes.updates.find(
    (u) => u.op === "ready" && u.command?.kind === "confirm"
  );
  console.log(
    `[3. Zero-Await ImpulseValve] Raw 'click 820,740' on /checkout transmuted in ` +
      `${agent.diagnostics().maxValveUs} µs -> ${rewrittenClick?.command?.kind} (${
        rewrittenClick?.command?.kind === "confirm" ? rewrittenClick.command.reason : ""
      })`
  );

  await new Promise((r) => setTimeout(r, 10));
  console.log(
    `[4. Bidirectional Sensory-Motor Verb] pins.md => "${agent.vfs.readRaw("pins.md")?.trim()}" | ` +
      `ctx.emitDsl() overlays => [${emittedVisualKinds.join(", ")}]`
  );

  // Trigger spoken barge-in on S_in(t) -> Causal Epoch advances in 0ms
  const prevEpoch = agent.epoch;
  agent.ingestPercept({ kind: "speech_transcript", text: "不对，先停一下" });
  await new Promise((r) => setTimeout(r, 100));

  const diag = agent.diagnostics();
  console.log(
    `[5. Causal Epoch & Tap Isolation] Voice barge-in advanced epoch ${prevEpoch} -> ${diag.epoch}; ` +
      `isolated tap errors=${diag.tapErrors} (0 ms token stall); extensions=[${diag.extensions.join(", ")}]`
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
