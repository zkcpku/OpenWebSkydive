"""
`openskydive.types` — Core Types, Lattice Bitmasks, Cancellation Signals & Guards.

Aligns 1-to-1 with:
  - TypeScript `@openskydive/duplex-core/src/types.ts`
  - Rattle / AnTT `rattle-duplex/crate/src/lib.rt` (`PINNED_SAFETY_MASK = 0x0F`, `BitVerbMask`)
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Awaitable, Callable, Dict, Generic, List, Literal, Optional, Sequence, TypeVar, Union

TPercept = TypeVar("TPercept")
TAction = TypeVar("TAction")
TPreview = TypeVar("TPreview")
TOutput = TypeVar("TOutput")

StreamStageOp = Literal["begin", "delta", "ready", "cancelled"]
VerbTier = Literal["pinned", "standard", "deferred"]
VerbExecutionKind = Literal["actuate", "gate_or_probe", "effect"]
VerbExecutionMode = Literal["parallel", "sequential"]
DuplexDeliveryMode = Literal["ambient", "co-speech", "interrupt", "follow-up", "deferred-fact"]
DuplexQueueMode = Literal["one-at-a-time", "all"]
DuplexFlagValue = Union[bool, str]
DuplexReasoningEffort = Literal["none", "brief", "minimal", "low", "medium", "high", "max"]
DuplexNotifyLevel = Literal["info", "warning", "error"]

ToolReceiptStatus = Literal[
    "ok",
    "confirmed",
    "review_cancelled",
    "inspection_pending",
    "inspection_timeout",
    "blocked",
    "fenced",
    "error",
]

DuplexHookName = Literal[
    "percept",
    "user_input",
    "before_action",
    "transform_outbound",
    "before_prompt",
    "prompt",
    "session_start",
    "tool_result",
    "before_compact",
    "preempt",
    "session_shutdown",
]

DuplexObserveChannel = Literal[
    "percept",
    "action",
    "tool_result",
    "motor_ack",
    "preempt",
    "window_compact",
    "state_updated",
    "model_switched",
]

# Rattle/AnTT verified 4-bit pinned safety mask (`confirm`, `stop`, `idle`, `release`)
PINNED_SAFETY_MASK: int = 0x0F
U64_MAX: int = (1 << 64) - 1


@dataclass(frozen=True)
class BitVerbMask:
    """Isomorphic 64-bit verb lattice (`VerbLattice.antt` & Rattle `BitVerbMask` parity)."""

    restrict_core: bool = False
    core_allow_bits: int = U64_MAX
    deferred_unmask_bits: int = 0

    @classmethod
    def neutral(cls) -> "BitVerbMask":
        return cls(False, U64_MAX, 0)

    def active_verbs(self, standard_bits: int) -> int:
        candidate = (standard_bits | self.deferred_unmask_bits) & U64_MAX
        gated = (candidate & self.core_allow_bits) if self.restrict_core else candidate
        return (gated | PINNED_SAFETY_MASK) & U64_MAX

    def compose(self, other: "BitVerbMask") -> "BitVerbMask":
        g1 = self.core_allow_bits if self.restrict_core else U64_MAX
        g2 = other.core_allow_bits if other.restrict_core else U64_MAX
        return BitVerbMask(
            restrict_core=self.restrict_core or other.restrict_core,
            core_allow_bits=g1 & g2,
            deferred_unmask_bits=(self.deferred_unmask_bits | other.deferred_unmask_bits) & U64_MAX,
        )


@dataclass
class VerbMaskRule:
    """Scoped composable verb-mask rule owned by an extension (`ctx.set_verb_mask`)."""

    allow_only: Optional[Sequence[str]] = None
    unmask_deferred: Sequence[str] = ()


@dataclass
class VerbMaskDelta:
    active_verbs: Optional[List[str]]
    added_verbs: List[str]
    removed_verbs: List[str]


@dataclass
class ExtensionSourceMeta:
    name: str
    generation: int
    active: bool = True


class StaleExtensionContextError(RuntimeError):
    """Raised when a disposed generation closure touches `ctx` after `/reload` (`assertActive` parity)."""

    def __init__(self, extension_name: str, stale_generation: int, current_generation: int) -> None:
        super().__init__(
            f'Extension "{extension_name}" accessed stale context from generation #{stale_generation} '
            f'(active generation is #{current_generation}). Cancel timers/tasks inside pi.on("session_shutdown").'
        )
        self.extension_name = extension_name
        self.stale_generation = stale_generation
        self.current_generation = current_generation


class ExecutionSignal:
    """Lightweight `AbortSignal` counterpart supporting parent signal linking."""

    def __init__(self) -> None:
        self._aborted = False
        self._reason: Optional[str] = None
        self._listeners: List[Callable[[Optional[str]], None]] = []

    @property
    def aborted(self) -> bool:
        return self._aborted

    @property
    def reason(self) -> Optional[str]:
        return self._reason

    def abort(self, reason: str = "aborted") -> None:
        if self._aborted:
            return
        self._aborted = True
        self._reason = reason
        listeners = list(self._listeners)
        self._listeners.clear()
        for fn in listeners:
            fn(reason)

    def add_listener(self, fn: Callable[[Optional[str]], None]) -> Callable[[], None]:
        if self._aborted:
            fn(self._reason)
            return lambda: None
        self._listeners.append(fn)
        return lambda: self._listeners.remove(fn) if fn in self._listeners else None


def create_linked_execution_signal(
    parent_signals: Sequence[ExecutionSignal],
) -> tuple[ExecutionSignal, Callable[[], None]]:
    child = ExecutionSignal()
    cleanups: List[Callable[[], None]] = []
    for parent in parent_signals:
        if parent.aborted:
            child.abort(parent.reason or "aborted")
            return child, (lambda: None)
        cleanups.append(parent.add_listener(lambda r: child.abort(r or "aborted")))

    def cleanup() -> None:
        while cleanups:
            cleanups.pop()()

    return child, cleanup


def is_suppressed_percept_result(val: Any) -> bool:
    if val is None:
        return True
    if isinstance(val, dict) and val.get("action") == "suppress" and "kind" not in val:
        return True
    return False


def normalize_shortcut_chord(raw_shortcut: str) -> str:
    parts = [p.strip().lower() for p in raw_shortcut.strip().split("+") if p.strip()]
    if not parts:
        return ""
    mods: set[str] = set()
    key = ""
    for part in parts:
        if part in ("cmd", "meta", "super", "command"):
            mods.add("meta")
        elif part in ("ctrl", "control"):
            mods.add("ctrl")
        elif part in ("mod", "cmdorctrl"):
            mods.add("mod")
        elif part in ("alt", "opt", "option"):
            mods.add("alt")
        elif part == "shift":
            mods.add("shift")
        elif part == "esc":
            key = "escape"
        elif part == "spacebar":
            key = "space"
        else:
            key = part
    if not key:
        return ""
    ordered = [m for m in ("mod", "ctrl", "meta", "alt", "shift") if m in mods]
    return "+".join([*ordered, key])


@dataclass
class StreamActionUpdate(Generic[TAction, TPreview]):
    id: str
    op: StreamStageOp
    epoch: int
    raw_line: Optional[str] = None
    preview: Optional[TPreview] = None
    delta: Optional[Any] = None
    action: Optional[TAction] = None
    reason: Optional[str] = None


@dataclass
class CoreImpulse(Generic[TAction, TPreview]):
    seq: int
    epoch: int
    update: StreamActionUpdate[TAction, TPreview]
    verb: Optional[str] = None
    params: Any = None
    rewritten_from: Optional[TAction] = None
    rewrite_reason: Optional[str] = None
    emitted_at_ms: float = 0.0


@dataclass
class CorePreemptEvent(Generic[TAction, TPreview, TPercept]):
    epoch: int
    previous_epoch: int
    reason: str
    cancelled_updates: List[StreamActionUpdate[TAction, TPreview]] = field(default_factory=list)
    discarded_follow_ups: List[TPercept] = field(default_factory=list)


@dataclass
class ToolResultEvent(Generic[TOutput]):
    verb: str
    call_id: str
    epoch: int
    status: ToolReceiptStatus
    params: Any = None
    output: Optional[TOutput] = None
    details: Dict[str, Any] = field(default_factory=dict)
    partial: bool = False
    fenced: bool = False
    is_error: bool = False
    error: Optional[str] = None
    duration_ms: float = 0.0
    suppressed: bool = False


@dataclass
class CoreMotorAck:
    batch_seq: int
    epoch: int
    completed_count: int
    duration_ms: float
    completed_lines: List[str] = field(default_factory=list)
    sleep_credit_saved_ms: float = 0.0
    skipped_stale_count: int = 0
    truncated_reason: Optional[str] = None
    dropped_count: int = 0
    data: Dict[str, Any] = field(default_factory=dict)


@dataclass
class CompactHookEvent:
    window_id: int
    used_percent: int
    token_position: int
    requested_note: Optional[str] = None


@dataclass
class SessionLifecycleEvent:
    reason: Literal["init", "reload", "close"]
    generation: int


@dataclass
class DuplexUserInputEvent:
    text: str
    source: Literal["text", "speech", "command", "api"] = "text"


@dataclass
class DuplexModelState:
    provider: str = "local-mlx"
    model: Optional[str] = None
    endpoint: Optional[str] = None
    reasoning_effort: DuplexReasoningEffort = "brief"


@dataclass
class DuplexWidgetAction:
    id: str
    label: str
    command: str


@dataclass
class DuplexWidgetSpec:
    title: Optional[str] = None
    lines: List[str] = field(default_factory=list)
    markdown: Optional[str] = None
    tone: Literal["info", "accent", "success", "warning", "danger", "error"] = "info"
    placement: Literal["above-input", "below-status"] = "above-input"
    actions: List[DuplexWidgetAction] = field(default_factory=list)
    extension: Optional[str] = None


@dataclass
class DuplexJournalEntry:
    id: str
    custom_type: str
    data: Any
    extension: str
    epoch: int
    generation: int
    ts: float


@dataclass
class DuplexDeliverResult(Generic[TPercept]):
    mode: DuplexDeliveryMode
    accepted: bool
    queued: bool
    preempted: bool
    epoch: int
    percept: Optional[TPercept] = None
    dropped_by: Optional[str] = None


@dataclass
class CoreVerbSpec(Generic[TAction, TPercept, TPreview]):
    verb: str
    syntax: str
    parse: Callable[[str, str, str], Optional[Dict[str, Any]]]
    aliases: Sequence[str] = ()
    guideline: Optional[str] = None
    ebnf_rule: Optional[str] = None
    tier: VerbTier = "standard"
    execution_kind: Optional[VerbExecutionKind] = None
    capability: Optional[str] = None
    preview: Optional[Callable[[str, str], Optional[TPreview]]] = None
    streaming_delta: Union[bool, Callable[[str, Dict[str, Any], str], Optional[Dict[str, Any]]]] = False
    execution_mode: VerbExecutionMode = "parallel"
    execute: Optional[Callable[[Any, Any], Union[TPercept, None, Awaitable[Optional[TPercept]]]]] = None

    @property
    def resolved_kind(self) -> VerbExecutionKind:
        if self.execution_kind is not None:
            return self.execution_kind
        return "effect" if self.execute is not None else "actuate"
