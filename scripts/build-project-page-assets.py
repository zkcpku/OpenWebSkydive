#!/usr/bin/env python3
"""
Compiles the clean technical-report `paper/main.pdf`, runs `paper/check_paper.py`
and `paper/build_arxiv_bundle.py`, copies `paper/main.pdf` -> `docs/paper.pdf`,
and renders crisp 220-DPI Retina PNGs of the key paper vector figures into `docs/paper-figures/`.
"""

from __future__ import annotations

import shutil
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PAPER_DIR = ROOT / "paper"
DOCS_DIR = ROOT / "docs"
FIG_OUT = DOCS_DIR / "paper-figures"
TECTONIC = Path.home() / ".local" / "bin" / "tectonic"

FIGURES = [
    ("fig1_paradigm_overview.pdf", "fig1_paradigm_overview.png"),
    ("fig2_ttft_and_tokens.pdf", "fig2_ttft_and_tokens.png"),
    ("fig_accel_and_scaling.pdf", "fig_accel_and_scaling.png"),
    ("fig4_qqnews_live_traces.pdf", "fig4_qqnews_live_traces.png"),
    ("fig_cadence_stress.pdf", "fig_cadence_stress.png"),
    ("fig_external_and_dino.pdf", "fig_external_and_dino.png"),
]


def render_pdf_page1_to_png(pdf_path: Path, png_path: Path, scale: float = 2.6) -> None:
    # Try pypdfium2 or Quartz or sips/qlmanage
    try:
        import pypdfium2 as pdfium  # type: ignore

        doc = pdfium.PdfDocument(str(pdf_path))
        page = doc[0]
        bitmap = page.render(scale=scale)
        pil_image = bitmap.to_pil()
        pil_image.save(png_path, optimize=True)
        return
    except Exception:
        pass

    try:
        import fitz  # PyMuPDF  # type: ignore

        doc = fitz.open(str(pdf_path))
        pix = doc[0].get_pixmap(matrix=fitz.Matrix(scale, scale), alpha=False)
        pix.save(str(png_path))
        return
    except Exception:
        pass

    # macOS native sips fallback (high-res rasterization via qlmanage or sips)
    if shutil.which("pdftoppm"):
        prefix = png_path.with_suffix("")
        subprocess.run(
            ["pdftoppm", "-png", "-r", "220", "-singlefile", str(pdf_path), str(prefix)],
            check=True,
        )
        return

    # macOS Swift CoreGraphics PDFPage renderer (100% built-in on every Mac, crisp vector anti-aliasing!)
    swift_code = f"""
import Foundation
import AppKit
import PDFKit

let url = URL(fileURLWithPath: "{pdf_path.as_posix()}")
guard let doc = PDFDocument(url: url), let page = doc.page(at: 0) else {{ exit(1) }}
let bounds = page.bounds(for: .mediaBox)
let scale: CGFloat = {scale}
let w = Int(bounds.width * scale)
let h = Int(bounds.height * scale)
let rep = NSBitmapImageRep(
    bitmapDataPlanes: nil, pixelsWide: w, pixelsHigh: h,
    bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
    colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0
)!
NSGraphicsContext.saveGraphicsState()
NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
if let ctx = NSGraphicsContext.current?.cgContext {{
    ctx.setFillColor(CGColor.white)
    ctx.fill(CGRect(x: 0, y: 0, width: CGFloat(w), height: CGFloat(h)))
    ctx.scaleBy(x: scale, y: scale)
    page.draw(with: .mediaBox, to: ctx)
}}
NSGraphicsContext.restoreGraphicsState()
let data = rep.representation(using: .png, properties: [:])!
try! data.write(to: URL(fileURLWithPath: "{png_path.as_posix()}"))
"""
    subprocess.run(["swift", "-e", swift_code], check=True)


def main() -> None:
    FIG_OUT.mkdir(parents=True, exist_ok=True)

    print("1. Compiling paper/main.tex -> paper/main.pdf ...")
    subprocess.run([str(TECTONIC), "-X", "compile", str(PAPER_DIR / "main.tex")], check=True)
    subprocess.run(["python3", str(PAPER_DIR / "check_paper.py")], check=True)
    subprocess.run(["python3", str(PAPER_DIR / "build_arxiv_bundle.py")], check=True)

    main_pdf = PAPER_DIR / "main.pdf"
    docs_pdf = DOCS_DIR / "paper.pdf"
    shutil.copy2(main_pdf, docs_pdf)
    print(f"2. Synced {docs_pdf} ({docs_pdf.stat().st_size / 1024 / 1024:.2f} MB)")

    print("3. Rendering Retina figure PNGs for academic project page ...")
    for src_name, dst_name in FIGURES:
        src = PAPER_DIR / "figures" / src_name
        dst = FIG_OUT / dst_name
        render_pdf_page1_to_png(src, dst, scale=2.6)
        print(f"   {dst_name}: {dst.stat().st_size / 1024:.1f} KiB")


if __name__ == "__main__":
    main()
