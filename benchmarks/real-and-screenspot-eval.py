#!/usr/bin/env python3
"""
Authoritative Community GUI & Multi-Step Web Agent Evaluation on Apple Mac mini (M4 Pro, 64 GB):
  Part A: `ScreenSpot-Pro` (Li et al., arXiv:2504.07981, 2025) — 60 High-Resolution macOS
          Desktop/IDE/Office Grounding Tasks (`vscode`, `pycharm`, `macos_common`, `excel`).
  Part B: `REAL Bench v2` (Garg et al., arXiv:2504.11543, 2025–2026) — 12 Deterministic
          Full-Stack Web Replica Tasks (`GoMail`, `GoCalendar`, `NetworkIn`, `Omnizon`, `DashDish`)
          verified by official `agisdk` `v2/eval_scripts/eval_*.py` state-diff verifiers.

Apples-to-apples comparison on identical `mlx-community/Qwen3-VL-4B-Instruct-4bit` with pre-warmed
System-Prompt Prefix KV Cache (`PromptCacheState`):
  1. `turn_locked_json`: Standard OpenAI/Anthropic JSON computer-use schema + multi-turn history.
  2. `openskydive_duplex`: Ephemeral-tail `PromptCacheState` + single-line `[0, 1000]` streaming DSL.
"""

from __future__ import annotations

import argparse
import copy
import io
import json
import math
import os
import re
import resource
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

os.environ.setdefault("HF_HUB_DISABLE_XET", "1")

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "python"))

SCREENSPOT_DIR = Path("/tmp/ext-bench/screenspot-pro")
AGISDK_V2_DIR = Path("/tmp/ext-bench/agisdk/src/agisdk/REAL/browsergym/webclones/v2")
OUT_DIR = ROOT / "bench-artifacts" / "external-benchmarks"

import mlx.core as mx
import numpy as np
from mlx_vlm import PromptCacheState, VisionFeatureCache, load as load_vlm
from mlx_vlm.generate import stream_generate
from mlx_vlm.prompt_utils import apply_chat_template
from PIL import Image
from pw_bridge_client import PlaywrightBridge


REAL_V2_TASKS = [
    "gomail-14",
    "gomail-16",
    "gomail-18",
    "gomail-20",
    "gocalendar-18",
    "gocalendar-23",
    "gocalendar-8",
    "networkin-19",
    "networkin-27",
    "networkin-10",
    "omnizon-3",
    "dashdish-7",
]


def find_chromium_executable() -> str:
    candidates = [
        Path.home()
        / "Library/Caches/ms-playwright/chromium-1243/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
        Path("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"),
    ]
    for c in candidates:
        if c.exists():
            return str(c)
    raise FileNotFoundError("Chromium executable not found")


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


def resize_for_qwen_vl(img: Image.Image, max_side: int = 1344) -> Image.Image:
    w, h = img.size
    scale = min(1.0, max_side / float(max(w, h)))
    nw = max(28, int(round((w * scale) / 28.0)) * 28)
    nh = max(28, int(round((h * scale) / 28.0)) * 28)
    if (nw, nh) == (w, h):
        return img
    return img.resize((nw, nh), Image.Resampling.BICUBIC)


class SharedQwenVLEngine:
    def __init__(self, model_id: str = "mlx-community/Qwen3-VL-4B-Instruct-4bit") -> None:
        if mx.metal.is_available():
            try:
                mx.set_wired_limit(mx.device_info()["max_recommended_working_set_size"])
            except Exception:
                pass
        t0 = time.perf_counter()
        self.model_id = model_id
        self.model, self.processor = load_vlm(model_id)
        self.vision_cache = VisionFeatureCache(max_size=12)
        print(f"[Qwen-VL] Loaded {model_id} in {time.perf_counter() - t0:.2f}s", flush=True)

    def prewarm_system_kv(self, sys_prompt: str) -> PromptCacheState:
        st = PromptCacheState()
        warm_prompt = apply_chat_template(
            self.processor,
            self.model.config,
            [{"role": "system", "content": sys_prompt}, {"role": "user", "content": "Ready."}],
            num_images=0,
            enable_thinking=False,
        )
        orig_clear = mx.clear_cache
        mx.clear_cache = lambda: None
        try:
            for _ in stream_generate(
                self.model,
                self.processor,
                warm_prompt,
                prompt_cache_state=st,
                prefill_step_size=None,
                max_tokens=1,
                temperature=0.0,
                enable_thinking=False,
            ):
                pass
        finally:
            mx.clear_cache = orig_clear
        sys_ids = self.processor.tokenizer.encode(
            f"<|im_start|>system\n{sys_prompt}<|im_end|>\n", add_special_tokens=False
        )
        if st.cache:
            for c in st.cache:
                if c.offset > len(sys_ids):
                    c.trim(c.offset - len(sys_ids))
            st.token_ids = st.token_ids[: len(sys_ids)]
            mx.eval([c.state for c in st.cache if getattr(c, "keys", None) is not None])
        return st

    def clone_kv(self, src: PromptCacheState) -> PromptCacheState:
        dst = PromptCacheState()
        if not src.cache:
            return dst
        cloned = []
        for layer in src.cache:
            c = copy.copy(layer)
            if getattr(layer, "keys", None) is not None:
                c.keys = mx.array(layer.keys)
                c.values = mx.array(layer.values)
            cloned.append(c)
        mx.eval([c.state for c in cloned if getattr(c, "keys", None) is not None])
        dst.update(list(src.token_ids), cloned)
        return dst

    def infer_image_step(
        self,
        pil_img: Image.Image,
        sys_prompt: str,
        prefix_text: str,
        ephemeral_tail_text: str,
        kv_state: PromptCacheState,
        max_tokens: int = 48,
        stop_on_newline: bool = False,
    ) -> Tuple[str, float, float, int, int, int]:
        t0 = time.perf_counter()
        user_body = (f"{prefix_text}\n{ephemeral_tail_text}" if prefix_text.strip() else ephemeral_tail_text).strip()
        prompt = apply_chat_template(
            self.processor,
            self.model.config,
            [
                {"role": "system", "content": sys_prompt},
                {"role": "user", "content": user_body},
            ],
            num_images=1,
            enable_thinking=False,
        )
        # Put `<|vision_start|>...<|vision_end|>` AFTER `prefix_text` if `prefix_text` is present so `prefix_text` stays KV-cached!
        if prefix_text.strip() and "<|vision_start|><|image_pad|><|vision_end|>" in prompt:
            tag = "<|vision_start|><|image_pad|><|vision_end|>"
            p_no_img = prompt.replace(tag, "", 1)
            anchor = ephemeral_tail_text[:32]
            idx = p_no_img.rfind(anchor)
            if idx != -1:
                prompt = p_no_img[:idx] + tag + "\n" + p_no_img[idx:]

        # CRITICAL: Trim `kv_state` strictly BEFORE `<|vision_start|>` so `PromptCacheState`
        # reuses `system + prefix_text` while NEVER matching stale `<|image_pad|>` token IDs!
        if kv_state.cache and "<|vision_start|>" in prompt:
            pre_vis_ids = self.processor.tokenizer.encode(
                prompt.split("<|vision_start|>", 1)[0], add_special_tokens=False
            )
            safe_len = min(kv_state.find_prefix_length(pre_vis_ids), len(pre_vis_ids))
            for c in kv_state.cache:
                if c.offset > safe_len:
                    c.trim(c.offset - safe_len)
            kv_state.token_ids = kv_state.token_ids[:safe_len]

        first_tok_ms: Optional[float] = None
        pieces: List[str] = []
        n_tok = 0
        cached_tok = 0
        prompt_tok = 0
        orig_clear = mx.clear_cache
        mx.clear_cache = lambda: None
        try:
            for res in stream_generate(
                self.model,
                self.processor,
                prompt,
                image=[pil_img],
                vision_cache=self.vision_cache,
                prompt_cache_state=kv_state,
                prefill_step_size=None,
                max_tokens=max_tokens,
                temperature=0.0,
                enable_thinking=False,
            ):
                cached_tok = getattr(res, "cached_tokens", cached_tok)
                prompt_tok = getattr(res, "prompt_tokens", prompt_tok)
                seg = res.text or ""
                n_tok += 1
                if first_tok_ms is None and seg.strip():
                    first_tok_ms = (time.perf_counter() - t0) * 1000.0
                pieces.append(seg)
                if stop_on_newline and "\n" in "".join(pieces):
                    break
        finally:
            mx.clear_cache = orig_clear
        if kv_state.cache:
            mx.eval([c.state for c in kv_state.cache if getattr(c, "keys", None) is not None])
        if mx.get_cache_memory() > 6 * (1024**3):
            mx.clear_cache()

        total_ms = (time.perf_counter() - t0) * 1000.0
        txt = "".join(pieces).strip()
        return txt, round(first_tok_ms or total_ms, 2), round(total_ms, 2), max(1, n_tok), cached_tok, prompt_tok


# ==============================================================================
# PART A: ScreenSpot-Pro (60 High-Resolution macOS Grounding Samples)
# ==============================================================================

SCREENSPOT_TL_SYS = """You are a desktop GUI agent using normalized [0, 1000] screen coordinates (top-left is [0, 0], bottom-right is [1000, 1000]).
Locate the exact UI control requested by the user and output ONLY a valid JSON tool call object:
{"tool": "computer", "arguments": {"action": "left_click", "coordinate": [X, Y]}}"""

SCREENSPOT_DP_SYS = """You are OpenSkydive, a real-time full-duplex GUI agent using normalized [0, 1000] screen coordinates (top-left is 0,0, bottom-right is 1000,1000).
Locate the exact UI control requested by the user and output ONLY a single compact DSL line (NO JSON, NO prose):
click X,Y"""


def parse_xy_1000(text: str, mode: str) -> Optional[Tuple[float, float]]:
    if mode == "json":
        cleaned = text.strip()
        i0, i1 = cleaned.find("{"), cleaned.rfind("}")
        if i0 != -1 and i1 > i0:
            try:
                obj = json.loads(cleaned[i0 : i1 + 1])
                args = obj.get("arguments") or obj.get("args") or obj
                coord = args.get("coordinate") or args.get("point")
                if isinstance(coord, list) and len(coord) >= 2:
                    return float(coord[0]), float(coord[1])
            except Exception:
                pass
    m = re.search(r"(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)", text)
    if m:
        return float(m.group(1)), float(m.group(2))
    return None


def run_screenspot_pro_eval(engine: SharedQwenVLEngine, limit: int = 60) -> dict:
    items = json.loads((SCREENSPOT_DIR / "subset_60.json").read_text("utf-8"))[:limit]
    tl_sys_kv = engine.prewarm_system_kv(SCREENSPOT_TL_SYS)
    dp_sys_kv = engine.prewarm_system_kv(SCREENSPOT_DP_SYS)

    records = []
    # Group into realistic 5-step desktop sessions on the same app so prefix & history behavior is realistic
    tl_kv = engine.clone_kv(tl_sys_kv)
    dp_kv = engine.clone_kv(dp_sys_kv)
    tl_hist: List[str] = []
    dp_hist: List[str] = []

    for idx, item in enumerate(items, 1):
        if (idx - 1) % 5 == 0:
            tl_kv = engine.clone_kv(tl_sys_kv)
            dp_kv = engine.clone_kv(dp_sys_kv)
            tl_hist = []
            dp_hist = []

        img_path = SCREENSPOT_DIR / "images" / item["img_filename"]
        orig_img = Image.open(img_path).convert("RGB")
        orig_w, orig_h = orig_img.size
        resized_img = resize_for_qwen_vl(orig_img, max_side=1120)
        bbox = item["bbox"]  # [x1, y1, x2, y2] in original pixels

        # 1. Turn-Locked JSON (standard multi-turn history including prior UI instruction & JSON envelope)
        tl_prefix = "\n".join(tl_hist)
        tl_out, tl_ttft, tl_step_ms, tl_tok, tl_cached, tl_ptok = engine.infer_image_step(
            resized_img,
            SCREENSPOT_TL_SYS,
            "",
            (f"{tl_prefix}\nTarget instruction: {item['instruction']}\nOutput JSON tool call:" if tl_prefix else f"Target instruction: {item['instruction']}\nOutput JSON tool call:"),
            tl_kv,
            max_tokens=42,
            stop_on_newline=False,
        )
        tl_xy = parse_xy_1000(tl_out, "json")
        tl_hist.append(f"Step {(idx-1)%5+1} ({item['instruction']}): {tl_out}")

        # 2. Full-Duplex Stream DSL (clean text prefix BEFORE visual tail -> 3D MRoPE prefix KV hit!)
        dp_prefix = "\n".join(dp_hist)
        dp_out, dp_ttft, dp_step_ms, dp_tok, dp_cached, dp_ptok = engine.infer_image_step(
            resized_img,
            SCREENSPOT_DP_SYS,
            dp_prefix,
            f"Target: {item['instruction']}\nEmit single-line DSL:",
            dp_kv,
            max_tokens=14,
            stop_on_newline=True,
        )
        dp_xy = parse_xy_1000(dp_out, "dsl")
        dp_hist.append(f"Step {(idx-1)%5+1}: {dp_out.splitlines()[0] if dp_out else 'idle'}")

        def check_hit(xy: Optional[Tuple[float, float]]) -> Tuple[bool, bool, Optional[List[float]]]:
            if xy is None:
                return False, False, None
            px = xy[0] / 1000.0 * orig_w
            py = xy[1] / 1000.0 * orig_h
            strict = (bbox[0] <= px <= bbox[2]) and (bbox[1] <= py <= bbox[3])
            pad = max(12.0, 0.008 * orig_w)
            relaxed = (bbox[0] - pad <= px <= bbox[2] + pad) and (bbox[1] - pad <= py <= bbox[3] + pad)
            return strict, relaxed, [round(px, 1), round(py, 1)]

        tl_strict, tl_rel, tl_px = check_hit(tl_xy)
        dp_strict, dp_rel, dp_px = check_hit(dp_xy)

        records.append(
            {
                "id": item["id"],
                "suite": item["suite"],
                "ui_type": item.get("ui_type", ""),
                "img_size": [orig_w, orig_h],
                "bbox": bbox,
                "instruction": item["instruction"],
                "turn_locked": {
                    "strict_hit": tl_strict,
                    "relaxed_hit": tl_rel,
                    "pred_px": tl_px,
                    "raw": tl_out,
                    "ttft_ms": tl_ttft,
                    "action_ready_ms": tl_step_ms,
                    "bpe_tokens": tl_tok,
                    "cached_tokens": tl_cached,
                },
                "duplex_stream": {
                    "strict_hit": dp_strict,
                    "relaxed_hit": dp_rel,
                    "pred_px": dp_px,
                    "raw": dp_out,
                    "ttft_ms": dp_ttft,
                    "action_ready_ms": dp_step_ms,
                    "bpe_tokens": dp_tok,
                    "cached_tokens": dp_cached,
                },
            }
        )

        if idx % 10 == 0 or idx == len(items):
            tl_hits = sum(1 for r in records if r["turn_locked"]["strict_hit"])
            dp_hits = sum(1 for r in records if r["duplex_stream"]["strict_hit"])
            print(
                f"[ScreenSpot-Pro {idx:2d}/{len(items)}] StrictHit: TL={tl_hits}/{idx} ({tl_hits/idx*100:.1f}%) vs Duplex={dp_hits}/{idx} ({dp_hits/idx*100:.1f}%) | ActionReadyP50: TL={pct([r['turn_locked']['action_ready_ms'] for r in records],0.5)}ms vs Duplex={pct([r['duplex_stream']['action_ready_ms'] for r in records],0.5)}ms | Mac={read_mac_telemetry()['loadavg']}",
                flush=True,
            )

    def sum_ss(k: str) -> dict:
        n = len(records)
        sh = sum(1 for r in records if r[k]["strict_hit"])
        rh = sum(1 for r in records if r[k]["relaxed_hit"])
        ttfts = [r[k]["ttft_ms"] for r in records]
        acts = [r[k]["action_ready_ms"] for r in records]
        toks = [r[k]["bpe_tokens"] for r in records]
        by_suite = {}
        for s in sorted({r["suite"] for r in records}):
            sub = [r for r in records if r["suite"] == s]
            by_suite[s] = f"{sum(1 for r in sub if r[k]['strict_hit'])}/{len(sub)} ({sum(1 for r in sub if r[k]['strict_hit'])/len(sub)*100:.1f}%)"
        by_ui = {}
        for u in sorted({r["ui_type"] for r in records if r["ui_type"]}):
            sub = [r for r in records if r["ui_type"] == u]
            by_ui[u] = f"{sum(1 for r in sub if r[k]['strict_hit'])}/{len(sub)} ({sum(1 for r in sub if r[k]['strict_hit'])/len(sub)*100:.1f}%)"
        return {
            "samples": n,
            "strict_hit_count": f"{sh}/{n}",
            "strict_hit_pct": round(sh / max(1, n) * 100.0, 1),
            "relaxed_12px_hit_pct": round(rh / max(1, n) * 100.0, 1),
            "by_suite": by_suite,
            "by_ui_type": by_ui,
            "ttft_p50_ms": pct(ttfts, 0.50),
            "ttft_mean_ms": round(sum(ttfts) / max(1, len(ttfts)), 1),
            "action_ready_p50_ms": pct(acts, 0.50),
            "action_ready_mean_ms": round(sum(acts) / max(1, len(acts)), 1),
            "mean_bpe_tokens": round(sum(toks) / max(1, len(toks)), 1),
        }

    return {
        "citation": "Li et al., ScreenSpot-Pro (arXiv:2504.07981, 2025)",
        "turn_locked_json": sum_ss("turn_locked"),
        "openskydive_duplex": sum_ss("duplex_stream"),
        "records": records,
    }


# ==============================================================================
# PART B: REAL Bench v2 (12 Live Full-Stack Deterministic Web App Tasks)
# ==============================================================================

EXTRACT_UI_MAP_JS = """() => {
  const vw = window.innerWidth || 1280;
  const vh = window.innerHeight || 800;
  const nodes = Array.from(document.querySelectorAll(
    'button, a, input, textarea, select, [role="button"], [role="checkbox"], [role="menuitem"], [role="option"], [role="tab"], [class*="MuiButtonBase"], [data-testid], [aria-label], div, span'
  ));
  const items = [];
  const seen = new Set();
  for (const el of nodes) {
    const rect = el.getBoundingClientRect();
    if (rect.width < 6 || rect.height < 6 || rect.width > 950 || rect.height > 180) continue;
    if (rect.bottom < 0 || rect.top > vh || rect.right < 0 || rect.left > vw) continue;
    const style = window.getComputedStyle(el);
    if (style.visibility === 'hidden' || style.display === 'none') continue;
    const tag = el.tagName.toLowerCase();
    const isNativeCtrl = ['button', 'a', 'input', 'textarea', 'select'].includes(tag);
    if (!isNativeCtrl && Number(style.opacity) === 0) continue;
    const hasRole = Boolean(el.getAttribute('role') || (el.className && String(el.className).includes('MuiButtonBase')));
    const isPointer = style.cursor === 'pointer' && el.children.length <= 3;
    if (!isNativeCtrl && !hasRole && !isPointer) continue;

    const cx = Math.round(((rect.left + rect.width / 2) / vw) * 1000);
    const cy = Math.round(((rect.top + rect.height / 2) / vh) * 1000);
    if (cx < 0 || cx > 1000 || cy < 0 || cy > 1000) continue;
    const role = el.getAttribute('role') || (tag === 'input' ? (el.getAttribute('type') || 'textbox') : tag);
    const svgIcon = el.querySelector('svg[data-testid]');
    const iconName = svgIcon ? svgIcon.getAttribute('data-testid') : '';
    const aria = el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('title') || el.getAttribute('data-testid') || iconName || '';
    const txt = (el.innerText || el.value || '').replace(/\\s+/g, ' ').trim();
    const label = (aria && txt && !txt.includes(aria) ? (aria + ' | ' + txt) : (aria || txt)).slice(0, 68);
    if (!label && !['input', 'textarea', 'checkbox'].includes(role)) continue;
    const cellKey = `${Math.round(cx / 14)},${Math.round(cy / 14)}`;
    if (seen.has(cellKey)) continue;
    seen.add(cellKey);
    items.push(`[${role}] "${label}" @(${cx},${cy})`);
    if (items.length >= 64) break;
  }
  return items.join('\\n');
}"""

REAL_TL_SYS = """You are a browser agent completing multi-step tasks on web apps using normalized [0, 1000] viewport coordinates.
At each turn, inspect the screenshot, interactive UI map, and goal, then output ONLY ONE raw JSON tool call object:
- Click element at (X, Y): {"tool": "browser", "arguments": {"action": "click", "coordinate": [X, Y]}}
- Type text at (X, Y) (presses Enter if submit=true): {"tool": "browser", "arguments": {"action": "type", "coordinate": [X, Y], "text": "...", "submit": false}}
- Press key ("Enter", "Escape", "Tab"): {"tool": "browser", "arguments": {"action": "press", "key": "Enter"}}
- Scroll down/up: {"tool": "browser", "arguments": {"action": "scroll", "dy": 450}}
- Finish ONLY after all required actions on the page have been completed: {"tool": "browser", "arguments": {"action": "done", "summary": "Completed"}}"""

REAL_DP_SYS = """You are OpenSkydive, a real-time full-duplex browser stream agent using normalized [0, 1000] viewport coordinates.
At each step, inspect the live frame and interactive UI map, and emit ONLY ONE single-line DSL command (NO JSON, NO explanation):
- Click control: click X,Y
- Type into input at X,Y: type X,Y : text to enter
- Type and submit with Enter: submit_type X,Y : text to enter
- Press key: press Enter
- Scroll viewport: scroll 0,450
- Finish ONLY after all required state changes on the site are complete: say : Done."""


def parse_real_action(raw: str, mode: str) -> Dict[str, Any]:
    if mode == "json":
        s = raw.strip()
        i0, i1 = s.find("{"), s.rfind("}")
        if i0 != -1 and i1 > i0:
            try:
                obj = json.loads(s[i0 : i1 + 1])
                args = obj.get("arguments") or obj.get("args") or obj
                act = str(args.get("action") or obj.get("action") or "").lower()
                coord = args.get("coordinate") or [500, 500]
                x, y = float(coord[0]), float(coord[1]) if len(coord) >= 2 else (500.0, 500.0)
                if act in ("click", "left_click"):
                    return {"kind": "click", "x": x, "y": y}
                if act == "type":
                    return {
                        "kind": "type",
                        "x": x,
                        "y": y,
                        "text": str(args.get("text") or ""),
                        "submit": bool(args.get("submit", False)),
                    }
                if act == "press":
                    return {"kind": "press", "key": str(args.get("key") or "Enter")}
                if act == "scroll":
                    return {"kind": "scroll", "dy": int(args.get("dy") or 400)}
                if act in ("done", "finish", "stop"):
                    return {"kind": "done", "summary": str(args.get("summary") or "Done")}
            except Exception:
                pass
        return {"kind": "noop"}

    line = (raw.splitlines()[0] if raw.splitlines() else "").strip()
    low = line.lower()
    if low.startswith(("say", "done", "finish")):
        return {"kind": "done", "summary": line}
    m_sub = re.match(r"^submit_type\s+@?\(?\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)\s*\)?\s*:?\s*(.+)$", line, re.I)
    if m_sub:
        return {"kind": "type", "x": float(m_sub.group(1)), "y": float(m_sub.group(2)), "text": m_sub.group(3).strip().strip('"\''), "submit": True}
    m_typ = re.match(r"^type\s+@?\(?\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)\s*\)?\s*:?\s*(.+)$", line, re.I)
    if m_typ:
        return {"kind": "type", "x": float(m_typ.group(1)), "y": float(m_typ.group(2)), "text": m_typ.group(3).strip().strip('"\''), "submit": False}
    m_clk = re.match(r"^click\s+@?\(?\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)\s*\)?", line, re.I)
    if m_clk:
        return {"kind": "click", "x": float(m_clk.group(1)), "y": float(m_clk.group(2))}
    m_prs = re.match(r"^press\s+([A-Za-z0-9_+]+)", line, re.I)
    if m_prs:
        return {"kind": "press", "key": m_prs.group(1)}
    m_scr = re.match(r"^scroll\s+@?\(?\s*(-?\d+)\s*,\s*(-?\d+)\s*\)?", line, re.I)
    if m_scr:
        return {"kind": "scroll", "dy": int(m_scr.group(2))}
    return {"kind": "noop"}


def execute_browser_action(page: Any, act: Dict[str, Any], vw: int = 1280, vh: int = 800) -> str:
    kind = act["kind"]
    if kind == "click":
        px, py = act["x"] / 1000.0 * vw, act["y"] / 1000.0 * vh
        page.mouse.click(px, py)
        return f"click {int(act['x'])},{int(act['y'])}"
    if kind == "type":
        px, py = act["x"] / 1000.0 * vw, act["y"] / 1000.0 * vh
        page.type_at(px, py, act["text"], submit=bool(act.get("submit")))
        return f"type {int(act['x'])},{int(act['y'])} : {act['text']}"
    if kind == "press":
        page.keyboard.press(act["key"])
        return f"press {act['key']}"
    if kind == "scroll":
        page.mouse.wheel(0, act["dy"])
        return f"scroll 0,{act['dy']}"
    return kind


def verify_real_v2_task(bg_page: Any, base_url: str, eval_script_name: str) -> Tuple[bool, str]:
    bg_page.goto(base_url.rstrip("/") + "/finish", wait_until="networkidle", timeout=15000)
    raw_json = bg_page.wait_pre_text(timeout=8000)
    env_state = json.loads(raw_json)
    # Compat for both `data['initialfinaldiff']` and `data['env_state']['initialfinaldiff']`
    compat_payload = dict(env_state)
    if "env_state" not in compat_payload:
        compat_payload["env_state"] = env_state

    script_path = AGISDK_V2_DIR / "eval_scripts" / eval_script_name
    with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False, encoding="utf-8") as tf:
        json.dump(compat_payload, tf)
        tmp_name = tf.name
    try:
        proc = subprocess.run(
            [sys.executable, str(script_path), tmp_name],
            capture_output=True,
            text=True,
            timeout=15,
        )
        out = proc.stdout.strip()
        return ("SUCCESS" in out.upper()), out
    finally:
        try:
            os.unlink(tmp_name)
        except Exception:
            pass


def run_single_real_episode(
    browser: Any,
    task_cfg: dict,
    engine: SharedQwenVLEngine,
    sys_kv: PromptCacheState,
    mode: str,
    max_steps: int = 10,
) -> dict:
    tid = task_cfg["id"]
    goal = task_cfg["goal"]
    base_url = task_cfg["website"]["url"].rstrip("/")
    eval_script = task_cfg["evals"][0]["script"]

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

        kv = engine.clone_kv(sys_kv)
        sys_prompt = REAL_TL_SYS if mode == "json" else REAL_DP_SYS
        history_lines: List[str] = [f"Task Goal: {goal}"]
        ttfts: List[float] = []
        step_ms_list: List[float] = []
        total_tok = 0
        steps_run = 0
        trace: List[str] = []

        for step_i in range(1, max_steps + 1):
            steps_run = step_i
            ui_map = page.evaluate(EXTRACT_UI_MAP_JS)
            jpg_bytes = page.screenshot(type="jpeg", quality=82)
            pil_img = Image.open(io.BytesIO(jpg_bytes)).convert("RGB").resize((896, 560), Image.Resampling.BICUBIC)

            prefix_str = "\n".join(history_lines)
            if mode == "dsl":
                tail_str = f"Live URL: {page.url}\nInteractive UI Map:\n{ui_map}\nEmit next single-line DSL action:"
                out_txt, ttft, step_ms, n_tok, _c, _p = engine.infer_image_step(
                    pil_img, sys_prompt, prefix_str, tail_str, kv, max_tokens=28, stop_on_newline=True
                )
            else:
                tail_str = f"{prefix_str}\nCurrent URL: {page.url}\nInteractive UI Map:\n{ui_map}\nOutput JSON tool call:"
                out_txt, ttft, step_ms, n_tok, _c, _p = engine.infer_image_step(
                    pil_img, sys_prompt, "", tail_str, kv, max_tokens=64, stop_on_newline=False
                )

            ttfts.append(ttft)
            step_ms_list.append(step_ms)
            total_tok += n_tok

            act = parse_real_action(out_txt, mode)
            trace.append(out_txt.splitlines()[0] if out_txt else "")
            if act["kind"] == "done":
                break
            desc = execute_browser_action(page, act)
            if mode == "dsl":
                history_lines.append(f"Step {step_i}: {desc}")
                time.sleep(0.18)
            else:
                history_lines.append(f"Turn {step_i} JSON: {out_txt}")
                time.sleep(0.45)

            try:
                page.wait_for_load_state("domcontentloaded", timeout=3000)
            except Exception:
                pass

        passed, eval_out = verify_real_v2_task(bg_page, base_url, eval_script)
        wall_s = round(time.perf_counter() - t_ep0, 2)
        return {
            "task_id": f"v2.{tid}",
            "website": task_cfg["website"]["id"],
            "goal": goal,
            "passed": passed,
            "verifier_output": eval_out,
            "steps": steps_run,
            "episode_wall_s": wall_s,
            "ttft_p50_ms": pct(ttfts, 0.50),
            "step_action_p50_ms": pct(step_ms_list, 0.50),
            "ttfts_ms": ttfts,
            "step_ms": step_ms_list,
            "bpe_tokens": total_tok,
            "trace": trace,
        }
    except Exception as exc:
        return {
            "task_id": f"v2.{tid}",
            "website": task_cfg["website"]["id"],
            "goal": goal,
            "passed": False,
            "verifier_output": f"ERROR: {exc}",
            "steps": 0,
            "episode_wall_s": round(time.perf_counter() - t_ep0, 2),
            "ttft_p50_ms": 0.0,
            "step_action_p50_ms": 0.0,
            "ttfts_ms": [],
            "step_ms": [],
            "bpe_tokens": 0,
            "trace": [],
        }
    finally:
        ctx.close()


def run_real_v2_eval(engine: SharedQwenVLEngine, task_ids: List[str]) -> dict:
    tl_sys_kv = engine.prewarm_system_kv(REAL_TL_SYS)
    dp_sys_kv = engine.prewarm_system_kv(REAL_DP_SYS)

    tl_runs, dp_runs = [], []
    with PlaywrightBridge() as browser:
        for idx, tid in enumerate(task_ids, 1):
            cfg = json.loads((AGISDK_V2_DIR / "tasks" / f"{tid}.json").read_text("utf-8"))
            r_tl = run_single_real_episode(browser, cfg, engine, tl_sys_kv, mode="json", max_steps=10)
            r_dp = run_single_real_episode(browser, cfg, engine, dp_sys_kv, mode="dsl", max_steps=10)
            tl_runs.append(r_tl)
            dp_runs.append(r_dp)
            print(
                f"[REAL-v2 {idx:2d}/{len(task_ids)}] v2.{tid:14s} | "
                f"TL={'PASS' if r_tl['passed'] else 'FAIL'} ({r_tl['episode_wall_s']}s, {r_tl['bpe_tokens']}tok) vs "
                f"Duplex={'PASS' if r_dp['passed'] else 'FAIL'} ({r_dp['episode_wall_s']}s, {r_dp['bpe_tokens']}tok) | Mac={read_mac_telemetry()['loadavg']}",
                flush=True,
            )

    def sum_real(runs: List[dict]) -> dict:
        n = len(runs)
        p = sum(1 for r in runs if r["passed"])
        ttfts = [x for r in runs for x in r["ttfts_ms"]]
        steps_ms = [x for r in runs for x in r["step_ms"]]
        walls = [r["episode_wall_s"] for r in runs]
        toks = [r["bpe_tokens"] for r in runs]
        return {
            "tasks": n,
            "passed_count": f"{p}/{n}",
            "pass_rate_pct": round(p / max(1, n) * 100.0, 1),
            "ttft_p50_ms": pct(ttfts, 0.50),
            "step_action_p50_ms": pct(steps_ms, 0.50),
            "mean_episode_wall_s": round(sum(walls) / max(1, n), 2),
            "mean_bpe_tokens_per_episode": round(sum(toks) / max(1, n), 1),
        }

    return {
        "citation": "Garg et al., REAL: Benchmarking Autonomous Agents on Deterministic Simulations of Real Websites (arXiv:2504.11543, 2025)",
        "turn_locked_json": sum_real(tl_runs),
        "openskydive_duplex": sum_real(dp_runs),
        "per_task": {"turn_locked_json": tl_runs, "openskydive_duplex": dp_runs},
    }


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--screenspot-limit", type=int, default=60)
    ap.add_argument("--real-limit", type=int, default=12)
    args = ap.parse_args()

    OUT_DIR.mkdir(parents=True, exist_ok=True)
    t0 = time.perf_counter()
    engine = SharedQwenVLEngine("mlx-community/Qwen3-VL-4B-Instruct-4bit")

    ss_res = run_screenspot_pro_eval(engine, limit=args.screenspot_limit)
    real_res = run_real_v2_eval(engine, REAL_V2_TASKS[: args.real_limit])

    out = {
        "model": engine.model_id,
        "wall_time_s": round(time.perf_counter() - t0, 1),
        "mac_telemetry": read_mac_telemetry(),
        "screenspot_pro_60": {k: v for k, v in ss_res.items() if k != "records"},
        "real_bench_v2_12": {k: v for k, v in real_res.items() if k != "per_task"},
        "screenspot_records": ss_res["records"],
        "real_bench_records": real_res["per_task"],
    }
    out_file = OUT_DIR / "real-and-screenspot-results.json"
    out_file.write_text(json.dumps(out, indent=2), "utf-8")
    print("\n=== ScreenSpot-Pro & REAL Bench v2 Summary ===")
    print(json.dumps({k: out[k] for k in ("model", "wall_time_s", "mac_telemetry", "screenspot_pro_60", "real_bench_v2_12")}, indent=2))


if __name__ == "__main__":
    main()
