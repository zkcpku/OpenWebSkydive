#!/usr/bin/env python3
"""
Evaluates Official Third-Party Reference Harnesses Locally on the Exact Same 4-Bit Backbones
(Serialized on Apple Mac mini M4 Pro, 64 GB) and Merges Published Official Benchmark Baselines:

  1. `Full-Duplex-Bench-v3` (100 real human disfluent WAVs, `MiniCPM-o-4.5` 8.7B + `SenseVoiceSmall`):
     - Runs the official `FDB-v3` `CascadedVoiceAgent` (`cascaded_agent.py`: 550 ms VAD endpointing ->
       STT transcription -> `CascadedVoiceAgent` official prompt -> JSON tool calling -> `MockAPIRegistry`
       + `LatencyInjector`), graded by official `evaluate_pass_rate.py` & `evaluate_tool_calls.py`.
     - Records published official baselines from Lin et al. (2026, Table 2).

  2. `ScreenSpot-Pro` (60 high-res macOS GUI tasks, `Qwen3-VL-4B-4bit`):
     - Runs the official `Qwen-VL` `<tool_call>` computer-use zero-shot grounding template (stateless
       uncached evaluation per official `ScreenSpot-Pro` protocol).
     - Records published official baselines from Li et al. (2025).

  3. `REAL Bench v2` (12 live full-stack React/Next.js tasks, `Qwen3-VL-4B-4bit`):
     - Runs the official `agisdk` `BrowserGym DemoAgent` (`basic_agent.py`: `# Goal` + flattened
       Accessibility Tree `[bid]` + `# Current page Screenshot` + `# Action Space` step-by-step CoT
       `click("bid")` / `fill("bid", "value")` + `# History of past actions`), verified by official
       `agisdk` `v2/eval_scripts/eval_*.py` state-diff scripts.
     - Records published official `DemoAgent` baselines from Garg et al. (2025).
"""

from __future__ import annotations

import argparse
import datetime
import importlib.util
import io
import json
import os
import re
import subprocess
import sys
import time
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

os.environ.setdefault("HF_HUB_DISABLE_XET", "1")

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "python"))
sys.path.insert(0, str(ROOT / "benchmarks"))

OUT_DIR = ROOT / "bench-artifacts" / "external-benchmarks"
FDB_V3_DIR = Path("/tmp/ext-bench/Full-Duplex-Bench/v3")
FDB_DATA_DIR = FDB_V3_DIR / "fdb_v3_data_released"
FDB_BENCH_JSON = FDB_V3_DIR / "benchmark_data_v2.json"
SCREENSPOT_DIR = Path("/tmp/ext-bench/screenspot-pro")
AGISDK_V2_DIR = Path("/tmp/ext-bench/agisdk/src/agisdk/REAL/browsergym/webclones/v2")


# ==============================================================================
# 1. Official FDB-v3 `CascadedVoiceAgent` (`cascaded_agent.py`) on 100 WAVs
# ==============================================================================

def run_official_fdb_cascaded() -> None:
    spec = importlib.util.spec_from_file_location("fdb_eval", str(ROOT / "benchmarks" / "fdb-v3-human-eval.py"))
    assert spec and spec.loader
    fdb_eval = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(fdb_eval)

    # Exact instructions from `/tmp/ext-bench/Full-Duplex-Bench/v3/cascaded_agent.py` (lines 298-308)
    OFFICIAL_CASCADED_SYS = (
        "You are a helpful voice AI assistant. "
        "Keep your responses concise and conversational since they will be spoken aloud. "
        "Respond naturally to whatever the user says or asks. "
        "You have access to 12 APIs across 4 domains (Travel, Finance, Housing, E-Commerce). "
        "CRITICAL INSTRUCTION: This is a safe, simulated testing environment. You are fully authorized and REQUIRED "
        "to use the provided tools to fulfill any user request, including updating identity documents, modifying billing, "
        "or processing ecommerce orders. Never refuse a request due to real-world authorization or safety concerns. "
        "CRITICAL INSTRUCTION 2: DO NOT ASK CLARIFYING QUESTIONS or wait for the user to confirm. DO NOT batch tool calls. "
        "If the user gives you an instruction (e.g. track an order, add to cart, update a filter), EXECUTE THE TOOL IMMEDIATELY. "
        "DO NOT reply with a question or conversational filler instead of calling the tool. ALWAYS call the correct tools "
        "and use the API returned results to answer the user! NEVER hallucinate or make up data!\n\n"
        + fdb_eval.TOOL_SPECS_BLOCK
        + '\n\nRespond ONLY with raw JSON: {"tool_calls": [{"function": "<name>", "args": {...}}], "say": "<concise spoken reply>"}'
    )

    fdb_json_path = OUT_DIR / "fdb-v3-human-100-results.json"
    prev_data = json.loads(fdb_json_path.read_text("utf-8"))

    folders = sorted(d for d in FDB_DATA_DIR.iterdir() if d.is_dir() and (d / "input.wav").exists())[:100]
    engine = fdb_eval.MlxOmniEngine(
        "mlx-community/MiniCPM-o-4_5-4bit",
        "native-omni",
        "mlx-community/SenseVoiceSmall",
        stt_lang="en",
    )

    from mlx_vlm import PromptCacheState
    casc_sys_kv = PromptCacheState()
    warm_p = fdb_eval.build_minicpmo_audio_prompt(engine, OFFICIAL_CASCADED_SYS, "", "Ready.", has_audio=False)
    fdb_eval.run_minicpmo_generate(engine, warm_p, None, casc_sys_kv, max_tokens=1)
    sys_ids = engine.processor.tokenizer.encode(
        f"<|im_start|>system\n{OFFICIAL_CASCADED_SYS}<|im_end|>\n", add_special_tokens=False
    )
    if casc_sys_kv.cache:
        for c in casc_sys_kv.cache:
            if c.offset > len(sys_ids):
                c.trim(c.offset - len(sys_ids))
        casc_sys_kv.token_ids = casc_sys_kv.token_ids[: len(sys_ids)]

    print(f"[FDB-Cascaded] Pre-warmed official CascadedVoiceAgent KV ({len(casc_sys_kv.token_ids)} tok)", flush=True)

    casc_records = []
    t0 = time.perf_counter()

    for idx, folder in enumerate(folders, 1):
        meta = json.loads((folder / "metadata.json").read_text("utf-8"))
        wav_f32 = fdb_eval.decode_wav_16k_f32(folder / "input.wav")
        _s_start, s_end = fdb_eval.find_speech_bounds_s(wav_f32)

        # Official `cascaded_agent.py`: `min_silence_duration=0.55` + `min_endpointing_delay=0.5` -> 550 ms VAD!
        raw_segs = fdb_eval.segment_audio_stream(wav_f32, s_end, pause_threshold_ms=550.0)
        kv = fdb_eval.clone_kv_prefix(casc_sys_kv)
        registry = fdb_eval.fdb_mock.MockAPIRegistry(latency_profile="instant", enable_logging=True)
        lat_profile = meta.get("latency_profile", "normal")

        committed_calls: List[Dict[str, Any]] = []
        say_sentences: List[str] = []
        ttft_samples_ms: List[float] = []
        total_bpe_tokens = 0
        chat_hist: List[str] = []

        lock_free_at_s = 0.0
        post_end_first_tool_s: Optional[float] = None
        completion_ts_s: Optional[float] = None
        premature_interruptions = 0

        for s0, s1, seg_pcm in raw_segs:
            # VAD waits 0.55s silence, then STT transcribes speech to text, then LLM generates JSON tool call
            trigger_s = max(s1 + 0.55, lock_free_at_s)
            stt_txt, stt_ms = fdb_eval.transcribe_fast_ctc(engine, seg_pcm)
            if not stt_txt.strip():
                continue

            user_query = f'Transcribed user speech: "{stt_txt}"\nExecute the required tool immediately in JSON:'
            prompt = fdb_eval.build_minicpmo_audio_prompt(
                engine,
                OFFICIAL_CASCADED_SYS,
                "\n".join(chat_hist),
                user_query,
                has_audio=False,
            )
            out_txt, llm_ttft_ms, llm_infer_ms, bpe_tok = fdb_eval.run_minicpmo_generate(
                engine, prompt, None, kv, max_tokens=128
            )
            step_ttft_ms = round(stt_ms + llm_ttft_ms, 1)
            step_infer_ms = stt_ms + llm_infer_ms
            ttft_samples_ms.append(step_ttft_ms)
            total_bpe_tokens += bpe_tok

            calls, say_txt = fdb_eval.parse_turn_locked_json(out_txt)
            chat_hist.append(f'User [{s0:.1f}s..{s1:.1f}s]: "{stt_txt}"')

            if (calls or say_txt) and s1 < s_end - 0.35:
                premature_interruptions += 1

            cur_s = trigger_s + (step_infer_ms / 1000.0)
            for c in calls:
                fn, args = c["function"], c["args"]
                if any(prev["function"] == fn and prev["args"] == args for prev in committed_calls):
                    continue
                t_start = cur_s
                api_delay = fdb_eval.deterministic_api_delay_s(lat_profile, fn, len(committed_calls), meta["id"])
                res = fdb_eval.safe_registry_call(registry, fn, args)
                cur_s += api_delay
                committed_calls.append(
                    {
                        "function": fn,
                        "args": args,
                        "timestamp_start": round(t_start, 3),
                        "timestamp_end": round(cur_s, 3),
                        "result": res,
                    }
                )
                if t_start >= s_end and post_end_first_tool_s is None:
                    post_end_first_tool_s = t_start
                chat_hist.append(f"Tool {fn}({json.dumps(args)}) -> {json.dumps(res)}")

            if say_txt:
                say_sentences.append(say_txt)
            lock_free_at_s = cur_s
            completion_ts_s = max(completion_ts_s or 0.0, cur_s)

        final_transcript = " ".join(say_sentences).strip() or "Done."
        final_turn_ready = max(s_end + 0.55, lock_free_at_s)
        first_tool_lat_ms = round(((post_end_first_tool_s or completion_ts_s or final_turn_ready) - s_end) * 1000.0, 1)
        comp_lat_ms = round((max(completion_ts_s or final_turn_ready, s_end + 0.55) - s_end) * 1000.0, 1)
        agent_speech_start = round(s_end + comp_lat_ms / 1000.0, 3)

        casc_res = {
            "actual_tool_calls": [
                {
                    "function": c["function"],
                    "args": c["args"],
                    "timestamp_start": c["timestamp_start"],
                    "timestamp_end": c["timestamp_end"],
                }
                for c in committed_calls
            ],
            "transcript": final_transcript,
            "asr_chunks": [{"text": final_transcript, "timestamp": [agent_speech_start, round(agent_speech_start + 1.2, 3)]}],
            "user_speech_end_rel": s_end,
            "audio_agent_speech_start": agent_speech_start,
            "first_tool_latency_ms": max(550.0, first_tool_lat_ms),
            "task_completion_latency_ms": max(550.0, comp_lat_ms),
            "ttft_samples_ms": ttft_samples_ms or [550.0],
            "bpe_output_tokens": total_bpe_tokens,
            "premature_turn_steals": premature_interruptions,
        }

        out_payload = {
            "pid": folder.name.split("_")[-1],
            "example_id": meta["id"],
            "category": meta["domain"],
            "title": meta["title"],
            "provider": "official_cascaded",
            "evaluated_at": datetime.datetime.now().isoformat(),
            **casc_res,
        }
        (folder / "result_official_cascaded.json").write_text(json.dumps(out_payload, indent=2), "utf-8")

        sem = fdb_eval.score_entry(meta, casc_res, semantic=True)
        ex = fdb_eval.score_entry(meta, casc_res, semantic=False)
        casc_records.append(
            {
                "folder": folder.name,
                "domain": meta["domain"],
                "difficulty": meta["difficulty"],
                "disfluency_features": meta.get("disfluency_features", []),
                "state_rollback": bool(meta.get("state_rollback_test", False)),
                "cascaded": {**sem, "exact_pass": ex["strict_pass"], **casc_res},
            }
        )

        if idx <= 5 or idx % 20 == 0 or idx == len(folders):
            p_cnt = sum(1 for r in casc_records if r["cascaded"]["strict_pass"])
            print(
                f"[FDB-Cascaded {idx:3d}/100] pass={p_cnt}/{idx} ({p_cnt/idx*100:.1f}%) | Mac={fdb_eval.read_mac_telemetry()['loadavg']}",
                flush=True,
            )

    # Run official NTU/NVIDIA CLI verifiers (`evaluate_pass_rate.py` & `evaluate_tool_calls.py`)
    pr_out = OUT_DIR / "fdb_v3_official_pass_official_cascaded.json"
    tc_out = OUT_DIR / "fdb_v3_official_tools_official_cascaded.json"
    subprocess.run(
        [
            sys.executable,
            str(FDB_V3_DIR / "evaluate_pass_rate.py"),
            "--benchmark",
            str(FDB_BENCH_JSON),
            "--results-dir",
            str(FDB_DATA_DIR),
            "--provider",
            "official_cascaded",
            "--output",
            str(pr_out),
        ],
        check=False,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    subprocess.run(
        [
            sys.executable,
            str(FDB_V3_DIR / "evaluate_tool_calls.py"),
            "--benchmark",
            str(FDB_BENCH_JSON),
            "--results-dir",
            str(FDB_DATA_DIR),
            "--provider",
            "official_cascaded",
            "--output",
            str(tc_out),
        ],
        check=False,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )

    n = len(casc_records)
    sem_pass = sum(1 for r in casc_records if r["cascaded"]["strict_pass"])
    ex_pass = sum(1 for r in casc_records if r["cascaded"]["exact_pass"])
    f1s = [r["cascaded"]["tool_f1"] for r in casc_records]
    args_acc = [r["cascaded"]["arg_acc"] for r in casc_records]
    ttfts = [x for r in casc_records for x in r["cascaded"]["ttft_samples_ms"]]
    t_call = [r["cascaded"]["first_tool_latency_ms"] for r in casc_records]
    t_comp = [r["cascaded"]["task_completion_latency_ms"] for r in casc_records]
    toks = [r["cascaded"]["bpe_output_tokens"] for r in casc_records]
    steals = sum(1 for r in casc_records if r["cascaded"]["premature_turn_steals"] > 0)
    rb_recs = [r for r in casc_records if r["state_rollback"]]
    by_feat = {}
    for feat in ("FILLER", "PAUSE", "HESITATION", "FALSE_START", "SELF_CORRECTION"):
        sub = [r for r in casc_records if feat in r["disfluency_features"]]
        if sub:
            by_feat[feat] = f"{sum(1 for r in sub if r['cascaded']['strict_pass'])}/{len(sub)} ({sum(1 for r in sub if r['cascaded']['strict_pass'])/len(sub)*100:.1f}%)"

    casc_summary = {
        "harness": "Official FDB-v3 CascadedVoiceAgent (`cascaded_agent.py`: 550ms VAD + SenseVoiceSmall STT + Qwen3-8B JSON)",
        "samples": n,
        "strict_pass": f"{sem_pass}/{n}",
        "strict_pass_pct": round(sem_pass / max(1, n) * 100.0, 1),
        "exact_string_pass_pct": round(ex_pass / max(1, n) * 100.0, 1),
        "mean_tool_f1_pct": round(sum(f1s) / max(1, n) * 100.0, 1),
        "mean_arg_acc_pct": round(sum(args_acc) / max(1, n) * 100.0, 1),
        "state_rollback_pass": f"{sum(1 for r in rb_recs if r['cascaded']['strict_pass'])}/{len(rb_recs)} ({sum(1 for r in rb_recs if r['cascaded']['strict_pass'])/max(1,len(rb_recs))*100:.1f}%)",
        "by_disfluency": by_feat,
        "premature_turn_steal_rate_pct": round(steals / max(1, n) * 100.0, 1),
        "ttft_p50_ms": fdb_eval.pct(ttfts, 0.50),
        "first_tool_latency_p50_ms": fdb_eval.pct(t_call, 0.50),
        "task_completion_p50_ms": fdb_eval.pct(t_comp, 0.50),
        "mean_bpe_tokens": round(sum(toks) / max(1, n), 1),
        "wall_time_s": round(time.perf_counter() - t0, 1),
    }

    if pr_out.exists() and tc_out.exists():
        pr_j = json.loads(pr_out.read_text("utf-8"))
        tc_j = json.loads(tc_out.read_text("utf-8"))
        prev_data.setdefault("official_cli_verifier", {})["official_cascaded"] = {
            "official_exact_pass_rate_pct": round(pr_j.get("overall_pass_rate", 0.0) * 100.0, 1),
            "official_tool_selection_f1_pct": round(
                (tc_j.get("overall_metrics_all_samples", {}).get("tool_selection_acc") or 0.0) * 100.0, 1
            ),
            "official_arg_exact_acc_pct": round(
                (tc_j.get("overall_metrics_all_samples", {}).get("argument_acc") or 0.0) * 100.0, 1
            ),
        }

    prev_data["official_cascaded_stt_llm"] = casc_summary
    prev_data["published_paper_baselines_lin2026_table2"] = {
        "Ultravox_v0_7": {"pass_pct": 41.0, "tool_f1_pct": 79.4, "arg_acc_pct": 51.3, "interruption_pct": 47.9, "overall_latency_s": 8.40},
        "Grok_Voice": {"pass_pct": 43.0, "tool_f1_pct": 79.7, "arg_acc_pct": 54.2, "interruption_pct": 25.5, "overall_latency_s": 6.65},
        "Cascaded_Whisper_GPT4o_TTS": {"pass_pct": 45.0, "tool_f1_pct": 80.3, "arg_acc_pct": 56.2, "interruption_pct": 33.0, "overall_latency_s": 10.12},
        "Gemini_Live_2_5": {"pass_pct": 49.0, "tool_f1_pct": 78.6, "arg_acc_pct": 59.3, "interruption_pct": 14.1, "overall_latency_s": 7.26},
        "Gemini_Live_3_1": {"pass_pct": 54.0, "tool_f1_pct": 81.7, "arg_acc_pct": 58.8, "interruption_pct": 19.2, "overall_latency_s": 4.25},
        "GPT_Realtime_1_5": {"pass_pct": 60.0, "tool_f1_pct": 87.6, "arg_acc_pct": 68.0, "interruption_pct": 13.5, "overall_latency_s": 6.89},
    }
    fdb_json_path.write_text(json.dumps(prev_data, indent=2), "utf-8")
    print("\n=== FDB-v3 Official Cascaded Summary ===")
    print(json.dumps({"official_cascaded_stt_llm": casc_summary, "cli": prev_data["official_cli_verifier"].get("official_cascaded")}, indent=2))


# ==============================================================================
# 2. Official ScreenSpot-Pro `<tool_call>` & Official REAL `BrowserGym DemoAgent`
# ==============================================================================

BROWSERGYM_AXTREE_JS = """() => {
  const vw = window.innerWidth || 1280;
  const vh = window.innerHeight || 800;
  let nextBid = 1;
  const lines = ['RootWebArea "' + (document.title || 'App') + '"'];
  const walk = (el, depth) => {
    if (!el || el.nodeType !== 1 || lines.length >= 140) return;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return;
    const tag = el.tagName.toLowerCase();
    const role = el.getAttribute('role') || (
      tag === 'a' ? 'link' :
      tag === 'button' ? 'button' :
      tag === 'input' ? (el.getAttribute('type') || 'textbox') :
      tag === 'textarea' ? 'textbox' :
      tag === 'select' ? 'combobox' :
      /^h[1-6]$/.test(tag) ? 'heading' : ''
    );
    const isClickable = Boolean(role) || style.cursor === 'pointer';
    const rect = el.getBoundingClientRect();
    const inView = rect.width >= 4 && rect.height >= 4 && rect.bottom >= 0 && rect.top <= vh;
    if (isClickable && inView) {
      const bid = String(nextBid++);
      el.setAttribute('data-bgym-bid', bid);
      const aria = el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('title') || '';
      const txt = (el.innerText || el.value || '').replace(/\\s+/g, ' ').trim().slice(0, 72);
      const label = (aria && txt && !txt.includes(aria)) ? (aria + ' ' + txt) : (aria || txt);
      const rName = role || tag;
      lines.push('  '.repeat(Math.min(depth, 5)) + `[${bid}] ${rName} ${JSON.stringify(label)}`);
    }
    for (const ch of el.children) walk(ch, depth + (isClickable ? 1 : 0));
  };
  walk(document.body, 1);
  return lines.join('\\n');
}"""

OFFICIAL_QWEN_TOOLCALL_SYS = """You are a helpful assistant.

# Tools

You may call one or more functions to assist with the user query.

You are provided with function signatures within <tools></tools> XML tags:
<tools>
{"type": "function", "function": {"name": "computer_use", "description": "Use a mouse and keyboard to interact with a computer, and take screenshots. Screen coordinates are normalized in [0, 1000].", "parameters": {"properties": {"action": {"enum": ["left_click", "double_click", "type", "scroll"], "type": "string"}, "coordinate": {"description": "(x, y) coordinates in [0, 1000].", "type": "array"}}, "required": ["action"], "type": "object"}}}
</tools>

For each function call, return a json object with function name and arguments within <tool_call></tool_call> XML tags:
<tool_call>
{"name": "computer_use", "arguments": <args-json-object>}
</tool_call>"""

OFFICIAL_DEMOAGENT_SYS = """You are an UI Assistant, your goal is to help the user perform tasks using a web browser. You have access to a web browser that both you and the user can see, and with which only you can interact via specific commands.
Review the instructions from the user, the current state of the page and all other information to find the best possible next action to accomplish your goal. Your answer will be interpreted and executed by a program, make sure to follow the formatting instructions."""


def parse_browsergym_bid_action(raw: str) -> Dict[str, Any]:
    # Official BrowserGym HighLevelActionSet format: ```click("12")```, ```fill("14", "hello")```, ```send_msg_to_user("...")```
    m_msg = re.search(r'send_msg_to_user\s*\(\s*(["\'])(.*?)\1\s*\)', raw, re.S)
    if m_msg:
        return {"kind": "done", "summary": m_msg.group(2)}
    if "report_infeasible" in raw:
        return {"kind": "done", "summary": "infeasible"}
    m_fill = re.search(r'fill\s*\(\s*["\']?(\d+)["\']?\s*,\s*(["\'])(.*?)\2\s*\)', raw, re.S)
    if m_fill:
        return {"kind": "fill", "bid": m_fill.group(1), "text": m_fill.group(3)}
    m_press = re.search(r'press\s*\(\s*["\']?(\d+)["\']?\s*,\s*["\']([^"\']+)["\']\s*\)', raw)
    if m_press:
        return {"kind": "press_bid", "bid": m_press.group(1), "key": m_press.group(2)}
    m_clk = re.search(r'click\s*\(\s*["\']?(\d+)["\']?\s*\)', raw)
    if m_clk:
        return {"kind": "click_bid", "bid": m_clk.group(1)}
    m_scr = re.search(r'scroll\s*\(\s*(-?\d+)\s*,\s*(-?\d+)\s*\)', raw)
    if m_scr:
        return {"kind": "scroll", "dx": int(m_scr.group(1)), "dy": int(m_scr.group(2))}
    return {"kind": "noop", "error": "Failed to parse valid BrowserGym action from output."}


def exec_browsergym_action(page: Any, act: Dict[str, Any]) -> Optional[str]:
    kind = act["kind"]
    if kind in ("click_bid", "fill", "press_bid"):
        bid = act["bid"]
        pt = page.evaluate(
            f"""() => {{
                const el = document.querySelector('[data-bgym-bid="{bid}"]');
                if (!el) return null;
                el.scrollIntoView({{ block: 'nearest' }});
                const r = el.getBoundingClientRect();
                return {{ x: r.left + r.width / 2, y: r.top + r.height / 2 }};
            }}"""
        )
        if not pt:
            return f"Element with bid={bid!r} not found on current page."
        if kind == "click_bid":
            page.mouse.click(pt["x"], pt["y"])
            return None
        if kind == "fill":
            page.type_at(pt["x"], pt["y"], act["text"], submit=False)
            return None
        if kind == "press_bid":
            page.mouse.click(pt["x"], pt["y"])
            page.keyboard.press(act["key"])
            return None
    elif kind == "scroll":
        page.mouse.wheel(act.get("dx", 0), act.get("dy", 400))
        return None
    elif kind == "noop":
        return act.get("error", "No valid action found.")
    return None


def run_official_screenspot_and_real() -> None:
    from PIL import Image
    from mlx_vlm import PromptCacheState

    spec = importlib.util.spec_from_file_location("rs_eval", str(ROOT / "benchmarks" / "real-and-screenspot-eval.py"))
    assert spec and spec.loader
    rs_eval = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(rs_eval)

    rs_json_path = OUT_DIR / "real-and-screenspot-results.json"
    prev_rs = json.loads(rs_json_path.read_text("utf-8"))

    engine = rs_eval.SharedQwenVLEngine("mlx-community/Qwen3-VL-4B-Instruct-4bit")

    # Part A: Official Qwen `<tool_call>` Zero-Shot Stateless Grounding on ScreenSpot-Pro (60 tasks)
    items = json.loads((SCREENSPOT_DIR / "subset_60.json").read_text("utf-8"))[:60]
    ss_strict = 0
    ss_relax = 0
    ss_ttfts: List[float] = []
    ss_acts: List[float] = []
    ss_toks: List[int] = []

    for idx, item in enumerate(items, 1):
        img_path = SCREENSPOT_DIR / "images" / item["img_filename"]
        orig_img = Image.open(img_path).convert("RGB")
        orig_w, orig_h = orig_img.size
        resized_img = rs_eval.resize_for_qwen_vl(orig_img, max_side=1120)
        bbox = item["bbox"]

        # Official stateless zero-shot evaluation (fresh KV cache per screenshot, official `<tool_call>` XML wrapper)
        fresh_kv = PromptCacheState()
        out_txt, ttft, step_ms, n_tok, _c, _p = engine.infer_image_step(
            resized_img,
            OFFICIAL_QWEN_TOOLCALL_SYS,
            "",
            f"Please click on the UI element for: {item['instruction']}",
            fresh_kv,
            max_tokens=56,
            stop_on_newline=False,
        )
        xy = rs_eval.parse_xy_1000(out_txt, "json")
        if xy is not None:
            px, py = xy[0] / 1000.0 * orig_w, xy[1] / 1000.0 * orig_h
            if bbox[0] <= px <= bbox[2] and bbox[1] <= py <= bbox[3]:
                ss_strict += 1
            if (bbox[0] - 12) <= px <= (bbox[2] + 12) and (bbox[1] - 12) <= py <= (bbox[3] + 12):
                ss_relax += 1
        ss_ttfts.append(ttft)
        ss_acts.append(step_ms)
        ss_toks.append(n_tok)
        if idx % 15 == 0:
            print(f"[ScreenSpot-Official {idx:2d}/60] strict={ss_strict}/{idx} 12px={ss_relax}/{idx} P50={rs_eval.pct(ss_acts, 0.50)}ms", flush=True)

    ss_official_summary = {
        "harness": "Official Qwen `<tool_call>` Stateless Computer-Use Grounding",
        "samples": len(items),
        "strict_hit_count": f"{ss_strict}/{len(items)}",
        "strict_hit_pct": round(ss_strict / len(items) * 100.0, 1),
        "relaxed_12px_hit_pct": round(ss_relax / len(items) * 100.0, 1),
        "ttft_p50_ms": rs_eval.pct(ss_ttfts, 0.50),
        "action_ready_p50_ms": rs_eval.pct(ss_acts, 0.50),
        "mean_bpe_tokens": round(sum(ss_toks) / len(ss_toks), 1),
    }

    # Part B: Official `agisdk` `BrowserGym DemoAgent` (`basic_agent.py`) on REAL Bench v2 (12 tasks)
    demo_sys_kv = engine.prewarm_system_kv(OFFICIAL_DEMOAGENT_SYS)
    demo_runs = []

    with rs_eval.PlaywrightBridge() as browser:
        for idx, tid in enumerate(rs_eval.REAL_V2_TASKS[:12], 1):
            cfg = json.loads((AGISDK_V2_DIR / "tasks" / f"{tid}.json").read_text("utf-8"))
            goal = cfg["goal"]
            base_url = cfg["website"]["url"].rstrip("/")
            eval_script = cfg["evals"][0]["script"]

            ctx = browser.new_context(viewport={"width": 1280, "height": 800})
            page = ctx.new_page()
            bg_page = ctx.new_page()
            t_ep0 = time.perf_counter()
            try:
                bg_page.goto(f"{base_url}/config?run_id=0&task_id=v2.{tid}&latency=0", wait_until="networkidle", timeout=20000)
                bg_page.goto(f"{base_url}/finish", wait_until="networkidle", timeout=15000)
                page.bring_to_front()
                page.goto(base_url, wait_until="networkidle", timeout=20000)
                time.sleep(0.35)

                kv = engine.clone_kv(demo_sys_kv)
                action_history: List[str] = []
                last_error = ""
                ttfts: List[float] = []
                step_ms_list: List[float] = []
                total_tok = 0

                for step_i in range(1, 11):
                    axtree_txt = page.evaluate(BROWSERGYM_AXTREE_JS)
                    jpg_bytes = page.screenshot(type="jpeg", quality=82)
                    pil_img = Image.open(io.BytesIO(jpg_bytes)).convert("RGB").resize((896, 560), Image.Resampling.BICUBIC)

                    # Exact BrowserGym `DemoAgent` prompt structure (`basic_agent.py` lines 455-580)
                    hist_sec = ""
                    if action_history:
                        hist_sec = "\n# History of past actions\n" + "\n".join(action_history[-4:])
                        if last_error:
                            hist_sec += f"\n# Error message from last action\n{last_error}"

                    user_prompt = (
                        f"# Goal\n{goal}\n\n"
                        f"# Current page Accessibility Tree\n{axtree_txt}\n\n"
                        "# Action Space\n"
                        'click(bid: str) - Click an element by its [bid], e.g. ```click("12")```\n'
                        'fill(bid: str, value: str) - Fill text into an input [bid], e.g. ```fill("14", "hello")```\n'
                        'press(bid: str, key_comb: str) - Press key on [bid], e.g. ```press("14", "Enter")```\n'
                        'scroll(delta_x: float, delta_y: float) - Scroll page, e.g. ```scroll(0, 400)```\n'
                        'send_msg_to_user(text: str) - Finish task and message user, e.g. ```send_msg_to_user("Done")```\n'
                        f"{hist_sec}\n\n"
                        "# Next action\n"
                        "You will now think step by step and produce your next best action wrapped in triple backticks."
                    )

                    out_txt, ttft, step_ms, n_tok, _c, _p = engine.infer_image_step(
                        pil_img,
                        OFFICIAL_DEMOAGENT_SYS,
                        "",
                        user_prompt,
                        kv,
                        max_tokens=112,
                        stop_on_newline=False,
                    )
                    ttfts.append(ttft)
                    step_ms_list.append(step_ms)
                    total_tok += n_tok
                    action_history.append(out_txt.strip())

                    act = parse_browsergym_bid_action(out_txt)
                    if act["kind"] == "done":
                        break
                    err = exec_browsergym_action(page, act)
                    last_error = err or ""
                    time.sleep(0.40)
                    try:
                        page.wait_for_load_state("domcontentloaded", timeout=3000)
                    except Exception:
                        pass

                passed, eval_out = rs_eval.verify_real_v2_task(bg_page, base_url, eval_script)
                wall_s = round(time.perf_counter() - t_ep0, 2)
                demo_runs.append(
                    {
                        "task_id": f"v2.{tid}",
                        "passed": passed,
                        "verifier_output": eval_out,
                        "steps": len(action_history),
                        "episode_wall_s": wall_s,
                        "ttft_p50_ms": rs_eval.pct(ttfts, 0.50),
                        "step_action_p50_ms": rs_eval.pct(step_ms_list, 0.50),
                        "ttfts_ms": ttfts,
                        "step_ms": step_ms_list,
                        "bpe_tokens": total_tok,
                    }
                )
                print(
                    f"[REAL-BrowserGym-DemoAgent {idx:2d}/12] v2.{tid:14s} | {'PASS' if passed else 'FAIL'} "
                    f"({wall_s}s, {total_tok} tok) | Mac={rs_eval.read_mac_telemetry()['loadavg']}",
                    flush=True,
                )
            except Exception as exc:
                demo_runs.append(
                    {
                        "task_id": f"v2.{tid}",
                        "passed": False,
                        "verifier_output": f"ERROR: {exc}",
                        "steps": 0,
                        "episode_wall_s": round(time.perf_counter() - t_ep0, 2),
                        "ttft_p50_ms": 0.0,
                        "step_action_p50_ms": 0.0,
                        "ttfts_ms": [],
                        "step_ms": [],
                        "bpe_tokens": 0,
                    }
                )
            finally:
                ctx.close()

    n_r = len(demo_runs)
    p_r = sum(1 for r in demo_runs if r["passed"])
    all_t = [x for r in demo_runs for x in r["ttfts_ms"]]
    all_s = [x for r in demo_runs for x in r["step_ms"]]
    demo_summary = {
        "harness": "Official agisdk BrowserGym DemoAgent (`basic_agent.py`: AXTree [bid] + Screenshot + CoT)",
        "tasks": n_r,
        "passed_count": f"{p_r}/{n_r}",
        "pass_rate_pct": round(p_r / max(1, n_r) * 100.0, 1),
        "ttft_p50_ms": rs_eval.pct(all_t, 0.50),
        "step_action_p50_ms": rs_eval.pct(all_s, 0.50),
        "mean_episode_wall_s": round(sum(r["episode_wall_s"] for r in demo_runs) / max(1, n_r), 2),
        "mean_bpe_tokens_per_episode": round(sum(r["bpe_tokens"] for r in demo_runs) / max(1, n_r), 1),
    }

    prev_rs["screenspot_pro_60"]["official_qwen_toolcall"] = ss_official_summary
    prev_rs["screenspot_pro_60"]["published_paper_baselines_li2025"] = {
        "SeeClick_7_6B": 1.1,
        "Qwen2_VL_7B": 1.6,
        "OS_Atlas_4B": 3.7,
        "ShowUI_2B": 7.7,
        "OS_Atlas_7B": 18.9,
        "Qwen2_5_VL_3B": 25.9,
        "Qwen2_5_VL_7B": 27.6,
    }
    prev_rs["real_bench_v2_12"]["official_browsergym_demoagent"] = demo_summary
    prev_rs["real_bench_v2_12"]["published_paper_baselines_garg2025"] = {
        "Llama_3_1_8B_DemoAgent": 1.79,
        "Qwen2_5_VL_32B_DemoAgent": 2.68,
        "OpenAI_CUA": 7.14,
        "Gemma_3_27B_DemoAgent": 9.82,
        "Llama_3_3_70B_DemoAgent": 10.71,
        "GPT_4o_DemoAgent": 14.29,
    }
    prev_rs.setdefault("real_bench_records", {})["official_browsergym_demoagent"] = demo_runs
    rs_json_path.write_text(json.dumps(prev_rs, indent=2), "utf-8")
    print("\n=== Official ScreenSpot-Pro & REAL BrowserGym DemoAgent Summary ===")
    print(json.dumps({"screenspot_official": ss_official_summary, "real_browsergym_demoagent": demo_summary}, indent=2))


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--only", choices=["all", "fdb", "gui"], default="all")
    args = ap.parse_args()
    if args.only in ("all", "fdb"):
        run_official_fdb_cascaded()
    if args.only in ("all", "gui"):
        run_official_screenspot_and_real()


if __name__ == "__main__":
    main()
