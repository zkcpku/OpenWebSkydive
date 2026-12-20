"""
`openskydive.protocol` — L2 Domain Protocol, 34-Verb DSL, Causal Fence, VFS & `DuplexAgent`.

Aligns 1-to-1 with TypeScript `@openskydive/protocol` and Rattle `rattle-duplex`:
  1. `BUILTIN_BROWSER_VERBS`: single declarative table for all built-in Skydive Browser DSL verbs.
  2. `Norm1000`, `DisplayFrameFence`, `SleepCreditCalculator`: spatial & temporal grounding guards.
  3. `VirtualFileSystem`: `memory.md` / `preferences.md` (`revision == 0` at cold start) + `*** Begin Patch`.
  4. `compile_declarative_extension`: CSP-safe zero-`eval` JSON/dict manifest compiler (TS & Rattle compatible).
  5. `DuplexAgent`: full-duplex browser agent with 3-state `confirm` `ToolReceipt` & prefix-clean `OutboundModelTurn`.
"""

from __future__ import annotations

import asyncio
from dataclasses import dataclass, field
import json
import math
import re
import time
from typing import Any, Awaitable, Callable, Dict, List, Literal, Mapping, Optional, Sequence, Tuple, Union

from .kernel import DuplexHarness, DuplexWatchHandle, ExtensionAPI, ExtensionContext
from .parser import MultilineBlockSpec
from .stream import OutboundModelTurn, StreamCoordSpace, StreamVideoFrame
from .timeline import TimelineLedger, WindowResetSummary
from .types import (
    CoreMotorAck,
    CorePreemptEvent,
    CoreVerbSpec,
    DuplexDeliverResult,
    DuplexFlagValue,
    DuplexQueueMode,
    DuplexWidgetSpec,
    StreamActionUpdate,
    ToolReceiptStatus,
    ToolResultEvent,
    VerbExecutionKind,
    VerbMaskDelta,
    VerbMaskRule,
    VerbTier,
)

FenceRejectionCode = Literal[
    "stale_input_context",
    "missing_display_picture",
    "stale_post_nav_coords",
    "lag_circuit_breaker",
]
CursorSpeedPreset = Literal["deliberate", "balanced", "fast"]
ReflexIntentKind = Literal["abort", "course_correction", "normal"]

_COORD_BEARING_VERBS = frozenset({
    "click", "c", "tap", "double_click", "dc", "triple_click",
    "move", "m", "hover", "drag", "select",
    "box", "rect", "fill", "platter", "draw", "bg",
    "circle", "arc", "line", "polyline", "label", "ink", "pen", "confirm",
})

_NAV_TRIGGERING_VERBS = frozenset({
    "goto", "back", "click", "c", "tap", "double_click", "dc",
})

_ABORT_IMPERATIVE_REGEX = re.compile(
    r"(?:停一下|听一下取消|停下|先停|快停|等一下取消|等以下取消|等等取消|别删|别清|不要轻|别退订|别下单|别支付|不要删|不要清|不要下单|千万别点|千万别删|千万别清|千万别付|取消操作|取消删除|取消下单|取消支付|^[\s，,。！!？?哎啊等停先算了]*取消[\s。！!？?]*$|^[\s，,。！!？?哎啊]*(?:等一下|等以下|等等|算了)[，,、\s]*别点[了啦]?[\s。！!？?]*$|\bstop\b|\bcancel\b|\babort\b)",
    re.IGNORECASE,
)
_LEADING_REPAIR_PREFIX_REGEX = re.compile(
    r"^(?:[哎哦呃嗯，,、。！？\s]+|不对|不兑|说错了|看错了|点错了|搜错了|选错了|填错了|错了|算了|等一下|等等|先停下|先别发|别搜那个|不要这个|换一篇|换个频道|改成|换成|重新)+"
)
_NON_ABORT_OPINION_REGEX = re.compile(
    r"(?:我觉得|挺好|有意思|不错|不用擦|不用管|不算|关于取消|取消政策|取消限购|取消资格|取消漫游|不着急|不确定|没有任何错误)"
)
_REPLACEMENT_ACTION_REGEX = re.compile(
    r"(?:改成|换成|重新|擦掉|清除|退回|返回|切到|切换|点开|打开|点击|搜索|搜一下|框出|圈出|高亮|标黄|画一|摘录|收录|重点|标记|移到|悬停|指一下|输入|选择|往下|往上|加购|提交)"
)


def classify_action_nav_and_coords(verb_or_line: str) -> Dict[str, Any]:
    trimmed = verb_or_line.strip()
    head = re.split(r"[\s:]+", trimmed, maxsplit=1)[0].lower() if trimmed else ""
    return {
        "verb": head,
        "requires_fresh_coords": head in _COORD_BEARING_VERBS,
        "triggers_nav": head in _NAV_TRIGGERING_VERBS,
    }


def classify_reflex_intent(transcript: str) -> Tuple[ReflexIntentKind, str]:
    """Classifies spoken clauses into `('abort', '')`, `('course_correction', tail)`, or `('normal', txt)`."""
    txt = transcript.strip()
    if not txt:
        return ("normal", "")
    if re.search(r"(?:移到|悬停|指一下).*不要点", txt):
        return ("normal", txt)
    if _NON_ABORT_OPINION_REGEX.search(txt):
        return ("normal", txt)

    m_lead = _LEADING_REPAIR_PREFIX_REGEX.match(txt)
    has_rep = bool(_REPLACEMENT_ACTION_REGEX.search(txt))
    if m_lead and has_rep:
        tail = txt[m_lead.end():].strip(" ，,、。！？!?")
        if tail and _REPLACEMENT_ACTION_REGEX.search(tail):
            return ("course_correction", tail)
        tail_fb = _LEADING_REPAIR_PREFIX_REGEX.sub("", txt).strip(" ，,、。！？!?")
        if tail_fb:
            return ("course_correction", tail_fb)

    if _ABORT_IMPERATIVE_REGEX.search(txt) and not has_rep:
        return ("abort", "")
    return ("normal", txt)


def is_semantic_abort_utterance(transcript: str) -> bool:
    kind, _ = classify_reflex_intent(transcript)
    return kind in ("abort", "course_correction")


def is_tts_acoustic_echo(
    transcript: str,
    last_tts_text: str,
    now_mono_ms: float,
    tts_until_mono_ms: float,
) -> bool:
    """Reference-based speaker-to-mic `say` echo guard passing genuine imperative barge-ins."""
    if not last_tts_text or now_mono_ms > tts_until_mono_ms:
        return False
    if classify_reflex_intent(transcript)[0] == "abort":
        return False
    clean_u = re.sub(r"[^\u4e00-\u9fffA-Za-z0-9]", "", transcript).lower()
    clean_t = re.sub(r"[^\u4e00-\u9fffA-Za-z0-9]", "", last_tts_text).lower()
    if len(clean_u) < 3 or not clean_t:
        return False
    if clean_u in clean_t:
        return True
    t_set = set(clean_t)
    hits = sum(1 for ch in clean_u if ch in t_set)
    return (hits / len(clean_u)) >= 0.60


@dataclass(frozen=True)
class BuiltinBrowserVerbMeta:
    verb: str
    command_kind: str
    aliases: Tuple[str, ...]
    tier: VerbTier
    execution_kind: VerbExecutionKind
    scope: str
    capability: Optional[str] = None


# Single declarative metadata table mirroring `@openskydive/protocol/src/dsl.ts`
BUILTIN_BROWSER_VERBS: Tuple[BuiltinBrowserVerbMeta, ...] = (
    # Pointer & Mouse (5)
    BuiltinBrowserVerbMeta("move", "move", ("m",), "standard", "actuate", "pointer"),
    BuiltinBrowserVerbMeta("click", "click", ("c", "tap", "double_click", "dc", "triple_click"), "standard", "actuate", "mouseButton"),
    BuiltinBrowserVerbMeta("drag", "drag", (), "standard", "actuate", "mouseButton"),
    BuiltinBrowserVerbMeta("angle", "angle", (), "standard", "actuate", "pointer"),
    BuiltinBrowserVerbMeta("scroll", "scroll", ("s",), "standard", "actuate", "pointer"),
    # Holds & Keyboard (6)
    BuiltinBrowserVerbMeta("hold", "hold", (), "standard", "actuate", "keyboard"),
    BuiltinBrowserVerbMeta("release", "release", (), "pinned", "actuate", "passive"),
    BuiltinBrowserVerbMeta("text", "text", ("t",), "standard", "actuate", "keyboard"),
    BuiltinBrowserVerbMeta("press", "press", ("k",), "standard", "actuate", "keyboard"),
    BuiltinBrowserVerbMeta("hotkey", "hotkey", (), "standard", "actuate", "keyboard"),
    BuiltinBrowserVerbMeta("select", "select", (), "standard", "actuate", "mouseButton"),
    # Navigation, Sync & Client Gates/Probes (8)
    BuiltinBrowserVerbMeta("goto", "goto", (), "standard", "actuate", "navigation"),
    BuiltinBrowserVerbMeta("back", "back", (), "standard", "actuate", "navigation"),
    BuiltinBrowserVerbMeta("peek", "peek", (), "standard", "actuate", "passive"),
    BuiltinBrowserVerbMeta("confirm", "confirm", (), "pinned", "gate_or_probe", "mouseButton"),
    BuiltinBrowserVerbMeta("confirm.cancel", "confirm_cancel", (), "pinned", "actuate", "passive"),
    BuiltinBrowserVerbMeta("sleep", "sleep", (), "standard", "actuate", "passive"),
    BuiltinBrowserVerbMeta("wait", "wait", (), "standard", "actuate", "passive"),
    BuiltinBrowserVerbMeta("inspect", "inspect", (), "standard", "gate_or_probe", "passive", capability="inspect"),
    # Liquid Glass Canvases & Raster Ink (8)
    BuiltinBrowserVerbMeta("platter", "platter", ("draw",), "standard", "actuate", "drawing", capability="canvases"),
    BuiltinBrowserVerbMeta("box", "box", ("rect", "fill"), "standard", "actuate", "drawing", capability="canvases"),
    BuiltinBrowserVerbMeta("circle", "circle", (), "standard", "actuate", "drawing", capability="canvases"),
    BuiltinBrowserVerbMeta("arc", "arc", (), "standard", "actuate", "drawing", capability="canvases"),
    BuiltinBrowserVerbMeta("line", "line", ("polyline",), "standard", "actuate", "drawing", capability="canvases"),
    BuiltinBrowserVerbMeta("label", "label", (), "standard", "actuate", "drawing", capability="canvases"),
    BuiltinBrowserVerbMeta("ink", "ink", ("pen", "pen2", "pen3", "pen4", "pen5", "pen6", "pen7", "bg", "eraser", "text1"), "standard", "actuate", "drawing", capability="ink"),
    BuiltinBrowserVerbMeta("clear", "clear", ("annotations.clear",), "standard", "actuate", "drawing"),
    # Host Session / VFS / Timeline / Speech Effects (7 families, 8 entries)
    BuiltinBrowserVerbMeta("task", "task", ("task.request", "task.title", "task.activate", "task.queue", "task.finish", "task.dismiss"), "standard", "effect", "passive"),
    BuiltinBrowserVerbMeta("vfs", "vfs", ("vfs.write", "vfs.append", "vfs.read", "vfs.list", "vfs.search"), "standard", "effect", "passive"),
    BuiltinBrowserVerbMeta("vfs.patch", "vfs_patch", ("vfs_patch",), "standard", "effect", "passive"),
    BuiltinBrowserVerbMeta("context", "context", ("context.remaining", "context.new", "newcontext"), "standard", "effect", "passive"),
    BuiltinBrowserVerbMeta("history", "history", ("history.windows", "history.items"), "standard", "effect", "passive"),
    BuiltinBrowserVerbMeta("say", "say", (), "standard", "effect", "passive"),
    BuiltinBrowserVerbMeta("idle", "idle", (".", "<idle>"), "pinned", "effect", "passive"),
    BuiltinBrowserVerbMeta("stop", "stop", ("hangup",), "pinned", "effect", "passive"),
)


# ---------------------------------------------------------------------------
# Spatial Grounding (`Norm1000`) & Pointer Fitts-Law Calibration
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class Norm1000:
    """Normalized `[0, 1000]` coordinate invariant (`Norm1000` in Rattle `lib.rt`)."""

    val: int

    def __init__(self, raw: Union[int, float]) -> None:
        clamped = max(0, min(1000, int(round(raw))))
        object.__setattr__(self, "val", clamped)

    def to_px(self, span: int) -> int:
        return (self.val * max(0, int(span))) // 1000


def map_dsl_coord(
    raw_x: float,
    raw_y: float,
    coord_space: StreamCoordSpace = "norm1000",
    viewport_width: int = 1280,
    viewport_height: int = 800,
) -> Tuple[int, int]:
    if coord_space == "norm1000":
        return Norm1000(raw_x).to_px(viewport_width), Norm1000(raw_y).to_px(viewport_height)
    return int(round(raw_x)), int(round(raw_y))


def parse_coord_pair(
    token: str,
    coord_space: StreamCoordSpace = "norm1000",
    viewport_width: int = 1280,
    viewport_height: int = 800,
) -> Optional[Tuple[int, int, bool]]:
    m = re.match(r"^\s*([+-]?\d+(?:\.\d+)?)\s*,\s*([+-]?\d+(?:\.\d+)?)\s*$", token)
    if not m:
        return None
    sx, sy = m.group(1), m.group(2)
    rx, ry = float(sx), float(sy)
    is_rel = sx[0] in ("+", "-") or sy[0] in ("+", "-")
    if is_rel:
        return int(round(rx)), int(round(ry)), True
    px, py = map_dsl_coord(rx, ry, coord_space, viewport_width, viewport_height)
    return px, py, False


def compute_pointer_move_duration_ms(
    distance_px: float,
    explicit_speed: Optional[float] = None,
    preset: CursorSpeedPreset = "balanced",
) -> int:
    if distance_px <= 1 or preset == "fast":
        return 0
    if explicit_speed is not None:
        if explicit_speed > 5200:
            return 0
        return int(round((distance_px / max(1.0, explicit_speed)) * 1000.0))
    base_speed = 2600.0 if preset == "deliberate" else 5200.0
    ref_ms = (600.0 / base_speed) * 1000.0
    scaled = ref_ms * (math.log2(1.0 + distance_px / 75.0) / math.log2(1.0 + 600.0 / 75.0))
    return max(12, min(320, int(round(scaled))))


# ---------------------------------------------------------------------------
# Causal `DisplayFrameFence` & `SleepCreditCalculator`
# ---------------------------------------------------------------------------


@dataclass
class FenceVerdict:
    stale: bool
    code: Optional[FenceRejectionCode] = None
    reason: Optional[str] = None


class DisplayFrameFence:
    """Causal display frame fence (`DisplayFrameFence` parity)."""

    def __init__(self) -> None:
        self._retired_ts: float = 0.0
        self._tab_generation: int = 1
        self._nav_seq: int = 0
        self._stale_nav_drops: int = 0
        self._awaiting_fresh_picture: bool = False
        self._latest_frame_ts: float = 0.0

    @property
    def nav_seq(self) -> int:
        return self._nav_seq

    @property
    def stale_nav_drops(self) -> int:
        return self._stale_nav_drops

    @property
    def retired_ts(self) -> float:
        return self._retired_ts

    @property
    def tab_generation(self) -> int:
        return self._tab_generation

    @property
    def has_current_picture(self) -> bool:
        return not self._awaiting_fresh_picture

    @property
    def latest_frame_ts(self) -> float:
        return self._latest_frame_ts

    def mark_awaiting_fresh_picture(self) -> None:
        self._awaiting_fresh_picture = True

    def observe_frame(self, capture_ts: float, tab_generation: Optional[int] = None) -> None:
        self._awaiting_fresh_picture = False
        if capture_ts > self._latest_frame_ts:
            self._latest_frame_ts = capture_ts
        if tab_generation is not None and tab_generation > self._tab_generation:
            self._tab_generation = tab_generation

    def retire_up_to(self, timestamp_ms: float) -> None:
        if timestamp_ms > self._retired_ts:
            self._retired_ts = timestamp_ms

    def advance_tab_generation(
        self,
        latest_timestamp_ms: Optional[float] = None,
        require_fresh_picture: bool = False,
    ) -> int:
        self._tab_generation += 1
        if latest_timestamp_ms is not None:
            self.retire_up_to(latest_timestamp_ms)
        if require_fresh_picture:
            self._awaiting_fresh_picture = True
        return self._tab_generation

    def sync_tab_generation(
        self,
        target_generation: int,
        latest_timestamp_ms: Optional[float] = None,
    ) -> int:
        if target_generation > self._tab_generation:
            self._tab_generation = target_generation
            if latest_timestamp_ms is not None:
                self.retire_up_to(latest_timestamp_ms)
        return self._tab_generation

    def check(
        self,
        input_frame_capture_ts: float,
        command_tab_generation: int,
        max_model_lag_ms: Optional[float] = None,
    ) -> FenceVerdict:
        if self._awaiting_fresh_picture:
            return FenceVerdict(
                True,
                "missing_display_picture",
                "Skipped OpenSkydive command without a current display picture.",
            )
        if command_tab_generation < self._tab_generation:
            return FenceVerdict(
                True,
                "stale_input_context",
                f"Stale tab generation ({command_tab_generation} < {self._tab_generation}).",
            )
        if input_frame_capture_ts < self._retired_ts:
            return FenceVerdict(
                True,
                "stale_input_context",
                f"Stale input context ({input_frame_capture_ts} < {self._retired_ts}).",
            )
        if (
            max_model_lag_ms is not None
            and max_model_lag_ms > 0
            and self._latest_frame_ts > 0
            and input_frame_capture_ts > 0
            and (self._latest_frame_ts - input_frame_capture_ts) > max_model_lag_ms
        ):
            lag = self._latest_frame_ts - input_frame_capture_ts
            return FenceVerdict(
                True,
                "lag_circuit_breaker",
                f"Model fell behind live video ({lag:.0f}ms > {max_model_lag_ms:.0f}ms).",
            )
        return FenceVerdict(False)

    def step_action_coordinate_fence(
        self,
        verb_or_line: str,
        requires_fresh_coords: Optional[bool] = None,
        triggers_nav: Optional[bool] = None,
    ) -> Dict[str, Any]:
        """Post-Navigation Stale-Coordinate Fence (`Concurrency.antt` Theorem 21)."""
        inferred = classify_action_nav_and_coords(verb_or_line)
        req_c = inferred["requires_fresh_coords"] if requires_fresh_coords is None else requires_fresh_coords
        trig_n = inferred["triggers_nav"] if triggers_nav is None else triggers_nav
        if req_c and self._awaiting_fresh_picture:
            self._stale_nav_drops += 1
            return {
                "allowed": False,
                "nav_seq": self._nav_seq,
                "code": "stale_post_nav_coords",
            }
        if trig_n:
            self._nav_seq += 1
            self._awaiting_fresh_picture = True
        return {"allowed": True, "nav_seq": self._nav_seq}


class SleepCreditCalculator:
    """Deducts network + inference RTT already elapsed since `grounding_capture_ts` from `sleep N`."""

    def __init__(self, collapse_sleep: bool = True) -> None:
        self.collapse_sleep = collapse_sleep
        self._grounding_ts: float = 0.0
        self._credit_used_ms: float = 0.0
        self._consecutive_slept_ms: float = 0.0
        self._bootstrap_credit_ms: float = 0.0

    def seed_bootstrap_credit(self, elapsed_credit_ms: float) -> None:
        self._bootstrap_credit_ms = max(0.0, float(int(elapsed_credit_ms)))

    def on_non_sleep_action(self) -> None:
        self._consecutive_slept_ms = 0.0

    def compute_delay(self, requested_ms: float, grounding_capture_ts: float, now_ms: float) -> Dict[str, Any]:
        if grounding_capture_ts != self._grounding_ts:
            self._grounding_ts = grounding_capture_ts
            self._credit_used_ms = 0.0
            self._consecutive_slept_ms = 0.0

        effective_target = (
            max(0.0, requested_ms - self._consecutive_slept_ms)
            if self.collapse_sleep
            else max(0.0, requested_ms)
        )
        elapsed = max(0.0, now_ms - grounding_capture_ts) if grounding_capture_ts > 0 else 0.0
        rtt_credit = max(0.0, elapsed - self._credit_used_ms)
        rtt_applied = min(effective_target, rtt_credit)
        after_rtt = effective_target - rtt_applied
        boot_applied = min(after_rtt, self._bootstrap_credit_ms)
        self._bootstrap_credit_ms -= boot_applied

        credit_applied = rtt_applied + boot_applied
        remaining = max(0.0, effective_target - credit_applied)
        self._credit_used_ms += rtt_applied
        self._consecutive_slept_ms += credit_applied + remaining
        return {
            "remaining_ms": remaining,
            "credit_applied_ms": credit_applied,
            "log": f"Sleep delay: {remaining:.0f} ms ({credit_applied:.0f} ms covered by request/reply).",
        }


# ---------------------------------------------------------------------------
# In-Memory Virtual File System (`vfs.*` & `*** Begin Patch`)
# ---------------------------------------------------------------------------

MAX_VFS_SNAPSHOT_BYTES = 7 * 1024 * 1024


@dataclass
class VFSFileEntry:
    path: str
    content: str
    revision: int
    updated_at: float


class VirtualFileSystem:
    """In-memory VFS with optimistic `revision` (`0` at cold start) and `*** Begin Patch`."""

    def __init__(self, initial_files: Optional[Mapping[str, str]] = None) -> None:
        now = time.time() * 1000.0
        self._files: Dict[str, VFSFileEntry] = {
            "memory.md": VFSFileEntry(
                path="memory.md",
                content=(initial_files or {}).get("memory.md", "# Account Memory\n"),
                revision=0,
                updated_at=now,
            ),
            "preferences.md": VFSFileEntry(
                path="preferences.md",
                content=(initial_files or {}).get("preferences.md", "# User Preferences\n"),
                revision=0,
                updated_at=now,
            ),
        }
        self._mutations = 0
        if initial_files:
            for k, v in initial_files.items():
                if k not in ("memory.md", "preferences.md"):
                    self.write(k, v)

    @property
    def revision(self) -> int:
        return self._mutations

    @property
    def mutation_count(self) -> int:
        return self._mutations

    @staticmethod
    def _norm(path: str) -> str:
        return path.strip().lstrip("/")

    def list(self, prefix: str = "") -> List[VFSFileEntry]:
        p = self._norm(prefix)
        return sorted(
            (f for f in self._files.values() if not p or f.path.startswith(p)),
            key=lambda e: e.path,
        )

    def read(self, path: str, offset_line: int = 1, limit_lines: int = 200) -> str:
        entry = self._files.get(self._norm(path))
        if entry is None:
            return f"(File not found: {path})"
        lines = entry.content.split("\n")
        start = max(0, offset_line - 1)
        return "\n".join(f"{start + i + 1}| {ln}" for i, ln in enumerate(lines[start : start + limit_lines]))

    def read_raw(self, path: str) -> Optional[str]:
        entry = self._files.get(self._norm(path))
        return entry.content if entry else None

    def write(self, path: str, content: str) -> VFSFileEntry:
        norm = self._norm(path)
        prev = self._files.get(norm)
        nxt = VFSFileEntry(
            path=norm,
            content=content,
            revision=(prev.revision if prev else 0) + 1,
            updated_at=time.time() * 1000.0,
        )
        self._files[norm] = nxt
        self._mutations += 1
        return nxt

    def append(self, path: str, content: str) -> VFSFileEntry:
        norm = self._norm(path)
        prev = self._files.get(norm)
        base = prev.content if prev else ""
        sep = "\n" if base and not base.endswith("\n") else ""
        return self.write(norm, f"{base}{sep}{content}")

    def delete(self, path: str) -> bool:
        existed = self._files.pop(self._norm(path), None) is not None
        if existed:
            self._mutations += 1
        return existed

    def search(self, query: str) -> str:
        q = query.strip().lower()
        if not q:
            return "(Empty search query)"
        hits: List[str] = []
        for f in self.list():
            for idx, ln in enumerate(f.content.split("\n"), start=1):
                if q in ln.lower():
                    hits.append(f"{f.path}:{idx}: {ln}")
        return "\n".join(hits) if hits else f'(No matches for "{query}")'

    def apply_patch(self, patch_text: str) -> Dict[str, List[str]]:
        lines = patch_text.replace("\r\n", "\n").split("\n")
        begin_idx = next((i for i, l in enumerate(lines) if l.strip() == "*** Begin Patch"), -1)
        end_idx = next((i for i, l in enumerate(lines) if l.strip() == "*** End Patch"), -1)
        if begin_idx == -1 or end_idx == -1 or end_idx <= begin_idx:
            return {"applied": [], "errors": ["Missing *** Begin Patch / *** End Patch markers"]}

        body = lines[begin_idx + 1 : end_idx]
        applied: List[str] = []
        errors: List[str] = []
        i = 0
        while i < len(body):
            header = body[i].strip()
            if not header:
                i += 1
                continue
            if header.startswith("*** Add File:"):
                path = self._norm(header[len("*** Add File:") :])
                i += 1
                added: List[str] = []
                while i < len(body) and not body[i].startswith("*** "):
                    ln = body[i]
                    added.append(ln[1:] if ln.startswith("+") else ln)
                    i += 1
                self.write(path, "\n".join(added))
                applied.append(f"added {path}")
                continue
            if header.startswith("*** Delete File:"):
                path = self._norm(header[len("*** Delete File:") :])
                self.delete(path)
                applied.append(f"deleted {path}")
                i += 1
                continue
            if header.startswith("*** Update File:"):
                path = self._norm(header[len("*** Update File:") :])
                i += 1
                chunk: List[str] = []
                while i < len(body) and not body[i].startswith("*** "):
                    chunk.append(body[i])
                    i += 1
                existing = self._files.get(path)
                if existing is None:
                    errors.append(f"Cannot update missing file: {path}")
                    continue
                ok, res = self._apply_hunks(existing.content, chunk)
                if ok:
                    self.write(path, res)
                    applied.append(f"updated {path}")
                else:
                    errors.append(f"{path}: {res}")
                continue
            i += 1
        return {"applied": applied, "errors": errors}

    @staticmethod
    def _apply_hunks(original: str, hunk_lines: List[str]) -> Tuple[bool, str]:
        file_lines = original.split("\n")
        hunks: List[List[str]] = []
        cur: List[str] = []
        for ln in hunk_lines:
            if ln.startswith("@@"):
                if cur:
                    hunks.append(cur)
                cur = []
            else:
                cur.append(ln)
        if cur:
            hunks.append(cur)

        search_start = 0
        for hunk in hunks:
            old_block: List[str] = []
            new_block: List[str] = []
            for ln in hunk:
                if ln.startswith("-"):
                    old_block.append(ln[1:])
                elif ln.startswith("+"):
                    new_block.append(ln[1:])
                elif ln.startswith(" "):
                    old_block.append(ln[1:])
                    new_block.append(ln[1:])
                else:
                    old_block.append(ln)
                    new_block.append(ln)
            if not old_block:
                file_lines.extend(new_block)
                continue
            match_at = -1
            for pos in range(search_start, len(file_lines) - len(old_block) + 1):
                if file_lines[pos : pos + len(old_block)] == old_block:
                    match_at = pos
                    break
            if match_at == -1:
                return False, f'Context anchor not found for: "{old_block[0]}"'
            file_lines[match_at : match_at + len(old_block)] = new_block
            search_start = match_at + len(new_block)
        return True, "\n".join(file_lines)

    def snapshot_digest(self, max_chars: int = 1200) -> str:
        parts = [
            f"### {f.path} (rev {f.revision})\n{f.content.strip()}"
            for f in self.list()
            if f.content.strip()
        ]
        joined = "\n\n".join(parts)
        return joined if len(joined) <= max_chars else f"{joined[:max_chars]}..."

    def export_state_snapshot(self) -> Dict[str, Any]:
        snap = {
            "revision": self._mutations,
            "files": [{"path": f.path, "content": f.content, "revision": f.revision} for f in self.list()],
        }
        raw = json.dumps(snap, ensure_ascii=False).encode("utf-8")
        if len(raw) > MAX_VFS_SNAPSHOT_BYTES:
            raise ValueError(f"VFS snapshot exceeds {MAX_VFS_SNAPSHOT_BYTES} bytes ({len(raw)} bytes).")
        return snap

    def restore_state_snapshot(self, snapshot: Mapping[str, Any], force: bool = False) -> Dict[str, Any]:
        raw = json.dumps(dict(snapshot), ensure_ascii=False).encode("utf-8")
        if len(raw) > MAX_VFS_SNAPSHOT_BYTES:
            raise ValueError(f"VFS snapshot exceeds {MAX_VFS_SNAPSHOT_BYTES} bytes ({len(raw)} bytes).")
        incoming_rev = int(snapshot.get("revision", 0))
        if not force and incoming_rev < self._mutations:
            return {"applied": False, "revision": self._mutations, "conflict_revision": self._mutations}
        now = time.time() * 1000.0
        self._files.clear()
        for entry in snapshot.get("files", ()):
            norm = self._norm(str(entry["path"]))
            if norm:
                self._files[norm] = VFSFileEntry(
                    path=norm,
                    content=str(entry["content"]),
                    revision=max(0, int(entry.get("revision", 0))),
                    updated_at=now,
                )
        self._files.setdefault("memory.md", VFSFileEntry("memory.md", "# Account Memory\n", 0, now))
        self._files.setdefault("preferences.md", VFSFileEntry("preferences.md", "# User Preferences\n", 0, now))
        self._mutations = max(self._mutations, incoming_rev)
        return {"applied": True, "revision": self._mutations}


# ---------------------------------------------------------------------------
# Zero-`eval` Declarative Extension Compiler (`compileDeclarativeExtension` parity)
# ---------------------------------------------------------------------------


def _match_single_glob(u: str, p: str) -> bool:
    if p == "*":
        return True
    if "*" not in p:
        return p in u
    pos = 0
    for part in (seg for seg in p.split("*") if seg):
        idx = u.find(part, pos)
        if idx == -1:
            return False
        pos = idx + len(part)
    return True


def _match_url_pattern(url: Optional[str], pattern: str) -> bool:
    if not url or not pattern:
        return False
    u = url.lower()
    branches = [seg.strip().lower() for seg in pattern.split("|") if seg.strip()]
    return any(_match_single_glob(u, b) for b in branches)


def _interpolate(tpl: str, vars_map: Mapping[str, Any]) -> str:
    return re.sub(
        r"\{\{\s*([a-zA-Z0-9_]+)\s*\}\}",
        lambda m: "" if vars_map.get(m.group(1)) is None else str(vars_map[m.group(1)]),
        tpl,
    )


def _g(d: Mapping[str, Any], snake: str, camel: str, default: Any = None) -> Any:
    if snake in d:
        return d[snake]
    return d.get(camel, default)


def compile_declarative_extension(
    manifest_or_json: Union[str, Mapping[str, Any]],
    coord_space: StreamCoordSpace = "norm1000",
    viewport_width: int = 1280,
    viewport_height: int = 800,
) -> Callable[[ExtensionAPI], None]:
    """
    Compiles a JSON/dict declarative plugin manifest into a standard `ExtensionAPI` plugin
    with zero `eval`. Accepts both snake_case and camelCase keys so exact TypeScript / Rattle
    plugin JSON files (`examples/rattle-plugins/*.json`) load unmodified in Python!
    """
    manifest = json.loads(manifest_or_json) if isinstance(manifest_or_json, str) else dict(manifest_or_json)
    ext_name = str(manifest.get("name") or manifest.get("id") or "").strip()
    if not ext_name:
        raise ValueError('Declarative extension manifest requires a non-empty "name" or "id".')

    # Normalize Rattle-style top-level `url_glob` + `verb_mask` + `prompt_rules` seamlessly
    vm = manifest.get("verb_mask")
    deferred_set = set(vm.get("unmask_deferred") or ()) if isinstance(vm, Mapping) else set()

    def _extension(pi: ExtensionAPI) -> None:
        pi.name(ext_name)

        for flag_name, fspec in (manifest.get("flags") or {}).items():
            default_val = fspec.get("default") if isinstance(fspec, Mapping) else fspec
            pi.register_flag(flag_name, default_val)

        for wkey, wspec in (manifest.get("widgets") or {}).items():
            if isinstance(wspec, DuplexWidgetSpec):
                pi.ui.set_widget(wkey, wspec)
            elif isinstance(wspec, Mapping):
                pi.ui.set_widget(
                    wkey,
                    DuplexWidgetSpec(
                        title=wspec.get("title"),
                        lines=list(wspec.get("lines", ())),
                        markdown=wspec.get("markdown"),
                        tone=wspec.get("tone", "info"),
                    ),
                )

        prompt_parts: List[str] = []
        raw_snip = str(_g(manifest, "prompt_snippet", "promptSnippet", "") or "").strip()
        if raw_snip:
            prompt_parts.append(raw_snip)
        for pr in manifest.get("prompt_rules") or ():
            if str(pr).strip():
                prompt_parts.append(str(pr).strip())
        snippet = "\n".join(prompt_parts)
        when_flag = _g(manifest, "prompt_when_flag", "promptWhenFlag")
        if snippet:
            pi.on(
                "before_prompt",
                lambda prompt, ctx: (
                    prompt if (when_flag and not ctx.get_flag(when_flag)) else f"{prompt}\n\n{snippet}"
                ),
            )

        url_rules: List[Mapping[str, Any]] = list(_g(manifest, "url_rules", "urlRules", ()))
        if not url_rules and manifest.get("url_glob") and isinstance(vm, Mapping):
            has_mask = bool(vm.get("restrict_core")) or bool(vm.get("unmask_deferred"))
            if has_mask:
                url_rules.append(
                    {
                        "match_url": manifest["url_glob"],
                        "allow_only": list(vm.get("allow_only") or ()) if vm.get("restrict_core") else None,
                        "unmask_deferred": list(vm.get("unmask_deferred") or ()),
                    }
                )
        if url_rules:
            def _on_percept(p: Any, ctx: ExtensionContext) -> Any:
                is_frame = (isinstance(p, Mapping) and p.get("kind") == "frame") or isinstance(p, StreamVideoFrame)
                if not is_frame:
                    return p
                url = p.get("url") if isinstance(p, Mapping) else p.url
                matched = next(
                    (r for r in url_rules if _match_url_pattern(url, str(_g(r, "match_url", "matchUrl", "")))),
                    None,
                )
                prev_pill = ctx.state.get("active_status_key")
                if matched is None:
                    if ctx.state.get("url_mask_active"):
                        ctx.set_verb_mask(None)
                        ctx.state["url_mask_active"] = False
                    if prev_pill:
                        ctx.ui.set_status(prev_pill, None)
                        ctx.state.pop("active_status_key", None)
                    ctx.state.pop("active_url_rule", None)
                    return p

                ctx.state["active_url_rule"] = matched
                allow_only = _g(matched, "allow_only", "allowOnly")
                unmask_def = _g(matched, "unmask_deferred", "unmaskDeferred")
                if allow_only is not None or unmask_def is not None:
                    ctx.set_verb_mask(
                        VerbMaskRule(
                            allow_only=list(allow_only) if allow_only is not None else None,
                            unmask_deferred=list(unmask_def or ()),
                        )
                    )
                    ctx.state["url_mask_active"] = True
                elif ctx.state.get("url_mask_active"):
                    ctx.set_verb_mask(None)
                    ctx.state["url_mask_active"] = False

                pill = _g(matched, "status_pill", "statusPill")
                if isinstance(pill, Mapping) and "key" in pill and "text" in pill:
                    if prev_pill and prev_pill != pill["key"]:
                        ctx.ui.set_status(prev_pill, None)
                    ctx.ui.set_status(str(pill["key"]), str(pill["text"]))
                    ctx.state["active_status_key"] = str(pill["key"])

                if _g(matched, "suppress_frame", "suppressFrame"):
                    return {"action": "suppress", "reason": f"URL rule matched: {_g(matched, 'match_url', 'matchUrl')}"}
                return p

            pi.on("percept", _on_percept)
            pi.on(
                "session_start",
                lambda _ev, ctx: _on_percept(ctx.latest_frame, ctx) if ctx.latest_frame is not None else None,
            )

        block_rules: List[Mapping[str, Any]] = list(_g(manifest, "block_verbs", "blockVerbs", ()))
        action_guards: List[Mapping[str, Any]] = list(manifest.get("action_guards") or ())
        has_click_rewrite = any(_g(r, "rewrite_click_to_confirm_ms", "rewriteClickToConfirmMs") for r in url_rules)
        if block_rules or action_guards or has_click_rewrite:
            def _on_before_action(imp: Any, ctx: ExtensionContext) -> Dict[str, Any]:
                cmd = imp.update.action if isinstance(imp.update.action, Mapping) else {}
                lf = ctx.latest_frame
                lf_url = lf.url if isinstance(lf, StreamVideoFrame) else (lf.get("url") if isinstance(lf, Mapping) else None)
                lf_grounding = (
                    (lf.ui_grounding or "")
                    if isinstance(lf, StreamVideoFrame)
                    else str(lf.get("ui_grounding", "") if isinstance(lf, Mapping) else "")
                )

                for b in block_rules:
                    wf = _g(b, "when_flag", "whenFlag")
                    if wf and not ctx.get_flag(wf):
                        continue
                    bv = str(b.get("verb", "")).strip().lower()
                    if (imp.verb or "").lower() == bv or str(cmd.get("kind", "")).lower() == bv:
                        return {"action": "block", "reason": str(b.get("reason", f"Blocked {bv}"))}

                for g in action_guards:
                    mv = str(g.get("match_verb", "")).strip().lower()
                    if mv and (imp.verb or "").lower() != mv and str(cmd.get("kind", "")).lower() != mv:
                        continue
                    needle = str(g.get("when_grounding_contains", "") or "")
                    if needle and needle not in lf_grounding:
                        continue
                    eff = str(g.get("effect", "block"))
                    reason = str(g.get("reason", "Guarded by safety valve"))
                    if eff == "rewrite_confirm":
                        dur_ms = int(g.get("confirm_timeout_ms", 5000))
                        return {
                            "action": "rewrite",
                            "reason": reason,
                            "command": {
                                "kind": "confirm",
                                "duration_ms": dur_ms,
                                "x": cmd.get("x"),
                                "y": cmd.get("y"),
                                "reason": reason,
                                "scope": "mouseButton",
                            },
                        }
                    return {"action": "block", "reason": reason}

                if imp.update.op == "ready" and cmd.get("kind") == "click" and "x" in cmd and "y" in cmd:
                    active_rule = ctx.state.get("active_url_rule") or next(
                        (r for r in url_rules if _match_url_pattern(lf_url, str(_g(r, "match_url", "matchUrl", "")))),
                        None,
                    )
                    confirm_ms = _g(active_rule, "rewrite_click_to_confirm_ms", "rewriteClickToConfirmMs") if active_rule else None
                    if confirm_ms and int(confirm_ms) > 0:
                        reason = str(
                            _g(active_rule, "confirm_reason", "confirmReason")
                            or f"Confirm action on {_g(active_rule, 'match_url', 'matchUrl')}"
                        )
                        return {
                            "action": "rewrite",
                            "reason": reason,
                            "command": {
                                "kind": "confirm",
                                "duration_ms": int(confirm_ms),
                                "x": cmd["x"],
                                "y": cmd["y"],
                                "reason": reason,
                                "scope": "mouseButton",
                            },
                        }
                return {"action": "allow"}

            pi.on("before_action", _on_before_action)

        for v in _g(manifest, "custom_verbs", "customVerbs", ()):
            _register_declarative_verb(pi, v, coord_space, viewport_width, viewport_height, deferred_set)

        raw_cmds = manifest.get("commands")
        if isinstance(raw_cmds, Mapping):
            for cname, cdesc in raw_cmds.items():
                pi.register_command(str(cname), lambda _a, _c, d=str(cdesc): d, description=str(cdesc))
        else:
            for cmd_spec in raw_cmds or ():
                _register_declarative_command(pi, cmd_spec)

        for sc_spec in manifest.get("shortcuts") or ():
            _register_declarative_shortcut(pi, sc_spec)

    return _extension


def _register_declarative_verb(
    pi: ExtensionAPI,
    v: Mapping[str, Any],
    coord_space: StreamCoordSpace,
    viewport_width: int,
    viewport_height: int,
    deferred_set: Optional[set[str]] = None,
) -> None:
    verb_name = str(v["verb"])
    expand_lines: List[str] = list(v.get("expand_lines") or ())
    vfs_record = v.get("vfs_record_path")
    default_tier: VerbTier = "deferred" if (deferred_set and verb_name in deferred_set) else "standard"
    mode = str(_g(v, "arg_mode", "argMode", "bbox_or_coord_note" if expand_lines else "text"))
    vfs_write = _g(v, "vfs_write_path", "vfsWritePath")
    vfs_append = _g(v, "vfs_append_path", "vfsAppendPath") or vfs_record
    emit_tpl = _g(v, "emit_dsl_template", "emitDslTemplate")
    fb_tpl = _g(v, "feedback_template", "feedbackTemplate")

    def _parse(raw_args: str, _raw_line: str, _verb_tok: str) -> Optional[Dict[str, Any]]:
        trimmed = raw_args.strip()
        if mode == "bbox_or_coord_note":
            if ":" not in trimmed:
                return None
            left, right = trimmed.split(":", 1)
            nums = [int(round(float(x.strip()))) for x in left.split(",") if x.strip()]
            note = right.strip()
            if not note or len(nums) not in (2, 4):
                return None
            if len(nums) == 4:
                x1, y1, x2, y2 = nums
                cx, cy = (x1 + x2) // 2, (y1 + y2) // 2
                bbox = f"{x1},{y1},{x2},{y2}"
            else:
                cx, cy = nums
                x1, y1, x2, y2 = cx, cy, cx, cy
                bbox = f"{cx},{cy}"
            p = {
                "bbox": bbox,
                "x1": x1,
                "y1": y1,
                "x2": x2,
                "y2": y2,
                "cx": cx,
                "cy": cy,
                "x": cx,
                "y": cy,
                "note": note,
                "text": note,
                "rawArgs": trimmed,
            }
            return {"action": {"kind": "custom", "verb": verb_name, "params": p}, "params": p, "preview": (cx, cy)}
        if mode == "none":
            if trimmed:
                return None
            p = {"rawArgs": "", "raw_args": ""}
            return {"action": {"kind": "custom", "verb": verb_name, "params": p}, "params": p}
        if mode == "text":
            if not trimmed:
                return None
            p = {"text": trimmed, "rawArgs": trimmed, "raw_args": trimmed}
            return {"action": {"kind": "custom", "verb": verb_name, "params": p}, "params": p}
        if mode == "coord":
            pt = parse_coord_pair(trimmed, coord_space, viewport_width, viewport_height)
            if not pt:
                return None
            p = {"x": pt[0], "y": pt[1], "rawArgs": trimmed, "raw_args": trimmed}
            return {"action": {"kind": "custom", "verb": verb_name, "params": p}, "params": p, "preview": (pt[0], pt[1])}
        if ":" not in trimmed:
            return None
        left, right = trimmed.split(":", 1)
        pt = parse_coord_pair(left.strip(), coord_space, viewport_width, viewport_height)
        txt = right.strip()
        if not pt or not txt:
            return None
        p = {"x": pt[0], "y": pt[1], "text": txt, "rawArgs": trimmed, "raw_args": trimmed}
        return {"action": {"kind": "custom", "verb": verb_name, "params": p}, "params": p, "preview": (pt[0], pt[1])}

    def _execute(params: Mapping[str, Any], ctx: ExtensionContext) -> Optional[str]:
        vars_map = dict(params)
        vars_map.setdefault("rawArgs", params.get("raw_args", ""))
        if vfs_write and ctx.vfs is not None:
            ctx.vfs.write(_interpolate(str(vfs_write), vars_map), _interpolate(str(fb_tpl or "{{text}}"), vars_map))
        if vfs_append and ctx.vfs is not None:
            line = str(params.get("note") or params.get("text") or vars_map.get("rawArgs", ""))
            ctx.vfs.append(_interpolate(str(vfs_append), vars_map), f"{line}\n")
        if expand_lines:
            rendered = "\n".join(line.format(**vars_map) for line in expand_lines)
            ctx.emit_dsl(rendered)
        if emit_tpl:
            ctx.emit_dsl(_interpolate(str(emit_tpl), vars_map))
        return _interpolate(str(fb_tpl), vars_map) if fb_tpl else None

    pi.register_verb(
        CoreVerbSpec(
            verb=verb_name,
            aliases=tuple(v.get("aliases") or ()),
            tier=v.get("tier", default_tier),
            syntax=str(v.get("syntax", verb_name)),
            guideline=v.get("guideline") or v.get("description"),
            parse=_parse,
            execute=_execute,
        )
    )


def _run_bundle(spec: Mapping[str, Any], args: str, ctx: ExtensionContext) -> Optional[str]:
    vars_map = {"args": args}
    pr = _g(spec, "preempt_reason", "preemptReason")
    if pr:
        ctx.preempt(_interpolate(str(pr), vars_map))
    if "setVerbMask" in spec or "set_verb_mask" in spec:
        raw_mask = _g(spec, "set_verb_mask", "setVerbMask")
        if raw_mask is None:
            ctx.set_verb_mask(None)
        elif isinstance(raw_mask, Mapping):
            ctx.set_verb_mask(
                VerbMaskRule(
                    allow_only=_g(raw_mask, "allow_only", "allowOnly"),
                    unmask_deferred=tuple(_g(raw_mask, "unmask_deferred", "unmaskDeferred") or ()),
                )
            )
    sm = _g(spec, "set_model", "setModel")
    if isinstance(sm, Mapping):
        ctx.set_model(
            provider=sm.get("provider"),
            model=sm.get("model"),
            endpoint=sm.get("endpoint"),
            reasoning_effort=_g(sm, "reasoning_effort", "reasoningEffort"),
        )
    ed = _g(spec, "emit_dsl", "emitDsl")
    if ed:
        ctx.emit_dsl(_interpolate(str(ed), vars_map))
    st = _g(spec, "steer_text", "steerText")
    if st:
        ctx.steer(_interpolate(str(st), vars_map))
    rep = spec.get("reply")
    return _interpolate(str(rep), vars_map) if rep else None


def _register_declarative_command(pi: ExtensionAPI, spec: Mapping[str, Any]) -> None:
    pi.register_command(
        str(spec["name"]),
        lambda args, ctx: _run_bundle(spec, args, ctx),
        description=spec.get("description"),
    )


def _register_declarative_shortcut(pi: ExtensionAPI, spec: Mapping[str, Any]) -> None:
    pi.register_shortcut(
        str(spec["shortcut"]),
        lambda ctx: _run_bundle(spec, "", ctx),
        description=spec.get("description"),
    )


# ---------------------------------------------------------------------------
# Minimalist Full-Duplex Browser Agent (`DuplexAgent` V2 Parity)
# ---------------------------------------------------------------------------

ConfirmGateHandler = Callable[[Dict[str, Any], ExtensionContext], Union[bool, Awaitable[bool]]]
InspectProbeHandler = Callable[[bool, ExtensionContext], Union[str, Awaitable[str]]]


class DuplexAgent:
    """
    Full-Duplex Browser Agent (`@openskydive/protocol` `DuplexAgent` parity).

    Wires all built-in browser DSL verbs (`BUILTIN_BROWSER_VERBS`), `VirtualFileSystem`,
    `DisplayFrameFence`, `SleepCreditCalculator`, 3-state `confirm` `ToolReceipt`,
    and prefix-clean `OutboundModelTurn` (`clean_text` + `ephemeral_tail`).
    """

    def __init__(
        self,
        coord_space: StreamCoordSpace = "norm1000",
        viewport_width: int = 1280,
        viewport_height: int = 800,
        base_prompt: str = "You are a real-time full-duplex browser agent.",
        extensions: Sequence[Callable[[ExtensionAPI], Any]] = (),
        ui_bindings: Optional[Dict[str, Any]] = None,
        flags: Optional[Dict[str, DuplexFlagValue]] = None,
        follow_up_mode: DuplexQueueMode = "one-at-a-time",
        on_confirm: Optional[ConfirmGateHandler] = None,
        on_inspect: Optional[InspectProbeHandler] = None,
        on_motor_updates: Optional[Callable[[List[StreamActionUpdate[Dict[str, Any], Any]], int], None]] = None,
        on_tool_feedback: Optional[Callable[[ToolResultEvent[Any]], None]] = None,
    ) -> None:
        self.coord_space = coord_space
        self.viewport_width = viewport_width
        self.viewport_height = viewport_height
        self.vfs = VirtualFileSystem()
        self.fence = DisplayFrameFence()
        self.sleep_credit = SleepCreditCalculator()
        self.latest_frame: Optional[StreamVideoFrame] = None
        self.on_confirm = on_confirm
        self.on_inspect = on_inspect
        self._pending_confirm_waiters: List[asyncio.Future[bool]] = []

        patch_block = MultilineBlockSpec(
            open_line="*** Begin Patch",
            close_line="*** End Patch",
            verb_name="vfs.patch",
            parse_block=lambda lines: {
                "action": {"kind": "vfs_patch", "patch": "\n".join(lines), "scope": "passive"},
                "params": {"patch": "\n".join(lines)},
            },
        )
        self.harness: DuplexHarness[Any, Dict[str, Any], Any] = DuplexHarness(
            base_prompt=base_prompt,
            ui_bindings=ui_bindings,
            flags=flags,
            follow_up_mode=follow_up_mode,
            multiline_blocks=[patch_block],
            on_action_updates=on_motor_updates,
            on_feedback=on_tool_feedback,
        )
        # Expose protocol state directly on `harness` so `ctx.vfs`, `ctx.fence`, `ctx.latest_frame` resolve
        self.harness.vfs = self.vfs  # type: ignore[attr-defined]
        self.harness.fence = self.fence  # type: ignore[attr-defined]
        self.harness.latest_frame = None  # type: ignore[attr-defined]

        self._register_all_builtin_verbs()
        for ext in extensions:
            self.use(ext)

    @property
    def kernel(self):
        return self.harness.kernel

    @property
    def ledger(self) -> TimelineLedger:
        return self.harness.ledger

    @property
    def epoch(self) -> int:
        return self.harness.epoch

    @property
    def generation(self) -> int:
        return self.harness.generation

    @property
    def is_quiescent(self) -> bool:
        return self.harness.is_quiescent

    def use(self, extension: Callable[[ExtensionAPI], Any]) -> "DuplexAgent":
        self.harness.use(extension)
        return self

    async def reload(self, extensions: Sequence[Callable[[ExtensionAPI], Any]] = ()) -> int:
        return await self.harness.reload(extensions)

    def watch(self) -> DuplexWatchHandle:
        return self.harness.watch()

    def on(self, event: Any, handler: Callable[..., Any]) -> None:
        self.harness.on(event, handler)

    def observe(self, channel_or_fn: Any, maybe_fn: Optional[Callable[..., Any]] = None) -> None:
        self.harness.observe(channel_or_fn, maybe_fn)

    def set_verb_mask(self, owner: str, rule: Optional[VerbMaskRule]) -> VerbMaskDelta:
        return self.harness.set_verb_mask(owner, rule)

    def get_active_verbs(self) -> Optional[List[str]]:
        return self.harness.get_active_verbs()

    def build_system_prompt(self) -> str:
        return self.harness.build_system_prompt()

    async def execute_command(self, raw_text: str) -> Dict[str, Any]:
        return await self.kernel.execute_command(raw_text, lambda m: self.harness._ctx(m))

    async def trigger_shortcut(self, chord: str) -> Dict[str, Any]:
        return await self.kernel.trigger_shortcut(chord, lambda m: self.harness._ctx(m))

    # ---------------- Sensory Stream & Outbound Prefix-Clean Projection ---------------- #

    def ingest_frame(self, frame: StreamVideoFrame) -> DuplexDeliverResult[Any]:
        self.fence.observe_frame(frame.capture_ts, frame.tab_generation)
        self.latest_frame = frame
        self.harness.latest_frame = frame  # type: ignore[attr-defined]
        res = self.harness.co_speak(frame)
        if res.accepted:
            if isinstance(res.percept, StreamVideoFrame):
                self.latest_frame = res.percept
                self.harness.latest_frame = res.percept  # type: ignore[attr-defined]
            if not self.latest_frame.deduped:
                self.ledger.append_media_span(frame_seq=self.latest_frame.frame_seq, epoch=self.epoch)
        return res

    def co_speak(self, percept: Any) -> DuplexDeliverResult[Any]:
        if isinstance(percept, str):
            self.ledger.append_text("user_text", percept, epoch=self.epoch)
            percept = {"kind": "speech_transcript", "text": percept, "final": True}
        return self.harness.co_speak(percept)

    def steer(self, percept: Any, reason: str = "user_barge_in") -> DuplexDeliverResult[Any]:
        if self.latest_frame is not None:
            self.fence.retire_up_to(self.latest_frame.capture_ts)
        if isinstance(percept, str):
            res = self.harness.steer({"kind": "steering_text", "text": percept}, reason=reason)
            if res.accepted:
                self.ledger.append_text("user_text", percept, epoch=self.epoch)
            return res
        return self.harness.steer(percept, reason=reason)

    def follow_up(self, percept: Any) -> DuplexDeliverResult[Any]:
        if isinstance(percept, str):
            percept = {"kind": "steering_text", "text": percept}
        return self.harness.follow_up(percept)

    def preempt(self, reason: str = "preempt") -> CorePreemptEvent[Any, Any, Any]:
        if self.latest_frame is not None:
            self.fence.retire_up_to(self.latest_frame.capture_ts)
        return self.harness.preempt(reason)

    def feed_tokens(self, chunk: str, source_epoch: Optional[int] = None) -> List[StreamActionUpdate[Dict[str, Any], Any]]:
        return self.harness.feed_tokens(chunk, source_epoch=source_epoch)

    def acknowledge_motor(self, completed_lines: Sequence[str], duration_ms: float = 0.5) -> CoreMotorAck:
        return self.harness.acknowledge_motor(completed_lines, duration_ms=duration_ms)

    def compact(self, note: Optional[str] = None) -> WindowResetSummary:
        fseq = self.latest_frame.frame_seq if self.latest_frame else None
        return self.harness.compact(note=note, warmup_frame_seq=fseq)

    def project_outbound_turn(
        self,
        role: Literal["user", "feedback"],
        clean_text: str,
        frame: Optional[StreamVideoFrame] = None,
    ) -> OutboundModelTurn:
        """
        Projects transient per-frame metadata (`frame_seq`, `url`, `ui_grounding`) exclusively
        onto `ephemeral_tail` via `transform_outbound` — keeping `clean_text` 100% prefix-cache invariant!
        """
        f = frame or self.latest_frame
        tail: Optional[str] = None
        if f is not None:
            parts = [f"[Frame #{f.frame_seq} | tabGen={f.tab_generation} | ts={int(f.capture_ts)}"]
            if f.url:
                parts.append(f" | url={f.url}")
            parts.append("]")
            header = "".join(parts)
            tail = f"{header}\n[UI Grounding]\n{f.ui_grounding}" if f.ui_grounding else header

        turn = OutboundModelTurn(role=role, clean_text=clean_text, ephemeral_tail=tail, frame=f)
        return self.kernel.apply_transform_outbound(turn, lambda m: self.harness._ctx(m))

    # ---------------- Built-in 34-Verb Registration ---------------- #

    def _coord(self, tok: str) -> Optional[Tuple[int, int, bool]]:
        return parse_coord_pair(tok, self.coord_space, self.viewport_width, self.viewport_height)

    def _preview_coord(self, partial_args: str, _verb: str) -> Optional[Tuple[int, int]]:
        m = re.match(r"^\s*([+-]?\d+(?:\.\d+)?)\s*,\s*([+-]?\d+(?:\.\d+)?)", partial_args)
        if not m:
            return None
        pt = self._coord(f"{m.group(1)},{m.group(2)}")
        return (pt[0], pt[1]) if pt else None

    def _register_all_builtin_verbs(self) -> None:
        for meta in BUILTIN_BROWSER_VERBS:
            self.harness.register_builtin_verb(self._build_builtin_spec(meta))

    def _build_builtin_spec(self, meta: BuiltinBrowserVerbMeta) -> CoreVerbSpec[Dict[str, Any], Any, Any]:
        v = meta.verb
        preview_fn = self._preview_coord if v in ("move", "click", "drag", "confirm") else None
        streaming_delta = v in ("text", "say")

        def _parse(raw_args: str, raw_line: str, verb_tok: str) -> Optional[Dict[str, Any]]:
            return self._parse_builtin(meta, raw_args, raw_line, verb_tok)

        execute_fn: Optional[Callable[[Any, ExtensionContext], Any]] = None
        if v == "confirm":
            execute_fn = self._exec_confirm
        elif v == "inspect":
            execute_fn = self._exec_inspect
        elif v in ("vfs", "vfs.patch", "context", "history", "task", "say", "idle", "stop"):
            execute_fn = self._exec_host_effect

        return CoreVerbSpec(
            verb=v,
            aliases=meta.aliases,
            tier=meta.tier,
            execution_kind=meta.execution_kind,
            capability=meta.capability,
            syntax=v,
            preview=preview_fn,
            streaming_delta=streaming_delta,
            parse=_parse,
            execute=execute_fn,
        )

    def _parse_builtin(
        self,
        meta: BuiltinBrowserVerbMeta,
        raw_args: str,
        _raw_line: str,
        verb_tok: str,
    ) -> Optional[Dict[str, Any]]:
        k = meta.command_kind
        args = raw_args.strip()

        if k in ("idle", "clear", "back"):
            if args:
                return None
            return {"action": {"kind": k, "scope": meta.scope}, "params": {"kind": k}}

        if k == "confirm_cancel":
            if args:
                return None
            for fut in list(self._pending_confirm_waiters):
                if not fut.done():
                    fut.set_result(False)
            self._pending_confirm_waiters.clear()
            return {"action": {"kind": k, "scope": meta.scope}, "params": {"kind": k}}

        if k == "stop":
            if verb_tok == "hangup":
                return None if args else {"action": {"kind": "stop", "hangup": True, "scope": "passive"}, "params": {"kind": "stop", "hangup": True}}
            return {"action": {"kind": "stop", "summary": args or None, "scope": "passive"}, "params": {"kind": "stop", "summary": args or None}}

        if k == "move":
            parts = args.split()
            if not parts:
                return None
            pt = self._coord(parts[0])
            if not pt:
                return None
            speed = float(parts[1]) if len(parts) > 1 else None
            act = {"kind": "move", "x": pt[0], "y": pt[1], "relative": pt[2] or None, "speed": speed, "scope": "pointer"}
            return {"action": act, "params": act, "preview": (pt[0], pt[1])}

        if k == "click":
            count = 3 if verb_tok == "triple_click" else (2 if verb_tok in ("double_click", "dc") else 1)
            button = "left"
            coord_str = args
            for b in ("left", "right", "middle"):
                if args.lower() == b or args.lower().startswith(f"{b} "):
                    button = b
                    coord_str = args[len(b) :].strip()
                    break
            if not coord_str:
                act = {"kind": "click", "button": button, "count": count, "scope": "mouseButton"}
                return {"action": act, "params": act}
            pt = self._coord(coord_str)
            if not pt:
                return None
            act = {"kind": "click", "button": button, "count": count, "x": pt[0], "y": pt[1], "scope": "mouseButton"}
            return {"action": act, "params": act, "preview": (pt[0], pt[1])}

        if k == "scroll":
            pt = self._coord(args)
            if pt:
                act = {"kind": "scroll", "dx": pt[0], "dy": pt[1], "scope": "pointer"}
                return {"action": act, "params": act}
            try:
                dy = int(round(float(args)))
                act = {"kind": "scroll", "dx": 0, "dy": dy, "scope": "pointer"}
                return {"action": act, "params": act}
            except ValueError:
                return None

        if k in ("sleep", "wait", "angle"):
            try:
                val = float(args) if args else 200.0
            except ValueError:
                return None
            field_name = "degrees" if k == "angle" else "duration_ms"
            act = {"kind": k, field_name: val, "scope": meta.scope}
            return {"action": act, "params": act}

        if k == "confirm":
            # `confirm <ms> <x,y> [: reason]` or `confirm <ms> [: reason]`
            head, _, reason = args.partition(":")
            tokens = head.strip().split()
            if not tokens:
                return None
            try:
                dur_ms = int(float(tokens[0]))
            except ValueError:
                return None
            x, y = None, None
            if len(tokens) > 1:
                pt = self._coord(tokens[1])
                if not pt:
                    return None
                x, y = pt[0], pt[1]
            act = {
                "kind": "confirm",
                "duration_ms": dur_ms,
                "x": x,
                "y": y,
                "reason": reason.strip() or "Confirm action",
                "scope": "mouseButton",
            }
            return {"action": act, "params": act, "preview": (x, y) if x is not None and y is not None else None}

        if k == "inspect":
            if args and args.lower() != "full":
                return None
            act = {"kind": "inspect", "full": args.lower() == "full", "scope": "passive"}
            return {"action": act, "params": act}

        if k == "vfs":
            # `vfs.write path : text`, `vfs.append path : text`, `vfs.read path`, `vfs.list [prefix]`, `vfs.search query`
            op = verb_tok.split(".", 1)[1] if "." in verb_tok else (args.split()[0] if args else "list")
            rest = args if "." in verb_tok else (args[len(op) :].strip() if args else "")
            act = {"kind": "vfs", "op": op, "arg": rest, "scope": "passive"}
            return {"action": act, "params": act}

        if k in ("context", "history", "task"):
            sub = verb_tok.split(".", 1)[1] if "." in verb_tok else ("new" if verb_tok == "newcontext" else args)
            act = {"kind": k, "op": sub, "arg": args, "scope": "passive"}
            return {"action": act, "params": act}

        if not args and k in ("text", "press", "hotkey", "goto", "say", "hold"):
            return None

        act = {"kind": k, "verb": verb_tok, "arg": args, "scope": meta.scope}
        return {"action": act, "params": act}

    async def _exec_confirm(self, params: Dict[str, Any], ctx: ExtensionContext) -> Dict[str, Any]:
        """Detached non-blocking `confirm` gate resolving 3-state `ToolReceipt` (`confirmed` / `review_cancelled` / `fenced`)."""
        if self.on_confirm is not None:
            res = self.on_confirm(params, ctx)
            approved = bool(await res) if asyncio.iscoroutine(res) or asyncio.isfuture(res) else bool(res)
        else:
            loop = asyncio.get_running_loop()
            fut: asyncio.Future[bool] = loop.create_future()
            self._pending_confirm_waiters.append(fut)
            cancel_unsub = ctx.signal.add_listener(lambda _r: fut.set_result(False) if not fut.done() else None)
            try:
                dur_s = max(0.001, float(params.get("duration_ms", 100)) / 1000.0)
                approved = await asyncio.wait_for(fut, timeout=dur_s)
            except asyncio.TimeoutError:
                # Countdown completed without `confirm.cancel` or `steer` preemption -> auto-confirmed (`Skydive` countdown semantics)
                approved = not ctx.is_stale()
            finally:
                cancel_unsub()
                if fut in self._pending_confirm_waiters:
                    self._pending_confirm_waiters.remove(fut)

        if ctx.is_stale():
            return {"receipt_status": "fenced", "output": "Confirmation fenced by newer epoch."}
        status: ToolReceiptStatus = "confirmed" if approved else "review_cancelled"
        msg = (
            f"Confirmed action at ({params.get('x')}, {params.get('y')})"
            if approved
            else f"Cancelled review: {params.get('reason', '')}"
        )
        return {"receipt_status": status, "output": msg, "details": dict(params)}

    async def _exec_inspect(self, params: Dict[str, Any], ctx: ExtensionContext) -> Dict[str, Any]:
        full = bool(params.get("full", False))
        if self.on_inspect is not None:
            res = self.on_inspect(full, ctx)
            tree = str(await res) if asyncio.iscoroutine(res) or asyncio.isfuture(res) else str(res)
        else:
            tree = (self.latest_frame.ui_grounding if self.latest_frame and self.latest_frame.ui_grounding else "[AXTree empty]")
        if ctx.is_stale():
            return {"receipt_status": "fenced", "output": "Inspect fenced."}
        self.ledger.append_text("ax_inspect", tree, epoch=self.epoch)
        return {"receipt_status": "ok", "output": tree}

    def _exec_host_effect(self, params: Dict[str, Any], _ctx: ExtensionContext) -> Optional[str]:
        k = params.get("kind")
        if k == "vfs":
            op = params.get("op", "list")
            arg = str(params.get("arg", ""))
            if op in ("write", "append") and ":" in arg:
                path, content = arg.split(":", 1)
                entry = (
                    self.vfs.write(path.strip(), content.lstrip())
                    if op == "write"
                    else self.vfs.append(path.strip(), content.lstrip())
                )
                return f"vfs.{op} {entry.path} (rev {entry.revision})"
            if op == "read":
                return self.vfs.read(arg)
            if op == "search":
                return self.vfs.search(arg)
            return "\n".join(f"{f.path} (rev {f.revision})" for f in self.vfs.list(arg))
        if k == "vfs_patch":
            res = self.vfs.apply_patch(str(params.get("patch", "")))
            return f"Patch applied={res['applied']} errors={res['errors']}"
        if k == "context":
            if params.get("op") in ("new", "newcontext"):
                summary = self.compact(str(params.get("arg") or ""))
                return f"Reset to window #{summary.new_window_id}"
            return f"Remaining tokens: {self.ledger.remaining_tokens} ({100 - self.ledger.used_percent}% free)"
        if k == "history":
            if params.get("op") == "items":
                try:
                    wid = int(str(params.get("arg", "1")).strip() or "1")
                except ValueError:
                    wid = 1
                return self.ledger.format_window_items(wid)
            return self.ledger.format_windows_digest()
        return None
