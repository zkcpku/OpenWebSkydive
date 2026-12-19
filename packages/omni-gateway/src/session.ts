import { randomUUID } from "node:crypto";
import type WebSocket from "ws";
import {
  HostSessionCoordinator,
  type AsyncDuplexExtension,
  type ClientToGatewayEvent,
  type DuplexDiagnostics,
  type DuplexExtension,
  type DuplexFlagValue,
  type GatewayToClientEvent,
  type OmniSessionConfig,
  type ReasoningEffort,
  type VerbMaskRule,
} from "@openskydive/protocol";
import { createStreamProvider } from "@openskydive/stream";
import {
  nodeWebSocketFactory,
  type OmniProviderFactory,
  type OmniRealtimeAdapter,
} from "./providers.js";

export interface GatewaySessionHostOptions {
  resolveProvider?: (kind: string) => OmniProviderFactory | undefined;
  extensionHostBindings?: Record<string, unknown>;
  flags?: Record<string, DuplexFlagValue>;
  onWsCommand?: (
    command: string
  ) => Promise<{ handled: boolean; name: string; output?: string }>;
  onWsReload?: () => Promise<void>;
}

/**
 * Stateful `Open-IAPI` Session Bridge (`SkydiveGatewaySession`),
 * delegating sensory-motor routing, extension hooks, causal epochs, and
 * `ToolReceipt` handling to `HostSessionCoordinator` (`@openskydive/protocol`)
 * and transport streaming to `@openskydive/stream`.
 */
export class SkydiveGatewaySession {
  readonly id = `sd_${randomUUID().slice(0, 12)}`;
  private ws: WebSocket;
  private adapter: OmniRealtimeAdapter | null = null;
  private readonly host: HostSessionCoordinator;
  private readonly hostOpts: GatewaySessionHostOptions;
  private mountReadyPromise: Promise<unknown>;
  private config: OmniSessionConfig | null = null;
  private latestInspectViewport?: { width: number; height: number };
  private latestCssViewport?: { width: number; height: number };
  private inspectCallSeq = 0;
  private pendingBatchWaiters = new Map<
    number,
    (res: { completedLines: string[]; executionMs: number; sleepCreditSavedMs: number }) => void
  >();
  private pendingInspectWaiters = new Map<
    string,
    (res: { diffMarkdown: string; nodeCount: number }) => void
  >();

  constructor(
    ws: WebSocket,
    userExtensions: ReadonlyArray<DuplexExtension | AsyncDuplexExtension> = [],
    hostOpts: GatewaySessionHostOptions = {}
  ) {
    this.ws = ws;
    this.hostOpts = hostOpts;
    this.host = new HostSessionCoordinator({
      idPrefix: "act",
      relayName: "gateway:feedback-relay",
      coordSpace: "pixel",
      viewportWidth: 1280,
      viewportHeight: 800,
      instantTyping: true,
      flags: hostOpts.flags,
      userExtensions: [],
      extensionHostBindings: hostOpts.extensionHostBindings,
      getProviderMode: () => this.config?.provider ?? "mock",
      getTransportPort: () => this.adapter,
      onClientEvent: (evt) => this.send(evt),
      onSwitchModel: async (patch, nextState) => {
        if (!this.config) {
          return nextState;
        }
        const nextProvider = (patch.provider ?? this.config.provider) as OmniSessionConfig["provider"];
        const nextModel = patch.model ?? this.config.model;
        const nextEndpoint = patch.endpoint ?? this.config.endpoint;
        const nextEffort = (patch.reasoningEffort ??
          this.config.reasoningEffort) as ReasoningEffort | undefined;
        const needsReconnect =
          (patch.provider !== undefined && patch.provider !== this.config.provider) ||
          (patch.model !== undefined && patch.model !== this.config.model) ||
          (patch.endpoint !== undefined && patch.endpoint !== this.config.endpoint);
        this.config = {
          ...this.config,
          provider: nextProvider,
          ...(nextModel !== undefined ? { model: nextModel } : {}),
          ...(nextEndpoint !== undefined ? { endpoint: nextEndpoint } : {}),
          ...(nextEffort !== undefined ? { reasoningEffort: nextEffort } : {}),
        };
        if (needsReconnect && this.adapter) {
          const info = await this.connectAdapterForConfig(this.config);
          return {
            provider: nextProvider,
            model: info.model,
            endpoint: this.config.endpoint,
            reasoningEffort: this.config.reasoningEffort,
          };
        }
        return {
          provider: nextProvider,
          model: this.config.model,
          endpoint: this.config.endpoint,
          reasoningEffort: this.config.reasoningEffort,
        };
      },
    });

    this.mountReadyPromise =
      userExtensions.length > 0
        ? this.host.reloadExtensionsAsync(userExtensions)
        : Promise.resolve();
  }

  async ready(): Promise<void> {
    await this.mountReadyPromise;
  }

  reloadExtensions(
    userExtensions: ReadonlyArray<DuplexExtension | AsyncDuplexExtension>
  ): DuplexDiagnostics {
    return this.host.reloadExtensions(userExtensions);
  }

  async reloadExtensionsAsync(
    userExtensions: ReadonlyArray<DuplexExtension | AsyncDuplexExtension>
  ): Promise<DuplexDiagnostics> {
    const p = this.host.reloadExtensionsAsync(userExtensions);
    this.mountReadyPromise = p;
    return p;
  }

  setVerbMask(scopeOwner: string, rule: VerbMaskRule | null): DuplexDiagnostics {
    return this.host.setVerbMask(scopeOwner, rule);
  }

  setActiveVerbs(verbs: readonly string[] | null): DuplexDiagnostics {
    return this.host.setActiveVerbs(verbs);
  }

  setFlag(name: string, value: DuplexFlagValue): DuplexDiagnostics {
    return this.host.setFlag(name, value);
  }

  getDiagnostics(): DuplexDiagnostics {
    return this.host.diagnostics();
  }

  getSpans() {
    return this.host.getSpans();
  }

  exportPerfettoTraceJson(): string {
    return this.host.exportPerfettoTraceJson(`OpenWebSkydive Session (${this.id})`);
  }

  async executeCommand(rawInput: string) {
    await this.ready();
    return this.host.executeCommand(rawInput);
  }

  private send(event: GatewayToClientEvent): void {
    if (this.ws.readyState === this.ws.OPEN) {
      this.ws.send(JSON.stringify(event));
    }
  }

  private createAdapter(kind: OmniSessionConfig["provider"]): OmniRealtimeAdapter {
    const clean = String(kind ?? "mock").trim().toLowerCase();
    return createStreamProvider(
      clean,
      {
        webSocketFactory: nodeWebSocketFactory,
        pullEphemeralTail: () => this.host.pullEphemeralTail(true),
      },
      { resolveProvider: this.hostOpts.resolveProvider }
    );
  }

  private async connectAdapterForConfig(cfg: OmniSessionConfig) {
    await this.adapter?.close().catch(() => {});
    const coordSpace = cfg.coordSpace ?? "pixel";
    const systemPrompt = this.host.kernel.buildSystemPrompt({
      viewportWidth: cfg.viewportWidth,
      viewportHeight: cfg.viewportHeight,
      coordSpace,
      cursorPreset: cfg.cursorPreset,
      reasoningEffort: cfg.reasoningEffort,
      capabilities: cfg.capabilities,
      customInstructions: cfg.customInstructions,
    });
    const ebnfGrammar = this.host.kernel.buildEbnfGrammar();
    const nextAdapter = this.createAdapter(cfg.provider);
    this.adapter = nextAdapter;
    const info = await nextAdapter.connect(
      cfg,
      systemPrompt,
      {
        onTokenDelta: (delta, groundingTs) => this.host.feedModelTokens(delta, groundingTs),
        onAudioOutputDelta: (pcm16Base64, sampleRate) =>
          this.send({ type: "audio.output.delta", pcm16Base64, sampleRate }),
        onAudioOutputClear: () => this.send({ type: "audio.output.clear" }),
        onUserTranscriptDelta: (delta, final) => {
          this.host.ingestSpeechTranscript(delta, final);
        },
        onTurnCompleted: () => this.host.completeModelTurn(),
        onServerInterjection: (reason) => {
          if (reason !== "semantic_abort_barge_in") {
            this.host.preempt(reason);
          }
        },
        onError: (code, message) => this.send({ type: "error", code, message }),
      },
      ebnfGrammar
    );
    this.send({
      type: "session.created",
      sessionId: this.id,
      provider: cfg.provider,
      model: info.model,
      capabilities: {
        nativeFullDuplex: info.nativeFullDuplex,
        liveTyping: cfg.instantTyping !== false,
        videoInterleaved: info.videoInterleaved,
        guidedGrammar: Boolean(cfg.strictGrammar),
      },
    });
    if (this.host.latestFrame) {
      this.host.projectAndDispatchFrame(this.host.latestFrame);
    }
    return info;
  }

  private resolvePendingInspectWaiter(
    callId: string | undefined,
    res: { diffMarkdown: string; nodeCount: number }
  ): boolean {
    if (this.pendingInspectWaiters.size === 0) return false;
    if (callId && this.pendingInspectWaiters.has(callId)) {
      const fn = this.pendingInspectWaiters.get(callId)!;
      this.pendingInspectWaiters.delete(callId);
      fn(res);
      return true;
    }
    const firstKey = this.pendingInspectWaiters.keys().next().value;
    if (firstKey !== undefined) {
      const fn = this.pendingInspectWaiters.get(firstKey)!;
      this.pendingInspectWaiters.delete(firstKey);
      fn(res);
      return true;
    }
    return false;
  }

  async handleClientEvent(evt: ClientToGatewayEvent): Promise<void> {
    await this.ready();

    switch (evt.type) {
      case "session.bootstrap": {
        await this.adapter?.close();
        this.config = evt.config;
        this.host.resetSessionClock();
        this.host.applyBootstrapState(evt.config);
        const coordSpace = evt.config.coordSpace ?? "pixel";

          this.host.reconfigure({
            coordSpace,
            viewportWidth: evt.config.viewportWidth,
            viewportHeight: evt.config.viewportHeight,
            instantTyping: evt.config.instantTyping !== false,
            cursorPreset: evt.config.cursorPreset,
            reasoningEffort: evt.config.reasoningEffort,
            capabilities: evt.config.capabilities,
            customInstructions: evt.config.customInstructions,
            baseFlags: this.hostOpts.flags,
            model: {
              provider: evt.config.provider,
              model: evt.config.model,
              endpoint: evt.config.endpoint,
              reasoningEffort: evt.config.reasoningEffort,
            },
          });

        try {
          const info = await this.connectAdapterForConfig(evt.config);
          this.host.reconfigure({
            model: {
              provider: evt.config.provider,
              model: info.model,
              endpoint: evt.config.endpoint,
              reasoningEffort: evt.config.reasoningEffort,
            },
          });
          this.host.emitVfsSnapshot();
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
        this.host.ingestFrame({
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
        break;
      }

      case "media.audio.append": {
        const audio = this.host.ingestAudio({
          seq: evt.seq,
          sampleRate: evt.sampleRate,
          pcm16Base64: evt.pcm16Base64,
          durationMs: evt.durationMs,
          rms: evt.rms,
        });
        if (!audio.accepted) break;
        this.adapter?.pushAudioChunk({
          ...evt,
          pcm16Base64: audio.pcm16Base64,
          rms: audio.rms,
        });
        break;
      }

      case "media.audio.commit": {
        this.host.beginAudioCommit();
        this.adapter?.commitAudio();
        break;
      }

      case "audio_clear": {
        this.host.preempt("audio_clear");
        break;
      }

      case "input.text.steering": {
        this.host.submitSteeringText(evt.text, evt.submissionId);
        break;
      }

      case "computer.command.results": {
        const batchWaiter = this.pendingBatchWaiters.get(evt.batchSeq);
        if (batchWaiter) {
          this.pendingBatchWaiters.delete(evt.batchSeq);
          batchWaiter({
            completedLines: evt.completedLines,
            executionMs: evt.executionMs,
            sleepCreditSavedMs: evt.sleepCreditSavedMs,
          });
        }
        this.host.ackCommandResults(evt);
        break;
      }

      case "computer.confirm.decision": {
        this.host.handleConfirmDecision(evt.commandId, evt.approved);
        break;
      }

      case "computer.input.nack": {
        this.host.handleHumanNack(evt);
        break;
      }

      case "annotations.clear": {
        this.host.handleAnnotationsCleared();
        break;
      }

      case "tool.inspect.result": {
        if (evt.viewport) this.latestInspectViewport = evt.viewport;
        if (evt.cssViewport) this.latestCssViewport = evt.cssViewport;
        if (
          this.resolvePendingInspectWaiter(evt.callId, {
            diffMarkdown: evt.diffMarkdown,
            nodeCount: evt.nodeCount,
          })
        ) {
          break;
        }
        this.host.handleInspectResult(evt.diffMarkdown, evt.nodeCount, evt.viewport, {
          callId: evt.callId,
          status: evt.status,
          elapsedMs: evt.elapsedMs,
          defaultViewport: this.config
            ? { width: this.config.viewportWidth, height: this.config.viewportHeight }
            : undefined,
        });
        break;
      }

      case "tool.receipt": {
        if (evt.viewport) this.latestInspectViewport = evt.viewport;
        if (evt.cssViewport) this.latestCssViewport = evt.cssViewport;
        if (
          evt.verb === "inspect" &&
          this.resolvePendingInspectWaiter(evt.callId, {
            diffMarkdown: evt.output ?? "",
            nodeCount: evt.nodeCount ?? 0,
          })
        ) {
          break;
        }
        this.host.handleToolReceipt(evt);
        break;
      }

      case "session.command": {
        const out = this.hostOpts.onWsCommand
          ? await this.hostOpts.onWsCommand(evt.command)
          : await this.executeCommand(evt.command);
        this.send({
          type: "session.command.result",
          requestId: evt.requestId,
          handled: out.handled,
          name: out.name,
          output: out.output,
        });
        break;
      }

      case "session.reload": {
        await this.hostOpts.onWsReload?.();
        this.send({
          type: "session.diagnostics",
          requestId: evt.requestId,
          diagnostics: this.getDiagnostics() as unknown as Record<string, unknown>,
        });
        break;
      }

      case "session.verb_mask": {
        const diag =
          evt.rule !== undefined
            ? this.host.setVerbMask("host:ws", evt.rule)
            : this.host.setActiveVerbs(evt.verbs ?? null);
        this.send({
          type: "session.diagnostics",
          requestId: evt.requestId,
          diagnostics: diag as unknown as Record<string, unknown>,
        });
        break;
      }

      case "session.cospeak": {
        this.coSpeakExternal(evt.text);
        break;
      }

      case "session.followup": {
        this.followUpExternal(evt.text);
        break;
      }

      case "session.diagnostics.request": {
        this.send({
          type: "session.diagnostics",
          requestId: evt.requestId,
          diagnostics: this.getDiagnostics() as unknown as Record<string, unknown>,
        });
        break;
      }

      case "session.stop": {
        this.host.preempt("session_stopped");
        break;
      }
    }
  }

  getSummary() {
    const latestFrame = this.host.latestFrame;
    return {
      sessionId: this.id,
      provider: this.config?.provider ?? "uninitialized",
      url: latestFrame?.url ?? "",
      title: latestFrame?.title ?? "",
      viewport: {
        width:
          latestFrame?.width ??
          this.latestInspectViewport?.width ??
          this.config?.viewportWidth ??
          1280,
        height:
          latestFrame?.height ??
          this.latestInspectViewport?.height ??
          this.config?.viewportHeight ??
          800,
      },
      cssViewport: this.latestCssViewport,
      windowId: this.host.kernel.ledger.windowId,
      windowUsedPercent: this.host.kernel.ledger.usedPercent,
      timing: this.host.kernel.timing.snapshot(),
      duplexKernel: this.host.diagnostics(),
    };
  }

  dispatchExternalDsl(dslScript: string): number {
    const latestFrame = this.host.latestFrame;
    const captureTs = Math.max(
      Date.now(),
      this.host.kernel.fence.retiredTs,
      latestFrame?.captureTs ?? 0
    );
    const tabGen = Math.max(
      this.host.kernel.fence.tabGeneration,
      latestFrame?.tabGeneration ?? 1
    );
    const updates = this.host.kernel.emitDsl(dslScript, {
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
    const res = this.host.followUpText(text);
    return { queued: res.queued, epoch: res.epoch };
  }

  coSpeakExternal(text: string): { accepted: boolean; epoch: number } {
    return this.host.coSpeakText(text);
  }

  preemptExternal(reason = "external_bridge_preempt"): void {
    this.host.preempt(reason);
  }

  async dispatchExternalDslAndWait(
    dslScript: string,
    timeoutMs = 8000
  ): Promise<{ completedLines: string[]; executionMs: number; sleepCreditSavedMs: number }> {
    await this.ready();
    const prevBatchSeq = this.host.batchSeq;
    const readyCount = this.dispatchExternalDsl(dslScript);
    if (readyCount === 0 || this.host.batchSeq === prevBatchSeq) {
      return { completedLines: [], executionMs: 0, sleepCreditSavedMs: 0 };
    }
    const emittedBatchSeq = this.host.batchSeq;
    return new Promise<{
      completedLines: string[];
      executionMs: number;
      sleepCreditSavedMs: number;
    }>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingBatchWaiters.delete(emittedBatchSeq);
        reject(
          new Error(`Timed out waiting for Chrome Extension to execute batch #${emittedBatchSeq}`)
        );
      }, timeoutMs);
      this.pendingBatchWaiters.set(emittedBatchSeq, (res) => {
        clearTimeout(timer);
        resolve(res);
      });
    });
  }

  async inspectExternalAXTree(
    timeoutMs = 6000
  ): Promise<{ diffMarkdown: string; nodeCount: number }> {
    await this.ready();
    const callId = `ext_inspect_${++this.inspectCallSeq}`;
    const waitPromise = new Promise<{ diffMarkdown: string; nodeCount: number }>(
      (resolve, reject) => {
        const timer = setTimeout(() => {
          this.pendingInspectWaiters.delete(callId);
          reject(new Error("Timed out waiting for Chrome Extension inspect AXTree result"));
        }, timeoutMs);
        this.pendingInspectWaiters.set(callId, (res) => {
          clearTimeout(timer);
          resolve(res);
        });
      }
    );
    this.dispatchExternalDsl("inspect full\n");
    return waitPromise;
  }

  async close(): Promise<void> {
    await this.host.disposeAsync();
    await this.adapter?.close();
    this.adapter = null;
  }
}
