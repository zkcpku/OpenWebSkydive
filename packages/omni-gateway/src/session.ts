import { randomUUID } from "node:crypto";
import type WebSocket from "ws";
import {
  AVASTimingProfiler,
  ContextWindowLedger,
  StreamingDslParser,
  VirtualFileSystem,
  auditCommandForGuardian,
  buildNackRecoveryPrompt,
  buildSkydiveBrowserSystemPrompt,
  checkForbiddenTarget,
  computeFastFrameFingerprint,
  formatPromptMetadata,
  scaleUiGroundingCoords,
  type ClientToGatewayEvent,
  type CommandStreamUpdate,
  type GatewayToClientEvent,
  type OmniSessionConfig,
  type SpokenTaskState,
} from "@openskydive/protocol";
import type { OmniRealtimeAdapter, VideoFramePacket } from "./providers/types.js";
import { VllmOmniDuplexAdapter } from "./providers/vllm-omni-duplex.js";
import { DashScopeOmniAdapter } from "./providers/dashscope-omni.js";
import { GeminiLiveAdapter } from "./providers/gemini-live.js";
import { OpenAICompatSseAdapter } from "./providers/openai-compat-sse.js";
import { MockOmniAdapter } from "./providers/mock-omni.js";

const HIGH_RISK_KEYWORDS = /(delete|remove|pay|transfer|purchase|checkout|wipe|转账|支付|删除|注销)/i;

/**
 * Stateful `Open-IAPI` Session Coordinator (`SkydiveGatewaySession`):
 * - Enforces Skydive System Prompt, per-frame `PromptMetadata`, & forbidden target shield
 * - Runs 4-stage `StreamingDslParser` (`begin -> delta -> ready -> cancelled`)
 * - Maintains `VirtualFileSystem` (`memory.md`, `v1/notes.md`, `*** Begin Patch`)
 * - Maintains `ContextWindowLedger` (1D `tokenPosition`, `NACK` tail truncation, `contextResetPercent` compaction)
 * - Coordinates `SpokenTaskAlias` (`v1`, `v2`) & dual-stage safety guardrail
 */
export class SkydiveGatewaySession {
  readonly id = `sd_${randomUUID().slice(0, 12)}`;
  private ws: WebSocket;
  private adapter: OmniRealtimeAdapter | null = null;
  private parser: StreamingDslParser | null = null;
  private vfs = new VirtualFileSystem();
  private ledger = new ContextWindowLedger({ maxWindowTokens: 16_384, contextResetPercent: 0.8 });
  private timing = new AVASTimingProfiler();
  private lastFrameFingerprint = 0;
  private config: OmniSessionConfig | null = null;
  private latestFrame: (VideoFramePacket & { incognito?: boolean; openTabs?: any[] }) | null = null;
  private sessionStartWallMs = Date.now();
  private batchSeq = 0;
  private preemptSequence = 0;
  private tokenOffset = 0;
  private recentConfirmedLines: string[] = [];
  private heldModifiers: string[] = [];
  private activeTasks = new Map<string, SpokenTaskState>();
  private currentTurnAssistantText = "";
  private turnStartWallMs = 0;
  private reportedTurnTtft = false;
  private pendingBatchWaiters = new Map<
    number,
    (res: { completedLines: string[]; executionMs: number; sleepCreditSavedMs: number }) => void
  >();
  private pendingInspectWaiters: Array<(res: { diffMarkdown: string; nodeCount: number }) => void> = [];

  constructor(ws: WebSocket) {
    this.ws = ws;
  }

  private send(event: GatewayToClientEvent): void {
    if (this.ws.readyState === this.ws.OPEN) {
      this.ws.send(JSON.stringify(event));
    }
  }

  private createAdapter(kind: OmniSessionConfig["provider"]): OmniRealtimeAdapter {
    switch (kind) {
      case "vllm-omni-duplex":
        return new VllmOmniDuplexAdapter();
      case "dashscope-omni":
        return new DashScopeOmniAdapter();
      case "gemini-live":
        return new GeminiLiveAdapter();
      case "openai-compat-sse":
        return new OpenAICompatSseAdapter();
      case "mock":
      default:
        return new MockOmniAdapter();
    }
  }

  private buildDynamicMetadataHeader(includeUiGrounding = true): string {
    const header = formatPromptMetadata({
      sessionStartWallMs: this.sessionStartWallMs,
      frameCaptureTs: this.latestFrame?.captureTs ?? Date.now(),
      tabGeneration: this.latestFrame?.tabGeneration ?? 1,
      heldModifiers: this.heldModifiers,
      recentConfirmedCommands: this.recentConfirmedLines,
      activeTasks: Array.from(this.activeTasks.values()),
      openTabs: this.latestFrame?.openTabs,
      windowId: this.ledger.windowId,
      windowUsedPercent: this.ledger.usedPercent,
    });
    if (includeUiGrounding && this.latestFrame?.uiGrounding) {
      const scaled = scaleUiGroundingCoords(
        this.latestFrame.uiGrounding,
        this.config?.coordSpace ?? "pixel",
        this.latestFrame.width,
        this.latestFrame.height
      );
      return `${header}\n[UI Grounding — exact interactive element centers @(x,y)]:\n${scaled}`;
    }
    return header;
  }

  async handleClientEvent(evt: ClientToGatewayEvent): Promise<void> {
    switch (evt.type) {
      case "session.bootstrap": {
        await this.adapter?.close();
        this.config = evt.config;
        this.sessionStartWallMs = Date.now();
        const coordSpace = evt.config.coordSpace ?? "pixel";

        this.parser = new StreamingDslParser({
          idPrefix: "act",
          coordSpace,
          viewportWidth: evt.config.viewportWidth,
          viewportHeight: evt.config.viewportHeight,
          enableLiveTyping: evt.config.instantTyping !== false,
          onThinkingDelta: (delta: string) => {
            this.send({ type: "transcript.delta", role: "thinking", delta });
          },
        });

        const systemPrompt = buildSkydiveBrowserSystemPrompt({
          viewportWidth: evt.config.viewportWidth,
          viewportHeight: evt.config.viewportHeight,
          coordSpace,
          cursorPreset: evt.config.cursorPreset,
          reasoningEffort: evt.config.reasoningEffort,
          vfsMemoryDigest: this.vfs.snapshotDigest(),
          customInstructions: evt.config.customInstructions,
        });

        this.adapter = this.createAdapter(evt.config.provider);
        try {
          const info = await this.adapter.connect(evt.config, systemPrompt, {
            onTokenDelta: (delta, groundingTs) => this.onModelTokenDelta(delta, groundingTs),
            onAudioOutputDelta: (pcm16Base64, sampleRate) =>
              this.send({ type: "audio.output.delta", pcm16Base64, sampleRate }),
            onAudioOutputClear: () => this.send({ type: "audio.output.clear" }),
            onUserTranscriptDelta: (delta) =>
              this.send({ type: "transcript.delta", role: "user", delta }),
            onTurnCompleted: () => this.onModelTurnCompleted(),
            onServerInterjection: (reason) => this.preemptInFlight(reason),
            onError: (code, message) => this.send({ type: "error", code, message }),
          });

          this.send({
            type: "session.created",
            sessionId: this.id,
            provider: evt.config.provider,
            model: info.model,
            capabilities: {
              nativeFullDuplex: info.nativeFullDuplex,
              liveTyping: evt.config.instantTyping !== false,
              videoInterleaved: info.videoInterleaved,
              guidedGrammar: Boolean(evt.config.strictGrammar),
            },
          });
          this.broadcastVfsSnapshot();
        } catch (err: any) {
          this.send({
            type: "error",
            code: "bootstrap_failed",
            message: String(err?.message ?? err),
          });
        }
        break;
      }

      case "media.video.frame": {
        // Forbidden password vault & private browsing shield
        const shield = checkForbiddenTarget({
          url: evt.url,
          title: evt.title,
          incognito: evt.incognito,
        });
        if (shield.forbidden) {
          this.preemptInFlight("forbidden_target_shield");
          this.send({
            type: "error",
            code: "forbidden_target_shielded",
            message: shield.reason ?? "Sensitive page shielded",
          });
          return;
        }

        const fp = computeFastFrameFingerprint(evt.jpegBase64);
        const deduped = fp !== 0 && fp === this.lastFrameFingerprint;
        this.lastFrameFingerprint = fp;
        this.timing.onFrameCaptured(deduped, Date.now() - evt.captureTs);

        this.latestFrame = evt;
        this.parser?.updateContext({
          viewportWidth: evt.width,
          viewportHeight: evt.height,
        });
        if (!deduped) {
          this.adapter?.pushVideoFrame(evt);
        }
        break;
      }

      case "media.audio.append": {
        if (this.turnStartWallMs === 0 && evt.rms > 0.02) {
          this.turnStartWallMs = Date.now();
          this.reportedTurnTtft = false;
          this.timing.onUserSubmit(this.turnStartWallMs);
        }
        this.ledger.appendMediaSpan(undefined, 1);
        this.adapter?.pushAudioChunk(evt);
        break;
      }

      case "media.audio.commit": {
        this.turnStartWallMs = Date.now();
        this.reportedTurnTtft = false;
        this.timing.onUserSubmit(this.turnStartWallMs);
        this.ledger.appendMediaSpan(this.latestFrame?.frameSeq, 10);
        this.checkAutoWindowCompaction();
        this.adapter?.commitAudio();
        break;
      }

      case "audio_clear": {
        this.preemptInFlight("audio_clear");
        break;
      }

      case "input.text.steering": {
        this.preemptInFlight("user_steering");
        this.turnStartWallMs = Date.now();
        this.reportedTurnTtft = false;
        this.timing.onUserSubmit(this.turnStartWallMs);
        this.timing.onInputAccepted();
        this.send({ type: "transcript.delta", role: "user", delta: evt.text });
        this.ledger.appendText("user_text", evt.text);
        this.checkAutoWindowCompaction();

        const enriched = `${this.buildDynamicMetadataHeader()}\n\nUser request:\n${evt.text}`;
        this.adapter?.pushTextTurn(enriched, "user");
        break;
      }

      case "computer.command.results": {
        this.heldModifiers = evt.heldModifiers;
        const batchWaiter = this.pendingBatchWaiters.get(evt.batchSeq);
        if (batchWaiter) {
          this.pendingBatchWaiters.delete(evt.batchSeq);
          batchWaiter({
            completedLines: evt.completedLines,
            executionMs: evt.executionMs,
            sleepCreditSavedMs: evt.sleepCreditSavedMs,
          });
        }
        this.timing.onBatchExecuted({
          actionCount: evt.completedLines.length,
          readyToStartMs: 1,
          executionMs: evt.executionMs,
          sleepCreditSavedMs: evt.sleepCreditSavedMs,
        });
        if (evt.completedLines.length > 0) {
          this.recentConfirmedLines.push(...evt.completedLines);
          if (this.recentConfirmedLines.length > 16) {
            this.recentConfirmedLines.splice(0, this.recentConfirmedLines.length - 16);
          }
        }
        break;
      }

      case "computer.input.nack": {
        this.preemptInFlight(`nack_${evt.scope}`);
        this.heldModifiers = [];
        const confirmedPrefix = this.recentConfirmedLines.slice(-4).join("\n");
        this.ledger.truncateLatestAssistantTail(confirmedPrefix);
        const recoveryPrompt = buildNackRecoveryPrompt(
          evt.scope,
          evt.retiredFrameTs,
          evt.reason
        );
        this.ledger.appendText("nack_receipt", recoveryPrompt);
        this.adapter?.pushTextTurn(
          `${this.buildDynamicMetadataHeader()}\n\n${recoveryPrompt}`,
          "feedback"
        );
        break;
      }

      case "annotations.clear": {
        this.adapter?.pushTextTurn(
          `User cleared desktop shapes, labels and ink. Tools reset. Start with absolute coordinates.`,
          "feedback"
        );
        break;
      }

      case "tool.inspect.result": {
        if (this.pendingInspectWaiters.length > 0) {
          const waiter = this.pendingInspectWaiters.shift()!;
          waiter({ diffMarkdown: evt.diffMarkdown, nodeCount: evt.nodeCount });
          break;
        }
        this.turnStartWallMs = Date.now();
        this.reportedTurnTtft = false;
        this.ledger.appendText("ax_inspect", evt.diffMarkdown);
        this.adapter?.pushTextTurn(
          `${this.buildDynamicMetadataHeader()}\n\n[inspect AXTree (${evt.nodeCount} nodes)]:\n${evt.diffMarkdown}`,
          "feedback"
        );
        break;
      }

      case "session.stop": {
        this.preemptInFlight("session_stopped");
        break;
      }
    }
  }

  private checkAutoWindowCompaction(customSummary?: string): void {
    if (!customSummary && !this.ledger.shouldAutoReset()) return;
    const summary = this.ledger.resetWindow(customSummary);
    this.send({
      type: "context.window.updated",
      windowId: summary.newWindowId,
      usedPercent: this.ledger.usedPercent,
      tokenPosition: this.ledger.tokenPosition,
      resetTriggered: true,
    });
  }

  private broadcastVfsSnapshot(): void {
    this.send({
      type: "vfs.updated",
      files: this.vfs.list().map((f) => ({
        path: f.path,
        revision: f.revision,
        preview: f.content.slice(0, 300),
      })),
    });
  }

  private preemptInFlight(reason: string): void {
    this.preemptSequence += 1;
    this.adapter?.interrupt(reason);
    this.send({ type: "audio.output.clear" });
    const frameTs = this.latestFrame?.captureTs ?? Date.now();
    const tabGen = this.latestFrame?.tabGeneration ?? 1;
    const cancelled = this.parser?.cancelInFlight(reason, frameTs, tabGen) ?? [];
    // Also cancel any active ClickPausePill `confirm` countdown ring on the client!
    cancelled.push({
      id: `preempt_confirm_${this.preemptSequence}`,
      op: "ready",
      rawLine: "confirm.cancel",
      command: { kind: "confirm_cancel", scope: "passive" },
      inputFrameCaptureTs: frameTs,
      tabGeneration: tabGen,
    });
    this.emitCommandUpdates(cancelled);
    this.send({
      type: "frame.telemetry",
      captureTs: frameTs,
      preemptSequence: this.preemptSequence,
      tokenOffset: this.tokenOffset,
      windowId: this.ledger.windowId,
      windowUsedPercent: this.ledger.usedPercent,
      providerMode: this.config?.provider ?? "mock",
      timing: this.timing.snapshot(),
    });
  }

  private onModelTokenDelta(delta: string, groundingFrameTs?: number): void {
    if (!this.parser) return;
    this.tokenOffset += Buffer.byteLength(delta, "utf8");
    this.currentTurnAssistantText += delta;

    const captureTs = groundingFrameTs ?? this.latestFrame?.captureTs ?? Date.now();
    const tabGen = this.latestFrame?.tabGeneration ?? 1;
    this.timing.onTokenDelta();

    if (!this.reportedTurnTtft && this.turnStartWallMs > 0) {
      this.reportedTurnTtft = true;
      this.send({
        type: "frame.telemetry",
        captureTs,
        ttftMs: Date.now() - this.turnStartWallMs,
        preemptSequence: this.preemptSequence,
        tokenOffset: this.tokenOffset,
        windowId: this.ledger.windowId,
        windowUsedPercent: this.ledger.usedPercent,
        providerMode: this.config?.provider ?? "mock",
        timing: this.timing.snapshot(),
      });
    }

    const updates = this.parser.feed(delta, captureTs, tabGen);
    for (const u of updates) {
      if (u.op === "begin") this.timing.onSpeculativeBegin();
      if (u.op === "ready") this.timing.onCommandReady(captureTs);
    }
    if (updates.length > 0) {
      this.processAndDispatchUpdates(updates);
    }
  }

  private onModelTurnCompleted(): void {
    if (!this.parser) return;
    const captureTs = this.latestFrame?.captureTs ?? Date.now();
    const tabGen = this.latestFrame?.tabGeneration ?? 1;
    const tail = this.parser.flush(captureTs, tabGen);
    if (tail.length > 0) {
      this.processAndDispatchUpdates(tail);
    }
    if (this.currentTurnAssistantText.trim()) {
      this.ledger.appendText("assistant_dsl", this.currentTurnAssistantText);
      this.currentTurnAssistantText = "";
      this.send({
        type: "context.window.updated",
        windowId: this.ledger.windowId,
        usedPercent: this.ledger.usedPercent,
        tokenPosition: this.ledger.tokenPosition,
      });
    }
    this.turnStartWallMs = 0;
  }

  private processAndDispatchUpdates(updates: CommandStreamUpdate[]): void {
    const outbound: CommandStreamUpdate[] = [];

    for (const upd of updates) {
      if (upd.op === "ready" && upd.command) {
        const cmd = upd.command;
        if (cmd.kind === "idle") {
          continue;
        }
        if (cmd.kind === "task") {
          const existing = this.activeTasks.get(cmd.alias);
          const status: SpokenTaskState["status"] =
            cmd.op === "finish"
              ? "completed"
              : cmd.op === "dismiss"
              ? "cancelled"
              : cmd.op === "queue"
              ? "queued"
              : cmd.op === "title"
              ? existing?.status ?? "active"
              : "active";
          const task: SpokenTaskState = {
            alias: cmd.alias,
            summary: cmd.summary ?? existing?.summary ?? cmd.alias,
            status,
            createdAt: existing?.createdAt ?? Date.now(),
          };
          this.activeTasks.set(cmd.alias, task);
          this.send({ type: "computer.label.updated", task });
          continue;
        }
        const guardianProbe = auditCommandForGuardian(cmd);
        if (!guardianProbe.allowed) {
          const checkId = `chk_${upd.id}`;
          this.send({
            type: "computer.safety.started",
            checkId,
            commandId: upd.id,
            reason: guardianProbe.reason ?? "Guardian safety check",
          });
          this.send({
            type: "computer.safety.finished",
            checkId,
            commandId: upd.id,
            outcome: "blocked",
            explanation: guardianProbe.reason,
          });
          continue;
        }
        if (cmd.kind === "vfs") {
          if (cmd.op === "write" && cmd.path && cmd.content !== undefined) {
            this.vfs.write(cmd.path, cmd.content);
            this.broadcastVfsSnapshot();
          } else if (cmd.op === "append" && cmd.path && cmd.content !== undefined) {
            this.vfs.append(cmd.path, cmd.content);
            this.broadcastVfsSnapshot();
          } else if (cmd.op === "read" && cmd.path) {
            const content = this.vfs.read(cmd.path, cmd.offset, cmd.limit);
            this.adapter?.pushTextTurn(`[vfs.read ${cmd.path}]:\n${content}`, "feedback");
          } else if (cmd.op === "search" && cmd.content) {
            const hits = this.vfs.search(cmd.content);
            this.adapter?.pushTextTurn(`[vfs.search "${cmd.content}"]:\n${hits}`, "feedback");
          } else if (cmd.op === "list") {
            const list = this.vfs.list(cmd.path).map((f) => `${f.path} (rev ${f.revision})`).join("\n");
            this.adapter?.pushTextTurn(`[vfs.list]:\n${list}`, "feedback");
          }
          continue;
        }
        if (cmd.kind === "vfs_patch") {
          const patchRes = this.vfs.applyPatch(cmd.patchText);
          this.broadcastVfsSnapshot();
          if (patchRes.errors.length > 0) {
            this.adapter?.pushTextTurn(`[vfs.patch errors]: ${patchRes.errors.join("; ")}`, "feedback");
          }
          continue;
        }
        if (cmd.kind === "context") {
          if (cmd.op === "remaining") {
            this.adapter?.pushTextTurn(
              `[context.remaining]: window=#${this.ledger.windowId}, used=${this.ledger.usedPercent}%, remainingTokens=${this.ledger.remainingTokens}`,
              "feedback"
            );
          } else {
            this.checkAutoWindowCompaction(cmd.summary ?? "Model-initiated context compaction");
          }
          continue;
        }
        if (cmd.kind === "history") {
          const digest =
            cmd.op === "windows"
              ? this.ledger.formatWindowsDigest()
              : this.ledger.formatWindowItems(cmd.windowId);
          this.adapter?.pushTextTurn(`[history.${cmd.op}]:\n${digest}`, "feedback");
          continue;
        }
        if (cmd.kind === "say") {
          this.send({ type: "transcript.delta", role: "assistant", delta: `${cmd.text}\n` });
          continue;
        }
        if (cmd.kind === "stop") {
          for (const task of this.activeTasks.values()) {
            if (task.status === "active") {
              task.status = "completed";
              this.send({ type: "computer.label.updated", task });
            }
          }
        }
        if (
          cmd.kind === "confirm" ||
          (cmd.kind === "text" && HIGH_RISK_KEYWORDS.test(cmd.text))
        ) {
          const checkId = `chk_${upd.id}`;
          this.send({
            type: "computer.safety.started",
            checkId,
            commandId: upd.id,
            reason: cmd.kind === "confirm" ? cmd.reason : "Checking high-sensitivity input",
          });
          this.send({
            type: "computer.safety.finished",
            checkId,
            commandId: upd.id,
            outcome: "allowed",
            explanation: "Guarded by local confirmation countdown ring",
          });
        }
      }
      outbound.push(upd);
    }

    if (outbound.length > 0) {
      this.emitCommandUpdates(outbound);
    }
  }

  private emitCommandUpdates(updates: CommandStreamUpdate[]): void {
    this.batchSeq += 1;
    this.send({
      type: "computer.commands",
      batchSeq: this.batchSeq,
      preemptSequence: this.preemptSequence,
      updates,
    });
  }

  /**
   * Summary snapshot for Midscene-style External Bridge inspection (`GET /api/sessions`).
   */
  getSummary() {
    return {
      sessionId: this.id,
      provider: this.config?.provider ?? "uninitialized",
      url: this.latestFrame?.url ?? "",
      title: this.latestFrame?.title ?? "",
      viewport: {
        width: this.latestFrame?.width ?? this.config?.viewportWidth ?? 1280,
        height: this.latestFrame?.height ?? this.config?.viewportHeight ?? 800,
      },
      windowId: this.ledger.windowId,
      windowUsedPercent: this.ledger.usedPercent,
      timing: this.timing.snapshot(),
    };
  }

  /**
   * Programmatically stream Skydive DSL lines (with Stage-1 Guardian audit & causal frame stamp)
   * directly onto the connected Chrome Extension tab (`AgentOverChromeBridge` equivalent).
   */
  dispatchExternalDsl(dslScript: string): number {
    const externalParser = new StreamingDslParser({
      idPrefix: `bridge_${this.batchSeq + 1}`,
      coordSpace: "pixel",
      viewportWidth: this.latestFrame?.width ?? 1280,
      viewportHeight: this.latestFrame?.height ?? 800,
      enableLiveTyping: true,
    });
    const normalized = dslScript.endsWith("\n") ? dslScript : `${dslScript}\n`;
    const captureTs = Math.max(Date.now(), this.latestFrame?.captureTs ?? 0);
    const tabGen = this.latestFrame?.tabGeneration ?? 1;
    const updates = [
      ...externalParser.feed(normalized, captureTs, tabGen),
      ...externalParser.flush(captureTs, tabGen),
    ];
    if (updates.length > 0) {
      this.processAndDispatchUpdates(updates);
    }
    return updates.filter((u) => u.op === "ready").length;
  }

  /**
   * Programmatically trigger a natural-language Omni turn on the connected Chrome Extension tab.
   */
  async submitExternalPrompt(text: string): Promise<void> {
    await this.handleClientEvent({
      type: "input.text.steering",
      submissionId: `bridge_${Date.now()}`,
      text,
    });
  }

  /**
   * Programmatically preempt any in-flight AI actions and audio output on this session.
   */
  preemptExternal(reason = "external_bridge_preempt"): void {
    this.preemptInFlight(reason);
  }

  /**
   * Dispatches Skydive DSL lines and awaits actual browser execution confirmation (`computer.command.results`).
   */
  async dispatchExternalDslAndWait(
    dslScript: string,
    timeoutMs = 8000
  ): Promise<{ completedLines: string[]; executionMs: number; sleepCreditSavedMs: number }> {
    const targetBatchSeq = this.batchSeq + 1;
    const waitPromise = new Promise<{
      completedLines: string[];
      executionMs: number;
      sleepCreditSavedMs: number;
    }>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingBatchWaiters.delete(targetBatchSeq);
        reject(new Error(`Timed out waiting for Chrome Extension to execute batch #${targetBatchSeq}`));
      }, timeoutMs);
      this.pendingBatchWaiters.set(targetBatchSeq, (res) => {
        clearTimeout(timer);
        resolve(res);
      });
    });

    const readyCount = this.dispatchExternalDsl(dslScript);
    if (readyCount === 0) {
      this.pendingBatchWaiters.delete(targetBatchSeq);
      return { completedLines: [], executionMs: 0, sleepCreditSavedMs: 0 };
    }
    return waitPromise;
  }

  /**
   * Requests a 9-step pruned AXTree snapshot directly from the attached Chrome tab without starting a model turn.
   */
  async inspectExternalAXTree(
    timeoutMs = 6000
  ): Promise<{ diffMarkdown: string; nodeCount: number }> {
    const waitPromise = new Promise<{ diffMarkdown: string; nodeCount: number }>(
      (resolve, reject) => {
        const wrapped = (res: { diffMarkdown: string; nodeCount: number }) => {
          clearTimeout(timer);
          resolve(res);
        };
        const timer = setTimeout(() => {
          const idx = this.pendingInspectWaiters.indexOf(wrapped);
          if (idx >= 0) this.pendingInspectWaiters.splice(idx, 1);
          reject(new Error("Timed out waiting for Chrome Extension inspect AXTree result"));
        }, timeoutMs);
        this.pendingInspectWaiters.push(wrapped);
      }
    );
    this.dispatchExternalDsl("inspect full\n");
    return waitPromise;
  }

  async close(): Promise<void> {
    await this.adapter?.close();
    this.adapter = null;
  }
}
