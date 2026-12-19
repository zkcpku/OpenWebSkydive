import {
  createCausalSpanExtension,
  type DuplexSpanRecord,
} from "@openskydive/duplex-core";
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
 * 1. `vaultShieldExtension` (`pi.on("percept")` Filter):
 * Blocks password vaults (`1Password`, `Bitwarden`, `chrome://settings/passwords`)
 * and incognito tabs in `< 0.02 ms` on the afferent stream, preempting in-flight actions.
 */
export function vaultShieldExtension(opts: VaultShieldOptions = {}): DuplexExtension {
  return defineDuplexExtension((pi) => {
    pi.name("core:vault-shield");
    pi.on("percept", (percept, ctx) => {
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
 * 2. `frameDedupeExtension` (`pi.on("percept")` Filter):
 * Computes O(1) strided FNV-1a fingerprints on incoming video frames, marking
 * static frames `deduped: true` so ViT encoders skip redundant prefill while
 * still advancing `captureTs` & preserving SPA `url` / `uiGrounding` changes.
 */
export function frameDedupeExtension(): DuplexExtension {
  return defineDuplexExtension((pi) => {
    pi.name("core:frame-dedupe");
    let lastFingerprint = 0;
    let lastUrl: string | undefined;
    let lastUiGrounding: string | undefined;

    pi.on("percept", (percept, ctx) => {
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
 * 3. `bargeInReflexExtension` (`pi.on("percept")` Reflex Arc):
 * Zero-RTT spoken interruption reflex: detects semantic abort phrases
 * (`"不对"`, `"停一下"`, `"算了"`, `"stop"`, `"cancel"`) on the incoming transcript
 * stream and triggers `0 ms` causal epoch preemption without waiting for the model.
 */
export function bargeInReflexExtension(opts: BargeInReflexOptions = {}): DuplexExtension {
  return defineDuplexExtension((pi) => {
    pi.name("core:barge-in-reflex");
    pi.on("percept", (percept, ctx) => {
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
 * 4. `guardianValveExtension` (`pi.on("before_action")` Fail-Closed Synchronous Valve):
 * - Malicious prompt-injection payloads (`javascript:`, query credential exfil, `curl | sh`)
 *   are synchronously blocked (`< 0.05 ms`).
 * - Unconfirmed clicks during high-risk intent (`删除/支付/转账/delete/pay`) can be
 *   synchronously transmuted into temporal `confirm MS X,Y : reason` gates.
 */
export function guardianValveExtension(opts: GuardianValveOptions = {}): DuplexExtension {
  const confirmMs = opts.defaultConfirmDurationMs ?? 5000;
  const enforceHighRisk = opts.enforceHighRiskConfirm !== false;
  const preemptOnBlock = opts.preemptOnBlock !== false;

  return defineDuplexExtension((pi) => {
    pi.name("core:guardian-valve");
    pi.on("before_action", (impulse, ctx) => {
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
 * 5. `workspaceStateExtension` (Session Commands & Post-Commit State Sync):
 * Host-memory DSL effects (`task`, `stop`, `vfs`, `vfs_patch`, `context`, `history`)
 * execute inside `DuplexAgent` AFTER all `before_action` policy gates approve; this
 * extension relays UI/Gateway state updates and registers `/compact`, `/followup`, and `/co`.
 */
export function workspaceStateExtension(cb: WorkspaceStateCallbacks = {}): DuplexExtension {
  const summarizeVfs = (vfs: {
    list: (prefix?: string) => Array<{ path: string; content: string; revision: number }>;
  }) =>
    vfs.list().map((f) => ({
      path: f.path,
      revision: f.revision,
      preview: f.content.slice(0, 120),
    }));

  return defineDuplexExtension((pi) => {
    pi.name("core:workspace-state");
    let lastSyncedMutations = -1;

    const syncVfsIfChanged = (vfs: {
      mutationCount: number;
      list: (prefix?: string) => Array<{ path: string; content: string; revision: number }>;
    }) => {
      if (lastSyncedMutations === -1) {
        lastSyncedMutations = vfs.mutationCount;
        return;
      }
      if (vfs.mutationCount !== lastSyncedMutations) {
        lastSyncedMutations = vfs.mutationCount;
        cb.onVfsUpdated?.(summarizeVfs(vfs));
      }
    };

    pi.on("session_start", (_evt, ctx) => {
      lastSyncedMutations = ctx.vfs.mutationCount;
    });

    pi.events.on<SpokenTaskState>("task:updated", (task) => {
      cb.onTaskUpdated?.(task);
    });
    pi.events.on<{ fromAlias: string; task: SpokenTaskState }>("task:promoted", ({ task }) => {
      cb.onTaskUpdated?.(task);
    });

    pi.observe("state_updated", (_evt, ctx) => {
      lastSyncedMutations = ctx.vfs.mutationCount;
      cb.onVfsUpdated?.(summarizeVfs(ctx.vfs));
    });
    pi.observe("window_compact", (evt, ctx) => {
      cb.onContextCompacted?.(evt.newWindowId, ctx.ledger.usedPercent, evt.tokenPosition);
    });
    pi.observe("percept", (_evt, ctx) => {
      syncVfsIfChanged(ctx.vfs);
    });
    pi.observe("tool_result", (evt, ctx) => {
      if (!evt.fenced) {
        syncVfsIfChanged(ctx.vfs);
      }
    });

    pi.registerCommand("compact", {
      description: "Compact rolling context window without stalling live stream (/compact [focus])",
      handler: (args, ctx) => {
        const snap = ctx.compactWindow(args.trim() || undefined);
        return `Window #${snap.previousWindowId} -> #${snap.newWindowId} compacted`;
      },
    });

    pi.registerCommand("followup", {
      description:
        "Queue a quiescent follow-up instruction without interrupting current stream (/followup <text>)",
      handler: (args, ctx) => {
        const text = args.trim();
        if (!text) return "Usage: /followup <instruction>";
        const res = ctx.followUp(text);
        return res.queued
          ? `Follow-up queued (epoch #${res.epoch}): "${text}"`
          : `Follow-up delivered immediately (quiescent, epoch #${res.epoch}): "${text}"`;
      },
    });

    pi.registerCommand("co", {
      description:
        "Inject simultaneous co-speech instruction without preempting active stream (/co <text>)",
      handler: (args, ctx) => {
        const text = args.trim();
        if (!text) return "Usage: /co <instruction>";
        const res = ctx.coSpeak(text);
        return res.accepted
          ? `Co-speech delivered simultaneously (epoch #${res.epoch}, zero preempt): "${text}"`
          : `Co-speech dropped (${res.droppedBy ?? "filtered"}, epoch #${res.epoch})`;
      },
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
 *   - `/guide strict`: Scoped Composable `VerbMask` (`pi.setVerbMask({ allowOnly })`) pruning EBNF & stream.
 *   - `/guide off`: Restores full autonomous motor vocabulary without clobbering other extensions' masks!
 */
export function coPilotGuideExtension(opts: CoPilotGuideOptions = {}): DuplexExtension {
  const extName = opts.name ?? "core:co-pilot-guide";
  const strictVerbs = opts.strictVerbs ?? ["move", "scroll", "draw", "say", "idle", "pin"];

  return defineDuplexExtension((pi) => {
    pi.name(extName);
    let currentMode: "off" | "on" | "strict" = "off";

    pi.registerFlag("guide", {
      description: "Start in Co-Pilot Guide Mode (--guide, --guide=strict, or --guide=off)",
      type: "boolean",
      default: false,
    });

    const flagVal = pi.getFlag("guide");
    if (flagVal === "strict") {
      currentMode = "strict";
    } else if (flagVal === true || flagVal === "on") {
      currentMode = "on";
    }

    const history = pi.getEntries<{ mode: "off" | "on" | "strict" }>("guide-mode");
    if (history.length > 0) {
      currentMode = history[history.length - 1].data.mode;
    }

    if (currentMode === "strict") {
      pi.setVerbMask({ allowOnly: strictVerbs });
      pi.ui.setStatus("guide", "Guide: STRICT");
    } else if (currentMode === "on") {
      pi.ui.setStatus("guide", "Guide: ON");
    }

    pi.registerCommand("guide", {
      description: "Toggle Co-Pilot Guide Mode (/guide [on|strict|off])",
      handler: (args, ctx) => {
        const arg = args.trim().toLowerCase();
        if (arg === "strict") {
          currentMode = "strict";
          ctx.state.set("guideMode", true);
          ctx.appendEntry("guide-mode", { mode: "strict" });
          ctx.setVerbMask({ allowOnly: strictVerbs });
          ctx.ui.setStatus("guide", "Guide: STRICT");
          ctx.events.emit("guide:toggled", { enabled: true, strict: true });
          return "Guide Mode STRICT (EBNF logit mask pruned to non-mutating verbs)";
        }
        const prev = currentMode !== "off" || ctx.state.get("guideMode") === true;
        const next = arg === "on" ? true : arg === "off" ? false : !prev;
        currentMode = next ? "on" : "off";
        ctx.state.set("guideMode", next);
        ctx.appendEntry("guide-mode", { mode: currentMode });
        ctx.setVerbMask(null);
        ctx.ui.setStatus("guide", next ? "Guide: ON" : undefined);
        ctx.events.emit("guide:toggled", { enabled: next, strict: false });
        return `Guide Mode ${next ? "ON (clicks transmuted to visual highlights)" : "OFF (autonomous motor active)"}`;
      },
    });

    pi.on("transform_outbound", (payload, ctx) => {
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

    pi.on("before_action", (impulse, ctx) => {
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

export interface BrowserCausalSpanExtensionOptions {
  name?: string;
  tracePrefix?: string;
  includePercepts?: boolean;
  onSpan: (span: DuplexSpanRecord) => unknown;
}

/**
 * 7. `causalSpanExtension`:
 * Delegates directly to `@openskydive/duplex-core`'s unified `createCausalSpanExtension`,
 * skipping high-rate ambient 10ms audio packets and static deduped frames.
 */
export function causalSpanExtension(
  opts: BrowserCausalSpanExtensionOptions
): DuplexExtension {
  return createCausalSpanExtension<DuplexExtension>({
    ...opts,
    shouldSkipPercept: (p) =>
      p?.kind === "audio" || (p?.kind === "frame" && Boolean(p.deduped)),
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
 * via zero-token `appendEntry` state + `0 ms` `pi.on("transform_outbound")` wire projection.
 */
export function uiGroundingScaffoldExtension(
  opts: UiGroundingScaffoldOptions = {}
): DuplexExtension {
  const extName = opts.name ?? "compensatory:ui-grounding";
  const UI_GROUNDING_HEADER_RE = /\n?\[UI Grounding — [^\]]*\]:\n[\s\S]*?(?=\n\n|$)/;

  return defineDuplexExtension((pi) => {
    pi.name(extName);

    pi.registerFlag("ui-grounding", {
      description:
        "Attach compensatory DOM @(x,y) grounding anchors to model turns (--no-ui-grounding to disable)",
      type: "boolean",
      default: true,
    });

    const isEnabled = (getFlag: (name: string) => unknown): boolean => {
      const entries = pi.getEntries<{ enabled: boolean }>("ui-grounding");
      if (entries.length > 0) {
        return entries[entries.length - 1].data.enabled;
      }
      const flag = getFlag("ui-grounding");
      return flag !== false && flag !== "false" && flag !== "off";
    };

    if (!isEnabled((n) => pi.getFlag(n))) {
      pi.ui.setStatus("grounding", "Grounding: OFF");
    }

    pi.registerCommand("grounding", {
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

    pi.on("transform_outbound", (payload, ctx) => {
      if (isEnabled((n) => ctx.getFlag(n))) return;
      if (payload.kind === "video_frame" && payload.uiGrounding !== undefined) {
        return { ...payload, uiGrounding: undefined };
      }
      if (payload.kind === "text_turn") {
        const hasTextGrounding = payload.text.includes("[UI Grounding —");
        const hasTailGrounding = Boolean(payload.ephemeralTail?.includes("[UI Grounding —"));
        if (!hasTextGrounding && !hasTailGrounding) return;
        return {
          ...payload,
          ...(hasTextGrounding
            ? { text: payload.text.replace(UI_GROUNDING_HEADER_RE, "") }
            : {}),
          ...(hasTailGrounding && payload.ephemeralTail
            ? { ephemeralTail: payload.ephemeralTail.replace(UI_GROUNDING_HEADER_RE, "") }
            : {}),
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
  userExtensions?: ReadonlyArray<DuplexExtension | import("./duplex-agent.js").AsyncDuplexExtension>;
}

/**
 * Shared host extension stack used identically by both `SkydiveGatewaySession` (`omni-gateway`)
 * and `BrowserOmniRuntime` (`chrome-extension`).
 */
export function createHostDuplexExtensions(
  opts: HostDuplexExtensionsOptions = {}
): Array<DuplexExtension | import("./duplex-agent.js").AsyncDuplexExtension> {
  const hostRelay = defineDuplexExtension((pi) => {
    pi.name(opts.relayName ?? "host:feedback-relay");
    if (opts.onFeedback) {
      pi.on("percept", (percept) => {
        if (percept.kind === "feedback") {
          opts.onFeedback!(`[${percept.source}]:\n${percept.text}`, percept.source, percept.text);
        }
        return percept;
      });
    }
    if (opts.onKernelPreempt) {
      pi.on("preempt", (evt) => {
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
