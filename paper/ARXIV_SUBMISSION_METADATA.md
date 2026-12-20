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
Multimodal foundation models are shifting from discrete turn-taking chat systems toward continuous full-duplex streams, where live visual perception and uninterrupted spoken user clauses overlap concurrently with browser actuation. Existing agent harnesses remain anchored to a blocking request-response while loop: verbose JSON tool calls, synchronous middleware hooks, and slow tool executions stall token decoding, while mid-turn screenshot appends invalidate prefix key-value (KV) caches and mid-sentence user negations cannot recall actions already in flight. In full-duplex agents, real-time responsiveness becomes the harness's foremost obligation -- tool execution and extension hooks must never drag down the streaming model. We rethink the agent harness from turns to streams and present a non-blocking stream harness backed by a machine-checked kernel state-machine specification and implemented across TypeScript, Rattle/Rust, and zero-dependency Python. Our loop couples concurrent sensory and motor streams via dual-speed tool dispatch with post-navigation coordinate fencing, monotonic causal epochs with append-only supersede history for instant barge-in and mid-stream self-repair, an inline fail-closed safety valve with pinned safety bitmasks and $(e,g)$-fenced LIFO plugin hot-reload, and co-speech prefix-preserving context projection. We machine-check 22 kernel invariants across 8 modules in Anthropic's cubical proof assistant AnTT and Rattle ($5.38\text{ s}$) with an explicit trusted computing base (TCB) boundary bridged by tri-language conformance tests. Across TencentNews-Stream-20 (20 continuous $>62\text{ s}$ spoken Mandarin streams, 100 checkpoints on a frozen multi-page news.qq.com replica) and MultiSite-Acoustic-10 (10 variable-duration $26.8\text{--}55.7\text{ s}$ streams, 50 checkpoints spanning stateful e-commerce, developer issue tracking, multi-speaker accents, $10\text{--}15\text{ dB}$ SNR noise, and TTS acoustic echo loopback) on an Apple Mac mini (M4 Pro, 64 GB), our harness with native omni-modal MiniCPM-o-4.5-4bit (8.7B) passes 97/100 checkpoints on TencentNews-Stream-20 and 46/50 (92.0%) on MultiSite-Acoustic-10, outperforming a 100% feature-matched, system-KV-cached Turn-Locked JSON baseline (47/100) by +50.0 pp while full 20-episode Qwen3-VL-4B reaches 87/100 at 174 ms all-clause P50 TTFT (235 ms mean, 361 ms P90). Across all 192 spoken clauses on MiniCPM-o-4.5, TTFT reaches 220 ms P50 (455 ms mean, 930 ms P90; 165 ms P50 and 111 ms min on 133 same-page warm hits vs. 3,463 ms P50 on Turn-Locked Parity), cutting end-to-end action-dispatch latency by $8.0\times$ (560 ms vs. 4,473 ms P50), output BPE tokens by 79.9%, and reflex false positives to 0.0%. Code, proofs, plugins, and frozen benchmarks are available at https://github.com/zkcpku/OpenWebSkydive.
```

## 5. Comments Field
```text
28 pages (16 pages main text + references, 12 pages appendix with formal AnTT proofs and all 20 full-episode 60s+ real-machine flame charts), 9 figures, 7 tables. Independent personal side project built in spare time. Code, proofs, plugins, and frozen benchmarks: https://github.com/zkcpku/OpenWebSkydive
```
