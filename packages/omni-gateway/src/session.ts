import { randomUUID } from "node:crypto";
import type WebSocket from "ws";
import {
  DuplexAgent,
  bargeInReflexExtension,
  coPilotGuideExtension,
  defineDuplexExtension,
  formatPromptMetadata,
  frameDedupeExtension,
  guardianValveExtension,
  isSemanticAbortUtterance,
  scaleUiGroundingCoords,
  vaultShieldExtension,
  workspaceStateExtension,
  type ClientToGatewayEvent,
  type CommandStreamUpdate,
  type DuplexDiagnostics,
  type DuplexExtension,
  type DuplexFlagValue,
  type DuplexFramePercept,
  type GatewayToClientEvent,
  type OmniSessionConfig,
  type PreemptEvent,
} from "@openskydive/protocol";
import type {
  OmniProviderFactory,
  OmniRealtimeAdapter,
  VideoFramePacket,
} from "./providers/types.js";
import { VllmOmniDuplexAdapter } from "./providers/vllm-omni-duplex.js";
import { DashScopeOmniAdapter } from "./providers/dashscope-omni.js";
import { GeminiLiveAdapter } from "./providers/gemini-live.js";
import { OpenAICompatSseAdapter } from "./providers/openai-compat-sse.js";
import { MockOmniAdapter } from "./providers/mock-omni.js";

const HIGH_RISK_KEYWORDS = /(delete|remove|pay|transfer|purchase|checkout|wipe|转账|支付|删除|注销)/i;

export interface GatewaySessionHostOptions {
  resolveProvider?: (kind: string) => OmniProviderFactory | undefined;
  extensionHostBindings?: Record<string, unknown>;
  flags?: Record<string, DuplexFlagValue>;
}

/**
 * Stateful `Open-IAPI` Session Coordinator (`SkydiveGatewaySession`)
 * powered by the first-principles Full-Duplex `DuplexAgent` sensory-motor bus.
 */
export class SkydiveGatewaySession {
  readonly id = `sd_${randomUUID().slice(0, 12)}`;
  private ws: WebSocket;
  private adapter: OmniRealtimeAdapter | null = null;
  private kernel: DuplexAgent;
  private userExtensions: DuplexExtension[];
  private hostOpts: GatewaySessionHostOptions;
  private config: OmniSessionConfig | null = null;
  private latestFrame: (VideoFramePacket & { incognito?: boolean; openTabs?: any[] }) | null = null;
  private latestInspectViewport?: { width: number; height: number };
  private latestCssViewport?: { width: number; height: number };
  private sessionStartWallMs = Date.now();
  private batchSeq = 0;
  private preemptSequence = 0;
  private inHostPreempt = false;
  private flagOverrides: Record<string, DuplexFlagValue> = {};
  private tokenOffset = 0;
  private recentConfirmedLines: string[] = [];
  private heldModifiers: string[] = [];
  private turnStartWallMs = 0;
  private reportedTurnTtft = false;
  private pendingBatchWaiters = new Map<
    number,
    (res: { completedLines: string[]; executionMs: number; sleepCreditSavedMs: number }) => void
  >();
  private pendingInspectWaiters: Array<(res: { diffMarkdown: string; nodeCount: number }) => void> = [];

  constructor(
    ws: WebSocket,
    userExtensions: DuplexExtension[] = [],
    hostOpts: GatewaySessionHostOptions = {}
  ) {
    this.ws = ws;
    this.userExtensions = [...userExtensions];
    this.hostOpts = hostOpts;
    this.kernel = this.createKernel("pixel", 1280, 800, true);
  }

  private buildCoreExtensions(): DuplexExtension[] {
    const feedbackRelay = defineDuplexExtension((bus) => {
      bus.name("gateway:feedback-relay");
      bus.onPercept((percept) => {
        if (percept.kind === "feedback") {
          this.pushProjectedTextTurn(`[${percept.source}]:\n${percept.text}`, "feedback");
        }
        return percept;
      });
      bus.onPreempt((evt) => {
        if (!this.inHostPreempt) {
          this.syncKernelPreemptToTransport(evt);
        }
      });
    });

    return [
      vaultShieldExtension({
        onShielded: (reason) => {
          this.send({
            type: "error",
            code: "forbidden_target_shielded",
            message: reason,
          });
        },
      }),
      frameDedupeExtension(),
      bargeInReflexExtension(),
      guardianValveExtension({
        enforceHighRiskConfirm: false,
        preemptOnBlock: false,
        onSafetyBlocked: (commandId, reason) => {
          const checkId = `chk_${commandId}`;
          this.send({
            type: "computer.safety.started",
            checkId,
            commandId,
            reason,
          });
          this.send({
            type: "computer.safety.finished",
            checkId,
            commandId,
            outcome: "blocked",
            explanation: reason,
          });
        },
      }),
      workspaceStateExtension({
        onTaskUpdated: (task) => {
          this.send({ type: "computer.label.updated", task });
        },
        onVfsUpdated: () => {
          this.broadcastVfsSnapshot();
        },
        onContextCompacted: (windowId, usedPercent, tokenPosition) => {
          this.send({
            type: "context.window.updated",
            windowId,
            usedPercent,
            tokenPosition,
            resetTriggered: true,
          });
        },
      }),
      coPilotGuideExtension(),
      feedbackRelay,
      ...this.userExtensions,
    ];
  }

  private createKernel(
    coordSpace: "pixel" | "norm1000",
    viewportWidth: number,
    viewportHeight: number,
    instantTyping: boolean,
    initialEntriesJsonl?: string
  ): DuplexAgent {
    const kernel = new DuplexAgent({
      idPrefix: "act",
      coordSpace,
      viewportWidth,
      viewportHeight,
      instantTyping,
      cursorPreset: this.config?.cursorPreset,
      reasoningEffort: this.config?.reasoningEffort,
      customInstructions: this.config?.customInstructions,
      flags: {
        ...(this.hostOpts.flags ?? {}),
        ...this.flagOverrides,
      },
      initialEntriesJsonl,
      extensions: this.buildCoreExtensions(),
      extensionHostBindings: this.hostOpts.extensionHostBindings,
      onThinkingDelta: (delta: string) => {
        this.send({ type: "transcript.delta", role: "thinking", delta });
      },
      onMotorUpdates: (updates) => {
        this.routeKernelUpdatesToClient(updates);
      },
      onCoSpeakDelivered: (percept) => {
        if (percept.kind === "steering_text" && percept.text.trim()) {
          const coText = percept.text;
          this.send({ type: "transcript.delta", role: "user", delta: coText });
          this.kernel.ledger.appendText("user_text", coText);
          this.checkAutoWindowCompaction();
          const enriched = `${this.buildDynamicMetadataHeader()}\n\n[Co-speech continuation — keep current action stream intact]:\n${coText}`;
          this.pushProjectedTextTurn(enriched, "user", coText);
        }
      },
      onSteerDelivered: (percept) => {
        if (percept.kind === "steering_text" && percept.text.trim()) {
          const steerText = percept.text;
          this.turnStartWallMs = Date.now();
          this.reportedTurnTtft = false;
          this.kernel.timing.onUserSubmit(this.turnStartWallMs);
          this.kernel.timing.onInputAccepted();
          this.send({ type: "transcript.delta", role: "user", delta: steerText });
          this.kernel.ledger.appendText("user_text", steerText);
          this.checkAutoWindowCompaction();
          const enriched = `${this.buildDynamicMetadataHeader()}\n\nUser request:\n${steerText}`;
          this.pushProjectedTextTurn(enriched, "user", steerText);
        }
      },
      onFollowUpDrained: (percept) => {
        if (percept.kind === "steering_text" && percept.text.trim()) {
          this.turnStartWallMs = Date.now();
          this.reportedTurnTtft = false;
          this.kernel.timing.onUserSubmit(this.turnStartWallMs);
          this.kernel.timing.onInputAccepted();
          this.send({ type: "transcript.delta", role: "user", delta: percept.text });
          this.kernel.ledger.appendText("user_text", percept.text);
          this.checkAutoWindowCompaction();
          const enriched = `${this.buildDynamicMetadataHeader()}\n\nUser request:\n${percept.text}`;
          this.pushProjectedTextTurn(enriched, "user", percept.text);
        }
      },
    });
    const syncSessionGrammar = () => {
      this.adapter?.updateSessionInstructions?.(
        kernel.buildSystemPrompt(),
        kernel.buildEbnfGrammar()
      );
    };
    kernel.events.on("verbs:active_changed", syncSessionGrammar);
    kernel.events.on("verbs:registered", syncSessionGrammar);
    return kernel;
  }

  /**
   * Hot-reloads user `DuplexExtension` modules onto this live session without
   * dropping the WebSocket connection, VFS state, or causal epoch.
   */
  reloadExtensions(userExtensions: DuplexExtension[]): DuplexDiagnostics {
    this.userExtensions = [...userExtensions];
    this.kernel.reloadExtensions(this.buildCoreExtensions());
    this.adapter?.updateSessionInstructions?.(
      this.kernel.buildSystemPrompt(),
      this.kernel.buildEbnfGrammar()
    );
    return this.kernel.diagnostics();
  }

  setActiveVerbs(verbs: readonly string[] | null): DuplexDiagnostics {
    this.kernel.setActiveVerbs(verbs);
    return this.kernel.diagnostics();
  }

  setFlag(name: string, value: DuplexFlagValue): DuplexDiagnostics {
    const clean = name.trim().replace(/^--+/, "").toLowerCase();
    if (clean) {
      this.flagOverrides[clean] = value;
      this.kernel.setFlag(clean, value);
    }
    return this.kernel.diagnostics();
  }

  getDiagnostics(): DuplexDiagnostics {
    return this.kernel.diagnostics();
  }

  async executeCommand(rawInput: string) {
    const prevMutations = this.kernel.vfs.mutationCount;
    const res = await this.kernel.executeCommand(rawInput);
    if (this.kernel.vfs.mutationCount !== prevMutations) {
      this.broadcastVfsSnapshot();
    }
    return res;
  }

  private send(event: GatewayToClientEvent): void {
    if (this.ws.readyState === this.ws.OPEN) {
      this.ws.send(JSON.stringify(event));
    }
  }

  private pushProjectedTextTurn(
    text: string,
    role: "user" | "feedback",
    rawUserText?: string
  ): void {
    const projected = this.kernel.prepareModelPayload({
      kind: "text_turn",
      role,
      text,
      rawUserText,
    });
    if (!projected || projected.kind !== "text_turn") return;
    if (projected.role === "user") {
      this.kernel.markTurnDispatched();
    }
    this.adapter?.pushTextTurn(projected.text, projected.role);
  }

  private createAdapter(kind: OmniSessionConfig["provider"]): OmniRealtimeAdapter {
    const clean = String(kind ?? "mock").trim().toLowerCase();
    const customFactory = this.hostOpts.resolveProvider?.(clean);
    if (customFactory) {
      return customFactory();
    }
    switch (clean) {
      case "vllm-omni-duplex":
        return new VllmOmniDuplexAdapter();
      case "dashscope-omni":
        return new DashScopeOmniAdapter();
      case "gemini-live":
        return new GeminiLiveAdapter();
      case "openai-compat-sse":
        return new OpenAICompatSseAdapter();
      case "mock":
        return new MockOmniAdapter();
      default:
        throw new Error(
          `Unknown Omni provider "${kind}". Register custom full-duplex providers via gateway.registerProvider() or bus.registerProvider().`
        );
    }
  }

  private buildDynamicMetadataHeader(includeUiGrounding = true): string {
    const header = formatPromptMetadata({
      sessionStartWallMs: this.sessionStartWallMs,
      frameCaptureTs: this.latestFrame?.captureTs ?? Date.now(),
      tabGeneration: this.latestFrame?.tabGeneration ?? 1,
      heldModifiers: this.heldModifiers,
      recentConfirmedCommands: this.recentConfirmedLines,
      activeTasks: Array.from(this.kernel.activeTasks.values()),
      openTabs: this.latestFrame?.openTabs,
      windowId: this.kernel.ledger.windowId,
      windowUsedPercent: this.kernel.ledger.usedPercent,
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

        const prevEntriesJsonl = this.kernel.exportEntriesJsonl();
        const prevVfsFiles = this.kernel.vfs.list();
        const prevActiveVerbs = this.kernel.getActiveVerbs();
        this.kernel.dispose();
        this.kernel = this.createKernel(
          coordSpace,
          evt.config.viewportWidth,
          evt.config.viewportHeight,
          evt.config.instantTyping !== false,
          prevEntriesJsonl || undefined
        );
        for (const vf of prevVfsFiles) {
          this.kernel.vfs.write(vf.path, vf.content);
        }
        if (this.kernel.getActiveVerbs() === null && prevActiveVerbs !== null) {
          this.kernel.setActiveVerbs(prevActiveVerbs);
        }
        if (this.latestFrame) {
          this.kernel.ingestPercept({
            kind: "frame",
            frameSeq: this.latestFrame.frameSeq,
            captureTs: this.latestFrame.captureTs,
            tabGeneration: this.latestFrame.tabGeneration,
            width: this.latestFrame.width,
            height: this.latestFrame.height,
            jpegBase64: this.latestFrame.jpegBase64,
            url: this.latestFrame.url,
            title: this.latestFrame.title,
            incognito: this.latestFrame.incognito,
            openTabs: this.latestFrame.openTabs,
            uiGrounding: this.latestFrame.uiGrounding,
          });
        }

        const systemPrompt = this.kernel.buildSystemPrompt({
          viewportWidth: evt.config.viewportWidth,
          viewportHeight: evt.config.viewportHeight,
          coordSpace,
          cursorPreset: evt.config.cursorPreset,
          reasoningEffort: evt.config.reasoningEffort,
          customInstructions: evt.config.customInstructions,
        });

        const ebnfGrammar = this.kernel.buildEbnfGrammar();
        this.adapter = this.createAdapter(evt.config.provider);
        try {
          const info = await this.adapter.connect(
            evt.config,
            systemPrompt,
            {
              onTokenDelta: (delta, groundingTs) => this.onModelTokenDelta(delta, groundingTs),
              onAudioOutputDelta: (pcm16Base64, sampleRate) =>
                this.send({ type: "audio.output.delta", pcm16Base64, sampleRate }),
              onAudioOutputClear: () => this.send({ type: "audio.output.clear" }),
              onUserTranscriptDelta: (delta) => {
                const prevMut = this.kernel.vfs.mutationCount;
                const trRes = this.kernel.ingestPercept({ kind: "speech_transcript", text: delta });
                if (this.kernel.vfs.mutationCount !== prevMut) this.broadcastVfsSnapshot();
                if (!trRes.accepted || !trRes.percept || trRes.percept.kind !== "speech_transcript") {
                  return;
                }
                this.send({ type: "transcript.delta", role: "user", delta: trRes.percept.text });
              },
              onTurnCompleted: () => this.onModelTurnCompleted(),
              onServerInterjection: (reason) => this.preemptInFlight(reason),
              onError: (code, message) => this.send({ type: "error", code, message }),
            },
            ebnfGrammar
          );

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
          if (this.latestFrame) {
            this.adapter.pushVideoFrame(this.latestFrame);
          }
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
        const res = this.kernel.ingestPercept({
          kind: "frame",
          frameSeq: evt.frameSeq,
          captureTs: evt.captureTs,
          tabGeneration: evt.tabGeneration,
          width: evt.width,
          height: evt.height,
          jpegBase64: evt.jpegBase64,
          url: evt.url,
          title: evt.title,
          incognito: evt.incognito,
          openTabs: evt.openTabs,
          uiGrounding: evt.uiGrounding,
        });
        if (!res.accepted || !res.percept || res.percept.kind !== "frame") {
          return;
        }

        const framePercept = res.percept as DuplexFramePercept;
        const effectiveFrame = {
          ...evt,
          jpegBase64: framePercept.jpegBase64,
          url: framePercept.url,
          title: framePercept.title,
          incognito: framePercept.incognito,
          openTabs: framePercept.openTabs,
          uiGrounding: framePercept.uiGrounding,
        };
        this.latestFrame = effectiveFrame;
        if (!framePercept.deduped) {
          const projectedFrame = this.kernel.prepareModelPayload({
            kind: "video_frame",
            frameSeq: effectiveFrame.frameSeq,
            captureTs: effectiveFrame.captureTs,
            tabGeneration: effectiveFrame.tabGeneration,
            width: effectiveFrame.width,
            height: effectiveFrame.height,
            jpegBase64: effectiveFrame.jpegBase64,
            url: effectiveFrame.url,
            title: effectiveFrame.title,
            incognito: effectiveFrame.incognito,
            openTabs: effectiveFrame.openTabs,
            uiGrounding: effectiveFrame.uiGrounding,
          });
          if (projectedFrame && projectedFrame.kind === "video_frame") {
            this.adapter?.pushVideoFrame({
              ...effectiveFrame,
              jpegBase64: projectedFrame.jpegBase64,
              url: projectedFrame.url ?? effectiveFrame.url,
              title: projectedFrame.title ?? effectiveFrame.title,
              uiGrounding: projectedFrame.uiGrounding,
            });
          }
        }
        break;
      }

      case "media.audio.append": {
        if (this.turnStartWallMs === 0 && evt.rms > 0.02) {
          this.turnStartWallMs = Date.now();
          this.reportedTurnTtft = false;
          this.kernel.timing.onUserSubmit(this.turnStartWallMs);
        }
        const audioRes = this.kernel.ingestPercept({
          kind: "audio",
          seq: evt.seq,
          sampleRate: evt.sampleRate,
          pcm16Base64: evt.pcm16Base64,
          durationMs: evt.durationMs,
          rms: evt.rms,
        });
        if (!audioRes.accepted || !audioRes.percept || audioRes.percept.kind !== "audio") {
          break;
        }
        this.kernel.ledger.appendMediaSpan(undefined, 1);
        this.adapter?.pushAudioChunk({
          ...evt,
          pcm16Base64: audioRes.percept.pcm16Base64,
          rms: audioRes.percept.rms,
        });
        break;
      }

      case "media.audio.commit": {
        this.turnStartWallMs = Date.now();
        this.reportedTurnTtft = false;
        this.kernel.timing.onUserSubmit(this.turnStartWallMs);
        this.kernel.ledger.appendMediaSpan(this.latestFrame?.frameSeq, 10);
        this.checkAutoWindowCompaction();
        this.adapter?.commitAudio();
        break;
      }

      case "audio_clear": {
        this.preemptInFlight("audio_clear");
        break;
      }

      case "input.text.steering": {
        const semanticAbort = isSemanticAbortUtterance(evt.text);
        if (!semanticAbort) {
          this.preemptInFlight("user_steering");
        }
        this.turnStartWallMs = Date.now();
        this.reportedTurnTtft = false;
        this.kernel.timing.onUserSubmit(this.turnStartWallMs);
        this.kernel.timing.onInputAccepted();
        const prevMut = this.kernel.vfs.mutationCount;
        const steerRes = this.kernel.ingestPercept(
          {
            kind: "steering_text",
            submissionId: evt.submissionId,
            text: evt.text,
          },
          { deliveryMode: "interrupt" }
        );
        if (this.kernel.vfs.mutationCount !== prevMut) this.broadcastVfsSnapshot();
        if (!steerRes.accepted || !steerRes.percept || steerRes.percept.kind !== "steering_text") {
          this.send({ type: "transcript.delta", role: "user", delta: evt.text });
          break;
        }
        const steerText = steerRes.percept.text;
        this.send({ type: "transcript.delta", role: "user", delta: steerText });
        this.kernel.ledger.appendText("user_text", steerText);
        this.checkAutoWindowCompaction();

        const enriched = `${this.buildDynamicMetadataHeader()}\n\nUser request:\n${steerText}`;
        this.pushProjectedTextTurn(enriched, "user", steerText);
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
        this.kernel.timing.onBatchExecuted({
          actionCount: evt.completedLines.length,
          readyToStartMs: 1,
          executionMs: evt.executionMs,
          sleepCreditSavedMs: evt.sleepCreditSavedMs,
        });
        this.kernel.ackMotorBatch({
          batchSeq: evt.batchSeq,
          completedLines: evt.completedLines,
          executionMs: evt.executionMs,
          sleepCreditSavedMs: evt.sleepCreditSavedMs,
          heldModifiers: evt.heldModifiers,
          cursor: evt.cursor,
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
        this.heldModifiers = [];
        const confirmed = this.recentConfirmedLines.slice(-4);
        const preemptEvt = this.preemptInFlight(`nack_${evt.scope}`, {
          scope: evt.scope,
          retiredFrameTs: evt.retiredFrameTs,
          tabGeneration: evt.tabGeneration,
          confirmedCommandLines: confirmed,
        });
        this.kernel.ledger.appendText("nack_receipt", preemptEvt.recoveryPrompt);
        this.pushProjectedTextTurn(
          `${this.buildDynamicMetadataHeader()}\n\n${preemptEvt.recoveryPrompt}`,
          "feedback"
        );
        break;
      }

      case "annotations.clear": {
        this.pushProjectedTextTurn(
          `User cleared desktop shapes, labels and ink. Tools reset. Start with absolute coordinates.`,
          "feedback"
        );
        break;
      }

      case "tool.inspect.result": {
        if (evt.viewport) this.latestInspectViewport = evt.viewport;
        if (evt.cssViewport) this.latestCssViewport = evt.cssViewport;
        if (this.pendingInspectWaiters.length > 0) {
          const waiter = this.pendingInspectWaiters.shift()!;
          waiter({ diffMarkdown: evt.diffMarkdown, nodeCount: evt.nodeCount });
          break;
        }
        this.turnStartWallMs = Date.now();
        this.reportedTurnTtft = false;
        const vpW = Math.max(
          1,
          evt.viewport?.width ?? this.latestFrame?.width ?? this.config?.viewportWidth ?? 1280
        );
        const vpH = Math.max(
          1,
          evt.viewport?.height ?? this.latestFrame?.height ?? this.config?.viewportHeight ?? 800
        );
        const formattedDiff =
          (this.config?.coordSpace ?? "pixel") === "norm1000"
            ? evt.diffMarkdown.replace(/@\((\d+),(\d+)\)/g, (_m, rx, ry) => {
                const nx = Math.max(0, Math.min(1000, Math.round((Number(rx) / vpW) * 1000)));
                const ny = Math.max(0, Math.min(1000, Math.round((Number(ry) / vpH) * 1000)));
                return `@(${nx},${ny})`;
              })
            : evt.diffMarkdown;
        this.kernel.ledger.appendText("ax_inspect", formattedDiff);
        this.pushProjectedTextTurn(
          `${this.buildDynamicMetadataHeader()}\n\n[inspect AXTree (${evt.nodeCount} nodes)]:\n${formattedDiff}`,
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
    if (!customSummary && !this.kernel.ledger.shouldAutoReset()) return;
    const summary = this.kernel.compactWindow(customSummary);
    this.send({
      type: "context.window.updated",
      windowId: summary.newWindowId,
      usedPercent: this.kernel.ledger.usedPercent,
      tokenPosition: this.kernel.ledger.tokenPosition,
      resetTriggered: true,
    });
  }

  private broadcastVfsSnapshot(): void {
    this.send({
      type: "vfs.updated",
      files: this.kernel.vfs.list().map((f) => ({
        path: f.path,
        revision: f.revision,
        preview: f.content.slice(0, 300),
      })),
    });
  }

  private syncKernelPreemptToTransport(evt: PreemptEvent): void {
    this.preemptSequence += 1;
    this.adapter?.interrupt(evt.reason);
    this.send({ type: "audio.output.clear" });
    const frameTs = evt.retiredFrameTs || (this.latestFrame?.captureTs ?? Date.now());
    this.emitCommandUpdates([
      {
        id: `preempt_confirm_${this.preemptSequence}`,
        op: "ready",
        rawLine: "confirm.cancel",
        command: { kind: "confirm_cancel", scope: "passive" },
        inputFrameCaptureTs: frameTs,
        tabGeneration: evt.tabGeneration,
      },
    ]);
    this.send({
      type: "frame.telemetry",
      captureTs: frameTs,
      preemptSequence: this.preemptSequence,
      tokenOffset: this.tokenOffset,
      windowId: this.kernel.ledger.windowId,
      windowUsedPercent: this.kernel.ledger.usedPercent,
      providerMode: this.config?.provider ?? "mock",
      timing: this.kernel.timing.snapshot(),
    });
  }

  private preemptInFlight(
    reason: string,
    opts?: {
      scope?: "pointer" | "mouseButton" | "keyboard" | "navigation" | "drawing" | "passive" | "escape" | "system";
      retiredFrameTs?: number;
      tabGeneration?: number;
      confirmedCommandLines?: string[];
    }
  ) {
    this.preemptSequence += 1;
    this.adapter?.interrupt(reason);
    this.send({ type: "audio.output.clear" });
    const frameTs = opts?.retiredFrameTs ?? this.latestFrame?.captureTs ?? Date.now();
    const tabGen = opts?.tabGeneration ?? this.latestFrame?.tabGeneration ?? 1;
    this.inHostPreempt = true;
    let preemptEvt: PreemptEvent;
    try {
      preemptEvt = this.kernel.preempt(reason, {
        scope: opts?.scope ?? "system",
        retiredFrameTs: frameTs,
        tabGeneration: tabGen,
        confirmedCommandLines: opts?.confirmedCommandLines,
        invokeOnMotorUpdates: false,
      });
    } finally {
      this.inHostPreempt = false;
    }
    const cancelled = [...preemptEvt.cancelledUpdates];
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
      windowId: this.kernel.ledger.windowId,
      windowUsedPercent: this.kernel.ledger.usedPercent,
      providerMode: this.config?.provider ?? "mock",
      timing: this.kernel.timing.snapshot(),
    });
    return preemptEvt;
  }

  private onModelTokenDelta(delta: string, groundingFrameTs?: number): void {
    this.tokenOffset += Buffer.byteLength(delta, "utf8");
    const captureTs = groundingFrameTs ?? this.latestFrame?.captureTs ?? Date.now();
    const tabGen = this.latestFrame?.tabGeneration ?? 1;

    if (!this.reportedTurnTtft && this.turnStartWallMs > 0) {
      this.reportedTurnTtft = true;
      this.send({
        type: "frame.telemetry",
        captureTs,
        ttftMs: Date.now() - this.turnStartWallMs,
        preemptSequence: this.preemptSequence,
        tokenOffset: this.tokenOffset,
        windowId: this.kernel.ledger.windowId,
        windowUsedPercent: this.kernel.ledger.usedPercent,
        providerMode: this.config?.provider ?? "mock",
        timing: this.kernel.timing.snapshot(),
      });
    }

    const res = this.kernel.feedTokens(delta, {
      groundingCaptureTs: captureTs,
      tabGeneration: tabGen,
    });
    if (res.updates.length > 0) {
      this.routeKernelUpdatesToClient(res.updates);
    }
  }

  private onModelTurnCompleted(): void {
    const captureTs = this.latestFrame?.captureTs ?? Date.now();
    const tabGen = this.latestFrame?.tabGeneration ?? 1;
    const tail = this.kernel.flushTokens({
      groundingCaptureTs: captureTs,
      tabGeneration: tabGen,
    });
    if (tail.updates.length > 0) {
      this.routeKernelUpdatesToClient(tail.updates);
    }
    this.send({
      type: "context.window.updated",
      windowId: this.kernel.ledger.windowId,
      usedPercent: this.kernel.ledger.usedPercent,
      tokenPosition: this.kernel.ledger.tokenPosition,
    });
    this.turnStartWallMs = 0;
  }

  private routeKernelUpdatesToClient(updates: CommandStreamUpdate[]): void {
    const outbound: CommandStreamUpdate[] = [];

    for (const upd of updates) {
      if (upd.op === "cancelled") {
        outbound.push(upd);
        continue;
      }
      if (upd.op === "ready" && upd.command) {
        const cmd = upd.command;
        // Passive kernel-handled commands already processed by workspaceStateExtension
        if (
          cmd.kind === "idle" ||
          cmd.kind === "task" ||
          cmd.kind === "vfs" ||
          cmd.kind === "vfs_patch"
        ) {
          continue;
        }
        if (cmd.kind === "context") {
          if (cmd.op === "remaining") {
            this.pushProjectedTextTurn(
              `[context.remaining]: window=#${this.kernel.ledger.windowId}, used=${this.kernel.ledger.usedPercent}%, remainingTokens=${this.kernel.ledger.remainingTokens}`,
              "feedback"
            );
          }
          continue;
        }
        if (cmd.kind === "history") {
          const digest =
            cmd.op === "windows"
              ? this.kernel.ledger.formatWindowsDigest()
              : this.kernel.ledger.formatWindowItems(cmd.windowId);
          this.pushProjectedTextTurn(`[history.${cmd.op}]:\n${digest}`, "feedback");
          continue;
        }
        if (cmd.kind === "say") {
          this.send({ type: "transcript.delta", role: "assistant", delta: `${cmd.text}\n` });
          continue;
        }
        if (cmd.kind === "stop") {
          for (const task of this.kernel.activeTasks.values()) {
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

  getSummary() {
    return {
      sessionId: this.id,
      provider: this.config?.provider ?? "uninitialized",
      url: this.latestFrame?.url ?? "",
      title: this.latestFrame?.title ?? "",
      viewport: {
        width:
          this.latestFrame?.width ??
          this.latestInspectViewport?.width ??
          this.config?.viewportWidth ??
          1280,
        height:
          this.latestFrame?.height ??
          this.latestInspectViewport?.height ??
          this.config?.viewportHeight ??
          800,
      },
      cssViewport: this.latestCssViewport,
      windowId: this.kernel.ledger.windowId,
      windowUsedPercent: this.kernel.ledger.usedPercent,
      timing: this.kernel.timing.snapshot(),
      duplexKernel: this.kernel.diagnostics(),
    };
  }

  dispatchExternalDsl(dslScript: string): number {
    // External Bridge SDK & MCP use pixel coordinates directly while routing through
    // `DuplexAgent` custom verbs and synchronous `onImpulse` safety valves!
    const captureTs = Math.max(
      Date.now(),
      this.kernel.fence.retiredTs,
      this.latestFrame?.captureTs ?? 0
    );
    const tabGen = Math.max(
      this.kernel.fence.tabGeneration,
      this.latestFrame?.tabGeneration ?? 1
    );
    const updates = this.kernel.emitDsl(dslScript, {
      coordSpace: "pixel",
      groundingCaptureTs: captureTs,
      tabGeneration: tabGen,
    });
    return updates.filter((u) => u.op === "ready" && u.command).length;
  }

  async submitExternalPrompt(text: string): Promise<void> {
    await this.handleClientEvent({
      type: "input.text.steering",
      submissionId: `bridge_${Date.now()}`,
      text,
    });
  }

  followUpExternal(text: string): { queued: boolean; epoch: number } {
    const res = this.kernel.followUp(text);
    return { queued: res.queued, epoch: res.epoch };
  }

  coSpeakExternal(text: string): { accepted: boolean; epoch: number } {
    const prevMut = this.kernel.vfs.mutationCount;
    const res = this.kernel.coSpeak(text);
    if (this.kernel.vfs.mutationCount !== prevMut) this.broadcastVfsSnapshot();
    return { accepted: res.accepted, epoch: res.epoch };
  }

  preemptExternal(reason = "external_bridge_preempt"): void {
    this.preemptInFlight(reason);
  }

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
    this.kernel.dispose();
    await this.adapter?.close();
    this.adapter = null;
  }
}
