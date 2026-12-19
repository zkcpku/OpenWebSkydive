#!/usr/bin/env python3
"""
Automated `zlab-paper-guides` (`writing-guide`, `figure-guide`, `ai-paper-checking`) auditor
for `paper/main.tex`, `paper/references.bib`, and compiled `paper/main.pdf`.
"""

import json
import re
import sys
from pathlib import Path
import fitz  # PyMuPDF

ROOT = Path(__file__).resolve().parent
TEX_PATH = ROOT / "main.tex"
BIB_PATH = ROOT / "references.bib"
PDF_PATH = ROOT / "main.pdf"
PAGE_OUT = Path("/Users/tencent_go/.gemini/antigravity-cli/brain/7080fecb-17b4-4f22-97e4-ee8fe90f77b8/scratch/paper_pages")

BANNED_WORDS = [
    r"\bdelve\b", r"\bdelves\b", r"\bpivotal\b", r"\btapestry\b", r"\btestament\b",
    r"\brealm\b", r"\bunderscore\b", r"\bunderscores\b", r"\bcrucial\b", r"\bnovel\b",
    r"\bgroundbreaking\b", r"\bseamlessly\b", r"\bmeticulous\b", r"\bmeticulously\b",
]

CONTRACTIONS = [
    r"\bdon't\b", r"\bdoesn't\b", r"\bdidn't\b", r"\bcan't\b", r"\bcannot\b" if False else r"\bwon't\b",
    r"\bisn't\b", r"\baren't\b", r"\bwasn't\b", r"\bweren't\b", r"\bwe're\b", r"\bthey're\b",
    r"\bit's\b", r"\bwe've\b", r"\bthat's\b",
]


def strip_comments_and_listings(tex: str) -> str:
    # Remove lstlisting environments for prose checks
    no_lst = re.sub(r"\\begin\{lstlisting\}.*?\\end\{lstlisting\}", "", tex, flags=re.S)
    lines = []
    for line in no_lst.splitlines():
        # Strip unescaped % comments
        m = re.search(r"(?<!\\)%", line)
        lines.append(line[: m.start()] if m else line)
    return "\n".join(lines)


def main():
    tex = TEX_PATH.read_text()
    bib = BIB_PATH.read_text()
    prose = strip_comments_and_listings(tex)

    issues = []

    # 1. Banned AI words (L.2, L.5)
    for pat in BANNED_WORDS:
        matches = re.findall(pat, prose, flags=re.I)
        if matches:
            issues.append(f"[L.2/L.5] Banned cliché matched {pat}: {matches}")

    # 2. Contractions (L.7)
    for pat in CONTRACTIONS:
        matches = re.findall(pat, prose, flags=re.I)
        if matches:
            issues.append(f"[L.7] Contraction matched {pat}: {matches}")

    # 3. Em-dashes `---` in prose (L.9)
    if "---" in prose:
        issues.append("[L.9] Found `---` em-dash in prose")

    # 4. Missing space or ~ before \citep / \citet (C.6)
    glued_cites = re.findall(r"[A-Za-z0-9\.\,\)]\\cite[pt]?\{", prose)
    if glued_cites:
        issues.append(f"[C.6] Missing space/~ before \\cite: {glued_cites}")

    # 5. Section order: Related Work BEFORE Conclusion (S.1) & \paragraph in Related Work (C.2)
    rel_idx = prose.find(r"\section{Related Work}")
    conc_idx = prose.find(r"\section{Conclusion")
    if rel_idx == -1 or conc_idx == -1 or rel_idx > conc_idx:
        issues.append("[S.1] Related Work must appear immediately before Conclusion")
    rel_block = prose[rel_idx:conc_idx] if rel_idx != -1 and conc_idx != -1 else ""
    if r"\subsection" in rel_block:
        issues.append("[C.2] Related Work must use \\paragraph{} instead of \\subsection{}")

    # 6. No \subsubsection (S.4) and no orphan single \subsection (S.11)
    if r"\subsubsection" in prose:
        issues.append("[S.4] Found \\subsubsection")

    sections = re.split(r"\\section\*?\{", prose)[1:]
    for sec in sections:
        sec_title = sec.split("}", 1)[0]
        sub_count = len(re.findall(r"\\subsection\{", sec))
        if sub_count == 1:
            issues.append(f"[S.11] Orphan single \\subsection in section '{sec_title}'")

    # 7. Tabular vertical rules (figure-guide)
    for m in re.finditer(r"\\begin\{tabular\}\{([^}]*)\}", prose):
        if "|" in m.group(1):
            issues.append(f"[Table] Vertical rule '|' found in tabular spec: {m.group(1)}")

    # 8. Bibliography count & duplicate check (C.10, C.13)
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

    # 9. PDF inspection via PyMuPDF
    pdf_stats = {}
    if PDF_PATH.exists():
        PAGE_OUT.mkdir(parents=True, exist_ok=True)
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
        "pdf_stats": pdf_stats,
        "issues": issues,
    }
    print(json.dumps(report, indent=2))
    if issues:
        sys.exit(1)


if __name__ == "__main__":
    main()
