import { randomUUID } from "node:crypto";
import type WebSocket from "ws";
import {
  HostSessionCoordinator,
  type ClientToGatewayEvent,
  type DuplexDiagnostics,
  type DuplexExtension,
  type DuplexFlagValue,
  type GatewayToClientEvent,
  type OmniSessionConfig,
} from "@openskydive/protocol";
import type {
  OmniProviderFactory,
  OmniRealtimeAdapter,
} from "./providers/types.js";
import { VllmOmniDuplexAdapter } from "./providers/vllm-omni-duplex.js";
import { DashScopeOmniAdapter } from "./providers/dashscope-omni.js";
import { GeminiLiveAdapter } from "./providers/gemini-live.js";
import { OpenAICompatSseAdapter } from "./providers/openai-compat-sse.js";
import { MockOmniAdapter } from "./providers/mock-omni.js";

export interface GatewaySessionHostOptions {
  resolveProvider?: (kind: string) => OmniProviderFactory | undefined;
  extensionHostBindings?: Record<string, unknown>;
  flags?: Record<string, DuplexFlagValue>;
}

/**
 * Stateful `Open-IAPI` Session Bridge (`SkydiveGatewaySession`),
 * delegating all sensory-motor routing, extension hooks, causal epochs, and
 * telemetry state to the shared isomorphic `HostSessionCoordinator` (`design.md` §2).
 */
export class SkydiveGatewaySession {
  readonly id = `sd_${randomUUID().slice(0, 12)}`;
  private ws: WebSocket;
  private adapter: OmniRealtimeAdapter | null = null;
  private readonly host: HostSessionCoordinator;
  private readonly hostOpts: GatewaySessionHostOptions;
  private config: OmniSessionConfig | null = null;
  private latestInspectViewport?: { width: number; height: number };
  private latestCssViewport?: { width: number; height: number };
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
    this.hostOpts = hostOpts;
    this.host = new HostSessionCoordinator({
      idPrefix: "act",
      relayName: "gateway:feedback-relay",
      coordSpace: "pixel",
      viewportWidth: 1280,
      viewportHeight: 800,
      instantTyping: true,
      flags: hostOpts.flags,
      userExtensions,
      extensionHostBindings: hostOpts.extensionHostBindings,
      getProviderMode: () => this.config?.provider ?? "mock",
      onClientEvent: (evt) => this.send(evt),
      onDispatchTextTurn: ({ text, role }) => {
        this.adapter?.pushTextTurn(text, role);
      },
      onDispatchVideoFrame: (frame) => {
        this.adapter?.pushVideoFrame({
          frameSeq: frame.frameSeq,
          captureTs: frame.captureTs,
          tabGeneration: frame.tabGeneration,
          width: frame.width,
          height: frame.height,
          jpegBase64: frame.jpegBase64,
          url: frame.url,
          title: frame.title,
          uiGrounding: frame.uiGrounding,
        });
      },
      onAbortTransport: (reason) => {
        this.adapter?.interrupt(reason);
      },
      onInstructionsUpdated: (systemPrompt, ebnfGrammar) => {
        this.adapter?.updateSessionInstructions?.(systemPrompt, ebnfGrammar);
      },
    });
  }

  reloadExtensions(userExtensions: DuplexExtension[]): DuplexDiagnostics {
    return this.host.reloadExtensions(userExtensions);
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
    return this.host.executeCommand(rawInput);
  }

  private send(event: GatewayToClientEvent): void {
    if (this.ws.readyState === this.ws.OPEN) {
      this.ws.send(JSON.stringify(event));
    }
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

  async handleClientEvent(evt: ClientToGatewayEvent): Promise<void> {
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
          customInstructions: evt.config.customInstructions,
          baseFlags: this.hostOpts.flags,
        });

        try {
          const systemPrompt = this.host.kernel.buildSystemPrompt({
            viewportWidth: evt.config.viewportWidth,
            viewportHeight: evt.config.viewportHeight,
            coordSpace,
            cursorPreset: evt.config.cursorPreset,
            reasoningEffort: evt.config.reasoningEffort,
            capabilities: evt.config.capabilities,
            customInstructions: evt.config.customInstructions,
          });

          const ebnfGrammar = this.host.kernel.buildEbnfGrammar();
          this.adapter = this.createAdapter(evt.config.provider);
          const info = await this.adapter.connect(
            evt.config,
            systemPrompt,
            {
              onTokenDelta: (delta, groundingTs) => this.host.feedModelTokens(delta, groundingTs),
              onAudioOutputDelta: (pcm16Base64, sampleRate) =>
                this.send({ type: "audio.output.delta", pcm16Base64, sampleRate }),
              onAudioOutputClear: () => this.send({ type: "audio.output.clear" }),
              onUserTranscriptDelta: (delta) => {
                this.host.ingestSpeechTranscript(delta);
              },
              onTurnCompleted: () => this.host.completeModelTurn(),
              onServerInterjection: (reason) => this.host.preempt(reason),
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
          if (this.host.latestFrame) {
            this.host.projectAndDispatchFrame(this.host.latestFrame);
          }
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
        if (this.pendingInspectWaiters.length > 0) {
          const waiter = this.pendingInspectWaiters.shift()!;
          waiter({ diffMarkdown: evt.diffMarkdown, nodeCount: evt.nodeCount });
          break;
        }
        this.host.handleInspectResult(evt.diffMarkdown, evt.nodeCount, evt.viewport, {
          status: evt.status,
          elapsedMs: evt.elapsedMs,
          defaultViewport: this.config
            ? { width: this.config.viewportWidth, height: this.config.viewportHeight }
            : undefined,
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
    const targetBatchSeq = this.host.batchSeq + 1;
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
    this.host.dispose();
    await this.adapter?.close();
    this.adapter = null;
  }
}
