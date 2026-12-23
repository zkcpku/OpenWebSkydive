# arXiv Submission Metadata & Checklist (`OpenWebSkydive` Paper)

- **Upload Bundle**: `paper/arxiv_submission.tar.gz` (verified flat/clean AutoTeX archive containing `main.tex`, pre-compiled `main.bbl`, `acl.sty`, `acl_natbib.bst`, and vector `figures/*.pdf`; zero `.bib`/`.aux`/`.log` or macOS `._*` resource forks)
- **Submission Portal**: https://arxiv.org/submit

---

## 1. Categories & License
- **Primary Category**: `cs.AI` (Artificial Intelligence)
- **Cross-List Categories**: `cs.HC` (Human-Computer Interaction), `cs.SE` (Software Engineering), `cs.PL` (Programming Languages)
- **License**: `CC BY 4.0` (or `arXiv.org perpetual, non-exclusive license`)

---

## 2. Title (Copy-Paste Ready)
```text
Full-Duplex Agents: Rethinking the Agent Harness from Turns to Streams
```

## 3. Authors
```text
Kechi Zhang
```
- **Contact / Affiliation Note**: Independent personal side project (`zhangkechi@pku.edu.cn`)

## 4. Abstract (MathJax-Clean for arXiv Web Form — No Custom LaTeX Macros)
```text
Multimodal foundation models are shifting from discrete turn-taking chat systems toward continuous full-duplex streams, where live video perception and uninterrupted user speech overlap with real-time browser actions. However, existing agent harnesses remain built around a blocking request-response while loop: verbose JSON tool calls, synchronous plugin hooks, and slow tool waits stall token generation, while mid-session screenshot insertions evict cached attention prefixes and spoken corrections cannot cancel actions already in flight. In full-duplex agents, real-time responsiveness becomes the foremost priority of the harness -- tool execution and plugin hooks must never drag down the streaming model. We rethink the agent harness from discrete turns to continuous streams and implement a non-blocking runtime across Rust, TypeScript, and Python, with core safety invariants mathematically verified. Our loop separates tool execution by speed: sub-millisecond UI actions (e.g., clicks and visual highlights) execute inline on the live stream, whereas slow operations (e.g., confirmation gates and background file writes) run asynchronously off-loop and inject only actionable state-change receipts back into the stream. Meanwhile, a monotonic integer epoch lets user interruptions cancel in-flight work immediately while keeping conversation history append-only so the model's prefix key-value (KV) cache stays warm during ongoing speech. Evaluated across 8.7B omni-modal and 4B vision-language models over 34 continuous Mandarin and English spoken streams (170 checkpoints spanning a frozen multi-page news portal, e-commerce, and developer issue tracking under multi-speaker noise and speaker echo) plus a 4-tier continuous cadence stress sweep (89% active speech duty cycle at 0.24 s breath gaps) on an Apple Mac mini (M4 Pro, 64 GB), our harness improves task completion by +50.0--68.0 pp over a feature-matched, prefix-cached turn-locked baseline (97.0% vs. 47.0% on news; 90.0% vs. 32.9% on bilingual multi-site workflows; 88.0% vs. 20.0% under non-stop back-to-back commands). Median time-to-first-token drops to 174--220 ms (165 ms on same-page hits vs. 3.5 s turn-locked), matching the ~200 ms threshold of unblocked human conversational perception while accelerating action dispatch by 8.0--9.2x and cutting output token generation cost by 79.9%. Validation on the full splits of three community benchmarks (Full-Duplex-Bench-v3 with all 100 human disfluent recordings, ScreenSpot-Pro with all 1,581 desktop tasks, and REAL Bench v2 with all 121 web tasks) and a pure-visual unpaused 60 fps Chrome Dino testbed against official open-source harnesses (CascadedVoiceAgent, BrowserGym DemoAgent) and published baselines (e.g., Whisper+GPT-4o, Gemini Live, OS-Atlas) shows 50.0% pass and 86.8% tool F1 on FDB-v3 (surpassing local official cascaded 41.0% and cloud Whisper+GPT-4o 45.0% at 2.1--2.3x faster dispatch), higher multi-step grounding accuracy (21.4% strict / 32.4% 12 px vs. 19.9% / 28.9% turn-locked at 28.4% lower latency) across all 1,581 ScreenSpot-Pro tasks, 1.75x higher web completion than official BrowserGym DemoAgent (5.8% vs. 3.3%, 28.8% faster) across all 121 REAL v2 tasks, and 8.0x more obstacles cleared (HI 58 vs. HI 31) on 60 fps Chrome Dino. Code, proofs, plugins, and frozen benchmarks are available at https://github.com/zkcpku/OpenWebSkydive.
```

## 5. Comments Field
```text
30 pages (20 pages main text + references, 10 pages appendix with formal AnTT/Rattle proofs and all 20 full-episode 60s+ real-machine flame charts), 11 figures, 9 tables. Independent personal side project built in spare time. Code, proofs, plugins, and frozen benchmarks: https://github.com/zkcpku/OpenWebSkydive
```
