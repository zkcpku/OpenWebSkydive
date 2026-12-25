# Academic DOI & Project Page Activation Guide (`OpenWebSkydive` v0.2.0)

All metadata files ([`.zenodo.json`](../.zenodo.json), [`CITATION.cff`](../CITATION.cff)), the Google-Scholar-indexed academic project page ([`docs/index.html`](../docs/index.html)), GitHub Pages deployment workflow ([`.github/workflows/pages.yml`](../.github/workflows/pages.yml)), and the clean technical report PDF ([`paper/main.pdf`](./main.pdf)) are built and pushed to GitHub.

---

## 1. Enable Official Academic Project Page (`https://zkcpku.github.io/OpenWebSkydive/`) — 10 Seconds
1. Open **`https://github.com/zkcpku/OpenWebSkydive/settings/pages`**.
2. Under **Build and deployment → Source**, select **`GitHub Actions`** (or **`Deploy from a branch` → Branch: `main` / Folder: `/docs`** — both work identically!).
3. Within ~30 seconds, **`https://zkcpku.github.io/OpenWebSkydive/`** goes live with:
   - Google Scholar Highwire Press `<meta name="citation_*">` + Schema.org `ScholarlyArticle` tags pointing directly to `https://zkcpku.github.io/OpenWebSkydive/paper.pdf`
   - Dual-language 1080p narrated architecture video player (`53s EN` / `54s ZH` / `38s Camera Shoot`)
   - Embedded interactive 7-stage codebase whiteboard (`window.seek(t)`)
   - Retina benchmark figures, full evaluation table, inline 29-page PDF viewer, and 1-click BibTeX copy.

---

## 2. Mint Permanent CERN Zenodo DOI (`10.5281/zenodo.xxxxx`) — 1 Minute
1. Sign in at **`https://zenodo.org/login/`** using **Log in with GitHub** (`zkcpku`) or **ORCID** (`0000-0002-3290-0244`).
2. Go to **`https://zenodo.org/account/settings/github/`** and flip the switch **ON** next to **`zkcpku/OpenWebSkydive`**.
3. Go to **`https://github.com/zkcpku/OpenWebSkydive/releases/new?tag=v0.2.0`**:
   - Select tag **`v0.2.0`** (already pushed!)
   - Release title: `OpenWebSkydive v0.2.0 — Full-Duplex Stream Agent Harness & Technical Report`
   - Optionally drag [`paper/main.pdf`](./main.pdf) into the release binaries box, then click **Publish release**.
4. Zenodo automatically reads [`.zenodo.json`](../.zenodo.json) (`upload_type: publication / preprint`, ORCID `0000-0002-3290-0244`) and mints your permanent citable **`10.5281/zenodo.xxxxx` DOI** within ~60 seconds!

---

## 3. Submit Preprint to IEEE TechRxiv (`10.36227/techrxiv.xxxxx` Crossref DOI) — 2 Minutes
1. Open **`https://www.techrxiv.org/`** → click **Submit a Preprint** (sign in with IEEE account or ORCID `0000-0002-3290-0244`).
2. Upload **[`paper/main.pdf`](./main.pdf)** (`1.62 MB`, well under TechRxiv's 10 MB limit; clean `OpenWebSkydive Technical Report` academic header).
3. Copy-paste fields:
   - **Title**: `Full-Duplex Agents: Rethinking the Agent Harness from Turns to Streams`
   - **Category**: `Computer Science and Engineering` → `Software Engineering` & `Artificial Intelligence`
   - **License**: `CC BY 4.0`
   - **Keywords**: `Full-Duplex Agents`, `Agent Harness`, `Multimodal LLM`, `Streaming Systems`, `Browser Agents`, `Formal Verification`
   - **Resource / Code Link**: `https://github.com/zkcpku/OpenWebSkydive` (Project Page: `https://zkcpku.github.io/OpenWebSkydive/`)
   - **Abstract**:
     ```text
     Multimodal foundation models are shifting from discrete turn-taking chat systems toward continuous full-duplex streams, where live video perception and uninterrupted user speech overlap with real-time browser actions. However, existing agent harnesses remain built around a blocking request-response loop: verbose JSON tool calls, synchronous plugin hooks, and slow tool waits stall token generation, while mid-session screenshot insertions evict cached attention prefixes and spoken corrections cannot cancel actions already in flight. In full-duplex agents, real-time responsiveness becomes the foremost priority of the harness: tool execution and plugin hooks must never drag down the streaming model. We rethink the agent harness from discrete turns to continuous streams across Rust, TypeScript, and Python, with 22 core safety invariants formally verified in Anthropic's Rattle and AnTT cubical proof assistant. Fast UI actions (<1 ms clicks and visual highlights) execute inline on the live stream, whereas slow operations (5 s confirmation gates and background file writes) detach asynchronously off-loop and return only actionable state-change receipts. A monotonic integer epoch cancels superseded work immediately on user barge-in while keeping conversation history append-only so GPU prefix KV caches stay warm during ongoing speech. Evaluated locally on an Apple Mac mini (M4 Pro, 64 GB) across 8.7B omni-modal and 4B vision-language models over 34 Mandarin and English spoken streams (170 checkpoints), a 4-tier continuous cadence stress sweep (89% active speech duty cycle at 0.24 s breath gaps), the full splits of Full-Duplex-Bench-v3 (100 human disfluent recordings), ScreenSpot-Pro (1,581 desktop tasks), and REAL Bench v2 (121 web tasks), plus unpaused 60 fps Chrome Dino, our streaming harness lifts completion by +50.0 to +68.0 percentage points over a feature-matched, prefix-cached turn-locked baseline at 165 ms warm median TTFT while cutting output token cost by 79.9%.
     ```
