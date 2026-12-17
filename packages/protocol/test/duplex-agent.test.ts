import test from "node:test";
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import {
  DuplexAgent,
  HostSessionCoordinator,
  StreamingDslParser,
  base64ToBytes,
  bytesToBase64,
  causalSpanExtension,
  coPilotGuideExtension,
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
  type DuplexMotorAck,
  type DuplexPercept,
  type DuplexSpanRecord,
  type GatewayToClientEvent,
  type PreemptEvent,
  type SpokenTaskState,
  type VerbExecutionResult,
} from "../src/index.js";

test("O(1) verb-indexed DSL parser sustains >100k lines/sec and supports custom verb lookup", () => {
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
  const verbResults: VerbExecutionResult[] = [];
  let resolveSlowVerb: ((v: string) => void) | undefined;

  const customExt = defineDuplexExtension((bus) => {
    bus.name("test:custom-verbs");

    bus.registerVerb<{ x: number; y: number; note: string }>({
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

    bus.registerVerb<{ key: string }>({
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

    bus.tap("percept", (p) => {
      observedPercepts.push(p);
    });
    bus.tap("verb_result", (r) => {
      verbResults.push(r);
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
  const slowVerbResult = verbResults.find((r) => r.verb === "slowprobe");
  assert.ok(slowVerbResult);
  assert.equal(slowVerbResult.fenced, true);
});

test("DuplexAgent onImpulse enforces zero-await synchronous contract, rewrites risky clicks to confirm, and blocks XSS goto", () => {
  // 1. Async Promise-returning Valve MUST throw TypeError immediately so nobody can stall S_out(t)
  const illegalAsyncValve = defineDuplexExtension((bus) => {
    bus.name("illegal:async-valve");
    bus.onImpulse((() => Promise.resolve({ action: "allow" })) as any);
  });

  const guardedAgent = new DuplexAgent({
    coordSpace: "pixel",
    extensions: [illegalAsyncValve],
  });

  assert.throws(
    () => guardedAgent.feedTokens("click 100,100\n", { groundingCaptureTs: 1000 }),
    /returned a Promise/
  );

  // 2. Synchronous Valve transmutation (`click -> confirm`) + Guardian XSS block
  const preemptEvents: PreemptEvent[] = [];
  const safetyBlockedReasons: string[] = [];

  const checkoutRewriteExt = defineDuplexExtension((bus) => {
    bus.name("policy:checkout-confirm");
    bus.onImpulse((impulse, ctx) => {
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
    bus.onPreempt((evt) => {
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

test("DuplexAgent onPercept shields vault frames, marks deduped frames, triggers barge-in preempt, isolates tap faults, and hot-reloads", async () => {
  let shieldedReason = "";
  let bargeInUtterance = "";
  const tapChannels: string[] = [];

  const homophoneAndFaultyTapExt = defineDuplexExtension((bus) => {
    bus.name("test:homophone-and-faulty-tap");
    bus.onPercept((p) => {
      if (p.kind === "speech_transcript") {
        return { ...p, text: p.text.replace(/琥珀/g, "虎扑") };
      }
      return p;
    });
    bus.tap("percept", () => {
      tapChannels.push("percept");
      throw new Error("Simulated telemetry crash inside detached tap");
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
      homophoneAndFaultyTapExt,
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

  // Flush microtasks so detached `tap` runs and verify zero crash + isolated error count
  await new Promise((r) => setTimeout(r, 15));
  const diag = agent.diagnostics();
  assert.ok(tapChannels.length >= 4);
  assert.equal(diag.tapErrors, tapChannels.length);

  // 6. Hot-reload extensions in-place while preserving VFS, epoch, and latestFrame
  agent.vfs.write("session/note.md", "preserved across hot-reload");
  const preservedEpoch = agent.epoch;
  const hotExt = defineDuplexExtension((bus) => {
    bus.name("hot:reloaded-verb");
    bus.registerVerb<{ tag: string }>({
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

  const visualPinExt = defineDuplexExtension((bus) => {
    bus.name("test:visual-pin");
    bus.registerVerb<{ x: number; y: number; note: string }>({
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
            `goto javascript:alert(1)`, // Must STILL be blocked by Guardian onImpulse valve!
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

test("Custom Verb 1-token Harmonic Aliases, Built-in Override Precedence, Reload-Generation Fencing, and setActiveVerbs EBNF Masking", async () => {
  let resolvePreReloadVerb: ((out: string) => void) | undefined;
  const feedbackLog: string[] = [];

  const aliasAndOverrideExt = defineDuplexExtension((bus) => {
    bus.name("test:alias-and-override");

    // 1. Custom verb with 1-token harmonic alias `p` (`p 320,480 : note` or `p320,480 : note`)
    bus.registerVerb<{ x: number; y: number; note: string }>({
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

    // 2. Override built-in `click` (`pi` `tool-override.ts` counterpart) including speculative `preview`!
    bus.registerVerb<{ x: number; y: number; audited: boolean }>({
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

  const observerExt = defineDuplexExtension((bus) => {
    bus.name("test:observer");
    bus.tap("percept", (p) => {
      if (p.kind === "feedback") feedbackLog.push(`${p.source}:${p.text}`);
    });
  });

  const agent = new DuplexAgent({
    coordSpace: "pixel",
    viewportWidth: 1280,
    viewportHeight: 800,
    extensions: [aliasAndOverrideExt, observerExt],
  });

  // 1-token alias `p` triggers pre-newline `begin` AND `custom` verb `pin`!
  const preAlias = agent.feedTokens("p 320,480 :", { groundingCaptureTs: 1000 });
  assert.equal(preAlias.updates[0]?.op, "begin");
  assert.deepEqual(preAlias.updates[0]?.previewTarget, { x: 320, y: 480 });
  const readyAlias = agent.feedTokens(" M4 Max\n", { groundingCaptureTs: 1000 });
  assert.equal(readyAlias.updates[0]?.command?.kind, "custom");
  if (readyAlias.updates[0]?.command?.kind === "custom") {
    assert.equal(readyAlias.updates[0].command.verb, "pin");
    assert.equal(readyAlias.updates[0].command.params.note, "M4 Max");
  }

  // Overridden `click` uses custom `preview` (+10,+10 offset) & custom `parse` instead of built-in `click`!
  const preOverride = agent.feedTokens("click 100,200 ", { groundingCaptureTs: 1000 });
  assert.deepEqual(preOverride.updates[0]?.previewTarget, { x: 110, y: 210 });
  const readyOverride = agent.feedTokens("\n", { groundingCaptureTs: 1000 });
  assert.equal(readyOverride.updates[0]?.command?.kind, "custom");

  // Reload extensions BEFORE `pin`'s async `execute` finishes (same `epoch`, new `generation`) -> fenced!
  await new Promise((r) => setTimeout(r, 5));
  assert.ok(resolvePreReloadVerb);
  const sameEpoch = agent.epoch;
  agent.reloadExtensions([observerExt]);
  assert.equal(agent.epoch, sameEpoch);
  assert.equal(agent.generation, 2);
  resolvePreReloadVerb!("stale feedback from unloaded extension");
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(feedbackLog.length, 0, "Mount-generation fenced unloaded extension feedback across /reload");

  // `setActiveVerbs` prunes EBNF `line ::=` logit mask and gates inactive verbs in O(1)
  agent.setActiveVerbs(["move", "circle", "idle"]);
  const restrictedEbnf = agent.buildEbnfGrammar();
  assert.match(restrictedEbnf, /^line ::= move_cmd \| draw_cmd \| "idle" \| "\."$/m);
  assert.doesNotMatch(restrictedEbnf, /^line ::= .*click_cmd/m);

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

test("Self-preempting `onPercept` reflex updates `ctx.epoch` for immediate `ctx.emitDsl` while fencing unloaded generations", () => {
  const motorHistory: string[] = [];
  const leaked: { preempt?: (reason: string) => void } = {};

  const emergencyReflexExt = defineDuplexExtension((bus) => {
    bus.name("test:emergency-reflex");
    bus.onPercept((p, ctx) => {
      leaked.preempt = (r) => ctx.preempt(r, "system", 0);
      if (p.kind === "speech_transcript" && p.text === "紧急避险") {
        // Cancel any in-flight partial command (`epoch: 1 -> 2`), then immediately emit toast in epoch 2!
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

  // Start an in-flight speculative line in epoch 1
  agent.feedTokens("click 600,400 ", { groundingCaptureTs: 1500 });
  assert.equal(agent.epoch, 1);

  // Trigger emergency voice reflex -> preempts partial click (`cancelled`) AND emits `label` (`ready`) in epoch 2!
  const res = agent.ingestPercept({ kind: "speech_transcript", text: "紧急避险" });
  assert.equal(res.accepted, false);
  assert.equal(agent.epoch, 2);
  assert.ok(motorHistory.some((h) => h.startsWith("cancelled:")), "In-flight partial click cancelled");
  assert.ok(motorHistory.includes("ready:label"), "Replacement DSL emitted cleanly in new epoch");

  // Unload extension via `/reload` -> leaked `ctx.preempt` from generation 1 is fenced!
  agent.reloadExtensions([]);
  assert.equal(agent.generation, 2);
  leaked.preempt?.("stale_preempt_from_gen_1");
  assert.equal(agent.epoch, 2, "Unloaded extension generation cannot preempt active session");
});

test("DuplexAgent progressive `ctx.registerVerb`, `executionMode: sequential`, and 0ms `ctx.signal` cancellation", async () => {
  const eventsSeen: string[] = [];
  const seqTrace: string[] = [];

  const githubProgressiveExt = defineDuplexExtension((bus) => {
    bus.name("test:github-progressive");

    bus.registerVerb<{ item: number }>({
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

    bus.onPercept((p, ctx) => {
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

  // 1. Sequential verb ordering (`1 -> 2`)
  agent.feedTokens("serial_audit 1\nserial_audit 2\n", { groundingCaptureTs: 1000 });
  await new Promise((r) => setTimeout(r, 40));
  assert.deepEqual(seqTrace, ["begin:1", "done:1", "begin:2", "done:2"]);

  // 2. Mid-execution preempt triggers 0ms `ctx.signal` abort AND skips queued item 4
  seqTrace.length = 0;
  agent.feedTokens("serial_audit 1\nserial_audit 4\n", { groundingCaptureTs: 1000 });
  await new Promise((r) => setTimeout(r, 5));
  agent.preempt("barge_in_cancel", { retiredFrameTs: 1000 });
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(seqTrace, ["begin:1", "abort:1:barge_in_cancel"]);

  // 3. Progressive `ctx.registerVerb` upon navigating to GitHub frame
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

test("DuplexAgent zero-blocking `bus.onCompact`, `compactWindow`, and `/compact` command preserve extension state across windows", async () => {
  let compactedEvents = 0;
  const memoryExt = defineDuplexExtension((bus) => {
    bus.name("test:compact-memory");
    bus.setActiveVerbs(["move", "click", "idle"]);
    assert.deepEqual(bus.getActiveVerbs(), ["move", "click", "idle"]);
    bus.setActiveVerbs(null);

    bus.onCompact((evt, ctx) => {
      const items = (ctx.state.get("savedItems") as string[] | undefined) ?? [];
      return `win#${evt.windowId}->saved=[${items.join(",")}]`;
    });
  });

  const agent = new DuplexAgent({
    coordSpace: "pixel",
    extensions: [...createStandardDuplexExtensions(), memoryExt],
  });
  agent.state.set("savedItems", ["RTX-5090", "M4-Max"]);
  agent.events.on("window:compacted", () => {
    compactedEvents += 1;
  });

  agent.ledger.appendText("assistant_dsl", "move 400,300\nclick\n");
  const cmdOut = await agent.executeCommand("/compact Price comparison milestone");
  assert.equal(cmdOut.handled, true);
  assert.equal(cmdOut.name, "compact");
  assert.equal(agent.ledger.windowId, 2);
  assert.equal(compactedEvents, 1);

  const entries = agent.ledger.getWindowEntries(2);
  assert.equal(entries.length, 1);
  assert.match(entries[0].text ?? "", /Price comparison milestone/);
  assert.match(entries[0].text ?? "", /win#1->saved=\[RTX-5090,M4-Max\]/);
});

test("DuplexAgent live DuplexHookContext getters, fail-closed onImpulse isolation, and LIFO onDispose teardown", async () => {
  const tapSeenUrls: Array<string | undefined> = [];
  let asyncExecSeenLatestUrl: string | undefined;
  const disposed: string[] = [];

  const ext = defineDuplexExtension((bus) => {
    bus.name("test:live-ctx-and-dispose");
    bus.tap("percept", (p, ctx) => {
      if (p.kind === "frame") {
        tapSeenUrls.push(ctx.latestFrame?.url);
      }
    });
    bus.registerVerb<{ tag: string }>({
      verb: "watch_frame",
      syntax: "watch_frame <tag>",
      parse: (raw) => (raw.trim() ? { params: { tag: raw.trim() } } : null),
      execute: async (_params, ctx) => {
        await new Promise((r) => setTimeout(r, 25));
        asyncExecSeenLatestUrl = ctx.latestFrame?.url;
      },
    });
    bus.onImpulse((imp) => {
      if (imp.update.op === "ready" && imp.update.command?.kind === "click" && imp.update.command.x === 999) {
        throw new Error("guard runtime fault");
      }
    });
    bus.onDispose(() => {
      disposed.push("hook");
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
  assert.deepEqual(tapSeenUrls, ["https://example.com/step-1"]);

  // Start async verb at step-1, then ingest step-2 while async execute is in-flight
  const feedOut = agent.feedTokens("watch_frame check\nclick 999,500\nclick 200,300\n", {
    groundingCaptureTs: 1000,
  });
  // Fail-closed valve cancels click 999,500 without dropping click 200,300!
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

  agent.dispose();
  assert.deepEqual(disposed, ["return", "hook"]);
});

test("DuplexAgent syncs initial tabGeneration > 1 and frameDedupeExtension preserves SPA uiGrounding changes", () => {
  const agent = new DuplexAgent({
    extensions: [frameDedupeExtension()],
  });

  // 1. First frame arrives at tabGeneration=4 (e.g. reconnect after multi-tab switches)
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

  // Stale tabGeneration=1 actions must be fenced immediately
  const staleFeed = agent.feedTokens("click 40,23\n", {
    groundingCaptureTs: 2000,
    tabGeneration: 1,
  });
  assert.equal(staleFeed.updates.length, 0);
  assert.equal(staleFeed.blocked.length, 1);

  // 2. Identical frame + identical url/uiGrounding -> marked deduped=true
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

  // 3. Same JPEG sample bytes, but SPA board/uiGrounding changed -> must NOT be deduped!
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

test("DuplexAgent supports onVerbResult redaction/suppression, invocation-scoped ctx.emitProgress, and wildcard tap('*')", async () => {
  const feedbackSeen: string[] = [];
  const wildcardChannels: string[] = [];
  const postSettleCallbacks: Array<() => { accepted: boolean; fenced: boolean }> = [];

  const ext = defineDuplexExtension((bus) => {
    bus.name("ext:verb-result-and-wildcard");

    bus.onPercept((p) => {
      if (p.kind === "feedback") {
        feedbackSeen.push(`${p.source}:${p.text}`);
      }
      return p;
    });

    bus.tap("*", (evt) => {
      wildcardChannels.push(evt.channel);
    });

    bus.registerVerb<{ mode: string }>({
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

    bus.onVerbResult((evt) => {
      if (evt.output) {
        return evt.output.replace(/tok_\d+/g, "***");
      }
    });

    bus.onVerbResult((evt) => {
      if (evt.params.mode === "silent" && !evt.partial) {
        return null;
      }
      if (evt.output) {
        return `${evt.output} [ok]`;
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
  assert.ok(wildcardChannels.includes("impulse"));
  assert.ok(wildcardChannels.includes("percept"));
  assert.ok(wildcardChannels.includes("verb_result"));

  agent.dispose();
});

test("DuplexAgent supports event-sourced coPilotGuideExtension replay across /reload & JSONL restore, verbConflicts, and ctx.ui", async () => {
  const uiNotes: string[] = [];
  let latestStatuses: Record<string, string> = {};

  const extPrimary = defineDuplexExtension((bus) => {
    bus.registerVerb({
      verb: "bookmark",
      syntax: "bookmark <tag>",
      parse: (rawArgs) => (rawArgs ? { params: { tag: rawArgs.trim() } } : null),
      execute: (params, ctx) => {
        ctx.ui.notify(`Bookmarked ${params.tag}`, "info");
      },
    });
    bus.name("ext:bookmark-primary");
  });

  const extDuplicate = defineDuplexExtension((bus) => {
    bus.name("ext:bookmark-duplicate");
    bus.registerVerb({
      verb: "bookmark",
      syntax: "bookmark <tag>",
      parse: () => ({ params: { tag: "wrong" } }),
    });
  });

  const agent = new DuplexAgent({
    ui: {
      hasUI: true,
      notify: (msg, level, ext) => uiNotes.push(`${ext}:${level}:${msg}`),
      onStatusChange: (s) => {
        latestStatuses = s;
      },
    },
    extensions: [coPilotGuideExtension(), extPrimary, extDuplicate],
  });

  assert.deepEqual(agent.diagnostics().verbConflicts, [
    { verb: "bookmark", winner: "ext:bookmark-primary", ignored: "ext:bookmark-duplicate" },
  ]);

  agent.feedTokens("bookmark qwen3\n");
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(uiNotes.length, 1);
  assert.match(uiNotes[0], /Bookmarked qwen3/);

  // Enable `/guide strict` -> appends event-sourced entry without polluting VFS digest!
  const vfsDigestBefore = agent.diagnostics().vfsDigest;
  await agent.executeCommand("/guide strict");
  assert.equal(latestStatuses.guide, "Guide: STRICT");
  assert.equal(agent.diagnostics().vfsDigest, vfsDigestBefore);
  assert.ok(!agent.diagnostics().vfsDigest.includes("guide-mode"));
  assert.equal(agent.getEntries("guide-mode").length, 1);

  // Export JSONL & restore directly via `initialEntriesJsonl` on constructor mount -> replays STRICT mode in 0 extra reloads!
  const jsonl = agent.exportEntriesJsonl();
  const motorAckEvents: DuplexMotorAck[] = [];
  const wildcardChannels: string[] = [];
  const restored = new DuplexAgent({
    initialEntriesJsonl: jsonl,
    extensions: [
      coPilotGuideExtension(),
      defineDuplexExtension((bus) => {
        bus.name("ext:alias-first");
        bus.registerVerb({
          verb: "stash",
          aliases: ["st"],
          syntax: "stash <val>",
          parse: (rawArgs) => (rawArgs ? { params: { owner: "first", val: rawArgs.trim() } } : null),
        });
        bus.tap("motor_ack", (ack) => motorAckEvents.push(ack));
        bus.tap("*", (evt) => wildcardChannels.push(evt.channel));
      }),
      defineDuplexExtension((bus) => {
        bus.name("ext:alias-second");
        bus.registerVerb({
          verb: "store",
          aliases: ["st", "sr"],
          syntax: "store <val>",
          parse: (rawArgs) => (rawArgs ? { params: { owner: "second", val: rawArgs.trim() } } : null),
        });
      }),
    ],
  });
  assert.deepEqual(restored.getActiveVerbs(), ["move", "scroll", "draw", "say", "idle", "pin"]);
  assert.equal(restored.diagnostics().statuses.guide, "Guide: STRICT");
  assert.deepEqual(restored.diagnostics().verbConflicts, [
    { verb: "st", winner: "ext:alias-first", ignored: "ext:alias-second" },
  ]);

  // Unmask verbs and verify `"st"` stayed bound to `"stash"` while `"sr"` bound to `"store"`
  restored.setActiveVerbs(null);
  const aliasRes = restored.feedTokens("st alpha\nsr beta\n");
  const readyCmds = aliasRes.updates.filter((u) => u.op === "ready").map((u) => u.command);
  assert.equal(readyCmds[0]?.kind === "custom" ? readyCmds[0].verb : "", "stash");
  assert.equal(readyCmds[1]?.kind === "custom" ? readyCmds[1].verb : "", "store");

  // Proprioceptive `ackMotorBatch` delivers physical CDP receipt to `tap("motor_ack")` and `tap("*")`
  restored.ackMotorBatch({
    batchSeq: 7,
    completedLines: ["move 320,240", "click 320,240"],
    executionMs: 9,
    sleepCreditSavedMs: 120,
    skippedStaleCount: 0,
  });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(restored.diagnostics().motorBatchesAcked, 1);
  assert.equal(motorAckEvents.length, 1);
  assert.equal(motorAckEvents[0].batchSeq, 7);
  assert.equal(motorAckEvents[0].sleepCreditSavedMs, 120);
  assert.ok(wildcardChannels.includes("motor_ack"));

  agent.dispose();
  restored.dispose();
});

test("DuplexAgent --guide CLI flag parity & 100% zero-regex spaceless multi-char harmonic verbs", async () => {
  const agent = new DuplexAgent({
    coordSpace: "pixel",
    viewportWidth: 1280,
    viewportHeight: 800,
    flags: { guide: "strict" },
    extensions: [
      coPilotGuideExtension(),
      defineDuplexExtension((bus) => {
        bus.name("ext:pin");
        bus.registerVerb({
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

  // 1. `--guide=strict` boots straight into strict Co-Pilot Guide Mode (`pi --plan` parity)
  assert.equal(agent.diagnostics().statuses.guide, "Guide: STRICT");
  assert.deepEqual(agent.getActiveVerbs(), ["move", "scroll", "draw", "say", "idle", "pin"]);

  // 2. `/guide off` appends a journal entry that overrides `--guide=strict` across `/reload`!
  await agent.executeCommand("/guide off");
  assert.equal(agent.getActiveVerbs(), null);
  agent.reloadExtensions([
    coPilotGuideExtension(),
    defineDuplexExtension((bus) => {
      bus.name("ext:pin");
      bus.registerVerb({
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
  assert.equal(agent.getActiveVerbs(), null, "Event-sourced `/guide off` persists over initial `--guide=strict` flag on `/reload`");

  // 3. Multi-char spaceless harmonic coordinates + zero-regex built-in verbs (`tap420,310`, `dc300,200`, `pin320,480:note`, `click right`, `drag`, `text1`, `pen2`)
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
  if (cmds[5].kind === "label") {
    assert.equal(cmds[5].style, "title2");
    assert.equal(cmds[5].text, "Verified");
  }
  assert.equal(cmds[6].kind, "ink");
  if (cmds[6].kind === "ink") {
    assert.equal(cmds[6].penWidth, 2);
    assert.equal(cmds[6].points.length, 2);
  }

  // 4. Full-Duplex Delivery Triad on `DuplexAgent` (`coSpeak` / `followUp` draining on `.` harmonic idle / `steer`)
  const drainedTexts: string[] = [];
  const triadAgent = new DuplexAgent({
    onFollowUpDrained: (p) => {
      if (p.kind === "steering_text") drainedTexts.push(p.text);
    },
  });
  triadAgent.feedTokens("m320,240"); // partial line in flight -> `!isQuiescent`
  assert.equal(triadAgent.isQuiescent, false);
  const co = triadAgent.coSpeak("边说边补一句备注");
  assert.equal(co.queued, false);
  const fu = triadAgent.followUp("全部完成后截图");
  assert.equal(fu.queued, true);
  assert.equal(triadAgent.diagnostics().followUpQueued, 1);

  // Harmonic 1-token `.` (`idle`) completes the active stream and drains `followUp` at quiescence!
  triadAgent.feedTokens("\n.\n");
  assert.equal(triadAgent.isQuiescent, true);
  assert.deepEqual(drainedTexts, ["全部完成后截图"]);
  triadAgent.dispose();

  // 5. Ephemeral `onModelPayload` projection in `coPilotGuideExtension` + `/followup` command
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

  // 6. `causalSpanExtension` (`pi` `observability.md` counterpart): measures preNewlineHeadStartMs & Action Transmutation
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
    "core:co-pilot-guide",
    "Command handler `ctx.appendEntry` attributes exact extension name (`core:co-pilot-guide`)"
  );
  coAgent.feedTokens("move 300,300");
  const epochDuringMove = coAgent.epoch;
  const coCmdRes = await coAgent.executeCommand("/co 顺便对比运费");
  assert.equal(coCmdRes.handled, true);
  assert.equal(coAgent.epoch, epochDuringMove, "/co preserves active causal epoch mid-stream");
  assert.deepEqual(coDelivered, ["顺便对比运费"]);
  coAgent.dispose();

  agent.dispose();
});

test("design.md invariants: in-place reconfigure(), createHostDuplexExtensions(), and workspaceStateExtension context/history/stop", async () => {
  const feedbackLog: string[] = [];
  const taskLog: SpokenTaskState[] = [];
  const preemptLog: string[] = [];

  const dynExt = defineDuplexExtension((bus) => {
    bus.name("ext:dyn");
    bus.registerFlag("mode", { description: "mode flag", type: "string", default: "fast" });
    bus.on("input", (p, ctx) => {
      if (p.kind === "steering_text" && p.text === "UNLOCK_BOOKMARK") {
        ctx.registerVerb({
          verb: "bookmark",
          syntax: "bookmark <tag>",
          parse: (raw) => (raw.trim() ? { params: { tag: raw.trim() } } : null),
        });
      }
      return p;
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

  // Unlock a runtime verb, write VFS, and record a journal entry BEFORE reconfigure()
  hostAgent.ingestPercept({ kind: "steering_text", submissionId: "s1", text: "UNLOCK_BOOKMARK" });
  hostAgent.vfs.write("pins.md", "- MacBook Air 16G");
  await hostAgent.executeCommand("/guide on");

  // Reconfigure in place (no teardown / state loss!)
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
  assert.match(prompt, /bookmark <tag>/, "Runtime-registered verb survives reconfigure()");
  assert.match(prompt, /Prefer 16GB RAM models/, "Custom instructions updated in place");

  // `norm1000` coordinate scaling + guide mode rewrite (`click 500,500` -> `circle 1000,500`)
  const clickOut = hostAgent.feedTokens("click 500,500\n");
  const circleCmd = clickOut.updates.find((u) => u.op === "ready")?.command;
  assert.equal(circleCmd?.kind, "circle");
  if (circleCmd?.kind === "circle") {
    assert.equal(circleCmd.cx, 1000);
    assert.equal(circleCmd.cy, 500);
  }

  // `workspaceStateExtension` handles `task`, `context.remaining`, `history.windows`, and `stop`
  const stateOut = hostAgent.feedTokens(
    "task compare : 对比笔记本\ncontext.remaining\nhistory.windows\nstop\n"
  );
  for (const upd of stateOut.updates) {
    if (upd.op === "ready" && upd.command && upd.command.kind !== "stop") {
      assert.equal(isKernelOnlyCommand(upd.command), true);
    }
  }
  assert.equal(feedbackLog.some((f) => f.startsWith("[context.remaining]:\nwindow=#1")), true);
  assert.equal(feedbackLog.some((f) => f.startsWith("[history.windows]:\n")), true);
  assert.equal(taskLog.at(-1)?.status, "completed", "`stop` marks active tasks completed");

  assert.equal(isHighRiskText("确认支付订单"), true);
  assert.equal(isHighRiskText("向下滚动列表"), false);

  // Spoken barge-in triggers `onKernelPreempt` through shared host relay
  hostAgent.ingestPercept({ kind: "speech_transcript", text: "停一下" });
  assert.equal(preemptLog.length, 1);

  hostAgent.dispose();
});

test("HostSessionCoordinator & uiGroundingScaffoldExtension unify dual-host routing and toggle compensatory anchors cleanly", async () => {
  const clientEvents: GatewayToClientEvent[] = [];
  const textTurns: Array<{ text: string; rawUserText: string; role: "user" | "feedback" }> = [];
  const videoFrames: Array<{ frameSeq: number; uiGrounding?: string }> = [];
  const abortedReasons: string[] = [];

  const host = new HostSessionCoordinator({
    coordSpace: "norm1000",
    viewportWidth: 1000,
    viewportHeight: 800,
    getProviderMode: () => "test-host",
    onClientEvent: (evt) => clientEvents.push(evt),
    onDispatchTextTurn: (turn) => textTurns.push(turn),
    onDispatchVideoFrame: (frame) =>
      videoFrames.push({ frameSeq: frame.frameSeq, uiGrounding: frame.uiGrounding }),
    onAbortTransport: (reason) => abortedReasons.push(reason),
  });

  // 1. Default compensatory UI grounding is ON (`design.md` Rule 6)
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
  assert.match(textTurns.at(-1)?.text ?? "", /\[UI Grounding — exact interactive element centers/);

  // 2. `/grounding off` strips compensatory `uiGrounding` from both `video_frame` and `text_turn` via `on("payload")` (`0` prompt tokens)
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
  assert.equal(videoFrames.at(-1)?.uiGrounding, undefined, "Compensatory uiGrounding stripped on video_frame");

  host.submitSteeringText("继续提交");
  assert.doesNotMatch(
    textTurns.at(-1)?.text ?? "",
    /\[UI Grounding —/,
    "Compensatory uiGrounding stripped on text_turn"
  );

  // 3.Unified safety events on `confirm` + TTFT telemetry + `inspect` norm1000 scaling without duplicate UI grounding
  host.feedModelTokens("confirm 3000 500,500 : 确认提交订单\n");
  host.completeModelTurn();
  assert.equal(
    clientEvents.some((e) => e.type === "computer.safety.finished" && e.outcome === "allowed"),
    true,
    "HostSessionCoordinator emits unified safety allowed event for confirm ring"
  );
  assert.equal(
    clientEvents.some((e) => e.type === "frame.telemetry" && typeof e.ttftMs === "number"),
    true,
    "HostSessionCoordinator emits first-token TTFT telemetry"
  );

  await host.executeCommand("/grounding on");
  host.handleInspectResult('- [button] "提交" @(500,400)', 1, { width: 1000, height: 800 });
  const inspectTurn = textTurns.at(-1)?.text ?? "";
  assert.match(inspectTurn, /@\(500,500\)/, "inspect pixel coords scaled to norm1000");
  assert.doesNotMatch(
    inspectTurn,
    /\[UI Grounding —/,
    "inspect feedback avoids duplicating UI Grounding header"
  );

  // 4. Human NACK preempts transport, emits confirm.cancel, and injects recovery prompt
  const nackEvt = host.handleHumanNack({
    scope: "pointer",
    retiredFrameTs: 1200,
    tabGeneration: 1,
    reason: "user_moved_mouse",
  });
  assert.match(nackEvt.recoveryPrompt, /NACK user-input scope=pointer/);
  assert.equal(abortedReasons.at(-1), "nack_pointer");

  // 5. Isomorphic WAV & Base64 helpers produce valid RIFF/WAVE header
  const pcm = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
  assert.deepEqual(base64ToBytes(bytesToBase64(pcm)), pcm);
  const wavBytes = base64ToBytes(encodePcm16ToWavBase64([pcm], 16000));
  assert.equal(wavBytes.byteLength, 44 + pcm.byteLength);
  assert.equal(String.fromCharCode(...wavBytes.subarray(0, 4)), "RIFF");
  assert.equal(String.fromCharCode(...wavBytes.subarray(8, 12)), "WAVE");

  host.dispose();
});
