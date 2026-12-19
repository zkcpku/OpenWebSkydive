/**
 * Example Single-File Full-Duplex Extension: Input Homophone Repair & Local Voice Shortcut
 * Usage: `npx openskydive-gateway -e ./examples/extensions/domain-reflex-extension.mjs`
 *
 * Demonstrates `pi.on("percept", ...)` (< 1 ms synchronous afferent filter):
 *   1. Repairs common streaming ASR homophones before the transcript reaches the model.
 *   2. Handles "书签记一下" / "bookmark this page" locally in 0 ms (`bookmarks.md` + toast label),
 *      returning `null` to skip a redundant model round-trip.
 */

import { defineDuplexExtension } from "@openskydive/protocol";

const DOMAIN_HOMOPHONES = [
  [/算利租赁/g, "算力租赁"],
  [/琥珀热榜/g, "虎扑热榜"],
  [/微LM/gi, "vLLM"],
];

export default defineDuplexExtension((pi) => {
  pi.name("user:domain-homophone-reflex");

  pi.on("percept", (percept, ctx) => {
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
      return null; // Handled locally; skip redundant model inference
    }

    return repaired !== percept.text ? { ...percept, text: repaired } : percept;
  });
});
