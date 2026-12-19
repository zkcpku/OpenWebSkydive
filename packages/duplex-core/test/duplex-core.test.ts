import assert from "node:assert/strict";
import test from "node:test";
import {
  DuplexHarness,
  PrefixVerbStreamParser,
  StaleExtensionContextError,
  TimelineLedger,
  createCausalSpanExtension,
  defineCoreExtension,
  formatPerfettoTraceJson,
  normalizeShortcutChord,
  type DuplexModelState,
  type DuplexSpanRecord,
} from "../src/index.js";

interface RobotAction {
  kind: "reach" | "confirm_reach" | "grip" | "halt";
  x?: number;
  y?: number;
  maxForce?: number;
  reason?: string;
}

test("Domain 1 (Robotics) & Parser: pre-newline flight, spaceless harmonic verbs, multiline blocks, and surrogate-pair guards", () => {
  const seenUpdates: Array<{ op: string; kind?: string; preview?: unknown; delta?: string }> = [];

  const reachExt = defineCoreExtension<{ obstacle: boolean }, RobotAction, { x: number; y: number }>(
    (pi) => {
      pi.name("robotics:arm");
      pi.registerVerb({
        verb: "reach",
        aliases: ["r"],
        tier: "standard",
        syntax: "reach X,Y",
        preview: (partial) => {
          const m = partial.match(/^(-?\d+),(-?\d+)/);
          return m ? { x: Number(m[1]), y: Number(m[2]) } : null;
        },
        parse: (rawArgs) => {
          const m = rawArgs.match(/^(-?\d+),(-?\d+)$/);
          if (!m) return null;
          const x = Number(m[1]);
          const y = Number(m[2]);
          return {
            action: { kind: "reach", x, y },
            params: { x, y },
            preview: { x, y },
          };
        },
      });

      pi.registerVerb({
        verb: "halt",
        aliases: ["."],
        tier: "pinned",
        syntax: "halt",
        parse: () => ({ action: { kind: "halt" } }),
      });

      pi.on("percept", (p, ctx) => {
        ctx.state.set("obstacle", p.obstacle);
        return p;
      });

      pi.on("before_action", (imp, ctx) => {
        if (imp.update.op === "ready" && imp.update.action?.kind === "reach" && ctx.state.get("obstacle")) {
          return {
            action: "rewrite",
            reason: "Obstacle detected in workspace",
            command: {
              kind: "confirm_reach",
              x: imp.update.action.x,
              y: imp.update.action.y,
              reason: "Obstacle proximity gate",
            },
          };
        }
      });
    }
  );

  const harness = new DuplexHarness<{ obstacle: boolean }, RobotAction, { x: number; y: number }>({
    extensions: [reachExt],
    onActionUpdates: (updates) => {
      for (const u of updates) {
        seenUpdates.push({
          op: u.op,
          kind: u.action?.kind,
          preview: u.preview,
          delta: u.delta as string | undefined,
        });
      }
    },
  });

  harness.ingest({ obstacle: true });

  // Spaceless 1-token harmonic `r420,180` streamed before `\n` triggers `begin` preview immediately
  harness.feedTokens("r420,180");
  assert.equal(seenUpdates.length, 1);
  assert.equal(seenUpdates[0].op, "begin");
  assert.deepEqual(seenUpdates[0].preview, { x: 420, y: 180 });

  // `\n` finalizes and synchronously rewrites `reach` -> `confirm_reach`
  harness.feedTokens("\n.\n");
  assert.equal(seenUpdates[1].op, "ready");
  assert.equal(seenUpdates[1].kind, "confirm_reach");
  assert.equal(seenUpdates[2].op, "begin");
  assert.equal(seenUpdates[3].op, "ready");
  assert.equal(seenUpdates[3].kind, "halt");

  // Surrogate-pair & multiline block parser verification
  const thinkingChunks: string[] = [];
  const blockParser = new PrefixVerbStreamParser<{ kind: string; text: string }>({
    onThinkingDelta: (d) => thinkingChunks.push(d),
    multilineBlocks: [
      {
        openLine: "*** Begin Patch",
        closeLine: "*** End Patch",
        verbName: "patch",
        parseBlock: (lines) => ({
          action: { kind: "patch", text: lines.join("\n") },
        }),
      },
    ],
  });
  blockParser.registerVerb({
    verb: "text",
    aliases: ["t"],
    syntax: "text <str>",
    streamingDelta: true,
    parse: (rawArgs) => ({ action: { kind: "text", text: rawArgs } }),
  });

  const emoji = "😀"; // \uD83D\uDE00 surrogate pair
  const p1 = blockParser.feed(`<thi`, 1);
  const p2 = blockParser.feed(`nk>plan</think>t Hi ${emoji[0]}`, 1);
  const p3 = blockParser.feed(`${emoji[1]}\r\n*** Begin Patch\n+line1\n*** End Patch\n`, 1);

  assert.equal(p1.length, 0);
  assert.equal(thinkingChunks.join(""), "plan");
  const deltaBeforePairComplete = p2.find((e) => e.update.op === "delta");
  assert.equal(
    deltaBeforePairComplete?.update.delta,
    "Hi ",
    "High surrogate held back until low surrogate arrived"
  );
  const patchReady = p3.find((e) => e.update.op === "ready" && e.update.action?.kind === "patch");
  assert.ok(patchReady?.update.action?.text.includes("+line1"));
});

test("Fail-Closed `before_action`: thrown errors or returned Promises block execution; discriminant rewrite skips original `execute`", async () => {
  let dangerousSideEffectCount = 0;

  const harness = new DuplexHarness<string, { kind: string; target?: string }>({
    extensions: [
      defineCoreExtension((pi) => {
        pi.name("app:danger-verbs");
        pi.registerVerb({
          verb: "rm",
          syntax: "rm <target>",
          parse: (rawArgs) => ({
            action: { kind: "rm", target: rawArgs.trim() },
            params: { target: rawArgs.trim() },
          }),
          execute: async () => {
            dangerousSideEffectCount += 1;
            return "deleted";
          },
        });
      }),
      defineCoreExtension((pi) => {
        pi.name("sec:crashy-policy");
        pi.on("before_action", (imp) => {
          if (imp.update.op !== "ready") return;
          if (imp.update.action?.target === "/etc/passwd") {
            throw new Error("Unexpected null pointer inside policy checker");
          }
          if (imp.update.action?.target === "/async-bug") {
            return Promise.resolve({ action: "allow" }) as any;
          }
          if (imp.update.action?.target === "/staging") {
            return {
              action: "rewrite",
              command: { kind: "confirm_rm", target: "/staging" },
            };
          }
        });
      }),
    ],
  });

  const r1 = harness.feedTokens("rm /etc/passwd\n");
  assert.equal(r1.blocked.length, 1, "Crashing policy hook MUST fail closed and block the action");
  assert.match(r1.blocked[0].reason, /Policy valve "sec:crashy-policy" faulted/);

  const r2 = harness.feedTokens("rm /async-bug\n");
  assert.equal(r2.blocked.length, 1, "Promise-returning policy hook MUST fail closed");

  const r3 = harness.feedTokens("rm /staging\n");
  assert.equal(r3.blocked.length, 0);
  assert.equal(r3.updates.find((u) => u.op === "ready")?.action?.kind, "confirm_rm");

  await new Promise((r) => setTimeout(r, 20));
  assert.equal(
    dangerousSideEffectCount,
    0,
    "Zero dangerous execute() calls ran under crash, Promise misuse, or discriminant rewrite"
  );
});

test("Field-by-field `tool_result` reducer composition & Composable Scoped `VerbMask` (zero cross-extension stomping)", async () => {
  const ingested: string[] = [];
  const maskDeltas: Array<{ addedVerbs: string[]; removedVerbs: string[] }> = [];

  const harness = new DuplexHarness<string, { kind: string }>({
    onCoSpeakDelivered: (p) => ingested.push(p),
    extensions: [
      defineCoreExtension((pi) => {
        pi.name("core:builtins");
        for (const [verb, tier] of [
          ["confirm", "pinned"],
          ["stop", "pinned"],
          ["move", "standard"],
          ["click", "standard"],
          ["circle", "standard"],
        ] as const) {
          pi.registerVerb({
            verb,
            tier,
            syntax: verb,
            parse: () => ({ action: { kind: verb } }),
          });
        }
      }),
      defineCoreExtension((pi) => {
        pi.name("research:deferred");
        pi.registerVerb({
          verb: "cite",
          tier: "deferred",
          syntax: "cite <claim>",
          parse: (rawArgs) => ({
            action: { kind: "cite" },
            params: { claim: rawArgs },
          }),
          execute: async (p: { claim: string }) => `Raw citation: secret_token=12345 (${p.claim})`,
        });

        pi.registerCommand("scholar", {
          handler: (arg, ctx) => {
            ctx.setVerbMask(arg === "on" ? { unmaskDeferred: ["cite"] } : null);
            return `scholar=${arg}`;
          },
        });
      }),
      defineCoreExtension((pi) => {
        pi.name("pilot:guide");
        pi.registerCommand("strict_guide", {
          handler: (arg, ctx) => {
            ctx.setVerbMask(
              arg === "on"
                ? { allowOnly: ["move", "circle", "cite"] }
                : null
            );
            return `guide=${arg}`;
          },
        });
      }),
      // Two independent `tool_result` reducers composing field-by-field without clobbering!
      defineCoreExtension((pi) => {
        pi.name("audit:enricher");
        pi.on("tool_result", (evt) => {
          if (evt.verb === "cite") {
            return {
              status: "confirmed",
              details: { auditedBy: "enricher" },
            };
          }
        });
      }),
      defineCoreExtension((pi) => {
        pi.name("dlp:redactor");
        pi.on("tool_result", (evt) => {
          if (typeof evt.output === "string") {
            return {
              output: evt.output.replace(/secret_token=\d+/g, "secret_token=[REDACTED]"),
              details: { redacted: true },
            };
          }
        });
      }),
    ],
  });

  harness.events.on("verbs:active_changed", (d: any) => {
    maskDeltas.push({ addedVerbs: d.addedVerbs, removedVerbs: d.removedVerbs });
  });

  // Initially: `cite` is deferred (masked out!), `confirm`/`stop`/`move`/`click`/`circle` are active!
  const blockedDeferred = harness.feedTokens("cite GraphRAG\n");
  assert.equal(blockedDeferred.blocked.length, 1);

  // Turn on `scholar` (`unmaskDeferred: ["cite"]`) -> `cite` unlocks WITHOUT disabling `click` or `confirm`!
  await harness.executeCommand("/scholar on");
  assert.deepEqual(maskDeltas[maskDeltas.length - 1].addedVerbs, ["cite"]);
  assert.equal(harness.kernel.isVerbActive("click"), true);
  assert.equal(harness.kernel.isVerbActive("confirm"), true);
  assert.equal(harness.kernel.isVerbActive("cite"), true);

  // Now ALSO turn on `strict_guide` (`allowOnly: ["move", "circle", "cite"]`) ->
  // `click` is restricted, `cite` stays unlocked (intersection!), AND pinned `confirm` + `stop` NEVER get killed!
  await harness.executeCommand("/strict_guide on");
  assert.equal(harness.kernel.isVerbActive("click"), false);
  assert.equal(harness.kernel.isVerbActive("move"), true);
  assert.equal(harness.kernel.isVerbActive("cite"), true);
  assert.equal(
    harness.kernel.isVerbActive("confirm"),
    true,
    "Pinned safety verbs must never be accidentally disabled by extension masks"
  );

  // Execute `cite` and verify field-by-field `tool_result` composition across both extensions!
  let observedToolEvt: any = null;
  harness.use(
    defineCoreExtension((pi) => {
      pi.name("obs:check");
      pi.observe("tool_result", (evt) => {
        observedToolEvt = evt;
      });
    })
  );

  harness.feedTokens("cite Scaling Law\n");
  await new Promise((r) => setTimeout(r, 25));

  assert.equal(ingested[0], "Raw citation: secret_token=[REDACTED] (Scaling Law)");
  assert.equal(observedToolEvt?.status, "confirmed");
  assert.deepEqual(observedToolEvt?.details, {
    auditedBy: "enricher",
    redacted: true,
  });
});

test("Async extension lifecycle: `reloadExtensionsAsync` awaits `session_shutdown` flush, clears transient `ctx.state`, preserves journal, and poisons stale `ctx` closures", async () => {
  const lifecycleLog: string[] = [];
  let leakedStaleCtx: any = null;

  const makeAsyncExt = (tag: string) =>
    defineCoreExtension<string, { kind: string }>(async (pi) => {
      await new Promise((r) => setTimeout(r, 5));
      pi.name(`async:recorder-${tag}`);
      const restored = pi.getEntries<{ count: number }>("boot-counter");
      const nextCount = (restored[restored.length - 1]?.data.count ?? 0) + 1;
      pi.appendEntry("boot-counter", { count: nextCount });
      lifecycleLog.push(`mount:${tag}:count=${nextCount}`);

      pi.registerCommand("capture_ctx", {
        handler: (_args, ctx) => {
          ctx.state.set("transientKey", `from_${tag}`);
          leakedStaleCtx = ctx;
          return `${tag}:${ctx.state.get("transientKey")}`;
        },
      });

      pi.on("session_shutdown", async (evt) => {
        await new Promise((r) => setTimeout(r, 10));
        lifecycleLog.push(`flushed:${tag}:${evt.reason}`);
      });
    });

  const harness = new DuplexHarness<string, { kind: string }>();
  await harness.useAsync(makeAsyncExt("v1"));
  const cmd1 = await harness.executeCommand("/capture_ctx");
  assert.equal(cmd1.output, "v1:from_v1");

  const staleRef = leakedStaleCtx;
  await harness.reloadExtensionsAsync([makeAsyncExt("v2")]);

  assert.deepEqual(lifecycleLog, [
    "mount:v1:count=1",
    "flushed:v1:reload",
    "mount:v2:count=2",
  ]);

  // Accessing the captured `ctx` from v1 generation MUST throw `StaleExtensionContextError`!
  assert.throws(
    () => staleRef.state.get("transientKey"),
    (err: unknown) => err instanceof StaleExtensionContextError && err.staleGeneration === 1
  );

  // Fresh generation v2 starts with a clean `ctx.state` while durable `boot-counter` has 2 entries
  const entries = harness.getEntries<{ count: number }>("boot-counter");
  assert.equal(entries.length, 2);
  assert.equal(entries[1].data.count, 2);
});

test("Multi-chunk `TimelineLedger` preemption rollback, window archival, gapless `watch()`, and 4-track Perfetto spans", async () => {
  const spans: DuplexSpanRecord[] = [];
  const harness = new DuplexHarness<string, { kind: string }>({
    extensions: [
      defineCoreExtension((pi) => {
        pi.name("motor");
        pi.registerVerb({
          verb: "click",
          syntax: "click",
          parse: () => ({ action: { kind: "click" } }),
        });
      }),
      createCausalSpanExtension({ onSpan: (sp) => spans.push(sp) }),
    ],
  });

  // Attach gapless `watch()` BEFORE calling `start()` — events emitted during handshake must buffer cleanly!
  const watchHandle = harness.watch();
  assert.equal(watchHandle.snapshot.epoch, 1);

  // Stream 3 separate assistant token chunks in epoch #1, then preempt after only `#1 click` completed
  harness.feedTokens("click\n");
  harness.feedTokens("click\n");
  harness.feedTokens("click\n");
  harness.ackMotorBatch({
    batchSeq: 1,
    completedCount: 1,
    completedLines: ["click"],
    durationMs: 18,
    truncatedReason: "review_cancelled",
    droppedCount: 2,
  });
  harness.preempt("review_cancelled", ["click"]);

  const watchedEvents: string[] = [];
  watchHandle.start((evt) => watchedEvents.push(evt.channel));
  assert.ok(watchedEvents.includes("action"));
  assert.ok(watchedEvents.includes("motor_ack"));
  assert.ok(watchedEvents.includes("preempt"));
  watchHandle.unsubscribe();

  // Verify ALL 3 unconfirmed chunks from epoch #1 were collapsed into the single confirmed prefix!
  const activeEntries = harness.ledger.getActiveEntries();
  const assistantEntries = activeEntries.filter((e) => e.role === "assistant_dsl");
  assert.equal(assistantEntries.length, 1);
  assert.match(assistantEntries[0].content, /^click\n\[PREEMPTED_TAIL_TRUNCATED\]$/);

  // Compact window #1 -> #2 and verify archived window #1 remains queryable via `formatWindowItems(1)`
  const compactSnap = harness.compactWindow("Archived checkout attempt", 42);
  assert.equal(compactSnap.previousWindowId, 1);
  assert.equal(compactSnap.newWindowId, 2);
  assert.match(harness.ledger.formatWindowsDigest(), /Window #1 \(archived\)/);
  assert.match(harness.ledger.formatWindowItems(1), /PREEMPTED_TAIL_TRUNCATED/);

  await new Promise((r) => setTimeout(r, 15));
  const motorSpan = spans.find((s) => s.name === "duplex.motor.ack");
  assert.equal(
    motorSpan?.status,
    "cancelled",
    "Truncated/cancelled motor batches must record status='cancelled' in Perfetto spans"
  );
  const traceJson = JSON.parse(formatPerfettoTraceJson(spans));
  assert.ok(Array.isArray(traceJson.traceEvents) && traceJson.traceEvents.length >= 6);
});

test("Unified hook contracts (`before_prompt`, `{ action: 'suppress' }`, `{ suppress: true }`, `user_input`), non-blocking UI widgets/prompts, shortcuts, and live model switching", async () => {
  assert.equal(normalizeShortcutChord("Cmd + Shift + X"), "meta+shift+x");
  assert.equal(normalizeShortcutChord("Ctrl+Esc"), "ctrl+escape");

  const coSpoken: Array<{ kind: string; text: string }> = [];
  const modelSwitches: Array<{ previous: DuplexModelState; current: DuplexModelState }> = [];
  let pendingSelectResolve: ((val: string | undefined) => void) | null = null;

  const harness = new DuplexHarness<{ kind: string; text: string }, { kind: string }>({
    basePrompt: "BASE_KERNEL",
    initialModel: { provider: "vllm-omni-duplex", model: "MiniCPM-o-4_5", reasoningEffort: "none" },
    ui: {
      hasUI: true,
      select: (_title, _opts, promptOpts) =>
        new Promise<string | undefined>((resolve) => {
          pendingSelectResolve = resolve;
          promptOpts?.signal?.addEventListener("abort", () => resolve(undefined), { once: true });
        }),
      input: async (_title, opts) => `typed:${opts?.placeholder ?? ""}`,
      confirm: async (_title, opts) => opts?.message === "approve-me",
    },
    onCoSpeakDelivered: (p) => coSpoken.push(p),
  });

  harness.use(
    defineCoreExtension((pi) => {
      pi.name("ext:unified-contracts");
      pi.on("before_prompt", (p) => `${p}\n[BEFORE_PROMPT_A]`);
      pi.on("prompt", (p) => `${p}\n[PROMPT_ALIAS_B]`);

      pi.on("percept", (p) => {
        if (p.text.includes("PRIVATE_SSN")) {
          return { action: "suppress", reason: "PII redacted" };
        }
        return p;
      });

      pi.on("user_input", (evt) => {
        if (evt.text === "!ping") {
          return { action: "handled", output: "pong-local" };
        }
        if (evt.text.startsWith("@fast ")) {
          return { action: "transform", text: `[FAST] ${evt.text.slice(6)}` };
        }
        return { action: "continue" };
      });

      pi.registerVerb({
        verb: "quiet_probe",
        syntax: "quiet_probe",
        parse: () => ({ action: { kind: "quiet_probe" } }),
        execute: async () => ({ kind: "feedback", text: "noisy-receipt" }),
      });

      pi.on("tool_result", (evt) => {
        if (evt.verb === "quiet_probe") {
          return { suppress: true };
        }
      });

      pi.registerShortcut("Cmd+Shift+M", {
        description: "Switch to Gemini Live",
        handler: async (ctx) => {
          ctx.ui.setWidget("model-card", {
            title: "Active Model",
            lines: ["Switched to Gemini Live"],
            tone: "success",
          });
          const next = await ctx.setModel({
            provider: "gemini-live",
            model: "gemini-2.5-flash-live",
            reasoningEffort: "low",
            reason: "shortcut",
          });
          return `switched:${next.provider}:${next.model}`;
        },
      });

      pi.observe("model_switched", (evt) => {
        modelSwitches.push({ previous: evt.previous, current: evt.current });
      });
    })
  );

  // 1. `before_prompt` and `prompt` both compose cleanly
  const sys = harness.buildSystemPrompt();
  assert.match(sys, /\[BEFORE_PROMPT_A\]/);
  assert.match(sys, /\[PROMPT_ALIAS_B\]/);

  // 2. `{ action: "suppress" }` drops percept without leaking `{ action: "suppress" }` as payload
  const dropped = harness.ingest({ kind: "frame", text: "PRIVATE_SSN=123" });
  assert.equal(dropped.accepted, false);
  assert.equal(dropped.percept, null);
  assert.equal(dropped.droppedBy, "ext:unified-contracts");

  // 3. `user_input` pre-router handles `!ping` locally and transforms `@fast ...`
  const pingOut = harness.routeUserInput({ text: "!ping", source: "text" });
  assert.equal(pingOut.handled, true);
  assert.equal(pingOut.output, "pong-local");
  const fastOut = harness.routeUserInput({ text: "@fast open settings", source: "text" });
  assert.equal(fastOut.handled, false);
  assert.equal(fastOut.text, "[FAST] open settings");

  // 4. `{ suppress: true }` on `tool_result` suppresses co-speech feedback
  harness.feedTokens("quiet_probe\n");
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(coSpoken.length, 0, "Suppressed tool_result did not inject co-speech feedback");

  // 5. Shortcut chord normalization + widget + live `setModel` + `observe("model_switched")`
  const scRes = await harness.triggerShortcut("meta + shift + m");
  assert.equal(scRes.handled, true);
  assert.equal(scRes.output, "switched:gemini-live:gemini-2.5-flash-live");
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(modelSwitches.length, 1);
  assert.equal(modelSwitches[0].previous.provider, "vllm-omni-duplex");
  assert.equal(modelSwitches[0].current.provider, "gemini-live");
  assert.equal(harness.diagnostics().widgets["model-card"]?.title, "Active Model");

  // 6. Non-blocking `input` / `confirm` + `select` auto-aborts on `/reload`!
  let capturedUi: any = null;
  await harness.reloadExtensionsAsync([
    defineCoreExtension((pi) => {
      pi.name("ext:ui-tester");
      pi.on("session_start", (_e, ctx) => {
        capturedUi = ctx.ui;
      });
    }),
  ]);
  assert.equal(await capturedUi.input("Name", "placeholder-x"), "typed:placeholder-x");
  assert.equal(await capturedUi.confirm("Confirm?", "approve-me"), true);
  assert.equal(await capturedUi.confirm("Confirm?", "deny"), false);

  const hangingSelect = capturedUi.select("Pick one", ["A", "B"]);
  assert.ok(pendingSelectResolve !== null);
  // Hot-reload aborts `generationSignal`, resolving `hangingSelect` with `undefined` immediately (`0` deadlock!)
  await harness.reloadExtensionsAsync([]);
  assert.equal(await hangingSelect, undefined);
});
