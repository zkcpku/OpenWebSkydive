/**
 * Example Single-File Full-Duplex Extension: Afferent Domain Homophone & Voice Reflex
 * Usage: `npx openskydive-gateway -e ./examples/extensions/domain-reflex-extension.mjs`
 *
 * Demonstrates `bus.onPercept` (< 1 ms synchronous afferent stream filter on `S_in(t)`):
 *   1. Repairs common streaming ASR homophones before the transcript reaches the Omni model.
 *   2. Triggers a 0 ms local bookmark reflex (`bookmark.md` + visual toast label) when the
 *      user says "书签记一下" / "bookmark this", without waiting for VLM token generation.
 */

import { defineDuplexExtension } from "../../packages/protocol/dist/src/index.js";

const DOMAIN_HOMOPHONES = [
  [/算利租赁/g, "算力租赁"],
  [/琥珀热榜/g, "虎扑热榜"],
  [/微LM/gi, "vLLM"],
];

export default defineDuplexExtension((bus) => {
  bus.name("user:domain-homophone-reflex");

  bus.onPercept((percept, ctx) => {
    if (percept.kind !== "speech_transcript" && percept.kind !== "steering_text") {
      return percept;
    }

    let repaired = percept.text;
    for (const [pattern, replacement] of DOMAIN_HOMOPHONES) {
      repaired = repaired.replace(pattern, replacement);
    }

    if (/书签记一下|bookmark this page/i.test(repaired)) {
      const url = ctx.latestFrame?.url ?? "about:blank";
      const title = ctx.latestFrame?.title ?? "Untitled";
      ctx.vfs.append("bookmarks.md", `- [${title}](${url}) @ epoch#${ctx.epoch}`);
      ctx.emitDsl(
        `label 48,48 #10b981 style callout emphasized : [[sf:bookmark.fill]] Saved ${title}`,
        { coordSpace: "pixel" }
      );
      return null; // Handled in 0 ms on S_in(t); skip redundant model inference
    }

    return repaired !== percept.text ? { ...percept, text: repaired } : percept;
  });
});
