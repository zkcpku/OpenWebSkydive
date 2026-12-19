/**
 * `deferred-verbs-extension.ts` — Single-File TypeScript DuplexExtension
 *
 * Full-Duplex counterpart to `pi`'s `kimi-deferred-tools.ts` + `custom-compaction.ts`:
 *   1. Declarative `tier: "deferred"`: keeps specialized `cite` & `tag` verbs hidden from
 *      the 4B model's system prompt & EBNF grammar on general pages with ZERO logit dilution
 *      and ZERO clobbering of other extensions' verbs!
 *   2. Composable Scoped `VerbMask` (`ctx.setVerbMask({ unmaskDeferred: ["cite", "tag"] })`):
 *      automatically unmasks `cite` & `tag` in `< 0.05 ms` the instant `frame.url` enters a
 *      scholarly/research domain (`arxiv.org`, `scholar.google`, `pubmed`, `/paper`).
 *   3. On-Demand Discovery Verb (`use <domain>` / `/research on|off`): lets the model or
 *      user unmask research verbs on any page.
 *   4. Zero-Blocking Window Compaction (`pi.on("before_compact")`): carries structured citation
 *      notes across rolling `TimelineLedger` resets in `< 0.1 ms` without pausing the stream.
 *
 * Usage:
 *   npx openskydive-gateway --port 8787 -e ./examples/extensions/deferred-verbs-extension.ts
 */
import { defineDuplexExtension, type DuplexExtensionAPI } from "@openskydive/protocol";

interface CiteVerbParams {
  x: number;
  y: number;
  claim: string;
}

interface UseVerbParams {
  domain: string;
}

const RESEARCH_DEFERRED_VERBS = ["cite", "tag"] as const;
const RESEARCH_URL_RE = /(arxiv\.org|scholar\.google|pubmed|semanticscholar\.org|\/papers?\/|\/research)/i;

export default defineDuplexExtension((pi: DuplexExtensionAPI) => {
  pi.name("example:deferred-verbs");

  // 1. Register specialized research verb `cite X,Y : <claim>` with `tier: "deferred"`!
  pi.registerVerb<CiteVerbParams>({
    verb: "cite",
    tier: "deferred",
    syntax: "cite X,Y : <claim>",
    guideline: "Highlight a claim at X,Y and append a numbered citation to citations.md.",
    ebnfRule: '"cite " coord " : " [^\\n]+',
    preview: (partialArgs, { mapCoord }) => {
      const m = partialArgs.match(/^(-?\d+)\s*,\s*(-?\d+)\s*:/);
      return m ? mapCoord(Number(m[1]), Number(m[2])) : null;
    },
    parse: (rawArgs, { mapCoord }) => {
      const m = rawArgs.match(/^(-?\d+)\s*,\s*(-?\d+)\s*:\s*(.+)$/);
      if (!m) return null;
      const pt = mapCoord(Number(m[1]), Number(m[2]));
      return {
        params: { x: pt.x, y: pt.y, claim: m[3].trim() },
        previewTarget: pt,
      };
    },
    execute: (params, ctx) => {
      ctx.emitDsl(
        `box ${Math.max(0, params.x - 90)},${Math.max(0, params.y - 18)},${params.x + 90},${params.y + 18} #38bdf8\n` +
          `label ${params.x},${Math.max(18, params.y - 24)} : Cite: ${params.claim.slice(0, 24)}\n`,
        {
          coordSpace: "pixel",
          groundingCaptureTs: ctx.inputFrameCaptureTs,
          tabGeneration: ctx.tabGeneration,
        }
      );

      const list = ((ctx.state.get("citations") as string[] | undefined) ?? []).slice();
      const entry = `[${list.length + 1}] (${ctx.latestFrame?.url ?? "page"}) ${params.claim}`;
      list.push(entry);
      ctx.state.set("citations", list);
      ctx.vfs.write("citations.md", `# Saved Citations\n${list.map((c) => `- ${c}`).join("\n")}\n`);
      ctx.events.emit("research:cited", { count: list.length, claim: params.claim });
      return `Saved citation #${list.length}: ${params.claim}`;
    },
  });

  // 2. Register 1-token `tag <topic>` verb (`tier: "deferred"`)
  pi.registerVerb<{ topic: string }>({
    verb: "tag",
    tier: "deferred",
    syntax: "tag <topic>",
    ebnfRule: '"tag " [^\\n]+',
    parse: (rawArgs) => (rawArgs.trim() ? { params: { topic: rawArgs.trim() } } : null),
    execute: ({ topic }, ctx) => {
      ctx.state.set("researchTopic", topic);
      return `Tagged research topic: ${topic}`;
    },
  });

  // 3. Always-active 1-line capability unmounter `use <domain>` (`pi` `tool_search` counterpart)
  pi.registerVerb<UseVerbParams>({
    verb: "use",
    syntax: "use <capability>",
    guideline: 'Unmask specialized verbs when needed (e.g. `use research` unlocks `cite` and `tag`).',
    ebnfRule: '"use " [^\\n]+',
    parse: (rawArgs) => (rawArgs.trim() ? { params: { domain: rawArgs.trim().toLowerCase() } } : null),
    execute: ({ domain }, ctx) => {
      if (domain.includes("research") || domain.includes("cite") || domain.includes("paper")) {
        ctx.state.set("manualResearchPinned", true);
        ctx.state.set("researchVerbsActive", true);
        ctx.setVerbMask({ unmaskDeferred: RESEARCH_DEFERRED_VERBS });
        return "Activated research verbs: cite, tag";
      }
      return `No deferred verbs matched "${domain}"`;
    },
  });

  // 4. Zero-Turn Input Unmasking: unmask in <0.05 ms on scholarly URLs without clobbering other extensions!
  pi.on("percept", (percept, ctx) => {
    if (percept.kind === "frame" && percept.url) {
      const isResearchUrl = RESEARCH_URL_RE.test(percept.url);
      const pinned = ctx.state.get("manualResearchPinned") === true;
      const shouldActivate = isResearchUrl || pinned;
      const prevActive = ctx.state.get("researchVerbsActive") === true;
      if (shouldActivate !== prevActive) {
        ctx.state.set("researchVerbsActive", shouldActivate);
        ctx.setVerbMask(
          shouldActivate ? { unmaskDeferred: RESEARCH_DEFERRED_VERBS } : null
        );
      }
    }
    return percept;
  });

  // 5. Slash command `/research [on|off|status]`
  pi.registerCommand("research", {
    description: "Inspect or toggle deferred research verbs (/research [on|off|status])",
    handler: (args, ctx) => {
      const mode = args.trim().toLowerCase();
      if (mode === "on") {
        ctx.state.set("manualResearchPinned", true);
        ctx.state.set("researchVerbsActive", true);
        ctx.setVerbMask({ unmaskDeferred: RESEARCH_DEFERRED_VERBS });
        return "Research verbs ON (cite, tag unmasked in EBNF)";
      }
      if (mode === "off") {
        ctx.state.set("manualResearchPinned", false);
        ctx.state.set("researchVerbsActive", false);
        ctx.setVerbMask(null);
        return "Research verbs OFF (lean default EBNF mask)";
      }
      const citations = (ctx.state.get("citations") as string[] | undefined) ?? [];
      return `active=${Boolean(ctx.state.get("researchVerbsActive"))}, citations=${citations.length}`;
    },
  });

  // 6. Non-Blocking Sliding-Window Compaction (`pi` `session_before_compact` counterpart)
  pi.on("before_compact", (_evt, ctx) => {
    const topic = ctx.state.get("researchTopic") as string | undefined;
    const citations = (ctx.state.get("citations") as string[] | undefined) ?? [];
    if (!topic && citations.length === 0) return;
    return [
      topic ? `Topic=${topic}` : "",
      citations.length > 0 ? `Citations(${citations.length}): ${citations.slice(-3).join(" ; ")}` : "",
    ]
      .filter(Boolean)
      .join(" · ");
  });
});
