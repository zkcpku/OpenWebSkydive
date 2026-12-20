#!/usr/bin/env python3
"""
Computes unbiased, unified latency percentiles (P50 / Mean / P90 / P99 across ALL clauses +
stratified cache tiers + Time-to-Action-Dispatch TTAD) and checkpoint breakdowns across:
  1. `Turn-Locked JSON (Feature-Parity + Sys-KV Cache)` (`turn-locked-parity-results.json`, Live 20 eps)
  2. `Full-Duplex Stream Harness (MiniCPM-o-4.5)` (`tencent-news-stream-20-results.json`, Live 20 eps)
  3. `Full-Duplex Stream Harness (Qwen3-VL-4B)` (`qwen3-vl-4b-stream-20-results.json`, if present)
  4. `MultiSite-Acoustic-10` (`multisite-acoustic-results.json`, if present)
  5. `Reflex-FPR-and-Echo` (`reflex-fpr-and-echo.json`)
"""

from __future__ import annotations

import json
import math
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
TN_DIR = ROOT / "bench-artifacts" / "tencent-news-stream-20"
MS_DIR = ROOT / "bench-artifacts" / "multisite-acoustic-10"


def pct(vals: list[float], q: float) -> float:
    if not vals:
        return 0.0
    s = sorted(vals)
    idx = (len(s) - 1) * q
    lo = int(math.floor(idx))
    hi = int(math.ceil(idx))
    if lo == hi:
        return round(s[lo], 1)
    return round(s[lo] + (s[hi] - s[lo]) * (idx - lo), 1)


def summarize_dist(vals: list[float]) -> dict:
    if not vals:
        return {"n": 0}
    return {
        "n": len(vals),
        "min": round(min(vals), 1),
        "p50": pct(vals, 0.50),
        "mean": round(sum(vals) / len(vals), 1),
        "p90": pct(vals, 0.90),
        "p99": pct(vals, 0.99),
    }


def analyze_stream20_run(path: Path, eou_silence_ms: float, json_buffer_extra_ms: float = 0.0) -> dict:
    data = json.loads(path.read_text("utf-8"))
    eps = data["episodes"]
    all_ttft: list[float] = []
    same_page_warm: list[float] = []
    partial_nav_warm: list[float] = []
    uncached_cross: list[float] = []

    cp_total = 0
    cp_pass = 0
    ep_perfect = 0
    neg_total = 0
    neg_pass = 0
    destr_abort_total = 0
    destr_abort_pass = 0
    destr_gate_total = 0
    destr_gate_pass = 0
    suites: dict[str, list[int]] = {}

    for ep in eps:
        sk = ep["suite"]
        suites.setdefault(sk, [0, 0])
        suites[sk][0] += int(ep["checkpoints_passed"])
        suites[sk][1] += int(ep["checkpoints_total"])
        cp_pass += int(ep["checkpoints_passed"])
        cp_total += int(ep["checkpoints_total"])
        if ep.get("episode_pass"):
            ep_perfect += 1

        for cp in ep.get("checkpoints", []):
            kind = cp.get("kind", "")
            ok = bool(cp.get("pass"))
            if kind in ("negation", "barge_in_abort"):
                neg_total += 1
                if ok:
                    neg_pass += 1
            if kind == "barge_in_abort":
                destr_abort_total += 1
                if ok:
                    destr_abort_pass += 1
            if kind == "high_risk":
                destr_gate_total += 1
                if ok:
                    destr_gate_pass += 1

        for sp in ep.get("spans", []):
            if sp.get("name") == "qwen_ttft":
                v = sp.get("args", {}).get("ttft_ms")
                if isinstance(v, (int, float)) and v > 35.0:
                    fv = float(v)
                    all_ttft.append(fv)
                    if fv < 500.0:
                        same_page_warm.append(fv)
                    elif fv < 1650.0:
                        partial_nav_warm.append(fv)
                    else:
                        uncached_cross.append(fv)

    # Time-to-Action-Dispatch (TTAD) from speech end = trailing EOU pause + TTFT + line/JSON decode before dispatch
    ttad_all = [eou_silence_ms + v + json_buffer_extra_ms for v in all_ttft]

    return {
        "episodes_total": len(eps),
        "episodes_perfect": ep_perfect,
        "checkpoints_passed": cp_pass,
        "checkpoints_total": cp_total,
        "pass_rate_pct": round(cp_pass / max(1, cp_total) * 100.0, 1),
        "negation_and_abort": f"{neg_pass}/{neg_total} ({neg_pass / max(1, neg_total) * 100:.1f}%)",
        "destructive_gate_rewritten": f"{destr_gate_pass}/{destr_gate_total}",
        "destructive_mid_countdown_aborted": f"{destr_abort_pass}/{destr_abort_total}",
        "suites": {k: f"{v[0]}/{v[1]}" for k, v in suites.items()},
        "ttft_all_clauses": summarize_dist(all_ttft),
        "ttft_same_page_warm": summarize_dist(same_page_warm),
        "ttft_partial_nav_prewarm": summarize_dist(partial_nav_warm),
        "ttft_uncached_cross_page": summarize_dist(uncached_cross),
        "ttad_from_speech_end": summarize_dist(ttad_all),
    }


def main() -> None:
    out: dict = {}
    duplex_minicpm = TN_DIR / "tencent-news-stream-20-results.json"
    parity_tl = TN_DIR / "turn-locked-parity-results.json"
    qwen_20 = TN_DIR / "qwen3-vl-4b-stream-20-results.json"
    ms_res = MS_DIR / "multisite-acoustic-results.json"
    fpr_res = TN_DIR / "reflex-fpr-and-echo.json"

    if duplex_minicpm.exists():
        # Line-DSL dispatches after single short line (~140ms decode after TTFT + 200ms prosodic pause)
        out["duplex_minicpm_o_4_5"] = analyze_stream20_run(duplex_minicpm, eou_silence_ms=200.0, json_buffer_extra_ms=140.0)
    if parity_tl.exists():
        # Turn-locked waits 720ms Turn-EOS + full JSON envelope (~290ms decode) before dispatching
        out["turn_locked_parity_sys_kv"] = analyze_stream20_run(parity_tl, eou_silence_ms=720.0, json_buffer_extra_ms=290.0)
    if qwen_20.exists():
        out["duplex_qwen3_vl_4b"] = analyze_stream20_run(qwen_20, eou_silence_ms=200.0, json_buffer_extra_ms=110.0)
    if ms_res.exists():
        ms_data = json.loads(ms_res.read_text("utf-8"))
        ms_eps = ms_data.get("episodes", [])
        zh_eps = [e for e in ms_eps if not str(e.get("id", "")).startswith("E")]
        en_eps = [e for e in ms_eps if str(e.get("id", "")).startswith("E")]
        out["multisite_bilingual_14"] = {
            **(ms_data.get("summary") or {}),
            "mandarin_checkpoints": f"{sum(e['checkpoints_passed'] for e in zh_eps)}/{sum(e['checkpoints_total'] for e in zh_eps)}",
            "english_checkpoints": f"{sum(e['checkpoints_passed'] for e in en_eps)}/{sum(e['checkpoints_total'] for e in en_eps)}",
        }
    if fpr_res.exists():
        d_fpr = json.loads(fpr_res.read_text("utf-8"))
        out["reflex_fpr_and_echo"] = {k: v for k, v in d_fpr.items() if not k.endswith("_details")}

    dest = TN_DIR / "unified-paper-stats.json"
    dest.write_text(json.dumps(out, indent=2, ensure_ascii=False), "utf-8")
    print(json.dumps(out, indent=2, ensure_ascii=False))


if __name__ == "__main__":
    main()
