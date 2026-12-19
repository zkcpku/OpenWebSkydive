#!/usr/bin/env python3
"""
Builds Figure 1 (`paper/figures/fig1_paradigm_overview.pdf`) as a crisp, light-theme,
Anthropic-style minimalist vector Agent Loop comparison diagram using SVG -> Headless Chrome
vector PDF -> PyMuPDF tight bounding-box crop.
"""

import os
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
    size: 1040px 490px;
    margin: 0;
  }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: 1040px;
    height: 490px;
    background: #ffffff;
    font-family: Arial, Helvetica, -apple-system, sans-serif;
    overflow: hidden;
  }
</style>
</head>
<body>
<svg id="root-svg" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1040 482" width="1040" height="482">
  <defs>
    <style>
      .band-hd { fill: #faf8f5; stroke: #ded6cd; stroke-width: 1.3; }
      .band-fd { fill: #f7f7fd; stroke: #c4bfe2; stroke-width: 1.5; }

      .loop-hd { fill: #ffffff; stroke: #b5aba0; stroke-width: 1.45; stroke-dasharray: 6 4; }
      .loop-fd { fill: #ffffff; stroke: #483e8c; stroke-width: 1.65; stroke-dasharray: 7 4; }

      .badge-hd { fill: #f1ece6; stroke: #c5bbb0; stroke-width: 1.1; }
      .badge-fd { fill: #ede9fe; stroke: #483e8c; stroke-width: 1.15; }

      .node-neutral { fill: #ffffff; stroke: #8a8178; stroke-width: 1.35; }
      .node-warn    { fill: #fff4ee; stroke: #d97757; stroke-width: 1.5; }
      .node-in      { fill: #eff6ff; stroke: #1b76d2; stroke-width: 1.45; }
      .node-model   { fill: #f4f2fc; stroke: #483e8c; stroke-width: 1.6; }
      .node-valve   { fill: #faf9fe; stroke: #483e8c; stroke-width: 1.4; }
      .node-fast    { fill: #ecfdf5; stroke: #15803d; stroke-width: 1.45; }
      .node-slow    { fill: #fffbeb; stroke: #b45309; stroke-width: 1.4; }
      .node-standby { fill: #f0fdf4; stroke: #15803d; stroke-width: 1.45; }

      .sec-title-hd { font: 700 13px Arial, Helvetica, sans-serif; fill: #44403c; }
      .sec-sub-hd   { font: 400 11.4px Arial, Helvetica, sans-serif; fill: #78716c; }
      .sec-title-fd { font: 700 13.2px Arial, Helvetica, sans-serif; fill: #312e81; }
      .sec-sub-fd   { font: 600 11.4px Arial, Helvetica, sans-serif; fill: #483e8c; }

      .scope-lbl-hd { font: 700 10.5px Arial, Helvetica, sans-serif; fill: #57534e; text-anchor: middle; }
      .scope-lbl-fd { font: 700 10.6px Arial, Helvetica, sans-serif; fill: #312e81; text-anchor: middle; }

      .box-h        { font: 700 12px Arial, Helvetica, sans-serif; fill: #1f2937; text-anchor: middle; }
      .box-s        { font: 400 10.2px Arial, Helvetica, sans-serif; fill: #6b7280; text-anchor: middle; }
      .box-s-violet { font: 600 10.2px Arial, Helvetica, sans-serif; fill: #483e8c; text-anchor: middle; }
      .box-s-blue   { font: 600 10.2px Arial, Helvetica, sans-serif; fill: #1b76d2; text-anchor: middle; }
      .box-s-green  { font: 600 10.2px Arial, Helvetica, sans-serif; fill: #15803d; text-anchor: middle; }
      .box-s-amber  { font: 600 10.1px Arial, Helvetica, sans-serif; fill: #b45309; text-anchor: middle; }
      .box-s-coral  { font: 600 10.2px Arial, Helvetica, sans-serif; fill: #c2410c; text-anchor: middle; }

      .edge-gray   { font: 600 10.1px Arial, Helvetica, sans-serif; fill: #57534e; text-anchor: middle; }
      .edge-coral  { font: 700 10.2px Arial, Helvetica, sans-serif; fill: #c2410c; text-anchor: middle; }
      .edge-violet { font: 700 10.2px Arial, Helvetica, sans-serif; fill: #483e8c; text-anchor: middle; }
      .edge-blue   { font: 600 10.2px Arial, Helvetica, sans-serif; fill: #1b76d2; text-anchor: middle; }
      .edge-green  { font: 700 10.1px Arial, Helvetica, sans-serif; fill: #15803d; text-anchor: middle; }
    </style>

    <marker id="arr-gray" viewBox="0 0 10 10" refX="8.2" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
      <path d="M 0 1.4 L 8.6 5 L 0 8.6 z" fill="#78716c" />
    </marker>
    <marker id="arr-coral" viewBox="0 0 10 10" refX="8.2" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
      <path d="M 0 1.4 L 8.6 5 L 0 8.6 z" fill="#d97757" />
    </marker>
    <marker id="arr-violet" viewBox="0 0 10 10" refX="8.2" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
      <path d="M 0 1.4 L 8.6 5 L 0 8.6 z" fill="#483e8c" />
    </marker>
    <marker id="arr-blue" viewBox="0 0 10 10" refX="8.2" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
      <path d="M 0 1.4 L 8.6 5 L 0 8.6 z" fill="#1b76d2" />
    </marker>
    <marker id="arr-green" viewBox="0 0 10 10" refX="8.2" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
      <path d="M 0 1.4 L 8.6 5 L 0 8.6 z" fill="#15803d" />
    </marker>
    <marker id="arr-amber" viewBox="0 0 10 10" refX="8.2" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
      <path d="M 0 1.4 L 8.6 5 L 0 8.6 z" fill="#b45309" />
    </marker>
  </defs>

  <!-- ===================== (a) TURN-LOCKED AGENT LOOP ===================== -->
  <rect x="10" y="8" width="1020" height="176" rx="10" class="band-hd" />
  <text x="22" y="29" class="sec-title-hd">(a) Traditional Turn-Locked Agent Loop</text>
  <text x="274" y="29" class="sec-sub-hd">— Blocking while-loop: slow tool execution &amp; async hooks stall the model</text>

  <!-- Synchronous Loop Container (aligned x=244..838) -->
  <rect x="244" y="48" width="594" height="122" rx="10" class="loop-hd" />
  <rect x="341" y="39" width="400" height="18" rx="9" class="badge-hd" />
  <text x="541" y="52" class="scope-lbl-hd">Synchronous Agentic Loop  (while has_tool_calls: model &amp; world freeze)</text>

  <!-- Left Input: User Prompt (aligned x=22..158) -->
  <rect x="22" y="72" width="136" height="52" rx="8" class="node-neutral" />
  <text x="90" y="94" class="box-h">User Prompt</text>
  <text x="90" y="110" class="box-s">waits for Turn-EOS</text>

  <line x1="158" y1="98" x2="254" y2="98" stroke="#78716c" stroke-width="1.6" marker-end="url(#arr-gray)" />
  <text x="201" y="90" class="edge-gray">prompt</text>

  <!-- LLM Node (aligned x=258..432) -->
  <rect x="258" y="72" width="174" height="52" rx="8" class="node-neutral" />
  <text x="345" y="94" class="box-h">LLM Generates</text>
  <text x="345" y="110" class="box-s">65-tok JSON envelope</text>

  <!-- Blocking Arrow: LLM -> Tool -->
  <line x1="432" y1="98" x2="602" y2="98" stroke="#d97757" stroke-width="1.9" marker-end="url(#arr-coral)" />
  <text x="517" y="88" class="edge-coral">❶ Wait "}" + await hook</text>
  <text x="517" y="112" class="box-s-coral">(head-of-line stall)</text>

  <!-- Blocking Tool Execution Node -->
  <rect x="606" y="72" width="218" height="52" rx="8" class="node-warn" />
  <text x="715" y="94" class="box-h">Blocking Tool Execution</text>
  <text x="715" y="110" class="box-s-coral">drags down model (100–5,000 ms)</text>

  <!-- Feedback Arc: Tool -> LLM (vertical legs strictly in y=124..140; label strictly below at y=156) -->
  <path d="M 715 124 L 715 134 Q 715 140 707 140 L 353 140 Q 345 140 345 134 L 345 127"
        fill="none" stroke="#d97757" stroke-width="1.55" marker-end="url(#arr-coral)" />
  <text x="530" y="156" class="edge-coral">❷ Append full screenshot + tool result → O(T) KV invalidation (2,597 ms TTFT)</text>

  <!-- Loop Exit -> Final Answer (aligned x=874..1014) -->
  <line x1="838" y1="98" x2="870" y2="98" stroke="#78716c" stroke-width="1.6" marker-end="url(#arr-gray)" />
  <text x="854" y="89" class="edge-gray">exit</text>

  <rect x="874" y="72" width="140" height="52" rx="8" class="node-neutral" />
  <text x="944" y="94" class="box-h">Final Answer</text>
  <text x="944" y="110" class="box-s">barge-in blocked</text>


  <!-- ===================== (b) FULL-DUPLEX AGENT LOOP ===================== -->
  <rect x="10" y="196" width="1020" height="276" rx="10" class="band-fd" />
  <text x="22" y="218" class="sec-title-fd">(b) Full-Duplex Agent Loop (Real-Time Stream Harness)</text>
  <text x="376" y="218" class="sec-sub-fd">— Real-time priority: non-blocking harness &amp; dual-speed tools never drag down the model</text>

  <!-- Continuous Stream Harness Container (aligned x=244..838) -->
  <rect x="244" y="242" width="594" height="216" rx="10" class="loop-fd" />
  <rect x="311" y="233" width="460" height="18" rx="9" class="badge-fd" />
  <text x="541" y="246" class="scope-lbl-fd">Continuous Stream Harness  (Causal Epoch e<tspan dy="2.5" font-size="8.2px">k</tspan><tspan dy="-2.5"> · LIFO Revertible ∂Γ · Pinned VerbMask)</tspan></text>

  <!-- Left Input: Live Sensory Stream S_in (aligned x=22..158) -->
  <rect x="22" y="286" width="136" height="96" rx="8" class="node-in" />
  <text x="90" y="309" class="box-h">Live Stream S<tspan dy="2.5" font-size="9px">in</tspan></text>
  <text x="90" y="327" class="box-s-blue">60 fps Visual Tail τ<tspan dy="2.2" font-size="8px">k</tspan></text>
  <text x="90" y="344" class="box-s-blue">200 ms Speech Clauses</text>
  <text x="90" y="362" class="box-s-coral">Barge-in ("Stop!")</text>

  <!-- Two clean non-crossing entry channels (86 px wide gap x=158..244, centered at x=201) -->
  <line x1="158" y1="312" x2="254" y2="312" stroke="#d97757" stroke-width="1.7" stroke-dasharray="5 3" marker-end="url(#arr-coral)" />
  <text x="201" y="303" class="edge-coral">steer → e<tspan dy="2.2" font-size="8px">k</tspan><tspan dy="-2.2">++</tspan></text>

  <line x1="158" y1="356" x2="254" y2="356" stroke="#1b76d2" stroke-width="1.8" marker-end="url(#arr-blue)" />
  <text x="201" y="347" class="edge-blue">coSpeak + τ<tspan dy="2.2" font-size="8px">k</tspan></text>

  <!-- Full-Duplex Model Node (aligned x=258..432) -->
  <rect x="258" y="286" width="174" height="96" rx="8" class="node-model" />
  <text x="345" y="309" class="box-h">Full-Duplex Model</text>
  <text x="345" y="327" class="box-s-violet">Streams 13-tok Line DSL</text>
  <text x="345" y="344" class="box-s-violet">9.9× KV-Cache Hit (261 ms)</text>
  <text x="345" y="362" class="box-s-green">Never waits on slow tools</text>

  <!-- Stream DSL -> Plane A Valve -->
  <line x1="432" y1="334" x2="484" y2="334" stroke="#483e8c" stroke-width="1.85" marker-end="url(#arr-violet)" />
  <text x="458" y="325" class="edge-violet">195 ns</text>
  <text x="458" y="348" class="box-s">parse</text>

  <!-- Plane A Sync Valve -->
  <rect x="488" y="296" width="116" height="76" rx="8" class="node-valve" />
  <text x="546" y="319" class="box-h">Plane A Valve</text>
  <text x="546" y="337" class="box-s-violet">Sync &lt; 11 µs</text>
  <text x="546" y="354" class="box-s">fail-closed · rewrite</text>

  <!-- Dual-Speed Non-Blocking Fork -->
  <path d="M 604 320 L 620 320 Q 627 320 627 312 L 627 298 Q 627 290 635 290 L 646 290"
        fill="none" stroke="#15803d" stroke-width="1.85" marker-end="url(#arr-green)" />
  <path d="M 604 348 L 620 348 Q 627 348 627 356 L 627 370 Q 627 378 635 378 L 646 378"
        fill="none" stroke="#b45309" stroke-width="1.7" stroke-dasharray="4 2.5" marker-end="url(#arr-amber)" />

  <!-- Path 1: Fast Inline Actions (< 1 ms) -->
  <rect x="650" y="262" width="174" height="58" rx="8" class="node-fast" />
  <text x="737" y="282" class="box-h">❶ Fast Actions (&lt; 1 ms)</text>
  <text x="737" y="298" class="box-s-green">move · click · scroll · box</text>
  <text x="737" y="312" class="box-s">inline sub-frame actuation</text>

  <!-- Path 2: Detached Slow Tools (0 ms model stall) -->
  <rect x="650" y="348" width="174" height="60" rx="8" class="node-slow" />
  <text x="737" y="368" class="box-h">❷ Slow Tools (Detached)</text>
  <text x="737" y="384" class="box-s-amber">confirm 5s · VFS · worker</text>
  <text x="737" y="398" class="box-s">off-loop async (0 ms stall)</text>

  <!-- Non-blocking Epoch-Fenced Return Bus (vertical legs strictly y=386..425; label strictly below at y=443) -->
  <path d="M 737 408 L 737 419 Q 737 425 729 425 L 353 425 Q 345 425 345 419 L 345 386"
        fill="none" stroke="#1b76d2" stroke-width="1.65" marker-end="url(#arr-blue)" />
  <text x="541" y="443" class="edge-blue">❸ Async ToolReceipt &amp; motor_ack — accepted iff source_epoch == e<tspan dy="2.2" font-size="8px">k</tspan><tspan dy="-2.2"> (stale work dropped in O(1))</tspan></text>

  <!-- Bidirectional Hot Standby (aligned x=874..1014) -->
  <line x1="838" y1="324" x2="870" y2="324" stroke="#15803d" stroke-width="1.65" marker-end="url(#arr-green)" />
  <text x="854" y="316" class="edge-green">idle</text>

  <line x1="870" y1="346" x2="838" y2="346" stroke="#1b76d2" stroke-width="1.6" marker-end="url(#arr-blue)" />
  <text x="854" y="359" class="edge-blue">wake</text>

  <rect x="874" y="296" width="140" height="76" rx="8" class="node-standby" />
  <text x="944" y="319" class="box-h">Hot Standby</text>
  <text x="944" y="337" class="box-s-green">explicit "." (stays live)</text>
  <text x="944" y="354" class="box-s">warm KV; instant wake</text>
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
        # Compute tight bounding box over all vector drawings & text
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

        # Save crisp 220-dpi preview PNG for visual inspection
        doc2 = fitz.open(str(FIG_PDF))
        pix = doc2[0].get_pixmap(dpi=220)
        pix.save(str(PREVIEW_PNG))
        print(f"Saved vector PDF to {FIG_PDF} (crop={crop}) and preview to {PREVIEW_PNG}")


if __name__ == "__main__":
    main()
