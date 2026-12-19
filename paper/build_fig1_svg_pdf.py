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

  <!-- (a) LEFT: TURN-BASED AGENT LOOP (x: 24..434, center=229) -->
  <rect x="24" y="54" width="98" height="46" rx="5" class="box-env" />
  <text x="73" y="81" class="txt-main">Environment</text>

  <line x1="122" y1="77" x2="166" y2="77" stroke="#111111" stroke-width="1.25" marker-end="url(#arr-blk)" />
  <text x="144" y="68" class="txt-edge">turn</text>

  <rect x="170" y="54" width="98" height="46" rx="5" class="box-model" />
  <text x="219" y="81" class="txt-main">Model</text>

  <rect x="326" y="54" width="108" height="46" rx="5" class="box-block" />
  <text x="380" y="75" class="txt-main">Tool</text>
  <text x="380" y="90" class="txt-warn">blocking</text>

  <path d="M 254 54 Q 298 24 342 52" fill="none" stroke="#111111" stroke-width="1.25" marker-end="url(#arr-blk)" />
  <text x="298" y="29" class="txt-edge">call</text>

  <path d="M 342 100 Q 298 130 254 102" fill="none" stroke="#9a3412" stroke-width="1.25" marker-end="url(#arr-red)" />
  <text x="298" y="135" class="txt-warn">wait (stalls model)</text>

  <text x="229" y="176" class="txt-cap">(a) Turn-based loop: slow tools stall the model</text>


  <!-- (b) RIGHT: FULL-DUPLEX AGENT LOOP (x: 496..916, center=706) -->
  <rect x="496" y="16" width="98" height="46" rx="5" class="box-env" />
  <text x="545" y="37" class="txt-main">Live Stream</text>
  <text x="545" y="52" class="txt-sub">video + speech</text>

  <line x1="594" y1="33" x2="638" y2="33" stroke="#111111" stroke-width="1.25" marker-end="url(#arr-blk)" />
  <line x1="640" y1="46" x2="596" y2="46" stroke="#111111" stroke-width="1.25" marker-end="url(#arr-blk)" />

  <rect x="642" y="16" width="126" height="46" rx="5" class="box-model" />
  <text x="705" y="37" class="txt-main">Full-Duplex Model</text>
  <text x="705" y="52" class="txt-sub">never stalls</text>

  <line x1="768" y1="33" x2="810" y2="33" stroke="#111111" stroke-width="1.25" marker-end="url(#arr-blk)" />
  <line x1="812" y1="46" x2="770" y2="46" stroke="#111111" stroke-width="1.25" marker-end="url(#arr-blk)" />

  <rect x="814" y="16" width="102" height="46" rx="5" class="box-fast" />
  <text x="865" y="37" class="txt-main">Fast Tool</text>
  <text x="865" y="52" class="txt-sub">&lt; 1 ms inline</text>

  <rect x="648" y="102" width="114" height="44" rx="5" class="box-slow" />
  <text x="705" y="122" class="txt-main">Slow Tool</text>
  <text x="705" y="137" class="txt-sub">async detached</text>

  <path d="M 682 62 L 682 98" fill="none" stroke="#111111" stroke-width="1.2" stroke-dasharray="4 2.5" marker-end="url(#arr-blk)" />
  <text x="658" y="86" class="txt-edge">fork</text>

  <path d="M 728 102 L 728 66" fill="none" stroke="#111111" stroke-width="1.2" stroke-dasharray="4 2.5" marker-end="url(#arr-blk)" />
  <text x="756" y="86" class="txt-edge">receipt</text>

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

  <!-- Sensory bars: Prompt at 0..110ms; User says "Stop!" at 1400ms (queued/ignored) -->
  <rect x="84" y="223" width="18" height="22" class="f-sens" />
  <rect x="249" y="223" width="16" height="22" fill="#fee2e2" stroke="#b91c1c" stroke-width="0.9" />

  <!-- Model bars: Cold Prefill + 71-tok JSON (0..920ms -> 108px), Stalled (920..2250ms), Re-prefill (2250..3000ms) -->
  <rect x="84" y="263" width="70" height="22" class="f-cold" />
  <text x="119" y="278" class="bar-lbl-d">Cold prefill</text>
  <rect x="154" y="263" width="38" height="22" class="f-dec" />
  <text x="173" y="278" class="bar-lbl-w">JSON</text>

  <!-- Stalled gap box -->
  <rect x="192" y="263" width="157" height="22" class="f-block" />
  <text x="270" y="278" class="stall-lbl">Model stalled (idle)</text>

  <!-- Second cold prefill after screenshot append -->
  <rect x="349" y="263" width="89" height="22" class="f-cold" />
  <text x="393" y="278" class="bar-lbl-d">Re-prefill</text>

  <!-- Blocking Tool bar (920..2250ms) -->
  <rect x="192" y="303" width="157" height="22" class="f-slow" />
  <text x="270" y="318" class="bar-lbl-w">Blocking tool (1.3 s wait)</text>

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

  <!-- Sensory: Clause 1 at 0ms, Barge-in "Stop!" at 1400ms (x=727), Clause 2 at 1650ms (x=757) -->
  <rect x="562" y="217" width="16" height="19" class="f-sens" />
  <rect x="727" y="217" width="12" height="19" fill="#dc2626" stroke="#111111" stroke-width="0.9" />
  <rect x="757" y="217" width="16" height="19" class="f-sens" />

  <!-- Model: Warm KV hit (550ms -> 65px) + compact Line DSL (24px), ZERO stall; then Epoch 2 turn at 1680..2280ms -->
  <rect x="570" y="251" width="62" height="19" class="f-warm" />
  <text x="601" y="264" class="bar-lbl-w">Warm KV</text>
  <rect x="632" y="251" width="32" height="19" class="f-dec" />
  <text x="648" y="264" class="bar-lbl-w">DSL</text>

  <!-- Epoch 2 warm response after barge-in -->
  <rect x="765" y="251" width="56" height="19" class="f-warm" />
  <text x="793" y="264" class="bar-lbl-w">Warm KV</text>
  <rect x="821" y="251" width="28" height="19" class="f-dec" />
  <text x="835" y="264" class="bar-lbl-w">DSL</text>

  <!-- Fast Tool (<1 ms inline ticks: box at 642, label at 658, clear at 844) -->
  <rect x="640" y="285" width="10" height="19" class="f-fast" />
  <rect x="656" y="285" width="10" height="19" class="f-fast" />
  <text x="692" y="298" class="bar-lbl-d">box / move</text>

  <rect x="843" y="285" width="12" height="19" class="f-fast" />
  <text x="875" y="298" class="bar-lbl-d">clear</text>

  <!-- Slow Tool (Detached async VFS / confirm running off-loop 664..727, fenced cleanly on epoch++!) -->
  <rect x="664" y="319" width="63" height="19" class="f-slow" />
  <text x="695" y="332" class="bar-lbl-w">Async</text>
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
