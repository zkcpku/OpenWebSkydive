#!/usr/bin/env python3
"""
Full-Split Third-Party Community Benchmark Evaluator on Apple Mac mini (M4 Pro, 64 GB):

  1. `ScreenSpot-Pro` FULL SPLIT (`N = 1,581` official tasks across all 26 high-resolution desktop
     applications spanning CAD, Dev/IDEs, Creative, Office, Scientific, and OS Common; Li et al., 2025):
     - Arm 1 (`official_qwen_toolcall`): Official stateless `Qwen-VL` `<tool_call>` XML computer-use template.
     - Arm 2 (`turn_locked_json`): 5-step desktop session Turn-Locked JSON with GPU System-Prompt KV reuse.
     - Arm 3 (`openskydive_duplex`): 5-step desktop session Full-Duplex Stream DSL with incremental
       append-only text-prefix GPU KV reuse before `<|vision_start|>` + inline `\n` dispatch.

  2. `REAL Bench v2` FULL SPLIT (`N = 121` official tasks across all 11 deterministic React/Next.js
     webclone applications in `agisdk` `v2`; Garg et al., 2025):
     - Arm 1 (`official_browsergym_demoagent`): Official `agisdk` `BrowserGym DemoAgent` (`basic_agent.py`:
       `# Goal` + flattened Accessibility Tree `[bid]` + Screenshot + CoT `click("bid")` / `fill("bid", ...)`).
     - Arm 2 (`turn_locked_json`): Turn-Locked JSON computer-use loop with GPU System-Prompt KV reuse.
     - Arm 3 (`openskydive_duplex`): Full-Duplex Stream DSL with incremental append-only text-prefix GPU KV
       reuse before `<|vision_start|>` + single transient frame tail + inline `\n` dispatch.

Features:
  - True `mRoPE`-aligned GPU KV snapshot reuse (bypassing `mlx_vlm`'s `_apc_suffix_is_text_only` bug)
    with independent end-to-end ViT + LLM wall-clock timing on every arm (no cross-arm ViT cache sharing).
  - Atomic per-checkpoint JSON persistence (`--resume` enabled by default) so interrupted runs resume cleanly.
"""

from __future__ import annotations

import argparse
import datetime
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
sys.path.insert(0, str(ROOT / "benchmarks"))

SCREENSPOT_DIR = Path("/tmp/ext-bench/screenspot-pro")
AGISDK_V2_DIR = Path("/tmp/ext-bench/agisdk/src/agisdk/REAL/browsergym/webclones/v2")
OUT_DIR = ROOT / "bench-artifacts" / "external-benchmarks"

import mlx.core as mx
from mlx_vlm import load as load_vlm
from mlx_vlm.models import cache as mlx_cache
from mlx_vlm.prompt_utils import apply_chat_template
from mlx_vlm.utils import prepare_inputs
from PIL import Image
from pw_bridge_client import PlaywrightBridge


# Canonical production fallback for stale preview deployment hash in upstream `agisdk` v2 `zilloft-*.json`
REAL_URL_OVERRIDES = {
    "https://real-zilloft-46k595h3n-real-sites.vercel.app": "https://real-zilloft.vercel.app",
}


def canonicalize_real_url(raw_url: str) -> str:
    u = raw_url.rstrip("/")
    return REAL_URL_OVERRIDES.get(u, u)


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


def atomic_write_json(path: Path, data: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(data, indent=2), "utf-8")
    tmp.replace(path)


def resize_for_qwen_vl(img: Image.Image, max_side: int = 1120) -> Image.Image:
    w, h = img.size
    scale = min(1.0, max_side / float(max(w, h)))
    nw = max(28, int(round((w * scale) / 28.0)) * 28)
    nh = max(28, int(round((h * scale) / 28.0)) * 28)
    if (nw, nh) == (w, h):
        return img
    return img.resize((nw, nh), Image.Resampling.BICUBIC)


# ==============================================================================
# True mRoPE-Aligned GPU KV Snapshot Engine (`Qwen3-VL-4B-Instruct-4bit`)
# ==============================================================================

KVSnapshot = Tuple[List[Tuple[mx.array, mx.array, int]], List[int]]


class MropeQwenVLEngine:
    def __init__(self, model_id: str = "mlx-community/Qwen3-VL-4B-Instruct-4bit") -> None:
        if mx.metal.is_available():
            try:
                mx.set_wired_limit(mx.device_info()["max_recommended_working_set_size"])
            except Exception:
                pass
        t0 = time.perf_counter()
        self.model_id = model_id
        self.model, self.processor = load_vlm(model_id)
        self.tokenizer = self.processor.tokenizer

        self._eos_ids = set()
        if getattr(self.tokenizer, "eos_token_id", None) is not None:
            self._eos_ids.add(int(self.tokenizer.eos_token_id))
        for s in ("<|im_end|>", "<|endoftext|>"):
            try:
                tid = self.tokenizer.convert_tokens_to_ids(s)
                if isinstance(tid, int) and tid >= 0:
                    self._eos_ids.add(tid)
            except Exception:
                pass

        # Reusable live KV cache container for forward passes
        self._work_kv = mlx_cache.make_prompt_cache(self.model.language_model)

        # Warm Metal kernels once before timed runs
        dummy = Image.new("RGB", (560, 336), (240, 240, 240))
        _ = self.generate_with_prefix_snapshot(
            None,
            "<|im_start|>system\nWarmup.<|im_end|>\n<|im_start|>user\n",
            "<|vision_start|><|image_pad|><|vision_end|>Ping<|im_end|>\n<|im_start|>assistant\n",
            [dummy],
            max_tokens=2,
            stop_mode="newline",
            extend_snapshot=False,
        )
        print(f"[MropeQwenVL] Loaded & warmed {model_id} in {time.perf_counter() - t0:.2f}s", flush=True)

    def _reset_work_kv_empty(self) -> None:
        self._work_kv = mlx_cache.make_prompt_cache(self.model.language_model)

    def _restore_work_kv(self, snap: KVSnapshot, target_len: Optional[int] = None) -> int:
        layers_snap, tok_ids = snap
        use_len = len(tok_ids) if target_len is None else min(target_len, len(tok_ids))
        for idx_l, c in enumerate(self._work_kv):
            k_s, v_s, off_s = layers_snap[idx_l]
            actual_len = min(off_s, use_len)
            c.keys = k_s[..., :actual_len, :] if k_s.shape[2] != actual_len else k_s
            c.values = v_s[..., :actual_len, :] if v_s.shape[2] != actual_len else v_s
            c.offset = actual_len
        return use_len

    def _capture_snapshot_from_work_kv(self, tok_ids: List[int]) -> KVSnapshot:
        n = len(tok_ids)
        layers = [(mx.array(c.keys[..., :n, :]), mx.array(c.values[..., :n, :]), n) for c in self._work_kv]
        mx.eval([x[0] for x in layers] + [x[1] for x in layers])
        return layers, list(tok_ids)

    def build_system_snapshot(self, sys_prompt: str) -> KVSnapshot:
        sys_prefix_str = f"<|im_start|>system\n{sys_prompt}<|im_end|>\n"
        tok_ids = self.tokenizer.encode(sys_prefix_str, add_special_tokens=False)
        self._reset_work_kv_empty()
        arr_ids = mx.array([tok_ids], dtype=mx.int32)
        n = len(tok_ids)
        pos = mx.broadcast_to(mx.arange(n, dtype=mx.int32)[None, None, :], (3, 1, n))
        emb = self.model.language_model.model.embed_tokens(arr_ids)
        _ = self.model.language_model(arr_ids, cache=self._work_kv, inputs_embeds=emb, position_ids=pos)
        mx.eval([c.state for c in self._work_kv])
        return self._capture_snapshot_from_work_kv(tok_ids)

    def generate_with_prefix_snapshot(
        self,
        base_snap: Optional[KVSnapshot],
        pre_vision_str: str,
        vision_and_tail_str: str,
        images: List[Image.Image],
        max_tokens: int = 48,
        stop_mode: str = "eos",  # "eos" | "newline" | "json_brace" | "tool_call" | "backtick"
        extend_snapshot: bool = False,
    ) -> Tuple[str, float, float, int, int, Optional[KVSnapshot]]:
        """
        Executes genuine end-to-end ViT + mRoPE-aligned LLM prefill + greedy decode:
          - If `base_snap` is None (stateless official baseline): cold-prefills `pre_vision_str + vision_and_tail_str`.
          - If `base_snap` is provided: reuses exact token-ID prefix match from `base_snap`,
            incrementally prefills any new pre-vision text tokens (updating `new_snap` if `extend_snapshot=True`),
            then prefills `vision_and_tail_str` with `images` at `position_ids + pre_len`.
        Returns `(output_text, ttft_ms, total_ms, gen_bpe_tokens, cached_tokens, updated_snap)`.
        """
        t0 = time.perf_counter()
        updated_snap = base_snap

        if base_snap is None:
            self._reset_work_kv_empty()
            cached_tokens = 0
            full_prompt = pre_vision_str + vision_and_tail_str
            inp = prepare_inputs(self.processor, images=images, prompts=full_prompt, add_special_tokens=False)
            suf_ids = inp["input_ids"]
            feats = self.model.get_input_embeddings(suf_ids, inp["pixel_values"], image_grid_thw=inp["image_grid_thw"])
            pos_suf = feats.position_ids
        else:
            pre_ids = self.tokenizer.encode(pre_vision_str, add_special_tokens=False)
            prev_ids = base_snap[1]
            common = 0
            lim = min(len(prev_ids), len(pre_ids))
            while common < lim and prev_ids[common] == pre_ids[common]:
                common += 1

            self._restore_work_kv(base_snap, target_len=common)
            cached_tokens = common

            if extend_snapshot and len(pre_ids) > common:
                # Incrementally extend clean text prefix BEFORE `<|vision_start|>` and snapshot it!
                delta_list = pre_ids[common:]
                d_arr = mx.array([delta_list], dtype=mx.int32)
                d_len = len(delta_list)
                pos_d = mx.broadcast_to(
                    mx.arange(common, common + d_len, dtype=mx.int32)[None, None, :],
                    (3, 1, d_len),
                )
                emb_d = self.model.language_model.model.embed_tokens(d_arr)
                _ = self.model.language_model(d_arr, cache=self._work_kv, inputs_embeds=emb_d, position_ids=pos_d)
                mx.eval([c.state for c in self._work_kv])
                updated_snap = self._capture_snapshot_from_work_kv(pre_ids)
                pre_offset = len(pre_ids)
                suf_prompt = vision_and_tail_str
            else:
                # Keep `base_snap` fixed at `common` (e.g., System-Prompt KV) and prefill remaining text + vision together
                rem_text = self.tokenizer.decode(pre_ids[common:], skip_special_tokens=False) if len(pre_ids) > common else ""
                pre_offset = common
                suf_prompt = rem_text + vision_and_tail_str

            inp = prepare_inputs(self.processor, images=images, prompts=suf_prompt, add_special_tokens=False)
            suf_ids = inp["input_ids"]
            feats = self.model.get_input_embeddings(suf_ids, inp["pixel_values"], image_grid_thw=inp["image_grid_thw"])
            pos_suf = feats.position_ids + pre_offset

        out = self.model.language_model(
            suf_ids,
            cache=self._work_kv,
            inputs_embeds=feats.inputs_embeds,
            position_ids=pos_suf,
            visual_pos_masks=feats.visual_pos_masks,
            deepstack_visual_embeds=feats.deepstack_visual_embeds,
        )
        logits = out.logits if hasattr(out, "logits") else out
        tok0 = int(mx.argmax(logits[:, -1, :], axis=-1).item())
        ttft_ms = (time.perf_counter() - t0) * 1000.0

        gen_ids = [tok0]
        next_pos = int(pos_suf[0, 0, -1].item()) + 1

        for _ in range(max_tokens - 1):
            last_id = gen_ids[-1]
            if last_id in self._eos_ids:
                break
            cur_txt = self.tokenizer.decode(gen_ids, skip_special_tokens=True)
            if stop_mode == "newline" and "\n" in cur_txt:
                break
            if stop_mode == "json_brace" and cur_txt.count("{") >= 1 and cur_txt.count("}") >= cur_txt.count("{"):
                break
            if stop_mode == "tool_call" and "</tool_call>" in cur_txt:
                break
            if stop_mode == "backtick" and cur_txt.count("```") >= 2:
                break

            nxt_arr = mx.array([[last_id]], dtype=mx.int32)
            emb_step = self.model.language_model.model.embed_tokens(nxt_arr)
            pos_step = mx.full((3, 1, 1), next_pos, dtype=mx.int32)
            next_pos += 1
            o2 = self.model.language_model(nxt_arr, cache=self._work_kv, inputs_embeds=emb_step, position_ids=pos_step)
            lg2 = o2.logits if hasattr(o2, "logits") else o2
            gen_ids.append(int(mx.argmax(lg2[:, -1, :], axis=-1).item()))

        total_ms = (time.perf_counter() - t0) * 1000.0
        if mx.get_cache_memory() > 5 * (1024**3):
            mx.clear_cache()

        clean_ids = [tid for tid in gen_ids if tid not in self._eos_ids]
        txt = self.tokenizer.decode(clean_ids, skip_special_tokens=True).strip()
        return txt, round(ttft_ms, 2), round(total_ms, 2), max(1, len(clean_ids)), cached_tokens, updated_snap


# ==============================================================================
# PART 1: ScreenSpot-Pro FULL SPLIT (`N = 1,581` Across All 26 Desktop Suites)
# ==============================================================================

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


def check_screenspot_hit(
    xy: Optional[Tuple[float, float]], orig_w: int, orig_h: int, bbox: List[float]
) -> Tuple[bool, bool, Optional[List[float]]]:
    if xy is None:
        return False, False, None
    px = xy[0] / 1000.0 * orig_w
    py = xy[1] / 1000.0 * orig_h
    strict = (bbox[0] <= px <= bbox[2]) and (bbox[1] <= py <= bbox[3])
    pad = max(12.0, 0.008 * orig_w)
    relaxed = (bbox[0] - pad <= px <= bbox[2] + pad) and (bbox[1] - pad <= py <= bbox[3] + pad)
    return strict, relaxed, [round(px, 1), round(py, 1)]


def summarize_screenspot_arm(records: List[dict], key: str, harness_desc: str) -> dict:
    n = len(records)
    sh = sum(1 for r in records if r[key]["strict_hit"])
    rh = sum(1 for r in records if r[key]["relaxed_hit"])
    ttfts = [r[key]["ttft_ms"] for r in records]
    acts = [r[key]["action_ready_ms"] for r in records]
    toks = [r[key]["bpe_tokens"] for r in records]
    cacheds = [r[key].get("cached_tokens", 0) for r in records]

    by_suite = {}
    for s in sorted({r["suite"] for r in records}):
        sub = [r for r in records if r["suite"] == s]
        s_sh = sum(1 for r in sub if r[key]["strict_hit"])
        by_suite[s] = f"{s_sh}/{len(sub)} ({s_sh / len(sub) * 100:.1f}%)"

    by_group = {}
    for g in sorted({r.get("group", "") for r in records if r.get("group")}):
        sub = [r for r in records if r.get("group") == g]
        g_sh = sum(1 for r in sub if r[key]["strict_hit"])
        by_group[g] = f"{g_sh}/{len(sub)} ({g_sh / len(sub) * 100:.1f}%)"

    by_ui = {}
    for u in sorted({r.get("ui_type", "") for r in records if r.get("ui_type")}):
        sub = [r for r in records if r.get("ui_type") == u]
        u_sh = sum(1 for r in sub if r[key]["strict_hit"])
        by_ui[u] = f"{u_sh}/{len(sub)} ({u_sh / len(sub) * 100:.1f}%)"

    return {
        "harness": harness_desc,
        "samples": n,
        "strict_hit_count": f"{sh}/{n}",
        "strict_hit_pct": round(sh / max(1, n) * 100.0, 2),
        "relaxed_12px_hit_count": f"{rh}/{n}",
        "relaxed_12px_hit_pct": round(rh / max(1, n) * 100.0, 2),
        "by_group": by_group,
        "by_ui_type": by_ui,
        "by_suite": by_suite,
        "ttft_p50_ms": pct(ttfts, 0.50),
        "ttft_mean_ms": round(sum(ttfts) / max(1, len(ttfts)), 1),
        "action_ready_p50_ms": pct(acts, 0.50),
        "action_ready_mean_ms": round(sum(acts) / max(1, len(acts)), 1),
        "mean_bpe_tokens": round(sum(toks) / max(1, len(toks)), 1),
        "mean_cached_tokens": round(sum(cacheds) / max(1, len(cacheds)), 1),
    }


def run_screenspot_full_1581(engine: MropeQwenVLEngine, resume: bool = True, limit: int = 0) -> dict:
    manifest_path = SCREENSPOT_DIR / "full_1581.json"
    if not manifest_path.exists():
        raise FileNotFoundError(f"Missing {manifest_path} — run fetch_full_benchmarks.py first.")
    items = json.loads(manifest_path.read_text("utf-8"))
    if limit > 0:
        items = items[:limit]

    ckpt_path = OUT_DIR / "screenspot-pro-full-1581-ckpt.json"
    done_by_uid: Dict[str, dict] = {}
    if resume and ckpt_path.exists():
        try:
            prev = json.loads(ckpt_path.read_text("utf-8"))
            for r in prev.get("records", []):
                done_by_uid[r["uid"]] = r
            print(f"[ScreenSpot-1581] Resuming with {len(done_by_uid)}/{len(items)} completed tasks", flush=True)
        except Exception as exc:
            print(f"[ScreenSpot-1581] Warning reading checkpoint: {exc}", flush=True)

    tl_sys_snap = engine.build_system_snapshot(SCREENSPOT_TL_SYS)
    dp_sys_snap = engine.build_system_snapshot(SCREENSPOT_DP_SYS)

    records: List[dict] = []
    cur_suite = None
    session_step = 0
    tl_hist: List[str] = []
    dp_hist: List[str] = []
    dp_sess_snap = dp_sys_snap
    t0 = time.perf_counter()
    newly_evaluated = 0

    for idx, item in enumerate(items, 1):
        uid = item["uid"]
        suite = item["suite"]
        if suite != cur_suite or session_step >= 5:
            cur_suite = suite
            session_step = 0
            tl_hist = []
            dp_hist = []
            dp_sess_snap = dp_sys_snap

        session_step += 1

        if uid in done_by_uid:
            rec = done_by_uid[uid]
            records.append(rec)
            tl_hist.append(f"Step {session_step} ({item['instruction']}): {rec['turn_locked']['raw']}")
            dp_line = rec["duplex_stream"]["raw"].splitlines()[0] if rec["duplex_stream"]["raw"] else "idle"
            dp_hist.append(f"Step {session_step}: {dp_line}")
            dp_sess_snap = dp_sys_snap  # cleanly re-extends on first non-cached item in session
            continue

        img_path = SCREENSPOT_DIR / "images" / item["img_filename"]
        orig_img = Image.open(img_path).convert("RGB")
        orig_w, orig_h = orig_img.size
        resized_img = resize_for_qwen_vl(orig_img, max_side=1120)
        bbox = item["bbox"]

        # 1. Official Stateless Qwen `<tool_call>` (fresh KV per screenshot)
        off_pre = f"<|im_start|>system\n{OFFICIAL_QWEN_TOOLCALL_SYS}<|im_end|>\n<|im_start|>user\n"
        off_suf = (
            f"<|vision_start|><|image_pad|><|vision_end|>Please click on the UI element for: "
            f"{item['instruction']}<|im_end|>\n<|im_start|>assistant\n"
        )
        off_out, off_ttft, off_ms, off_tok, off_c, _ = engine.generate_with_prefix_snapshot(
            None,
            off_pre,
            off_suf,
            [resized_img],
            max_tokens=56,
            stop_mode="tool_call",
            extend_snapshot=False,
        )
        off_strict, off_rel, off_px = check_screenspot_hit(parse_xy_1000(off_out, "json"), orig_w, orig_h, bbox)

        # 2. Turn-Locked JSON (5-step session reusing System-Prompt KV snapshot)
        tl_pre = f"<|im_start|>system\n{SCREENSPOT_TL_SYS}<|im_end|>\n<|im_start|>user\n"
        tl_hist_txt = ("\n".join(tl_hist) + "\n") if tl_hist else ""
        tl_suf = (
            f"<|vision_start|><|image_pad|><|vision_end|>{tl_hist_txt}"
            f"Target instruction: {item['instruction']}\nOutput JSON tool call:<|im_end|>\n<|im_start|>assistant\n"
        )
        tl_out, tl_ttft, tl_ms, tl_tok, tl_c, _ = engine.generate_with_prefix_snapshot(
            tl_sys_snap,
            tl_pre,
            tl_suf,
            [resized_img],
            max_tokens=42,
            stop_mode="json_brace",
            extend_snapshot=False,
        )
        tl_strict, tl_rel, tl_px = check_screenspot_hit(parse_xy_1000(tl_out, "json"), orig_w, orig_h, bbox)
        tl_hist.append(f"Step {session_step} ({item['instruction']}): {tl_out}")

        # 3. Full-Duplex Stream DSL (incremental clean text prefix KV BEFORE `<|vision_start|>` + `\n` dispatch)
        dp_hist_block = ("\n".join(dp_hist) + "\n") if dp_hist else ""
        dp_pre = f"<|im_start|>system\n{SCREENSPOT_DP_SYS}<|im_end|>\n<|im_start|>user\n{dp_hist_block}"
        dp_suf = (
            f"<|vision_start|><|image_pad|><|vision_end|>"
            f"Target: {item['instruction']}\nEmit single-line DSL:<|im_end|>\n<|im_start|>assistant\n"
        )
        dp_out, dp_ttft, dp_ms, dp_tok, dp_c, dp_sess_snap_next = engine.generate_with_prefix_snapshot(
            dp_sess_snap,
            dp_pre,
            dp_suf,
            [resized_img],
            max_tokens=14,
            stop_mode="newline",
            extend_snapshot=True,
        )
        if dp_sess_snap_next is not None:
            dp_sess_snap = dp_sess_snap_next
        dp_line = dp_out.splitlines()[0] if dp_out else "idle"
        dp_strict, dp_rel, dp_px = check_screenspot_hit(parse_xy_1000(dp_line, "dsl"), orig_w, orig_h, bbox)
        dp_hist.append(f"Step {session_step}: {dp_line}")

        rec = {
            "uid": uid,
            "id": item.get("id", uid),
            "suite": suite,
            "group": item.get("group", ""),
            "platform": item.get("platform", ""),
            "ui_type": item.get("ui_type", ""),
            "img_size": [orig_w, orig_h],
            "bbox": bbox,
            "instruction": item["instruction"],
            "official_qwen_toolcall": {
                "strict_hit": off_strict,
                "relaxed_hit": off_rel,
                "pred_px": off_px,
                "raw": off_out,
                "ttft_ms": off_ttft,
                "action_ready_ms": off_ms,
                "bpe_tokens": off_tok,
                "cached_tokens": off_c,
            },
            "turn_locked": {
                "strict_hit": tl_strict,
                "relaxed_hit": tl_rel,
                "pred_px": tl_px,
                "raw": tl_out,
                "ttft_ms": tl_ttft,
                "action_ready_ms": tl_ms,
                "bpe_tokens": tl_tok,
                "cached_tokens": tl_c,
            },
            "duplex_stream": {
                "strict_hit": dp_strict,
                "relaxed_hit": dp_rel,
                "pred_px": dp_px,
                "raw": dp_line,
                "ttft_ms": dp_ttft,
                "action_ready_ms": dp_ms,
                "bpe_tokens": dp_tok,
                "cached_tokens": dp_c,
            },
        }
        records.append(rec)
        newly_evaluated += 1

        if newly_evaluated % 25 == 0 or idx == len(items):
            atomic_write_json(ckpt_path, {"completed": len(records), "total": len(items), "records": records})
            off_s = sum(1 for r in records if r["official_qwen_toolcall"]["strict_hit"])
            tl_s = sum(1 for r in records if r["turn_locked"]["strict_hit"])
            dp_s = sum(1 for r in records if r["duplex_stream"]["strict_hit"])
            off_r = sum(1 for r in records if r["official_qwen_toolcall"]["relaxed_hit"])
            tl_r = sum(1 for r in records if r["turn_locked"]["relaxed_hit"])
            dp_r = sum(1 for r in records if r["duplex_stream"]["relaxed_hit"])
            n_cur = len(records)
            print(
                f"[ScreenSpot-1581 {n_cur:4d}/{len(items)} | {time.perf_counter()-t0:.0f}s] "
                f"Strict: Off={off_s/n_cur*100:.1f}% TL={tl_s/n_cur*100:.1f}% Dup={dp_s/n_cur*100:.1f}% | "
                f"12px: Off={off_r/n_cur*100:.1f}% TL={tl_r/n_cur*100:.1f}% Dup={dp_r/n_cur*100:.1f}% | "
                f"ActP50: Off={pct([r['official_qwen_toolcall']['action_ready_ms'] for r in records],0.5)}ms "
                f"TL={pct([r['turn_locked']['action_ready_ms'] for r in records],0.5)}ms "
                f"Dup={pct([r['duplex_stream']['action_ready_ms'] for r in records],0.5)}ms | "
                f"Mac={read_mac_telemetry()['loadavg']}",
                flush=True,
            )

    return {
        "citation": "Li et al., ScreenSpot-Pro (arXiv:2504.07981, 2025) — Full Official Split (1,581 Tasks, 26 Apps)",
        "official_qwen_toolcall": summarize_screenspot_arm(
            records, "official_qwen_toolcall", "Official Qwen `<tool_call>` Stateless Computer-Use Grounding"
        ),
        "turn_locked_json": summarize_screenspot_arm(
            records, "turn_locked", "Turn-Locked JSON (5-Step Session + GPU Sys-KV)"
        ),
        "openskydive_duplex": summarize_screenspot_arm(
            records, "duplex_stream", "OpenSkydive Full-Duplex Stream DSL (Append-Only Prefix KV + Inline `\\n`)"
        ),
        "published_paper_baselines_li2025": {
            "SeeClick_7_6B": 1.1,
            "Qwen2_VL_7B": 1.6,
            "OS_Atlas_4B": 3.7,
            "ShowUI_2B": 7.7,
            "OS_Atlas_7B": 18.9,
            "Qwen2_5_VL_3B": 25.9,
            "Qwen2_5_VL_7B": 27.6,
        },
        "records": records,
    }


# ==============================================================================
# PART 2: REAL Bench v2 FULL SPLIT (`N = 121` Across All 11 WebClone Apps)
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

OFFICIAL_DEMOAGENT_SYS = """You are an UI Assistant, your goal is to help the user perform tasks using a web browser. You have access to a web browser that both you and the user can see, and with which only you can interact via specific commands.
Review the instructions from the user, the current state of the page and all other information to find the best possible next action to accomplish your goal. Your answer will be interpreted and executed by a program, make sure to follow the formatting instructions."""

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


def parse_browsergym_bid_action(raw: str) -> Dict[str, Any]:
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
                x, y = (float(coord[0]), float(coord[1])) if len(coord) >= 2 else (500.0, 500.0)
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
    bg_page.goto(base_url.rstrip("/") + "/finish", wait_until="networkidle", timeout=20000)
    raw_json = bg_page.wait_pre_text(timeout=10000)
    env_state = json.loads(raw_json)
    compat_payload = dict(env_state)
    if "env_state" not in compat_payload:
        compat_payload["env_state"] = env_state

    script_path = AGISDK_V2_DIR / "eval_scripts" / eval_script_name
    if not script_path.exists() or script_path.stat().st_size == 0:
        return False, "EMPTY_UPSTREAM_VERIFIER"

    with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False, encoding="utf-8") as tf:
        json.dump(compat_payload, tf)
        tmp_name = tf.name
    try:
        proc = subprocess.run(
            [sys.executable, str(script_path), tmp_name],
            capture_output=True,
            text=True,
            timeout=20,
        )
        out = proc.stdout.strip()
        return ("SUCCESS" in out.upper()), out
    finally:
        try:
            os.unlink(tmp_name)
        except Exception:
            pass


def run_single_real_arm(
    browser: Any,
    task_cfg: dict,
    engine: MropeQwenVLEngine,
    sys_snap: KVSnapshot,
    arm: str,  # "demoagent" | "json" | "dsl"
    max_steps: int = 10,
) -> dict:
    tid = task_cfg["id"]
    goal = task_cfg["goal"]
    base_url = canonicalize_real_url(task_cfg["website"]["url"])
    eval_script = task_cfg["evals"][0]["script"]

    last_exc: Optional[Exception] = None
    for attempt in range(2):
        ctx = browser.new_context(viewport={"width": 1280, "height": 800})
        page = ctx.new_page()
        bg_page = ctx.new_page()
        t_ep0 = time.perf_counter()
        try:
            bg_page.goto(f"{base_url}/config?run_id=0&task_id=v2.{tid}&latency=0", wait_until="networkidle", timeout=25000)
            bg_page.goto(f"{base_url}/finish", wait_until="networkidle", timeout=20000)
            page.bring_to_front()
            page.goto(base_url, wait_until="networkidle", timeout=25000)
            time.sleep(0.30)

            ttfts: List[float] = []
            step_ms_list: List[float] = []
            total_tok = 0
            steps_run = 0
            trace: List[str] = []

            if arm == "demoagent":
                action_history: List[str] = []
                last_error = ""
                pre_str = f"<|im_start|>system\n{OFFICIAL_DEMOAGENT_SYS}<|im_end|>\n<|im_start|>user\n"
                for step_i in range(1, max_steps + 1):
                    steps_run = step_i
                    axtree_txt = page.evaluate(BROWSERGYM_AXTREE_JS)
                    jpg_bytes = page.screenshot(type="jpeg", quality=82)
                    pil_img = Image.open(io.BytesIO(jpg_bytes)).convert("RGB").resize((896, 560), Image.Resampling.BICUBIC)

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
                    suf_str = f"<|vision_start|><|image_pad|><|vision_end|>{user_prompt}<|im_end|>\n<|im_start|>assistant\n"
                    out_txt, ttft, step_ms, n_tok, _c, _ = engine.generate_with_prefix_snapshot(
                        sys_snap,
                        pre_str,
                        suf_str,
                        [pil_img],
                        max_tokens=112,
                        stop_mode="backtick",
                        extend_snapshot=False,
                    )
                    ttfts.append(ttft)
                    step_ms_list.append(step_ms)
                    total_tok += n_tok
                    action_history.append(out_txt.strip())
                    trace.append(out_txt.splitlines()[0] if out_txt else "")

                    act = parse_browsergym_bid_action(out_txt)
                    if act["kind"] == "done":
                        break
                    err = exec_browsergym_action(page, act)
                    last_error = err or ""
                    time.sleep(0.35)
                    try:
                        page.wait_for_load_state("domcontentloaded", timeout=3000)
                    except Exception:
                        pass

            elif arm == "json":
                history_lines: List[str] = [f"Task Goal: {goal}"]
                pre_str = f"<|im_start|>system\n{REAL_TL_SYS}<|im_end|>\n<|im_start|>user\n"
                for step_i in range(1, max_steps + 1):
                    steps_run = step_i
                    ui_map = page.evaluate(EXTRACT_UI_MAP_JS)
                    jpg_bytes = page.screenshot(type="jpeg", quality=82)
                    pil_img = Image.open(io.BytesIO(jpg_bytes)).convert("RGB").resize((896, 560), Image.Resampling.BICUBIC)

                    prefix_txt = "\n".join(history_lines)
                    tail_txt = f"{prefix_txt}\nCurrent URL: {page.url}\nInteractive UI Map:\n{ui_map}\nOutput JSON tool call:"
                    suf_str = f"<|vision_start|><|image_pad|><|vision_end|>{tail_txt}<|im_end|>\n<|im_start|>assistant\n"
                    out_txt, ttft, step_ms, n_tok, _c, _ = engine.generate_with_prefix_snapshot(
                        sys_snap,
                        pre_str,
                        suf_str,
                        [pil_img],
                        max_tokens=64,
                        stop_mode="json_brace",
                        extend_snapshot=False,
                    )
                    ttfts.append(ttft)
                    step_ms_list.append(step_ms)
                    total_tok += n_tok
                    trace.append(out_txt.splitlines()[0] if out_txt else "")

                    act = parse_real_action(out_txt, "json")
                    if act["kind"] == "done":
                        break
                    execute_browser_action(page, act)
                    history_lines.append(f"Turn {step_i} JSON: {out_txt}")
                    time.sleep(0.40)
                    try:
                        page.wait_for_load_state("domcontentloaded", timeout=3000)
                    except Exception:
                        pass

            else:  # arm == "dsl" (Full-Duplex Stream)
                history_lines = [f"Task Goal: {goal}"]
                sess_snap = sys_snap
                for step_i in range(1, max_steps + 1):
                    steps_run = step_i
                    ui_map = page.evaluate(EXTRACT_UI_MAP_JS)
                    jpg_bytes = page.screenshot(type="jpeg", quality=82)
                    pil_img = Image.open(io.BytesIO(jpg_bytes)).convert("RGB").resize((896, 560), Image.Resampling.BICUBIC)

                    hist_block = "\n".join(history_lines) + "\n"
                    pre_str = f"<|im_start|>system\n{REAL_DP_SYS}<|im_end|>\n<|im_start|>user\n{hist_block}"
                    suf_str = (
                        f"<|vision_start|><|image_pad|><|vision_end|>"
                        f"Live URL: {page.url}\nInteractive UI Map:\n{ui_map}\nEmit next single-line DSL action:"
                        f"<|im_end|>\n<|im_start|>assistant\n"
                    )
                    out_txt, ttft, step_ms, n_tok, _c, sess_snap_next = engine.generate_with_prefix_snapshot(
                        sess_snap,
                        pre_str,
                        suf_str,
                        [pil_img],
                        max_tokens=28,
                        stop_mode="newline",
                        extend_snapshot=True,
                    )
                    if sess_snap_next is not None:
                        sess_snap = sess_snap_next
                    ttfts.append(ttft)
                    step_ms_list.append(step_ms)
                    total_tok += n_tok
                    line0 = out_txt.splitlines()[0] if out_txt else ""
                    trace.append(line0)

                    act = parse_real_action(line0, "dsl")
                    if act["kind"] == "done":
                        break
                    desc = execute_browser_action(page, act)
                    history_lines.append(f"Step {step_i}: {desc}")
                    time.sleep(0.18)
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
            last_exc = exc
            time.sleep(1.5)
        finally:
            try:
                ctx.close()
            except Exception:
                pass

    return {
        "task_id": f"v2.{tid}",
        "website": task_cfg["website"]["id"],
        "goal": goal,
        "passed": False,
        "verifier_output": f"ERROR: {last_exc}",
        "steps": 0,
        "episode_wall_s": 0.0,
        "ttft_p50_ms": 0.0,
        "step_action_p50_ms": 0.0,
        "ttfts_ms": [],
        "step_ms": [],
        "bpe_tokens": 0,
        "trace": [],
    }


def summarize_real_arm(runs: List[dict], harness_desc: str) -> dict:
    n = len(runs)
    p = sum(1 for r in runs if r["passed"])
    valid_runs = [r for r in runs if r.get("verifier_output") != "EMPTY_UPSTREAM_VERIFIER"]
    n_valid = len(valid_runs)
    p_valid = sum(1 for r in valid_runs if r["passed"])
    ttfts = [x for r in runs for x in r.get("ttfts_ms", [])]
    steps_ms = [x for r in runs for x in r.get("step_ms", [])]
    walls = [r["episode_wall_s"] for r in runs if r["episode_wall_s"] > 0]
    toks = [r["bpe_tokens"] for r in runs if r["steps"] > 0]
    by_site = {}
    for s in sorted({r["website"] for r in runs}):
        sub = [r for r in runs if r["website"] == s]
        sp = sum(1 for r in sub if r["passed"])
        by_site[s] = f"{sp}/{len(sub)} ({sp / len(sub) * 100:.1f}%)"
    return {
        "harness": harness_desc,
        "tasks": n,
        "passed_count": f"{p}/{n}",
        "pass_rate_pct": round(p / max(1, n) * 100.0, 2),
        "valid_verifier_tasks": n_valid,
        "valid_passed_count": f"{p_valid}/{n_valid}",
        "valid_pass_rate_pct": round(p_valid / max(1, n_valid) * 100.0, 2),
        "by_website": by_site,
        "ttft_p50_ms": pct(ttfts, 0.50),
        "ttft_mean_ms": round(sum(ttfts) / max(1, len(ttfts)), 1) if ttfts else 0.0,
        "step_action_p50_ms": pct(steps_ms, 0.50),
        "step_action_mean_ms": round(sum(steps_ms) / max(1, len(steps_ms)), 1) if steps_ms else 0.0,
        "mean_episode_wall_s": round(sum(walls) / max(1, len(walls)), 2) if walls else 0.0,
        "mean_bpe_tokens_per_episode": round(sum(toks) / max(1, len(toks)), 1) if toks else 0.0,
    }


def run_real_v2_full_121(engine: MropeQwenVLEngine, resume: bool = True, limit: int = 0) -> dict:
    all_task_files = sorted((AGISDK_V2_DIR / "tasks").glob("*.json"))
    if limit > 0:
        all_task_files = all_task_files[:limit]

    ckpt_path = OUT_DIR / "real-v2-full-121-ckpt.json"
    done_by_tid: Dict[str, Dict[str, dict]] = {}
    if resume and ckpt_path.exists():
        try:
            prev = json.loads(ckpt_path.read_text("utf-8"))
            done_by_tid = prev.get("completed_tasks", {})
            print(f"[REAL-v2-121] Resuming with {len(done_by_tid)}/{len(all_task_files)} completed tasks", flush=True)
        except Exception as exc:
            print(f"[REAL-v2-121] Warning reading checkpoint: {exc}", flush=True)

    demo_sys_snap = engine.build_system_snapshot(OFFICIAL_DEMOAGENT_SYS)
    tl_sys_snap = engine.build_system_snapshot(REAL_TL_SYS)
    dp_sys_snap = engine.build_system_snapshot(REAL_DP_SYS)

    t0 = time.perf_counter()
    with PlaywrightBridge() as browser:
        for idx, tf in enumerate(all_task_files, 1):
            cfg = json.loads(tf.read_text("utf-8"))
            tid = cfg["id"]
            if tid in done_by_tid:
                continue

            r_demo = run_single_real_arm(browser, cfg, engine, demo_sys_snap, arm="demoagent", max_steps=10)
            r_tl = run_single_real_arm(browser, cfg, engine, tl_sys_snap, arm="json", max_steps=10)
            r_dp = run_single_real_arm(browser, cfg, engine, dp_sys_snap, arm="dsl", max_steps=10)

            done_by_tid[tid] = {
                "official_browsergym_demoagent": r_demo,
                "turn_locked_json": r_tl,
                "openskydive_duplex": r_dp,
            }
            atomic_write_json(
                ckpt_path,
                {
                    "completed": len(done_by_tid),
                    "total": len(all_task_files),
                    "completed_tasks": done_by_tid,
                },
            )

            n_done = len(done_by_tid)
            p_demo = sum(1 for v in done_by_tid.values() if v["official_browsergym_demoagent"]["passed"])
            p_tl = sum(1 for v in done_by_tid.values() if v["turn_locked_json"]["passed"])
            p_dp = sum(1 for v in done_by_tid.values() if v["openskydive_duplex"]["passed"])
            print(
                f"[REAL-v2 {n_done:3d}/{len(all_task_files)} | {time.perf_counter()-t0:.0f}s] v2.{tid:15s} | "
                f"Demo={'PASS' if r_demo['passed'] else 'FAIL'} ({r_demo['episode_wall_s']}s) "
                f"TL={'PASS' if r_tl['passed'] else 'FAIL'} ({r_tl['episode_wall_s']}s) "
                f"Dup={'PASS' if r_dp['passed'] else 'FAIL'} ({r_dp['episode_wall_s']}s) || "
                f"Cumul: Demo={p_demo}/{n_done} ({p_demo/n_done*100:.1f}%) "
                f"TL={p_tl}/{n_done} ({p_tl/n_done*100:.1f}%) "
                f"Dup={p_dp}/{n_done} ({p_dp/n_done*100:.1f}%) | Mac={read_mac_telemetry()['loadavg']}",
                flush=True,
            )

    ordered_ids = [json.loads(tf.read_text("utf-8"))["id"] for tf in all_task_files]
    demo_runs = [done_by_tid[tid]["official_browsergym_demoagent"] for tid in ordered_ids]
    tl_runs = [done_by_tid[tid]["turn_locked_json"] for tid in ordered_ids]
    dp_runs = [done_by_tid[tid]["openskydive_duplex"] for tid in ordered_ids]

    return {
        "citation": "Garg et al., REAL: Benchmarking Autonomous Agents on Deterministic Simulations of Real Websites (arXiv:2504.11543, 2025) — Full v2 Split (121 Tasks, 11 Web Apps)",
        "official_browsergym_demoagent": summarize_real_arm(
            demo_runs, "Official agisdk BrowserGym DemoAgent (`basic_agent.py`: AXTree [bid] + Screenshot + CoT)"
        ),
        "turn_locked_json": summarize_real_arm(
            tl_runs, "Turn-Locked JSON (GPU Sys-KV + Rolling Multi-Turn History)"
        ),
        "openskydive_duplex": summarize_real_arm(
            dp_runs, "OpenSkydive Full-Duplex Stream DSL (Append-Only Prefix KV + Inline `\\n`)"
        ),
        "published_paper_baselines_garg2025": {
            "Llama_3_1_8B_DemoAgent": 1.79,
            "Qwen2_5_VL_32B_DemoAgent": 2.68,
            "OpenAI_CUA": 7.14,
            "Gemma_3_27B_DemoAgent": 9.82,
            "Llama_3_3_70B_DemoAgent": 10.71,
            "GPT_4o_DemoAgent": 14.29,
        },
        "per_task": {
            "official_browsergym_demoagent": demo_runs,
            "turn_locked_json": tl_runs,
            "openskydive_duplex": dp_runs,
        },
    }


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--only", choices=["all", "screenspot", "real"], default="all")
    ap.add_argument("--no-resume", action="store_true")
    ap.add_argument("--screenspot-limit", type=int, default=0)
    ap.add_argument("--real-limit", type=int, default=0)
    args = ap.parse_args()

    OUT_DIR.mkdir(parents=True, exist_ok=True)
    t0 = time.perf_counter()
    engine = MropeQwenVLEngine("mlx-community/Qwen3-VL-4B-Instruct-4bit")

    out_path = OUT_DIR / "full-external-gui-web-results.json"
    merged: Dict[str, Any] = {}
    if out_path.exists():
        try:
            merged = json.loads(out_path.read_text("utf-8"))
        except Exception:
            merged = {}

    merged["timestamp"] = datetime.datetime.now(datetime.timezone.utc).isoformat()
    merged["model"] = engine.model_id

    if args.only in ("all", "screenspot"):
        ss = run_screenspot_full_1581(engine, resume=not args.no_resume, limit=args.screenspot_limit)
        merged["screenspot_pro_full_1581"] = {k: v for k, v in ss.items() if k != "records"}
        merged["screenspot_records_count"] = len(ss["records"])
        merged["mac_telemetry_after_screenspot"] = read_mac_telemetry()
        atomic_write_json(out_path, merged)

    if args.only in ("all", "real"):
        real = run_real_v2_full_121(engine, resume=not args.no_resume, limit=args.real_limit)
        merged["real_bench_v2_full_121"] = {k: v for k, v in real.items() if k != "per_task"}
        merged["real_bench_per_task"] = real["per_task"]
        merged["mac_telemetry_after_real"] = read_mac_telemetry()
        atomic_write_json(out_path, merged)

    merged["wall_time_last_run_s"] = round(time.perf_counter() - t0, 1)
    atomic_write_json(out_path, merged)
    print("\n=== FULL-SPLIT EXTERNAL BENCHMARK SUMMARY ===")
    print(
        json.dumps(
            {
                k: merged.get(k)
                for k in (
                    "model",
                    "wall_time_last_run_s",
                    "mac_telemetry_after_screenspot",
                    "mac_telemetry_after_real",
                    "screenspot_pro_full_1581",
                    "real_bench_v2_full_121",
                )
                if k in merged
            },
            indent=2,
        ),
        flush=True,
    )


if __name__ == "__main__":
    main()
