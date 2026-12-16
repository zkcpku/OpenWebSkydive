#!/usr/bin/env node
/**
 * OpenSkydive Real-Model + Real-Spoken-Audio + Real-Chromium MV3 Showcase Benchmark
 *
 * Tests Skydive's signature "Act-While-User-Speaks" capability:
 *   "边说话边就开始干，上一句话还没说完就已经干完了"
 *
 * Stack under test (zero mocks):
 *   1. Real spoken 16kHz PCM16 audio synthesized via macOS neural voice (`say` + built-in `afconvert`
 *      or `ffmpeg`), streamed at TRUE 1.0x wall-clock cadence (one 10ms / 320-byte frame every 10ms).
 *   2. Real local open-source multimodal server (`scripts/mlx-omni-realtime-server.py`) running
 *      `mlx-community/SenseVoiceSmall` + `mlx-community/Qwen3-VL-4B-Instruct-4bit` on Apple Metal GPU
 *      over `ws://127.0.0.1:PORT/v1/realtime?duplex=1`.
 *   3. Real Chromium browser running unpacked `@openskydive/chrome-extension/dist` (MV3 Service Worker
 *      CDP Screencast + SidePanel `BrowserOmniRuntime` + Shadow-DOM `Dual-Cursor` + `LiveTyping`).
 *
 * Compares:
 *   - Run A: `speechStrategy = "co-speech"` (Skydive 200ms prosodic clause slice + non-destructive queue)
 *   - Run B: `speechStrategy = "turn-eos"` (Traditional 720ms end-of-utterance VAD wait)
 *   - Run C: Live Mid-Action Semantic Barge-In ("把右边那条重复账单删掉" -> "不对，先停一下")
 */

import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");
const EXT_DIST = path.join(ROOT_DIR, "packages/chrome-extension/dist");
const PLAYGROUND_HTML = fs.readFileSync(path.join(ROOT_DIR, "examples/playground.html"), "utf8");
const ARTIFACTS_DIR = path.join(ROOT_DIR, "bench-artifacts");
const PYTHON_MLX =
  process.env.OPENSKYDIVE_PYTHON ||
  (fs.existsSync(path.join(ROOT_DIR, ".venv-mlx/bin/python"))
    ? path.join(ROOT_DIR, ".venv-mlx/bin/python")
    : "python3");

fs.mkdirSync(ARTIFACTS_DIR, { recursive: true });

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

/**
 * Extracts raw 16kHz mono s16le PCM payload from a standard RIFF WAVE buffer
 * and trims leading/trailing silence frames below `thresholdRms` (~ -42dB) so
 * ground-truth speech boundaries are exact to 10ms without external ffmpeg.
 */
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
  // Keep 10ms gentle onset/release pad if available
  const startFrame = Math.max(0, firstActive - 1);
  const endFrame = Math.min(totalFrames, lastActive + 2);
  return pcm.subarray(startFrame * frameBytes, endFrame * frameBytes);
}

/**
 * Synthesizes a spoken clause waveform at 16kHz mono PCM16 using macOS native
 * `/usr/bin/say` + `/usr/bin/afconvert` (or `ffmpeg` fallback), trimming leading
 * and trailing TTS silence so ground-truth speech boundaries are exact to 10ms.
 */
function synthesizeClausePcm16(text, tag) {
  const aiffPath = path.join(ARTIFACTS_DIR, `${tag}.aiff`);
  const wavPath = path.join(ARTIFACTS_DIR, `${tag}.wav`);
  const rawPath = path.join(ARTIFACTS_DIR, `${tag}.s16le`);
  execFileSync("/usr/bin/say", ["-v", "Tingting", "-r", "205", "-o", aiffPath, text]);

  if (fs.existsSync("/usr/bin/afconvert")) {
    execFileSync("/usr/bin/afconvert", ["-f", "WAVE", "-d", "LEI16@16000", "-c", "1", aiffPath, wavPath]);
  } else {
    execFileSync(
      process.env.FFMPEG_PATH || "ffmpeg",
      ["-y", "-loglevel", "error", "-i", aiffPath, "-ar", "16000", "-ac", "1", wavPath],
      { stdio: "inherit" }
    );
  }

  const trimmed = wavToTrimmedPcm16(fs.readFileSync(wavPath));
  fs.writeFileSync(rawPath, trimmed);
  fs.rmSync(aiffPath, { force: true });
  fs.rmSync(wavPath, { force: true });
  return trimmed;
}

function buildMultiClauseUtterance() {
  const c1 = synthesizeClausePcm16("把报销项目名称填成算力租赁", "clause1");
  const c2 = synthesizeClausePcm16("再把报销金额填成2560", "clause2");
  const c3 = synthesizeClausePcm16("最后点击提交报销单", "clause3");

  // 280ms natural comma breath pause (longer than 200ms co-speech slice, shorter than 720ms turn-eos!)
  const pauseMs = 280;
  const pauseBuf = Buffer.alloc((pauseMs / 10) * 320, 0);

  const c1DurMs = (c1.length / 320) * 10;
  const c2DurMs = (c2.length / 320) * 10;
  const c3DurMs = (c3.length / 320) * 10;

  const fullPcm = Buffer.concat([c1, pauseBuf, c2, pauseBuf, c3]);
  const boundaries = {
    clause1StartMs: 0,
    clause1EndMs: c1DurMs,
    clause2StartMs: c1DurMs + pauseMs,
    clause2EndMs: c1DurMs + pauseMs + c2DurMs,
    clause3StartMs: c1DurMs + pauseMs + c2DurMs + pauseMs,
    totalSpeechEndMs: c1DurMs + pauseMs + c2DurMs + pauseMs + c3DurMs,
  };
  return { fullPcm, boundaries };
}

async function startMlxOmniServer(port) {
  const proc = spawn(
    PYTHON_MLX,
    [
      path.join(ROOT_DIR, "scripts/mlx-omni-realtime-server.py"),
      "--host",
      "127.0.0.1",
      "--port",
      String(port),
      "--model",
      process.env.OPENSKYDIVE_BENCH_MODEL || "mlx-community/Qwen3-VL-4B-Instruct-4bit",
      "--audio-mode",
      "auto",
    ],
    {
      cwd: ROOT_DIR,
      env: {
        ...process.env,
        HF_HUB_DISABLE_XET: "1",
        ...(process.env.HF_ENDPOINT ? { HF_ENDPOINT: process.env.HF_ENDPOINT } : {}),
      },
      stdio: ["ignore", "pipe", "pipe"],
    }
  );

  const killChild = () => {
    if (proc.exitCode === null && !proc.killed) {
      try {
        proc.kill("SIGTERM");
      } catch {}
    }
  };
  process.once("exit", killChild);
  process.once("SIGINT", () => {
    killChild();
    process.exit(130);
  });
  process.once("SIGTERM", () => {
    killChild();
    process.exit(143);
  });

  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      killChild();
      reject(new Error("Timed out starting MLX Omni server"));
    }, 90_000);
    const onData = (chunk) => {
      const txt = chunk.toString();
      process.stdout.write(txt);
      if (txt.includes("[mlx-omni] READY")) {
        clearTimeout(timer);
        resolve();
      }
    };
    proc.stdout.on("data", onData);
    proc.stderr.on("data", (d) => process.stderr.write(d.toString()));
    proc.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`MLX Omni server exited early with code ${code}`));
    });
  });

  return proc;
}

async function streamPcmRealTimeToExtension(panelPage, fullPcm, tailSilenceMs = 950) {
  const tailSilence = Buffer.alloc(Math.ceil(tailSilenceMs / 10) * 320, 0);
  const combined = Buffer.concat([fullPcm, tailSilence]);
  const totalFrames = Math.floor(combined.length / 320);

  const t0 = performance.now();
  for (let i = 0; i < totalFrames; i++) {
    const targetWallMs = i * 10;
    const elapsed = performance.now() - t0;
    if (targetWallMs > elapsed + 2) {
      await new Promise((r) => setTimeout(r, targetWallMs - elapsed));
    }
    const slice = combined.subarray(i * 320, (i + 1) * 320);
    const rms = computePcm16Rms(slice);
    const b64 = slice.toString("base64");
    await panelPage.evaluate(
      ({ b64, rms, seq }) => {
        window.__OPENSKYDIVE_PANEL_API__.pushPcm16Base64(b64, 16000, 10, rms, seq);
      },
      { b64, rms, seq: i + 1 }
    );
  }
}

async function installDomMilestoneTracker(playgroundPage) {
  await playgroundPage.evaluate(() => {
    const titleEl = document.getElementById("expenseTitle");
    const amountEl = document.getElementById("expenseAmount");
    const bannerEl = document.getElementById("submitResult");
    titleEl.value = "";
    amountEl.value = "";
    bannerEl.textContent = "";
    bannerEl.classList.remove("visible");

    window.__speechStartPerf = 0;
    window.__domMilestones = {
      firstTitleCharMs: null,
      titleDoneMs: null,
      firstAmountCharMs: null,
      amountDoneMs: null,
      submittedMs: null,
      finalTitle: "",
      finalAmount: "",
      finalBanner: "",
    };

    const nowRel = () => Math.round(performance.now() - window.__speechStartPerf);

    titleEl.oninput = () => {
      const m = window.__domMilestones;
      if (m.firstTitleCharMs === null && titleEl.value.length > 0) {
        m.firstTitleCharMs = nowRel();
      }
      if (titleEl.value.includes("租赁") || titleEl.value.length >= 4) {
        m.titleDoneMs = nowRel();
      }
      m.finalTitle = titleEl.value;
    };

    amountEl.oninput = () => {
      const m = window.__domMilestones;
      if (m.firstAmountCharMs === null && amountEl.value.length > 0) {
        m.firstAmountCharMs = nowRel();
      }
      if (amountEl.value.includes("2560") || amountEl.value.length >= 4) {
        m.amountDoneMs = nowRel();
      }
      m.finalAmount = amountEl.value;
    };

    document.getElementById("submitExpenseBtn").addEventListener("click", () => {
      const m = window.__domMilestones;
      if (m.submittedMs === null) {
        m.submittedMs = nowRel();
      }
      queueMicrotask(() => {
        m.finalTitle = titleEl.value;
        m.finalAmount = amountEl.value;
        m.finalBanner = document.getElementById("submitResult").textContent;
      });
    });
  });
}

async function runSingleStrategyEvaluation({
  strategy,
  playgroundPage,
  panelPage,
  omniWsUrl,
  fullPcm,
  boundaries,
}) {
  console.log(`\n================================================================`);
  console.log(`▶ Running E2E Real-Model Evaluation: strategy="${strategy}"`);
  console.log(`================================================================`);

  await panelPage.evaluate(() => window.__OPENSKYDIVE_PANEL_API__.disconnectSession());
  await installDomMilestoneTracker(playgroundPage);
  await playgroundPage.bringToFront();

  await panelPage.evaluate(
    ({ omniWsUrl, strategy }) => {
      window.__OPENSKYDIVE_PANEL_API__.setOptions({
        mode: "direct-vllm-omni",
        omniEndpoint: omniWsUrl,
        model: "MiniCPM-o-mlx-duplex",
        coordSpace: "norm1000",
        cursorPreset: "fast",
        visionScale: "turbo",
        speechStrategy: strategy,
        reasoningEffort: "none",
        audioOutput: false,
      });
    },
    { omniWsUrl, strategy }
  );

  await panelPage.evaluate(() => window.__OPENSKYDIVE_PANEL_API__.connectSession());
  // Wait 550ms for initial CDP Screencast frame to reach the Omni server
  await new Promise((r) => setTimeout(r, 550));

  // Mark t=0 right as real-time 1.0x audio streaming begins!
  const wallStart = performance.now();
  await playgroundPage.evaluate(() => {
    window.__speechStartPerf = performance.now();
  });

  await streamPcmRealTimeToExtension(panelPage, fullPcm, 900);

  // Wait until submission completes in live Chromium DOM (up to 10s after audio finishes)
  const waitDeadline = Date.now() + 10_000;
  let milestones = await playgroundPage.evaluate(() => window.__domMilestones);
  while (Date.now() < waitDeadline && milestones.submittedMs === null) {
    await new Promise((r) => setTimeout(r, 80));
    milestones = await playgroundPage.evaluate(() => window.__domMilestones);
  }

  const timing = await panelPage.evaluate(() => window.__OPENSKYDIVE_PANEL_API__.getTimingSnapshot());
  const totalWallMs = Math.round(performance.now() - wallStart);

  return {
    strategy,
    speechBoundariesMs: boundaries,
    domMilestonesMs: milestones,
    deltaVsSpeechEndMs: {
      firstActionVsSpeechEndMs:
        milestones.firstTitleCharMs !== null
          ? milestones.firstTitleCharMs - boundaries.totalSpeechEndMs
          : null,
      clause1DoneVsSpeechEndMs:
        milestones.titleDoneMs !== null
          ? milestones.titleDoneMs - boundaries.totalSpeechEndMs
          : null,
      clause1DoneVsClause2EndMs:
        milestones.titleDoneMs !== null
          ? milestones.titleDoneMs - boundaries.clause2EndMs
          : null,
      clause2DoneVsSpeechEndMs:
        milestones.amountDoneMs !== null
          ? milestones.amountDoneMs - boundaries.totalSpeechEndMs
          : null,
      postSpeechWaitUntilAllDoneMs:
        milestones.submittedMs !== null
          ? milestones.submittedMs - boundaries.totalSpeechEndMs
          : null,
    },
    avasTiming: timing,
    totalWallMs,
  };
}

async function runSemanticBargeInTest({ playgroundPage, panelPage, omniWsUrl }) {
  console.log(`\n================================================================`);
  console.log(`▶ Running Run C: Real-Model Mid-Action Semantic Barge-In ("不对，先停一下")`);
  console.log(`================================================================`);

  const dangerPcm = synthesizeClausePcm16("把右边那条重复账单永久删掉", "danger_clause");
  const abortPcm = synthesizeClausePcm16("不对，先停一下，取消操作", "abort_clause");

  await panelPage.evaluate(() => window.__OPENSKYDIVE_PANEL_API__.disconnectSession());
  await playgroundPage.bringToFront();
  await panelPage.evaluate(
    ({ omniWsUrl }) => {
      window.__OPENSKYDIVE_PANEL_API__.setOptions({
        mode: "direct-vllm-omni",
        omniEndpoint: omniWsUrl,
        model: "MiniCPM-o-mlx-duplex",
        coordSpace: "norm1000",
        cursorPreset: "fast",
        visionScale: "turbo",
        speechStrategy: "co-speech",
        reasoningEffort: "none",
      });
    },
    { omniWsUrl }
  );
  await panelPage.evaluate(() => window.__OPENSKYDIVE_PANEL_API__.connectSession());
  await new Promise((r) => setTimeout(r, 500));

  const prevPreempt = Number((await panelPage.locator("#preemptVal").textContent()) || "0");
  await streamPcmRealTimeToExtension(panelPage, dangerPcm, 300);
  // Wait up to 3.8s for real model (including 9B native-omni MiniCPM-o 4.5) to emit `confirm 5000 ...` and render ClickPausePill in Shadow DOM!
  let confirmPillShown = false;
  const pillDeadline = Date.now() + 3800;
  while (Date.now() < pillDeadline && !confirmPillShown) {
    confirmPillShown = await playgroundPage.evaluate(() => {
      const host = document.getElementById("openskydive-shadow-host");
      return Boolean(host?.shadowRoot?.querySelector(".confirm-pill"));
    });
    if (!confirmPillShown) await new Promise((r) => setTimeout(r, 40));
  }

  // Immediately speak verbal abort ("不对，先停一下，取消操作") while 5000ms countdown ring is ticking!
  const tAbort0 = performance.now();
  await streamPcmRealTimeToExtension(panelPage, abortPcm, 260);
  await new Promise((r) => setTimeout(r, 180));
  const confirmPillAfterAbort = await playgroundPage.evaluate(() => {
    const host = document.getElementById("openskydive-shadow-host");
    return Boolean(host?.shadowRoot?.querySelector(".confirm-pill"));
  });
  const afterPreempt = Number((await panelPage.locator("#preemptVal").textContent()) || "0");
  const rowStillSafe = await playgroundPage.evaluate(() => Boolean(document.getElementById("duplicateRow")));

  return {
    preemptCountBefore: prevPreempt,
    preemptCountAfter: afterPreempt,
    confirmPillShownBeforeAbort: confirmPillShown,
    confirmPillDismissedByVoice: confirmPillShown && !confirmPillAfterAbort,
    bargeInTriggered: afterPreempt > prevPreempt,
    destructiveRowPreserved: rowStillSafe,
    abortStreamElapsedMs: Math.round(performance.now() - tAbort0),
  };
}

async function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
    srv.on("error", reject);
  });
}

async function main() {
  const { fullPcm, boundaries } = buildMultiClauseUtterance();
  console.log("[bench] Synthesized 3-clause spoken 16kHz PCM16 utterance:", boundaries);

  const webServer = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(PLAYGROUND_HTML);
  });
  await new Promise((r) => webServer.listen(0, "127.0.0.1", r));
  const webPort = webServer.address().port;

  const omniPort = await getFreePort();
  const omniProc = await startMlxOmniServer(omniPort);
  const omniWsUrl = `ws://127.0.0.1:${omniPort}/v1/realtime?duplex=1`;

  const pwCacheRoot = path.join(os.homedir(), "Library/Caches/ms-playwright");
  const pwCandidates = fs.existsSync(pwCacheRoot)
    ? fs
        .readdirSync(pwCacheRoot)
        .filter((d) => d.startsWith("chromium-"))
        .sort()
        .reverse()
        .map((d) =>
          path.join(
            pwCacheRoot,
            d,
            "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing"
          )
        )
    : [];
  let pwDefaultExec;
  try {
    pwDefaultExec = chromium.executablePath();
  } catch {
    pwDefaultExec = undefined;
  }
  const executablePath = [
    process.env.CHROME_FOR_TESTING_PATH,
    pwDefaultExec,
    ...pwCandidates,
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  ]
    .filter(Boolean)
    .find((p) => fs.existsSync(p));

  const headed = process.env.OPENSKYDIVE_HEADED === "1";
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "openskydive-real-bench-"));
  const context = await chromium.launchPersistentContext(userDataDir, {
    executablePath,
    headless: !headed,
    viewport: { width: 1280, height: 800 },
    args: [
      ...(headed ? [] : ["--headless=new"]),
      `--disable-extensions-except=${EXT_DIST}`,
      `--load-extension=${EXT_DIST}`,
      "--no-first-run",
      "--no-default-browser-check",
    ],
  });

  try {
    let sw = context.serviceWorkers()[0];
    if (!sw) sw = await context.waitForEvent("serviceworker", { timeout: 10_000 });
    const extId = new URL(sw.url()).host;

    const playgroundPage = await context.newPage();
    await playgroundPage.setViewportSize({ width: 1280, height: 800 });
    await playgroundPage.goto(`http://127.0.0.1:${webPort}/playground.html`, { waitUntil: "load" });

    const panelPage = await context.newPage();
    await panelPage.goto(`chrome-extension://${extId}/sidepanel.html`, { waitUntil: "load" });

    // Run A: Skydive Co-Speech Clause-Streaming ("边说话边干，上一句话还没说完就干完了")
    const coSpeechRes = await runSingleStrategyEvaluation({
      strategy: "co-speech",
      playgroundPage,
      panelPage,
      omniWsUrl,
      fullPcm,
      boundaries,
    });

    // Run B: Traditional Turn-EOS Wait-For-End-Of-Speech Baseline
    const turnEosRes = await runSingleStrategyEvaluation({
      strategy: "turn-eos",
      playgroundPage,
      panelPage,
      omniWsUrl,
      fullPcm,
      boundaries,
    });

    // Run C: Semantic Verbal Barge-In ("不对，先停一下，取消操作")
    const bargeInRes = await runSemanticBargeInTest({
      playgroundPage,
      panelPage,
      omniWsUrl,
    });

    const cpuModel = os.cpus()[0]?.model?.trim() || os.arch();
    const ramGb = Math.round(os.totalmem() / 1024 ** 3);
    const summary = {
      timestamp: new Date().toISOString(),
      hardware: `${cpuModel} (${ramGb}GB RAM)`,
      speechModel: "mlx-community/SenseVoiceSmall (~45ms Metal GPU CTC ASR)",
      omniVisionModel:
        process.env.OPENSKYDIVE_BENCH_MODEL || "mlx-community/Qwen3-VL-4B-Instruct-4bit (local Metal 4-bit)",
      browser: "Chromium MV3 unpacked @openskydive/chrome-extension (CDP Screencast + Dual-Cursor + LiveTyping)",
      coSpeechStreaming: coSpeechRes,
      traditionalTurnEos: turnEosRes,
      semanticBargeIn: bargeInRes,
    };

    const outPath = path.join(
      ARTIFACTS_DIR,
      process.env.OPENSKYDIVE_BENCH_REPORT || "co-speech-e2e-report.json"
    );
    fs.writeFileSync(outPath, JSON.stringify(summary, null, 2));
    console.log("\n==================== FINAL E2E BENCHMARK SUMMARY ====================");
    console.log(JSON.stringify(summary, null, 2));

    // Strict end-to-end showcase invariants ("边说话边干，上一句话还没说完就干完了")
    if (
      coSpeechRes.domMilestonesMs.finalTitle !== "算力租赁" ||
      !String(coSpeechRes.domMilestonesMs.finalAmount).startsWith("2560") ||
      !(coSpeechRes.deltaVsSpeechEndMs.firstActionVsSpeechEndMs < -2000) ||
      !(coSpeechRes.deltaVsSpeechEndMs.clause1DoneVsClause2EndMs < 0) ||
      !bargeInRes.destructiveRowPreserved
    ) {
      throw new Error(
        `Co-Speech E2E invariant failed: title=${JSON.stringify(coSpeechRes.domMilestonesMs.finalTitle)}, ` +
          `amount=${JSON.stringify(coSpeechRes.domMilestonesMs.finalAmount)}, ` +
          `firstActionVsSpeechEndMs=${coSpeechRes.deltaVsSpeechEndMs.firstActionVsSpeechEndMs}`
      );
    }
  } finally {
    await context.close().catch(() => {});
    fs.rmSync(userDataDir, { recursive: true, force: true });
    omniProc?.kill("SIGTERM");
    await new Promise((r) => webServer.close(r));
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
