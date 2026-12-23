#!/usr/bin/env python3
"""
Builds and verifies a clean arXiv AutoTeX `.tar.gz` source archive (`paper/arxiv_submission.tar.gz`):
  - Includes ONLY `main.tex`, pre-compiled `main.bbl`, `acl.sty`, `acl_natbib.bst`, and the
    exact referenced vector PDFs in `figures/*.pdf`.
  - Strips all macOS extended attributes, `._*` AppleDouble files, `.DS_Store`, `.aux`, `.out`,
    `.log`, `.bib`, and local `.pdf` outputs, with deterministic uid/gid=0 tar headers.
  - Verifies standalone compilation in an isolated `/tmp` directory without `references.bib`.
"""

from __future__ import annotations

import os
import shutil
import subprocess
import tarfile
import tempfile
from pathlib import Path

PAPER_DIR = Path(__file__).resolve().parent
OUT_TAR = PAPER_DIR / "arxiv_submission.tar.gz"

REQUIRED_ROOT_FILES = [
    "main.tex",
    "main.bbl",
    "acl.sty",
    "acl_natbib.bst",
]

REQUIRED_FIGURES = [
    "figures/fig1_paradigm_overview.pdf",
    "figures/fig2_ttft_and_tokens.pdf",
    "figures/fig_accel_and_scaling.pdf",
    "figures/fig3_parser_and_valve.pdf",
    "figures/fig4_qqnews_live_traces.pdf",
    "figures/fig_cadence_stress.pdf",
    "figures/fig_external_and_dino.pdf",
    "figures/fig_flame_s1.pdf",
    "figures/fig_flame_s2.pdf",
    "figures/fig_flame_s3.pdf",
    "figures/fig_flame_s4.pdf",
]


def clean_tarinfo(ti: tarfile.TarInfo) -> tarfile.TarInfo:
    ti.uid = 0
    ti.gid = 0
    ti.uname = "root"
    ti.gname = "root"
    ti.pax_headers = {}
    return ti


def main() -> None:
    tex_head = "\n".join((PAPER_DIR / "main.tex").read_text("utf-8").splitlines()[:5])
    assert r"\pdfoutput=1" in tex_head, "First 5 lines of main.tex must contain \\pdfoutput=1 for arXiv AutoTeX!"

    for rel in REQUIRED_ROOT_FILES + REQUIRED_FIGURES:
        p = PAPER_DIR / rel
        if not p.exists() or p.stat().st_size == 0:
            raise FileNotFoundError(f"Missing required arXiv source file: {p}")

    with tarfile.open(OUT_TAR, "w:gz", format=tarfile.USTAR_FORMAT) as tf:
        for rel in REQUIRED_ROOT_FILES + REQUIRED_FIGURES:
            tf.add(PAPER_DIR / rel, arcname=rel, recursive=False, filter=clean_tarinfo)

    # Clean intermediate `.aux` / `.out` from `paper/` while keeping `main.bbl` for reproducibility
    for junk in ("main.aux", "main.out", "main.log", "main.blg"):
        jp = PAPER_DIR / junk
        if jp.exists():
            jp.unlink()

    # Verify standalone archive extraction & compilation WITHOUT `references.bib`!
    tectonic_bin = Path.home() / ".local" / "bin" / "tectonic"
    with tempfile.TemporaryDirectory(prefix="arxiv_verify_") as td:
        td_path = Path(td)
        with tarfile.open(OUT_TAR, "r:gz") as tf:
            names = tf.getnames()
            assert all(not Path(n).name.startswith(".") for n in names), f"Hidden files in archive: {names}"
            assert "references.bib" not in names and "main.pdf" not in names
            tf.extractall(td_path)

        subprocess.run([str(tectonic_bin), "-X", "compile", str(td_path / "main.tex")], check=True)
        out_pdf = td_path / "main.pdf"
        assert out_pdf.exists() and out_pdf.stat().st_size > 500_000

    size_kb = OUT_TAR.stat().st_size / 1024.0
    print(f"[arxiv-bundle] SUCCESS: {OUT_TAR} ({size_kb:.1f} KiB, {len(REQUIRED_ROOT_FILES) + len(REQUIRED_FIGURES)} files) compiled standalone with 0 errors!")


if __name__ == "__main__":
    main()
