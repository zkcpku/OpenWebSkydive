#!/usr/bin/env python3
"""
Strict Automated `zlab-paper-guides` (`writing-guide`, `figure-guide`, `ai-paper-checking`)
and Self-Review Auditor for `paper/main.tex`, `paper/references.bib`, and `paper/main.pdf`.
"""

import json
import re
import sys
from pathlib import Path
import pymupdf as fitz

ROOT = Path(__file__).resolve().parent
TEX_PATH = ROOT / "main.tex"
BIB_PATH = ROOT / "references.bib"
PDF_PATH = ROOT / "main.pdf"
PAGE_OUT = Path(
    "/Users/tencent_go/.gemini/antigravity-cli/brain/32ec2d26-7469-4d00-ad09-5a9bcc46a15e/scratch/paper_pages"
)

BANNED_WORDS = [
    r"\bdelve\b", r"\bdelves\b", r"\bpivotal\b", r"\btapestry\b", r"\btestament\b",
    r"\brealm\b", r"\bunderscore\b", r"\bunderscores\b", r"\bcrucial\b", r"\bnovel\b",
    r"\bgroundbreaking\b", r"\bseamlessly\b", r"\bmeticulous\b", r"\bmeticulously\b",
]

BANNED_JARGON = [
    r"Stream Effect Algebra",
    r"Loop Calculus",
    r"Plane\s*A",
    r"Plane\s*B",
    r"Plane\s*C",
    r"Plane~A",
    r"Plane~B",
    r"Plane~C",
    r"Tier\s*1",
    r"Tier\s*2",
    r"Tier\s*3",
    r"Tier~1",
    r"Tier~2",
    r"Tier~3",
    r"Granularity-Graded Withholding",
    r"S-CoSpeak",
    r"D-SlowAsync",
    r"\bhupu\b",
    r"rattle-duplex-gateway",
    r"packages/\*",
    r"python/openskydive",
    r"/rain/a",
    r"Mac16,11",
    r"25E246",
    r"03-qqnews-topic-radar",
    r"04-readonly-audit-scope",
]

CONTRACTIONS = [
    r"\bdon't\b", r"\bdoesn't\b", r"\bdidn't\b", r"\bcan't\b", r"\bwon't\b",
    r"\bisn't\b", r"\baren't\b", r"\bwasn't\b", r"\bweren't\b", r"\bwe're\b", r"\bthey're\b",
    r"\bit's\b", r"\bwe've\b", r"\bthat's\b",
]


def strip_comments_and_listings(tex: str) -> str:
    no_lst = re.sub(r"\\begin\{lstlisting\}.*?\\end\{lstlisting\}", "", tex, flags=re.S)
    lines = []
    for line in no_lst.splitlines():
        m = re.search(r"(?<!\\)%", line)
        lines.append(line[: m.start()] if m else line)
    return "\n".join(lines)


def main():
    tex = TEX_PATH.read_text(encoding="utf-8")
    bib = BIB_PATH.read_text(encoding="utf-8")
    prose = strip_comments_and_listings(tex)

    issues = []

    # 1. Banned AI words (L.2, L.5)
    for pat in BANNED_WORDS:
        matches = re.findall(pat, prose, flags=re.I)
        if matches:
            issues.append(f"[L.2/L.5] Banned cliché matched {pat}: {matches}")

    # 2. Banned fabricated jargon & residual Hupu references (G.1)
    for pat in BANNED_JARGON:
        matches = re.findall(pat, tex, flags=re.I)
        if matches:
            issues.append(f"[G.1/Clean] Forbidden jargon or legacy reference matched {pat}: {matches[:5]}")

    # 3. Contractions (L.7)
    for pat in CONTRACTIONS:
        matches = re.findall(pat, prose, flags=re.I)
        if matches:
            issues.append(f"[L.7] Contraction matched {pat}: {matches}")

    # 4. Dashes check (L.9): zero `---` and minimal ` -- ` in prose
    if "---" in prose:
        issues.append("[L.9] Found `---` em-dash in prose")
    spaced_endashes = len(re.findall(r"\s--\s", prose))
    if spaced_endashes > 4:
        issues.append(f"[L.9] Excessive spaced en-dashes (` -- `) in prose: {spaced_endashes} (max 4)")

    # 5. Proofs / Theorems in main body before \appendix
    app_idx = prose.find(r"\appendix")
    main_body = prose[:app_idx] if app_idx != -1 else prose
    if r"\begin{proof}" in main_body or r"\begin{theorem}" in main_body or r"\begin{definition}" in main_body:
        issues.append("[Structure] Formal definition/theorem/proof environments must be in Appendix, not main body")

    # 6. Missing space or ~ before \citep / \citet (C.6)
    glued_cites = re.findall(r"[A-Za-z0-9\.\,\)]\\cite[pt]?\{", prose)
    if glued_cites:
        issues.append(f"[C.6] Missing space/~ before \\cite: {glued_cites}")

    # 7. Section order: Related Work BEFORE Conclusion (S.1) & \paragraph in Related Work (C.2)
    rel_idx = main_body.find(r"\section{Related Work}")
    conc_idx = main_body.find(r"\section{Conclusion")
    if rel_idx == -1 or conc_idx == -1 or rel_idx > conc_idx:
        issues.append("[S.1] Related Work must appear immediately before Conclusion")
    rel_block = main_body[rel_idx:conc_idx] if rel_idx != -1 and conc_idx != -1 else ""
    if r"\subsection" in rel_block:
        issues.append("[C.2] Related Work must use \\paragraph{} instead of \\subsection{}")

    # 8. No \subsubsection (S.4) and no orphan single \subsection (S.11)
    if r"\subsubsection" in prose:
        issues.append("[S.4] Found \\subsubsection")

    sections = re.split(r"\\section\*?\{", prose)[1:]
    for sec in sections:
        sec_title = sec.split("}", 1)[0]
        sub_count = len(re.findall(r"\\subsection\{", sec))
        if sub_count == 1:
            issues.append(f"[S.11] Orphan single \\subsection in section '{sec_title}'")

    # 9. Tabular vertical rules (figure-guide)
    for m in re.finditer(r"\\begin\{tabular\}\{([^}]*)\}", prose):
        if "|" in m.group(1):
            issues.append(f"[Table] Vertical rule '|' found in tabular spec: {m.group(1)}")

    # 10. Bibliography count & duplicate check (C.10, C.13)
    bib_keys = re.findall(r"@\w+\{([^,\s]+)\s*,", bib)
    if len(bib_keys) < 60:
        issues.append(f"[C.10] Expected >= 60 .bib references, got {len(bib_keys)}")
    if len(bib_keys) != len(set(bib_keys)):
        issues.append("[Bib] Duplicate .bib keys detected")

    cited_keys = set()
    for m in re.finditer(r"\\cite[pt]?\{([^}]+)\}", prose):
        for k in m.group(1).split(","):
            cited_keys.add(k.strip())
    missing_in_bib = cited_keys - set(bib_keys)
    if missing_in_bib:
        issues.append(f"[Bib] Cited keys missing from references.bib: {sorted(missing_in_bib)}")
    uncited_in_bib = set(bib_keys) - cited_keys
    if uncited_in_bib:
        issues.append(f"[Bib] Uncited keys in references.bib: {sorted(uncited_in_bib)}")

    # 11. Required figures check
    req_figs = [
        "fig1_paradigm_overview.pdf",
        "fig2_ttft_and_tokens.pdf",
        "fig_accel_and_scaling.pdf",
        "fig3_parser_and_valve.pdf",
        "fig4_qqnews_live_traces.pdf",
        "fig_external_and_dino.pdf",
        "fig_flame_s1.pdf",
        "fig_flame_s2.pdf",
        "fig_flame_s3.pdf",
        "fig_flame_s4.pdf",
    ]
    for fg in req_figs:
        if fg not in tex:
            issues.append(f"[Figure] {fg} is not included in main.tex")
        if not (ROOT / "figures" / fg).exists():
            issues.append(f"[Figure] figures/{fg} file missing on disk")

    # 12. PDF inspection via PyMuPDF
    pdf_stats = {}
    if PDF_PATH.exists():
        PAGE_OUT.mkdir(parents=True, exist_ok=True)
        for old_png in PAGE_OUT.glob("page_*.png"):
            old_png.unlink()
        doc = fitz.open(str(PDF_PATH))
        pdf_stats["pages"] = len(doc)
        unresolved_q = []
        for idx, page in enumerate(doc):
            txt = page.get_text("text")
            if "(?)" in txt or "[?]" in txt or "??" in txt:
                unresolved_q.append(idx + 1)
            pix = page.get_pixmap(dpi=150)
            pix.save(str(PAGE_OUT / f"page_{idx + 1:02d}.png"))
        if unresolved_q:
            issues.append(f"[PDF] Unresolved citation/ref '?' on pages: {unresolved_q}")
    else:
        issues.append("[PDF] main.pdf does not exist yet")

    report = {
        "ok": len(issues) == 0,
        "bib_entries": len(bib_keys),
        "unique_cited_entries": len(cited_keys),
        "spaced_endashes": spaced_endashes,
        "pdf_stats": pdf_stats,
        "issues": issues,
    }
    print(json.dumps(report, indent=2))
    if issues:
        sys.exit(1)


if __name__ == "__main__":
    main()
