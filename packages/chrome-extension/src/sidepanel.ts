import {
  defineDuplexExtension,
  type AVASTimingSnapshot,
  type DuplexExtension,
  type DuplexFlagValue,
  type GatewayToClientEvent,
} from "@openskydive/protocol";
import {
  BrowserOmniRuntime,
  type ExtensionConnectionMode,
  type ExtensionSessionOptions,
} from "./direct-omni-session.js";
import type { BgToPanelEvent, PanelToBgMessage } from "./messages.js";

const statusDot = document.getElementById("statusDot")!;
const statusText = document.getElementById("statusText")!;
const exportHtmlBtn = document.getElementById("exportHtmlBtn") as HTMLButtonElement | null;
const exportTraceBtn = document.getElementById("exportTraceBtn") as HTMLButtonElement;
const connectBtn = document.getElementById("connectBtn") as HTMLButtonElement;
const toggleConfigBtn = document.getElementById("toggleConfigBtn") as HTMLButtonElement;
const configPanel = document.getElementById("configPanel")!;
const presetSelect = document.getElementById("presetSelect") as HTMLSelectElement | null;
const modeSelect = document.getElementById("modeSelect") as HTMLSelectElement;
const gatewayField = document.getElementById("gatewayField")!;
const gatewayInput = document.getElementById("gatewayInput") as HTMLInputElement;
const endpointInput = document.getElementById("endpointInput") as HTMLInputElement;
const modelInput = document.getElementById("modelInput") as HTMLInputElement;
const coordSelect = document.getElementById("coordSelect") as HTMLSelectElement;
const apiKeyInput = document.getElementById("apiKeyInput") as HTMLInputElement;
const cursorPresetSelect = document.getElementById("cursorPresetSelect") as HTMLSelectElement;
const visionScaleSelect = document.getElementById("visionScaleSelect") as HTMLSelectElement;
const speechStrategySelect = document.getElementById("speechStrategySelect") as HTMLSelectElement;
const instantTypingChk = document.getElementById("instantTypingChk") as HTMLInputElement;
const collapseSleepChk = document.getElementById("collapseSleepChk") as HTMLInputElement;
const followTabChk = document.getElementById("followTabChk") as HTMLInputElement | null;
const zeroThinkChk = document.getElementById("zeroThinkChk") as HTMLInputElement;
const audioOutputChk = document.getElementById("audioOutputChk") as HTMLInputElement;
const strictGrammarChk = document.getElementById("strictGrammarChk") as HTMLInputElement;

const taskPill = document.getElementById("taskPill")!;
const taskAlias = document.getElementById("taskAlias")!;
const taskSummary = document.getElementById("taskSummary")!;
const preemptBtn = document.getElementById("preemptBtn") as HTMLButtonElement;

const framePreview = document.getElementById("framePreview") as HTMLImageElement;
const previewPlaceholder = document.getElementById("previewPlaceholder")!;
const frameBadge = document.getElementById("frameBadge")!;
const micBtn = document.getElementById("micBtn") as HTMLButtonElement;
const orbCore = document.getElementById("orbCore")!;
const micLabel = document.getElementById("micLabel")!;

const ttftVal = document.getElementById("ttftVal")!;
const creditVal = document.getElementById("creditVal")!;
const windowVal = document.getElementById("windowVal")!;
const preemptVal = document.getElementById("preemptVal")!;

const paneDsl = document.getElementById("pane-dsl")!;
const paneChat = document.getElementById("pane-chat")!;
const paneVfs = document.getElementById("pane-vfs")!;
const paneTiming = document.getElementById("pane-timing")!;

const pickElementBtn = document.getElementById("pickElementBtn") as HTMLButtonElement;
const steeringInput = document.getElementById("steeringInput") as HTMLInputElement;
const sendBtn = document.getElementById("sendBtn") as HTMLButtonElement;

let pickerActive = false;

let bgPort: chrome.runtime.Port | null = null;
let runtime: BrowserOmniRuntime | null = null;
let connected = false;
let totalSleepCreditMs = 0;
let preemptCount = 0;
let latestViewport = { width: 1280, height: 800 };
let lastPreviewPaintMs = 0;
let lastKeyframeCaptureMs = 0;
let latestTiming: AVASTimingSnapshot | null = null;
const traceOriginWallMs = Date.now();
const sessionTrace: Array<{ ts: number; relMs: number; kind: string; detail: unknown }> = [];
const traceKeyframes: Array<{
  relMs: number;
  frameSeq: number;
  url: string;
  jpegBase64: string;
}> = [];

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function recordTrace(kind: string, detail: unknown): void {
  const now = Date.now();
  sessionTrace.push({ ts: now, relMs: now - traceOriginWallMs, kind, detail });
  if (sessionTrace.length > 500) {
    sessionTrace.shift();
  }
}

function buildTraceReport() {
  return {
    exportedAt: new Date().toISOString(),
    options: readOptions(),
    viewport: latestViewport,
    totalSleepCreditMs,
    preemptCount,
    latestTiming: runtime?.getTimingSnapshot() ?? latestTiming,
    events: [...sessionTrace],
  };
}

/**
 * Generates a 100% self-contained, zero-CDN Midscene-inspired Interactive HTML Visual Trace Report
 * embedding live Screencast keyframes, AVASTiming metrics, spoken transcripts, and Skydive DSL lines.
 */
function buildHtmlTraceReport(): string {
  const report = buildTraceReport();
  const t = report.latestTiming;
  const keyframesHtml = traceKeyframes
    .map(
      (kf) => `
      <figure class="kf-card">
        <img src="data:image/jpeg;base64,${kf.jpegBase64}" alt="Frame #${kf.frameSeq}" />
        <figcaption>+${kf.relMs}ms · Frame #${kf.frameSeq}<br/><span>${escapeHtml(kf.url || "")}</span></figcaption>
      </figure>`
    )
    .join("");

  const eventsHtml = report.events
    .map((ev) => {
      const summary =
        typeof ev.detail === "string"
          ? ev.detail
          : JSON.stringify(ev.detail);
      return `<div class="ev-row ev-${escapeHtml(ev.kind.replace(/\W+/g, "-"))}">
        <span class="ev-time">+${ev.relMs} ms</span>
        <span class="ev-kind">${escapeHtml(ev.kind)}</span>
        <code class="ev-body">${escapeHtml(summary)}</code>
      </div>`;
    })
    .join("\n");

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>OpenSkydive Visual Execution Report</title>
  <style>
    body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: #0b1120; color: #e2e8f0; padding: 24px; }
    h1 { margin: 0 0 6px; font-size: 20px; color: #38bdf8; }
    .sub { color: #94a3b8; font-size: 13px; margin-bottom: 18px; }
    .metrics { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 10px; margin-bottom: 22px; }
    .m-card { background: #111827; border: 1px solid #1e293b; border-radius: 10px; padding: 10px 12px; }
    .m-card span { display: block; font-size: 11px; color: #94a3b8; }
    .m-card strong { font-size: 16px; color: #f8fafc; }
    h2 { font-size: 14px; text-transform: uppercase; letter-spacing: 0.05em; color: #94a3b8; margin: 20px 0 10px; }
    .filmstrip { display: flex; gap: 12px; overflow-x: auto; padding-bottom: 8px; }
    .kf-card { margin: 0; min-width: 240px; max-width: 240px; background: #111827; border: 1px solid #1e293b; border-radius: 8px; overflow: hidden; }
    .kf-card img { width: 100%; display: block; }
    .kf-card figcaption { padding: 6px 8px; font-size: 11px; color: #cbd5e1; word-break: break-all; }
    .kf-card figcaption span { color: #64748b; }
    .timeline { display: flex; flex-direction: column; gap: 6px; }
    .ev-row { display: grid; grid-template-columns: 88px 132px 1fr; gap: 10px; align-items: baseline; background: #111827; border: 1px solid #1e293b; border-radius: 6px; padding: 6px 10px; font-size: 12px; }
    .ev-time { color: #64748b; font-variant-numeric: tabular-nums; }
    .ev-kind { color: #38bdf8; font-weight: 600; }
    .ev-body { color: #e2e8f0; white-space: pre-wrap; word-break: break-word; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
  </style>
</head>
<body>
  <h1>OpenSkydive Visual Execution Report</h1>
  <div class="sub">Exported ${escapeHtml(report.exportedAt)} · Mode: ${escapeHtml(report.options.mode)} · Model: ${escapeHtml(report.options.model)} · Strategy: ${escapeHtml(report.options.speechStrategy ?? "co-speech")}</div>
  <section class="metrics">
    <div class="m-card"><span>Engine TTFT</span><strong>${t ? `${t.ttftMs} ms` : "—"}</strong></div>
    <div class="m-card"><span>Mean TBT</span><strong>${t ? `${t.meanTbtMs} ms` : "—"}</strong></div>
    <div class="m-card"><span>Peak Throughput</span><strong>${t ? `${t.peakActionsPerMin} / min` : "—"}</strong></div>
    <div class="m-card"><span>Static Frame Dedupe</span><strong>${t ? `${t.frameDedupePercent}%` : "0%"}</strong></div>
    <div class="m-card"><span>sleepCredit Saved</span><strong>${report.totalSleepCreditMs} ms</strong></div>
    <div class="m-card"><span>Human Preempts</span><strong>${report.preemptCount}</strong></div>
  </section>
  <h2>Screencast Keyframes (${traceKeyframes.length})</h2>
  <div class="filmstrip">${keyframesHtml || "<div class='sub'>No screencast frames recorded yet.</div>"}</div>
  <h2>Chronological Action &amp; Speech Timeline (${report.events.length})</h2>
  <div class="timeline">${eventsHtml}</div>
</body>
</html>`;
}

// Microphone AudioWorklet streaming state
let audioCtx: AudioContext | null = null;
let micStream: MediaStream | null = null;
let audioSeq = 0;
let micActive = false;

/**
 * Low-latency gapless 24kHz/16kHz PCM16 speaker stream player (`DirectAudioDevice` browser equivalent)
 * with 0ms instant barge-in cancellation on `audio.output.clear` or `NACK`.
 */
class PcmStreamPlayer {
  private ctx: AudioContext | null = null;
  private nextStartTime = 0;
  private activeSources = new Set<AudioBufferSourceNode>();
  chunksScheduled = 0;
  clearCount = 0;

  enqueuePcm16Base64(b64: string, sampleRate = 24000): void {
    try {
      const bin = atob(b64);
      const sampleCount = bin.length >> 1;
      if (sampleCount <= 0) return;

      if (!this.ctx || this.ctx.state === "closed") {
        this.ctx = new AudioContext({ sampleRate });
        this.nextStartTime = 0;
      }
      if (this.ctx.state === "suspended") {
        void this.ctx.resume().catch(() => {});
      }

      const floats = new Float32Array(sampleCount);
      for (let i = 0; i < sampleCount; i++) {
        const lo = bin.charCodeAt(i * 2);
        const hi = bin.charCodeAt(i * 2 + 1);
        const int16 = ((hi << 8) | lo) << 16 >> 16;
        floats[i] = int16 / 32768;
      }

      const audioBuf = this.ctx.createBuffer(1, sampleCount, sampleRate);
      audioBuf.getChannelData(0).set(floats);

      const src = this.ctx.createBufferSource();
      src.buffer = audioBuf;
      src.connect(this.ctx.destination);

      const startAt = Math.max(this.ctx.currentTime + 0.015, this.nextStartTime);
      this.nextStartTime = startAt + audioBuf.duration;
      this.activeSources.add(src);
      this.chunksScheduled += 1;
      src.onended = () => {
        this.activeSources.delete(src);
      };
      src.start(startAt);
    } catch {
      // Ignore AudioContext autoplay restrictions in headless background contexts
    }
  }

  clear(): void {
    this.clearCount += 1;
    for (const src of this.activeSources) {
      try {
        src.stop();
        src.disconnect();
      } catch {
        // already stopped
      }
    }
    this.activeSources.clear();
    this.nextStartTime = 0;
  }

  get activeNodeCount(): number {
    return this.activeSources.size;
  }
}

const speakerPlayer = new PcmStreamPlayer();

let dslScrollScheduled = false;

function appendDslLog(text: string, cls = ""): void {
  const row = document.createElement("div");
  row.className = `dsl-row ${cls}`.trim();
  row.textContent = text;
  paneDsl.appendChild(row);
  while (paneDsl.childElementCount > 120) {
    paneDsl.firstElementChild?.remove();
  }
  if (!dslScrollScheduled) {
    dslScrollScheduled = true;
    requestAnimationFrame(() => {
      dslScrollScheduled = false;
      if (paneDsl.parentElement) {
        paneDsl.parentElement.scrollTop = paneDsl.parentElement.scrollHeight;
      }
    });
  }
}

function appendChatLog(role: string, text: string): void {
  const row = document.createElement("div");
  row.className = `chat-entry ${role}`;
  row.textContent = `[${role}] ${text}`;
  paneChat.appendChild(row);
  while (paneChat.childElementCount > 80) {
    paneChat.firstElementChild?.remove();
  }
}

function sendBg(msg: PanelToBgMessage): Promise<any> {
  return chrome.runtime.sendMessage(msg);
}

function syncModeDefaults(): void {
  const mode = modeSelect.value as ExtensionConnectionMode;
  gatewayField.classList.toggle("hidden", mode !== "gateway-bridge");
  if (mode === "direct-vllm-omni") {
    if (!endpointInput.value || endpointInput.value.startsWith("http")) {
      endpointInput.value = "ws://127.0.0.1:8099/v1/realtime?duplex=1";
    }
    if (!modelInput.value || modelInput.value.includes("mock")) {
      modelInput.value = "openbmb/MiniCPM-o-4_5";
    }
  } else if (mode === "direct-gemini-live") {
    if (!endpointInput.value || !endpointInput.value.includes("googleapis.com")) {
      endpointInput.value =
        "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";
    }
    if (!modelInput.value || modelInput.value.includes("MiniCPM") || modelInput.value.includes("Qwen")) {
      modelInput.value = "models/gemini-2.5-flash-native-audio-preview-12-2025";
    }
  } else if (mode === "direct-openai-sse") {
    if (!endpointInput.value || endpointInput.value.startsWith("ws")) {
      endpointInput.value = "http://127.0.0.1:8000/v1/chat/completions";
    }
    if (!modelInput.value || modelInput.value.includes("MiniCPM")) {
      modelInput.value = "Qwen/Qwen3-Omni-30B-A3B-Instruct";
    }
  }
}

let programmaticOverride = false;

function syncPresetBadgeFromMode(): void {
  if (!presetSelect) return;
  const mode = modeSelect.value;
  const ep = endpointInput.value.trim();
  const mdl = modelInput.value.trim();
  if (mode === "direct-mock") {
    presetSelect.value = "demo";
  } else if (mode === "direct-vllm-omni" && ep.includes(":8099")) {
    presetSelect.value = mdl.toLowerCase().includes("minicpm") ? "mlx-minicpmo" : "mlx-qwen3vl";
  } else if (mode === "direct-gemini-live") {
    presetSelect.value = "gemini-live";
  } else if (mode === "direct-openai-sse" && ep.includes("googleapis.com")) {
    presetSelect.value = "gemini-flash";
  } else if (mode === "gateway-bridge" && ep.includes("dashscope")) {
    presetSelect.value = "dashscope-qwen";
  } else {
    presetSelect.value = "custom";
  }
}

function applyQuickPreset(presetId: string): void {
  switch (presetId) {
    case "demo":
      modeSelect.value = "direct-mock";
      endpointInput.value = "";
      modelInput.value = "direct/openskydive-demo";
      coordSelect.value = "pixel";
      break;
    case "mlx-qwen3vl":
      modeSelect.value = "direct-vllm-omni";
      endpointInput.value = "ws://127.0.0.1:8099/v1/realtime?duplex=1";
      modelInput.value = "mlx-community/Qwen3-VL-4B-Instruct-4bit";
      coordSelect.value = "norm1000";
      visionScaleSelect.value = "hd";
      if (speechStrategySelect) speechStrategySelect.value = "co-speech";
      zeroThinkChk.checked = true;
      break;
    case "mlx-minicpmo":
      modeSelect.value = "direct-vllm-omni";
      endpointInput.value = "ws://127.0.0.1:8099/v1/realtime?duplex=1";
      modelInput.value = "mlx-community/MiniCPM-o-4_5-4bit";
      coordSelect.value = "norm1000";
      visionScaleSelect.value = "turbo";
      if (speechStrategySelect) speechStrategySelect.value = "co-speech";
      zeroThinkChk.checked = true;
      break;
    case "dashscope-qwen":
      modeSelect.value = "gateway-bridge";
      gatewayInput.value = "ws://127.0.0.1:8787/realtime/sd?protocol=openskydive-v1";
      endpointInput.value = "wss://dashscope.aliyuncs.com/api-ws/v1/realtime?model=qwen3-omni-flash-realtime";
      modelInput.value = "qwen3-omni-flash-realtime";
      coordSelect.value = "norm1000";
      visionScaleSelect.value = "turbo";
      if (speechStrategySelect) speechStrategySelect.value = "co-speech";
      break;
    case "gemini-flash":
      modeSelect.value = "direct-openai-sse";
      endpointInput.value = "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions";
      modelInput.value = "gemini-2.5-flash";
      coordSelect.value = "norm1000";
      visionScaleSelect.value = "hd";
      strictGrammarChk.checked = false;
      zeroThinkChk.checked = true;
      if (speechStrategySelect) speechStrategySelect.value = "co-speech";
      break;
    case "gemini-live":
      modeSelect.value = "direct-gemini-live";
      endpointInput.value =
        "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";
      modelInput.value = "models/gemini-2.5-flash-native-audio-latest";
      coordSelect.value = "norm1000";
      visionScaleSelect.value = "turbo";
      if (speechStrategySelect) speechStrategySelect.value = "co-speech";
      break;
    case "vllm-sse":
      modeSelect.value = "direct-openai-sse";
      endpointInput.value = "http://127.0.0.1:8000/v1/chat/completions";
      modelInput.value = "Qwen/Qwen3-VL-8B-Instruct";
      coordSelect.value = "pixel";
      strictGrammarChk.checked = true;
      zeroThinkChk.checked = true;
      break;
  }
  syncModeDefaults();
  saveSettings();
}

presetSelect?.addEventListener("change", () => {
  if (presetSelect.value === "custom") {
    configPanel.classList.remove("hidden");
    return;
  }
  applyQuickPreset(presetSelect.value);
  const needsCloudKey =
    presetSelect.value === "gemini-flash" ||
    presetSelect.value === "gemini-live" ||
    presetSelect.value === "dashscope-qwen";
  if (needsCloudKey && !apiKeyInput.value.trim()) {
    configPanel.classList.remove("hidden");
    apiKeyInput.placeholder = presetSelect.value.startsWith("gemini")
      ? "粘贴 Google AI Studio API Key (AIza...)"
      : "粘贴 DashScope API Key (sk-...)";
    apiKeyInput.focus();
    appendDslLog(`🔑 请在上方 API Key 输入框填入密钥后再点击 Connect`, "delta");
    return;
  }
  if (runtime) {
    void (async () => {
      await disconnectSession();
      await connectSession();
    })();
  }
});

modeSelect.addEventListener("change", () => {
  syncModeDefaults();
  syncPresetBadgeFromMode();
  saveSettings();
  if (runtime) {
    void (async () => {
      await disconnectSession();
      await connectSession();
    })();
  }
});

exportHtmlBtn?.addEventListener("click", () => {
  const blob = new Blob([buildHtmlTraceReport()], { type: "text/html;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `openskydive-report-${Date.now()}.html`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});

exportTraceBtn?.addEventListener("click", () => {
  const blob = new Blob([JSON.stringify(buildTraceReport(), null, 2)], {
    type: "application/json",
  });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `openskydive-trace-${Date.now()}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});

toggleConfigBtn.addEventListener("click", () => {
  configPanel.classList.toggle("hidden");
});

document.querySelectorAll<HTMLButtonElement>(".tab").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll(".tab").forEach((b) => b.classList.remove("active"));
    document.querySelectorAll(".tab-pane").forEach((p) => p.classList.remove("active"));
    btn.classList.add("active");
    document.getElementById(`pane-${btn.dataset.tab}`)?.classList.add("active");
  });
});

function readOptions(): ExtensionSessionOptions {
  return {
    mode: modeSelect.value as ExtensionConnectionMode,
    gatewayUrl: gatewayInput.value.trim(),
    omniEndpoint: endpointInput.value.trim(),
    apiKey: apiKeyInput.value.trim(),
    model: modelInput.value.trim(),
    coordSpace: coordSelect.value as "pixel" | "norm1000",
    cursorPreset: cursorPresetSelect.value as "deliberate" | "balanced" | "fast",
    visionScale: (visionScaleSelect?.value as "turbo" | "hd") || "hd",
    speechStrategy: (speechStrategySelect?.value as "co-speech" | "turn-eos") || "co-speech",
    reasoningEffort: zeroThinkChk?.checked ? "none" : "brief",
    audioOutput: Boolean(audioOutputChk?.checked),
    instantTyping: instantTypingChk.checked,
    collapseSleep: collapseSleepChk.checked,
    followActiveTab: followTabChk ? followTabChk.checked : true,
    strictGrammar: strictGrammarChk.checked,
    customInstructions: "",
  };
}

function saveSettings(): void {
  chrome.storage.local.set({ openskydiveOpts: readOptions() }).catch(() => {});
}

async function probeLocalMlxOmni(): Promise<string | null> {
  return await new Promise<string | null>((resolve) => {
    let settled = false;
    const finish = (val: string | null) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    const timer = setTimeout(() => {
      try {
        ws.close();
      } catch {}
      finish(null);
    }, 350);
    let ws: WebSocket;
    try {
      ws = new WebSocket("ws://127.0.0.1:8099/v1/realtime?duplex=1");
    } catch {
      clearTimeout(timer);
      finish(null);
      return;
    }
    ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(String(ev.data));
        if (msg?.type === "session.created") {
          clearTimeout(timer);
          ws.close();
          finish(String(msg.session?.model || "mlx-community/Qwen3-VL-4B-Instruct-4bit"));
        }
      } catch {}
    };
    ws.onerror = () => {
      clearTimeout(timer);
      finish(null);
    };
    ws.onclose = () => {
      clearTimeout(timer);
      finish(null);
    };
  });
}

async function loadSettings(): Promise<void> {
  const stored = await chrome.storage.local
    .get("openskydiveOpts")
    .catch(() => ({} as Record<string, any>));
  const o = stored?.openskydiveOpts as Partial<ExtensionSessionOptions> | undefined;
  if (o && !programmaticOverride) {
    if (o.mode) modeSelect.value = o.mode;
    if (o.gatewayUrl) gatewayInput.value = o.gatewayUrl;
    if (o.omniEndpoint) endpointInput.value = o.omniEndpoint;
    if (o.model) modelInput.value = o.model;
    if (o.coordSpace) coordSelect.value = o.coordSpace;
    if (o.cursorPreset) cursorPresetSelect.value = o.cursorPreset;
    if (o.visionScale) visionScaleSelect.value = o.visionScale;
    if (o.speechStrategy && speechStrategySelect) speechStrategySelect.value = o.speechStrategy;
    if (o.reasoningEffort) zeroThinkChk.checked = o.reasoningEffort === "none";
    if (o.audioOutput !== undefined && audioOutputChk) audioOutputChk.checked = o.audioOutput;
    if (o.instantTyping !== undefined) instantTypingChk.checked = o.instantTyping;
    if (o.collapseSleep !== undefined) collapseSleepChk.checked = o.collapseSleep;
    if (o.followActiveTab !== undefined && followTabChk) followTabChk.checked = o.followActiveTab;
    if (o.strictGrammar !== undefined) strictGrammarChk.checked = o.strictGrammar;

    // Auto-heal stale `pixel` coordSpace from older profiles when using 0..1000 native models (:8099 MLX / Qwen3-VL / Gemini)
    if (
      !programmaticOverride &&
      (endpointInput.value.includes(":8099") ||
        modeSelect.value === "direct-gemini-live" ||
        /qwen3-vl|qwen2\.5-vl|qwen3\.5|qwen.*omni|minicpm|gemini/i.test(modelInput.value))
    ) {
      coordSelect.value = "norm1000";
      if (endpointInput.value.includes(":8099") && /qwen3-vl/i.test(modelInput.value)) {
        visionScaleSelect.value = "hd";
      }
      saveSettings();
    }
  }
  syncModeDefaults();
  syncPresetBadgeFromMode();

  // Auto-select local :8099 Omni server if currently on default Demo mode and :8099 is running!
  if (!programmaticOverride && (!o || modeSelect.value === "direct-mock")) {
    const detectedModel = await probeLocalMlxOmni();
    if (detectedModel && !programmaticOverride && !runtime) {
      const preset = detectedModel.toLowerCase().includes("minicpm") ? "mlx-minicpmo" : "mlx-qwen3vl";
      if (presetSelect) presetSelect.value = preset;
      applyQuickPreset(preset);
      modelInput.value = detectedModel;
      saveSettings();
      statusText.textContent = `Ready · Local MLX Detected (:8099)`;
    }
  }

  // Zero-cold-start tab metadata prewarm on SidePanel open
  ensureBgPort();
  void sendBg({ type: "bg.prewarmTab", visionScale: readOptions().visionScale }).catch(() => {});
}

let mountedUserExtensions: DuplexExtension[] = [];
let mountedFlags: Record<string, DuplexFlagValue> = {};

function renderTimingPane(t?: AVASTimingSnapshot | null): void {
  const snap = t ?? latestTiming ?? runtime?.getTimingSnapshot() ?? null;
  if (t) latestTiming = t;
  const diag = runtime?.getDuplexDiagnostics();
  const statusEntries = diag ? Object.entries(diag.statuses) : [];
  const statusTextLine =
    statusEntries.length > 0
      ? statusEntries.map(([k, v]) => `${escapeHtml(k)}: ${escapeHtml(v)}`).join(" · ")
      : "—";
  const conflictNote =
    diag && diag.verbConflicts.length > 0 ? ` (${diag.verbConflicts.length} conflict)` : "";
  const duplexSection = diag
    ? `
    <div class="timing-group" id="timing-duplex-bus">
      <div class="timing-group-title">④ Duplex Kernel Bus (S_in ∥ S_out)</div>
      <div class="timing-row"><span>Epoch / Gen / Batch</span><strong>#${diag.epoch} · g${diag.generation} · b${diag.batchSeq}</strong></div>
      <div class="timing-row"><span>Active Extensions</span><strong>${diag.extensions.length}</strong></div>
      <div class="timing-row"><span>Extension Statuses</span><strong id="timing-ext-statuses">${statusTextLine}</strong></div>
      <div class="timing-row"><span>Custom DSL Verbs</span><strong>${diag.customVerbs.length > 0 ? escapeHtml(diag.customVerbs.join(", ")) : "—"}${conflictNote}</strong></div>
      <div class="timing-row"><span>Active Verb Mask</span><strong>${diag.activeVerbs ? escapeHtml(diag.activeVerbs.join(", ")) : "all"}</strong></div>
      <div class="timing-row"><span>Journal / Motor Acks</span><strong>${diag.entryCount} / ${diag.motorBatchesAcked}</strong></div>
      <div class="timing-row"><span>Impulse Valve (mean / max)</span><strong>${diag.meanValveUs.toFixed(1)} / ${diag.maxValveUs.toFixed(1)} µs</strong></div>
      <div class="timing-row"><span>Isolated Faults (Tap / Hook)</span><strong>${diag.tapErrors} / ${diag.extensionErrors}</strong></div>
    </div>`
    : "";
  if (!snap) {
    if (duplexSection) paneTiming.innerHTML = duplexSection;
    return;
  }
  paneTiming.innerHTML = `
    <div class="timing-group">
      <div class="timing-group-title">① User Input → First Action</div>
      <div class="timing-row"><span>submit → accepted</span><strong>${snap.submitToAcceptedMs} ms</strong></div>
      <div class="timing-row"><span>accepted → speculative begin</span><strong>${snap.acceptedToFirstActionMs} ms</strong></div>
      <div class="timing-row"><span>submit → first ready</span><strong>${snap.submitToReadyMs} ms</strong></div>
    </div>
    <div class="timing-group">
      <div class="timing-group-title">② Media &amp; Inference Engine</div>
      <div class="timing-row"><span>Engine TTFT</span><strong>${snap.ttftMs} ms</strong></div>
      <div class="timing-row"><span>Mean Inter-Token (TBT)</span><strong>${snap.meanTbtMs} ms</strong></div>
      <div class="timing-row"><span>Static ViT Frames Deduped</span><strong>${snap.staticFramesDeduped}/${snap.framesCaptured} (${snap.frameDedupePercent}%)</strong></div>
      <div class="timing-row"><span>Speculative Overlap Saved</span><strong>${snap.speculativeOverlapSavedMs} ms</strong></div>
    </div>
    <div class="timing-group">
      <div class="timing-group-title">③ Capture → Local Execution</div>
      <div class="timing-row"><span>capture → ready</span><strong>${snap.captureToReadyMs} ms</strong></div>
      <div class="timing-row"><span>ready → start (actor queue)</span><strong>${snap.readyToStartMs} ms</strong></div>
      <div class="timing-row"><span>last batch execution</span><strong>${snap.executionMs} ms</strong></div>
      <div class="timing-row"><span>sleepCredit saved</span><strong>${snap.sleepCreditSavedMs} ms</strong></div>
      <div class="timing-row"><span>Peak Action Throughput</span><strong>${snap.peakActionsPerMin} / min</strong></div>
    </div>${duplexSection}
  `;
}

function ensureBgPort(): void {
  if (bgPort) return;
  bgPort = chrome.runtime.connect({ name: "openskydive-panel" });
  bgPort.onMessage.addListener((evt: BgToPanelEvent) => {
    handleBgEvent(evt);
  });
  bgPort.onDisconnect.addListener(() => {
    bgPort = null;
  });
}

function handleBgEvent(evt: BgToPanelEvent): void {
  switch (evt.type) {
    case "panel.screencastFrame": {
      latestViewport = { width: evt.width, height: evt.height };
      const now = performance.now();
      if (!evt.unchanged || now - lastPreviewPaintMs > 500) {
        framePreview.src = `data:image/jpeg;base64,${evt.jpegBase64}`;
        framePreview.style.display = "block";
        previewPlaceholder.style.display = "none";
        lastPreviewPaintMs = now;
      }
      if (!evt.unchanged && (traceKeyframes.length === 0 || now - lastKeyframeCaptureMs >= 1200)) {
        lastKeyframeCaptureMs = now;
        traceKeyframes.push({
          relMs: Date.now() - traceOriginWallMs,
          frameSeq: evt.frameSeq,
          url: evt.url,
          jpegBase64: evt.jpegBase64,
        });
        if (traceKeyframes.length > 12) traceKeyframes.shift();
      }
      frameBadge.textContent = `Frame #${evt.frameSeq} · ${evt.width}×${evt.height} · Gen ${evt.tabGeneration}${evt.unchanged ? " · Dedup" : ""}`;
      runtime?.onScreencastFrame(evt);
      break;
    }
    case "panel.commandResults": {
      totalSleepCreditMs += evt.sleepCreditSavedMs;
      creditVal.textContent = `${totalSleepCreditMs} ms`;
      if (evt.skippedStaleCount > 0) {
        appendDslLog(`⏭ DisplayFrameFence skipped ${evt.skippedStaleCount} stale command(s)`, "cancelled");
      }
      runtime?.onCommandResults(evt);
      break;
    }
    case "panel.inspectResult": {
      recordTrace("ax.inspect", {
        nodeCount: evt.nodeCount,
        status: evt.status ?? "ok",
        preview: evt.diffMarkdown.slice(0, 240),
      });
      appendChatLog(
        "inspect",
        evt.status && evt.status !== "ok"
          ? `[${evt.status}] ${evt.diffMarkdown}`
          : `(${evt.nodeCount} nodes)\n${evt.diffMarkdown}`
      );
      runtime?.onInspectResult(
        evt.diffMarkdown,
        evt.nodeCount,
        evt.viewport,
        evt.cssViewport,
        evt.status,
        evt.elapsedMs
      );
      break;
    }
    case "panel.humanNack": {
      recordTrace("human.nack", { scope: evt.scope, reason: evt.reason });
      speakerPlayer.clear();
      preemptCount += 1;
      preemptVal.textContent = String(preemptCount);
      appendDslLog(`⚡ NACK user-input scope=${evt.scope}: ${evt.reason}`, "nack");
      runtime?.onHumanNack(evt);
      break;
    }
    case "panel.annotationsCleared": {
      appendDslLog("✕ User cleared annotations", "");
      runtime?.onUserClearedAnnotations();
      break;
    }
    case "panel.guardianEvent": {
      if (evt.stage === "started") {
        appendDslLog(`🛡 Guardian checking (${evt.commandId}): ${evt.reason}`, "delta");
      } else {
        appendDslLog(
          `🛡 Guardian ${evt.outcome?.toUpperCase()} (${evt.commandId}): ${evt.reason}`,
          evt.outcome === "blocked" ? "cancelled" : ""
        );
      }
      break;
    }
    case "panel.status": {
      statusDot.classList.toggle("online", evt.attached);
      statusText.textContent = evt.message || (evt.attached ? "Attached" : "Detached");
      break;
    }
    case "panel.elementPicked": {
      pickerActive = false;
      pickElementBtn.classList.remove("active");
      steeringInput.value = `click ${evt.imgX},${evt.imgY}`;
      appendDslLog(
        `🎯 Picked <${evt.tag}>${evt.label ? ` "${evt.label}"` : ""} -> frame @(${evt.imgX},${evt.imgY})`,
        "delta"
      );
      break;
    }
  }
}

function handleRuntimeEvent(evt: GatewayToClientEvent): void {
  switch (evt.type) {
    case "session.created": {
      recordTrace("session.created", { model: evt.model, provider: evt.provider });
      statusDot.classList.add("online");
      statusText.textContent = `${evt.model} (${evt.capabilities.nativeFullDuplex ? "Full-Duplex" : "Stream"})`;
      appendDslLog(`✓ Session ready: ${evt.model}`);
      if (evt.provider === "mock" || evt.model.includes("demo")) {
        appendDslLog(
          `ℹ 当前为离线演示模式（固定回放 Q4 算力账单，不识别真实语音）；如需真实语音识别，请在上方模型栏切换为 Local Apple Silicon 模型`,
          "delta"
        );
      }
      break;
    }
    case "computer.commands": {
      // Dispatch to Background CDP Actor FIRST on the 0ms critical path before DOM logging!
      void sendBg({
        type: "bg.executeUpdates",
        batchSeq: evt.batchSeq,
        preemptSequence: evt.preemptSequence,
        updates: evt.updates,
      });
      for (const u of evt.updates) {
        if (u.op === "delta" && u.typingDelta) {
          appendDslLog(`[delta LiveTyping] "${u.typingDelta}"`, "delta");
        } else if (u.op === "ready" && u.rawLine) {
          recordTrace("dsl.ready", { id: u.id, line: u.rawLine.trim() });
          appendDslLog(`[ready] ${u.rawLine.replace(/\n/g, " ↵ ")}`);
        } else if (u.op === "cancelled") {
          recordTrace("dsl.cancelled", { id: u.id, reason: u.reason });
          appendDslLog(`[cancelled] ${u.reason ?? u.id}`, "cancelled");
        }
      }
      break;
    }
    case "computer.label.updated": {
      const t = evt.task;
      taskPill.classList.remove("hidden");
      taskAlias.textContent = t.alias;
      taskSummary.textContent = `${t.summary}${t.status === "completed" ? " ✓" : ""}`;
      void sendBg({
        type: "bg.setTaskBadge",
        badge: t.status === "active" ? `${t.alias} · ${t.summary.slice(0, 16)}` : null,
      });
      break;
    }
    case "computer.safety.started": {
      appendDslLog(`🛡 Safety check (${evt.commandId}): ${evt.reason}`, "delta");
      break;
    }
    case "computer.safety.finished": {
      appendDslLog(
        `🛡 Safety ${evt.outcome.toUpperCase()} (${evt.commandId})${evt.explanation ? `: ${evt.explanation}` : ""}`,
        evt.outcome === "blocked" ? "cancelled" : ""
      );
      break;
    }
    case "vfs.updated": {
      paneVfs.replaceChildren();
      for (const f of evt.files) {
        const card = document.createElement("div");
        card.className = "vfs-card";
        card.textContent = `📄 ${f.path} (rev ${f.revision})\n${f.preview}`;
        paneVfs.appendChild(card);
      }
      break;
    }
    case "context.window.updated": {
      windowVal.textContent = `#${evt.windowId} · ${evt.usedPercent}%`;
      if (evt.resetTriggered) {
        appendDslLog(`♻ Context compacted -> Window #${evt.windowId}`, "delta");
      }
      break;
    }
    case "transcript.delta": {
      recordTrace(`transcript.${evt.role}`, evt.delta);
      appendChatLog(evt.role, evt.delta);
      if (evt.role === "user" && evt.delta.trim()) {
        appendDslLog(`🎙 语音识别: "${evt.delta.trim()}"`, "delta");
      }
      break;
    }
    case "audio.output.delta": {
      speakerPlayer.enqueuePcm16Base64(evt.pcm16Base64, evt.sampleRate);
      break;
    }
    case "audio.output.clear": {
      speakerPlayer.clear();
      break;
    }
    case "frame.telemetry": {
      if (evt.ttftMs !== undefined) {
        ttftVal.textContent = `${evt.ttftMs} ms`;
      }
      preemptCount = evt.preemptSequence;
      preemptVal.textContent = String(preemptCount);
      windowVal.textContent = `#${evt.windowId} · ${evt.windowUsedPercent}%`;
      if (evt.timing) {
        renderTimingPane(evt.timing);
      }
      break;
    }
    case "error": {
      appendDslLog(`⚠ [${evt.code}] ${evt.message}`, "cancelled");
      break;
    }
  }
}

async function connectSession(): Promise<void> {
  saveSettings();
  ensureBgPort();
  const opts = readOptions();

  runtime?.stop();
  runtime = new BrowserOmniRuntime(
    {
      ...opts,
      extensions: [...mountedUserExtensions],
      flags: { ...mountedFlags },
      ui: {
        hasUI: true,
        notify: (message, level, extensionName) => {
          const prefix = level === "error" ? "⚠ " : level === "warning" ? "! " : "";
          appendChatLog("system", `${prefix}[${extensionName}] ${message}`);
          appendDslLog(`${prefix}[${extensionName}] ${message}`, level === "error" ? "cancelled" : "ready");
        },
        onStatusChange: () => {
          renderTimingPane();
        },
      },
    },
    handleRuntimeEvent
  );

  const attachRes = await sendBg({
    type: "bg.attachActiveTab",
    cursorPreset: opts.cursorPreset,
    collapseSleep: opts.collapseSleep,
    visionScale: opts.visionScale,
    followActiveTab: opts.followActiveTab,
  });
  if (!attachRes?.ok) {
    runtime.stop();
    runtime = null;
    appendDslLog(`⚠ CDP attach error: ${attachRes?.error ?? "unknown"}`, "cancelled");
    statusText.textContent = attachRes?.error ?? "Attach failed";
    return;
  }

  try {
    preemptCount = 0;
    preemptVal.textContent = "0";
    await runtime.start(latestViewport.width, latestViewport.height);
    connected = true;
    connectBtn.textContent = "Disconnect";
  } catch (err: any) {
    appendDslLog(`⚠ Runtime connect failed: ${err?.message ?? err}`, "cancelled");
  }
}

async function disconnectSession(): Promise<void> {
  await stopMicrophone();
  runtime?.stop();
  runtime = null;
  await sendBg({ type: "bg.detachTab" });
  connected = false;
  connectBtn.textContent = "Connect";
  statusDot.classList.remove("online");
  statusText.textContent = "Disconnected";
}

connectBtn.addEventListener("click", () => {
  if (connected) {
    void disconnectSession();
  } else {
    void connectSession();
  }
});

preemptBtn.addEventListener("click", () => {
  void sendBg({ type: "bg.preemptAll", reason: "User clicked Stop in SidePanel" });
  runtime?.onHumanNack({
    type: "panel.humanNack",
    scope: "escape",
    retiredFrameTs: Date.now(),
    tabGeneration: 1,
    reason: "User clicked Stop in SidePanel",
  });
});

async function startMicrophone(): Promise<void> {
  if (!connected) {
    await connectSession();
  }
  try {
    micStream = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        sampleRate: 16000,
        echoCancellation: true,
        noiseSuppression: true,
      },
    });
  } catch (err: any) {
    if (err?.name === "NotAllowedError" || String(err?.message ?? "").includes("dismissed")) {
      appendChatLog("system", "正在打开一次性麦克风授权标签页…");
      await chrome.tabs.create({ url: chrome.runtime.getURL("mic-permission.html") });
      return;
    }
    appendDslLog(`⚠ Mic error: ${err?.message ?? err}`, "cancelled");
    return;
  }

  audioCtx = new AudioContext({ sampleRate: 16000 });
  await audioCtx.audioWorklet.addModule(chrome.runtime.getURL("audio-worklet.js"));
  const source = audioCtx.createMediaStreamSource(micStream);
  const worklet = new AudioWorkletNode(audioCtx, "skydive-pcm-worklet", {
    processorOptions: { packetMs: 10 },
  });

  worklet.port.onmessage = (ev) => {
    const { pcm16Buffer, rms, sampleRate, durationMs } = ev.data;
    const scale = 1 + Math.min(0.45, rms * 4.2);
    orbCore.style.transform = `scale(${scale.toFixed(3)})`;
    audioSeq += 1;
    runtime?.onMicAudioPacket(pcm16Buffer, sampleRate, durationMs, rms, audioSeq);
  };

  source.connect(worklet);
  micActive = true;
  micBtn.classList.add("listening");
  micLabel.textContent = "🔴 Listening";
}

async function stopMicrophone(): Promise<void> {
  if (!micActive) return;
  micActive = false;
  runtime?.commitAudio();
  micStream?.getTracks().forEach((t) => t.stop());
  micStream = null;
  await audioCtx?.close().catch(() => {});
  audioCtx = null;
  orbCore.style.transform = "scale(1)";
  micBtn.classList.remove("listening");
  micLabel.textContent = "🎙 Mic Off";
}

micBtn.addEventListener("click", () => {
  if (micActive) {
    void stopMicrophone();
  } else {
    void startMicrophone();
  }
});

function deriveGatewayHttpBase(wsOrHttpUrl: string): string | null {
  try {
    const u = new URL(wsOrHttpUrl.trim());
    u.protocol = u.protocol === "wss:" ? "https:" : "http:";
    u.pathname = "";
    u.search = "";
    u.hash = "";
    return u.toString().replace(/\/$/, "");
  } catch {
    return null;
  }
}

async function handleSlashCommand(cmdLine: string): Promise<boolean> {
  const [cmdRaw] = cmdLine.trim().split(/\s+/, 1);
  const cmd = cmdRaw.toLowerCase();

  if (cmd === "/help" || cmd === "/?") {
    const extCmds =
      runtime
        ?.getCommands()
        .map((c) => `/${c.name}${c.description ? ` (${c.description})` : ""}`)
        .join(", ") || "—";
    const helpMsg =
      `[DuplexBus Commands] Built-in: /help, /extensions (/ext), /verbs [all|v1,v2,...], /reload, /preempt (/stop) | Extension commands: ${extCmds}`;
    appendChatLog("system", helpMsg);
    appendDslLog(helpMsg, "ready");
    return true;
  }

  if (cmd === "/verbs") {
    const arg = cmdLine.trim().slice(cmdRaw.length).trim();
    if (modeSelect.value === "gateway-bridge") {
      const httpBase = deriveGatewayHttpBase(gatewayInput.value);
      if (httpBase) {
        try {
          if (!arg) {
            const resp = await fetch(`${httpBase}/api/extensions`);
            if (resp.ok) {
              const gw = (await resp.json()) as {
                activeVerbs?: string[] | null;
                customVerbs?: string[];
              };
              const activeDesc = gw.activeVerbs ? gw.activeVerbs.join(", ") : "all (unmasked)";
              const msg = `[DuplexBus /verbs] gateway activeVerbs=[${activeDesc}] | customVerbs=[${(gw.customVerbs ?? []).join(", ") || "none"}]`;
              appendChatLog("system", msg);
              appendDslLog(msg, "ready");
              return true;
            }
          } else {
            const lowerGwArg = arg.toLowerCase();
            const gwNextVerbs =
              lowerGwArg === "all" || lowerGwArg === "*" || lowerGwArg === "reset"
                ? null
                : arg
                    .split(/[\s,]+/)
                    .map((v) => v.trim())
                    .filter(Boolean);
            const resp = await fetch(`${httpBase}/api/verbs`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ verbs: gwNextVerbs }),
            });
            if (resp.ok) {
              const gw = (await resp.json()) as { activeVerbs?: string[] | null };
              runtime?.setActiveVerbs(gwNextVerbs);
              renderTimingPane();
              const msg = `[DuplexBus /verbs] Updated gateway activeVerbs=[${gw.activeVerbs ? gw.activeVerbs.join(", ") : "all"}]`;
              appendChatLog("system", msg);
              appendDslLog(msg, "ready");
              return true;
            }
          }
        } catch {
          // Fall back to local runtime if bridge lacks /api/verbs
        }
      }
    }
    if (!runtime) {
      const msg = "[DuplexBus /verbs] Connect a session first to inspect or update active DSL verbs.";
      appendChatLog("system", msg);
      appendDslLog(msg, "ready");
      return true;
    }
    if (!arg) {
      const diag = runtime.getDuplexDiagnostics();
      const activeDesc = diag.activeVerbs ? diag.activeVerbs.join(", ") : "all (unmasked)";
      const msg = `[DuplexBus /verbs] activeVerbs=[${activeDesc}] | customVerbs=[${diag.customVerbs.join(", ") || "none"}]`;
      appendChatLog("system", msg);
      appendDslLog(msg, "ready");
      return true;
    }
    const lowerArg = arg.toLowerCase();
    const nextVerbs =
      lowerArg === "all" || lowerArg === "*" || lowerArg === "reset"
        ? null
        : arg
            .split(/[\s,]+/)
            .map((v) => v.trim())
            .filter(Boolean);
    const diag = runtime.setActiveVerbs(nextVerbs);
    renderTimingPane();
    const msg = `[DuplexBus /verbs] Updated activeVerbs=[${diag.activeVerbs ? diag.activeVerbs.join(", ") : "all"}]`;
    appendChatLog("system", msg);
    appendDslLog(msg, "ready");
    return true;
  }

  if (cmd === "/extensions" || cmd === "/ext") {
    const localDiag = runtime?.getDuplexDiagnostics();
    const cmdList = localDiag?.commands?.length
      ? localDiag.commands.map((c) => `/${c}`).join(", ")
      : "—";
    const activeVerbsDesc = localDiag?.activeVerbs ? localDiag.activeVerbs.join(",") : "all";
    const statusSummary = localDiag
      ? Object.entries(localDiag.statuses)
          .map(([k, v]) => `${k}=${v}`)
          .join(",")
      : "";
    const flagSummary = localDiag
      ? Object.entries(localDiag.flags)
          .filter(([, v]) => v !== undefined)
          .map(([k, v]) => `--${k}=${String(v)}`)
          .join(",")
      : "";
    let msg = localDiag
      ? `[DuplexBus epoch=#${localDiag.epoch} gen=#${localDiag.generation}] extensions=[${localDiag.extensions.join(", ")}] verbs=[${localDiag.customVerbs.join(", ") || "core-33"}] activeVerbs=[${activeVerbsDesc}] commands=[${cmdList}]${flagSummary ? ` flags=[${flagSummary}]` : ""} entries=${localDiag.entryCount} motorAcks=${localDiag.motorBatchesAcked}${statusSummary ? ` statuses=[${statusSummary}]` : ""} valves=${localDiag.valveCalls} (mean=${localDiag.meanValveUs}µs, max=${localDiag.maxValveUs}µs) tapErrors=${localDiag.tapErrors} extErrors=${localDiag.extensionErrors}`
      : "[DuplexBus] Session not connected yet.";
    if (modeSelect.value === "gateway-bridge") {
      const httpBase = deriveGatewayHttpBase(gatewayInput.value);
      if (httpBase) {
        try {
          const resp = await fetch(`${httpBase}/api/extensions`);
          if (resp.ok) {
            const gw = (await resp.json()) as { loadedExtensions?: string[]; activeSessions?: number };
            msg += ` | gateway=[${(gw.loadedExtensions ?? []).join(", ")}] (${gw.activeSessions ?? 0} sessions)`;
          }
        } catch {
          // Gateway HTTP endpoint optional in custom bridge setups
        }
      }
    }
    appendChatLog("system", msg);
    appendDslLog(msg, "ready");
    return true;
  }

  if (cmd === "/reload") {
    const localDiag = runtime?.reloadExtensions(mountedUserExtensions) ?? null;
    renderTimingPane();
    let gwNote = "";
    if (modeSelect.value === "gateway-bridge") {
      const httpBase = deriveGatewayHttpBase(gatewayInput.value);
      if (httpBase) {
        try {
          const resp = await fetch(`${httpBase}/api/extensions/reload`, { method: "POST" });
          if (resp.ok) {
            const gw = (await resp.json()) as { loadedExtensions?: string[]; reloadedSessions?: number };
            gwNote = ` + gateway reloaded [${(gw.loadedExtensions ?? []).join(", ")}] (${gw.reloadedSessions ?? 0} sessions)`;
          }
        } catch {
          // Ignore if bridge lacks HTTP endpoint
        }
      }
    }
    const summary = localDiag
      ? `[DuplexBus /reload] Hot-reloaded [${localDiag.extensions.join(", ")}] (epoch=#${localDiag.epoch} preserved, gen=#${localDiag.generation} fenced & VFS preserved)${gwNote}`
      : `[DuplexBus /reload] Queued ${mountedUserExtensions.length} extension(s) for next session${gwNote}`;
    appendChatLog("system", summary);
    appendDslLog(summary, "ready");
    return true;
  }

  if (cmd === "/preempt" || cmd === "/stop") {
    preemptBtn.click();
    return true;
  }

  if (cmd === "/co" || cmd === "/cospeak") {
    const coBody = cmdLine.replace(/^\/\S+\s*/, "").trim();
    if (!coBody) {
      appendChatLog("system", "Usage: /co <simultaneous co-speech instruction>");
      return true;
    }
    if (!connected) await connectSession();
    if (modeSelect.value === "gateway-bridge") {
      const httpBase = deriveGatewayHttpBase(gatewayInput.value);
      if (httpBase) {
        try {
          const resp = await fetch(`${httpBase}/api/cospeak`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ text: coBody }),
          });
          if (resp.ok) {
            const gwOut = (await resp.json()) as { epoch?: number };
            appendChatLog("system", `[coSpeak epoch=#${gwOut.epoch ?? "?"}] "${coBody}"`);
            return true;
          }
        } catch {
          // Fall through to local runtime
        }
      }
    }
    const localOut = runtime?.coSpeakText(coBody);
    appendChatLog("system", `[coSpeak epoch=#${localOut?.epoch ?? "?"}] "${coBody}"`);
    return true;
  }

  // Dispatch extension-registered `/command` (`bus.registerCommand`):
  // In Gateway Bridge mode, execute against the live Gateway session kernel FIRST so commands like
  // `/guide` and `/compact` mutate the active Gateway `OmniSession` rather than an idle local runtime.
  if (modeSelect.value === "gateway-bridge") {
    const httpBase = deriveGatewayHttpBase(gatewayInput.value);
    if (httpBase) {
      try {
        const resp = await fetch(`${httpBase}/api/commands`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ command: cmdLine }),
        });
        if (resp.ok) {
          const gwRes = (await resp.json()) as { handled?: boolean; name?: string; output?: string };
          if (gwRes.handled) {
            const text = `[/${gwRes.name}] ${gwRes.output ?? "OK"}`;
            appendChatLog("system", text);
            appendDslLog(text, "ready");
            return true;
          }
        }
      } catch {
        // Fall through to local runtime if bridge lacks /api/commands
      }
    }
  }
  if (runtime) {
    const localRes = await runtime.executeCommand(cmdLine);
    if (localRes.handled) {
      renderTimingPane();
      const text = `[/${localRes.name}] ${localRes.output ?? "OK"}`;
      appendChatLog("system", text);
      appendDslLog(text, "ready");
      return true;
    }
  }

  return false;
}

async function submitPromptText(raw?: string): Promise<void> {
  const text = (raw ?? steeringInput.value).trim();
  if (!text) return;
  if (!raw) steeringInput.value = "";
  if (text.startsWith("/") && (await handleSlashCommand(text))) {
    return;
  }
  if (!connected) {
    await connectSession();
  }
  runtime?.submitSteeringText(text);
}

pickElementBtn.addEventListener("click", async () => {
  if (!connected) {
    await connectSession();
  }
  pickerActive = !pickerActive;
  pickElementBtn.classList.toggle("active", pickerActive);
  await sendBg({ type: "bg.setPickerMode", enabled: pickerActive });
});

sendBtn.addEventListener("click", () => {
  void submitPromptText();
});

steeringInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    void submitPromptText();
  }
});

document.querySelectorAll<HTMLButtonElement>(".chip").forEach((chip) => {
  chip.addEventListener("click", () => {
    const p = chip.dataset.prompt;
    if (p) void submitPromptText(p);
  });
});

chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type === "ext.micPermissionGranted" && !micActive) {
    void startMicrophone();
  }
});

// Expose programmatic hook on `window` for automated Playwright E2E inspection & testing
(window as any).__OPENSKYDIVE_PANEL_API__ = {
  connectSession,
  disconnectSession,
  submitPromptText,
  pushPcm16Base64: (
    pcmB64: string,
    sampleRate: number,
    durationMs: number,
    rms: number,
    seq: number
  ) => {
    const bin = atob(pcmB64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    runtime?.onMicAudioPacket(bytes.buffer, sampleRate, durationMs, rms, seq);
  },
  commitAudio: () => runtime?.commitAudio(),
  defineDuplexExtension,
  useExtension: (ext: DuplexExtension) => {
    mountedUserExtensions.push(ext);
    const diag = runtime?.useExtension(ext) ?? null;
    renderTimingPane();
    return diag;
  },
  reloadExtensions: (exts: DuplexExtension[]) => {
    mountedUserExtensions = [...exts];
    const diag = runtime?.reloadExtensions(exts) ?? null;
    renderTimingPane();
    return diag;
  },
  setActiveVerbs: (verbs: readonly string[] | null) => runtime?.setActiveVerbs(verbs) ?? null,
  getActiveVerbs: () => runtime?.getActiveVerbs() ?? null,
  setFlag: (name: string, value: DuplexFlagValue) => {
    const clean = name.trim().replace(/^--+/, "").toLowerCase();
    if (clean) mountedFlags[clean] = value;
    const diag = runtime?.setFlag(name, value) ?? null;
    renderTimingPane();
    return diag;
  },
  getFlag: (name: string) => runtime?.getFlag(name),
  followUpText: (text: string) => runtime?.followUpText(text) ?? null,
  getDuplexDiagnostics: () => runtime?.getDuplexDiagnostics() ?? null,
  getTimingSnapshot: () => runtime?.getTimingSnapshot() ?? latestTiming,
  getSessionTrace: () => buildTraceReport(),
  getHtmlTraceReport: () => buildHtmlTraceReport(),
  getAudioPlayerStats: () => ({
    chunksScheduled: speakerPlayer.chunksScheduled,
    clearCount: speakerPlayer.clearCount,
    activeNodeCount: speakerPlayer.activeNodeCount,
  }),
  setOptions: (partial: Partial<ExtensionSessionOptions>) => {
    programmaticOverride = true;
    if (partial.mode) {
      modeSelect.value = partial.mode;
      syncModeDefaults();
    }
    if (partial.gatewayUrl !== undefined) gatewayInput.value = partial.gatewayUrl;
    if (partial.omniEndpoint !== undefined) endpointInput.value = partial.omniEndpoint;
    if (partial.apiKey !== undefined) apiKeyInput.value = partial.apiKey;
    if (partial.model !== undefined) modelInput.value = partial.model;
    if (partial.coordSpace) {
      coordSelect.value = partial.coordSpace;
      if (partial.coordSpace === "pixel" && !partial.visionScale) {
        visionScaleSelect.value = "hd";
      }
    }
    if (partial.cursorPreset) cursorPresetSelect.value = partial.cursorPreset;
    if (partial.visionScale) visionScaleSelect.value = partial.visionScale;
    if (partial.speechStrategy && speechStrategySelect) {
      speechStrategySelect.value = partial.speechStrategy;
    }
    if (partial.reasoningEffort) zeroThinkChk.checked = partial.reasoningEffort === "none";
    if (partial.audioOutput !== undefined && audioOutputChk) audioOutputChk.checked = partial.audioOutput;
    if (partial.followActiveTab !== undefined && followTabChk) followTabChk.checked = partial.followActiveTab;
    if (partial.strictGrammar !== undefined) strictGrammarChk.checked = partial.strictGrammar;
  },
};

void loadSettings();
