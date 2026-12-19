import test from "node:test";
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import {
  BUILTIN_BROWSER_VERBS,
  DuplexAgent,
  HostSessionCoordinator,
  StaleExtensionContextError,
  StreamingDslParser,
  base64ToBytes,
  bytesToBase64,
  causalSpanExtension,
  coPilotGuideExtension,
  compileDeclarativeExtension,
  createHostDuplexExtensions,
  createStandardDuplexExtensions,
  defineDuplexExtension,
  encodePcm16ToWavBase64,
  frameDedupeExtension,
  guardianValveExtension,
  isHighRiskText,
  isKernelOnlyCommand,
  parseDslLine,
  workspaceStateExtension,
  type CoreMotorAck,
  type DispatchedTextTurn,
  type DuplexPercept,
  type DuplexSpanRecord,
  type GatewayToClientEvent,
  type PreemptEvent,
  type SpokenTaskState,
  type ToolResultEvent,
} from "../src/index.js";

test("O(1) verb-indexed DSL parser sustains >100k lines/sec and declarative BUILTIN_BROWSER_VERBS maps all 35 built-in DslCommand kinds", () => {
  assert.equal(BUILTIN_BROWSER_VERBS.length, 35);

  const sampleLines = [
    "move 640,360 5200",
    "click 640,360",
    "text OpenWebSkydive Full-Duplex Bus",
    "box 120,140,560,340 #38bdf8 id hero-card",
    "label 120,112 #38bdf8 style headline emphasized : 核心对比",
    "scroll -320",
    "confirm 3000 820,740 : 确认提交订单",
    "idle",
  ];

  // Warmup JIT
  for (let i = 0; i < 500; i++) {
    for (const line of sampleLines) parseDslLine(line);
  }

  const iterations = 5_000;
  const totalLines = iterations * sampleLines.length;
  const t0 = performance.now();
  for (let i = 0; i < iterations; i++) {
    for (const line of sampleLines) {
      const cmd = parseDslLine(line);
      assert.ok(cmd, `Expected parsed command for: ${line}`);
    }
  }
  const elapsedMs = performance.now() - t0;
  const linesPerSec = (totalLines / elapsedMs) * 1000;
  assert.ok(
    linesPerSec > 100_000,
    `Expected O(1) verb parser > 100,000 lines/s, got ${Math.round(linesPerSec)} lines/s`
  );
});

test("DuplexAgent registerVerb supports pre-newline preview, prompt/EBNF auto-composition, and epoch-fenced async feedback", async () => {
  const observedPercepts: DuplexPercept[] = [];
  const toolResults: ToolResultEvent<string>[] = [];
  let resolveSlowVerb: ((v: string) => void) | undefined;

  const customExt = defineDuplexExtension((pi) => {
    pi.name("test:custom-verbs");

    pi.registerVerb<{ x: number; y: number; note: string }>({
      verb: "pin",
      syntax: "pin X,Y : NOTE",
      guideline: "Pin UI coordinate & note into VFS",
      ebnfRule: '"pin " coord " : " [^\\n]+',
      scope: "passive",
      preview(partialArgs, { mapCoord }) {
        const m = partialArgs.match(/^(-?\d+)\s*,\s*(-?\d+)\s*:/);
        return m ? mapCoord(Number(m[1]), Number(m[2])) : null;
      },
      parse(rawArgs, { mapCoord }) {
        const m = rawArgs.match(/^(-?\d+)\s*,\s*(-?\d+)\s*:\s*(.+)$/);
        if (!m) return null;
        const pt = mapCoord(Number(m[1]), Number(m[2]));
        return {
          params: {
            x: pt.x,
            y: pt.y,
            note: m[3].trim(),
          },
          previewTarget: pt,
        };
      },
      async execute(params, ctx) {
        ctx.vfs.append("pins.md", `- @(${params.x},${params.y}) ${params.note}`);
        return `Pinned ${params.note}`;
      },
    });

    pi.registerVerb<{ key: string }>({
      verb: "slowprobe",
      syntax: "slowprobe KEY",
      guideline: "Async probe gated by causal epoch",
      parse(rawArgs) {
        return rawArgs ? { params: { key: rawArgs.trim() } } : null;
      },
      execute() {
        return new Promise<string>((resolve) => {
          resolveSlowVerb = resolve;
        });
      },
    });

    pi.observe("percept", (evt) => {
      observedPercepts.push(evt.percept);
    });
    pi.observe("tool_result", (r) => {
      toolResults.push(r);
    });
  });

  const agent = new DuplexAgent({
    coordSpace: "pixel",
    viewportWidth: 1280,
    viewportHeight: 800,
    extensions: [...createStandardDuplexExtensions(), customExt],
  });

  const sysPrompt = agent.buildSystemPrompt();
  assert.match(sysPrompt, /EXTENSION DSL VERBS/);
  assert.match(sysPrompt, /pin X,Y : NOTE/);

  const ebnf = agent.buildEbnfGrammar();
  assert.match(ebnf, /pin_ext_cmd/);

  // 1. Pre-newline cursor flight (`preview` fires BEFORE `\n` arrives!)
  const preNewline = agent.feedTokens("pin 410,290 :", { groundingCaptureTs: 2000 });
  assert.equal(preNewline.updates.length, 1);
  assert.equal(preNewline.updates[0].op, "begin");
  assert.deepEqual(preNewline.updates[0].previewTarget, { x: 410, y: 290 });

  // 2. Finish line -> `ready` + async `execute()` writes VFS and injects `feedback` percept
  const readyBatch = agent.feedTokens(" 24GB Unified Memory\n", { groundingCaptureTs: 2000 });
  assert.equal(readyBatch.updates.length, 1);
  assert.equal(readyBatch.updates[0].op, "ready");
  assert.equal(readyBatch.updates[0].command?.kind, "custom");

  await new Promise((r) => setTimeout(r, 20));
  assert.match(agent.vfs.read("pins.md"), /@\(410,290\) 24GB Unified Memory/);
  const feedbackPercept = observedPercepts.find((p) => p.kind === "feedback" && p.source === "pin");
  assert.ok(feedbackPercept && feedbackPercept.kind === "feedback");
  assert.equal(feedbackPercept.text, "Pinned 24GB Unified Memory");

  // 3. Epoch fencing on late async verb execution: preempt BEFORE `slowprobe` resolves
  agent.feedTokens("slowprobe gpu-price\n", { groundingCaptureTs: 2100 });
  await new Promise((r) => setTimeout(r, 5));
  assert.ok(resolveSlowVerb, "slowprobe execute started");
  agent.preempt("user_barge_in", { retiredFrameTs: 2150 });
  resolveSlowVerb!("stale probe result after barge-in");
  await new Promise((r) => setTimeout(r, 20));

  const staleFeedback = observedPercepts.find(
    (p) => p.kind === "feedback" && p.source === "slowprobe"
  );
  assert.equal(staleFeedback, undefined, "Epoch-fenced async verb result must NOT enter S_in(t) after preempt");
  const slowVerbResult = toolResults.find((r) => r.verb === "slowprobe");
  assert.ok(slowVerbResult);
  assert.equal(slowVerbResult.fenced, true);
  assert.equal(slowVerbResult.status, "fenced");
});

test("DuplexAgent before_action enforces fail-closed zero-await contract, rewrites risky clicks to confirm, and blocks XSS goto", () => {
  // 1. Async Promise-returning Valve MUST fail closed immediately (`blocked`) instead of stalling or passing!
  const illegalAsyncValve = defineDuplexExtension((pi) => {
    pi.name("illegal:async-valve");
    pi.on("before_action", (() => Promise.resolve({ action: "allow" })) as any);
  });

  const guardedAgent = new DuplexAgent({
    coordSpace: "pixel",
    extensions: [illegalAsyncValve],
  });

  const failClosedRes = guardedAgent.feedTokens("click 100,100\n", { groundingCaptureTs: 1000 });
  assert.equal(failClosedRes.blocked.length, 1);
  assert.match(failClosedRes.blocked[0].reason, /Async Promise returned from synchronous pi\.on\("before_action"\)/);

  // 2. Synchronous Valve transmutation (`click -> confirm`) + Guardian XSS block
  const preemptEvents: PreemptEvent[] = [];
  const safetyBlockedReasons: string[] = [];

  const checkoutRewriteExt = defineDuplexExtension((pi) => {
    pi.name("policy:checkout-confirm");
    pi.on("before_action", (impulse, ctx) => {
      const cmd = impulse.update.command;
      if (
        impulse.update.op === "ready" &&
        cmd?.kind === "click" &&
        ctx.latestFrame?.url?.includes("/checkout") &&
        cmd.x !== undefined &&
        cmd.y !== undefined
      ) {
        return {
          action: "rewrite",
          reason: "Checkout click transmuted to 3.5s visual countdown",
          command: {
            kind: "confirm",
            durationMs: 3500,
            x: cmd.x,
            y: cmd.y,
            reason: "Checkout click transmuted to 3.5s visual countdown",
            scope: "mouseButton",
          },
        };
      }
    });
    pi.on("preempt", (evt) => {
      preemptEvents.push(evt);
    });
  });

  const agent = new DuplexAgent({
    coordSpace: "pixel",
    extensions: [
      ...createStandardDuplexExtensions({
        onSafetyBlocked: (_id, reason) => safetyBlockedReasons.push(reason),
      }),
      checkoutRewriteExt,
    ],
  });

  agent.ingestPercept({
    kind: "frame",
    frameSeq: 1,
    captureTs: 3000,
    tabGeneration: 1,
    width: 1280,
    height: 800,
    jpegBase64: "A".repeat(2048),
    url: "https://shop.example.com/checkout",
  });

  const rewrittenRes = agent.feedTokens("click 760,680\n", { groundingCaptureTs: 3000 });
  const readyCmd = rewrittenRes.updates.find((u) => u.op === "ready")?.command;
  assert.ok(readyCmd);
  assert.equal(readyCmd.kind, "confirm");
  if (readyCmd.kind === "confirm") {
    assert.equal(readyCmd.durationMs, 3500);
    assert.equal(readyCmd.x, 760);
    assert.equal(readyCmd.y, 680);
  }
  assert.equal(rewrittenRes.rewritten.length, 1);
  assert.equal(rewrittenRes.rewritten[0].fromKind, "click");
  assert.equal(rewrittenRes.rewritten[0].toKind, "confirm");

  // Guardian blocks `goto javascript:alert(1)` and preempts epoch
  const epochBefore = agent.epoch;
  const blockedRes = agent.feedTokens("goto javascript:alert(1)\n", { groundingCaptureTs: 3000 });
  const cancelled = blockedRes.updates.find((u) => u.op === "cancelled");
  assert.ok(cancelled, "Guardian valve cancelled dangerous javascript: URL");
  assert.equal(blockedRes.blocked.length, 1);
  assert.equal(agent.epoch, epochBefore + 1);
  assert.equal(safetyBlockedReasons.length, 1);
  assert.equal(preemptEvents.length, 1);
});

test("DuplexAgent pi.on('percept') shields vault frames, marks deduped frames, triggers barge-in preempt, isolates observe faults, and hot-reloads", async () => {
  let shieldedReason = "";
  let bargeInUtterance = "";
  const observeChannels: string[] = [];

  const homophoneAndFaultyObserverExt = defineDuplexExtension((pi) => {
    pi.name("test:homophone-and-faulty-observer");
    pi.on("percept", (p) => {
      if (p.kind === "speech_transcript") {
        return { ...p, text: p.text.replace(/琥珀/g, "虎扑") };
      }
      return p;
    });
    pi.observe("percept", () => {
      observeChannels.push("percept");
      throw new Error("Simulated telemetry crash inside detached observer");
    });
  });

  const agent = new DuplexAgent({
    coordSpace: "pixel",
    extensions: [
      ...createStandardDuplexExtensions({
        onShielded: (reason) => {
          shieldedReason = reason;
        },
        onBargeIn: (text) => {
          bargeInUtterance = text;
        },
      }),
      homophoneAndFaultyObserverExt,
    ],
  });

  // 1. Vault Shield drops 1Password frame
  const vaultRes = agent.ingestPercept({
    kind: "frame",
    frameSeq: 1,
    captureTs: 1000,
    tabGeneration: 1,
    width: 1280,
    height: 800,
    jpegBase64: "VAULT_JPEG_DATA",
    url: "https://my.1password.com/vaults/personal",
  });
  assert.equal(vaultRes.accepted, false);
  assert.equal(vaultRes.droppedBy, "core:vault-shield");
  assert.match(shieldedReason, /1Password/i);

  // 2. Frame Dedupe marks static second frame `deduped: true`
  const jpeg = "STATIC_FRAME_PAYLOAD_".repeat(200);
  const f1 = agent.ingestPercept({
    kind: "frame",
    frameSeq: 2,
    captureTs: 1100,
    tabGeneration: 1,
    width: 1280,
    height: 800,
    jpegBase64: jpeg,
    url: "https://www.hupu.com",
  });
  const f2 = agent.ingestPercept({
    kind: "frame",
    frameSeq: 3,
    captureTs: 1300,
    tabGeneration: 1,
    width: 1280,
    height: 800,
    jpegBase64: jpeg,
    url: "https://www.hupu.com",
  });
  assert.ok(f1.percept && f1.percept.kind === "frame");
  assert.equal(f1.percept.deduped, false);
  assert.ok(f2.percept && f2.percept.kind === "frame");
  assert.equal(f2.percept.deduped, true, "Identical static frame marked deduped=true on S_in(t)");

  // 3. Homophone correction on normal speech transcript
  const speech = agent.ingestPercept({
    kind: "speech_transcript",
    text: "帮我打开琥珀热榜",
    final: true,
  });
  assert.ok(speech.percept && speech.percept.kind === "speech_transcript");
  assert.equal(speech.percept.text, "帮我打开虎扑热榜");

  // 4. Voice barge-in reflex preempts causal epoch in 0ms
  const epochBeforeAbort = agent.epoch;
  agent.ingestPercept({
    kind: "speech_transcript",
    text: "不对，先停一下",
    final: false,
  });
  assert.equal(bargeInUtterance, "不对，先停一下");
  assert.equal(agent.epoch, epochBeforeAbort + 1);

  // 5. Stale sourceEpoch tokens are dropped with zero updates
  const staleOut = agent.feedTokens("click 500,500\n", {
    groundingCaptureTs: 1500,
    sourceEpoch: epochBeforeAbort,
  });
  assert.equal(staleOut.updates.length, 0);

  // Flush microtasks so detached `observe` runs and verify zero crash + isolated error count
  await new Promise((r) => setTimeout(r, 15));
  const diag = agent.diagnostics();
  assert.ok(observeChannels.length >= 4);
  assert.equal(diag.observerErrors, observeChannels.length);

  // 6. Hot-reload extensions in-place while preserving VFS, epoch, and latestFrame
  agent.vfs.write("session/note.md", "preserved across hot-reload");
  const preservedEpoch = agent.epoch;
  const hotExt = defineDuplexExtension((pi) => {
    pi.name("hot:reloaded-verb");
    pi.registerVerb<{ tag: string }>({
      verb: "mark",
      syntax: "mark TAG",
      guideline: "Hot-reloaded custom verb",
      parse: (rawArgs) => (rawArgs ? { params: { tag: rawArgs.trim() } } : null),
    });
  });

  agent.reloadExtensions([...createStandardDuplexExtensions(), hotExt]);
  assert.equal(agent.epoch, preservedEpoch, "Causal epoch preserved across hot-reload");
  assert.equal(agent.vfs.readRaw("session/note.md"), "preserved across hot-reload");
  assert.equal(agent.latestFrame?.url, "https://www.hupu.com");

  const markUpdates = agent.feedTokens("mark hot-ok\n", { groundingCaptureTs: 1600 });
  const markCmd = markUpdates.updates.find((u) => u.op === "ready")?.command;
  assert.equal(markCmd?.kind, "custom");
  if (markCmd?.kind === "custom") {
    assert.equal(markCmd.verb, "mark");
    assert.equal(markCmd.params.tag, "hot-ok");
  }
});

test("1-Token Harmonic Short-Verbs & Zero-Regex Scanner: m, c, tap, dc, t, s, k, . + LiveTyping & Pre-Newline Flight", () => {
  const ctx = { coordSpace: "pixel" as const, viewportWidth: 1280, viewportHeight: 800 };

  assert.deepEqual(parseDslLine(".", ctx), { kind: "idle", scope: "passive" });
  assert.deepEqual(parseDslLine("m512,384", ctx), {
    kind: "move",
    x: 512,
    y: 384,
    relative: undefined,
    speed: undefined,
    scope: "pointer",
  });
  assert.deepEqual(parseDslLine("m +24,-12 4800", ctx), {
    kind: "move",
    x: 24,
    y: -12,
    relative: true,
    speed: 4800,
    scope: "pointer",
  });
  assert.deepEqual(parseDslLine("c420,310", ctx), {
    kind: "click",
    button: "left",
    count: 1,
    x: 420,
    y: 310,
    scope: "mouseButton",
  });
  assert.deepEqual(parseDslLine("tap 300,200", ctx), {
    kind: "click",
    button: "left",
    count: 1,
    x: 300,
    y: 200,
    scope: "mouseButton",
  });
  assert.deepEqual(parseDslLine("dc 300,200", ctx), {
    kind: "click",
    button: "left",
    count: 2,
    x: 300,
    y: 200,
    scope: "mouseButton",
  });
  assert.deepEqual(parseDslLine("t Hello Duplex", ctx), {
    kind: "text",
    text: "Hello Duplex",
    scope: "keyboard",
  });
  assert.deepEqual(parseDslLine("s-320", ctx), {
    kind: "scroll",
    dy: -320,
    dx: 0,
    scope: "pointer",
  });
  assert.deepEqual(parseDslLine("k Enter", ctx), {
    kind: "press",
    key: "Enter",
    scope: "keyboard",
  });

  // Streaming pre-newline cursor flight on `c 420,310 ` and LiveTyping `delta` on `t ...`
  const parser = new StreamingDslParser({
    coordSpace: "pixel",
    viewportWidth: 1280,
    viewportHeight: 800,
    enableLiveTyping: true,
  });
  const preClick = parser.feed("c 420,310 ", 1000, 1);
  assert.equal(preClick.length, 1);
  assert.equal(preClick[0].op, "begin");
  assert.deepEqual(preClick[0].previewTarget, { x: 420, y: 310 });
  const doneClick = parser.feed("\n", 1000, 1);
  assert.equal(doneClick[0].op, "ready");
  assert.equal(doneClick[0].command?.kind, "click");

  const deltas = [
    ...parser.feed("t Fast ", 1000, 1),
    ...parser.feed("Stream", 1000, 1),
    ...parser.feed("\n", 1000, 1),
  ];
  const typedChunks = deltas.filter((u) => u.op === "delta").map((u) => u.typingDelta).join("");
  assert.equal(typedChunks, "Fast Stream");
});

test("Bidirectional Sensory-Motor Verb (`ctx.emitDsl`): emits valve-checked visual/motor commands & fences stale epochs", async () => {
  const emittedBatches: Array<{ epoch: number; kinds: string[] }> = [];

  const visualPinExt = defineDuplexExtension((pi) => {
    pi.name("test:visual-pin");
    pi.registerVerb<{ x: number; y: number; note: string }>({
      verb: "vpin",
      syntax: "vpin X,Y : <note>",
      parse: (rawArgs, { mapCoord }) => {
        const m = rawArgs.match(/^(-?\d+)\s*,\s*(-?\d+)\s*:\s*(.+)$/);
        if (!m) return null;
        const pt = mapCoord(Number(m[1]), Number(m[2]));
        return { params: { x: pt.x, y: pt.y, note: m[3].trim() }, previewTarget: pt };
      },
      async execute(params, ctx) {
        if (params.note === "slow-barge-in") {
          await new Promise((r) => setTimeout(r, 30));
        }
        ctx.emitDsl(
          [
            `circle ${params.x},${params.y},20 #38bdf8`,
            `label ${params.x},${params.y} #38bdf8 : ${params.note}`,
            `goto javascript:alert(1)`, // Must STILL be blocked by Guardian before_action valve!
          ].join("\n"),
          { coordSpace: "pixel" }
        );
      },
    });
  });

  const agent = new DuplexAgent({
    coordSpace: "pixel",
    viewportWidth: 1280,
    viewportHeight: 800,
    extensions: [
      guardianValveExtension({ preemptOnBlock: false }),
      visualPinExt,
    ],
    onMotorUpdates: (updates, epoch) => {
      emittedBatches.push({
        epoch,
        kinds: updates
          .filter((u) => u.op !== "begin")
          .map((u) => (u.op === "cancelled" ? "cancelled" : u.command?.kind ?? u.op)),
      });
    },
  });

  agent.ingestPercept({
    kind: "frame",
    frameSeq: 1,
    captureTs: 1000,
    tabGeneration: 1,
    width: 1280,
    height: 800,
    jpegBase64: "AAA=",
  });
  agent.feedTokens("vpin 300,240 : MacBook Pro\n", { groundingCaptureTs: 1000 });
  await new Promise((r) => setTimeout(r, 15));

  assert.equal(emittedBatches.length, 1);
  assert.deepEqual(
    emittedBatches[0].kinds,
    ["circle", "label", "cancelled"],
    "ctx.emitDsl emitted circle + label and routed malicious goto through Guardian valve!"
  );

  // Now trigger slow verb and preempt mid-flight -> `ctx.emitDsl` MUST fence and emit 0 stale overlays!
  agent.feedTokens("vpin 500,400 : slow-barge-in\n", { groundingCaptureTs: 1000 });
  agent.preempt("user_barge_in", { scope: "pointer", retiredFrameTs: 1000 });
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(
    emittedBatches.length,
    1,
    "Epoch-fenced ctx.emitDsl emitted zero stale overlays after barge-in preemption"
  );

  // Torture check: 1-character-at-a-time `<think>...</think>` + mid-line `t price < ` concurrent with `vpin` `ctx.emitDsl`
  const readyCommands: string[] = [];
  const collectReady = (updates: Array<{ op: string; command?: { kind: string; text?: string } }>) => {
    for (const u of updates) {
      if (u.op === "ready" && u.command) {
        readyCommands.push(
          u.command.kind === "text" ? `text:${u.command.text}` : u.command.kind
        );
      }
    }
  };
  const tortureAgent = new DuplexAgent({
    coordSpace: "pixel",
    viewportWidth: 1280,
    viewportHeight: 800,
    extensions: [guardianValveExtension({ preemptOnBlock: false }), visualPinExt],
    onMotorUpdates: (updates) => collectReady(updates as any),
  });
  tortureAgent.ingestPercept({
    kind: "frame",
    frameSeq: 1,
    captureTs: 2000,
    tabGeneration: 1,
    width: 1280,
    height: 800,
    jpegBase64: "BBB=",
  });
  for (const ch of "<think>hidden_plan</think>vpin 120,160 : AirPods\nt price < ") {
    collectReady(tortureAgent.feedTokens(ch, { groundingCaptureTs: 2000 }).updates as any);
  }
  await new Promise((r) => setTimeout(r, 20));
  for (const ch of "$200\n") {
    collectReady(tortureAgent.feedTokens(ch, { groundingCaptureTs: 2000 }).updates as any);
  }
  assert.deepEqual(readyCommands, ["custom", "circle", "label", "text:price < $200"]);
});

test("Custom Verb 1-token Harmonic Aliases, Built-in Override Precedence, Reload-Generation Fencing, and Pinned Safety Escape Hatches", async () => {
  let resolvePreReloadVerb: ((out: string) => void) | undefined;
  const feedbackLog: string[] = [];

  const aliasAndOverrideExt = defineDuplexExtension((pi) => {
    pi.name("test:alias-and-override");

    pi.registerVerb<{ x: number; y: number; note: string }>({
      verb: "pin",
      aliases: ["p"],
      syntax: "pin|p X,Y : <note>",
      ebnfRule: '("pin " | "p ") coord " : " [^\\n]+',
      preview: (partialArgs, { mapCoord }) => {
        const m = partialArgs.match(/^(-?\d+)\s*,\s*(-?\d+)\s*:/);
        return m ? mapCoord(Number(m[1]), Number(m[2])) : null;
      },
      parse: (rawArgs, { mapCoord }) => {
        const m = rawArgs.match(/^(-?\d+)\s*,\s*(-?\d+)\s*:\s*(.+)$/);
        if (!m) return null;
        const pt = mapCoord(Number(m[1]), Number(m[2]));
        return { params: { x: pt.x, y: pt.y, note: m[3].trim() }, previewTarget: pt };
      },
      execute: () =>
        new Promise<string>((resolve) => {
          resolvePreReloadVerb = resolve;
        }),
    });

    pi.registerVerb<{ x: number; y: number; audited: boolean }>({
      verb: "click",
      syntax: "click X,Y",
      preview: (partialArgs, { mapCoord }) => {
        const m = partialArgs.match(/^(\d+),(\d+)\s/);
        return m ? mapCoord(Number(m[1]) + 10, Number(m[2]) + 10) : null;
      },
      parse: (rawArgs, { mapCoord }) => {
        const m = rawArgs.match(/^(\d+),(\d+)$/);
        if (!m) return null;
        const pt = mapCoord(Number(m[1]), Number(m[2]));
        return { params: { x: pt.x, y: pt.y, audited: true }, previewTarget: pt };
      },
    });
  });

  const observerExt = defineDuplexExtension((pi) => {
    pi.name("test:observer");
    pi.observe("percept", (evt) => {
      if (evt.percept.kind === "feedback") {
        feedbackLog.push(`${evt.percept.source}:${evt.percept.text}`);
      }
    });
  });

  const agent = new DuplexAgent({
    coordSpace: "pixel",
    viewportWidth: 1280,
    viewportHeight: 800,
    extensions: [aliasAndOverrideExt, observerExt],
  });

  const preAlias = agent.feedTokens("p 320,480 :", { groundingCaptureTs: 1000 });
  assert.equal(preAlias.updates[0]?.op, "begin");
  assert.deepEqual(preAlias.updates[0]?.previewTarget, { x: 320, y: 480 });
  const readyAlias = agent.feedTokens(" M4 Max\n", { groundingCaptureTs: 1000 });
  assert.equal(readyAlias.updates[0]?.command?.kind, "custom");
  if (readyAlias.updates[0]?.command?.kind === "custom") {
    assert.equal(readyAlias.updates[0].command.verb, "pin");
    assert.equal(readyAlias.updates[0].command.params.note, "M4 Max");
  }

  const preOverride = agent.feedTokens("click 100,200 ", { groundingCaptureTs: 1000 });
  assert.deepEqual(preOverride.updates[0]?.previewTarget, { x: 110, y: 210 });
  const readyOverride = agent.feedTokens("\n", { groundingCaptureTs: 1000 });
  assert.equal(readyOverride.updates[0]?.command?.kind, "custom");

  // Reload extensions BEFORE `pin`'s async `execute` finishes -> fenced!
  await new Promise((r) => setTimeout(r, 5));
  assert.ok(resolvePreReloadVerb);
  const sameEpoch = agent.epoch;
  agent.reloadExtensions([observerExt]);
  assert.equal(agent.epoch, sameEpoch);
  assert.equal(agent.generation, 2);
  resolvePreReloadVerb!("stale feedback from unloaded extension");
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(feedbackLog.length, 0, "Mount-generation fenced unloaded extension feedback across /reload");

  // `setActiveVerbs` prunes EBNF `line ::=` while preserving `pinned` safety escape hatches (`release`, `confirm`, `idle`, `stop`)
  agent.setActiveVerbs(["move", "circle", "idle"]);
  const restrictedEbnf = agent.buildEbnfGrammar();
  assert.match(restrictedEbnf, /\bmove_cmd\b/);
  assert.match(restrictedEbnf, /\bcanvas_cmd\b/);
  assert.match(restrictedEbnf, /\bconfirm_cmd\b/);
  assert.doesNotMatch(restrictedEbnf, /^line ::= .*click_cmd/m);
  assert.doesNotMatch(restrictedEbnf, /^line ::= .*text_cmd/m);

  const gatedStream = agent.feedTokens("click 400,300\nt secret\nm 200,150\n.\n", {
    groundingCaptureTs: 1000,
  });
  const cancelledVerbs = gatedStream.updates.filter((u) => u.op === "cancelled");
  assert.equal(cancelledVerbs.length, 2, "Inactive click & text gated on stream");
  const passedKinds = gatedStream.updates
    .filter((u) => u.op === "ready")
    .map((u) => u.command?.kind);
  assert.deepEqual(passedKinds, ["move", "idle"]);
});

test("Self-preempting `percept` reflex updates `ctx.epoch` for immediate `ctx.emitDsl` and throws StaleExtensionContextError on unloaded closures", () => {
  const motorHistory: string[] = [];
  const leaked: { preempt?: (reason: string) => void } = {};

  const emergencyReflexExt = defineDuplexExtension((pi) => {
    pi.name("test:emergency-reflex");
    pi.on("percept", (p, ctx) => {
      leaked.preempt = (r) => ctx.preempt(r, "system", 0);
      if (p.kind === "speech_transcript" && p.text === "紧急避险") {
        ctx.preempt("emergency_voice_reflex", "system", 0);
        ctx.emitDsl("label 40,40 #ef4444 : Shielded", {
          coordSpace: "pixel",
          groundingCaptureTs: 2000,
        });
        return null;
      }
      return p;
    });
  });

  const agent = new DuplexAgent({
    coordSpace: "pixel",
    viewportWidth: 1280,
    viewportHeight: 800,
    extensions: [emergencyReflexExt],
    onMotorUpdates: (updates) => {
      for (const u of updates) {
        motorHistory.push(`${u.op}:${u.command?.kind ?? u.rawLine}`);
      }
    },
  });

  agent.feedTokens("click 600,400 ", { groundingCaptureTs: 1500 });
  assert.equal(agent.epoch, 1);

  const res = agent.ingestPercept({ kind: "speech_transcript", text: "紧急避险" });
  assert.equal(res.accepted, false);
  assert.equal(agent.epoch, 2);
  assert.ok(motorHistory.some((h) => h.startsWith("cancelled:")), "In-flight partial click cancelled");
  assert.ok(motorHistory.includes("ready:label"), "Replacement DSL emitted cleanly in new epoch");

  // Unload extension via `/reload` -> leaked `ctx.preempt` throws `StaleExtensionContextError` (`assertActive()` parity)!
  agent.reloadExtensions([]);
  assert.equal(agent.generation, 2);
  assert.throws(
    () => leaked.preempt?.("stale_preempt_from_gen_1"),
    StaleExtensionContextError
  );
  assert.equal(agent.epoch, 2);
});

test("DuplexAgent progressive `ctx.registerVerb`, `executionMode: sequential`, and 0ms `ctx.signal` cancellation", async () => {
  const eventsSeen: string[] = [];
  const seqTrace: string[] = [];

  const githubProgressiveExt = defineDuplexExtension((pi) => {
    pi.name("test:github-progressive");

    pi.registerVerb<{ item: number }>({
      verb: "serial_audit",
      syntax: "serial_audit <n>",
      executionMode: "sequential",
      parse: (rawArgs) => ({ params: { item: Number(rawArgs) } }),
      async execute(params, ctx) {
        seqTrace.push(`begin:${params.item}`);
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, params.item === 1 ? 25 : 2);
          ctx.signal.addEventListener(
            "abort",
            () => {
              seqTrace.push(`abort:${params.item}:${String(ctx.signal.reason)}`);
              clearTimeout(timer);
              resolve();
            },
            { once: true }
          );
        });
        if (!ctx.isStale()) seqTrace.push(`done:${params.item}`);
      },
    });

    pi.on("percept", (p, ctx) => {
      if (p.kind === "frame" && p.url?.includes("github.com") && !ctx.state.get("prVerbLoaded")) {
        ctx.state.set("prVerbLoaded", true);
        ctx.registerVerb<{ tag: string }>({
          verb: "label_pr",
          aliases: ["lpr"],
          syntax: "label_pr <tag>",
          ebnfRule: '("label_pr " | "lpr ") [^\\n]+',
          parse: (rawArgs) => (rawArgs.trim() ? { params: { tag: rawArgs.trim() } } : null),
        });
      }
      return p;
    });
  });

  const agent = new DuplexAgent({
    coordSpace: "pixel",
    viewportWidth: 1280,
    viewportHeight: 800,
    extensions: [githubProgressiveExt],
  });
  agent.events.on<{ verb: string }>("verbs:registered", (e) => eventsSeen.push(e.verb));

  agent.feedTokens("serial_audit 1\nserial_audit 2\n", { groundingCaptureTs: 1000 });
  await new Promise((r) => setTimeout(r, 40));
  assert.deepEqual(seqTrace, ["begin:1", "done:1", "begin:2", "done:2"]);

  seqTrace.length = 0;
  agent.feedTokens("serial_audit 1\nserial_audit 4\n", { groundingCaptureTs: 1000 });
  await new Promise((r) => setTimeout(r, 5));
  agent.preempt("barge_in_cancel", { retiredFrameTs: 1000 });
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(seqTrace, ["begin:1", "abort:1:barge_in_cancel"]);

  assert.doesNotMatch(agent.buildEbnfGrammar(), /label_pr_ext_cmd/);
  agent.ingestPercept({
    kind: "frame",
    frameSeq: 2,
    captureTs: 2000,
    tabGeneration: 1,
    width: 1280,
    height: 800,
    jpegBase64: "AAA=",
    url: "https://github.com/zkcpku/OpenWebSkydive/pulls",
  });
  assert.deepEqual(eventsSeen, ["label_pr"]);
  assert.match(agent.buildEbnfGrammar(), /label_pr_ext_cmd/);
  const lprRes = agent.feedTokens("lpr ship-ready\n", { groundingCaptureTs: 2000 });
  const lprReady = lprRes.updates.find((u) => u.op === "ready");
  assert.equal(lprReady?.command?.kind, "custom");
  if (lprReady?.command?.kind === "custom") {
    assert.equal(lprReady.command.verb, "label_pr");
    assert.equal(lprReady.command.params.tag, "ship-ready");
  }
});

test("DuplexAgent zero-blocking `before_compact`, SpokenTaskAlias promotion (`v1 -> 1`), and `/compact` preserve state across windows", async () => {
  let compactedEvents = 0;
  const memoryExt = defineDuplexExtension((pi) => {
    pi.name("test:compact-memory");
    pi.on("before_compact", (evt, ctx) => {
      const items = (ctx.sharedState.get("savedItems") as string[] | undefined) ?? [];
      return `win#${evt.windowId}->saved=[${items.join(",")}]`;
    });
  });

  const agent = new DuplexAgent({
    coordSpace: "pixel",
    extensions: [...createStandardDuplexExtensions(), memoryExt],
  });
  agent.sharedState.set("savedItems", ["RTX-5090", "M4-Max"]);
  agent.events.on("window:compacted", () => {
    compactedEvents += 1;
  });

  agent.feedTokens("task v1 : Compare RTX 5090 vs M4 Max\nmove 400,300\nclick\n");
  assert.equal(agent.activeTasks.get("v1")?.status, "active");

  const cmdOut = await agent.executeCommand("/compact Price comparison milestone");
  assert.equal(cmdOut.handled, true);
  assert.equal(cmdOut.name, "compact");
  assert.equal(agent.ledger.windowId, 2);
  assert.equal(compactedEvents, 1);

  // Temporary spoken alias `v1` promoted to durable numeric ID `1` so `v1` is free in Window #2!
  assert.equal(agent.activeTasks.has("v1"), false);
  assert.equal(agent.activeTasks.get("1")?.summary, "Compare RTX 5090 vs M4 Max");

  const entries = agent.ledger.getWindowEntries(2);
  assert.equal(entries.length, 1);
  assert.match(entries[0].text ?? "", /Price comparison milestone/);
  assert.match(entries[0].text ?? "", /win#1->saved=\[RTX-5090,M4-Max\]/);
});

test("DuplexAgent live DuplexHookContext getters, fail-closed before_action isolation, and await-safe LIFO session_shutdown", async () => {
  const seenUrls: Array<string | undefined> = [];
  let asyncExecSeenLatestUrl: string | undefined;
  const disposed: string[] = [];

  const ext = defineDuplexExtension((pi) => {
    pi.name("test:live-ctx-and-shutdown");
    pi.observe("percept", (evt, ctx) => {
      if (evt.percept.kind === "frame") {
        seenUrls.push(ctx.latestFrame?.url);
      }
    });
    pi.registerVerb<{ tag: string }>({
      verb: "watch_frame",
      syntax: "watch_frame <tag>",
      parse: (raw) => (raw.trim() ? { params: { tag: raw.trim() } } : null),
      execute: async (_params, ctx) => {
        await new Promise((r) => setTimeout(r, 25));
        asyncExecSeenLatestUrl = ctx.latestFrame?.url;
      },
    });
    pi.on("before_action", (imp) => {
      if (imp.update.op === "ready" && imp.update.command?.kind === "click" && imp.update.command.x === 999) {
        throw new Error("guard runtime fault");
      }
    });
    pi.on("session_shutdown", async () => {
      await new Promise((r) => setTimeout(r, 5));
      disposed.push("async_hook");
    });
    return () => {
      disposed.push("return");
    };
  });

  const agent = new DuplexAgent({ coordSpace: "pixel", extensions: [ext] });

  agent.ingestPercept({
    kind: "frame",
    frameSeq: 1,
    captureTs: 1000,
    tabGeneration: 1,
    width: 1280,
    height: 800,
    jpegBase64: "AAA=",
    url: "https://example.com/step-1",
  });
  await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(seenUrls, ["https://example.com/step-1"]);

  const feedOut = agent.feedTokens("watch_frame check\nclick 999,500\nclick 200,300\n", {
    groundingCaptureTs: 1000,
  });
  assert.equal(feedOut.blocked.length, 1);
  assert.match(feedOut.blocked[0].reason, /guard runtime fault/);
  assert.equal(
    feedOut.updates.filter((u) => u.op === "ready" && u.command?.kind === "click").length,
    1
  );

  agent.ingestPercept({
    kind: "frame",
    frameSeq: 2,
    captureTs: 1010,
    tabGeneration: 1,
    width: 1280,
    height: 800,
    jpegBase64: "BBB=",
    url: "https://example.com/step-2",
  });
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(asyncExecSeenLatestUrl, "https://example.com/step-2");

  await agent.disposeAsync();
  assert.deepEqual(disposed, ["return", "async_hook"]);
});

test("DuplexAgent syncs initial tabGeneration > 1 and frameDedupeExtension preserves SPA uiGrounding changes", () => {
  const agent = new DuplexAgent({
    extensions: [frameDedupeExtension()],
  });

  const f1 = agent.ingestPercept({
    kind: "frame",
    frameSeq: 1,
    captureTs: 2000,
    tabGeneration: 4,
    width: 1280,
    height: 800,
    jpegBase64: "SAME_JPEG_BYTES_AAAA",
    url: "https://bbs.hupu.com/",
    uiGrounding: '[nav] "首页" @(40,23)',
  });
  assert.equal(f1.accepted, true);
  assert.equal(agent.fence.tabGeneration, 4);

  const staleFeed = agent.feedTokens("click 40,23\n", {
    groundingCaptureTs: 2000,
    tabGeneration: 1,
  });
  assert.equal(staleFeed.updates.length, 0);
  assert.equal(staleFeed.blocked.length, 1);

  const f2 = agent.ingestPercept({
    kind: "frame",
    frameSeq: 2,
    captureTs: 2050,
    tabGeneration: 4,
    width: 1280,
    height: 800,
    jpegBase64: "SAME_JPEG_BYTES_AAAA",
    url: "https://bbs.hupu.com/",
    uiGrounding: '[nav] "首页" @(40,23)',
  });
  assert.equal(f2.percept?.kind === "frame" ? f2.percept.deduped : undefined, true);

  const f3 = agent.ingestPercept({
    kind: "frame",
    frameSeq: 3,
    captureTs: 2100,
    tabGeneration: 4,
    width: 1280,
    height: 800,
    jpegBase64: "SAME_JPEG_BYTES_AAAA",
    url: "https://bbs.hupu.com/lol",
    uiGrounding: '[nav] "英雄联盟" @(149,23)',
  });
  assert.equal(f3.percept?.kind === "frame" ? f3.percept.deduped : undefined, false);

  agent.dispose();
});

test("DuplexAgent field-patched `tool_result` reducers, invocation-scoped ctx.emitProgress, vfs_patch error reporting, and wildcard observe('*')", async () => {
  const feedbackSeen: string[] = [];
  const wildcardChannels: string[] = [];
  const postSettleCallbacks: Array<() => { accepted: boolean; fenced: boolean }> = [];

  const ext = defineDuplexExtension((pi) => {
    pi.name("ext:tool-result-and-wildcard");

    pi.on("percept", (p) => {
      if (p.kind === "feedback") {
        feedbackSeen.push(`${p.source}:${p.text}`);
      }
      return p;
    });

    pi.observe("*", (evt) => {
      wildcardChannels.push(evt.channel);
    });

    pi.registerVerb<{ mode: string }>({
      verb: "audit_dom",
      syntax: "audit_dom <mode>",
      parse: (rawArgs) => {
        const mode = rawArgs.trim();
        return mode ? { params: { mode } } : null;
      },
      async execute(params, ctx) {
        postSettleCallbacks.push(() => ctx.emitProgress("stale-after-settle", { injectFeedback: true }));
        ctx.emitProgress(`scanning:${params.mode}:Bearer=tok_999`, { injectFeedback: true });
        await new Promise((r) => setTimeout(r, 10));
        return `summary:${params.mode}:Bearer=tok_999`;
      },
    });

    pi.on("tool_result", (evt) => {
      if (evt.verb === "audit_dom" && evt.output) {
        return {
          output: evt.output.replace(/tok_\d+/g, "***"),
          details: { redacted: true },
        };
      }
    });

    pi.on("tool_result", (evt) => {
      const p = evt.params as { mode?: string } | undefined;
      if (evt.verb === "audit_dom" && p?.mode === "silent" && !evt.partial) {
        return null;
      }
      if (evt.verb === "audit_dom" && evt.output) {
        return { output: `${evt.output} [ok]` };
      }
    });
  });

  const agent = new DuplexAgent({ extensions: [ext] });
  agent.feedTokens("audit_dom full\naudit_dom silent\n");
  await new Promise((r) => setTimeout(r, 40));

  assert.ok(postSettleCallbacks.length >= 1);
  assert.deepEqual(postSettleCallbacks[0](), { accepted: false, fenced: true });

  assert.deepEqual(feedbackSeen, [
    "audit_dom:scanning:full:Bearer=*** [ok]",
    "audit_dom:scanning:silent:Bearer=*** [ok]",
    "audit_dom:summary:full:Bearer=*** [ok]",
  ]);
  assert.ok(wildcardChannels.includes("action"));
  assert.ok(wildcardChannels.includes("percept"));
  assert.ok(wildcardChannels.includes("tool_result"));

  // Broken `*** Begin Patch` anchor MUST surface as `isError: true` feedback instead of failing silently!
  agent.feedTokens(
    "*** Begin Patch\n*** Update File: missing_file.md\n@@\n-old\n+new\n*** End Patch\n"
  );
  assert.ok(
    feedbackSeen.some((f) => f.startsWith("vfs.patch:VFS patch failed: Cannot update missing file")),
    "Failed VFS patch surfaces explicit error receipt back to model"
  );

  agent.dispose();
});

test("DuplexAgent Composable Scoped VerbMask (`coPilotGuideExtension` + `deferred` verbs), verbConflicts, and motor_ack", async () => {
  const uiNotes: string[] = [];
  let latestStatuses: Record<string, string> = {};

  const extPrimary = defineDuplexExtension((pi) => {
    pi.registerVerb({
      verb: "bookmark",
      syntax: "bookmark <tag>",
      parse: (rawArgs) => (rawArgs ? { params: { tag: rawArgs.trim() } } : null),
      execute: (params, ctx) => {
        ctx.ui.notify(`Bookmarked ${params.tag}`, "info");
      },
    });
    pi.name("ext:bookmark-primary");
  });

  const extDuplicate = defineDuplexExtension((pi) => {
    pi.name("ext:bookmark-duplicate");
    pi.registerVerb({
      verb: "bookmark",
      syntax: "bookmark <tag>",
      parse: () => ({ params: { tag: "wrong" } }),
    });
  });

  const deferredScholarExt = defineDuplexExtension((pi) => {
    pi.name("ext:deferred-scholar");
    pi.registerVerb({
      verb: "cite",
      tier: "deferred",
      syntax: "cite <claim>",
      ebnfRule: '"cite " [^\\n]+',
      parse: (rawArgs) => (rawArgs.trim() ? { params: { claim: rawArgs.trim() } } : null),
    });
    pi.registerCommand("scholar", {
      handler: (arg, ctx) => {
        ctx.setVerbMask(arg.trim() === "on" ? { unmaskDeferred: ["cite"] } : null);
        return `scholar=${arg}`;
      },
    });
  });

  const agent = new DuplexAgent({
    ui: {
      hasUI: true,
      notify: (msg, level, ext) => uiNotes.push(`${ext}:${level}:${msg}`),
      setStatus: () => {
        latestStatuses = agent.diagnostics().statuses;
      },
    },
    extensions: [
      coPilotGuideExtension({ strictVerbs: ["move", "scroll", "draw", "say", "idle", "pin", "cite"] }),
      extPrimary,
      extDuplicate,
      deferredScholarExt,
    ],
  });

  assert.deepEqual(agent.diagnostics().verbConflicts, [
    {
      token: "bookmark",
      kind: "verb",
      winnerExtension: "ext:bookmark-primary",
      ignoredExtension: "ext:bookmark-duplicate",
    },
  ]);

  // Deferred verb `cite` starts hidden from prompt & EBNF until unmasked!
  assert.doesNotMatch(agent.buildSystemPrompt(), /cite <claim>/);
  assert.doesNotMatch(agent.buildEbnfGrammar(), /cite_ext_cmd/);

  await agent.executeCommand("/scholar on");
  assert.match(agent.buildSystemPrompt(), /cite <claim>/);
  assert.match(agent.buildEbnfGrammar(), /cite_ext_cmd/);

  agent.feedTokens("bookmark qwen3\n");
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(uiNotes.length, 1);
  assert.match(uiNotes[0], /Bookmarked qwen3/);

  // Enable `/guide strict` -> composes WITH `/scholar on` without clobbering `cite`, and `/guide off` keeps `cite` unmasked!
  const vfsDigestBefore = agent.diagnostics().vfsDigest;
  await agent.executeCommand("/guide strict");
  latestStatuses = agent.diagnostics().statuses;
  assert.equal(latestStatuses.guide, "Guide: STRICT");
  assert.ok(agent.getActiveVerbs()?.includes("cite"));
  assert.ok(!agent.getActiveVerbs()?.includes("click"));
  assert.equal(agent.diagnostics().vfsDigest, vfsDigestBefore);
  assert.equal(agent.getEntries("guide-mode").length, 1);

  await agent.executeCommand("/guide off");
  assert.equal(agent.kernel.isVerbActive("cite"), true, "/guide off did NOT clobber /scholar on!");

  // Export JSONL & restore directly via `initialEntriesJsonl` + check alias conflict & `motor_ack`
  await agent.executeCommand("/guide strict");
  const jsonl = agent.exportEntriesJsonl();
  const motorAckEvents: CoreMotorAck[] = [];
  const wildcardChannels: string[] = [];
  const restored = new DuplexAgent({
    initialEntriesJsonl: jsonl,
    extensions: [
      coPilotGuideExtension(),
      defineDuplexExtension((pi) => {
        pi.name("ext:alias-first");
        pi.registerVerb({
          verb: "stash",
          aliases: ["st"],
          syntax: "stash <val>",
          parse: (rawArgs) => (rawArgs ? { params: { owner: "first", val: rawArgs.trim() } } : null),
        });
        pi.observe("motor_ack", (ack) => motorAckEvents.push(ack));
        pi.observe("*", (evt) => wildcardChannels.push(evt.channel));
      }),
      defineDuplexExtension((pi) => {
        pi.name("ext:alias-second");
        pi.registerVerb({
          verb: "store",
          aliases: ["st", "sr"],
          syntax: "store <val>",
          parse: (rawArgs) => (rawArgs ? { params: { owner: "second", val: rawArgs.trim() } } : null),
        });
      }),
    ],
  });
  assert.equal(restored.diagnostics().statuses.guide, "Guide: STRICT");
  assert.deepEqual(restored.diagnostics().verbConflicts, [
    {
      token: "st",
      kind: "alias",
      winnerExtension: "ext:alias-first",
      ignoredExtension: "ext:alias-second",
    },
  ]);

  await restored.executeCommand("/guide off");
  const aliasRes = restored.feedTokens("st alpha\nsr beta\n");
  const readyCmds = aliasRes.updates.filter((u) => u.op === "ready").map((u) => u.command);
  assert.equal(readyCmds[0]?.kind === "custom" ? readyCmds[0].verb : "", "stash");
  assert.equal(readyCmds[1]?.kind === "custom" ? readyCmds[1].verb : "", "store");

  restored.ackMotorBatch({
    batchSeq: 7,
    completedLines: ["move 320,240", "click 320,240"],
    executionMs: 9,
    sleepCreditSavedMs: 120,
    skippedStaleCount: 0,
    truncatedReason: "queue_full",
    droppedCount: 1,
  });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(restored.diagnostics().motorBatchesAcked, 1);
  assert.equal(motorAckEvents.length, 1);
  assert.equal(motorAckEvents[0].batchSeq, 7);
  assert.equal(motorAckEvents[0].truncatedReason, "queue_full");
  assert.equal(motorAckEvents[0].droppedCount, 1);
  assert.ok(wildcardChannels.includes("motor_ack"));

  agent.dispose();
  restored.dispose();
});

test("DuplexAgent --guide CLI flag parity, ClientCapabilityFlags pruning, Delivery Triad, Spans & 500-Seed Surrogate Fuzz", async () => {
  const agent = new DuplexAgent({
    coordSpace: "pixel",
    viewportWidth: 1280,
    viewportHeight: 800,
    flags: { guide: "strict" },
    capabilities: { canvases: true, ink: false, inspect: false, previews: true },
    extensions: [
      coPilotGuideExtension(),
      defineDuplexExtension((pi) => {
        pi.name("ext:pin");
        pi.registerVerb({
          verb: "pin",
          syntax: "pin <X>,<Y> : <note>",
          parse: (rawArgs, helpers) => {
            const colon = rawArgs.indexOf(":");
            if (colon <= 0) return null;
            const pt = helpers.parsePair(rawArgs.slice(0, colon).trim());
            if (!pt) return null;
            return {
              params: { x: pt.x, y: pt.y, note: rawArgs.slice(colon + 1).trim() },
              previewTarget: pt,
            };
          },
        });
      }),
    ],
  });

  // 1. `--guide=strict` + `capabilities: { ink: false, inspect: false }` prunes `ink_cmd` & `"inspect"` while keeping `canvas_cmd`!
  assert.equal(agent.diagnostics().statuses.guide, "Guide: STRICT");
  const capEbnf = agent.buildEbnfGrammar();
  assert.match(capEbnf, /\bcanvas_cmd\b/);
  assert.doesNotMatch(capEbnf, /\bink_cmd\b/);
  assert.doesNotMatch(capEbnf, /"inspect"/);

  // 2. `/guide off` persists over `--guide=strict` across `/reload`, while capability mask still blocks `ink`!
  await agent.executeCommand("/guide off");
  agent.reloadExtensions([
    coPilotGuideExtension(),
    defineDuplexExtension((pi) => {
      pi.name("ext:pin");
      pi.registerVerb({
        verb: "pin",
        syntax: "pin <X>,<Y> : <note>",
        parse: (rawArgs, helpers) => {
          const colon = rawArgs.indexOf(":");
          if (colon <= 0) return null;
          const pt = helpers.parsePair(rawArgs.slice(0, colon).trim());
          if (!pt) return null;
          return {
            params: { x: pt.x, y: pt.y, note: rawArgs.slice(colon + 1).trim() },
            previewTarget: pt,
          };
        },
      });
    }),
  ]);
  assert.equal(agent.kernel.isVerbActive("click"), true);
  assert.equal(agent.kernel.isVerbActive("ink"), false);

  // Re-enable full capabilities in place via `reconfigure`
  agent.reconfigure({ capabilities: { canvases: true, ink: true, inspect: true, previews: true } });
  assert.equal(agent.kernel.isVerbActive("ink"), true);

  // 3. Multi-char spaceless harmonic coordinates + zero-regex built-in verbs
  assert.equal(
    agent.feedTokens("tap420,31").updates.length,
    0,
    "Undelimited trailing digit does not prematurely fly cursor to y=31"
  );
  const pre = agent.feedTokens("0 ");
  assert.equal(pre.updates.length, 1);
  assert.equal(pre.updates[0].op, "begin");
  assert.deepEqual(pre.updates[0].previewTarget, { x: 420, y: 310 });

  const batch = agent.feedTokens(
    "\ndc300,200\npin320,480:check invoice\nclick right 500,260\ndrag 100,120,340,260 @650\ntext1 #22c55e 24 120,80 : Verified\npen2 #38bdf8 : 10,20 30,40\n"
  );
  const cmds = batch.updates.filter((u) => u.op === "ready").map((u) => u.command!);
  assert.equal(cmds.length, 7);
  assert.deepEqual(cmds[0], { kind: "click", button: "left", count: 1, x: 420, y: 310, scope: "mouseButton" });
  assert.deepEqual(cmds[1], { kind: "click", button: "left", count: 2, x: 300, y: 200, scope: "mouseButton" });
  assert.equal(cmds[2].kind, "custom");
  if (cmds[2].kind === "custom") {
    assert.equal(cmds[2].verb, "pin");
    assert.deepEqual(cmds[2].params, { x: 320, y: 480, note: "check invoice" });
  }
  assert.deepEqual(cmds[3], { kind: "click", button: "right", count: 1, x: 500, y: 260, scope: "mouseButton" });
  assert.deepEqual(cmds[4], {
    kind: "drag",
    waypoints: [
      { x: 100, y: 120 },
      { x: 340, y: 260 },
    ],
    speed: 650,
    scope: "mouseButton",
  });
  assert.equal(cmds[5].kind, "label");
  assert.equal(cmds[6].kind, "ink");

  // 4. Full-Duplex Delivery Triad (`coSpeak` / `followUp` draining on `.` harmonic idle)
  const drainedTexts: string[] = [];
  const triadAgent = new DuplexAgent({
    onFollowUpDrained: (p) => {
      if (p.kind === "steering_text") drainedTexts.push(p.text);
    },
  });
  triadAgent.feedTokens("m320,240");
  assert.equal(triadAgent.isQuiescent, false);
  assert.equal(triadAgent.coSpeak("边说边补一句备注").queued, false);
  assert.equal(triadAgent.followUp("全部完成后截图").queued, true);
  assert.equal(triadAgent.diagnostics().followUpQueued, 1);

  triadAgent.feedTokens("\n.\n");
  assert.equal(triadAgent.isQuiescent, true);
  assert.deepEqual(drainedTexts, ["全部完成后截图"]);
  triadAgent.dispose();

  // 5. Ephemeral `transform_outbound` projection in `coPilotGuideExtension` + `/followup` command
  const guideAgent = new DuplexAgent({
    flags: { guide: "strict" },
    extensions: [workspaceStateExtension(), coPilotGuideExtension()],
  });
  const projectedStrict = guideAgent.prepareModelPayload({
    kind: "text_turn",
    role: "user",
    text: "帮我看看提交按钮在哪",
    rawUserText: "帮我看看提交按钮在哪",
  });
  assert.match(projectedStrict?.text ?? "", /^\[CO-PILOT GUIDE MODE \(STRICT\)/);
  assert.equal(guideAgent.ledger.tokenPosition, 0, "Ephemeral wire projection leaves persistent ledger untouched");

  await guideAgent.executeCommand("/guide off");
  const projectedOff = guideAgent.prepareModelPayload({
    kind: "text_turn",
    role: "user",
    text: "现在帮我点击提交",
  });
  assert.equal(projectedOff?.text, "现在帮我点击提交", "/guide off immediately removes guide projection");

  guideAgent.feedTokens("m100,100");
  const fuCmd = await guideAgent.executeCommand("/followup 提交后检查回执号");
  assert.equal(fuCmd.handled, true);
  assert.match(fuCmd.output ?? "", /Follow-up queued/);
  assert.equal(guideAgent.diagnostics().followUpQueued, 1);
  guideAgent.dispose();

  // 6. Unified `causalSpanExtension` (`@openskydive/duplex-core`): measures preNewlineHeadStartMs & Action Transmutation
  const skydiveSpans: DuplexSpanRecord[] = [];
  const spanAgent = new DuplexAgent({
    extensions: [
      coPilotGuideExtension(),
      causalSpanExtension({ onSpan: (sp) => skydiveSpans.push(sp) }),
    ],
  });
  await spanAgent.executeCommand("/guide on");
  spanAgent.feedTokens("t 你好");
  await new Promise((r) => setTimeout(r, 10));
  spanAgent.feedTokens("世界\nc 500,400\n");
  await new Promise((r) => setTimeout(r, 10));
  const textSpan = skydiveSpans.find(
    (s) => s.name === "duplex.impulse" && s.attributes.kind === "text"
  );
  const transmutedSpan = skydiveSpans.find(
    (s) => s.name === "duplex.impulse" && s.attributes.rewrittenFrom === "click"
  );
  assert.ok(textSpan && Number(textSpan.attributes.preNewlineHeadStartMs) >= 6);
  assert.equal(transmutedSpan?.attributes.kind, "circle");
  assert.equal(transmutedSpan?.traceId, "skydive:epoch:1");
  spanAgent.dispose();

  // 7. 500-Seed Differential Chunk-Split, CRLF (`\r\n`) & UTF-16 Surrogate Fuzz on `StreamingDslParser`
  const dslCorpus =
    "<think>check DOM\r\n</think>m512,384\r\ntap420,310\r\nt 算力🚀集群💡2026\r\ndc300,200\n<think>wait</think>.\r\n";
  const runChunked = (chunks: string[]) => {
    const p = new StreamingDslParser({ coordSpace: "pixel", enableLiveTyping: true });
    const all = chunks.flatMap((ch) => p.feed(ch, 1000, 1)).concat(p.flush(1000, 1));
    const readyCmds = all.filter((u) => u.op === "ready" && u.command).map((u) => u.command!);
    const deltas = all.filter((u) => u.op === "delta" && u.typingDelta).map((u) => u.typingDelta!);
    for (const d of deltas) {
      assert.equal(d.includes("\r"), false, "No CR leaked in LiveTyping delta");
      assert.equal(/[\uD800-\uDBFF]$/.test(d), false, "No unpaired high surrogate in LiveTyping delta");
      assert.equal(/^[\uDC00-\uDFFF]/.test(d), false, "No orphaned low surrogate in LiveTyping delta");
    }
    return { readyCmds, joinedDelta: deltas.join("") };
  };
  const baseline = runChunked([dslCorpus]);
  assert.equal(baseline.joinedDelta, "算力🚀集群💡2026");
  const singleUnits = runChunked(Array.from({ length: dslCorpus.length }, (_, i) => dslCorpus[i]));
  assert.deepEqual(singleUnits, baseline);

  let rng = 0x1234abcd;
  for (let iter = 0; iter < 500; iter++) {
    const slices: string[] = [];
    let idx = 0;
    while (idx < dslCorpus.length) {
      rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0;
      const len = (rng % 9) + 1;
      slices.push(dslCorpus.slice(idx, idx + len));
      idx += len;
    }
    assert.deepEqual(runChunked(slices), baseline, `StreamingDslParser fuzz mismatch at iter ${iter}`);
  }

  // 8. Built-in `/co` command (`coSpeak`), `onCoSpeakDelivered`, & exact extension journal attribution
  const coDelivered: string[] = [];
  const coAgent = new DuplexAgent({
    extensions: [workspaceStateExtension(), coPilotGuideExtension()],
    onCoSpeakDelivered: (p) => {
      if (p.kind === "steering_text") coDelivered.push(p.text);
    },
  });
  await coAgent.executeCommand("/guide on");
  assert.equal(
    coAgent.getEntries("guide-mode")[0]?.extension,
    "core:co-pilot-guide"
  );
  coAgent.feedTokens("move 300,300");
  const epochDuringMove = coAgent.epoch;
  const coCmdRes = await coAgent.executeCommand("/co 顺便对比运费");
  assert.equal(coCmdRes.handled, true);
  assert.equal(coAgent.epoch, epochDuringMove);
  assert.deepEqual(coDelivered, ["顺便对比运费"]);
  coAgent.dispose();

  agent.dispose();
});

test("in-place reconfigure(), policy-gated workspaceStateExtension effects, and createHostDuplexExtensions()", async () => {
  const feedbackLog: string[] = [];
  const taskLog: SpokenTaskState[] = [];
  const preemptLog: string[] = [];

  const dynExt = defineDuplexExtension((pi) => {
    pi.name("ext:dyn");
    pi.registerFlag("mode", { description: "mode flag", type: "string", default: "fast" });
    pi.on("percept", (p, ctx) => {
      if (p.kind === "steering_text" && p.text === "UNLOCK_BOOKMARK") {
        ctx.registerVerb({
          verb: "bookmark",
          syntax: "bookmark <tag>",
          parse: (raw) => (raw.trim() ? { params: { tag: raw.trim() } } : null),
        });
      }
      return p;
    });
    // Policy gate blocking writes to protected `secrets.md` BEFORE host VFS effect runs!
    pi.on("before_action", (imp) => {
      if (
        imp.update.op === "ready" &&
        imp.update.command?.kind === "vfs" &&
        imp.update.command.path === "secrets.md"
      ) {
        return { action: "block", reason: "Protected VFS path secrets.md" };
      }
    });
  });

  const hostAgent = new DuplexAgent({
    coordSpace: "pixel",
    viewportWidth: 800,
    viewportHeight: 600,
    extensions: createHostDuplexExtensions({
      relayName: "test:host-relay",
      onFeedback: (formatted) => feedbackLog.push(formatted),
      onKernelPreempt: (evt) => preemptLog.push(evt.reason),
      onTaskUpdated: (task) => taskLog.push({ ...task }),
      userExtensions: [dynExt],
    }),
  });

  hostAgent.ingestPercept({ kind: "steering_text", submissionId: "s1", text: "UNLOCK_BOOKMARK" });
  hostAgent.vfs.write("pins.md", "- MacBook Air 16G");
  await hostAgent.executeCommand("/guide on");

  hostAgent.reconfigure({
    coordSpace: "norm1000",
    viewportWidth: 2000,
    viewportHeight: 1000,
    instantTyping: false,
    customInstructions: "Prefer 16GB RAM models",
    flags: { mode: "careful" },
  });

  assert.equal(hostAgent.getFlag("mode"), "careful");
  assert.equal(hostAgent.vfs.readRaw("pins.md"), "- MacBook Air 16G");
  assert.equal(hostAgent.getEntries("guide-mode").length, 1);
  const prompt = hostAgent.buildSystemPrompt();
  assert.match(prompt, /bookmark <tag>/);
  assert.match(prompt, /Prefer 16GB RAM models/);

  const clickOut = hostAgent.feedTokens("click 500,500\n");
  const circleCmd = clickOut.updates.find((u) => u.op === "ready")?.command;
  assert.equal(circleCmd?.kind, "circle");
  if (circleCmd?.kind === "circle") {
    assert.equal(circleCmd.cx, 1000);
    assert.equal(circleCmd.cy, 500);
  }

  // `before_action` blocks `vfs.write secrets.md` BEFORE VFS mutation occurs!
  const blockedVfs = hostAgent.feedTokens("vfs.write secrets.md : leaked\n");
  assert.equal(blockedVfs.blocked.length, 1);
  assert.equal(hostAgent.vfs.readRaw("secrets.md"), undefined);

  const stateOut = hostAgent.feedTokens(
    "task compare : 对比笔记本\ncontext.remaining\nhistory.windows\nstop\n"
  );
  for (const upd of stateOut.updates) {
    if (upd.op === "ready" && upd.command && upd.command.kind !== "stop") {
      assert.equal(isKernelOnlyCommand(upd.command), true);
    }
  }
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(feedbackLog.some((f) => f.startsWith("[context.remaining]:\nwindow=#1")), true);
  assert.equal(feedbackLog.some((f) => f.startsWith("[history.windows]:\n")), true);
  assert.equal(taskLog.at(-1)?.status, "completed");

  assert.equal(isHighRiskText("确认支付订单"), true);
  assert.equal(isHighRiskText("向下滚动列表"), false);

  hostAgent.ingestPercept({ kind: "speech_transcript", text: "停一下" });
  assert.equal(preemptLog.length, 1);

  hostAgent.dispose();
});

test("HostSessionCoordinator separates cleanText vs ephemeralTail, closes the `confirm` ToolReceipt loop, and avoids fake custom motor commands", async () => {
  const clientEvents: GatewayToClientEvent[] = [];
  const textTurns: DispatchedTextTurn[] = [];
  const videoFrames: Array<{ frameSeq: number; uiGrounding?: string }> = [];
  const abortedReasons: string[] = [];

  const pinExt = defineDuplexExtension((pi) => {
    pi.name("ext:host-pin");
    pi.registerVerb<{ x: number; y: number; note: string }>({
      verb: "pin",
      syntax: "pin X,Y : <note>",
      preview: (partialArgs, { mapCoord }) => {
        const m = partialArgs.match(/^(\d+),(\d+)\s*:/);
        return m ? mapCoord(Number(m[1]), Number(m[2])) : null;
      },
      parse: (rawArgs, { mapCoord }) => {
        const m = rawArgs.match(/^(\d+),(\d+)\s*:\s*(.+)$/);
        if (!m) return null;
        const pt = mapCoord(Number(m[1]), Number(m[2]));
        return { params: { x: pt.x, y: pt.y, note: m[3].trim() }, previewTarget: pt };
      },
      execute: async (params, ctx) => {
        ctx.vfs.append("pins.md", `${params.note}`);
      },
    });
  });

  const host = new HostSessionCoordinator({
    coordSpace: "norm1000",
    viewportWidth: 1000,
    viewportHeight: 800,
    userExtensions: [pinExt],
    getProviderMode: () => "test-host",
    onClientEvent: (evt) => clientEvents.push(evt),
    onDispatchTextTurn: (turn) => textTurns.push(turn),
    onDispatchVideoFrame: (frame) =>
      videoFrames.push({ frameSeq: frame.frameSeq, uiGrounding: frame.uiGrounding }),
    onAbortTransport: (reason) => abortedReasons.push(reason),
  });

  // 1. KV-cacheable `cleanText` is 100% pure while `ephemeralTail` carries PromptMetadata + UI Grounding!
  host.ingestFrame({
    frameSeq: 1,
    captureTs: 1000,
    tabGeneration: 1,
    width: 1000,
    height: 800,
    jpegBase64: "AAAA",
    url: "https://shop.example.com",
    uiGrounding: '[button] "结账" @(800,700)',
  });
  assert.equal(videoFrames.at(-1)?.uiGrounding, '[button] "结账" @(800,700)');

  host.submitSteeringText("帮我点击结账按钮");
  const firstTurn = textTurns.at(-1)!;
  assert.equal(firstTurn.cleanText, "User request:\n帮我点击结账按钮");
  assert.doesNotMatch(firstTurn.cleanText, /Monotonic time:/, "cleanText has ZERO timestamp churn");
  assert.match(firstTurn.ephemeralTail ?? "", /\[UI Grounding — exact interactive element centers/);
  assert.match(firstTurn.text, /\[UI Grounding — exact interactive element centers/);

  // 2. `/grounding off` strips compensatory `uiGrounding` from `video_frame`, `ephemeralTail`, AND `text`
  const offRes = await host.executeCommand("/grounding off");
  assert.match(offRes.output ?? "", /OFF/);
  assert.equal(host.diagnostics().statuses.grounding, "Grounding: OFF");

  host.ingestFrame({
    frameSeq: 2,
    captureTs: 1200,
    tabGeneration: 1,
    width: 1000,
    height: 800,
    jpegBase64: "BBBB",
    url: "https://shop.example.com/cart",
    uiGrounding: '[button] "立即支付" @(820,740)',
  });
  assert.equal(videoFrames.at(-1)?.uiGrounding, undefined);

  host.submitSteeringText("继续提交");
  assert.doesNotMatch(textTurns.at(-1)?.ephemeralTail ?? "", /\[UI Grounding —/);
  assert.doesNotMatch(textTurns.at(-1)?.text ?? "", /\[UI Grounding —/);

  // 3. Custom verb sends `begin` cursor preview to client, NEVER sends fake `{ kind: "custom" }` `ready` command!
  clientEvents.length = 0;
  host.feedModelTokens("pin 400,500 :");
  host.feedModelTokens(" RTX 5090\n");
  await new Promise((r) => setTimeout(r, 15));
  const sentUpdates = clientEvents
    .filter((e): e is Extract<GatewayToClientEvent, { type: "computer.commands" }> => e.type === "computer.commands")
    .flatMap((e) => e.updates);
  assert.ok(sentUpdates.some((u) => u.op === "begin" && u.previewTarget?.x === 400));
  assert.equal(
    sentUpdates.some((u) => u.op === "ready" && u.command?.kind === "custom"),
    false,
    "Host effect custom verb never leaks fake ready command to CdpTabController"
  );
  assert.match(host.buildMetadataHeader(false), /#1 pin 400,500 : RTX 5090/);

  // 4. Closed-loop `confirm` ToolReceipt (`review_cancelled` immediately preempts `epoch++` & dispatches recovery!)
  host.feedModelTokens("confirm 3000 500,500 : 确认提交订单\n");
  const confirmReady = clientEvents
    .filter((e): e is Extract<GatewayToClientEvent, { type: "computer.commands" }> => e.type === "computer.commands")
    .flatMap((e) => e.updates)
    .find((u) => u.op === "ready" && u.command?.kind === "confirm");
  assert.ok(confirmReady);
  host.completeModelTurn();
  assert.equal(
    clientEvents.some((e) => e.type === "computer.safety.finished" && e.outcome === "allowed"),
    true
  );

  const epochBeforeCancel = host.kernel.epoch;
  host.handleToolReceipt({
    callId: confirmReady!.id,
    verb: "confirm",
    status: "review_cancelled",
    reason: "确认提交订单",
    droppedCount: 2,
    elapsedMs: 620,
  });
  assert.equal(host.kernel.epoch, epochBeforeCancel + 1, "Declined confirm immediately preempts epoch");
  assert.equal(abortedReasons.at(-1), "review_cancelled");
  assert.match(textTurns.at(-1)?.cleanText ?? "", /Action review cancelled \(reason=review_cancelled; dropped=2\)/);
  await new Promise((r) => setTimeout(r, 15));
  const confirmSpan = host
    .getSpans()
    .find((s) => s.name === "duplex.verb.execute" && s.attributes.verb === "confirm");
  assert.equal(confirmSpan?.status, "cancelled");
  assert.equal(confirmSpan?.attributes.receiptStatus, "review_cancelled");

  await host.executeCommand("/grounding on");
  host.handleInspectResult('- [button] "提交" @(500,400)', 1, { width: 1000, height: 800 });
  const inspectTurn = textTurns.at(-1)?.text ?? "";
  assert.match(inspectTurn, /@\(500,500\)/);
  assert.doesNotMatch(inspectTurn, /\[UI Grounding —/);

  // 5. Human NACK preempts transport, emits confirm.cancel, and injects recovery prompt
  const nackEvt = host.handleHumanNack({
    scope: "pointer",
    retiredFrameTs: 1200,
    tabGeneration: 1,
    reason: "user_moved_mouse",
  });
  assert.match(nackEvt.recoveryPrompt, /NACK user-input scope=pointer/);
  assert.equal(abortedReasons.at(-1), "nack_pointer");

  // 6. Isomorphic WAV & Base64 helpers produce valid RIFF/WAVE header
  const pcm = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
  assert.deepEqual(base64ToBytes(bytesToBase64(pcm)), pcm);
  const wavBytes = base64ToBytes(encodePcm16ToWavBase64([pcm], 16000));
  assert.equal(wavBytes.byteLength, 44 + pcm.byteLength);
  assert.equal(String.fromCharCode(...wavBytes.subarray(0, 4)), "RIFF");
  assert.equal(String.fromCharCode(...wavBytes.subarray(8, 12)), "WAVE");

  host.dispose();
});

test("Declarative Extension compiler (`compileDeclarativeExtension`) + `HostSessionCoordinator` `getTransportPort` & `/model` hot-swap", async () => {
  const pushedTurns: string[] = [];
  const switchedLog: string[] = [];
  let interruptedReason = "";

  const declExt = compileDeclarativeExtension({
    name: "decl:checkout-guard",
    promptSnippet: "DECLARATIVE_SNIPPET: verify invoice totals before checkout.",
    widgets: {
      guard: {
        title: "Checkout Guard",
        lines: ["Active on *.bank.example/*"],
        tone: "warning",
      },
    },
    urlRules: [
      {
        matchUrl: "*secret.internal*",
        suppressFrame: true,
      },
      {
        matchUrl: "*checkout.example.com*",
        rewriteClickToConfirmMs: 2500,
        confirmReason: "Declarative checkout approval",
        statusPill: { key: "decl", text: "Guard: CHECKOUT" },
      },
    ],
    customVerbs: [
      {
        verb: "bookmark",
        syntax: "bookmark <x,y> : <note>",
        argMode: "coord_colon_text",
        vfsAppendPath: "bookmarks.md",
        emitDslTemplate: "circle {{x}},{{y}} 28 #38bdf8",
        feedbackTemplate: "bookmarked:{{text}}@{{x}},{{y}}",
      },
    ],
    commands: [
      {
        name: "turbo_model",
        setModel: { provider: "gemini-live", model: "gemini-2.5-flash", reasoningEffort: "low" },
        reply: "turbo-switched",
      },
    ],
    shortcuts: [
      {
        shortcut: "Alt+Shift+S",
        preemptReason: "shortcut_abort",
        reply: "aborted-via-shortcut",
      },
    ],
  });

  const fakePort = {
    async connect() {
      return { model: "mock", nativeFullDuplex: true, videoInterleaved: true };
    },
    pushTurn(turn: { cleanText: string }) {
      pushedTurns.push(turn.cleanText);
    },
    pushTextTurn(text: string) {
      pushedTurns.push(text);
    },
    pushVideoFrame() {},
    pushAudioChunk() {},
    commitAudio() {},
    interrupt(reason: string) {
      interruptedReason = reason;
    },
    async close() {},
  };

  const clientEvents: GatewayToClientEvent[] = [];
  const host = new HostSessionCoordinator({
    coordSpace: "pixel",
    viewportWidth: 1000,
    viewportHeight: 800,
    userExtensions: [declExt],
    getProviderMode: () => "vllm-omni-duplex",
    getTransportPort: () => fakePort,
    onClientEvent: (e) => clientEvents.push(e),
    onSwitchModel: async (patch, next) => {
      switchedLog.push(`${next.provider}:${next.model}:${patch.reasoningEffort ?? next.reasoningEffort}`);
      return next;
    },
  });

  assert.match(host.kernel.buildSystemPrompt(), /DECLARATIVE_SNIPPET/);
  assert.equal(host.diagnostics().widgets.guard?.title, "Checkout Guard");

  // 1. Secret URL frame is suppressed via `{ action: "suppress" }`
  const secretFrame = host.ingestFrame({
    frameSeq: 1,
    captureTs: 1000,
    tabGeneration: 1,
    width: 1000,
    height: 800,
    jpegBase64: "SECRET",
    url: "https://corp.secret.internal/keys",
  });
  assert.equal(secretFrame.accepted, false);

  // 2. Checkout URL rewrites `click` -> `confirm 2500`
  host.ingestFrame({
    frameSeq: 2,
    captureTs: 1100,
    tabGeneration: 1,
    width: 1000,
    height: 800,
    jpegBase64: "CHECKOUT",
    url: "https://checkout.example.com/pay",
  });
  assert.equal(host.diagnostics().statuses.decl, "Guard: CHECKOUT");
  host.feedModelTokens("click 500,600\nbookmark 200,300 : Total $99\n");
  await new Promise((r) => setTimeout(r, 20));

  const readyCmds = clientEvents
    .filter((e): e is Extract<GatewayToClientEvent, { type: "computer.commands" }> => e.type === "computer.commands")
    .flatMap((e) => e.updates)
    .filter((u) => u.op === "ready")
    .map((u) => u.command);
  assert.ok(
    readyCmds.some((c) => c?.kind === "confirm" && c.durationMs === 2500),
    "Declarative URL rule rewrote click -> confirm 2500"
  );
  assert.ok(
    readyCmds.some((c) => c?.kind === "circle" && c.cx === 200 && c.cy === 300),
    "Declarative customVerb emitted circle macro"
  );
  assert.match(host.kernel.vfs.readRaw("bookmarks.md") ?? "", /Total \$99/);
  assert.ok(pushedTurns.some((t) => t.includes("bookmarked:Total $99@200,300")));

  // 3. Declarative command + built-in `/model` + shortcut
  const cmdOut = await host.executeCommand("/turbo_model");
  assert.equal(cmdOut.output, "turbo-switched");
  assert.deepEqual(switchedLog, ["gemini-live:gemini-2.5-flash:low"]);

  const builtInModel = await host.executeCommand("/model effort high");
  assert.match(builtInModel.output ?? "", /high/);

  const scOut = await host.triggerShortcut("alt+shift+s");
  assert.equal(scOut.output, "aborted-via-shortcut");
  assert.equal(interruptedReason, "shortcut_abort");

  host.dispose();
});
