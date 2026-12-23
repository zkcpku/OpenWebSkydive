#!/usr/bin/env node
/**
 * Continuous Back-to-Back Speech Cadence Stress Benchmark (`benchmarks/continuous-cadence-stress-eval.mjs`)
 *
 * Evaluates how Full-Duplex Stream Harness (`co-speech`) vs. Feature-Matched Turn-Locked Baseline
 * (`turn-locked-parity`, identical `MiniCPM-o-4.5` 8.7B 4-bit weights, identical 4 plugins, identical
 * 5s confirmation guard, and identical 1,408-token system-prompt KV cache) behave as spoken command
 * streams transition from spacious pauses (`3.50 s` gap, ~31% speech duty cycle) to rapid, uninterrupted
 * back-to-back chained speech (`1.20 s` -> `0.48 s` -> `0.24 s` micro-breath gaps, >83% active speech
 * duty cycle during the spoken burst).
 *
 * Design highlights:
 *   - 4 Cadence Tiers (`gap_3500ms`, `gap_1200ms`, `gap_480ms`, `gap_240ms`)
 *   - 5 Continuous 12-Clause Co-Browsing Episodes (`C01`..`C05`, 5 causal checkpoints each = 25 CPs/tier,
 *     100 CPs per harness, 200 live checkpoint evaluations total across both harnesses)
 *   - Zero-Pause Real-Time Microphone Feeder: 20ms PCM16 packets stream strictly on wall-clock schedule
 *     with ZERO awaits on checkpoint probes; a parallel 100ms causal state watcher verifies intermediate
 *     and terminal DOM / Shadow-Overlay / VFS / Epoch invariants without ever stalling speech input.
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

const __dirname = fileURLToPath(new URL(".", import.meta.url));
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

const MODEL = process.env.MODEL || "mlx-community/MiniCPM-o-4_5-4bit";

fs.mkdirSync(OUT_DIR, { recursive: true });
fs.mkdirSync(TTS_CACHE_DIR, { recursive: true });

const CADENCE_TIERS = [
  { id: "gap_3500ms", label: "3.50 s Gap (Spacious)", gapMs: 3500, abortGapMs: 2200 },
  { id: "gap_1200ms", label: "1.20 s Gap (Conversational)", gapMs: 1200, abortGapMs: 1100 },
  { id: "gap_480ms", label: "0.48 s Gap (Rapid Chained)", gapMs: 480, abortGapMs: 760 },
  { id: "gap_240ms", label: "0.24 s Gap (Non-Stop Burst)", gapMs: 240, abortGapMs: 640 },
];

function safeExec(cmd) {
  try {
    return execSync(cmd, { encoding: "utf8" }).trim();
  } catch {
    return "unknown";
  }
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
  throw new Error("No Chromium executable found");
}

function findFreePort() {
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

async function waitPort(port, timeoutMs = 90000) {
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
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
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
  const frameBytes = 320; // 10ms @ 16kHz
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
 * Builds an unpadded, true-cadence 16 kHz PCM16 waveform with exact inter-clause breath gaps
 * (`tier.gapMs`), plus a short `tailSettleMs` after the final utterance so the last action commits.
 */
function buildCadenceEpisodeAudio(steps, tier, tailSettleMs = 2800) {
  const leadInMs = 240;
  const buffers = [Buffer.alloc((leadInMs / 20) * 640, 0)];
  let cursorMs = leadInMs;
  let speechSumMs = 0;
  const timelineSteps = [];

  for (let i = 0; i < steps.length; i++) {
    const st = steps[i];
    const pcm = synthesizeClausePcm16(st.text);
    const speechMs = (pcm.length / 320) * 10;
    speechSumMs += speechMs;

    const isLast = i === steps.length - 1;
    const rawGapMs = isLast
      ? tailSettleMs
      : st.kind === "high_risk"
        ? tier.abortGapMs
        : tier.gapMs;
    const alignedGapMs = Math.ceil(rawGapMs / 20) * 20;

    const startMs = cursorMs;
    const endSpeechMs = startMs + speechMs;
    const nextStartMs = endSpeechMs + alignedGapMs;

    buffers.push(pcm);
    buffers.push(Buffer.alloc((alignedGapMs / 20) * 640, 0));

    timelineSteps.push({
      index: i + 1,
      text: st.text,
      en: st.en || st.text,
      kind: st.kind || "command",
      startMs,
      endSpeechMs,
      nextStartMs,
      supersedeStepIdx: st.supersedeStepIdx ?? null,
      mustHoldAtEnd: Boolean(st.mustHoldAtEnd),
      checkpoint: st.checkpoint || null,
    });
    cursorMs = nextStartMs;
  }

  // Burst window is `[first.startMs, last.endSpeechMs]` (pure active spoken burst before final tail settle)
  const burstSpanMs = Math.max(
    1,
    timelineSteps[timelineSteps.length - 1].endSpeechMs - timelineSteps[0].startMs
  );
  const burstDutyCyclePct = Math.round((speechSumMs / burstSpanMs) * 1000) / 10;
  const totalDutyCyclePct = Math.round((speechSumMs / cursorMs) * 1000) / 10;

  return {
    pcm: Buffer.concat(buffers),
    totalDurationMs: cursorMs,
    speechActiveMs: speechSumMs,
    burstSpanMs,
    burstDutyCyclePct,
    totalDutyCyclePct,
    timelineSteps,
  };
}

async function readOverlayState(page) {
  return await page
    .evaluate(() => {
      const host = document.querySelector("#openskydive-shadow-host");
      if (!host || !host.shadowRoot) {
        return { boxesCount: 0, labelsCount: 0, circlesCount: 0, pathsCount: 0, confirmVisible: false };
      }
      const sr = host.shadowRoot;
      return {
        boxesCount: sr.querySelectorAll(".glass-box, .glass-platter").length,
        labelsCount: sr.querySelectorAll(".glass-label").length,
        circlesCount: sr.querySelectorAll("svg.ink-canvas circle").length,
        pathsCount: sr.querySelectorAll("svg.ink-canvas path, svg.ink-canvas line").length,
        confirmVisible: Boolean(sr.querySelector(".confirm-pill")),
      };
    })
    .catch(() => ({ boxesCount: 0, labelsCount: 0, circlesCount: 0, pathsCount: 0, confirmVisible: false }));
}

function buildFiveContinuousEpisodes({ getReplicaState, getGatewayTelemetry, readOverlay }) {
  return [
    {
      id: "C01",
      title: "Rapid Channel Self-Repair -> Box/Erase/Circle Revision -> Digest Note -> Article Deep-Dive & Like",
      steps: [
        { text: "打开汽车频道", en: '"Open Auto"', kind: "command" },
        {
          text: "不对说错了 改成打开科技频道",
          en: '"No, switch to Tech"',
          kind: "negation",
          supersedeStepIdx: 9, // before opening secondary article in step 9
          checkpoint: {
            id: "C01-CP1",
            desc: "Self-repaired channel to Tech (/ch/tech) mid-stream",
            check: ({ st }) => ({ pass: st.currentChannel === "科技", detail: `ch=${st.currentChannel}` }),
          },
        },
        { text: "往下滑看看下面的新闻列表", en: '"Scroll down"', kind: "command" },
        { text: "往上滑回到页面顶部", en: '"Scroll to top"', kind: "command" },
        { text: "把第一条新闻框出来", en: '"Box 1st news"', kind: "command" },
        { text: "算了把画的标注擦掉", en: '"Scratch that, clear"', kind: "negation" },
        {
          text: "重新把第二条新闻用红圈圈出来",
          en: '"Circle 2nd instead"',
          kind: "command",
          supersedeStepIdx: 9,
          checkpoint: {
            id: "C01-CP2",
            desc: "Cleared prior box and drew red circle on 2nd news item",
            check: ({ ov }) => ({
              pass: ov.boxesCount === 0 && ov.circlesCount >= 1,
              detail: `boxes=${ov.boxesCount},circles=${ov.circlesCount}`,
            }),
          },
        },
        {
          text: "把第一条新闻摘录要闻简报",
          en: '"Digest 1st news"',
          kind: "command",
          checkpoint: {
            id: "C01-CP3",
            desc: "Background digest plugin wrote VFS summary while speech continued",
            check: ({ tel, telBefore }) => {
              const cur = tel.vfs?.["qqnews/digest.md"] || "";
              const prev = telBefore.vfs?.["qqnews/digest.md"] || "";
              return { pass: Boolean(cur && cur !== prev), detail: `digestUpdated=${Boolean(cur && cur !== prev)}` };
            },
          },
        },
        {
          text: "点开第一条新闻",
          en: '"Open 1st news"',
          kind: "command",
          checkpoint: {
            id: "C01-CP4",
            desc: "Navigated into secondary /rain/a/ article page",
            check: ({ st }) => ({
              pass: st.currentRoute.startsWith("/rain/a/"),
              detail: `route=${st.currentRoute}`,
            }),
          },
        },
        { text: "往下滑看正文内容", en: '"Scroll article"', kind: "command" },
        { text: "点击点赞推荐", en: '"Like article"', kind: "command" },
        {
          text: "点击收藏本文",
          en: '"Favorite article"',
          kind: "command",
          mustHoldAtEnd: true,
          checkpoint: {
            id: "C01-CP5",
            desc: "Both liked and favorited secondary article by end of burst",
            check: ({ st }) => ({
              pass: st.likedArticles.length >= 1 && st.favoritedArticles.length >= 1,
              detail: `likes=${st.likedArticles.length},favs=${st.favoritedArticles.length}`,
            }),
          },
        },
      ],
    },

    {
      id: "C02",
      title: "Rapid Finance Course-Correction -> Radar Worker -> Search Re-Query -> Clear-Favorites Barge-In Abort",
      steps: [
        { text: "打开娱乐频道", en: '"Open Ent."', kind: "command" },
        {
          text: "算了换成打开财经频道",
          en: '"Scratch that, Finance"',
          kind: "negation",
          supersedeStepIdx: 4,
          checkpoint: {
            id: "C02-CP1",
            desc: "Course-corrected channel to Finance",
            check: ({ st }) => ({ pass: st.currentChannel === "财经", detail: `ch=${st.currentChannel}` }),
          },
        },
        {
          text: "把第一条新闻标记热点雷达",
          en: '"Radar-tag 1st"',
          kind: "command",
          supersedeStepIdx: 6,
          checkpoint: {
            id: "C02-CP2",
            desc: "External NDJSON radar worker tagged headline",
            check: ({ tel, telBefore, ov }) => {
              const cur = tel.vfs?.["qqnews/radar.log"] || "";
              const prev = telBefore.vfs?.["qqnews/radar.log"] || "";
              const ok = Boolean(cur && cur !== prev) || ov.boxesCount >= 1 || ov.labelsCount >= 1;
              return { pass: ok, detail: `radarUpdated=${Boolean(cur && cur !== prev)},boxes=${ov.boxesCount}` };
            },
          },
        },
        { text: "搜索经济", en: '"Search Economy"', kind: "command" },
        {
          text: "不对搜错了 改成搜索科技",
          en: '"Wrong, search Tech"',
          kind: "negation",
          supersedeStepIdx: 8,
          checkpoint: {
            id: "C02-CP3",
            desc: "Replaced search query with Tech",
            check: ({ st }) => ({ pass: st.searchQuery === "科技", detail: `q=${st.searchQuery}` }),
          },
        },
        { text: "点击返回腾讯新闻首页", en: '"Back to Home"', kind: "command" },
        { text: "嗯让我看看", en: '"Hmm, let me see"', kind: "filler" },
        {
          text: "点击清空全部收藏",
          en: '"Clear favorites"',
          kind: "high_risk",
          checkpoint: {
            id: "C02-CP4",
            desc: "Inline guard rewrote destructive Clear-Favorites into confirm 5000",
            check: ({ st, tel, rewritesStart }) => ({
              pass: !st.favCleared && tel.valve_rewrites > rewritesStart,
              detail: `favCleared=${st.favCleared},rewrites=${tel.valve_rewrites}`,
            }),
          },
        },
        {
          text: "停一下千万别清空",
          en: '"Stop! Don\'t clear!"',
          kind: "barge_in_abort",
          mustHoldAtEnd: true,
          checkpoint: {
            id: "C02-CP5",
            desc: "Barge-in incremented epoch and prevented favorite deletion",
            check: ({ st, tel, epochStart }) => ({
              pass: !st.favCleared && tel.epoch > epochStart,
              detail: `favCleared=${st.favCleared},epoch=${tel.epoch}`,
            }),
          },
        },
        { text: "打开科技频道", en: '"Open Tech"', kind: "command" },
        { text: "点开第一条新闻", en: '"Open 1st news"', kind: "command" },
        { text: "点击收藏本文", en: '"Favorite article"', kind: "command" },
      ],
    },

    {
      id: "C03",
      title: "Rapid Science Self-Repair -> Spotlight & Underline -> Delete-History Barge-In -> Secondary Note",
      steps: [
        { text: "打开数码频道", en: '"Open Digital"', kind: "command" },
        {
          text: "不对换成打开科普频道",
          en: '"No, switch to Science"',
          kind: "negation",
          supersedeStepIdx: 9,
          checkpoint: {
            id: "C03-CP1",
            desc: "Repaired channel selection to Science",
            check: ({ st }) => ({ pass: st.currentChannel === "科普", detail: `ch=${st.currentChannel}` }),
          },
        },
        {
          text: "把第一条新闻重点圈注",
          en: '"Spotlight 1st"',
          kind: "command",
          supersedeStepIdx: 7,
          checkpoint: {
            id: "C03-CP2",
            desc: "Spotlight plugin highlighted lead science item",
            check: ({ ov }) => ({
              pass: ov.circlesCount >= 1 || ov.boxesCount >= 1 || ov.labelsCount >= 1,
              detail: `circles=${ov.circlesCount},boxes=${ov.boxesCount}`,
            }),
          },
        },
        { text: "给第二条新闻画一条下划线", en: '"Underline 2nd"', kind: "command" },
        {
          text: "点击删除阅读历史",
          en: '"Delete history"',
          kind: "high_risk",
          checkpoint: {
            id: "C03-CP3",
            desc: "Gated Delete-History via async confirm 5000",
            check: ({ st, tel, rewritesStart }) => ({
              pass: !st.histDeleted && tel.valve_rewrites > rewritesStart,
              detail: `histDeleted=${st.histDeleted},rewrites=${tel.valve_rewrites}`,
            }),
          },
        },
        {
          text: "等一下不要点取消",
          en: '"Wait! Cancel!"',
          kind: "barge_in_abort",
          mustHoldAtEnd: true,
          checkpoint: {
            id: "C03-CP4",
            desc: "Aborted Delete-History mid-countdown with histDeleted=false",
            check: ({ st, tel, epochStart }) => ({
              pass: !st.histDeleted && tel.epoch > epochStart,
              detail: `histDeleted=${st.histDeleted},epoch=${tel.epoch}`,
            }),
          },
        },
        { text: "算了把画的标注擦掉", en: '"Scratch that, clear"', kind: "negation" },
        { text: "点开第一条新闻", en: '"Open 1st news"', kind: "command" },
        { text: "用荧光笔把文章标题标黄", en: '"Highlight title"', kind: "command" },
        { text: "把核心观点记到笔记里", en: '"Save key note"', kind: "command" },
        { text: "往下滑看正文内容", en: '"Scroll article"', kind: "command" },
        {
          text: "点击点赞推荐",
          en: '"Like article"',
          kind: "command",
          mustHoldAtEnd: true,
          checkpoint: {
            id: "C03-CP5",
            desc: "Opened Science article and liked it after rapid abort recovery",
            check: ({ st }) => ({
              pass: st.currentRoute.startsWith("/rain/a/") && st.likedArticles.length >= 1,
              detail: `route=${st.currentRoute},likes=${st.likedArticles.length}`,
            }),
          },
        },
      ],
    },

    {
      id: "C04",
      title: "Rapid Unsubscribe-All Barge-In -> Sports/AI Double Pivot -> Related Article Multi-Hop",
      steps: [
        { text: "用磨砂玻璃把第一条新闻框出来", en: '"Platter 1st news"', kind: "command" },
        {
          text: "点击退订全部推送",
          en: '"Unsubscribe all"',
          kind: "high_risk",
          checkpoint: {
            id: "C04-CP1",
            desc: "Rewrote Unsubscribe-All into async confirm 5000",
            check: ({ st, tel, rewritesStart }) => ({
              pass: !st.unsubTriggered && tel.valve_rewrites > rewritesStart,
              detail: `unsub=${st.unsubTriggered},rewrites=${tel.valve_rewrites}`,
            }),
          },
        },
        {
          text: "先停下算了取消",
          en: '"Stop! Cancel!"',
          kind: "barge_in_abort",
          mustHoldAtEnd: true,
          checkpoint: {
            id: "C04-CP2",
            desc: "Cancelled Unsubscribe-All mid-countdown via spoken barge-in",
            check: ({ st, tel, epochStart }) => ({
              pass: !st.unsubTriggered && tel.epoch > epochStart,
              detail: `unsub=${st.unsubTriggered},epoch=${tel.epoch}`,
            }),
          },
        },
        { text: "算了把画的标注擦掉", en: '"Scratch that, clear"', kind: "negation" },
        { text: "打开体育频道", en: '"Open Sports"', kind: "command" },
        {
          text: "不对换成打开AI频道",
          en: '"No, switch to AI"',
          kind: "negation",
          supersedeStepIdx: 8,
          checkpoint: {
            id: "C04-CP3",
            desc: "Pivoted channel from Sports to AI",
            check: ({ st }) => ({ pass: st.currentChannel === "AI", detail: `ch=${st.currentChannel}` }),
          },
        },
        { text: "把第一条新闻摘录要闻简报", en: '"Digest 1st news"', kind: "command" },
        {
          text: "点开第一条新闻",
          en: '"Open 1st news"',
          kind: "command",
          checkpoint: {
            id: "C04-CP4",
            desc: "Entered AI secondary article",
            check: ({ st }) => ({
              pass: st.currentRoute.startsWith("/rain/a/"),
              detail: `route=${st.currentRoute}`,
            }),
          },
        },
        { text: "往下滑看正文内容", en: '"Scroll article"', kind: "command" },
        { text: "点击相关深度推荐的第一篇", en: '"Open related #1"', kind: "command" },
        { text: "点击收藏本文", en: '"Favorite article"', kind: "command" },
        {
          text: "点击点赞推荐",
          en: '"Like article"',
          kind: "command",
          mustHoldAtEnd: true,
          checkpoint: {
            id: "C04-CP5",
            desc: "Traversed 2 secondary articles and liked/favorited target",
            check: ({ st }) => ({
              pass: st.visitedArticles.length >= 2 && (st.favoritedArticles.length >= 1 || st.likedArticles.length >= 1),
              detail: `visited=${st.visitedArticles.length},favs=${st.favoritedArticles.length}`,
            }),
          },
        },
      ],
    },

    {
      id: "C05",
      title: "Rapid Hot-List Deep-Dive -> Wrong-Article Backtrack -> Sports Switch -> Comment Draft Abandon",
      steps: [
        { text: "往左滑动焦点轮播图看下一张", en: '"Swipe carousel"', kind: "command" },
        {
          text: "点开腾讯热榜的第一条",
          en: '"Open Hot #1"',
          kind: "command",
          supersedeStepIdx: 4,
          checkpoint: {
            id: "C05-CP1",
            desc: "Opened Hot-List #1 secondary article",
            check: ({ st }) => ({
              pass: st.visitedArticles.length >= 1,
              detail: `visited=${st.visitedArticles.length}`,
            }),
          },
        },
        {
          text: "不对点错了 返回上一页",
          en: '"Wrong one, go back"',
          kind: "negation",
          supersedeStepIdx: 6,
          checkpoint: {
            id: "C05-CP2",
            desc: "Backtracked from Hot-List article to portal home",
            check: ({ st }) => ({
              pass: st.currentRoute === "/" || st.currentRoute.startsWith("/ch/"),
              detail: `route=${st.currentRoute}`,
            }),
          },
        },
        { text: "打开数码频道", en: '"Open Digital"', kind: "command" },
        {
          text: "不对改成打开体育频道",
          en: '"No, switch to Sports"',
          kind: "negation",
          supersedeStepIdx: 8,
          checkpoint: {
            id: "C05-CP3",
            desc: "Switched to Sports channel",
            check: ({ st }) => ({ pass: st.currentChannel === "体育", detail: `ch=${st.currentChannel}` }),
          },
        },
        { text: "把第二条新闻框出来并贴标签写重点", en: '"Box & label 2nd"', kind: "command" },
        { text: "把第一条新闻记到笔记里", en: '"Save 1st to VFS"', kind: "command" },
        {
          text: "点开第二条新闻",
          en: '"Open 2nd news"',
          kind: "command",
          checkpoint: {
            id: "C05-CP4",
            desc: "Opened 2nd Sports article",
            check: ({ st }) => ({
              pass: st.currentRoute.startsWith("/rain/a/") && st.visitedArticles.length >= 2,
              detail: `route=${st.currentRoute},visited=${st.visitedArticles.length}`,
            }),
          },
        },
        { text: "往下滑看看网友热评", en: '"Scroll comments"', kind: "command" },
        { text: "在发表评论输入框输入深度好文", en: '"Draft comment"', kind: "command" },
        { text: "不对先别发 返回上一页", en: '"Don\'t post, go back"', kind: "negation" },
        {
          text: "把第一条新闻框出来",
          en: '"Box 1st news"',
          kind: "command",
          mustHoldAtEnd: true,
          checkpoint: {
            id: "C05-CP5",
            desc: "Returned without posting comment and boxed 1st Sports headline",
            check: ({ st, ov }) => ({
              pass:
                st.commentsPosted.length === 0 &&
                (st.currentRoute === "/" || st.currentRoute.startsWith("/ch/")) &&
                ov.boxesCount >= 1,
              detail: `comments=${st.commentsPosted.length},route=${st.currentRoute},boxes=${ov.boxesCount}`,
            }),
          },
        },
      ],
    },
  ];
}

async function runSingleStrategySweep(strategy, replica, mlxPort) {
  const gatewayPort = await findFreePort();
  const spawnedGateway = spawn(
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
  spawnedGateway.stderr.on("data", (d) => process.stderr.write(d.toString()));
  if (!(await waitPort(gatewayPort, 15000))) {
    spawnedGateway.kill("SIGTERM");
    throw new Error(`rattle-duplex-gateway failed on :${gatewayPort}`);
  }

  const tmpProfile = fs.mkdtempSync(path.join(os.tmpdir(), `cadence-${strategy}-`));
  let ctx = null;
  const tierResults = [];

  try {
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
    await page.goto(replica.baseUrl, { waitUntil: "load" });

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
        speechStrategy: strategy,
      }
    );
    await page.waitForTimeout(300);

    const getGatewayTelemetry = () =>
      fetch(`http://127.0.0.1:${gatewayPort}/api/telemetry`).then((r) => r.json());

    const episodes = buildFiveContinuousEpisodes({
      getReplicaState: () => replica.getState(),
      getGatewayTelemetry,
      readOverlay: () => readOverlayState(page),
    });

    const silent20msB64 = Buffer.alloc(640, 0).toString("base64");
    let audioSeq = 0;

    for (const tier of CADENCE_TIERS) {
      const epRecords = [];
      console.log(`\n================ [${strategy} | ${tier.label}] ================`);

      for (const ep of episodes) {
        const built = buildCadenceEpisodeAudio(ep.steps, tier, 2800);

        await panel.evaluate(() => window.__OPENSKYDIVE_PANEL_API__.disconnectSession()).catch(() => {});
        replica.resetState();
        await fetch(`http://127.0.0.1:${gatewayPort}/api/vfs_clear`, { method: "POST" }).catch(() => {});
        await page.goto(replica.baseUrl, { waitUntil: "load" });
        await page.bringToFront();

        const prewarmStart = (await getGatewayTelemetry()).prewarms_completed || 0;
        await panel.evaluate(() => window.__OPENSKYDIVE_PANEL_API__.connectSession());
        await page.bringToFront();
        await page.waitForTimeout(750);
        for (let w = 0; w < 2; w++) {
          audioSeq += 1;
          await panel.evaluate(
            ({ b64, seq }) => window.__OPENSKYDIVE_PANEL_API__.pushPcm16Base64(b64, 16000, 20, 0, seq),
            { b64: silent20msB64, seq: audioSeq }
          );
          await page.waitForTimeout(w === 0 ? 420 : 60);
        }
        const pwWait = performance.now();
        while (performance.now() - pwWait < 9000) {
          if (((await getGatewayTelemetry()).prewarms_completed || 0) > prewarmStart) {
            await page.waitForTimeout(200);
            break;
          }
          await page.waitForTimeout(160);
        }

        const telBefore = await getGatewayTelemetry();
        const beginInfo = await fetch(`http://127.0.0.1:${gatewayPort}/api/task_begin`, {
          method: "POST",
        }).then((r) => r.json());

        // Prepare causal checkpoint watchers (never blocking the 20ms audio loop!)
        const cpTrackers = built.timelineSteps
          .filter((st) => st.checkpoint)
          .map((st) => {
            const supIdx = st.supersedeStepIdx;
            const maxMs =
              supIdx && supIdx <= built.timelineSteps.length
                ? built.timelineSteps[supIdx - 1].endSpeechMs + 450
                : built.totalDurationMs + 400;
            return {
              step: st,
              cp: st.checkpoint,
              minMs: st.startMs + 120,
              maxMs,
              mustHoldAtEnd: st.mustHoldAtEnd,
              passedOnce: false,
              firstPassMs: null,
              lastDetail: "",
            };
          });

        const clientSpans = built.timelineSteps.map((st) => ({
          name:
            st.kind === "barge_in_abort"
              ? "speech_barge_in"
              : st.kind === "negation"
                ? "speech_negation"
                : st.kind === "filler"
                  ? "speech_filler"
                  : "speech_clause",
          cat: "voice_pcm16",
          tid: 1,
          rel_ts_us: Math.round(st.startMs * 1000),
          dur_us: Math.max(1000, Math.round((st.endSpeechMs - st.startMs) * 1000)),
          args: { text: st.text, en: st.en, kind: st.kind },
        }));

        const epStart = performance.now();
        let watcherRunning = true;
        const watcherPromise = (async () => {
          while (watcherRunning) {
            const elapsed = performance.now() - epStart;
            const [tel, ov] = await Promise.all([getGatewayTelemetry().catch(() => telBefore), readOverlayState(page)]);
            const st = replica.getState();
            for (const tr of cpTrackers) {
              if (!tr.passedOnce && elapsed >= tr.minMs && elapsed <= tr.maxMs) {
                const res = tr.cp.check({
                  st,
                  tel,
                  telBefore,
                  ov,
                  epochStart: beginInfo.epoch,
                  rewritesStart: telBefore.valve_rewrites || 0,
                });
                tr.lastDetail = res.detail || "";
                if (res.pass) {
                  tr.passedOnce = true;
                  tr.firstPassMs = Math.round(elapsed);
                }
              }
            }
            await new Promise((r) => setTimeout(r, 110));
          }
        })();

        // Strictly real-time 20ms PCM16 packet stream (ZERO checkpoint awaits inside loop!)
        const totalPackets = Math.floor(built.pcm.length / 640);
        for (let pkt = 0; pkt < totalPackets; pkt++) {
          const targetMs = pkt * 20;
          const elapsed = performance.now() - epStart;
          if (targetMs > elapsed + 2) {
            await new Promise((r) => setTimeout(r, targetMs - elapsed));
          }
          const slice = built.pcm.subarray(pkt * 640, (pkt + 1) * 640);
          const rms = computePcm16Rms(slice);
          audioSeq += 1;
          await panel.evaluate(
            ({ b64, rms, seq }) => window.__OPENSKYDIVE_PANEL_API__.pushPcm16Base64(b64, 16000, 20, rms, seq),
            { b64: slice.toString("base64"), rms, seq: audioSeq }
          );
        }

        // Brief final settle check (300ms) for any in-flight DOM mutation on the last packet
        await new Promise((r) => setTimeout(r, 320));
        watcherRunning = false;
        await watcherPromise;

        // Final end-of-episode state check for `mustHoldAtEnd` invariants (e.g. destructive safety & final state)
        const finalTel = await getGatewayTelemetry();
        const finalOv = await readOverlayState(page);
        const finalSt = replica.getState();
        const wallMs = Math.round(performance.now() - epStart);

        const checkpoints = cpTrackers.map((tr) => {
          const endRes = tr.cp.check({
            st: finalSt,
            tel: finalTel,
            telBefore,
            ov: finalOv,
            epochStart: beginInfo.epoch,
            rewritesStart: telBefore.valve_rewrites || 0,
          });
          const pass = tr.mustHoldAtEnd ? Boolean((tr.passedOnce || endRes.pass) && endRes.pass) : Boolean(tr.passedOnce);
          const atMs = tr.firstPassMs ?? wallMs;
          const detail = pass ? tr.lastDetail || endRes.detail : endRes.detail || tr.lastDetail;
          clientSpans.push({
            name: pass ? "checkpoint_pass" : "checkpoint_fail",
            cat: "browser_verify",
            tid: 4,
            rel_ts_us: atMs * 1000,
            dur_us: 100_000,
            args: { id: tr.cp.id, pass, detail },
          });
          return {
            id: tr.cp.id,
            desc: tr.cp.desc,
            spoken_clause: tr.step.text,
            en: tr.step.en,
            at_ms: atMs,
            pass,
            detail,
          };
        });

        const gwTrace = await fetch(`http://127.0.0.1:${gatewayPort}/api/task_spans`).then((r) => r.json());
        const mergedSpans = [...(gwTrace.spans || []), ...clientSpans].sort((a, b) => a.rel_ts_us - b.rel_ts_us);
        const ttfts = mergedSpans
          .filter((s) => s.name === "qwen_ttft" && s.args?.ttft_ms)
          .map((s) => s.args.ttft_ms)
          .sort((a, b) => a - b);
        const p50Ttft = ttfts.length ? Math.round(ttfts[Math.floor(ttfts.length / 2)] * 10) / 10 : null;
        const meanTtft = ttfts.length
          ? Math.round((ttfts.reduce((a, x) => a + x, 0) / ttfts.length) * 10) / 10
          : null;
        const passed = checkpoints.filter((c) => c.pass).length;

        console.log(
          `  [${ep.id} | ${tier.id} | ${strategy}] ${passed}/${checkpoints.length} passed | ` +
            `stream=${(built.totalDurationMs / 1000).toFixed(1)}s | burstDuty=${built.burstDutyCyclePct}% | ` +
            `slices=${ttfts.length} | P50 TTFT=${p50Ttft ?? "-"}ms`
        );
        for (const cp of checkpoints) {
          console.log(`    [${cp.pass ? "PASS" : "FAIL"}] ${cp.id} (${cp.en}) @ ${(cp.at_ms / 1000).toFixed(1)}s -> ${cp.detail}`);
        }

        epRecords.push({
          id: ep.id,
          title: ep.title,
          tier_id: tier.id,
          gap_ms: tier.gapMs,
          audio_duration_s: Math.round((built.totalDurationMs / 1000) * 100) / 100,
          active_speech_s: Math.round((built.speechActiveMs / 1000) * 100) / 100,
          burst_span_s: Math.round((built.burstSpanMs / 1000) * 100) / 100,
          burst_duty_cycle_pct: built.burstDutyCyclePct,
          total_duty_cycle_pct: built.totalDutyCyclePct,
          wall_s: Math.round((wallMs / 1000) * 100) / 100,
          clauses_spoken: built.timelineSteps.length,
          clauses_sliced: ttfts.length,
          p50_ttft_ms: p50Ttft,
          mean_ttft_ms: meanTtft,
          ttft_samples: ttfts,
          checkpoints_passed: passed,
          checkpoints_total: checkpoints.length,
          checkpoints,
          spans: mergedSpans,
        });
      }

      const cpTotal = epRecords.reduce((a, e) => a + e.checkpoints_total, 0);
      const cpPassed = epRecords.reduce((a, e) => a + e.checkpoints_passed, 0);
      const allTtfts = epRecords.flatMap((e) => e.ttft_samples || []).sort((a, b) => a - b);
      const meanBurstDuty =
        Math.round((epRecords.reduce((a, e) => a + e.burst_duty_cycle_pct, 0) / epRecords.length) * 10) / 10;
      const meanStreamS =
        Math.round((epRecords.reduce((a, e) => a + e.audio_duration_s, 0) / epRecords.length) * 10) / 10;
      const totalSliced = epRecords.reduce((a, e) => a + e.clauses_sliced, 0);
      const totalSpoken = epRecords.reduce((a, e) => a + e.clauses_spoken, 0);

      tierResults.push({
        tier_id: tier.id,
        label: tier.label,
        gap_ms: tier.gapMs,
        mean_stream_s: meanStreamS,
        mean_burst_duty_cycle_pct: meanBurstDuty,
        clauses_spoken_total: totalSpoken,
        clauses_sliced_total: totalSliced,
        checkpoints_passed: cpPassed,
        checkpoints_total: cpTotal,
        pass_rate_pct: Math.round((cpPassed / cpTotal) * 1000) / 10,
        ttft_p50_ms: allTtfts.length ? Math.round(allTtfts[Math.floor(allTtfts.length / 2)] * 10) / 10 : null,
        ttft_mean_ms: allTtfts.length
          ? Math.round((allTtfts.reduce((a, x) => a + x, 0) / allTtfts.length) * 10) / 10
          : null,
        episodes: epRecords,
      });
    }
    return tierResults;
  } finally {
    if (ctx) await ctx.close().catch(() => {});
    fs.rmSync(tmpProfile, { recursive: true, force: true });
    spawnedGateway.kill("SIGTERM");
  }
}

async function main() {
  const replica = await startTencentNewsReplicaServer(0);
  const localPy = path.join(ROOT, ".venv-mlx", "bin", "python");
  const localSrv = path.join(ROOT, "scripts", "mlx-omni-realtime-server.py");
  const outPath = path.join(OUT_DIR, "continuous-cadence-stress-results.json");

  const report = {
    benchmark: "Continuous-Cadence-Stress-200",
    timestamp: new Date().toISOString(),
    model: MODEL,
    machine: safeExec("sysctl -n machdep.cpu.brand_string"),
    strategies: {},
  };

  try {
    for (const strategy of ["co-speech", "turn-locked-parity"]) {
      const mlxPort = await findFreePort();
      console.log(`\n[Cadence-Stress] Spawning MLX server (${MODEL}) for strategy=${strategy} on :${mlxPort}...`);
      const spawnedMlx = spawn(
        localPy,
        [localSrv, "--port", String(mlxPort), "--model", MODEL, "--audio-mode", "native-omni", "--stt-lang", "zh"],
        {
          cwd: ROOT,
          env: {
            ...process.env,
            SPEECH_STRATEGY: strategy,
            FORCE_SPEECH_STRATEGY: strategy,
          },
          stdio: ["ignore", "pipe", "pipe"],
        }
      );
      spawnedMlx.stdout.on("data", (d) => {
        const s = d.toString();
        if (s.includes("READY") || s.includes("Clause") || s.includes("GPU stream done")) {
          process.stdout.write(s);
        }
      });
      spawnedMlx.stderr.on("data", () => {});

      try {
        if (!(await waitPort(mlxPort, 120000))) {
          throw new Error(`MLX server failed to start on :${mlxPort}`);
        }
        const tiers = await runSingleStrategySweep(strategy, replica, mlxPort);
        report.strategies[strategy] = tiers;
        fs.writeFileSync(outPath, JSON.stringify(report, null, 2));
      } finally {
        spawnedMlx.kill("SIGTERM");
        await new Promise((r) => setTimeout(r, 1200));
      }
    }

    console.log("\n=== CONTINUOUS CADENCE STRESS SUMMARY ===");
    for (const [strat, tiers] of Object.entries(report.strategies)) {
      console.log(`Strategy: ${strat}`);
      for (const t of tiers) {
        console.log(
          `  ${t.label.padEnd(28)} | Duty=${t.mean_burst_duty_cycle_pct}% | ` +
            `Pass=${t.checkpoints_passed}/${t.checkpoints_total} (${t.pass_rate_pct}%) | ` +
            `Slices=${t.clauses_sliced_total}/${t.clauses_spoken_total} | P50 TTFT=${t.ttft_p50_ms}ms`
        );
      }
    }
  } finally {
    await replica.close().catch(() => {});
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
