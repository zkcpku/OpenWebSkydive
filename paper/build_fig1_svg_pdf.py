#!/usr/bin/env python3
"""
Builds Figure 1 (`paper/figures/fig1_paradigm_overview.pdf`) as a crisp 2x2 overview:
  - Top row (a) vs (b): Minimalist Anthropic-style Agent Loop comparison
  - Bottom row (c) vs (d): Concrete co-browsing Example Timeline / Flame Chart comparison
    aligned column-for-column underneath (a) and (b), using the exact visual language
    of the 50 real-machine flame charts in Appendix D.

Strictly follows Zhuang Liu's `figure-guide`:
  - Pure white background, zero outer wrapper cards
  - Thin crisp `#111111` borders and sharp arrows
  - Arial regular (non-bold) typography sized cleanly to match paper captions
  - Pure sharp rectangular flame bars (`rx=0`) and integer time ticks
"""

import subprocess
import tempfile
from pathlib import Path
import pymupdf as fitz

ROOT = Path(__file__).resolve().parent.parent
FIG_PDF = ROOT / "paper" / "figures" / "fig1_paradigm_overview.pdf"
PREVIEW_PNG = Path(
    "/Users/tencent_go/.gemini/antigravity-cli/brain/32ec2d26-7469-4d00-ad09-5a9bcc46a15e/scratch/fig1_preview.png"
)


def find_chrome() -> str:
    candidates = [
        Path.home()
        / "Library/Caches/ms-playwright/chromium-1243/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
        Path("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"),
    ]
    for c in candidates:
        if c.exists():
            return str(c)
    raise RuntimeError("Chromium not found")


SVG_CONTENT = r"""<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<style>
  @page {
    size: 940px 430px;
    margin: 0;
  }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: 940px;
    height: 430px;
    font-family: Arial, Helvetica, sans-serif;
    overflow: hidden;
  }
</style>
</head>
<body>
<svg id="root-svg" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 940 420" width="940" height="420">
  <defs>
    <style>
      .box-env   { fill: #ffffff; stroke: #111111; stroke-width: 1.25; }
      .box-model { fill: #eceaf8; stroke: #111111; stroke-width: 1.25; }
      .box-block { fill: #fae6de; stroke: #111111; stroke-width: 1.25; }
      .box-fast  { fill: #e6f4ea; stroke: #111111; stroke-width: 1.25; }
      .box-slow  { fill: #fef3dc; stroke: #111111; stroke-width: 1.25; stroke-dasharray: 4.5 2.8; }

      .txt-main  { font: 400 13px Arial, Helvetica, sans-serif; fill: #111111; text-anchor: middle; }
      .txt-sub   { font: 400 11px Arial, Helvetica, sans-serif; fill: #374151; text-anchor: middle; }
      .txt-edge  { font: 400 11px Arial, Helvetica, sans-serif; fill: #111111; text-anchor: middle; }
      .txt-warn  { font: 400 11px Arial, Helvetica, sans-serif; fill: #9a3412; text-anchor: middle; }
      .txt-cap   { font: 400 12.8px Arial, Helvetica, sans-serif; fill: #111111; text-anchor: middle; }

      /* Flame-chart styles */
      .lane-lbl  { font: 400 11px Arial, Helvetica, sans-serif; fill: #111111; text-anchor: end; }
      .tick-lbl  { font: 400 10.5px Arial, Helvetica, sans-serif; fill: #111111; text-anchor: middle; }
      .bar-lbl-w { font: 400 10.2px Arial, Helvetica, sans-serif; fill: #ffffff; text-anchor: middle; }
      .bar-lbl-d { font: 400 10.2px Arial, Helvetica, sans-serif; fill: #111111; text-anchor: middle; }
      .stall-lbl { font: 400 10.2px Arial, Helvetica, sans-serif; fill: #9a3412; text-anchor: middle; }
      .ev-lbl    { font: 400 10.2px Arial, Helvetica, sans-serif; fill: #b91c1c; }

      .f-sens    { fill: #64748b; stroke: #111111; stroke-width: 0.9; }
      .f-cold    { fill: #dc8969; stroke: #111111; stroke-width: 0.9; }
      .f-warm    { fill: #483e8c; stroke: #111111; stroke-width: 0.9; }
      .f-dec     { fill: #8b7fc7; stroke: #111111; stroke-width: 0.9; }
      .f-fast    { fill: #1e7e48; stroke: #111111; stroke-width: 0.9; }
      .f-slow    { fill: #d97706; stroke: #111111; stroke-width: 0.9; }
      .f-block   { fill: #fae6de; stroke: #9a3412; stroke-width: 0.95; stroke-dasharray: 3.5 2.5; }

      .b-num     { font: 700 9.5px Arial, Helvetica, sans-serif; fill: #ffffff; text-anchor: middle; }
    </style>

    <marker id="arr-blk" viewBox="0 0 10 10" refX="8.2" refY="5" markerWidth="5.6" markerHeight="5.6" orient="auto-start-reverse">
      <path d="M 0 1.6 L 8.6 5 L 0 8.4 z" fill="#111111" />
    </marker>
    <marker id="arr-red" viewBox="0 0 10 10" refX="8.2" refY="5" markerWidth="5.6" markerHeight="5.6" orient="auto-start-reverse">
      <path d="M 0 1.6 L 8.6 5 L 0 8.4 z" fill="#9a3412" />
    </marker>
  </defs>

  <!-- ========================================================================= -->
  <!-- TOP ROW: AGENT LOOP ARCHITECTURE ((a) Turn-Based vs. (b) Full-Duplex)     -->
  <!-- ========================================================================= -->

  <!-- (a) LEFT: TURN-BASED AGENT LOOP (x: 18..436, center=229) -->
  <rect x="18" y="54" width="108" height="46" rx="5" class="box-env" />
  <circle cx="33" cy="77" r="7.2" fill="#475569" />
  <text x="33" y="80.4" class="b-num">1</text>
  <text x="81" y="81.5" class="txt-main">Environment</text>

  <line x1="126" y1="77" x2="168" y2="77" stroke="#111111" stroke-width="1.25" marker-end="url(#arr-blk)" />
  <text x="147" y="68" class="txt-edge">turn</text>

  <rect x="172" y="54" width="96" height="46" rx="5" class="box-model" />
  <circle cx="195" cy="77" r="7.2" fill="#483e8c" />
  <text x="195" y="80.4" class="b-num">2</text>
  <text x="228" y="81.5" class="txt-main">Model</text>

  <rect x="324" y="54" width="112" height="46" rx="5" class="box-block" />
  <circle cx="355" cy="69" r="7.2" fill="#9a3412" />
  <text x="355" y="72.4" class="b-num">3</text>
  <text x="384" y="73.5" class="txt-main">Tool</text>
  <text x="380" y="90" class="txt-warn">blocking</text>

  <path d="M 254 54 Q 298 24 342 52" fill="none" stroke="#111111" stroke-width="1.25" marker-end="url(#arr-blk)" />
  <text x="298" y="29" class="txt-edge">call</text>

  <path d="M 342 100 Q 298 130 254 102" fill="none" stroke="#9a3412" stroke-width="1.25" marker-end="url(#arr-red)" />
  <text x="298" y="135" class="txt-warn">wait (stalls model)</text>

  <text x="229" y="176" class="txt-cap">(a) Turn-based loop: slow tools stall the model</text>


  <!-- (b) RIGHT: FULL-DUPLEX AGENT LOOP (x: 490..920, center=706) -->
  <rect x="490" y="16" width="108" height="46" rx="5" class="box-env" />
  <circle cx="505" cy="31.5" r="7.2" fill="#475569" />
  <text x="505" y="34.9" class="b-num">1</text>
  <text x="552" y="36" class="txt-main">Live Stream</text>
  <text x="544" y="52" class="txt-sub">video + speech</text>

  <line x1="598" y1="33" x2="634" y2="33" stroke="#111111" stroke-width="1.25" marker-end="url(#arr-blk)" />
  <line x1="636" y1="46" x2="600" y2="46" stroke="#111111" stroke-width="1.25" marker-end="url(#arr-blk)" />

  <rect x="638" y="16" width="138" height="46" rx="5" class="box-model" />
  <circle cx="653" cy="31.5" r="7.2" fill="#483e8c" />
  <text x="653" y="34.9" class="b-num">2</text>
  <text x="716" y="36" class="txt-main">Full-Duplex Model</text>
  <text x="707" y="52" class="txt-sub">never stalls</text>

  <line x1="776" y1="33" x2="810" y2="33" stroke="#111111" stroke-width="1.25" marker-end="url(#arr-blk)" />
  <line x1="812" y1="46" x2="778" y2="46" stroke="#111111" stroke-width="1.25" marker-end="url(#arr-blk)" />

  <rect x="814" y="16" width="106" height="46" rx="5" class="box-fast" />
  <circle cx="831" cy="31.5" r="7.2" fill="#1e7e48" />
  <text x="831" y="34.9" class="b-num">3</text>
  <text x="874" y="36" class="txt-main">Fast Tool</text>
  <text x="867" y="52" class="txt-sub">&lt; 1 ms inline</text>

  <rect x="649" y="102" width="116" height="44" rx="5" class="box-slow" />
  <circle cx="668" cy="116.5" r="7.2" fill="#b45309" />
  <text x="668" y="119.9" class="b-num">4</text>
  <text x="714" y="121" class="txt-main">Slow Tool</text>
  <text x="707" y="137" class="txt-sub">async detached</text>

  <path d="M 684 62 L 684 98" fill="none" stroke="#111111" stroke-width="1.2" stroke-dasharray="4 2.5" marker-end="url(#arr-blk)" />
  <text x="660" y="86" class="txt-edge">fork</text>

  <path d="M 730 102 L 730 66" fill="none" stroke="#111111" stroke-width="1.2" stroke-dasharray="4 2.5" marker-end="url(#arr-blk)" />
  <text x="758" y="86" class="txt-edge">receipt</text>

  <text x="706" y="176" class="txt-cap">(b) Full-duplex loop: slow tools detach off-loop</text>


  <!-- ========================================================================= -->
  <!-- BOTTOM ROW: EXAMPLE EXECUTION FLAME CHARTS ((c) vs. (d), 0 to 3000 ms)    -->
  <!-- Left plot x: 84..438 (width=354, 1000ms = 118px)                          -->
  <!-- Right plot x: 562..916 (width=354, 1000ms = 118px)                        -->
  <!-- ========================================================================= -->

  <!-- ================= (c) LEFT FLAME CHART: TURN-BASED ================= -->
  <!-- Axes & subtle vertical grid -->
  <line x1="202" y1="214" x2="202" y2="352" stroke="#e2e8f0" stroke-width="0.8" stroke-dasharray="2.5 2.5" />
  <line x1="320" y1="214" x2="320" y2="352" stroke="#e2e8f0" stroke-width="0.8" stroke-dasharray="2.5 2.5" />
  <line x1="438" y1="214" x2="438" y2="352" stroke="#e2e8f0" stroke-width="0.8" stroke-dasharray="2.5 2.5" />

  <!-- Horizontal lane baselines -->
  <line x1="84" y1="234" x2="438" y2="234" stroke="#f1f5f9" stroke-width="1.0" />
  <line x1="84" y1="274" x2="438" y2="274" stroke="#f1f5f9" stroke-width="1.0" />
  <line x1="84" y1="314" x2="438" y2="314" stroke="#f1f5f9" stroke-width="1.0" />

  <!-- Axes spines -->
  <line x1="84" y1="210" x2="84" y2="352" stroke="#111111" stroke-width="1.1" />
  <line x1="84" y1="352" x2="438" y2="352" stroke="#111111" stroke-width="1.1" />

  <!-- Lane labels -->
  <text x="78" y="238" class="lane-lbl">Sensory</text>
  <text x="78" y="278" class="lane-lbl">Model</text>
  <text x="78" y="318" class="lane-lbl">Tool</text>

  <!-- Barge-in ignored vertical marker at t=1400ms (x = 84 + 1.4*118 = 249), drawn behind bar text -->
  <line x1="249" y1="204" x2="249" y2="352" stroke="#b91c1c" stroke-width="1.1" stroke-dasharray="3.5 2.5" />
  <text x="254" y="213" class="ev-lbl">"Stop!" blocked mid-turn</text>

  <!-- Stage 1: Sensory bars (Prompt at 0..110ms; User says "Stop!" at 1400ms) -->
  <rect x="84" y="223" width="18" height="22" class="f-sens" />
  <circle cx="114" cy="234" r="7.0" fill="#475569" />
  <text x="114" y="237.4" class="b-num">1</text>
  <rect x="249" y="223" width="16" height="22" fill="#fee2e2" stroke="#b91c1c" stroke-width="0.9" />

  <!-- Stage 2: Model bars (Cold Prefill + JSON, Stalled, Re-prefill) -->
  <rect x="84" y="263" width="76" height="22" class="f-cold" />
  <circle cx="95" cy="274" r="6.8" fill="#483e8c" stroke="#ffffff" stroke-width="1.1" />
  <text x="95" y="277.3" class="b-num">2</text>
  <text x="131" y="278" class="bar-lbl-d">Cold prefill</text>
  <rect x="160" y="263" width="34" height="22" class="f-dec" />
  <text x="177" y="278" class="bar-lbl-w">JSON</text>

  <!-- Stalled gap box -->
  <rect x="194" y="263" width="157" height="22" class="f-block" />
  <text x="272" y="278" class="stall-lbl">Model stalled (idle)</text>

  <!-- Second cold prefill after screenshot append -->
  <rect x="351" y="263" width="87" height="22" class="f-cold" />
  <text x="394" y="278" class="bar-lbl-d">Re-prefill</text>

  <!-- Stage 3: Blocking Tool bar (920..2250ms) -->
  <rect x="194" y="303" width="157" height="22" class="f-slow" />
  <circle cx="207" cy="314" r="6.8" fill="#9a3412" stroke="#ffffff" stroke-width="1.1" />
  <text x="207" y="317.3" class="b-num">3</text>
  <text x="281" y="318" class="bar-lbl-w">Blocking tool (1.3 s wait)</text>

  <!-- X-axis ticks (0, 1000, 2000, 3000 ms) -->
  <line x1="84" y1="352" x2="84" y2="356" stroke="#111111" stroke-width="1.0" />
  <line x1="202" y1="352" x2="202" y2="356" stroke="#111111" stroke-width="1.0" />
  <line x1="320" y1="352" x2="320" y2="356" stroke="#111111" stroke-width="1.0" />
  <line x1="438" y1="352" x2="438" y2="356" stroke="#111111" stroke-width="1.0" />
  <text x="84" y="368" class="tick-lbl">0</text>
  <text x="202" y="368" class="tick-lbl">1000</text>
  <text x="320" y="368" class="tick-lbl">2000</text>
  <text x="438" y="368" class="tick-lbl">3000 ms</text>

  <text x="248" y="396" class="txt-cap">(c) Example turn-based flame chart: stalled &amp; uninterruptible</text>


  <!-- ================= (d) RIGHT FLAME CHART: FULL-DUPLEX ================= -->
  <!-- Subtle vertical grid (x = 562, 680, 798, 916) -->
  <line x1="680" y1="214" x2="680" y2="352" stroke="#e2e8f0" stroke-width="0.8" stroke-dasharray="2.5 2.5" />
  <line x1="798" y1="214" x2="798" y2="352" stroke="#e2e8f0" stroke-width="0.8" stroke-dasharray="2.5 2.5" />
  <line x1="916" y1="214" x2="916" y2="352" stroke="#e2e8f0" stroke-width="0.8" stroke-dasharray="2.5 2.5" />

  <!-- Horizontal lane baselines (4 lanes: Sensory, Model, Fast Tool, Slow Tool) -->
  <line x1="562" y1="227" x2="916" y2="227" stroke="#f1f5f9" stroke-width="1.0" />
  <line x1="562" y1="261" x2="916" y2="261" stroke="#f1f5f9" stroke-width="1.0" />
  <line x1="562" y1="295" x2="916" y2="295" stroke="#f1f5f9" stroke-width="1.0" />
  <line x1="562" y1="329" x2="916" y2="329" stroke="#f1f5f9" stroke-width="1.0" />

  <!-- Axes spines -->
  <line x1="562" y1="210" x2="562" y2="352" stroke="#111111" stroke-width="1.1" />
  <line x1="562" y1="352" x2="916" y2="352" stroke="#111111" stroke-width="1.1" />

  <!-- Lane labels -->
  <text x="556" y="231" class="lane-lbl">Sensory</text>
  <text x="556" y="265" class="lane-lbl">Model</text>
  <text x="556" y="299" class="lane-lbl">Fast Tool</text>
  <text x="556" y="333" class="lane-lbl">Slow Tool</text>

  <!-- Stage 1: Sensory (Clause 1 at 0ms, Barge-in "Stop!" at 1400ms, Clause 2 at 1650ms) -->
  <rect x="562" y="217" width="16" height="19" class="f-sens" />
  <circle cx="589" cy="226.5" r="6.8" fill="#475569" />
  <text x="589" y="229.8" class="b-num">1</text>
  <rect x="727" y="217" width="12" height="19" fill="#dc2626" stroke="#111111" stroke-width="0.9" />
  <rect x="757" y="217" width="16" height="19" class="f-sens" />

  <!-- Stage 2: Model (Warm KV hit + compact Line DSL, ZERO stall; then Epoch 2 turn) -->
  <rect x="570" y="251" width="72" height="19" class="f-warm" />
  <circle cx="581" cy="260.5" r="6.6" fill="#312e81" stroke="#ffffff" stroke-width="1.1" />
  <text x="581" y="263.8" class="b-num">2</text>
  <text x="615" y="264" class="bar-lbl-w">Warm KV</text>
  <rect x="642" y="251" width="30" height="19" class="f-dec" />
  <text x="657" y="264" class="bar-lbl-w">DSL</text>

  <!-- Epoch 2 warm response after barge-in -->
  <rect x="765" y="251" width="56" height="19" class="f-warm" />
  <text x="793" y="264" class="bar-lbl-w">Warm KV</text>
  <rect x="821" y="251" width="28" height="19" class="f-dec" />
  <text x="835" y="264" class="bar-lbl-w">DSL</text>

  <!-- Stage 3: Fast Tool (<1 ms inline ticks: box/move at 643..665, clear at 843) -->
  <circle cx="631" cy="294.5" r="6.8" fill="#1e7e48" />
  <text x="631" y="297.8" class="b-num">3</text>
  <rect x="643" y="285" width="9" height="19" class="f-fast" />
  <rect x="656" y="285" width="9" height="19" class="f-fast" />
  <text x="695" y="298" class="bar-lbl-d">box / move</text>

  <rect x="843" y="285" width="12" height="19" class="f-fast" />
  <text x="875" y="298" class="bar-lbl-d">clear</text>

  <!-- Stage 4: Slow Tool (Detached async running off-loop 664..727, fenced cleanly on epoch++) -->
  <circle cx="652" cy="328.5" r="6.8" fill="#b45309" />
  <text x="652" y="331.8" class="b-num">4</text>
  <rect x="664" y="319" width="63" height="19" class="f-slow" />
  <text x="695.5" y="332" class="bar-lbl-w">Async</text>
  <rect x="727" y="319" width="58" height="19" class="f-block" />
  <text x="756" y="332" class="stall-lbl">stale drop</text>

  <!-- Barge-in epoch++ vertical marker at t=1400ms (x=727) -->
  <line x1="727" y1="204" x2="727" y2="352" stroke="#dc2626" stroke-width="1.15" stroke-dasharray="3.5 2.5" />
  <text x="732" y="211" class="ev-lbl">"Stop!" -&gt; epoch++</text>

  <!-- X-axis ticks (0, 1000, 2000, 3000 ms) -->
  <line x1="562" y1="352" x2="562" y2="356" stroke="#111111" stroke-width="1.0" />
  <line x1="680" y1="352" x2="680" y2="356" stroke="#111111" stroke-width="1.0" />
  <line x1="798" y1="352" x2="798" y2="356" stroke="#111111" stroke-width="1.0" />
  <line x1="916" y1="352" x2="916" y2="356" stroke="#111111" stroke-width="1.0" />
  <text x="562" y="368" class="tick-lbl">0</text>
  <text x="680" y="368" class="tick-lbl">1000</text>
  <text x="798" y="368" class="tick-lbl">2000</text>
  <text x="916" y="368" class="tick-lbl">3000 ms</text>

  <text x="726" y="396" class="txt-cap">(d) Example full-duplex flame chart: non-blocking &amp; preemptible</text>
</svg>
</body>
</html>
"""


def main():
    chrome = find_chrome()
    FIG_PDF.parent.mkdir(parents=True, exist_ok=True)
    PREVIEW_PNG.parent.mkdir(parents=True, exist_ok=True)

    with tempfile.TemporaryDirectory() as td:
        html_path = Path(td) / "fig1.html"
        raw_pdf = Path(td) / "raw.pdf"
        html_path.write_text(SVG_CONTENT, encoding="utf-8")

        subprocess.run(
            [
                chrome,
                "--headless=new",
                "--disable-gpu",
                "--no-pdf-header-footer",
                f"--print-to-pdf={raw_pdf}",
                f"file://{html_path}",
            ],
            check=True,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )

        doc = fitz.open(str(raw_pdf))
        page = doc[0]
        pw, ph = page.rect.width, page.rect.height
        rects = []
        for d in page.get_drawings():
            r = d["rect"]
            if r.width >= pw * 0.98 and r.height >= ph * 0.98:
                continue
            rects.append(r)
        for b in page.get_text("blocks"):
            rects.append(fitz.Rect(b[:4]))
        union = rects[0]
        for r in rects[1:]:
            union |= r
        pad = 3.5
        crop = fitz.Rect(
            max(0, union.x0 - pad),
            max(0, union.y0 - pad),
            min(pw, union.x1 + pad),
            min(ph, union.y1 + pad),
        )
        page.set_cropbox(crop)
        doc.save(str(FIG_PDF))

        doc2 = fitz.open(str(FIG_PDF))
        pix = doc2[0].get_pixmap(dpi=220)
        pix.save(str(PREVIEW_PNG))
        print(f"Saved vector PDF to {FIG_PDF} (crop={crop}) and preview to {PREVIEW_PNG}")


if __name__ == "__main__":
    main()
