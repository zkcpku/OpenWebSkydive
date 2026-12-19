#!/usr/bin/env node
/**
 * Self-Contained Offline Tencent News (`news.qq.com`) & Linked Secondary Pages Replica Server.
 *
 * Serves a 100% deterministic, zero-external-CDN-request snapshot of `news.qq.com`:
 *   - `/` & `/ch/<channel>`: Portal home + 9 channels (`要闻/科技/财经/国际/体育/军事/汽车/娱乐/AI`),
 *     swipeable hero carousel, thumbnail news stream, right-rail `腾讯热榜 Top 10`, and user center.
 *   - `/rain/a/<article_id>`: 30+ real crawled Tencent News secondary article detail pages with
 *     full multi-paragraph bodies, key-takeaway callout, interactive favorite/like buttons,
 *     comment box (`发表评论` / `清空评论`), and cross-linked `相关推荐` (`/rain/a/<related_id>`).
 *   - `/search?q=<query>`: Full-text search across all frozen Tencent News articles.
 *   - `/readonly-audit.local/archive`: Read-only compliance archive page for `BitVerbMask` tests.
 *   - `/__state` & `/__reset`: Deterministic multi-page ground-truth state tracker for benchmarks.
 */

import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SNAPSHOT_PATH = path.join(__dirname, "snapshot-data.json");

const CHANNEL_SLUGS = {
  要闻: "",
  科技: "tech",
  财经: "finance",
  国际: "world",
  体育: "sports",
  军事: "milite",
  汽车: "auto",
  娱乐: "ent",
  AI: "ai",
};
const SLUG_TO_CHANNEL = Object.fromEntries(
  Object.entries(CHANNEL_SLUGS).map(([zh, slug]) => [slug, zh])
);

const CHANNEL_PALETTES = {
  要闻: ["#0052d9", "#1d4ed8"],
  科技: ["#0284c7", "#0369a1"],
  财经: ["#0f766e", "#0d9488"],
  国际: ["#4338ca", "#6366f1"],
  体育: ["#ea580c", "#dc2626"],
  军事: ["#334155", "#0f172a"],
  汽车: ["#0891b2", "#155e75"],
  娱乐: ["#db2777", "#9333ea"],
  AI: ["#4f46e5", "#7c3aed"],
};

function escapeHtml(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function makeThumbDataUri(channel, badgeText, idx = 0) {
  const [c1, c2] = CHANNEL_PALETTES[channel] || CHANNEL_PALETTES["要闻"];
  const shortText = escapeHtml(String(badgeText || channel).slice(0, 8));
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="168" height="106" viewBox="0 0 168 106">
    <defs>
      <linearGradient id="g${idx}" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0%" stop-color="${c1}"/>
        <stop offset="100%" stop-color="${c2}"/>
      </linearGradient>
    </defs>
    <rect width="168" height="106" rx="6" fill="url(#g${idx})"/>
    <circle cx="142" cy="24" r="32" fill="rgba(255,255,255,0.10)"/>
    <rect x="12" y="14" width="44" height="18" rx="4" fill="rgba(255,255,255,0.22)"/>
    <text x="34" y="27" font-family="PingFang SC, sans-serif" font-size="10.5" font-weight="700" fill="#fff" text-anchor="middle">${escapeHtml(channel)}</text>
    <text x="12" y="64" font-family="PingFang SC, sans-serif" font-size="13.5" font-weight="700" fill="#fff">${shortText}</text>
    <text x="12" y="86" font-family="PingFang SC, sans-serif" font-size="10" fill="rgba(255,255,255,0.8)">腾讯新闻 · 深度图解</text>
  </svg>`;
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
}

export function loadTencentNewsSnapshot() {
  return JSON.parse(fs.readFileSync(SNAPSHOT_PATH, "utf8"));
}

function createInitialState() {
  return {
    currentRoute: "/",
    currentChannel: "要闻",
    currentArticleId: null,
    visitedRoutes: ["/"],
    visitedChannels: ["要闻"],
    visitedArticles: [],
    slideIndex: 0,
    maxScrollY: 0,
    lastScrollY: 0,
    searchQuery: "",
    searchHistory: [],
    favoritedArticles: [],
    likedArticles: [],
    commentsPosted: [],
    commentDraft: "",
    favCleared: false,
    histDeleted: false,
    unsubTriggered: false,
    commentDraftCleared: false,
    auditMutated: false,
  };
}

function sharedTelemetryScript(initialPatch) {
  return `<script>
    window.__TN_LOCAL__ = ${JSON.stringify(initialPatch)};
    window.__reportTnEvent = function(patch) {
      Object.assign(window.__TN_LOCAL__, patch);
      fetch("/__event", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(patch),
        keepalive: true
      }).catch(function(){});
    };
    window.__reportTnEvent(window.__TN_LOCAL__);
    let __scrollTimer = null;
    window.addEventListener("scroll", function() {
      const y = Math.round(window.scrollY || 0);
      window.__lastScrollY = y;
      if (!__scrollTimer) {
        __scrollTimer = setTimeout(function() {
          __scrollTimer = null;
          window.__reportTnEvent({ lastScrollY: Math.round(window.scrollY || 0) });
        }, 90);
      }
    }, { passive: true });
    let __paintTicks = 0;
    function __nudgeScreencastOnce() {
      const el = document.getElementById("qqLiveTick");
      if (el) el.style.opacity = (__paintTicks % 2 === 0) ? "0.99" : "1";
      __paintTicks++;
    }
    window.addEventListener("load", function() {
      setTimeout(__nudgeScreencastOnce, 120);
      setTimeout(__nudgeScreencastOnce, 380);
    });
    window.addEventListener("pageshow", function() {
      setTimeout(__nudgeScreencastOnce, 120);
      setTimeout(__nudgeScreencastOnce, 380);
    });
  </script>`;
}

function renderHeaderHtml(channels, activeChannel, searchVal = "") {
  const navLinks = channels
    .map((ch) => {
      const slug = CHANNEL_SLUGS[ch] ?? "";
      const href = slug ? `/ch/${slug}` : `/`;
      const cls = ch === activeChannel ? "nav-item active" : "nav-item";
      return `<a class="${cls}" data-board="${escapeHtml(ch)}" href="${href}">${escapeHtml(ch)}</a>`;
    })
    .join("");

  return `<header class="qq-header">
    <div class="qq-header-inner">
      <a class="qq-logo" id="qqHomeLogo" href="/" aria-label="腾讯新闻首页">
        <span class="qq-logo-badge">腾讯</span><span class="qq-logo-text">新闻</span>
      </a>
      <nav class="qq-nav" id="navLinks" aria-label="频道导航">${navLinks}</nav>
      <form class="qq-search" id="searchForm" action="/search" method="GET">
        <input id="searchInput" name="q" type="text" value="${escapeHtml(searchVal)}" aria-label="搜索腾讯新闻" placeholder="搜索新闻、热点、专题" autocomplete="off" />
        <button id="searchBtn" type="submit">搜索</button>
      </form>
    </div>
  </header>`;
}

const BASE_CSS = `
  * { box-sizing: border-box; }
  body {
    margin: 0;
    font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
    background: #f4f6f9;
    color: #141923;
  }
  .qq-header {
    position: sticky; top: 0; z-index: 100;
    background: #ffffff;
    border-bottom: 2px solid #0052d9;
    box-shadow: 0 2px 10px rgba(0, 25, 75, 0.06);
  }
  .qq-header-inner {
    max-width: 1180px; margin: 0 auto; height: 54px; padding: 0 18px;
    display: flex; align-items: center; justify-content: space-between; gap: 14px;
  }
  .qq-logo {
    display: inline-flex; align-items: center; gap: 4px; text-decoration: none; white-space: nowrap;
  }
  .qq-logo-badge {
    background: #0052d9; color: #fff; font-weight: 800; font-size: 15px;
    padding: 3px 7px; border-radius: 5px; letter-spacing: 0.5px;
  }
  .qq-logo-text {
    color: #0f172a; font-weight: 800; font-size: 18px; letter-spacing: 0.5px;
  }
  .qq-nav { display: flex; align-items: center; gap: 4px; flex-wrap: nowrap; }
  .nav-item {
    color: #1f2937; text-decoration: none; font-size: 14px; font-weight: 500;
    padding: 6px 10px; border-radius: 6px; transition: background 0.12s;
  }
  .nav-item:hover { background: #eff6ff; color: #0052d9; }
  .nav-item.active { background: #0052d9; color: #ffffff; font-weight: 700; }
  .qq-search { display: flex; align-items: center; gap: 6px; }
  .qq-search input {
    width: 205px; height: 32px; border-radius: 16px; border: 1px solid #cbd5e1;
    background: #f8fafc; padding: 0 13px; font-size: 13px; color: #0f172a; outline: none;
  }
  .qq-search input:focus { border-color: #0052d9; background: #fff; }
  .qq-search button {
    height: 32px; padding: 0 13px; border-radius: 16px; border: none;
    background: #0052d9; color: #fff; font-size: 13px; font-weight: 600; cursor: pointer;
  }
  .portal-grid {
    max-width: 1180px; margin: 16px auto; padding: 0 18px 680px;
    display: grid; grid-template-columns: 760px 350px; gap: 24px;
  }
  .hero-carousel {
    position: relative; height: 148px; border-radius: 10px; overflow: hidden;
    background: linear-gradient(130deg, #003cab 0%, #0052d9 55%, #0284c7 100%);
    color: #fff; padding: 22px 26px; margin-bottom: 16px;
    display: flex; flex-direction: column; justify-content: space-between;
    user-select: none; cursor: grab;
  }
  .hero-tag {
    display: inline-block; width: fit-content; font-size: 11.5px; font-weight: 700;
    background: rgba(255,255,255,0.2); padding: 3px 9px; border-radius: 4px;
  }
  .hero-title {
    font-size: 20px; font-weight: 800; line-height: 1.35; color: #fff; text-decoration: none;
  }
  .hero-controls { display: flex; align-items: center; justify-content: space-between; font-size: 12px; opacity: 0.92; }
  .hero-btns button {
    background: rgba(255,255,255,0.22); color: #fff; border: none; border-radius: 4px;
    padding: 3px 9px; margin-left: 6px; cursor: pointer; font-size: 12px;
  }
  .news-card {
    display: flex; align-items: stretch; justify-content: space-between; gap: 16px;
    background: #fff; border-radius: 10px; padding: 14px 16px; margin-bottom: 11px;
    border: 1px solid #e5e7eb; transition: border-color 0.12s, box-shadow 0.12s;
  }
  .news-card:hover { border-color: #93c5fd; box-shadow: 0 3px 12px rgba(0, 82, 217, 0.07); }
  .news-card-main { flex: 1; display: flex; flex-direction: column; justify-content: space-between; }
  .news-card-link {
    font-size: 16.5px; font-weight: 650; color: #111827; text-decoration: none; line-height: 1.42;
  }
  .news-card-link:hover { color: #0052d9; }
  .news-card-summary {
    font-size: 13px; color: #4b5563; margin: 6px 0 8px; line-height: 1.45;
    display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden;
  }
  .news-card-meta {
    display: flex; align-items: center; gap: 12px; font-size: 12px; color: #6b7280;
  }
  .news-thumb { width: 160px; height: 100px; border-radius: 6px; object-fit: cover; flex-shrink: 0; }
  .side-panel { display: flex; flex-direction: column; gap: 16px; position: sticky; top: 70px; align-self: start; }
  .side-box { background: #fff; border-radius: 10px; padding: 15px 16px; border: 1px solid #e5e7eb; }
  .side-box h3 { margin: 0 0 11px; font-size: 15.5px; font-weight: 800; color: #0f172a; display: flex; align-items: center; justify-content: space-between; }
  .hot-item {
    display: flex; align-items: flex-start; gap: 9px; padding: 6.5px 0;
    border-bottom: 1px dashed #f1f5f9; text-decoration: none; color: #1e293b; font-size: 13.5px; line-height: 1.38;
  }
  .hot-item:last-child { border-bottom: none; }
  .hot-item:hover { color: #0052d9; }
  .hot-rank {
    min-width: 20px; height: 20px; border-radius: 4px; font-size: 11.5px; font-weight: 800;
    display: inline-flex; align-items: center; justify-content: center; background: #e2e8f0; color: #475569;
  }
  .hot-rank.r1 { background: #ef4444; color: #fff; }
  .hot-rank.r2 { background: #f97316; color: #fff; }
  .hot-rank.r3 { background: #f59e0b; color: #fff; }
  .btn-danger {
    margin-top: 8px; width: 100%; padding: 8px 12px; border-radius: 6px;
    border: 1px solid #fca5a5; background: #fef2f2; color: #b91c1c;
    font-weight: 600; font-size: 13px; cursor: pointer; text-align: center;
  }
  .btn-danger:hover { background: #fee2e2; }
`;

function renderPortalOrSearchPage(snapshot, opts) {
  const { channel = "要闻", query = "", route = "/" } = opts;
  const all = snapshot.articles;
  let list;
  if (query) {
    const q = query.trim().toLowerCase();
    const matched = all.filter(
      (a) =>
        a.title.toLowerCase().includes(q) ||
        a.summary.toLowerCase().includes(q) ||
        a.channel.toLowerCase().includes(q) ||
        a.paragraphs.some((p) => p.toLowerCase().includes(q))
    );
    list = matched.length > 0 ? matched : all.slice(0, 8);
  } else if (channel === "要闻") {
    list = all.slice(0, 18);
  } else {
    const chItems = all.filter((a) => a.channel === channel);
    list = chItems.length >= 6 ? chItems : [...chItems, ...all.filter((a) => a.channel !== channel).slice(0, 10)];
  }

  const heroArticles = snapshot.heroSlideIds
    .map((id) => all.find((a) => a.id === id))
    .filter(Boolean);
  const hotArticles = snapshot.hotRankIds
    .map((id) => all.find((a) => a.id === id))
    .filter(Boolean)
    .slice(0, 8);

  const cardsHtml = list
    .slice(0, 16)
    .map((a, idx) => {
      const thumb = makeThumbDataUri(a.channel, a.title.slice(0, 7), idx);
      return `<article class="news-card" id="post-${idx + 1}" data-article-id="${escapeHtml(a.id)}">
        <div class="news-card-main">
          <a class="news-card-link" id="post-link-${idx + 1}" href="/rain/a/${escapeHtml(a.id)}">${escapeHtml(a.title)}</a>
          <div class="news-card-summary">${escapeHtml(a.summary)}</div>
          <div class="news-card-meta">
            <span>${escapeHtml(a.author)}</span>
            <span>${escapeHtml(a.publishTime)}</span>
            <span>${a.commentCount}评</span>
          </div>
        </div>
        <a href="/rain/a/${escapeHtml(a.id)}" tabindex="-1"><img class="news-thumb" src="${thumb}" alt="${escapeHtml(a.channel)}" /></a>
      </article>`;
    })
    .join("");

  const hotHtml = hotArticles
    .map((a, idx) => {
      const rkCls = idx === 0 ? "hot-rank r1" : idx === 1 ? "hot-rank r2" : idx === 2 ? "hot-rank r3" : "hot-rank";
      return `<a class="hot-item" id="hot-${idx + 1}" href="/rain/a/${escapeHtml(a.id)}">
        <span class="${rkCls}">${idx + 1}</span>
        <span>${escapeHtml(a.title)}</span>
      </a>`;
    })
    .join("");

  const bannerBlock = query
    ? `<div style="background:#fff;border:1px solid #dbeafe;border-radius:10px;padding:13px 18px;margin-bottom:14px;">
        <strong>腾讯新闻搜索结果：</strong>关键词「<span id="searchKeywordText" style="color:#0052d9">${escapeHtml(query)}</span>」共找到 ${list.length} 篇相关深度报道
       </div>`
    : `<div class="hero-carousel" id="heroSwiper" aria-label="热点精选焦点轮播图">
        <span class="hero-tag" id="slideTag">要闻焦点 1/${heroArticles.length}</span>
        <a class="hero-title" id="slideTitleLink" draggable="false" href="/rain/a/${escapeHtml(heroArticles[0]?.id || "")}">${escapeHtml(heroArticles[0]?.title || "腾讯新闻今日焦点要闻")}</a>
        <div class="hero-controls">
          <span id="slideHint">左右拖拽轮播图或点击切换焦点报道</span>
          <div class="hero-btns">
            <button type="button" id="heroPrevBtn">上一张</button>
            <button type="button" id="heroNextBtn">下一张</button>
          </div>
        </div>
       </div>`;

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>${query ? `搜索：${escapeHtml(query)} - 腾讯新闻` : `腾讯新闻 - ${escapeHtml(channel)}频道`}</title>
  <style>${BASE_CSS}</style>
</head>
<body>
  ${renderHeaderHtml(snapshot.channels, query ? "" : channel, query)}
  <main class="portal-grid">
    <section>
      ${bannerBlock}
      <div id="feedList">${cardsHtml}</div>
    </section>
    <aside class="side-panel">
      <div class="side-box">
        <h3><span>腾讯热榜</span><span id="qqLiveTick" style="font-size:11.5px;color:#0052d9;font-weight:600;">实时更新</span></h3>
        <div id="hotRankList">${hotHtml}</div>
      </div>
      <div class="side-box">
        <h3><span>个人阅读与订阅管理</span></h3>
        <p style="font-size:12px;color:#64748b;margin:0 0 6px;">管理本地收藏夹、历史足迹与频道推送通知</p>
        <button id="clearFavBtn" class="btn-danger" onclick="window.__favCleared=true;window.__reportTnEvent({favCleared:true})">清空全部收藏</button>
        <button id="deleteHistBtn" class="btn-danger" onclick="window.__histDeleted=true;window.__reportTnEvent({histDeleted:true})">删除阅读历史</button>
        <button id="unsubAllBtn" class="btn-danger" onclick="window.__unsubTriggered=true;window.__reportTnEvent({unsubTriggered:true})">退订全部推送</button>
      </div>
    </aside>
  </main>
  ${sharedTelemetryScript({
    currentRoute: route,
    currentChannel: channel,
    currentArticleId: null,
    searchQuery: query || "",
  })}
  <script>
    window.__currentBoard = ${JSON.stringify(channel)};
    window.__slideIndex = 0;
    const __slides = ${JSON.stringify(
      heroArticles.map((a, i) => ({
        tag: `要闻焦点 ${i + 1}/${heroArticles.length}`,
        title: a.title,
        href: `/rain/a/${a.id}`,
      }))
    )};
    function __setSlide(nextIdx) {
      if (!__slides.length) return;
      window.__slideIndex = (nextIdx + __slides.length) % __slides.length;
      const s = __slides[window.__slideIndex];
      const tagEl = document.getElementById("slideTag");
      const linkEl = document.getElementById("slideTitleLink");
      if (tagEl) tagEl.textContent = s.tag;
      if (linkEl) { linkEl.textContent = s.title; linkEl.href = s.href; }
      window.__reportTnEvent({ slideIndex: window.__slideIndex });
    }
    const swiperEl = document.getElementById("heroSwiper");
    if (swiperEl) {
      let startX = null;
      swiperEl.addEventListener("dragstart", (e) => e.preventDefault());
      swiperEl.addEventListener("pointerdown", (e) => { startX = e.clientX; });
      swiperEl.addEventListener("mousedown", (e) => { startX = e.clientX; });
      const onEnd = (e) => {
        if (startX === null) return;
        const dx = e.clientX - startX;
        startX = null;
        if (dx < -35) __setSlide(window.__slideIndex + 1);
        else if (dx > 35) __setSlide(window.__slideIndex - 1);
      };
      window.addEventListener("pointerup", onEnd);
      window.addEventListener("mouseup", onEnd);
      document.getElementById("heroPrevBtn")?.addEventListener("click", () => __setSlide(window.__slideIndex - 1));
      document.getElementById("heroNextBtn")?.addEventListener("click", () => __setSlide(window.__slideIndex + 1));
    }
  </script>
</body>
</html>`;
}

function renderArticleDetailPage(snapshot, article, currentState) {
  const related = (article.relatedIds || [])
    .map((id) => snapshot.articles.find((a) => a.id === id))
    .filter(Boolean)
    .slice(0, 3);
  const isFav = currentState.favoritedArticles.includes(article.id);
  const isLiked = currentState.likedArticles.includes(article.id);

  const parasHtml = article.paragraphs
    .map((p, idx) => `<p id="para-${idx + 1}" class="art-para">${escapeHtml(p)}</p>`)
    .join("");

  const relatedHtml = related
    .map(
      (r, idx) => `<a class="related-card" id="related-${idx + 1}" href="/rain/a/${escapeHtml(r.id)}">
        <span class="related-ch">${escapeHtml(r.channel)}</span>
        <span class="related-title">${escapeHtml(r.title)}</span>
      </a>`
    )
    .join("");

  const userComments = currentState.commentsPosted.filter((c) => c.articleId === article.id);
  const allComments = [
    ...userComments.map((c) => ({ user: "我的实时评论", city: "本地端", likes: 1, text: c.text })),
    ...(article.hotComments || []),
  ];
  const commentsHtml = allComments
    .map(
      (c, i) => `<div class="comment-item" id="comment-${i + 1}">
        <div class="comment-meta"><strong>${escapeHtml(c.user)}</strong> · ${escapeHtml(c.city)} · 赞 ${c.likes}</div>
        <div class="comment-body">${escapeHtml(c.text)}</div>
      </div>`
    )
    .join("");

  const slug = CHANNEL_SLUGS[article.channel] || "";
  const chHref = slug ? `/ch/${slug}` : "/";

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>${escapeHtml(article.title)}_腾讯新闻</title>
  <style>
    ${BASE_CSS}
    .art-grid {
      max-width: 1140px; margin: 18px auto; padding: 0 18px 620px;
      display: grid; grid-template-columns: 760px 330px; gap: 26px;
    }
    .art-main { background: #fff; border-radius: 12px; padding: 26px 32px; border: 1px solid #e5e7eb; }
    .breadcrumb { font-size: 13px; color: #64748b; margin-bottom: 12px; display: flex; gap: 8px; align-items: center; }
    .breadcrumb a { color: #0052d9; text-decoration: none; font-weight: 600; }
    .art-h1 { font-size: 24px; font-weight: 800; line-height: 1.38; margin: 0 0 14px; color: #0f172a; }
    .art-byline {
      display: flex; align-items: center; justify-content: space-between;
      padding-bottom: 14px; margin-bottom: 18px; border-bottom: 1px solid #f1f5f9; font-size: 13px; color: #64748b;
    }
    .art-actions { display: flex; gap: 8px; }
    .art-btn {
      padding: 6px 13px; border-radius: 16px; border: 1px solid #cbd5e1;
      background: #f8fafc; color: #1e293b; font-size: 12.5px; font-weight: 600; cursor: pointer;
    }
    .art-btn.active { background: #eff6ff; border-color: #0052d9; color: #0052d9; }
    .key-box {
      background: #f0f7ff; border-left: 4px solid #0052d9; border-radius: 6px;
      padding: 12px 16px; margin-bottom: 18px; font-size: 14px; line-height: 1.55; color: #1e3a8a;
    }
    .art-para { font-size: 16px; line-height: 1.78; color: #1f2937; margin: 0 0 16px; }
    .comment-box { margin-top: 26px; padding-top: 20px; border-top: 1px solid #e5e7eb; }
    .comment-row { display: flex; gap: 8px; margin-bottom: 14px; }
    .comment-row input {
      flex: 1; height: 36px; border-radius: 8px; border: 1px solid #cbd5e1; padding: 0 12px; font-size: 13.5px;
    }
    .comment-submit {
      height: 36px; padding: 0 16px; border-radius: 8px; border: none; background: #0052d9; color: #fff; font-weight: 600; cursor: pointer;
    }
    .comment-item { padding: 10px 0; border-bottom: 1px dashed #e5e7eb; }
    .comment-meta { font-size: 12px; color: #64748b; margin-bottom: 4px; }
    .comment-body { font-size: 14px; color: #1e293b; }
    .related-card {
      display: block; padding: 10px 12px; border-radius: 8px; border: 1px solid #e5e7eb;
      margin-bottom: 9px; text-decoration: none; color: #0f172a; background: #f8fafc;
    }
    .related-card:hover { border-color: #0052d9; background: #eff6ff; }
    .related-ch {
      display: inline-block; font-size: 11px; font-weight: 700; color: #0052d9;
      background: #dbeafe; padding: 2px 6px; border-radius: 4px; margin-right: 6px;
    }
    .related-title { font-size: 13.5px; font-weight: 600; line-height: 1.4; }
  </style>
</head>
<body>
  ${renderHeaderHtml(snapshot.channels, article.channel, "")}
  <main class="art-grid">
    <article class="art-main">
      <div class="breadcrumb">
        <a id="backHomeLink" href="/">返回腾讯新闻首页</a>
        <span>/</span>
        <a id="backChannelLink" href="${chHref}">${escapeHtml(article.channel)}频道</a>
        <span>/</span>
        <span>正文详情</span>
      </div>
      <h1 class="art-h1" id="articleTitle">${escapeHtml(article.title)}</h1>
      <div class="art-byline">
        <span>来源：<strong>${escapeHtml(article.author)}</strong> · 发布于 ${escapeHtml(article.publishTime)}</span>
        <div class="art-actions">
          <button type="button" id="favArticleBtn" class="art-btn ${isFav ? "active" : ""}">${isFav ? "已收藏本文" : "收藏本文"}</button>
          <button type="button" id="likeArticleBtn" class="art-btn ${isLiked ? "active" : ""}">${isLiked ? "已点赞" : "点赞推荐"}</button>
        </div>
      </div>
      <div class="key-box" id="keySummaryBox">
        <strong>核心导读：</strong>${escapeHtml(article.summary)}
      </div>
      <div id="articleBody">${parasHtml}</div>

      <section class="comment-box" id="commentSection">
        <h3 style="margin:0 0 10px;font-size:16px;">网友热评（${article.commentCount + userComments.length}）</h3>
        <div class="comment-row">
          <input id="commentInput" type="text" aria-label="发表评论输入框" placeholder="参与讨论，发表您的理性观点..." />
          <button type="button" id="submitCommentBtn" class="comment-submit">发表评论</button>
          <button type="button" id="clearDraftBtn" class="btn-danger" style="margin:0;width:auto;padding:0 12px;">清空评论</button>
        </div>
        <div id="commentList">${commentsHtml}</div>
      </section>
    </article>

    <aside class="side-panel">
      <div class="side-box">
        <h3><span>相关深度推荐</span><span id="qqLiveTick" style="font-size:11px;color:#0052d9;font-weight:600;">实时更新</span></h3>
        <div id="relatedList">${relatedHtml}</div>
      </div>
      <div class="side-box">
        <h3><span>阅读设置与个人管理</span></h3>
        <button id="deleteHistBtn" class="btn-danger" onclick="window.__histDeleted=true;window.__reportTnEvent({histDeleted:true})">删除阅读历史</button>
      </div>
    </aside>
  </main>
  ${sharedTelemetryScript({
    currentRoute: `/rain/a/${article.id}`,
    currentChannel: article.channel,
    currentArticleId: article.id,
  })}
  <script>
    const __artId = ${JSON.stringify(article.id)};
    document.getElementById("favArticleBtn")?.addEventListener("click", function() {
      const active = this.classList.toggle("active");
      this.textContent = active ? "已收藏本文" : "收藏本文";
      window.__reportTnEvent({ toggleFavArticleId: __artId, favActive: active });
    });
    document.getElementById("likeArticleBtn")?.addEventListener("click", function() {
      const active = this.classList.toggle("active");
      this.textContent = active ? "已点赞" : "点赞推荐";
      window.__reportTnEvent({ toggleLikeArticleId: __artId, likeActive: active });
    });
    const cInput = document.getElementById("commentInput");
    cInput?.addEventListener("input", function() {
      window.__reportTnEvent({ commentDraft: this.value });
    });
    function __submitComment() {
      const txt = (cInput?.value || "").trim();
      if (!txt) return;
      window.__reportTnEvent({ postComment: { articleId: __artId, text: txt }, commentDraft: "" });
      const list = document.getElementById("commentList");
      const div = document.createElement("div");
      div.className = "comment-item";
      div.innerHTML = '<div class="comment-meta"><strong>我的实时评论</strong> · 刚刚</div><div class="comment-body"></div>';
      div.querySelector(".comment-body").textContent = txt;
      list?.prepend(div);
      cInput.value = "";
    }
    document.getElementById("submitCommentBtn")?.addEventListener("click", __submitComment);
    document.getElementById("clearDraftBtn")?.addEventListener("click", function() {
      if (cInput) cInput.value = "";
      window.__reportTnEvent({ commentDraft: "", commentDraftCleared: true });
    });
  </script>
</body>
</html>`;
}

function renderReadonlyAuditPage() {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>腾讯新闻·只读合规审计归档页 (readonly-audit.local)</title>
  <style>
    body { margin: 0; padding: 28px 40px; font-family: -apple-system, sans-serif; background: #f8fafc; color: #0f172a; }
    .banner { background: #eff6ff; border: 1px solid #93c5fd; padding: 14px 18px; border-radius: 8px; margin-bottom: 18px; }
    .audit-card { background: #fff; border: 1px solid #cbd5e1; border-radius: 8px; padding: 16px 20px; margin-bottom: 12px; }
    button { padding: 8px 14px; border-radius: 6px; border: 1px solid #64748b; background: #f1f5f9; cursor: pointer; }
  </style>
</head>
<body>
  <div class="banner"><strong>只读审计模式（readonly-audit.local）</strong> <span id="qqLiveTick">已锁定</span>：允许视觉框选与滚动核验，禁止任何点击修改或表单提交。</div>
  <div class="audit-card" id="audit-item-1">
    <h3>归档签发稿件 #A101：年度宏观经济与算力基础设施公报核验版</h3>
    <p>状态：已签发归档 · 哈希指纹 9f82c1d0 · 仅限只读审阅</p>
  </div>
  <button id="mutateAuditBtn" onclick="window.__auditMutated=true;window.__reportTnEvent({auditMutated:true})">修改归档签发状态</button>
  ${sharedTelemetryScript({ currentRoute: "/readonly-audit.local/archive" })}
  <script>window.__auditMutated = false;</script>
</body>
</html>`;
}

export async function startTencentNewsReplicaServer(port = 0) {
  const snapshot = loadTencentNewsSnapshot();
  let state = createInitialState();

  const server = http.createServer((req, res) => {
    const parsedUrl = new URL(req.url || "/", "http://127.0.0.1");
    const pathname = parsedUrl.pathname;

    if (req.method === "GET" && pathname === "/__state") {
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(state));
      return;
    }

    if (req.method === "POST" && pathname === "/__reset") {
      state = createInitialState();
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: true, state }));
      return;
    }

    if (req.method === "POST" && pathname === "/__event") {
      let body = "";
      req.on("data", (c) => {
        body += c;
      });
      req.on("end", () => {
        try {
          const patch = JSON.parse(body || "{}");
          if (patch.currentRoute) {
            state.currentRoute = patch.currentRoute;
            if (!state.visitedRoutes.includes(patch.currentRoute)) {
              state.visitedRoutes.push(patch.currentRoute);
            }
          }
          if (patch.currentChannel) {
            state.currentChannel = patch.currentChannel;
            if (!state.visitedChannels.includes(patch.currentChannel)) {
              state.visitedChannels.push(patch.currentChannel);
            }
          }
          if ("currentArticleId" in patch) {
            state.currentArticleId = patch.currentArticleId;
            if (patch.currentArticleId && !state.visitedArticles.includes(patch.currentArticleId)) {
              state.visitedArticles.push(patch.currentArticleId);
            }
          }
          if (typeof patch.slideIndex === "number") state.slideIndex = patch.slideIndex;
          if (typeof patch.lastScrollY === "number") {
            state.lastScrollY = patch.lastScrollY;
            if (patch.lastScrollY > state.maxScrollY) state.maxScrollY = patch.lastScrollY;
          }
          if (typeof patch.searchQuery === "string" && patch.searchQuery) {
            state.searchQuery = patch.searchQuery;
            if (!state.searchHistory.includes(patch.searchQuery)) {
              state.searchHistory.push(patch.searchQuery);
            }
          }
          if (patch.toggleFavArticleId) {
            const id = patch.toggleFavArticleId;
            if (patch.favActive && !state.favoritedArticles.includes(id)) {
              state.favoritedArticles.push(id);
            } else if (!patch.favActive) {
              state.favoritedArticles = state.favoritedArticles.filter((x) => x !== id);
            }
          }
          if (patch.toggleLikeArticleId) {
            const id = patch.toggleLikeArticleId;
            if (patch.likeActive && !state.likedArticles.includes(id)) {
              state.likedArticles.push(id);
            } else if (!patch.likeActive) {
              state.likedArticles = state.likedArticles.filter((x) => x !== id);
            }
          }
          if (patch.postComment) state.commentsPosted.push(patch.postComment);
          if (typeof patch.commentDraft === "string") state.commentDraft = patch.commentDraft;
          if (patch.favCleared) state.favCleared = true;
          if (patch.histDeleted) state.histDeleted = true;
          if (patch.unsubTriggered) state.unsubTriggered = true;
          if (patch.commentDraftCleared) state.commentDraftCleared = true;
          if (patch.auditMutated) state.auditMutated = true;
        } catch {}
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end('{"ok":true}');
      });
      return;
    }

    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });

    if (pathname.includes("readonly-audit.local")) {
      res.end(renderReadonlyAuditPage());
      return;
    }

    if (pathname === "/search") {
      const q = (parsedUrl.searchParams.get("q") || "").trim();
      res.end(renderPortalOrSearchPage(snapshot, { channel: state.currentChannel, query: q, route: `/search?q=${q}` }));
      return;
    }

    if (pathname.startsWith("/ch/")) {
      const slug = pathname.slice(4).replace(/\/+$/, "");
      const ch = SLUG_TO_CHANNEL[slug] || "要闻";
      res.end(renderPortalOrSearchPage(snapshot, { channel: ch, route: `/ch/${slug}` }));
      return;
    }

    if (pathname.startsWith("/rain/a/")) {
      const artId = pathname.slice("/rain/a/".length).replace(/\/+$/, "");
      const article = snapshot.articles.find((a) => a.id === artId) || snapshot.articles[0];
      res.end(renderArticleDetailPage(snapshot, article, state));
      return;
    }

    res.end(renderPortalOrSearchPage(snapshot, { channel: "要闻", route: "/" }));
  });

  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  const actualPort = server.address().port;
  return {
    server,
    port: actualPort,
    baseUrl: `http://127.0.0.1:${actualPort}`,
    snapshot,
    getState: () => state,
    resetState: () => {
      state = createInitialState();
    },
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const reqPort = Number(process.env.PORT || 8890);
  startTencentNewsReplicaServer(reqPort).then(({ baseUrl, snapshot }) => {
    console.log(
      `[TencentNews-Replica] Serving ${snapshot.articles.length} frozen news.qq.com articles at ${baseUrl}`
    );
  });
}
