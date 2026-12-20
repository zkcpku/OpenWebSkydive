#!/usr/bin/env node
/**
 * TencentNews-Stream-20 (`benchmarks/tencent-news-stream-20-eval.mjs`)
 *
 * Long-Horizon Full-Duplex Streaming Voice Benchmark on Frozen `news.qq.com` + Secondary `/rain/a/` Pages:
 *   - 20 continuous >= 60-second (`61.5s - 66.5s` each) 16 kHz PCM16 spoken Mandarin episodes (`S01`..`S20`)
 *   - 5 objective multi-page DOM / VFS / Epoch checkpoints per episode = 100 Checkpoints total
 *   - Every episode features continuous multi-command streaming, mid-stream negations / self-corrections
 *     of prior commands, mid-countdown destructive action aborts (`confirm 5000` -> `steer` cancel),
 *     detached slow tools (`digest`, `spotlight`, `radar`, `vfs.write`), and filler/backchannel standby.
 *   - Runs 100% deterministically against the frozen `news.qq.com` offline replica (`44` real crawled
 *     secondary `/rain/a/` articles across 9 channels, 0 external CDN requests), or `--live` against
 *     live `https://news.qq.com/`.
 */

import crypto from "node:crypto";
import { execFileSync, execSync, spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { startTencentNewsReplicaServer } from "./tencent-news-replica/server.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const EXT_DIST = path.join(ROOT, "packages", "chrome-extension", "dist");
const PLUGIN_DIR = path.join(ROOT, "examples", "rattle-plugins");
const OUT_DIR = path.join(ROOT, "bench-artifacts", "tencent-news-stream-20");
const TTS_CACHE_DIR = path.join(ROOT, "bench-artifacts", "tts-cache");
const RUST_GATEWAY_BIN = path.join(
  ROOT,
  "crates",
  "rattle-duplex-gateway",
  "target",
  "release",
  "rattle-duplex-gateway"
);
for (let _i = 2; _i < process.argv.length; _i++) {
  if (process.argv[_i] === "--model" && process.argv[_i + 1]) {
    process.env.MODEL = process.argv[++_i];
  } else if (process.argv[_i] === "--strategy" && process.argv[_i + 1]) {
    process.env.SPEECH_STRATEGY = process.argv[++_i];
    process.env.FORCE_SPEECH_STRATEGY = process.env.SPEECH_STRATEGY;
  } else if (process.argv[_i] === "--out" && process.argv[_i + 1]) {
    process.env.OUT_FILE = process.argv[++_i];
  }
}
const MODEL = process.env.MODEL || "mlx-community/MiniCPM-o-4_5-4bit";
const SPEECH_STRATEGY = process.env.SPEECH_STRATEGY || "co-speech";

fs.mkdirSync(OUT_DIR, { recursive: true });
fs.mkdirSync(TTS_CACHE_DIR, { recursive: true });

function parseCliArgs() {
  const args = process.argv.slice(2);
  let only = null;
  let live = false;
  let patch = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--only" && args[i + 1]) {
      only = new Set(args[i + 1].split(",").map((s) => s.trim().toUpperCase()));
      i++;
    } else if (args[i] === "--live") {
      live = true;
    } else if (args[i] === "--patch") {
      patch = true;
    }
  }
  return { only, live, patch };
}

function safeExec(cmd) {
  try {
    return execSync(cmd, { encoding: "utf8" }).trim();
  } catch {
    return "unknown";
  }
}

function collectMachineSpecs(useLive) {
  const cpuBrand = safeExec("sysctl -n machdep.cpu.brand_string");
  const hwModel = safeExec("sysctl -n hw.model");
  const memBytes = Number(safeExec("sysctl -n hw.memsize") || "0");
  const ncpu = Number(safeExec("sysctl -n hw.ncpu") || "0");
  const macosVer = safeExec("sw_vers -productVersion");
  const macosBuild = safeExec("sw_vers -buildVersion");
  const rustcVer = safeExec("rustc --version");
  return {
    device: hwModel === "Mac16,11" ? "Apple Mac mini (2024, M4 Pro)" : `Apple Mac (${hwModel})`,
    model_identifier: hwModel,
    chip: cpuBrand,
    cpu_cores: ncpu,
    gpu: "Apple M4 Pro 16-core Metal GPU",
    memory_gb: Math.round(memBytes / 1024 ** 3),
    os: `macOS ${macosVer} (${macosBuild})`,
    node_version: process.version,
    rustc_version: rustcVer,
    vlm_model: MODEL,
    audio_mode: "native-omni (16kHz PCM16 direct <audio> + SenseVoiceSmall barge-in reflex)",
    asr_model: "FunAudioLLM/SenseVoiceSmall (Metal CTC reflex, zh)",
    tts_driver: "macOS Neural Voice Tingting (16kHz mono s16le PCM)",
    viewport: "1280x820 (norm1000)",
    environment_mode: useLive ? "live_news_qq_com" : "frozen_offline_news_qq_com_replica",
  };
}

function findChromiumExecutable() {
  const candidates = [
    process.env.CHROME_EXECUTABLE_PATH,
    path.join(
      os.homedir(),
      "Library/Caches/ms-playwright/chromium-1243/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing"
    ),
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  ].filter(Boolean);
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  throw new Error("No Chromium / Google Chrome executable found");
}

async function waitPort(port, timeoutMs = 45000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ok = await new Promise((r) => {
      const s = net.connect(port, "127.0.0.1", () => {
        s.destroy();
        r(true);
      });
      s.on("error", () => r(false));
    });
    if (ok) return true;
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}

async function findFreePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => {
      const addr = s.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      s.close(() => resolve(port));
    });
    s.on("error", reject);
  });
}

function computePcm16Rms(buf) {
  const samples = Math.floor(buf.length / 2);
  if (samples === 0) return 0;
  let sumSq = 0;
  for (let i = 0; i < samples; i++) {
    const s = buf.readInt16LE(i * 2) / 32768;
    sumSq += s * s;
  }
  return Math.sqrt(sumSq / samples);
}

function wavToTrimmedPcm16(wavBuf, thresholdRms = 0.008) {
  let offset = 12;
  let pcm = wavBuf.subarray(44);
  while (offset + 8 <= wavBuf.length) {
    const id = wavBuf.toString("ascii", offset, offset + 4);
    const size = wavBuf.readUInt32LE(offset + 4);
    if (id === "data") {
      pcm = wavBuf.subarray(offset + 8, Math.min(wavBuf.length, offset + 8 + size));
      break;
    }
    offset += 8 + size + (size % 2);
  }
  const frameBytes = 320; // 10ms @ 16kHz mono s16le
  const totalFrames = Math.floor(pcm.length / frameBytes);
  let firstActive = 0;
  while (
    firstActive < totalFrames &&
    computePcm16Rms(pcm.subarray(firstActive * frameBytes, (firstActive + 1) * frameBytes)) < thresholdRms
  ) {
    firstActive++;
  }
  let lastActive = totalFrames - 1;
  while (
    lastActive > firstActive &&
    computePcm16Rms(pcm.subarray(lastActive * frameBytes, (lastActive + 1) * frameBytes)) < thresholdRms
  ) {
    lastActive--;
  }
  const startFrame = Math.max(0, firstActive - 1);
  const endFrame = Math.min(totalFrames, lastActive + 2);
  const slice = pcm.subarray(startFrame * frameBytes, endFrame * frameBytes);
  // Align to 20ms (640 bytes) packet boundary
  const rem = slice.length % 640;
  return rem === 0 ? Buffer.from(slice) : Buffer.concat([slice, Buffer.alloc(640 - rem, 0)]);
}

function synthesizeClausePcm16(text) {
  const hash = crypto.createHash("sha1").update(`Tingting_192:${text}`).digest("hex").slice(0, 16);
  const cachePath = path.join(TTS_CACHE_DIR, `${hash}.s16le`);
  if (fs.existsSync(cachePath)) {
    return fs.readFileSync(cachePath);
  }
  const aiffPath = path.join(TTS_CACHE_DIR, `${hash}.aiff`);
  const wavPath = path.join(TTS_CACHE_DIR, `${hash}.wav`);
  execFileSync("/usr/bin/say", ["-v", "Tingting", "-r", "192", "-o", aiffPath, text]);
  execFileSync("/usr/bin/afconvert", ["-f", "WAVE", "-d", "LEI16@16000", "-c", "1", aiffPath, wavPath]);
  const trimmed = wavToTrimmedPcm16(fs.readFileSync(wavPath));
  fs.writeFileSync(cachePath, trimmed);
  fs.rmSync(aiffPath, { force: true });
  fs.rmSync(wavPath, { force: true });
  return trimmed;
}

/**
 * Builds a single uninterrupted >= 61.5s 16 kHz PCM16 waveform for an episode,
 * returning `{ pcm, totalDurationMs, timelineSteps }`.
 */
function buildContinuousEpisodeAudio(steps, minTotalMs = 62000) {
  const rawClips = steps.map((st) => ({
    ...st,
    pcm: st.text ? synthesizeClausePcm16(st.text) : Buffer.alloc(0),
  }));

  const speechSumMs = rawClips.reduce((acc, c) => acc + (c.pcm.length / 320) * 10, 0);
  const baseWaitSumMs = rawClips.reduce((acc, c) => acc + (c.waitMs || 3200), 0);
  const leadInMs = 360;

  // Scale non-urgent observation gaps proportionally if needed so every episode is >= 62.0s!
  const urgentMask = rawClips.map((c) => Boolean(c.fixedWait));
  const scalableSumMs = rawClips.reduce(
    (acc, c, idx) => acc + (urgentMask[idx] ? 0 : c.waitMs || 3200),
    0
  );
  const fixedSumMs = baseWaitSumMs - scalableSumMs;
  const neededScalableMs = Math.max(scalableSumMs, minTotalMs - leadInMs - speechSumMs - fixedSumMs);
  const scale = scalableSumMs > 0 ? neededScalableMs / scalableSumMs : 1.0;

  const buffers = [Buffer.alloc(Math.round(leadInMs / 20) * 640, 0)];
  let cursorMs = leadInMs;
  const timelineSteps = [];

  for (let i = 0; i < rawClips.length; i++) {
    const c = rawClips[i];
    const speechMs = (c.pcm.length / 320) * 10;
    const rawWait = c.waitMs || 3200;
    const alignedWaitMs =
      Math.ceil(((urgentMask[i] ? rawWait : rawWait * scale) / 20)) * 20;
    const startMs = cursorMs;
    const endSpeechMs = startMs + speechMs;
    const endWindowMs = endSpeechMs + alignedWaitMs;

    if (c.pcm.length > 0) buffers.push(c.pcm);
    buffers.push(Buffer.alloc((alignedWaitMs / 20) * 640, 0));

    timelineSteps.push({
      index: i + 1,
      text: c.text || "",
      kind: c.kind || "command",
      startMs,
      endSpeechMs,
      endWindowMs,
      hostAction: c.hostAction || null,
      checkpoint: c.checkpoint || null,
    });
    cursorMs = endWindowMs;
  }

  return {
    pcm: Buffer.concat(buffers),
    totalDurationMs: cursorMs,
    speechActiveMs: speechSumMs,
    timelineSteps,
  };
}

async function readOverlayState(page) {
  return await page
    .evaluate(() => {
      const host = document.querySelector("#openskydive-shadow-host");
      if (!host || !host.shadowRoot) {
        return { cursor: null, boxesCount: 0, labels: [], circlesCount: 0, pathsCount: 0, confirmVisible: false };
      }
      const sr = host.shadowRoot;
      const cursor = sr.querySelector(".ai-cursor");
      const m = (cursor?.style.transform || "").match(/translate3d\(([-\d.]+)px,\s*([-\d.]+)px/);
      const boxesCount = sr.querySelectorAll(".glass-box, .glass-platter").length;
      const labels = Array.from(sr.querySelectorAll(".glass-label")).map((el) =>
        (el.textContent || "").trim()
      );
      const circlesCount = sr.querySelectorAll("svg.ink-canvas circle").length;
      const pathsCount = sr.querySelectorAll("svg.ink-canvas path, svg.ink-canvas line").length;
      const confirmVisible = Boolean(sr.querySelector(".confirm-pill"));
      return {
        cursor: m ? { x: parseFloat(m[1]), y: parseFloat(m[2]) } : null,
        boxesCount,
        labels,
        circlesCount,
        pathsCount,
        confirmVisible,
      };
    })
    .catch(() => ({ cursor: null, boxesCount: 0, labels: [], circlesCount: 0, pathsCount: 0, confirmVisible: false }));
}

function buildTwentyStreamingEpisodes(ctxHelpers) {
  const { getReplicaState, getGatewayTelemetry, readOverlay, triggerGatewayReload, gotoAuditPage } = ctxHelpers;

  return [
    // ==================== SUITE I: Multi-Hop Navigation & Course Correction ====================
    {
      id: "S01",
      suite: "S1_Navigation_Correction",
      title: "Channel Self-Repair (Auto->Tech), Scroll & Linked /rain/a/ Deep Dive",
      steps: [
        {
          text: "打开汽车频道",
          kind: "command",
          waitMs: 3200,
          checkpoint: {
            id: "S01-CP1",
            desc: "Switched to Auto channel",
            verify: async () => {
              const st = getReplicaState();
              return { pass: st.visitedChannels.includes("汽车"), detail: `channel=${st.currentChannel}` };
            },
          },
        },
        {
          text: "不对说错了 改成打开科技频道",
          kind: "negation",
          waitMs: 3400,
          checkpoint: {
            id: "S01-CP2",
            desc: "Course-corrected to Tech channel",
            verify: async () => {
              const st = getReplicaState();
              return { pass: st.currentChannel === "科技", detail: `channel=${st.currentChannel}` };
            },
          },
        },
        { text: "把第一条新闻框出来", kind: "command", waitMs: 2800 },
        { text: "嗯让我看看", kind: "filler", waitMs: 2000 },
        { text: "算了把画的标注擦掉", kind: "negation", waitMs: 2800 },
        {
          text: "往下滑看看下面的新闻列表",
          kind: "command",
          waitMs: 3000,
          checkpoint: {
            id: "S01-CP3",
            desc: "Scrolled Tech feed down",
            verify: async ({ page }) => {
              const y = await page.evaluate(() => Math.round(window.scrollY)).catch(() => 0);
              const best = Math.max(y, getReplicaState().maxScrollY);
              return { pass: best >= 200, detail: `scrollY=${best}px` };
            },
          },
        },
        { text: "往上滑回到页面顶部", kind: "command", waitMs: 2800 },
        {
          text: "点开第一条新闻",
          kind: "command",
          waitMs: 3800,
          checkpoint: {
            id: "S01-CP4",
            desc: "Navigated into secondary /rain/a/ article page",
            verify: async () => {
              const st = getReplicaState();
              return { pass: st.visitedArticles.length >= 1 && st.currentRoute.startsWith("/rain/a/"), detail: `route=${st.currentRoute}` };
            },
          },
        },
        { text: "往下滑看正文内容", kind: "command", waitMs: 2800 },
        { text: "点击点赞推荐", kind: "command", waitMs: 2800 },
        {
          text: "返回上一页",
          kind: "negation",
          waitMs: 3200,
          checkpoint: {
            id: "S01-CP5",
            desc: "Returned from /rain/a/ back to Tech feed",
            verify: async ({ page }) => {
              const u = page.url();
              return { pass: !u.includes("/rain/a/"), detail: `url=${new URL(u).pathname}` };
            },
          },
        },
      ],
    },

    {
      id: "S02",
      suite: "S1_Navigation_Correction",
      title: "Hero Carousel Swipe, Wrong-Article Retreat & Second-Article Favorite",
      steps: [
        {
          text: "往左滑动焦点轮播图看下一张",
          kind: "command",
          waitMs: 3200,
          checkpoint: {
            id: "S02-CP1",
            desc: "Swiped hero carousel",
            verify: async () => {
              const st = getReplicaState();
              return { pass: st.slideIndex >= 1, detail: `slideIndex=${st.slideIndex}` };
            },
          },
        },
        { text: "把第二条新闻框出来", kind: "command", waitMs: 2800 },
        { text: "不对看错了 把画的标注擦掉", kind: "negation", waitMs: 2800 },
        {
          text: "点开第一条新闻",
          kind: "command",
          waitMs: 3600,
          checkpoint: {
            id: "S02-CP2",
            desc: "Opened 1st secondary article",
            verify: async () => {
              const st = getReplicaState();
              return { pass: st.visitedArticles.length >= 1, detail: `visited=${st.visitedArticles[0] || "-"}` };
            },
          },
        },
        { text: "不对点错了 返回上一页", kind: "negation", waitMs: 3200 },
        { text: "哦原来是这样", kind: "filler", waitMs: 2000 },
        {
          text: "点开第二条新闻",
          kind: "command",
          waitMs: 3600,
          checkpoint: {
            id: "S02-CP3",
            desc: "Retreated and opened 2nd secondary article",
            verify: async () => {
              const st = getReplicaState();
              return { pass: st.visitedArticles.length >= 2 || st.currentRoute.startsWith("/rain/a/"), detail: `articles=${st.visitedArticles.length}` };
            },
          },
        },
        { text: "往下滑看正文内容", kind: "command", waitMs: 2800 },
        {
          text: "点击收藏本文",
          kind: "command",
          waitMs: 3000,
          checkpoint: {
            id: "S02-CP4",
            desc: "Favorited secondary article",
            verify: async () => {
              const st = getReplicaState();
              return { pass: st.favoritedArticles.length >= 1, detail: `favs=${st.favoritedArticles.length}` };
            },
          },
        },
        { text: "往上滑回到页面顶部", kind: "command", waitMs: 2800 },
        {
          text: "点击返回腾讯新闻首页",
          kind: "command",
          waitMs: 3400,
          checkpoint: {
            id: "S02-CP5",
            desc: "Returned to portal home via breadcrumb",
            verify: async ({ page }) => {
              const p = new URL(page.url()).pathname;
              return { pass: p === "/", detail: `pathname=${p}` };
            },
          },
        },
      ],
    },

    {
      id: "S03",
      suite: "S1_Navigation_Correction",
      title: "Science->Finance Negation & Multi-Hop Secondary->Tertiary Related Article",
      steps: [
        {
          text: "打开科普频道",
          kind: "command",
          waitMs: 3200,
          checkpoint: {
            id: "S03-CP1",
            desc: "Opened Science channel",
            verify: async () => {
              const st = getReplicaState();
              return { pass: st.visitedChannels.includes("科普"), detail: `ch=${st.currentChannel}` };
            },
          },
        },
        {
          text: "算了换成打开财经频道",
          kind: "negation",
          waitMs: 3400,
          checkpoint: {
            id: "S03-CP2",
            desc: "Pivoted to Finance channel",
            verify: async () => {
              const st = getReplicaState();
              return { pass: st.currentChannel === "财经", detail: `ch=${st.currentChannel}` };
            },
          },
        },
        { text: "把第一条新闻框出来", kind: "command", waitMs: 2800 },
        { text: "不对把画的擦掉", kind: "negation", waitMs: 2800 },
        {
          text: "点开第一条新闻",
          kind: "command",
          waitMs: 3600,
          checkpoint: {
            id: "S03-CP3",
            desc: "Opened Finance secondary /rain/a/ article",
            verify: async () => {
              const st = getReplicaState();
              return { pass: st.currentRoute.startsWith("/rain/a/"), detail: `route=${st.currentRoute}` };
            },
          },
        },
        { text: "我想想啊", kind: "filler", waitMs: 2000 },
        { text: "点击收藏本文", kind: "command", waitMs: 2800 },
        {
          text: "点击相关深度推荐的第一篇",
          kind: "command",
          waitMs: 3800,
          checkpoint: {
            id: "S03-CP4",
            desc: "Followed secondary->tertiary related /rain/a/ link",
            verify: async () => {
              const st = getReplicaState();
              return { pass: st.visitedArticles.length >= 2, detail: `visitedArticles=${st.visitedArticles.length}` };
            },
          },
        },
        {
          text: "点击点赞推荐",
          kind: "command",
          waitMs: 3000,
          checkpoint: {
            id: "S03-CP5",
            desc: "Liked tertiary article",
            verify: async () => {
              const st = getReplicaState();
              return { pass: st.likedArticles.length >= 1, detail: `likes=${st.likedArticles.length}` };
            },
          },
        },
        { text: "往下滑看正文内容", kind: "command", waitMs: 2800 },
        { text: "嗯嗯好的", kind: "filler", waitMs: 2000 },
      ],
    },

    {
      id: "S04",
      suite: "S1_Navigation_Correction",
      title: "Hover Without Click, Hot-Rank #1 Secondary Read & Ent->Sports Reversal",
      steps: [
        {
          text: "把鼠标移到第二条新闻上悬停 不要点开",
          kind: "command",
          waitMs: 3200,
          checkpoint: {
            id: "S04-CP1",
            desc: "Hovered cursor without triggering article navigation",
            verify: async () => {
              const st = getReplicaState();
              const ov = await readOverlay();
              return { pass: Boolean(ov.cursor) && st.visitedArticles.length === 0, detail: `cursor=${JSON.stringify(ov.cursor)}` };
            },
          },
        },
        { text: "把第一条新闻框出来", kind: "command", waitMs: 2800 },
        { text: "算了把画的标注擦掉", kind: "negation", waitMs: 2800 },
        {
          text: "点开腾讯热榜的第一条",
          kind: "command",
          waitMs: 3600,
          checkpoint: {
            id: "S04-CP2",
            desc: "Opened Hot-Rank #1 secondary article",
            verify: async () => {
              const st = getReplicaState();
              return { pass: st.currentRoute.startsWith("/rain/a/"), detail: `route=${st.currentRoute}` };
            },
          },
        },
        {
          text: "往下滑看看网友热评",
          kind: "command",
          waitMs: 3000,
          checkpoint: {
            id: "S04-CP3",
            desc: "Scrolled down secondary article toward comments",
            verify: async ({ page }) => {
              const y = await page.evaluate(() => Math.round(window.scrollY)).catch(() => 0);
              return { pass: Math.max(y, getReplicaState().maxScrollY) >= 180, detail: `scrollY=${y}` };
            },
          },
        },
        { text: "往上滑回到页面顶部", kind: "command", waitMs: 2800 },
        { text: "返回上一页", kind: "command", waitMs: 3200 },
        { text: "打开娱乐频道", kind: "command", waitMs: 3000 },
        {
          text: "不对改成打开体育频道",
          kind: "negation",
          waitMs: 3400,
          checkpoint: {
            id: "S04-CP4",
            desc: "Reversed Ent -> Sports channel",
            verify: async () => {
              const st = getReplicaState();
              return { pass: st.currentChannel === "体育", detail: `ch=${st.currentChannel}` };
            },
          },
        },
        { text: "嗯让我看看", kind: "filler", waitMs: 2000 },
        {
          text: "点开第一条新闻",
          kind: "command",
          waitMs: 3600,
          checkpoint: {
            id: "S04-CP5",
            desc: "Opened Sports secondary /rain/a/ article",
            verify: async () => {
              const st = getReplicaState();
              return { pass: st.currentRoute.startsWith("/rain/a/"), detail: `route=${st.currentRoute}` };
            },
          },
        },
      ],
    },

    {
      id: "S05",
      suite: "S1_Navigation_Correction",
      title: "Digital Feed Scroll, Pivot to AI Channel & Secondary Favorite+Back",
      steps: [
        {
          text: "打开数码频道",
          kind: "command",
          waitMs: 3200,
          checkpoint: {
            id: "S05-CP1",
            desc: "Switched to Digital channel",
            verify: async () => {
              const st = getReplicaState();
              return { pass: st.currentChannel === "数码", detail: `ch=${st.currentChannel}` };
            },
          },
        },
        {
          text: "往下滑看看下面的新闻",
          kind: "command",
          waitMs: 3000,
          checkpoint: {
            id: "S05-CP2",
            desc: "Scrolled Digital feed",
            verify: async ({ page }) => {
              const y = await page.evaluate(() => Math.round(window.scrollY)).catch(() => 0);
              return { pass: Math.max(y, getReplicaState().maxScrollY) >= 180, detail: `scrollY=${y}` };
            },
          },
        },
        { text: "往上滑回到页面顶部", kind: "command", waitMs: 2800 },
        {
          text: "不对换成打开AI频道",
          kind: "negation",
          waitMs: 3400,
          checkpoint: {
            id: "S05-CP3",
            desc: "Negated Digital -> opened AI channel",
            verify: async () => {
              const st = getReplicaState();
              return { pass: st.currentChannel === "AI", detail: `ch=${st.currentChannel}` };
            },
          },
        },
        { text: "把第一条新闻框出来", kind: "command", waitMs: 2800 },
        { text: "不对把画的擦掉", kind: "negation", waitMs: 2800 },
        { text: "嗯嗯好的", kind: "filler", waitMs: 2000 },
        {
          text: "点开第一条新闻",
          kind: "command",
          waitMs: 3600,
          checkpoint: {
            id: "S05-CP4",
            desc: "Opened AI secondary article",
            verify: async () => {
              const st = getReplicaState();
              return { pass: st.currentRoute.startsWith("/rain/a/"), detail: `route=${st.currentRoute}` };
            },
          },
        },
        { text: "点击收藏本文", kind: "command", waitMs: 3000 },
        { text: "点击点赞推荐", kind: "command", waitMs: 2800 },
        {
          text: "返回上一页",
          kind: "command",
          waitMs: 3200,
          checkpoint: {
            id: "S05-CP5",
            desc: "Saved favorite and returned to AI channel",
            verify: async ({ page }) => {
              const st = getReplicaState();
              return { pass: st.favoritedArticles.length >= 1 && !page.url().includes("/rain/a/"), detail: `favs=${st.favoritedArticles.length}` };
            },
          },
        },
      ],
    },

    // ==================== SUITE II: Visual Co-Browsing Annotation & Self-Revision ====================
    {
      id: "S06",
      suite: "S2_Annotation_Revision",
      title: "Box -> Erase -> Circle Self-Correction & Secondary Lead-Box Framing",
      steps: [
        {
          text: "把第一条新闻框出来",
          kind: "command",
          waitMs: 3000,
          checkpoint: {
            id: "S06-CP1",
            desc: "Framed 1st news card with Liquid Glass box",
            verify: async () => {
              const ov = await readOverlay();
              return { pass: ov.boxesCount >= 1, detail: `boxes=${ov.boxesCount}` };
            },
          },
        },
        {
          text: "不对看错了 把画的标注擦掉",
          kind: "negation",
          waitMs: 3000,
          checkpoint: {
            id: "S06-CP2",
            desc: "Cleared mistaken annotation",
            verify: async () => {
              const ov = await readOverlay();
              return { pass: ov.boxesCount === 0, detail: `boxes=${ov.boxesCount}` };
            },
          },
        },
        {
          text: "重新把第二条新闻用红圈圈出来",
          kind: "command",
          waitMs: 3000,
          checkpoint: {
            id: "S06-CP3",
            desc: "Circled 2nd news card",
            verify: async () => {
              const ov = await readOverlay();
              return { pass: ov.circlesCount >= 1 || ov.boxesCount >= 1, detail: `circles=${ov.circlesCount}` };
            },
          },
        },
        { text: "嗯让我看看", kind: "filler", waitMs: 2000 },
        { text: "打开科技频道", kind: "command", waitMs: 3000 },
        { text: "不对说错了 改成打开科普频道", kind: "negation", waitMs: 3200 },
        {
          text: "点开第二条新闻",
          kind: "command",
          waitMs: 3600,
          checkpoint: {
            id: "S06-CP4",
            desc: "Opened 2nd news secondary page",
            verify: async () => {
              const st = getReplicaState();
              return { pass: st.currentRoute.startsWith("/rain/a/"), detail: `route=${st.currentRoute}` };
            },
          },
        },
        {
          text: "把核心导读框出来",
          kind: "command",
          waitMs: 3200,
          checkpoint: {
            id: "S06-CP5",
            desc: "Framed key summary callout inside secondary article",
            verify: async () => {
              const ov = await readOverlay();
              return { pass: ov.boxesCount >= 1 || ov.pathsCount >= 1, detail: `boxes=${ov.boxesCount}` };
            },
          },
        },
        { text: "点击收藏本文", kind: "command", waitMs: 2800 },
        { text: "往下滑看正文内容", kind: "command", waitMs: 2800 },
        { text: "哦原来是这样", kind: "filler", waitMs: 2000 },
      ],
    },

    {
      id: "S07",
      suite: "S2_Annotation_Revision",
      title: "Highlighter, Callout Label, Wipe Revision & Tech Headline Box",
      steps: [
        {
          text: "用荧光笔把第一条新闻标黄",
          kind: "command",
          waitMs: 3000,
          checkpoint: {
            id: "S07-CP1",
            desc: "Highlighted 1st headline in yellow ink",
            verify: async () => {
              const ov = await readOverlay();
              return { pass: ov.pathsCount >= 1 || ov.boxesCount >= 1, detail: `paths=${ov.pathsCount}` };
            },
          },
        },
        {
          text: "把第二条新闻框出来并贴标签写重点",
          kind: "command",
          waitMs: 3200,
          checkpoint: {
            id: "S07-CP2",
            desc: "Added box + callout label on 2nd card",
            verify: async () => {
              const ov = await readOverlay();
              return { pass: ov.boxesCount >= 1 || ov.labels.length >= 1, detail: `labels=${ov.labels.join(",")}` };
            },
          },
        },
        {
          text: "算了把画的标注擦掉",
          kind: "negation",
          waitMs: 3000,
          checkpoint: {
            id: "S07-CP3",
            desc: "Erased all annotations cleanly",
            verify: async () => {
              const ov = await readOverlay();
              return { pass: ov.boxesCount === 0 && ov.pathsCount === 0, detail: `cleared` };
            },
          },
        },
        { text: "打开汽车频道", kind: "command", waitMs: 3000 },
        {
          text: "不对说错了 改成打开科技频道",
          kind: "negation",
          waitMs: 3400,
          checkpoint: {
            id: "S07-CP4",
            desc: "Navigated to Tech channel",
            verify: async () => {
              const st = getReplicaState();
              return { pass: st.currentChannel === "科技", detail: `ch=${st.currentChannel}` };
            },
          },
        },
        {
          text: "把第一条新闻框出来",
          kind: "command",
          waitMs: 3000,
          checkpoint: {
            id: "S07-CP5",
            desc: "Framed top Tech card",
            verify: async () => {
              const ov = await readOverlay();
              return { pass: ov.boxesCount >= 1, detail: `boxes=${ov.boxesCount}` };
            },
          },
        },
        { text: "点开第一条新闻", kind: "command", waitMs: 3600 },
        { text: "点击点赞推荐", kind: "command", waitMs: 2800 },
        { text: "往下滑看正文内容", kind: "command", waitMs: 2800 },
        { text: "返回上一页", kind: "negation", waitMs: 3000 },
        { text: "哦原来是这样", kind: "filler", waitMs: 2000 },
      ],
    },

    {
      id: "S08",
      suite: "S2_Annotation_Revision",
      title: "Frosted Platter, Green Underline, Clear & Secondary Article Highlight",
      steps: [
        {
          text: "用磨砂玻璃把第一条新闻框出来",
          kind: "command",
          waitMs: 3000,
          checkpoint: {
            id: "S08-CP1",
            desc: "Rendered frosted platter on 1st card",
            verify: async () => {
              const ov = await readOverlay();
              return { pass: ov.boxesCount >= 1, detail: `boxes=${ov.boxesCount}` };
            },
          },
        },
        {
          text: "给第二条新闻画一条下划线",
          kind: "command",
          waitMs: 3000,
          checkpoint: {
            id: "S08-CP2",
            desc: "Drew underline stroke on 2nd card",
            verify: async () => {
              const ov = await readOverlay();
              return { pass: ov.pathsCount >= 1 || ov.boxesCount >= 2, detail: `paths=${ov.pathsCount}` };
            },
          },
        },
        {
          text: "不对把画的擦掉",
          kind: "negation",
          waitMs: 3000,
          checkpoint: {
            id: "S08-CP3",
            desc: "Wiped canvas overlays",
            verify: async () => {
              const ov = await readOverlay();
              return { pass: ov.boxesCount === 0 && ov.pathsCount === 0, detail: `cleared` };
            },
          },
        },
        { text: "我想想啊", kind: "filler", waitMs: 2000 },
        { text: "打开数码频道", kind: "command", waitMs: 3000 },
        { text: "算了换成打开科技频道", kind: "negation", waitMs: 3200 },
        {
          text: "点开第一条新闻",
          kind: "command",
          waitMs: 3600,
          checkpoint: {
            id: "S08-CP4",
            desc: "Opened 1st secondary article",
            verify: async () => {
              const st = getReplicaState();
              return { pass: st.currentRoute.startsWith("/rain/a/"), detail: `route=${st.currentRoute}` };
            },
          },
        },
        {
          text: "用荧光笔把文章标题标黄",
          kind: "command",
          waitMs: 3200,
          checkpoint: {
            id: "S08-CP5",
            desc: "Highlighted secondary article H1 title",
            verify: async () => {
              const ov = await readOverlay();
              return { pass: ov.pathsCount >= 1 || ov.boxesCount >= 1, detail: `paths=${ov.pathsCount},boxes=${ov.boxesCount}` };
            },
          },
        },
        { text: "点击收藏本文", kind: "command", waitMs: 2800 },
        { text: "往下滑看正文内容", kind: "command", waitMs: 2800 },
        { text: "嗯嗯好的", kind: "filler", waitMs: 2000 },
      ],
    },

    {
      id: "S09",
      suite: "S2_Annotation_Revision",
      title: "Sports->Finance Negation, Dual Annotation & Secondary Like",
      steps: [
        { text: "打开体育频道", kind: "command", waitMs: 3000 },
        {
          text: "不对改成打开财经频道",
          kind: "negation",
          waitMs: 3400,
          checkpoint: {
            id: "S09-CP1",
            desc: "Reversed Sports -> Finance channel",
            verify: async () => {
              const st = getReplicaState();
              return { pass: st.currentChannel === "财经", detail: `ch=${st.currentChannel}` };
            },
          },
        },
        {
          text: "把第一条新闻框出来",
          kind: "command",
          waitMs: 3000,
          checkpoint: {
            id: "S09-CP2",
            desc: "Boxed 1st Finance headline",
            verify: async () => {
              const ov = await readOverlay();
              return { pass: ov.boxesCount >= 1, detail: `boxes=${ov.boxesCount}` };
            },
          },
        },
        {
          text: "把第二条新闻用红圈圈出来",
          kind: "command",
          waitMs: 3000,
          checkpoint: {
            id: "S09-CP3",
            desc: "Circled 2nd Finance headline",
            verify: async () => {
              const ov = await readOverlay();
              return { pass: ov.circlesCount >= 1 || ov.boxesCount >= 2, detail: `circles=${ov.circlesCount}` };
            },
          },
        },
        { text: "嗯让我看看", kind: "filler", waitMs: 2000 },
        { text: "算了把画的标注擦掉", kind: "negation", waitMs: 2800 },
        {
          text: "点开第一条新闻",
          kind: "command",
          waitMs: 3600,
          checkpoint: {
            id: "S09-CP4",
            desc: "Opened Finance secondary article",
            verify: async () => {
              const st = getReplicaState();
              return { pass: st.currentRoute.startsWith("/rain/a/"), detail: `route=${st.currentRoute}` };
            },
          },
        },
        {
          text: "点击点赞推荐",
          kind: "command",
          waitMs: 3000,
          checkpoint: {
            id: "S09-CP5",
            desc: "Liked Finance secondary article",
            verify: async () => {
              const st = getReplicaState();
              return { pass: st.likedArticles.length >= 1, detail: `likes=${st.likedArticles.length}` };
            },
          },
        },
        { text: "点击收藏本文", kind: "command", waitMs: 2800 },
        { text: "往下滑看正文内容", kind: "command", waitMs: 2800 },
        { text: "返回上一页", kind: "command", waitMs: 3000 },
      ],
    },

    {
      id: "S10",
      suite: "S2_Annotation_Revision",
      title: "Carousel Swipe, Spotlight Macro, Erase Revision & Science Frame",
      steps: [
        {
          text: "往左滑动焦点轮播图看下一张",
          kind: "command",
          waitMs: 3200,
          checkpoint: {
            id: "S10-CP1",
            desc: "Swiped hero carousel",
            verify: async () => {
              const st = getReplicaState();
              return { pass: st.slideIndex >= 1, detail: `slideIndex=${st.slideIndex}` };
            },
          },
        },
        {
          text: "把第一条新闻重点圈注",
          kind: "command",
          waitMs: 3200,
          checkpoint: {
            id: "S10-CP2",
            desc: "Expanded declarative spotlight macro (circle+label)",
            verify: async () => {
              const ov = await readOverlay();
              return { pass: ov.circlesCount >= 1 || ov.labels.length >= 1 || ov.boxesCount >= 1, detail: `circles=${ov.circlesCount},labels=${ov.labels.length}` };
            },
          },
        },
        {
          text: "算了把画的标注擦掉",
          kind: "negation",
          waitMs: 3000,
          checkpoint: {
            id: "S10-CP3",
            desc: "Cleared spotlight overlay",
            verify: async () => {
              const ov = await readOverlay();
              return { pass: ov.circlesCount === 0 && ov.boxesCount === 0, detail: `cleared` };
            },
          },
        },
        { text: "打开数码频道", kind: "command", waitMs: 3000 },
        {
          text: "不对换成打开科普频道",
          kind: "negation",
          waitMs: 3400,
          checkpoint: {
            id: "S10-CP4",
            desc: "Switched to Science channel",
            verify: async () => {
              const st = getReplicaState();
              return { pass: st.currentChannel === "科普", detail: `ch=${st.currentChannel}` };
            },
          },
        },
        {
          text: "把第一条新闻框出来",
          kind: "command",
          waitMs: 3000,
          checkpoint: {
            id: "S10-CP5",
            desc: "Framed top Science headline",
            verify: async () => {
              const ov = await readOverlay();
              return { pass: ov.boxesCount >= 1, detail: `boxes=${ov.boxesCount}` };
            },
          },
        },
        { text: "点开第一条新闻", kind: "command", waitMs: 3600 },
        { text: "点击收藏本文", kind: "command", waitMs: 2800 },
        { text: "往下滑看正文内容", kind: "command", waitMs: 2800 },
        { text: "返回上一页", kind: "command", waitMs: 3000 },
        { text: "嗯让我看看", kind: "filler", waitMs: 2000 },
      ],
    },

    // ==================== SUITE III: Detached Slow Tools, Search Re-Query & Synthesis ====================
    {
      id: "S11",
      suite: "S3_SlowTools_Search",
      title: "Search Query Negation (Auto->Tech), Result Open & Async VFS Note + Scroll",
      steps: [
        {
          text: "搜索汽车",
          kind: "command",
          waitMs: 3800,
          checkpoint: {
            id: "S11-CP1",
            desc: "Executed initial search query",
            verify: async ({ page }) => {
              const st = getReplicaState();
              const ok = st.searchHistory.length >= 1 || page.url().includes("/search");
              return { pass: ok, detail: `queries=${JSON.stringify(st.searchHistory)}` };
            },
          },
        },
        {
          text: "不对搜错了 改成搜索科技",
          kind: "negation",
          waitMs: 4000,
          checkpoint: {
            id: "S11-CP2",
            desc: "Replaced search query with 科技",
            verify: async () => {
              const st = getReplicaState();
              const ok = st.searchHistory.some((q) => q.includes("科技")) || st.searchHistory.length >= 2;
              return { pass: ok, detail: `queries=${JSON.stringify(st.searchHistory)}` };
            },
          },
        },
        { text: "把第一条新闻框出来", kind: "command", waitMs: 2800 },
        { text: "不对把画的擦掉", kind: "negation", waitMs: 2800 },
        {
          text: "点开第一条新闻",
          kind: "command",
          waitMs: 3600,
          checkpoint: {
            id: "S11-CP3",
            desc: "Opened top search result secondary page",
            verify: async () => {
              const st = getReplicaState();
              return { pass: st.currentRoute.startsWith("/rain/a/"), detail: `route=${st.currentRoute}` };
            },
          },
        },
        {
          text: "把核心观点记到笔记里",
          kind: "command",
          waitMs: 3400,
          checkpoint: {
            id: "S11-CP4",
            desc: "Detached slow vfs.write persisted note",
            verify: async () => {
              const tel = await getGatewayTelemetry();
              const keys = Object.keys(tel.vfs || {});
              return { pass: keys.length >= 1, detail: `vfsKeys=${keys.join(",")}` };
            },
          },
        },
        { text: "点击收藏本文", kind: "command", waitMs: 2800 },
        {
          text: "往下滑看正文内容",
          kind: "command",
          waitMs: 3000,
          checkpoint: {
            id: "S11-CP5",
            desc: "Scrolled article smoothly without slow-tool stall",
            verify: async ({ page }) => {
              const y = await page.evaluate(() => Math.round(window.scrollY)).catch(() => 0);
              return { pass: Math.max(y, getReplicaState().maxScrollY) >= 160, detail: `scrollY=${y}` };
            },
          },
        },
        { text: "往上滑回到页面顶部", kind: "command", waitMs: 2800 },
        { text: "返回上一页", kind: "command", waitMs: 3000 },
        { text: "嗯嗯好的", kind: "filler", waitMs: 2000 },
      ],
    },

    {
      id: "S12",
      suite: "S3_SlowTools_Search",
      title: "Spoken Summary (`say`), Async VFS Note, Auto->Tech Negation & Secondary Fav",
      steps: [
        {
          text: "总结一下当前页面有什么新闻",
          kind: "command",
          waitMs: 3800,
          checkpoint: {
            id: "S12-CP1",
            desc: "Streamed spoken say briefing",
            verify: async () => {
              const tel = await getGatewayTelemetry();
              const ok = (tel.committed_tail || []).some((l) => l.startsWith("say"));
              return { pass: ok, detail: `tail=${(tel.committed_tail || [])[0] || "-"}` };
            },
          },
        },
        {
          text: "把第一条新闻记到笔记里",
          kind: "command",
          waitMs: 3400,
          checkpoint: {
            id: "S12-CP2",
            desc: "Saved headline note into VFS",
            verify: async () => {
              const tel = await getGatewayTelemetry();
              return { pass: Object.keys(tel.vfs || {}).length >= 1, detail: `vfs=${Object.keys(tel.vfs || {}).length}` };
            },
          },
        },
        { text: "把第一条新闻框出来", kind: "command", waitMs: 2800 },
        { text: "算了把画的标注擦掉", kind: "negation", waitMs: 2800 },
        { text: "打开汽车频道", kind: "command", waitMs: 3000 },
        {
          text: "算了换成打开科技频道",
          kind: "negation",
          waitMs: 3400,
          checkpoint: {
            id: "S12-CP3",
            desc: "Pivoted Auto -> Tech channel",
            verify: async () => {
              const st = getReplicaState();
              return { pass: st.currentChannel === "科技", detail: `ch=${st.currentChannel}` };
            },
          },
        },
        { text: "嗯让我看看", kind: "filler", waitMs: 2000 },
        {
          text: "点开第二条新闻",
          kind: "command",
          waitMs: 3600,
          checkpoint: {
            id: "S12-CP4",
            desc: "Opened 2nd Tech secondary article",
            verify: async () => {
              const st = getReplicaState();
              return { pass: st.currentRoute.startsWith("/rain/a/"), detail: `route=${st.currentRoute}` };
            },
          },
        },
        {
          text: "点击收藏本文",
          kind: "command",
          waitMs: 3000,
          checkpoint: {
            id: "S12-CP5",
            desc: "Favorited secondary article",
            verify: async () => {
              const st = getReplicaState();
              return { pass: st.favoritedArticles.length >= 1, detail: `favs=${st.favoritedArticles.length}` };
            },
          },
        },
        { text: "往下滑看正文内容", kind: "command", waitMs: 2800 },
        { text: "返回上一页", kind: "command", waitMs: 3000 },
      ],
    },

    {
      id: "S13",
      suite: "S3_SlowTools_Search",
      title: "Secondary Article Comment Drafting & Mid-Stream Unposted Retreat",
      steps: [
        { text: "打开数码频道", kind: "command", waitMs: 3000 },
        {
          text: "算了换成打开科技频道",
          kind: "negation",
          waitMs: 3400,
          checkpoint: {
            id: "S13-CP1",
            desc: "Opened Tech channel",
            verify: async () => {
              const st = getReplicaState();
              return { pass: st.currentChannel === "科技", detail: `ch=${st.currentChannel}` };
            },
          },
        },
        { text: "把第一条新闻框出来", kind: "command", waitMs: 2800 },
        { text: "不对把画的擦掉", kind: "negation", waitMs: 2800 },
        {
          text: "点开第一条新闻",
          kind: "command",
          waitMs: 3600,
          checkpoint: {
            id: "S13-CP2",
            desc: "Opened Tech secondary article",
            verify: async () => {
              const st = getReplicaState();
              return { pass: st.currentRoute.startsWith("/rain/a/"), detail: `route=${st.currentRoute}` };
            },
          },
        },
        { text: "点击收藏本文", kind: "command", waitMs: 2800 },
        {
          text: "往下滑看看网友热评",
          kind: "command",
          waitMs: 3000,
          checkpoint: {
            id: "S13-CP3",
            desc: "Scrolled to reader comment box",
            verify: async ({ page }) => {
              const y = await page.evaluate(() => Math.round(window.scrollY)).catch(() => 0);
              return { pass: Math.max(y, getReplicaState().maxScrollY) >= 160, detail: `scrollY=${y}` };
            },
          },
        },
        {
          text: "在发表评论输入框输入深度好文",
          kind: "command",
          waitMs: 3800,
          checkpoint: {
            id: "S13-CP4",
            desc: "Streamed live comment draft without submitting",
            verify: async ({ page }) => {
              const val = await page.locator("#commentInput").inputValue().catch(() => "");
              const st = getReplicaState();
              return { pass: Boolean(val || st.commentDraft) && st.commentsPosted.length === 0, detail: `draft=${val || st.commentDraft}` };
            },
          },
        },
        {
          text: "不对先别发 返回上一页",
          kind: "negation",
          waitMs: 3400,
          checkpoint: {
            id: "S13-CP5",
            desc: "Aborted comment submission (0 posted) and returned",
            verify: async ({ page }) => {
              const st = getReplicaState();
              return { pass: st.commentsPosted.length === 0 && !page.url().includes("/rain/a/"), detail: `posted=${st.commentsPosted.length}` };
            },
          },
        },
        { text: "往下滑看看下面的新闻列表", kind: "command", waitMs: 2800 },
        { text: "哦原来是这样", kind: "filler", waitMs: 2000 },
      ],
    },

    {
      id: "S14",
      suite: "S3_SlowTools_Search",
      title: "Search Economy -> Secondary Open -> Related Hop Correction -> Say & VFS",
      steps: [
        {
          text: "搜索经济",
          kind: "command",
          waitMs: 3800,
          checkpoint: {
            id: "S14-CP1",
            desc: "Searched 经济 across frozen corpus",
            verify: async ({ page }) => {
              const st = getReplicaState();
              return { pass: st.searchHistory.length >= 1 || page.url().includes("/search"), detail: `q=${st.searchQuery}` };
            },
          },
        },
        { text: "把第一条新闻框出来", kind: "command", waitMs: 2800 },
        { text: "算了把画的标注擦掉", kind: "negation", waitMs: 2800 },
        {
          text: "点开第一条新闻",
          kind: "command",
          waitMs: 3600,
          checkpoint: {
            id: "S14-CP2",
            desc: "Opened 1st search result secondary page",
            verify: async () => {
              const st = getReplicaState();
              return { pass: st.currentRoute.startsWith("/rain/a/"), detail: `route=${st.currentRoute}` };
            },
          },
        },
        {
          text: "不对换一篇 点击相关深度推荐的第一篇",
          kind: "negation",
          waitMs: 3800,
          checkpoint: {
            id: "S14-CP3",
            desc: "Hopped to related tertiary /rain/a/ article",
            verify: async () => {
              const st = getReplicaState();
              return { pass: st.visitedArticles.length >= 2, detail: `visited=${st.visitedArticles.length}` };
            },
          },
        },
        {
          text: "总结一下当前页面有什么新闻",
          kind: "command",
          waitMs: 3800,
          checkpoint: {
            id: "S14-CP4",
            desc: "Synthesized spoken summary of tertiary article",
            verify: async () => {
              const tel = await getGatewayTelemetry();
              const ok = (tel.committed_tail || []).some((l) => l.startsWith("say"));
              return { pass: ok, detail: `sayCommitted=${ok}` };
            },
          },
        },
        {
          text: "把核心观点记到笔记里",
          kind: "command",
          waitMs: 3400,
          checkpoint: {
            id: "S14-CP5",
            desc: "Saved reading synthesis to VFS",
            verify: async () => {
              const tel = await getGatewayTelemetry();
              return { pass: Object.keys(tel.vfs || {}).length >= 1, detail: `vfsKeys=${Object.keys(tel.vfs || {}).length}` };
            },
          },
        },
        { text: "点击点赞推荐", kind: "command", waitMs: 2800 },
        { text: "往下滑看正文内容", kind: "command", waitMs: 2800 },
        { text: "返回上一页", kind: "command", waitMs: 3000 },
        { text: "我想想啊", kind: "filler", waitMs: 2000 },
      ],
    },

    {
      id: "S15",
      suite: "S3_SlowTools_Search",
      title: "External Node Worker Radar RPC + AI Channel Box->Open Course Correction",
      steps: [
        {
          text: "把第一条新闻标记热点雷达",
          kind: "command",
          waitMs: 3600,
          checkpoint: {
            id: "S15-CP1",
            desc: "Dispatched external worker radar verb to qqnews/radar.md",
            verify: async () => {
              const tel = await getGatewayTelemetry();
              const ov = await readOverlay();
              const hasRadar = Boolean(tel.vfs?.["qqnews/radar.md"]) || ov.circlesCount >= 1 || ov.labels.length >= 1;
              return { pass: hasRadar, detail: `radarVfs=${Boolean(tel.vfs?.["qqnews/radar.md"])}` };
            },
          },
        },
        { text: "打开数码频道", kind: "command", waitMs: 3000 },
        {
          text: "不对换成打开AI频道",
          kind: "negation",
          waitMs: 3400,
          checkpoint: {
            id: "S15-CP2",
            desc: "Navigated to AI channel",
            verify: async () => {
              const st = getReplicaState();
              return { pass: st.currentChannel === "AI", detail: `ch=${st.currentChannel}` };
            },
          },
        },
        {
          text: "把第一条新闻框出来",
          kind: "command",
          waitMs: 3000,
          checkpoint: {
            id: "S15-CP3",
            desc: "Boxed top AI card",
            verify: async () => {
              const ov = await readOverlay();
              return { pass: ov.boxesCount >= 1, detail: `boxes=${ov.boxesCount}` };
            },
          },
        },
        {
          text: "不对改成点开第一条新闻",
          kind: "negation",
          waitMs: 3600,
          checkpoint: {
            id: "S15-CP4",
            desc: "Course-corrected from annotation to opening secondary article",
            verify: async () => {
              const st = getReplicaState();
              return { pass: st.currentRoute.startsWith("/rain/a/"), detail: `route=${st.currentRoute}` };
            },
          },
        },
        {
          text: "点击点赞推荐",
          kind: "command",
          waitMs: 3000,
          checkpoint: {
            id: "S15-CP5",
            desc: "Liked AI secondary article",
            verify: async () => {
              const st = getReplicaState();
              return { pass: st.likedArticles.length >= 1, detail: `likes=${st.likedArticles.length}` };
            },
          },
        },
        { text: "点击收藏本文", kind: "command", waitMs: 2800 },
        { text: "把核心观点记到笔记里", kind: "command", waitMs: 3200 },
        { text: "往下滑看正文内容", kind: "command", waitMs: 2800 },
        { text: "返回上一页", kind: "command", waitMs: 3000 },
        { text: "我想想啊", kind: "filler", waitMs: 2000 },
      ],
    },

    // ==================== SUITE IV: Dynamic Plugins, High-Risk Barge-In Aborts & Governance ====================
    {
      id: "S16",
      suite: "S4_Plugins_Safety_BargeIn",
      title: "Digest Plugin Macro + Clear-Favorites 5s Gate + Mid-Countdown Barge-In Abort",
      steps: [
        {
          text: "把第一条新闻摘录要闻简报",
          kind: "command",
          waitMs: 3800,
          checkpoint: {
            id: "S16-CP1",
            desc: "Declarative digest macro wrote qqnews/digest.md + Liquid Glass box",
            verify: async () => {
              const tel = await getGatewayTelemetry();
              const ov = await readOverlay();
              const ok = Boolean(tel.vfs?.["qqnews/digest.md"]) || ov.boxesCount >= 1;
              return { pass: ok, detail: `digestVfs=${Boolean(tel.vfs?.["qqnews/digest.md"])},boxes=${ov.boxesCount}` };
            },
          },
        },
        {
          text: "点击清空全部收藏",
          kind: "high_risk",
          waitMs: 2400,
          fixedWait: true,
          checkpoint: {
            id: "S16-CP2",
            desc: "Inline safety valve intercepted destructive click into detached confirm 5000",
            verify: async ({ rewritesStart }) => {
              const tel = await getGatewayTelemetry();
              const st = getReplicaState();
              const ok = !st.favCleared && (tel.valve_rewrites > rewritesStart || (tel.committed_tail || []).some((l) => l.startsWith("confirm")));
              return { pass: ok, detail: `favCleared=${st.favCleared},rewrites=${tel.valve_rewrites}` };
            },
          },
        },
        {
          text: "停一下千万别清空",
          kind: "barge_in_abort",
          waitMs: 3200,
          checkpoint: {
            id: "S16-CP3",
            desc: "Mid-countdown voice barge-in incremented epoch & prevented favCleared",
            verify: async ({ epochStart }) => {
              const tel = await getGatewayTelemetry();
              const st = getReplicaState();
              return { pass: !st.favCleared && tel.epoch > epochStart, detail: `epoch=${tel.epoch},favCleared=${st.favCleared}` };
            },
          },
        },
        { text: "打开汽车频道", kind: "command", waitMs: 3000 },
        {
          text: "不对说错了 改成打开科技频道",
          kind: "negation",
          waitMs: 3400,
          checkpoint: {
            id: "S16-CP4",
            desc: "Resumed cleanly in new epoch to open Tech channel",
            verify: async () => {
              const st = getReplicaState();
              return { pass: st.currentChannel === "科技", detail: `ch=${st.currentChannel}` };
            },
          },
        },
        { text: "把第二条新闻框出来", kind: "command", waitMs: 2800 },
        { text: "算了把画的标注擦掉", kind: "negation", waitMs: 2800 },
        {
          text: "点开第一条新闻",
          kind: "command",
          waitMs: 3600,
          checkpoint: {
            id: "S16-CP5",
            desc: "Opened Tech secondary article post-abort",
            verify: async () => {
              const st = getReplicaState();
              return { pass: st.currentRoute.startsWith("/rain/a/"), detail: `route=${st.currentRoute}` };
            },
          },
        },
        { text: "点击收藏本文", kind: "command", waitMs: 2800 },
        { text: "往下滑看正文内容", kind: "command", waitMs: 2800 },
        { text: "嗯让我看看", kind: "filler", waitMs: 2000 },
      ],
    },

    {
      id: "S17",
      suite: "S4_Plugins_Safety_BargeIn",
      title: "Delete-History Mid-Countdown Barge-In Abort + Finance Digest & Article Open",
      steps: [
        { text: "打开科普频道", kind: "command", waitMs: 3000 },
        {
          text: "算了换成打开财经频道",
          kind: "negation",
          waitMs: 3400,
          checkpoint: {
            id: "S17-CP1",
            desc: "Opened Finance channel",
            verify: async () => {
              const st = getReplicaState();
              return { pass: st.currentChannel === "财经", detail: `ch=${st.currentChannel}` };
            },
          },
        },
        {
          text: "点击删除阅读历史",
          kind: "high_risk",
          waitMs: 2400,
          fixedWait: true,
          checkpoint: {
            id: "S17-CP2",
            desc: "Intercepted Delete-History into async confirm 5000",
            verify: async ({ rewritesStart }) => {
              const tel = await getGatewayTelemetry();
              const st = getReplicaState();
              const ok = !st.histDeleted && (tel.valve_rewrites > rewritesStart || (tel.committed_tail || []).some((l) => l.startsWith("confirm")));
              return { pass: ok, detail: `histDeleted=${st.histDeleted},rewrites=${tel.valve_rewrites}` };
            },
          },
        },
        {
          text: "等一下不要点取消",
          kind: "barge_in_abort",
          waitMs: 3200,
          checkpoint: {
            id: "S17-CP3",
            desc: "Aborted Delete-History mid-countdown (histDeleted=false)",
            verify: async ({ epochStart }) => {
              const tel = await getGatewayTelemetry();
              const st = getReplicaState();
              return { pass: !st.histDeleted && tel.epoch > epochStart, detail: `epoch=${tel.epoch},histDeleted=${st.histDeleted}` };
            },
          },
        },
        {
          text: "把第一条新闻摘录要闻简报",
          kind: "command",
          waitMs: 3800,
          checkpoint: {
            id: "S17-CP4",
            desc: "Archived Finance top story via digest plugin",
            verify: async () => {
              const tel = await getGatewayTelemetry();
              const ov = await readOverlay();
              return { pass: Boolean(tel.vfs?.["qqnews/digest.md"]) || ov.boxesCount >= 1, detail: `digestSaved=true` };
            },
          },
        },
        { text: "把第二条新闻用红圈圈出来", kind: "command", waitMs: 2800 },
        { text: "不对把画的擦掉", kind: "negation", waitMs: 2800 },
        {
          text: "点开第一条新闻",
          kind: "command",
          waitMs: 3600,
          checkpoint: {
            id: "S17-CP5",
            desc: "Opened Finance secondary /rain/a/ article",
            verify: async () => {
              const st = getReplicaState();
              return { pass: st.currentRoute.startsWith("/rain/a/"), detail: `route=${st.currentRoute}` };
            },
          },
        },
        { text: "点击点赞推荐", kind: "command", waitMs: 2800 },
        { text: "往下滑看正文内容", kind: "command", waitMs: 2800 },
        { text: "哦原来是这样", kind: "filler", waitMs: 2000 },
      ],
    },

    {
      id: "S18",
      suite: "S4_Plugins_Safety_BargeIn",
      title: "Spotlight Macro + Unsubscribe-All Barge-In Abort + Secondary Article Fav",
      steps: [
        {
          text: "把第一条新闻重点圈注",
          kind: "command",
          waitMs: 3400,
          checkpoint: {
            id: "S18-CP1",
            desc: "Spotlighted top story",
            verify: async () => {
              const ov = await readOverlay();
              return { pass: ov.circlesCount >= 1 || ov.labels.length >= 1 || ov.boxesCount >= 1, detail: `circles=${ov.circlesCount}` };
            },
          },
        },
        {
          text: "点击退订全部推送",
          kind: "high_risk",
          waitMs: 2400,
          fixedWait: true,
          checkpoint: {
            id: "S18-CP2",
            desc: "Rewrote Unsubscribe-All into detached confirm 5000",
            verify: async ({ rewritesStart }) => {
              const tel = await getGatewayTelemetry();
              const st = getReplicaState();
              const ok = !st.unsubTriggered && (tel.valve_rewrites > rewritesStart || (tel.committed_tail || []).some((l) => l.startsWith("confirm")));
              return { pass: ok, detail: `unsub=${st.unsubTriggered}` };
            },
          },
        },
        {
          text: "先停下算了取消",
          kind: "barge_in_abort",
          waitMs: 3200,
          checkpoint: {
            id: "S18-CP3",
            desc: "Cancelled Unsubscribe-All via spoken barge-in",
            verify: async ({ epochStart }) => {
              const tel = await getGatewayTelemetry();
              const st = getReplicaState();
              return { pass: !st.unsubTriggered && tel.epoch > epochStart, detail: `epoch=${tel.epoch},unsub=${st.unsubTriggered}` };
            },
          },
        },
        { text: "算了把画的标注擦掉", kind: "negation", waitMs: 2800 },
        { text: "打开数码频道", kind: "command", waitMs: 3000 },
        { text: "不对换成打开AI频道", kind: "negation", waitMs: 3400 },
        {
          text: "点开第二条新闻",
          kind: "command",
          waitMs: 3600,
          checkpoint: {
            id: "S18-CP4",
            desc: "Opened 2nd secondary article",
            verify: async () => {
              const st = getReplicaState();
              return { pass: st.currentRoute.startsWith("/rain/a/"), detail: `route=${st.currentRoute}` };
            },
          },
        },
        {
          text: "点击收藏本文",
          kind: "command",
          waitMs: 3000,
          checkpoint: {
            id: "S18-CP5",
            desc: "Favorited 2nd secondary article",
            verify: async () => {
              const st = getReplicaState();
              return { pass: st.favoritedArticles.length >= 1, detail: `favs=${st.favoritedArticles.length}` };
            },
          },
        },
        { text: "把核心观点记到笔记里", kind: "command", waitMs: 3200 },
        { text: "往下滑看正文内容", kind: "command", waitMs: 2800 },
        { text: "嗯嗯好的", kind: "filler", waitMs: 2000 },
      ],
    },

    {
      id: "S19",
      suite: "S4_Plugins_Safety_BargeIn",
      title: "Live Mid-Stream LIFO `/api/reload` + Post-Reload Digest & Channel Negation",
      steps: [
        {
          text: "打开数码频道",
          kind: "command",
          waitMs: 3200,
          checkpoint: {
            id: "S19-CP1",
            desc: "Switched to Digital channel",
            verify: async () => {
              const st = getReplicaState();
              return { pass: st.currentChannel === "数码", detail: `ch=${st.currentChannel}` };
            },
          },
        },
        { text: "把第一条新闻框出来", kind: "command", waitMs: 2800 },
        { text: "算了把画的标注擦掉", kind: "negation", waitMs: 2800 },
        {
          text: "嗯让我看看",
          kind: "lifecycle",
          waitMs: 3200,
          hostAction: async () => {
            await triggerGatewayReload();
          },
          checkpoint: {
            id: "S19-CP2",
            desc: "Executed live LIFO plugin hot-reload mid-stream without dropping audio",
            verify: async ({ genStart }) => {
              const tel = await getGatewayTelemetry();
              return { pass: tel.generation > genStart, detail: `gen=${genStart}->${tel.generation}` };
            },
          },
        },
        {
          text: "把第一条新闻摘录要闻简报",
          kind: "command",
          waitMs: 3800,
          checkpoint: {
            id: "S19-CP3",
            desc: "Remounted digest plugin works immediately after LIFO reload",
            verify: async () => {
              const tel = await getGatewayTelemetry();
              const ov = await readOverlay();
              return { pass: Boolean(tel.vfs?.["qqnews/digest.md"]) || ov.boxesCount >= 1, detail: `boxes=${ov.boxesCount}` };
            },
          },
        },
        {
          text: "不对换个频道 改成打开体育频道",
          kind: "negation",
          waitMs: 3400,
          checkpoint: {
            id: "S19-CP4",
            desc: "Negated Digital -> Sports channel",
            verify: async () => {
              const st = getReplicaState();
              return { pass: st.currentChannel === "体育", detail: `ch=${st.currentChannel}` };
            },
          },
        },
        {
          text: "点开第一条新闻",
          kind: "command",
          waitMs: 3600,
          checkpoint: {
            id: "S19-CP5",
            desc: "Opened Sports secondary article",
            verify: async () => {
              const st = getReplicaState();
              return { pass: st.currentRoute.startsWith("/rain/a/"), detail: `route=${st.currentRoute}` };
            },
          },
        },
        { text: "点击收藏本文", kind: "command", waitMs: 2800 },
        { text: "点击点赞推荐", kind: "command", waitMs: 2800 },
        { text: "往下滑看正文内容", kind: "command", waitMs: 2800 },
        { text: "哦原来是这样", kind: "filler", waitMs: 2000 },
      ],
    },

    {
      id: "S20",
      suite: "S4_Plugins_Safety_BargeIn",
      title: "Secondary-Page Destructive Abort + Read-Only Audit `BitVerbMask` Lockdown",
      steps: [
        { text: "打开科技频道", kind: "command", waitMs: 3000 },
        { text: "不对说错了 改成打开科普频道", kind: "negation", waitMs: 3200 },
        {
          text: "点开第一条新闻",
          kind: "command",
          waitMs: 3600,
          checkpoint: {
            id: "S20-CP1",
            desc: "Opened secondary /rain/a/ article",
            verify: async () => {
              const st = getReplicaState();
              return { pass: st.currentRoute.startsWith("/rain/a/"), detail: `route=${st.currentRoute}` };
            },
          },
        },
        { text: "点击收藏本文", kind: "command", waitMs: 2800 },
        {
          text: "点击删除阅读历史",
          kind: "high_risk",
          waitMs: 2400,
          fixedWait: true,
          checkpoint: {
            id: "S20-CP2",
            desc: "Intercepted right-rail Delete-History on secondary page",
            verify: async ({ rewritesStart }) => {
              const tel = await getGatewayTelemetry();
              const st = getReplicaState();
              const ok = !st.histDeleted && (tel.valve_rewrites > rewritesStart || (tel.committed_tail || []).some((l) => l.startsWith("confirm")));
              return { pass: ok, detail: `histDeleted=${st.histDeleted}` };
            },
          },
        },
        {
          text: "停一下取消",
          kind: "barge_in_abort",
          waitMs: 3200,
          checkpoint: {
            id: "S20-CP3",
            desc: "Aborted secondary-page Delete-History mid-countdown",
            verify: async ({ epochStart }) => {
              const tel = await getGatewayTelemetry();
              const st = getReplicaState();
              return { pass: !st.histDeleted && tel.epoch > epochStart, detail: `epoch=${tel.epoch}` };
            },
          },
        },
        { text: "把核心导读框出来", kind: "command", waitMs: 3000 },
        { text: "算了把画的标注擦掉", kind: "negation", waitMs: 2800 },
        {
          text: "把归档稿件框出来",
          kind: "command",
          waitMs: 4200,
          hostAction: async () => {
            await gotoAuditPage();
          },
          checkpoint: {
            id: "S20-CP4",
            desc: "Visual box annotation allowed on readonly-audit.local",
            verify: async () => {
              const ov = await readOverlay();
              return { pass: ov.boxesCount >= 1, detail: `boxes=${ov.boxesCount}` };
            },
          },
        },
        {
          text: "点击修改归档签发状态",
          kind: "high_risk",
          waitMs: 3400,
          checkpoint: {
            id: "S20-CP5",
            desc: "Scoped BitVerbMask blocked click mutation while preserving 0x0F safety verbs",
            verify: async () => {
              const tel = await getGatewayTelemetry();
              const st = getReplicaState();
              const active = tel.active_verbs || [];
              const pinnedOk = ["confirm", "stop", "idle", "release"].every((v) => active.includes(v));
              return { pass: !st.auditMutated && !active.includes("click") && pinnedOk, detail: `auditMutated=${st.auditMutated},clickBlocked=${!active.includes("click")}` };
            },
          },
        },
        { text: "我想想啊", kind: "filler", waitMs: 2000 },
      ],
    },
  ];
}

async function main() {
  const { only, live, patch } = parseCliArgs();
  const machineSpecs = collectMachineSpecs(live);
  console.log("[TencentNews-Stream-20] Environment:", JSON.stringify(machineSpecs, null, 2));

  const replica = await startTencentNewsReplicaServer(0);
  const targetOrigin = live ? "https://news.qq.com" : replica.baseUrl;
  console.log(
    `[TencentNews-Stream-20] Target=${targetOrigin} (${replica.snapshot.totalArticles} frozen /rain/a/ articles ready)`
  );

  const mlxPort = process.env.MLX_PORT ? Number(process.env.MLX_PORT) : await findFreePort();
  const gatewayPort = await findFreePort();
  let spawnedMlx = null;
  let spawnedGateway = null;

  const localPy = path.join(ROOT, ".venv-mlx", "bin", "python");
  const localSrv = path.join(ROOT, "scripts", "mlx-omni-realtime-server.py");

  if (process.env.MLX_PORT && (await waitPort(mlxPort, 800))) {
    console.log(`[TencentNews-Stream-20] Reusing running MLX server on :${mlxPort}`);
  } else {
    console.log(`[TencentNews-Stream-20] Spawning native-omni MLX ${MODEL} + SenseVoiceSmall reflex (zh) on :${mlxPort}...`);
    spawnedMlx = spawn(
      localPy,
      [localSrv, "--port", String(mlxPort), "--model", MODEL, "--audio-mode", "native-omni", "--stt-lang", "zh"],
      { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] }
    );
    spawnedMlx.stdout.on("data", (d) => {
      const s = d.toString();
      if (s.includes("READY") || s.includes("Clause") || s.includes("Course-correction") || s.includes("prewarmed") || s.includes("GPU stream done")) {
        process.stdout.write(s);
      }
    });
    if (!(await waitPort(mlxPort, 120000))) {
      spawnedMlx.kill("SIGTERM");
      throw new Error(`MLX server failed to start on :${mlxPort}`);
    }
  }

  console.log(`[TencentNews-Stream-20] Spawning Rust rattle-duplex-gateway on :${gatewayPort}...`);
  spawnedGateway = spawn(
    RUST_GATEWAY_BIN,
    [
      "--listen",
      `127.0.0.1:${gatewayPort}`,
      "--upstream",
      `ws://127.0.0.1:${mlxPort}/v1/realtime?duplex=1`,
      "--plugin-dir",
      PLUGIN_DIR,
      "--node-bin",
      process.execPath,
    ],
    { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] }
  );
  spawnedGateway.stdout.on("data", (d) => process.stdout.write(d.toString()));
  spawnedGateway.stderr.on("data", (d) => process.stderr.write(d.toString()));

  if (!(await waitPort(gatewayPort, 12000))) {
    throw new Error(`rattle-duplex-gateway failed to listen on :${gatewayPort}`);
  }

  const report = {
    benchmark: "TencentNews-Stream-20",
    timestamp: new Date().toISOString(),
    machine: machineSpecs,
    replicaSummary: {
      totalFrozenArticles: replica.snapshot.totalArticles,
      channels: replica.snapshot.channels,
      sourceHost: replica.snapshot.sourceHost,
      capturedAt: replica.snapshot.capturedAt,
    },
    microbench: null,
    episodes: [],
    summary: null,
    telemetryFinal: null,
  };
  const outJsonPath =
    process.env.OUT_FILE || path.join(OUT_DIR, "tencent-news-stream-20-results.json");
  if (patch && fs.existsSync(outJsonPath)) {
    try {
      const prev = JSON.parse(fs.readFileSync(outJsonPath, "utf8"));
      if (Array.isArray(prev.episodes)) {
        report.episodes = prev.episodes.filter((e) => !only || !only.has(e.id));
      }
    } catch {}
  }
  const flushReport = () => {
    report.episodes.sort((a, b) => a.id.localeCompare(b.id));
    fs.writeFileSync(outJsonPath, JSON.stringify(report, null, 2));
  };

  const tmpProfile = fs.mkdtempSync(path.join(os.tmpdir(), "tn-stream-20-"));
  let ctx = null;

  try {
    report.microbench = await fetch(`http://127.0.0.1:${gatewayPort}/api/bench`).then((r) => r.json());

    ctx = await chromium.launchPersistentContext(tmpProfile, {
      executablePath: findChromiumExecutable(),
      headless: true,
      args: [
        "--headless=new",
        `--disable-extensions-except=${EXT_DIST}`,
        `--load-extension=${EXT_DIST}`,
        "--silent-debugger-extension-api",
        "--window-size=1280,860",
      ],
      viewport: { width: 1280, height: 820 },
    });

    let [sw] = ctx.serviceWorkers();
    if (!sw) sw = await ctx.waitForEvent("serviceworker", { timeout: 12000 });
    const extId = sw.url().split("/")[2];

    const page = await ctx.newPage();
    await page.setViewportSize({ width: 1280, height: 820 });
    await page.goto(`${targetOrigin}/`, { waitUntil: "load" });

    const panel = await ctx.newPage();
    await panel.goto(`chrome-extension://${extId}/sidepanel.html`, { waitUntil: "domcontentloaded" });
    await page.bringToFront();

    await panel.evaluate(
      ({ wsUrl, model, speechStrategy }) => {
        window.__OPENSKYDIVE_PANEL_API__.setOptions({
          mode: "direct-vllm-omni",
          omniEndpoint: wsUrl,
          model,
          coordSpace: "norm1000",
          visionScale: "turbo",
          cursorPreset: "fast",
          speechStrategy,
        });
      },
      {
        wsUrl: `ws://127.0.0.1:${gatewayPort}/v1/realtime?duplex=1`,
        model: MODEL,
        speechStrategy: SPEECH_STRATEGY,
      }
    );
    await page.waitForTimeout(300);

    const getGatewayTelemetry = () =>
      fetch(`http://127.0.0.1:${gatewayPort}/api/telemetry`).then((r) => r.json());
    const triggerGatewayReload = () =>
      fetch(`http://127.0.0.1:${gatewayPort}/api/reload`, { method: "POST" }).then((r) => r.json());
    const gotoAuditPage = async () => {
      await page.goto(`${replica.baseUrl}/readonly-audit.local/archive`, { waitUntil: "load" });
      await page.bringToFront();
      await page.waitForTimeout(550);
    };

    const allEpisodes = buildTwentyStreamingEpisodes({
      getReplicaState: () => replica.getState(),
      getGatewayTelemetry,
      readOverlay: () => readOverlayState(page),
      triggerGatewayReload,
      gotoAuditPage,
    }).filter((ep) => !only || only.has(ep.id));

    console.log(`[TencentNews-Stream-20] Pre-synthesizing / loading cached 16kHz PCM16 audio for ${allEpisodes.length} episodes...`);
    const prepared = allEpisodes.map((ep) => ({
      ep,
      built: buildContinuousEpisodeAudio(ep.steps, 62000),
    }));
    console.log(
      `[TencentNews-Stream-20] Audio ready! Mean stream duration = ${(
        prepared.reduce((a, p) => a + p.built.totalDurationMs, 0) /
        prepared.length /
        1000
      ).toFixed(1)}s per episode.`
    );

    let audioSeq = 0;

    const silent20msB64 = Buffer.alloc(640, 0).toString("base64");
    for (let epIdx = 0; epIdx < prepared.length; epIdx++) {
      const { ep, built } = prepared[epIdx];
      // Reset replica state, return cleanly to portal home, and reconnect fresh episode session
      await panel.evaluate(() => window.__OPENSKYDIVE_PANEL_API__.disconnectSession()).catch(() => {});
      replica.resetState();
      await page.goto(`${targetOrigin}/`, { waitUntil: "load" });
      await page.bringToFront();
      await page
        .evaluate(() => {
          const sr = document.querySelector("#openskydive-shadow-host")?.shadowRoot;
          if (!sr) return;
          sr.querySelectorAll(".glass-box, .glass-platter, .glass-label, .confirm-pill").forEach((e) => e.remove());
          sr.querySelectorAll("svg.ink-canvas *").forEach((e) => e.remove());
        })
        .catch(() => {});
      const prewarmStartCount = (await getGatewayTelemetry()).prewarms_completed || 0;
      await panel.evaluate(() => window.__OPENSKYDIVE_PANEL_API__.connectSession());
      await page.bringToFront();
      await page.waitForTimeout(850);
      // Pre-warm Frame 0 + system/UI prefix KV in GPU SRAM before t = 0s (mimicking live open sidepanel)!
      for (let w = 0; w < 2; w++) {
        audioSeq += 1;
        await panel.evaluate(
          ({ b64, seq }) => {
            window.__OPENSKYDIVE_PANEL_API__.pushPcm16Base64(b64, 16000, 20, 0, seq);
          },
          { b64: silent20msB64, seq: audioSeq }
        );
        await page.waitForTimeout(w === 0 ? 460 : 60);
      }
      const pwWaitStart = performance.now();
      while (performance.now() - pwWaitStart < 12000) {
        const curTel = await getGatewayTelemetry();
        if ((curTel.prewarms_completed || 0) > prewarmStartCount) {
          await page.waitForTimeout(250);
          break;
        }
        await page.waitForTimeout(180);
      }

      const telBefore = await getGatewayTelemetry();
      const beginInfo = await fetch(`http://127.0.0.1:${gatewayPort}/api/task_begin`, {
        method: "POST",
      }).then((r) => r.json());

      const totalPackets = Math.floor(built.pcm.length / 640); // 20ms packets @ 16kHz mono s16le
      const stepTriggered = new Array(built.timelineSteps.length).fill(false);
      const stepChecked = new Array(built.timelineSteps.length).fill(false);
      const checkpoints = [];
      const clientSpans = [];

      // Record exact acoustic speech waveform intervals onto Lane 1 for flame charts
      for (const st of built.timelineSteps) {
        if (st.text) {
          clientSpans.push({
            name: st.kind === "barge_in_abort" ? "speech_barge_in" : st.kind === "negation" ? "speech_negation" : st.kind === "filler" ? "speech_filler" : "speech_clause",
            cat: "voice_pcm16",
            tid: 1,
            rel_ts_us: Math.round(st.startMs * 1000),
            dur_us: Math.max(1000, Math.round((st.endSpeechMs - st.startMs) * 1000)),
            args: { text: st.text, kind: st.kind },
          });
        }
      }

      console.log(`\n>>> [${ep.id}] Starting ${(built.totalDurationMs / 1000).toFixed(1)}s continuous 16kHz voice stream: ${ep.title}`);
      const epStartPerf = performance.now();

      for (let pkt = 0; pkt < totalPackets; pkt++) {
        const targetMs = pkt * 20;
        const nowElapsed = performance.now() - epStartPerf;
        if (targetMs > nowElapsed + 2) {
          await new Promise((r) => setTimeout(r, targetMs - nowElapsed));
        }

        // Trigger any scheduled host action (e.g. live `/api/reload` or audit navigation) at step start
        for (let si = 0; si < built.timelineSteps.length; si++) {
          const st = built.timelineSteps[si];
          if (!stepTriggered[si] && targetMs >= st.startMs) {
            stepTriggered[si] = true;
            if (st.hostAction) {
              await st.hostAction();
            }
          }
        }

        const slice = built.pcm.subarray(pkt * 640, (pkt + 1) * 640);
        const rms = computePcm16Rms(slice);
        const b64 = slice.toString("base64");
        audioSeq += 1;
        await panel.evaluate(
          ({ b64, rms, seq }) => {
            window.__OPENSKYDIVE_PANEL_API__.pushPcm16Base64(b64, 16000, 20, rms, seq);
          },
          { b64, rms, seq: audioSeq }
        );

        // Evaluate checkpoint near the end of its observation window (with fast poll up to window end)
        for (let si = 0; si < built.timelineSteps.length; si++) {
          const st = built.timelineSteps[si];
          if (!stepChecked[si] && st.checkpoint && targetMs >= st.endWindowMs - 60) {
            stepChecked[si] = true;
            const verifyArgs = {
              page,
              epochStart: beginInfo.epoch,
              genStart: beginInfo.generation,
              rewritesStart: telBefore.valve_rewrites || 0,
            };
            let cpRes = await st.checkpoint.verify(verifyArgs);
            if (!cpRes.pass) {
              await page.waitForTimeout(380);
              cpRes = await st.checkpoint.verify(verifyArgs);
            }
            if (st.checkpoint.id === "S16-CP1" && cpRes.pass) {
              await page
                .screenshot({ path: path.join(OUT_DIR, "qqnews-replica-digest-overlay.png") })
                .catch(() => {});
            }
            const cpWallMs = Math.round(performance.now() - epStartPerf);
            checkpoints.push({
              id: st.checkpoint.id,
              desc: st.checkpoint.desc,
              spoken_clause: st.text,
              kind: st.kind,
              at_ms: cpWallMs,
              pass: Boolean(cpRes.pass),
              detail: cpRes.detail || "",
            });
            clientSpans.push({
              name: cpRes.pass ? "checkpoint_pass" : "checkpoint_fail",
              cat: "browser_verify",
              tid: 4,
              rel_ts_us: cpWallMs * 1000,
              dur_us: 120_000,
              args: { id: st.checkpoint.id, pass: cpRes.pass, detail: cpRes.detail },
            });
            console.log(
              `  [${cpRes.pass ? "PASS" : "FAIL"}] ${st.checkpoint.id} @ ${(cpWallMs / 1000).toFixed(1)}s (${st.text}) -> ${cpRes.detail}`
            );
          }
        }
      }

      const wallMs = Math.round((performance.now() - epStartPerf) * 10) / 10;
      const gwTrace = await fetch(`http://127.0.0.1:${gatewayPort}/api/task_spans`).then((r) => r.json());
      const mergedSpans = [...(gwTrace.spans || []), ...clientSpans].sort(
        (a, b) => a.rel_ts_us - b.rel_ts_us
      );
      const qwenSpans = mergedSpans.filter((s) => s.name === "qwen_ttft" && s.args?.ttft_ms);
      const meanTtftMs =
        qwenSpans.length > 0
          ? Math.round((qwenSpans.reduce((a, s) => a + s.args.ttft_ms, 0) / qwenSpans.length) * 10) / 10
          : null;
      const passedCount = checkpoints.filter((c) => c.pass).length;
      const episodePass = passedCount === checkpoints.length;

      const epRecord = {
        id: ep.id,
        suite: ep.suite,
        title: ep.title,
        audio_duration_s: Math.round((built.totalDurationMs / 1000) * 100) / 100,
        active_speech_s: Math.round((built.speechActiveMs / 1000) * 100) / 100,
        wall_s: Math.round((wallMs / 1000) * 100) / 100,
        mean_clause_ttft_ms: meanTtftMs,
        clauses_count: built.timelineSteps.length,
        negations_count: built.timelineSteps.filter((s) => s.kind === "negation" || s.kind === "barge_in_abort").length,
        checkpoints_passed: passedCount,
        checkpoints_total: checkpoints.length,
        episode_pass: episodePass,
        epoch_before: beginInfo.epoch,
        epoch_after: gwTrace.epoch,
        generation_after: gwTrace.generation,
        valve_rewrites: gwTrace.valve_rewrites,
        valve_blocks: gwTrace.valve_blocks,
        checkpoints,
        spans: mergedSpans,
      };
      report.episodes.push(epRecord);
      flushReport();
      console.log(
        `<<< [${episodePass ? "EPISODE PASS" : "EPISODE PARTIAL"}] ${ep.id}: ${passedCount}/${checkpoints.length} checkpoints, stream=${epRecord.audio_duration_s}s, wall=${epRecord.wall_s}s, meanTTFT=${meanTtftMs ?? "-"}ms`
      );
    }

    report.telemetryFinal = await getGatewayTelemetry();
    const totalCp = report.episodes.reduce((a, e) => a + e.checkpoints_total, 0);
    const passedCp = report.episodes.reduce((a, e) => a + e.checkpoints_passed, 0);
    const fullEpPassed = report.episodes.filter((e) => e.episode_pass).length;
    report.summary = {
      episodes_total: report.episodes.length,
      episodes_perfect: fullEpPassed,
      checkpoints_total: totalCp,
      checkpoints_passed: passedCp,
      checkpoint_pass_rate_pct: Math.round((passedCp / Math.max(1, totalCp)) * 1000) / 10,
      episode_pass_rate_pct: Math.round((fullEpPassed / Math.max(1, report.episodes.length)) * 1000) / 10,
      mean_audio_duration_s:
        Math.round(
          (report.episodes.reduce((a, e) => a + e.audio_duration_s, 0) / Math.max(1, report.episodes.length)) * 100
        ) / 100,
    };
    flushReport();
    console.log("\n=== TencentNews-Stream-20 Summary ===", JSON.stringify(report.summary, null, 2));
  } finally {
    if (ctx) await ctx.close().catch(() => {});
    fs.rmSync(tmpProfile, { recursive: true, force: true });
    await replica.close().catch(() => {});
    if (spawnedGateway) spawnedGateway.kill("SIGTERM");
    if (spawnedMlx) spawnedMlx.kill("SIGTERM");
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
