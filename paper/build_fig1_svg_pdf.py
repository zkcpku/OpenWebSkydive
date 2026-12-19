#!/usr/bin/env python3
"""
Builds Figure 1 (`paper/figures/fig1_paradigm_overview.pdf`) as an ultra-clean,
minimalist Anthropic "Building Effective Agents"-style side-by-side Agent Loop diagram.
"""

import subprocess
import tempfile
from pathlib import Path
import pymupdf as fitz

ROOT = Path(__file__).resolve().parent.parent
FIG_PDF = ROOT / "paper" / "figures" / "fig1_paradigm_overview.pdf"
PREVIEW_PNG = Path("/Users/tencent_go/.gemini/antigravity-cli/brain/7080fecb-17b4-4f22-97e4-ee8fe90f77b8/scratch/fig1_preview.png")


def find_chrome() -> str:
    candidates = [
        Path.home() / "Library/Caches/ms-playwright/chromium-1243/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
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
    size: 1000px 300px;
    margin: 0;
  }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: 1000px;
    height: 300px;
    background: #ffffff;
    font-family: Arial, Helvetica, -apple-system, sans-serif;
    overflow: hidden;
  }
</style>
</head>
<body>
<svg id="root-svg" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 292" width="1000" height="292">
  <defs>
    <style>
      .card-hd { fill: #faf8f5; stroke: #e5ded5; stroke-width: 1.4; }
      .card-fd { fill: #f7f7fc; stroke: #d4d0ec; stroke-width: 1.5; }

      .loop-hd { fill: #ffffff; stroke: #bfb6aa; stroke-width: 1.5; stroke-dasharray: 6 4; }
      .loop-fd { fill: #ffffff; stroke: #6355b5; stroke-width: 1.6; stroke-dasharray: 6 4; }

      .badge-hd { fill: #f1ece4; stroke: #cfc6ba; stroke-width: 1.1; }
      .badge-fd { fill: #ece8fe; stroke: #8d82cf; stroke-width: 1.1; }

      .pill-neutral { fill: #ffffff; stroke: #a89f94; stroke-width: 1.4; }
      .pill-human   { fill: #eff6ff; stroke: #2b6cb0; stroke-width: 1.45; }
      .pill-standby { fill: #eefbf3; stroke: #2f855a; stroke-width: 1.45; }

      .node-llm-hd  { fill: #f6f5fa; stroke: #847ab8; stroke-width: 1.45; }
      .node-tool-hd { fill: #fff1ec; stroke: #d97757; stroke-width: 1.5; }

      .node-llm-fd  { fill: #f2efff; stroke: #5546a8; stroke-width: 1.65; }
      .node-fast    { fill: #ebfaf2; stroke: #22804d; stroke-width: 1.5; }
      .node-slow    { fill: #fff9eb; stroke: #c07018; stroke-width: 1.45; stroke-dasharray: 4 2.5; }

      .title-hd { font: 700 13.5px Arial, Helvetica, sans-serif; fill: #3f3a36; }
      .title-fd { font: 700 13.5px Arial, Helvetica, sans-serif; fill: #2d256b; }

      .badge-txt-hd { font: 600 10.5px Arial, Helvetica, sans-serif; fill: #57534e; text-anchor: middle; }
      .badge-txt-fd { font: 700 10.5px Arial, Helvetica, sans-serif; fill: #3e338c; text-anchor: middle; }

      .node-h { font: 700 12.2px Arial, Helvetica, sans-serif; fill: #1f2937; text-anchor: middle; }
      .node-s { font: 500 10px Arial, Helvetica, sans-serif; fill: #6b7280; text-anchor: middle; }
      .node-s-coral { font: 600 10px Arial, Helvetica, sans-serif; fill: #c2410c; text-anchor: middle; }
      .node-s-green { font: 600 10px Arial, Helvetica, sans-serif; fill: #1e7546; text-anchor: middle; }
      .node-s-amber { font: 600 10px Arial, Helvetica, sans-serif; fill: #a85d0f; text-anchor: middle; }
      .node-s-blue  { font: 600 10px Arial, Helvetica, sans-serif; fill: #2563eb; text-anchor: middle; }

      .edge-gray  { font: 600 10.2px Arial, Helvetica, sans-serif; fill: #57534e; text-anchor: middle; }
      .edge-coral { font: 700 10.3px Arial, Helvetica, sans-serif; fill: #c2410c; text-anchor: middle; }
      .edge-green { font: 700 10px Arial, Helvetica, sans-serif; fill: #1e7546; text-anchor: middle; }
      .edge-amber { font: 700 10px Arial, Helvetica, sans-serif; fill: #a85d0f; text-anchor: middle; }
      .edge-blue  { font: 600 10px Arial, Helvetica, sans-serif; fill: #2563eb; text-anchor: middle; }

      . takeaway-hd { font: 600 11.2px Arial, Helvetica, sans-serif; fill: #9a3412; text-anchor: middle; }
      . takeaway-fd { font: 600 11.2px Arial, Helvetica, sans-serif; fill: #3b2f87; text-anchor: middle; }
    </style>

    <marker id="m-gray" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="5.8" markerHeight="5.8" orient="auto-start-reverse">
      <path d="M 0 1.5 L 8.5 5 L 0 8.5 z" fill="#8a8178" />
    </marker>
    <marker id="m-coral" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="5.8" markerHeight="5.8" orient="auto-start-reverse">
      <path d="M 0 1.5 L 8.5 5 L 0 8.5 z" fill="#d97757" />
    </marker>
    <marker id="m-blue" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="5.8" markerHeight="5.8" orient="auto-start-reverse">
      <path d="M 0 1.5 L 8.5 5 L 0 8.5 z" fill="#2b6cb0" />
    </marker>
    <marker id="m-violet" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="5.8" markerHeight="5.8" orient="auto-start-reverse">
      <path d="M 0 1.5 L 8.5 5 L 0 8.5 z" fill="#5546a8" />
    </marker>
    <marker id="m-green" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="5.8" markerHeight="5.8" orient="auto-start-reverse">
      <path d="M 0 1.5 L 8.5 5 L 0 8.5 z" fill="#22804d" />
    </marker>
    <marker id="m-amber" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="5.8" markerHeight="5.8" orient="auto-start-reverse">
      <path d="M 0 1.5 L 8.5 5 L 0 8.5 z" fill="#c07018" />
    </marker>
  </defs>

  <!-- ================= (a) LEFT PANEL: TURN-BASED AGENT LOOP ================= -->
  <rect x="8" y="8" width="446" height="276" rx="14" class="card-hd" />
  <text x="26" y="34" class="title-hd">(a) Turn-Based Agent Loop</text>

  <!-- Dashed Harness Container -->
  <rect x="110" y="64" width="242" height="164" rx="14" class="loop-hd" />
  <rect x="163" y="55" width="136" height="18" rx="9" class="badge-hd" />
  <text x="231" y="68" class="badge-txt-hd">Turn-Locked Harness</text>

  <!-- Human pill -->
  <rect x="22" y="126" width="64" height="40" rx="20" class="pill-neutral" />
  <text x="54" y="150" class="node-h">Human</text>

  <line x1="86" y1="146" x2="124" y2="146" stroke="#8a8178" stroke-width="1.6" marker-end="url(#m-gray)" />

  <!-- LLM node -->
  <rect x="128" y="120" width="82" height="52" rx="12" class="node-llm-hd" />
  <text x="169" y="150" class="node-h">LLM</text>

  <!-- Tool node -->
  <rect x="252" y="120" width="84" height="52" rx="12" class="node-tool-hd" />
  <text x="294" y="144" class="node-h">Tool</text>
  <text x="294" y="159" class="node-s-coral">blocking</text>

  <!-- Curved Loop Arrows: LLM <-> Tool -->
  <path d="M 186 120 Q 231 90 274 118" fill="none" stroke="#8a8178" stroke-width="1.65" marker-end="url(#m-gray)" />
  <text x="231" y="98" class="edge-gray">Action</text>

  <path d="M 276 172 Q 231 202 188 174" fill="none" stroke="#d97757" stroke-width="1.8" marker-end="url(#m-coral)" />
  <text x="231" y="207" class="edge-coral">Wait (stalls LLM)</text>

  <!-- Exit -> Stop pill -->
  <line x1="352" y1="146" x2="374" y2="146" stroke="#8a8178" stroke-width="1.6" marker-end="url(#m-gray)" />

  <rect x="378" y="126" width="62" height="40" rx="20" class="pill-neutral" />
  <text x="409" y="150" class="node-h">Stop</text>

  <!-- Takeaway -->
  <text x="231" y="258" font-family="Arial, Helvetica, sans-serif" font-size="11.2" font-weight="600" fill="#9a3412" text-anchor="middle">Slow tools freeze the loop; user cannot interrupt mid-turn.</text>


  <!-- ================= (b) RIGHT PANEL: FULL-DUPLEX AGENT LOOP ================= -->
  <rect x="468" y="8" width="524" height="276" rx="14" class="card-fd" />
  <text x="486" y="34" class="title-fd">(b) Full-Duplex Agent Loop</text>

  <!-- Dashed Real-Time Harness Container -->
  <rect x="586" y="64" width="298" height="164" rx="14" class="loop-fd" />
  <rect x="647" y="55" width="176" height="18" rx="9" class="badge-fd" />
  <text x="735" y="68" class="badge-txt-fd">Real-Time Stream Harness</text>

  <!-- Human Live Stream pill -->
  <rect x="482" y="121" width="68" height="50" rx="22" class="pill-human" />
  <text x="516" y="143" class="node-h">Human</text>
  <text x="516" y="157" class="node-s-blue">stream</text>

  <!-- Continuous bidirectional stream -->
  <line x1="550" y1="139" x2="598" y2="139" stroke="#2b6cb0" stroke-width="1.7" marker-end="url(#m-blue)" />
  <line x1="600" y1="153" x2="552" y2="153" stroke="#5546a8" stroke-width="1.6" marker-end="url(#m-violet)" />

  <!-- Full-Duplex Model node -->
  <rect x="602" y="110" width="100" height="72" rx="13" class="node-llm-fd" />
  <text x="652" y="138" class="node-h">Full-Duplex</text>
  <text x="652" y="153" class="node-h">Model</text>
  <text x="652" y="169" class="node-s-green">never stalls</text>

  <!-- Fast Tool (< 1 ms) -->
  <rect x="770" y="82" width="100" height="50" rx="12" class="node-fast" />
  <text x="820" y="104" class="node-h">Fast Tool</text>
  <text x="820" y="119" class="node-s-green">&lt; 1 ms inline</text>

  <!-- Slow Tool (Async) -->
  <rect x="770" y="160" width="100" height="50" rx="12" class="node-slow" />
  <text x="820" y="182" class="node-h">Slow Tool</text>
  <text x="820" y="197" class="node-s-amber">async detached</text>

  <!-- Clean Dual-Speed Loops -->
  <!-- Fast inline loop -->
  <path d="M 702 124 Q 736 96 766 101" fill="none" stroke="#22804d" stroke-width="1.75" marker-end="url(#m-green)" />
  <path d="M 770 116 Q 738 134 706 135" fill="none" stroke="#22804d" stroke-width="1.55" marker-end="url(#m-green)" />

  <!-- Slow non-blocking async loop -->
  <path d="M 702 158 Q 738 160 766 176" fill="none" stroke="#c07018" stroke-width="1.7" stroke-dasharray="4 2.5" marker-end="url(#m-amber)" />
  <path d="M 770 194 Q 736 210 705 174" fill="none" stroke="#2b6cb0" stroke-width="1.6" stroke-dasharray="4 2.5" marker-end="url(#m-blue)" />
  <text x="736" y="213" class="edge-blue">receipt</text>

  <!-- Bidirectional Hot Standby -->
  <line x1="884" y1="140" x2="912" y2="140" stroke="#22804d" stroke-width="1.6" marker-end="url(#m-green)" />
  <line x1="914" y1="152" x2="886" y2="152" stroke="#2b6cb0" stroke-width="1.6" marker-end="url(#m-blue)" />

  <rect x="916" y="126" width="64" height="40" rx="20" class="pill-standby" />
  <text x="948" y="150" class="node-h">Standby</text>

  <!-- Takeaway -->
  <text x="730" y="258" font-family="Arial, Helvetica, sans-serif" font-size="11.2" font-weight="600" fill="#3b2f87" text-anchor="middle">Fast tools run inline; slow tools detach async — never dragging down the model.</text>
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
        rects = [d["rect"] for d in page.get_drawings()]
        for b in page.get_text("blocks"):
            rects.append(fitz.Rect(b[:4]))
        union = rects[0]
        for r in rects[1:]:
            union |= r
        pad = 4.0
        crop = fitz.Rect(
            max(0, union.x0 - pad),
            max(0, union.y0 - pad),
            min(page.rect.width, union.x1 + pad),
            min(page.rect.height, union.y1 + pad),
        )
        page.set_cropbox(crop)
        doc.save(str(FIG_PDF))

        doc2 = fitz.open(str(FIG_PDF))
        pix = doc2[0].get_pixmap(dpi=220)
        pix.save(str(PREVIEW_PNG))
        print(f"Saved vector PDF to {FIG_PDF} (crop={crop}) and preview to {PREVIEW_PNG}")


if __name__ == "__main__":
    main()
