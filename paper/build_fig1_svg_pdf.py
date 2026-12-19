#!/usr/bin/env python3
"""
Builds Figure 1 (`paper/figures/fig1_paradigm_overview.pdf`) following
Anthropic's "Building Effective Agents" minimal diagram aesthetic and
Zhuang Liu's `figure-guide`:
  - Pure white background, ZERO outer wrapper cards, ZERO nested dashed containers, ZERO divider lines
  - Thin crisp black (`#111111`) borders and sharp thin arrows
  - Arial regular (non-bold) typography sized cleanly to match paper captions
  - Symmetric left/right visual centers and tight vector PDF bounding-box cropping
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
    size: 920px 220px;
    margin: 0;
  }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: 920px;
    height: 220px;
    font-family: Arial, Helvetica, sans-serif;
    overflow: hidden;
  }
</style>
</head>
<body>
<svg id="root-svg" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 920 212" width="920" height="212">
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
      .txt-cap   { font: 400 13px Arial, Helvetica, sans-serif; fill: #111111; text-anchor: middle; }
    </style>

    <marker id="arr-blk" viewBox="0 0 10 10" refX="8.2" refY="5" markerWidth="5.6" markerHeight="5.6" orient="auto-start-reverse">
      <path d="M 0 1.6 L 8.6 5 L 0 8.4 z" fill="#111111" />
    </marker>
    <marker id="arr-red" viewBox="0 0 10 10" refX="8.2" refY="5" markerWidth="5.6" markerHeight="5.6" orient="auto-start-reverse">
      <path d="M 0 1.6 L 8.6 5 L 0 8.4 z" fill="#9a3412" />
    </marker>
  </defs>

  <!-- ================= (a) LEFT: TURN-BASED AGENT LOOP (x: 16..426, center=221) ================= -->
  <!-- Environment -->
  <rect x="16" y="70" width="98" height="46" rx="5" class="box-env" />
  <text x="65" y="97" class="txt-main">Environment</text>

  <!-- Arrow: Environment -> Model -->
  <line x1="114" y1="93" x2="158" y2="93" stroke="#111111" stroke-width="1.25" marker-end="url(#arr-blk)" />
  <text x="136" y="84" class="txt-edge">turn</text>

  <!-- Model -->
  <rect x="162" y="70" width="98" height="46" rx="5" class="box-model" />
  <text x="211" y="97" class="txt-main">Model</text>

  <!-- Blocking Tool -->
  <rect x="318" y="70" width="108" height="46" rx="5" class="box-block" />
  <text x="372" y="91" class="txt-main">Tool</text>
  <text x="372" y="106" class="txt-warn">blocking</text>

  <!-- Top curve: Model -> Tool -->
  <path d="M 246 70 Q 290 40 334 68" fill="none" stroke="#111111" stroke-width="1.25" marker-end="url(#arr-blk)" />
  <text x="290" y="45" class="txt-edge">call</text>

  <!-- Bottom curve: Tool -> Model (Wait / stalls) -->
  <path d="M 334 116 Q 290 146 246 118" fill="none" stroke="#9a3412" stroke-width="1.25" marker-end="url(#arr-red)" />
  <text x="290" y="151" class="txt-warn">wait (stalls model)</text>

  <!-- Caption (a) -->
  <text x="221" y="198" class="txt-cap">(a) Turn-based loop: slow tools stall the model</text>


  <!-- ================= (b) RIGHT: FULL-DUPLEX AGENT LOOP (x: 484..904, center=694) ================= -->
  <!-- Live Stream -->
  <rect x="484" y="30" width="98" height="46" rx="5" class="box-env" />
  <text x="533" y="51" class="txt-main">Live Stream</text>
  <text x="533" y="66" class="txt-sub">video + speech</text>

  <!-- Bidirectional continuous arrows: Live Stream <-> Full-Duplex Model -->
  <line x1="582" y1="47" x2="626" y2="47" stroke="#111111" stroke-width="1.25" marker-end="url(#arr-blk)" />
  <line x1="628" y1="60" x2="584" y2="60" stroke="#111111" stroke-width="1.25" marker-end="url(#arr-blk)" />

  <!-- Full-Duplex Model -->
  <rect x="630" y="30" width="126" height="46" rx="5" class="box-model" />
  <text x="693" y="51" class="txt-main">Full-Duplex Model</text>
  <text x="693" y="66" class="txt-sub">never stalls</text>

  <!-- Inline Fast Tool (Horizontal non-blocking fast path) -->
  <line x1="756" y1="47" x2="798" y2="47" stroke="#111111" stroke-width="1.25" marker-end="url(#arr-blk)" />
  <line x1="800" y1="60" x2="758" y2="60" stroke="#111111" stroke-width="1.25" marker-end="url(#arr-blk)" />

  <rect x="802" y="30" width="102" height="46" rx="5" class="box-fast" />
  <text x="853" y="51" class="txt-main">Fast Tool</text>
  <text x="853" y="66" class="txt-sub">&lt; 1 ms inline</text>

  <!-- Detached Slow Tool (Async fork off-loop below) -->
  <rect x="636" y="120" width="114" height="44" rx="5" class="box-slow" />
  <text x="693" y="140" class="txt-main">Slow Tool</text>
  <text x="693" y="155" class="txt-sub">async detached</text>

  <!-- Downward fork: Model -> Slow Tool -->
  <path d="M 670 76 L 670 116" fill="none" stroke="#111111" stroke-width="1.2" stroke-dasharray="4 2.5" marker-end="url(#arr-blk)" />
  <text x="646" y="102" class="txt-edge">fork</text>

  <!-- Upward receipt: Slow Tool -> Model -->
  <path d="M 716 120 L 716 80" fill="none" stroke="#111111" stroke-width="1.2" stroke-dasharray="4 2.5" marker-end="url(#arr-blk)" />
  <text x="744" y="102" class="txt-edge">receipt</text>

  <!-- Caption (b) -->
  <text x="694" y="198" class="txt-cap">(b) Full-duplex loop: slow tools detach off-loop</text>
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
            # Ignore full-page background fill rect added by Chromium print-to-pdf
            if r.width >= pw * 0.98 and r.height >= ph * 0.98:
                continue
            rects.append(r)
        for b in page.get_text("blocks"):
            rects.append(fitz.Rect(b[:4]))
        union = rects[0]
        for r in rects[1:]:
            union |= r
        pad = 3.0
        crop = fitz.Rect(
            max(0, union.x0 - pad),
            max(0, union.y0 - pad),
            min(pw, union.x1 + pad),
            min(ph, union.y1 + pad),
        )
        page.set_cropbox(crop)
        doc.save(str(FIG_PDF))

        doc2 = fitz.open(str(FIG_PDF))
        pix = doc2[0].get_pixmap(dpi=240)
        pix.save(str(PREVIEW_PNG))
        print(f"Saved vector PDF to {FIG_PDF} (crop={crop}) and preview to {PREVIEW_PNG}")


if __name__ == "__main__":
    main()
