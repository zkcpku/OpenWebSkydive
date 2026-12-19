# Chapter 4. Extension System: Putting Rules & Verbs into the Stream

[简体中文](./04-extensions.md) | **English**

> **Reading path**: Pick the lightest surface before writing code (4.1), wire into the three-plane `pi.on` / `pi.observe` / `watch()` surfaces and understand fail-closed hot-path rules (4.2), rewrite risky clicks into `confirm 4000` countdowns without pausing speech (4.3), register custom streaming verbs like `pin` (4.4), and manage zero-token replay state, `.ts` hot reload, and security boundaries (4.5 to 4.6).

---

## 4.1 Choose the smallest surface first

Before writing an extension, ask whether a lighter layer solves the problem:

| Goal | Best surface | Why |
| :--- | :--- | :--- |
| Reply concisely; prefer 16GB laptops | **System prompt / spoken instruction** | Soft preference; no safety harm on occasional drift |
| Fill the same 5 reimbursement fields every Friday | **Declarative YAML workflow** ([`examples/expense-workflow.yaml`](../examples/expense-workflow.yaml)) | Fixed repeatable sequence |
| Add URL guards, custom macro verbs, or live widgets in Pure Standalone Chrome MV3 Mode (zero Node server) | **CSP-safe Declarative Extension (`.ext.json` / `/ext import`)** ([`declarative-extension.ts`](../packages/protocol/src/declarative-extension.ts)) | Zero `eval`, persists in `chrome.storage.local`, and hot-reloads under strict MV3 CSP |
| Gate checkout clicks, shield vaults, add `pin X,Y : note`, switch models mid-session, or ship reusable capability bundles | **Single-file extension (`DuplexExtension`) or `package.json` `"openskydive"` package** | Requires host-enforced guarantees, custom parser/EBNF rules, stateful hooks, or bundled prompts/workflows |

**Rule of thumb**: soft preferences belong in prompts, fixed sequences belong in YAML, and host-enforced invariants or new verbs belong in extensions. `@openskydive/duplex-core` and `@openskydive/protocol` act as the reusable **Scaffold**, while single-file extensions compose domain **Harnesses**:

<div align="center">
  <img src="./assets/ch2-scaffold-harness-en.svg" width="100%" alt="Agent Scaffold vs. Domain Harness Composition" />
</div>

---

## 4.2 Three-Plane Extension API: `pi.on(...)`, `pi.observe(...)` & `watch()`

Following `pi`'s clean separation between synchronous interception and detached telemetry, OpenWebSkydive splits extension surfaces into three planes: **inline mutators/gates (`pi.on`)**, **microtask-isolated observers (`pi.observe`)**, and **gapless snapshot + delta streams (`agent.watch()`)**:

<div align="center">
  <img src="./assets/extension-hooks-lifecycle-en.svg" width="100%" alt="Extension Discovery, .ts Virtual Loader & Three-Plane Extension Sockets" />
</div>

| Surface | When it fires | Typical use | Async `await` allowed? |
| :--- | :--- | :--- | :--- |
| `pi.on("session_start", fn)` | Session start or after `/reload` mount | Initialize caches or replay state | **Yes** |
| `pi.on("user_input", fn)` | Raw user prompt or `/command` before routing | Handle locally (`handled`) or rewrite text (`transform`) | **No** (sync router) |
| `pi.on("percept", fn)` | Percept enters the bus before reaching the model | Suppress forbidden frames (`{ action: "suppress" }` or `null`), dedupe static frames, unmask deferred verbs via `ctx.setVerbMask({ unmaskDeferred })` | **No** (sync `< 1 ms`) |
| `pi.on("before_prompt", fn)` (`"prompt"`) | Building the system prompt | Append concise domain guidelines | **No** (sync string) |
| `pi.on("transform_outbound", fn)` | Right before serializing an outbound model turn | Ephemeral per-call hints (`/guide` banner, UI anchors) with **zero history or KV-cache pollution** | **No** (`Promise` throws `TypeError`) |
| `pi.on("before_action", fn)` | Parser emits an action (`op: "ready"`) before actuation | **Fail-closed gate**: block XSS navigation (`block`) or rewrite risky clicks (`rewrite`) | **Strictly forbidden** (error or `Promise` blocks action) |
| `pi.on("tool_result", fn)` | Async `verb.execute`, `inspect`, or `confirm` receipt settles | Field-patched `ToolResultPatch` redaction, truncation, or `{ suppress: true }` | **No** (sync reducer) |
| `pi.on("before_compact", fn)` | Sliding context window rollover | Carry concise extension state into the new window | **No** (sync string) |
| `pi.on("preempt", fn)` | `epoch` increments on barge-in or safety preempt | Clear transient extension state | **No** (sync notice) |
| `pi.on("session_shutdown", fn)` | Unmount or `/reload` (invoked in **LIFO** reverse order) | Flush logs, close file handles, timers, or sockets | **Yes** (`await`-safe on `reloadExtensionsAsync` / `disposeAsync`) |
| `pi.observe(channel, fn)` | `"percept"`, `"action"`, `"tool_result"`, `"motor_ack"`, `"preempt"`, `"model_switched"`, `"*"` | Detached telemetry, Perfetto spans, and audit sinks | **Yes** (fault-isolated microtask) |

Beyond hooks, `pi` exposes symmetric capability registration and live session controls:

- **Rich non-blocking UI & keyboard shortcuts**: `ctx.ui.setWidget(key, spec)` mounts live action cards above the Side Panel composer; `ctx.ui.select / input / confirm` render `AbortSignal`-linked inline cards (auto-cancelled on `/reload` or timeout, never blocking the browser thread); `pi.registerShortcut("Cmd+Shift+M", spec)` binds normalized key chords.
- **Mid-session model switching & isomorphic providers**: Extensions (or the built-in `/model` command) call `await ctx.setModel({ provider, model, reasoningEffort })` to hot-swap the active transport while preserving `epoch` and `VFS`; `pi.registerProvider(name, factory)` registers custom full-duplex stream ports in `@openskydive/stream` for both Gateway and Chrome Direct Mode.

`pi.on("before_action")` is strictly **fail-closed**: throwing an error or returning a `Promise` blocks that action immediately without stalling subsequent cursor updates, live typing deltas, or abort signals. Slow I/O belongs in `registerVerb.execute` or detached `pi.observe`.

---

## 4.3 Human confirmation without freezing the stream (Action Rewrite)

In a turn-based CLI, an extension can call `await ctx.ui.confirm("Delete file?")`. Since `pi.on("before_action")` forbids `await`, how do we require human confirmation on a checkout button?

**[Built-in] + [Extension]** Use **Action Rewrite**: in `< 0.05 ms`, rewrite an instantaneous `click 820,740` into a browser-rendered `confirm 4000` countdown ring ([`examples/extensions/pin-compare-extension.mjs`](../examples/extensions/pin-compare-extension.mjs)):

```js
// examples/extensions/pin-compare-extension.mjs
pi.on("percept", (percept, ctx) => {
  if (percept.kind === "frame" && percept.url) {
    ctx.state.set("isCheckoutPage", /checkout|pay|billing/i.test(percept.url));
  }
  return percept;
});

pi.on("before_action", (impulse, ctx) => {
  if (
    impulse.update.op === "ready" &&
    impulse.update.command?.kind === "click" &&
    ctx.state.get("isCheckoutPage") === true
  ) {
    const { x = 640, y = 400 } = impulse.update.command;
    return {
      action: "rewrite",
      reason: "Checkout page click rewritten to countdown confirmation",
      command: {
        kind: "confirm",
        durationMs: 4000,
        x,
        y,
        reason: "Checkout click converted to 4s confirmation ring",
        scope: "mouseButton",
      },
    };
  }
});
```

1. **Zero stream stall**: The gateway and model stream never pause.
2. **UI-anchored veto window & `review_cancelled` tail flush**: Chrome renders a 4-second countdown ring at `(820, 740)` and freezes downstream commands in the serial queue while microphone and keyboard stay live; saying *"No"* or pressing `Esc` dismisses the ring, releases held inputs, flushes all remaining commands in that batch, and reports `truncatedReason: "review_cancelled"` ([`design.md`](../design.md) Law D).
3. **[Built-in] Automatic `execute` skip on kind swap**: When `rewrite` changes a custom verb's action discriminator (for example `run rm -rf /tmp/x` rewritten to `confirm_cmd`), [`DuplexKernelEngine`](../packages/duplex-core/src/kernel.ts) automatically skips `run.execute` so the destructive side effect never fires behind the confirmation UI.

[`coPilotGuideExtension`](../packages/protocol/src/duplex-extensions.ts) (`pi` `plan-mode` counterpart) uses the same mechanism: `/guide on` rewrites every `click X,Y` into an amber `circle X,Y,26 #f59e0b` highlight so the human stays in control of the mouse.

---

## 4.4 Registering streaming verbs (`pi.registerVerb`)

One call to `pi.registerVerb(spec)` wires a custom verb into the **character-code parser, system prompt, EBNF grammar, and async executor** simultaneously:

```js
// Excerpt from examples/extensions/pin-compare-extension.mjs
pi.registerVerb({
  verb: "pin",
  aliases: ["p"], // Enables spaceless short form p320,480:Air M4
  syntax: "pin X,Y : <item_note>",
  guideline: "Pin an item on screen into comparison notes (`pins.md`) without leaving the feed.",
  ebnfRule: '("pin" | "p") " "? coord " "? ":" " "? [^\\n]+',

  // 1. Pre-newline cursor flight as soon as "pin 320,480 :" is decoded
  preview: (partialArgs, { mapCoord }) => {
    const m = partialArgs.match(/^(-?\d+)\s*,\s*(-?\d+)\s*:/);
    return m ? mapCoord(Number(m[1]), Number(m[2])) : null;
  },

  // 2. Full-line parse on \n
  parse: (rawArgs, { mapCoord }) => {
    const m = rawArgs.match(/^(-?\d+)\s*,\s*(-?\d+)\s*:\s*(.+)$/);
    if (!m) return null;
    const pt = mapCoord(Number(m[1]), Number(m[2]));
    return { params: { x: pt.x, y: pt.y, note: m[3].trim() }, previewTarget: pt };
  },

  // 3. Epoch-fenced async execution with AbortSignal and bidirectional ctx.emitDsl
  async execute(params, ctx) {
    if (ctx.isStale()) return;
    ctx.emitDsl(
      `circle ${params.x},${params.y},22 #38bdf8\n` +
      `label ${params.x + 18},${Math.max(18, params.y - 18)} #38bdf8 : ${params.note}`,
      { coordSpace: "pixel" }
    );
    ctx.vfs.append("pins.md", `- @(${params.x},${params.y}) ${params.note}`);
    return `Pinned "${params.note}" to pins.md`;
  },
});
```

Pass `ctx.signal` to any `fetch` call, set `executionMode: "sequential"` when mutations must serialize per verb, and rely on `ctx.emitDsl(...)` to run visual overlays through the same `pi.on("before_action")` safety guards.

---

## 4.5 Zero-token replay (`appendEntry`), `.ts` loader & `/reload`

- **Zero-token state replay (`appendEntry` / `getEntries`)**: `ctx.appendEntry("guide-mode", { mode: "strict" })` persists structured state to the JSONL event journal without adding a single token to model prompts; on `/reload` or session restore, `bus.getEntries("guide-mode")` replays UI badges and verb masks instantly.
- **Discovery order, `"openskydive"` Package Manifests & `.ts` loader**: [`extension-loader.ts`](../packages/omni-gateway/src/extension-loader.ts) loads `SDK > CLI -e > cwd/package.json & .openskydive/{extensions,packages} > ~/.openskydive/{extensions,packages}` (first-mounted wins; `--no-extensions` disables auto-discovery), stripping TypeScript types in memory while resolving `@openskydive/*` virtual modules. Any `package.json` with an `"openskydive"` field can bundle `extensions`, `declarative` `.ext.json` rules, `prompts` (`/prompt:<name>`), and `workflows` (`/workflow:<name>`); in Pure Chrome MV3 Mode, `/ext import <json>` loads CSP-safe declarative extensions directly into `chrome.storage.local`.
- **`generation++` fencing & `StaleExtensionContextError` on `/reload`**: Running `/reload` awaits old `pi.on("session_shutdown")` hooks in LIFO order, aborts old `ctx.signal` controllers, and increments `generation` so leaked callbacks from unloaded extensions throw `StaleExtensionContextError`.

---

## 4.6 Honest security boundaries: action guards are not OS sandboxes

1. **[Boundary] Same-process privileges**: Extensions in `.openskydive/extensions/` run inside the gateway Node.js process with full user permissions; audit project extensions like `npm postinstall` scripts and pass `--no-extensions` on untrusted repos.
2. **[Boundary] Bus-level visibility only**: `pi.on("before_action")` inspects dispatched DSL commands, not arbitrary internal JavaScript executed by a malicious web page after a benign click.
3. **[Boundary] Cookie isolation requires separate browser profiles**: `./start.sh --browser` uses an isolated `.chrome-user-data` directory; loading the extension into your daily Chrome shares your active logged-in sessions.

---

## Key takeaways

1. Pick prompts for soft style, YAML for fixed flows, and extensions for host-enforced safety or custom verbs.
2. Hot-path `pi.on(...)` hooks (`percept`, `before_action`, `transform_outbound`) are strictly synchronous; rewrite risky clicks into `confirm` countdowns backed by `ToolReceipt` instead of awaiting modal dialogs.
3. `appendEntry` replays extension state at zero prompt-token cost, while `generation++` fences unloaded `/reload` callbacks.
4. Action guards enforce actuation rules, whereas OS and cookie isolation require process and browser-profile boundaries.

---

Previous: [Chapter 3. Streaming Line DSL](./03-streaming-actions.en.md) · Next: [Chapter 5. Observability & Evaluation](./05-observability-and-eval.en.md) · [Back to Index](./README.en.md)
