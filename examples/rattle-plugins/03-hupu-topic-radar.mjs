#!/usr/bin/env node
/**
 * Programmable External Worker Plugin (`03-hupu-topic-radar.mjs`)
 *
 * Speaks NDJSON over stdio with `rattle-duplex-gateway`, demonstrating full Turing-complete
 * plugin flexibility alongside declarative `.json` manifests and LIFO hot-reload recovery:
 *   1. Registers custom deferred verb `radar CX,CY : <entity>` (expands to Inkwash + VFS radar log).
 *   2. Suppresses outbound ad/tracker navigations (`goto *adclick*` / `*doubleclick*`).
 *   3. Audits sports entity mentions (`NBA`, `CBA`, `BLG`, `库里`, `约基奇`) into `hupu/radar.md`.
 */

import readline from "node:readline";

const MANIFEST = {
  id: "hupu-topic-radar-worker",
  description: "Programmable Node.js NDJSON worker plugin for Hupu sports entity radar & ad-navigation blocking",
  url_glob: "*hupu*|*127.0.0.1*",
  verb_mask: {
    restrict_core: false,
    allow_only: [],
    unmask_deferred: ["radar"],
  },
  custom_verbs: [
    {
      verb: "radar",
      syntax: "radar CX,CY : <team or player tag>",
      description: "Pin a sports entity radar marker at (CX,CY) and log entity to hupu/radar.md",
      expand_lines: [],
      vfs_record_path: "hupu/radar.md",
    },
  ],
  prompt_rules: [
    "When asked to tag a player/team on radar ('标记球星雷达' / '加入雷达追踪'), output: radar CX,CY : <entity>.",
  ],
  action_guards: [],
  commands: {
    "/radar": "List tracked NBA/esports entities from hupu-topic-radar-worker",
  },
};

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

function reply(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    reply({ decision: "fault", reason: "Invalid JSON request" });
    return;
  }

  if (msg.op === "describe") {
    reply(MANIFEST);
    return;
  }

  if (msg.op === "on_event") {
    reply({ ok: true });
    return;
  }

  if (msg.op === "before_action") {
    const verb = String(msg.verb || "").toLowerCase();
    const rest = String(msg.rest || "").trim();

    // 1. Block ad/tracker navigations in Plane A
    if (verb === "goto" && /(adclick|doubleclick|popunder|track\.hupu)/i.test(rest)) {
      reply({
        decision: "suppress",
        reason: "Blocked ad/tracker navigation via hupu-topic-radar-worker",
      });
      return;
    }

    // 2. Programmable expansion for custom verb `radar CX,CY : <entity>`
    if (verb === "radar") {
      const colonIdx = rest.indexOf(":");
      const coordPart = colonIdx >= 0 ? rest.slice(0, colonIdx).trim() : rest;
      const entity = (colonIdx >= 0 ? rest.slice(colonIdx + 1).trim() : "虎扑焦点") || "虎扑焦点";
      const nums = coordPart
        .split(/[,\s]+/)
        .map((n) => Number.parseInt(n, 10))
        .filter((n) => Number.isFinite(n));
      const cx = Math.max(0, Math.min(1000, nums[0] ?? 500));
      const cy = Math.max(0, Math.min(1000, nums[1] ?? 300));
      reply({
        decision: "expand",
        lines: [
          `circle ${cx},${cy},32 #10b981`,
          `label ${Math.min(960, cx + 28)},${Math.max(20, cy - 18)} #10b981 : [Radar] ${entity}`,
          `vfs.write hupu/radar.md : [epoch=${msg.epoch}] ${entity} @(${cx},${cy})`,
        ],
        vfs_write: ["hupu/radar.md", `- [epoch=${msg.epoch}] ${entity} @(${cx},${cy})`],
      });
      return;
    }

    reply({ decision: "pass" });
    return;
  }

  reply({ decision: "pass" });
});
