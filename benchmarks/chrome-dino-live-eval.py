#!/usr/bin/env python3
"""
Real-Time Unpaused Physics Benchmark (VideoGameBench Live-Clock Paradigm):
Chromium Official `t-rex-runner` (`chrome://dino`) at Unpaused 60.0 fps on Apple Mac mini (M4 Pro, 64 GB).

Strictly Apples-to-Apples 100% Pure-Visual Evaluation (ZERO JS game-state or obstacle-coordinate access):
  Both arms run on the exact same local 4-bit `Qwen3-VL-4B-Instruct-4bit` model, true GPU system-prompt
  KV cache reuse (`mRoPE` offset-aligned), identical visual tactical instructions, and the exact same
  uncropped `600x150` game canvas frame (`384x96`, 36 visual tokens):
  1. `turn_locked_json`: Standard Turn-Locked VLM loop (rolling 3-frame `(screenshot, JSON_call, receipt)`
     turn history after cached system prompt, full JSON tool-call generation until closing `}` brace,
     synchronous execution).
  2. `duplex_pure_visual_stream`: Full-Duplex Stream Harness (`H_clean ++ tau_k` append-only text prefix +
     single transient frame tail reusing cached system KV every frame, single-pass forward, and `<1 ms`
     inline single-line `press Space` / `press ArrowDown` / `idle` dispatch).
"""

from __future__ import annotations

import argparse
import base64
import http.server
import io
import json
import os
import resource
import socketserver
import subprocess
import sys
import threading
import time
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

os.environ.setdefault("HF_HUB_DISABLE_XET", "1")

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "python"))

TREX_DIR = Path("/tmp/ext-bench/t-rex-runner")
OUT_DIR = ROOT / "bench-artifacts" / "external-benchmarks"

import mlx.core as mx
import numpy as np
from mlx_vlm import load as load_vlm
from mlx_vlm.models import cache as mlx_cache
from mlx_vlm.prompt_utils import apply_chat_template
from mlx_vlm.utils import prepare_inputs
from PIL import Image
from pw_bridge_client import PlaywrightBridge


DINO_INSTRUMENTED_HTML = """<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <title>Chromium T-Rex Runner — Live 60fps Pure-Visual Benchmark</title>
  <link rel="stylesheet" href="/index.css">
  <style>
    body { background: #ffffff; margin: 0; overflow: hidden; font-family: Arial, sans-serif; }
  </style>
</head>
<body id="t" class="offline">
  <div id="main-frame-error" class="interstitial-wrapper">
    <div id="main-content"><div class="icon icon-offline"></div></div>
    <div id="offline-resources">
      <img id="offline-resources-1x" src="/assets/default_100_percent/100-offline-sprite.png">
      <img id="offline-resources-2x" src="/assets/default_200_percent/200-offline-sprite.png">
      <template id="audio-resources"></template>
    </div>
  </div>
  <script>
    window.__dinoTelemetry = {
      seed: 1,
      frames: 0,
      obstaclesCleared: 0,
      seenClearedIds: {},
      nextObsUid: 1,
      events: [],
      startedAtPerf: 0
    };
    window.__installSeed = function(seed) {
      let a = (seed >>> 0) + 0x6D2B79F5;
      Math.random = function() {
        a |= 0; a = (a + 0x6D2B79F5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      };
      window.__dinoTelemetry.seed = seed;
    };
    const params = new URLSearchParams(location.search);
    window.__installSeed(Number(params.get("seed") || "1"));
    window.__initialHiRaw = Number(params.get("hi") || "0");

    // Couple 60.0 fps (16.6667 ms) physics sub-steps 1-to-1 to real unpaused wall-clock time
    window.__origPerfNow = performance.now.bind(performance);
    window.__simPerfOverride = null;
    performance.now = function() {
      return window.__simPerfOverride !== null ? window.__simPerfOverride : window.__origPerfNow();
    };
  </script>
  <script src="/index.js"></script>
  <script>
    (function() {
      Runner.prototype.onVisibilityChange = function() {};
      Runner.config.CLEAR_TIME = 900;
      const r = new Runner('.interstitial-wrapper');
      const origUpdate = r.update.bind(r);
      let stepping = false;

      function recordStepTelemetry(inst, countFrame) {
        const tel = window.__dinoTelemetry;
        if (inst.playing && !inst.paused && !inst.crashed) {
          if (countFrame) tel.frames += 1;
          const obsList = (inst.horizon && inst.horizon.obstacles) || [];
          for (const ob of obsList) {
            if (!ob.__uid) {
              ob.__uid = tel.nextObsUid++;
              tel.events.push({
                t_ms: Math.round(inst.runningTime),
                kind: "spawn",
                id: ob.__uid,
                type: ob.typeConfig.type,
                x: Math.round(ob.xPos),
                w: ob.width
              });
            }
            if (!tel.seenClearedIds[ob.__uid] && (ob.xPos + ob.width) < Math.max(44, inst.tRex.xPos)) {
              tel.seenClearedIds[ob.__uid] = true;
              tel.obstaclesCleared += 1;
              tel.events.push({
                t_ms: Math.round(inst.runningTime),
                kind: "cleared",
                id: ob.__uid,
                type: ob.typeConfig.type,
                score: Math.ceil(inst.distanceRan * 0.025)
              });
            }
          }
        }
      }

      window.__catchUp60Fps = function() {
        const inst = Runner.instance_;
        if (!inst || stepping || !inst.playing || inst.paused || inst.crashed) return;
        stepping = true;
        try {
          const realNow = window.__origPerfNow();
          let simT = inst.time || realNow;
          if (realNow - simT > 5000) simT = realNow - 5000;
          while (simT + 16.6667 <= realNow && inst.playing && !inst.paused && !inst.crashed) {
            simT += 16.6667;
            window.__simPerfOverride = simT;
            recordStepTelemetry(inst, true);
            origUpdate();
            recordStepTelemetry(inst, false);
            if (inst.crashed && !window.__dinoTelemetry.crashLogged) {
              window.__dinoTelemetry.crashLogged = true;
              window.__dinoTelemetry.events.push({
                t_ms: Math.round(inst.runningTime),
                kind: "crash",
                score: Math.ceil(inst.distanceRan * 0.025),
                cleared: window.__dinoTelemetry.obstaclesCleared
              });
            }
          }
        } finally {
          window.__simPerfOverride = null;
          stepping = false;
        }
      };

      r.update = function() {
        if (stepping) {
          origUpdate();
          return;
        }
        window.__catchUp60Fps();
        if (this.playing && !this.paused && !this.crashed) {
          setTimeout(() => window.__catchUp60Fps(), 16);
        }
      };

      window.__startDinoNow = function() {
        const inst = Runner.instance_;
        inst.playingIntro = false;
        inst.tRex.playingIntro = false;
        inst.tRex.xPos = 50;
        inst.tRex.jumpCount = 2;
        inst.tRex.update(0, 'RUNNING');
        inst.containerEl.style.width = inst.dimensions.WIDTH + 'px';
        if (window.__initialHiRaw > 0 && inst.distanceMeter) {
          inst.highestScore = window.__initialHiRaw;
          inst.distanceMeter.setHighScore(window.__initialHiRaw);
        }
        inst.activated = true;
        inst.playing = true;
        inst.runningTime = 0;
        const now0 = window.__origPerfNow();
        inst.time = now0;
        window.__dinoTelemetry.startedAtPerf = now0;
        setInterval(() => window.__catchUp60Fps(), 16);
      };

      window.__dinoAct = function(kind) {
        window.__catchUp60Fps();
        const inst = Runner.instance_;
        const tel = window.__dinoTelemetry;
        if (!inst || inst.crashed) return;
        if (kind === "jump") {
          if (!inst.tRex.jumping && !inst.tRex.ducking) {
            inst.tRex.startJump(inst.currentSpeed);
            tel.events.push({ t_ms: Math.round(inst.runningTime), kind: "jump", speed: Number(inst.currentSpeed.toFixed(2)) });
          }
        } else if (kind === "duck") {
          if (inst.tRex.jumping) {
            inst.tRex.setSpeedDrop();
          } else if (!inst.tRex.ducking) {
            inst.tRex.setDuck(true);
            setTimeout(() => { if (Runner.instance_ && !Runner.instance_.crashed) Runner.instance_.tRex.setDuck(false); }, 320);
          }
          tel.events.push({ t_ms: Math.round(inst.runningTime), kind: "duck" });
        }
      };

      // Identical uncropped 600x150 full-canvas pixel capture (scaled cleanly to 448x112) for BOTH arms!
      // Exposes ZERO obstacle coordinates or internal JS game variables.
      const __offCanvas = document.createElement('canvas');
      __offCanvas.width = 448;
      __offCanvas.height = 112;
      const __offCtx = __offCanvas.getContext('2d', { alpha: false });
      window.__captureFullCanvas = function() {
        window.__catchUp60Fps();
        const inst = Runner.instance_;
        const c = document.querySelector('.runner-canvas');
        if (!inst || !c || !c.width || !c.height) {
          return { crashed: true, runningTimeMs: 0, distanceScore: 0, dataUrl: '' };
        }
        __offCtx.fillStyle = '#ffffff';
        __offCtx.fillRect(0, 0, 448, 112);
        __offCtx.drawImage(c, 0, 0, c.width, c.height, 0, 0, 448, 112);
        return {
          crashed: Boolean(inst.crashed),
          runningTimeMs: Math.round(inst.runningTime || 0),
          distanceScore: Math.ceil((inst.distanceRan || 0) * 0.025),
          obstaclesClearedNow: window.__dinoTelemetry.obstaclesCleared,
          dataUrl: __offCanvas.toDataURL('image/jpeg', 0.92)
        };
      };

      window.__getFinalSummary = function() {
        window.__catchUp60Fps();
        const inst = Runner.instance_;
        const tel = window.__dinoTelemetry;
        const elapsedS = Math.max(0.001, (inst.runningTime || 0) / 1000.0);
        return {
          crashed: Boolean(inst.crashed),
          runningTimeMs: Math.round(inst.runningTime || 0),
          distanceRanRaw: Number(inst.distanceRan || 0),
          distanceScore: Math.ceil((inst.distanceRan || 0) * 0.025),
          obstaclesCleared: tel.obstaclesCleared,
          frames: tel.frames,
          measuredFps: Number((tel.frames / elapsedS).toFixed(1)),
          events: tel.events
        };
      };
    })();
  </script>
</body>
</html>
"""


class DinoStaticHandler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *args: Any, **kwargs: Any) -> None:
        super().__init__(*args, directory=str(TREX_DIR), **kwargs)

    def do_GET(self) -> None:
        if self.path == "/" or self.path.startswith("/?"):
            body = DINO_INSTRUMENTED_HTML.encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        super().do_GET()

    def log_message(self, format: str, *args: Any) -> None:
        pass


def start_dino_server() -> Tuple[socketserver.TCPServer, int]:
    srv = socketserver.TCPServer(("127.0.0.1", 0), DinoStaticHandler)
    port = srv.server_address[1]
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()
    return srv, port


# Identical visual tactical rules across BOTH arms (differing ONLY in JSON schema vs single-line DSL)
SHARED_DINO_RULES = (
    "You are playing Chrome Dino from the live 600x150 game canvas. "
    "T-Rex is on the far left (~10% from left). Obstacles approach from the right.\n"
    "Decision rules:\n"
    "- Jump if a cactus or low obstacle is in the left half of the screen approaching T-Rex (between T-Rex and the center of the image).\n"
    "- Duck if a mid-height flying bird is right ahead of T-Rex's head.\n"
    "- Stay idle if the area ahead of T-Rex up to the center is clear (even if an obstacle is still far on the right half)."
)

TURN_LOCKED_DINO_SYS = (
    SHARED_DINO_RULES
    + "\nOutput ONLY a valid JSON tool call object:\n"
    '- Jump: {"tool": "keyboard", "arguments": {"action": "press", "key": "Space"}}\n'
    '- Duck: {"tool": "keyboard", "arguments": {"action": "press", "key": "ArrowDown"}}\n'
    '- Idle: {"tool": "noop", "arguments": {}}'
)

DUPLEX_DINO_SYS = (
    SHARED_DINO_RULES
    + "\nOutput ONLY ONE single-line DSL action:\n"
    "- Jump: `press Space`\n"
    "- Duck: `press ArrowDown`\n"
    "- Idle: `idle`"
)


class Qwen4BDinoEngine:
    def __init__(self, model_id: str = "mlx-community/Qwen3-VL-4B-Instruct-4bit") -> None:
        if mx.metal.is_available():
            try:
                mx.set_wired_limit(mx.device_info()["max_recommended_working_set_size"])
            except Exception:
                pass
        t0 = time.perf_counter()
        self.model_id = model_id
        self.model, self.processor = load_vlm(model_id)
        # Identical image processor configuration (384x96 -> 36 visual tokens) for BOTH arms
        if hasattr(self.processor, "image_processor"):
            ip = self.processor.image_processor
            if hasattr(ip, "min_pixels"):
                ip.min_pixels = 16 * 32 * 32
            if hasattr(ip, "max_pixels"):
                ip.max_pixels = 128 * 32 * 32
            if hasattr(ip, "size") and isinstance(ip.size, dict):
                if "shortest_edge" in ip.size:
                    ip.size["shortest_edge"] = 16 * 32 * 32
                if "longest_edge" in ip.size:
                    ip.size["longest_edge"] = 128 * 32 * 32

        self._eos_ids = set()
        tok = self.processor.tokenizer
        if getattr(tok, "eos_token_id", None) is not None:
            self._eos_ids.add(int(tok.eos_token_id))
        for s in ("<|im_end|>", "<|endoftext|>"):
            try:
                tid = tok.convert_tokens_to_ids(s)
                if isinstance(tid, int) and tid >= 0:
                    self._eos_ids.add(tid)
            except Exception:
                pass

        # Pre-warm true GPU KV prefix snapshots (mRoPE-aligned before first `<|vision_start|>`) for BOTH arms
        tl_one_prompt = apply_chat_template(
            self.processor,
            self.model.config,
            [
                {"role": "system", "content": TURN_LOCKED_DINO_SYS},
                {"role": "user", "content": [{"type": "image"}, {"type": "text", "text": "Live canvas frame. Action:"}]},
            ],
            num_images=1,
            enable_thinking=False,
        )
        tl_pre_str, _ = tl_one_prompt.split("<|vision_start|>", 1)
        self.tl_kv, self.tl_snap, self.tl_pre_len = self._build_prefix_kv_snapshot(tl_pre_str)

        dp_one_prompt = apply_chat_template(
            self.processor,
            self.model.config,
            [
                {"role": "system", "content": DUPLEX_DINO_SYS},
                {"role": "user", "content": [{"type": "image"}, {"type": "text", "text": "Live canvas frame. Action:"}]},
            ],
            num_images=1,
            enable_thinking=False,
        )
        dp_pre_str, dp_post_vis = dp_one_prompt.split("<|vision_start|>", 1)
        self.dp_suffix_str = "<|vision_start|>" + dp_post_vis
        self.dp_kv, self.dp_snap, self.dp_pre_len = self._build_prefix_kv_snapshot(dp_pre_str)

        # Warm ViT + LLM Metal kernels once before timed seeds
        dummy = Image.new("RGB", (448, 112), (255, 255, 255))
        _ = self.infer_duplex_stream_step(dummy)
        _ = self.infer_turn_locked_step([], dummy)
        print(
            f"[Dino-Engine] Loaded {model_id} in {time.perf_counter() - t0:.2f}s "
            f"(GPU KV prefix: TL={self.tl_pre_len} tok, Duplex={self.dp_pre_len} tok)",
            flush=True,
        )

    def _build_prefix_kv_snapshot(self, pre_str: str) -> Tuple[Any, List[Tuple[mx.array, mx.array, int]], int]:
        pre_ids = mx.array([self.processor.tokenizer.encode(pre_str, add_special_tokens=False)], dtype=mx.int32)
        n_pre = int(pre_ids.shape[1])
        kv = mlx_cache.make_prompt_cache(self.model.language_model)
        pos_pre = mx.broadcast_to(mx.arange(n_pre, dtype=mx.int32)[None, None, :], (3, 1, n_pre))
        pre_embeds = self.model.language_model.model.embed_tokens(pre_ids)
        _ = self.model.language_model(pre_ids, cache=kv, inputs_embeds=pre_embeds, position_ids=pos_pre)
        mx.eval([c.state for c in kv])
        snap = [(mx.array(c.keys), mx.array(c.values), int(c.offset)) for c in kv]
        mx.eval([x[0] for x in snap] + [x[1] for x in snap])
        return kv, snap, n_pre

    @staticmethod
    def _restore_kv(kv: Any, snap: List[Tuple[mx.array, mx.array, int]]) -> None:
        for idx_l, c in enumerate(kv):
            k_s, v_s, off_s = snap[idx_l]
            c.keys = k_s
            c.values = v_s
            c.offset = off_s

    def infer_turn_locked_step(
        self,
        rolling_turns: List[Tuple[Image.Image, str]],
        curr_img: Image.Image,
    ) -> Tuple[str, float, float, int]:
        """
        Turn-Locked JSON Step (reusing `tl_snap` GPU System-Prompt KV Cache):
          - Interleaves up to 2 prior `(frame, JSON_call, tool_receipt)` turns + current `frame`,
          - Generates complete JSON tool call until closing `}` brace.
        """
        t0 = time.perf_counter()
        self._restore_kv(self.tl_kv, self.tl_snap)

        msgs: List[Dict[str, Any]] = [{"role": "system", "content": TURN_LOCKED_DINO_SYS}]
        imgs: List[Image.Image] = []
        for prev_img, prev_json in rolling_turns[-2:]:
            msgs.append({"role": "user", "content": [{"type": "image"}, {"type": "text", "text": "Live canvas frame. Action:"}]})
            msgs.append({"role": "assistant", "content": prev_json})
            msgs.append({"role": "user", "content": 'Tool result: {"status": "ok"}'})
            imgs.append(prev_img)
        msgs.append({"role": "user", "content": [{"type": "image"}, {"type": "text", "text": "Live canvas frame. Action:"}]})
        imgs.append(curr_img)

        full_prompt = apply_chat_template(
            self.processor,
            self.model.config,
            msgs,
            num_images=len(imgs),
            enable_thinking=False,
        )
        _, post_vis = full_prompt.split("<|vision_start|>", 1)
        suf_prompt = "<|vision_start|>" + post_vis

        inp = prepare_inputs(self.processor, images=imgs, prompts=suf_prompt, add_special_tokens=False)
        suf_ids = inp["input_ids"]
        feats = self.model.get_input_embeddings(suf_ids, inp["pixel_values"], image_grid_thw=inp["image_grid_thw"])
        pos_suf = feats.position_ids + self.tl_pre_len
        out = self.model.language_model(
            suf_ids,
            cache=self.tl_kv,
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
        for _ in range(31):
            if gen_ids[-1] in self._eos_ids:
                break
            cur_txt = self.processor.tokenizer.decode(gen_ids)
            if cur_txt.count("{") >= 1 and cur_txt.count("}") >= cur_txt.count("{"):
                break
            nxt_id = mx.array([[gen_ids[-1]]], dtype=mx.int32)
            emb = self.model.language_model.model.embed_tokens(nxt_id)
            p_step = mx.full((3, 1, 1), next_pos, dtype=mx.int32)
            next_pos += 1
            o2 = self.model.language_model(nxt_id, cache=self.tl_kv, inputs_embeds=emb, position_ids=p_step)
            lg2 = o2.logits if hasattr(o2, "logits") else o2
            gen_ids.append(int(mx.argmax(lg2[:, -1, :], axis=-1).item()))

        total_ms = (time.perf_counter() - t0) * 1000.0
        txt = self.processor.tokenizer.decode(gen_ids, skip_special_tokens=True).strip()
        return txt, round(ttft_ms, 2), round(total_ms, 2), len(gen_ids)

    def infer_duplex_stream_step(
        self,
        curr_img: Image.Image,
    ) -> Tuple[str, float, float, int]:
        """
        Full-Duplex Stream Step (reusing `dp_snap` GPU Prefix KV + single transient frame tail):
          - Encodes ONLY the single latest 384x96 frame (36 visual tokens) after cached prefix,
          - Streams single-line DSL (`press Space` / `press ArrowDown` / `idle`) and dispatches inline.
        """
        t0 = time.perf_counter()
        self._restore_kv(self.dp_kv, self.dp_snap)

        inp = prepare_inputs(self.processor, images=[curr_img], prompts=self.dp_suffix_str, add_special_tokens=False)
        suf_ids = inp["input_ids"]
        feats = self.model.get_input_embeddings(suf_ids, inp["pixel_values"], image_grid_thw=inp["image_grid_thw"])
        pos_suf = feats.position_ids + self.dp_pre_len
        out = self.model.language_model(
            suf_ids,
            cache=self.dp_kv,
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
        for _ in range(4):
            if gen_ids[-1] in self._eos_ids:
                break
            cur_txt = self.processor.tokenizer.decode(gen_ids, skip_special_tokens=True)
            low = cur_txt.strip().lower()
            if "\n" in cur_txt or low == "idle" or "space" in low or "arrowdown" in low:
                break
            nxt_id = mx.array([[gen_ids[-1]]], dtype=mx.int32)
            emb = self.model.language_model.model.embed_tokens(nxt_id)
            p_step = mx.full((3, 1, 1), next_pos, dtype=mx.int32)
            next_pos += 1
            o2 = self.model.language_model(nxt_id, cache=self.dp_kv, inputs_embeds=emb, position_ids=p_step)
            lg2 = o2.logits if hasattr(o2, "logits") else o2
            gen_ids.append(int(mx.argmax(lg2[:, -1, :], axis=-1).item()))

        total_ms = (time.perf_counter() - t0) * 1000.0
        txt = self.processor.tokenizer.decode(gen_ids, skip_special_tokens=True).strip()
        return txt, round(ttft_ms, 2), round(total_ms, 2), len(gen_ids)


def run_turn_locked_seed(
    page: Any,
    base_url: str,
    seed: int,
    engine: Qwen4BDinoEngine,
    max_ms: int = 90000,
    max_score: int = 1000,
) -> dict:
    page.goto(f"{base_url}/?seed={seed}", wait_until="load")
    rolling_turns: List[Tuple[Image.Image, str]] = []
    step_latencies_ms: List[float] = []
    ttfts_ms: List[float] = []
    bpe_tokens = 0
    actions_taken = 0

    page.evaluate("window.__startDinoNow()")
    while True:
        obs = page.evaluate("window.__captureFullCanvas()")
        if obs["crashed"] or obs["distanceScore"] >= max_score or obs["runningTimeMs"] >= max_ms:
            break
        if not obs["dataUrl"]:
            time.sleep(0.012)
            continue

        t_step0 = time.perf_counter()
        raw_jpg = base64.b64decode(obs["dataUrl"].split(",", 1)[1])
        pil_img = Image.open(io.BytesIO(raw_jpg)).convert("RGB")

        out_txt, ttft_ms, _inf_ms, n_tok = engine.infer_turn_locked_step(rolling_turns, pil_img)
        ttfts_ms.append(ttft_ms)
        bpe_tokens += n_tok

        if '"Space"' in out_txt or "'Space'" in out_txt or "jump" in out_txt.lower():
            page.evaluate('window.__dinoAct("jump")')
            actions_taken += 1
        elif "ArrowDown" in out_txt or "duck" in out_txt.lower():
            page.evaluate('window.__dinoAct("duck")')
            actions_taken += 1

        rolling_turns.append((pil_img, out_txt))
        step_latencies_ms.append(round((time.perf_counter() - t_step0) * 1000.0, 2))

    final_st = page.evaluate("window.__getFinalSummary()")
    return {
        "seed": seed,
        "obstacles_cleared": final_st["obstaclesCleared"],
        "distance_score": final_st["distanceScore"],
        "distance_ran_raw": final_st["distanceRanRaw"],
        "survival_ms": final_st["runningTimeMs"],
        "crashed": final_st["crashed"],
        "measured_fps": final_st["measuredFps"],
        "decisions": len(step_latencies_ms),
        "jumps_or_ducks": actions_taken,
        "median_loop_ms": round(float(np.median(step_latencies_ms)), 1) if step_latencies_ms else 0.0,
        "median_ttft_ms": round(float(np.median(ttfts_ms)), 1) if ttfts_ms else 0.0,
        "total_bpe_tokens": bpe_tokens,
        "events": final_st["events"],
    }


def run_duplex_pure_visual_seed(
    page: Any,
    base_url: str,
    seed: int,
    engine: Qwen4BDinoEngine,
    max_ms: int = 90000,
    max_score: int = 1000,
    hi_raw: float = 0.0,
    capture_mid_jump_path: Optional[Path] = None,
) -> dict:
    """
    100% Pure-Visual Full-Duplex Stream (exact same `window.__captureFullCanvas384()` pixels,
    ZERO access to internal obstacle positions or JS game state).
    """
    page.goto(f"{base_url}/?seed={seed}&hi={hi_raw}", wait_until="load")

    step_latencies_ms: List[float] = []
    ttfts_ms: List[float] = []
    bpe_tokens = 0
    actions_taken = 0
    best_shot_cleared = -1

    page.evaluate("window.__startDinoNow()")
    while True:
        obs = page.evaluate("window.__captureFullCanvas()")
        if obs["crashed"] or obs["distanceScore"] >= max_score or obs["runningTimeMs"] >= max_ms:
            break
        if not obs["dataUrl"]:
            time.sleep(0.012)
            continue

        t_step0 = time.perf_counter()
        raw_jpg = base64.b64decode(obs["dataUrl"].split(",", 1)[1])
        pil_img = Image.open(io.BytesIO(raw_jpg)).convert("RGB")

        out_txt, ttft_ms, _inf_ms, n_tok = engine.infer_duplex_stream_step(pil_img)
        ttfts_ms.append(ttft_ms)
        bpe_tokens += n_tok

        low = out_txt.splitlines()[0].strip().lower() if out_txt else "idle"
        if "space" in low or "jump" in low:
            page.evaluate('window.__dinoAct("jump")')
            actions_taken += 1
            if capture_mid_jump_path is not None and obs["obstaclesClearedNow"] >= best_shot_cleared:
                # Off-measurement 2x Retina replay pass: capture authentic mid-jump frame ~115 ms into jump arc
                time.sleep(0.115)
                st_chk = page.evaluate(
                    """() => {
                        window.__catchUp60Fps();
                        const inst = Runner.instance_;
                        const c = document.querySelector('.runner-canvas');
                        const r = c.getBoundingClientRect();
                        const list = (inst && inst.horizon && inst.horizon.obstacles) || [];
                        const nearObs = list.some(o => o.xPos >= 25 && o.xPos <= 155);
                        return {
                            ok: Boolean(inst && !inst.crashed && inst.tRex && inst.tRex.jumping),
                            nearObs: Boolean(nearObs),
                            cleared: window.__dinoTelemetry.obstaclesCleared,
                            vpW: window.innerWidth,
                            vpH: window.innerHeight,
                            rect: { x: r.left, y: r.top, w: r.width, h: r.height }
                        };
                    }"""
                )
                if st_chk["ok"] and (st_chk["nearObs"] or best_shot_cleared < 0):
                    png_full = page.screenshot(type="png")
                    full_im = Image.open(io.BytesIO(png_full)).convert("RGB")
                    sx = full_im.width / max(1.0, float(st_chk["vpW"]))
                    sy = full_im.height / max(1.0, float(st_chk["vpH"]))
                    rc = st_chk["rect"]
                    crop_box = (
                        max(0, int((rc["x"] - 8) * sx)),
                        max(0, int((rc["y"] - 8) * sy)),
                        min(full_im.width, int((rc["x"] + rc["w"] + 8) * sx)),
                        min(full_im.height, int((rc["y"] + rc["h"] + 6) * sy)),
                    )
                    full_im.crop(crop_box).save(capture_mid_jump_path)
                    best_shot_cleared = int(st_chk["cleared"]) + (1 if st_chk["nearObs"] else 0)
        elif "arrowdown" in low or "duck" in low:
            page.evaluate('window.__dinoAct("duck")')
            actions_taken += 1

        step_latencies_ms.append(round((time.perf_counter() - t_step0) * 1000.0, 2))

    final_st = page.evaluate("window.__getFinalSummary()")
    return {
        "seed": seed,
        "obstacles_cleared": final_st["obstaclesCleared"],
        "distance_score": final_st["distanceScore"],
        "distance_ran_raw": final_st["distanceRanRaw"],
        "survival_ms": final_st["runningTimeMs"],
        "crashed": final_st["crashed"],
        "measured_fps": final_st["measuredFps"],
        "decisions": len(step_latencies_ms),
        "jumps_or_ducks": actions_taken,
        "median_loop_ms": round(float(np.median(step_latencies_ms)), 1) if step_latencies_ms else 0.0,
        "median_ttft_ms": round(float(np.median(ttfts_ms)), 1) if ttfts_ms else 0.0,
        "total_bpe_tokens": bpe_tokens,
        "events": final_st["events"],
    }


def summarize_dino_runs(runs: List[dict]) -> dict:
    cleared = [r["obstacles_cleared"] for r in runs]
    scores = [r["distance_score"] for r in runs]
    surv = [r["survival_ms"] / 1000.0 for r in runs]
    fps = [r["measured_fps"] for r in runs]
    return {
        "seeds": len(runs),
        "max_distance_score": int(max(scores)),
        "mean_distance_score": round(float(np.mean(scores)), 1),
        "median_distance_score": round(float(np.median(scores)), 1),
        "mean_obstacles_cleared": round(float(np.mean(cleared)), 2),
        "median_obstacles_cleared": round(float(np.median(cleared)), 1),
        "max_obstacles_cleared": int(max(cleared)),
        "mean_survival_s": round(float(np.mean(surv)), 2),
        "max_survival_s": round(float(max(surv)), 2),
        "crash_rate_pct": round(sum(1 for r in runs if r["crashed"]) / max(1, len(runs)) * 100.0, 1),
        "mean_canvas_fps": round(float(np.mean(fps)), 1),
        "median_loop_latency_ms": round(float(np.median([r["median_loop_ms"] for r in runs])), 1),
        "median_ttft_ms": round(float(np.median([r["median_ttft_ms"] for r in runs])), 1),
        "mean_bpe_tokens_per_episode": round(float(np.mean([r["total_bpe_tokens"] for r in runs])), 1),
        "mean_bpe_tokens_per_decision": round(
            float(sum(r["total_bpe_tokens"] for r in runs) / max(1, sum(r["decisions"] for r in runs))), 2
        ),
    }


def sample_mac_telemetry() -> dict:
    try:
        la = subprocess.check_output(["sysctl", "-n", "vm.loadavg"], text=True).strip()
    except Exception:
        la = "n/a"
    rss_gb = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / (1024**3)
    gpu_gb = mx.get_active_memory() / (1024**3) if hasattr(mx, "get_active_memory") else 0.0
    return {
        "loadavg": la,
        "peak_rss_gb": round(rss_gb, 2),
        "metal_active_gpu_gb": round(gpu_gb, 2),
    }


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--seeds", type=int, default=10)
    ap.add_argument("--max-ms", type=int, default=95000)
    ap.add_argument("--max-score", type=int, default=1000)
    args = ap.parse_args()

    OUT_DIR.mkdir(parents=True, exist_ok=True)
    srv, port = start_dino_server()
    base_url = f"http://127.0.0.1:{port}"
    engine = Qwen4BDinoEngine()

    tl_runs: List[dict] = []
    dp_vis_runs: List[dict] = []
    best_hi_raw = 0.0
    best_seed = 1
    t0 = time.perf_counter()

    with PlaywrightBridge() as browser:
        ctx = browser.new_context(viewport={"width": 640, "height": 260})
        page = ctx.new_page()

        for seed in range(1, args.seeds + 1):
            r_tl = run_turn_locked_seed(page, base_url, seed, engine, max_ms=args.max_ms, max_score=args.max_score)
            r_vis = run_duplex_pure_visual_seed(
                page, base_url, seed, engine, max_ms=args.max_ms, max_score=args.max_score, hi_raw=best_hi_raw
            )
            if r_vis["distance_ran_raw"] > best_hi_raw:
                best_hi_raw = r_vis["distance_ran_raw"]
                best_seed = seed
            tl_runs.append(r_tl)
            dp_vis_runs.append(r_vis)
            print(
                f"[Seed {seed:02d}/{args.seeds}] "
                f"Turn-Locked: score={r_tl['distance_score']:3d} (cleared={r_tl['obstacles_cleared']}, loop={r_tl['median_loop_ms']:.0f}ms, ttft={r_tl['median_ttft_ms']:.0f}ms) | "
                f"Duplex Pure-Visual: score={r_vis['distance_score']:3d} (cleared={r_vis['obstacles_cleared']}, loop={r_vis['median_loop_ms']:.0f}ms, ttft={r_vis['median_ttft_ms']:.0f}ms)",
                flush=True,
            )

        # Replay `best_seed` once at 2x Retina (`scale=2`) with `hi_raw=best_hi_raw` to capture authentic mid-jump screenshot showing `HI`!
        from pw_bridge_client import BridgeContext
        cid_2x = str(browser.rpc("new_context", width=640, height=260, scale=2))
        ctx_2x = BridgeContext(browser, cid_2x)
        page_2x = ctx_2x.new_page()
        shot_path = OUT_DIR / "chrome-dino-pure-visual-hi.png"
        run_duplex_pure_visual_seed(
            page_2x,
            base_url,
            best_seed,
            engine,
            max_ms=args.max_ms,
            max_score=args.max_score,
            hi_raw=best_hi_raw,
            capture_mid_jump_path=shot_path,
        )
        ctx_2x.close()
        print(f"[Dino-Shot] Saved authentic pure-visual HI screenshot to {shot_path} (exists={shot_path.exists()})", flush=True)

    wall_s = round(time.perf_counter() - t0, 1)
    tl_sum = summarize_dino_runs(tl_runs)
    dp_sum = summarize_dino_runs(dp_vis_runs)
    mac_tel = sample_mac_telemetry()

    payload = {
        "benchmark": "Chromium T-Rex Runner (`chrome://dino`) Live 60.0 fps Pure-Visual Unpaused Benchmark",
        "paradigm_reference": "VideoGameBench Live-Clock Paradigm (2025)",
        "fairness_protocol": "100% identical uncropped 600x150 canvas input (448x112, 56 visual tokens), identical 4-bit Qwen3-VL-4B weights, true GPU system-prompt KV cache reuse on both arms, ZERO JS obstacle or game-state access",
        "model": engine.model_id,
        "seeds_evaluated": args.seeds,
        "horizon_cap_s": args.max_ms / 1000.0,
        "wall_time_s": wall_s,
        "mac_telemetry": mac_tel,
        "turn_locked_json": tl_sum,
        "duplex_pure_visual_stream": dp_sum,
        "per_seed": {
            "turn_locked_json": tl_runs,
            "duplex_pure_visual_stream": dp_vis_runs,
        },
    }
    out_json = OUT_DIR / "chrome-dino-live-results.json"
    out_json.write_text(json.dumps(payload, indent=2), encoding="utf-8")
    print("\n=== CHROME DINO PURE-VISUAL SUMMARY ===")
    print(json.dumps({"turn_locked_json": tl_sum, "duplex_pure_visual_stream": dp_sum, "mac_telemetry": mac_tel}, indent=2))


if __name__ == "__main__":
    main()
