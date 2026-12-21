#!/usr/bin/env node
/**
 * Captures a crisp 3x Retina (`3840x2460`) screenshot of the frozen `news.qq.com`
 * portal replica with our Chrome MV3 extension's live `S16-CP1` `digest` overlay
 * (`box 73,156,627,199 #f97316` + `label`), eliminating 1x raster blur in Figure 5(a).
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { startTencentNewsReplicaServer } from "./tencent-news-replica/server.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const EXT_DIST = path.join(ROOT, "packages", "chrome-extension", "dist");
const OUT_PNG = path.join(ROOT, "bench-artifacts", "tencent-news-stream-20", "qqnews-replica-digest-overlay.png");

function findChrome() {
  const candidates = [
    path.join(
      os.homedir(),
      "Library/Caches/ms-playwright/chromium-1243/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing"
    ),
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  throw new Error("No Chrome executable found");
}

const replica = await startTencentNewsReplicaServer(0);
const tmpProfile = fs.mkdtempSync(path.join(os.tmpdir(), "qqnews-3x-"));

try {
  const ctx = await chromium.launchPersistentContext(tmpProfile, {
    executablePath: findChrome(),
    headless: true,
    deviceScaleFactor: 3,
    viewport: { width: 1280, height: 820 },
    args: [
      "--headless=new",
      "--force-device-scale-factor=3",
      `--disable-extensions-except=${EXT_DIST}`,
      `--load-extension=${EXT_DIST}`,
      "--silent-debugger-extension-api",
      "--window-size=1280,860",
    ],
  });

  let [sw] = ctx.serviceWorkers();
  if (!sw) sw = await ctx.waitForEvent("serviceworker", { timeout: 12000 });

  const page = await ctx.newPage();
  await page.setViewportSize({ width: 1280, height: 820 });
  await page.goto(`${replica.baseUrl}/`, { waitUntil: "load" });
  await page.bringToFront();
  await page.waitForTimeout(400);

  const x1 = Math.round((73 / 1000) * 1280);
  const y1 = Math.round((156 / 1000) * 820);
  const x2 = Math.round((627 / 1000) * 1280);
  const y2 = Math.round((199 / 1000) * 820);

  await sw.evaluate(
    async ({ targetUrl, x1, y1, x2, y2 }) => {
      const tabs = await chrome.tabs.query({});
      const tab = tabs.find((t) => (t.url || "").startsWith(targetUrl)) || tabs[0];
      if (!tab || !tab.id) throw new Error("Target tab not found");
      await chrome.tabs.sendMessage(tab.id, {
        type: "overlay.drawCommand",
        id: "s16-box-1",
        command: {
          kind: "box",
          x1,
          y1,
          x2,
          y2,
          color: "#f97316",
          width: 2.2,
        },
      });
      await chrome.tabs.sendMessage(tab.id, {
        type: "overlay.drawCommand",
        id: "s16-lbl-1",
        command: {
          kind: "label",
          x: x2,
          y: y1,
          color: "#f97316",
          style: "pill",
          emphasized: true,
          text: '"年度十大科学突破中国占两席，国际同行点赞"',
        },
      });
    },
    { targetUrl: replica.baseUrl, x1, y1, x2, y2 }
  );

  await page.waitForTimeout(250);
  await page.screenshot({ path: OUT_PNG, type: "png" });
  await ctx.close();
  console.log("[3x-Shot] Saved high-DPI screenshot to", OUT_PNG);
} finally {
  fs.rmSync(tmpProfile, { recursive: true, force: true });
  await replica.close();
}
