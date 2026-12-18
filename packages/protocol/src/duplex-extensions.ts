import type { DuplexSpanRecord } from "@openskydive/duplex-core";
import { isSemanticAbortUtterance } from "./co-speech.js";
import {
  defineDuplexExtension,
  type DuplexExtension,
  type PreemptEvent,
} from "./duplex-agent.js";
import type { DslCommand, SpokenTaskState } from "./events.js";
import { auditCommandForGuardian, checkForbiddenTarget } from "./prompt.js";
import { computeFastFrameFingerprint } from "./timing.js";

export interface VaultShieldOptions {
  onShielded?: (reason: string, url?: string) => void;
}

/**
 * 1. `vaultShieldExtension` (`onPercept` Filter):
 * Blocks password vaults (`1Password`, `Bitwarden`, `chrome://settings/passwords`)
 * and incognito tabs in `< 0.02 ms` on the afferent stream, preempting in-flight actions.
 */
export function vaultShieldExtension(opts: VaultShieldOptions = {}): DuplexExtension {
  return defineDuplexExtension((bus) => {
    bus.name("core:vault-shield");
    bus.on("input", (percept, ctx) => {
      if (percept.kind !== "frame") return percept;
      const check = checkForbiddenTarget({
        url: percept.url,
        title: percept.title,
        incognito: percept.incognito,
      });
      if (check.forbidden) {
        const reason = check.reason ?? "Sensitive page shielded";
        ctx.preempt("forbidden_target_shield", "system", percept.captureTs);
        opts.onShielded?.(reason, percept.url);
        return null;
      }
      return percept;
    });
  });
}

/**
 * 2. `frameDedupeExtension` (`onPercept` Filter):
 * Computes O(1) strided FNV-1a fingerprints on incoming video frames, marking
 * static frames `deduped: true` so ViT encoders skip redundant prefill while
 * still advancing `captureTs` & `uiGrounding`.
 */
export function frameDedupeExtension(): DuplexExtension {
  return defineDuplexExtension((bus) => {
    bus.name("core:frame-dedupe");
    let lastFingerprint = 0;
    let lastUrl: string | undefined;
    let lastUiGrounding: string | undefined;

    bus.on("input", (percept, ctx) => {
      if (percept.kind !== "frame") return percept;
      const fp = percept.fingerprint ?? computeFastFrameFingerprint(percept.jpegBase64);
      const deduped =
        Boolean(percept.deduped) ||
        (fp !== 0 &&
          fp === lastFingerprint &&
          percept.url === lastUrl &&
          percept.uiGrounding === lastUiGrounding);
      lastFingerprint = fp;
      lastUrl = percept.url;
      lastUiGrounding = percept.uiGrounding;
      ctx.timing.onFrameCaptured(deduped, Math.max(0, Date.now() - percept.captureTs));
      return {
        ...percept,
        fingerprint: fp,
        deduped,
      };
    });
  });
}

export interface BargeInReflexOptions {
  onBargeIn?: (text: string) => void;
}

/**
 * 3. `bargeInReflexExtension` (`onPercept` Reflex Arc):
 * Zero-RTT spoken interruption reflex: detects semantic abort phrases
 * (`"不对"`, `"停一下"`, `"算了"`, `"stop"`, `"cancel"`) on the incoming transcript
 * stream and triggers `0 ms` causal epoch preemption without waiting for the model.
 */
export function bargeInReflexExtension(opts: BargeInReflexOptions = {}): DuplexExtension {
  return defineDuplexExtension((bus) => {
    bus.name("core:barge-in-reflex");
    bus.on("input", (percept, ctx) => {
      if (percept.kind === "speech_transcript" || percept.kind === "steering_text") {
        if (isSemanticAbortUtterance(percept.text)) {
          ctx.preempt(`voice_barge_in:${percept.text.slice(0, 24)}`, "escape");
          opts.onBargeIn?.(percept.text);
        }
      }
      return percept;
    });
  });
}

export interface GuardianValveOptions {
  defaultConfirmDurationMs?: number;
  enforceHighRiskConfirm?: boolean;
  preemptOnBlock?: boolean;
  onSafetyBlocked?: (commandId: string, reason: string) => void;
  onTransmutedToConfirm?: (commandId: string, original: DslCommand, reason: string) => void;
}

/**
 * 4. `guardianValveExtension` (`onImpulse` Synchronous Valve):
 * Demonstrates the core Full-Duplex Valve principle: NEVER `await` human confirmation
 * on the token stream. Instead:
 * - Malicious prompt-injection payloads (`javascript:`, `curl | sh`) are synchronously
 *   blocked (`< 0.05 ms`) with `preempt: true`.
 * - Unconfirmed clicks during destructive/financial intent (`删除/支付/转账/delete/pay`)
 *   are synchronously *transmuted* into temporal `confirm MS X,Y : reason` commands!
 */
export function guardianValveExtension(opts: GuardianValveOptions = {}): DuplexExtension {
  const confirmMs = opts.defaultConfirmDurationMs ?? 5000;
  const enforceHighRisk = opts.enforceHighRiskConfirm !== false;
  const preemptOnBlock = opts.preemptOnBlock !== false;

  return defineDuplexExtension((bus) => {
    bus.name("core:guardian-valve");
    bus.on("action", (impulse, ctx) => {
      if (impulse.update.op !== "ready" || !impulse.update.command) return;
      const cmd = impulse.update.command;

      // Stage 1: Hard security block (executable URI schemes, shell pipes, vault URLs)
      const audit = auditCommandForGuardian(cmd);
      if (!audit.allowed) {
        const reason = audit.reason ?? "Blocked by Guardian Valve";
        opts.onSafetyBlocked?.(impulse.update.id, reason);
        return {
          action: "block",
          reason,
          preempt: preemptOnBlock,
        };
      }

      // Stage 2: Non-blocking transmutation of unconfirmed destructive clicks -> `confirm`
      if (enforceHighRisk && cmd.kind === "click" && ctx.isHighRiskIntent()) {
        const x = cmd.x ?? Math.round((ctx.latestFrame?.width ?? 1280) / 2);
        const y = cmd.y ?? Math.round((ctx.latestFrame?.height ?? 800) / 2);
        const reason = `高危指令需确认 (${ctx.lastUserIntentText.slice(0, 36)})`;
        opts.onTransmutedToConfirm?.(impulse.update.id, cmd, reason);
        return {
          action: "rewrite",
          reason,
          command: {
            kind: "confirm",
            durationMs: confirmMs,
            x,
            y,
            reason,
            scope: "mouseButton",
          },
        };
      }
    });
  });
}

export interface WorkspaceStateCallbacks {
  onTaskUpdated?: (task: SpokenTaskState) => void;
  onVfsUpdated?: (files: Array<{ path: string; revision: number; preview: string }>) => void;
  onContextCompacted?: (windowId: number, usedPercent: number, tokenPosition: number) => void;
}

/**
 * 5. `workspaceStateExtension` (Detached State & VFS Handler):
 * Processes passive session-state DSL commands (`task.*`, `vfs.*`, `vfs_patch`, `context.new`)
 * cleanly through the extension bus without cluttering transport adapters.
 */
export function workspaceStateExtension(cb: WorkspaceStateCallbacks = {}): DuplexExtension {
  const summarizeVfs = (vfs: { list: (prefix?: string) => Array<{ path: string; content: string; revision: number }> }) =>
    vfs.list().map((f) => ({
      path: f.path,
      revision: f.revision,
      preview: f.content.slice(0, 120),
    }));

  return defineDuplexExtension((bus) => {
    bus.name("core:workspace-state");
    let lastSyncedMutations = -1;

    bus.on("action", (impulse, ctx) => {
      if (lastSyncedMutations === -1) {
        lastSyncedMutations = ctx.vfs.mutationCount;
      }
      if (impulse.update.op === "begin" && impulse.update.previewTarget) {
        ctx.timing.onSpeculativeBegin();
      }
      if (impulse.update.op !== "ready" || !impulse.update.command) return;
      ctx.timing.onCommandReady(impulse.update.inputFrameCaptureTs);
      const cmd = impulse.update.command;

      if (cmd.kind === "task") {
        const existing = ctx.activeTasks.get(cmd.alias);
        const nextStatus: SpokenTaskState["status"] =
          cmd.op === "finish"
            ? "completed"
            : cmd.op === "dismiss"
            ? "cancelled"
            : cmd.op === "queue"
            ? "queued"
            : "active";
        const updated: SpokenTaskState = {
          alias: cmd.alias,
          summary: cmd.summary || existing?.summary || cmd.alias,
          status: nextStatus,
          createdAt: existing?.createdAt ?? Date.now(),
        };
        ctx.activeTasks.set(cmd.alias, updated);
        cb.onTaskUpdated?.(updated);
      } else if (cmd.kind === "stop") {
        for (const task of ctx.activeTasks.values()) {
          if (task.status === "active") {
            task.status = "completed";
            cb.onTaskUpdated?.(task);
          }
        }
      } else if (cmd.kind === "vfs") {
        if (cmd.op === "write" && cmd.path && cmd.content !== undefined) {
          ctx.vfs.write(cmd.path, cmd.content);
          lastSyncedMutations = ctx.vfs.mutationCount;
          cb.onVfsUpdated?.(summarizeVfs(ctx.vfs));
        } else if (cmd.op === "append" && cmd.path && cmd.content !== undefined) {
          ctx.vfs.append(cmd.path, cmd.content);
          lastSyncedMutations = ctx.vfs.mutationCount;
          cb.onVfsUpdated?.(summarizeVfs(ctx.vfs));
        } else if (cmd.op === "read" && cmd.path) {
          const text = ctx.vfs.read(cmd.path, cmd.offset, cmd.limit);
          ctx.injectPercept({ kind: "feedback", source: "vfs.read", text });
        } else if (cmd.op === "search" && cmd.content) {
          const text = ctx.vfs.search(cmd.content);
          ctx.injectPercept({ kind: "feedback", source: "vfs.search", text });
        } else if (cmd.op === "list") {
          const listing = ctx.vfs
            .list(cmd.path)
            .map((f) => `${f.path} (rev ${f.revision}): ${f.content.slice(0, 80)}`)
            .join("\n");
          ctx.injectPercept({
            kind: "feedback",
            source: "vfs.list",
            text: listing || "(empty VFS)",
          });
        }
      } else if (cmd.kind === "vfs_patch") {
        ctx.vfs.applyPatch(cmd.patchText);
        lastSyncedMutations = ctx.vfs.mutationCount;
        cb.onVfsUpdated?.(summarizeVfs(ctx.vfs));
      } else if (cmd.kind === "context") {
        if (cmd.op === "new") {
          const snap = ctx.compactWindow(cmd.summary || "Context compacted");
          cb.onContextCompacted?.(snap.newWindowId, ctx.ledger.usedPercent, ctx.ledger.tokenPosition);
        } else if (cmd.op === "remaining") {
          ctx.injectPercept({
            kind: "feedback",
            source: "context.remaining",
            text: `window=#${ctx.ledger.windowId}, used=${ctx.ledger.usedPercent}%, remainingTokens=${ctx.ledger.remainingTokens}`,
          });
        }
      } else if (cmd.kind === "history") {
        const digest =
          cmd.op === "windows"
            ? ctx.ledger.formatWindowsDigest()
            : ctx.ledger.formatWindowItems(cmd.windowId);
        ctx.injectPercept({
          kind: "feedback",
          source: `history.${cmd.op}`,
          text: digest,
        });
      }

      if (ctx.vfs.mutationCount !== lastSyncedMutations) {
        lastSyncedMutations = ctx.vfs.mutationCount;
        cb.onVfsUpdated?.(summarizeVfs(ctx.vfs));
      }
    });

    bus.registerCommand("compact", {
      description: "Compact rolling context window without stalling live stream (/compact [focus])",
      handler: (args, ctx) => {
        const snap = ctx.compactWindow(args.trim() || undefined);
        cb.onContextCompacted?.(snap.newWindowId, ctx.ledger.usedPercent, ctx.ledger.tokenPosition);
        return `Window #${snap.previousWindowId} -> #${snap.newWindowId} compacted`;
      },
    });

    bus.registerCommand("followup", {
      description: "Queue a quiescent follow-up instruction without interrupting current stream (/followup <text>)",
      handler: (args, ctx) => {
        const text = args.trim();
        if (!text) return "Usage: /followup <instruction>";
        const res = ctx.followUp(text);
        return res.queued
          ? `Follow-up queued (epoch #${res.epoch}): "${text}"`
          : `Follow-up delivered immediately (quiescent, epoch #${res.epoch}): "${text}"`;
      },
    });

    bus.registerCommand("co", {
      description: "Inject simultaneous co-speech instruction without preempting active stream (/co <text>)",
      handler: (args, ctx) => {
        const text = args.trim();
        if (!text) return "Usage: /co <instruction>";
        const res = ctx.coSpeak(text);
        return res.accepted
          ? `Co-speech delivered simultaneously (epoch #${res.epoch}, zero preempt): "${text}"`
          : `Co-speech dropped (${res.droppedBy ?? "filtered"}, epoch #${res.epoch})`;
      },
    });

    // Sync VFS UI/Gateway state automatically whenever an extension hook or custom verb mutates `ctx.vfs`
    bus.tap("percept", (_p, ctx) => {
      if (ctx.vfs.mutationCount !== lastSyncedMutations) {
        lastSyncedMutations = ctx.vfs.mutationCount;
        cb.onVfsUpdated?.(summarizeVfs(ctx.vfs));
      }
    });
    bus.tap("verb_result", (res, ctx) => {
      if (!res.fenced && ctx.vfs.mutationCount !== lastSyncedMutations) {
        lastSyncedMutations = ctx.vfs.mutationCount;
        cb.onVfsUpdated?.(summarizeVfs(ctx.vfs));
      }
    });
  });
}

export interface CoPilotGuideOptions {
  /** Custom extension identifier (default: `"core:co-pilot-guide"`). */
  name?: string;
  /** Non-mutating verbs retained when `/guide strict` prunes the EBNF logit mask. */
  strictVerbs?: readonly string[];
}

/**
 * 6. `coPilotGuideExtension` (Full-Duplex Counterpart to `pi` `plan-mode`):
 * Provides two-tier read-only co-pilot control without interrupting the live stream:
 *   - `/guide on`: Motor-space `< 0.05 ms` Action Transmutation (`click X,Y -> circle X,Y,26 #f59e0b`).
 *   - `/guide strict`: Logit-space `ctx.setActiveVerbs(...)` EBNF pruning + stream gating.
 *   - `/guide off`: Restores full autonomous motor vocabulary.
 */
export function coPilotGuideExtension(opts: CoPilotGuideOptions = {}): DuplexExtension {
  const extName = opts.name ?? "core:co-pilot-guide";
  const strictVerbs = opts.strictVerbs ?? ["move", "scroll", "draw", "say", "idle", "pin"];

  return defineDuplexExtension((bus) => {
    bus.name(extName);
    let currentMode: "off" | "on" | "strict" = "off";

    bus.registerFlag("guide", {
      description: "Start in Co-Pilot Guide Mode (--guide, --guide=strict, or --guide=off)",
      type: "boolean",
      default: false,
    });

    const flagVal = bus.getFlag("guide");
    if (flagVal === "strict") {
      currentMode = "strict";
    } else if (flagVal === true || flagVal === "on") {
      currentMode = "on";
    }

    // Event-sourced replay (`pi` `plan-mode` `getEntries()` counterpart):
    // Reconstruct active guide mode & status pill across `/reload` or journal import without polluting LLM context!
    const history = bus.getEntries<{ mode: "off" | "on" | "strict" }>("guide-mode");
    if (history.length > 0) {
      currentMode = history[history.length - 1].data.mode;
    }

    if (currentMode === "strict") {
      bus.setActiveVerbs(strictVerbs);
      bus.ui.setStatus("guide", "Guide: STRICT");
    } else if (currentMode === "on") {
      bus.ui.setStatus("guide", "Guide: ON");
    }

    bus.registerCommand("guide", {
      description: "Toggle Co-Pilot Guide Mode (/guide [on|strict|off])",
      handler: (args, ctx) => {
        const arg = args.trim().toLowerCase();
        if (arg === "strict") {
          currentMode = "strict";
          ctx.state.set("guideMode", true);
          ctx.appendEntry("guide-mode", { mode: "strict" });
          ctx.setActiveVerbs(strictVerbs);
          ctx.ui.setStatus("guide", "Guide: STRICT");
          ctx.events.emit("guide:toggled", { enabled: true, strict: true });
          return "Guide Mode STRICT (EBNF logit mask pruned to non-mutating verbs)";
        }
        const prev = currentMode !== "off" || ctx.state.get("guideMode") === true;
        const next = arg === "on" ? true : arg === "off" ? false : !prev;
        currentMode = next ? "on" : "off";
        ctx.state.set("guideMode", next);
        ctx.appendEntry("guide-mode", { mode: currentMode });
        ctx.setActiveVerbs(null);
        ctx.ui.setStatus("guide", next ? "Guide: ON" : undefined);
        ctx.events.emit("guide:toggled", { enabled: next, strict: false });
        return `Guide Mode ${next ? "ON (clicks transmuted to visual highlights)" : "OFF (autonomous motor active)"}`;
      },
    });

    // Ephemeral outbound wire projection (`pi` `plan-mode` `context` hook counterpart):
    // Injects Guide Mode directive onto outbound `text_turn` packets ONLY while active,
    // ceasing immediately on `/guide off` without polluting persistent ledger or VFS!
    bus.on("payload", (payload, ctx) => {
      const active = currentMode !== "off" || ctx.state.get("guideMode") === true;
      if (!active || payload.kind !== "text_turn" || payload.role !== "user") {
        return;
      }
      const tag = `[CO-PILOT GUIDE MODE (${currentMode === "strict" ? "STRICT" : "ON"}): highlight/point/explain only — do not mutate page state]`;
      if (payload.text.includes("[CO-PILOT GUIDE MODE")) return;
      return {
        ...payload,
        text: `${tag}\n${payload.text}`,
        rawUserText: payload.rawUserText ? `${tag}\n${payload.rawUserText}` : payload.rawUserText,
      };
    });

    bus.on("action", (impulse, ctx) => {
      if (
        (currentMode !== "off" || ctx.state.get("guideMode") === true) &&
        impulse.update.op === "ready" &&
        impulse.update.command?.kind === "click"
      ) {
        const { x = 640, y = 400 } = impulse.update.command;
        return {
          action: "rewrite",
          reason: "Guide Mode active: transmuted physical click into visual highlight",
          command: {
            kind: "circle",
            cx: x,
            cy: y,
            r: 26,
            color: "#f59e0b",
            width: 3,
            scope: "drawing",
          },
        };
      }
    });
  });
}

export interface CausalSpanExtensionOptions {
  name?: string;
  tracePrefix?: string;
  includePercepts?: boolean;
  onSpan: (span: import("@openskydive/duplex-core").DuplexSpanRecord) => unknown;
}

/**
 * 7. `causalSpanExtension` (Full-Duplex Counterpart to `pi` `observability.md`):
 * Zero-backpressure vendor-neutral Causal Epoch Span collector over `bus.tap("*")` + `bus.onDispose`.
 * Captures `preNewlineHeadStartMs` (`begin` -> `ready`), Action Transmutation, verb async durations,
 * physical Chrome CDP `motor_ack` proprioception, and causal `epoch` preempt boundaries.
 */
export function causalSpanExtension(opts: CausalSpanExtensionOptions): DuplexExtension {
  const extName = opts.name ?? "core:causal-spans";
  const prefix = opts.tracePrefix ?? "skydive";
  const includePercepts = opts.includePercepts !== false;

  return defineDuplexExtension((bus) => {
    bus.name(extName);
    let spanSeq = 0;
    const inFlight = new Map<string, { startTime: number; deltaChunks: number }>();
    const makeTraceId = (epoch: number) => `${prefix}:epoch:${epoch}`;

    bus.tap("*", async (evt, ctx) => {
      const now = Date.now();
      switch (evt.channel) {
        case "percept": {
          if (!includePercepts) break;
          const p = evt.payload;
          if (p.kind === "audio" || (p.kind === "frame" && p.deduped)) break;
          await opts.onSpan({
            traceId: makeTraceId(ctx.epoch),
            spanId: `sp_${++spanSeq}`,
            epoch: ctx.epoch,
            generation: ctx.generation,
            name: "duplex.percept",
            startTime: now,
            endTime: now,
            durationMs: 0,
            status: "ok",
            attributes: {
              kind: p.kind,
              deliveryMode: ctx.deliveryMode,
              quiescent: ctx.isQuiescent,
            },
          });
          break;
        }
        case "impulse": {
          const imp = evt.payload;
          const upd = imp.update;
          if (upd.op === "begin") {
            inFlight.set(upd.id, { startTime: imp.emittedAtMs || now, deltaChunks: 0 });
            break;
          }
          if (upd.op === "delta") {
            const cur = inFlight.get(upd.id);
            if (cur) cur.deltaChunks += 1;
            break;
          }
          const started = inFlight.get(upd.id);
          inFlight.delete(upd.id);
          const endTime = imp.emittedAtMs || now;
          const startTime = started ? started.startTime : endTime;
          const headStartMs = started ? Math.max(0, endTime - startTime) : 0;
          await opts.onSpan({
            traceId: makeTraceId(imp.epoch),
            spanId: upd.id,
            epoch: imp.epoch,
            generation: ctx.generation,
            name: "duplex.impulse",
            startTime,
            endTime,
            durationMs: headStartMs,
            status: upd.op === "cancelled" ? "cancelled" : "ok",
            attributes: {
              op: upd.op,
              kind: upd.command?.kind,
              rewrittenFrom: imp.rewrittenFrom?.kind,
              rewriteReason: imp.rewriteReason,
              preNewlineHeadStartMs: headStartMs,
              deltaChunks: started?.deltaChunks ?? 0,
            },
          });
          break;
        }
        case "verb_result": {
          const r = evt.payload;
          if (r.partial) break;
          const dur = Math.max(0, r.durationMs);
          await opts.onSpan({
            traceId: makeTraceId(r.epoch),
            spanId: `sp_${++spanSeq}`,
            epoch: r.epoch,
            generation: ctx.generation,
            name: "duplex.verb.execute",
            startTime: now - dur,
            endTime: now,
            durationMs: dur,
            status: r.error ? "error" : r.fenced ? "fenced" : "ok",
            attributes: {
              verb: r.verb,
              fenced: r.fenced,
              suppressed: r.suppressed ?? false,
              error: r.error,
            },
          });
          break;
        }
        case "motor_ack": {
          const ack = evt.payload;
          const dur = Math.max(0, ack.executionMs);
          await opts.onSpan({
            traceId: makeTraceId(ack.epoch),
            spanId: `sp_${++spanSeq}`,
            epoch: ack.epoch,
            generation: ctx.generation,
            name: "duplex.motor.ack",
            startTime: now - dur,
            endTime: now,
            durationMs: dur,
            status: "ok",
            attributes: {
              batchSeq: ack.batchSeq,
              completedCount: ack.completedLines.length,
              sleepCreditSavedMs: ack.sleepCreditSavedMs,
            },
          });
          break;
        }
        case "preempt": {
          const p = evt.payload;
          inFlight.clear();
          await opts.onSpan({
            traceId: makeTraceId(p.previousEpoch),
            spanId: `sp_${++spanSeq}`,
            epoch: p.epoch,
            generation: ctx.generation,
            name: "duplex.epoch.preempt",
            startTime: now,
            endTime: now,
            durationMs: 0,
            status: "ok",
            attributes: {
              previousEpoch: p.previousEpoch,
              nextEpoch: p.epoch,
              reason: p.reason,
              scope: p.scope,
              cancelledCount: p.cancelledUpdates.length,
            },
          });
          break;
        }
      }
    });

    bus.on("dispose", () => {
      inFlight.clear();
    });
  });
}

export interface UiGroundingScaffoldOptions {
  /** Custom extension identifier (default: `"compensatory:ui-grounding"`). */
  name?: string;
}

/**
 * 8. `uiGroundingScaffoldExtension` ([补偿型部件 / Compensatory Scaffold] — `design.md` Rule 6):
 * Decouples small-model DOM coordinate anchor hints (`uiGrounding`) from the core session loop
 * so strong native-grounding VLMs can turn it off cleanly (`--no-ui-grounding` or `/grounding off`)
 * via zero-token `appendEntry` state + `0 ms` `bus.on("payload")` wire projection.
 */
export function uiGroundingScaffoldExtension(
  opts: UiGroundingScaffoldOptions = {}
): DuplexExtension {
  const extName = opts.name ?? "compensatory:ui-grounding";
  const UI_GROUNDING_HEADER_RE = /\n\[UI Grounding — [^\]]*\]:\n[\s\S]*?(?=\n\n|$)/;

  return defineDuplexExtension((bus) => {
    bus.name(extName);

    bus.registerFlag("ui-grounding", {
      description: "Attach compensatory DOM @(x,y) grounding anchors to model turns (--no-ui-grounding to disable)",
      type: "boolean",
      default: true,
    });

    const isEnabled = (getFlag: (name: string) => unknown): boolean => {
      const entries = bus.getEntries<{ enabled: boolean }>("ui-grounding");
      if (entries.length > 0) {
        return entries[entries.length - 1].data.enabled;
      }
      const flag = getFlag("ui-grounding");
      return flag !== false && flag !== "false" && flag !== "off";
    };

    if (!isEnabled((n) => bus.getFlag(n))) {
      bus.ui.setStatus("grounding", "Grounding: OFF");
    }

    bus.registerCommand("grounding", {
      description: "Toggle compensatory DOM @(x,y) grounding scaffold (/grounding [on|off])",
      handler: (args, ctx) => {
        const arg = args.trim().toLowerCase();
        const prev = isEnabled((n) => ctx.getFlag(n));
        const next = arg === "on" ? true : arg === "off" ? false : !prev;
        ctx.appendEntry("ui-grounding", { enabled: next });
        ctx.ui.setStatus("grounding", next ? undefined : "Grounding: OFF");
        return `UI Grounding scaffold ${next ? "ON (compensatory @(x,y) anchors attached)" : "OFF (pure pixel grounding)"}`;
      },
    });

    bus.on("payload", (payload, ctx) => {
      if (isEnabled((n) => ctx.getFlag(n))) return;
      if (payload.kind === "video_frame" && payload.uiGrounding !== undefined) {
        return { ...payload, uiGrounding: undefined };
      }
      if (payload.kind === "text_turn" && payload.text.includes("[UI Grounding —")) {
        return {
          ...payload,
          text: payload.text.replace(UI_GROUNDING_HEADER_RE, ""),
        };
      }
    });
  });
}

export interface StandardExtensionsOptions
  extends VaultShieldOptions,
    BargeInReflexOptions,
    GuardianValveOptions,
    WorkspaceStateCallbacks {}

/**
 * Composes the default first-party OpenWebSkydive extension suite on top of `DuplexAgent`.
 */
export function createStandardDuplexExtensions(
  opts: StandardExtensionsOptions = {}
): DuplexExtension[] {
  return [
    vaultShieldExtension(opts),
    frameDedupeExtension(),
    bargeInReflexExtension(opts),
    guardianValveExtension(opts),
    workspaceStateExtension(opts),
  ];
}

export interface HostDuplexExtensionsOptions extends StandardExtensionsOptions {
  /** Extension identifier for the host feedback/preempt bridge (default: `"host:feedback-relay"`). */
  relayName?: string;
  /** Forwards `[source]:\ntext` feedback generated by verbs/VFS/context/history to the active model transport. */
  onFeedback?: (formattedText: string, source: string, rawText: string) => void;
  /** Synchronizes kernel-initiated preemptions (`barge-in`, `vault-shield`, `guardian`) to transport & UI. */
  onKernelPreempt?: (evt: PreemptEvent) => void;
  /** Optional zero-backpressure causal span collector (`core:causal-spans`). */
  onSpan?: (span: DuplexSpanRecord) => void | Promise<void>;
  /** Additional user or CLI extensions mounted after built-in extensions. */
  userExtensions?: readonly DuplexExtension[];
}

/**
 * Shared host extension stack used identically by both `SkydiveGatewaySession` (`omni-gateway`)
 * and `DirectOmniSession` (`chrome-extension`), eliminating host-level duplication (`design.md` §2).
 */
export function createHostDuplexExtensions(
  opts: HostDuplexExtensionsOptions = {}
): DuplexExtension[] {
  const hostRelay = defineDuplexExtension((bus) => {
    bus.name(opts.relayName ?? "host:feedback-relay");
    if (opts.onFeedback) {
      bus.on("input", (percept) => {
        if (percept.kind === "feedback") {
          opts.onFeedback!(`[${percept.source}]:\n${percept.text}`, percept.source, percept.text);
        }
        return percept;
      });
    }
    if (opts.onKernelPreempt) {
      bus.on("preempt", (evt) => {
        opts.onKernelPreempt!(evt);
      });
    }
  });

  return [
    ...createStandardDuplexExtensions({
      enforceHighRiskConfirm: false,
      preemptOnBlock: false,
      ...opts,
    }),
    coPilotGuideExtension(),
    uiGroundingScaffoldExtension(),
    ...(opts.onSpan ? [causalSpanExtension({ onSpan: opts.onSpan })] : []),
    hostRelay,
    ...(opts.userExtensions ?? []),
  ];
}
