#!/usr/bin/env python3
"""
Official CERN Zenodo Deposit REST API uploader for the OpenWebSkydive preprint.
Supports resuming existing drafts and fast streaming upload via curl.

Usage:
  python3 paper/submit_zenodo.py --token-file /Users/tencent_go/workspace/.zenodo_credentials.env --resume-draft 25646982
"""

from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
ZENODO_META_PATH = REPO_ROOT / ".zenodo.json"
PDF_PATH = REPO_ROOT / "paper" / "main.pdf"
UPLOAD_FILENAME = "Full-Duplex-Agents-Zhang-2026.pdf"
USER_AGENT = "OpenWebSkydiveUploader/0.2 (+https://zkcpku.github.io/OpenWebSkydive/; zhangkechi@pku.edu.cn)"


def load_token(token_file: str) -> str:
    token = os.environ.get("ZENODO_TOKEN", "").strip()
    if not token and token_file:
        for line in Path(token_file).read_text("utf-8").splitlines():
            line = line.strip()
            if line.startswith("ZENODO_TOKEN="):
                token = line.split("=", 1)[1].strip()
                break
    return token


def curl_json(method: str, url: str, token: str, payload: dict | None = None) -> dict:
    cmd = [
        "curl", "-sS", "--retry", "3", "--retry-all-errors", "--max-time", "90",
        "-X", method,
        "-H", f"Authorization: Bearer {token}",
        "-H", f"User-Agent: {USER_AGENT}",
    ]
    if payload is not None:
        cmd.extend(["-H", "Content-Type: application/json", "--data-binary", json.dumps(payload)])
    cmd.extend(["-w", "\n__HTTP_STATUS__:%{http_code}", url])
    res = subprocess.run(cmd, capture_output=True, text=True, check=False)
    if res.returncode != 0:
        raise RuntimeError(f"curl failed ({res.returncode}): {res.stderr}")
    out, _, status_str = res.stdout.rpartition("\n__HTTP_STATUS__:")
    code = int(status_str.strip() or "0")
    if code >= 400:
        raise RuntimeError(f"HTTP {code} on {method} {url}:\n{out}")
    return json.loads(out) if out.strip() else {}


def curl_upload_multipart(dep_id: int, host: str, token: str, pdf_path: Path, filename: str) -> dict:
    """Uploads PDF using Zenodo Deposit `/files` multipart endpoint (more reliable across proxies than raw PUT)."""
    url = f"{host}/api/deposit/depositions/{dep_id}/files"
    cmd = [
        "curl", "-sS", "--http1.1", "--retry", "3", "--retry-all-errors", "--max-time", "180",
        "-X", "POST",
        "-H", f"Authorization: Bearer {token}",
        "-H", f"User-Agent: {USER_AGENT}",
        "-F", f"name={filename}",
        "-F", f"file=@{pdf_path.as_posix()};filename={filename};type=application/pdf",
        "-w", "\n__HTTP_STATUS__:%{http_code}",
        url,
    ]
    res = subprocess.run(cmd, capture_output=True, text=True, check=False)
    if res.returncode != 0:
        raise RuntimeError(f"curl upload failed ({res.returncode}): {res.stderr}")
    out, _, status_str = res.stdout.rpartition("\n__HTTP_STATUS__:")
    code = int(status_str.strip() or "0")
    if code >= 400:
        raise RuntimeError(f"HTTP {code} uploading file to {url}:\n{out}")
    return json.loads(out) if out.strip() else {}


def main() -> None:
    parser = argparse.ArgumentParser(description="Publish OpenWebSkydive preprint to Zenodo via official REST API.")
    parser.add_argument("--sandbox", action="store_true")
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--no-publish", action="store_true")
    parser.add_argument("--token-file", type=str, default="")
    parser.add_argument("--resume-draft", type=int, default=0, help="Existing draft ID to reuse")
    args = parser.parse_args()

    meta = json.loads(ZENODO_META_PATH.read_text("utf-8"))
    if args.dry_run:
        print(f"[DRY-RUN OK] {PDF_PATH} ({PDF_PATH.stat().st_size / (1024*1024):.2f} MB) | {meta['title']}")
        return

    token = load_token(args.token_file)
    if not token:
        sys.exit("ERROR: Missing ZENODO_TOKEN.")

    host = "https://sandbox.zenodo.org" if args.sandbox else "https://zenodo.org"
    base_url = f"{host}/api/deposit/depositions"

    if args.resume_draft:
        print(f"1/4 Fetching existing draft {args.resume_draft} on {host} ...")
        dep = curl_json("GET", f"{base_url}/{args.resume_draft}", token)
    else:
        print(f"1/4 Creating deposition draft on {host} ...")
        dep = curl_json("POST", base_url, token, payload={})

    dep_id = dep["id"]
    existing_files = [f.get("filename") for f in dep.get("files", [])]
    prereserved_doi = dep.get("metadata", {}).get("prereserve_doi", {}).get("doi", "")
    print(f"    Draft ID: {dep_id} | Pre-reserved DOI: {prereserved_doi} | Existing files: {existing_files}")

    if UPLOAD_FILENAME not in existing_files:
        print(f"2/4 Uploading {UPLOAD_FILENAME} ({PDF_PATH.stat().st_size / (1024*1024):.2f} MB) via multipart ...")
        up = curl_upload_multipart(dep_id, host, token, PDF_PATH, UPLOAD_FILENAME)
        print(f"    Uploaded: {up.get('filename')} (checksum={up.get('checksum')})")
    else:
        print(f"2/4 File {UPLOAD_FILENAME} already uploaded on draft {dep_id}, skipping re-upload.")

    print("3/4 Attaching Preprint metadata (.zenodo.json) ...")
    updated = curl_json("PUT", f"{base_url}/{dep_id}", token, payload={"metadata": meta})
    print("    Metadata validated! Pre-reserved DOI:", updated.get("metadata", {}).get("prereserve_doi", {}).get("doi"))

    if args.no_publish:
        print(f"Draft ready for inspection: {host}/uploads/{dep_id}")
        return

    print("4/4 Publishing deposition & minting permanent DOI ...")
    pub = curl_json("POST", f"{base_url}/{dep_id}/actions/publish", token)
    doi = pub.get("doi") or pub.get("metadata", {}).get("prereserve_doi", {}).get("doi")
    rec_url = pub.get("links", {}).get("record_html") or pub.get("links", {}).get("html")
    print("\n=== PUBLISHED SUCCESSFULLY ===")
    print(f"DOI:        {doi}")
    print(f"DOI URL:    https://doi.org/{doi}")
    print(f"Record URL: {rec_url}")


if __name__ == "__main__":
    main()
