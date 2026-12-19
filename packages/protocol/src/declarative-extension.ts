import type {
  DuplexReasoningEffort,
  DuplexWidgetSpec,
  VerbMaskRule,
  VerbTier,
} from "@openskydive/duplex-core";
import {
  defineDuplexExtension,
  type DuplexExtension,
  type DuplexHookContext,
} from "./duplex-agent.js";

export interface DeclarativeUrlRule {
  /** Substring or `*`-wildcard pattern matched case-insensitively against `frame.url`. */
  matchUrl: string;
  /** Drop matching frames before they enter the model (`{ action: "suppress" }`). */
  suppressFrame?: boolean;
  /** Restrict active verbs while on matching URLs (`allowOnly`). */
  allowOnly?: string[];
  /** Unlock `deferred`-tier verbs while on matching URLs (`unmaskDeferred`). */
  unmaskDeferred?: string[];
  /** Rewrite ready `click x,y` impulses into `confirm <ms> x,y : <reason>` on matching URLs. */
  rewriteClickToConfirmMs?: number;
  confirmReason?: string;
  /** Optional status pill shown while a matching URL is active. */
  statusPill?: { key: string; text: string };
}

export interface DeclarativeVerbBlockRule {
  verb: string;
  reason: string;
  whenFlag?: string;
}

export interface DeclarativeCustomVerbSpec {
  verb: string;
  aliases?: string[];
  tier?: VerbTier;
  syntax: string;
  guideline?: string;
  /** Structured zero-eval argument parser mode (default: `"text"`). */
  argMode?: "none" | "text" | "coord" | "coord_colon_text";
  /** Optional DSL macro template (`{{x}}`, `{{y}}`, `{{text}}`, `{{rawArgs}}`). */
  emitDslTemplate?: string;
  /** Optional VFS file path written on execution. */
  vfsWritePath?: string;
  /** Optional VFS file path appended (`\n`-delimited) on execution. */
  vfsAppendPath?: string;
  /** Optional feedback string returned to the model (`{{x}}`, `{{y}}`, `{{text}}`, `{{rawArgs}}`). */
  feedbackTemplate?: string;
}

export interface DeclarativeCommandSpec {
  name: string;
  description?: string;
  emitDsl?: string;
  setModel?: {
    provider?: string;
    model?: string;
    endpoint?: string;
    reasoningEffort?: DuplexReasoningEffort;
  };
  setVerbMask?: VerbMaskRule | null;
  steerText?: string;
  reply?: string;
}

export interface DeclarativeShortcutSpec {
  shortcut: string;
  description?: string;
  emitDsl?: string;
  steerText?: string;
  preemptReason?: string;
  setVerbMask?: VerbMaskRule | null;
  reply?: string;
}

/**
 * CSP-safe, zero-`eval` Declarative Extension Manifest (`@openskydive/protocol`).
 *
 * Compiles into a first-class `DuplexExtension` that runs identically inside
 * Chrome MV3 Pure Standalone Mode (strict CSP, no `unsafe-eval`, no Node server)
 * and Node.js `omni-gateway` package bundles.
 */
export interface DeclarativeExtensionManifest {
  name: string;
  description?: string;
  promptSnippet?: string;
  promptWhenFlag?: string;
  flags?: Record<
    string,
    {
      type: "boolean" | "string";
      default?: boolean | string;
      description?: string;
    }
  >;
  widgets?: Record<string, DuplexWidgetSpec>;
  urlRules?: DeclarativeUrlRule[];
  blockVerbs?: DeclarativeVerbBlockRule[];
  customVerbs?: DeclarativeCustomVerbSpec[];
  commands?: DeclarativeCommandSpec[];
  shortcuts?: DeclarativeShortcutSpec[];
}

function matchUrlPattern(url: string | undefined, pattern: string): boolean {
  if (!url || !pattern) return false;
  const u = url.toLowerCase();
  const p = pattern.trim().toLowerCase();
  if (!p) return false;
  if (!p.includes("*")) {
    return u.includes(p);
  }
  const parts = p.split("*").filter(Boolean);
  let pos = 0;
  for (const part of parts) {
    const idx = u.indexOf(part, pos);
    if (idx === -1) return false;
    pos = idx + part.length;
  }
  return true;
}

function interpolateTemplate(
  tpl: string,
  vars: Record<string, string | number | undefined>
): string {
  return tpl.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_m, key: string) => {
    const val = vars[key];
    return val === undefined ? "" : String(val);
  });
}

export function parseDeclarativeExtensionManifest(
  input: string | Record<string, unknown>
): DeclarativeExtensionManifest {
  const obj =
    typeof input === "string"
      ? (JSON.parse(input) as Record<string, unknown>)
      : input;
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    throw new Error("Declarative extension manifest must be a JSON object.");
  }
  const name = typeof obj.name === "string" ? obj.name.trim() : "";
  if (!name) {
    throw new Error('Declarative extension manifest requires a non-empty "name" string.');
  }
  return obj as unknown as DeclarativeExtensionManifest;
}

export function compileDeclarativeExtension(
  input: DeclarativeExtensionManifest | string
): DuplexExtension {
  const manifest =
    typeof input === "string" ? parseDeclarativeExtensionManifest(input) : input;
  const extName = manifest.name.trim();
  if (!extName) {
    throw new Error('Declarative extension manifest requires a non-empty "name".');
  }

  return defineDuplexExtension((pi) => {
    pi.name(extName);

    if (manifest.flags) {
      for (const [flagName, spec] of Object.entries(manifest.flags)) {
        pi.registerFlag(flagName, {
          type: spec.type,
          default: spec.default,
          description: spec.description ?? flagName,
        });
      }
    }

    if (manifest.widgets && Object.keys(manifest.widgets).length > 0) {
      for (const [key, widget] of Object.entries(manifest.widgets)) {
        pi.ui.setWidget(key, widget);
      }
    }

    if (manifest.promptSnippet?.trim()) {
      const snippet = manifest.promptSnippet.trim();
      pi.on("before_prompt", (prompt, ctx) => {
        if (manifest.promptWhenFlag && !ctx.getFlag(manifest.promptWhenFlag)) {
          return prompt;
        }
        return `${prompt}\n\n${snippet}`;
      });
    }

    const urlRules = manifest.urlRules ?? [];
    if (urlRules.length > 0) {
      pi.on("percept", (p, ctx) => {
        if (p.kind !== "frame") return p;
        const matched = urlRules.find((r) => matchUrlPattern(p.url, r.matchUrl));
        const prevPillKey = ctx.state.get("activeStatusKey") as string | undefined;
        if (!matched) {
          if (ctx.state.get("urlMaskActive")) {
            ctx.setVerbMask(null);
            ctx.state.set("urlMaskActive", false);
          }
          if (prevPillKey) {
            ctx.ui.setStatus(prevPillKey, undefined);
            ctx.state.delete("activeStatusKey");
          }
          ctx.state.delete("activeUrlRule");
          return p;
        }

        ctx.state.set("activeUrlRule", matched);
        if (matched.allowOnly || matched.unmaskDeferred) {
          ctx.setVerbMask({
            ...(matched.allowOnly ? { allowOnly: matched.allowOnly } : {}),
            ...(matched.unmaskDeferred ? { unmaskDeferred: matched.unmaskDeferred } : {}),
          });
          ctx.state.set("urlMaskActive", true);
        } else if (ctx.state.get("urlMaskActive")) {
          ctx.setVerbMask(null);
          ctx.state.set("urlMaskActive", false);
        }

        if (matched.statusPill) {
          if (prevPillKey && prevPillKey !== matched.statusPill.key) {
            ctx.ui.setStatus(prevPillKey, undefined);
          }
          ctx.ui.setStatus(matched.statusPill.key, matched.statusPill.text);
          ctx.state.set("activeStatusKey", matched.statusPill.key);
        }

        if (matched.suppressFrame) {
          return { action: "suppress", reason: `URL rule matched: ${matched.matchUrl}` };
        }
        return p;
      });
    }

    const blockRules = manifest.blockVerbs ?? [];
    if (urlRules.some((r) => r.rewriteClickToConfirmMs) || blockRules.length > 0) {
      pi.on("before_action", (imp, ctx) => {
        const cmd = imp.update.command;
        for (const b of blockRules) {
          if (b.whenFlag && !ctx.getFlag(b.whenFlag)) continue;
          const bVerb = b.verb.trim().toLowerCase();
          if (
            imp.verb?.toLowerCase() === bVerb ||
            cmd?.kind.toLowerCase() === bVerb ||
            (cmd?.kind === "custom" && cmd.verb.toLowerCase() === bVerb)
          ) {
            return { action: "block", reason: b.reason };
          }
        }

        if (imp.update.op === "ready" && cmd?.kind === "click" && cmd.x !== undefined && cmd.y !== undefined) {
          const activeRule =
            (ctx.state.get("activeUrlRule") as DeclarativeUrlRule | undefined) ??
            urlRules.find((r) => matchUrlPattern(ctx.latestFrame?.url, r.matchUrl));
          if (activeRule?.rewriteClickToConfirmMs && activeRule.rewriteClickToConfirmMs > 0) {
            const reason =
              activeRule.confirmReason ??
              `Confirm action on ${activeRule.matchUrl}`;
            return {
              action: "rewrite",
              reason,
              command: {
                kind: "confirm",
                durationMs: activeRule.rewriteClickToConfirmMs,
                x: cmd.x,
                y: cmd.y,
                reason,
                scope: "mouseButton",
              },
            };
          }
        }
        return { action: "allow" };
      });
    }

    for (const v of manifest.customVerbs ?? []) {
      const mode = v.argMode ?? "text";
      pi.registerVerb<{ x?: number; y?: number; text?: string; rawArgs: string }>({
        verb: v.verb,
        aliases: v.aliases,
        tier: v.tier,
        syntax: v.syntax,
        guideline: v.guideline,
        parse: (rawArgs, { parsePair }) => {
          const trimmed = rawArgs.trim();
          if (mode === "none") {
            return trimmed ? null : { params: { rawArgs: "" } };
          }
          if (mode === "text") {
            return trimmed ? { params: { text: trimmed, rawArgs: trimmed } } : null;
          }
          if (mode === "coord") {
            const pt = parsePair(trimmed);
            return pt
              ? {
                  params: { x: pt.x, y: pt.y, rawArgs: trimmed },
                  previewTarget: pt,
                }
              : null;
          }
          // `coord_colon_text`: `<x,y> : <text>`
          const colonIdx = trimmed.indexOf(":");
          if (colonIdx <= 0) return null;
          const pt = parsePair(trimmed.slice(0, colonIdx).trim());
          const text = trimmed.slice(colonIdx + 1).trim();
          if (!pt || !text) return null;
          return {
            params: { x: pt.x, y: pt.y, text, rawArgs: trimmed },
            previewTarget: pt,
          };
        },
        ...(mode === "coord" || mode === "coord_colon_text"
          ? {
              preview: (partialArgs, { ctx, mapCoord }) => {
                const m = partialArgs.match(/^\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)(?=[\s:])/);
                return m ? mapCoord(Number(m[1]), Number(m[2])) : (void ctx, null);
              },
            }
          : {}),
        execute: (params, ctx) => {
          const vars = {
            x: params.x,
            y: params.y,
            text: params.text,
            rawArgs: params.rawArgs,
          };
          if (v.vfsWritePath) {
            ctx.vfs.write(
              interpolateTemplate(v.vfsWritePath, vars),
              interpolateTemplate(v.feedbackTemplate ?? "{{text}}", vars)
            );
          }
          if (v.vfsAppendPath) {
            const targetPath = interpolateTemplate(v.vfsAppendPath, vars);
            const line = params.text ?? params.rawArgs;
            ctx.vfs.append(targetPath, `${line}\n`);
          }
          if (v.emitDslTemplate) {
            ctx.emitDsl(interpolateTemplate(v.emitDslTemplate, vars), {
              coordSpace: "pixel",
            });
          }
          if (v.feedbackTemplate) {
            return interpolateTemplate(v.feedbackTemplate, vars);
          }
        },
      });
    }

    const runActionBundle = async (
      spec: {
        emitDsl?: string;
        setModel?: DeclarativeCommandSpec["setModel"];
        setVerbMask?: VerbMaskRule | null;
        steerText?: string;
        preemptReason?: string;
        reply?: string;
      },
      args: string,
      ctx: DuplexHookContext
    ): Promise<string | undefined> => {
      const vars = { args };
      if (spec.preemptReason) {
        ctx.preempt(interpolateTemplate(spec.preemptReason, vars), "escape");
      }
      if (spec.setVerbMask !== undefined) {
        ctx.setVerbMask(spec.setVerbMask);
      }
      if (spec.setModel) {
        await ctx.setModel(spec.setModel);
      }
      if (spec.emitDsl) {
        ctx.emitDsl(interpolateTemplate(spec.emitDsl, vars));
      }
      if (spec.steerText) {
        ctx.steer(interpolateTemplate(spec.steerText, vars));
      }
      return spec.reply ? interpolateTemplate(spec.reply, vars) : undefined;
    };

    for (const cmd of manifest.commands ?? []) {
      pi.registerCommand(cmd.name, {
        description: cmd.description,
        handler: (args, ctx) => runActionBundle(cmd, args, ctx),
      });
    }

    for (const sc of manifest.shortcuts ?? []) {
      pi.registerShortcut(sc.shortcut, {
        description: sc.description,
        handler: (ctx) => runActionBundle(sc, "", ctx),
      });
    }
  });
}
