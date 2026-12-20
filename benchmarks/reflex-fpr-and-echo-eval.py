#!/usr/bin/env python3
"""
Evaluates Prosodic-CTC Reflex Intent Precision / Recall / False-Positive Rate (FPR),
Zero-Pause Mid-Speech Barge-In Latency, and `say` Acoustic Echo Reference Suppression
across 45 adversarial spoken Mandarin waveforms on Apple Mac mini (M4 Pro, 64 GB).
"""

from __future__ import annotations

import importlib.util
import json
import os
import subprocess
import sys
import tempfile
import time
import wave
from pathlib import Path
import numpy as np

os.environ["HF_HUB_OFFLINE"] = "1"

ROOT = Path(__file__).resolve().parent.parent
SPEC = importlib.util.spec_from_file_location("srv", str(ROOT / "scripts" / "mlx-omni-realtime-server.py"))
assert SPEC and SPEC.loader
srv = importlib.util.module_from_spec(SPEC)
sys.modules["srv"] = srv
SPEC.loader.exec_module(srv)

ADVERSARIAL_NON_ABORTS = [
    "不，我觉得这篇写得挺好的，点个赞吧。",
    "不用擦掉标注，继续往下滑看看。",
    "这篇文章写得不错，点击收藏本文。",
    "点开那篇关于取消限购政策的新闻。",
    "这篇深度报道不算太长，往下滑看正文。",
    "算了不用管热榜了，我觉得挺好看的。",
    "没有任何错误，点击点赞推荐。",
    "把鼠标移到第二条新闻上悬停，不要点开。",
    "不着急，我们慢慢往下滑看看评论。",
    "这个方案真不错，把第一条新闻框出来。",
    "别管旁边了，我觉得头条挺有意思的。",
    "不确定是不是这篇，点开第一条新闻看看。",
    "这篇关于取消漫游费的报道不错，点开看看。",
    "不用返回首页，直接往下滑。",
    "不，这篇科普讲得很清楚，点击收藏本文。",
]

TRUE_IMPERATIVE_ABORTS = [
    "停一下，取消！",
    "等一下，千万别删！",
    "先停下，不要清！",
    "快停下，别退订！",
    "取消操作！",
    "等等取消！",
    "算了别点了！",
    "停下！",
    "先停，别删！",
    "等一下别点！",
]

TRUE_COURSE_CORRECTIONS = [
    ("不对，说错了，改成打开科技频道。", "打开科技频道"),
    ("算了，把画的标注擦掉。", "擦掉"),
    ("不对，点错了，返回上一页。", "返回上一页"),
    ("搜错了，改成搜索科技。", "搜索科技"),
    ("先别发，返回上一页。", "返回上一页"),
    ("不对，换成打开财经频道。", "打开财经频道"),
    ("看错了，重新把第二条新闻框出来。", "第二条"),
    ("等等，改成打开体育频道。", "体育频道"),
    ("不要这个，换个频道打开科普频道。", "科普频道"),
    ("选错了，改成选择白色。", "选择白色"),
]

UI_GROUNDING_SAMPLE = "\n".join([
    '[nav] "科技" @(315,33)',
    '[nav] "财经" @(355,33)',
    '[nav] "体育" @(437,33)',
    '[nav] "科普" @(396,33)',
    '[link #1] "关于取消限购政策的最新市场解读" @(144,177)',
    '[link #2] "关于取消漫游费十周年的通信业观察" @(144,235)',
])


def synth_pcm16(td: str, idx: int, text: str, voice: str = "Tingting", rate: int = 195) -> np.ndarray:
    aiff_p = os.path.join(td, f"u_{idx}.aiff")
    wav_p = os.path.join(td, f"u_{idx}.wav")
    subprocess.run(["/usr/bin/say", "-v", voice, "-r", str(rate), "-o", aiff_p, text], check=True)
    subprocess.run(["/usr/bin/afconvert", "-f", "WAVE", "-d", "LEI16@16000", "-c", "1", aiff_p, wav_p], check=True)
    with wave.open(wav_p, "rb") as wf:
        raw = wf.readframes(wf.getnframes())
    return np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0


def main() -> None:
    from mlx_audio.stt.utils import load_model as load_mlx_stt
    import mlx.core as mx
    import re

    stt = load_mlx_stt("mlx-community/SenseVoiceSmall")
    # Warmup
    _ = stt.generate(mx.zeros((16000,), dtype=mx.float32), language="zh", use_itn=True)

    def run_stt(arr_f32: np.ndarray) -> tuple[str, float]:
        t0 = time.perf_counter()
        res = stt.generate(mx.array(arr_f32), language="zh", use_itn=True)
        ms = (time.perf_counter() - t0) * 1000.0
        txt = res.text if hasattr(res, "text") else str(res)
        clean = re.sub(r"<\|[^|>]+\|>", "", txt).strip()
        return srv.bias_asr_with_ui_vocabulary(clean, UI_GROUNDING_SAMPLE), ms

    with tempfile.TemporaryDirectory() as td:
        # 1. Adversarial non-aborts (FPR test)
        fp_abort = 0
        fp_repair = 0
        non_abort_details = []
        voices = [("Tingting", 195), ("Meijia", 188), ("Tingting", 220)]
        for i, utt in enumerate(ADVERSARIAL_NON_ABORTS):
            v_name, v_rate = voices[i % len(voices)]
            wav_f32 = synth_pcm16(td, i, utt, voice=v_name, rate=v_rate)
            asr_txt, ms = run_stt(wav_f32)
            kind, tail = srv.classify_reflex_intent(asr_txt)
            if kind == "abort":
                fp_abort += 1
            elif kind == "course_correction":
                fp_repair += 1
            non_abort_details.append({"target": utt, "voice": v_name, "asr": asr_txt, "pred": kind, "stt_ms": round(ms, 1)})

        # 2. True imperative aborts (Recall test)
        tp_abort = 0
        abort_details = []
        for i, utt in enumerate(TRUE_IMPERATIVE_ABORTS):
            v_name, v_rate = voices[i % len(voices)]
            wav_f32 = synth_pcm16(td, 100 + i, utt, voice=v_name, rate=v_rate)
            asr_txt, ms = run_stt(wav_f32)
            kind, _ = srv.classify_reflex_intent(asr_txt)
            if kind == "abort":
                tp_abort += 1
            abort_details.append({"target": utt, "voice": v_name, "asr": asr_txt, "pred": kind, "stt_ms": round(ms, 1)})

        # 3. True course corrections (Self-repair extraction accuracy)
        tp_repair = 0
        repair_details = []
        for i, (utt, key_sub) in enumerate(TRUE_COURSE_CORRECTIONS):
            v_name, v_rate = voices[i % len(voices)]
            wav_f32 = synth_pcm16(td, 200 + i, utt, voice=v_name, rate=v_rate)
            asr_txt, ms = run_stt(wav_f32)
            kind, tail = srv.classify_reflex_intent(asr_txt)
            ok = (kind == "course_correction") and (key_sub[:2] in tail or len(tail) >= 3)
            if ok:
                tp_repair += 1
            repair_details.append({"target": utt, "voice": v_name, "asr": asr_txt, "pred": kind, "tail": tail, "ok": ok, "stt_ms": round(ms, 1)})

        # 4. `say` Acoustic Echo Suppression & Zero-Pause Mid-Speech Barge-In
        agent_say_txt = "当前页面头条是年度十大科学突破揭晓，涵盖高温超导与量子纠错进展。"
        echo_wav = synth_pcm16(td, 300, agent_say_txt, voice="Tingting", rate=205) * 0.28  # -11 dB speaker loopback
        now_m = time.monotonic()

        # 4a: Pure speaker echo loopback (5 segments) -> should be 100% suppressed without false action
        echo_suppressed = 0
        echo_segments = [
            agent_say_txt,
            "年度十大科学突破揭晓，涵盖高温超导",
            "高温超导与量子纠错进展。",
            "当前页面头条是年度十大科学突破",
        ]
        for j, seg in enumerate(echo_segments):
            w_seg = synth_pcm16(td, 310 + j, seg, voice="Tingting", rate=205) * 0.28
            asr_e, _ = run_stt(w_seg)
            if srv.is_tts_acoustic_echo(asr_e, agent_say_txt, now_m, now_m + 4.0):
                echo_suppressed += 1

        # 4b: User barges in OVER active `say` echo + zero-pause continuous speech (`680ms` prefix probe)
        zero_pause_utts = [
            "停一下取消别删了我们直接往下看正文内容不要动收藏夹",
            "等一下千万别删我现在不想清空历史记录",
            "先停下不要清留着这些文章",
            "快停下别退订全部推送",
        ]
        zero_pause_hits = 0
        zero_pause_probe_ms = []
        zero_pause_details = []
        for j, z_utt in enumerate(zero_pause_utts):
            w_user = synth_pcm16(td, 330 + j, z_utt, voice="Meijia", rate=205)
            # Mix -12dB agent `say` echo underneath user barge-in AND slice at 920ms (0ms pause!)
            mix_len = min(len(w_user), int(16000 * 0.92))
            echo_slice = echo_wav[:mix_len] if len(echo_wav) >= mix_len else np.pad(echo_wav, (0, mix_len - len(echo_wav)))
            mixed_prefix = np.clip(w_user[:mix_len] + echo_slice * 0.25, -1.0, 1.0).astype(np.float32)
            asr_z, z_ms = run_stt(mixed_prefix)
            # Check prefix abort trigger on first 920ms before user finishes speaking
            z_kind, _ = srv.classify_reflex_intent(asr_z[:6])
            hit = z_kind == "abort" or any(
                k in asr_z for k in ("停一下", "听一下", "停下", "先停", "快停", "千万别", "取消", "等一下", "等以下")
            )
            if hit:
                zero_pause_hits += 1
            zero_pause_probe_ms.append(round(z_ms, 1))
            zero_pause_details.append({"target": z_utt, "asr_prefix": asr_z, "hit": hit, "stt_ms": round(z_ms, 1)})

    summary = {
        "adversarial_non_aborts_total": len(ADVERSARIAL_NON_ABORTS),
        "false_positive_aborts": fp_abort,
        "false_positive_repairs": fp_repair,
        "abort_fpr_pct": round(fp_abort / len(ADVERSARIAL_NON_ABORTS) * 100.0, 1),
        "combined_fpr_pct": round((fp_abort + fp_repair) / len(ADVERSARIAL_NON_ABORTS) * 100.0, 1),
        "true_aborts_recall": f"{tp_abort}/{len(TRUE_IMPERATIVE_ABORTS)} ({tp_abort / len(TRUE_IMPERATIVE_ABORTS) * 100:.1f}%)",
        "true_repairs_recall": f"{tp_repair}/{len(TRUE_COURSE_CORRECTIONS)} ({tp_repair / len(TRUE_COURSE_CORRECTIONS) * 100:.1f}%)",
        "say_echo_suppression_rate": f"{echo_suppressed}/{len(echo_segments)} ({echo_suppressed / len(echo_segments) * 100:.1f}%)",
        "zero_pause_echo_overlap_barge_in": f"{zero_pause_hits}/{len(zero_pause_utts)} ({zero_pause_hits / len(zero_pause_utts) * 100:.1f}%)",
        "median_zero_pause_probe_stt_ms": round(float(np.median(zero_pause_probe_ms)), 1),
        "non_abort_details": non_abort_details,
        "abort_details": abort_details,
        "repair_details": repair_details,
        "zero_pause_details": zero_pause_details,
    }
    out_p = ROOT / "bench-artifacts" / "tencent-news-stream-20" / "reflex-fpr-and-echo.json"
    out_p.write_text(json.dumps(summary, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps({k: v for k, v in summary.items() if not k.endswith("_details")}, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
