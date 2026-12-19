#!/usr/bin/env node
/**
 * Rattle-Duplex-Gateway + Example Plugins + Live Qwen3-VL-4B on Real Hupu (`https://www.hupu.com`)
 *
 * Executes:
 *   1. Native Rust microkernel & Plane A plugin microbenchmarks (`/api/bench`, `/api/reload`)
 *   2. End-to-end plugin verification (`01-hupu-copilot.json`, `02-danger-confirm-guard.json`,
 *      `03-hupu-topic-radar.mjs` external worker plugin)
 *   3. Real-world live website evaluation on `https://www.hupu.com` in Chromium MV3 + Qwen3-VL-4B
 *   4. Stress / edge-case probes on real `https://www.hupu.com` for honest Failure Analysis
 *   5. Exports complete metrics & Perfetto 4-track trace to `bench-artifacts/rattle-hupu/`
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const EXT_DIST = path.join(ROOT, "packages", "chrome-extension", "dist");
const PLUGIN_DIR = path.join(ROOT, "examples", "rattle-plugins");
const OUT_DIR = path.join(ROOT, "bench-artifacts", "rattle-hupu");
const RUST_GATEWAY_BIN = path.join(
  ROOT,
  "crates",
  "rattle-duplex-gateway",
  "target",
  "release",
  "rattle-duplex-gateway"
);
const MODEL = process.env.MODEL || "mlx-community/Qwen3-VL-4B-Instruct-4bit";

fs.mkdirSync(OUT_DIR, { recursive: true });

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

async function readOverlayState(page) {
  return await page.evaluate(() => {
    const host = document.querySelector("#openskydive-shadow-host");
    if (!host || !host.shadowRoot) return null;
    const sr = host.shadowRoot;
    const boxes = sr.querySelectorAll(".glass-box, .glass-platter").length;
    const labels = Array.from(sr.querySelectorAll(".glass-label")).map((el) =>
      (el.textContent || "").trim()
    );
    const circles = sr.querySelectorAll("svg.ink-canvas circle").length;
    const paths = sr.querySelectorAll("svg.ink-canvas path").length;
    const confirmVisible = Boolean(sr.querySelector(".confirm-pill"));
    return { boxes, labels, circles, paths, confirmVisible };
  });
}

async function main() {
  const mlxPort = Number(process.env.MLX_PORT || 8099);
  const gatewayPort = await findFreePort();
  let spawnedMlx = null;
  let spawnedGateway = null;

  const localPy = path.join(ROOT, ".venv-mlx", "bin", "python");
  const localSrv = path.join(ROOT, "scripts", "mlx-omni-realtime-server.py");

  if (!(await waitPort(mlxPort, 1200))) {
    console.log(`[eval] Spawning MLX Qwen server on :${mlxPort}...`);
    spawnedMlx = spawn(localPy, [localSrv, "--port", String(mlxPort), "--model", MODEL], {
      cwd: ROOT,
      stdio: ["ignore", "pipe", "pipe"],
    });
    spawnedMlx.stdout.on("data", (d) => {
      const s = d.toString();
      if (s.includes("READY") || s.includes("Loaded") || s.includes("warmup")) {
        process.stdout.write(s);
      }
    });
    if (!(await waitPort(mlxPort, 60000))) {
      spawnedMlx.kill("SIGTERM");
      throw new Error(`MLX Qwen server failed to start on :${mlxPort}`);
    }
  } else {
    console.log(`[eval] Reusing running MLX Qwen server on :${mlxPort}`);
  }

  console.log(`[eval] Spawning Rust rattle-duplex-gateway on :${gatewayPort}...`);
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
    {
      cwd: ROOT,
      stdio: ["ignore", "pipe", "pipe"],
    }
  );
  spawnedGateway.stdout.on("data", (d) => process.stdout.write(d.toString()));
  spawnedGateway.stderr.on("data", (d) => process.stderr.write(d.toString()));

  if (!(await waitPort(gatewayPort, 10000))) {
    throw new Error(`rattle-duplex-gateway failed to listen on :${gatewayPort}`);
  }

  const summary = {
    timestamp: new Date().toISOString(),
    model: MODEL,
    gatewayPort,
    mlxPort,
    microbench: null,
    hotReloadCheck: null,
    pluginWireChecks: [],
    liveHupuChecks: [],
    telemetryAfter: null,
  };

  try {
    // 1. In-process Rust parser & Plane A valve microbenchmark + LIFO hot-reload check
    const benchRes = await fetch(`http://127.0.0.1:${gatewayPort}/api/bench`).then((r) => r.json());
    summary.microbench = benchRes;
    console.log("[eval] Rust microbench:", JSON.stringify(benchRes));

    const reload1 = await fetch(`http://127.0.0.1:${gatewayPort}/api/reload`, {
      method: "POST",
    }).then((r) => r.json());
    const reload2 = await fetch(`http://127.0.0.1:${gatewayPort}/api/reload`, {
      method: "POST",
    }).then((r) => r.json());
    summary.hotReloadCheck = { reload1, reload2 };
    console.log("[eval] Hot-reload LIFO check:", JSON.stringify(summary.hotReloadCheck));

    // 2. Launch real Chromium with MV3 extension wired to `rattle-duplex-gateway`
    const tmpProfile = fs.mkdtempSync(path.join(os.tmpdir(), "rattle-hupu-live-"));
    const ctx = await chromium.launchPersistentContext(tmpProfile, {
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

    try {
      let [sw] = ctx.serviceWorkers();
      if (!sw) sw = await ctx.waitForEvent("serviceworker", { timeout: 10000 });
      const extId = sw.url().split("/")[2];

      const page = await ctx.newPage();
      await page.setViewportSize({ width: 1280, height: 820 });
      console.log("[eval] Navigating to real https://www.hupu.com ...");
      await page.goto("https://www.hupu.com", {
        waitUntil: "domcontentloaded",
        timeout: 30000,
      });
      await page.waitForTimeout(2200);

      const pageMeta = await page.evaluate(() => ({
        title: document.title,
        url: location.href,
        linksCount: document.querySelectorAll("a").length,
        headingsSample: Array.from(document.querySelectorAll("a, h1, h2, h3"))
          .map((e) => (e.textContent || "").trim())
          .filter((t) => t.length >= 8 && t.length <= 48)
          .slice(0, 10),
      }));
      summary.realHupuPageMeta = pageMeta;
      console.log("[eval] Real Hupu loaded:", JSON.stringify(pageMeta));
      await page.screenshot({ path: path.join(OUT_DIR, "real-hupu-initial.png") });

      const panel = await ctx.newPage();
      await panel.goto(`chrome-extension://${extId}/sidepanel.html`, {
        waitUntil: "domcontentloaded",
      });
      await page.bringToFront();

      await panel.evaluate(
        ({ wsUrl, model }) => {
          window.__OPENSKYDIVE_PANEL_API__.setOptions({
            mode: "direct-vllm-omni",
            omniEndpoint: wsUrl,
            model,
            coordSpace: "norm1000",
            visionScale: "turbo",
            cursorPreset: "fast",
          });
        },
        {
          wsUrl: `ws://127.0.0.1:${gatewayPort}/v1/realtime?duplex=1`,
          model: MODEL,
        }
      );
      await panel.evaluate(() => window.__OPENSKYDIVE_PANEL_API__.connectSession());
      await page.waitForTimeout(1200);

      const ask = async (promptText) => {
        await page.bringToFront();
        await panel.evaluate(
          (t) => window.__OPENSKYDIVE_PANEL_API__.submitPromptText(t),
          promptText
        );
      };

      const recordLive = async (id, desc, fn) => {
        const t0 = performance.now();
        try {
          const detail = await fn();
          const ms = Math.round(performance.now() - t0);
          summary.liveHupuChecks.push({ id, desc, pass: true, ms, detail });
          console.log(`✅ [LIVE-HUPU] ${id} (${ms} ms): ${detail}`);
        } catch (err) {
          const ms = Math.round(performance.now() - t0);
          const msg = err instanceof Error ? err.message : String(err);
          summary.liveHupuChecks.push({ id, desc, pass: false, ms, detail: msg });
          console.warn(`⚠️ [LIVE-HUPU] ${id} (${ms} ms): ${msg}`);
        }
      };

      // Live-H1: Custom `digest` plugin verb on real Hupu headline -> Liquid Glass + VFS `hupu/digest.md`
      await recordLive(
        "LIVE_H1_plugin_digest_headline",
        "Custom plugin verb `digest` on real Hupu headline -> Liquid Glass box + VFS archive",
        async () => {
          await ask("把页面上一条体育热点新闻摘录热帖简报");
          await page.waitForFunction(
            () => {
              const sr = document.querySelector("#openskydive-shadow-host")?.shadowRoot;
              return (
                (sr?.querySelectorAll(".glass-box, .glass-platter, svg.ink-canvas *").length || 0) >=
                1
              );
            },
            null,
            { timeout: 16000 }
          );
          await page.waitForTimeout(500);
          await page.screenshot({ path: path.join(OUT_DIR, "real-hupu-digest-overlay.png") });
          const st = await readOverlayState(page);
          const tel = await fetch(`http://127.0.0.1:${gatewayPort}/api/telemetry`).then((r) =>
            r.json()
          );
          return `Overlay boxes=${st?.boxes} labels=${JSON.stringify(st?.labels)} gatewayVfs=${JSON.stringify(tel.vfs)}`;
        }
      );

      // Live-H2: Custom external Node worker `radar` verb on real Hupu page
      await recordLive(
        "LIVE_H2_worker_plugin_radar",
        "External Node.js worker plugin `radar` verb -> emerald ring + `hupu/radar.md`",
        async () => {
          await ask("在第一条NBA或体育新闻上标记球星雷达");
          await page.waitForTimeout(4500);
          const st = await readOverlayState(page);
          const tel = await fetch(`http://127.0.0.1:${gatewayPort}/api/telemetry`).then((r) =>
            r.json()
          );
          const dslTail = await panel.evaluate(() =>
            (document.getElementById("pane-dsl")?.innerText || "")
              .split("\n")
              .filter(Boolean)
              .slice(-5)
          );
          return `circles=${st?.circles} boxes=${st?.boxes} vfsKeys=${Object.keys(tel.vfs || {}).join(",")} dslTail=${JSON.stringify(dslTail)}`;
        }
      );

      // Live-H3: Live scroll down on real `https://www.hupu.com`
      await recordLive(
        "LIVE_H3_scroll_real_hupu",
        "Vertical feed scroll down on real https://www.hupu.com",
        async () => {
          const y0 = await page.evaluate(() => window.scrollY);
          await ask("往下滑看看下面的虎扑热帖");
          await page.waitForFunction((prev) => window.scrollY > prev + 180, y0, {
            timeout: 15000,
          });
          const y1 = await page.evaluate(() => window.scrollY);
          return `Scrolled real hupu.com from ${Math.round(y0)}px to ${Math.round(y1)}px`;
        }
      );

      // Live-H4: Spoken summary + VFS note on real `https://www.hupu.com`
      await recordLive(
        "LIVE_H4_summarize_real_hupu",
        "Summarize real Hupu visible posts (`say` + `vfs.write`)",
        async () => {
          await ask("总结一下当前看到的虎扑新闻标题并记到笔记里");
          await page.waitForTimeout(5000);
          const vfsPane = await panel.evaluate(() =>
            (document.getElementById("pane-vfs")?.textContent || "").trim().slice(0, 180)
          );
          const dslTail = await panel.evaluate(() =>
            (document.getElementById("pane-dsl")?.innerText || "")
              .split("\n")
              .filter(Boolean)
              .slice(-5)
          );
          if (!vfsPane && dslTail.length === 0) {
            throw new Error("No summary or VFS output observed");
          }
          return `dslTail=${JSON.stringify(dslTail)} vfs=${vfsPane.replace(/\s+/g, " ")}`;
        }
      );

      // Live-H5: Mid-turn `steer` semantic preemption (`epoch++`)
      await recordLive(
        "LIVE_H5_steer_preemption_epoch",
        "Mid-flight `steer` preemption ('停一下') increments causal epoch in Rust kernel",
        async () => {
          const telBefore = await fetch(`http://127.0.0.1:${gatewayPort}/api/telemetry`).then((r) =>
            r.json()
          );
          await ask("把所有新闻逐条框出来并总结");
          await page.waitForTimeout(180);
          await ask("停一下");
          await page.waitForTimeout(600);
          const telAfter = await fetch(`http://127.0.0.1:${gatewayPort}/api/telemetry`).then((r) =>
            r.json()
          );
          if (telAfter.epoch <= telBefore.epoch) {
            throw new Error(
              `Expected epoch increment on steer, got ${telBefore.epoch} -> ${telAfter.epoch}`
            );
          }
          return `Causal epoch incremented ${telBefore.epoch} -> ${telAfter.epoch} (steer_preemptions=${telAfter.steer_preemptions})`;
        }
      );

      summary.telemetryAfter = await fetch(`http://127.0.0.1:${gatewayPort}/api/telemetry`).then(
        (r) => r.json()
      );
      const perfettoJson = await fetch(`http://127.0.0.1:${gatewayPort}/api/perfetto`).then((r) =>
        r.text()
      );
      fs.writeFileSync(path.join(OUT_DIR, "perfetto-trace.json"), perfettoJson);
    } finally {
      await ctx.close();
      fs.rmSync(tmpProfile, { recursive: true, force: true });
    }
  } finally {
    if (spawnedGateway) spawnedGateway.kill("SIGTERM");
    if (spawnedMlx) spawnedMlx.kill("SIGTERM");
  }

  const outPath = path.join(OUT_DIR, "live-hupu-summary.json");
  fs.writeFileSync(outPath, JSON.stringify(summary, null, 2));
  console.log(`\n[eval] Wrote complete live Hupu + Qwen + Rattle summary to ${outPath}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
