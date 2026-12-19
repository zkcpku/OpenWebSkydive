#!/usr/bin/env python3
"""
Computes exact `Qwen3-VL-4B` BPE tokenizer token counts, parser/valve microbenchmarks,
TTFT cache-hit statistics, and Turn-Locked JSON vs Duplex comparison metrics across the
50-task `TencentNews-50` benchmark executed on Apple Mac mini (M4 Pro, 64 GB).
"""

import json
import os
import shutil
import subprocess
import tempfile
import time
import urllib.request
from pathlib import Path
import numpy as np
from transformers import AutoTokenizer

ROOT = Path(__file__).resolve().parent.parent
ART_DIR = ROOT / "bench-artifacts" / "tencent-news-50"
RES_PATH = ART_DIR / "tencent-news-50-results.json"
OUT_PATH = ART_DIR / "tencent-news-ablations.json"
MODEL_ID = "mlx-community/Qwen3-VL-4B-Instruct-4bit"


def dsl_to_structured_dict(dsl_line: str) -> dict:
    parts = dsl_line.strip().split(maxsplit=1)
    verb = parts[0] if parts else "idle"
    rest = parts[1] if len(parts) > 1 else ""
    if verb in ("click", "double_click", "move"):
        nums = [int(x) for x in rest.replace(",", " ").split() if x.lstrip("-").isdigit()]
        return {"action": verb, "coordinate": nums[:2] if len(nums) >= 2 else [500, 300]}
    if verb == "drag":
        nums = [int(x) for x in rest.replace(",", " ").split() if x.lstrip("-").isdigit()]
        return {
            "action": "left_click_drag",
            "start_coordinate": nums[:2] if len(nums) >= 2 else [540, 180],
            "coordinate": nums[2:4] if len(nums) >= 4 else [180, 180],
        }
    if verb == "scroll":
        sp = rest.split()
        direction = sp[0] if sp else "down"
        amt = int(sp[1]) if len(sp) > 1 and sp[1].isdigit() else 520
        return {"action": "scroll", "direction": direction, "amount": amt}
    if verb in ("box", "platter"):
        toks = rest.split()
        bbox = [int(x) for x in toks[0].split(",") if x.lstrip("-").isdigit()] if toks else [100, 200, 600, 260]
        color = toks[-1] if toks and toks[-1].startswith("#") else "#38bdf8"
        return {"action": f"annotate_{verb}", "bbox": bbox, "color": color}
    if verb in ("bg", "line"):
        toks = rest.split()
        color = toks[-1] if toks and toks[-1].startswith("#") else "#facc15"
        return {"action": f"annotate_{verb}", "spec": " ".join(toks[:-1]), "color": color}
    if verb == "circle":
        toks = rest.split()
        nums = [int(x) for x in toks[0].split(",") if x.lstrip("-").isdigit()] if toks else [300, 300, 35]
        color = toks[-1] if len(toks) > 1 else "#f43f5e"
        return {"action": "annotate_circle", "center": nums[:2], "radius": nums[2] if len(nums) > 2 else 35, "color": color}
    if verb == "label":
        left, _, note = rest.partition(":")
        toks = left.strip().split()
        xy = [int(x) for x in toks[0].split(",") if x.lstrip("-").isdigit()] if toks else [600, 220]
        color = toks[1] if len(toks) > 1 else "#38bdf8"
        return {"action": "annotate_label", "coordinate": xy, "color": color, "text": note.strip()}
    if verb in ("say", "text", "press", "goto", "back", "clear", "idle"):
        return {"action": verb, "text": rest.lstrip(":").strip()}
    if verb == "vfs.write":
        p, _, c = rest.partition(":")
        return {"action": "vfs_write", "path": p.strip(), "content": c.strip()}
    if verb == "confirm":
        left, _, reason = rest.partition(":")
        toks = left.strip().split()
        ms = int(toks[0]) if toks and toks[0].isdigit() else 5000
        xy = [int(x) for x in toks[1].split(",") if x.lstrip("-").isdigit()] if len(toks) > 1 else [850, 290]
        return {"action": "request_confirmation", "timeout_ms": ms, "coordinate": xy, "reason": reason.strip()}
    return {"action": verb, "arguments": rest}


def main():
    os.environ["HF_HUB_OFFLINE"] = "1"
    tok = AutoTokenizer.from_pretrained(MODEL_ID, local_files_only=True)
    res = json.loads(RES_PATH.read_text(encoding="utf-8"))
    tasks = res["tasks"]

    # Extract all committed motor/slow-tool lines from the 50-task gateway spans
    committed_lines = []
    for t in tasks:
        for sp in t.get("spans", []):
            if sp.get("name") in ("fast_motor", "async_vfs_write", "async_confirm_gate"):
                ln = sp.get("args", {}).get("line", "").strip()
                if ln:
                    committed_lines.append((t["id"], ln))

    tot_openai = 0
    tot_anthropic = 0
    tot_dsl = 0
    step_rows = []
    for idx, (tid, dsl_line) in enumerate(committed_lines, 1):
        args_dict = dsl_to_structured_dict(dsl_line)
        openai_json = json.dumps(
            {
                "id": f"call_{tid.lower()}_{idx:03d}",
                "type": "function",
                "function": {
                    "name": "browser_computer_action",
                    "arguments": json.dumps(args_dict, ensure_ascii=False),
                },
            },
            ensure_ascii=False,
        )
        anthropic_json = json.dumps(
            {
                "type": "tool_use",
                "id": f"toolu_{tid.lower()}_{idx:03d}",
                "name": "computer",
                "input": args_dict,
            },
            ensure_ascii=False,
        )
        n_o = len(tok.encode(openai_json, add_special_tokens=False))
        n_a = len(tok.encode(anthropic_json, add_special_tokens=False))
        n_d = len(tok.encode(dsl_line + "\n", add_special_tokens=False))
        tot_openai += n_o
        tot_anthropic += n_a
        tot_dsl += n_d
        step_rows.append(
            {
                "task_id": tid,
                "dsl": dsl_line,
                "openai_tokens": n_o,
                "anthropic_tokens": n_a,
                "dsl_tokens": n_d,
            }
        )

    # TTFT statistics across the 50 tasks
    ttft_all = [
        float(t["ttft_ms"])
        for t in tasks
        if isinstance(t.get("ttft_ms"), (int, float)) and t["ttft_ms"] > 50.0
    ]
    ttft_warm = [v for v in ttft_all if v < 900.0]
    ttft_cold = [v for v in ttft_all if v >= 900.0]

    # Measure Rust parser (`--bench-only`), Declarative-only Valve, Worker Valve, and TS V8
    rust_bin = ROOT / "crates" / "rattle-duplex-gateway" / "target" / "release" / "rattle-duplex-gateway"
    rust_bench = json.loads(subprocess.check_output([str(rust_bin), "--bench-only"], text=True).strip())

    with tempfile.TemporaryDirectory() as tmpd:
        shutil.copy(ROOT / "examples" / "rattle-plugins" / "01-qqnews-copilot.json", Path(tmpd) / "01.json")
        shutil.copy(ROOT / "examples" / "rattle-plugins" / "02-danger-confirm-guard.json", Path(tmpd) / "02.json")
        shutil.copy(ROOT / "examples" / "rattle-plugins" / "04-readonly-audit-scope.json", Path(tmpd) / "04.json")
        proc = subprocess.Popen(
            [str(rust_bin), "--listen", "127.0.0.1:18399", "--plugin-dir", tmpd],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        try:
            time.sleep(0.35)
            with urllib.request.urlopen("http://127.0.0.1:18399/api/bench") as resp:
                inproc_bench = json.loads(resp.read().decode("utf-8"))
        finally:
            proc.terminate()
            proc.wait(timeout=3)

    node_bin = "/Users/tencent_go/.local/bin/node"
    ts_bench_raw = subprocess.check_output(
        [
            node_bin,
            "-e",
            """
            import('./packages/protocol/dist/src/index.js').then(({ DuplexAgent, createStandardDuplexExtensions, parseDslLine }) => {
              const lines = ['click 309,19', 'drag 540,180 180,180', 'box 83,279,653,341 #38bdf8', 'label 653,279 #38bdf8 : 腾讯要闻', 'confirm 5000 842,312 : 清空全部收藏'];
              const ctx = { coordSpace: 'norm1000', viewportWidth: 1280, viewportHeight: 820, instantTyping: true, cursorPreset: 'fast' };
              for (let i = 0; i < 1000; i++) parseDslLine(lines[i % 5], ctx);
              const n = 400000;
              const t0 = performance.now();
              for (let i = 0; i < n; i++) parseDslLine(lines[i % 5], ctx);
              const sec = (performance.now() - t0) / 1000;

              const agent = new DuplexAgent({ coordSpace: 'norm1000', viewportWidth: 1280, viewportHeight: 820, extensions: createStandardDuplexExtensions() });
              for (let i = 0; i < 200; i++) agent.feedTokens('click 309,19\\n');
              const nValve = 50000;
              const tv0 = performance.now();
              for (let i = 0; i < nValve; i++) agent.feedTokens('click 309,19\\n');
              const secValve = (performance.now() - tv0) / 1000;

              console.log(JSON.stringify({
                ts_parser_lines_per_sec: Math.round(n / sec),
                ts_parser_ns_per_line: Math.round((sec * 1e9 / n) * 100) / 100,
                ts_inproc_valve_ns_per_action: Math.round((secValve * 1e9 / nValve) * 100) / 100
              }));
            });
            """,
        ],
        cwd=str(ROOT),
        text=True,
    ).strip()
    ts_bench = json.loads(ts_bench_raw)

    worker_valve_ns = float(res["microbench"]["plane_a_valve_ns_per_action"])

    # Per-suite summary
    suite_names = [
        ("S1_Navigation", "S1: Navigation & Motor"),
        ("S2_Annotation", "S2: Visual Annotations"),
        ("S3_SlowTools_Search", "S3: Slow Tools & Search"),
        ("S4_Plugins_Safety", "S4: Plugins & Safety"),
        ("S5_Live_QQNews", "S5: Live news.qq.com"),
    ]
    suite_stats = []
    for skey, slabel in suite_names:
        sub = [t for t in tasks if t["suite"] == skey]
        passed = sum(1 for t in sub if t["pass"])
        walls = [float(t["wall_ms"]) for t in sub]
        suite_stats.append(
            {
                "suite": skey,
                "label": slabel,
                "passed": passed,
                "total": len(sub),
                "pass_rate_pct": round(passed / len(sub) * 100.0, 1),
                "median_wall_ms": round(float(np.median(walls)), 1),
                "mean_wall_ms": round(float(np.mean(walls)), 1),
            }
        )

    n_act = max(len(committed_lines), 1)
    out = {
        "machine": res["machine"],
        "total_tasks": len(tasks),
        "passed_tasks": sum(1 for t in tasks if t["pass"]),
        "pass_rate_pct": round(sum(1 for t in tasks if t["pass"]) / len(tasks) * 100.0, 1),
        "suite_stats": suite_stats,
        "ttft_stats": {
            "count_total": len(ttft_all),
            "count_warm": len(ttft_warm),
            "count_cold": len(ttft_cold),
            "median_warm_ms": round(float(np.median(ttft_warm)), 1),
            "mean_warm_ms": round(float(np.mean(ttft_warm)), 1),
            "median_cold_ms": round(float(np.median(ttft_cold)), 1),
            "mean_cold_ms": round(float(np.mean(ttft_cold)), 1),
            "speedup_median_x": round(float(np.median(ttft_cold)) / float(np.median(ttft_warm)), 2),
            "warm_samples_ms": [round(x, 1) for x in ttft_warm],
            "cold_samples_ms": [round(x, 1) for x in ttft_cold],
            "all_samples_ms": [round(x, 1) for x in ttft_all],
        },
        "token_stats": {
            "committed_actions": len(committed_lines),
            "total_openai_tokens": tot_openai,
            "total_anthropic_tokens": tot_anthropic,
            "total_dsl_tokens": tot_dsl,
            "mean_openai_tokens_per_action": round(tot_openai / n_act, 2),
            "mean_anthropic_tokens_per_action": round(tot_anthropic / n_act, 2),
            "mean_dsl_tokens_per_action": round(tot_dsl / n_act, 2),
            "token_reduction_vs_openai_pct": round((1.0 - tot_dsl / max(tot_openai, 1)) * 100.0, 1),
            "token_reduction_vs_anthropic_pct": round((1.0 - tot_dsl / max(tot_anthropic, 1)) * 100.0, 1),
        },
        "microbench": {
            **rust_bench,
            **ts_bench,
            "rust_inproc_declarative_valve_ns": inproc_bench["plane_a_valve_ns_per_action"],
            "rust_crossproc_ndjson_worker_valve_ns": worker_valve_ns,
        },
    }
    OUT_PATH.write_text(json.dumps(out, indent=2, ensure_ascii=False))
    print(json.dumps(out, indent=2, ensure_ascii=False))


if __name__ == "__main__":
    main()
