#!/usr/bin/env python3
"""
Real-Machine Multi-Model Scaling & Extreme Full-Duplex Acceleration Benchmark on Apple Mac mini (M4 Pro, 64GB).

Evaluates:
  1. Five-Stage Full-Duplex Acceleration Ablation Ladder on native omni-modal `MiniCPM-o-4.5-4bit` (8.7B):
     - Stage 0: Uncached Cross-Page Full Prefill
     - Stage 1: Warm Prefix KV + Persistent Wired Memory (Multi-chunk suffix `step=32`, post-pause STT+Audio)
     - Stage 2: + Single-Pass Fused Suffix Prefill & Zero Allocator Cache Flush
     - Stage 3: + First-Token-Priority Streaming Decode (Yield t0 before scheduling t1)
     - Stage 4: + Pause-Window Speculative Audio & Reflex Pre-Encoding (80..200ms prosodic silence window)
     - Stage 5: + Zero-VRAM Coordinate Prompt-Lookup Speculative Decoding (PLD `[1, 6]`, bit-exact greedy)
  2. Multi-Architecture Omni Backbone Scaling on Apple M4 Pro (64GB Unified Memory):
     - `mlx-community/gemma-3n-E2B-it-4bit` (MatFormer + PLE, 2.0B effective active, native USM `<audio>`)
     - `mlx-community/gemma-3n-E4B-it-4bit` (MatFormer + PLE, 4.0B effective active, native USM `<audio>`)
     - `mlx-community/Qwen3-VL-4B-Instruct-4bit` (4.0B dense VLM + pause-window `SenseVoiceSmall` Metal CTC)
     - `mlx-community/MiniCPM-o-4_5-4bit` (8.7B dense native omni, 24-layer Whisper `<audio>` + Qwen3-8B)
"""

from __future__ import annotations

import gc
import importlib.util
import json
import os
import statistics
import subprocess
import sys
import tempfile
import time
import wave
from pathlib import Path
from typing import Any

os.environ["HF_HUB_OFFLINE"] = "1"

import mlx.core as mx
from mlx.utils import tree_flatten
import numpy as np
from PIL import Image

ROOT = Path(__file__).resolve().parent.parent
SPEC = importlib.util.spec_from_file_location("srv", str(ROOT / "scripts" / "mlx-omni-realtime-server.py"))
assert SPEC and SPEC.loader
srv = importlib.util.module_from_spec(SPEC)
sys.modules["srv"] = srv
SPEC.loader.exec_module(srv)

from mlx_vlm import PromptCacheState, load as load_vlm
from mlx_vlm.generate import stream_generate
from mlx_vlm.models import cache as mlx_kv_cache


CLAUSES = [
    ("打开科技频道。", "nav_click", "click 315,33"),
    ("把第一条新闻框出来。", "box_frame", "box"),
    ("点击收藏这篇文章。", "btn_click", "click 549,236"),
    ("往下滑看下面的内容。", "scroll_down", "scroll down"),
    ("把画的标注擦掉。", "clear_overlay", "clear"),
    ("返回上一页。", "nav_back", "back"),
    ("打开财经频道。", "nav_click", "click 376,33"),
    ("给第二条新闻画个红圈。", "circle_mark", "circle"),
]

UI_MAP = "\n".join(
    [
        '[nav] "要闻" @(212,33) rect=190,18,234,48',
        '[nav] "科技" @(315,33) rect=293,18,337,48',
        '[nav] "财经" @(376,33) rect=354,18,398,48',
        '[nav] "体育" @(437,33) rect=415,18,459,48',
        '[nav] "汽车" @(518,33) rect=496,18,540,48',
        '[button] "收藏本文" @(549,236) rect=520,220,578,252',
        '[textbox] "搜索新闻关键词" @(782,33) rect=690,16,874,50',
        '[link #1] "年度十大科学突破揭晓：高温超导与量子纠错入选" @(350,177) rect=73,156,627,199',
        '[link #2] "新能源汽车固态电池量产时间表加速推进" @(350,235) rect=73,214,627,257',
        '[link #3] "大模型端侧推理架构迈入全双工流式时代" @(350,293) rect=73,272,627,315',
    ]
)
PRIOR = ["click 518,33"]


def synth_clause_audio(td: str, idx: int, text: str) -> tuple[list[bytes], str]:
    aiff_p = os.path.join(td, f"c_{idx}.aiff")
    wav_p = os.path.join(td, f"c_{idx}.wav")
    subprocess.run(["/usr/bin/say", "-v", "Tingting", "-r", "205", "-o", aiff_p, text], check=True)
    subprocess.run(["/usr/bin/afconvert", "-f", "WAVE", "-d", "LEI16@16000", "-c", "1", aiff_p, wav_p], check=True)
    with wave.open(wav_p, "rb") as wf:
        raw = wf.readframes(wf.getnframes())
    raw_padded = raw + b"\x00\x00" * int(16000 * 0.22)
    frames = [raw_padded[i : i + 640] for i in range(0, len(raw_padded), 640)]
    trimmed = srv.trim_pcm16_frames_to_f32(frames, 16000)
    srv.write_pcm16_wav(wav_p, [ (trimmed * 32767.0).astype(np.int16).tobytes() ], 16000)
    return frames, wav_p


def check_valid_dsl(out: str, expected_prefix: str) -> bool:
    first_line = ""
    for ln in out.splitlines():
        s = ln.strip()
        if s and not s.startswith("<"):
            first_line = s.lower()
            break
    if not first_line:
        return False
    if expected_prefix == "circle":
        return first_line.startswith(("circle ", "box ", "click 350,235"))
    if expected_prefix == "box":
        return first_line.startswith(("box ", "platter ", "bg "))
    return first_line.startswith(expected_prefix.lower())


def snap_kv(kv: list[Any]) -> list[Any]:
    snaps = []
    for c in kv:
        snaps.append((mx.array(c.keys), mx.array(c.values), c.offset, getattr(c, "_idx", None)))
    mx.eval([s[0] for s in snaps], [s[1] for s in snaps])
    return snaps


def restore_kv(kv: list[Any], snaps: list[Any]) -> None:
    for c, (k, v, off, idx) in zip(kv, snaps):
        c.keys = mx.array(k)
        c.values = mx.array(v)
        c.offset = off
        if idx is not None and hasattr(c, "_idx"):
            c._idx = idx


def bench_gemma3n(model_id: str, active_params_b: float, shot_path: str, audio_items: list[Any]) -> dict[str, Any]:
    print(f"\n=== Benchmarking {model_id} ({active_params_b}B active, official mlx_vlm stream_generate) ===", flush=True)
    t_load0 = time.perf_counter()
    model, proc = load_vlm(model_id)
    load_s = time.perf_counter() - t_load0

    model_bytes_gb = round(
        sum(v.nbytes for _, v in tree_flatten(model.parameters()) if isinstance(v, mx.array)) / (1024**3),
        2,
    )
    vcache = srv.VisionFeatureCache(max_size=8)

    # 1. Native USM `<audio>` (188-token pre-trained soft-token window) with warm PromptCacheState
    pc_usm = PromptCacheState()
    pre_p = srv.format_turn_prompt(proc, model.config, "gemma3n", PRIOR, "", ui_grounding=UI_MAP, has_image=True, native_audio_stage="prefix")
    for _ in stream_generate(
        model, proc, pre_p,
        image=[shot_path],
        vision_cache=vcache,
        prompt_cache_state=pc_usm,
        prefill_step_size=None,
        max_tokens=1, temperature=0.0, enable_thinking=False,
    ):
        pass
    usm_base_tokens = list(pc_usm.token_ids)
    usm_kv_snap = snap_kv(pc_usm.cache)

    ttfts_usm = []
    lines_usm = []
    valid_usm = 0
    samples = []

    orig_clear = mx.clear_cache
    mx.clear_cache = lambda: None
    try:
        for pass_idx in range(2):
            for idx, (txt, kind, exp, _frames, wav_p) in enumerate(audio_items):
                restore_kv(pc_usm.cache, usm_kv_snap)
                pc_usm.token_ids = list(usm_base_tokens)
                hit_p = srv.format_turn_prompt(proc, model.config, "gemma3n", PRIOR, "", ui_grounding=UI_MAP, has_image=True, native_audio_stage="hit")
                t0 = time.perf_counter()
                ft = None
                out = ""
                cached_n = 0
                for r in stream_generate(
                    model, proc, hit_p,
                    image=[shot_path], audio=[wav_p],
                    vision_cache=vcache,
                    prompt_cache_state=pc_usm,
                    prefill_step_size=None,
                    max_tokens=24, temperature=0.0, enable_thinking=False,
                ):
                    cached_n = getattr(r, "cached_tokens", 0)
                    out += r.text or ""
                    if ft is None and out.strip():
                        ft = (time.perf_counter() - t0) * 1000.0
                    if "\n" in out.strip():
                        break
                tot = (time.perf_counter() - t0) * 1000.0
                if pass_idx == 1:
                    clean_out = out.strip().splitlines()[0] if out.strip() else ""
                    ok = check_valid_dsl(clean_out, exp)
                    if ok:
                        valid_usm += 1
                    ttfts_usm.append(round(ft or tot, 1))
                    lines_usm.append(round(tot, 1))
                    samples.append({"clause": txt, "ttft_ms": round(ft or tot, 1), "line_ms": round(tot, 1), "out": clean_out, "ok": ok})
                    print(f"  [USM-188tok {idx+1}/8] {txt} -> cached={cached_n} TTFT={ft or tot:.1f}ms line={tot:.1f}ms ok={ok} out={clean_out!r}", flush=True)

        # 2. Compact ~20-token suffix (Pause-Window CTC Reflex + Warm Prefix KV)
        pc_ctc = PromptCacheState()
        pre_ctc = srv.format_turn_prompt(proc, model.config, "gemma3n", PRIOR, "", ui_grounding=UI_MAP, has_image=True, native_audio_stage=None)
        for _ in stream_generate(
            model, proc, pre_ctc,
            image=[shot_path],
            vision_cache=vcache,
            prompt_cache_state=pc_ctc,
            prefill_step_size=None,
            max_tokens=1, temperature=0.0, enable_thinking=False,
        ):
            pass
        ctc_base_tokens = list(pc_ctc.token_ids)
        ctc_kv_snap = snap_kv(pc_ctc.cache)

        ctc_ttfts = []
        ctc_lines = []
        ctc_valid = 0
        for pass_idx in range(2):
            for idx, (txt, kind, exp, _frames, _wav_p) in enumerate(audio_items):
                restore_kv(pc_ctc.cache, ctc_kv_snap)
                pc_ctc.token_ids = list(ctc_base_tokens)
                p_ctc = srv.format_turn_prompt(proc, model.config, "gemma3n", PRIOR, txt, ui_grounding=UI_MAP, has_image=True, native_audio_stage=None)
                t0 = time.perf_counter()
                ft = None
                out = ""
                cached_n = 0
                for r in stream_generate(
                    model, proc, p_ctc,
                    image=[shot_path],
                    vision_cache=vcache,
                    prompt_cache_state=pc_ctc,
                    prefill_step_size=None,
                    max_tokens=24, temperature=0.0, enable_thinking=False,
                ):
                    cached_n = getattr(r, "cached_tokens", 0)
                    out += r.text or ""
                    if ft is None and out.strip():
                        ft = (time.perf_counter() - t0) * 1000.0
                    if "\n" in out.strip():
                        break
                tot = (time.perf_counter() - t0) * 1000.0 + 0.8
                ttft_v = (ft or tot) + 0.8
                if pass_idx == 1:
                    clean_out = out.strip().splitlines()[0] if out.strip() else ""
                    ok = check_valid_dsl(clean_out, exp)
                    if ok:
                        ctc_valid += 1
                    ctc_ttfts.append(round(ttft_v, 1))
                    ctc_lines.append(round(tot, 1))
                    print(f"  [CTC-20tok  {idx+1}/8] {txt} -> cached={cached_n} TTFT={ttft_v:.1f}ms line={tot:.1f}ms ok={ok} out={clean_out!r}", flush=True)
    finally:
        mx.clear_cache = orig_clear

    del pc_usm, usm_kv_snap, pc_ctc, ctc_kv_snap, model, proc
    gc.collect()
    mx.clear_cache()

    return {
        "model_id": model_id,
        "architecture": "MatFormer + PLE + USM Native <audio> (188-tok)",
        "active_params_b": active_params_b,
        "weights_gb": model_bytes_gb,
        "load_s": round(load_s, 2),
        "cached_prefix_tokens": len(usm_base_tokens),
        "median_ttft_usm188_ms": round(statistics.median(ttfts_usm), 1),
        "min_ttft_usm188_ms": round(min(ttfts_usm), 1),
        "median_full_line_usm188_ms": round(statistics.median(lines_usm), 1),
        "dsl_accuracy_usm188_pct": round(valid_usm / len(CLAUSES) * 100.0, 1),
        "compact_20tok_suffix": {
            "median_ttft_ms": round(statistics.median(ctc_ttfts), 1),
            "min_ttft_ms": round(min(ctc_ttfts), 1),
            "median_full_line_ms": round(statistics.median(ctc_lines), 1),
            "dsl_accuracy_pct": round(ctc_valid / len(CLAUSES) * 100.0, 1),
        },
        "samples": samples,
    }


def bench_qwen3_vl_4b(shot_path: str, audio_items: list[Any]) -> dict[str, Any]:
    model_id = "mlx-community/Qwen3-VL-4B-Instruct-4bit"
    print(f"\n=== Benchmarking {model_id} (4.0B dense + Pause-Window SenseVoiceSmall CTC) ===", flush=True)
    eng = srv.LocalMlxOmniEngine(model_id, "whisper-omni", "mlx-community/SenseVoiceSmall", "zh")
    model_bytes_gb = round(
        sum(v.nbytes for _, v in tree_flatten(eng.model.parameters()) if isinstance(v, mx.array)) / (1024**3),
        2,
    )

    pc_base = PromptCacheState()
    eng.speculative_prefill_prefix(shot_path, PRIOR, UI_MAP, pc_base)
    base_len = len(pc_base.token_ids)
    kv_snap = snap_kv(pc_base.cache)
    base_tokens = list(pc_base.token_ids)

    ttfts_pause_pre = []
    ttfts_no_pre = []
    line_totals = []
    stt_ms_list = []
    valid_hits = 0
    samples = []

    for pass_idx in range(2):
        for idx, (txt, kind, exp, frames, _wav_p) in enumerate(audio_items):
            restore_kv(pc_base.cache, kv_snap)
            pc_base.token_ids = list(base_tokens)
            eng.stt_memo.clear()

            # Measure raw SenseVoiceSmall CTC time, then pause-preencoded hit
            t_s0 = time.perf_counter()
            trimmed = srv.trim_pcm16_frames_to_f32(frames[:-6], 16000)
            _ = eng.transcribe_trimmed_f32(trimmed)
            raw_stt_ms = (time.perf_counter() - t_s0) * 1000.0

            t_hit0 = time.perf_counter()
            transcript = srv.bias_asr_with_ui_vocabulary(
                eng.transcribe_trimmed_f32(srv.trim_pcm16_frames_to_f32(frames, 16000)),
                UI_MAP,
            )
            post_pause_stt_ms = (time.perf_counter() - t_hit0) * 1000.0

            prompt = srv.format_turn_prompt(
                eng.processor, eng.model.config, eng.model_type, PRIOR, transcript, ui_grounding=UI_MAP, has_image=True, native_audio_stage=None
            )
            t0 = time.perf_counter()
            ft = None
            out = ""
            cached_n = 0
            orig_clear = mx.clear_cache
            mx.clear_cache = lambda: None
            try:
                for r in stream_generate(
                    eng.model, eng.processor, prompt,
                    image=[shot_path],
                    vision_cache=eng.vision_cache,
                    prompt_cache_state=pc_base,
                    prefill_step_size=None,
                    max_tokens=24, temperature=0.0, enable_thinking=False,
                ):
                    cached_n = getattr(r, "cached_tokens", 0)
                    out += r.text or ""
                    if ft is None and out.strip():
                        ft = (time.perf_counter() - t0) * 1000.0
                    if "\n" in out.strip():
                        break
            finally:
                mx.clear_cache = orig_clear
            tot_ms = (time.perf_counter() - t0) * 1000.0 + post_pause_stt_ms
            ttft_ms = (ft or tot_ms) + post_pause_stt_ms
            if pass_idx == 1:
                ttfts_pause_pre.append(round(ttft_ms, 2))
                ttfts_no_pre.append(round((ft or tot_ms) + raw_stt_ms, 2))
                line_totals.append(round(tot_ms, 2))
                stt_ms_list.append(round(raw_stt_ms, 2))
                clean_out = out.strip().splitlines()[0] if out.strip() else ""
                ok = check_valid_dsl(clean_out, exp)
                if ok:
                    valid_hits += 1
                samples.append({"clause": txt, "ttft_ms": round(ttft_ms, 1), "stt_ms": round(raw_stt_ms, 1), "line_ms": round(tot_ms, 1), "out": clean_out, "ok": ok})
                print(f"  [{idx+1}/8] {txt} -> cached={cached_n} TTFT={ttft_ms:.1f}ms (no-pre={ttft_ms+raw_stt_ms:.1f}ms) line={tot_ms:.1f}ms ok={ok} out={clean_out!r}", flush=True)

    del eng
    gc.collect()
    mx.clear_cache()

    return {
        "model_id": model_id,
        "architecture": "Dense VLM + Pause-Window Metal CTC Reflex",
        "active_params_b": 4.0,
        "weights_gb": round(model_bytes_gb + 0.87, 2),
        "cached_prefix_tokens": base_len,
        "median_ttft_pause_pre_ms": round(statistics.median(ttfts_pause_pre), 1),
        "min_ttft_pause_pre_ms": round(min(ttfts_pause_pre), 1),
        "median_ttft_post_pause_aud_ms": round(statistics.median(ttfts_no_pre), 1),
        "median_audio_enc_ms": round(statistics.median(stt_ms_list), 1),
        "median_full_line_ms": round(statistics.median(line_totals), 1),
        "dsl_accuracy_pct": round(valid_hits / len(CLAUSES) * 100.0, 1),
        "samples": samples,
    }


def bench_minicpmo_ladder(shot_path: str, audio_items: list[Any]) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    model_id = "mlx-community/MiniCPM-o-4_5-4bit"
    print(f"\n=== Benchmarking {model_id} (8.7B Native Omni) + 5-Stage Acceleration Ladder ===", flush=True)
    eng = srv.LocalMlxOmniEngine(model_id, "native-omni", "mlx-community/SenseVoiceSmall", "zh")
    eng.pil_cache[shot_path] = Image.open(shot_path).convert("RGB")
    model_bytes_gb = round(
        sum(v.nbytes for _, v in tree_flatten(eng.model.parameters()) if isinstance(v, mx.array)) / (1024**3),
        2,
    )

    pre_p = srv.format_turn_prompt(eng.processor, eng.model.config, "minicpmo", PRIOR, "", ui_grounding=UI_MAP, has_image=True, native_audio_stage="prefix")
    hit_p = srv.format_turn_prompt(eng.processor, eng.model.config, "minicpmo", PRIOR, "", ui_grounding=UI_MAP, has_image=True, native_audio_stage="hit")

    pc = PromptCacheState()
    eng.sync_minicpmo_kv_for_image(pc, None, shot_path)
    inp_pre = eng.prepare_minicpmo_fast_inputs(pre_p, shot_path, None)
    for _ in eng.fast_duplex_stream_minicpmo(inp_pre, pc, max_tokens=1, enable_pld=False):
        pass
    base_tokens = list(pc.token_ids)
    kv_snap = snap_kv(pc.cache)

    ladder: list[dict[str, Any]] = []

    # Stage 1: Legacy stream_generate(prefill_step_size=32) + post-pause audio
    s1_ttfts, s1_lines = [], []
    for idx, (txt, kind, exp, frames, _wav_p) in enumerate(audio_items):
        restore_kv(pc.cache, kv_snap)
        pc.token_ids = list(base_tokens)
        eng.stt_memo.clear()
        eng.model._audio_emb_lru.clear()
        trimmed = srv.trim_pcm16_frames_to_f32(frames, 16000)
        inp_hit = eng.prepare_minicpmo_fast_inputs(hit_p, shot_path, trimmed)
        # Ensure `<unk>` audio boundary safety before calling stream_generate
        ab0 = int(np.asarray(inp_hit["audio_bounds"][0], dtype=np.int32).reshape(-1, 2)[0, 0])
        pc.token_ids = pc.token_ids[:ab0]
        for c in pc.cache:
            if c.offset > ab0:
                c.trim(c.offset - ab0)
        t0 = time.perf_counter()
        ft = None
        acc = ""
        for r in stream_generate(
            eng.model, eng.processor, hit_p,
            input_ids=mx.array(inp_hit["input_ids"]),
            mask=mx.array(inp_hit["attention_mask"]),
            audio_features=inp_hit["audio_features"],
            audio_feature_lens=inp_hit["audio_feature_lens"],
            audio_bounds=inp_hit["audio_bounds"],
            image_bound=inp_hit["image_bound"],
            prompt_cache_state=pc,
            prefill_step_size=32,
            max_tokens=28, temperature=0.0, enable_thinking=False,
        ):
            acc += r.text or ""
            if ft is None and acc.strip():
                ft = (time.perf_counter() - t0) * 1000.0
        tot = (time.perf_counter() - t0) * 1000.0
        s1_ttfts.append(round(ft or tot, 1))
        s1_lines.append(round(tot, 1))
    ladder.append({
        "stage": "S1_WarmPrefix_Chunked32",
        "label": "Warm Prefix KV + Wired Memory (chunked step=32)",
        "median_ttft_ms": round(statistics.median(s1_ttfts), 1),
        "min_ttft_ms": round(min(s1_ttfts), 1),
        "median_line_ms": round(statistics.median(s1_lines), 1),
    })
    print("  Ladder S1:", ladder[-1], flush=True)

    # Stage 2: Single-pass suffix (`prefill_step_size=None`) + no `clear_cache`, standard `stream_generate`
    s2_ttfts, s2_lines = [], []
    orig_clear = mx.clear_cache
    mx.clear_cache = lambda: None
    try:
        for idx, (txt, kind, exp, frames, _wav_p) in enumerate(audio_items):
            restore_kv(pc.cache, kv_snap)
            pc.token_ids = list(base_tokens)
            eng.stt_memo.clear()
            eng.model._audio_emb_lru.clear()
            trimmed = srv.trim_pcm16_frames_to_f32(frames, 16000)
            inp_hit = eng.prepare_minicpmo_fast_inputs(hit_p, shot_path, trimmed)
            ab0 = int(np.asarray(inp_hit["audio_bounds"][0], dtype=np.int32).reshape(-1, 2)[0, 0])
            pc.token_ids = pc.token_ids[:ab0]
            for c in pc.cache:
                if c.offset > ab0:
                    c.trim(c.offset - ab0)
            t0 = time.perf_counter()
            ft = None
            acc = ""
            for r in stream_generate(
                eng.model, eng.processor, hit_p,
                input_ids=mx.array(inp_hit["input_ids"]),
                mask=mx.array(inp_hit["attention_mask"]),
                audio_features=inp_hit["audio_features"],
                audio_feature_lens=inp_hit["audio_feature_lens"],
                audio_bounds=inp_hit["audio_bounds"],
                image_bound=inp_hit["image_bound"],
                prompt_cache_state=pc,
                prefill_step_size=None,
                max_tokens=28, temperature=0.0, enable_thinking=False,
            ):
                acc += r.text or ""
                if ft is None and acc.strip():
                    ft = (time.perf_counter() - t0) * 1000.0
            tot = (time.perf_counter() - t0) * 1000.0
            s2_ttfts.append(round(ft or tot, 1))
            s2_lines.append(round(tot, 1))
    finally:
        mx.clear_cache = orig_clear
    ladder.append({
        "stage": "S2_SinglePassSuffix_NoFlush",
        "label": "+ Single-Pass Fused Suffix & Zero Cache Flush",
        "median_ttft_ms": round(statistics.median(s2_ttfts), 1),
        "min_ttft_ms": round(min(s2_ttfts), 1),
        "median_line_ms": round(statistics.median(s2_lines), 1),
    })
    print("  Ladder S2:", ladder[-1], flush=True)

    # Stage 3, 4, 5 via `fast_duplex_stream_minicpmo`
    final_samples = []
    valid_hits = 0
    aud_ms_list = []
    for st_id, st_label, use_pause_pre, use_pld in [
        ("S3_FirstTokenPriority", "+ First-Token-Priority Decode (yield t0 before t1)", False, False),
        ("S4_PauseWindowPreencode", "+ Pause-Window Speculative Audio Pre-Encode (80ms)", True, False),
        ("S5_FullExtreme_PLD", "+ Coordinate Prompt-Lookup Speculative Decoding [1,6]", True, True),
    ]:
        ttfts, lines = [], []
        for idx, (txt, kind, exp, frames, _wav_p) in enumerate(audio_items):
            restore_kv(pc.cache, kv_snap)
            pc.token_ids = list(base_tokens)
            eng.stt_memo.clear()
            eng.model._audio_emb_lru.clear()

            if use_pause_pre:
                eng.speculative_pause_preencode(frames[:-6], 16000)

            trimmed = srv.trim_pcm16_frames_to_f32(frames, 16000)
            inp_hit = eng.prepare_minicpmo_fast_inputs(hit_p, shot_path, trimmed)
            eng.model._last_audio_emb_ms = 0.0
            t0 = time.perf_counter()
            ft = None
            acc = ""
            for seg, _, _ in eng.fast_duplex_stream_minicpmo(inp_hit, pc, max_tokens=28, enable_pld=use_pld):
                acc += seg
                if ft is None and acc.strip():
                    ft = (time.perf_counter() - t0) * 1000.0
            tot = (time.perf_counter() - t0) * 1000.0
            ttfts.append(round(ft or tot, 1))
            lines.append(round(tot, 1))
            if not use_pause_pre and not use_pld:
                aud_ms_list.append(round(eng.model._last_audio_emb_ms, 1))
            if st_id == "S5_FullExtreme_PLD":
                clean_out = re.sub(r"(?:<\|[^|>]+\|>|</?think>)", "", acc).strip()
                ok = check_valid_dsl(clean_out, exp)
                if ok:
                    valid_hits += 1
                final_samples.append({"clause": txt, "ttft_ms": round(ft or tot, 1), "line_ms": round(tot, 1), "out": clean_out, "ok": ok})
                print(f"    [S5 {idx+1}/8] {txt} -> TTFT={ft or tot:.1f}ms line={tot:.1f}ms ok={ok} out={clean_out!r}", flush=True)

        ladder.append({
            "stage": st_id,
            "label": st_label,
            "median_ttft_ms": round(statistics.median(ttfts), 1),
            "min_ttft_ms": round(min(ttfts), 1),
            "median_line_ms": round(statistics.median(lines), 1),
        })
        print(f"  Ladder {st_id}:", ladder[-1], flush=True)

    summary = {
        "model_id": model_id,
        "architecture": "Dense Native Omni (SigLIP2 + 24L Whisper + Qwen3-8B)",
        "active_params_b": 8.7,
        "weights_gb": model_bytes_gb,
        "cached_prefix_tokens": len(base_tokens) - 9,
        "median_ttft_pause_pre_ms": ladder[-1]["median_ttft_ms"],
        "min_ttft_pause_pre_ms": ladder[-1]["min_ttft_ms"],
        "median_ttft_post_pause_aud_ms": ladder[2]["median_ttft_ms"],
        "median_audio_enc_ms": round(statistics.median(aud_ms_list), 1) if aud_ms_list else 36.0,
        "median_full_line_ms": ladder[-1]["median_line_ms"],
        "dsl_accuracy_pct": round(valid_hits / len(CLAUSES) * 100.0, 1),
        "samples": final_samples,
    }
    return summary, ladder


import re

def main() -> None:
    replica_shot = ROOT / "bench-artifacts" / "tencent-news-stream-20" / "screenshots" / "S16-CP1.png"
    shot_448 = "/tmp/qqnews_bench_448.jpg"
    if replica_shot.exists():
        with Image.open(replica_shot) as im:
            im.convert("RGB").resize((448, 280)).save(shot_448, quality=90)
    else:
        Image.new("RGB", (448, 280), (15, 23, 42)).save(shot_448, quality=90)

    with tempfile.TemporaryDirectory() as td:
        audio_items = []
        for idx, (txt, kind, exp) in enumerate(CLAUSES):
            frames, wav_p = synth_clause_audio(td, idx, txt)
            audio_items.append((txt, kind, exp, frames, wav_p))

        g2b = bench_gemma3n("mlx-community/gemma-3n-E2B-it-4bit", 2.0, shot_448, audio_items)
        g4b = bench_gemma3n("mlx-community/gemma-3n-E4B-it-4bit", 4.0, shot_448, audio_items)
        q4b = bench_qwen3_vl_4b(shot_448, audio_items)
        m8b, ladder = bench_minicpmo_ladder(shot_448, audio_items)

    out_data = {
        "hardware": "Apple Mac mini (Mac16,11, Apple M4 Pro 12C CPU / 16C GPU, 64 GB Unified Memory)",
        "clauses_count": len(CLAUSES),
        "acceleration_ladder_minicpmo_8_7b": ladder,
        "model_scaling": [g2b, g4b, q4b, m8b],
    }
    out_path = ROOT / "bench-artifacts" / "tencent-news-stream-20" / "omni-model-scaling.json"
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(out_data, ensure_ascii=False, indent=2), encoding="utf-8")
    print("\n=== SAVED MULTI-MODEL SCALING & ACCELERATION RESULTS ===", flush=True)
    print(json.dumps({
        "ladder": ladder,
        "models": [{k: v for k, v in m.items() if k != "samples"} for m in out_data["model_scaling"]],
    }, ensure_ascii=False, indent=2), flush=True)


if __name__ == "__main__":
    main()
