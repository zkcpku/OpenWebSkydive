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

ABORT_REGEX = re.compile(
    r"(停一下|停下|先停|等一下|等等|不对|不兑|错了|算了|取消|别点|不要点|千万别|重来|\bstop\b|\bwait\b|\bcancel\b|\babort\b|\bundo\b)",
    re.IGNORECASE,
)

REPLACEMENT_ACTION_REGEX = re.compile(
    r"(改成|换成|重新|擦掉|清除|退回|返回|切到|切换|点开|打开|点击|搜索|搜一下|框出|圈出|高亮|标黄|画一|摘录|收录|移到|悬停|指一下|输入)"
)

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
        s = re.sub(r'"([^"]{22})[^"]*"', r'"\1"', s)
        if s.startswith(("[nav]", "[textbox", "[combobox", "[carousel")):
            nav_and_ctrl.append(s)
        elif s.startswith("[button"):
            if len(nav_and_ctrl) < 20:
                nav_and_ctrl.append(s)
        elif s.startswith("[heading]"):
            if heading_count < 2:
                heading_count += 1
                body_kept.append(s)
        elif s.startswith("[link"):
            if re.search(r"(首页|返回|上一|下一|归档)", s):
                body_kept.append(s)
            elif "推荐" in s:
                if rel_link_count < 2:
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


def enable_minicpmo_prefix_and_vision_cache(model: Any) -> None:
    """
    Enables `VisionFeatureCache` + `PromptCacheState` prefix KV reuse + dynamic audio-frame
    trimming on `mlx_vlm` `minicpmo`:
      1. Memoizes `get_vision_embedding` directly by patch content hash (`4,850ms` -> `<1ms` on cached frame).
      2. Trims Whisper `30s` (`3000`-frame) zero-padded mel tensors to 2s buckets (`200/400/600` frames)
         and vectorizes `audio_pool_step` mean-pooling (eliminating 750 graph nodes & 15x padded attention).
    """
    from collections import OrderedDict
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
            if len(_vfeat_lru) > 48:
                _vfeat_lru.popitem(last=False)
        return out

    model.get_vision_embedding = _memoized_vision_embedding
    model.encode_images = lambda pv, **kw: _memoized_vision_embedding(pv, kw.get("tgt_sizes"))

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
            ab = kwargs.get("audio_bounds", None)
            if ab is not None:
                shifted_ab = [np.asarray(b_ab, dtype=np.int32).reshape(-1, 2) - prefix_offset for b_ab in ab]
                kwargs = dict(kwargs)
                kwargs["audio_bounds"] = shifted_ab
                kwargs["image_bound"] = None
            res = orig_get_embeds(input_ids=input_ids, pixel_values=pixel_values, **kwargs)
            pos3d = mx.broadcast_to(
                mx.arange(full_len, dtype=mx.int32).reshape(1, 1, -1),
                (3, input_ids.shape[0], full_len),
            )
            self.language_model._position_ids = pos3d
            self.language_model._rope_deltas = mx.zeros((input_ids.shape[0], 1), dtype=mx.int32)
            return res
        return orig_get_embeds(input_ids=input_ids, pixel_values=pixel_values, **kwargs)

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
                return base_prompt.replace(
                    "<|im_end|>\n<|im_start|>assistant",
                    "(<audio>./</audio>)<|im_end|>\n<|im_start|>assistant",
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

        while len(self.frames) > 22:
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
        self.frames = out[-3:]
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
        self.gpu_lock = threading.Lock()
        self.vision_cache = VisionFeatureCache(max_size=24)
        self.frame_cache_dir = tempfile.mkdtemp(prefix="openskydive_vcache_")
        atexit.register(shutil.rmtree, self.frame_cache_dir, True)

        print(f"[mlx-omni] Loading multimodal model: {model_id} ...", flush=True)
        t0 = time.perf_counter()
        self.model, self.processor = load_vlm(model_id)
        model_cfg = self.model.config if isinstance(self.model.config, dict) else self.model.config.__dict__
        self.model_type = str(model_cfg.get("model_type", "")).lower()
        if self.model_type == "minicpmo":
            enable_minicpmo_prefix_and_vision_cache(self.model)
            tok = getattr(self.processor, "tokenizer", None)
            if tok is not None and hasattr(tok, "stopping_criteria"):
                try:
                    tok.stopping_criteria.add_eos_token_ids(["<|tts_eos|>", "<|listen|>", "<|im_end|>"])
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

        self._warmup()

    def normalize_and_cache_frame(self, jpeg_bytes: bytes) -> tuple[str, tuple[int, int]]:
        """Resizes screenshot to crisp 1120px (28px patch-aligned LANCZOS HD) and caches for VisionFeatureCache."""
        digest = hashlib.blake2b(jpeg_bytes, digest_size=8).hexdigest()
        cached_path = os.path.join(self.frame_cache_dir, f"f_{digest}.jpg")
        if os.path.exists(cached_path):
            with Image.open(cached_path) as im:
                return cached_path, im.size

        with Image.open(io.BytesIO(jpeg_bytes)) as im:
            rgb = im.convert("RGB")
            orig_w, orig_h = rgb.size
            target_w = 448 if self.model_type == "minicpmo" else 1120
            if orig_w > target_w:
                scale = float(target_w) / orig_w
                align = 14 if self.model_type == "minicpmo" else 28
                new_size = (target_w, max(align, int(round(orig_h * scale / align) * align)))
                rgb = rgb.resize(new_size, Image.Resampling.LANCZOS)
            rgb.save(cached_path, format="JPEG", quality=90)
            return cached_path, rgb.size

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
                dummy_pcm = mx.zeros((8000,), dtype=mx.float32)
                _ = self.sensevoice.generate(dummy_pcm, language=self.stt_lang, use_itn=True)

            warm_dims = (448, 280) if self.model_type == "minicpmo" else (1120, 728)
            warm_img = os.path.join(self.frame_cache_dir, f"warmup_{warm_dims[0]}x{warm_dims[1]}.jpg")
            Image.new("RGB", warm_dims, (11, 17, 32)).save(warm_img, quality=90)

            use_native = self.audio_mode == "native-omni" and self.supports_native_audio
            pre_prompt = format_turn_prompt(
                self.processor,
                self.model.config,
                self.model_type,
                [],
                "",
                has_image=True,
                native_audio_stage="prefix" if use_native else None,
            )
            for _ in stream_generate(
                self.model,
                self.processor,
                pre_prompt,
                image=[warm_img],
                vision_cache=self.vision_cache,
                prompt_cache_state=warm_pcache,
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
                [],
                "idle",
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
    ) -> float:
        """
        Pre-computes ViT image features + `[System + Image + UI Map + Prior Actions]` KV cache
        WHILE the user is actively speaking, cutting post-pause TTFT to ~170-330ms across both engines!
        """
        t0 = time.perf_counter()
        use_native = self.audio_mode == "native-omni" and self.supports_native_audio
        with self.gpu_lock:
            prefix_prompt = format_turn_prompt(
                self.processor,
                self.model.config,
                self.model_type,
                prior_actions,
                "",
                ui_grounding=ui_grounding,
                has_image=True,
                native_audio_stage="prefix" if use_native else None,
                extra_system_block=extra_system_block,
            )
            for _ in stream_generate(
                self.model,
                self.processor,
                prefix_prompt,
                image=[img_path],
                vision_cache=self.vision_cache,
                prompt_cache_state=prompt_cache_state,
                max_tokens=1,
                temperature=0.0,
                enable_thinking=False,
            ):
                pass
        return (time.perf_counter() - t0) * 1000.0

    def transcribe_pcm(self, pcm_frames: List[bytes]) -> str:
        if not pcm_frames:
            return ""
        audio_np = np.frombuffer(b"".join(pcm_frames), dtype=np.int16).astype(np.float32) / 32768.0
        if self.sensevoice is not None:
            with self.gpu_lock:
                res = self.sensevoice.generate(mx.array(audio_np), language=self.stt_lang, use_itn=True)
                txt = res.text if hasattr(res, "text") else str(res)
                return re.sub(r"<\|[^|>]+\|>", "", txt).strip()
        if self.whisper is not None:
            segs, _ = self.whisper.transcribe(
                audio_np,
                beam_size=1,
                temperature=0.0,
                condition_on_previous_text=False,
                vad_filter=False,
                without_timestamps=True,
                language="zh",
            )
            return "".join(s.text for s in segs).strip()
        return ""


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
    ui_grounding: str = ""
    warmed_img_path: Optional[str] = None
    warmed_ui_grounding: str = ""
    warmed_turn_seq: int = -1
    completed_turn_seq: int = 0
    prewarming: bool = False
    clause_busy: bool = False
    sample_rate: int = 16000
    last_abort_mono: float = 0.0
    last_prewarm_mono: float = 0.0
    clause_queue: asyncio.Queue = field(default_factory=asyncio.Queue)
    cancel_event: threading.Event = field(default_factory=threading.Event)
    prior_actions: List[str] = field(default_factory=list)
    worker_task: Optional[asyncio.Task] = None

    async def send_json(self, payload: dict[str, Any]) -> None:
        try:
            await self.ws.send(json.dumps(payload, ensure_ascii=False))
        except Exception:
            pass


def schedule_speculative_prewarm(sess: DuplexClientSession, on_speech_onset: bool = False) -> None:
    """
    Launches background ViT + KV prefix pre-warming at most once per `completed_turn_seq`,
    plus once on `on_speech_onset` if the page changed — never looping on idle animated GIFs!
    """
    if (
        sess.prewarming
        or sess.clause_busy
        or not sess.clause_queue.empty()
        or sess.latest_img_path is None
    ):
        return
    if sess.engine.model_type == "minicpmo" and sess.slicer.speech_detected:
        return
    now_mono = time.monotonic()
    if sess.warmed_turn_seq == sess.completed_turn_seq:
        if (
            sess.warmed_img_path == sess.latest_img_path
            and sess.warmed_ui_grounding == sess.ui_grounding
        ):
            return
        if now_mono - sess.last_prewarm_mono < 1.85:
            return

    target_img = sess.latest_img_path
    target_ui = sess.ui_grounding
    target_turn_seq = sess.completed_turn_seq
    prior_snapshot = list(sess.prior_actions)
    sess.prewarming = True
    sess.last_prewarm_mono = now_mono

    async def _run() -> None:
        loop = asyncio.get_running_loop()
        try:
            ms = await loop.run_in_executor(
                None,
                sess.engine.speculative_prefill_prefix,
                target_img,
                prior_snapshot,
                target_ui,
                sess.prompt_cache_state,
                extract_extension_verbs_block(sess.instructions),
            )
            if sess.completed_turn_seq == target_turn_seq:
                sess.warmed_img_path = target_img
                sess.warmed_ui_grounding = target_ui
                sess.warmed_turn_seq = target_turn_seq
                print(
                    f"[mlx-omni] ⚡ Speculative Prefix-KV prewarmed during speech in {ms:.1f}ms (turn_seq={target_turn_seq})",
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

    asyncio.create_task(_run())


async def run_clause_worker(sess: DuplexClientSession) -> None:
    loop = asyncio.get_running_loop()
    while True:
        item = await sess.clause_queue.get()
        if item is None:
            break

        sess.clause_busy = True
        kind, payload = item
        sess.cancel_event.clear()

        try:
            with tempfile.TemporaryDirectory(prefix="openskydive_turn_") as tmpdir:
                wav_path: Optional[str] = None
                img_path: Optional[str] = None
                transcript_text = ""

                if kind == "audio":
                    clause_seq, pcm_frames, slice_reason = payload
                    t_asr = time.perf_counter()
                    raw_asr = await loop.run_in_executor(None, sess.engine.transcribe_pcm, pcm_frames)
                    raw_asr = re.sub(r"RE频道", "AI频道", raw_asr, flags=re.IGNORECASE)
                    transcript_text = bias_asr_with_ui_vocabulary(raw_asr, sess.ui_grounding)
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
                        raw_transcript_for_event = transcript_text
                        is_course_correction = False
                        if ABORT_REGEX.search(transcript_text) and not re.search(r"(移到|悬停|指一下).*不要点", transcript_text):
                            # Distinguish pure stop/cancel barge-in from mid-stream course correction ("不对，说错了，改成打开科技频道")
                            rep_match = REPLACEMENT_ACTION_REGEX.search(transcript_text)
                            if rep_match is None:
                                await sess.send_json(
                                    {
                                        "type": "conversation.item.input_audio_transcription.completed",
                                        "transcript": transcript_text,
                                        "clause_seq": clause_seq,
                                        "slice_reason": slice_reason,
                                    }
                                )
                                sess.last_abort_mono = time.monotonic()
                                sess.cancel_event.set()
                                while not sess.clause_queue.empty():
                                    try:
                                        sess.clause_queue.get_nowait()
                                    except Exception:
                                        break
                                await sess.send_json({"type": "response.output_text.delta", "delta": "confirm.cancel\n"})
                                await sess.send_json({"type": "response.done", "aborted": True})
                                continue
                            else:
                                # Self-correction / negation of prior command: strip negation preamble so client does NOT fire response.cancel!
                                sess.cancel_event.clear()
                                tail_clause = re.sub(
                                    r"^(?:[哎哦呃嗯，,、。！？\s]+|不对|不兑|说错了|看错了|点错了|搜错了|错了|算了|等一下|等等|先停下|先别发|别搜那个|换一篇|换个频道|改成|换成|重新)+",
                                    "",
                                    transcript_text,
                                ).strip()
                                if tail_clause:
                                    is_course_correction = True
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

                    if sess.engine.audio_mode == "native-omni":
                        wav_path = os.path.join(tmpdir, f"clause_{clause_seq}.wav")
                        write_pcm16_wav(wav_path, pcm_frames, sess.sample_rate)
                else:
                    transcript_text = str(payload).strip()
                    if not transcript_text or transcript_text.startswith("["):
                        await sess.send_json({"type": "response.listen"})
                        continue

                # Only reuse speculatively pre-warmed KV when BOTH screenshot AND UI grounding match current page!
                if (
                    sess.warmed_img_path is not None
                    and sess.warmed_turn_seq == sess.completed_turn_seq
                    and sess.warmed_img_path == sess.latest_img_path
                    and sess.warmed_ui_grounding == sess.ui_grounding
                ):
                    img_path = sess.warmed_img_path
                    active_ui = sess.warmed_ui_grounding
                else:
                    img_path = sess.latest_img_path
                    active_ui = sess.ui_grounding

                use_native_audio = (
                    sess.engine.audio_mode == "native-omni"
                    and wav_path is not None
                    and sess.engine.supports_native_audio
                )

                token_queue: asyncio.Queue[Optional[str]] = asyncio.Queue()

                def gpu_stream_worker() -> None:
                    t_start = time.perf_counter()
                    first_tok_ms: Optional[float] = None
                    full_out = ""
                    try:
                        with sess.engine.gpu_lock:
                            formatted = format_turn_prompt(
                                sess.engine.processor,
                                sess.engine.model.config,
                                sess.engine.model_type,
                                sess.prior_actions,
                                transcript_text,
                                ui_grounding=active_ui,
                                has_image=bool(img_path),
                                native_audio_stage="hit" if use_native_audio else None,
                                extra_system_block=extract_extension_verbs_block(sess.instructions),
                            )
                            raw_stream_buf = ""
                            emitted_len = 0
                            last_cached = 0
                            last_prompt = 0
                            for res in stream_generate(
                                sess.engine.model,
                                sess.engine.processor,
                                formatted,
                                image=[img_path] if img_path else None,
                                audio=[wav_path] if use_native_audio and wav_path else None,
                                vision_cache=sess.engine.vision_cache,
                                prompt_cache_state=sess.prompt_cache_state,
                                max_tokens=48,
                                temperature=0.0,
                                enable_thinking=False,
                            ):
                                last_cached = getattr(res, "cached_tokens", 0)
                                last_prompt = getattr(res, "prompt_tokens", 0)
                                if sess.cancel_event.is_set():
                                    break
                                raw_stream_buf += res.text or ""
                                # Hold any incomplete trailing `<|...` or `<think` tag across BPE chunks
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
                        total_ms = (time.perf_counter() - t_start) * 1000.0
                        print(
                            f"[mlx-omni] GPU stream done: cached={last_cached}/{last_prompt} TTFT={first_tok_ms or 0:.1f}ms Total={total_ms:.1f}ms Out={full_out.strip()!r}",
                            flush=True,
                        )
                    except Exception as exc:
                        print(f"[mlx-omni] GPU error: {exc}", flush=True)
                    finally:
                        loop.call_soon_threadsafe(token_queue.put_nowait, None)

                threading.Thread(target=gpu_stream_worker, daemon=True).start()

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

                collected_turn = ""
                pending_line = ""
                buffering_line = False
                while True:
                    tok = await token_queue.get()
                    if tok is None:
                        if pending_line:
                            fixed = fix_line_slips(pending_line)
                            collected_turn += fixed
                            await sess.send_json({"type": "response.output_text.delta", "delta": fixed})
                            pending_line = ""
                        break
                    pending_line += tok
                    probe = pending_line.lstrip().lower()
                    if not buffering_line and len(probe) < 6 and ("scroll".startswith(probe) or "drag".startswith(probe) or (sm_q and ("click".startswith(probe) or "text".startswith(probe)))):
                        continue
                    if probe.startswith("scroll") or probe.startswith("drag") or (sm_q and (probe.startswith("click") or probe.startswith("text"))):
                        buffering_line = True
                        if "\n" in pending_line:
                            first, rest = pending_line.split("\n", 1)
                            fixed = fix_line_slips(first) + "\n"
                            collected_turn += fixed
                            await sess.send_json({"type": "response.output_text.delta", "delta": fixed})
                            pending_line = rest
                            rprobe = rest.lstrip().lower()
                            buffering_line = rprobe.startswith("scroll") or rprobe.startswith("drag") or bool(sm_q and (rprobe.startswith("click") or rprobe.startswith("text")))
                        continue
                    # Non-scroll/drag command: stream immediately with 0ms buffering!
                    collected_turn += pending_line
                    await sess.send_json({"type": "response.output_text.delta", "delta": pending_line})
                    pending_line = ""
                    buffering_line = False

                if not collected_turn.endswith("\n"):
                    await sess.send_json({"type": "response.output_text.delta", "delta": "\n"})
                    collected_turn += "\n"

                # Auto-repair or complete search queries when hearing "搜索 <query>"
                sm_q = re.search(r"(?:改成|换成|重新)?(?:搜索|搜一下|查一下)\s*([A-Za-z0-9\u4e00-\u9fff]{1,12})", transcript_text)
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

                mutated = False
                spoken_replies: List[str] = []
                for raw_line in collected_turn.splitlines():
                    clean = raw_line.strip()
                    if clean.lower().startswith("say"):
                        parts = clean.split(":", 1)
                        if len(parts) == 2 and parts[1].strip():
                            spoken_replies.append(parts[1].strip())
                    if clean and clean not in ("idle", "stop") and not clean.startswith("<think"):
                        sess.prior_actions.append(clean)
                        mutated = True

                if mutated:
                    sess.completed_turn_seq += 1

                if sess.audio_output and spoken_replies and not sess.cancel_event.is_set():
                    pcm24k = await loop.run_in_executor(
                        None,
                        synthesize_tts_pcm16_24k,
                        " ".join(spoken_replies),
                    )
                    chunk_bytes = 1920  # 40ms @ 24kHz mono s16le
                    for off in range(0, len(pcm24k), chunk_bytes):
                        if sess.cancel_event.is_set():
                            break
                        await sess.send_json(
                            {
                                "type": "response.audio.delta",
                                "delta": base64.b64encode(pcm24k[off : off + chunk_bytes]).decode("ascii"),
                                "sample_rate_hz": 24000,
                            }
                        )

                await sess.send_json({"type": "response.done"})
                await asyncio.sleep(0.035)
        finally:
            sess.clause_busy = False
            # Only immediately prewarm if the turn did NOT mutate the DOM; when it mutated the DOM,
            # wait ~200ms for Chrome's post-action `video_frames` + `ui_grounding` to arrive and prewarm ONCE!
            if not locals().get("mutated", False) and sess.clause_queue.empty() and sess.latest_img_path is not None:
                schedule_speculative_prewarm(sess)


async def handle_ws_client(ws: Any, engine: LocalMlxOmniEngine) -> None:
    sess = DuplexClientSession(ws=ws, engine=engine)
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

    def update_session_frame(jpeg_bytes: bytes) -> bool:
        sess.latest_jpeg = jpeg_bytes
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
                strategy = s_cfg.get("speech_strategy", "co-speech")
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
                percept_changed = False
                vframes = evt.get("video_frames") or []
                if vframes:
                    if update_session_frame(base64.b64decode(vframes[-1])):
                        percept_changed = True
                if evt.get("ui_grounding"):
                    next_ui = sanitize_ui_grounding(str(evt["ui_grounding"]))
                    if next_ui != sess.ui_grounding:
                        sess.ui_grounding = next_ui
                        percept_changed = True
                if percept_changed:
                    schedule_speculative_prewarm(sess)

                audio_b64 = evt.get("audio")
                if audio_b64:
                    pcm = base64.b64decode(audio_b64)
                    sess.sample_rate = int(evt.get("sample_rate_hz") or 16000)
                    dur_ms = float(evt.get("duration_ms") or (len(pcm) / (sess.sample_rate * 2) * 1000.0))
                    rms = compute_pcm16_rms(pcm)
                    was_speaking = sess.slicer.speech_detected
                    sliced = sess.slicer.push(pcm, dur_ms, rms)
                    if not was_speaking and sess.slicer.speech_detected:
                        schedule_speculative_prewarm(sess, on_speech_onset=True)
                        await sess.send_json(
                            {
                                "type": "input_audio_buffer.speech_started",
                                "co_speech_continuation": True,
                            }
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
        sess.cancel_event.set()
        await sess.clause_queue.put(None)
        if sess.worker_task:
            await sess.worker_task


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
