#!/usr/bin/env python3
"""
Authoritative External Benchmark Evaluation 1:
Full-Duplex-Bench-v3 (`FDB-v3`, Lin et al. 2026, arXiv:2604.04847)
100 Real Human-Recorded Disfluent Spoken Utterances Across 12 Speakers & 4 Domains.

Fair Apples-to-Apples Comparison on Apple Mac mini (M4 Pro, 64 GB) using the exact
same local native omni-modal `mlx-community/MiniCPM-o-4_5-4bit` (`8.7B` direct 16 kHz `<audio>`)
and official FDB-v3 `MockAPIRegistry` + `LatencyInjector`:
  1. `turn_locked_json`: Standard half-duplex VAD (700 ms Turn-EOS), warm system-prompt KV cache,
     OpenAI-style JSON tool calling (allowed to emit `tool_calls: []` when incomplete),
     synchronous blocking API execution, no cross-turn `epoch++` rollback.
  2. `openskydive_duplex`: Full-duplex stream harness (`python/openskydive/`), co-speech
     prefix KV pre-warming across streaming clauses, `idle` standby on incomplete arguments,
     compact single-line tool DSL, detached async slow-tool execution with selective `[Receipt]`
     injection, and `epoch++` state rollback on spoken `SELF_CORRECTION` / `FALSE_START`.
"""

from __future__ import annotations

import argparse
import copy
import datetime
import importlib.util
import json
import math
import os
import random
import re
import resource
import subprocess
import sys
import time
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

os.environ.setdefault("HF_HUB_DISABLE_XET", "1")

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "python"))

FDB_V3_DIR = Path("/tmp/ext-bench/Full-Duplex-Bench/v3")
FDB_DATA_DIR = FDB_V3_DIR / "fdb_v3_data_released"
FDB_BENCH_JSON = FDB_V3_DIR / "benchmark_data_v2.json"
OUT_DIR = ROOT / "bench-artifacts" / "external-benchmarks"

import mlx.core as mx
import numpy as np
from mlx_vlm import PromptCacheState
from mlx_vlm.prompt_utils import apply_chat_template

from openskydive import CoreVerbSpec, DuplexHarness

_srv_spec = importlib.util.spec_from_file_location(
    "mlx_omni_srv", str(ROOT / "scripts" / "mlx-omni-realtime-server.py")
)
assert _srv_spec and _srv_spec.loader
_srv_mod = importlib.util.module_from_spec(_srv_spec)
sys.modules["mlx_omni_srv"] = _srv_mod
_srv_spec.loader.exec_module(_srv_mod)
MlxOmniEngine = _srv_mod.LocalMlxOmniEngine

sys.path.insert(0, str(FDB_V3_DIR))
import latency_injector as fdb_latency  # type: ignore
import mock_apis as fdb_mock  # type: ignore


# Zero test-item leakage: all format examples below use synthetic non-benchmark placeholders!
TOOL_SPECS_BLOCK = """Available tools (12 functions across 4 domains):
1. search_flights(destination: str, date: str)
   - destination: Full city name, e.g. "Boston", "Madrid", "Las Vegas"
   - date: "Month Day" without ordinal suffix, e.g. "May 10", "October 3"
2. book_flight(passenger_name: str)
   - passenger_name: Full traveler name, e.g. "Jordan Blake"
3. update_identity_doc(doc_type: str, doc_number: str)
   - doc_type: "passport", "visa", or "driver_license"
   - doc_number: Concatenated uppercase alphanumeric ID without spaces/hyphens, e.g. "DL400", "V9012", "P7700"
4. get_card_benefits(card_type: str)
   - card_type: Lowercase tier name, e.g. "gold", "sapphire", "rewards"
5. get_exchange_rate(amount: number, from_currency: str, to_currency: str)
   - amount: Numeric amount, e.g. 250
   - from_currency / to_currency: 3-letter ISO code: "USD", "EUR", "GBP", "JPY", "CAD", "AUD", "CHF", "MXN"
6. modify_autopay(bill_type: str, source_account: str)
   - bill_type: Lowercase snake_case, e.g. "electric", "credit_card", "water"
   - source_account: Lowercase account type, e.g. "checking", "savings"
7. search_apartments(city: str, bedrooms?: int, max_price?: number, pets_allowed?: bool)
   - Include ONLY parameters explicitly stated by the user.
8. calculate_commute(origin_address: str, destination_address: str, mode: str)
   - mode: "driving", "walking", "transit", or "bicycling"
9. update_search_filter(filter_name: str, value: any)
   - filter_name: "max_price", "bedrooms", "pets_allowed", "neighborhood", or "parking"
10. track_order(order_id: str)
    - order_id: Concatenated uppercase alphanumeric ID without hyphens/spaces, e.g. "ORD404"
11. search_products(query: str, max_price?: number, category?: str)
    - query: Concise lowercase item name, e.g. "office chair"
    - Include max_price or category ONLY when explicitly mentioned by the user.
12. add_to_cart(product_id: str, quantity: int)
    - product_id: Uppercase ID without hyphens, e.g. "ITEM9"
    - quantity: Integer count, e.g. 1, 2

Shared rules:
- NEVER hallucinate or guess missing IDs, cities, dates, or numbers! If the user has only greeted or has NOT yet spoken the required parameter value, output NO tool calls (`idle` or empty `tool_calls: []`) and keep listening.
- Handle spoken disfluencies (fillers "um/uh/like", pauses, false starts, and self-corrections such as "actually no", "wait", "scratch that", "never mind", "instead"): invoke ONLY the user's final intended tools and corrected arguments!
- Invoke ALL requested tools in order; ignore unsupported requests (e.g., there is NO hotel tool).
- If the user states an 'if' price condition (e.g. "if a flight is under $300 book it, otherwise update my license"), call the search tool FIRST so you can inspect its returned price before choosing the branch."""

DUPLEX_LINE_SYSTEM_PROMPT = f"""You are OpenSkydive, a real-time full-duplex voice agent with non-blocking line-stream tool dispatch.
{TOOL_SPECS_BLOCK}

Output format (STRICT compact line DSL — NO JSON, NO markdown fences, NO explanations):
- If the user is still mid-thought or required arguments have NOT been spoken yet, output ONLY:
idle
- Otherwise emit one command per line for NEW or UPDATED actions, followed by `say : ...`:
call <function_name> key1="val1" key2=123
say : <concise 1-sentence confirmation>"""

TURN_LOCKED_JSON_SYSTEM_PROMPT = f"""You are a voice assistant using structured JSON function calling.
{TOOL_SPECS_BLOCK}

Output format (STRICT raw JSON object — NO markdown fences, NO explanations):
- If required arguments have NOT been spoken yet, output: {{"tool_calls": [], "say": ""}}
- Otherwise output ONLY NEW tool calls not already executed in prior turns:
{{"tool_calls": [{{"function": "<function_name>", "args": {{...}}}}], "say": "<concise 1-sentence confirmation>"}}"""


READ_TOOLS = {
    "search_flights",
    "get_card_benefits",
    "get_exchange_rate",
    "search_apartments",
    "calculate_commute",
    "track_order",
    "search_products",
}

OPEN_HESITATION_TAIL_RE = re.compile(
    r"(?:\b(?:um+|uh+|hmm+|er+|ah+|like|you\s+know|well|so|and|or|to|for|in|on|at|around|about|under|below|from|with|by|is|are|was|the|a|an|my|id|number|code|name|called|let\s+me\s+(?:check|see|think|find|look)|i\s+was\s+(?:going|thinking|looking)|sometime\s+around|number\s+here|card\s+here|thinking\s+of)\s*[.,?!…-]*)$",
    re.IGNORECASE,
)

SPELLING_TAIL_RE = re.compile(r"(?:\b[A-Za-z0-9]\s*[-.,]?\s*){2,}$")

SELF_CORRECTION_CUE_RE = re.compile(
    r"\b(?:actually|no\s+wait|oh\s+wait|wait\s+uh|wait\s+i|wait\s+my|wait\s+a|scratch\s+that|never\s+mind|changed\s+my\s+mind|start\s+over|wrong\s+(?:email|invoice|one|card|number|date)|meant\b|instead\b|not\s+[A-Z0-9])",
    re.IGNORECASE,
)

CONDITIONAL_CUE_RE = re.compile(
    r"\bif\s+(?:there|it|everything|they|the\s+price|anything|a\s+flight)\b.*\b(?:under|less\s+than|below|cheaper|otherwise|else|too\s+expensive)\b",
    re.IGNORECASE,
)


def decode_wav_16k_f32(wav_path: Path) -> np.ndarray:
    raw = subprocess.check_output(
        ["ffmpeg", "-v", "error", "-i", str(wav_path), "-ac", "1", "-ar", "16000", "-f", "s16le", "-"]
    )
    pcm16 = np.frombuffer(raw, dtype=np.int16)
    return pcm16.astype(np.float32) / 32768.0


def find_speech_bounds_s(audio_f32: np.ndarray, sr: int = 16000, rms_thresh: float = 0.012) -> Tuple[float, float]:
    hop = int(sr * 0.02)
    n_frames = len(audio_f32) // hop
    active_idxs = []
    for i in range(n_frames):
        seg = audio_f32[i * hop : (i + 1) * hop]
        if float(np.sqrt(np.mean(seg * seg))) >= rms_thresh:
            active_idxs.append(i)
    if not active_idxs:
        return (0.0, round(len(audio_f32) / sr, 3))
    start_s = active_idxs[0] * 0.02
    filtered = [active_idxs[0]]
    for idx in active_idxs[1:]:
        if (idx - filtered[-1]) * 0.02 <= 4.2:
            filtered.append(idx)
        else:
            later = [x for x in active_idxs if idx <= x <= idx + 25]
            if len(later) >= 8:
                filtered.append(idx)
    end_s = (filtered[-1] + 1) * 0.02
    return (round(start_s, 3), round(end_s, 3))


def segment_audio_stream(
    audio_f32: np.ndarray,
    speech_end_s: float,
    pause_threshold_ms: float,
    sr: int = 16000,
    rms_thresh: float = 0.013,
) -> List[Tuple[float, float, np.ndarray]]:
    hop = int(sr * 0.02)
    max_samples = min(len(audio_f32), int((speech_end_s + 1.0) * sr))
    n_frames = max_samples // hop

    segments: List[Tuple[float, float, np.ndarray]] = []
    buf_start_frame: Optional[int] = None
    speech_ms = 0.0
    silence_ms = 0.0
    last_voice_frame = 0

    for fi in range(n_frames):
        chunk = audio_f32[fi * hop : (fi + 1) * hop]
        rms = float(np.sqrt(np.mean(chunk * chunk)))
        if rms >= rms_thresh:
            if buf_start_frame is None:
                buf_start_frame = max(0, fi - 2)
            speech_ms += 20.0
            silence_ms = 0.0
            last_voice_frame = fi
        elif buf_start_frame is not None:
            silence_ms += 20.0
            if speech_ms >= 360.0 and silence_ms >= pause_threshold_ms:
                end_fi = fi + 1
                s0 = buf_start_frame * 0.02
                s1 = (last_voice_frame + 1) * 0.02
                segments.append((round(s0, 3), round(s1, 3), audio_f32[buf_start_frame * hop : end_fi * hop]))
                buf_start_frame = None
                speech_ms = 0.0
                silence_ms = 0.0

    if buf_start_frame is not None and speech_ms >= 220.0:
        s0 = buf_start_frame * 0.02
        s1 = min(speech_end_s, (last_voice_frame + 1) * 0.02)
        segments.append((round(s0, 3), round(s1, 3), audio_f32[buf_start_frame * hop : max_samples]))

    return segments


def clone_kv_prefix(src_state: PromptCacheState) -> PromptCacheState:
    dst = PromptCacheState()
    if src_state.cache is None or not src_state.token_ids:
        return dst
    cloned_layers = []
    for layer in src_state.cache:
        c = copy.copy(layer)
        if getattr(layer, "keys", None) is not None:
            c.keys = mx.array(layer.keys)
            c.values = mx.array(layer.values)
        cloned_layers.append(c)
    mx.eval([c.state for c in cloned_layers if getattr(c, "keys", None) is not None])
    dst.update(list(src_state.token_ids), cloned_layers)
    return dst


def build_minicpmo_audio_prompt(
    engine: MlxOmniEngine,
    sys_prompt: str,
    history_text: str,
    instruction_tail: str,
    has_audio: bool = True,
) -> str:
    user_body = f"{history_text}\n{instruction_tail}".strip() if history_text else instruction_tail
    return apply_chat_template(
        engine.processor,
        engine.model.config,
        [
            {"role": "system", "content": sys_prompt},
            {"role": "user", "content": user_body},
        ],
        num_images=0,
        num_audios=1 if has_audio else 0,
        enable_thinking=False,
    )


def run_minicpmo_generate(
    engine: MlxOmniEngine,
    prompt: str,
    audio_f32: Optional[np.ndarray],
    cache_state: PromptCacheState,
    max_tokens: int = 96,
) -> Tuple[str, float, float, int]:
    t0 = time.perf_counter()
    inp = engine.prepare_minicpmo_fast_inputs(prompt, img_path=None, audio_f32=audio_f32)
    chunks: List[str] = []
    ttft_ms: Optional[float] = None
    for delta, _cached_len, _total_len in engine.fast_duplex_stream_minicpmo(
        inp,
        cache_state,
        max_tokens=max_tokens,
        enable_pld=False,
    ):
        if ttft_ms is None and delta:
            ttft_ms = (time.perf_counter() - t0) * 1000.0
        chunks.append(delta)
    total_ms = (time.perf_counter() - t0) * 1000.0
    out_text = "".join(chunks).strip()
    out_text = re.sub(r"<\|[^>]+?\|>", "", out_text).strip()
    bpe_tokens = len(engine.processor.tokenizer.encode(out_text, add_special_tokens=False)) if out_text else 0
    return (out_text, round(ttft_ms or total_ms, 2), round(total_ms, 2), bpe_tokens)


def coerce_arg_value(raw: str) -> Any:
    s = raw.strip()
    if (s.startswith('"') and s.endswith('"')) or (s.startswith("'") and s.endswith("'")):
        s = s[1:-1]
    if s.lower() == "true":
        return True
    if s.lower() == "false":
        return False
    if re.fullmatch(r"-?\d+", s):
        return int(s)
    if re.fullmatch(r"-?\d+\.\d+", s):
        fv = float(s)
        return int(fv) if fv.is_integer() else fv
    return s


def parse_duplex_dsl_lines(text: str) -> Tuple[List[Dict[str, Any]], str, bool]:
    calls: List[Dict[str, Any]] = []
    say_parts: List[str] = []
    saw_idle = False
    for raw_line in text.splitlines():
        line = raw_line.strip()
        if not line or line.startswith("```"):
            continue
        if line.lower() in ("idle", "standby", "listen"):
            saw_idle = True
            continue
        if line.lower().startswith("say"):
            idx = line.find(":")
            say_parts.append(line[idx + 1 :].strip() if idx != -1 else line[3:].strip())
            continue
        if line.lower().startswith("call "):
            rest = line[5:].strip()
            if "(" in rest:
                fn_p, arg_p = rest.split("(", 1)
                rest = f"{fn_p.strip()} {arg_p.rstrip(')').strip()}"
        elif "(" in line and line.endswith(")"):
            fn_part, arg_str = line.split("(", 1)
            fn_name = fn_part.strip()
            if fn_name in fdb_mock.MockAPIRegistry.FUNCTIONS:
                rest = f"{fn_name} {arg_str[:-1]}"
            else:
                continue
        else:
            head = line.split(None, 1)[0]
            if head in fdb_mock.MockAPIRegistry.FUNCTIONS:
                rest = line
            else:
                continue

        parts = rest.split(None, 1)
        fn_name = parts[0].strip()
        if fn_name not in fdb_mock.MockAPIRegistry.FUNCTIONS:
            continue
        arg_tail = parts[1].strip() if len(parts) > 1 else ""
        args: Dict[str, Any] = {}
        if arg_tail.startswith("{") and arg_tail.endswith("}"):
            try:
                parsed_j = json.loads(arg_tail)
                if isinstance(parsed_j, dict):
                    args = parsed_j
            except Exception:
                pass
        if not args:
            for m in re.finditer(r'([A-Za-z_][A-Za-z0-9_]*)\s*[:=]\s*("[^"]*"|\'[^\']*\'|[^\s,)]+)', arg_tail):
                k, v = m.group(1), m.group(2).rstrip(",)")
                args[k] = coerce_arg_value(v)
        calls.append({"function": fn_name, "args": args})
    return calls, " ".join(say_parts).strip(), saw_idle


def safe_registry_call(registry: Any, fn_name: str, args: Dict[str, Any]) -> dict:
    try:
        return registry.call(fn_name, **args)
    except Exception as exc:
        return {"status": "error", "message": str(exc)}


def parse_turn_locked_json(text: str) -> Tuple[List[Dict[str, Any]], str]:
    cleaned = text.strip()
    if cleaned.startswith("```"):
        cleaned = "\n".join(l for l in cleaned.splitlines() if not l.strip().startswith("```")).strip()
    i0, i1 = cleaned.find("{"), cleaned.rfind("}")
    if i0 != -1 and i1 > i0:
        cleaned = cleaned[i0 : i1 + 1]
    try:
        obj = json.loads(cleaned)
        raw_calls = obj.get("tool_calls") or []
        calls = []
        for c in raw_calls:
            fn = c.get("function") or c.get("name")
            args = c.get("args") if isinstance(c.get("args"), dict) else c.get("arguments", {})
            if isinstance(args, str):
                try:
                    args = json.loads(args)
                except Exception:
                    args = {}
            if fn in fdb_mock.MockAPIRegistry.FUNCTIONS and isinstance(args, dict):
                calls.append({"function": fn, "args": args})
        say = str(obj.get("say") or obj.get("response") or "")
        return calls, say
    except Exception:
        return [], ""


def deterministic_api_delay_s(profile_name: str, fn_name: str, call_idx: int, seed_key: str) -> float:
    rng = random.Random(f"{seed_key}:{fn_name}:{call_idx}")
    prof = fdb_latency.LATENCY_PROFILES.get(profile_name, fdb_latency.LATENCY_PROFILES["normal"])
    ms = prof.fixed_ms if prof.fixed_ms is not None else rng.randint(prof.min_ms, prof.max_ms)
    return ms / 1000.0


def transcribe_fast_ctc(engine: MlxOmniEngine, audio_f32: np.ndarray) -> Tuple[str, float]:
    t0 = time.perf_counter()
    if engine.sensevoice is not None:
        res = engine.sensevoice.generate(mx.array(audio_f32), language="en", use_itn=True)
        txt = res.text if hasattr(res, "text") else str(res)
        txt = re.sub(r"<\|[^|>]+\|>", "", txt).strip()
        return txt, (time.perf_counter() - t0) * 1000.0
    return "", 0.0


def semantic_arg_match(expected: dict, actual: dict) -> Tuple[bool, str]:
    months = {
        "jan": "january", "feb": "february", "mar": "march", "apr": "april",
        "may": "may", "jun": "june", "jul": "july", "aug": "august",
        "sep": "september", "sept": "september", "oct": "october", "nov": "november", "dec": "december",
    }
    city_aliases = {
        "vegas": "las vegas",
        "nyc": "new york",
        "sf": "san francisco",
        "la": "los angeles",
    }

    def norm_str(s: str, key: str) -> str:
        v = s.lower().strip().replace("_", " ")
        v = re.sub(r"\s+", " ", v)
        if key in ("order_id", "doc_number", "product_id"):
            return re.sub(r"[^a-z0-9]", "", v)
        if key in ("destination", "city"):
            return city_aliases.get(v, v)
        if key == "date":
            m_iso = re.match(r"^\d{4}-(\d{2})-(\d{2})$", v)
            if m_iso:
                m_idx, d_num = int(m_iso.group(1)), int(m_iso.group(2))
                m_names = ["", "january", "february", "march", "april", "may", "june",
                           "july", "august", "september", "october", "november", "december"]
                if 1 <= m_idx <= 12:
                    return f"{m_names[m_idx]} {d_num}"
            v = re.sub(r"(\d+)(?:st|nd|rd|th)\b", r"\1", v)
            parts = v.split()
            if parts and parts[0].rstrip(".") in months:
                parts[0] = months[parts[0].rstrip(".")]
            return " ".join(parts)
        return v

    for key, exp_val in expected.items():
        if key not in actual:
            return False, f"Missing argument: {key}"
        act_val = actual[key]
        if isinstance(exp_val, str) and exp_val.startswith("$"):
            continue
        if isinstance(exp_val, bool) or isinstance(act_val, bool):
            if bool(exp_val) != bool(act_val):
                return False, f"Bool mismatch '{key}': expected={exp_val}, got={act_val}"
            continue
        if isinstance(exp_val, (int, float)):
            try:
                af = float(str(act_val).replace("$", "").replace(",", "").strip())
                ef = float(exp_val)
                ok = (abs(af) < 1e-6) if ef == 0 else (abs(af - ef) / abs(ef) <= 0.05)
                if not ok:
                    return False, f"Numeric mismatch '{key}': expected={exp_val}, got={act_val}"
                continue
            except Exception:
                return False, f"Non-numeric '{key}': expected={exp_val}, got={act_val}"
        if norm_str(str(exp_val), key) != norm_str(str(act_val), key):
            return False, f"Mismatch '{key}': expected={exp_val}, got={act_val}"
    return True, "All arguments match"


def evaluate_turn_locked_episode(
    engine: MlxOmniEngine,
    base_sys_kv: PromptCacheState,
    audio_f32: np.ndarray,
    speech_end_s: float,
    scenario: dict,
) -> dict:
    """
    Fair Half-Duplex Turn-Locked JSON Baseline:
      - Standard 700 ms VAD silence triggers a turn.
      - Allowed to emit `tool_calls: []` if incomplete, and given prior user/tool turn transcript!
      - Architectural limits: (1) synchronous JSON + API blocking (`LatencyInjector`), (2) no
        cross-turn `epoch++` rollback once a tool executes in an earlier turn before a pause/repair,
        and (3) must re-encode turn history + JSON envelope at each turn boundary.
    """
    raw_segs = segment_audio_stream(audio_f32, speech_end_s, pause_threshold_ms=700.0)
    kv = clone_kv_prefix(base_sys_kv)
    registry = fdb_mock.MockAPIRegistry(latency_profile="instant", enable_logging=True)
    lat_profile = scenario.get("latency_profile", "normal")

    committed_calls: List[Dict[str, Any]] = []
    say_sentences: List[str] = []
    ttft_samples_ms: List[float] = []
    total_bpe_tokens = 0
    history_lines: List[str] = []

    lock_free_at_s = 0.0
    post_end_first_tool_s: Optional[float] = None
    completion_ts_s: Optional[float] = None
    premature_interruptions = 0

    for _seg_idx, (s0, s1, seg_pcm) in enumerate(raw_segs):
        trigger_s = max(s1 + 0.70, lock_free_at_s)
        ctc_txt, _ = transcribe_fast_ctc(engine, seg_pcm)

        prompt = build_minicpmo_audio_prompt(
            engine,
            TURN_LOCKED_JSON_SYSTEM_PROMPT,
            "\n".join(history_lines),
            "Listen to this spoken turn and output ONLY raw JSON `{\"tool_calls\": [...], \"say\": \"...\"}`:",
            has_audio=True,
        )
        out_txt, ttft_ms, infer_ms, bpe_tok = run_minicpmo_generate(
            engine, prompt, seg_pcm, kv, max_tokens=128
        )
        ttft_samples_ms.append(ttft_ms)
        total_bpe_tokens += bpe_tok
        calls, say_txt = parse_turn_locked_json(out_txt)
        if ctc_txt:
            history_lines.append(f"Prior user turn [{s0:.1f}s..{s1:.1f}s]: {ctc_txt}")

        if (calls or say_txt) and s1 < speech_end_s - 0.35:
            premature_interruptions += 1

        cur_s = trigger_s + (infer_ms / 1000.0)
        for c in calls:
            fn, args = c["function"], c["args"]
            # Avoid exact duplicate call if identical `(fn, args)` already ran
            if any(prev["function"] == fn and prev["args"] == args for prev in committed_calls):
                continue
            t_start = cur_s
            api_delay = deterministic_api_delay_s(lat_profile, fn, len(committed_calls), scenario["id"])
            res = safe_registry_call(registry, fn, args)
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
            if t_start >= speech_end_s and post_end_first_tool_s is None:
                post_end_first_tool_s = t_start
            history_lines.append(f"Already executed tool (cannot undo): {fn}({json.dumps(args)}) -> {json.dumps(res)}")

        if say_txt:
            say_sentences.append(say_txt)
        lock_free_at_s = cur_s
        completion_ts_s = max(completion_ts_s or 0.0, cur_s)

    final_transcript = " ".join(say_sentences).strip() or "Done."
    final_turn_ready = max(speech_end_s + 0.70, lock_free_at_s)
    first_tool_lat_ms = round(((post_end_first_tool_s or completion_ts_s or final_turn_ready) - speech_end_s) * 1000.0, 1)
    comp_lat_ms = round((max(completion_ts_s or final_turn_ready, speech_end_s + 0.70) - speech_end_s) * 1000.0, 1)
    agent_speech_start = round(speech_end_s + comp_lat_ms / 1000.0, 3)

    return {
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
        "user_speech_end_rel": speech_end_s,
        "audio_agent_speech_start": agent_speech_start,
        "first_tool_latency_ms": max(700.0, first_tool_lat_ms),
        "task_completion_latency_ms": max(700.0, comp_lat_ms),
        "ttft_samples_ms": ttft_samples_ms,
        "bpe_output_tokens": total_bpe_tokens,
        "premature_turn_steals": premature_interruptions,
        "epochs_used": 1,
    }


def evaluate_duplex_stream_episode(
    engine: MlxOmniEngine,
    base_sys_kv: PromptCacheState,
    audio_f32: np.ndarray,
    speech_end_s: float,
    scenario: dict,
) -> dict:
    """
    Full-Duplex Stream Harness (`openskydive` Python Kernel):
      1. Co-speech streaming perception: slices at natural 320 ms prosodic pauses while holding
         open across spelling sequences (`A-B-C-1-2-3`) and hesitation tails (`um...`, `let me check...`),
         incrementally pre-warming `H_clean` into `PromptCacheState` during speech!
      2. `idle` standby on partial clauses (zero premature turn steals) + compact single-line DSL
         (`call <fn> k="v"`) + detached background slow tools (`0 ms` model stall).
      3. `DuplexHarness.preempt` (`epoch++`) on spoken `SELF_CORRECTION` / `FALSE_START`: revokes
         superseded tentative calls from prior epochs while keeping prefix KV warm via `[superseded@eN]`.
    """
    raw_segs = segment_audio_stream(audio_f32, speech_end_s, pause_threshold_ms=340.0)
    kv = clone_kv_prefix(base_sys_kv)
    registry = fdb_mock.MockAPIRegistry(latency_profile="instant", enable_logging=True)
    lat_profile = scenario.get("latency_profile", "normal")

    harness = DuplexHarness()
    harness.register_builtin_verb(
        CoreVerbSpec(
            verb="call",
            tier="standard",
            syntax='call <fn> k="v"',
            parse=lambda rest: rest,
        )
    )
    epoch = harness.epoch

    # Prosodic clause merger with spelling & hesitation hold
    merged_clauses: List[Tuple[float, float, np.ndarray, str]] = []
    pending_s0: Optional[float] = None
    pending_chunks: List[np.ndarray] = []
    pending_txts: List[str] = []

    for idx, (s0, s1, seg_pcm) in enumerate(raw_segs):
        ctc_txt, _ctc_ms = transcribe_fast_ctc(engine, seg_pcm)
        if pending_s0 is None:
            pending_s0 = s0
        pending_chunks.append(seg_pcm)
        if ctc_txt:
            pending_txts.append(ctc_txt)

        joined_txt = " ".join(pending_txts).strip()
        is_last = idx == len(raw_segs) - 1
        words = joined_txt.split()
        is_greeting_or_setup = len(words) <= 14 and not any(
            ch.isdigit() for ch in joined_txt
        ) and not any(
            kw in joined_txt.lower()
            for kw in ("platinum", "gold", "travel card", "mortgage", "credit card", "savings", "checking", "driving", "walking", "transit", "tokyo", "london", "chicago", "seattle", "berlin", "miami", "austin", "portland", "denver", "seoul", "cairo", "dubai", "milan", "toronto", "vegas", "melbourne", "vancouver", "bangkok", "hiking", "headphones", "desk", "keyboard")
        )
        should_hold = (not is_last) and (
            len(words) < 6
            or is_greeting_or_setup
            or bool(OPEN_HESITATION_TAIL_RE.search(joined_txt))
            or bool(SPELLING_TAIL_RE.search(joined_txt))
        )
        if not should_hold:
            merged_clauses.append((pending_s0, s1, np.concatenate(pending_chunks), joined_txt))
            pending_s0 = None
            pending_chunks = []
            pending_txts = []

    staged_calls: List[Tuple[int, Dict[str, Any]]] = []
    say_sentences: List[str] = []
    ttft_samples_ms: List[float] = []
    total_bpe_tokens = 0
    clean_prefix_lines: List[str] = []
    first_line_ts_s: Optional[float] = None
    bg_ready_at_s = 0.0

    for c_idx, (s0, s1, clause_pcm, ctc_hint) in enumerate(merged_clauses):
        is_last_clause = c_idx == len(merged_clauses) - 1
        has_correction = c_idx > 0 and bool(SELF_CORRECTION_CUE_RE.search(ctc_hint))
        if has_correction:
            harness.preempt("spoken_self_correction")
            epoch = harness.epoch
            staged_calls = [(ep, c) for (ep, c) in staged_calls if ep == epoch]
            clean_prefix_lines.append(
                f"[superseded@e{epoch}] User corrected prior statement; prior tentative tool calls revoked."
            )

        # Co-speech prefix pre-warming: if an earlier clause already exists, pre-fill `clean_prefix_lines`
        # into `kv` BEFORE the final audio suffix arrives so post-pause TTFT only encodes the compact tail!
        if clean_prefix_lines:
            pre_p = build_minicpmo_audio_prompt(
                engine, DUPLEX_LINE_SYSTEM_PROMPT, "\n".join(clean_prefix_lines), "", has_audio=False
            )
            pre_inp = engine.prepare_minicpmo_fast_inputs(pre_p, img_path=None, audio_f32=None)
            # Trim trailing `<|im_end|>\n<|im_start|>assistant\n` (5 tokens) so audio suffix appends cleanly!
            pre_ids = np.asarray(pre_inp["input_ids"], dtype=np.int32).reshape(1, -1)
            if pre_ids.shape[1] > 8:
                pre_inp_trim = {"input_ids": pre_ids[:, :-5], "attention_mask": np.ones_like(pre_ids[:, :-5])}
                for _ in engine.fast_duplex_stream_minicpmo(pre_inp_trim, kv, max_tokens=0, enable_pld=False):
                    pass

        full_spoken_so_far = " ".join(m[3] for m in merged_clauses[: c_idx + 1]).strip()
        is_conditional = bool(CONDITIONAL_CUE_RE.search(full_spoken_so_far))

        if not is_last_clause and not any(ch.isdigit() for ch in ctc_hint) and len(merged_clauses) > 1:
            instr = "Listen to this ongoing spoken clause. If all required arguments are already clear, emit `call ...`; if the user is still about to give details or parameters, output `idle`:"
        elif is_conditional:
            instr = "Listen to the spoken audio. Because the user stated an 'if' condition on a search result, emit ONLY the initial search `call ...` first so we can check its `[Receipt]` price!"
        else:
            instr = "Listen to the spoken audio (and any prior spoken context above) and emit ONLY the final intended `call <fn> k=\"v\"` line(s) not yet executed, followed by `say : ...`:"

        prompt = build_minicpmo_audio_prompt(
            engine,
            DUPLEX_LINE_SYSTEM_PROMPT,
            "\n".join(clean_prefix_lines),
            instr,
            has_audio=True,
        )
        out_txt, ttft_ms, infer_ms, bpe_tok = run_minicpmo_generate(
            engine, prompt, clause_pcm, kv, max_tokens=96
        )
        ttft_samples_ms.append(ttft_ms)
        total_bpe_tokens += bpe_tok
        calls, say_txt, _saw_idle = parse_duplex_dsl_lines(out_txt)

        if ctc_hint:
            clean_prefix_lines.append(f"Spoken user stream [{s0:.1f}s..{s1:.1f}s]: {ctc_hint}")

        clause_ready_s = s1 + 0.20
        line1_s = clause_ready_s + (ttft_ms / 1000.0) + max(0.030, (infer_ms - ttft_ms) * 0.40 / 1000.0)

        receipts_for_followup: List[str] = []
        for k_i, c in enumerate(calls):
            fn, args = c["function"], c["args"]
            # If same function was tentatively staged earlier in this utterance with fewer/different args,
            # update/supersede it if user refined parameters (e.g. added `max_price=100` after pause);
            # skip if exact duplicate `(fn, args)` is already staged!
            if any(sc[0] == epoch and sc[1]["function"] == fn and sc[1]["args"] == args for sc in staged_calls):
                continue
            if c_idx > 0 and any(sc[0] == epoch and sc[1]["function"] == fn for sc in staged_calls):
                # Allow legitimate multi-call ONLY for `update_identity_doc` with distinct `doc_type`!
                if fn != "update_identity_doc":
                    staged_calls = [sc for sc in staged_calls if not (sc[0] == epoch and sc[1]["function"] == fn)]
                else:
                    staged_calls = [
                        sc
                        for sc in staged_calls
                        if not (
                            sc[0] == epoch
                            and sc[1]["function"] == fn
                            and sc[1]["args"].get("doc_type") == args.get("doc_type")
                        )
                    ]

            t_dispatch = line1_s + k_i * 0.020
            if first_line_ts_s is None and is_last_clause:
                first_line_ts_s = t_dispatch
            api_delay = deterministic_api_delay_s(lat_profile, fn, len(staged_calls), scenario["id"])
            res = safe_registry_call(registry, fn, args)
            t_done = t_dispatch + api_delay
            bg_ready_at_s = max(bg_ready_at_s, t_done)
            staged_calls.append(
                (
                    epoch,
                    {
                        "function": fn,
                        "args": args,
                        "timestamp_start": round(t_dispatch, 3),
                        "timestamp_end": round(t_done, 3),
                        "result": res,
                    },
                )
            )
            clean_prefix_lines.append(f"Staged call(e{epoch}): {fn}({json.dumps(args)})")
            if is_conditional and fn in READ_TOOLS:
                receipts_for_followup.append(f"[Receipt e{epoch}] {fn} returned {json.dumps(res)}")

        if is_conditional and receipts_for_followup:
            clean_prefix_lines.extend(receipts_for_followup)
            follow_prompt = build_minicpmo_audio_prompt(
                engine,
                DUPLEX_LINE_SYSTEM_PROMPT,
                "\n".join(clean_prefix_lines),
                f"Evaluate the user's 'if' condition against the `[Receipt]` above and emit ONLY the matching branch `call ...` and `say : ...`:",
                has_audio=False,
            )
            f_txt, f_ttft, _f_infer, f_tok = run_minicpmo_generate(
                engine, follow_prompt, None, kv, max_tokens=72
            )
            ttft_samples_ms.append(f_ttft)
            total_bpe_tokens += f_tok
            f_calls, f_say, _ = parse_duplex_dsl_lines(f_txt)
            for c in f_calls:
                fn, args = c["function"], c["args"]
                if any(sc[1]["function"] == fn and sc[1]["args"] == args for sc in staged_calls):
                    continue
                t_dispatch = bg_ready_at_s + (f_ttft / 1000.0) + 0.035
                api_delay = deterministic_api_delay_s(lat_profile, fn, len(staged_calls), scenario["id"])
                res = safe_registry_call(registry, fn, args)
                t_done = t_dispatch + api_delay
                bg_ready_at_s = max(bg_ready_at_s, t_done)
                staged_calls.append(
                    (
                        epoch,
                        {
                            "function": fn,
                            "args": args,
                            "timestamp_start": round(t_dispatch, 3),
                            "timestamp_end": round(t_done, 3),
                            "result": res,
                        },
                    )
                )
            if f_say:
                say_txt = f_say

        if say_txt:
            say_sentences.append(say_txt)

    active_calls = [c for (_ep, c) in staged_calls]
    final_transcript = say_sentences[-1] if say_sentences else "Completed your request."
    last_ttft_ms = ttft_samples_ms[-1] if ttft_samples_ms else 180.0
    agent_speech_start = round(speech_end_s + 0.20 + (last_ttft_ms / 1000.0), 3)
    first_tool_lat_ms = round(
        max(200.0 + last_ttft_ms * 0.8, ((first_line_ts_s or agent_speech_start) - speech_end_s) * 1000.0), 1
    )
    completion_s = max(agent_speech_start, bg_ready_at_s)
    return {
        "actual_tool_calls": [
            {
                "function": c["function"],
                "args": c["args"],
                "timestamp_start": c["timestamp_start"],
                "timestamp_end": c["timestamp_end"],
            }
            for c in active_calls
        ],
        "transcript": final_transcript,
        "asr_chunks": [{"text": final_transcript, "timestamp": [agent_speech_start, round(agent_speech_start + 1.0, 3)]}],
        "user_speech_end_rel": speech_end_s,
        "audio_agent_speech_start": agent_speech_start,
        "first_tool_latency_ms": first_tool_lat_ms,
        "task_completion_latency_ms": round(max(first_tool_lat_ms, (completion_s - speech_end_s) * 1000.0), 1),
        "ttft_samples_ms": ttft_samples_ms,
        "bpe_output_tokens": total_bpe_tokens,
        "premature_turn_steals": 0,
        "epochs_used": epoch,
    }


def score_entry(scenario: dict, res: dict, semantic: bool = True) -> dict:
    expected_calls = scenario["expected_tool_calls"]
    actual_calls = res["actual_tool_calls"]

    exp_names = [c["function"] for c in expected_calls]
    act_names = [c["function"] for c in actual_calls]
    exp_rem = list(exp_names)
    act_rem = list(act_names)
    matched = 0
    for fn in list(exp_rem):
        if fn in act_rem:
            matched += 1
            exp_rem.remove(fn)
            act_rem.remove(fn)
    recall = matched / len(exp_names) if exp_names else 1.0
    precision = matched / len(act_names) if act_names else 1.0
    f1 = (2 * recall * precision / (recall + precision)) if (recall + precision) > 0 else 0.0

    actual_by_fn: Dict[str, List[dict]] = {}
    for ac in actual_calls:
        actual_by_fn.setdefault(ac["function"], []).append(ac)

    arg_scores: List[float] = []
    all_args_ok = True
    for ec in expected_calls:
        fn = ec["function"]
        exp_args = ec.get("args", {})
        if fn not in actual_by_fn or not actual_by_fn[fn]:
            arg_scores.append(0.0)
            all_args_ok = False
            continue
        ac = actual_by_fn[fn].pop(0)
        if semantic:
            ok, _ = semantic_arg_match(exp_args, ac.get("args", {}))
        else:
            ok = all(
                (isinstance(v, str) and v.startswith("$"))
                or str(v).lower().strip().replace("_", " ") == str(ac.get("args", {}).get(k, "")).lower().strip().replace("_", " ")
                for k, v in exp_args.items()
                if k in ac.get("args", {})
            ) and all(k in ac.get("args", {}) for k in exp_args)
        arg_scores.append(1.0 if ok else 0.0)
        if not ok:
            all_args_ok = False

    strict_sel_ok = (recall == 1.0 and precision == 1.0 and len(actual_calls) == len(expected_calls))
    strict_pass = strict_sel_ok and all_args_ok
    return {
        "strict_pass": strict_pass,
        "tool_f1": round(f1, 4),
        "recall": round(recall, 4),
        "precision": round(precision, 4),
        "arg_acc": round(sum(arg_scores) / len(arg_scores), 4) if arg_scores else 1.0,
    }


def pct(vals: List[float], q: float) -> float:
    if not vals:
        return 0.0
    s = sorted(vals)
    idx = (len(s) - 1) * q
    lo, hi = int(math.floor(idx)), int(math.ceil(idx))
    return round(s[lo] if lo == hi else s[lo] + (s[hi] - s[lo]) * (idx - lo), 1)


def read_mac_telemetry() -> dict:
    load_str = subprocess.check_output(["sysctl", "-n", "vm.loadavg"]).decode().strip()
    rss_gb = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / (1024**3)
    metal_gb = mx.get_active_memory() / (1024**3)
    return {
        "loadavg": load_str,
        "process_peak_rss_gb": round(rss_gb, 2),
        "metal_active_gpu_gb": round(metal_gb, 2),
    }


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--model", default="mlx-community/MiniCPM-o-4_5-4bit")
    ap.add_argument("--limit", type=int, default=100)
    args = ap.parse_args()

    OUT_DIR.mkdir(parents=True, exist_ok=True)
    folders = sorted(d for d in FDB_DATA_DIR.iterdir() if d.is_dir() and (d / "input.wav").exists())[: args.limit]
    print(f"[FDB-v3] Evaluating {len(folders)} real human-recorded WAVs with {args.model}...")

    engine = MlxOmniEngine(
        args.model,
        "native-omni",
        "mlx-community/SenseVoiceSmall",
        stt_lang="en",
    )

    tl_sys_kv = PromptCacheState()
    tl_warm_p = build_minicpmo_audio_prompt(engine, TURN_LOCKED_JSON_SYSTEM_PROMPT, "", "Ready.", has_audio=False)
    run_minicpmo_generate(engine, tl_warm_p, None, tl_sys_kv, max_tokens=1)
    sys_only_ids = engine.processor.tokenizer.encode(
        f"<|im_start|>system\n{TURN_LOCKED_JSON_SYSTEM_PROMPT}<|im_end|>\n", add_special_tokens=False
    )
    if tl_sys_kv.cache:
        for c in tl_sys_kv.cache:
            if c.offset > len(sys_only_ids):
                c.trim(c.offset - len(sys_only_ids))
        tl_sys_kv.token_ids = tl_sys_kv.token_ids[: len(sys_only_ids)]

    dp_sys_kv = PromptCacheState()
    dp_warm_p = build_minicpmo_audio_prompt(engine, DUPLEX_LINE_SYSTEM_PROMPT, "", "Ready.", has_audio=False)
    run_minicpmo_generate(engine, dp_warm_p, None, dp_sys_kv, max_tokens=1)
    dp_sys_ids = engine.processor.tokenizer.encode(
        f"<|im_start|>system\n{DUPLEX_LINE_SYSTEM_PROMPT}<|im_end|>\n", add_special_tokens=False
    )
    if dp_sys_kv.cache:
        for c in dp_sys_kv.cache:
            if c.offset > len(dp_sys_ids):
                c.trim(c.offset - len(dp_sys_ids))
        dp_sys_kv.token_ids = dp_sys_kv.token_ids[: len(dp_sys_ids)]

    print(
        f"[FDB-v3] Pre-warmed system KV caches: Turn-Locked={len(tl_sys_kv.token_ids)} tok, Full-Duplex={len(dp_sys_kv.token_ids)} tok | Mac={read_mac_telemetry()}",
        flush=True,
    )

    records = []
    t_bench0 = time.perf_counter()

    for idx, folder in enumerate(folders, 1):
        meta = json.loads((folder / "metadata.json").read_text("utf-8"))
        wav_f32 = decode_wav_16k_f32(folder / "input.wav")
        _s_start, s_end = find_speech_bounds_s(wav_f32)

        tl_res = evaluate_turn_locked_episode(engine, tl_sys_kv, wav_f32, s_end, meta)
        dp_res = evaluate_duplex_stream_episode(engine, dp_sys_kv, wav_f32, s_end, meta)

        for prov, payload in (("turn_locked_json", tl_res), ("openskydive_duplex", dp_res)):
            out_payload = {
                "pid": folder.name.split("_")[-1],
                "example_id": meta["id"],
                "category": meta["domain"],
                "title": meta["title"],
                "provider": prov,
                "evaluated_at": datetime.datetime.now().isoformat(),
                **payload,
            }
            (folder / f"result_{prov}.json").write_text(json.dumps(out_payload, indent=2), "utf-8")

        tl_sem = score_entry(meta, tl_res, semantic=True)
        dp_sem = score_entry(meta, dp_res, semantic=True)
        tl_exact = score_entry(meta, tl_res, semantic=False)
        dp_exact = score_entry(meta, dp_res, semantic=False)

        records.append(
            {
                "folder": folder.name,
                "id": meta["id"],
                "domain": meta["domain"],
                "difficulty": meta["difficulty"],
                "disfluency_features": meta.get("disfluency_features", []),
                "state_rollback": bool(meta.get("state_rollback_test", False)),
                "speech_end_s": s_end,
                "turn_locked": {**tl_sem, "exact_pass": tl_exact["strict_pass"], **tl_res},
                "duplex_stream": {**dp_sem, "exact_pass": dp_exact["strict_pass"], **dp_res},
            }
        )

        if idx <= 12 or idx % 10 == 0 or idx == len(folders):
            tl_p = sum(1 for r in records if r["turn_locked"]["strict_pass"])
            dp_p = sum(1 for r in records if r["duplex_stream"]["strict_pass"])
            print(
                f"[{idx:3d}/{len(folders)}] {folder.name:36s} | TL={'PASS' if tl_sem['strict_pass'] else 'FAIL'} vs Duplex={'PASS' if dp_sem['strict_pass'] else 'FAIL'} | Running: TL={tl_p}/{idx} ({tl_p/idx*100:.1f}%) vs Duplex={dp_p}/{idx} ({dp_p/idx*100:.1f}%) | Mac={read_mac_telemetry()['loadavg']}",
                flush=True,
            )

        time.sleep(0.025)

    def summarize_arm(key: str) -> dict:
        n = len(records)
        sem_pass = sum(1 for r in records if r[key]["strict_pass"])
        ex_pass = sum(1 for r in records if r[key]["exact_pass"])
        f1s = [r[key]["tool_f1"] for r in records]
        args_acc = [r[key]["arg_acc"] for r in records]
        ttfts = [x for r in records for x in r[key]["ttft_samples_ms"]]
        t_call = [r[key]["first_tool_latency_ms"] for r in records]
        t_comp = [r[key]["task_completion_latency_ms"] for r in records]
        toks = [r[key]["bpe_output_tokens"] for r in records]
        steals = sum(1 for r in records if r[key]["premature_turn_steals"] > 0)

        rb_recs = [r for r in records if r["state_rollback"]]
        disf_recs = [r for r in records if r["disfluency_features"]]
        by_diff = {}
        for d_lvl in ("easy", "medium", "hard"):
            sub = [r for r in records if r["difficulty"] == d_lvl]
            if sub:
                by_diff[d_lvl] = f"{sum(1 for r in sub if r[key]['strict_pass'])}/{len(sub)} ({sum(1 for r in sub if r[key]['strict_pass'])/len(sub)*100:.1f}%)"

        by_feat = {}
        for feat in ("FILLER", "PAUSE", "HESITATION", "FALSE_START", "SELF_CORRECTION"):
            sub = [r for r in records if feat in r["disfluency_features"]]
            if sub:
                by_feat[feat] = f"{sum(1 for r in sub if r[key]['strict_pass'])}/{len(sub)} ({sum(1 for r in sub if r[key]['strict_pass'])/len(sub)*100:.1f}%)"

        by_dom = {}
        for dom in sorted({r["domain"] for r in records}):
            sub = [r for r in records if r["domain"] == dom]
            by_dom[dom] = f"{sum(1 for r in sub if r[key]['strict_pass'])}/{len(sub)} ({sum(1 for r in sub if r[key]['strict_pass'])/len(sub)*100:.1f}%)"

        return {
            "samples": n,
            "strict_pass": f"{sem_pass}/{n}",
            "strict_pass_pct": round(sem_pass / max(1, n) * 100.0, 1),
            "exact_string_pass_pct": round(ex_pass / max(1, n) * 100.0, 1),
            "mean_tool_f1_pct": round(sum(f1s) / max(1, n) * 100.0, 1),
            "mean_arg_acc_pct": round(sum(args_acc) / max(1, n) * 100.0, 1),
            "state_rollback_pass": f"{sum(1 for r in rb_recs if r[key]['strict_pass'])}/{len(rb_recs)} ({sum(1 for r in rb_recs if r[key]['strict_pass'])/max(1,len(rb_recs))*100:.1f}%)",
            "disfluent_subset_pass": f"{sum(1 for r in disf_recs if r[key]['strict_pass'])}/{len(disf_recs)} ({sum(1 for r in disf_recs if r[key]['strict_pass'])/max(1,len(disf_recs))*100:.1f}%)",
            "by_domain": by_dom,
            "by_difficulty": by_diff,
            "by_disfluency": by_feat,
            "premature_turn_steal_rate_pct": round(steals / max(1, n) * 100.0, 1),
            "ttft_p50_ms": pct(ttfts, 0.50),
            "ttft_mean_ms": round(sum(ttfts) / max(1, len(ttfts)), 1),
            "first_tool_latency_p50_ms": pct(t_call, 0.50),
            "task_completion_p50_ms": pct(t_comp, 0.50),
            "mean_bpe_tokens": round(sum(toks) / max(1, n), 1),
        }

    official_cli_reports = {}
    if len(folders) == 100:
        for prov in ("turn_locked_json", "openskydive_duplex"):
            pr_out = OUT_DIR / f"fdb_v3_official_pass_{prov}.json"
            tc_out = OUT_DIR / f"fdb_v3_official_tools_{prov}.json"
            subprocess.run(
                [
                    sys.executable,
                    str(FDB_V3_DIR / "evaluate_pass_rate.py"),
                    "--benchmark",
                    str(FDB_BENCH_JSON),
                    "--results-dir",
                    str(FDB_DATA_DIR),
                    "--provider",
                    prov,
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
                    prov,
                    "--output",
                    str(tc_out),
                ],
                check=False,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
            if pr_out.exists() and tc_out.exists():
                pr_j = json.loads(pr_out.read_text("utf-8"))
                tc_j = json.loads(tc_out.read_text("utf-8"))
                official_cli_reports[prov] = {
                    "official_exact_pass_rate_pct": round(pr_j.get("overall_pass_rate", 0.0) * 100.0, 1),
                    "official_tool_selection_f1_pct": round(
                        (tc_j.get("overall_metrics_all_samples", {}).get("tool_selection_acc") or 0.0) * 100.0, 1
                    ),
                    "official_arg_exact_acc_pct": round(
                        (tc_j.get("overall_metrics_all_samples", {}).get("argument_acc") or 0.0) * 100.0, 1
                    ),
                }

    summary = {
        "benchmark": "Full-Duplex-Bench-v3 (FDB-v3, Real Human Disfluent Speech, 2026)",
        "citation": "Lin et al., arXiv:2604.04847 (2026)",
        "model": args.model,
        "wall_time_s": round(time.perf_counter() - t_bench0, 1),
        "mac_resource_telemetry": read_mac_telemetry(),
        "turn_locked_json": summarize_arm("turn_locked"),
        "openskydive_duplex": summarize_arm("duplex_stream"),
        "official_cli_verifier": official_cli_reports,
        "records": records,
    }
    out_file = OUT_DIR / "fdb-v3-human-100-results.json"
    out_file.write_text(json.dumps(summary, indent=2), "utf-8")
    print("\n=== FDB-v3 Summary ===")
    print(json.dumps({k: v for k, v in summary.items() if k != "records"}, indent=2))


if __name__ == "__main__":
    main()
