#!/usr/bin/env node
/**
 * Step 4 & 5 of the Deterministic Codebase Explainer Pipeline:
 *   - Drives `docs/assets/architecture-explainer.html?capture=1` via Headless Chromium
 *   - Evaluates deterministic `window.captureFrameJpeg(i / FPS, lang)` at 30.0 fps
 *   - Streams frames over `ffmpeg -f image2pipe` + neural narration WAV -> 1080p H.264 MP4
 *   - Generates 4x4 Contact Sheets (`tile=4x4`), full-res stage QA PNGs, and a README preview GIF
 */

import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "../..");
const require = createRequire(path.join(ROOT, "package.json"));
const { chromium } = require("playwright-core");

const BUILD_DIR = path.join(ROOT, "bench-artifacts", "explainer-build");
const ASSETS_DIR = path.join(ROOT, "docs", "assets");
const HTML_PATH = path.join(ASSETS_DIR, "architecture-explainer.html");
const FFMPEG = path.join(os.homedir(), ".local", "bin", "ffmpeg");
const FFPROBE = path.join(os.homedir(), ".local", "bin", "ffprobe");
const FPS = 24;

function findChromium() {
  const cacheDirs = [
    path.join(os.homedir(), "Library", "Caches", "ms-playwright"),
    path.join(os.homedir(), ".cache", "ms-playwright"),
  ];
  for (const base of cacheDirs) {
    if (!fs.existsSync(base)) continue;
    const entries = fs.readdirSync(base).filter((d) => d.startsWith("chromium-")).sort().reverse();
    for (const dir of entries) {
      for (const rel of [
        ["chrome-mac-arm64", "Google Chrome for Testing.app", "Contents", "MacOS", "Google Chrome for Testing"],
        ["chrome-mac", "Chromium.app", "Contents", "MacOS", "Chromium"],
      ]) {
        const p = path.join(base, dir, ...rel);
        if (fs.existsSync(p)) return p;
      }
    }
  }
  const sysChrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
  if (fs.existsSync(sysChrome)) return sysChrome;
  throw new Error("No Chromium binary found");
}

function writeChunk(stream, buf) {
  return new Promise((resolve, reject) => {
    const ok = stream.write(buf, (err) => {
      if (err) reject(err);
    });
    if (ok) resolve();
    else stream.once("drain", resolve);
  });
}

async function renderLanguageVideo(browser, lang, timing) {
  const wavPath = path.join(BUILD_DIR, `narration_${lang}.wav`);
  const outMp4 = path.join(ASSETS_DIR, `architecture-explainer-${lang}.mp4`);
  const totalFrames = Math.ceil(timing.totalDuration * FPS);
  const url = `${pathToFileURL(HTML_PATH).href}?capture=1&lang=${lang}`;

  console.log(`[${lang}] Rendering ${totalFrames} deterministic frames (${timing.totalDuration}s @ ${FPS}fps) -> ${outMp4}`);
  const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } });
  await page.goto(url, { waitUntil: "load" });
  await page.waitForTimeout(200);

  const ff = spawn(
    FFMPEG,
    [
      "-y",
      "-f",
      "image2pipe",
      "-vcodec",
      "mjpeg",
      "-framerate",
      String(FPS),
      "-i",
      "-",
      "-i",
      wavPath,
      "-c:v",
      "libx264",
      "-preset",
      "medium",
      "-crf",
      "20",
      "-pix_fmt",
      "yuv420p",
      "-c:a",
      "aac",
      "-b:a",
      "160k",
      "-shortest",
      "-movflags",
      "+faststart",
      outMp4,
    ],
    { stdio: ["pipe", "ignore", "pipe"] }
  );

  let ffErr = "";
  ff.stderr.on("data", (d) => {
    ffErr += d.toString();
  });

  const t0 = Date.now();
  for (let i = 0; i < totalFrames; i++) {
    const tSec = i / FPS;
    const dataUrl = await page.evaluate(
      ([t, lg]) => window.captureFrameJpeg(t, lg, 0.94),
      [tSec, lang]
    );
    const commaIdx = dataUrl.indexOf(",");
    const jpgBuf = Buffer.from(dataUrl.slice(commaIdx + 1), "base64");
    await writeChunk(ff.stdin, jpgBuf);
    if ((i + 1) % 300 === 0 || i === totalFrames - 1) {
      const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
      console.log(`  [${lang}] frame ${i + 1}/${totalFrames} (${elapsed}s)`);
    }
  }
  ff.stdin.end();

  const code = await new Promise((resolve) => ff.on("close", resolve));
  if (code !== 0) {
    throw new Error(`FFmpeg exited with code ${code}:\n${ffErr.slice(-1200)}`);
  }

  // Capture full-res 1920x1080 PNG QA frames at mid-point of key stages
  if (lang === "zh") {
    for (const st of timing.stages) {
      const midT = (st.tStart + st.tEnd) / 2;
      await page.evaluate(([t, lg]) => window.seek(t, lg), [midT, "zh"]);
      await page.screenshot({
        path: path.join(BUILD_DIR, `qa_stage_${st.step}_${st.id}.png`),
      });
    }
  }
  await page.close();

  // Build 4x4 Contact Sheet PNG for multimodal visual QA (`tile=4x4`)
  const contactPng = path.join(BUILD_DIR, `contact_sheet_${lang}_4x4.png`);
  const sampleInterval = (timing.totalDuration / 16).toFixed(4);
  execFileSync(FFMPEG, [
    "-y",
    "-i",
    outMp4,
    "-vf",
    `fps=1/${sampleInterval},scale=640:360,tile=4x4:padding=6:margin=6:color=0x070b14`,
    "-frames:v",
    "1",
    contactPng,
  ]);

  const durProbe = execFileSync(FFPROBE, [
    "-v",
    "error",
    "-show_entries",
    "format=duration,size",
    "-of",
    "json",
    outMp4,
  ]).toString();
  const fmt = JSON.parse(durProbe).format;
  console.log(
    `[${lang}] DONE: ${(Number(fmt.size) / 1024 / 1024).toFixed(2)} MB, duration=${Number(fmt.duration).toFixed(2)}s, contact=${contactPng}`
  );
  return { outMp4, contactPng, sizeBytes: Number(fmt.size), duration: Number(fmt.duration) };
}

async function main() {
  const timingAll = JSON.parse(fs.readFileSync(path.join(BUILD_DIR, "timing.json"), "utf8"));
  const browser = await chromium.launch({
    executablePath: findChromium(),
    headless: true,
  });
  try {
    const zhRes = await renderLanguageVideo(browser, "zh", timingAll.zh);
    const enRes = await renderLanguageVideo(browser, "en", timingAll.en);

    // Capture interactive whiteboard mode screenshot (`1440x940`)
    const uiPage = await browser.newPage({ viewport: { width: 1440, height: 940 } });
    await uiPage.goto(pathToFileURL(HTML_PATH).href, { waitUntil: "load" });
    await uiPage.evaluate(() => {
      // Jump to Stage 06 (epoch++ Barge-In) and pause for crisp inspection
      const btn = document.getElementById("btn-play");
      if (btn) btn.click();
      window.seek(41.5, "zh");
    });
    await uiPage.waitForTimeout(150);
    await uiPage.screenshot({
      path: path.join(BUILD_DIR, "qa_interactive_whiteboard.png"),
    });
    await uiPage.close();

    // Generate crisp animated preview GIF (12s accelerated 7-stage sweep, 720px wide, <3.5 MB) for GitHub README!
    const previewGif = path.join(ASSETS_DIR, "architecture-explainer-preview.gif");
    execFileSync(FFMPEG, [
      "-y",
      "-i",
      zhRes.outMp4,
      "-vf",
      "setpts=0.24*PTS,fps=8,scale=760:-1:flags=lanczos,split[s0][s1];[s0]palettegen=max_colors=128[p];[s1][p]paletteuse=dither=bayer",
      previewGif,
    ]);
    const gifSizeMb = (fs.statSync(previewGif).size / 1024 / 1024).toFixed(2);
    console.log(`Generated README preview GIF: ${previewGif} (${gifSizeMb} MB)`);
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  console.error("ERR:", err.message || err);
  process.exit(1);
});
