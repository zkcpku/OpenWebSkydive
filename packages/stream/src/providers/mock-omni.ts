import { EventStream } from "../event-stream.js";
import type {
  DuplexProviderPort,
  DuplexStreamEvent,
  OutboundModelTurn,
  StreamAudioChunk,
  StreamConnectResult,
  StreamProviderCallbacks,
  StreamSessionConfig,
  StreamVideoFrame,
  WindowResetSeed,
} from "../types.js";

interface CachedCoords {
  title?: { x: number; y: number };
  amount?: { x: number; y: number };
  submit?: { x: number; y: number };
  delete?: { x: number; y: number };
}

export interface MockDuplexProviderOptions {
  /** When `true` (browser `direct-mock`), resolves exact DOM coordinates via a 9-step `inspect` probe first. */
  inspectBeforeAct?: boolean;
}

/**
 * Unified Zero-GPU Interactive Mock Omni Engine shared across Node Gateway & Chrome MV3.
 */
export class MockDuplexProvider implements DuplexProviderPort {
  readonly events = new EventStream<DuplexStreamEvent, void>();

  private readonly opts: MockDuplexProviderOptions;
  private callbacks: StreamProviderCallbacks | null = null;
  private latestFrame: StreamVideoFrame | null = null;
  private timers = new Set<ReturnType<typeof setTimeout>>();
  private voiceEnergyTicks = 0;
  private voiceTriggered = false;
  private pendingIntent: "none" | "inspect_only" | "fill" | "delete" = "none";
  private pendingTitle = "自动填报报销单";
  private cachedCoords: CachedCoords = {};

  constructor(opts: MockDuplexProviderOptions = {}) {
    this.opts = opts;
  }

  async connect(
    _config: StreamSessionConfig,
    _systemPrompt: string,
    callbacks: StreamProviderCallbacks
  ): Promise<StreamConnectResult> {
    this.callbacks = callbacks;
    const info: StreamConnectResult = {
      model: "mock/openskydive-omni-showcase",
      nativeFullDuplex: true,
      videoInterleaved: true,
    };
    this.events.push({ type: "session_ready", ...info });
    return info;
  }

  pushVideoFrame(frame: StreamVideoFrame): void {
    this.latestFrame = frame;
  }

  pushAudioChunk(audio: StreamAudioChunk): void {
    if (audio.rms > 0.025) {
      this.voiceEnergyTicks += 1;
      if (this.voiceEnergyTicks === 8 && !this.voiceTriggered) {
        this.voiceTriggered = true;
        const transcript = "帮我把页面里的报销单填好并标出重点…";
        this.callbacks?.onUserTranscriptDelta(transcript);
        this.events.push({ type: "user_transcript", text: transcript });
        this.triggerFillFlow("语音抢跑：自动填写报销单并圈出重点");
      }
    } else if (this.voiceEnergyTicks > 0) {
      this.voiceEnergyTicks = Math.max(0, this.voiceEnergyTicks - 1);
      if (this.voiceEnergyTicks === 0) {
        this.voiceTriggered = false;
      }
    }
  }

  commitAudio(): void {
    if (!this.voiceTriggered) {
      this.triggerFillFlow("语音指令：自动填写报销单");
    }
    this.voiceTriggered = false;
    this.voiceEnergyTicks = 0;
  }

  private parseAxCoords(text: string): void {
    const findCoord = (pattern: RegExp) => {
      const line = text.split("\n").find((l) => pattern.test(l));
      const m = line?.match(/@\((\d+),\s*(\d+)\)/);
      return m ? { x: Number(m[1]), y: Number(m[2]) } : undefined;
    };
    const t = findCoord(/报销项目名称|Expense Item/i);
    const a = findCoord(/报销金额|Amount/i);
    const s = findCoord(/提交报销单|Submit/i);
    const d = findCoord(/永久删除|Delete/i);
    if (t) this.cachedCoords.title = t;
    if (a) this.cachedCoords.amount = a;
    if (s) this.cachedCoords.submit = s;
    if (d) this.cachedCoords.delete = d;
  }

  pushTurn(turn: OutboundModelTurn): void {
    if (turn.frame) this.latestFrame = turn.frame;
    const text = turn.cleanText;

    if (turn.role === "feedback") {
      if (text.includes("[inspect")) {
        this.parseAxCoords(text);
        const intent = this.pendingIntent;
        this.pendingIntent = "none";
        if (intent === "fill") {
          this.streamScript(this.buildFillScript(this.pendingTitle));
          return;
        }
        if (intent === "delete") {
          this.streamScript(this.buildDeleteScript());
          return;
        }
        this.streamScript(["say : 已收到 9 步剪枝增量无障碍树快照\n", "stop\n"]);
      }
      return;
    }

    this.interrupt("new_turn");
    const lower = text.toLowerCase();

    if (lower.includes("inspect") || lower.includes("树") || lower.includes("结构")) {
      this.pendingIntent = "inspect_only";
      this.streamScript(["task v1 : 抓取 9 步剪枝无障碍树增量快照\n", "inspect\n"]);
      return;
    }

    if (lower.includes("clear") || lower.includes("清除")) {
      this.streamScript(["clear\n", "say : 已清空屏幕毛玻璃与画笔批注\n", "stop\n"]);
      return;
    }

    if (lower.includes("闲聊") || lower.includes("天气")) {
      this.streamScript(["<think>Irrelevant background chatter; stay silent.</think>idle\n"]);
      return;
    }

    if (
      lower.includes("delete") ||
      lower.includes("删除") ||
      lower.includes("confirm") ||
      lower.includes("危险")
    ) {
      if (this.opts.inspectBeforeAct) {
        this.pendingIntent = "delete";
        this.streamScript(["task v1 : 敏感删除门控预审\n", "inspect\n"]);
      } else {
        this.streamScript(this.buildDeleteScript());
      }
      return;
    }

    this.triggerFillFlow(text.replace(/\s+/g, " ").slice(0, 36));
  }

  pushTextTurn(
    text: string,
    role: "user" | "feedback" = "user",
    ephemeralTail?: string
  ): void {
    this.pushTurn({ role, cleanText: text, ephemeralTail });
  }

  private triggerFillFlow(title: string): void {
    this.pendingTitle = title;
    if (this.opts.inspectBeforeAct) {
      this.pendingIntent = "fill";
      this.streamScript([`task v1 : ${title}\n`, "inspect\n"]);
      return;
    }
    this.streamScript(this.buildFillScript(title));
  }

  private buildDeleteScript(): string[] {
    const w = this.latestFrame?.width ?? 1000;
    const h = this.latestFrame?.height ?? 720;
    const x = this.cachedCoords.delete?.x ?? Math.round(w * 0.74);
    const y = this.cachedCoords.delete?.y ?? Math.round(h * 0.655);
    return [
      "<think>Destructive button detected; issuing confirm countdown ring.</think>",
      "task v1 : 敏感删除操作（需人工预审环确认）\n",
      `box ${x - 95},${y - 26},${x + 95},${y + 26} #f43f5e id danger-zone\n`,
      `label ${x - 90},${y - 36} #f43f5e style callout emphasized : [[sf:exclamationmark.triangle]] 高危操作门控\n`,
      `confirm 3500 ${x},${y} : 即将永久删除重复账单记录（按 Tab 立即放行 / Esc 取消）\n`,
      "stop\n",
    ];
  }

  private buildFillScript(title: string): string[] {
    const w = this.latestFrame?.width ?? 1000;
    const h = this.latestFrame?.height ?? 720;
    const titleInputX = this.cachedCoords.title?.x ?? Math.round(w * 0.28);
    const titleInputY = this.cachedCoords.title?.y ?? Math.round(h * 0.46);
    const amountInputX = this.cachedCoords.amount?.x ?? Math.round(w * 0.28);
    const amountInputY = this.cachedCoords.amount?.y ?? Math.round(h * 0.56);
    const submitBtnX = this.cachedCoords.submit?.x ?? Math.round(w * 0.15);
    const submitBtnY = this.cachedCoords.submit?.y ?? Math.round(h * 0.68);

    const taskHeader = this.opts.inspectBeforeAct
      ? `task.title v1 : ${title}\n`
      : `task v1 : ${title}\n`;

    return [
      `<think>Early spoken intent clear; highlight form platter, stream LiveTyping, and patch VFS notes.</think>`,
      taskHeader,
      `platter ${Math.round(w * 0.06)},${Math.round(h * 0.24)},${Math.round(w * 0.52)},${Math.round(h * 0.71)} tint #38bdf8 radius 18 id form-platter\n`,
      `label ${Math.round(w * 0.08)},${Math.round(h * 0.22)} #38bdf8 style headline emphasized : [[sf:waveform]] 双光标后台流式操作中\n`,
      `angle -15\n`,
      `move ${titleInputX},${titleInputY} 5200\n`,
      `click ${titleInputX},${titleInputY}\n`,
      `text Q4 MiniCPM-o `,
      `& Qwen3-Omni `,
      `GPU Cluster\n`,
      `sleep 180\n`,
      `move ${amountInputX},${amountInputY} 5200\n`,
      `click ${amountInputX},${amountInputY}\n`,
      `text 2560.00\n`,
      `bg ${submitBtnX - 70},${submitBtnY} ${submitBtnX + 70},${submitBtnY} #facc15\n`,
      `pen3 @4 ${submitBtnX - 78},${submitBtnY - 24} `,
      `${submitBtnX + 78},${submitBtnY - 24} `,
      `${submitBtnX + 78},${submitBtnY + 24} `,
      `${submitBtnX - 78},${submitBtnY + 24} `,
      `${submitBtnX - 78},${submitBtnY - 24} #10b981\n`,
      `click ${submitBtnX},${submitBtnY}\n`,
      `*** Begin Patch\n*** Add File: v1/notes.md\n+# Reimbursement v1\n+Item: Q4 MiniCPM-o & Qwen3-Omni GPU Cluster\n+Amount: $2,560.00\n*** End Patch\n`,
      `task.finish v1\n`,
      `angle 0\n`,
      `say : 已完成流式填表、荧光笔圈阅与 VFS 任务笔记归档\n`,
      `stop\n`,
    ];
  }

  private streamScript(chunks: string[]): void {
    const groundingTs = this.latestFrame?.captureTs ?? Date.now();
    chunks.forEach((chunk, idx) => {
      const timer = setTimeout(() => {
        this.timers.delete(timer);
        this.callbacks?.onTokenDelta(chunk, groundingTs);
        this.events.push({ type: "token_delta", delta: chunk, groundingFrameTs: groundingTs });
        if (idx === chunks.length - 1) {
          this.callbacks?.onTurnCompleted();
          this.events.push({ type: "turn_completed" });
        }
      }, idx * 38);
      this.timers.add(timer);
    });
  }

  resetWindow(seed: WindowResetSeed): void {
    if (seed.warmupFrame) this.latestFrame = seed.warmupFrame;
    this.callbacks?.onWindowResetAck?.(seed.windowId);
    this.events.push({ type: "window_reset_ack", windowId: seed.windowId });
  }

  interrupt(_reason: string): void {
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
    this.pendingIntent = "none";
  }

  async close(): Promise<void> {
    this.interrupt("close");
    this.events.end();
  }
}

export { MockDuplexProvider as MockOmniProvider };
