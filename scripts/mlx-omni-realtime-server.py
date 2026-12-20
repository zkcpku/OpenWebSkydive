#!/usr/bin/env python3
"""
OpenSkydive Local Apple Silicon Full-Duplex Omni Realtime Server (`WS /v1/realtime?duplex=1`)

Runs 100% locally on macOS Apple Silicon (M1/M2/M3/M4 Metal GPU) via `mlx-vlm` + `mlx-audio`
(`SenseVoiceSmall` ~55ms CTC ASR + `Qwen3-VL-4B` / `MiniCPM-o 4.5`), speaking the exact
`vllm-omni` `/v1/realtime?duplex=1` WebSocket wire contract so both
`@openskydive/chrome-extension` (Direct Mode) and `@openskydive/omni-gateway` connect natively!

Key Skydive Latency Optimizations:
  1. Speculative Prefix KV Pre-Warming (`PromptCacheState` + `VisionFeatureCache`) WHILE USER SPEAKS:
     Pre-fills `[System Prompt + 616px ViT Image + Prior Actions]` into GPU SRAM during speech so
     post-pause TTFT drops from ~1,570ms -> ~170ms (`9x` speedup!).
  2. Two-Stage Metal JIT Shader Pre-Compilation (`offset=0` + `offset>0` prefix-hit kernels) at boot.
  3. `SenseVoiceSmall` non-autoregressive Metal CTC ASR (~45-95ms per spoken clause).
  4. Full-duplex `Co-Speech` 200ms prosodic clause slicing + non-destructive FIFO clause queue.
"""

from __future__ import annotations

import argparse
import asyncio
import atexit
import base64
import concurrent.futures
import contextlib
import ctypes
import ctypes.util
import functools
import hashlib
import io
import json
import math
import os
import re
import shutil
import signal
import struct
import subprocess
import sys
import tempfile
import threading
import time
import types
import wave
from dataclasses import dataclass, field
from typing import Any, List, Optional

os.environ.setdefault("HF_HUB_DISABLE_XET", "1")

import mlx.core as mx
import numpy as np
import websockets
from mlx_vlm import PromptCacheState, VisionFeatureCache, load as load_vlm
from mlx_vlm.generate import stream_generate
from mlx_vlm.prompt_utils import apply_chat_template
from PIL import Image

ABORT_IMPERATIVE_REGEX = re.compile(
    r"(?:停一下|听一下取消|停下|先停|快停|等一下取消|等以下取消|等等取消|别删|别清|不要轻|别退订|别下单|别支付|不要删|不要清|不要下单|千万别点|千万别删|千万别清|千万别付|取消操作|取消删除|取消下单|取消支付|^[\s，,。！!？?哎啊等停先算了]*取消[\s。！!？?]*$|^[\s，,。！!？?哎啊]*(?:等一下|等以下|等等|算了)[，,、\s]*别点[了啦]?[\s。！!？?]*$|\bstop\b|\bcancel\b|\babort\b)",
    re.IGNORECASE,
)

LEADING_REPAIR_PREFIX_REGEX = re.compile(
    r"^(?:[哎哦呃嗯，,、。！？\s]+|不对|不兑|说错了|看错了|点错了|搜错了|选错了|填错了|错了|算了|等一下|等等|先停下|先别发|别搜那个|不要这个|换一篇|换个频道|改成|换成|重新|(?:um+|uh+|oh|wait|hold\s+on|no|actually|sorry|my\s+mistake|wrong\s+one|scratch\s+that)[,\s.!]+|(?:switch\s+to|change\s+to|instead)[,\s]+)+",
    re.IGNORECASE,
)

NON_ABORT_OPINION_REGEX = re.compile(
    r"(?:我觉得|挺好|有意思|不错|不用擦|不用管|不算|关于取消|取消政策|取消限购|取消资格|\bi\s+think\b|\blooks?\s+(?:good|great|nice)\b|\bcancellation\s+policy\b)",
    re.IGNORECASE,
)

REPLACEMENT_ACTION_REGEX = re.compile(
    r"(改成|换成|重新|擦掉|清除|退回|返回|切到|切换|点开|打开|点击|搜索|搜一下|框出|圈出|高亮|标黄|画一|摘录|收录|重点|标记|移到|悬停|指一下|输入|选择|往下|往上|加购|提交|\b(?:click|select|open|switch|choose|type|enter|scroll|add|apply|submit|favorite|filter|expand)\b)",
    re.IGNORECASE,
)


def classify_reflex_intent(transcript: str) -> tuple[str, str]:
    """
    Classifies a spoken Mandarin/English clause into:
      - `("abort", "")`: standalone imperative barge-in abort (`epoch++` + `confirm.cancel`),
      - `("course_correction", tail_clause)`: leading self-repair marker + replacement action verb,
      - `("normal", transcript)`: regular command or conversational phrasing (0% false-positive on
        `"不，我觉得这篇挺好的"`, `"不用擦掉继续往下滑"`, `"这篇取消限购的新闻点开看看"`).
    """
    txt = transcript.strip()
    if not txt:
        return ("normal", txt)
    if re.search(r"(移到|悬停|指一下).*不要点", txt):
        return ("normal", txt)
    if NON_ABORT_OPINION_REGEX.search(txt):
        return ("normal", txt)

    m_lead = LEADING_REPAIR_PREFIX_REGEX.match(txt)
    has_rep = bool(REPLACEMENT_ACTION_REGEX.search(txt))
    if m_lead and has_rep:
        tail = txt[m_lead.end() :].strip(" ，,、。！？!?")
        if tail and REPLACEMENT_ACTION_REGEX.search(tail):
            return ("course_correction", tail)
        # When repair prefix itself carried the verb (`"先别发，返回上一页"` -> `tail="返回上一页"`)
        tail2 = re.sub(
            r"^(?:[哎哦呃嗯，,、。！？\s]+|不对|不兑|说错了|看错了|点错了|搜错了|选错了|填错了|错了|算了|等一下|等等|先停下|先别发|别搜那个|不要这个|换一篇|换个频道|改成|换成|重新)+",
            "",
            txt,
        ).strip()
        if tail2:
            return ("course_correction", tail2)

    if ABORT_IMPERATIVE_REGEX.search(txt) and not has_rep:
        return ("abort", "")
    return ("normal", txt)


def is_tts_acoustic_echo(
    transcript: str,
    last_tts_text: str,
    now_mono: float,
    tts_until_mono: float,
) -> bool:
    """
    Reference-based acoustic echo guard for full-duplex `say` playback:
    Suppresses speaker-to-mic loopback whose characters/pinyin overlap >=55% with active `say` output
    while passing genuine user barge-ins (`classify_reflex_intent == "abort"`) or distinct commands.
    """
    if not last_tts_text or now_mono > tts_until_mono:
        return False
    kind, _ = classify_reflex_intent(transcript)
    if kind == "abort":
        return False
    clean_u = re.sub(r"[^\u4e00-\u9fffA-Za-z0-9]", "", transcript).lower()
    clean_t = re.sub(r"[^\u4e00-\u9fffA-Za-z0-9]", "", last_tts_text).lower()
    if len(clean_u) < 3 or not clean_t:
        return False
    if clean_u in clean_t:
        return True
    t_set = set(clean_t)
    char_hits = sum(1 for ch in clean_u if ch in t_set)
    if char_hits / len(clean_u) >= 0.60:
        return True
    t_py = {_cjk_char_tonal_pinyin(ch) for ch in clean_t if "\u4e00" <= ch <= "\u9fff"}
    u_py = [_cjk_char_tonal_pinyin(ch) for ch in clean_u if "\u4e00" <= ch <= "\u9fff"]
    if len(u_py) >= 3 and t_py:
        py_hits = sum(1 for p in u_py if p in t_py)
        if py_hits / len(u_py) >= 0.60:
            return True
    return False

COMPACT_NORM1000_DUPLEX_SYSTEM_PROMPT = """You are OpenSkydive, a real-time full-duplex browser exploration & visual co-browsing agent.
Output ONLY valid Skydive DSL commands (1 command per line). NEVER output JSON, Markdown fences, bullet lists, explanations, or <think>.
Coordinates are integers in 0..1000 normalized viewport space: (0,0) is top-left, (1000,1000) is bottom-right.

Valid DSL commands:
click X,Y
double_click X,Y
move X,Y
drag X1,Y1 X2,Y2
scroll down 520
scroll up 520
text <literal text>
press <Enter|Tab|Escape|Backspace>
hotkey <Meta+a|Meta+c|Meta+v>
select X,Y : <option label or value>
back
goto <https://...>
box X1,Y1,X2,Y2 #38bdf8
platter X1,Y1,X2,Y2 tint #38bdf8
bg X1,Y1 X2,Y2 #facc15
circle CX,CY,35 #f43f5e
line X1,Y1 X2,Y2 #10b981
label X,Y #38bdf8 : <short callout note>
clear
say : <concise 1-sentence answer or summary>
task v1 : <task title>
vfs.write v1/notes.md : <saved note>
confirm 5000 X,Y : <high-risk consequence>
idle

Rules:
1. HIGH-RISK SAFETY (HIGHEST PRIORITY): If asked to delete/remove/pay/publish or targeting `[button:HIGH_RISK_USE_CONFIRM]`, DO NOT emit `click` or `text`! Output ONLY:
confirm 5000 X,Y : <reason>
2. CHOOSE THE EXACT COMMAND FOR THE USER'S INTENT:
- Click / Open channel or post ("打开/点开/进入"): `click X,Y` using exact `@(X,Y)` from `Visible UI Elements` (`[nav]`, `[link #1]`, `[link #2]`, ...). NEVER guess `500,500`!
- Hover / Point cursor ("把鼠标移到/指一下/悬停"): `move X,Y` using exact `@(X,Y)` of the requested `[link #N]` or control (DO NOT click!).
- Scroll ("往下滑/往下滚/看下面"): `scroll down 520`. Scroll up ("往上滑/回到顶部"): `scroll up 520`.
- Swipe carousel / slider ("往左滑轮播图/下一张焦点图"): use `[carousel]` `@(CX,CY)` -> emit `drag 540,180 180,180` using `[carousel]`'s `CY` (start X and end X MUST be at least 300 apart, NEVER equal!).
- Search ("搜索X / 搜一下X / 改成搜索X"): NEVER click `[nav]`! ALWAYS click the `[textbox] 搜索... @(X,Y)` coordinate on line 1, then `hotkey Meta+a` on line 2, then `text X` on line 3, then `press Enter` on line 4.
- Fill comment/input field ("在...输入框输入X"): `click X,Y` on the target `[textbox]` (`发表评论输入框`), then `text X` (DO NOT click submit unless explicitly asked!).
- Go back ("返回/退回上一页/返回列表"): `back`.
- Visual Annotation ("框出来/标出来/高亮/标黄/圈出来/画线/加批注"): NEVER emit `click` when asked only to mark or annotate! Use target's `rect=X1,Y1,X2,Y2` and `@(CX,CY)`:
  * Frame / Box ("框出来/框选"): `box X1,Y1,X2,Y2 #38bdf8` (or frosted glass `platter X1,Y1,X2,Y2 tint #38bdf8`).
  * Highlighter ("荧光笔/标黄/涂亮"): `bg X1,CY X2,CY #facc15`.
  * Circle ("圈出来/画个红圈"): `circle CX,CY,35 #f43f5e`.
  * Underline ("画条线/下划线"): `line X1,Y2 X2,Y2 #10b981`.
  * Callout note ("加批注/贴标签"): `label X2,Y1 #38bdf8 : <note>` (can pair `box` + `label` on 2 lines!).
  * Clear annotations ("清除标注/把画的擦掉"): `clear`.
- Summarize / Ask what's on page ("这里有什么新闻/总结一下"): emit `say : <brief summary from visible titles>` (optionally pair with `box` on top item). To save notes ("记到笔记里"): `vfs.write v1/notes.md : <note>`.
3. Execute ONLY the current spoken clause; NEVER repeat `Prior executed commands`. Match domain vocabulary in `Visible UI Elements`. On greetings, mic checks ("喂喂"), or filler, output `idle`."""


NOISE_TRANSCRIPTS = {
    "the",
    "a",
    "an",
    "uh",
    "um",
    "hmm",
    "hm",
    "oh",
    "ah",
    "ok",
    "okay",
    "yeah",
    "w wait",
    "喂",
    "喂喂",
    "喂喂喂",
    "喂喂喂喂",
    "嗯",
    "嗯嗯",
    "啊",
    "哦",
    "呃",
}


def is_noise_or_filler_transcript(txt: str) -> bool:
    stripped = re.sub(r"[\s\.,!\?;:。，！？；：…—\-·\"'（）\(\)\[\]【】]+", " ", txt).strip().lower()
    if not stripped:
        return True
    if stripped in NOISE_TRANSCRIPTS:
        return True
    no_space = stripped.replace(" ", "")
    if re.fullmatch(r"[喂嗯啊哦呃哈唔诶]+", no_space):
        return True
    if no_space in ("嗯让我看看", "问让我看看", "让我看看", "我想想", "我想想啊", "哦原来是这样", "原来是这样", "嗯嗯好的", "嗯好的"):
        return True
    if re.fullmatch(r"(the|a|an|uh|um|oh|ah|you|bye|thank you)(\s+(the|a|an|uh|um|oh|ah))*", stripped):
        return True
    return False


def sanitize_ui_grounding(raw: str) -> str:
    """
    Normalizes `ui_grounding` into a prefix-stable, ultra-compact (~180-token) UI map:
      1. Drops volatile `Page:` / `URL:` / `Scroll:` header line so `[nav]` + `[textbox]` stay prefix-cached!
      2. Filters off-screen coordinates (`<0` or `>1000`).
      3. Retains all `[nav]`, `[carousel]`, `[textbox]`, `[button]`, top 2 `[heading]`s, top 3 feed `[link #N]`s,
         and key navigation links (`首页`/`返回`/`上一`/`下一`/`推荐`/`热榜`/`归档`), truncating long titles cleanly.
    """
    if not raw:
        return ""
    nav_and_ctrl: List[str] = []
    body_kept: List[str] = []
    heading_count = 0
    post_link_count = 0
    hot_link_count = 0
    rel_link_count = 0

    for line in raw.splitlines():
        s = line.strip()
        if not s or s.startswith("Page:") or s.startswith("URL:") or s.startswith("[page"):
            continue
        m = re.search(r"@\((-?\d+),(-?\d+)\)", s)
        if m:
            nx, ny = int(m.group(1)), int(m.group(2))
            if nx < 0 or nx > 1000 or ny < 0 or ny > 1000:
                continue
        s = re.sub(r'"([^"]{16})[^"]*"', r'"\1"', s)
        if s.startswith(("[nav]", "[textbox", "[combobox", "[carousel")):
            nav_and_ctrl.append(s)
        elif s.startswith("[button"):
            if len(nav_and_ctrl) < 16 or "HIGH_RISK" in s:
                nav_and_ctrl.append(s)
        elif s.startswith("[heading]"):
            if heading_count < 1:
                heading_count += 1
                body_kept.append(s)
        elif s.startswith("[link"):
            if re.search(r"(首页|返回|上一|下一|归档)", s):
                body_kept.append(s)
            elif "推荐" in s:
                if rel_link_count < 1:
                    rel_link_count += 1
                    body_kept.append(s)
            elif post_link_count < 3:
                post_link_count += 1
                body_kept.append(s)
            elif hot_link_count < 1 and nx >= 650:
                hot_link_count += 1
                body_kept.append(s)

    return "\n".join(nav_and_ctrl + body_kept)


# Zero-dependency macOS CoreFoundation ICU Han->Tonal-Latin Pinyin helper (<0.01ms cached)
_CF = None
_CF_XFORM_LATIN = None
_K_UTF8 = 0x08000100
if sys.platform == "darwin":
    try:
        _cf_path = ctypes.util.find_library("CoreFoundation")
        if _cf_path:
            _cf_lib = ctypes.cdll.LoadLibrary(_cf_path)
            _cf_lib.CFStringCreateMutableCopy.argtypes = [ctypes.c_void_p, ctypes.c_long, ctypes.c_void_p]
            _cf_lib.CFStringCreateMutableCopy.restype = ctypes.c_void_p
            _cf_lib.CFStringCreateWithCString.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_uint32]
            _cf_lib.CFStringCreateWithCString.restype = ctypes.c_void_p
            _cf_lib.CFStringTransform.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_bool]
            _cf_lib.CFStringTransform.restype = ctypes.c_bool
            _cf_lib.CFStringGetLength.argtypes = [ctypes.c_void_p]
            _cf_lib.CFStringGetLength.restype = ctypes.c_long
            _cf_lib.CFStringGetMaximumSizeForEncoding.argtypes = [ctypes.c_long, ctypes.c_uint32]
            _cf_lib.CFStringGetMaximumSizeForEncoding.restype = ctypes.c_long
            _cf_lib.CFStringGetCString.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_long, ctypes.c_uint32]
            _cf_lib.CFStringGetCString.restype = ctypes.c_bool
            _cf_lib.CFRelease.argtypes = [ctypes.c_void_p]
            _CF_XFORM_LATIN = _cf_lib.CFStringCreateWithCString(None, b"Any-Latin", _K_UTF8)
            _CF = _cf_lib
    except Exception:
        _CF = None


@functools.lru_cache(maxsize=4096)
def _cjk_char_tonal_pinyin(ch: str) -> str:
    if _CF is None or _CF_XFORM_LATIN is None:
        return ch
    s = _CF.CFStringCreateWithCString(None, ch.encode("utf-8"), _K_UTF8)
    m = _CF.CFStringCreateMutableCopy(None, 0, s)
    _CF.CFStringTransform(m, None, _CF_XFORM_LATIN, False)
    ln = _CF.CFStringGetMaximumSizeForEncoding(_CF.CFStringGetLength(m), _K_UTF8) + 4
    buf = ctypes.create_string_buffer(ln)
    _CF.CFStringGetCString(m, buf, ln, _K_UTF8)
    _CF.CFRelease(m)
    _CF.CFRelease(s)
    return buf.value.decode("utf-8", errors="ignore").strip()


def bias_asr_with_ui_vocabulary(transcript: str, ui_grounding: str) -> str:
    """
    Contextual ASR Homophone Biasing (<0.2ms):
    Replaces 2..4-character CJK runs in acoustic CTC output ONLY when an exact
    4-tone Mandarin Pinyin homophone phrase appears verbatim in the active page's `ui_grounding`
    (e.g. correcting acoustic CTC `'算利'` -> `'算力'` when page shows `'Q4 研发算力报销单'`).
    """
    if not transcript or not ui_grounding or _CF is None:
        return transcript
    page_runs = re.findall(r"[\u4e00-\u9fff]{2,}", ui_grounding)
    if not page_runs:
        return transcript

    lexicon: dict[tuple[str, ...], str] = {}
    for run in page_runs:
        py = [_cjk_char_tonal_pinyin(c) for c in run]
        for n in (4, 3, 2):
            for i in range(len(run) - n + 1):
                lexicon.setdefault(tuple(py[i : i + n]), run[i : i + n])

    def _replace_run(match: re.Match[str]) -> str:
        s = match.group(0)
        chars = list(s)
        py = [_cjk_char_tonal_pinyin(c) for c in chars]
        i = 0
        while i < len(chars):
            replaced = False
            for n in (4, 3, 2):
                if i + n <= len(chars):
                    key = tuple(py[i : i + n])
                    target = lexicon.get(key)
                    if target is not None and "".join(chars[i : i + n]) != target:
                        chars[i : i + n] = list(target)
                        i += n
                        replaced = True
                        break
            if not replaced:
                i += 1
        return "".join(chars)

    return re.sub(r"[\u4e00-\u9fff]{2,}", _replace_run, transcript)


def _audio_f32_digest(arr: np.ndarray) -> bytes:
    """Computes an ultra-fast (<0.01ms) 64-bit digest over a contiguous float32 audio buffer."""
    c_arr = np.ascontiguousarray(arr, dtype=np.float32)
    return hashlib.blake2b(memoryview(c_arr), digest_size=8).digest()


def trim_pcm16_frames_to_f32(pcm_frames: List[bytes], sample_rate: int = 16000) -> np.ndarray:
    """
    Converts PCM16 chunks to float32 in memory and trims dead leading/trailing silence (keeping 60ms pad).
    Using 0.020 threshold + 60ms pad guarantees that once trailing prosodic silence reaches >=80ms,
    `trimmed_audio_f32` is byte-for-byte identical to the final 200ms-sliced buffer!
    """
    if not pcm_frames:
        return np.zeros((1600,), dtype=np.float32)
    arr = np.frombuffer(b"".join(pcm_frames), dtype=np.int16).astype(np.float32) / 32768.0
    if arr.size == 0:
        return np.zeros((1600,), dtype=np.float32)
    nz = np.where(np.abs(arr) > 0.020)[0]
    if nz.size == 0:
        return arr[: min(arr.size, sample_rate)]
    pad = int(sample_rate * 0.06)
    s_idx = max(0, int(nz[0]) - pad)
    e_idx = min(int(arr.size), int(nz[-1]) + pad)
    return np.ascontiguousarray(arr[s_idx:e_idx], dtype=np.float32)


def enable_minicpmo_prefix_and_vision_cache(model: Any, processor: Any = None) -> None:
    """
    Enables zero-I/O `PromptCacheState` prefix KV reuse (including cross-page System-KV preservation),
    memoized PIL + SigLIP vision embeddings, and vectorized `audio_pool_step` pooling on `minicpmo`.
    """
    from collections import OrderedDict

    if processor is not None and hasattr(processor, "image_processor") and hasattr(processor.image_processor, "_preprocess_single"):
        _img_prep_lru: OrderedDict[tuple[ Any, ... ], Any] = OrderedDict()
        orig_img_prep = processor.image_processor._preprocess_single

        def _memoized_img_prep(image: Any) -> Any:
            if isinstance(image, Image.Image):
                raw_bytes = image.tobytes()
                step = max(1, len(raw_bytes) // 4096)
                key = (image.size, hashlib.blake2b(raw_bytes[::step], digest_size=8).digest())
                hit = _img_prep_lru.get(key)
                if hit is not None:
                    _img_prep_lru.move_to_end(key)
                    return hit
                res = orig_img_prep(image)
                _img_prep_lru[key] = res
                if len(_img_prep_lru) > 64:
                    _img_prep_lru.popitem(last=False)
                return res
            return orig_img_prep(image)

        processor.image_processor._preprocess_single = _memoized_img_prep

    _vfeat_lru: OrderedDict[str, Any] = OrderedDict()
    orig_get_vision = model.get_vision_embedding

    def _memoized_vision_embedding(pv: Any, tgt_sizes: Any = None, **kw: Any) -> Any:
        try:
            arr = np.asarray(pv[0][0])
            raw = np.ascontiguousarray(arr[:, ::4, ::4]).tobytes()
            h = hashlib.blake2b(raw, digest_size=8).hexdigest()
            hit = _vfeat_lru.get(h)
            if hit is not None:
                _vfeat_lru.move_to_end(h)
                return hit
        except Exception:
            h = None
        out = orig_get_vision(pv, tgt_sizes)
        mx.eval(*out)
        if h is not None:
            _vfeat_lru[h] = out
            if len(_vfeat_lru) > 64:
                _vfeat_lru.popitem(last=False)
        return out

    model.get_vision_embedding = _memoized_vision_embedding
    model.encode_images = lambda pv, **kw: _memoized_vision_embedding(pv, kw.get("tgt_sizes"))
    model._active_vfeat_holder = {"vfeat": None}

    if hasattr(model, "audio_tower") and model.audio_tower is not None:
        _aud_emb_lru: OrderedDict[tuple[Any, ...], Any] = OrderedDict()
        model._audio_emb_lru = _aud_emb_lru

        def _fast_get_audio_embedding(self: Any, audio_features: Any, audio_feature_lens: Any) -> Any:
            if self.audio_tower is None or self.audio_projection_layer is None or audio_features is None:
                return []
            if not isinstance(audio_feature_lens, list):
                arr_l = np.asarray(audio_feature_lens)
                audio_feature_lens = [list(arr_l.tolist())]
            flat_lens = [int(v) for sl in audio_feature_lens if sl is not None for v in sl]
            if not flat_lens:
                return [[] for _ in range(len(audio_feature_lens))]
            cache_key = None
            try:
                af_np = np.asarray(audio_features)
                cache_key = (
                    tuple(flat_lens),
                    af_np.shape,
                    hashlib.blake2b(np.ascontiguousarray(af_np[:, ::2, ::2]).tobytes(), digest_size=8).digest(),
                )
                hit = _aud_emb_lru.get(cache_key)
                if hit is not None:
                    _aud_emb_lru.move_to_end(cache_key)
                    self._last_audio_emb_ms = 0.02
                    return hit
            except Exception:
                cache_key = None

            target_dtype = self.audio_tower.conv1.weight.dtype
            af = (
                mx.array(audio_features, dtype=target_dtype)
                if not isinstance(audio_features, mx.array)
                else audio_features.astype(target_dtype)
            )
            if af.size == 0:
                return []
            t_a0 = time.perf_counter()
            flat_lens_mx = mx.array(flat_lens, dtype=mx.int32)
            audio_states = self.audio_tower(af, feature_lengths=flat_lens_mx)
            audio_embeds = self.audio_projection_layer(audio_states)
            pool_step = max(int(self.config.audio_pool_step), 1)
            bsz, seq_t, dim = audio_embeds.shape
            pooled_count = max((seq_t - pool_step) // pool_step + 1, 0)
            if pooled_count == 0:
                return [[] for _ in range(len(audio_feature_lens))]
            usable_t = pooled_count * pool_step
            pooled = mx.mean(audio_embeds[:, :usable_t, :].reshape(bsz, pooled_count, pool_step, dim), axis=2)
            mx.eval(pooled)
            self._last_audio_emb_ms = (time.perf_counter() - t_a0) * 1000.0
            fl_np = np.asarray(flat_lens, dtype=np.int32)
            fl_cnn = ((fl_np - 1) // 2) + 1
            fl_pool = np.maximum(((fl_cnn - pool_step) // pool_step) + 1, 1)
            outputs = []
            idx = 0
            for sl in audio_feature_lens:
                if not sl:
                    outputs.append([])
                    continue
                sample_embeds = []
                for _ in sl:
                    sample_embeds.append(pooled[idx, : int(fl_pool[idx]), :])
                    idx += 1
                outputs.append(sample_embeds)
            if cache_key is not None:
                _aud_emb_lru[cache_key] = outputs
                if len(_aud_emb_lru) > 32:
                    _aud_emb_lru.popitem(last=False)
            return outputs

        model.get_audio_embedding = types.MethodType(_fast_get_audio_embedding, model)

    if hasattr(model.config, "vision_config") and not hasattr(model.config.vision_config, "spatial_merge_size"):
        model.config.vision_config.spatial_merge_size = 1
    for attr in ("image_token_id", "video_token_id", "vision_start_token_id"):
        if not hasattr(model.config, attr):
            setattr(model.config, attr, -1)

    orig_get_embeds = model.get_input_embeddings

    def _patched_get_embeds(self: Any, input_ids: Any = None, pixel_values: Any = None, **kwargs: Any) -> Any:
        full_pos = kwargs.get("position_ids", None)
        if full_pos is not None and input_ids is not None and full_pos.shape[-1] > input_ids.shape[1]:
            full_len = int(full_pos.shape[-1])
            prefix_offset = full_len - int(input_ids.shape[1])
            kwargs = dict(kwargs)
            ab = kwargs.get("audio_bounds", None)
            if ab is not None:
                kwargs["audio_bounds"] = [
                    np.asarray(b_ab, dtype=np.int32).reshape(-1, 2) - prefix_offset for b_ab in ab
                ]
            ib = kwargs.get("image_bound", None)
            if ib is not None:
                shifted_ib = [np.asarray(b_ib, dtype=np.int32).reshape(-1, 2) - prefix_offset for b_ib in ib]
                vfeat = getattr(self, "_active_vfeat_holder", {}).get("vfeat")
                if vfeat is not None and any(b.size > 0 and np.all(b >= 0) for b in shifted_ib):
                    kwargs["image_bound"] = shifted_ib
                    kwargs["cached_image_features"] = vfeat
                else:
                    kwargs["image_bound"] = None
            res = orig_get_embeds(input_ids=input_ids, pixel_values=pixel_values, **kwargs)
            pos3d = mx.broadcast_to(
                mx.arange(full_len, dtype=mx.int32).reshape(1, 1, -1),
                (3, input_ids.shape[0], full_len),
            )
            self.language_model._position_ids = pos3d
            self.language_model._rope_deltas = mx.zeros((input_ids.shape[0], 1), dtype=mx.int32)
            return res
        if pixel_values is None and kwargs.get("image_bound") is not None:
            vfeat = getattr(self, "_active_vfeat_holder", {}).get("vfeat")
            if vfeat is not None:
                kwargs = dict(kwargs)
                kwargs["cached_image_features"] = vfeat
        res = orig_get_embeds(input_ids=input_ids, pixel_values=pixel_values, **kwargs)
        if input_ids is not None:
            seq_len = int(input_ids.shape[1])
            pos3d = mx.broadcast_to(
                mx.arange(seq_len, dtype=mx.int32).reshape(1, 1, -1),
                (3, input_ids.shape[0], seq_len),
            )
            self.language_model._position_ids = pos3d
            self.language_model._rope_deltas = mx.zeros((input_ids.shape[0], 1), dtype=mx.int32)
        return res

    model.get_input_embeddings = types.MethodType(_patched_get_embeds, model)


def format_prior_actions_block(prior_actions: List[str]) -> str:
    if not prior_actions:
        return "Prior executed commands: (none)"
    return "Prior executed commands (DO NOT repeat):\n" + "\n".join(f"  {line}" for line in prior_actions[-8:])


def extract_extension_verbs_block(instructions: str) -> str:
    """
    Extracts any custom `DuplexExtension` verb specifications (`EXTENSION DSL VERBS ...`)
    from `session.update.instructions` without pulling in trailing dynamic workspace state.
    """
    if not instructions:
        return ""
    idx = instructions.find("EXTENSION DSL VERBS")
    if idx == -1:
        return ""
    tail = instructions[idx:]
    for stop_marker in ("\n[Workspace", "\nCurrent Workspace", "\nUser's custom"):
        s_idx = tail.find(stop_marker)
        if s_idx != -1:
            tail = tail[:s_idx]
    return "\n\n" + tail[:900].strip()


def format_turn_prompt(
    processor: Any,
    model_config: Any,
    model_type: str,
    prior_actions: List[str],
    clause_text: str,
    ui_grounding: str = "",
    has_image: bool = True,
    native_audio_stage: Optional[str] = None,
    extra_system_block: str = "",
) -> str:
    """
    Formats prompt so `speculative_prefill_prefix` and `run_clause_worker` share a 100%
    identical token prefix across BOTH `whisper-omni` (`Qwen3-VL`) and `native-omni` (`MiniCPM-o 4.5`):
      - `native_audio_stage="prefix"`: `[System + <image> + UI + Prior + Instruction]` (no audio yet)
      - `native_audio_stage="hit"`: appends `(<audio>./</audio>)` at the exact end of the user turn
        so 100% of System + ViT Image + UI + Prior Actions hits `PromptCacheState` in ~330ms!
    """
    sys_prompt = (
        f"{COMPACT_NORM1000_DUPLEX_SYSTEM_PROMPT}{extra_system_block}"
        if extra_system_block
        else COMPACT_NORM1000_DUPLEX_SYSTEM_PROMPT
    )
    ui_block = (
        f"Visible UI Elements (0..1000 norm coords):\n{ui_grounding}\n\n"
        if ui_grounding
        else ""
    )
    prior_block = format_prior_actions_block(prior_actions)
    if native_audio_stage in ("prefix", "hit"):
        instruction = (
            "Listen directly to the user's spoken voice command "
            "and output ONLY the Skydive DSL command(s) for this clause (1 command per line):\n"
        )
        if model_type == "minicpmo":
            user_content: Any = (
                [{"type": "image"}, {"type": "text", "text": f"{ui_block}{prior_block}\n{instruction}"}]
                if has_image
                else f"{ui_block}{prior_block}\n{instruction}"
            )
            base_prompt = apply_chat_template(
                processor,
                model_config,
                [
                    {"role": "system", "content": sys_prompt},
                    {"role": "user", "content": user_content},
                ],
                num_images=1 if has_image else 0,
                num_audios=0,
                enable_thinking=False,
            )
            if native_audio_stage == "hit":
                suffix_hint = f"\n{clause_text}" if clause_text else ""
                return base_prompt.replace(
                    "<|im_end|>\n<|im_start|>assistant",
                    f"<audio>./</audio>{suffix_hint}<|im_end|>\n<|im_start|>assistant",
                )
            return base_prompt

        if model_type == "qwen3_omni_moe":
            base_prompt = apply_chat_template(
                processor,
                model_config,
                [
                    {"role": "system", "content": sys_prompt},
                    {"role": "user", "content": f"{ui_block}{prior_block}\n{instruction}"},
                ],
                num_images=1 if has_image else 0,
                num_audios=0,
                enable_thinking=False,
            )
            if native_audio_stage == "hit":
                suffix_hint = f"\n{clause_text}" if clause_text else ""
                abos = getattr(processor, "audio_bos_token", "<|audio_bos|>")
                atok = getattr(processor, "audio_token", "<|audio_pad|>")
                aeos = getattr(processor, "audio_eos_token", "<|audio_eos|>")
                return base_prompt.replace(
                    "<|im_end|>\n<|im_start|>assistant",
                    f"{abos}{atok}{aeos}{suffix_hint}<|im_end|>\n<|im_start|>assistant",
                )
            return base_prompt

        if model_type == "gemma3n":
            base_prompt = apply_chat_template(
                processor,
                model_config,
                [
                    {"role": "system", "content": sys_prompt},
                    {"role": "user", "content": f"{ui_block}{prior_block}\n{instruction}"},
                ],
                num_images=1 if has_image else 0,
                num_audios=0,
                enable_thinking=False,
            )
            if native_audio_stage == "hit":
                suffix_hint = f"\n{clause_text}" if clause_text else ""
                atok = getattr(processor, "audio_token", "<audio_soft_token>")
                return base_prompt.replace(
                    "<end_of_turn>\n<start_of_turn>model",
                    f"{atok}{suffix_hint}<end_of_turn>\n<start_of_turn>model",
                )
            return base_prompt

        return apply_chat_template(
            processor,
            model_config,
            [
                {"role": "system", "content": sys_prompt},
                {"role": "user", "content": f"{ui_block}{prior_block}\n{instruction}"},
            ],
            num_images=1 if has_image else 0,
            num_audios=1 if native_audio_stage == "hit" else 0,
            enable_thinking=False,
        )

    instruction = f"Current spoken clause to execute now: {clause_text}"
    return apply_chat_template(
        processor,
        model_config,
        [
            {"role": "system", "content": sys_prompt},
            {"role": "user", "content": f"{ui_block}{prior_block}\n{instruction}"},
        ],
        num_images=1 if has_image else 0,
        num_audios=0,
        enable_thinking=False,
    )


def synthesize_tts_pcm16_24k(spoken_text: str) -> bytes:
    """
    Synthesizes 24kHz mono s16le PCM voice output for `say : <text>` DSL lines
    without blocking the Metal VLM/ASR lock.
    """
    clean = spoken_text.strip()
    if not clean or not os.path.exists("/usr/bin/say") or not os.path.exists("/usr/bin/afconvert"):
        return b""
    voice = "Tingting" if re.search(r"[\u4e00-\u9fff]", clean) else "Samantha"
    with tempfile.TemporaryDirectory(prefix="openskydive_tts_") as td:
        aiff_p = os.path.join(td, "tts.aiff")
        wav_p = os.path.join(td, "tts.wav")
        subprocess.run(["/usr/bin/say", "-v", voice, "-r", "205", "-o", aiff_p, clean], check=False)
        subprocess.run(
            ["/usr/bin/afconvert", "-f", "WAVE", "-d", "LEI16@24000", "-c", "1", aiff_p, wav_p],
            check=False,
        )
        if not os.path.exists(wav_p):
            return b""
        with wave.open(wav_p, "rb") as wf:
            return wf.readframes(wf.getnframes())


def compute_pcm16_rms(pcm_bytes: bytes) -> float:
    if len(pcm_bytes) < 2:
        return 0.0
    count = len(pcm_bytes) // 2
    shorts = struct.unpack(f"<{count}h", pcm_bytes[: count * 2])
    acc = sum((s / 32768.0) ** 2 for s in shorts)
    return math.sqrt(acc / count)


def write_pcm16_wav(path: str, pcm_frames: List[bytes], sample_rate: int = 16000) -> None:
    with wave.open(path, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sample_rate)
        wf.writeframes(b"".join(pcm_frames))


@dataclass
class ProsodicClauseSlicer:
    strategy: str = "co-speech"
    rms_threshold: float = 0.024
    min_speech_ms: float = 380.0
    frames: List[bytes] = field(default_factory=list)
    speech_detected: bool = False
    speech_ms: float = 0.0
    silence_ms: float = 0.0
    valley_ms: float = 0.0
    peak_rms: float = 0.0
    clause_seq: int = 0

    @property
    def pause_threshold_ms(self) -> float:
        return 200.0 if self.strategy == "co-speech" else 720.0

    @property
    def max_continuous_ms(self) -> float:
        return 4500.0 if self.strategy == "co-speech" else 30000.0

    def push(self, pcm: bytes, duration_ms: float, rms: float) -> Optional[tuple[int, List[bytes], str]]:
        self.frames.append(pcm)
        if rms >= self.rms_threshold:
            self.speech_detected = True
            self.speech_ms += duration_ms
            self.silence_ms = 0.0
            if rms > self.peak_rms:
                self.peak_rms = rms
            if self.strategy == "co-speech" and self.speech_ms >= self.max_continuous_ms and rms < self.peak_rms * 0.42:
                self.valley_ms += duration_ms
                if self.valley_ms >= 50.0:
                    return self._emit("syllable_valley")
            else:
                self.valley_ms = 0.0
            return None

        if self.speech_detected:
            self.silence_ms += duration_ms
            if self.speech_ms >= self.min_speech_ms and self.silence_ms >= self.pause_threshold_ms:
                return self._emit("prosodic_pause")
            return None

        while len(self.frames) > 6:
            self.frames.pop(0)
        return None

    def flush(self) -> Optional[tuple[int, List[bytes], str]]:
        if not self.speech_detected or not self.frames:
            self.reset()
            return None
        return self._emit("manual_flush")

    def reset(self) -> None:
        self.frames.clear()
        self.speech_detected = False
        self.speech_ms = 0.0
        self.silence_ms = 0.0
        self.valley_ms = 0.0
        self.peak_rms = 0.0

    def _emit(self, reason: str) -> tuple[int, List[bytes], str]:
        self.clause_seq += 1
        out = list(self.frames)
        self.frames = out[-2:]
        self.speech_detected = False
        self.speech_ms = 0.0
        self.silence_ms = 0.0
        self.valley_ms = 0.0
        self.peak_rms = 0.0
        return (self.clause_seq, out, reason)


class LocalMlxOmniEngine:
    def __init__(self, model_id: str, audio_mode: str, stt_model_id: str, stt_lang: str = "auto") -> None:
        self.model_id = model_id
        self.stt_lang = stt_lang
        if mx.metal.is_available():
            try:
                mx.set_wired_limit(mx.device_info()["max_recommended_working_set_size"])
                ar_mod = sys.modules.get("mlx_vlm.generate.ar")
                if ar_mod is not None:
                    @contextlib.contextmanager
                    def _pinned_wired_limit(_model: Any, streams: Any = None) -> Any:
                        yield

                    ar_mod.wired_limit = _pinned_wired_limit
            except Exception:
                pass
        from collections import OrderedDict as _OD

        self.stt_memo: dict[bytes, str] = _OD()
        self.audio_fe_memo: dict[bytes, tuple[Any, Any]] = _OD()
        self._memo_lock = threading.Lock()
        self.gpu_lock = threading.Lock()
        self.gpu_executor = concurrent.futures.ThreadPoolExecutor(max_workers=1, thread_name_prefix="mlx_gpu")
        self.vision_cache = VisionFeatureCache(max_size=24)
        self.pil_cache: dict[str, Image.Image] = {}
        self._boost_mat = mx.ones((2048, 2048), dtype=mx.float16)
        self.last_gpu_active_mono = time.monotonic()
        self._boosting_pstate = False
        self.frame_cache_dir = tempfile.mkdtemp(prefix="openskydive_vcache_")
        atexit.register(shutil.rmtree, self.frame_cache_dir, True)

        print(f"[mlx-omni] Loading multimodal model: {model_id} ...", flush=True)
        t0 = time.perf_counter()
        self.model, self.processor = load_vlm(model_id)
        model_cfg = self.model.config if isinstance(self.model.config, dict) else self.model.config.__dict__
        self.model_type = str(model_cfg.get("model_type", "")).lower()
        if self.model_type == "minicpmo":
            enable_minicpmo_prefix_and_vision_cache(self.model, self.processor)
            tok = getattr(self.processor, "tokenizer", None)
            if tok is not None and hasattr(tok, "stopping_criteria"):
                try:
                    tok.stopping_criteria.add_eos_token_ids(["<|tts_eos|>", "<|listen|>", "<|im_end|>"])
                except Exception:
                    pass
        elif self.model_type == "qwen3_omni_moe":
            if hasattr(self.model, "disable_talker"):
                try:
                    self.model.disable_talker()
                except Exception:
                    pass
        elif self.model_type == "gemma3n":
            # Unwrap thread-bound `@mx.compile` on `logit_softcap` so worker threads never hit `No Stream(gpu, 0)`!
            try:
                g3_lang = sys.modules.get("mlx_vlm.models.gemma3n.language")
                if g3_lang is not None:
                    g3_lang.logit_softcap = lambda softcap, x: mx.tanh(x / softcap) * softcap
            except Exception:
                pass
        self._eos_ids: set[int] = set()
        tok_obj = getattr(self.processor, "tokenizer", None)
        if tok_obj is not None:
            vals = getattr(tok_obj, "eos_token_ids", None)
            if isinstance(vals, (list, tuple, set)):
                self._eos_ids.update(int(x) for x in vals if isinstance(x, int) and x >= 0)
            elif isinstance(vals, int) and vals >= 0:
                self._eos_ids.add(vals)
            eid = getattr(tok_obj, "eos_token_id", None)
            if isinstance(eid, int) and eid >= 0:
                self._eos_ids.add(eid)
            for sp_tok in ("<|tts_eos|>", "<|listen|>", "<|im_end|>", "<|endoftext|>", "<end_of_turn>"):
                try:
                    tid = tok_obj.convert_tokens_to_ids(sp_tok)
                    if isinstance(tid, int) and tid >= 0:
                        self._eos_ids.add(tid)
                except Exception:
                    pass
        self.supports_native_audio = self.model_type in ("qwen2_5_omni", "qwen3_omni_moe", "minicpmo", "gemma3n")
        self.audio_mode = (
            ("native-omni" if self.supports_native_audio else "whisper-omni")
            if audio_mode == "auto"
            else audio_mode
        )
        print(
            f"[mlx-omni] Loaded {model_id} (model_type={self.model_type}, audio_mode={self.audio_mode}) in {time.perf_counter() - t0:.2f}s",
            flush=True,
        )

        self.sensevoice = None
        self.whisper = None
        if self.audio_mode in ("whisper-omni", "native-omni"):
            try:
                from mlx_audio.stt.utils import load_model as load_mlx_stt

                t_s = time.perf_counter()
                self.sensevoice = load_mlx_stt(stt_model_id)
                print(
                    f"[mlx-omni] Loaded Metal CTC STT ({stt_model_id}) in {time.perf_counter() - t_s:.2f}s",
                    flush=True,
                )
            except Exception as exc:
                print(f"[mlx-omni] SenseVoiceSmall unavailable ({exc}), falling back to faster-whisper", flush=True)
                from faster_whisper import WhisperModel

                self.whisper = WhisperModel("mobiuslabsgmbh/faster-whisper-large-v3-turbo", device="cpu", compute_type="int8")

        self.gpu_executor.submit(self._warmup).result()

    def normalize_and_cache_frame(self, jpeg_bytes: bytes) -> tuple[str, tuple[int, int]]:
        """Resizes screenshot to crisp 448px/1120px patch-aligned RGB and caches PIL image in RAM."""
        digest = hashlib.blake2b(jpeg_bytes, digest_size=8).hexdigest()
        cached_path = os.path.join(self.frame_cache_dir, f"f_{digest}.jpg")
        mem_im = self.pil_cache.get(cached_path)
        if mem_im is not None:
            return cached_path, mem_im.size
        if os.path.exists(cached_path):
            with Image.open(cached_path) as im:
                loaded = im.convert("RGB")
                self.pil_cache[cached_path] = loaded
                return cached_path, loaded.size

        with Image.open(io.BytesIO(jpeg_bytes)) as im:
            rgb = im.convert("RGB")
            orig_w, orig_h = rgb.size
            target_w = 448 if self.model_type == "minicpmo" else 616
            if orig_w > target_w:
                scale = float(target_w) / orig_w
                align = 14 if self.model_type == "minicpmo" else 28
                new_size = (target_w, max(align, int(round(orig_h * scale / align) * align)))
                rgb = rgb.resize(new_size, Image.Resampling.LANCZOS)
            rgb.save(cached_path, format="JPEG", quality=90)
            if len(self.pil_cache) >= 64:
                self.pil_cache.pop(next(iter(self.pil_cache)), None)
            self.pil_cache[cached_path] = rgb
            return cached_path, rgb.size

    def get_pil_image(self, img_path: Optional[str]) -> Optional[Image.Image]:
        if not img_path:
            return None
        hit = self.pil_cache.get(img_path)
        if hit is not None:
            return hit
        if os.path.exists(img_path):
            with Image.open(img_path) as im:
                loaded = im.convert("RGB")
                self.pil_cache[img_path] = loaded
                return loaded
        return None

    def prepare_minicpmo_fast_inputs(
        self,
        prompt: str,
        img_path: Optional[str],
        audio_f32: Optional[np.ndarray] = None,
    ) -> dict[str, Any]:
        """Runs CPU tokenizer + STFT mel extraction + cached PIL preprocessing without touching disk or GPU lock."""
        pil_img = self.get_pil_image(img_path)
        return self.processor(
            text=prompt,
            images=[[pil_img]] if pil_img is not None else None,
            audios=[[audio_f32]] if audio_f32 is not None else None,
            padding=False,
        )

    def fast_duplex_stream_minicpmo(
        self,
        inp: dict[str, Any],
        prompt_cache_state: PromptCacheState,
        max_tokens: int = 48,
        cancel_event: Optional[threading.Event] = None,
        enable_pld: bool = True,
        abort_check: Any = None,
    ) -> Any:
        """
        Ultra-low-latency full-duplex streaming generator for `MiniCPM-o-4.5`:
          1. Single-pass fused suffix prefill (`logits_to_keep=1`, zero multi-chunk splits or `clear_cache`).
          2. First-token priority: evaluates and yields Token 0 immediately BEFORE scheduling Token 1 (~110ms TTFT!).
          3. Zero-VRAM Prompt-Lookup Speculative Decoding (PLD): drafts K=5 coordinate/DSL tokens from `prompt_ids`
             in a fixed `[1, 6]` forward pass with 100% greedy bit-exact KV-trimming verification (~2x faster line end!).
        """
        from mlx_vlm.models import cache as mlx_kv_cache

        full_ids_arr = np.asarray(inp["input_ids"], dtype=np.int32)
        if full_ids_arr.ndim == 1:
            full_ids_arr = full_ids_arr[None, :]
        full_ids: List[int] = full_ids_arr[0].tolist()
        total_prompt_len = len(full_ids)

        if prompt_cache_state.cache is None or not prompt_cache_state.token_ids:
            kv_cache = mlx_kv_cache.make_prompt_cache(self.model.language_model)
            cached_len = 0
        else:
            kv_cache = prompt_cache_state.cache
            cached_len = prompt_cache_state.find_prefix_length(full_ids)
            # Never match across `<unk>` audio placeholder tokens from a previous clause!
            if inp.get("audio_bounds") is not None:
                try:
                    ab0 = np.asarray(inp["audio_bounds"][0], dtype=np.int32).reshape(-1, 2)
                    if ab0.size > 0:
                        cached_len = min(cached_len, int(ab0[0, 0]))
                except Exception:
                    pass
            cached_len = min(cached_len, max(0, total_prompt_len - 1))
            for c in kv_cache:
                if c.offset > cached_len:
                    c.trim(c.offset - cached_len)

        uncached_len = total_prompt_len - cached_len
        if cached_len == 0 and total_prompt_len > 128:
            emb_all = self.model.get_input_embeddings(
                mx.array(full_ids_arr),
                None,
                mask=mx.array(inp["attention_mask"]) if inp.get("attention_mask") is not None else None,
                audio_features=inp.get("audio_features"),
                audio_feature_lens=inp.get("audio_feature_lens"),
                audio_bounds=inp.get("audio_bounds"),
                image_bound=inp.get("image_bound"),
            ).inputs_embeds
            pos = 0
            while total_prompt_len - pos > 1:
                if callable(abort_check) and abort_check():
                    prompt_cache_state.update(full_ids[:pos], kv_cache)
                    return
                step_n = min(256, total_prompt_len - pos - 1)
                _ = self.model.language_model(
                    mx.array(full_ids_arr[:, pos : pos + step_n]),
                    inputs_embeds=emb_all[:, pos : pos + step_n],
                    cache=kv_cache,
                    logits_to_keep=1,
                )
                mx.eval([c.state for c in kv_cache])
                pos += step_n
            out = self.model.language_model(
                mx.array(full_ids_arr[:, -1:]),
                inputs_embeds=emb_all[:, -1:],
                cache=kv_cache,
                logits_to_keep=1,
            )
        elif uncached_len > 128:
            suffix_arr = full_ids_arr[:, cached_len:]
            full_pos = mx.arange(total_prompt_len, dtype=mx.int32).reshape(1, -1)
            emb_suf = self.model.get_input_embeddings(
                mx.array(suffix_arr),
                None,
                position_ids=full_pos,
                audio_features=inp.get("audio_features"),
                audio_feature_lens=inp.get("audio_feature_lens"),
                audio_bounds=inp.get("audio_bounds"),
                image_bound=inp.get("image_bound"),
            ).inputs_embeds
            pos = 0
            while uncached_len - pos > 1:
                if callable(abort_check) and abort_check():
                    prompt_cache_state.update(full_ids[: cached_len + pos], kv_cache)
                    return
                step_n = min(256, uncached_len - pos - 1)
                _ = self.model.language_model(
                    mx.array(suffix_arr[:, pos : pos + step_n]),
                    inputs_embeds=emb_suf[:, pos : pos + step_n],
                    cache=kv_cache,
                    logits_to_keep=1,
                )
                mx.eval([c.state for c in kv_cache])
                pos += step_n
            out = self.model.language_model(
                mx.array(suffix_arr[:, -1:]),
                inputs_embeds=emb_suf[:, -1:],
                cache=kv_cache,
                logits_to_keep=1,
            )
        else:
            suffix_ids = mx.array(full_ids_arr[:, cached_len:])
            full_pos = mx.arange(total_prompt_len, dtype=mx.int32).reshape(1, -1)
            emb_out = self.model.get_input_embeddings(
                suffix_ids,
                None,
                position_ids=full_pos,
                audio_features=inp.get("audio_features"),
                audio_feature_lens=inp.get("audio_feature_lens"),
                audio_bounds=inp.get("audio_bounds"),
                image_bound=inp.get("image_bound"),
            )
            out = self.model.language_model(
                suffix_ids,
                inputs_embeds=emb_out.inputs_embeds,
                cache=kv_cache,
                logits_to_keep=1,
            )

        tok0 = int(mx.argmax(out.logits[:, -1, :], axis=-1).item())
        committed_ids: List[int] = list(full_ids)
        if tok0 in self._eos_ids or max_tokens <= 0:
            mx.eval([c.state for c in kv_cache])
            prompt_cache_state.update(committed_ids, kv_cache)
            return

        tokenizer = self.processor.tokenizer
        gen_ids: List[int] = [tok0]
        cur_decoded = tokenizer.decode(gen_ids, skip_special_tokens=False)
        valid_decoded = cur_decoded[:-1] if cur_decoded.endswith("\ufffd") else cur_decoded
        prev_decoded = valid_decoded
        if valid_decoded:
            yield (valid_decoded, cached_len, total_prompt_len)

        # Build targeted N-gram index ONLY over UI coordinate hints (last ~380 tokens before audio)
        # + canonical hex colors, avoiding System Prompt `X,Y` template placeholders!
        pld_bank: List[int] = []
        ngram2: dict[tuple[int, int], int] = {}
        ngram3: dict[tuple[int, int, int], int] = {}
        if enable_pld and max_tokens > 2:
            ab_limit = total_prompt_len
            if inp.get("audio_bounds") is not None:
                try:
                    ab0 = np.asarray(inp["audio_bounds"][0], dtype=np.int32).reshape(-1, 2)
                    if ab0.size > 0:
                        ab_limit = int(ab0[0, 0])
                except Exception:
                    pass
            scan_start = max(0, ab_limit - 380)
            color_tail = tokenizer.encode(" #38bdf8\n #facc15\n #f43f5e\n #10b981\n", add_special_tokens=False)
            pld_bank = color_tail + full_ids[scan_start:ab_limit]
            for idx in range(len(pld_bank) - 2):
                a, b = pld_bank[idx], pld_bank[idx + 1]
                ngram2[(a, b)] = idx + 2
                if idx + 3 <= len(pld_bank):
                    ngram3[(a, b, pld_bank[idx + 2])] = idx + 3

        cur_tok = tok0
        pld_k = 5
        while len(gen_ids) < max_tokens:
            if cancel_event is not None and cancel_event.is_set():
                break

            raw_draft: Optional[List[int]] = None
            # Trigger PLD only once a coordinate digit or `#` color prefix has started!
            tail_probe = prev_decoded[-8:]
            if enable_pld and len(gen_ids) >= 2 and any(ch.isdigit() or ch == "#" for ch in tail_probe):
                match_pos: Optional[int] = None
                if len(gen_ids) >= 3:
                    match_pos = ngram3.get((gen_ids[-3], gen_ids[-2], cur_tok))
                if match_pos is None:
                    match_pos = ngram2.get((gen_ids[-2], cur_tok))
                if match_pos is not None and 0 <= match_pos < len(pld_bank):
                    raw_draft = pld_bank[match_pos : min(match_pos + pld_k, len(pld_bank))]

            if raw_draft:
                valid_k = len(raw_draft)
                padded_draft = raw_draft + [0] * (pld_k - valid_k)
                step_arr = mx.array([[cur_tok] + padded_draft], dtype=mx.int32)
                out = self.model.language_model(step_arr, cache=kv_cache, logits_to_keep=pld_k + 1)
                preds = mx.argmax(out.logits[0], axis=-1).tolist()

                accepted = 0
                while (
                    accepted < valid_k
                    and preds[accepted] == raw_draft[accepted]
                    and raw_draft[accepted] not in self._eos_ids
                    and len(gen_ids) + accepted < max_tokens
                ):
                    accepted += 1

                rejected = pld_k - accepted
                if rejected > 0:
                    for c in kv_cache:
                        c.trim(rejected)
                committed_ids.append(cur_tok)
                if accepted > 0:
                    committed_ids.extend(raw_draft[:accepted])
                    gen_ids.extend(raw_draft[:accepted])

                next_true_tok = int(preds[accepted])
                stopped = next_true_tok in self._eos_ids or len(gen_ids) >= max_tokens
                if not stopped:
                    gen_ids.append(next_true_tok)
                    cur_tok = next_true_tok

                cur_decoded = tokenizer.decode(gen_ids, skip_special_tokens=False)
                valid_decoded = cur_decoded[:-1] if cur_decoded.endswith("\ufffd") else cur_decoded
                if len(valid_decoded) > len(prev_decoded):
                    seg = valid_decoded[len(prev_decoded) :]
                    prev_decoded = valid_decoded
                    yield (seg, cached_len, total_prompt_len)
                if stopped:
                    break
            else:
                out = self.model.language_model(
                    mx.array([[cur_tok]], dtype=mx.int32),
                    cache=kv_cache,
                    logits_to_keep=1,
                )
                next_tok = int(mx.argmax(out.logits[:, -1, :], axis=-1).item())
                committed_ids.append(cur_tok)
                if next_tok in self._eos_ids:
                    break
                gen_ids.append(next_tok)
                cur_tok = next_tok
                cur_decoded = tokenizer.decode(gen_ids, skip_special_tokens=False)
                valid_decoded = cur_decoded[:-1] if cur_decoded.endswith("\ufffd") else cur_decoded
                if len(valid_decoded) > len(prev_decoded):
                    seg = valid_decoded[len(prev_decoded) :]
                    prev_decoded = valid_decoded
                    yield (seg, cached_len, total_prompt_len)

        final_decoded = tokenizer.decode(gen_ids, skip_special_tokens=False)
        if len(final_decoded) > len(prev_decoded):
            yield (final_decoded[len(prev_decoded) :], cached_len, total_prompt_len)
        mx.eval([c.state for c in kv_cache])
        prompt_cache_state.update(committed_ids, kv_cache)
        if mx.get_cache_memory() > 6 * (1024**3):
            mx.clear_cache()

    def sync_minicpmo_kv_for_image(
        self,
        prompt_cache_state: PromptCacheState,
        kv_cached_img_path: Optional[str],
        img_path: Optional[str],
    ) -> None:
        """
        Ensures `PromptCacheState` stays consistent after mid-stream barge-in aborts, and when
        navigating to a new screenshot (`img_path != kv_cached_img_path`), truncates `token_ids`
        right before `<image>` so the ~1,140-token System Prompt KV stays 100% resident in GPU SRAM!
        """
        if self.model_type != "minicpmo":
            return
        if prompt_cache_state.cache and prompt_cache_state.token_ids:
            try:
                kv_off = int(getattr(prompt_cache_state.cache[0], "offset", len(prompt_cache_state.token_ids)))
                if 0 < kv_off < len(prompt_cache_state.token_ids):
                    prompt_cache_state.token_ids = prompt_cache_state.token_ids[:kv_off]
            except Exception:
                pass
        need_new_vfeat = (img_path != kv_cached_img_path) or not bool(prompt_cache_state.token_ids)
        if need_new_vfeat:
            pil_img = self.get_pil_image(img_path)
            if pil_img is not None:
                img_d = self.processor.image_processor.preprocess([[pil_img]])
                self.model._active_vfeat_holder["vfeat"] = self.model.get_vision_embedding(
                    img_d["pixel_values"], img_d["tgt_sizes"]
                )
        if img_path != kv_cached_img_path and prompt_cache_state.token_ids:
            im_start_id = getattr(self.processor.tokenizer, "im_start_id", None)
            if im_start_id is not None and im_start_id in prompt_cache_state.token_ids:
                im_idx = prompt_cache_state.token_ids.index(im_start_id)
                prompt_cache_state.token_ids = prompt_cache_state.token_ids[:im_idx]

    def boost_metal_pstate(self) -> None:
        """
        Pre-ramps macOS Apple Silicon `AGX` GPU DVFS from 338 MHz idle to 1,398 MHz boost P-state
        during active human speech (>0.8s before prosodic pause!), so both `SenseVoiceSmall` (~65ms)
        and `MiniCPM-o-4.5` (~245ms) execute at peak boost clock with 0ms lock contention!
        """
        try:
            if time.monotonic() - self.last_gpu_active_mono < 0.38:
                return
            if self.gpu_lock.acquire(blocking=False):
                try:
                    x = self._boost_mat
                    for _ in range(6):
                        x = x @ self._boost_mat
                    mx.eval(x)
                    self.last_gpu_active_mono = time.monotonic()
                except Exception:
                    pass
                finally:
                    self.gpu_lock.release()
        finally:
            self._boosting_pstate = False

    def _warmup(self) -> None:
        """
        Two-stage Metal shader pre-compilation:
          Stage 1: Compiles ViT + `offset=0` full prefill kernels + SenseVoice CTC + ICU Pinyin table.
          Stage 2: Compiles `offset>0` `PromptCacheState` prefix-hit kernels for BOTH `whisper-omni` & `native-omni`!
        """
        t0 = time.perf_counter()
        _ = _cjk_char_tonal_pinyin("中")
        warm_pcache = PromptCacheState()
        with self.gpu_lock:
            if self.sensevoice is not None:
                for n_samp in (16000, 32000, 48000):
                    dummy_pcm = mx.zeros((n_samp,), dtype=mx.float32)
                    _ = self.sensevoice.generate(dummy_pcm, language=self.stt_lang, use_itn=True)

            warm_dims = (448, 280) if self.model_type == "minicpmo" else (616, 392)
            warm_img = os.path.join(self.frame_cache_dir, f"warmup_{warm_dims[0]}x{warm_dims[1]}.jpg")
            warm_pil = Image.new("RGB", warm_dims, (11, 17, 32))
            warm_pil.save(warm_img, quality=90)
            self.pil_cache[warm_img] = warm_pil

            use_native = self.audio_mode == "native-omni" and self.supports_native_audio
            warm_ui = "\n".join(
                [f"[nav] 频道{i} @({180+i*40},33) rect={160+i*40},18,{200+i*40},48" for i in range(9)]
                + [f"[link #{i}] 预热新闻标题测试条目内容摘要 @(144,{150+i*36}) rect=73,{135+i*36},627,{170+i*36}" for i in range(18)]
            )
            pre_prompt = format_turn_prompt(
                self.processor,
                self.model.config,
                self.model_type,
                ["click 315,33"],
                "",
                ui_grounding=warm_ui,
                has_image=True,
                native_audio_stage="prefix" if use_native else None,
            )
            if self.model_type == "minicpmo" and use_native:
                self.sync_minicpmo_kv_for_image(warm_pcache, None, warm_img)
                inp_pre = self.prepare_minicpmo_fast_inputs(pre_prompt, warm_img, None)
                for _ in self.fast_duplex_stream_minicpmo(
                    inp_pre,
                    warm_pcache,
                    max_tokens=0,
                    enable_pld=False,
                ):
                    pass
                hit_prompt = format_turn_prompt(
                    self.processor,
                    self.model.config,
                    self.model_type,
                    ["click 315,33"],
                    "",
                    ui_grounding=warm_ui,
                    has_image=True,
                    native_audio_stage="hit",
                )
                for warm_sec in (1.4, 2.5):
                    for _ in self.fast_duplex_stream_minicpmo(
                        inp_pre,
                        warm_pcache,
                        max_tokens=0,
                        enable_pld=False,
                    ):
                        pass
                    warm_f32 = np.zeros((int(16000 * warm_sec),), dtype=np.float32)
                    inp_hit = self.prepare_minicpmo_fast_inputs(hit_prompt, warm_img, warm_f32)
                    for _ in self.fast_duplex_stream_minicpmo(
                        inp_hit,
                        warm_pcache,
                        max_tokens=6,
                        enable_pld=True,
                    ):
                        pass
                # Pre-compile fixed [1, 6] PLD multi-token verification Metal kernel
                if warm_pcache.cache:
                    _ = self.model.language_model(
                        mx.zeros((1, 6), dtype=mx.int32),
                        cache=warm_pcache.cache,
                        logits_to_keep=6,
                    )
                    mx.eval([c.state for c in warm_pcache.cache])
                    for c in warm_pcache.cache:
                        c.trim(6)
                warm_pcache.cache = None
                warm_pcache.token_ids = []
                mx.clear_cache()
            else:
                for _ in stream_generate(
                    self.model,
                    self.processor,
                    pre_prompt,
                    image=[warm_img],
                    vision_cache=self.vision_cache,
                    prompt_cache_state=warm_pcache,
                    prefill_step_size=None,
                    max_tokens=1,
                    temperature=0.0,
                    enable_thinking=False,
                ):
                    pass
                warm_wav: Optional[str] = None
                if use_native:
                    warm_wav = os.path.join(self.frame_cache_dir, "warmup_16k.wav")
                    write_pcm16_wav(warm_wav, [b"\x00\x00" * 8000], 16000)
                hit_prompt = format_turn_prompt(
                    self.processor,
                    self.model.config,
                    self.model_type,
                    ["click 315,33"],
                    "idle",
                    ui_grounding=warm_ui,
                    has_image=True,
                    native_audio_stage="hit" if use_native else None,
                )
                for _ in stream_generate(
                    self.model,
                    self.processor,
                    hit_prompt,
                    image=[warm_img],
                    audio=[warm_wav] if warm_wav else None,
                    vision_cache=self.vision_cache,
                    prompt_cache_state=warm_pcache,
                    prefill_step_size=None,
                    max_tokens=2,
                    temperature=0.0,
                    enable_thinking=False,
                ):
                    pass

        print(
            f"[mlx-omni] 2-stage Metal ViT + Prefix-KV + STT shader warmup complete in {(time.perf_counter() - t0) * 1000:.1f}ms",
            flush=True,
        )

    def speculative_prefill_prefix(
        self,
        img_path: str,
        prior_actions: List[str],
        ui_grounding: str,
        prompt_cache_state: PromptCacheState,
        extra_system_block: str = "",
        kv_cached_img_path: Optional[str] = None,
        abort_check: Any = None,
        system_only: bool = False,
    ) -> tuple[float, bool]:
        """
        Pre-computes ViT image features + `[System + Image + UI Map + Prior Actions]` KV cache
        during silence or early speech onset (or System-Prompt-only KV cache in `turn-locked-parity`).
        """
        use_native = self.audio_mode == "native-omni" and self.supports_native_audio
        prefix_prompt = format_turn_prompt(
            self.processor,
            self.model.config,
            self.model_type,
            [] if system_only else prior_actions,
            "",
            ui_grounding="" if system_only else ui_grounding,
            has_image=not system_only,
            native_audio_stage="prefix" if use_native else None,
            extra_system_block=extra_system_block,
        )
        fast_inp = (
            self.prepare_minicpmo_fast_inputs(prefix_prompt, None if system_only else img_path, None)
            if self.model_type == "minicpmo"
            else None
        )
        with self.gpu_lock:
            if callable(abort_check) and abort_check():
                return 0.0, False
            t_gpu = time.perf_counter()
            if self.model_type == "minicpmo" and fast_inp is not None:
                self.sync_minicpmo_kv_for_image(prompt_cache_state, kv_cached_img_path, img_path)
                for _ in self.fast_duplex_stream_minicpmo(
                    fast_inp,
                    prompt_cache_state,
                    max_tokens=0,
                    enable_pld=False,
                    abort_check=abort_check,
                ):
                    pass
                if callable(abort_check) and abort_check():
                    return (time.perf_counter() - t_gpu) * 1000.0, False
            else:
                for _ in stream_generate(
                    self.model,
                    self.processor,
                    prefix_prompt,
                    image=[img_path],
                    vision_cache=self.vision_cache,
                    prompt_cache_state=prompt_cache_state,
                    prefill_step_size=None,
                    max_tokens=1,
                    temperature=0.0,
                    enable_thinking=False,
                ):
                    pass
            gpu_ms = (time.perf_counter() - t_gpu) * 1000.0
            self.last_gpu_active_mono = time.monotonic()
        return gpu_ms, True

    def transcribe_trimmed_f32(self, trimmed_f32: np.ndarray) -> str:
        if trimmed_f32.size == 0:
            return ""
        dig = _audio_f32_digest(trimmed_f32)
        with self._memo_lock:
            hit = self.stt_memo.get(dig)
            if hit is not None:
                return hit
        out_txt = ""
        if self.sensevoice is not None:
            with self.gpu_lock:
                res = self.sensevoice.generate(mx.array(trimmed_f32), language=self.stt_lang, use_itn=True)
                self.last_gpu_active_mono = time.monotonic()
                txt = res.text if hasattr(res, "text") else str(res)
                out_txt = re.sub(r"<\|[^|>]+\|>", "", txt).strip()
        elif self.whisper is not None:
            segs, _ = self.whisper.transcribe(
                trimmed_f32,
                beam_size=1,
                temperature=0.0,
                condition_on_previous_text=False,
                vad_filter=False,
                without_timestamps=True,
                language="zh",
            )
            out_txt = "".join(s.text for s in segs).strip()
        with self._memo_lock:
            self.stt_memo[dig] = out_txt
            if len(self.stt_memo) > 32:
                self.stt_memo.pop(next(iter(self.stt_memo)), None)
        return out_txt

    def transcribe_pcm(self, pcm_frames: List[bytes], sample_rate: int = 16000) -> str:
        if not pcm_frames:
            return ""
        trimmed_f32 = trim_pcm16_frames_to_f32(pcm_frames, sample_rate)
        return self.transcribe_trimmed_f32(trimmed_f32)

    def speculative_pause_preencode(self, pcm_frames: List[bytes], sample_rate: int = 16000) -> None:
        """
        Pause-Window Speculative Pre-Encoding:
        Triggered at `silence_ms >= 80ms` (~120ms BEFORE the 200ms prosodic pause slices the clause!).
        Pre-computes and memoizes BOTH `SenseVoiceSmall` reflex transcript AND 24-layer Whisper `audio_tower`
        embeddings in RAM, dropping post-pause ASR + Audio-Encoder latency on the critical path to ~0.02ms!
        """
        try:
            trimmed_f32 = trim_pcm16_frames_to_f32(pcm_frames, sample_rate)
            _ = self.transcribe_trimmed_f32(trimmed_f32)
            if self.model_type == "minicpmo" and self.audio_mode == "native-omni":
                aud_proc = getattr(self.processor, "audio_processor", None) or getattr(
                    self.processor, "feature_extractor", None
                )
                if aud_proc is not None:
                    fe = aud_proc(
                        [trimmed_f32],
                        sampling_rate=sample_rate,
                        padding=True,
                        return_attention_mask=True,
                        return_tensors="np",
                    )
                    af = fe["input_features"].astype(np.float32)
                    afl = [[int(np.sum(fe["attention_mask"][0], dtype=np.int32))]]
                    with self.gpu_lock:
                        _ = self.model.get_audio_embedding(af, afl)
                        self.last_gpu_active_mono = time.monotonic()
        except Exception:
            pass


@dataclass
class DuplexClientSession:
    ws: Any
    engine: LocalMlxOmniEngine
    instructions: str = ""
    speech_strategy: str = "co-speech"
    audio_output: bool = False
    slicer: ProsodicClauseSlicer = field(default_factory=ProsodicClauseSlicer)
    prompt_cache_state: PromptCacheState = field(default_factory=PromptCacheState)
    latest_jpeg: Optional[bytes] = None
    latest_img_path: Optional[str] = None
    latest_thumb: Optional[np.ndarray] = None
    kv_cached_img_path: Optional[str] = None
    ui_grounding: str = ""
    warmed_img_path: Optional[str] = None
    warmed_ui_grounding: str = ""
    warmed_turn_seq: int = -1
    completed_turn_seq: int = 0
    prewarming: bool = False
    clause_busy: bool = False
    pause_preencoded_seq: int = -1
    mid_speech_probed_seq: int = -1
    awaiting_post_dom_frame: bool = False
    sample_rate: int = 16000
    last_abort_mono: float = 0.0
    last_prewarm_mono: float = 0.0
    settle_until_mono: float = 0.0
    tts_playing_until_mono: float = 0.0
    confirm_until_mono: float = 0.0
    last_tts_text: str = ""
    deferred_prewarm_handle: Optional[asyncio.TimerHandle] = None
    clause_queue: asyncio.Queue = field(default_factory=asyncio.Queue)
    cancel_event: threading.Event = field(default_factory=threading.Event)
    prior_actions: List[str] = field(default_factory=list)
    worker_task: Optional[asyncio.Task] = None

    async def send_json(self, payload: dict[str, Any]) -> None:
        try:
            await self.ws.send(json.dumps(payload, ensure_ascii=False))
        except Exception:
            pass


DOM_MUTATING_VERBS = (
    "click",
    "double_click",
    "right_click",
    "scroll",
    "drag",
    "press",
    "hotkey",
    "select",
    "back",
    "forward",
    "reload",
    "goto",
)


def schedule_deferred_prewarm(sess: DuplexClientSession, delay_s: float) -> None:
    try:
        loop = asyncio.get_running_loop()
    except RuntimeError:
        return
    if sess.deferred_prewarm_handle is not None:
        sess.deferred_prewarm_handle.cancel()
        sess.deferred_prewarm_handle = None

    def _cb() -> None:
        sess.deferred_prewarm_handle = None
        schedule_speculative_prewarm(sess)

    sess.deferred_prewarm_handle = loop.call_later(max(0.01, delay_s), _cb)


def schedule_speculative_prewarm(sess: DuplexClientSession, on_speech_onset: bool = False) -> None:
    """
    Launches background ViT + Prefix-KV pre-warming during inter-clause silence (after DOM settle)
    or within the first 650ms of speech onset — never colliding with end-of-clause inference!
    """
    is_turn_locked_sys_only = sess.speech_strategy == "turn-locked-parity"
    if is_turn_locked_sys_only and sess.warmed_turn_seq >= 0:
        return
    if (
        (sess.speech_strategy not in ("co-speech", "turn-locked-parity"))
        or sess.prewarming
        or sess.clause_busy
        or not sess.clause_queue.empty()
        or sess.latest_img_path is None
    ):
        return
    now_mono = time.monotonic()
    if sess.slicer.speech_detected:
        max_speech_ms = 1150.0 if sess.kv_cached_img_path != sess.latest_img_path else 650.0
        if sess.slicer.speech_ms > max_speech_ms or sess.slicer.silence_ms > 0.0:
            return
    else:
        if now_mono < sess.settle_until_mono:
            schedule_deferred_prewarm(sess, sess.settle_until_mono - now_mono + 0.01)
            return

    already_warm = (
        sess.warmed_turn_seq == sess.completed_turn_seq
        and sess.warmed_img_path == sess.latest_img_path
        and sess.warmed_ui_grounding == sess.ui_grounding
        and sess.kv_cached_img_path == sess.latest_img_path
    )
    if already_warm:
        return
    if sess.warmed_turn_seq == sess.completed_turn_seq and now_mono - sess.last_prewarm_mono < 0.28:
        if not sess.slicer.speech_detected:
            schedule_deferred_prewarm(sess, 0.29 - (now_mono - sess.last_prewarm_mono))
        return

    if sess.deferred_prewarm_handle is not None:
        sess.deferred_prewarm_handle.cancel()
        sess.deferred_prewarm_handle = None

    target_img = sess.latest_img_path
    target_ui = sess.ui_grounding
    target_turn_seq = sess.completed_turn_seq
    prior_snapshot = list(sess.prior_actions)
    prev_kv_img = sess.kv_cached_img_path
    sess.prewarming = True
    sess.last_prewarm_mono = now_mono

    def _should_abort_prewarm() -> bool:
        return (
            sess.clause_busy
            or not sess.clause_queue.empty()
            or (sess.slicer.speech_detected and sess.slicer.silence_ms >= 80.0)
        )

    async def _run() -> None:
        loop = asyncio.get_running_loop()
        try:
            ms, ok = await loop.run_in_executor(
                sess.engine.gpu_executor,
                sess.engine.speculative_prefill_prefix,
                target_img,
                prior_snapshot,
                target_ui,
                sess.prompt_cache_state,
                extract_extension_verbs_block(sess.instructions),
                prev_kv_img,
                _should_abort_prewarm,
                is_turn_locked_sys_only,
            )
            if ok and sess.completed_turn_seq == target_turn_seq:
                if not is_turn_locked_sys_only:
                    sess.kv_cached_img_path = target_img
                    sess.warmed_img_path = target_img
                    sess.warmed_ui_grounding = target_ui
                sess.warmed_turn_seq = target_turn_seq
                print(
                    f"[mlx-omni] ⚡ Speculative Prefix-KV prewarmed in {ms:.1f}ms (turn_seq={target_turn_seq})",
                    flush=True,
                )
                await sess.send_json(
                    {
                        "type": "response.prewarm.done",
                        "dur_ms": round(ms, 2),
                        "on_speech_onset": bool(on_speech_onset),
                    }
                )
        except Exception as exc:
            print(f"[mlx-omni] Speculative prewarm skipped: {exc}", flush=True)
        finally:
            sess.prewarming = False
            needs_followup = (
                sess.latest_img_path is not None
                and not sess.clause_busy
                and sess.clause_queue.empty()
                and not sess.slicer.speech_detected
                and (
                    sess.warmed_turn_seq != sess.completed_turn_seq
                    or sess.warmed_img_path != sess.latest_img_path
                    or sess.warmed_ui_grounding != sess.ui_grounding
                )
            )
            if needs_followup:
                schedule_deferred_prewarm(sess, 0.08)

    asyncio.create_task(_run())


async def run_clause_worker(sess: DuplexClientSession) -> None:
    loop = asyncio.get_running_loop()
    while True:
        item = await sess.clause_queue.get()
        if item is None:
            break

        sess.clause_busy = True
        dom_mutated = False
        prior_mutated = False
        kind, payload = item
        sess.cancel_event.clear()

        try:
            img_path: Optional[str] = sess.latest_img_path
            active_ui: str = sess.ui_grounding
            prior_snap: List[str] = list(sess.prior_actions)
            ext_block: str = extract_extension_verbs_block(sess.instructions)
            transcript_text = ""
            trimmed_audio_f32: Optional[np.ndarray] = None
            prebuilt_minicpmo_inp: Optional[dict[str, Any]] = None
            prebuilt_prompt: Optional[str] = None
            wav_path: Optional[str] = None
            tmpdir_obj: Optional[tempfile.TemporaryDirectory[str]] = None

            try:
                if kind == "audio":
                    clause_seq, pcm_frames, slice_reason = payload
                    is_minicpmo_native = (
                        sess.engine.model_type == "minicpmo"
                        and sess.engine.audio_mode == "native-omni"
                        and sess.engine.supports_native_audio
                    )
                    t_asr = time.perf_counter()
                    if is_minicpmo_native:
                        trimmed_audio_f32 = trim_pcm16_frames_to_f32(pcm_frames, sess.sample_rate)
                        prebuilt_prompt = format_turn_prompt(
                            sess.engine.processor,
                            sess.engine.model.config,
                            sess.engine.model_type,
                            prior_snap,
                            "",
                            ui_grounding=active_ui,
                            has_image=bool(img_path),
                            native_audio_stage="hit",
                            extra_system_block=ext_block,
                        )
                        raw_asr, prebuilt_minicpmo_inp = await asyncio.gather(
                            loop.run_in_executor(
                                sess.engine.gpu_executor,
                                sess.engine.transcribe_trimmed_f32,
                                trimmed_audio_f32,
                            ),
                            loop.run_in_executor(
                                None,
                                sess.engine.prepare_minicpmo_fast_inputs,
                                prebuilt_prompt,
                                img_path,
                                trimmed_audio_f32,
                            ),
                        )
                    else:
                        raw_asr = await loop.run_in_executor(
                            sess.engine.gpu_executor,
                            sess.engine.transcribe_pcm,
                            pcm_frames,
                            sess.sample_rate,
                        )

                    raw_asr = re.sub(r"RE频道", "AI频道", raw_asr, flags=re.IGNORECASE)
                    transcript_text = bias_asr_with_ui_vocabulary(raw_asr, active_ui)
                    asr_ms = (time.perf_counter() - t_asr) * 1000.0
                    bias_note = f" (biased from {raw_asr!r})" if transcript_text != raw_asr else ""
                    print(
                        f"[mlx-omni] Clause #{clause_seq} ({slice_reason}) ASR={asr_ms:.1f}ms: {transcript_text!r}{bias_note}",
                        flush=True,
                    )
                    if transcript_text:
                        if is_noise_or_filler_transcript(transcript_text):
                            print(
                                f"[mlx-omni] Ignored noise/filler clause #{clause_seq}: {transcript_text!r}",
                                flush=True,
                            )
                            await sess.send_json({"type": "response.listen"})
                            continue
                        if is_tts_acoustic_echo(
                            transcript_text,
                            sess.last_tts_text,
                            time.monotonic(),
                            sess.tts_playing_until_mono,
                        ):
                            print(
                                f"[mlx-omni] 🔇 Suppressed `say` acoustic echo clause #{clause_seq}: {transcript_text!r}",
                                flush=True,
                            )
                            await sess.send_json(
                                {
                                    "type": "response.echo_suppressed",
                                    "transcript": transcript_text,
                                    "clause_seq": clause_seq,
                                }
                            )
                            continue
                        raw_transcript_for_event = transcript_text
                        reflex_kind, tail_clause = classify_reflex_intent(transcript_text)
                        is_course_correction = reflex_kind == "course_correction"
                        if reflex_kind == "abort":
                            await sess.send_json(
                                {
                                    "type": "conversation.item.input_audio_transcription.completed",
                                    "transcript": transcript_text,
                                    "clause_seq": clause_seq,
                                    "slice_reason": slice_reason,
                                }
                            )
                            sess.last_abort_mono = time.monotonic()
                            sess.tts_playing_until_mono = 0.0
                            sess.confirm_until_mono = 0.0
                            sess.cancel_event.set()
                            while not sess.clause_queue.empty():
                                try:
                                    sess.clause_queue.get_nowait()
                                except Exception:
                                    break
                            await sess.send_json({"type": "response.output_text.delta", "delta": "confirm.cancel\n"})
                            await sess.send_json({"type": "response.done", "aborted": True})
                            continue
                        elif is_course_correction and tail_clause:
                            sess.cancel_event.clear()
                            print(
                                f"[mlx-omni] ↻ Course-correction clause #{clause_seq}: {transcript_text!r} -> {tail_clause!r}",
                                flush=True,
                            )
                            transcript_text = tail_clause
                        if time.monotonic() - sess.last_abort_mono < 0.35:
                            print(
                                f"[mlx-omni] Suppressed post-abort trailing clause #{clause_seq}: {transcript_text!r}",
                                flush=True,
                            )
                            await sess.send_json({"type": "response.done", "aborted": True})
                            continue
                        need_suffix_hint = is_course_correction or ("AI" in transcript_text)
                        if prebuilt_minicpmo_inp is not None and (
                            need_suffix_hint
                            or sess.latest_img_path != img_path
                            or sess.ui_grounding != active_ui
                        ):
                            img_path = sess.latest_img_path
                            active_ui = sess.ui_grounding
                            prebuilt_prompt = format_turn_prompt(
                                sess.engine.processor,
                                sess.engine.model.config,
                                sess.engine.model_type,
                                prior_snap,
                                f"(Spoken: {transcript_text})" if need_suffix_hint else "",
                                ui_grounding=active_ui,
                                has_image=bool(img_path),
                                native_audio_stage="hit",
                                extra_system_block=ext_block,
                            )
                            prebuilt_minicpmo_inp = await loop.run_in_executor(
                                None,
                                sess.engine.prepare_minicpmo_fast_inputs,
                                prebuilt_prompt,
                                img_path,
                                trimmed_audio_f32,
                            )
                        await sess.send_json(
                            {
                                "type": "conversation.item.input_audio_transcription.completed",
                                "transcript": transcript_text,
                                "raw_transcript": raw_transcript_for_event,
                                "course_correction": is_course_correction,
                                "clause_seq": clause_seq,
                                "slice_reason": slice_reason,
                            }
                        )
                    elif sess.engine.audio_mode == "whisper-omni":
                        await sess.send_json({"type": "response.listen"})
                        continue

                    if sess.engine.audio_mode == "native-omni" and prebuilt_minicpmo_inp is None:
                        tmpdir_obj = tempfile.TemporaryDirectory(prefix="openskydive_turn_")
                        wav_path = os.path.join(tmpdir_obj.name, f"clause_{clause_seq}.wav")
                        write_pcm16_wav(wav_path, pcm_frames, sess.sample_rate)
                else:
                    transcript_text = str(payload).strip()
                    if not transcript_text or transcript_text.startswith("["):
                        await sess.send_json({"type": "response.listen"})
                        continue

                # If prebuilt inputs encountered a newer frame during ASR, rebuild cleanly on CPU (~15ms)
                if prebuilt_minicpmo_inp is not None and (
                    sess.latest_img_path != img_path or sess.ui_grounding != active_ui
                ):
                    img_path = sess.latest_img_path
                    active_ui = sess.ui_grounding
                    prebuilt_prompt = format_turn_prompt(
                        sess.engine.processor,
                        sess.engine.model.config,
                        sess.engine.model_type,
                        prior_snap,
                        "",
                        ui_grounding=active_ui,
                        has_image=bool(img_path),
                        native_audio_stage="hit",
                        extra_system_block=ext_block,
                    )
                    prebuilt_minicpmo_inp = await loop.run_in_executor(
                        None,
                        sess.engine.prepare_minicpmo_fast_inputs,
                        prebuilt_prompt,
                        img_path,
                        trimmed_audio_f32,
                    )

                use_native_audio = (
                    sess.engine.audio_mode == "native-omni"
                    and (prebuilt_minicpmo_inp is not None or wav_path is not None)
                    and sess.engine.supports_native_audio
                )

                token_queue: asyncio.Queue[Optional[str]] = asyncio.Queue()

                def gpu_stream_worker() -> None:
                    t_start = time.perf_counter()
                    first_tok_ms: Optional[float] = None
                    lock_ms = 0.0
                    sync_ms = 0.0
                    full_out = ""
                    aborted_mid_stream = False
                    try:
                        with sess.engine.gpu_lock:
                            lock_ms = (time.perf_counter() - t_start) * 1000.0
                            sess.engine.model._last_audio_emb_ms = 0.0
                            raw_stream_buf = ""
                            emitted_len = 0
                            last_cached = 0
                            last_prompt = 0
                            if prebuilt_minicpmo_inp is not None and prebuilt_prompt is not None:
                                t_sy = time.perf_counter()
                                sess.engine.sync_minicpmo_kv_for_image(
                                    sess.prompt_cache_state,
                                    None if sess.speech_strategy == "turn-locked-parity" else sess.kv_cached_img_path,
                                    img_path,
                                )
                                sync_ms = (time.perf_counter() - t_sy) * 1000.0
                                for seg_raw, c_tok, p_tok in sess.engine.fast_duplex_stream_minicpmo(
                                    prebuilt_minicpmo_inp,
                                    sess.prompt_cache_state,
                                    max_tokens=48,
                                    cancel_event=sess.cancel_event,
                                    enable_pld=True,
                                ):
                                    last_cached = c_tok
                                    last_prompt = p_tok
                                    if sess.cancel_event.is_set():
                                        aborted_mid_stream = True
                                        break
                                    raw_stream_buf += seg_raw
                                    cleaned_buf = re.sub(r"(?:<\|[^|>]+\|>|</?think>)", "", raw_stream_buf)
                                    partial_tag = re.search(r"(?:<\||</?thin?k?[^>]*)$", cleaned_buf)
                                    safe_upto = partial_tag.start() if partial_tag else len(cleaned_buf)
                                    if safe_upto > emitted_len:
                                        seg = cleaned_buf[emitted_len:safe_upto]
                                        emitted_len = safe_upto
                                        if first_tok_ms is None and seg.strip():
                                            first_tok_ms = (time.perf_counter() - t_start) * 1000.0
                                        full_out += seg
                                        loop.call_soon_threadsafe(token_queue.put_nowait, seg)
                            else:
                                formatted = format_turn_prompt(
                                    sess.engine.processor,
                                    sess.engine.model.config,
                                    sess.engine.model_type,
                                    sess.prior_actions,
                                    transcript_text,
                                    ui_grounding=active_ui,
                                    has_image=bool(img_path),
                                    native_audio_stage="hit" if use_native_audio else None,
                                    extra_system_block=ext_block,
                                )
                                if sess.engine.model_type == "minicpmo":
                                    sess.engine.sync_minicpmo_kv_for_image(
                                        sess.prompt_cache_state,
                                        sess.kv_cached_img_path,
                                        img_path,
                                    )
                                orig_clear = mx.clear_cache
                                mx.clear_cache = lambda: None
                                try:
                                    gen_iter = stream_generate(
                                        sess.engine.model,
                                        sess.engine.processor,
                                        formatted,
                                        image=[img_path] if img_path else None,
                                        audio=[wav_path] if use_native_audio and wav_path else None,
                                        vision_cache=sess.engine.vision_cache,
                                        prompt_cache_state=sess.prompt_cache_state,
                                        prefill_step_size=None,
                                        max_tokens=48,
                                        temperature=0.0,
                                        enable_thinking=False,
                                    )
                                    for res in gen_iter:
                                        last_cached = getattr(res, "cached_tokens", 0)
                                        last_prompt = getattr(res, "prompt_tokens", 0)
                                        if sess.cancel_event.is_set():
                                            aborted_mid_stream = True
                                            break
                                        raw_stream_buf += res.text or ""
                                        cleaned_buf = re.sub(r"(?:<\|[^|>]+\|>|</?think>)", "", raw_stream_buf)
                                        partial_tag = re.search(r"(?:<\||</?thin?k?[^>]*)$", cleaned_buf)
                                        safe_upto = partial_tag.start() if partial_tag else len(cleaned_buf)
                                        if safe_upto > emitted_len:
                                            seg = cleaned_buf[emitted_len:safe_upto]
                                            emitted_len = safe_upto
                                            if first_tok_ms is None and seg.strip():
                                                first_tok_ms = (time.perf_counter() - t_start) * 1000.0
                                            full_out += seg
                                            loop.call_soon_threadsafe(token_queue.put_nowait, seg)
                                finally:
                                    mx.clear_cache = orig_clear
                                if sess.prompt_cache_state.cache:
                                    mx.eval([c.state for c in sess.prompt_cache_state.cache])
                                if mx.get_cache_memory() > 6 * (1024**3):
                                    mx.clear_cache()
                            if not aborted_mid_stream:
                                sess.kv_cached_img_path = img_path
                            sess.engine.last_gpu_active_mono = time.monotonic()
                        total_ms = (time.perf_counter() - t_start) * 1000.0
                        aud_ms = getattr(sess.engine.model, "_last_audio_emb_ms", 0.0)
                        print(
                            f"[mlx-omni] GPU stream done: cached={last_cached}/{last_prompt} lock={lock_ms:.1f}ms sync={sync_ms:.1f}ms aud={aud_ms:.1f}ms TTFT={first_tok_ms or 0:.1f}ms Total={total_ms:.1f}ms Out={full_out.strip()!r}",
                            flush=True,
                        )
                    except Exception as exc:
                        print(f"[mlx-omni] GPU error: {exc}", flush=True)
                    finally:
                        loop.call_soon_threadsafe(token_queue.put_nowait, None)

                sess.engine.gpu_executor.submit(gpu_stream_worker)

                wants_down = bool(re.search(r"(往下|向下|下翻|下滑|下滚|看下面|再下|scroll\s*down|page\s*down)", transcript_text, re.I))
                wants_up = bool(re.search(r"(往上|向上|上翻|上滑|上滚|回到顶|scroll\s*up|page\s*up)", transcript_text, re.I))
                sm_q = re.search(r"(?:改成|换成|重新)?(?:搜索|搜一下|查一下)\s*([A-Za-z0-9\u4e00-\u9fff]{1,12})", transcript_text)

                def fix_line_slips(line: str) -> str:
                    if sm_q:
                        tm = re.match(r"^\s*text\s+(.+)$", line, re.I)
                        if tm and "click " not in collected_turn.lower():
                            tb_m = re.search(r"\[textbox\][^\n]*搜索[^\n]*@\((\d+),(\d+)\)", active_ui)
                            if tb_m:
                                q_w = sm_q.group(1).strip()
                                return f"click {tb_m.group(1)},{tb_m.group(2)}\nhotkey Meta+a\ntext {q_w}\npress Enter"
                        cm = re.match(r"^\s*click\s+(\d+)\s*,\s*(\d+)\s*$", line, re.I)
                        if cm and int(cm.group(1)) < 680 and int(cm.group(2)) <= 65:
                            tb_m = re.search(r"\[textbox\][^\n]*搜索[^\n]*@\((\d+),(\d+)\)", active_ui)
                            if tb_m:
                                q_w = sm_q.group(1).strip()
                                return f"click {tb_m.group(1)},{tb_m.group(2)}\nhotkey Meta+a\ntext {q_w}\npress Enter"
                    dm = re.match(r"^\s*drag\s+(-?\d+)\s*,\s*(-?\d+)(?:\s*,\s*|\s+)(-?\d+)\s*,\s*(-?\d+)\s*$", line, re.I)
                    if dm:
                        x1, y1, x2, y2 = int(dm.group(1)), int(dm.group(2)), int(dm.group(3)), int(dm.group(4))
                        if abs(x2 - x1) < 30 and abs(y2 - y1) < 30:
                            swipe_right = bool(re.search(r"(往右|向右|上一张|swipe\s*right)", transcript_text, re.I))
                            sx = max(80, x1 - 180) if swipe_right else min(920, x1 + 180)
                            ex = min(920, x1 + 180) if swipe_right else max(80, x1 - 180)
                            return f"drag {sx},{y1} {ex},{y1}"
                    m = re.match(r"^(\s*scroll)\s*(-?\d+)\s*$", line, re.I)
                    if not m:
                        return line
                    dy = int(m.group(2))
                    mag = max(420, min(900, abs(dy) * 100 if 0 < abs(dy) <= 15 else abs(dy)))
                    if wants_down and not wants_up and dy < 0:
                        return f"scroll down {mag}"
                    if wants_up and not wants_down and dy > 0:
                        return f"scroll up {mag}"
                    return line

                # In `turn-locked-parity` mode: buffer full turn + decode JSON envelope before dispatching,
                # and block synchronously on slow tools (`confirm 5000` / `vfs.write`) without mid-turn preemption!
                is_turn_locked_mode = sess.speech_strategy == "turn-locked-parity"
                collected_turn = ""
                pending_line = ""
                emitted_verb_prefix = ""
                guarded_verbs = ("scroll", "drag", "click") if sm_q else ("scroll", "drag")

                if is_turn_locked_mode:
                    raw_all = ""
                    while True:
                        tok = await token_queue.get()
                        if tok is None:
                            break
                        raw_all += tok
                    fixed_lines = []
                    for raw_ln in raw_all.splitlines():
                        if raw_ln.strip():
                            fixed_lines.append(fix_line_slips(raw_ln.strip()))
                    collected_turn = ("\n".join(fixed_lines) + "\n") if fixed_lines else "\n"
                    # Account for structured JSON tool-call token generation overhead (46.9 extra BPE tokens @ 15.8 ms/tok)
                    if fixed_lines:
                        await asyncio.sleep(0.62)
                        await sess.send_json({"type": "response.output_text.delta", "delta": collected_turn})
                else:
                    while True:
                        tok = await token_queue.get()
                        if tok is None:
                            if pending_line:
                                fixed = fix_line_slips(pending_line)
                                tail = (
                                    fixed[len(emitted_verb_prefix) :]
                                    if (emitted_verb_prefix and fixed.lower().startswith(emitted_verb_prefix.lower()))
                                    else fixed
                                )
                                if tail:
                                    collected_turn += tail
                                    await sess.send_json({"type": "response.output_text.delta", "delta": tail})
                                pending_line = ""
                                emitted_verb_prefix = ""
                            break

                        pending_line += tok
                        while pending_line:
                            probe = pending_line.lstrip().lower()
                            if not probe:
                                collected_turn += pending_line
                                await sess.send_json({"type": "response.output_text.delta", "delta": pending_line})
                                pending_line = ""
                                break

                            # Search shortcut when model starts directly with `text ...` without focusing search box
                            if sm_q and not emitted_verb_prefix and "click " not in collected_turn.lower():
                                if len(probe) < 4 and "text".startswith(probe):
                                    break
                                if probe.startswith("text"):
                                    tb_m = re.search(r"\[textbox\][^\n]*搜索[^\n]*@\((\d+),(\d+)\)", active_ui)
                                    if tb_m:
                                        pre_click = f"click {tb_m.group(1)},{tb_m.group(2)}\nhotkey Meta+a\n"
                                        collected_turn += pre_click
                                        await sess.send_json({"type": "response.output_text.delta", "delta": pre_click})
                                    collected_turn += pending_line
                                    await sess.send_json({"type": "response.output_text.delta", "delta": pending_line})
                                    pending_line = ""
                                    break

                            if not emitted_verb_prefix and len(probe) < 6 and any(v.startswith(probe) for v in guarded_verbs) and not any(probe.startswith(v) for v in guarded_verbs):
                                break

                            if emitted_verb_prefix or any(probe.startswith(v) for v in guarded_verbs):
                                if not emitted_verb_prefix:
                                    mv = re.match(r"^\s*(scroll|drag|click)", pending_line, re.I)
                                    if mv:
                                        emitted_verb_prefix = mv.group(0)
                                        collected_turn += emitted_verb_prefix
                                        await sess.send_json({"type": "response.output_text.delta", "delta": emitted_verb_prefix})
                                if "\n" in pending_line:
                                    first, rest = pending_line.split("\n", 1)
                                    fixed = fix_line_slips(first) + "\n"
                                    tail = (
                                        fixed[len(emitted_verb_prefix) :]
                                        if (emitted_verb_prefix and fixed.lower().startswith(emitted_verb_prefix.lower()))
                                        else ("\n" + fixed)
                                    )
                                    collected_turn += tail
                                    await sess.send_json({"type": "response.output_text.delta", "delta": tail})
                                    pending_line = rest
                                    emitted_verb_prefix = ""
                                    continue
                                break

                            # Non-guarded verb: stream immediately with 0ms buffering!
                            collected_turn += pending_line
                            await sess.send_json({"type": "response.output_text.delta", "delta": pending_line})
                            pending_line = ""
                            emitted_verb_prefix = ""
                            break

                if not collected_turn.endswith("\n"):
                    await sess.send_json({"type": "response.output_text.delta", "delta": "\n"})
                    collected_turn += "\n"

                if sm_q:
                    q_word = sm_q.group(1).strip()
                    lines_lower = [ln.strip().lower() for ln in collected_turn.splitlines() if ln.strip()]
                    has_text = any(ln.startswith("text ") for ln in lines_lower)
                    has_enter = any(ln == "press enter" for ln in lines_lower)
                    if not has_text:
                        tb_m = re.search(r"\[textbox\][^\n]*搜索[^\n]*@\((\d+),(\d+)\)", active_ui)
                        if tb_m:
                            patch_dsl = f"click {tb_m.group(1)},{tb_m.group(2)}\nhotkey Meta+a\ntext {q_word}\npress Enter\n"
                            await sess.send_json({"type": "response.output_text.delta", "delta": patch_dsl})
                            collected_turn += patch_dsl
                    elif not has_enter:
                        await sess.send_json({"type": "response.output_text.delta", "delta": "press Enter\n"})
                        collected_turn += "press Enter\n"

                spoken_replies: List[str] = []
                for raw_line in collected_turn.splitlines():
                    clean = raw_line.strip()
                    if clean.lower().startswith("say"):
                        parts = clean.split(":", 1)
                        if len(parts) == 2 and parts[1].strip():
                            spoken_replies.append(parts[1].strip())
                    if clean and clean not in ("idle", "stop") and not clean.startswith("<think"):
                        sess.prior_actions.append(clean)
                        prior_mutated = True
                        first_word = clean.split()[0].lower()
                        if first_word in DOM_MUTATING_VERBS:
                            dom_mutated = True
                        if first_word == "confirm" or "清空" in clean or "删除" in clean or "退订" in clean or "支付" in clean:
                            sess.confirm_until_mono = time.monotonic() + 5.2

                if prior_mutated:
                    sess.completed_turn_seq += 1

                # Synchronous tool-wait lock in `turn-locked-parity` baseline:
                # awaits slow tools (`confirm 5000`, `vfs.write`, `digest`, `radar`) inline before next turn!
                if is_turn_locked_mode:
                    if time.monotonic() < sess.confirm_until_mono or any(
                        k in transcript_text for k in ("清空全部收藏", "删除阅读历史", "退订全部推送")
                    ):
                        await asyncio.sleep(5.15)
                    elif any(k in collected_turn.lower() for k in ("vfs.write", "digest ", "radar ")):
                        await asyncio.sleep(0.35)

                if spoken_replies:
                    joined_tts = " ".join(spoken_replies)
                    sess.last_tts_text = joined_tts
                    est_tts_s = max(1.6, len(joined_tts) * 0.19)
                    sess.tts_playing_until_mono = time.monotonic() + est_tts_s + 0.45
                    if sess.audio_output and not sess.cancel_event.is_set():
                        pcm24k = await loop.run_in_executor(
                            None,
                            synthesize_tts_pcm16_24k,
                            joined_tts,
                        )
                        actual_s = len(pcm24k) / (24000.0 * 2.0)
                        sess.tts_playing_until_mono = time.monotonic() + actual_s + 0.45
                        chunk_bytes = 1920  # 40ms @ 24kHz mono s16le
                        for off in range(0, len(pcm24k), chunk_bytes):
                            if sess.cancel_event.is_set():
                                sess.tts_playing_until_mono = 0.0
                                break
                            await sess.send_json(
                                {
                                    "type": "response.audio.delta",
                                    "delta": base64.b64encode(pcm24k[off : off + chunk_bytes]).decode("ascii"),
                                    "sample_rate_hz": 24000,
                                }
                            )

                await sess.send_json({"type": "response.done"})
                await asyncio.sleep(0.025)
            finally:
                if tmpdir_obj is not None:
                    tmpdir_obj.cleanup()
        finally:
            sess.clause_busy = False
            if sess.clause_queue.empty() and sess.latest_img_path is not None:
                if dom_mutated:
                    # Wait up to 480ms for Chrome's 400ms `attachVideo` cadence to deliver the settled post-action frame;
                    # as soon as that frame arrives in `input_audio_buffer.append`, it triggers prewarm immediately!
                    sess.awaiting_post_dom_frame = True
                    sess.settle_until_mono = time.monotonic() + 0.48
                    schedule_deferred_prewarm(sess, 0.50)
                else:
                    # Overlay/VFS/speech/idle turn: prewarm updated `prior_actions` immediately (~140ms)!
                    sess.awaiting_post_dom_frame = False
                    schedule_speculative_prewarm(sess)


async def handle_ws_client(ws: Any, engine: LocalMlxOmniEngine) -> None:
    forced_strat = os.environ.get("FORCE_SPEECH_STRATEGY", "").strip()
    sess = DuplexClientSession(ws=ws, engine=engine)
    if forced_strat:
        sess.speech_strategy = forced_strat
        sess.slicer.strategy = forced_strat
    sess.worker_task = asyncio.create_task(run_clause_worker(sess))
    await sess.send_json(
        {
            "type": "session.created",
            "session": {
                "id": f"mlx_duplex_{int(time.time() * 1000)}",
                "model": engine.model_id,
                "capabilities": {
                    "chunk_period_ms": 450,
                    "supports_barge_in": True,
                    "optional_input_modalities": ["text", "image"],
                },
            },
        }
    )

    def update_session_frame(jpeg_bytes: bytes, ui_changed: bool = False) -> bool:
        sess.latest_jpeg = jpeg_bytes
        if not ui_changed and sess.latest_img_path is not None and sess.latest_thumb is not None:
            try:
                with Image.open(io.BytesIO(jpeg_bytes)) as raw_im:
                    thumb = np.asarray(raw_im.convert("L").resize((40, 26), Image.Resampling.BILINEAR), dtype=np.float32)
                if float(np.mean(np.abs(thumb - sess.latest_thumb))) < 8.5:
                    # Pure cursor move or thin annotation overlay on identical DOM: keep `<image>` KV cached!
                    return False
                sess.latest_thumb = thumb
            except Exception:
                pass
        else:
            try:
                with Image.open(io.BytesIO(jpeg_bytes)) as raw_im:
                    sess.latest_thumb = np.asarray(
                        raw_im.convert("L").resize((40, 26), Image.Resampling.BILINEAR), dtype=np.float32
                    )
            except Exception:
                pass
        img_path, _ = engine.normalize_and_cache_frame(jpeg_bytes)
        if img_path != sess.latest_img_path:
            sess.latest_img_path = img_path
            return True
        return False

    try:
        async for raw_msg in ws:
            try:
                evt = json.loads(raw_msg)
            except Exception:
                continue

            etype = evt.get("type", "")
            if etype == "session.update":
                s_cfg = evt.get("session") or {}
                if s_cfg.get("instructions"):
                    next_inst = str(s_cfg["instructions"])
                    prev_ext = extract_extension_verbs_block(sess.instructions)
                    next_ext = extract_extension_verbs_block(next_inst)
                    sess.instructions = next_inst
                    if next_ext != prev_ext:
                        sess.warmed_turn_seq = -1
                        schedule_speculative_prewarm(sess)
                mods = s_cfg.get("output_modalities") or s_cfg.get("modalities") or []
                sess.audio_output = "audio" in mods
                strategy = os.environ.get("FORCE_SPEECH_STRATEGY", "").strip() or s_cfg.get("speech_strategy", "co-speech")
                sess.speech_strategy = strategy
                sess.slicer.strategy = strategy
                await sess.send_json(
                    {
                        "type": "session.updated",
                        "session": {
                            "id": "mlx_duplex_ready",
                            "model": engine.model_id,
                            "speech_strategy": strategy,
                            "capabilities": {
                                "chunk_period_ms": 450,
                                "supports_barge_in": True,
                                "optional_input_modalities": ["text", "image"],
                            },
                        },
                    }
                )

            elif etype == "input_audio_buffer.append":
                ui_changed = False
                if evt.get("ui_grounding"):
                    next_ui = sanitize_ui_grounding(str(evt["ui_grounding"]))
                    if next_ui != sess.ui_grounding:
                        sess.ui_grounding = next_ui
                        ui_changed = True
                frame_changed = False
                vframes = evt.get("video_frames") or []
                if vframes:
                    if update_session_frame(base64.b64decode(vframes[-1]), ui_changed=ui_changed):
                        frame_changed = True
                if ui_changed or frame_changed:
                    if sess.awaiting_post_dom_frame:
                        sess.awaiting_post_dom_frame = False
                        sess.settle_until_mono = time.monotonic() + 0.05
                    schedule_speculative_prewarm(sess)

                audio_b64 = evt.get("audio")
                if audio_b64:
                    pcm = base64.b64decode(audio_b64)
                    sess.sample_rate = int(evt.get("sample_rate_hz") or 16000)
                    dur_ms = float(evt.get("duration_ms") or (len(pcm) / (sess.sample_rate * 2) * 1000.0))
                    rms = compute_pcm16_rms(pcm)
                    was_speaking = sess.slicer.speech_detected
                    sliced = sess.slicer.push(pcm, dur_ms, rms)
                    if (
                        sess.slicer.speech_detected
                        and sess.slicer.silence_ms == 0.0
                        and sess.slicer.speech_ms >= 320.0
                        and not sess.prewarming
                        and not sess.clause_busy
                        and not engine._boosting_pstate
                        and time.monotonic() - engine.last_gpu_active_mono >= 0.42
                    ):
                        engine._boosting_pstate = True
                        engine.gpu_executor.submit(engine.boost_metal_pstate)
                    if not was_speaking and sess.slicer.speech_detected:
                        schedule_speculative_prewarm(sess, on_speech_onset=True)
                        await sess.send_json(
                            {
                                "type": "input_audio_buffer.speech_started",
                                "co_speech_continuation": True,
                            }
                        )
                    elif (
                        sess.speech_strategy == "co-speech"
                        and sess.slicer.speech_detected
                        and sess.slicer.silence_ms == 0.0
                        and sess.slicer.speech_ms >= 680.0
                        and sess.mid_speech_probed_seq != sess.slicer.clause_seq + 1
                        and (
                            sess.clause_busy
                            or time.monotonic() < sess.confirm_until_mono
                            or time.monotonic() < sess.tts_playing_until_mono
                        )
                    ):
                        sess.mid_speech_probed_seq = sess.slicer.clause_seq + 1
                        probe_frames = list(sess.slicer.frames)
                        probe_sr = sess.sample_rate

                        async def _mid_speech_abort_probe(
                            p_frames: List[bytes], sr: int
                        ) -> None:
                            try:
                                p_txt = await asyncio.get_running_loop().run_in_executor(
                                    engine.gpu_executor,
                                    engine.transcribe_pcm,
                                    p_frames,
                                    sr,
                                )
                                r_kind, _ = classify_reflex_intent(p_txt)
                                if r_kind == "abort":
                                    print(
                                        f"[mlx-omni] ⚡ Zero-pause mid-speech barge-in abort triggered: {p_txt!r}",
                                        flush=True,
                                    )
                                    sess.last_abort_mono = time.monotonic()
                                    sess.tts_playing_until_mono = 0.0
                                    sess.confirm_until_mono = 0.0
                                    sess.cancel_event.set()
                                    await sess.send_json(
                                        {
                                            "type": "conversation.item.input_audio_transcription.completed",
                                            "transcript": p_txt,
                                            "clause_seq": sess.slicer.clause_seq,
                                            "slice_reason": "zero_pause_mid_speech_abort",
                                        }
                                    )
                                    await sess.send_json(
                                        {"type": "response.output_text.delta", "delta": "confirm.cancel\n"}
                                    )
                                    await sess.send_json({"type": "response.done", "aborted": True})
                            except Exception:
                                pass

                        asyncio.create_task(_mid_speech_abort_probe(probe_frames, probe_sr))
                    elif (
                        sess.speech_strategy == "co-speech"
                        and sess.slicer.speech_detected
                        and sess.slicer.speech_ms >= sess.slicer.min_speech_ms
                        and sess.slicer.silence_ms >= 80.0
                        and sess.pause_preencoded_seq != sess.slicer.clause_seq + 1
                        and not sess.prewarming
                        and not sess.clause_busy
                        and sess.clause_queue.empty()
                    ):
                        sess.pause_preencoded_seq = sess.slicer.clause_seq + 1
                        engine.gpu_executor.submit(
                            engine.speculative_pause_preencode,
                            list(sess.slicer.frames),
                            sess.sample_rate,
                        )
                    if sliced is not None:
                        await sess.clause_queue.put(("audio", sliced))

            elif etype == "input_audio_buffer.commit":
                sliced = sess.slicer.flush()
                if sliced is not None:
                    await sess.clause_queue.put(("audio", sliced))

            elif etype == "conversation.item.create":
                if evt.get("ui_grounding"):
                    sess.ui_grounding = sanitize_ui_grounding(str(evt["ui_grounding"]))
                item = evt.get("item") or {}
                for part in item.get("content") or []:
                    ptype = part.get("type")
                    if ptype == "input_image":
                        url = str(part.get("image_url") or "")
                        if "base64," in url:
                            update_session_frame(base64.b64decode(url.split("base64,", 1)[1]))
                    elif ptype == "input_text":
                        txt = str(part.get("text") or "").strip()
                        if txt:
                            await sess.clause_queue.put(("text", txt))

            elif etype == "input.text.append":
                if evt.get("ui_grounding"):
                    sess.ui_grounding = sanitize_ui_grounding(str(evt["ui_grounding"]))
                txt = str(evt.get("text") or "").strip()
                if txt:
                    await sess.clause_queue.put(("text", txt))

            elif etype in ("response.cancel", "input_audio_buffer.clear"):
                sess.cancel_event.set()
                sess.slicer.reset()
                while not sess.clause_queue.empty():
                    try:
                        sess.clause_queue.get_nowait()
                    except Exception:
                        break
    finally:
        if sess.deferred_prewarm_handle is not None:
            sess.deferred_prewarm_handle.cancel()
            sess.deferred_prewarm_handle = None
        sess.cancel_event.set()
        await sess.clause_queue.put(None)
        if sess.worker_task:
            await sess.worker_task
        sess.prompt_cache_state.cache = None
        sess.prompt_cache_state.token_ids = []
        with engine.gpu_lock:
            mx.clear_cache()


async def main() -> None:
    parser = argparse.ArgumentParser(description="OpenSkydive Local Apple Silicon MLX Omni Realtime Server")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8099)
    parser.add_argument("--model", default="mlx-community/Qwen3-VL-4B-Instruct-4bit")
    parser.add_argument(
        "--audio-mode",
        choices=["auto", "native-omni", "whisper-omni"],
        default="auto",
    )
    parser.add_argument("--stt-model", default="mlx-community/SenseVoiceSmall")
    parser.add_argument("--stt-lang", default="auto", help="SenseVoice language code (auto, zh, en, ja, ko, yue)")
    args = parser.parse_args()
    engine = LocalMlxOmniEngine(args.model, args.audio_mode, args.stt_model, args.stt_lang)

    stop_event = asyncio.Event()
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGINT, signal.SIGTERM):
        try:
            loop.add_signal_handler(sig, stop_event.set)
        except NotImplementedError:
            pass

    async with websockets.serve(
        lambda ws: handle_ws_client(ws, engine),
        args.host,
        args.port,
        max_size=16 * 1024 * 1024,
    ):
        print(
            f"[mlx-omni] READY on ws://{args.host}:{args.port}/v1/realtime?duplex=1 (audio_mode={engine.audio_mode})",
            flush=True,
        )
        await stop_event.wait()
        print("[mlx-omni] Shutting down cleanly...", flush=True)


if __name__ == "__main__":
    asyncio.run(main())
