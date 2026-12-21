#!/usr/bin/env node
/**
 * Lightweight persistent stdio NDJSON Playwright-Core bridge (`benchmarks/pw-bridge.mjs`)
 * so `.venv-mlx` Python GPU scripts can drive Chromium with <0.5ms IPC overhead and zero pip deps.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { chromium } from "playwright-core";

function findChromium() {
  if (process.env.CHROME_EXECUTABLE_PATH && fs.existsSync(process.env.CHROME_EXECUTABLE_PATH)) {
    return process.env.CHROME_EXECUTABLE_PATH;
  }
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

async function main() {
  const browser = await chromium.launch({
    executablePath: findChromium(),
    headless: true,
    args: [
      "--headless=new",
      "--disable-background-timer-throttling",
      "--disable-renderer-backgrounding",
      "--disable-backgrounding-occluded-windows",
      "--disable-frame-rate-limit",
      "--disable-gpu-vsync",
    ],
  });

  const contexts = new Map();
  const pages = new Map();
  let nextId = 1;

  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.trim()) continue;
    let req;
    try {
      req = JSON.parse(line);
    } catch (err) {
      process.stdout.write(JSON.stringify({ ok: false, error: String(err) }) + "\n");
      continue;
    }
    try {
      const { cmd } = req;
      let result = null;
      if (cmd === "new_context") {
        const cid = `c${nextId++}`;
        const ctx = await browser.newContext({
          viewport: { width: req.width || 1280, height: req.height || 800 },
          deviceScaleFactor: req.scale || 1,
        });
        contexts.set(cid, ctx);
        result = cid;
      } else if (cmd === "close_context") {
        const ctx = contexts.get(req.cid);
        if (ctx) {
          await ctx.close();
          contexts.delete(req.cid);
        }
      } else if (cmd === "new_page") {
        const ctx = contexts.get(req.cid);
        const pid = `p${nextId++}`;
        const page = await ctx.newPage();
        pages.set(pid, page);
        result = pid;
      } else if (cmd === "bring_to_front") {
        await pages.get(req.pid).bringToFront();
      } else if (cmd === "goto") {
        const page = pages.get(req.pid);
        await page.goto(req.url, {
          waitUntil: req.wait_until || "load",
          timeout: req.timeout || 20000,
        });
        result = page.url();
      } else if (cmd === "url") {
        result = pages.get(req.pid).url();
      } else if (cmd === "wait_load") {
        try {
          await pages.get(req.pid).waitForLoadState(req.state || "domcontentloaded", {
            timeout: req.timeout || 3000,
          });
        } catch {}
      } else if (cmd === "wait_pre_text") {
        const page = pages.get(req.pid);
        const el = await page.waitForSelector("pre", { timeout: req.timeout || 8000 });
        result = el ? await el.innerText() : "{}";
      } else if (cmd === "evaluate") {
        const page = pages.get(req.pid);
        const trimmed = String(req.expr || "").trim();
        result =
          trimmed.startsWith("() =>") || trimmed.startsWith("async () =>") || trimmed.startsWith("function")
            ? await page.evaluate(`(${trimmed})()`)
            : await page.evaluate(trimmed);
      } else if (cmd === "screenshot") {
        const page = pages.get(req.pid);
        const opts = { type: req.type || "jpeg" };
        if (opts.type === "jpeg") opts.quality = req.quality || 82;
        if (req.path) opts.path = req.path;
        const buf = await page.screenshot(opts);
        result = req.path ? req.path : buf.toString("base64");
      } else if (cmd === "click") {
        await pages.get(req.pid).mouse.click(req.x, req.y);
      } else if (cmd === "type_at") {
        const page = pages.get(req.pid);
        await page.mouse.click(req.x, req.y);
        await new Promise((r) => setTimeout(r, 40));
        await page.keyboard.press("Meta+a");
        await page.keyboard.type(req.text || "", { delay: 6 });
        if (req.submit) await page.keyboard.press("Enter");
      } else if (cmd === "press") {
        await pages.get(req.pid).keyboard.press(req.key);
      } else if (cmd === "wheel") {
        await pages.get(req.pid).mouse.wheel(req.dx || 0, req.dy || 0);
      } else if (cmd === "quit") {
        await browser.close();
        process.stdout.write(JSON.stringify({ id: req.id, ok: true, result: "bye" }) + "\n");
        break;
      }
      process.stdout.write(JSON.stringify({ id: req.id, ok: true, result }) + "\n");
    } catch (err) {
      process.stdout.write(JSON.stringify({ id: req.id, ok: false, error: String(err) }) + "\n");
    }
  }
  process.exit(0);
}

main().catch((err) => {
  process.stderr.write(String(err) + "\n");
  process.exit(1);
});
