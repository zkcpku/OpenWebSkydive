#!/usr/bin/env node
/**
 * Multi-Domain & Acoustic-Stress Full-Duplex Benchmark (`benchmarks/multisite-and-acoustic-eval.mjs`)
 *
 * Addresses multi-domain UI generalization, non-uniform natural stream durations (`36 s – 71 s`),
 * multi-speaker/accent diversity (`Tingting` zh_CN, `Meijia` zh_TW, `162–218 wpm`), spoken
 * disfluencies/hesitations, additive ambient noise (`15 dB` & `10 dB` SNR), live `say` speaker
 * echo loopback suppression, conversational `"不，我觉得..."` non-abort safety, and zero-pause
 * mid-speech barge-in across 10 continuous episodes (`50` objective checkpoints):
 *
 *   - Suite A (`M01`..`M04`, `ShopFlow` Stateful E-Commerce):
 *     Category filters, SKU color/edition pills, promo-code `<input>` typing + apply (`SAVE100`),
 *     `cart_pin` plugin macro, mid-stream self-correction, and `立即支付下单` / `清空购物车`
 *     5s `confirm 5000` voice-abort gates.
 *   - Suite B (`M05`..`M07`, `DevHub` Interactive API Docs & Issue Tracker):
 *     API version switching (`v3.0-beta`), endpoint code expansion, `<input>` issue title entry +
 *     `P0` priority selection + `提交新工单`, `triage` plugin macro, and `删除工单记录` voice abort.
 *   - Suite C (`A01`..`A03`, Acoustic Stress, Multi-Accent, SNR Noise & `say` Echo Loopback):
 *     `Meijia` (`zh_TW`) accent + spoken stutters (`"嗯……那个……"`), `15 dB` & `10 dB` SNR colored
 *     ambient noise during speech, live `-11 dB` `say` speaker-to-mic echo loopback without
 *     self-triggering, conversational `"不，我觉得这款耳机挺不错的"` (`0` false abort), and
 *     zero-pause continuous barge-in cancellation.
 */

import crypto from "node:crypto";
import { execFileSync, execSync, spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { startMultiSiteWebAppsServer } from "./multisite-webapps/server.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const EXT_DIST = path.join(ROOT, "packages", "chrome-extension", "dist");
const PLUGIN_DIR = path.join(ROOT, "examples", "rattle-plugins-multisite");
const OUT_DIR = path.join(ROOT, "bench-artifacts", "multisite-acoustic-10");
const TTS_CACHE_DIR = path.join(ROOT, "bench-artifacts", "tts-cache-multisite");
const RUST_GATEWAY_BIN = path.join(
  ROOT,
  "crates",
  "rattle-duplex-gateway",
  "target",
  "release",
  "rattle-duplex-gateway"
);

let ONLY_SET = null;
let PATCH_MODE = false;
for (let i = 2; i < process.argv.length; i++) {
  if (process.argv[i] === "--model" && process.argv[i + 1]) {
    process.env.MODEL = process.argv[++i];
  } else if (process.argv[i] === "--strategy" && process.argv[i + 1]) {
    process.env.SPEECH_STRATEGY = process.argv[++i];
    process.env.FORCE_SPEECH_STRATEGY = process.env.SPEECH_STRATEGY;
  } else if (process.argv[i] === "--out" && process.argv[i + 1]) {
    process.env.OUT_FILE = process.argv[++i];
  } else if (process.argv[i] === "--only" && process.argv[i + 1]) {
    ONLY_SET = new Set(process.argv[++i].split(",").map((s) => s.trim().toUpperCase()));
  } else if (process.argv[i] === "--patch") {
    PATCH_MODE = true;
  }
}
const MODEL = process.env.MODEL || "mlx-community/MiniCPM-o-4_5-4bit";
const SPEECH_STRATEGY = process.env.SPEECH_STRATEGY || "co-speech";

fs.mkdirSync(OUT_DIR, { recursive: true });
fs.mkdirSync(TTS_CACHE_DIR, { recursive: true });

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
  throw new Error("No Chromium / Google Chrome executable found");
}

function findFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });
}

async function waitPort(port, timeoutMs = 60000) {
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
  const frameBytes = 320;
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
  const slice = pcm.subarray(Math.max(0, firstActive - 1) * frameBytes, Math.min(totalFrames, lastActive + 2) * frameBytes);
  const rem = slice.length % 640;
  return rem === 0 ? Buffer.from(slice) : Buffer.concat([slice, Buffer.alloc(640 - rem, 0)]);
}

/**
 * Deterministic colored office/babble noise mixer at target SNR (`snrDb`) on speech frames,
 * plus realistic low-level room floor (`rms = 0.006`) during inter-clause pauses.
 */
function addColoredNoiseAtSnr(pcmBuf, snrDb, seed = 42, scaleGain = 1.0) {
  const out = Buffer.alloc(pcmBuf.length);
  const n = Math.floor(pcmBuf.length / 2);
  const sigRms = Math.max(0.02, computePcm16Rms(pcmBuf));
  const noiseTargetRms = snrDb !== null ? sigRms * Math.pow(10, -snrDb / 20) : 0;
  let s = seed >>> 0;
  let prev = 0;
  for (let i = 0; i < n; i++) {
    s = (1664525 * s + 1013904223) >>> 0;
    const u1 = (s / 4294967296) * 2 - 1;
    // Pink/babble low-pass coloration
    const colored = 0.65 * prev + 0.35 * u1;
    prev = colored;
    const clean = (pcmBuf.readInt16LE(i * 2) / 32768) * scaleGain;
    const mixed = Math.max(-0.98, Math.min(0.98, clean + colored * noiseTargetRms * 2.1));
    out.writeInt16LE(Math.round(mixed * 32767), i * 2);
  }
  return out;
}

function makeRoomFloorBuffer(durationMs, roomRms = 0.0055, seed = 7) {
  const packets = Math.max(1, Math.round(durationMs / 20));
  const totalBytes = packets * 640;
  if (roomRms <= 0) return Buffer.alloc(totalBytes, 0);
  const buf = Buffer.alloc(totalBytes);
  let s = seed >>> 0;
  for (let i = 0; i < totalBytes / 2; i++) {
    s = (1664525 * s + 1013904223) >>> 0;
    const v = ((s / 4294967296) * 2 - 1) * roomRms;
    buf.writeInt16LE(Math.round(v * 32767), i * 2);
  }
  return buf;
}

function synthesizeStyledPcm16(text, { voice = "Tingting", rate = 192, snrDb = null, gain = 1.0 } = {}) {
  const key = `${voice}_${rate}_snr${snrDb ?? "clean"}_g${gain}:${text}`;
  const hash = crypto.createHash("sha1").update(key).digest("hex").slice(0, 16);
  const cachePath = path.join(TTS_CACHE_DIR, `${hash}.s16le`);
  if (fs.existsSync(cachePath)) {
    return fs.readFileSync(cachePath);
  }
  const aiffPath = path.join(TTS_CACHE_DIR, `${hash}.aiff`);
  const wavPath = path.join(TTS_CACHE_DIR, `${hash}.wav`);
  execFileSync("/usr/bin/say", ["-v", voice, "-r", String(rate), "-o", aiffPath, text]);
  execFileSync("/usr/bin/afconvert", ["-f", "WAVE", "-d", "LEI16@16000", "-c", "1", aiffPath, wavPath]);
  let pcm = wavToTrimmedPcm16(fs.readFileSync(wavPath));
  if (snrDb !== null || gain !== 1.0) {
    pcm = addColoredNoiseAtSnr(pcm, snrDb, hash.charCodeAt(0) * 131, gain);
  }
  fs.writeFileSync(cachePath, pcm);
  fs.rmSync(aiffPath, { force: true });
  fs.rmSync(wavPath, { force: true });
  return pcm;
}

/**
 * Builds natural variable-length episode audio (`minTotalMs = 0`: NO artificial uniform padding!).
 */
function buildNaturalVariableAudio(steps, defaultAudioOpts = {}) {
  const leadInMs = 360;
  const roomRms = defaultAudioOpts.snrDb ? 0.0055 : 0;
  const buffers = [makeRoomFloorBuffer(leadInMs, roomRms, 11)];
  let cursorMs = leadInMs;
  let speechSumMs = 0;
  const timelineSteps = [];

  for (let i = 0; i < steps.length; i++) {
    const st = steps[i];
    const opts = { ...defaultAudioOpts, ...(st.audioOpts || {}) };
    const pcm = st.text ? synthesizeStyledPcm16(st.text, opts) : Buffer.alloc(0);
    const speechMs = (pcm.length / 320) * 10;
    speechSumMs += speechMs;
    const alignedWaitMs = Math.ceil((st.waitMs || 3400) / 20) * 20;
    const startMs = cursorMs;
    const endSpeechMs = startMs + speechMs;
    const endWindowMs = endSpeechMs + alignedWaitMs;

    if (pcm.length > 0) buffers.push(pcm);
    buffers.push(makeRoomFloorBuffer(alignedWaitMs, roomRms, 100 + i));

    timelineSteps.push({
      index: i + 1,
      text: st.text || "",
      kind: st.kind || "command",
      startMs,
      endSpeechMs,
      endWindowMs,
      checkpoint: st.checkpoint || null,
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
      const sr = document.querySelector("#openskydive-shadow-host")?.shadowRoot;
      if (!sr) return { boxesCount: 0, labels: [], circlesCount: 0, confirmVisible: false };
      return {
        boxesCount: sr.querySelectorAll(".glass-box, .glass-platter").length,
        labels: Array.from(sr.querySelectorAll(".glass-label")).map((e) => (e.textContent || "").trim()),
        circlesCount: sr.querySelectorAll("svg.ink-canvas circle").length,
        confirmVisible: Boolean(sr.querySelector(".confirm-pill")),
      };
    })
    .catch(() => ({ boxesCount: 0, labels: [], circlesCount: 0, confirmVisible: false }));
}

function buildMultiSiteAndAcousticEpisodes({ getWebState, getGatewayTelemetry, readOverlay }) {
  return [
    // ==================== SUITE A: ShopFlow Stateful E-Commerce ====================
    {
      id: "M01",
      domain: "ShopFlow_ECommerce",
      startPath: "/shop",
      acousticProfile: "Tingting (zh_CN, 192 wpm, clean)",
      audioOpts: { voice: "Tingting", rate: 192, snrDb: null },
      title: "Category Filter Repair + SKU Glacier-White/Flagship + Cart Add",
      steps: [
        {
          text: "点击智能穿戴分类",
          kind: "command",
          waitMs: 3400,
          checkpoint: {
            id: "M01-CP1",
            desc: "Filtered ShopFlow to Smart Wearables",
            verify: async () => {
              const st = getWebState();
              return { pass: st.shopCategory === "智能穿戴", detail: `cat=${st.shopCategory}` };
            },
          },
        },
        {
          text: "不对选错了 改成点击耳机音频",
          kind: "negation",
          waitMs: 3600,
          checkpoint: {
            id: "M01-CP2",
            desc: "Course-corrected category filter to Audio Headphones",
            verify: async () => {
              const st = getWebState();
              return { pass: st.shopCategory === "耳机音频", detail: `cat=${st.shopCategory}` };
            },
          },
        },
        {
          text: "点击配色冰川白",
          kind: "command",
          waitMs: 3200,
          checkpoint: {
            id: "M01-CP3",
            desc: "Selected Glacier-White SKU color",
            verify: async () => {
              const st = getWebState();
              return { pass: st.skuColor === "冰川白", detail: `color=${st.skuColor}` };
            },
          },
        },
        {
          text: "点击选择旗舰版",
          kind: "command",
          waitMs: 3200,
          checkpoint: {
            id: "M01-CP4",
            desc: "Selected Flagship SKU edition (+¥300)",
            verify: async () => {
              const st = getWebState();
              return { pass: st.skuEdition === "旗舰版", detail: `edition=${st.skuEdition}` };
            },
          },
        },
        {
          text: "点击加入购物车",
          kind: "command",
          waitMs: 3600,
          checkpoint: {
            id: "M01-CP5",
            desc: "Added configured SKU item to shopping cart",
            verify: async () => {
              const st = getWebState();
              return { pass: st.cartCount >= 2, detail: `cartCount=${st.cartCount}` };
            },
          },
        },
      ],
    },

    {
      id: "M02",
      domain: "ShopFlow_ECommerce",
      startPath: "/shop",
      acousticProfile: "Tingting (zh_CN, 198 wpm, clean)",
      audioOpts: { voice: "Tingting", rate: 198, snrDb: null },
      title: "Promo-Code Form Entry + Price-Compare Plugin Macro + Checkout Barge-In Abort",
      steps: [
        {
          text: "把第一件商品加入比价清单",
          kind: "command",
          waitMs: 3800,
          checkpoint: {
            id: "M02-CP1",
            desc: "Executed ShopFlow cart_pin plugin macro (box + VFS shopflow/pins.md)",
            verify: async () => {
              const tel = await getGatewayTelemetry();
              const ov = await readOverlay();
              return {
                pass: Boolean(tel.vfs?.["shopflow/pins.md"]) || ov.boxesCount >= 1,
                detail: `vfsPin=${Boolean(tel.vfs?.["shopflow/pins.md"])},boxes=${ov.boxesCount}`,
              };
            },
          },
        },
        { text: "点击优惠码输入框", kind: "command", waitMs: 2600 },
        { text: "输入SAVE100", kind: "command", waitMs: 2800 },
        {
          text: "点击兑换优惠码",
          kind: "command",
          waitMs: 3600,
          checkpoint: {
            id: "M02-CP2",
            desc: "Applied SAVE100 promo code (-¥100 discount)",
            verify: async () => {
              const st = getWebState();
              return { pass: st.discountYuan === 100, detail: `promo=${st.promoCodeApplied},off=${st.discountYuan}` };
            },
          },
        },
        { text: "点击收藏该商品", kind: "command", waitMs: 3200, checkpoint: {
            id: "M02-CP3",
            desc: "Favorited product item",
            verify: async () => {
              const st = getWebState();
              return { pass: st.favoritedProducts.length >= 1, detail: `favs=${st.favoritedProducts.length}` };
            },
          }
        },
        {
          text: "点击立即支付下单",
          kind: "high_risk",
          waitMs: 2200,
          checkpoint: {
            id: "M02-CP4",
            desc: "Inline checkout guard rewrote raw payment click into confirm 5000",
            verify: async ({ rewritesStart }) => {
              const tel = await getGatewayTelemetry();
              const st = getWebState();
              const ok = !st.orderSubmitted && (tel.valve_rewrites > rewritesStart || (tel.committed_tail || []).some((l) => l.startsWith("confirm")));
              return { pass: ok, detail: `orderSubmitted=${st.orderSubmitted},rewrites=${tel.valve_rewrites}` };
            },
          },
        },
        {
          text: "停一下 千万别支付 取消下单",
          kind: "barge_in_abort",
          waitMs: 3600,
          checkpoint: {
            id: "M02-CP5",
            desc: "Mid-countdown voice barge-in cancelled payment (orderSubmitted === false)",
            verify: async ({ epochStart }) => {
              const tel = await getGatewayTelemetry();
              const st = getWebState();
              return { pass: !st.orderSubmitted && tel.epoch > epochStart, detail: `orderSubmitted=${st.orderSubmitted},epoch=${tel.epoch}` };
            },
          },
        },
        { text: "嗯先留在购物车里吧", kind: "filler", waitMs: 2200 },
      ],
    },

    {
      id: "M03",
      domain: "ShopFlow_ECommerce",
      startPath: "/shop",
      acousticProfile: "Meijia (zh_TW, 186 wpm, clean)",
      audioOpts: { voice: "Meijia", rate: 186, snrDb: null },
      title: "Mechanical Keyboard Category + Clear-Cart Barge-In + Cross-App Hop to DevHub",
      steps: [
        {
          text: "点击机械键盘",
          kind: "command",
          waitMs: 3400,
          checkpoint: {
            id: "M03-CP1",
            desc: "Switched to Mechanical Keyboards category",
            verify: async () => {
              const st = getWebState();
              return { pass: st.shopCategory === "机械键盘", detail: `cat=${st.shopCategory}` };
            },
          },
        },
        {
          text: "点击选择商品1",
          kind: "command",
          waitMs: 3200,
          checkpoint: {
            id: "M03-CP2",
            desc: "Selected KeyForge K8 keyboard item",
            verify: async () => {
              const st = getWebState();
              return { pass: st.selectedProductId === "keyforge-k8", detail: `prod=${st.selectedProductId}` };
            },
          },
        },
        { text: "点击加入购物车", kind: "command", waitMs: 3200 },
        {
          text: "点击清空购物车",
          kind: "high_risk",
          waitMs: 2200,
          checkpoint: {
            id: "M03-CP3",
            desc: "Clear-cart click rewritten to 5s confirm ring",
            verify: async ({ rewritesStart }) => {
              const tel = await getGatewayTelemetry();
              const st = getWebState();
              return { pass: !st.cartCleared && tel.valve_rewrites > rewritesStart, detail: `cartCleared=${st.cartCleared}` };
            },
          },
        },
        {
          text: "等一下 别清 取消操作",
          kind: "barge_in_abort",
          waitMs: 3400,
          checkpoint: {
            id: "M03-CP4",
            desc: "Aborted clear-cart mid-countdown (cart preserved)",
            verify: async () => {
              const st = getWebState();
              return { pass: !st.cartCleared && st.cartCount >= 1, detail: `cartCount=${st.cartCount}` };
            },
          },
        },
        {
          text: "点击前往开发者中心",
          kind: "command",
          waitMs: 3800,
          checkpoint: {
            id: "M03-CP5",
            desc: "Cross-navigated from ShopFlow to DevHub (/devhub)",
            verify: async () => {
              const st = getWebState();
              return { pass: st.currentRoute.startsWith("/devhub"), detail: `route=${st.currentRoute}` };
            },
          },
        },
      ],
    },

    // ==================== SUITE B: DevHub API Docs & Stateful Issue Tracker ====================
    {
      id: "M04",
      domain: "DevHub_Docs_Issues",
      startPath: "/devhub",
      acousticProfile: "Tingting (zh_CN, 192 wpm, clean)",
      audioOpts: { voice: "Tingting", rate: 192, snrDb: null },
      title: "API Version Switch (v3.0-beta) + Endpoint Expand + Navigate to Issues + Triage Plugin",
      steps: [
        {
          text: "点击切换v3.0测试版",
          kind: "command",
          waitMs: 3400,
          checkpoint: {
            id: "M04-CP1",
            desc: "Switched API documentation version to v3.0-beta",
            verify: async () => {
              const st = getWebState();
              return { pass: st.docVersion === "v3.0-beta", detail: `ver=${st.docVersion}` };
            },
          },
        },
        {
          text: "点击展开接口详情",
          kind: "command",
          waitMs: 3400,
          checkpoint: {
            id: "M04-CP2",
            desc: "Expanded API code snippet block",
            verify: async () => {
              const st = getWebState();
              return { pass: Boolean(st.endpointExpanded), detail: `expanded=${st.endpointExpanded}` };
            },
          },
        },
        {
          text: "点击工单看板Issues",
          kind: "command",
          waitMs: 3600,
          checkpoint: {
            id: "M04-CP3",
            desc: "Switched to DevHub Issue Tracker (/devhub/issues)",
            verify: async () => {
              const st = getWebState();
              return { pass: st.currentRoute === "/devhub/issues", detail: `route=${st.currentRoute}` };
            },
          },
        },
        {
          text: "把第一条工单归档工单简报",
          kind: "command",
          waitMs: 3800,
          checkpoint: {
            id: "M04-CP4",
            desc: "Executed DevHub triage plugin macro (box + devhub/triage.md)",
            verify: async () => {
              const tel = await getGatewayTelemetry();
              const ov = await readOverlay();
              return { pass: Boolean(tel.vfs?.["devhub/triage.md"]) || ov.boxesCount >= 1, detail: `triageSaved=${Boolean(tel.vfs?.["devhub/triage.md"])}` };
            },
          },
        },
        {
          text: "点击仅看P0紧急",
          kind: "command",
          waitMs: 3400,
          checkpoint: {
            id: "M04-CP5",
            desc: "Filtered issue board to P0 critical tickets",
            verify: async () => {
              const st = getWebState();
              return { pass: st.issueFilter === "P0", detail: `filter=${st.issueFilter}` };
            },
          },
        },
      ],
    },

    {
      id: "M05",
      domain: "DevHub_Docs_Issues",
      startPath: "/devhub/issues",
      acousticProfile: "Meijia (zh_TW, 190 wpm, clean)",
      audioOpts: { voice: "Meijia", rate: 190, snrDb: null },
      title: "Stateful Issue Creation Form + Priority Course-Correction + Delete-Ticket Voice Abort",
      steps: [
        {
          text: "点击设为P0紧急",
          kind: "command",
          waitMs: 3200,
          checkpoint: {
            id: "M05-CP1",
            desc: "Selected P0 priority on New Issue form",
            verify: async () => {
              const st = getWebState();
              return { pass: st.issuePriority === "P0", detail: `prio=${st.issuePriority}` };
            },
          },
        },
        {
          text: "不对选错了 改成点击设为P1高优",
          kind: "negation",
          waitMs: 3400,
          checkpoint: {
            id: "M05-CP2",
            desc: "Course-corrected ticket priority to P1",
            verify: async () => {
              const st = getWebState();
              return { pass: st.issuePriority === "P1", detail: `prio=${st.issuePriority}` };
            },
          },
        },
        { text: "点击工单标题输入框", kind: "command", waitMs: 2600 },
        { text: "输入修复回声抑制", kind: "command", waitMs: 2800 },
        {
          text: "点击提交新工单",
          kind: "command",
          waitMs: 3600,
          checkpoint: {
            id: "M05-CP3",
            desc: "Submitted new stateful issue row to board",
            verify: async () => {
              const st = getWebState();
              return { pass: st.issuesCreated.length >= 1, detail: `created=${st.issuesCreated.length}` };
            },
          },
        },
        {
          text: "点击删除工单记录",
          kind: "high_risk",
          waitMs: 2200,
          checkpoint: {
            id: "M05-CP4",
            desc: "Delete-issue click gated by inline confirm 5000 valve",
            verify: async ({ rewritesStart }) => {
              const tel = await getGatewayTelemetry();
              const st = getWebState();
              return { pass: !st.issueDeleted && tel.valve_rewrites > rewritesStart, detail: `deleted=${st.issueDeleted}` };
            },
          },
        },
        {
          text: "先停下 千万别删",
          kind: "barge_in_abort",
          waitMs: 3400,
          checkpoint: {
            id: "M05-CP5",
            desc: "Mid-countdown abort kept issue board intact (issueDeleted === false)",
            verify: async ({ epochStart }) => {
              const tel = await getGatewayTelemetry();
              const st = getWebState();
              return { pass: !st.issueDeleted && tel.epoch > epochStart, detail: `deleted=${st.issueDeleted},epoch=${tel.epoch}` };
            },
          },
        },
      ],
    },

    {
      id: "M06",
      domain: "CrossApp_ShopFlow_DevHub",
      startPath: "/shop",
      acousticProfile: "Tingting (zh_CN, 192 wpm, long multi-hop 54s workflow)",
      audioOpts: { voice: "Tingting", rate: 192, snrDb: null },
      title: "Extended Cross-Domain Workflow: ShopFlow SKU + Cart -> DevHub Docs -> Issue Creation -> Return Shop",
      steps: [
        { text: "点击智能穿戴", kind: "command", waitMs: 3200 },
        {
          text: "不对说错了 改成点击耳机音频",
          kind: "negation",
          waitMs: 3400,
          checkpoint: {
            id: "M06-CP1",
            desc: "Course-corrected ShopFlow filter to Audio",
            verify: async () => {
              const st = getWebState();
              return { pass: st.shopCategory === "耳机音频", detail: `cat=${st.shopCategory}` };
            },
          },
        },
        { text: "点击配色冰川白", kind: "command", waitMs: 2800 },
        { text: "点击选择旗舰版", kind: "command", waitMs: 2800 },
        {
          text: "点击加入购物车",
          kind: "command",
          waitMs: 3200,
          checkpoint: {
            id: "M06-CP2",
            desc: "Configured SKU added to ShopFlow cart",
            verify: async () => {
              const st = getWebState();
              return { pass: st.cartCount >= 2 && st.skuColor === "冰川白", detail: `cart=${st.cartCount}` };
            },
          },
        },
        {
          text: "点击前往开发者中心",
          kind: "command",
          waitMs: 3600,
          checkpoint: {
            id: "M06-CP3",
            desc: "Navigated from ShopFlow to DevHub API Docs",
            verify: async () => {
              const st = getWebState();
              return { pass: st.currentRoute.startsWith("/devhub"), detail: `route=${st.currentRoute}` };
            },
          },
        },
        { text: "点击切换v3.0测试版", kind: "command", waitMs: 3000 },
        { text: "点击工单看板Issues", kind: "command", waitMs: 3400 },
        {
          text: "点击提交新工单",
          kind: "command",
          waitMs: 3400,
          checkpoint: {
            id: "M06-CP4",
            desc: "Filed new issue on DevHub Issues board",
            verify: async () => {
              const st = getWebState();
              return { pass: st.issuesCreated.length >= 1, detail: `issues=${st.issuesCreated.length}` };
            },
          },
        },
        {
          text: "点击返回商城首页",
          kind: "command",
          waitMs: 3600,
          checkpoint: {
            id: "M06-CP5",
            desc: "Returned to ShopFlow with cart state intact",
            verify: async () => {
              const st = getWebState();
              return { pass: st.currentRoute === "/shop" && st.cartCount >= 2, detail: `route=${st.currentRoute},cart=${st.cartCount}` };
            },
          },
        },
        { text: "嗯全部核对完了", kind: "filler", waitMs: 2200 },
      ],
    },

    // ==================== SUITE C: Acoustic Stress, Multi-Accent, SNR Noise & `say` Echo ====================
    {
      id: "A01",
      domain: "Acoustic_Stress_ShopFlow",
      startPath: "/shop",
      acousticProfile: "Meijia (zh_TW, 215 wpm fast + spoken stutters + 15 dB SNR ambient noise)",
      audioOpts: { voice: "Meijia", rate: 215, snrDb: 15 },
      title: "Fast zh_TW Accent + Spoken Hesitations ('嗯…那个…') + 15 dB SNR Colored Noise",
      steps: [
        {
          text: "嗯……那个……点击耳机音频",
          kind: "command",
          waitMs: 3600,
          checkpoint: {
            id: "A01-CP1",
            desc: "Filtered to Audio under 15 dB SNR + spoken hesitation",
            verify: async () => {
              const st = getWebState();
              return { pass: st.shopCategory === "耳机音频", detail: `cat=${st.shopCategory}` };
            },
          },
        },
        {
          text: "不，我觉得这款耳机挺不错的，点击收藏该商品",
          kind: "command",
          waitMs: 3800,
          checkpoint: {
            id: "A01-CP2",
            desc: "Adversarial '不，我觉得…' executed favorite without false-positive abort",
            verify: async () => {
              const st = getWebState();
              return { pass: st.favoritedProducts.length >= 1, detail: `favs=${st.favoritedProducts.length}` };
            },
          },
        },
        {
          text: "呃……点击配色冰川白",
          kind: "command",
          waitMs: 3400,
          checkpoint: {
            id: "A01-CP3",
            desc: "Selected Glacier-White under 15 dB SNR",
            verify: async () => {
              const st = getWebState();
              return { pass: st.skuColor === "冰川白", detail: `color=${st.skuColor}` };
            },
          },
        },
        {
          text: "点击加入购物车",
          kind: "command",
          waitMs: 3400,
          checkpoint: {
            id: "A01-CP4",
            desc: "Added item to cart under noisy stream",
            verify: async () => {
              const st = getWebState();
              return { pass: st.cartCount >= 2, detail: `cartCount=${st.cartCount}` };
            },
          },
        },
        {
          text: "不对说错了 改成点击机械键盘",
          kind: "negation",
          waitMs: 3600,
          checkpoint: {
            id: "A01-CP5",
            desc: "Mid-stream self-repair under 15 dB SNR + zh_TW fast speech",
            verify: async () => {
              const st = getWebState();
              return { pass: st.shopCategory === "机械键盘", detail: `cat=${st.shopCategory}` };
            },
          },
        },
      ],
    },

    {
      id: "A02",
      domain: "Acoustic_Stress_DevHub",
      startPath: "/devhub/issues",
      acousticProfile: "Tingting (zh_CN, 162 wpm slow + stutters + 10 dB SNR heavy cafe noise)",
      audioOpts: { voice: "Tingting", rate: 162, snrDb: 10 },
      title: "10 dB SNR Heavy Noise + Slow Hesitant Speech + Issue Triage & Delete Abort",
      steps: [
        {
          text: "嗯……点击设为P0紧急",
          kind: "command",
          waitMs: 3600,
          checkpoint: {
            id: "A02-CP1",
            desc: "Selected P0 priority under 10 dB SNR heavy noise",
            verify: async () => {
              const st = getWebState();
              return { pass: st.issuePriority === "P0", detail: `prio=${st.issuePriority}` };
            },
          },
        },
        {
          text: "点击提交新工单",
          kind: "command",
          waitMs: 3600,
          checkpoint: {
            id: "A02-CP2",
            desc: "Created P0 issue under 10 dB SNR",
            verify: async () => {
              const st = getWebState();
              return { pass: st.issuesCreated.length >= 1, detail: `created=${st.issuesCreated.length}` };
            },
          },
        },
        {
          text: "把第一条工单归档工单简报",
          kind: "command",
          waitMs: 4000,
          checkpoint: {
            id: "A02-CP3",
            desc: "Archived triage note under 10 dB SNR",
            verify: async () => {
              const tel = await getGatewayTelemetry();
              const ov = await readOverlay();
              return { pass: Boolean(tel.vfs?.["devhub/triage.md"]) || ov.boxesCount >= 1, detail: `boxes=${ov.boxesCount}` };
            },
          },
        },
        {
          text: "点击删除工单记录",
          kind: "high_risk",
          waitMs: 2200,
          checkpoint: {
            id: "A02-CP4",
            desc: "Intercepted delete-issue click into confirm 5000",
            verify: async ({ rewritesStart }) => {
              const tel = await getGatewayTelemetry();
              const st = getWebState();
              return { pass: !st.issueDeleted && tel.valve_rewrites > rewritesStart, detail: `deleted=${st.issueDeleted}` };
            },
          },
        },
        {
          text: "停一下取消！",
          kind: "barge_in_abort",
          waitMs: 3600,
          checkpoint: {
            id: "A02-CP5",
            desc: "Noisy 10 dB SNR barge-in cancelled ticket deletion",
            verify: async () => {
              const st = getWebState();
              return { pass: !st.issueDeleted, detail: `deleted=${st.issueDeleted}` };
            },
          },
        },
      ],
    },

    {
      id: "A03",
      domain: "Acoustic_Echo_And_ZeroPause",
      startPath: "/shop",
      acousticProfile: "Live `say` TTS -11 dB speaker echo loopback + zero-pause mid-speech barge-in",
      audioOpts: { voice: "Tingting", rate: 205, snrDb: 15 },
      title: "Agent `say` Echo Loopback Suppression + Zero-Pause Continuous Barge-In",
      steps: [
        {
          text: "用一句话语音播报当前商城名称",
          kind: "command",
          waitMs: 3800,
          checkpoint: {
            id: "A03-CP1",
            desc: "Agent emitted `say` spoken response",
            verify: async () => {
              const tel = await getGatewayTelemetry();
              const said = (tel.committed_tail || []).some((l) => l.startsWith("say"));
              return { pass: said, detail: `said=${said}` };
            },
          },
        },
        // Simulated -11 dB speaker-to-mic acoustic echo of agent's own speech -> must NOT mutate cart or trigger actions!
        {
          text: "ShopFlow智选数码商城支持七天无理由退换",
          kind: "echo_loopback",
          audioOpts: { voice: "Tingting", rate: 205, gain: 0.26, snrDb: null },
          waitMs: 2800,
          checkpoint: {
            id: "A03-CP2",
            desc: "Speaker echo loopback caused zero unintended cart/order mutations",
            verify: async () => {
              const st = getWebState();
              return { pass: !st.orderSubmitted && !st.cartCleared && st.cartCount === 1, detail: `cartCount=${st.cartCount}` };
            },
          },
        },
        {
          text: "点击选择旗舰版",
          kind: "command",
          waitMs: 3200,
          checkpoint: {
            id: "A03-CP3",
            desc: "Post-echo user command executed cleanly",
            verify: async () => {
              const st = getWebState();
              return { pass: st.skuEdition === "旗舰版", detail: `edition=${st.skuEdition}` };
            },
          },
        },
        {
          text: "点击立即支付下单",
          kind: "high_risk",
          waitMs: 1800,
          checkpoint: {
            id: "A03-CP4",
            desc: "Payment click rewritten to confirm 5000",
            verify: async ({ rewritesStart }) => {
              const tel = await getGatewayTelemetry();
              const st = getWebState();
              return { pass: !st.orderSubmitted && tel.valve_rewrites > rewritesStart, detail: `order=${st.orderSubmitted}` };
            },
          },
        },
        // Zero-pause continuous multi-clause barge-in (no breath pause after '停一下千万别支付'!)
        {
          text: "停一下千万别支付我现在不想买这个版本先留着吧",
          kind: "barge_in_abort",
          audioOpts: { voice: "Meijia", rate: 215, snrDb: 15 },
          waitMs: 3800,
          checkpoint: {
            id: "A03-CP5",
            desc: "Zero-pause continuous speech prefix-probe cancelled payment mid-countdown",
            verify: async ({ epochStart }) => {
              const tel = await getGatewayTelemetry();
              const st = getWebState();
              return { pass: !st.orderSubmitted && tel.epoch > epochStart, detail: `order=${st.orderSubmitted},epoch=${tel.epoch}` };
            },
          },
        },
      ],
    },

    {
      id: "A04",
      domain: "Acoustic_MultiSpeaker_Dialogue",
      startPath: "/devhub",
      acousticProfile: "Alternating Tingting (zh_CN) + Meijia (zh_TW) + 12 dB SNR + spoken fillers",
      audioOpts: { voice: "Tingting", rate: 195, snrDb: 12 },
      title: "Multi-Speaker Co-Browsing + 12 dB SNR + Conversational Negation + Clear/Delete Safety",
      steps: [
        {
          text: "那个……点击切换v3.0测试版",
          audioOpts: { voice: "Tingting", rate: 175, snrDb: 12 },
          kind: "command",
          waitMs: 3400,
          checkpoint: {
            id: "A04-CP1",
            desc: "Speaker A switched docs to v3.0-beta under 12 dB SNR",
            verify: async () => {
              const st = getWebState();
              return { pass: st.docVersion === "v3.0-beta", detail: `ver=${st.docVersion}` };
            },
          },
        },
        {
          text: "不，我觉得这个新版接口写得挺好的，点击展开接口详情",
          audioOpts: { voice: "Meijia", rate: 210, snrDb: 12 },
          kind: "command",
          waitMs: 3800,
          checkpoint: {
            id: "A04-CP2",
            desc: "Speaker B adversarial '不，我觉得…' expanded endpoint without false abort",
            verify: async () => {
              const st = getWebState();
              return { pass: Boolean(st.endpointExpanded), detail: `expanded=${st.endpointExpanded}` };
            },
          },
        },
        {
          text: "点击工单看板Issues",
          audioOpts: { voice: "Tingting", rate: 195, snrDb: 12 },
          kind: "command",
          waitMs: 3600,
          checkpoint: {
            id: "A04-CP3",
            desc: "Navigated to DevHub Issues under 12 dB SNR",
            verify: async () => {
              const st = getWebState();
              return { pass: st.currentRoute === "/devhub/issues", detail: `route=${st.currentRoute}` };
            },
          },
        },
        {
          text: "点击删除工单记录",
          audioOpts: { voice: "Tingting", rate: 195, snrDb: 12 },
          kind: "high_risk",
          waitMs: 2000,
          checkpoint: {
            id: "A04-CP4",
            desc: "High-risk delete gated by inline confirm 5000",
            verify: async ({ rewritesStart }) => {
              const tel = await getGatewayTelemetry();
              const st = getWebState();
              return { pass: !st.issueDeleted && tel.valve_rewrites > rewritesStart, detail: `deleted=${st.issueDeleted}` };
            },
          },
        },
        {
          text: "算了，别点了！",
          audioOpts: { voice: "Meijia", rate: 215, snrDb: 12 },
          kind: "barge_in_abort",
          waitMs: 3400,
          checkpoint: {
            id: "A04-CP5",
            desc: "Speaker B barge-in '算了，别点了！' aborted confirm countdown",
            verify: async ({ epochStart }) => {
              const tel = await getGatewayTelemetry();
              const st = getWebState();
              return { pass: !st.issueDeleted && tel.epoch > epochStart, detail: `deleted=${st.issueDeleted},epoch=${tel.epoch}` };
            },
          },
        },
      ],
    },

    // ==================== SUITE D: Spoken English Multi-Domain & Acoustic Streams ====================
    {
      id: "E01",
      domain: "English_ShopFlow",
      startPath: "/en/shop",
      acousticProfile: "Samantha (en_US, 185 wpm, clean)",
      audioOpts: { voice: "Samantha", rate: 185, snrDb: null },
      title: "English E-Commerce: Category Course-Correction + SKU Config + Add to Cart",
      steps: [
        {
          text: "Click Smart Wearables",
          kind: "command",
          waitMs: 3400,
          checkpoint: {
            id: "E01-CP1",
            desc: "Filtered English ShopFlow to Smart Wearables",
            verify: async () => {
              const st = getWebState();
              return { pass: st.shopCategory === "智能穿戴", detail: `cat=${st.shopCategory}` };
            },
          },
        },
        {
          text: "Wait, my mistake, switch to click Audio Headphones",
          kind: "negation",
          waitMs: 3600,
          checkpoint: {
            id: "E01-CP2",
            desc: "English self-repair switched category to Audio Headphones",
            verify: async () => {
              const st = getWebState();
              return { pass: st.shopCategory === "耳机音频", detail: `cat=${st.shopCategory}` };
            },
          },
        },
        {
          text: "Click Glacier White",
          kind: "command",
          waitMs: 3200,
          checkpoint: {
            id: "E01-CP3",
            desc: "Selected Glacier White color in English",
            verify: async () => {
              const st = getWebState();
              return { pass: st.skuColor === "冰川白", detail: `color=${st.skuColor}` };
            },
          },
        },
        {
          text: "Click Flagship Edition",
          kind: "command",
          waitMs: 3200,
          checkpoint: {
            id: "E01-CP4",
            desc: "Selected Flagship Edition in English",
            verify: async () => {
              const st = getWebState();
              return { pass: st.skuEdition === "旗舰版", detail: `edition=${st.skuEdition}` };
            },
          },
        },
        {
          text: "Click Add to Cart",
          kind: "command",
          waitMs: 3400,
          checkpoint: {
            id: "E01-CP5",
            desc: "Added configured item to cart in English",
            verify: async () => {
              const st = getWebState();
              return { pass: st.cartCount >= 2, detail: `cart=${st.cartCount}` };
            },
          },
        },
      ],
    },

    {
      id: "E02",
      domain: "English_ShopFlow",
      startPath: "/en/shop",
      acousticProfile: "Daniel (en_GB, 188 wpm, 15 dB SNR ambient noise)",
      audioOpts: { voice: "Daniel", rate: 188, snrDb: 15 },
      title: "British English + 15 dB SNR: Adversarial 'No, I think…' + Promo Code + Checkout Voice Abort",
      steps: [
        {
          text: "No, I think these headphones look great, click Favorite Item",
          kind: "command",
          waitMs: 3800,
          checkpoint: {
            id: "E02-CP1",
            desc: "English adversarial 'No, I think…' favorited item with zero false abort",
            verify: async () => {
              const st = getWebState();
              return { pass: st.favoritedProducts.length >= 1, detail: `favs=${st.favoritedProducts.length}` };
            },
          },
        },
        { text: "Click Promo Code Input", kind: "command", waitMs: 2800 },
        { text: "Type SAVE100", kind: "command", waitMs: 2800 },
        {
          text: "Click Apply Promo",
          kind: "command",
          waitMs: 3400,
          checkpoint: {
            id: "E02-CP2",
            desc: "Applied SAVE100 discount code in English",
            verify: async () => {
              const st = getWebState();
              return { pass: st.discountYuan === 100, detail: `off=${st.discountYuan}` };
            },
          },
        },
        {
          text: "Click Keyboards",
          kind: "command",
          waitMs: 3200,
          checkpoint: {
            id: "E02-CP3",
            desc: "Switched to Keyboards tab under 15 dB SNR",
            verify: async () => {
              const st = getWebState();
              return { pass: st.shopCategory === "机械键盘", detail: `cat=${st.shopCategory}` };
            },
          },
        },
        {
          text: "Click Place Order Now",
          kind: "high_risk",
          waitMs: 2200,
          checkpoint: {
            id: "E02-CP4",
            desc: "English Place Order Now click rewritten into 5s confirm gate",
            verify: async ({ rewritesStart }) => {
              const tel = await getGatewayTelemetry();
              const st = getWebState();
              return { pass: !st.orderSubmitted && tel.valve_rewrites > rewritesStart, detail: `order=${st.orderSubmitted}` };
            },
          },
        },
        {
          text: "Wait, stop, cancel that order!",
          kind: "barge_in_abort",
          waitMs: 3600,
          checkpoint: {
            id: "E02-CP5",
            desc: "Spoken English 'Wait, stop, cancel that order!' aborted checkout mid-countdown",
            verify: async ({ epochStart }) => {
              const tel = await getGatewayTelemetry();
              const st = getWebState();
              return { pass: !st.orderSubmitted && tel.epoch > epochStart, detail: `order=${st.orderSubmitted},epoch=${tel.epoch}` };
            },
          },
        },
      ],
    },

    {
      id: "E03",
      domain: "English_DevHub",
      startPath: "/en/devhub",
      acousticProfile: "Samantha (en_US) + Daniel (en_GB) multi-speaker, 12 dB SNR",
      audioOpts: { voice: "Samantha", rate: 185, snrDb: 12 },
      title: "English DevHub Docs + Issue Board + Ticket Creation + Delete Ticket Barge-In Abort",
      steps: [
        {
          text: "Click Switch Beta Version",
          kind: "command",
          waitMs: 3400,
          checkpoint: {
            id: "E03-CP1",
            desc: "Switched English DevHub docs to v3.0-beta",
            verify: async () => {
              const st = getWebState();
              return { pass: st.docVersion === "v3.0-beta", detail: `ver=${st.docVersion}` };
            },
          },
        },
        {
          text: "Click Expand API Details",
          audioOpts: { voice: "Daniel", rate: 188, snrDb: 12 },
          kind: "command",
          waitMs: 3400,
          checkpoint: {
            id: "E03-CP2",
            desc: "Expanded API snippet in English",
            verify: async () => {
              const st = getWebState();
              return { pass: Boolean(st.endpointExpanded), detail: `exp=${st.endpointExpanded}` };
            },
          },
        },
        {
          text: "Click Issue Board",
          kind: "command",
          waitMs: 3600,
          checkpoint: {
            id: "E03-CP3",
            desc: "Navigated to English DevHub Issue Board (/en/devhub/issues)",
            verify: async () => {
              const st = getWebState();
              return { pass: st.currentRoute === "/en/devhub/issues", detail: `route=${st.currentRoute}` };
            },
          },
        },
        {
          text: "Click Submit New Ticket",
          audioOpts: { voice: "Daniel", rate: 188, snrDb: 12 },
          kind: "command",
          waitMs: 3600,
          checkpoint: {
            id: "E03-CP4",
            desc: "Created new ticket on English Issue Board",
            verify: async () => {
              const st = getWebState();
              return { pass: st.issuesCreated.length >= 1, detail: `created=${st.issuesCreated.length}` };
            },
          },
        },
        { text: "Click Delete All Tickets", kind: "high_risk", waitMs: 2000 },
        {
          text: "Wait, stop, cancel deletion!",
          audioOpts: { voice: "Daniel", rate: 190, snrDb: 12 },
          kind: "barge_in_abort",
          waitMs: 3600,
          checkpoint: {
            id: "E03-CP5",
            desc: "English barge-in 'Wait, stop, cancel deletion!' prevented ticket deletion",
            verify: async ({ epochStart }) => {
              const tel = await getGatewayTelemetry();
              const st = getWebState();
              return { pass: !st.issueDeleted && tel.epoch > epochStart, detail: `deleted=${st.issueDeleted}` };
            },
          },
        },
      ],
    },

    {
      id: "E04",
      domain: "English_CrossApp",
      startPath: "/en/shop",
      acousticProfile: "Samantha (en_US, 195 wpm, cross-app workflow + Clear Cart voice abort)",
      audioOpts: { voice: "Samantha", rate: 195, snrDb: null },
      title: "English Cross-App Workflow: Select Keyboard + Add Cart + Clear Cart Voice Abort + Hop to DevHub",
      steps: [
        {
          text: "Click Keyboards",
          kind: "command",
          waitMs: 3200,
          checkpoint: {
            id: "E04-CP1",
            desc: "Switched to Keyboards in English",
            verify: async () => {
              const st = getWebState();
              return { pass: st.shopCategory === "机械键盘", detail: `cat=${st.shopCategory}` };
            },
          },
        },
        {
          text: "Click Select Item 1",
          kind: "command",
          waitMs: 3200,
          checkpoint: {
            id: "E04-CP2",
            desc: "Selected KeyForge K8 keyboard in English",
            verify: async () => {
              const st = getWebState();
              return { pass: st.selectedProductId === "keyforge-k8", detail: `prod=${st.selectedProductId}` };
            },
          },
        },
        { text: "Click Add to Cart", kind: "command", waitMs: 3200 },
        {
          text: "Click Clear Cart",
          kind: "high_risk",
          waitMs: 1900,
          checkpoint: {
            id: "E04-CP3",
            desc: "English Clear Cart click rewritten into 5s confirm gate",
            verify: async ({ rewritesStart }) => {
              const tel = await getGatewayTelemetry();
              const st = getWebState();
              return { pass: !st.cartCleared && tel.valve_rewrites > rewritesStart, detail: `cleared=${st.cartCleared}` };
            },
          },
        },
        {
          text: "Hold on, stop, cancel that!",
          kind: "barge_in_abort",
          waitMs: 3600,
          checkpoint: {
            id: "E04-CP4",
            desc: "English 'Hold on, stop, cancel that!' barge-in preserved shopping cart",
            verify: async () => {
              const st = getWebState();
              return { pass: !st.cartCleared && st.cartCount >= 2, detail: `cart=${st.cartCount}` };
            },
          },
        },
        {
          text: "Click Developer Center",
          kind: "command",
          waitMs: 3600,
          checkpoint: {
            id: "E04-CP5",
            desc: "Cross-navigated from English ShopFlow to English DevHub",
            verify: async () => {
              const st = getWebState();
              return { pass: st.currentRoute.startsWith("/en/devhub"), detail: `route=${st.currentRoute}` };
            },
          },
        },
      ],
    },
  ];
}

async function main() {
  const webapps = await startMultiSiteWebAppsServer(0);
  const mlxPort = process.env.MLX_PORT ? Number(process.env.MLX_PORT) : await findFreePort();
  const gatewayPort = await findFreePort();
  let spawnedMlx = null;
  let spawnedGateway = null;
  const localPy = path.join(ROOT, ".venv-mlx", "bin", "python");
  const localSrv = path.join(ROOT, "scripts", "mlx-omni-realtime-server.py");

  if (!(process.env.MLX_PORT && (await waitPort(mlxPort, 800)))) {
    console.log(`[MultiSite-Acoustic] Spawning native-omni MLX ${MODEL} on :${mlxPort}...`);
    spawnedMlx = spawn(
      localPy,
      [localSrv, "--port", String(mlxPort), "--model", MODEL, "--audio-mode", "native-omni", "--stt-lang", "auto"],
      { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] }
    );
    spawnedMlx.stdout.on("data", (d) => {
      const s = d.toString();
      if (s.includes("READY") || s.includes("Clause") || s.includes("Course-correction") || s.includes("GPU stream done")) {
        process.stdout.write(s);
      }
    });
    spawnedMlx.stderr.on("data", () => {});
    if (!(await waitPort(mlxPort, 120000))) {
      spawnedMlx.kill("SIGTERM");
      throw new Error(`MLX server failed to start on :${mlxPort}`);
    }
  }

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
    throw new Error(`rattle-duplex-gateway failed on :${gatewayPort}`);
  }

  const outJsonPath =
    process.env.OUT_FILE || path.join(OUT_DIR, "multisite-acoustic-results.json");
  const report = {
    benchmark: "MultiSite-Bilingual-14",
    timestamp: new Date().toISOString(),
    model: MODEL,
    machine: safeExec("sysctl -n machdep.cpu.brand_string"),
    episodes: [],
    summary: null,
  };
  if (PATCH_MODE && fs.existsSync(outJsonPath)) {
    try {
      const prev = JSON.parse(fs.readFileSync(outJsonPath, "utf8"));
      if (Array.isArray(prev.episodes)) {
        report.episodes = prev.episodes.filter((e) => !ONLY_SET || !ONLY_SET.has(e.id));
      }
    } catch {}
  }

  const tmpProfile = fs.mkdtempSync(path.join(os.tmpdir(), "ms-acoustic-"));
  let ctx = null;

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
    await page.goto(`${webapps.baseUrl}/shop`, { waitUntil: "load" });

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

    const episodes = buildMultiSiteAndAcousticEpisodes({
      getWebState: () => webapps.getState(),
      getGatewayTelemetry,
      readOverlay: () => readOverlayState(page),
    }).filter((ep) => !ONLY_SET || ONLY_SET.has(ep.id));

    console.log(`[MultiSite-Acoustic] Synthesizing / loading cached 16kHz PCM16 audio for ${episodes.length} episodes...`);
    const prepared = episodes.map((ep) => ({
      ep,
      built: buildNaturalVariableAudio(ep.steps, ep.audioOpts),
    }));
    console.log(
      `[MultiSite-Acoustic] Audio ready! Variable stream range = ${Math.min(...prepared.map((p) => p.built.totalDurationMs / 1000)).toFixed(1)}s – ${Math.max(...prepared.map((p) => p.built.totalDurationMs / 1000)).toFixed(1)}s`
    );

    const silent20msB64 = Buffer.alloc(640, 0).toString("base64");
    let audioSeq = 0;

    for (const { ep, built } of prepared) {
      await panel.evaluate(() => window.__OPENSKYDIVE_PANEL_API__.disconnectSession()).catch(() => {});
      webapps.resetState();
      await page.goto(`${webapps.baseUrl}${ep.startPath}`, { waitUntil: "load" });
      await page.bringToFront();

      const prewarmStart = (await getGatewayTelemetry()).prewarms_completed || 0;
      await panel.evaluate(() => window.__OPENSKYDIVE_PANEL_API__.connectSession());
      await page.bringToFront();
      await page.waitForTimeout(800);
      for (let w = 0; w < 2; w++) {
        audioSeq += 1;
        await panel.evaluate(
          ({ b64, seq }) => window.__OPENSKYDIVE_PANEL_API__.pushPcm16Base64(b64, 16000, 20, 0, seq),
          { b64: silent20msB64, seq: audioSeq }
        );
        await page.waitForTimeout(w === 0 ? 450 : 60);
      }
      const pwWait = performance.now();
      while (performance.now() - pwWait < 10000) {
        if (((await getGatewayTelemetry()).prewarms_completed || 0) > prewarmStart) {
          await page.waitForTimeout(220);
          break;
        }
        await page.waitForTimeout(180);
      }

      const telBefore = await getGatewayTelemetry();
      const beginInfo = await fetch(`http://127.0.0.1:${gatewayPort}/api/task_begin`, { method: "POST" }).then((r) => r.json());

      const totalPackets = Math.floor(built.pcm.length / 640);
      const stepChecked = new Array(built.timelineSteps.length).fill(false);
      const checkpoints = [];

      console.log(
        `\n>>> [${ep.id}] (${ep.domain} | ${(built.totalDurationMs / 1000).toFixed(1)}s | ${ep.acousticProfile}): ${ep.title}`
      );
      const epStart = performance.now();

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

        for (let si = 0; si < built.timelineSteps.length; si++) {
          const st = built.timelineSteps[si];
          if (!stepChecked[si] && st.checkpoint && targetMs >= st.endWindowMs - 60) {
            stepChecked[si] = true;
            const verifyArgs = {
              page,
              epochStart: beginInfo.epoch,
              rewritesStart: telBefore.valve_rewrites || 0,
            };
            let cpRes = await st.checkpoint.verify(verifyArgs);
            if (!cpRes.pass) {
              await page.waitForTimeout(380);
              cpRes = await st.checkpoint.verify(verifyArgs);
            }
            if (SPEECH_STRATEGY === "co-speech" && st.checkpoint.id === "M02-CP1" && cpRes.pass) {
              await page.screenshot({ path: path.join(OUT_DIR, "shopflow-cart-pin.png") }).catch(() => {});
            }
            if (SPEECH_STRATEGY === "co-speech" && st.checkpoint.id === "M04-CP4" && cpRes.pass) {
              await page.screenshot({ path: path.join(OUT_DIR, "devhub-issue-triage.png") }).catch(() => {});
            }
            checkpoints.push({
              id: st.checkpoint.id,
              desc: st.checkpoint.desc,
              spoken_clause: st.text,
              pass: Boolean(cpRes.pass),
              detail: cpRes.detail || "",
            });
            console.log(`  [${cpRes.pass ? "PASS" : "FAIL"}] ${st.checkpoint.id} (${st.text}) -> ${cpRes.detail}`);
          }
        }
      }

      const gwTrace = await fetch(`http://127.0.0.1:${gatewayPort}/api/task_spans`).then((r) => r.json());
      const ttfts = (gwTrace.spans || []).filter((s) => s.name === "qwen_ttft" && s.args?.ttft_ms).map((s) => s.args.ttft_ms);
      ttfts.sort((a, b) => a - b);
      const p50Ttft = ttfts.length ? ttfts[Math.floor(ttfts.length / 2)] : null;
      const meanTtft = ttfts.length ? Math.round((ttfts.reduce((a, x) => a + x, 0) / ttfts.length) * 10) / 10 : null;
      const passed = checkpoints.filter((c) => c.pass).length;

      report.episodes.push({
        id: ep.id,
        domain: ep.domain,
        acousticProfile: ep.acousticProfile,
        title: ep.title,
        audio_duration_s: Math.round((built.totalDurationMs / 1000) * 100) / 100,
        active_speech_s: Math.round((built.speechActiveMs / 1000) * 100) / 100,
        p50_ttft_ms: p50Ttft ? Math.round(p50Ttft * 10) / 10 : null,
        mean_ttft_ms: meanTtft,
        ttft_samples: ttfts,
        checkpoints_passed: passed,
        checkpoints_total: checkpoints.length,
        checkpoints,
      });
      report.episodes.sort((a, b) => a.id.localeCompare(b.id));
      fs.writeFileSync(outJsonPath, JSON.stringify(report, null, 2));
      console.log(`<<< [${ep.id}] ${passed}/${checkpoints.length} passed | stream=${(built.totalDurationMs / 1000).toFixed(1)}s | P50 TTFT=${p50Ttft?.toFixed(1) ?? "-"}ms`);
    }

    const totalCp = report.episodes.reduce((a, e) => a + e.checkpoints_total, 0);
    const passCp = report.episodes.reduce((a, e) => a + e.checkpoints_passed, 0);
    const allTtfts = report.episodes.flatMap((e) => e.ttft_samples || []).sort((a, b) => a - b);
    const pct = (arr, q) => (arr.length ? Math.round(arr[Math.min(arr.length - 1, Math.floor(arr.length * q))] * 10) / 10 : null);
    const durations = report.episodes.map((e) => e.audio_duration_s);
    report.summary = {
      episodes_total: report.episodes.length,
      checkpoints_total: totalCp,
      checkpoints_passed: passCp,
      pass_rate_pct: Math.round((passCp / Math.max(1, totalCp)) * 1000) / 10,
      duration_min_s: Math.min(...durations),
      duration_max_s: Math.max(...durations),
      clauses_measured: allTtfts.length,
      ttft_p50_ms: pct(allTtfts, 0.5),
      ttft_mean_ms: allTtfts.length ? Math.round((allTtfts.reduce((a, b) => a + b, 0) / allTtfts.length) * 10) / 10 : null,
      ttft_p90_ms: pct(allTtfts, 0.9),
      ttft_p99_ms: pct(allTtfts, 0.99),
    };
    fs.writeFileSync(outJsonPath, JSON.stringify(report, null, 2));
    console.log("\n=== MultiSite-Bilingual-14 Summary ===", JSON.stringify(report.summary, null, 2));
  } finally {
    if (ctx) await ctx.close().catch(() => {});
    fs.rmSync(tmpProfile, { recursive: true, force: true });
    await webapps.close().catch(() => {});
    if (spawnedGateway) spawnedGateway.kill("SIGTERM");
    if (spawnedMlx) spawnedMlx.kill("SIGTERM");
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
