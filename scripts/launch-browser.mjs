#!/usr/bin/env node
/**
 * Launches a persistent Chromium profile (`.chrome-user-data`) with the unpacked
 * OpenWebSkydive MV3 extension pre-loaded and pre-configured for local `:8099`.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const EXT_DIST = path.join(ROOT, "packages", "chrome-extension", "dist");
const USER_DATA_DIR = path.join(ROOT, ".chrome-user-data");

function parseTargetUrl() {
  const args = process.argv.slice(2);
  const idx = args.indexOf("--url");
  if (idx >= 0 && args[idx + 1]) return args[idx + 1];
  return `file://${path.join(ROOT, "examples", "playground.html")}`;
}

function findPlaywrightChromium() {
  if (process.env.CHROME_EXECUTABLE_PATH && fs.existsSync(process.env.CHROME_EXECUTABLE_PATH)) {
    return process.env.CHROME_EXECUTABLE_PATH;
  }
  const cacheDirs = [
    path.join(os.homedir(), "Library", "Caches", "ms-playwright"),
    path.join(os.homedir(), ".cache", "ms-playwright"),
  ];
  for (const base of cacheDirs) {
    if (!fs.existsSync(base)) continue;
    const entries = fs
      .readdirSync(base)
      .filter((d) => d.startsWith("chromium-"))
      .sort()
      .reverse();
    for (const dir of entries) {
      const candidates = [
        path.join(base, dir, "chrome-mac-arm64", "Google Chrome for Testing.app", "Contents", "MacOS", "Google Chrome for Testing"),
        path.join(base, dir, "chrome-mac", "Chromium.app", "Contents", "MacOS", "Chromium"),
        path.join(base, dir, "chrome-linux", "chrome"),
      ];
      for (const c of candidates) {
        if (fs.existsSync(c)) return c;
      }
    }
  }
  return undefined;
}

async function main() {
  let executablePath = findPlaywrightChromium();
  if (!executablePath) {
    console.log("[OpenWebSkydive] 首次启动自动下载支持 --load-extension 的 Chromium 测试版...");
    execSync("npx --yes playwright@1.52.0 install chromium", { stdio: "inherit", cwd: ROOT });
    executablePath = findPlaywrightChromium();
  }

  fs.mkdirSync(USER_DATA_DIR, { recursive: true });
  const context = await chromium.launchPersistentContext(USER_DATA_DIR, {
    executablePath,
    headless: false,
    viewport: null,
    args: [
      `--disable-extensions-except=${EXT_DIST}`,
      `--load-extension=${EXT_DIST}`,
      "--silent-debugger-extension-api",
      "--use-fake-ui-for-media-stream",
    ],
  });

  let [sw] = context.serviceWorkers();
  if (!sw) {
    sw = await context.waitForEvent("serviceworker", { timeout: 10000 });
  }
  const extensionId = new URL(sw.url()).host;

  const targetUrl = parseTargetUrl();
  const page = context.pages()[0] || (await context.newPage());
  await page.goto(targetUrl);

  const sidepanelPage = await context.newPage();
  await sidepanelPage.goto(`chrome-extension://${extensionId}/sidepanel.html`);

  console.log(`[OpenWebSkydive] 浏览器已就绪（登录态保存在 .chrome-user-data）`);
  console.log(`[OpenWebSkydive] 右上角固定插件图标即可打开侧边栏，或直接在已打开的控制面板页点击 Connect。`);
  console.log(`[OpenWebSkydive] 关闭浏览器窗口或按 Ctrl+C 结束会话。`);

  await new Promise((resolve) => {
    context.on("close", resolve);
  });
}

main().catch((err) => {
  console.error("[OpenWebSkydive] 启动浏览器失败:", err);
  process.exit(1);
});
