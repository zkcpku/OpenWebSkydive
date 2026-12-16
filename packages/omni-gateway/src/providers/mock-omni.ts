import type { OmniSessionConfig } from "@openskydive/protocol";
import type {
  AdapterCallbacks,
  AdapterConnectResult,
  AudioChunkPacket,
  OmniRealtimeAdapter,
  VideoFramePacket,
} from "./types.js";

/**
 * Zero-GPU Interactive Mock Omni Engine exercising all Skydive mechanisms:
 * - `<think>` internal chain-of-thought + `SpokenTaskAlias (v1)` early activation
 * - `platter` + `box` + `label` (`[[sf:sparkles]]`) Liquid Glass annotations
 * - `move` + `angle` + `click` Dual-Cursor background dispatch
 * - Speculative `begin -> delta -> ready` `LiveTyping`
 * - `sleep` (`sleepCredit` RTT deduction)
 * - `ink` (`pen` & `bg` highlighter) streaming strokes
 * - `*** Begin Patch ... *** End Patch` VFS task note persistence
 * - `confirm 3500 X,Y` countdown ring & `inspect` 9-step AXTree pruner
 */
export class MockOmniAdapter implements OmniRealtimeAdapter {
  private callbacks: AdapterCallbacks | null = null;
  private latestFrame: VideoFramePacket | null = null;
  private timers = new Set<NodeJS.Timeout>();
  private voiceEnergyTicks = 0;
  private voiceTriggered = false;

  async connect(
    _config: OmniSessionConfig,
    _systemPrompt: string,
    callbacks: AdapterCallbacks
  ): Promise<AdapterConnectResult> {
    this.callbacks = callbacks;
    return {
      model: "mock/openskydive-omni-showcase",
      nativeFullDuplex: true,
      videoInterleaved: true,
    };
  }

  pushVideoFrame(frame: VideoFramePacket): void {
    this.latestFrame = frame;
  }

  pushAudioChunk(audio: AudioChunkPacket): void {
    if (audio.rms > 0.025) {
      this.voiceEnergyTicks += 1;
      if (this.voiceEnergyTicks === 8 && !this.voiceTriggered) {
        this.voiceTriggered = true;
        this.callbacks?.onUserTranscriptDelta("帮我把页面里的报销单填好并标出重点…");
        this.streamScript(this.buildPlaygroundDemoScript("语音抢跑：自动填写报销单并圈出重点"));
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
      this.streamScript(this.buildPlaygroundDemoScript("语音指令：自动填写报销单"));
    }
    this.voiceTriggered = false;
    this.voiceEnergyTicks = 0;
  }

  pushTextTurn(text: string, role: "user" | "feedback" = "user"): void {
    if (role === "feedback") {
      // Do not loop infinitely on inspect/NACK feedback in mock mode unless inspect returned tree
      if (text.includes("[inspect AXTree")) {
        this.streamScript(["say : 已收到 9 步剪枝增量无障碍树快照\n", "stop\n"]);
      }
      return;
    }

    this.interrupt("new_turn");
    const lower = text.toLowerCase();

    if (lower.includes("inspect") || lower.includes("树") || lower.includes("结构")) {
      this.streamScript([
        "task v1 : 抓取 9 步剪枝无障碍树增量快照\n",
        "inspect\n",
      ]);
      return;
    }

    if (lower.includes("delete") || lower.includes("删除") || lower.includes("confirm") || lower.includes("危险")) {
      const w = this.latestFrame?.width ?? 1000;
      const h = this.latestFrame?.height ?? 720;
      const x = Math.round(w * 0.74);
      const y = Math.round(h * 0.655);
      this.streamScript([
        "<think>Destructive button detected; issuing confirm countdown ring.</think>",
        "task v1 : 敏感删除操作（需人工预审环确认）\n",
        `box ${x - 95},${y - 26},${x + 95},${y + 26} #f43f5e id danger-zone\n`,
        `label ${x - 90},${y - 36} #f43f5e style callout emphasized : [[sf:exclamationmark.triangle]] 高危操作门控\n`,
        `confirm 3500 ${x},${y} : 即将永久删除重复账单记录（按 Tab 立即放行 / Esc 取消）\n`,
        "stop\n",
      ]);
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

    this.streamScript(this.buildPlaygroundDemoScript(text.replace(/\s+/g, " ").slice(0, 36)));
  }

  private buildPlaygroundDemoScript(title: string): string[] {
    const w = this.latestFrame?.width ?? 1000;
    const h = this.latestFrame?.height ?? 720;
    // Target playground's deterministic layout coordinates
    const titleInputX = Math.round(w * 0.28);
    const titleInputY = Math.round(h * 0.46);
    const amountInputX = Math.round(w * 0.28);
    const amountInputY = Math.round(h * 0.56);
    const submitBtnX = Math.round(w * 0.15);
    const submitBtnY = Math.round(h * 0.68);

    return [
      `<think>Early spoken intent clear; create v1 task, highlight form platter, stream LiveTyping, and patch VFS notes.</think>`,
      `task v1 : ${title}\n`,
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
      `ink ${submitBtnX - 78},${submitBtnY - 24} `,
      `${submitBtnX + 78},${submitBtnY - 24} `,
      `${submitBtnX + 78},${submitBtnY + 24} `,
      `${submitBtnX - 78},${submitBtnY + 24} `,
      `${submitBtnX - 78},${submitBtnY - 24} #10b981\n`,
      `click ${submitBtnX},${submitBtnY}\n`,
      `*** Begin Patch\n*** Add File: v1/notes.md\n+# Reimbursement Task v1\n+Item: Q4 MiniCPM-o & Qwen3-Omni GPU Cluster\n+Amount: $2,560.00\n*** End Patch\n`,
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
        if (idx === chunks.length - 1) {
          this.callbacks?.onTurnCompleted();
        }
      }, idx * 40);
      this.timers.add(timer);
    });
  }

  interrupt(_reason: string): void {
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
  }

  async close(): Promise<void> {
    this.interrupt("close");
  }
}
