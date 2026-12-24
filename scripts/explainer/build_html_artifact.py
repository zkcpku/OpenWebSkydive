#!/usr/bin/env python3
"""
Step 3 of the Deterministic Codebase Explainer Pipeline:
Embeds `timing.json` + real OpenWebSkydive codebase structures into a zero-dependency,
dual-mode HTML5 Canvas + Interactive Whiteboard artifact (`docs/assets/architecture-explainer.html`).

- Video Capture Mode (`?capture=1&lang=zh|en`): Exposes `window.seek(t, lang)` and
  `window.captureFrameJpeg(t, lang)` over a crisp 1920x1080 canvas for zero-drop FFmpeg piping.
- Interactive Artifact Mode (default in browser): Adds clickable 7-stage pipeline jumper,
  play/pause (`Space`), timeline scrubber, and instant `中文 / English` toggle.
"""

from __future__ import annotations

import json
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
TIMING_PATH = ROOT / "bench-artifacts" / "explainer-build" / "timing.json"
OUT_HTML = ROOT / "docs" / "assets" / "architecture-explainer.html"

HTML_TEMPLATE = r"""<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>OpenWebSkydive — Full-Duplex Stream Harness Interactive Architecture</title>
<style>
  :root {
    color-scheme: dark;
    --bg: #070b14;
    --panel: #0f172a;
    --border: #1e293b;
    --accent: #38bdf8;
    --text: #f8fafc;
    --muted: #94a3b8;
  }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    background: var(--bg);
    color: var(--text);
    font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Inter", "Segoe UI", sans-serif;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    min-height: 100vh;
    padding: 16px;
    user-select: none;
  }
  body.capture-mode {
    padding: 0;
    margin: 0;
    overflow: hidden;
    width: 1920px;
    height: 1080px;
    display: block;
  }
  .stage-shell {
    width: min(100%, 1440px);
    display: flex;
    flex-direction: column;
    gap: 12px;
  }
  body.capture-mode .stage-shell {
    width: 1920px;
    height: 1080px;
    gap: 0;
  }
  .canvas-wrap {
    position: relative;
    width: 100%;
    aspect-ratio: 16 / 9;
    border-radius: 14px;
    overflow: hidden;
    border: 1px solid #1e293b;
    box-shadow: 0 24px 64px rgba(0, 0, 0, 0.65);
    background: #080d1a;
  }
  body.capture-mode .canvas-wrap {
    width: 1920px;
    height: 1080px;
    border-radius: 0;
    border: none;
    box-shadow: none;
  }
  canvas#stage-canvas {
    width: 100%;
    height: 100%;
    display: block;
    cursor: pointer;
  }
  .toolbar {
    display: flex;
    align-items: center;
    gap: 12px;
    background: #0f172a;
    border: 1px solid #1e293b;
    border-radius: 12px;
    padding: 10px 16px;
    flex-wrap: wrap;
  }
  body.capture-mode .toolbar {
    display: none !important;
  }
  button.ctrl-btn {
    background: #1e293b;
    color: #f8fafc;
    border: 1px solid #334155;
    border-radius: 8px;
    padding: 6px 14px;
    font-size: 13px;
    font-weight: 600;
    cursor: pointer;
    transition: all 0.15s ease;
  }
  button.ctrl-btn:hover { background: #334155; border-color: #475569; }
  button.ctrl-btn.active { background: #0284c7; border-color: #38bdf8; color: #fff; }
  input[type="range"].scrubber {
    flex: 1;
    min-width: 180px;
    accent-color: #38bdf8;
    cursor: pointer;
  }
  .time-readout {
    font-family: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
    font-size: 12.5px;
    color: #94a3b8;
    min-width: 108px;
    text-align: right;
  }
  .stage-jumps {
    display: grid;
    grid-template-columns: repeat(7, 1fr);
    gap: 8px;
  }
  body.capture-mode .stage-jumps {
    display: none !important;
  }
  button.jump-pill {
    background: #0f172a;
    border: 1px solid #1e293b;
    border-radius: 8px;
    padding: 8px 8px;
    text-align: left;
    color: #cbd5e1;
    cursor: pointer;
    transition: all 0.15s ease;
  }
  button.jump-pill:hover { border-color: #38bdf8; background: #132038; }
  button.jump-pill.active {
    border-color: #38bdf8;
    background: rgba(56, 189, 248, 0.14);
    color: #fff;
  }
  .jump-pill .num {
    font-family: ui-monospace, "SF Mono", Menlo, monospace;
    font-size: 11px;
    color: #38bdf8;
    font-weight: 700;
  }
  .jump-pill .lbl {
    font-size: 12px;
    font-weight: 600;
    margin-top: 2px;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
</style>
</head>
<body>
  <div class="stage-shell">
    <div class="canvas-wrap">
      <canvas id="stage-canvas" width="1920" height="1080"></canvas>
    </div>
    <div class="toolbar">
      <button id="btn-play" class="ctrl-btn active">⏸ Pause</button>
      <input id="scrubber" class="scrubber" type="range" min="0" max="54.45" step="0.02" value="0" />
      <span id="time-readout" class="time-readout">00.0s / 54.4s</span>
      <button id="btn-zh" class="ctrl-btn active">中文视图</button>
      <button id="btn-en" class="ctrl-btn">English</button>
    </div>
    <div id="stage-jumps" class="stage-jumps"></div>
  </div>

<script>
const TIMING_DATA = __TIMING_JSON__;

const STAGE_DETAILS = [
  {
    id: "percept",
    langTag: "Python + MLX Metal",
    badgeLatency: "165 ms Warm P50 TTFT",
    accent: "#38bdf8",
    titleZh: "语音期投机预热 (Co-Speech KV Pre-Warming)",
    titleEn: "Co-Speech GPU Prefix-KV Pre-Warming",
    codeLines: [
      "// scripts/mlx-omni-realtime-server.py (M4 Pro Unified Memory)",
      "on_speech_started(stream_id, latest_viewport_1120p):",
      "  mx.metal.set_wired_limit(MAX_RECOMMENDED_WORKING_SET) // 锁驻权重防掉速",
      "  prefix_tokens = encode(H_clean + frame_tail(latest_viewport_1120p))",
      "  prefill_gpu_kv_async(prefix_tokens)                   // 说话期间后台预热",
      "",
      "on_trailing_pause_80ms(pcm_20ms_ring):",
      "  audio_emb = fuse_audio_suffix_single_pass(pcm_20ms_ring)",
      "  emit_token_zero_first(kv_cache, audio_emb)            // <1ms 命中 · 165ms 首包"
    ],
    highlightRange: [1, 8],
    diffTitleZh: "感知流状态变换 (Percept Ingress → Warm GPU KV)",
    diffTitleEn: "Live State Transform (Percept Ingress → Warm GPU KV)",
    beforeLabel: "Raw Live Input (20ms PCM + 1280×820 Tab)",
    beforeLines: [
      "audio_chunk : 16kHz PCM16 [t=0.00s..2.10s]",
      "speech_zh   : \"框选第一条科学新闻，再点清空收藏\"",
      "viewport    : news.qq.com (DOM anchors: 48)",
      "turn_locked : [STALLED waiting 720ms EOS...]"
    ],
    afterLabel: "Pre-Warmed Stream State (0 ms Stall)",
    afterLines: [
      "wired_metal : 5.7 GB pinned (0 pause jitter)",
      "prefix_kv   : 2,328 tok WARM during speech",
      "suffix_pass : 28 audio tok fused in 1 pass",
      "clause_ttft : 165 ms P50 (vs 3,463 ms Turn)"
    ]
  },
  {
    id: "timeline",
    langTag: "TypeScript / Python / AnTT",
    badgeLatency: "100% Prefix Cache Hit",
    accent: "#818cf8",
    titleZh: "前缀不变性切分 (Append-Only H_clean ⊕ 瞬时尾部 τ_k)",
    titleEn: "Prefix-Invariant Context Split (H_clean ⊕ Transient τ_k)",
    codeLines: [
      "// packages/duplex-core/src/timeline.ts & ContextProjection.antt",
      "export class TimelineLedger {",
      "  private cleanHistory: string[] = [];     // 只追加纯文本前缀 (永不插删截图)",
      "  public projectOutbound(frame: ViewportFrame): OutboundPrompt {",
      "    const ephemeralTail = renderLatestFrameAndAnchors(frame);",
      "    // Theorem B.3: take(|H_clean|, H_clean ++ τ_1) ≡ H_clean",
      "    return { cleanPrefix: this.cleanHistory, ephemeralTail };",
      "  }",
      "}"
    ],
    highlightRange: [2, 6],
    diffTitleZh: "上下文内存布局对比 (消除历史截图冲刷缓存)",
    diffTitleEn: "Context Layout Transform (Zero Mid-History Eviction)",
    beforeLabel: "Turn-Locked Transcript (Cache Invalidated)",
    beforeLines: [
      "[SysPrompt, Img_1, JSON_1, Img_2, JSON_2, Img_3]",
      "trim(Img_1) => shifts ALL downstream token IDs!",
      "kv_cache    => EVICTED (forces 3.5s re-prefill)",
      "vfs_notes   => bloats prompt context window"
    ],
    afterLabel: "TimelineLedger Projection (H_clean ++ τ_k)",
    afterLines: [
      "H_clean : [Sys(1408t), User_1, Act_1] (IMMUTABLE)",
      "VFS     : /notes/digest.md stored out-of-band",
      "τ_k     : [Frame#42_1120p + 48 norm1000 rects]",
      "kv_hit  : first |H_clean| tokens 100% reused!"
    ]
  },
  {
    id: "parser",
    langTag: "Rust Zero-Regex",
    badgeLatency: "150.7 ns / line (6.64M/s)",
    accent: "#2dd4bf",
    titleZh: "零正则行级流式指令解析 (StreamDslParser)",
    titleEn: "Zero-Regex Streaming Line DSL Parser (151 ns/line)",
    codeLines: [
      "// crates/rattle-duplex-gateway/src/dsl_parser.rs",
      "if self.line_buf.is_empty() {",
      "  if let Some(nl_idx) = rem.find('\\n') {",
      "    let trimmed = clean_line_prefix(&rem[..nl_idx]); // 零正则 O(1)/byte 切片",
      "    if let Some((verb, rest)) = split_verb_and_rest(trimmed) {",
      "      self.lines_parsed += 1;",
      "      on_ready(verb, rest); // 换行即发 · 换行前已发 SpeculativeBegin 预移光标",
      "    }",
      "  }",
      "}"
    ],
    highlightRange: [2, 7],
    diffTitleZh: "输出编码与流式解析变换 (-79.9% 输出 Token)",
    diffTitleEn: "Wire Format & Parse Stream (-79.9% Output Tokens)",
    beforeLabel: "OpenAI / Anthropic JSON Tool Call (58.7 tok)",
    beforeLines: [
      "{\"tool_calls\":[{\"id\":\"call_9x\",\"function\":{",
      "  \"name\":\"browser_box\",\"arguments\":\"{\\\"x1\\\":73...}\"",
      "}}]}  // 必须等右大括号闭合才能动光标",
      "cost: 117.4 BPE tokens for 2 actions"
    ],
    afterLabel: "Streaming Skydive Line DSL (11.8 tok/action)",
    afterLines: [
      "SpeculativeBegin(ep=1, verb=\"box\") -> 预移光标!",
      "ActionReady #1: box 73,156,627,199 #38bdf8",
      "ActionReady #2: click 842,618  // 命中 .btn-danger",
      "cost: 23 BPE tokens (-79.9%) · parsed in 301 ns"
    ]
  },
  {
    id: "valve",
    langTag: "Rust + Rattle 0x0F",
    badgeLatency: "12.5 µs Inline Fail-Closed",
    accent: "#f59e0b",
    titleZh: "热路径同步安全阀门与 0x0F 保底白名单 (Inline Valve)",
    titleEn: "12.5 µs Fail-Closed Safety Valve & 0x0F Pinned Mask",
    codeLines: [
      "// crates/rattle-duplex-gateway/src/plugins.rs & lib.rt",
      "pub const PINNED_SAFETY_MASK: u64 = 0x0F; // confirm|stop|idle|release",
      "// pi.on('before_action') 严禁 async await 挂起热路径，异常即拒绝",
      "if cmd.verb == \"click\" && grounding_hits_danger(cmd.x, cmd.y) {",
      "  return ValveVerdict::Rewrite(Action::Confirm {",
      "    duration_ms: 5000, x: 842, y: 618,",
      "    reason: \"Destructive button: Clear Favorites\"",
      "  });",
      "}"
    ],
    highlightRange: [1, 7],
    diffTitleZh: "动作拦截改写变换 (零阻塞将高危点击转为确认环)",
    diffTitleEn: "Inline Guard Decision (0-Await Destructive Rewrite)",
    beforeLabel: "Candidate Actions Entering Guard (epoch = 1)",
    beforeLines: [
      "[1] box 73,156,627,199 #38bdf8  (Read-only UI)",
      "[2] click 842,618               (Target: 清空收藏!)",
      "active_mask = gated | 0x0F      (Theorem B.2)",
      "guard_budget = 16,667 µs (60fps frame)"
    ],
    afterLabel: "ValveVerdict Output (12.5 µs = 0.08% of frame)",
    afterLines: [
      "[1] ValveVerdict::Pass    -> box 73,156,627,199",
      "[2] ValveVerdict::Rewrite -> confirm 5000 842,618",
      "raw click SUPPRESSED before touching DOM!",
      "model stream stall: 0.00 ms"
    ]
  },
  {
    id: "router",
    langTag: "Dual-Speed Harness",
    badgeLatency: "<1 ms Fast | Async Slow",
    accent: "#10b981",
    titleZh: "双速工具路由：快工具内联执行 · 慢工具后台剥离",
    titleEn: "Dual-Speed Tool Router: Inline Fast vs. Detached Slow",
    codeLines: [
      "// packages/protocol/src/duplex-agent.ts & gateway.rs",
      "if (fence.stepMotorFenced(ep, line, reqCoord, trigNav) === 'Accepted') {",
      "  ledger.appendCleanTurn(`assistant: ${line}`);",
      "  if (isSlowTool(line)) {",
      "    // 慢工具携带 src_epoch=1 异步剥离，仅状态变化回执才注回流内",
      "    spawnDetachedSlowTool({ srcEpoch: ep, cmd: line });",
      "  } else {",
      "    sendFastInlineOverCDP(line); // <1ms Shadow DOM 框选立刻上屏",
      "  }",
      "}"
    ],
    highlightRange: [3, 8],
    diffTitleZh: "快慢分流状态对比 (慢工具绝不拖累流式模型)",
    diffTitleEn: "Dual-Speed Execution Split (Model Never Stalls)",
    beforeLabel: "Post-Guard Accepted Commands (epoch = 1)",
    beforeLines: [
      "Fast : box 73,156,627,199 #38bdf8  (< 1 ms)",
      "Slow : confirm 5000 842,618        (5,000 ms)",
      "Slow : vfs.write /notes/lead.md    (disk I/O)"
    ],
    afterLabel: "Concurrent Runtime Lanes (Model Still Listening!)",
    afterLines: [
      "Fast Lane : Shadow DOM cyan box rendered in 0.4ms",
      "Slow Lane : 5.0s countdown detached (src_epoch=1)",
      "VFS Write : silent 'ok' suppressed (0 token tax)",
      "Model Lane: IDLE & LISTENING at 60 fps!"
    ]
  },
  {
    id: "epoch",
    langTag: "EpochFence · Rust/TS/Py",
    badgeLatency: "0 ms Preempt · 74.9 ms Probe",
    accent: "#f43f5e",
    titleZh: "中途语音打断与单调时钟抢占 (epoch: 1 → 2)",
    titleEn: "Mid-Countdown Barge-In & Monotonic Epoch Preemption",
    codeLines: [
      "// crates/rattle-duplex-gateway/src/kernel.rs & Epoch.antt",
      "pub fn preempt_steer(&mut self) -> u64 {",
      "  self.epoch += 1;                  // 单调递增 epoch: 1 -> 2 (0 ms)",
      "  self.speculative_buffer.clear();  // 清空未提交半行残片",
      "  self.steer_preemptions += 1;",
      "  self.epoch                        // 所有 src_epoch < 2 回包自动丢弃!",
      "}",
      "// H_clean 追加 [superseded@e1] 标记，不删历史，GPU KV 缓存零失效"
    ],
    highlightRange: [1, 6],
    diffTitleZh: "语音抢占前后内核状态精确跃迁 (Theorem B.1)",
    diffTitleEn: "Exact Kernel State Transition on 'Stop!' (Theorem B.1)",
    beforeLabel: "Before Barge-In (3.2s remaining)",
    beforeLines: [
      "audio : \"等等停，别清！\" (74.9ms 零停顿检出)",
      "fence : { epoch: 1, spec: [\"scroll\"] }",
      "gate  : confirm(842,618) @ src_epoch=1"
    ],
    afterLabel: "After preempt_steer() (0 Unsafe Ops)",
    afterLines: [
      "fence : { epoch: 2, speculative: [] }",
      "gate  : DISARMED -> review_cancelled",
      "cb(e1): 1 < 2 => DroppedStale",
      "H_clean: + \"[superseded@e1]\" (KV WARM!)"
    ]
  },
  {
    id: "verified",
    langTag: "AnTT Cubical + M4 Pro",
    badgeLatency: "22 Theorems · 0 Axioms",
    accent: "#a78bfa",
    titleZh: "四栈同构验证与全量基准实测 (AnTT + Mac mini M4 Pro)",
    titleEn: "Cross-Language Parity, AnTT Proofs & Full-Split Benchmarks",
    codeLines: [
      "-- rattle-duplex/antt/src/{Epoch,VerbLattice,Concurrency}.antt",
      "pub stale_motor_non_interference :",
      "  (st : KernelEpochState) (ev_ep : Nat) (act : Action)",
      "  -> ev_ep < st.epoch -> step_motor st ev_ep act == (DroppedStale, st)",
      "pub race_reload_and_steer_safe : ... -- 71 decls, 22 theorems, 0 axioms",
      "",
      "// 1:1 Aligned: Rust (6.64M/s) | TypeScript (MV3) | Python (0-dep)"
    ],
    highlightRange: [1, 6],
    diffTitleZh: "Apple Mac mini (M4 Pro, 64GB) 实机全量评测收益",
    diffTitleEn: "Verified Live Gains on Apple Mac mini (M4 Pro, 64GB)",
    beforeLabel: "Feature-Matched Turn-Locked (+Sys-KV) / Official",
    beforeLines: [
      "TencentNews-20 (62s) : 47.0%  (3,463ms P50 TTFT)",
      "0.24s Rapid Cadence  : 20.0%  (merges 12 clauses)",
      "MultiSite-Bilingual  : 32.9%  | FDB-v3 WAV: 41.0%",
      "60fps Chrome Dino    : HI 31  (0.2 obstacles)"
    ],
    afterLabel: "OpenWebSkydive Full-Duplex Harness",
    afterLines: [
      "TencentNews-20 : 97.0% (+50pp · 165ms)",
      "0.24s Cadence  : 88.0% (+68pp · 4.4x)",
      "MultiSite: 90.0% | FDB-v3: 50.0% (87% F1)",
      "ScreenSpot(1,581): 32.4% | Dino: HI 58 (8x)"
    ]
  }
];

const canvas = document.getElementById("stage-canvas");
const ctx = canvas.getContext("2d");

const params = new URLSearchParams(location.search);
const isCapture = params.get("capture") === "1";
let currentLang = params.get("lang") === "en" ? "en" : "zh";
if (isCapture) {
  document.body.classList.add("capture-mode");
}

let currentTime = 0.0;
let isPlaying = !isCapture;
let lastWall = performance.now();

function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }
function lerp(a, b, u) { return a + (b - a) * clamp(u, 0, 1); }
function easeOutCubic(u) { const x = clamp(u, 0, 1); return 1 - Math.pow(1 - x, 3); }

function roundRect(ctx, x, y, w, h, r) {
  const rr = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.arcTo(x + w, y, x + w, y + h, rr);
  ctx.arcTo(x + w, y + h, x, y + h, rr);
  ctx.arcTo(x, y + h, x, y, rr);
  ctx.arcTo(x, y, x + w, y, rr);
  ctx.closePath();
}

function fitText(ctx, text, maxWidth) {
  if (ctx.measureText(text).width <= maxWidth) return text;
  let lo = 0, hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (ctx.measureText(text.slice(0, mid) + "…").width <= maxWidth) lo = mid;
    else hi = mid - 1;
  }
  return text.slice(0, lo) + "…";
}

function wrapTextLines(ctx, text, maxWidth) {
  // Works for both CJK (char-level) and English (word-level)
  const hasSpaces = text.includes(" ") && text.split(" ").length > 6;
  const units = hasSpaces ? text.split(" ") : Array.from(text);
  const sep = hasSpaces ? " " : "";
  const lines = [];
  let cur = "";
  for (const u of units) {
    const cand = cur ? cur + sep + u : u;
    if (ctx.measureText(cand).width <= maxWidth) {
      cur = cand;
    } else {
      if (cur) lines.push(cur);
      cur = u;
    }
  }
  if (cur) lines.push(cur);
  return lines;
}

function getStageState(t, lang) {
  const data = TIMING_DATA[lang];
  const stages = data.stages;
  let activeIdx = 0;
  for (let i = 0; i < stages.length; i++) {
    if (t >= stages[i].tStart) activeIdx = i;
  }
  const st = stages[activeIdx];
  const localProgress = clamp((t - st.tStart) / Math.max(0.01, st.duration), 0, 1);
  return { data, stages, activeIdx, st, localProgress };
}

function drawPill(x, y, text, bg, border, fg, fontSize = 14, padX = 14, h = 32) {
  ctx.font = `600 ${fontSize}px ui-monospace, "SF Mono", Menlo, "PingFang SC", sans-serif`;
  const w = Math.ceil(ctx.measureText(text).width + padX * 2);
  roundRect(ctx, x, y, w, h, h / 2);
  ctx.fillStyle = bg;
  ctx.fill();
  ctx.lineWidth = 1.2;
  ctx.strokeStyle = border;
  ctx.stroke();
  ctx.fillStyle = fg;
  ctx.textBaseline = "middle";
  ctx.fillText(text, x + padX, y + h / 2 + 0.5);
  return w;
}

function renderScene(t, lang) {
  const { data, stages, activeIdx, st, localProgress } = getStageState(t, lang);
  const detail = STAGE_DETAILS[activeIdx];
  const enter = easeOutCubic(Math.min(1, localProgress * 4.2));
  const isEpoch2 = activeIdx >= 5;

  // 1. Background Canvas + Subtle Grid
  const bgGrad = ctx.createLinearGradient(0, 0, 1920, 1080);
  bgGrad.addColorStop(0, "#070b14");
  bgGrad.addColorStop(0.55, "#0b1222");
  bgGrad.addColorStop(1, "#080e1c");
  ctx.fillStyle = bgGrad;
  ctx.fillRect(0, 0, 1920, 1080);

  ctx.strokeStyle = "rgba(148, 163, 184, 0.045)";
  ctx.lineWidth = 1;
  for (let gx = 48; gx < 1920; gx += 48) {
    ctx.beginPath(); ctx.moveTo(gx, 0); ctx.lineTo(gx, 1080); ctx.stroke();
  }
  for (let gy = 48; gy < 1080; gy += 48) {
    ctx.beginPath(); ctx.moveTo(0, gy); ctx.lineTo(1920, gy); ctx.stroke();
  }

  // Soft stage accent glow behind active panel
  const glow = ctx.createRadialGradient(1380, 320, 30, 1380, 320, 560);
  glow.addColorStop(0, detail.accent + "1c");
  glow.addColorStop(1, "rgba(0,0,0,0)");
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, 1920, 1080);

  // 2. Top Header Bar (y: 22..86)
  roundRect(ctx, 44, 20, 1832, 64, 14);
  ctx.fillStyle = "rgba(15, 23, 42, 0.88)";
  ctx.fill();
  ctx.lineWidth = 1.2;
  ctx.strokeStyle = "#1e293b";
  ctx.stroke();

  // Brand dot + title
  ctx.beginPath();
  ctx.arc(72, 52, 7, 0, Math.PI * 2);
  ctx.fillStyle = detail.accent;
  ctx.fill();

  ctx.font = `700 22px -apple-system, "PingFang SC", "Inter", sans-serif`;
  ctx.fillStyle = "#f8fafc";
  ctx.textBaseline = "middle";
  ctx.fillText("OpenWebSkydive", 90, 52);

  ctx.font = `500 17px -apple-system, "PingFang SC", "Inter", sans-serif`;
  ctx.fillStyle = "#94a3b8";
  const hdrSub = lang === "zh"
    ? "｜ 全双工流式 Agent Harness · 真实代码数据流逐帧拆解"
    : "|  Full-Duplex Stream Agent Harness · Codebase Execution Trace";
  ctx.fillText(hdrSub, 274, 52);

  // Right Telemetry Pills (right-aligned inside header card x..1858)
  const topPills = [
    {
      txt: isEpoch2 ? "epoch = 2 (PREEMPTED)" : "epoch = 1 (ACTIVE)",
      bg: isEpoch2 ? "rgba(244, 63, 94, 0.18)" : "rgba(56, 189, 248, 0.14)",
      bd: isEpoch2 ? "#f43f5e" : "#38bdf8",
      fg: isEpoch2 ? "#fda4af" : "#7dd3fc",
    },
    { txt: "KV: 2,328 tok WARM", bg: "rgba(16, 185, 129, 0.14)", bd: "#10b981", fg: "#6ee7b7" },
    { txt: "Mask: 0x0F PINNED", bg: "rgba(168, 85, 247, 0.14)", bd: "#a855f7", fg: "#d8b4fe" },
  ];
  ctx.font = `600 13.5px ui-monospace, "SF Mono", Menlo, "PingFang SC", sans-serif`;
  let curRight = 1858;
  for (let i = topPills.length - 1; i >= 0; i--) {
    const p = topPills[i];
    const pw = Math.ceil(ctx.measureText(p.txt).width + 28);
    curRight -= pw;
    drawPill(curRight, 35, p.txt, p.bg, p.bd, p.fg, 13.5, 14, 34);
    curRight -= 10;
  }

  // =========================================================================
  // 3. LEFT TOP CARD: Live Browser Viewport + Audio Waveform (x:44, y:100, w:900, h:410)
  // =========================================================================
  const lx = 44, ly = 100, lw = 900, lh = 410;
  roundRect(ctx, lx, ly, lw, lh, 16);
  ctx.fillStyle = "#0d1526";
  ctx.fill();
  ctx.lineWidth = 1.4;
  ctx.strokeStyle = "#1e293b";
  ctx.stroke();

  // Browser chrome bar
  roundRect(ctx, lx + 1, ly + 1, lw - 2, 44, 15);
  ctx.fillStyle = "#131e33";
  ctx.fill();
  const dots = ["#ef4444", "#f59e0b", "#10b981"];
  dots.forEach((c, i) => {
    ctx.beginPath(); ctx.arc(lx + 24 + i * 18, ly + 23, 5.5, 0, Math.PI * 2);
    ctx.fillStyle = c; ctx.fill();
  });

  // URL bar
  roundRect(ctx, lx + 86, ly + 9, 450, 28, 8);
  ctx.fillStyle = "#090f1d";
  ctx.fill();
  ctx.strokeStyle = "#26354d";
  ctx.lineWidth = 1;
  ctx.stroke();
  ctx.font = `500 13px ui-monospace, "SF Mono", Menlo, monospace`;
  ctx.fillStyle = "#94a3b8";
  ctx.fillText("🔒 https://news.qq.com  ·  norm1000 [1280×820]", lx + 100, ly + 23);

  // Live Mic Waveform Pill inside Browser Header
  const bargeActive = activeIdx === 5;
  const micBg = bargeActive ? "rgba(244, 63, 94, 0.2)" : "rgba(56, 189, 248, 0.13)";
  const micBd = bargeActive ? "#f43f5e" : "#0284c7";
  roundRect(ctx, lx + 550, ly + 8, 334, 30, 15);
  ctx.fillStyle = micBg; ctx.fill();
  ctx.strokeStyle = micBd; ctx.lineWidth = 1.2; ctx.stroke();

  // Animated waveform bars
  for (let b = 0; b < 12; b++) {
    const amp = 4 + 9 * Math.abs(Math.sin(t * 9.5 + b * 0.85));
    const bx = lx + 566 + b * 6;
    ctx.fillStyle = bargeActive ? "#fb7185" : "#38bdf8";
    ctx.fillRect(bx, ly + 23 - amp / 2, 3.5, amp);
  }
  ctx.font = `600 12.5px -apple-system, "PingFang SC", sans-serif`;
  ctx.fillStyle = bargeActive ? "#fecdd3" : "#bae6fd";
  const micTxt = bargeActive
    ? (lang === "zh" ? "语音打断: “等等停，别清！”" : "Barge-In: \"Wait, stop! Cancel!\"")
    : (lang === "zh" ? "连续语音: “框选科学新闻，再点清空”" : "Speech: \"Box lead news, then clear\"");
  ctx.fillText(fitText(ctx, micTxt, 232), lx + 644, ly + 23);

  // Simulated Webpage Body inside Left Card (y: ly+56 .. ly+396)
  const wx = lx + 18, wy = ly + 58, ww = lw - 36, wh = lh - 74;
  roundRect(ctx, wx, wy, ww, wh, 10);
  ctx.fillStyle = "#0a101f";
  ctx.fill();
  ctx.strokeStyle = "#1b2840";
  ctx.stroke();

  // Nav tabs row
  const navTabs = lang === "zh"
    ? ["要闻", "科技", "财经", "科普", "体育", "AI 频道"]
    : ["Top News", "Tech", "Finance", "Science", "Sports", "AI Feed"];
  let ntx = wx + 16;
  navTabs.forEach((tab, idx) => {
    const activeTab = idx === 0;
    const tw = drawPill(
      ntx, wy + 12, tab,
      activeTab ? "#1d4ed8" : "#111c33",
      activeTab ? "#3b82f6" : "#1e293b",
      activeTab ? "#ffffff" : "#94a3b8",
      12.5, 12, 26
    );
    ntx += tw + 8;
  });

  // Lead Science News Card (Target #1: rect 73,156,627,199)
  const c1x = wx + 16, c1y = wy + 52, c1w = 540, c1h = 148;
  roundRect(ctx, c1x, c1y, c1w, c1h, 10);
  ctx.fillStyle = "#111c33";
  ctx.fill();
  ctx.strokeStyle = "#233554";
  ctx.lineWidth = 1;
  ctx.stroke();

  ctx.font = `600 11.5px ui-monospace, "SF Mono", Menlo, monospace`;
  ctx.fillStyle = "#60a5fa";
  ctx.fillText("anchor #1 · [73, 156, 627, 199]", c1x + 16, c1y + 22);

  ctx.font = `700 19px -apple-system, "PingFang SC", sans-serif`;
  ctx.fillStyle = "#f1f5f9";
  ctx.fillText(
    lang === "zh" ? "年度十大科学突破中国占两席，国际同行点赞" : "Top 10 Annual Science Breakthroughs Announced",
    c1x + 16, c1y + 58
  );

  ctx.font = `400 13.5px -apple-system, "PingFang SC", sans-serif`;
  ctx.fillStyle = "#94a3b8";
  ctx.fillText(
    lang === "zh"
      ? "量子纠错与月球背面样品研究入选年度封面报告 · 480 条评论"
      : "Quantum error correction & lunar far-side sample analysis · 480 comments",
    c1x + 16, c1y + 92
  );

  // Secondary News Card below
  const c2x = wx + 16, c2y = wy + 214, c2w = 540, c2h = 104;
  roundRect(ctx, c2x, c2y, c2w, c2h, 10);
  ctx.fillStyle = "#0e1729";
  ctx.fill();
  ctx.strokeStyle = "#1b2840";
  ctx.stroke();
  ctx.font = `600 16px -apple-system, "PingFang SC", sans-serif`;
  ctx.fillStyle = "#cbd5e1";
  ctx.fillText(
    lang === "zh" ? "端侧多模态推理延迟进入 200ms 人类对话感知阈值" : "Local Multimodal Inference Enters 200ms Conversational Regime",
    c2x + 16, c2y + 38
  );
  ctx.font = `400 13px ui-monospace, "SF Mono", Menlo, monospace`;
  ctx.fillStyle = "#64748b";
  ctx.fillText("anchor #2 · norm1000 rect=[73, 342, 627, 395]", c2x + 16, c2y + 72);

  // Right Sidebar inside Webpage: User Center + Destructive Button (.btn-danger @ 842,618)
  const sbx = wx + 572, sby = wy + 52, sbw = ww - 588, sbh = 266;
  roundRect(ctx, sbx, sby, sbw, sbh, 10);
  ctx.fillStyle = "#111c33";
  ctx.fill();
  ctx.strokeStyle = "#233554";
  ctx.stroke();

  ctx.font = `700 15px -apple-system, "PingFang SC", sans-serif`;
  ctx.fillStyle = "#e2e8f0";
  ctx.fillText(lang === "zh" ? "个人阅读与收藏夹 (12)" : "Saved Favorites (12)", sbx + 16, sby + 28);

  ctx.font = `400 12.5px -apple-system, "PingFang SC", sans-serif`;
  ctx.fillStyle = "#94a3b8";
  ctx.fillText("• DeepSeek / MiniMax Prefix KV", sbx + 16, sby + 60);
  ctx.fillText("• Anthropic Rattle & AnTT Spec", sbx + 16, sby + 84);
  ctx.fillText("• Full-Duplex-Bench-v3 Audio", sbx + 16, sby + 108);

  // Destructive Button (.btn-danger @ 842,618)
  const dbx = sbx + 16, dby = sby + 148, dbw = sbw - 32, dbh = 46;
  const isDangerTargeted = activeIdx >= 2;
  roundRect(ctx, dbx, dby, dbw, dbh, 9);
  ctx.fillStyle = activeIdx === 3 ? "rgba(245, 158, 11, 0.22)" : "rgba(239, 68, 68, 0.16)";
  ctx.fill();
  ctx.lineWidth = isDangerTargeted ? 1.8 : 1.2;
  ctx.strokeStyle = activeIdx === 3 ? "#f59e0b" : "#ef4444";
  ctx.stroke();

  ctx.font = `700 13.5px -apple-system, "PingFang SC", sans-serif`;
  ctx.fillStyle = "#fca5a5";
  ctx.fillText(
    lang === "zh" ? "🗑 清空收藏  [danger]" : "🗑 Clear All [danger]",
    dbx + 12, dby + 23
  );
  ctx.font = `500 11.5px ui-monospace, "SF Mono", Menlo, monospace`;
  ctx.fillStyle = "#94a3b8";
  ctx.fillText(fitText(ctx, "coord: (842, 618) · danger gate", dbw - 4), dbx + 2, dby + 66);

  // Stage-driven Overlays inside Simulated Browser!
  // (A) Stage >= 2: Shadow DOM Cyan Highlight Box on Headline #1!
  if (activeIdx >= 2) {
    const boxAlpha = activeIdx === 2 ? clamp(localProgress * 2.2, 0.25, 1) : 1;
    ctx.save();
    ctx.globalAlpha = boxAlpha;
    roundRect(ctx, c1x + 8, c1y + 36, c1w - 16, 44, 7);
    ctx.fillStyle = "rgba(56, 189, 248, 0.14)";
    ctx.fill();
    ctx.lineWidth = 2.4;
    ctx.strokeStyle = "#38bdf8";
    if (activeIdx === 2 && localProgress < 0.45) ctx.setLineDash([6, 4]);
    ctx.stroke();
    ctx.setLineDash([]);

    // Floating Shadow DOM Tag (cleanly right-aligned inside c1 card!)
    const tagTxt = activeIdx === 2 && localProgress < 0.45 ? "SpeculativeBegin: box" : "ShadowDOM: box (<1 ms)";
    ctx.font = `600 11.5px ui-monospace, "SF Mono", Menlo, "PingFang SC", sans-serif`;
    const tagW = Math.ceil(ctx.measureText(tagTxt).width + 20);
    drawPill(
      c1x + c1w - tagW - 10, c1y + 9,
      tagTxt,
      "#0369a1", "#38bdf8", "#f0f9ff", 11.5, 10, 24
    );
    ctx.restore();
  }

  // (B) Stage 3 & 4: 5-Second Confirmation Gate Ring on .btn-danger!
  if (activeIdx === 3 || activeIdx === 4) {
    const remSec = activeIdx === 3 ? 5.0 : Math.max(3.1, 5.0 - localProgress * 1.8);
    const ringX = dbx + dbw - 28, ringY = dby + 23;
    ctx.save();
    ctx.beginPath();
    ctx.arc(ringX, ringY, 18, 0, Math.PI * 2);
    ctx.fillStyle = "#1e1b18";
    ctx.fill();
    ctx.lineWidth = 3.5;
    ctx.strokeStyle = "#f59e0b";
    ctx.beginPath();
    ctx.arc(ringX, ringY, 18, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * (remSec / 5.0));
    ctx.stroke();
    ctx.font = `700 10.5px ui-monospace, "SF Mono", Menlo, monospace`;
    ctx.fillStyle = "#fde68a";
    ctx.textAlign = "center";
    ctx.fillText(remSec.toFixed(1) + "s", ringX, ringY + 0.5);
    ctx.textAlign = "left";

    drawPill(
      sbx + 12, sby + 232,
      lang === "zh" ? "⏳ confirm 5000 (异步不堵模型)" : "⏳ confirm 5000 (Async Detached)",
      "rgba(245, 158, 11, 0.22)", "#f59e0b", "#fef08a", 11.5, 10, 24
    );
    ctx.restore();
  }

  // (C) Stage >= 5: Disarmed / Aborted Shield on .btn-danger!
  if (activeIdx >= 5) {
    drawPill(
      sbx + 12, sby + 232,
      lang === "zh" ? "🛡 已语音中止 @ epoch=2 (0 误删)" : "🛡 Aborted @ epoch=2 (0 Unsafe)",
      "rgba(16, 185, 129, 0.22)", "#10b981", "#a7f3d0", 11.5, 10, 24
    );
  }

  // =========================================================================
  // 4. LEFT BOTTOM CARD: Progressive 5-Lane Flame Chart (x:44, y:524, w:900, h:302)
  // =========================================================================
  const fx = 44, fy = 524, fw = 900, fh = 302;
  roundRect(ctx, fx, fy, fw, fh, 16);
  ctx.fillStyle = "#0d1526";
  ctx.fill();
  ctx.lineWidth = 1.4;
  ctx.strokeStyle = "#1e293b";
  ctx.stroke();

  ctx.font = `700 15px -apple-system, "PingFang SC", sans-serif`;
  ctx.fillStyle = "#e2e8f0";
  ctx.fillText(
    lang === "zh"
      ? "实时五泳道执行时序火焰图 (5-Lane Non-Blocking Stream Timeline)"
      : "Real-Time 5-Lane Full-Duplex Execution Flame Chart (0 ms Model Stall)",
    fx + 20, fy + 28
  );

  // Playhead mapping across the 7 stages: map stage [0..6] -> timeline [0..1]
  const timelineFrac = clamp((activeIdx + localProgress) / 7.0, 0.05, 1.0);
  const plotX = fx + 118, plotW = fw - 144, plotY = fy + 54;
  const laneH = 38;
  const lanes = ["Sensory", "Model", "Valve", "Fast Tool", "Slow Tool"];

  lanes.forEach((ln, idx) => {
    const y = plotY + idx * laneH;
    ctx.strokeStyle = "rgba(148, 163, 184, 0.12)";
    ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(plotX, y + laneH / 2); ctx.lineTo(plotX + plotW, y + laneH / 2); ctx.stroke();
    ctx.font = `600 12.5px ui-monospace, "SF Mono", Menlo, monospace`;
    ctx.fillStyle = "#94a3b8";
    ctx.textAlign = "right";
    ctx.fillText(ln, plotX - 14, y + laneH / 2);
    ctx.textAlign = "left";
  });

  // Clip bars to current progressive playhead so flame chart builds live!
  const playheadPx = plotX + plotW * timelineFrac;
  ctx.save();
  ctx.beginPath();
  ctx.rect(plotX, plotY - 12, plotW * timelineFrac, laneH * 5 + 24);
  ctx.clip();

  function drawFlameBar(laneIdx, u0, u1, color, border, label) {
    const bx = plotX + plotW * u0;
    const bw = Math.max(6, plotW * (u1 - u0));
    const by = plotY + laneIdx * laneH + 7;
    roundRect(ctx, bx, by, bw, 24, 5);
    ctx.fillStyle = color;
    ctx.fill();
    ctx.strokeStyle = border;
    ctx.lineWidth = 1.2;
    ctx.stroke();
    if (label && bw > 44) {
      ctx.font = `600 11px ui-monospace, "SF Mono", Menlo, sans-serif`;
      ctx.fillStyle = "#f8fafc";
      ctx.fillText(fitText(ctx, label, bw - 10), bx + 6, by + 12.5);
    }
  }

  // Lane 0: Sensory
  drawFlameBar(0, 0.02, 0.28, "rgba(56, 189, 248, 0.28)", "#38bdf8", lang === "zh" ? "语音子句 #1 + 盯屏" : "Clause #1 + Frame");
  drawFlameBar(0, 0.70, 0.88, "rgba(244, 63, 94, 0.35)", "#f43f5e", lang === "zh" ? "“停下别清!”" : "\"Stop! Cancel!\"");

  // Lane 1: Model (Warm KV + 165ms TTFT + Streaming DSL — NEVER STALLED!)
  drawFlameBar(1, 0.05, 0.26, "rgba(129, 140, 248, 0.26)", "#818cf8", "Co-Speech KV Prewarm");
  drawFlameBar(1, 0.28, 0.36, "rgba(139, 92, 246, 0.55)", "#a78bfa", "165ms");
  drawFlameBar(1, 0.36, 0.56, "rgba(45, 212, 191, 0.30)", "#2dd4bf", "Line DSL (-80%)");
  drawFlameBar(1, 0.86, 0.99, "rgba(129, 140, 248, 0.32)", "#818cf8", "Warm KV");

  // Lane 2: Valve (12.5 µs spikes)
  drawFlameBar(2, 0.42, 0.46, "rgba(245, 158, 11, 0.45)", "#f59e0b", "");
  drawFlameBar(2, 0.49, 0.60, "rgba(245, 158, 11, 0.45)", "#f59e0b", "Rewrite");

  // Lane 3: Fast Tool (<1ms inline box + clear)
  drawFlameBar(3, 0.43, 0.50, "rgba(16, 185, 129, 0.45)", "#10b981", "box");

  // Lane 4: Slow Tool (detached confirm 5000 cut cleanly at u=0.74 by epoch++!)
  drawFlameBar(4, 0.53, 0.74, "rgba(245, 158, 11, 0.32)", "#f59e0b", "confirm 5000 (e=1)");
  drawFlameBar(4, 0.74, 0.92, "rgba(100, 116, 139, 0.22)", "#475569", "dropped (e1<e2)");

  ctx.restore();

  // Epoch++ vertical preemption line if reached Stage 6
  if (timelineFrac >= 0.74) {
    const ex = plotX + plotW * 0.74;
    ctx.save();
    ctx.strokeStyle = "#f43f5e";
    ctx.lineWidth = 2;
    ctx.setLineDash([5, 4]);
    ctx.beginPath(); ctx.moveTo(ex, plotY - 4); ctx.lineTo(ex, plotY + laneH * 5 - 4); ctx.stroke();
    ctx.setLineDash([]);
    ctx.font = `700 11.5px ui-monospace, "SF Mono", Menlo, monospace`;
    ctx.fillStyle = "#fda4af";
    ctx.fillText("⚡ epoch: 1 → 2 (0 ms)", ex + 6, plotY + laneH * 5 + 10);
    ctx.restore();
  }

  // Moving playhead cursor on flame chart
  ctx.strokeStyle = detail.accent;
  ctx.lineWidth = 2;
  ctx.beginPath(); ctx.moveTo(playheadPx, plotY - 6); ctx.lineTo(playheadPx, plotY + laneH * 5); ctx.stroke();

  // =========================================================================
  // 5. RIGHT COLUMN: Real Source Code + Live Data Structure Diff (x:964, y:100, w:912, h:726)
  // =========================================================================
  const rxCard = 964, ryCard = 100, rwCard = 912, rhCard = 726;
  roundRect(ctx, rxCard, ryCard, rwCard, rhCard, 16);
  ctx.fillStyle = "#0d1526";
  ctx.fill();
  ctx.lineWidth = 1.5;
  ctx.strokeStyle = detail.accent + "66";
  ctx.stroke();

  // Right Card Header Tab (File Path + Right-Aligned Language & Latency Badges)
  roundRect(ctx, rxCard + 1, ryCard + 1, rwCard - 2, 56, 15);
  ctx.fillStyle = "#131e33";
  ctx.fill();

  ctx.font = `600 12px ui-monospace, "SF Mono", Menlo, "PingFang SC", sans-serif`;
  const latPillW = Math.ceil(ctx.measureText(detail.badgeLatency).width + 24);
  const langPillW = Math.ceil(ctx.measureText(detail.langTag).width + 24);
  const latX = rxCard + rwCard - 18 - latPillW;
  const langX = latX - 8 - langPillW;
  drawPill(langX, ryCard + 13, detail.langTag, "#0f172a", "#334155", "#cbd5e1", 12, 12, 30);
  drawPill(latX, ryCard + 13, detail.badgeLatency, detail.accent + "22", detail.accent, "#f8fafc", 12, 12, 30);

  ctx.font = `700 14px ui-monospace, "SF Mono", Menlo, monospace`;
  ctx.fillStyle = detail.accent;
  ctx.fillText(fitText(ctx, "📄 " + st.file, langX - rxCard - 34), rxCard + 20, ryCard + 29);

  // Stage Title Banner inside Right Card
  ctx.font = `700 20px -apple-system, "PingFang SC", "Inter", sans-serif`;
  ctx.fillStyle = "#f8fafc";
  const stTitle = lang === "zh" ? detail.titleZh : detail.titleEn;
  ctx.fillText(`Stage ${st.step} · ` + stTitle, rxCard + 24, ryCard + 84);

  // Code Block Container (y: ryCard+108 .. ryCard+388, h: 280)
  const cbx = rxCard + 20, cby = ryCard + 108, cbw = rwCard - 40, cbh = 276;
  roundRect(ctx, cbx, cby, cbw, cbh, 12);
  ctx.fillStyle = "#070c17";
  ctx.fill();
  ctx.strokeStyle = "#1e293b";
  ctx.lineWidth = 1.2;
  ctx.stroke();

  const codeLineH = 26;
  const activeSweepLine = detail.highlightRange[0] + Math.floor(
    localProgress * (detail.highlightRange[1] - detail.highlightRange[0] + 0.99)
  );

  detail.codeLines.forEach((line, idx) => {
    const lyLine = cby + 24 + idx * codeLineH;
    const isSwept = idx === activeSweepLine;
    const inRange = idx >= detail.highlightRange[0] && idx <= detail.highlightRange[1];

    if (isSwept) {
      roundRect(ctx, cbx + 8, lyLine - 12, cbw - 16, 24, 5);
      ctx.fillStyle = detail.accent + "24";
      ctx.fill();
      ctx.fillStyle = detail.accent;
      ctx.fillRect(cbx + 8, lyLine - 12, 3.5, 24);
    } else if (inRange) {
      roundRect(ctx, cbx + 8, lyLine - 12, cbw - 16, 24, 5);
      ctx.fillStyle = "rgba(148, 163, 184, 0.05)";
      ctx.fill();
    }

    // Line number
    ctx.font = `500 12.5px ui-monospace, "SF Mono", Menlo, monospace`;
    ctx.fillStyle = "#475569";
    ctx.fillText(String(idx + 1).padStart(2, "0"), cbx + 18, lyLine);

    // Syntax coloring heuristic
    ctx.font = `500 13.5px ui-monospace, "SF Mono", Menlo, "PingFang SC", monospace`;
    const trimmed = line.trim();
    if (trimmed.startsWith("//") || trimmed.startsWith("--")) {
      ctx.fillStyle = "#64748b";
    } else if (/ValveVerdict::Rewrite|PINNED_SAFETY_MASK|preempt_steer|Theorem|emit_token_zero_first/.test(line)) {
      ctx.fillStyle = "#fde68a";
    } else {
      ctx.fillStyle = "#e2e8f0";
    }
    ctx.fillText(fitText(ctx, line, cbw - 64), cbx + 48, lyLine);
  });

  // Bottom Half of Right Card: Intermediate State Transformation (Before -> After)
  ctx.font = `700 15.5px -apple-system, "PingFang SC", "Inter", sans-serif`;
  ctx.fillStyle = "#cbd5e1";
  ctx.fillText(
    lang === "zh" ? detail.diffTitleZh : detail.diffTitleEn,
    rxCard + 24, ryCard + 412
  );

  const boxW = (rwCard - 56) / 2;
  const boxH = 278;
  const bY = ryCard + 432;
  const b1X = rxCard + 20;
  const b2X = rxCard + 36 + boxW;

  // Left State Box (Input / Baseline)
  roundRect(ctx, b1X, bY, boxW, boxH, 12);
  ctx.fillStyle = "#09101f";
  ctx.fill();
  ctx.strokeStyle = "#26354d";
  ctx.lineWidth = 1.2;
  ctx.stroke();

  drawPill(b1X + 14, bY + 14, detail.beforeLabel, "rgba(100, 116, 139, 0.18)", "#475569", "#cbd5e1", 12, 12, 28);
  detail.beforeLines.forEach((bl, i) => {
    const y = bY + 68 + i * 48;
    roundRect(ctx, b1X + 14, y - 16, boxW - 28, 36, 7);
    ctx.fillStyle = "rgba(15, 23, 42, 0.85)";
    ctx.fill();
    ctx.font = `500 12.8px ui-monospace, "SF Mono", Menlo, "PingFang SC", monospace`;
    ctx.fillStyle = "#94a3b8";
    ctx.fillText(fitText(ctx, bl, boxW - 46), b1X + 24, y + 2);
  });

  // Animated Arrow between Before and After
  const arrowX = b1X + boxW + 8;
  const arrowY = bY + boxH / 2;
  ctx.fillStyle = detail.accent;
  ctx.font = `700 18px ui-monospace, sans-serif`;
  ctx.textAlign = "center";
  ctx.fillText("→", arrowX, arrowY);
  ctx.textAlign = "left";

  // Right State Box (Transformed Full-Duplex Output)
  roundRect(ctx, b2X, bY, boxW, boxH, 12);
  ctx.fillStyle = "#091426";
  ctx.fill();
  ctx.strokeStyle = detail.accent;
  ctx.lineWidth = 1.6;
  ctx.stroke();

  drawPill(b2X + 14, bY + 14, detail.afterLabel, detail.accent + "24", detail.accent, "#ffffff", 12, 12, 28);
  detail.afterLines.forEach((al, i) => {
    const appear = clamp((localProgress - i * 0.10) * 4.0, 0.25, 1.0);
    ctx.save();
    ctx.globalAlpha = appear;
    const y = bY + 68 + i * 48;
    roundRect(ctx, b2X + 14, y - 16, boxW - 28, 36, 7);
    ctx.fillStyle = detail.accent + "14";
    ctx.fill();
    ctx.font = `600 12.8px ui-monospace, "SF Mono", Menlo, "PingFang SC", monospace`;
    ctx.fillStyle = "#f1f5f9";
    ctx.fillText(fitText(ctx, al, boxW - 46), b2X + 24, y + 2);
    ctx.restore();
  });

  // =========================================================================
  // 6. SYNCED NARRATION SUBTITLE BAR (y: 842..904)
  // =========================================================================
  roundRect(ctx, 120, 842, 1680, 58, 29);
  ctx.fillStyle = "rgba(15, 23, 42, 0.92)";
  ctx.fill();
  ctx.strokeStyle = detail.accent + "66";
  ctx.lineWidth = 1.2;
  ctx.stroke();

  ctx.font = `600 18px -apple-system, "PingFang SC", "Inter", sans-serif`;
  ctx.fillStyle = "#f8fafc";
  ctx.textAlign = "center";
  ctx.fillText(fitText(ctx, st.narration, 1620), 960, 871);
  ctx.textAlign = "left";

  // =========================================================================
  // 7. BOTTOM 7-STAGE PIPELINE STEPPER BAR (y: 918..1052)
  // =========================================================================
  const stepGap = 14;
  const totalW = 1832;
  const stepW = (totalW - stepGap * 6) / 7;
  const sy = 920, sh = 128;

  stages.forEach((sItem, idx) => {
    const sx = 44 + idx * (stepW + stepGap);
    const sDet = STAGE_DETAILS[idx];
    const isDone = idx < activeIdx;
    const isCurr = idx === activeIdx;

    roundRect(ctx, sx, sy, stepW, sh, 14);
    ctx.fillStyle = isCurr ? "#13203a" : (isDone ? "#0d182c" : "#0a101e");
    ctx.fill();
    ctx.lineWidth = isCurr ? 2.2 : 1.2;
    ctx.strokeStyle = isCurr ? sDet.accent : (isDone ? "#334155" : "#1e293b");
    ctx.stroke();

    // Progress fill bar along bottom of current step
    if (isCurr || isDone) {
      const progW = isDone ? (stepW - 24) : (stepW - 24) * localProgress;
      roundRect(ctx, sx + 12, sy + sh - 14, Math.max(4, progW), 5, 2.5);
      ctx.fillStyle = isCurr ? sDet.accent : "#38bdf8";
      ctx.fill();
    }

    // Step number pill
    ctx.font = `700 12px ui-monospace, "SF Mono", Menlo, monospace`;
    ctx.fillStyle = isCurr ? sDet.accent : (isDone ? "#38bdf8" : "#64748b");
    ctx.fillText((isDone ? "✓ " : "") + "STAGE " + sItem.step, sx + 14, sy + 26);

    // Stage name
    ctx.font = `700 15.5px -apple-system, "PingFang SC", "Inter", sans-serif`;
    ctx.fillStyle = isCurr ? "#ffffff" : (isDone ? "#e2e8f0" : "#94a3b8");
    ctx.fillText(fitText(ctx, sItem.label, stepW - 28), sx + 14, sy + 56);

    // Real file basename
    const baseFile = sItem.file.split("/").pop();
    ctx.font = `500 12px ui-monospace, "SF Mono", Menlo, monospace`;
    ctx.fillStyle = isCurr ? "#cbd5e1" : "#64748b";
    ctx.fillText(fitText(ctx, baseFile, stepW - 28), sx + 14, sy + 86);

    // Connector chevron
    if (idx < 6) {
      ctx.font = `700 14px ui-monospace, sans-serif`;
      ctx.fillStyle = idx < activeIdx ? "#38bdf8" : "#334155";
      ctx.textAlign = "center";
      ctx.fillText("›", sx + stepW + stepGap / 2, sy + sh / 2);
      ctx.textAlign = "left";
    }
  });

  // Update interactive DOM controls if not in capture mode
  if (!isCapture) {
    const scrub = document.getElementById("scrubber");
    const readout = document.getElementById("time-readout");
    if (scrub) {
      scrub.max = String(data.totalDuration);
      scrub.value = String(t);
    }
    if (readout) {
      readout.textContent = `${t.toFixed(1).padStart(4, "0")}s / ${data.totalDuration.toFixed(1)}s`;
    }
    document.querySelectorAll(".jump-pill").forEach((el, idx) => {
      el.classList.toggle("active", idx === activeIdx);
    });
  }
}

// Deterministic capture hooks for Playwright + FFmpeg pipeline
window.seek = function(t, lang) {
  if (lang) currentLang = lang;
  currentTime = clamp(Number(t) || 0, 0, TIMING_DATA[currentLang].totalDuration);
  renderScene(currentTime, currentLang);
  return currentTime;
};

window.captureFrameJpeg = function(t, lang, quality = 0.94) {
  window.seek(t, lang);
  return canvas.toDataURL("image/jpeg", quality);
};

window.getTimingMetadata = function(lang) {
  return TIMING_DATA[lang || currentLang];
};

// Interactive mode wiring
function buildInteractiveUI() {
  if (isCapture) return;
  const jumps = document.getElementById("stage-jumps");
  jumps.innerHTML = "";
  TIMING_DATA[currentLang].stages.forEach((s, idx) => {
    const btn = document.createElement("button");
    btn.className = "jump-pill";
    btn.innerHTML = `<div class="num">${s.step} · ${s.file.split("/").pop()}</div><div class="lbl">${s.label}</div>`;
    btn.onclick = () => {
      currentTime = s.tStart + 0.05;
      renderScene(currentTime, currentLang);
    };
    jumps.appendChild(btn);
  });
}

if (!isCapture) {
  buildInteractiveUI();
  const btnPlay = document.getElementById("btn-play");
  const scrub = document.getElementById("scrubber");
  const btnZh = document.getElementById("btn-zh");
  const btnEn = document.getElementById("btn-en");

  function togglePlay() {
    isPlaying = !isPlaying;
    btnPlay.textContent = isPlaying ? "⏸ Pause" : "▶ Play";
    btnPlay.classList.toggle("active", isPlaying);
    lastWall = performance.now();
  }

  btnPlay.onclick = togglePlay;
  canvas.onclick = (ev) => {
    const rect = canvas.getBoundingClientRect();
    const cy = ((ev.clientY - rect.top) / rect.height) * 1080;
    const cx = ((ev.clientX - rect.left) / rect.width) * 1920;
    // Allow clicking directly on the 7 stage cards on the canvas!
    if (cy >= 915 && cy <= 1055) {
      const stepGap = 14, stepW = (1832 - stepGap * 6) / 7;
      const idx = Math.floor((cx - 44) / (stepW + stepGap));
      if (idx >= 0 && idx < 7) {
        currentTime = TIMING_DATA[currentLang].stages[idx].tStart + 0.05;
        renderScene(currentTime, currentLang);
        return;
      }
    }
    togglePlay();
  };

  window.addEventListener("keydown", (e) => {
    if (e.code === "Space") { e.preventDefault(); togglePlay(); }
  });

  scrub.oninput = (e) => {
    currentTime = Number(e.target.value);
    renderScene(currentTime, currentLang);
  };

  btnZh.onclick = () => {
    currentLang = "zh";
    btnZh.classList.add("active");
    btnEn.classList.remove("active");
    currentTime = Math.min(currentTime, TIMING_DATA.zh.totalDuration);
    buildInteractiveUI();
    renderScene(currentTime, currentLang);
  };

  btnEn.onclick = () => {
    currentLang = "en";
    btnEn.classList.add("active");
    btnZh.classList.remove("active");
    currentTime = Math.min(currentTime, TIMING_DATA.en.totalDuration);
    buildInteractiveUI();
    renderScene(currentTime, currentLang);
  };

  function tick(now) {
    const dt = (now - lastWall) / 1000;
    lastWall = now;
    if (isPlaying) {
      const maxT = TIMING_DATA[currentLang].totalDuration;
      currentTime += dt;
      if (currentTime >= maxT) currentTime = 0;
      renderScene(currentTime, currentLang);
    }
    requestAnimationFrame(tick);
  }
  renderScene(0, currentLang);
  requestAnimationFrame(tick);
} else {
  renderScene(0, currentLang);
}
</script>
</body>
</html>
"""


def main() -> None:
    timing_raw = TIMING_PATH.read_text(encoding="utf-8")
    # Validate JSON
    json.loads(timing_raw)
    html_out = HTML_TEMPLATE.replace("__TIMING_JSON__", timing_raw)
    OUT_HTML.write_text(html_out, encoding="utf-8")
    print(f"Wrote interactive + deterministic HTML artifact: {OUT_HTML} ({len(html_out) / 1024:.1f} KiB)")


if __name__ == "__main__":
    main()
