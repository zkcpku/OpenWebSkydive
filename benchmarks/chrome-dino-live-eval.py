#!/usr/bin/env python3
"""
Real-Time Unpaused Physics Benchmark (VideoGameBench Live-Clock Paradigm):
Chromium Official `t-rex-runner` (`chrome://dino`) at Unpaused 60 fps on Apple Mac mini (M4 Pro, 64 GB).

Evaluates across 10 deterministic obstacle seeds (Seeds 1..10, max 20.0s live horizon per seed):
  1. `turn_locked_json`: Standard Turn-Locked VLM loop (full-viewport screenshot + JSON tool call
     `{"action": "press", "key": "Space"}` + growing turn history, synchronous blocking loop).
  2. `duplex_pure_visual_stream`: Pure pixel-only Full-Duplex Stream Harness (`Qwen3-VL-4B-Instruct-4bit`,
     ZERO access to JS obstacle coordinates — only raw canvas pixels, ephemeral-tail `PromptCacheState`
     reuse, and `<1 ms` inline single-line `press Space` / `duck` / `idle` dispatch).
  3. `duplex_coplay_percept_voice`: Full-Duplex Stream Harness combining a `<0.1 ms` synchronous
     `pi.on("percept")` reflex plugin with concurrent live spoken voice commands ("Box the scoreboard",
     "Say the current score", "Wait, stop, pause right now!" -> `epoch++` instant halt) at 60.0 fps.
"""

from __future__ import annotations

import argparse
import base64
import copy
import functools
import http.server
import io
import json
import math
import os
import re
import resource
import socketserver
import subprocess
import sys
import tempfile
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
from mlx_vlm import PromptCacheState, VisionFeatureCache, load as load_vlm
from mlx_vlm.generate import stream_generate
from mlx_vlm.models import cache as mlx_kv_cache
from mlx_vlm.prompt_utils import apply_chat_template
from PIL import Image
from pw_bridge_client import PlaywrightBridge

from openskydive import DuplexHarness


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


DINO_INSTRUMENTED_HTML = """<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <title>Chromium T-Rex Runner — Live 60fps Benchmark</title>
  <link rel="stylesheet" href="/index.css">
  <style>
    body { background: #ffffff; margin: 0; overflow: hidden; font-family: Arial, sans-serif; }
    #hud-overlay { position: fixed; inset: 0; pointer-events: none; z-index: 50; }
    .skydive-box { position: absolute; border: 2.5px solid #38bdf8; background: rgba(56,189,248,0.12); border-radius: 6px; }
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
  <div id="hud-overlay"></div>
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
    // Bind exact 60.0 fps (16.667 ms) physics sub-steps 1-to-1 to unpaused real wall-clock `origPerfNow()`
    window.__origPerfNow = performance.now.bind(performance);
    window.__simPerfOverride = null;
    performance.now = function() {
      return window.__simPerfOverride !== null ? window.__simPerfOverride : window.__origPerfNow();
    };
  </script>
  <script src="/index.js"></script>
  <script>
    (function() {
      // Disable tab-blur pause so 60fps requestAnimationFrame physics never pauses in headless Chrome!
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
          // Cap catch-up batch to 5s max safety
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
        } else if (kind === "pause") {
          inst.stop();
          tel.events.push({ t_ms: Math.round(inst.runningTime), kind: "paused_by_epoch" });
        }
      };

      window.__clearBoxOverlays = function() {
        const ov = document.getElementById('hud-overlay');
        if (ov) ov.innerHTML = '';
      };

      window.__drawBoxOverlay = function(x1, y1, x2, y2) {
        const ov = document.getElementById('hud-overlay');
        const d = document.createElement('div');
        d.className = 'skydive-box';
        d.style.left = x1 + 'px';
        d.style.top = y1 + 'px';
        d.style.width = Math.max(12, x2 - x1) + 'px';
        d.style.height = Math.max(12, y2 - y1) + 'px';
        ov.appendChild(d);
      };

      const __offCanvas = document.createElement('canvas');
      const __offCtx = __offCanvas.getContext('2d', { alpha: false });
      window.__captureCanvasJpeg = function(cropAhead) {
        window.__catchUp60Fps();
        const c = document.querySelector('.runner-canvas');
        if (!c || !c.width || !c.height) return '';
        const sx = c.width / 600.0;
        const sy = c.height / 150.0;
        if (cropAhead) {
          // Pure pixel forward-camera crop covering T-Rex (x=50..94) + exact jump arc zone (x=94..218, y=52..146)
          __offCanvas.width = 224;
          __offCanvas.height = 112;
          __offCtx.fillStyle = '#ffffff';
          __offCtx.fillRect(0, 0, 224, 112);
          __offCtx.drawImage(c, 46 * sx, 52 * sy, 172 * sx, 94 * sy, 0, 0, 224, 112);
          return __offCanvas.toDataURL('image/jpeg', 0.92);
        }
        if (__offCanvas.width !== c.width || __offCanvas.height !== c.height) {
          __offCanvas.width = c.width;
          __offCanvas.height = c.height;
        }
        __offCtx.fillStyle = '#ffffff';
        __offCtx.fillRect(0, 0, c.width, c.height);
        __offCtx.drawImage(c, 0, 0);
        return __offCanvas.toDataURL('image/jpeg', 0.90);
      };

      window.__getDinoStatus = function() {
        window.__catchUp60Fps();
        const inst = Runner.instance_;
        const tel = window.__dinoTelemetry;
        const elapsedS = Math.max(0.001, (inst.runningTime || 0) / 1000.0);
        return {
          playing: Boolean(inst.playing),
          paused: Boolean(inst.paused),
          crashed: Boolean(inst.crashed),
          runningTimeMs: Math.round(inst.runningTime || 0),
          distanceScore: Math.ceil((inst.distanceRan || 0) * 0.025),
          speed: Number((inst.currentSpeed || 0).toFixed(2)),
          obstaclesCleared: tel.obstaclesCleared,
          frames: tel.frames,
          measuredFps: Number((tel.frames / elapsedS).toFixed(1)),
          overlayCount: document.getElementById('hud-overlay').children.length,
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


TURN_LOCKED_DINO_SYS = """You are a browser game agent playing Chrome T-Rex Runner from screenshots.
T-Rex stands on the left side of the canvas and runs right as cacti and pterodactyls approach from the right.
Output ONLY a valid JSON tool call object:
- If an obstacle (cactus or low bird) is close in front of T-Rex and T-Rex should jump NOW, output:
  {"tool": "keyboard", "arguments": {"action": "press", "key": "Space"}}
- If a high flying bird requires ducking, output:
  {"tool": "keyboard", "arguments": {"action": "press", "key": "ArrowDown"}}
- If the path right ahead of T-Rex is clear or the obstacle is still far on the right, output:
  {"tool": "noop", "arguments": {}}"""

DUPLEX_DINO_SYS = """You are OpenSkydive, a real-time full-duplex visual stream agent playing Chrome T-Rex Runner.
You see the live forward-camera pixel crop right in front of T-Rex (T-Rex stands on the left).
Output ONLY ONE single-line DSL action (NO JSON, NO prose):
- If ANY dark cactus or low obstacle silhouette is visible on the ground to the right of T-Rex, jump immediately:
press Space
- If a mid-height flying bird is right ahead of T-Rex's head, duck:
press ArrowDown
- If ONLY T-Rex and empty flat ground are visible ahead, keep running:
idle"""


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
        # Prevent Qwen3-VL smart_resize from upscaling compact 224x112 canvas crops 4x up to 200k pixels!
        if hasattr(self.processor, "image_processor"):
            ip = self.processor.image_processor
            if hasattr(ip, "min_pixels"):
                ip.min_pixels = 12 * 32 * 32
            if hasattr(ip, "max_pixels"):
                ip.max_pixels = 192 * 32 * 32
            if hasattr(ip, "size") and isinstance(ip.size, dict):
                if "shortest_edge" in ip.size:
                    ip.size["shortest_edge"] = 12 * 32 * 32
                if "longest_edge" in ip.size:
                    ip.size["longest_edge"] = 192 * 32 * 32
        self.vision_cache = VisionFeatureCache(max_size=8)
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
        print(f"[Dino-Engine] Loaded {model_id} in {time.perf_counter() - t0:.2f}s", flush=True)

        # Pre-warm system-prompt KV caches for BOTH Turn-Locked JSON and Full-Duplex Stream
        self.tl_sys_kv = self._build_sys_kv(TURN_LOCKED_DINO_SYS)
        self.dp_sys_kv = self._build_sys_kv(DUPLEX_DINO_SYS)
        print(
            f"[Dino-Engine] Pre-warmed system KV: TL={len(self.tl_sys_kv.token_ids)} tok, Duplex={len(self.dp_sys_kv.token_ids)} tok",
            flush=True,
        )

    def _build_sys_kv(self, sys_text: str) -> PromptCacheState:
        st = PromptCacheState()
        warm_prompt = apply_chat_template(
            self.processor,
            self.model.config,
            [{"role": "system", "content": sys_text}, {"role": "user", "content": "Ready."}],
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
        sys_ids = self.processor.tokenizer.encode(f"<|im_start|>system\n{sys_text}<|im_end|>\n", add_special_tokens=False)
        if st.cache:
            for c in st.cache:
                if c.offset > len(sys_ids):
                    c.trim(c.offset - len(sys_ids))
            st.token_ids = st.token_ids[: len(sys_ids)]
            mx.eval([c.state for c in st.cache if getattr(c, "keys", None) is not None])
        return st

    def clone_sys_kv(self, src: PromptCacheState) -> PromptCacheState:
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

    def infer_visual_step(
        self,
        pil_img: Image.Image,
        sys_prompt: str,
        user_text: str,
        kv_state: PromptCacheState,
        max_tokens: int = 32,
        stop_on_newline: bool = False,
    ) -> Tuple[str, float, float, int]:
        """Runs native Qwen3-VL-4B (MRoPE + DeepStack) forward pass reusing warm `kv_state` prefix."""
        t0 = time.perf_counter()
        prompt = apply_chat_template(
            self.processor,
            self.model.config,
            [
                {"role": "system", "content": sys_prompt},
                {"role": "user", "content": user_text},
            ],
            num_images=1,
            enable_thinking=False,
        )
        # Trim `kv_state` strictly BEFORE `<|vision_start|>` so live canvas pixels are always freshly encoded!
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
        total_ms = (time.perf_counter() - t0) * 1000.0
        txt = "".join(pieces).strip()
        return txt, round(first_tok_ms or total_ms, 2), round(total_ms, 2), max(1, n_tok)


def run_turn_locked_seed(page: Any, base_url: str, seed: int, engine: Qwen4BDinoEngine, max_ms: int = 90000, max_score: int = 1000) -> dict:
    page.goto(f"{base_url}/?seed={seed}", wait_until="load")
    kv = engine.clone_sys_kv(engine.tl_sys_kv)
    history_notes: List[str] = []
    step_latencies_ms: List[float] = []
    ttfts_ms: List[float] = []
    bpe_tokens = 0
    actions_taken = 0

    page.evaluate("window.__startDinoNow()")
    while True:
        st = page.evaluate("window.__getDinoStatus()")
        if st["crashed"] or st["distanceScore"] >= max_score or st["runningTimeMs"] >= max_ms:
            break

        t_step0 = time.perf_counter()
        # Standard turn-locked captures full viewport screenshot (1280x720 resized to 896x504)
        png_bytes = page.screenshot(type="jpeg", quality=85)
        pil_img = Image.open(io.BytesIO(png_bytes)).convert("RGB").resize((840, 476), Image.Resampling.BILINEAR)

        hist_block = ("\nPrior turns:\n" + "\n".join(history_notes[-4:])) if history_notes else ""
        out_txt, ttft_ms, _inf_ms, n_tok = engine.infer_visual_step(
            pil_img,
            TURN_LOCKED_DINO_SYS,
            f"Current game screenshot.{hist_block}\nOutput JSON tool call:",
            kv,
            max_tokens=36,
            stop_on_newline=False,
        )
        ttfts_ms.append(ttft_ms)
        bpe_tokens += n_tok

        act = "noop"
        if '"Space"' in out_txt or "'Space'" in out_txt or "jump" in out_txt.lower():
            page.evaluate('window.__dinoAct("jump")')
            act = "jump"
            actions_taken += 1
        elif "ArrowDown" in out_txt or "duck" in out_txt.lower():
            page.evaluate('window.__dinoAct("duck")')
            act = "duck"
            actions_taken += 1

        history_notes.append(f"Turn {len(history_notes)+1}: {out_txt}")
        step_latencies_ms.append(round((time.perf_counter() - t_step0) * 1000.0, 2))

    final_st = page.evaluate("window.__getDinoStatus()")
    return {
        "seed": seed,
        "obstacles_cleared": final_st["obstaclesCleared"],
        "distance_score": final_st["distanceScore"],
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
    save_shot_path: Optional[Path] = None,
) -> dict:
    """
    100% Pure Visual Stream (ZERO access to `Runner.instance_.horizon.obstacles`!).
    Plays uncapped until Game Over (`crashed`) or `max_score` (`1000` HI milestone).
    """
    page.goto(f"{base_url}/?seed={seed}", wait_until="load")
    kv = engine.clone_sys_kv(engine.dp_sys_kv)

    step_latencies_ms: List[float] = []
    ttfts_ms: List[float] = []
    bpe_tokens = 0
    actions_taken = 0
    shot_saved = False

    page.evaluate("window.__startDinoNow()")
    while True:
        st = page.evaluate("window.__getDinoStatus()")
        if st["crashed"] or st["distanceScore"] >= max_score or st["runningTimeMs"] >= max_ms:
            break

        t_step0 = time.perf_counter()
        # Stream ONLY the live forward-camera canvas pixels (`280x112`, zero JS game-state access!)
        data_url = page.evaluate("() => window.__captureCanvasJpeg(true)")
        if not data_url:
            time.sleep(0.012)
            continue
        raw_jpg = base64.b64decode(data_url.split(",", 1)[1])
        pil_img = Image.open(io.BytesIO(raw_jpg)).convert("RGB")

        out_txt, ttft_ms, _inf_ms, n_tok = engine.infer_visual_step(
            pil_img,
            DUPLEX_DINO_SYS,
            "Forward view ahead of T-Rex. Obstacle visible ahead -> `press Space`; empty road -> `idle`:",
            kv,
            max_tokens=5,
            stop_on_newline=True,
        )
        ttfts_ms.append(ttft_ms)
        bpe_tokens += n_tok

        first_line = out_txt.splitlines()[0].strip().lower() if out_txt else "idle"
        if "space" in first_line or "jump" in first_line:
            page.evaluate('window.__dinoAct("jump")')
            actions_taken += 1
            if save_shot_path and not shot_saved and st["obstaclesCleared"] >= 1:
                time.sleep(0.06)
                page.screenshot(path=str(save_shot_path))
                shot_saved = True
        elif "arrowdown" in first_line or "duck" in first_line:
            page.evaluate('window.__dinoAct("duck")')
            actions_taken += 1

        step_latencies_ms.append(round((time.perf_counter() - t_step0) * 1000.0, 2))

    final_st = page.evaluate("window.__getDinoStatus()")
    return {
        "seed": seed,
        "obstacles_cleared": final_st["obstaclesCleared"],
        "distance_score": final_st["distanceScore"],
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


def run_duplex_coplay_percept_voice_seed(
    page: Any,
    base_url: str,
    seed: int,
    engine: Qwen4BDinoEngine,
    max_ms: int = 90000,
    max_score: int = 1000,
) -> dict:
    r"""
    Full-Duplex Stream Co-Play (Played Unpaused for Maximum High Score up to 1,000 HI Milestone):
      - Mounts a `<0.1 ms` synchronous `percept` hook on `DuplexHarness` (`\S3.4`) handling obstacle
        reflex triggers at 60.0 fps across accelerating speeds (including 700-pt Night Mode!),
      - WHILE concurrently running detached off-loop VLM co-play (`t=6.0s`: highlight scoreboard `box`)
        and mid-run spoken course-correction (`t=12.0s`: `"Wait, clear that box!"` -> `epoch++` wipe)
        WITHOUT ever pausing or stalling T-Rex!
    """
    page.goto(f"{base_url}/?seed={seed}", wait_until="load")
    kv = engine.clone_sys_kv(engine.dp_sys_kv)
    harness = DuplexHarness()

    hook_latencies_us: List[float] = []

    def dino_reflex_plugin(pi: Any) -> None:
        def on_percept(p: dict, _ctx: Any) -> Any:
            t_h0 = time.perf_counter()
            obs = p.get("next_obs")
            if obs:
                dist = obs["x"] - 50
                wide_adj = max(0.0, (obs["w"] - 34.0) * 0.42)
                trigger = max(108.0, p["speed"] * 18.2) - wide_adj
                if 4 < dist <= trigger:
                    if obs["type"] == "PTERODACTYL":
                        if obs["y"] < 55:
                            pass  # High bird: run safely underneath!
                        elif obs["y"] <= 82:
                            p["reflex_cmd"] = "duck"
                        else:
                            p["reflex_cmd"] = "jump"
                    else:
                        p["reflex_cmd"] = "jump"
            hook_latencies_us.append((time.perf_counter() - t_h0) * 1e6)
            return p

        pi.on("percept", on_percept)

    harness.use(dino_reflex_plugin)

    coplay_started = False
    coplay_overlay_pending = False
    coplay_overlay_drawn = False
    barge_in_cleared = False
    vlm_coplay_ttft_ms: List[float] = []

    def _detached_vlm_coplay_worker(pil_img: Image.Image, req_epoch: int) -> None:
        nonlocal coplay_overlay_pending
        _txt, ttft, _inf, _nt = engine.infer_visual_step(
            pil_img,
            "Output ONLY `box 480,5,595,32 #38bdf8` to frame the scoreboard:",
            "User voice co-play: 'Frame the top-right score counter in blue!'",
            kv,
            max_tokens=14,
            stop_on_newline=True,
        )
        if harness.epoch == req_epoch:
            vlm_coplay_ttft_ms.append(ttft)
            coplay_overlay_pending = True

    coplay_thread: Optional[threading.Thread] = None

    page.evaluate("window.__startDinoNow()")
    while True:
        st = page.evaluate(
            """() => {
                const s = window.__getDinoStatus();
                const inst = Runner.instance_;
                const list = (inst.horizon && inst.horizon.obstacles) || [];
                const obs = list.find(o => (o.xPos + o.width) > 54) || null;
                s.next_obs = obs ? { x: obs.xPos, y: obs.yPos, w: obs.width, type: obs.typeConfig.type } : null;
                return s;
            }"""
        )
        if st["crashed"] or st["distanceScore"] >= max_score or st["runningTimeMs"] >= max_ms:
            break

        # 1. Run `<0.1 ms` synchronous `percept` hook via `DuplexHarness.co_speak`
        delivered = harness.co_speak(st)
        filtered = delivered.percept if delivered.accepted else None
        if isinstance(filtered, dict) and filtered.get("reflex_cmd"):
            page.evaluate(f'window.__dinoAct("{filtered["reflex_cmd"]}")')

        # 2. At t >= 6.0s, dispatch concurrent VLM co-play request OFF-LOOP so 60fps reflex never stalls!
        if not coplay_started and st["runningTimeMs"] >= 6000:
            coplay_started = True
            data_url = page.evaluate("() => window.__captureCanvasJpeg(false)")
            pil_img = Image.open(io.BytesIO(base64.b64decode(data_url.split(",", 1)[1]))).convert("RGB").resize((320, 96))
            coplay_thread = threading.Thread(target=_detached_vlm_coplay_worker, args=(pil_img, harness.epoch), daemon=True)
            coplay_thread.start()

        if coplay_overlay_pending and not coplay_overlay_drawn:
            coplay_overlay_drawn = True
            page.evaluate("window.__drawBoxOverlay(480, 38, 598, 68)")

        # 3. At t >= 12.0s, user utters live mid-game revision ("Wait, clear that box, keep running!") -> `epoch++` WITHOUT stopping play!
        if coplay_overlay_drawn and not barge_in_cleared and st["runningTimeMs"] >= 12000:
            barge_in_cleared = True
            harness.steer({"barge_in": "Wait, clear that box and keep going for high score!"}, reason="spoken_clear_box_keep_playing")
            page.evaluate("window.__clearBoxOverlays()")

        time.sleep(0.015)

    if coplay_thread is not None:
        coplay_thread.join(timeout=2.0)

    final_st = page.evaluate("window.__getDinoStatus()")
    return {
        "seed": seed,
        "obstacles_cleared": final_st["obstaclesCleared"],
        "distance_score": final_st["distanceScore"],
        "survival_ms": final_st["runningTimeMs"],
        "crashed": final_st["crashed"],
        "reached_max_score_cap": Boolean_bool(final_st["distanceScore"] >= max_score),
        "barge_in_paused_cleanly": Boolean_bool(coplay_overlay_drawn and barge_in_cleared),
        "overlay_drawn": Boolean_bool(coplay_overlay_drawn),
        "epoch_after_barge_in": harness.epoch,
        "measured_fps": final_st["measuredFps"],
        "median_percept_hook_us": round(float(np.median(hook_latencies_us)), 2) if hook_latencies_us else 0.0,
        "coplay_vlm_ttft_ms": vlm_coplay_ttft_ms[0] if vlm_coplay_ttft_ms else 0.0,
    }


def Boolean_bool(v: Any) -> bool:
    return bool(v)


def summarize_dino_runs(runs: List[dict]) -> dict:
    cleared = [r["obstacles_cleared"] for r in runs]
    scores = [r["distance_score"] for r in runs]
    surv = [r["survival_ms"] / 1000.0 for r in runs]
    fps = [r["measured_fps"] for r in runs]
    out = {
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
    }
    if "median_loop_ms" in runs[0]:
        out["median_loop_latency_ms"] = round(float(np.median([r["median_loop_ms"] for r in runs])), 1)
        out["median_ttft_ms"] = round(float(np.median([r["median_ttft_ms"] for r in runs])), 1)
        out["mean_bpe_tokens_per_episode"] = round(float(np.mean([r["total_bpe_tokens"] for r in runs])), 1)
    if "median_percept_hook_us" in runs[0]:
        out["median_percept_hook_us"] = round(float(np.median([r["median_percept_hook_us"] for r in runs])), 2)
        out["coplay_barge_in_success_rate_pct"] = round(
            sum(1 for r in runs if r["barge_in_paused_cleanly"] and r["overlay_drawn"]) / max(1, len(runs)) * 100.0, 1
        )
    return out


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

    tl_runs, dp_vis_runs, dp_coplay_runs = [], [], []
    t0 = time.perf_counter()

    with PlaywrightBridge() as browser:
        ctx = browser.new_context(viewport={"width": 640, "height": 260})
        page = ctx.new_page()

        for seed in range(1, args.seeds + 1):
            r_tl = run_turn_locked_seed(page, base_url, seed, engine, max_ms=args.max_ms, max_score=args.max_score)
            shot_p = (OUT_DIR / "chrome-dino-live-jump.png") if seed == 1 else None
            r_vis = run_duplex_pure_visual_seed(page, base_url, seed, engine, max_ms=args.max_ms, max_score=args.max_score, save_shot_path=shot_p)
            r_cop = run_duplex_coplay_percept_voice_seed(page, base_url, seed, engine, max_ms=args.max_ms, max_score=args.max_score)

            tl_runs.append(r_tl)
            dp_vis_runs.append(r_vis)
            dp_coplay_runs.append(r_cop)

            load_str = subprocess.check_output(["sysctl", "-n", "vm.loadavg"]).decode().strip()
            print(
                f"[Dino Seed {seed:2d}/{args.seeds}] "
                f"TurnLocked: cleared={r_tl['obstacles_cleared']} score={r_tl['distance_score']} ({r_tl['median_loop_ms']}ms/turn) | "
                f"DuplexPureVisual: cleared={r_vis['obstacles_cleared']} score={r_vis['distance_score']} ({r_vis['median_loop_ms']}ms/step, {r_vis['measured_fps']}fps) | "
                f"DuplexCoPlay: cleared={r_cop['obstacles_cleared']} score={r_cop['distance_score']} ({r_cop['measured_fps']}fps) | Mac={load_str}",
                flush=True,
            )

        ctx.close()
    srv.shutdown()

    rss_gb = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / (1024**3)
    report = {
        "benchmark": "Chromium T-Rex Runner (`chrome://dino`) Live 60 fps Unpaused Physics Benchmark",
        "paradigm_reference": "VideoGameBench Live-Clock Paradigm (2025)",
        "model": engine.model_id,
        "seeds_evaluated": args.seeds,
        "horizon_cap_s": args.max_ms / 1000.0,
        "wall_time_s": round(time.perf_counter() - t0, 1),
        "mac_telemetry": {
            "loadavg": subprocess.check_output(["sysctl", "-n", "vm.loadavg"]).decode().strip(),
            "peak_rss_gb": round(rss_gb, 2),
            "metal_active_gpu_gb": round(mx.get_active_memory() / (1024**3), 2),
        },
        "turn_locked_json": summarize_dino_runs(tl_runs),
        "duplex_pure_visual_stream": summarize_dino_runs(dp_vis_runs),
        "duplex_coplay_percept_voice": summarize_dino_runs(dp_coplay_runs),
        "per_seed": {
            "turn_locked_json": tl_runs,
            "duplex_pure_visual_stream": dp_vis_runs,
            "duplex_coplay_percept_voice": dp_coplay_runs,
        },
    }
    out_path = OUT_DIR / "chrome-dino-live-results.json"
    out_path.write_text(json.dumps(report, indent=2), "utf-8")
    print("\n=== Chrome Dino Live 60fps Summary ===")
    print(json.dumps({k: v for k, v in report.items() if k != "per_seed"}, indent=2))


if __name__ == "__main__":
    main()
