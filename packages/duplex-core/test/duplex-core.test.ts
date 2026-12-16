import test from "node:test";
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { DuplexBus, defineCoreExtension } from "../src/index.js";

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


