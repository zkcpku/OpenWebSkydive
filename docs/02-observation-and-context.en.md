# Chapter 2. Observation & Context: Watching Changes, Coordinates & Windows

[简体中文](./02-observation-and-context.md) | **English**

> **Reading path**: Filter a moving screen without re-encoding static frames (2.1), keep coordinate arithmetic in deterministic code instead of model mental math (2.2), fence stale-frame clicks and shield password vaults before model ingress (2.3 to 2.4), and pair in-session `VFS` files with non-blocking window compaction (2.5).

---

## 2.1 The screen is dynamic, yet mostly static

Feeding context to a CLI coding agent is demand-driven: file contents enter context only when the agent calls `read`. A browser viewport is different: carousels animate, lazy lists expand, and dropdown portals appear, yet a user may also stare at the same spec table for fifteen seconds without scrolling.

Pushing two full-resolution screenshots per second unconditionally causes two immediate problems:

1. **Wasted compute and context on static pages**: Encoding twenty identical screenshots over ten seconds burns local 4B ViT compute and fills the context window with duplicate image tokens.
2. **Visual clutter on dense portals**: Shopping sites and portals pack dozens of nav links and thumbnails into one screen, causing small VLMs to miss subtle labels or click header links instead of body cards.

**[Built-in]** OpenWebSkydive applies the **Fast/Slow Split** at observation ingress:

- **Microsecond static-frame dedupe ([`frameDedupeExtension`](../packages/protocol/src/duplex-extensions.ts))**: Inside `pi.on("percept")`, [`computeFastFrameFingerprint`](../packages/protocol/src/timing.ts) computes a strided FNV-1a pixel hash. If the fingerprint, URL, and UI grounding signature match the previous frame, the frame is marked `deduped: true`, advancing freshness timestamps without re-running vision encoding.
- **9-step pruned accessibility anchors ([`ax-pruner.ts`](../packages/protocol/src/ax-pruner.ts) + [`content-overlay.ts`](../packages/chrome-extension/src/content-overlay.ts))**: Alongside screenshots, the extension extracts interactive viewport elements with `@(x,y)` centers and caps top-nav quotas so body controls keep priority.
- **Zero-dependency homophone alignment ([`co-speech.ts`](../packages/protocol/src/co-speech.ts))**: Before model ingress, tone-aware pinyin matching aligns ASR homophones against visible labels on the active page.

Verbose CLI tool outputs only happen occasionally, so post-hoc four-stage cleanup inside `messages[]` works well for coding agents. Continuous frames and per-frame UI anchors would flood history within seconds, so `DuplexAgent` splits static-frame drops, single-call `ephemeralTail` (`pi.on("transform_outbound")`) projections, and clean `cleanText` clause history at ingress:

<div align="center">
  <img src="./assets/ch1-compaction-en.svg" width="100%" alt="Post-Hoc 4-Stage Compaction Funnel vs. Ingress Split & Ephemeral Payload" />
</div>

> **Compensating vs. Boundary parts**: Nav-link sampling quotas and ASR homophone alignment are **compensating parts** built for compact 4B vision and speech models; as local models strengthen, you can disable UI grounding live via `/grounding off` or `--no-ui-grounding` ([`uiGroundingScaffoldExtension`](../packages/protocol/src/duplex-extensions.ts)).

---

## 2.2 Coordinate math belongs in deterministic code

Once the model spots the *"Add to Compare"* button on the third laptop card, how should it specify where to click?

- **Set-of-Marks (`click #12`)**: Avoids numeric coordinates, but fails on `<canvas>`, maps, sliders, or custom icons lacking clean DOM boundaries.
- **Raw CSS/Retina pixels**: Forces a 4B model to mentally multiply aspect ratios and DPI scaling between a `1440x900` viewport and a `1120p` resized image, causing off-by-30px misses.

**[Built-in]** OpenWebSkydive standardizes on a **`norm1000` (`0-1000`) normalized grid**:

1. Regardless of whether the browser window is `1280x800` or `1920x1080`, top-left is `(0, 0)`, bottom-right is `(1000, 1000)`, and center is `(500, 500)`.
2. The model emits normalized coordinates (`c 320,480`), and [`mapPointToViewport`](../packages/protocol/src/dsl.ts) converts them into clamped CSS pixels in deterministic integer math:

```ts
// Simplified from packages/protocol/src/dsl.ts
export function mapCoord(nx: number, ny: number, width: number, height: number) {
  const clamp = (v: number, max: number) => Math.max(0, Math.min(max, Math.round(v)));
  return {
    x: clamp((nx / 1000) * width, width - 1),
    y: clamp((ny / 1000) * height, height - 1),
  };
}
```

---

## 2.3 Stale-frame fencing (`DisplayFrameFence`)

In static VQA, screenshots never expire. In live browsing, a classic race condition appears:

1. `t = 0 ms`: On frame `F1`, *"Official New Stock"* sits at `(400, 300)`. The model begins decoding `c 400,300`.
2. `t = 120 ms`: The user scrolls the trackpad or the page navigates to a new tab, placing *"Subscribe Now"* at `(400, 300)`.
3. `t = 180 ms`: `c 400,300\n` arrives at the browser. Executing it blindly clicks the wrong target.

**[Built-in]** [`DisplayFrameFence`](../packages/protocol/src/fence.ts) is a permanent **boundary part** that tags every model action with `inputFrameCaptureTs` and `tabGeneration`. Per [`design.md`](../design.md) Law B, whenever any non-passive command hits `stale_input_context` or `missing_display_picture`, the actuator **truncates the entire remaining batch** (preventing downstream `text` from typing into an unfocused field after a skipped `click`), releases all held modifiers/buttons, and attaches a one-shot recovery warning onto the next frame header:

```mermaid
sequenceDiagram
  participant Tab as "Browser Tab (tabGen=3)"
  participant Agent as "DuplexAgent + DisplayFrameFence"
  participant VLM as "Multimodal Model"

  Tab->>Agent: "Frame F1 (captureTs=1000, tabGen=3)"
  Agent->>VLM: "Forward F1"
  Note over Tab: "Navigation occurs! tabGen -> 4, retire older frames"
  Tab->>Agent: "Retire frames (retireBeforeTs=1150, tabGen=4)"
  VLM-->>Agent: "Late output: c 400,300 (bound to F1: captureTs=1000, tabGen=3)"
  Agent--xAgent: "Blocked by fence! tabGen 3 !== 4 (never dispatched)"
```

---

## 2.4 Pre-model privacy shielding (`vaultShieldExtension`)

Telling a model in its system prompt *"Please ignore passwords on screen"* does not protect privacy: once pixel bytes leave the browser in a model request, sensitive data has already entered context (or crossed the network).

**[Built-in]** [`vaultShieldExtension`](../packages/protocol/src/duplex-extensions.ts) runs synchronously inside `pi.on("percept")` *before* model serialization:

```ts
// packages/protocol/src/duplex-extensions.ts
pi.on("percept", (percept, ctx) => {
  if (percept.kind !== "frame") return percept;
  const check = checkForbiddenTarget({
    url: percept.url,
    title: percept.title,
    incognito: percept.incognito,
  });
  if (check.forbidden) {
    ctx.preempt("forbidden_target_shield", "system", percept.captureTs);
    return { action: "suppress" }; // Drop frame immediately; zero bytes reach the model
  }
  return percept;
});
```

On the actuator side, shared [`dom-guardian.ts`](../packages/chrome-extension/src/dom-guardian.ts) also refuses clicks or keystrokes targeting `<input type="password">`.

- **[Boundary]** Built-in shielding covers password managers (`1Password`, `Bitwarden`, `chrome://settings/passwords`), incognito tabs, and `type="password"` inputs; plain-text secrets rendered inside ordinary `<div>` nodes require custom domain rules in `pi.on("percept")`.

---

## 2.5 Working memory (`VFS`) & non-blocking `/compact`

After ten minutes of laptop comparison, pausing a live voice session for five seconds to run a blocking summarization prompt creates jarring dead air.

**[Built-in]** OpenWebSkydive separates working notes from rolling conversation history across three tiers:

1. **In-session `VFS` ([`vfs.ts`](../packages/protocol/src/vfs.ts))**: Verbs and extensions write durable comparison notes into `pins.md` or `notes.md` via `vfs.write`, `vfs.append`, or `*** Begin Patch` blocks. `VFS` maintains a monotonic optimistic-concurrency `revision` (`exportStateSnapshot` / `restoreStateSnapshot`) that survives across context window resets and reconnects, while the session application context (`buildSessionApplicationContext`) enforces a hard `32,768`-byte ceiling separate from per-frame `PromptMetadata` headers (`Round-trip time` + `#seq` `Confirmed commands`).
2. **Sub-millisecond window rollover ([`ContextWindowLedger`](../packages/protocol/src/context-window.ts) + `/compact`)**: When token usage crosses the watermark (or `context.new <focus>` / `/compact` runs), the host opens a fresh window synchronously by carrying over the one-line focus summary, `activeTasks` + `VFS` manifest, and synchronous `pi.on("before_compact")` extension summaries:

<div align="center">
  <img src="./assets/ch3-file-memory-en.svg" width="100%" alt="File-Centric Memory vs. Three-Tier Full-Duplex Stream State" />
</div>

---

## Key takeaways

1. Strided FNV-1a frame deduplication avoids re-encoding static screens while keeping freshness timestamps current.
2. Models estimate relative `0-1000` positions; deterministic host math computes exact CSS pixels.
3. `DisplayFrameFence` blocks actions grounded on retired frames or previous tab generations.
4. `vaultShieldExtension` drops sensitive frames inside `pi.on("percept")` before model ingress.
5. Storing structured notes in `VFS` lets `/compact` roll windows in `< 1 ms` without pausing live speech.

---

Previous: [Chapter 1. From Turns to Streams](./01-from-turns-to-streams.en.md) · Next: [Chapter 3. Action Space: Streaming Line DSL](./03-streaming-actions.en.md) · [Back to Index](./README.en.md)
