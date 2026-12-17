import test from "node:test";
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import {
  DuplexBus,
  createCoreSpanExtension,
  defineCoreExtension,
  type DuplexSpanRecord,
} from "../src/index.js";

type RobotPercept =
  | { kind: "lidar"; obstacleDistMm: number }
  | { kind: "speech"; text: string }
  | { kind: "sensor_feedback"; reading: string };

type RobotAction =
  | { kind: "idle" }
  | { kind: "reach"; x: number; y: number; z: number; maxVelMmS: number }
  | { kind: "grip"; newtons: number }
  | { kind: "calibrate"; axis: string };

test("Domain 1 (Robotics): DuplexBus pre-newline trajectory flight, obstacle Action Transmutation, and epoch fencing", async () => {
  const motorStream: Array<{ op: string; action?: RobotAction; preview?: { x: number; y: number; z: number } }> = [];

  const robotKinematicsExt = defineCoreExtension<
    RobotPercept,
    RobotAction,
    { x: number; y: number; z: number }
  >((bus) => {
    bus.name("robot:kinematics-and-safety");

    bus.registerVerb({
      verb: "idle",
      aliases: ["."],
      syntax: "idle | .",
      ebnfRule: '"idle" | "."',
      parse: (rawArgs) => (rawArgs ? null : { action: { kind: "idle" } }),
    });

    bus.registerVerb<{ x: number; y: number; z: number }>({
      verb: "reach",
      aliases: ["r"],
      syntax: "reach X,Y,Z [VEL]",
      guideline: "Move end-effector to millimeter coordinates.",
      ebnfRule: '("reach " | "r ") [0-9]+ "," [0-9]+ "," [0-9]+',
      preview: (partial) => {
        const m = partial.match(/^(-?\d+),(-?\d+),(-?\d+)\s/);
        return m ? { x: Number(m[1]), y: Number(m[2]), z: Number(m[3]) } : null;
      },
      parse: (rawArgs) => {
        const m = rawArgs.match(/^(-?\d+),(-?\d+),(-?\d+)(?:\s+(\d+))?$/);
        if (!m) return null;
        const pt = { x: Number(m[1]), y: Number(m[2]), z: Number(m[3]) };
        return {
          action: { kind: "reach", ...pt, maxVelMmS: m[4] ? Number(m[4]) : 800 },
          preview: pt,
        };
      },
    });

    bus.registerVerb<{ axis: string }>({
      verb: "calibrate",
      syntax: "calibrate AXIS",
      parse: (rawArgs) =>
        rawArgs ? { action: { kind: "calibrate", axis: rawArgs }, params: { axis: rawArgs } } : null,
      async execute(params, ctx) {
        await new Promise((r) => setTimeout(r, 25));
        return { kind: "sensor_feedback", reading: `axis=${params.axis}:zeroed@epoch${ctx.epoch}` };
      },
    });

    bus.onPercept((percept, ctx) => {
      if (percept.kind === "lidar") {
        ctx.state.set("obstacleClose", percept.obstacleDistMm < 150);
      } else if (percept.kind === "speech" && /停|stop/i.test(percept.text)) {
        ctx.preempt("voice_emergency_stop");
        return null;
      }
      return percept;
    });

    // Zero-await (< 0.05 ms) Action Transmutation: cap velocity when human hand is within 150mm
    bus.onImpulse((impulse, ctx) => {
      if (
        impulse.update.op === "ready" &&
        impulse.update.action?.kind === "reach" &&
        ctx.state.get("obstacleClose") === true &&
        impulse.update.action.maxVelMmS > 120
      ) {
        return {
          action: "rewrite",
          reason: "Human proximity < 150mm: velocity clamped to collaborative 120 mm/s",
          command: { ...impulse.update.action, maxVelMmS: 120 },
        };
      }
    });
  });

  const feedbackReceived: string[] = [];
  const feedbackWatcher = defineCoreExtension<
    RobotPercept,
    RobotAction,
    { x: number; y: number; z: number }
  >((bus) => {
    bus.name("robot:feedback-watcher");
    bus.onPercept((p) => {
      if (p.kind === "sensor_feedback") feedbackReceived.push(p.reading);
      return p;
    });
  });

  const bus = new DuplexBus<RobotPercept, RobotAction, { x: number; y: number; z: number }>({
    basePrompt: "You control a 6-DoF collaborative arm in real time.",
    extensions: [robotKinematicsExt, feedbackWatcher],
    onActionUpdates: (updates) => {
      for (const u of updates) {
        motorStream.push({ op: u.op, action: u.action, preview: u.preview });
      }
    },
  });

  // 1. Prompt & EBNF composition
  assert.match(bus.buildSystemPrompt(), /reach X,Y,Z/);
  assert.match(bus.buildEbnfGrammar(), /reach_cmd/);

  // 2. Lidar detects human hand at 95mm -> pre-newline preview + synchronous velocity transmutation
  bus.ingest({ kind: "lidar", obstacleDistMm: 95 });
  const pre = bus.feed("r 240,180,90 ");
  assert.equal(pre[0].op, "begin");
  assert.deepEqual(pre[0].preview, { x: 240, y: 180, z: 90 });

  const done = bus.feed("900\n.\n");
  const reachReady = done.find((u) => u.op === "ready" && u.action?.kind === "reach");
  assert.equal(reachReady?.action?.kind, "reach");
  if (reachReady?.action?.kind === "reach") {
    assert.equal(reachReady.action.maxVelMmS, 120, "Velocity transmuted from 900 -> 120 mm/s without stalling stream");
  }

  // 3. Start async `calibrate z` then shout "停！" mid-flight -> stale sensor feedback fenced!
  bus.feed("calibrate z\n");
  bus.ingest({ kind: "speech", text: "停！" });
  assert.equal(bus.epoch, 2);
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(feedbackReceived.length, 0, "Epoch-1 calibration feedback fenced after Epoch-2 emergency stop");
});

test("Domain 2 (Voice Coding Agent) & O(1) Throughput: streaming deltas, Promise-valve guard, tap isolation & >500k lines/s", async () => {
  type CodeAction =
    | { kind: "type"; text: string }
    | { kind: "run"; cmd: string }
    | { kind: "confirm_cmd"; cmd: string };

  const codingExt = defineCoreExtension<{ text: string }, CodeAction>((bus) => {
    bus.name("code:verbs-and-guard");
    bus.registerVerb({
      verb: "type",
      aliases: ["t"],
      syntax: "type <code_line>",
      streamingDelta: true,
      parse: (rawArgs) => (rawArgs ? { action: { kind: "type", text: rawArgs } } : null),
    });
    bus.registerVerb({
      verb: "run",
      syntax: "run <shell_cmd>",
      parse: (rawArgs) => (rawArgs ? { action: { kind: "run", cmd: rawArgs } } : null),
    });
    bus.onImpulse((imp) => {
      if (
        imp.update.op === "ready" &&
        imp.update.action?.kind === "run" &&
        /rm\s+-rf|git\s+push\s+--force/.test(imp.update.action.cmd)
      ) {
        return {
          action: "rewrite",
          command: { kind: "confirm_cmd", cmd: imp.update.action.cmd },
        };
      }
    });
    bus.tap("impulse", async () => {
      throw new Error("Simulated broken remote logger");
    });
  });

  const bus = new DuplexBus<{ text: string }, CodeAction>({ extensions: [codingExt] });
  const chunks = [
    ...bus.feed("<think>plan</think>t const x = "),
    ...bus.feed("42;\nrun git push --force\n"),
  ];
  const streamed = chunks.filter((u) => u.op === "delta").map((u) => u.delta).join("");
  assert.equal(streamed, "const x = 42;");

  const rewritten = chunks.find((u) => u.op === "ready" && u.action?.kind === "confirm_cmd");
  assert.ok(rewritten, "Destructive shell command transmuted to confirm_cmd");

  await new Promise((r) => setTimeout(r, 10));
  assert.equal(bus.diagnostics().tapErrors > 0, true, "Broken async tap isolated with 0 crashes");

  // Runtime Promise-valve rejection check
  const illegalAsyncValve = defineCoreExtension<{ text: string }, CodeAction>((b) => {
    b.onImpulse((async () => ({ action: "allow" })) as any);
  });
  const badBus = new DuplexBus<{ text: string }, CodeAction>({
    extensions: [codingExt, illegalAsyncValve],
  });
  assert.throws(() => badBus.feed("run ls\n"), /returned a Promise/);

  // O(1) parser microbenchmark
  const iters = 80_000;
  const t0 = performance.now();
  for (let i = 0; i < iters; i++) {
    bus.parser.parseLine(i & 1 ? "t const ok = true;" : "run pnpm test");
  }
  const ms = performance.now() - t0;
  const linesPerSec = (iters / ms) * 1000;
  assert.ok(linesPerSec > 500_000, `Expected >500k lines/s, got ${Math.round(linesPerSec)}`);
});

test("Domain 3 (Stream Concurrency Torture): 1-byte chunk <think> splits & concurrent mid-line ctx.emitDsl()", async () => {
  type Action =
    | { kind: "type"; text: string }
    | { kind: "macro"; name: string }
    | { kind: "overlay"; label: string };

  const readyActions: Action[] = [];
  const ext = defineCoreExtension<unknown, Action>((bus) => {
    bus.name("concurrency:torture");
    bus.registerVerb({
      verb: "type",
      aliases: ["t"],
      syntax: "t <text>",
      streamingDelta: true,
      parse: (rawArgs) => (rawArgs ? { action: { kind: "type", text: rawArgs } } : null),
    });
    bus.registerVerb({
      verb: "overlay",
      syntax: "overlay <label>",
      parse: (rawArgs) => (rawArgs ? { action: { kind: "overlay", label: rawArgs } } : null),
    });
    bus.registerVerb<{ name: string }>({
      verb: "macro",
      syntax: "macro <name>",
      parse: (rawArgs) =>
        rawArgs ? { action: { kind: "macro", name: rawArgs }, params: { name: rawArgs } } : null,
      async execute(params, ctx) {
        await new Promise((r) => setTimeout(r, 15));
        // Fires WHILE `this.parser` on main stream is mid-line ("t hello < ")!
        ctx.emitDsl(`overlay badge:${params.name}`);
      },
    });
  });

  const bus = new DuplexBus<unknown, Action>({
    extensions: [ext],
    onActionUpdates: (updates) => {
      for (const u of updates) {
        if (u.op === "ready" && u.action) readyActions.push(u.action);
      }
    },
  });

  // 1. Stream "<think>secret</think>macro pin\nt hello < " 1 character at a time!
  const prefix = "<think>secret_reasoning</think>macro pin\nt a < ";
  for (const ch of prefix) {
    bus.feed(ch);
  }

  // 2. Wait for `macro pin`'s async `ctx.emitDsl("overlay badge:pin")` to fire mid-line
  await new Promise((r) => setTimeout(r, 30));

  // 3. Finish the in-flight `t` line 1 character at a time ("b\n")
  for (const ch of "b\n") {
    bus.feed(ch);
  }

  assert.deepEqual(readyActions, [
    { kind: "macro", name: "pin" },
    { kind: "overlay", label: "badge:pin" },
    { kind: "type", text: "a < b" },
  ]);

  // Verify `bus.events` reload-safe pub/sub + `bus.registerCommand` (`pi` parity)
  let eventHits = 0;
  const cmdAndEventExt = defineCoreExtension<unknown, Action>((b) => {
    b.name("pi:events-and-cmd");
    b.events.on("custom:ping", () => {
      eventHits += 1;
    });
    b.registerCommand("ping", {
      description: "Emit custom:ping event",
      handler: (args, ctx) => {
        ctx.events.emit("custom:ping", { args });
        return `pong:${args}`;
      },
    });
  });

  bus.reloadExtensions([ext, cmdAndEventExt]);
  bus.reloadExtensions([ext, cmdAndEventExt]); // Reload twice to prove old event listeners don't leak!
  const cmdRes = await bus.executeCommand("/ping fast");
  assert.equal(cmdRes.handled, true);
  assert.equal(cmdRes.output, "pong:fast");
  assert.equal(eventHits, 1, "Reload-safe DuplexEventBus cleaned up prior listeners (exact 1 hit)");
});

test("Domain 4 (pi Parity): Mount-Generation reload fencing, fault-isolated hooks (extensionErrors), and setActiveVerbs logit/stream scoping", async () => {
  type Percept = { kind: "note"; text: string };
  type Action = { kind: "read"; path: string } | { kind: "write"; path: string };

  let resolveUnloadedAsyncVerb: ((p: Percept) => void) | undefined;
  const receivedFeedback: string[] = [];

  const v1Ext = defineCoreExtension<Percept, Action>((bus) => {
    bus.name("v1:unloaded-async");
    bus.registerVerb({
      verb: "read",
      aliases: ["r"],
      syntax: "read <path>",
      ebnfRule: '("read " | "r ") [^\\n]+',
      parse: (rawArgs) => (rawArgs ? { action: { kind: "read", path: rawArgs } } : null),
      execute: () =>
        new Promise<Percept>((resolve) => {
          resolveUnloadedAsyncVerb = resolve;
        }),
    });
    bus.registerVerb({
      verb: "write",
      aliases: ["w"],
      syntax: "write <path>",
      ebnfRule: '("write " | "w ") [^\\n]+',
      streamingDelta: true,
      parse: (rawArgs) => (rawArgs ? { action: { kind: "write", path: rawArgs } } : null),
    });
    // Faulty synchronous hooks must be isolated without crashing ingest/prompt/events
    bus.onPercept(() => {
      throw new Error("Simulated buggy user onPercept filter");
    });
    bus.onPrompt(() => {
      throw new Error("Simulated buggy user onPrompt mutator");
    });
    bus.events.on("boom", () => {
      throw new Error("Simulated buggy event listener");
    });
  });

  const watcherExt = defineCoreExtension<Percept, Action>((bus) => {
    bus.name("watcher");
    bus.onPercept((p) => {
      if (p.text.startsWith("stale:")) receivedFeedback.push(p.text);
      return p;
    });
  });

  const bus = new DuplexBus<Percept, Action>({
    basePrompt: "Base prompt",
    extensions: [v1Ext, watcherExt],
  });

  // 1. Fault isolation on `onPercept`, `onPrompt`, and `events.emit`
  const ing = bus.ingest({ kind: "note", text: "still-alive" });
  assert.equal(ing.accepted, true);
  assert.match(bus.buildSystemPrompt(), /Base prompt/);
  bus.events.emit("boom");
  assert.equal(bus.diagnostics().extensionErrors, 3);

  // 2. Start async `read` in generation 1, then hot-reload WITHOUT advancing `epoch` -> generation fences stale feedback!
  bus.feed("r README.md\n");
  await new Promise((r) => setTimeout(r, 5));
  assert.ok(resolveUnloadedAsyncVerb);
  const epochBeforeReload = bus.epoch;
  bus.reloadExtensions([watcherExt]);
  assert.equal(bus.epoch, epochBeforeReload, "Causal epoch unchanged across /reload");
  assert.equal(bus.generation, 2, "Mount generation advanced to 2");

  resolveUnloadedAsyncVerb!({ kind: "note", text: "stale:from-unloaded-gen1" });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(receivedFeedback.length, 0, "Stale generation-1 async verb fenced after /reload");

  // 3. Re-mount clean verbs and restrict via `setActiveVerbs(["read"])` -> prunes EBNF & gates `write` deltas/ready
  const cleanVerbsExt = defineCoreExtension<Percept, Action>((b) => {
    b.name("clean:verbs");
    b.registerVerb({
      verb: "read",
      aliases: ["r"],
      syntax: "read <path>",
      ebnfRule: '("read " | "r ") [^\\n]+',
      parse: (rawArgs) => (rawArgs ? { action: { kind: "read", path: rawArgs } } : null),
    });
    b.registerVerb({
      verb: "write",
      aliases: ["w"],
      syntax: "write <path>",
      ebnfRule: '("write " | "w ") [^\\n]+',
      streamingDelta: true,
      parse: (rawArgs) => (rawArgs ? { action: { kind: "write", path: rawArgs } } : null),
    });
  });
  bus.reloadExtensions([cleanVerbsExt]);
  bus.setActiveVerbs(["read"]);

  assert.match(bus.buildEbnfGrammar(), /read_cmd/);
  assert.doesNotMatch(bus.buildEbnfGrammar(), /write_cmd/);

  const gated = bus.feed("w secret.txt\nr ok.txt\n");
  assert.equal(gated.filter((u) => u.op === "delta").length, 0, "Inactive streaming verb leaked 0 deltas");
  assert.ok(gated.some((u) => u.op === "cancelled" && /inactive/.test(u.reason ?? "")));
  const okReady = gated.find((u) => u.op === "ready");
  assert.deepEqual(okReady?.action, { kind: "read", path: "ok.txt" });
});

test("Domain 5 (pi AgentTool Parity): 0ms AbortSignal on preempt/reload, sequential executionMode queue, and runtime ctx.registerVerb", async () => {
  type Percept = { kind: "url"; url: string } | { kind: "feedback"; text: string };
  type Action =
    | { kind: "fetch"; id: string }
    | { kind: "gripper"; step: number }
    | { kind: "approve"; note: string };

  const abortEvents: string[] = [];
  const gripperOrder: string[] = [];
  const registeredEvents: string[] = [];

  const ext = defineCoreExtension<Percept, Action>((bus) => {
    bus.name("pi:signal-seq-dynamic");

    // 1. Async I/O verb listening to `ctx.signal` (`AbortSignal` aborted in 0ms on preempt or reload!)
    bus.registerVerb<{ id: string }>({
      verb: "fetch_doc",
      syntax: "fetch_doc <id>",
      parse: (rawArgs) => (rawArgs ? { action: { kind: "fetch", id: rawArgs }, params: { id: rawArgs } } : null),
      execute: (params, ctx) =>
        new Promise<Percept>((_resolve, reject) => {
          ctx.signal.addEventListener(
            "abort",
            () => {
              abortEvents.push(`${params.id}:${String(ctx.signal.reason)}`);
              reject(new Error("aborted"));
            },
            { once: true }
          );
        }),
    });

    // 2. Hardware/stateful verb with `executionMode: "sequential"` (`pi` `tic-tac-toe.ts` counterpart)
    bus.registerVerb<{ step: number }>({
      verb: "grip",
      syntax: "grip <step>",
      executionMode: "sequential",
      parse: (rawArgs) => {
        const step = Number(rawArgs);
        return Number.isFinite(step) ? { action: { kind: "gripper", step }, params: { step } } : null;
      },
      async execute(params) {
        gripperOrder.push(`start:${params.step}`);
        // Step 1 takes longer (25ms) than Step 2 (2ms), proving sequential queue prevents out-of-order completion!
        await new Promise((r) => setTimeout(r, params.step === 1 ? 25 : 2));
        gripperOrder.push(`end:${params.step}`);
      },
    });

    // 3. Progressive domain-scoped verb registration via `ctx.registerVerb` (`pi` `dynamic-tools.ts` counterpart)
    bus.onPercept((p, ctx) => {
      if (p.kind === "url" && p.url.includes("github.com") && !ctx.state.get("ghMounted")) {
        ctx.state.set("ghMounted", true);
        ctx.registerVerb<{ note: string }>({
          verb: "approve_pr",
          aliases: ["apr"],
          syntax: "approve_pr <note>",
          ebnfRule: '("approve_pr " | "apr ") [^\\n]+',
          parse: (rawArgs) => (rawArgs ? { action: { kind: "approve", note: rawArgs }, params: { note: rawArgs } } : null),
        });
      }
      return p;
    });
  });

  const bus = new DuplexBus<Percept, Action>({ extensions: [ext] });
  bus.events.on<{ verb: string }>("verbs:registered", (e) => registeredEvents.push(e.verb));

  // Verify 0ms `ctx.signal` abort on `preempt("voice_barge_in")`
  bus.feed("fetch_doc doc_A\n");
  await new Promise((r) => setTimeout(r, 5));
  bus.preempt("voice_barge_in");
  assert.deepEqual(abortEvents, ["doc_A:voice_barge_in"]);

  // Verify `executionMode: "sequential"` preserves strict `1 -> 2` ordering AND skips step 3 on mid-queue preempt!
  bus.feed("grip 1\ngrip 2\n");
  for (let i = 0; i < 40 && !bus.isQuiescent; i++) {
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.deepEqual(gripperOrder, ["start:1", "end:1", "start:2", "end:2"]);

  gripperOrder.length = 0;
  bus.feed("grip 1\ngrip 99\n");
  await new Promise((r) => setTimeout(r, 5));
  bus.preempt("abort_queued_step_99");
  await new Promise((r) => setTimeout(r, 35));
  assert.ok(!gripperOrder.includes("start:99"), "Queued sequential step 99 skipped in 0ms after preempt");

  // Verify runtime `ctx.registerVerb` when navigating to github.com
  assert.doesNotMatch(bus.buildEbnfGrammar(), /approve_pr_cmd/);
  bus.ingest({ kind: "url", url: "https://github.com/zkcpku/OpenWebSkydive/pull/1" });
  assert.deepEqual(registeredEvents, ["approve_pr"]);
  assert.match(bus.buildEbnfGrammar(), /approve_pr_cmd/);
  const aprUpdates = bus.feed("apr LGTM ship it\n");
  assert.deepEqual(aprUpdates.find((u) => u.op === "ready")?.action, {
    kind: "approve",
    note: "LGTM ship it",
  });

  // Verify 0ms `ctx.signal` abort on `/reload` (`extension_reloaded`)
  bus.feed("fetch_doc doc_B\n");
  await new Promise((r) => setTimeout(r, 5));
  bus.reloadExtensions([]);
  assert.ok(abortEvents.includes("doc_B:extension_reloaded"));
});

test("Domain 6 (pi Deferred Tools & Zero-Blocking Compaction): mount-time bus.setActiveVerbs & fault-isolated bus.onCompact", () => {
  type Percept = { kind: "domain"; host: string };
  type Action = { kind: "scan"; arg: string } | { kind: "deep_audit"; arg: string };

  const ext = defineCoreExtension<Percept, Action>((bus) => {
    bus.name("deferred-and-compact");
    bus.registerVerb({
      verb: "scan",
      syntax: "scan <arg>",
      ebnfRule: '"scan " [^\\n]+',
      parse: (raw) => (raw ? { action: { kind: "scan", arg: raw } } : null),
    });
    bus.registerVerb({
      verb: "deep_audit",
      syntax: "deep_audit <arg>",
      ebnfRule: '"deep_audit " [^\\n]+',
      parse: (raw) => (raw ? { action: { kind: "deep_audit", arg: raw } } : null),
    });

    // Mount-time lean grammar (`deep_audit` initially masked)
    bus.setActiveVerbs(["scan"]);
    assert.deepEqual(bus.getActiveVerbs(), ["scan"]);

    bus.onPercept((p, ctx) => {
      if (p.host === "sec.internal") {
        ctx.state.set("lastHost", p.host);
        ctx.setActiveVerbs(["scan", "deep_audit"]);
      }
      return p;
    });

    bus.onCompact((_note, ctx) => `host=${String(ctx.state.get("lastHost") ?? "none")}`);
  });

  const faultyCompactExt = defineCoreExtension<Percept, Action>((bus) => {
    bus.name("faulty-compact");
    bus.onCompact(() => {
      throw new Error("boom inside onCompact");
    });
  });

  const bus = new DuplexBus<Percept, Action>({ extensions: [ext, faultyCompactExt] });
  assert.doesNotMatch(bus.buildEbnfGrammar(), /deep_audit_cmd/);

  bus.ingest({ kind: "domain", host: "sec.internal" });
  assert.match(bus.buildEbnfGrammar(), /deep_audit_cmd/);

  const summary = bus.compact("checkpoint-1");
  assert.equal(summary, "checkpoint-1 | host=sec.internal");
  assert.equal(bus.diagnostics().extensionErrors, 1, "Faulty onCompact isolated without breaking summary");
});

test("Domain 7 (pi Architecture Parity): fail-closed onImpulse error isolation, LIFO onDispose teardown, & /command:N disambiguation", async () => {
  type Percept = { kind: "tick" };
  type Action = { kind: "fire"; id: string };

  const teardownOrder: string[] = [];

  const extA = defineCoreExtension<Percept, Action>((bus) => {
    bus.name("ext-a");
    bus.registerVerb({
      verb: "fire",
      syntax: "fire <id>",
      parse: (raw) => (raw ? { action: { kind: "fire", id: raw } } : null),
    });
    bus.registerCommand("status", {
      description: "Primary status",
      handler: () => "status-from-A",
    });
    bus.registerCommand("boom_cmd", {
      handler: () => {
        throw new Error("command exploded");
      },
    });
    bus.onDispose(() => {
      teardownOrder.push("dispose:A:hook");
    });
    return () => {
      teardownOrder.push("dispose:A:return");
    };
  });

  const extB = defineCoreExtension<Percept, Action>((bus) => {
    bus.name("ext-b-buggy-guard");
    bus.registerCommand("status", {
      description: "Secondary status",
      handler: () => "status-from-B",
    });
    bus.onImpulse((imp) => {
      if (imp.update.op === "ready" && imp.update.action?.id === "trigger_bug") {
        throw new Error("unexpected null deref in guard");
      }
    });
    bus.onDispose(() => {
      teardownOrder.push("dispose:B:hook");
      throw new Error("dispose error isolated");
    });
  });

  const bus = new DuplexBus<Percept, Action>({ extensions: [extA, extB] });

  // 1. Duplicate `/status` preserves both `status:1` and `status:2`, while `/status` resolves first-wins (`ext-a`)
  assert.deepEqual(
    bus.getCommands().map((c) => `${c.name}@${c.extension}`),
    ["status:1@ext-a", "boom_cmd@ext-a", "status:2@ext-b-buggy-guard"]
  );
  assert.equal((await bus.executeCommand("/status")).output, "status-from-A");
  assert.equal((await bus.executeCommand("/status:1")).output, "status-from-A");
  assert.equal((await bus.executeCommand("/status:2")).output, "status-from-B");

  // 2. Fault-isolated throwing slash command returns structured error without unhandled rejection
  const boomRes = await bus.executeCommand("/boom_cmd");
  assert.equal(boomRes.handled, true);
  assert.match(boomRes.error ?? "", /command exploded/);

  // 3. Synchronous runtime exception inside `onImpulse` fails closed (`op: "cancelled"`) without crashing `feed()`
  const updates = bus.feed("fire ok_1\nfire trigger_bug\nfire ok_2\n");
  const readyIds = updates.filter((u) => u.op === "ready").map((u) => u.action?.id);
  const cancelled = updates.filter((u) => u.op === "cancelled");
  assert.deepEqual(readyIds, ["ok_1", "ok_2"]);
  assert.equal(cancelled.length, 1);
  assert.match(cancelled[0].reason ?? "", /ext-b-buggy-guard.*unexpected null deref/);

  // 4. Reload / dispose executes `onDispose` + returned cleanups in LIFO order and isolates dispose throws
  bus.dispose();
  assert.deepEqual(teardownOrder, ["dispose:B:hook", "dispose:A:return", "dispose:A:hook"]);
  assert.equal(bus.diagnostics().extensionErrors, 3);
});

test("Domain 8 (pi Closed-Loop Feedback Parity): onVerbResult patch/suppression/recovery, invocation-scoped ctx.emitProgress, and wildcard tap('*')", async () => {
  type Percept = { kind: "feedback" | "sensor"; text: string };
  type Action = { kind: "scan"; target: string };

  const ingestedPercepts: Percept[] = [];
  const wildcardLog: string[] = [];
  const leakedHolders: Array<(p: Percept) => { accepted: boolean; fenced: boolean }> = [];

  const feedbackExt = defineCoreExtension<Percept, Action>((bus) => {
    bus.name("closed-loop-ext");

    bus.onPercept((p) => {
      ingestedPercepts.push(p);
      return p;
    });

    bus.tap("*", (evt) => {
      if (evt.channel === "effect") {
        wildcardLog.push(
          `effect:${evt.payload.verb}:partial=${Boolean(evt.payload.partial)}:suppressed=${Boolean(evt.payload.suppressed)}`
        );
      } else {
        wildcardLog.push(evt.channel);
      }
    });

    bus.registerVerb<{ target: string }>({
      verb: "scan",
      syntax: "scan <target>",
      parse: (rawArgs) => {
        const target = rawArgs.trim();
        return target ? { action: { kind: "scan", target }, params: { target } } : null;
      },
      async execute(params, ctx) {
        leakedHolders.push((p) => ctx.emitProgress(p, { injectPercept: true }));
        ctx.emitProgress(
          { kind: "feedback", text: `progress:${params.target}:token=SECRET_123` },
          { injectPercept: true }
        );
        await new Promise((r) => setTimeout(r, 10));
        if (params.target === "explode") {
          throw new Error("remote timeout");
        }
        return { kind: "feedback", text: `done:${params.target}:token=SECRET_123` };
      },
    });

    // Mutator 1: redact secrets (later mutators see patched value!)
    bus.onVerbResult((evt) => {
      if (evt.isError) {
        return { kind: "feedback", text: `recovered:${evt.error}` };
      }
      if (evt.result) {
        return { ...evt.result, text: evt.result.text.replace(/SECRET_\d+/g, "[REDACTED]") };
      }
    });

    // Mutator 2: suppress noisy "quiet" target feedback (`return null`) or append verified tag
    bus.onVerbResult((evt) => {
      const target = (evt.params as { target?: string })?.target;
      if (target === "quiet" && !evt.partial) {
        return null;
      }
      if (evt.result) {
        return { ...evt.result, text: `${evt.result.text}#verified` };
      }
    });
  });

  const bus = new DuplexBus<Percept, Action>({ extensions: [feedbackExt] });

  bus.feed("scan alpha\nscan quiet\nscan explode\n");
  await new Promise((r) => setTimeout(r, 45));

  // Late call after `execute()` settled MUST be ignored & fenced (`pi` AgentToolUpdateCallback contract)
  assert.ok(leakedHolders.length >= 1);
  const lateRes = leakedHolders[0]({ kind: "feedback", text: "after-settlement-leak" });
  assert.deepEqual(lateRes, { accepted: false, fenced: true });

  const feedbackTexts = ingestedPercepts.map((p) => p.text);
  assert.ok(feedbackTexts.includes("progress:alpha:token=[REDACTED]#verified"));
  assert.ok(feedbackTexts.includes("done:alpha:token=[REDACTED]#verified"));
  // Final result of `scan quiet` was suppressed by `return null`, while its progress still streamed
  assert.ok(feedbackTexts.includes("progress:quiet:token=[REDACTED]#verified"));
  assert.ok(!feedbackTexts.some((t) => t.startsWith("done:quiet")));
  // Throwing verb `scan explode` was gracefully recovered by `onVerbResult`
  assert.ok(feedbackTexts.includes("recovered:remote timeout#verified"));
  assert.ok(!feedbackTexts.some((t) => t.includes("SECRET_123")));
  assert.ok(!feedbackTexts.includes("after-settlement-leak"));

  // Wildcard `tap("*")` observed impulse, percept, partial effect, and suppressed effect!
  assert.ok(wildcardLog.includes("impulse"));
  assert.ok(wildcardLog.includes("percept"));
  assert.ok(wildcardLog.includes("effect:scan:partial=true:suppressed=false"));
  assert.ok(wildcardLog.includes("effect:scan:partial=false:suppressed=true"));

  bus.dispose();
});

test("Domain 9 (pi Source Scope, Verb Precedence, Event-Sourced Journal & Mode UI): late-bound name, verbConflicts, appendEntry & ui", async () => {
  type Percept = { kind: "input" | "drop"; text: string };
  type Action = { kind: "mark"; owner: string; arg: string };

  // Registers hooks BEFORE calling `bus.name(...)` to prove late-bound source attribution (`meta` ref)
  const extFirst = defineCoreExtension<Percept, Action>((bus) => {
    const prior = bus.getEntries<{ count: number }>("mark-count");
    let count = prior.length > 0 ? prior[prior.length - 1].data.count : 0;

    bus.onPercept((p) => (p.kind === "drop" ? null : p));
    bus.events.on("trigger-err", () => {
      throw new Error("boom in event listener");
    });
    bus.registerVerb<{ arg: string }>({
      verb: "mark",
      syntax: "mark <arg>",
      parse: (rawArgs) => ({
        action: { kind: "mark", owner: "first", arg: rawArgs.trim() },
        params: { arg: rawArgs.trim() },
      }),
      execute: (params, ctx) => {
        count += 1;
        ctx.appendEntry("mark-count", { count, last: params.arg });
        ctx.ui.setStatus("mark", `marks=${count}`);
        ctx.ui.notify(`Marked ${params.arg}`, "info");
      },
    });
    bus.registerCommand("count", {
      handler: () => `count=${count}`,
    });
    bus.name("ext:first-owner");
  });

  // Second extension tries to register the same verb `"mark"` -> first-mounted wins (`pi` rule)
  const extSecond = defineCoreExtension<Percept, Action>((bus) => {
    bus.name("ext:second-contender");
    bus.registerVerb({
      verb: "mark",
      syntax: "mark <arg>",
      parse: (rawArgs) => ({ action: { kind: "mark", owner: "second", arg: rawArgs.trim() } }),
    });
  });

  const bus = new DuplexBus<Percept, Action>({ extensions: [extFirst, extSecond] });

  // Headless by default (`hasUI === false`), safe no-op `ui`
  assert.equal(bus.kernel.hasUI, false);

  // Late-bound `bus.name("ext:first-owner")` attributed `droppedBy`, `commands`, and `events` errors!
  const dropRes = bus.ingest({ kind: "drop", text: "secret" });
  assert.equal(dropRes.accepted, false);
  assert.equal(dropRes.droppedBy, "ext:first-owner");
  assert.equal(bus.getCommands()[0].extension, "ext:first-owner");

  bus.events.emit("trigger-err");
  const diag1 = bus.diagnostics();
  assert.equal(diag1.errorsByExtension["ext:first-owner"], 1);
  assert.deepEqual(diag1.verbConflicts, [
    { verb: "mark", winner: "ext:first-owner", ignored: "ext:second-contender" },
  ]);

  // Attach interactive UI bindings dynamically (`setUIBindings`)
  const notifications: string[] = [];
  bus.setUIBindings({
    hasUI: true,
    notify: (msg, level, ext) => notifications.push(`${ext}:${level}:${msg}`),
  });
  assert.equal(bus.kernel.hasUI, true);

  const updates = bus.feed("mark item-1\nmark item-2\n");
  const readyUpdates = updates.filter((u) => u.op === "ready");
  assert.equal(readyUpdates[0]?.action?.owner, "first");
  await new Promise((r) => setTimeout(r, 20));

  assert.deepEqual(notifications, [
    "ext:first-owner:info:Marked item-1",
    "ext:first-owner:info:Marked item-2",
  ]);
  assert.equal(bus.diagnostics().statuses.mark, "marks=2");
  assert.equal(bus.diagnostics().entryCount, 2);

  // Reload extensions -> `extFirst` replays `count=2` from append-only journal (`getEntries`)!
  bus.reloadExtensions([extFirst]);
  const cmdOut = await bus.executeCommand("/count");
  assert.equal(cmdOut.output, "count=2");

  // Export & import JSONL into a brand-new bus instance via `initialEntriesJsonl` -> deterministic event-sourced restore on constructor mount!
  const jsonl = bus.exportEntriesJsonl();
  const restoredBus = new DuplexBus<Percept, Action>({
    initialEntriesJsonl: jsonl,
    extensions: [extFirst],
  });
  assert.equal((await restoredBus.executeCommand("/count")).output, "count=2");
  // Next appended entry ID stays strictly monotonic past imported `entry_2`
  const nextEntry = restoredBus.appendEntry("mark-count", { count: 3, last: "item-3" });
  assert.equal(nextEntry.id, "entry_3");

  bus.dispose();
  restoredBus.dispose();
});

test("DuplexBus enforces alias-aware first-mounted verb conflict precedence without clobbering earlier aliases", () => {
  type Percept = { kind: "msg"; text: string };
  type Action = { kind: string; owner: string; arg: string };

  const extPin = defineCoreExtension<Percept, Action>((bus) => {
    bus.name("ext:pin-owner");
    bus.registerVerb({
      verb: "pin",
      aliases: ["p"],
      syntax: "pin <arg>",
      parse: (rawArgs) => ({ action: { kind: "pin", owner: "pin-owner", arg: rawArgs.trim() } }),
    });
  });

  const extPoke = defineCoreExtension<Percept, Action>((bus) => {
    bus.name("ext:poke-contender");
    bus.registerVerb({
      verb: "poke",
      aliases: ["p", "pk"],
      syntax: "poke <arg>",
      parse: (rawArgs) => ({ action: { kind: "poke", owner: "poke-contender", arg: rawArgs.trim() } }),
    });
  });

  const extDirectP = defineCoreExtension<Percept, Action>((bus) => {
    bus.name("ext:direct-p");
    bus.registerVerb({
      verb: "p",
      syntax: "p <arg>",
      parse: (rawArgs) => ({ action: { kind: "p", owner: "direct-p", arg: rawArgs.trim() } }),
    });
  });

  const bus = new DuplexBus<Percept, Action>({ extensions: [extPin, extPoke, extDirectP] });
  const diag = bus.diagnostics();
  assert.deepEqual(diag.verbConflicts, [
    { verb: "p", winner: "ext:pin-owner", ignored: "ext:poke-contender" },
    { verb: "p", winner: "ext:pin-owner", ignored: "ext:direct-p" },
  ]);

  const parsed = bus.feed("p item-a\npk item-b\npoke item-c\n").filter((u) => u.op === "ready");
  assert.equal(parsed.length, 3);
  assert.deepEqual(parsed[0].action, { kind: "pin", owner: "pin-owner", arg: "item-a" });
  assert.deepEqual(parsed[1].action, { kind: "poke", owner: "poke-contender", arg: "item-b" });
  assert.deepEqual(parsed[2].action, { kind: "poke", owner: "poke-contender", arg: "item-c" });
  bus.dispose();
});

test("PrefixVerbStreamParser supports spaceless 1-token harmonic verb+coordinate flight and preserves digit-suffixed verbs", async () => {
  type Percept = { kind: "tick" };
  type Action = { kind: string; x: number; y: number };

  const robotHarmonic = defineCoreExtension<Percept, Action, { x: number; y: number }>((bus) => {
    bus.name("robot:harmonic-coords");
    bus.registerVerb({
      verb: "reach",
      aliases: ["r"],
      syntax: "r<X>,<Y>",
      preview: (rawArgs) => {
        const comma = rawArgs.indexOf(",");
        if (comma <= 0 || comma >= rawArgs.length - 1) return null;
        const x = Number(rawArgs.slice(0, comma));
        const y = Number(rawArgs.slice(comma + 1));
        return Number.isFinite(x) && Number.isFinite(y) ? { x, y } : null;
      },
      parse: (rawArgs) => {
        const comma = rawArgs.indexOf(",");
        if (comma <= 0) return null;
        return {
          action: {
            kind: "reach",
            x: Number(rawArgs.slice(0, comma)),
            y: Number(rawArgs.slice(comma + 1)),
          },
        };
      },
    });
    bus.registerVerb({
      verb: "pen2",
      syntax: "pen2 <X>,<Y>",
      parse: (rawArgs) => {
        const comma = rawArgs.indexOf(",");
        if (comma <= 0) return null;
        return {
          action: {
            kind: "pen2",
            x: Number(rawArgs.slice(0, comma)),
            y: Number(rawArgs.slice(comma + 1)),
          },
        };
      },
    });
  });

  const bus = new DuplexBus<Percept, Action, { x: number; y: number }>({
    extensions: [robotHarmonic],
  });

  // 1. Pre-newline speculative `begin` fires on spaceless `r420,180` before `\n`!
  const preUpdates = bus.feed("r420,180");
  assert.equal(preUpdates.length, 1);
  assert.equal(preUpdates[0].op, "begin");
  assert.deepEqual(preUpdates[0].preview, { x: 420, y: 180 });

  // 2. Newline finalizes `r420,180`, negative relative `r-12,8`, and registered digit-suffixed `pen2 90,45`
  const readyUpdates = bus
    .feed("\nr-12,8\npen2 90,45\n")
    .filter((u) => u.op === "ready");
  assert.equal(readyUpdates.length, 3);
  assert.deepEqual(readyUpdates[0].action, { kind: "reach", x: 420, y: 180 });
  assert.deepEqual(readyUpdates[1].action, { kind: "reach", x: -12, y: 8 });
  assert.deepEqual(readyUpdates[2].action, { kind: "pen2", x: 90, y: 45 });

  // 3. Proprioceptive `bus.ackMotor` closes the physical actuator loop via `tap("motor_ack")` & `tap("*")`
  const seenAcks: number[] = [];
  let wildcardMotorAck = false;
  bus.use(
    defineCoreExtension((b) => {
      b.name("robot:proprioception");
      b.tap("motor_ack", (ack) => seenAcks.push(ack.batchSeq));
      b.tap("*", (evt) => {
        if (evt.channel === "motor_ack") wildcardMotorAck = true;
      });
    })
  );
  bus.ackMotor({ batchSeq: 7, completedCount: 3, durationMs: 12 });
  await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(seenAcks, [7]);
  assert.equal(wildcardMotorAck, true);
  assert.equal(bus.diagnostics().motorAcks, 1);

  bus.dispose();
});

test("Domain 10 (pi Extension Flag Registry Parity): registerFlag, getFlag, boolean coercion, flagConflicts, and /reload retention", () => {
  type FlagPercept = { text: string };
  type FlagAction = { kind: string };
  let mountReadGuide: unknown;
  let mountReadProfile: unknown;
  let valveReadProfile: unknown;

  const firstExt = defineCoreExtension<FlagPercept, FlagAction>((bus) => {
    bus.name("ext:flag-first");
    bus.registerFlag("guide", {
      description: "Enable guide mode",
      type: "boolean",
      default: false,
    });
    bus.registerFlag("profile", {
      description: "Execution profile",
      type: "string",
      default: "balanced",
    });
    bus.registerVerb({
      verb: "ping",
      syntax: "ping",
      parse: () => ({ action: { kind: "ping" } }),
    });
    mountReadGuide = bus.getFlag("guide");
    mountReadProfile = bus.getFlag("profile");
    bus.onImpulse((_imp, ctx) => {
      valveReadProfile = ctx.getFlag("profile");
    });
  });

  const secondExt = defineCoreExtension<FlagPercept, FlagAction>((bus) => {
    bus.name("ext:flag-second");
    bus.registerFlag("guide", {
      description: "Conflicting duplicate --guide registration",
      type: "string",
      default: "hijack",
    });
  });

  const bus = new DuplexBus<FlagPercept, FlagAction>({
    flags: { guide: "true" },
    extensions: [firstExt, secondExt],
  });

  assert.equal(mountReadGuide, true, "String 'true' coerced to boolean true for boolean flag");
  assert.equal(mountReadProfile, "balanced", "Unset flag resolves to spec.default");
  assert.deepEqual(bus.diagnostics().flagConflicts, [
    { flag: "guide", winner: "ext:flag-first", ignored: "ext:flag-second" },
  ]);

  bus.setFlag("--profile", "ultra-low-latency");
  bus.feed("ping\n");
  assert.equal(valveReadProfile, "ultra-low-latency");

  // Reloading only `firstExt` clears `flagConflicts` while retaining CLI/runtime `flagValues`
  bus.reloadExtensions([firstExt]);
  assert.equal(bus.getFlag("guide"), true);
  assert.equal(bus.getFlag("profile"), "ultra-low-latency");
  assert.deepEqual(bus.diagnostics().flagConflicts, []);

  bus.dispose();
});

test("Domain 11 (Full-Duplex Intent Delivery Triad vs pi steer/followUp): coSpeak simultaneous stream, quiescent followUp after async effect, & steer abort", async () => {
  type TriadPercept = { text: string };
  type TriadAction = { kind: string };

  const ingested: Array<{ text: string; epoch: number }> = [];
  const drainedFollowUps: string[] = [];
  let resolveSlowVerb: (() => void) | null = null;

  const bus = new DuplexBus<TriadPercept, TriadAction>({
    onFollowUpDrained: (p) => drainedFollowUps.push(p.text),
    extensions: [
      defineCoreExtension<TriadPercept, TriadAction>((b) => {
        b.name("ext:triad");
        b.onPercept((p, ctx) => {
          ingested.push({ text: p.text, epoch: ctx.epoch });
          return p;
        });
        b.registerVerb({
          verb: "probe",
          syntax: "probe",
          parse: () => ({ action: { kind: "probe" } }),
          execute: async () => {
            await new Promise<void>((r) => {
              resolveSlowVerb = r;
            });
          },
        });
      }),
    ],
  });

  // 1. Start streaming `probe\n` -> `streamActive === true` & `inFlightEffects === 1`
  bus.feed("probe\n");
  assert.equal(bus.isQuiescent, false);

  // 2. `coSpeak` delivers immediately on S_in(t) WITHOUT interrupting epoch or queueing!
  const coRes = bus.coSpeak({ text: "co-speech: also fill memo" });
  assert.equal(coRes.queued, false);
  assert.equal(coRes.epoch, 1);
  assert.deepEqual(ingested, [{ text: "co-speech: also fill memo", epoch: 1 }]);

  // 3. `followUp` queues while stream + async `probe` effect are active
  const fu1 = bus.followUp({ text: "follow-up: verify total after completion" });
  assert.equal(fu1.queued, true);
  assert.equal(bus.diagnostics().followUpQueued, 1);

  // `flush()` ends token stream, but `inFlightEffects === 1` (`probe` still running), so follow-up waits!
  bus.flush();
  await Promise.resolve();
  assert.equal(bus.diagnostics().inFlightEffects, 1);
  assert.equal(drainedFollowUps.length, 0, "followUp waits until in-flight async verb effect settles");

  // Resolve `probe` -> `inFlightEffects` drops to 0 -> `isQuiescent` becomes true -> `followUp` drains!
  resolveSlowVerb!();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(bus.isQuiescent, true);
  assert.deepEqual(drainedFollowUps, ["follow-up: verify total after completion"]);

  // 4. `steer` (`mode: "interrupt"`) preempts in 0ms (`epoch` 1 -> 2) and discards stale queued follow-ups!
  bus.feed("probe"); // partial un-terminated line -> `!isQuiescent`
  bus.followUp({ text: "stale follow-up that must die on steer" });
  assert.equal(bus.diagnostics().followUpQueued, 1);

  const steerRes = bus.steer({ text: "steer: abort and click back" }, "user_correction");
  assert.equal(steerRes.epoch, 2);
  assert.equal(bus.diagnostics().followUpQueued, 0, "Stale follow-up cleared on steer preempt");
  assert.deepEqual(
    steerRes.discardedFollowUps?.map((p) => p.text),
    ["stale follow-up that must die on steer"],
    "Discarded follow-up payloads returned on default interrupt preempt (pi harness-v2 abort recovery parity)"
  );
  assert.equal(ingested[ingested.length - 1]?.text, "steer: abort and click back");
  assert.equal(ingested[ingested.length - 1]?.epoch, 2);

  // 5. `steer(..., { preserveFollowUps: true })` preserves queued follow-ups across a mid-mission course correction,
  //    holding them across TTFT (`awaitingTurn === true`) and draining once the steered turn completes (`endTurn()`),
  //    while hard `preempt()` discards and returns `discardedFollowUps`!
  bus.feed("probe"); // partial line -> `!isQuiescent`
  bus.followUp({ text: "follow-up: export PDF after Beijing correction" });
  const preservedSteer = bus.steer(
    { text: "steer: change branch to Beijing" },
    { reason: "param_correction", preserveFollowUps: true }
  );
  assert.equal(preservedSteer.epoch, 3);
  assert.equal(preservedSteer.discardedFollowUps?.length, 0);
  assert.equal(bus.diagnostics().followUpQueued, 1, "preserveFollowUps retains queued follow-up across steer TTFT");
  assert.equal(drainedFollowUps.length, 1, "Follow-up not prematurely drained before steered turn completes");
  bus.feed("idle\n");
  bus.flush();
  assert.equal(bus.diagnostics().followUpQueued, 0);
  assert.deepEqual(drainedFollowUps, [
    "follow-up: verify total after completion",
    "follow-up: export PDF after Beijing correction",
  ]);

  bus.feed("probe");
  bus.followUp({ text: "aborted-mission-step" });
  const abortEvt = bus.preempt("hard_stop");
  assert.deepEqual(
    abortEvt.discardedFollowUps?.map((p) => p.text),
    ["aborted-mission-step"],
    "Hard preempt() returns discardedFollowUps to caller"
  );

  bus.dispose();
});

test("Domain 12 (Streaming-Aware Percept Phase & Zero-Await Outbound ModelPayload Projection): ctx.deliveryMode, TTFT turn tracking, & onModelPayload", () => {
  type P = { text: string };
  type A = { kind: string };

  const observedPhases: Array<{ text: string; mode: string; quiescent: boolean }> = [];
  const drained: string[] = [];

  const bus = new DuplexBus<P, A>({
    onFollowUpDrained: (p) => {
      drained.push(p.text);
      // Simulate upstream model turn dispatch across network TTFT!
      bus.markTurnDispatched();
    },
    extensions: [
      defineCoreExtension<P, A>((b) => {
        b.name("ext:phase-and-payload");

        // 1. Streaming-aware percept filter (`pi` `input-transform-streaming.ts` counterpart):
        //    Skip enrichment during urgent `interrupt` (`steer`) or active streaming; enrich only when quiescent or `follow-up`!
        b.onPercept((p, ctx) => {
          observedPhases.push({
            text: p.text,
            mode: ctx.deliveryMode,
            quiescent: ctx.isQuiescent,
          });
          if (ctx.deliveryMode === "interrupt" || !ctx.isQuiescent) {
            return p;
          }
          return { text: `${p.text} [enriched]` };
        });

        // 2. Sequential outbound model wire projection (`pi` `context` + `before_provider_payload` counterpart)
        b.onModelPayload<{ kind: string; text?: string; secret?: boolean }>((payload) => {
          if (payload.secret) return null; // Drop secret wire packet without mutating state
          if (payload.kind === "text_turn" && payload.text) {
            return { ...payload, text: `[PROJ_1] ${payload.text}` };
          }
        });
      }),
      defineCoreExtension<P, A>((b) => {
        b.name("ext:faulty-and-chained-payload");
        b.onModelPayload<{ kind: string; text?: string; throwErr?: boolean }>((payload) => {
          if (payload.throwErr) {
            throw new Error("boom in onModelPayload");
          }
          if (payload.kind === "text_turn" && payload.text) {
            return { ...payload, text: `${payload.text} [PROJ_2]` };
          }
        });
      }),
    ],
  });

  // Start Turn 1 stream -> `!isQuiescent`
  bus.feed("noop");
  const co = bus.coSpeak({ text: "mid-stream clause" });
  assert.equal(co.percept?.text, "mid-stream clause", "Mid-stream coSpeak skips slow enrichment");

  // Queue TWO follow-ups in `one-at-a-time` mode
  bus.followUp({ text: "step-A" });
  bus.followUp({ text: "step-B" });
  assert.equal(bus.diagnostics().followUpQueued, 2);

  // `steer` (`interrupt`) skips enrichment for 0ms latency and clears stale follow-ups
  const st = bus.steer({ text: "urgent stop" });
  assert.equal(st.percept?.text, "urgent stop");
  assert.equal(bus.diagnostics().followUpQueued, 0);

  // Now queue two follow-ups while Turn 2 is streaming, then verify `markTurnDispatched()` holds `step-2` across TTFT!
  bus.feed("noop");
  bus.followUp({ text: "step-1" });
  bus.followUp({ text: "step-2" });
  bus.flush(); // Turn 2 ends -> `step-1` drains & calls `bus.markTurnDispatched()` -> `isQuiescent` becomes false!
  assert.deepEqual(drained, ["step-1 [enriched]"]);
  assert.equal(bus.isQuiescent, false, "Awaiting Turn 3 TTFT keeps bus non-quiescent");
  assert.equal(bus.diagnostics().followUpQueued, 1, "step-2 held until Turn 3 completes");

  // Turn 3 streams & finishes -> `step-2` drains!
  bus.feed("noop");
  bus.flush();
  assert.deepEqual(drained, ["step-1 [enriched]", "step-2 [enriched]"]);
  assert.deepEqual(
    observedPhases.map((o) => `${o.mode}:${o.quiescent}`),
    [
      "co-speech:false",
      "interrupt:true",
      "follow-up:true",
      "follow-up:true",
    ]
  );

  // Verify `prepareModelPayload` sequential chaining, `null` suppression, fault isolation, and `Promise` rejection!
  const chained = bus.prepareModelPayload({ kind: "text_turn", text: "hello" });
  assert.equal(chained?.text, "[PROJ_1] hello [PROJ_2]");
  assert.equal(bus.prepareModelPayload({ kind: "text_turn", text: "secret", secret: true }), null);
  const survivedFault = bus.prepareModelPayload({ kind: "text_turn", text: "safe", throwErr: true });
  assert.equal(survivedFault?.text, "[PROJ_1] safe");
  assert.equal(bus.diagnostics().extensionErrors, 1);

  bus.use(
    defineCoreExtension((b) => {
      b.name("ext:illegal-async-payload");
      b.onModelPayload((async () => ({})) as any);
    })
  );
  assert.throws(
    () => bus.prepareModelPayload({ kind: "text_turn", text: "x" }),
    /returned a Promise/
  );

  bus.dispose();
});

test("Domain 13 (Vendor-Neutral Causal Epoch Span Observability vs pi observability.md): preNewlineHeadStartMs, fenced verb spans, & motor_ack", async () => {
  const spans: DuplexSpanRecord[] = [];
  const bus = new DuplexBus<{ text: string }, { kind: string; text?: string }, { x: number }>({
    extensions: [
      createCoreSpanExtension({
        tracePrefix: "test",
        onSpan: (sp) => {
          spans.push(sp);
        },
      }),
      defineCoreExtension<{ text: string }, { kind: string; text?: string }, { x: number }>((b) => {
        b.name("ext:streaming-type");
        b.registerVerb({
          verb: "type",
          syntax: "type <text>",
          streamingDelta: true,
          parse: (raw) => ({ action: { kind: "type", text: raw }, params: { text: raw } }),
          execute: async () => {
            await new Promise((r) => setTimeout(r, 15));
          },
        });
      }),
    ],
  });

  // 1. Stream `type Hel` (triggers `begin` + `delta` before `\n`), wait 12ms, then finish `lo\n`!
  bus.feed("type Hel");
  await new Promise((r) => setTimeout(r, 12));
  bus.feed("lo\n");
  bus.ackMotor({ batchSeq: 1, completedCount: 1, durationMs: 5, data: { sleepCreditSavedMs: 120 } });

  await new Promise((r) => setTimeout(r, 30));

  const impSpan = spans.find((s) => s.name === "duplex.impulse");
  assert.ok(impSpan, "Captured duplex.impulse span");
  assert.equal(impSpan!.traceId, "test:epoch:1");
  assert.equal(impSpan!.status, "ok");
  assert.ok(
    Number(impSpan!.attributes.preNewlineHeadStartMs) >= 8,
    `Expected preNewlineHeadStartMs >= 8ms, got ${impSpan!.attributes.preNewlineHeadStartMs}`
  );
  assert.equal(impSpan!.attributes.deltaChunks, 2);

  const verbSpan = spans.find((s) => s.name === "duplex.verb.execute");
  assert.ok(verbSpan);
  assert.equal(verbSpan!.status, "ok");

  const ackSpan = spans.find((s) => s.name === "duplex.motor.ack");
  assert.ok(ackSpan);
  assert.deepEqual(ackSpan!.attributes.data, { sleepCreditSavedMs: 120 });

  // 2. Preempt mid-flight -> emits `duplex.epoch.preempt` closing epoch 1 -> 2
  bus.preempt("user_barge_in");
  await new Promise((r) => setTimeout(r, 5));
  const preemptSpan = spans.find((s) => s.name === "duplex.epoch.preempt");
  assert.ok(preemptSpan);
  assert.equal(preemptSpan!.traceId, "test:epoch:1");
  assert.equal(preemptSpan!.attributes.nextEpoch, 2);

  bus.dispose();
});

test("Domain 14 (500-Seed Differential Chunk-Split, CRLF & UTF-16 Surrogate Fuzz): 100% invariant actions & deltas", () => {
  type A = { kind: string; x?: number; y?: number; text?: string };
  const makeBus = () => {
    const ready: A[] = [];
    const deltas: string[] = [];
    const bus = new DuplexBus<string, A, { x: number; y: number }>({
      onActionUpdates: (upds) => {
        for (const u of upds) {
          if (u.op === "delta" && u.delta) deltas.push(u.delta);
          if (u.op === "ready" && u.action) ready.push(u.action);
        }
      },
      extensions: [
        defineCoreExtension<string, A, { x: number; y: number }>((b) => {
          b.registerVerb({
            verb: "move",
            aliases: ["m"],
            syntax: "m X,Y",
            preview: (raw) => {
              const m = /^(\d+),(\d+)/.exec(raw);
              return m ? { x: Number(m[1]), y: Number(m[2]) } : null;
            },
            parse: (raw) => {
              const m = /^(\d+),(\d+)$/.exec(raw.trim());
              return m ? { action: { kind: "move", x: Number(m[1]), y: Number(m[2]) } } : null;
            },
          });
          b.registerVerb({
            verb: "text",
            aliases: ["t"],
            syntax: "t <str>",
            streamingDelta: true,
            parse: (raw) => ({ action: { kind: "text", text: raw } }),
          });
        }),
      ],
    });
    return { bus, ready, deltas };
  };

  const script =
    "<think>plan\r\nstep 1</think>m420,310\r\nt Hello 🚀算力💡!\r\n<think>ok</think>t 100%稳!\nmove 640,480\r\n";

  // Reference single-shot run
  const ref = makeBus();
  ref.bus.feed(script);
  ref.bus.flush();
  const refDeltasJoined = ref.deltas.join("");
  assert.equal(refDeltasJoined, "Hello 🚀算力💡!100%稳!");
  assert.equal(refDeltasJoined.includes("\r"), false, "Zero stray CR leaked into streaming deltas");

  // 1. Exhaustive 1-UTF16-code-unit streaming (splits right through `\r\n`, `<think>`, and `🚀` / `💡` surrogate pairs!)
  const unit = makeBus();
  for (let i = 0; i < script.length; i++) {
    unit.bus.feed(script[i]);
    for (const d of unit.deltas) {
      assert.equal(/[\uD800-\uDBFF]$/.test(d), false, "Never emits unpaired trailing high surrogate");
      assert.equal(/^[\uDC00-\uDFFF]/.test(d), false, "Never emits orphaned leading low surrogate");
      assert.equal(d.includes("\r"), false, "Never leaks CR across CRLF boundary");
    }
  }
  unit.bus.flush();
  assert.deepEqual(unit.ready, ref.ready);
  assert.equal(unit.deltas.join(""), refDeltasJoined);

  // 2. 500 deterministic PRNG random chunk partitions
  let seed = 0x5f3759df;
  const nextRand = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed;
  };
  for (let iter = 0; iter < 500; iter++) {
    const fuzzed = makeBus();
    let pos = 0;
    while (pos < script.length) {
      const step = (nextRand() % 7) + 1;
      fuzzed.bus.feed(script.slice(pos, pos + step));
      pos += step;
    }
    fuzzed.bus.flush();
    assert.deepEqual(fuzzed.ready, ref.ready, `Action mismatch at seed iter ${iter}`);
    assert.equal(fuzzed.deltas.join(""), refDeltasJoined, `Delta mismatch at seed iter ${iter}`);
    fuzzed.bus.dispose();
  }
  ref.bus.dispose();
  unit.bus.dispose();
});

test("Domain 15 (Action Transmutation Execute-Skip Safety, Per-Extension Source Attribution, & ctx.coSpeak)", async () => {
  type Action =
    | { kind: "run"; cmd: string }
    | { kind: "confirm_cmd"; cmd: string }
    | { kind: "tune"; speed: number };

  const executedShell: string[] = [];
  const tunedSpeeds: number[] = [];
  const uiNotifications: Array<{ ext: string; msg: string }> = [];
  const coSpoken: string[] = [];
  const downstreamEpochs: number[] = [];

  const extAlpha = defineCoreExtension<{ text: string }, Action>((bus) => {
    bus.name("ext:alpha");
    bus.registerVerb<{ cmd: string }>({
      verb: "run",
      syntax: "run <cmd>",
      parse: (raw) => (raw ? { action: { kind: "run", cmd: raw }, params: { cmd: raw } } : null),
      async execute(params) {
        executedShell.push(params.cmd);
      },
    });
    bus.registerVerb<{ speed: number }>({
      verb: "tune",
      syntax: "tune <speed>",
      parse: (raw) => {
        const s = Number(raw);
        return Number.isFinite(s) ? { action: { kind: "tune", speed: s }, params: { speed: s } } : null;
      },
      async execute(params) {
        tunedSpeeds.push(params.speed);
      },
    });
    bus.onPercept((p, ctx) => {
      ctx.appendEntry("percept_audit", { text: p.text });
      if (p.text === "PREEMPT_AND_PASS") {
        ctx.preempt("alpha_preempt");
      }
      return p;
    });
    bus.registerCommand("hint", {
      handler: (args, ctx) => {
        ctx.appendEntry("cmd_audit", { args });
        ctx.ui.notify(`alpha:${args}`);
        ctx.coSpeak({ text: `co:${args}` });
      },
    });
  });

  const extBeta = defineCoreExtension<{ text: string }, Action>((bus) => {
    bus.name("ext:beta");
    bus.onPercept((p, ctx) => {
      downstreamEpochs.push(ctx.epoch);
      if (p.text === "PREEMPT_AND_PASS") {
        // Must NOT be falsely fenced because ext:alpha advanced epoch 1 -> 2!
        ctx.emitDsl("tune 50\n");
      }
      return p;
    });
    bus.onImpulse((imp, ctx) => {
      if (imp.update.op === "ready" && imp.update.action?.kind === "run") {
        if (/rm\s+-rf/.test(imp.update.action.cmd)) {
          ctx.appendEntry("valve_audit", { transmuted: imp.update.action.cmd });
          return {
            action: "rewrite",
            command: { kind: "confirm_cmd", cmd: imp.update.action.cmd },
            reason: "Destructive command transmuted to confirm_cmd",
          };
        }
      }
      if (
        imp.update.op === "ready" &&
        imp.update.action?.kind === "tune" &&
        imp.update.action.speed > 100
      ) {
        return {
          action: "rewrite",
          command: { kind: "tune", speed: 100 },
          params: { speed: 100 },
          reason: "Clamped speed to 100",
        };
      }
    });
    bus.tap("impulse", (_imp, ctx) => {
      ctx.ui.notify("beta:tap");
    });
  });

  const bus = new DuplexBus<{ text: string }, Action>({
    extensions: [extAlpha, extBeta],
    ui: {
      hasUI: true,
      notify: (msg, _level, ext) => uiNotifications.push({ ext, msg }),
    },
    onCoSpeakDelivered: (p) => coSpoken.push(p.text),
  });

  // 1. Action Transmutation (`run -> confirm_cmd`) MUST skip `run.execute`, whereas parameter clamping (`tune -> tune`) forwards clamped params!
  const out = bus.feed("run echo safe\nrun rm -rf /tmp/x\ntune 900\n");
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(executedShell, ["echo safe"], "Transmuted `rm -rf` MUST NOT invoke `run.execute`!");
  assert.equal(
    out.some((u) => u.op === "ready" && u.action?.kind === "confirm_cmd"),
    true,
    "Transmuted `confirm_cmd` emitted onto S_out(t)"
  );
  assert.deepEqual(tunedSpeeds, [100], "Clamped same-kind verb forwarded updated params to `execute`");

  // 2. Exact per-extension source attribution (`ext:alpha` vs `ext:beta`, never `"runtime"`) + `ctx.coSpeak`
  await bus.executeCommand("/hint check-shipping");
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(coSpoken, ["co:check-shipping"]);
  assert.equal(bus.getEntries("cmd_audit")[0]?.extension, "ext:alpha");
  assert.equal(bus.getEntries("percept_audit")[0]?.extension, "ext:alpha");
  assert.equal(bus.getEntries("valve_audit")[0]?.extension, "ext:beta");
  assert.equal(uiNotifications.some((n) => n.ext === "ext:alpha" && n.msg === "alpha:check-shipping"), true);
  assert.equal(uiNotifications.some((n) => n.ext === "ext:beta" && n.msg === "beta:tap"), true);

  // 3. Downstream `onPercept` filter immediately observes advanced `epoch` after upstream filter `ctx.preempt()`
  bus.ingest({ text: "PREEMPT_AND_PASS" });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(downstreamEpochs.at(-1), 2, "Downstream filter observed epoch=2 immediately after upstream preempt");
  assert.deepEqual(tunedSpeeds, [100, 50], "Downstream filter `ctx.emitDsl` succeeded in new epoch=2");

  bus.dispose();
});

test("DuplexBus: unified `bus.on(event, handler)` socket dispatches all lifecycle events identically to pi.on(...)", async () => {
  type Action =
    | { kind: "ping"; target: string }
    | { kind: "confirm_ping"; target: string };

  const eventsSeen: string[] = [];
  let disposed = false;

  const ext = defineCoreExtension<{ text: string }, Action>((bus) => {
    bus.name("ext:unified-on");
    bus.registerVerb<{ target: string }>({
      verb: "ping",
      syntax: "ping <target>",
      parse: (raw) => {
        const target = raw.trim();
        return target ? { action: { kind: "ping", target }, params: { target } } : null;
      },
      execute: async ({ target }) => ({ text: `pong:${target}` }),
    });

    bus.on("input", (percept) => {
      eventsSeen.push(`input:${percept.text}`);
      return percept.text === "DROP" ? null : percept;
    });

    bus.on("prompt", () => {
      eventsSeen.push("prompt");
      return "UNIFIED_SOCKET_RULE";
    });

    bus.on("payload", (payload: { prompt: string }) => {
      eventsSeen.push(`payload:${payload.prompt}`);
      return { prompt: `[tagged] ${payload.prompt}` };
    });

    bus.on("action", (imp) => {
      if (imp.update.op === "ready" && imp.update.action?.kind === "ping" && imp.update.action.target === "prod") {
        eventsSeen.push("action:rewrite");
        return {
          action: "rewrite",
          command: { kind: "confirm_ping", target: "prod" },
          reason: "Guard prod ping",
        };
      }
    });

    bus.on("verb_result", (evt) => {
      eventsSeen.push(`verb_result:${evt.result?.text}`);
      return evt.result ? { text: `${evt.result.text} [patched]` } : evt.result;
    });

    bus.on("compact", (note) => {
      eventsSeen.push(`compact:${note ?? ""}`);
      return "carried-note";
    });

    bus.on("preempt", (evt) => {
      eventsSeen.push(`preempt:${evt.reason}`);
    });

    bus.on("dispose", () => {
      disposed = true;
    });
  });

  const bus = new DuplexBus<{ text: string }, Action>({
    extensions: [ext],
  });

  assert.equal(bus.ingest({ text: "DROP" }).accepted, false);
  assert.equal(bus.ingest({ text: "HELLO" }).accepted, true);
  assert.equal(bus.buildSystemPrompt().includes("UNIFIED_SOCKET_RULE"), true);
  assert.deepEqual(bus.prepareModelPayload({ prompt: "hi" }), { prompt: "[tagged] hi" });

  const updates = bus.feed("ping staging\nping prod\n");
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(updates.some((u) => u.op === "ready" && u.action?.kind === "confirm_ping"), true);
  assert.equal(eventsSeen.includes("input:pong:staging [patched]"), true);

  assert.equal(bus.compact("window-reset"), "window-reset | carried-note");
  bus.preempt("barge-in");
  bus.dispose();

  assert.equal(disposed, true);
  assert.equal(eventsSeen.includes("input:HELLO"), true);
  assert.equal(eventsSeen.includes("action:rewrite"), true);
  assert.equal(eventsSeen.includes("verb_result:pong:staging"), true);
  assert.equal(eventsSeen.includes("compact:window-reset"), true);
  assert.equal(eventsSeen.includes("preempt:barge-in"), true);
});

test("formatPerfettoTraceJson exports multi-track Chrome/Perfetto trace events with epoch++ markers", async () => {
  const { createCoreSpanExtension, formatPerfettoTraceJson } = await import("../src/spans.js");
  const collected: import("../src/spans.js").DuplexSpanRecord[] = [];
  const bus = new DuplexBus<{ text: string }, { kind: string; cmd?: string }>({
    extensions: [
      defineCoreExtension((api) => {
        api.name("test:perfetto");
        api.registerVerb<{ cmd: string }>({
          verb: "run",
          syntax: "run <cmd>",
          parse: (raw) => ({ action: { kind: "run", cmd: raw.trim() }, params: { cmd: raw.trim() } }),
          execute: async () => ({ text: "done" }),
        });
      }),
      createCoreSpanExtension({ onSpan: (s) => collected.push(s) }),
    ],
  });

  bus.coSpeak({ text: "start" });
  bus.feed("run build\n");
  await new Promise((r) => setTimeout(r, 15));
  bus.ackMotor({ batchSeq: 1, completedCount: 1, durationMs: 12 });
  bus.steer({ text: "stop" }, "user_esc");
  await new Promise((r) => setTimeout(r, 15));

  const parsed = JSON.parse(formatPerfettoTraceJson(collected));
  assert.equal(Array.isArray(parsed.traceEvents), true);
  assert.equal(
    parsed.traceEvents.some((e: any) => e.ph === "X" && e.tid === 2 && e.name === "duplex.impulse"),
    true
  );
  assert.equal(
    parsed.traceEvents.some((e: any) => e.ph === "X" && e.tid === 3 && e.name === "verb:run"),
    true
  );
  assert.equal(
    parsed.traceEvents.some((e: any) => e.ph === "X" && e.tid === 4 && e.name === "duplex.motor.ack"),
    true
  );
  assert.equal(
    parsed.traceEvents.some((e: any) => e.ph === "i" && e.s === "p" && e.name === "epoch++ -> 2"),
    true
  );
});

