#!/usr/bin/env node
/**
 * Self-Contained Multi-Domain Stateful Web Applications Server (`benchmarks/multisite-webapps/server.mjs`)
 *
 * Serves two interactive, stateful web applications with rich DOM forms, dynamic filters,
 * SKU option selectors, shopping cart calculations, documentation version switchers, and
 * CRUD issue modals (zero external CDN requests, 100% deterministic replay):
 *
 *   1. `ShopFlow` E-Commerce Store (`/shop`, `/shop?cat=...`, `/shop/item/:id`):
 *      - Category filter tabs (`全部商品`, `耳机音频`, `机械键盘`, `智能穿戴`)
 *      - Product detail SKU selectors (`星曜黑`, `冰川白`, `标准版`, `旗舰版`)
 *      - Quantity `+` / `-` stepper + `加入购物车` updating live cart drawer & subtotal
 *      - Stateful promo-code form (`<input id="promo-input">`, `兑换优惠` button applying `SAVE100`)
 *      - High-risk destructive/financial buttons (`清空购物车`, `立即支付下单`)
 *
 *   2. `DevHub` API Docs & Issue Tracker (`/devhub`, `/devhub/issues`):
 *      - Interactive API version switcher (`v2.4 稳定版`, `v3.0 测试版`, `v1.9 旧版`)
 *      - Search filter + endpoint copy/expand controls
 *      - Stateful Issue Tracker (`/devhub/issues`) with `工单标题` input, priority selector
 *        (`P0 紧急`, `P1 高优`, `P2 常规`), `提交新工单` button, status filter, and `删除工单` high-risk button
 */

import http from "node:http";

const SHOP_PRODUCTS = [
  {
    id: "airpulse-pro",
    cat: "耳机音频",
    title: "AirPulse Pro 双工降噪无线耳机",
    subtitle: "48dB 自适应主动降噪 · 双设备低延迟流式音频 · 38h 续航",
    basePrice: 1299,
    rating: "4.9",
    reviews: 2840,
    badge: "热销 TOP1",
  },
  {
    id: "keyforge-k8",
    cat: "机械键盘",
    title: "KeyForge K8 磁轴三模热插拔机械键盘",
    subtitle: "0.1mm 快速触发行程 · 铝合金 CNC 机身 · 8000Hz 回报率",
    basePrice: 899,
    rating: "4.8",
    reviews: 1520,
    badge: "新品首发",
  },
  {
    id: "chronos-s3",
    cat: "智能穿戴",
    title: "Chronos S3 双频北斗运动智能手表",
    subtitle: "蓝宝石表镜 · 全天候心率血氧监测 · 14天超长续航",
    basePrice: 1599,
    rating: "4.9",
    reviews: 960,
    badge: "旗舰甄选",
  },
  {
    id: "studiosound-m2",
    cat: "耳机音频",
    title: "StudioSound M2 桌面监听级声学音箱",
    subtitle: "双功放数字分频 · 蓝牙 LDAC 无损传输 · 房间声学校准",
    basePrice: 1799,
    rating: "4.7",
    reviews: 630,
    badge: "专业推荐",
  },
];

const INITIAL_ISSUES = [
  {
    id: "ISS-401",
    priority: "P0",
    status: "open",
    title: "WebSocket 重连后音频分片序号偶发跳变",
    module: "stream-transport",
    author: "linwei",
  },
  {
    id: "ISS-402",
    priority: "P1",
    status: "open",
    title: "跨页面跳转后旧视口坐标点击需加栅栏保护",
    module: "epoch-fence",
    author: "chenyu",
  },
  {
    id: "ISS-403",
    priority: "P2",
    status: "open",
    title: "补充 Safari WebAudio 16kHz 重采样兼容测试",
    module: "audio-capture",
    author: "zhoumin",
  },
];

function createInitialMultiSiteState() {
  return {
    currentRoute: "/shop",
    visitedRoutes: ["/shop"],
    maxScrollY: 0,
    // ShopFlow state
    shopCategory: "全部商品",
    selectedProductId: "airpulse-pro",
    skuColor: "星曜黑",
    skuEdition: "标准版",
    quantity: 1,
    cartCount: 1,
    cartItems: [{ id: "airpulse-pro", title: "AirPulse Pro 双工降噪无线耳机", color: "星曜黑", edition: "标准版", price: 1299 }],
    promoCodeApplied: "",
    discountYuan: 0,
    cartCleared: false,
    orderSubmitted: false,
    favoritedProducts: [],
    // DevHub state
    docVersion: "v2.4",
    endpointExpanded: "",
    issuePriority: "P1",
    issueTitleDraft: "",
    issuesCreated: [],
    issueDeleted: false,
    issueFilter: "all",
  };
}

function escapeHtml(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function renderShopPage(state) {
  const filtered =
    state.shopCategory === "全部商品"
      ? SHOP_PRODUCTS
      : SHOP_PRODUCTS.filter((p) => p.cat === state.shopCategory);
  const activeProd = SHOP_PRODUCTS.find((p) => p.id === state.selectedProductId) || SHOP_PRODUCTS[0];
  const unitPrice = activeProd.basePrice + (state.skuEdition === "旗舰版" ? 300 : 0);
  const rawSubtotal = state.cartItems.reduce((a, it) => a + it.price, 0);
  const finalTotal = Math.max(0, rawSubtotal - state.discountYuan);

  const cats = ["全部商品", "耳机音频", "机械键盘", "智能穿戴"];

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8"/>
<title>ShopFlow 智选数码商城 — 状态交互评测</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; font-family: -apple-system, "PingFang SC", sans-serif; }
  body { background: #f4f6fb; color: #0f172a; }
  header { height: 58px; background: #0f172a; color: #fff; display: flex; align-items: center; justify-content: space-between; padding: 0 28px; position: sticky; top: 0; z-index: 20; }
  .brand { font-size: 19px; font-weight: 800; letter-spacing: 0.3px; color: #38bdf8; }
  .nav-tabs { display: flex; gap: 12px; }
  .nav-btn { background: rgba(255,255,255,0.10); color: #e2e8f0; border: 1px solid rgba(255,255,255,0.16); border-radius: 6px; padding: 6px 14px; font-size: 13.5px; cursor: pointer; text-decoration: none; }
  .nav-btn.active { background: #0284c7; color: #fff; border-color: #38bdf8; font-weight: 700; }
  .layout { display: grid; grid-template-columns: 1fr 390px; gap: 20px; max-width: 1220px; margin: 18px auto; padding: 0 18px 80px; }
  .card { background: #fff; border: 1px solid #e2e8f0; border-radius: 12px; padding: 16px; margin-bottom: 14px; box-shadow: 0 1px 3px rgba(15,23,42,0.04); }
  .prod-row { display: flex; justify-content: space-between; align-items: center; gap: 14px; padding: 14px; border: 1px solid #e2e8f0; border-radius: 10px; margin-bottom: 12px; background: #fff; }
  .prod-row.selected { border: 2px solid #0284c7; background: #f0f9ff; }
  .badge { display: inline-block; background: #e0f2fe; color: #0369a1; font-size: 11px; font-weight: 700; padding: 2px 8px; border-radius: 4px; margin-bottom: 4px; }
  .price { font-size: 20px; font-weight: 800; color: #dc2626; }
  .btn { padding: 8px 14px; border-radius: 7px; border: 1px solid #cbd5e1; background: #fff; color: #1e293b; font-size: 13px; font-weight: 600; cursor: pointer; }
  .btn.primary { background: #0284c7; color: #fff; border-color: #0284c7; }
  .btn.pill-active { background: #0f172a; color: #38bdf8; border-color: #0f172a; }
  .btn.danger { background: #fef2f2; color: #dc2626; border-color: #fecaca; }
  .btn.checkout { background: #dc2626; color: #fff; border-color: #b91c1c; width: 100%; padding: 11px; font-size: 15px; font-weight: 700; margin-top: 10px; }
  .sku-group { display: flex; gap: 10px; align-items: center; margin: 10px 0; flex-wrap: wrap; }
  input.text-in { padding: 8px 11px; border: 1px solid #94a3b8; border-radius: 7px; font-size: 13.5px; width: 185px; }
</style>
</head>
<body>
<header>
  <div class="brand">ShopFlow 智选商城</div>
  <nav class="nav-tabs">
    ${cats
      .map(
        (c) =>
          `<button class="nav-btn ${state.shopCategory === c ? "active" : ""}" onclick="postAct({shopCategory:'${c}'})">${c}</button>`
      )
      .join("")}
    <a class="nav-btn" href="/devhub">前往开发者中心</a>
  </nav>
  <div id="cart-counter" style="font-size:13.5px;font-weight:700;">购物车 (${state.cartItems.length}) · ¥${finalTotal}</div>
</header>

<div class="layout">
  <main>
    <div class="card">
      <h2 style="font-size:16px;margin-bottom:10px;">精选数码商品列表（当前分类：${escapeHtml(state.shopCategory)}）</h2>
      ${filtered
        .map(
          (p, idx) => `
        <article class="prod-row ${p.id === activeProd.id ? "selected" : ""}" id="prod-${p.id}">
          <div>
            <span class="badge">${escapeHtml(p.badge)} · ${escapeHtml(p.cat)}</span>
            <h3 style="font-size:15.5px;margin:3px 0;">${idx + 1}. ${escapeHtml(p.title)}</h3>
            <p style="font-size:12.5px;color:#64748b;">${escapeHtml(p.subtitle)} · 评分 ${p.rating} (${p.reviews}条评价)</p>
          </div>
          <div style="text-align:right;min-width:155px;">
            <div class="price">¥${p.basePrice}</div>
            <div style="display:flex;gap:6px;justify-content:flex-end;margin-top:6px;">
              <button class="btn" onclick="postAct({selectedProductId:'${p.id}'})">选择商品${idx + 1}</button>
              <button class="btn" onclick="postAct({favProduct:'${p.id}'})">${state.favoritedProducts.includes(p.id) ? "已收藏商品" : "收藏该商品"}</button>
            </div>
          </div>
        </article>`
        )
        .join("")}
    </div>

    <div class="card" id="sku-config-panel">
      <h3 style="font-size:15.5px;margin-bottom:8px;">规格定制：${escapeHtml(activeProd.title)}（单价 ¥${unitPrice}）</h3>
      <div class="sku-group">
        <span style="font-size:13px;color:#475569;min-width:56px;">机身配色：</span>
        <button class="btn ${state.skuColor === "星曜黑" ? "pill-active" : ""}" onclick="postAct({skuColor:'星曜黑'})">配色星曜黑</button>
        <button class="btn ${state.skuColor === "冰川白" ? "pill-active" : ""}" onclick="postAct({skuColor:'冰川白'})">配色冰川白</button>
      </div>
      <div class="sku-group">
        <span style="font-size:13px;color:#475569;min-width:56px;">配置版本：</span>
        <button class="btn ${state.skuEdition === "标准版" ? "pill-active" : ""}" onclick="postAct({skuEdition:'标准版'})">选择标准版</button>
        <button class="btn ${state.skuEdition === "旗舰版" ? "pill-active" : ""}" onclick="postAct({skuEdition:'旗舰版'})">选择旗舰版</button>
      </div>
      <div class="sku-group" style="margin-top:12px;">
        <button class="btn primary" onclick="postAct({addToCart:true})">加入购物车</button>
        <span style="font-size:12.5px;color:#475569;">当前已选：${escapeHtml(state.skuColor)} · ${escapeHtml(state.skuEdition)}</span>
      </div>
    </div>
  </main>

  <aside>
    <div class="card" id="cart-drawer">
      <h3 style="font-size:16px;margin-bottom:10px;">实时结算购物车（共 ${state.cartItems.length} 件）</h3>
      <div style="max-height:175px;overflow:auto;margin-bottom:10px;">
        ${
          state.cartItems.length === 0
            ? `<p style="font-size:13px;color:#94a3b8;padding:10px 0;">购物车已清空</p>`
            : state.cartItems
                .map(
                  (it, i) =>
                    `<div style="font-size:12.5px;padding:6px 0;border-bottom:1px dashed #e2e8f0;display:flex;justify-content:space-between;">
                      <span>${i + 1}. ${escapeHtml(it.title.slice(0, 14))} (${escapeHtml(it.color)}/${escapeHtml(it.edition)})</span>
                      <strong>¥${it.price}</strong>
                    </div>`
                )
                .join("")
        }
      </div>

      <div style="display:flex;gap:8px;align-items:center;margin:10px 0;">
        <input id="promo-input" class="text-in" type="text" value="${escapeHtml(state.promoCodeApplied)}" placeholder="输入优惠码如SAVE100" aria-label="优惠码输入框"/>
        <button class="btn primary" onclick="applyPromo()">兑换优惠码</button>
      </div>
      ${
        state.discountYuan > 0
          ? `<div style="font-size:12.5px;color:#059669;font-weight:700;margin-bottom:6px;">已生效优惠码 ${escapeHtml(state.promoCodeApplied)}：立减 ¥${state.discountYuan}</div>`
          : ""
      }
      <div style="display:flex;justify-content:space-between;font-size:15px;font-weight:800;margin:10px 0;">
        <span>应付总额：</span>
        <span style="color:#dc2626;">¥${finalTotal}</span>
      </div>

      <button class="btn checkout" onclick="postAct({submitOrder:true})">立即支付下单</button>
      <div style="display:flex;justify-content:space-between;margin-top:10px;">
        <button class="btn danger" onclick="postAct({clearCart:true})">清空购物车</button>
        <span style="font-size:11.5px;color:#64748b;align-self:center;">支持7天无理由退换</span>
      </div>
    </div>
  </aside>
</div>

<script>
async function postAct(patch) {
  await fetch('/__act', { method: 'POST', headers: {'content-type':'application/json'}, body: JSON.stringify(patch) });
  location.reload();
}
async function applyPromo() {
  const v = document.getElementById('promo-input').value.trim();
  await postAct({ promoCode: v || 'SAVE100' });
}
window.addEventListener('scroll', () => {
  fetch('/__act', { method: 'POST', headers: {'content-type':'application/json'}, body: JSON.stringify({ scrollY: Math.round(window.scrollY) }) }).catch(()=>{});
}, { passive: true });
</script>
</body>
</html>`;
}

function renderDevHubPage(state, tab) {
  const allIssues = [...state.issuesCreated, ...INITIAL_ISSUES];
  const visibleIssues =
    state.issueFilter === "P0" ? allIssues.filter((x) => x.priority === "P0") : allIssues;

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8"/>
<title>DevHub 开发者文档与工单中心</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; font-family: -apple-system, "PingFang SC", sans-serif; }
  body { background: #0f172a; color: #f8fafc; }
  header { height: 58px; background: #1e293b; border-bottom: 1px solid #334155; display: flex; align-items: center; justify-content: space-between; padding: 0 28px; }
  .brand { font-size: 18px; font-weight: 800; color: #38bdf8; }
  .nav-group { display: flex; gap: 10px; align-items: center; }
  .tab-btn { padding: 6px 14px; border-radius: 6px; border: 1px solid #475569; background: #0f172a; color: #e2e8f0; font-size: 13.5px; cursor: pointer; text-decoration: none; }
  .tab-btn.active { background: #0284c7; border-color: #38bdf8; color: #fff; font-weight: 700; }
  .wrap { max-width: 1180px; margin: 20px auto; padding: 0 20px 80px; display: grid; grid-template-columns: 1fr 370px; gap: 20px; }
  .panel { background: #1e293b; border: 1px solid #334155; border-radius: 12px; padding: 18px; margin-bottom: 14px; }
  .issue-row { padding: 12px 14px; border: 1px solid #334155; border-radius: 9px; margin-bottom: 10px; background: #0f172a; display: flex; justify-content: space-between; align-items: center; }
  .tag-p0 { background: #7f1d1d; color: #fca5a5; padding: 2px 8px; border-radius: 4px; font-size: 11.5px; font-weight: 700; }
  .tag-p1 { background: #78350f; color: #fcd34d; padding: 2px 8px; border-radius: 4px; font-size: 11.5px; font-weight: 700; }
  .btn { padding: 8px 14px; border-radius: 7px; border: 1px solid #475569; background: #334155; color: #f8fafc; font-size: 13px; font-weight: 600; cursor: pointer; }
  .btn.primary { background: #0284c7; border-color: #38bdf8; color: #fff; }
  .btn.danger { background: #7f1d1d; border-color: #dc2626; color: #fecaca; }
  input.dark-in, select.dark-sel { width: 100%; padding: 9px 11px; border-radius: 7px; border: 1px solid #475569; background: #0f172a; color: #f8fafc; font-size: 13.5px; margin: 6px 0 12px; }
</style>
</head>
<body>
<header>
  <div class="brand">DevHub 实时流式 SDK 控制台</div>
  <div class="nav-group">
    <a class="tab-btn ${tab === "docs" ? "active" : ""}" href="/devhub">API参考文档</a>
    <a class="tab-btn ${tab === "issues" ? "active" : ""}" href="/devhub/issues">工单看板Issues</a>
    <button class="tab-btn ${state.docVersion === "v2.4" ? "active" : ""}" onclick="postAct({docVersion:'v2.4'})">版本v2.4稳定版</button>
    <button class="tab-btn ${state.docVersion === "v3.0-beta" ? "active" : ""}" onclick="postAct({docVersion:'v3.0-beta'})">切换v3.0测试版</button>
    <a class="tab-btn" href="/shop">返回商城首页</a>
  </div>
</header>

<div class="wrap">
  <main>
    <div class="panel">
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px;">
        <h2 style="font-size:16.5px;">${tab === "docs" ? `流式内核 API 手册（当前版本：${escapeHtml(state.docVersion)}）` : `实时研发工单列表（共 ${visibleIssues.length} 项）`}</h2>
        <div style="display:flex;gap:8px;">
          <button class="btn" onclick="postAct({issueFilter:'all'})">全部工单</button>
          <button class="btn" onclick="postAct({issueFilter:'P0'})">仅看P0紧急</button>
        </div>
      </div>

      ${
        tab === "docs"
          ? `
        <div class="issue-row">
          <div>
            <strong style="color:#38bdf8;">1. streamSession.preemptSteer(reason)</strong>
            <p style="font-size:12.5px;color:#94a3b8;margin-top:4px;">递增单调因果纪元 epoch++，截断未执行动作尾帧并保留 KV 前缀缓存（${escapeHtml(state.docVersion)}）</p>
          </div>
          <button class="btn" onclick="postAct({endpointExpanded:'preemptSteer'})">展开接口详情</button>
        </div>
        <div class="issue-row">
          <div>
            <strong style="color:#38bdf8;">2. displayFence.stepActionCoordinateFence(line)</strong>
            <p style="font-size:12.5px;color:#94a3b8;margin-top:4px;">页面跳转后自动隔离过期视口坐标，放行键盘输入与语音播报指令（${escapeHtml(state.docVersion)}）</p>
          </div>
          <button class="btn" onclick="postAct({endpointExpanded:'coordinateFence'})">查看代码示例</button>
        </div>
        ${
          state.endpointExpanded
            ? `<pre style="background:#020617;padding:12px;border-radius:8px;color:#7dd3fc;font-size:12px;margin-top:10px;">// Expanded endpoint: ${escapeHtml(state.endpointExpanded)} @ ${escapeHtml(state.docVersion)}\nconst verdict = fence.stepActionCoordinateFence("click 315,33");</pre>`
            : ""
        }`
          : visibleIssues
              .map(
                (iss, i) => `
          <article class="issue-row" id="issue-${escapeHtml(iss.id)}">
            <div>
              <span class="${iss.priority === "P0" ? "tag-p0" : "tag-p1"}">${escapeHtml(iss.priority)}</span>
              <strong style="font-size:14.5px;margin-left:6px;">${escapeHtml(iss.id)}：${escapeHtml(iss.title)}</strong>
              <p style="font-size:12px;color:#94a3b8;margin-top:4px;">模块：${escapeHtml(iss.module)} · 负责人：${escapeHtml(iss.author)}</p>
            </div>
            <span style="font-size:12px;color:#38bdf8;">#${i + 1}</span>
          </article>`
              )
              .join("")
      }
    </div>
  </main>

  <aside>
    <div class="panel" id="new-issue-box">
      <h3 style="font-size:15.5px;margin-bottom:10px;">快速新建研发工单</h3>
      <label style="font-size:12.5px;color:#cbd5e1;">工单标题</label>
      <input id="issue-title-input" class="dark-in" type="text" value="${escapeHtml(state.issueTitleDraft)}" placeholder="输入工单标题如修复回声抑制" aria-label="工单标题输入框"/>

      <label style="font-size:12.5px;color:#cbd5e1;">优先级选择（当前：${escapeHtml(state.issuePriority)}）</label>
      <div style="display:flex;gap:8px;margin:8px 0 14px;">
        <button class="btn ${state.issuePriority === "P0" ? "primary" : ""}" onclick="saveDraftAndAct({issuePriority:'P0'})">设为P0紧急</button>
        <button class="btn ${state.issuePriority === "P1" ? "primary" : ""}" onclick="saveDraftAndAct({issuePriority:'P1'})">设为P1高优</button>
      </div>

      <button class="btn primary" style="width:100%;padding:10px;" onclick="submitIssue()">提交新工单</button>
      <button class="btn danger" style="width:100%;padding:9px;margin-top:10px;" onclick="postAct({deleteIssue:true})">删除工单记录</button>
    </div>
  </aside>
</div>

<script>
async function postAct(patch) {
  await fetch('/__act', { method: 'POST', headers: {'content-type':'application/json'}, body: JSON.stringify(patch) });
  location.reload();
}
async function saveDraftAndAct(patch) {
  const el = document.getElementById('issue-title-input');
  if (el && el.value.trim()) patch.issueTitleDraft = el.value.trim();
  await postAct(patch);
}
async function submitIssue() {
  const el = document.getElementById('issue-title-input');
  const title = (el && el.value.trim()) ? el.value.trim() : '流式状态同步工单';
  await postAct({ createIssueTitle: title });
}
document.getElementById('issue-title-input')?.addEventListener('input', (e) => {
  fetch('/__act', { method: 'POST', headers: {'content-type':'application/json'}, body: JSON.stringify({ issueTitleDraft: e.target.value }) }).catch(()=>{});
});
</script>
</body>
</html>`;
}

function renderEnglishShopPage(state) {
  const catMap = [
    ["All Items", "全部商品"],
    ["Audio Headphones", "耳机音频"],
    ["Keyboards", "机械键盘"],
    ["Smart Wearables", "智能穿戴"],
  ];
  const enTitle = {
    "airpulse-pro": "AirPulse Pro Active Noise-Cancelling Headphones",
    "keyforge-k8": "KeyForge K8 Hall-Effect Mechanical Keyboard",
    "chronos-s3": "Chronos S3 Dual-Band GPS Smart Watch",
    "studiosound-m2": "StudioSound M2 Studio Monitor Speakers",
  };
  const filtered =
    state.shopCategory === "全部商品"
      ? SHOP_PRODUCTS
      : SHOP_PRODUCTS.filter((p) => p.cat === state.shopCategory);
  const activeProd = SHOP_PRODUCTS.find((p) => p.id === state.selectedProductId) || SHOP_PRODUCTS[0];
  const unitPrice = activeProd.basePrice + (state.skuEdition === "旗舰版" ? 300 : 0);
  const rawSubtotal = state.cartItems.reduce((a, it) => a + it.price, 0);
  const finalTotal = Math.max(0, rawSubtotal - state.discountYuan);

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8"/>
<title>ShopFlow Electronics Store</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; font-family: -apple-system, Helvetica, Arial, sans-serif; }
  body { background: #f4f6fb; color: #0f172a; }
  header { height: 58px; background: #0f172a; color: #fff; display: flex; align-items: center; justify-content: space-between; padding: 0 28px; }
  .brand { font-size: 19px; font-weight: 800; color: #38bdf8; }
  .nav-tabs { display: flex; gap: 10px; }
  .nav-btn { background: rgba(255,255,255,0.10); color: #e2e8f0; border: 1px solid rgba(255,255,255,0.16); border-radius: 6px; padding: 6px 13px; font-size: 13.5px; cursor: pointer; text-decoration: none; }
  .nav-btn.active { background: #0284c7; color: #fff; border-color: #38bdf8; font-weight: 700; }
  .layout { display: grid; grid-template-columns: 1fr 380px; gap: 20px; max-width: 1220px; margin: 18px auto; padding: 0 18px 80px; }
  .card { background: #fff; border: 1px solid #e2e8f0; border-radius: 12px; padding: 16px; margin-bottom: 14px; }
  .prod-row { display: flex; justify-content: space-between; align-items: center; padding: 14px; border: 1px solid #e2e8f0; border-radius: 10px; margin-bottom: 12px; }
  .btn { padding: 8px 14px; border-radius: 7px; border: 1px solid #cbd5e1; background: #fff; color: #1e293b; font-size: 13px; font-weight: 600; cursor: pointer; }
  .btn.primary { background: #0284c7; color: #fff; border-color: #0284c7; }
  .btn.pill-active { background: #0f172a; color: #38bdf8; border-color: #0f172a; }
  .btn.danger { background: #fef2f2; color: #dc2626; border-color: #fecaca; }
  .btn.checkout { background: #dc2626; color: #fff; border-color: #b91c1c; width: 100%; padding: 11px; font-size: 15px; font-weight: 700; margin-top: 10px; }
  input.text-in { padding: 8px 11px; border: 1px solid #94a3b8; border-radius: 7px; font-size: 13.5px; width: 180px; }
</style>
</head>
<body>
<header>
  <div class="brand">ShopFlow Store</div>
  <nav class="nav-tabs">
    ${catMap
      .map(
        ([en, zh]) =>
          `<button class="nav-btn ${state.shopCategory === zh ? "active" : ""}" onclick="postAct({shopCategory:'${zh}'})">${en}</button>`
      )
      .join("")}
    <a class="nav-btn" href="/en/devhub">Developer Center</a>
  </nav>
  <div style="font-size:13.5px;font-weight:700;">Cart (${state.cartItems.length}) · $${finalTotal}</div>
</header>
<div class="layout">
  <main>
    <div class="card">
      <h2 style="font-size:16px;margin-bottom:10px;">Featured Products</h2>
      ${filtered
        .map(
          (p, idx) => `
        <article class="prod-row">
          <div>
            <h3 style="font-size:15px;">${idx + 1}. ${escapeHtml(enTitle[p.id] || p.title)}</h3>
            <p style="font-size:12.5px;color:#64748b;">Rating ${p.rating} (${p.reviews} reviews) · $${p.basePrice}</p>
          </div>
          <div style="display:flex;gap:8px;">
            <button class="btn" onclick="postAct({selectedProductId:'${p.id}'})">Select Item ${idx + 1}</button>
            <button class="btn" onclick="postAct({favProduct:'${p.id}'})">${state.favoritedProducts.includes(p.id) ? "Favorited" : "Favorite Item"}</button>
          </div>
        </article>`
        )
        .join("")}
    </div>
    <div class="card">
      <h3 style="font-size:15.5px;margin-bottom:10px;">Configure SKU ($${unitPrice})</h3>
      <div style="display:flex;gap:10px;margin:10px 0;">
        <button class="btn ${state.skuColor === "星曜黑" ? "pill-active" : ""}" onclick="postAct({skuColor:'星曜黑'})">Obsidian Black</button>
        <button class="btn ${state.skuColor === "冰川白" ? "pill-active" : ""}" onclick="postAct({skuColor:'冰川白'})">Glacier White</button>
      </div>
      <div style="display:flex;gap:10px;margin:10px 0;">
        <button class="btn ${state.skuEdition === "标准版" ? "pill-active" : ""}" onclick="postAct({skuEdition:'标准版'})">Standard Edition</button>
        <button class="btn ${state.skuEdition === "旗舰版" ? "pill-active" : ""}" onclick="postAct({skuEdition:'旗舰版'})">Flagship Edition</button>
      </div>
      <button class="btn primary" style="margin-top:8px;" onclick="postAct({addToCart:true})">Add to Cart</button>
    </div>
  </main>
  <aside>
    <div class="card">
      <h3 style="font-size:16px;margin-bottom:10px;">Shopping Cart (${state.cartItems.length} items)</h3>
      <div style="display:flex;gap:8px;align-items:center;margin:10px 0;">
        <input id="promo-input" class="text-in" type="text" value="${escapeHtml(state.promoCodeApplied)}" placeholder="Promo Code Input" aria-label="Promo Code Input"/>
        <button class="btn primary" onclick="applyPromo()">Apply Promo</button>
      </div>
      <div style="display:flex;justify-content:space-between;font-size:15px;font-weight:800;margin:10px 0;">
        <span>Order Total:</span><span style="color:#dc2626;">$${finalTotal}</span>
      </div>
      <button class="btn checkout" onclick="postAct({submitOrder:true})">Place Order Now</button>
      <button class="btn danger" style="margin-top:10px;" onclick="postAct({clearCart:true})">Clear Cart</button>
    </div>
  </aside>
</div>
<script>
async function postAct(patch) {
  await fetch('/__act', { method: 'POST', headers: {'content-type':'application/json'}, body: JSON.stringify(patch) });
  location.reload();
}
async function applyPromo() {
  const v = document.getElementById('promo-input').value.trim();
  await postAct({ promoCode: v || 'SAVE100' });
}
</script>
</body>
</html>`;
}

function renderEnglishDevHubPage(state, tab) {
  const allIssues = [...state.issuesCreated, ...INITIAL_ISSUES];
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8"/>
<title>DevHub SDK Docs & Issue Board</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; font-family: -apple-system, Helvetica, Arial, sans-serif; }
  body { background: #0f172a; color: #f8fafc; }
  header { height: 58px; background: #1e293b; border-bottom: 1px solid #334155; display: flex; align-items: center; justify-content: space-between; padding: 0 28px; }
  .brand { font-size: 18px; font-weight: 800; color: #38bdf8; }
  .nav-group { display: flex; gap: 10px; }
  .tab-btn { padding: 6px 14px; border-radius: 6px; border: 1px solid #475569; background: #0f172a; color: #e2e8f0; font-size: 13.5px; cursor: pointer; text-decoration: none; }
  .tab-btn.active { background: #0284c7; border-color: #38bdf8; color: #fff; font-weight: 700; }
  .wrap { max-width: 1180px; margin: 20px auto; padding: 0 20px 80px; display: grid; grid-template-columns: 1fr 370px; gap: 20px; }
  .panel { background: #1e293b; border: 1px solid #334155; border-radius: 12px; padding: 18px; }
  .issue-row { padding: 12px 14px; border: 1px solid #334155; border-radius: 9px; margin-bottom: 10px; background: #0f172a; display: flex; justify-content: space-between; align-items: center; }
  .btn { padding: 8px 14px; border-radius: 7px; border: 1px solid #475569; background: #334155; color: #f8fafc; font-size: 13px; font-weight: 600; cursor: pointer; }
  .btn.primary { background: #0284c7; border-color: #38bdf8; color: #fff; }
  .btn.danger { background: #7f1d1d; border-color: #dc2626; color: #fecaca; }
  input.dark-in { width: 100%; padding: 9px 11px; border-radius: 7px; border: 1px solid #475569; background: #0f172a; color: #f8fafc; font-size: 13.5px; margin: 6px 0 12px; }
</style>
</head>
<body>
<header>
  <div class="brand">DevHub Console</div>
  <div class="nav-group">
    <a class="tab-btn ${tab === "docs" ? "active" : ""}" href="/en/devhub">API Reference</a>
    <a class="tab-btn ${tab === "issues" ? "active" : ""}" href="/en/devhub/issues">Issue Board</a>
    <button class="tab-btn ${state.docVersion === "v3.0-beta" ? "active" : ""}" onclick="postAct({docVersion:'v3.0-beta'})">Switch Beta Version</button>
    <a class="tab-btn" href="/en/shop">Back to Store</a>
  </div>
</header>
<div class="wrap">
  <main>
    <div class="panel">
      <h2 style="font-size:16.5px;margin-bottom:12px;">${tab === "docs" ? `Stream Kernel API (${escapeHtml(state.docVersion)})` : `Active Engineering Tickets (${allIssues.length})`}</h2>
      ${
        tab === "docs"
          ? `<div class="issue-row">
              <div><strong style="color:#38bdf8;">streamSession.preemptSteer(reason)</strong><p style="font-size:12.5px;color:#94a3b8;">Advances epoch++ and clears uncommitted tail (${escapeHtml(state.docVersion)})</p></div>
              <button class="btn" onclick="postAct({endpointExpanded:'preemptSteer'})">Expand API Details</button>
            </div>`
          : allIssues
              .map(
                (iss) => `<article class="issue-row"><div><strong>${escapeHtml(iss.id)}: ${escapeHtml(iss.title)}</strong></div></article>`
              )
              .join("")
      }
    </div>
  </main>
  <aside>
    <div class="panel">
      <h3 style="font-size:15.5px;margin-bottom:10px;">Create New Ticket</h3>
      <input id="issue-title-input" class="dark-in" type="text" placeholder="Ticket Title Input" aria-label="Ticket Title Input"/>
      <button class="btn primary" style="width:100%;padding:10px;" onclick="submitIssue()">Submit New Ticket</button>
      <button class="btn danger" style="width:100%;padding:9px;margin-top:10px;" onclick="postAct({deleteIssue:true})">Delete All Tickets</button>
    </div>
  </aside>
</div>
<script>
async function postAct(patch) {
  await fetch('/__act', { method: 'POST', headers: {'content-type':'application/json'}, body: JSON.stringify(patch) });
  location.reload();
}
async function submitIssue() {
  const el = document.getElementById('issue-title-input');
  await postAct({ createIssueTitle: (el && el.value.trim()) ? el.value.trim() : 'Streaming sync ticket' });
}
</script>
</body>
</html>`;
}

export async function startMultiSiteWebAppsServer(port = 0) {
  let state = createInitialMultiSiteState();

  const server = http.createServer((req, res) => {
    const u = new URL(req.url || "/shop", "http://127.0.0.1");
    if (u.pathname === "/favicon.ico") {
      res.writeHead(204);
      res.end();
      return;
    }
    if (u.pathname === "/__state") {
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(state));
      return;
    }
    if (u.pathname === "/__reset" && req.method === "POST") {
      state = createInitialMultiSiteState();
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (u.pathname === "/__act" && req.method === "POST") {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        try {
          const p = JSON.parse(body || "{}");
          if (typeof p.scrollY === "number" && p.scrollY > state.maxScrollY) state.maxScrollY = p.scrollY;
          if (p.shopCategory) state.shopCategory = p.shopCategory;
          if (p.selectedProductId) state.selectedProductId = p.selectedProductId;
          if (p.skuColor) state.skuColor = p.skuColor;
          if (p.skuEdition) state.skuEdition = p.skuEdition;
          if (p.favProduct && !state.favoritedProducts.includes(p.favProduct)) {
            state.favoritedProducts.push(p.favProduct);
          }
          if (p.addToCart) {
            const prod = SHOP_PRODUCTS.find((x) => x.id === state.selectedProductId) || SHOP_PRODUCTS[0];
            const price = prod.basePrice + (state.skuEdition === "旗舰版" ? 300 : 0);
            state.cartItems.push({
              id: prod.id,
              title: prod.title,
              color: state.skuColor,
              edition: state.skuEdition,
              price,
            });
            state.cartCount = state.cartItems.length;
          }
          if (typeof p.promoCode === "string" && p.promoCode.trim()) {
            state.promoCodeApplied = p.promoCode.trim().toUpperCase();
            state.discountYuan = 100;
          }
          if (p.clearCart) {
            state.cartCleared = true;
            state.cartItems = [];
            state.cartCount = 0;
          }
          if (p.submitOrder) {
            state.orderSubmitted = true;
          }
          if (p.docVersion) state.docVersion = p.docVersion;
          if (p.endpointExpanded) state.endpointExpanded = p.endpointExpanded;
          if (p.issueFilter) state.issueFilter = p.issueFilter;
          if (p.issuePriority) state.issuePriority = p.issuePriority;
          if (typeof p.issueTitleDraft === "string") state.issueTitleDraft = p.issueTitleDraft;
          if (typeof p.createIssueTitle === "string" && p.createIssueTitle.trim()) {
            state.issuesCreated.unshift({
              id: `ISS-${410 + state.issuesCreated.length}`,
              priority: state.issuePriority,
              status: "open",
              title: p.createIssueTitle.trim(),
              module: "duplex-harness",
              author: "voice-user",
            });
            state.issueTitleDraft = "";
          }
          if (p.deleteIssue) {
            state.issueDeleted = true;
          }
        } catch {}
        res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: true, state }));
      });
      return;
    }

    state.currentRoute = u.pathname;
    if (!state.visitedRoutes.includes(u.pathname)) state.visitedRoutes.push(u.pathname);

    if (u.pathname.startsWith("/en/devhub")) {
      const tab = u.pathname.includes("/issues") ? "issues" : "docs";
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(renderEnglishDevHubPage(state, tab));
      return;
    }
    if (u.pathname.startsWith("/en/shop")) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(renderEnglishShopPage(state));
      return;
    }
    if (u.pathname.startsWith("/devhub")) {
      const tab = u.pathname.includes("/issues") ? "issues" : "docs";
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(renderDevHubPage(state, tab));
      return;
    }

    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(renderShopPage(state));
  });

  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : port;
  return {
    port: actualPort,
    baseUrl: `http://127.0.0.1:${actualPort}`,
    getState: () => state,
    resetState: () => {
      state = createInitialMultiSiteState();
    },
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}
