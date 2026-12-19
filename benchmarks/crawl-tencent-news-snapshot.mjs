#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SNAP_PATH = path.join(__dirname, "tencent-news-replica", "snapshot-data.json");

function findChrome() {
  const p = path.join(
    os.homedir(),
    "Library/Caches/ms-playwright/chromium-1243/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing"
  );
  return fs.existsSync(p) ? p : "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
}

function cleanArticleFields(a) {
  let author = a.author || "腾讯新闻";
  let publishTime = (a.publishTime || "2026-12-20").replace(/\s+/g, " ").trim();
  const cleanedParas = [];
  for (const p of a.paragraphs || []) {
    const m = p.match(/^(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2})发布于[^\s]{1,6}(.+)$/);
    if (m) {
      publishTime = m[1];
      author = m[2].replace(/官方账号$/, "").trim() || author;
      continue;
    }
    if (
      p.includes("当前您处于未登录状态") ||
      p.includes("未经许可，请勿转载") ||
      p.includes("举报/反馈")
    ) {
      continue;
    }
    cleanedParas.push(p);
  }
  if (cleanedParas.length === 0 && a.paragraphs?.length) {
    cleanedParas.push(a.paragraphs[0]);
  }
  if (!/\d{4}-\d{2}-\d{2}/.test(publishTime)) {
    publishTime = "2026-12-19 16:30";
  }
  a.author = author.slice(0, 20);
  a.publishTime = publishTime;
  a.paragraphs = cleanedParas;
  a.summary = (cleanedParas[0] || a.title).slice(0, 108);
  return a;
}

async function main() {
  const snap = JSON.parse(fs.readFileSync(SNAP_PATH, "utf8"));
  const existingIds = new Set(snap.articles.map((a) => a.id));

  const extraRoutes = [
    { url: "https://news.qq.com/ch/sports", ch: "体育" },
    { url: "https://news.qq.com/ch/milite", ch: "军事" },
    { url: "https://news.qq.com/ch/auto", ch: "汽车" },
    { url: "https://news.qq.com/ch/ent", ch: "娱乐" },
  ];

  const browser = await chromium.launch({ executablePath: findChrome(), headless: true, args: ["--headless=new"] });
  try {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await ctx.newPage();
    const toFetch = [];

    for (const r of extraRoutes) {
      try {
        await page.goto(r.url, { waitUntil: "domcontentloaded", timeout: 15000 });
        await page.waitForTimeout(1400);
        const links = await page.evaluate(() => {
          const out = [];
          for (const a of document.querySelectorAll("a[href]")) {
            const m = (a.href || "").match(/news\.qq\.com\/rain\/a\/([A-Za-z0-9]+)/);
            const t = (a.innerText || "").replace(/\s+/g, " ").trim();
            if (m && t.length >= 10 && t.length <= 70) out.push({ id: m[1], title: t });
          }
          return out;
        });
        let added = 0;
        for (const l of links) {
          if (!existingIds.has(l.id) && added < 4) {
            existingIds.add(l.id);
            toFetch.push({ ...l, ch: r.ch });
            added++;
          }
        }
      } catch {}
    }

    console.log(`[TopUp] Fetching ${toFetch.length} real channel articles...`);
    for (let i = 0; i < toFetch.length; i += 4) {
      const batch = toFetch.slice(i, i + 4);
      const res = await Promise.all(
        batch.map(async (item) => {
          const p = await ctx.newPage();
          try {
            const url = `https://news.qq.com/rain/a/${item.id}`;
            await p.goto(url, { waitUntil: "domcontentloaded", timeout: 14000 });
            await p.waitForTimeout(900);
            const d = await p.evaluate(() => {
              const h1 = document.querySelector("h1")?.innerText?.trim() || "";
              const paras = Array.from(document.querySelectorAll("article p, .content-article p, p"))
                .map((e) => (e.innerText || "").replace(/\s+/g, " ").trim())
                .filter((t) => t.length >= 18);
              return { h1, paras: paras.slice(0, 12) };
            });
            if (d.paras.length >= 2) {
              return {
                id: item.id,
                originalUrl: url,
                title: d.h1.length >= 8 ? d.h1 : item.title,
                channel: item.ch,
                author: "腾讯新闻",
                publishTime: "2026-12-19 15:00",
                paragraphs: d.paras,
                summary: d.paras[0].slice(0, 108),
              };
            }
          } catch {} finally {
            await p.close();
          }
          return null;
        })
      );
      for (const r of res) {
        if (r) snap.articles.push(r);
      }
    }
  } finally {
    await browser.close();
  }

  // Clean all articles and re-wire relatedIds + hotComments
  snap.articles = snap.articles.map(cleanArticleFields).filter((a) => a.paragraphs.length >= 1);
  snap.totalArticles = snap.articles.length;
  for (let idx = 0; idx < snap.articles.length; idx++) {
    const a = snap.articles[idx];
    a.hotScore = Math.max(120, 990 - idx * 18);
    a.commentCount = Math.max(24, 480 - idx * 9);
    a.relatedIds = [
      snap.articles[(idx + 1) % snap.articles.length].id,
      snap.articles[(idx + 4) % snap.articles.length].id,
      snap.articles[(idx + 9) % snap.articles.length].id,
    ];
    a.hotComments = [
      { user: "深海观察员", city: "北京", likes: 132 - (idx % 40), text: `这篇关于「${a.title.slice(0, 14)}」的报道脉络清晰，事实细节很扎实。` },
      { user: "科技风向标", city: "深圳", likes: 84 - (idx % 30), text: "信息量很大，已经归档到今日重点关注列表。" },
    ];
  }

  fs.writeFileSync(SNAP_PATH, JSON.stringify(snap, null, 2), "utf8");
  const dist = {};
  for (const ch of snap.channels) dist[ch] = snap.articles.filter((a) => a.channel === ch).length;
  console.log(`[TopUp] Done! Total articles=${snap.articles.length}, dist=${JSON.stringify(dist)}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
