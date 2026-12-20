"""
`openskydive.kernel` — Three-Plane Extension Microkernel, Dual-Speed Harness & Spans.

Aligns 1-to-1 with:
  - TypeScript `@openskydive/duplex-core/src/{kernel.ts, bus.ts, spans.ts}`
  - Rattle / AnTT `rattle-duplex/antt/src/{Epoch, VerbLattice, Valve, Revertible}.antt`
"""

from __future__ import annotations

import asyncio
from collections import deque
from dataclasses import dataclass, field
import inspect
import time
from typing import Any, Awaitable, Callable, Deque, Dict, Generic, List, Optional, Sequence, Set, TypeVar, Union

from .parser import MultilineBlockSpec, ParsedStreamEntry, PrefixVerbStreamParser
from .timeline import TimelineLedger, WindowResetSummary
from .types import (
    CompactHookEvent,
    CoreImpulse,
    CoreMotorAck,
    CorePreemptEvent,
    CoreVerbSpec,
    DuplexDeliverResult,
    DuplexDeliveryMode,
    DuplexFlagValue,
    DuplexHookName,
    DuplexJournalEntry,
    DuplexModelState,
    DuplexNotifyLevel,
    DuplexObserveChannel,
    DuplexQueueMode,
    DuplexReasoningEffort,
    DuplexUserInputEvent,
    DuplexWidgetSpec,
    ExecutionSignal,
    ExtensionSourceMeta,
    SessionLifecycleEvent,
    StaleExtensionContextError,
    StreamActionUpdate,
    ToolReceiptStatus,
    ToolResultEvent,
    VerbMaskDelta,
    VerbMaskRule,
    VerbTier,
    create_linked_execution_signal,
    is_suppressed_percept_result,
    normalize_shortcut_chord,
)

TPercept = TypeVar("TPercept")
TAction = TypeVar("TAction")
TPreview = TypeVar("TPreview")

_SYNC_HOOKS: Set[str] = {
    "percept",
    "user_input",
    "before_action",
    "transform_outbound",
    "before_prompt",
    "prompt",
}


def _close_if_coroutine(obj: Any) -> bool:
    """Closes un-awaited coroutines returned by mistake from synchronous hooks."""
    if inspect.iscoroutine(obj):
        obj.close()
        return True
    return inspect.isawaitable(obj)


def _action_discriminant(action: Any) -> Optional[str]:
    if isinstance(action, dict):
        for k in ("kind", "type", "verb"):
            if isinstance(action.get(k), str):
                return action[k]
    for k in ("kind", "type", "verb"):
        val = getattr(action, k, None)
        if isinstance(val, str):
            return val
    return None


class DuplexEventBus:
    """Lightweight in-session pub/sub bus (`pi.events` parity)."""

    def __init__(self) -> None:
        self._subs: Dict[str, List[tuple[Optional[ExtensionSourceMeta], Callable[[Any], None]]]] = {}

    def on(
        self,
        event: str,
        handler: Callable[[Any], None],
        meta: Optional[ExtensionSourceMeta] = None,
    ) -> Callable[[], None]:
        bucket = self._subs.setdefault(event, [])
        item = (meta, handler)
        bucket.append(item)
        return lambda: bucket.remove(item) if item in bucket else None

    def emit(self, event: str, payload: Any = None) -> None:
        for meta, fn in list(self._subs.get(event, ())):
            if meta is not None and not meta.active:
                continue
            fn(payload)

    def clear_inactive(self) -> None:
        for ev, bucket in list(self._subs.items()):
            self._subs[ev] = [(m, fn) for (m, fn) in bucket if m is None or m.active]


class DuplexUIFacade:
    """Non-blocking UI surface (`ctx.ui` / `pi.ui` parity) with `assert_active()` guards."""

    def __init__(
        self,
        engine: "DuplexKernelEngine[Any, Any, Any]",
        meta: ExtensionSourceMeta,
    ) -> None:
        self._engine = engine
        self._meta = meta

    @property
    def has_ui(self) -> bool:
        return bool(self._engine.ui_bindings.get("has_ui", False))

    def notify(self, message: str, level: DuplexNotifyLevel = "info") -> None:
        self._engine.assert_active(self._meta)
        cb = self._engine.ui_bindings.get("notify")
        if cb:
            cb(message, level, self._meta.name)

    def set_status(self, key: str, text: Optional[str]) -> None:
        self._engine.assert_active(self._meta)
        self._engine.set_status_internal(key, text, self._meta.name)

    def get_statuses(self) -> Dict[str, str]:
        return dict(self._engine.statuses)

    def set_widget(self, key: str, widget: Optional[DuplexWidgetSpec]) -> None:
        self._engine.assert_active(self._meta)
        self._engine.set_widget_internal(key, widget, self._meta.name)

    def get_widgets(self) -> Dict[str, DuplexWidgetSpec]:
        return dict(self._engine.widgets)

    async def select(self, title: str, options: Sequence[str], **opts: Any) -> Optional[str]:
        self._engine.assert_active(self._meta)
        cb = self._engine.ui_bindings.get("select")
        return await cb(title, list(options), opts, self._meta.name) if cb else None

    async def input(self, title: str, **opts: Any) -> Optional[str]:
        self._engine.assert_active(self._meta)
        cb = self._engine.ui_bindings.get("input")
        return await cb(title, opts, self._meta.name) if cb else None

    async def confirm(self, title: str, **opts: Any) -> bool:
        self._engine.assert_active(self._meta)
        cb = self._engine.ui_bindings.get("confirm")
        return bool(await cb(title, opts, self._meta.name)) if cb else False


@dataclass
class DuplexWatchHandle:
    """Gapless state + event stream subscription (`session.watch()` parity)."""

    snapshot: Dict[str, Any]
    start: Callable[[Callable[[Dict[str, Any]], None]], None]
    unsubscribe: Callable[[], None]


class DuplexKernelEngine(Generic[TPercept, TAction, TPreview]):
    """
    Shared Full-Duplex Extension, Composable VerbMask & Fencing Microkernel (`DuplexKernelEngine`).

    Enforces Three-Plane separation:
      - Plane 1 (Sync `< 0.1 ms`): `percept`, `user_input`, Fail-Closed `before_action`,
        `transform_outbound`, `before_prompt` (`prompt`).
      - Plane 2 (Lifecycle & Reducers): `session_start`, field-patched `tool_result`,
        `before_compact`, `preempt`, LIFO `session_shutdown`.
      - Plane 3 (Detached Observation): `observe(...)` & gapless `watch()`.
    """

    def __init__(
        self,
        ui_bindings: Optional[Dict[str, Any]] = None,
        initial_model: Optional[DuplexModelState] = None,
        flags: Optional[Dict[str, DuplexFlagValue]] = None,
        follow_up_mode: DuplexQueueMode = "one-at-a-time",
        ledger: Optional[TimelineLedger] = None,
    ) -> None:
        self.epoch = 1
        self.generation = 1
        self.follow_up_mode: DuplexQueueMode = follow_up_mode
        self.ui_bindings: Dict[str, Any] = dict(ui_bindings or {})
        self.model: DuplexModelState = initial_model or DuplexModelState()

        self.shared_state: Dict[str, Any] = {}
        self.ledger: TimelineLedger = ledger or TimelineLedger()
        self.events = DuplexEventBus()

        self._ext_states: Dict[str, Dict[str, Any]] = {}
        self._ext_metas: List[ExtensionSourceMeta] = []
        self._teardowns: List[tuple[ExtensionSourceMeta, Callable[[], Any]]] = []

        # Registered verbs & scoped VerbMask rules
        self._verb_tiers: Dict[str, VerbTier] = {}
        self._verb_aliases: Dict[str, str] = {}
        self._scoped_masks: Dict[str, VerbMaskRule] = {}
        self._explicit_active_verbs: Optional[Set[str]] = None

        # Three-Plane handler registries
        self._hooks: Dict[str, List[tuple[ExtensionSourceMeta, Callable[..., Any]]]] = {
            k: []
            for k in (
                "percept",
                "user_input",
                "before_action",
                "transform_outbound",
                "prompt",
                "session_start",
                "tool_result",
                "before_compact",
                "preempt",
                "session_shutdown",
            )
        }
        self._observers: List[tuple[ExtensionSourceMeta, str, Callable[..., Any]]] = []
        self._watchers: List[Dict[str, Any]] = []

        # Commands, shortcuts, flags, UI state
        self._commands: Dict[str, tuple[ExtensionSourceMeta, Optional[str], Callable[..., Any]]] = {}
        self._shortcuts: Dict[str, tuple[ExtensionSourceMeta, Optional[str], Callable[..., Any]]] = {}
        self._flags: Dict[str, DuplexFlagValue] = dict(flags or {})
        self.statuses: Dict[str, str] = {}
        self.widgets: Dict[str, DuplexWidgetSpec] = {}

        # Diagnostics
        self.valve_calls = 0
        self.total_valve_us = 0.0
        self.max_valve_us = 0.0
        self.extension_errors = 0
        self.observer_errors = 0

    def assert_active(self, meta: ExtensionSourceMeta) -> None:
        if not meta.active or meta.generation != self.generation:
            raise StaleExtensionContextError(meta.name, meta.generation, self.generation)

    def admit_concurrent_event(self, event_epoch: int, event_generation: int) -> str:
        """Unified concurrent watermark admission gate (`Concurrency.antt` Theorems 18-20)."""
        if event_epoch < self.epoch:
            return "stale_epoch"
        if event_generation < self.generation:
            return "unloaded_generation"
        if event_epoch == self.epoch and event_generation == self.generation:
            return "accepted"
        return "future_watermark"

    def extension_state(self, name: str) -> Dict[str, Any]:
        return self._ext_states.setdefault(name, {})

    def set_status_internal(self, key: str, text: Optional[str], ext_name: str) -> None:
        if text is None:
            self.statuses.pop(key, None)
        else:
            self.statuses[key] = text
        cb = self.ui_bindings.get("set_status")
        if cb:
            cb(key, text, ext_name)
        self.emit_observation("state_updated", {"revision": self.epoch, "reason": f"status:{key}"}, None)

    def set_widget_internal(self, key: str, widget: Optional[DuplexWidgetSpec], ext_name: str) -> None:
        if widget is None:
            self.widgets.pop(key, None)
        else:
            widget.extension = ext_name
            self.widgets[key] = widget
        cb = self.ui_bindings.get("set_widget")
        if cb:
            cb(key, widget, ext_name)
        self.emit_observation("state_updated", {"revision": self.epoch, "reason": f"widget:{key}"}, None)

    # ---------------- Composable Scoped VerbMask Lattice ---------------- #

    def register_verb_meta(self, verb: str, tier: VerbTier = "standard", aliases: Sequence[str] = ()) -> None:
        v = verb.lower()
        self._verb_tiers[v] = tier
        self._verb_aliases[v] = v
        for a in aliases:
            self._verb_aliases[a.lower()] = v

    def canonical_verb(self, token: str) -> str:
        t = token.lower()
        return self._verb_aliases.get(t, t)

    def get_active_verbs(self) -> Optional[List[str]]:
        if not self._verb_tiers:
            return sorted(self._explicit_active_verbs) if self._explicit_active_verbs is not None else None
        if not self._scoped_masks and self._explicit_active_verbs is None:
            return sorted(v for v, tier in self._verb_tiers.items() if tier in ("pinned", "standard"))

        pinned = {v for v, t in self._verb_tiers.items() if t == "pinned"}
        standard = {v for v, t in self._verb_tiers.items() if t == "standard"}
        unmasked_def: Set[str] = set()
        allow_sets: List[Set[str]] = []

        if self._explicit_active_verbs is not None:
            allow_sets.append({self.canonical_verb(v) for v in self._explicit_active_verbs})

        for rule in self._scoped_masks.values():
            for dv in rule.unmask_deferred:
                unmasked_def.add(self.canonical_verb(dv))
            if rule.allow_only is not None:
                allow_sets.append({self.canonical_verb(v) for v in rule.allow_only})

        candidate = standard | unmasked_def
        if allow_sets:
            for s in allow_sets:
                candidate &= s
        return sorted(pinned | candidate)

    def is_verb_allowed(self, verb_or_alias: str) -> bool:
        canon = self.canonical_verb(verb_or_alias)
        if self._verb_tiers.get(canon) == "pinned":
            return True
        active = self.get_active_verbs()
        if active is None:
            return True
        return canon in active

    def set_scoped_verb_mask(self, owner: str, rule: Optional[VerbMaskRule]) -> VerbMaskDelta:
        before = set(self.get_active_verbs() or ())
        if rule is None:
            self._scoped_masks.pop(owner, None)
        else:
            self._scoped_masks[owner] = rule
        after_list = self.get_active_verbs()
        after = set(after_list or ())
        return VerbMaskDelta(
            active_verbs=after_list,
            added_verbs=sorted(after - before),
            removed_verbs=sorted(before - after),
        )

    def set_active_verbs(self, verbs: Optional[Sequence[str]]) -> None:
        self._explicit_active_verbs = set(verbs) if verbs is not None else None

    # ---------------- Plane 1: Synchronous Hot-Path Valves ---------------- #

    def register_hook(self, meta: ExtensionSourceMeta, event: DuplexHookName, handler: Callable[..., Any]) -> None:
        key = "prompt" if event == "before_prompt" else event
        self._hooks[key].append((meta, handler))

    def register_observer(self, meta: ExtensionSourceMeta, channel: str, fn: Callable[..., Any]) -> None:
        self._observers.append((meta, channel, fn))

    def on(self, event: DuplexHookName, handler: Callable[..., Any]) -> None:
        self.register_hook(ExtensionSourceMeta(name="host", generation=self.generation, active=True), event, handler)

    def observe(self, channel_or_fn: Union[str, Callable[..., Any]], maybe_fn: Optional[Callable[..., Any]] = None) -> None:
        host_meta = ExtensionSourceMeta(name="host", generation=self.generation, active=True)
        if callable(channel_or_fn):
            self.register_observer(host_meta, "*", channel_or_fn)
        elif maybe_fn is not None:
            self.register_observer(host_meta, channel_or_fn, maybe_fn)

    def filter_percept(self, percept: TPercept, ctx_factory: Callable[[ExtensionSourceMeta], Any]) -> tuple[Optional[TPercept], Optional[str]]:
        cur = percept
        for meta, fn in self._hooks["percept"]:
            if not meta.active:
                continue
            res = fn(cur, ctx_factory(meta))
            if _close_if_coroutine(res):
                self.extension_errors += 1
                raise TypeError(f'Extension "{meta.name}" returned a coroutine from synchronous "percept" hook')
            if is_suppressed_percept_result(res):
                return None, meta.name
            if res is not None:
                cur = res
        return cur, None

    def route_user_input(self, evt: DuplexUserInputEvent, ctx_factory: Callable[[ExtensionSourceMeta], Any]) -> Dict[str, Any]:
        cur_text = evt.text
        for meta, fn in self._hooks["user_input"]:
            if not meta.active:
                continue
            res = fn(DuplexUserInputEvent(text=cur_text, source=evt.source), ctx_factory(meta))
            if _close_if_coroutine(res):
                self.extension_errors += 1
                raise TypeError(f'Extension "{meta.name}" returned a coroutine from synchronous "user_input" hook')
            if isinstance(res, dict):
                act = res.get("action")
                if act == "handled":
                    return {"handled": True, "output": res.get("output"), "text": cur_text}
                if act == "transform" and isinstance(res.get("text"), str):
                    cur_text = res["text"]
        return {"handled": False, "text": cur_text}

    def evaluate_before_action(
        self,
        impulse: CoreImpulse[TAction, TPreview],
        ctx_factory: Callable[[ExtensionSourceMeta], Any],
    ) -> Dict[str, Any]:
        """Fail-closed inline Plane 1 valve (`< 0.1 ms` sync contract)."""
        t0 = time.perf_counter()
        self.valve_calls += 1
        try:
            for meta, fn in self._hooks["before_action"]:
                if not meta.active:
                    continue
                try:
                    decision = fn(impulse, ctx_factory(meta))
                except Exception as exc:
                    self.extension_errors += 1
                    return {"action": "block", "reason": f"Fail-closed fault in {meta.name}: {exc}", "fault": True}

                if _close_if_coroutine(decision):
                    self.extension_errors += 1
                    return {
                        "action": "block",
                        "reason": f'Fail-closed fault in {meta.name}: async coroutine forbidden in "before_action"',
                        "fault": True,
                    }

                if not isinstance(decision, dict):
                    continue
                act = decision.get("action")
                if act in (None, "allow"):
                    continue
                if act == "block":
                    return {
                        "action": "block",
                        "reason": str(decision.get("reason", f"Blocked by {meta.name}")),
                        "preempt": bool(decision.get("preempt", False)),
                        "fault": False,
                    }
                if act == "rewrite":
                    if impulse.rewritten_from is None:
                        impulse.rewritten_from = impulse.update.action
                    new_cmd = decision["command"]
                    impulse.update.action = new_cmd
                    impulse.params = decision["params"] if "params" in decision else new_cmd
                    impulse.rewrite_reason = decision.get("reason")
                    new_disc = _action_discriminant(new_cmd)
                    if new_disc:
                        impulse.verb = new_disc
                    if decision.get("skip_execute"):
                        return {"action": "allow", "impulse": impulse, "skip_execute": True}
            return {"action": "allow", "impulse": impulse, "skip_execute": False}
        finally:
            dur_us = (time.perf_counter() - t0) * 1_000_000.0
            self.total_valve_us += dur_us
            if dur_us > self.max_valve_us:
                self.max_valve_us = dur_us

    def apply_transform_outbound(self, payload: Any, ctx_factory: Callable[[ExtensionSourceMeta], Any]) -> Any:
        cur = payload
        for meta, fn in self._hooks["transform_outbound"]:
            if not meta.active:
                continue
            res = fn(cur, ctx_factory(meta))
            if _close_if_coroutine(res):
                self.extension_errors += 1
                raise TypeError(f'Extension "{meta.name}" returned a coroutine from "transform_outbound"')
            if res is not None:
                cur = res
        return cur

    def build_prompt(self, base_prompt: str, ctx_factory: Callable[[ExtensionSourceMeta], Any]) -> str:
        cur = base_prompt
        for meta, fn in self._hooks["prompt"]:
            if not meta.active:
                continue
            res = fn(cur, ctx_factory(meta))
            if _close_if_coroutine(res):
                self.extension_errors += 1
                raise TypeError(f'Extension "{meta.name}" returned a coroutine from "prompt" hook')
            if isinstance(res, str):
                cur = res
        return cur

    # ---------------- Plane 2: Reducers & LIFO Hot-Reload ---------------- #

    def reduce_tool_result(
        self,
        event: ToolResultEvent[Any],
        ctx_factory: Callable[[ExtensionSourceMeta], Any],
    ) -> ToolResultEvent[Any]:
        for meta, fn in self._hooks["tool_result"]:
            if not meta.active:
                continue
            patch = fn(event, ctx_factory(meta))
            if patch is False:
                event.suppressed = True
                continue
            if patch is None:
                continue
            if isinstance(patch, dict):
                if patch.get("suppress") or patch.get("suppress_feedback"):
                    event.suppressed = True
                if "output" in patch:
                    event.output = patch["output"]
                if "status" in patch:
                    event.status = patch["status"]
                if "details" in patch and isinstance(patch["details"], dict):
                    event.details.update(patch["details"])
                if "is_error" in patch:
                    event.is_error = bool(patch["is_error"])
        return event

    def reduce_before_compact(
        self,
        evt: CompactHookEvent,
        ctx_factory: Callable[[ExtensionSourceMeta], Any],
    ) -> str:
        notes: List[str] = [evt.requested_note] if evt.requested_note else []
        for meta, fn in self._hooks["before_compact"]:
            if not meta.active:
                continue
            res = fn(evt, ctx_factory(meta))
            if isinstance(res, str) and res.strip():
                notes.append(res.strip())
        return "\n".join(notes)

    def notify_preempt(self, evt: Any, ctx_factory: Callable[[ExtensionSourceMeta], Any]) -> None:
        for meta, fn in self._hooks["preempt"]:
            if meta.active:
                fn(evt, ctx_factory(meta))

    async def fire_session_start(
        self,
        reason: str,
        ctx_factory: Callable[[ExtensionSourceMeta], Any],
    ) -> None:
        evt = SessionLifecycleEvent(reason=reason, generation=self.generation)  # type: ignore[arg-type]
        for meta, fn in list(self._hooks["session_start"]):
            if not meta.active:
                continue
            res = fn(evt, ctx_factory(meta))
            if inspect.isawaitable(res):
                await res

    async def unwind_lifo_for_reload(
        self,
        reason: str,
        ctx_factory: Callable[[ExtensionSourceMeta], Any],
    ) -> int:
        """Unwinds `session_shutdown` and teardown callbacks in strict LIFO reverse mount order."""
        evt = SessionLifecycleEvent(reason=reason, generation=self.generation)  # type: ignore[arg-type]
        for meta, fn in reversed(self._hooks["session_shutdown"]):
            if meta.active:
                res = fn(evt, ctx_factory(meta))
                if inspect.isawaitable(res):
                    await res

        for meta, td in reversed(self._teardowns):
            if meta.active:
                res = td()
                if inspect.isawaitable(res):
                    await res

        # Poison all closures from the retiring generation (`StaleExtensionContextError`)
        for m in self._ext_metas:
            m.active = False

        self._ext_metas.clear()
        self._teardowns.clear()
        self._ext_states.clear()
        self._scoped_masks.clear()
        self._commands.clear()
        self._shortcuts.clear()
        self.statuses.clear()
        self.widgets.clear()
        for bucket in self._hooks.values():
            bucket.clear()
        self._observers.clear()
        self.events.clear_inactive()

        self.generation += 1
        return self.generation

    # ---------------- Plane 3: Detached Observation & Watch ---------------- #

    def emit_observation(
        self,
        channel: DuplexObserveChannel,
        payload: Any,
        ctx_factory: Optional[Callable[[ExtensionSourceMeta], Any]],
    ) -> None:
        wildcard = {"channel": channel, "payload": payload}
        for meta, ch, fn in list(self._observers):
            if not meta.active:
                continue
            if ch not in ("*", channel):
                continue
            try:
                ctx = ctx_factory(meta) if ctx_factory else None
                res = fn(wildcard if ch == "*" else payload, ctx)
                if inspect.iscoroutine(res):
                    asyncio.get_running_loop().create_task(res)
            except Exception:
                self.observer_errors += 1

        for w in list(self._watchers):
            if w["buffering"]:
                w["buffer"].append(wildcard)
            elif w["listener"] is not None:
                w["listener"](wildcard)

    def watch(self, quiescent: bool, in_flight_effects: int, follow_up_queued: int) -> DuplexWatchHandle:
        snap = {
            "epoch": self.epoch,
            "generation": self.generation,
            "quiescent": quiescent,
            "in_flight_effects": in_flight_effects,
            "follow_up_queued": follow_up_queued,
            "active_verbs": self.get_active_verbs(),
            "statuses": dict(self.statuses),
            "widgets": dict(self.widgets),
            "shortcuts": sorted(self._shortcuts.keys()),
            "model": self.model,
        }
        entry: Dict[str, Any] = {"buffering": True, "buffer": [], "listener": None}
        self._watchers.append(entry)

        def start(listener: Callable[[Dict[str, Any]], None]) -> None:
            entry["listener"] = listener
            entry["buffering"] = False
            while entry["buffer"]:
                listener(entry["buffer"].pop(0))

        def unsubscribe() -> None:
            if entry in self._watchers:
                self._watchers.remove(entry)
            entry["listener"] = None
            entry["buffer"].clear()

        return DuplexWatchHandle(snapshot=snap, start=start, unsubscribe=unsubscribe)

    # ---------------- Commands, Shortcuts, Flags, Model ---------------- #

    def register_command(self, meta: ExtensionSourceMeta, name: str, handler: Callable[..., Any], description: Optional[str] = None) -> None:
        clean = name if name.startswith("/") else f"/{name}"
        if clean in self._commands:
            clean = f"/{meta.name}:{clean.lstrip('/')}"
        self._commands[clean] = (meta, description, handler)

    async def execute_command(self, raw_text: str, ctx_factory: Callable[[ExtensionSourceMeta], Any]) -> Dict[str, Any]:
        parts = raw_text.strip().split(maxsplit=1)
        if not parts or not parts[0].startswith("/"):
            return {"handled": False, "name": ""}
        cmd = parts[0]
        args = parts[1] if len(parts) > 1 else ""
        spec = self._commands.get(cmd)
        if spec is None:
            return {"handled": False, "name": cmd}
        meta, _, fn = spec
        res = fn(args, ctx_factory(meta))
        if inspect.isawaitable(res):
            res = await res
        return {"handled": True, "name": cmd, "output": res}

    def register_shortcut(self, meta: ExtensionSourceMeta, chord: str, handler: Callable[..., Any], description: Optional[str] = None) -> None:
        norm = normalize_shortcut_chord(chord)
        if norm and norm not in self._shortcuts:
            self._shortcuts[norm] = (meta, description, handler)

    async def trigger_shortcut(self, chord: str, ctx_factory: Callable[[ExtensionSourceMeta], Any]) -> Dict[str, Any]:
        norm = normalize_shortcut_chord(chord)
        spec = self._shortcuts.get(norm)
        if spec is None:
            return {"handled": False, "shortcut": norm}
        meta, _, fn = spec
        res = fn(ctx_factory(meta))
        if inspect.isawaitable(res):
            res = await res
        return {"handled": True, "shortcut": norm, "extension": meta.name, "output": res}

    def register_flag(self, name: str, default: Optional[DuplexFlagValue] = None) -> None:
        if name not in self._flags and default is not None:
            self._flags[name] = default

    def set_flag(self, name: str, value: Optional[DuplexFlagValue]) -> None:
        if value is None:
            self._flags.pop(name, None)
        else:
            self._flags[name] = value

    def get_flag(self, name: str) -> Optional[DuplexFlagValue]:
        return self._flags.get(name)

    def set_model(self, provider: Optional[str] = None, model: Optional[str] = None, endpoint: Optional[str] = None, reasoning_effort: Optional[DuplexReasoningEffort] = None, extension: str = "runtime") -> DuplexModelState:
        prev = DuplexModelState(
            provider=self.model.provider,
            model=self.model.model,
            endpoint=self.model.endpoint,
            reasoning_effort=self.model.reasoning_effort,
        )
        self.model = DuplexModelState(
            provider=provider if provider is not None else prev.provider,
            model=model if model is not None else prev.model,
            endpoint=endpoint if endpoint is not None else prev.endpoint,
            reasoning_effort=reasoning_effort if reasoning_effort is not None else prev.reasoning_effort,
        )
        self.emit_observation(
            "model_switched",
            {"previous": prev, "current": self.model, "extension": extension},
            None,
        )
        return self.model


class ExtensionContext:
    """Per-extension execution context (`CoreBusContext` / `CoreEffectContext` parity)."""

    def __init__(
        self,
        harness: "DuplexHarness[Any, Any, Any]",
        meta: ExtensionSourceMeta,
        delivery_mode: DuplexDeliveryMode = "ambient",
        call_id: Optional[str] = None,
        call_epoch: Optional[int] = None,
        signal: Optional[ExecutionSignal] = None,
    ) -> None:
        self._harness = harness
        self._meta = meta
        self.delivery_mode = delivery_mode
        self.call_id = call_id or ""
        self._call_epoch = call_epoch if call_epoch is not None else harness.epoch
        self.signal = signal or ExecutionSignal()
        self.ui = DuplexUIFacade(harness.kernel, meta)

    def _guard(self) -> None:
        self._harness.kernel.assert_active(self._meta)

    @property
    def epoch(self) -> int:
        return self._harness.epoch

    @property
    def generation(self) -> int:
        return self._harness.generation

    @property
    def is_quiescent(self) -> bool:
        return self._harness.is_quiescent

    @property
    def state(self) -> Dict[str, Any]:
        self._guard()
        return self._harness.kernel.extension_state(self._meta.name)

    @property
    def shared_state(self) -> Dict[str, Any]:
        self._guard()
        return self._harness.shared_state

    @property
    def events(self) -> DuplexEventBus:
        return self._harness.events

    @property
    def ledger(self) -> TimelineLedger:
        return self._harness.ledger

    @property
    def vfs(self) -> Any:
        return getattr(self._harness, "vfs", None)

    @property
    def fence(self) -> Any:
        return getattr(self._harness, "fence", None)

    @property
    def latest_frame(self) -> Any:
        return getattr(self._harness, "latest_frame", None)

    def is_stale(self) -> bool:
        return self.signal.aborted or self._call_epoch < self._harness.epoch or not self._meta.active

    def set_verb_mask(self, rule: Optional[VerbMaskRule]) -> VerbMaskDelta:
        self._guard()
        return self._harness.set_verb_mask(self._meta.name, rule)

    def get_active_verbs(self) -> Optional[List[str]]:
        return self._harness.get_active_verbs()

    def get_flag(self, name: str) -> Optional[DuplexFlagValue]:
        return self._harness.get_flag(name)

    def append_entry(self, custom_type: str, data: Any) -> DuplexJournalEntry:
        self._guard()
        return self._harness.append_entry(custom_type, data, self._meta.name)

    def get_entries(self, custom_type: Optional[str] = None) -> List[DuplexJournalEntry]:
        return self._harness.get_entries(custom_type)

    def preempt(self, reason: str = "extension_preempt") -> CorePreemptEvent[Any, Any, Any]:
        self._guard()
        return self._harness.preempt(reason)

    def co_speak(self, percept: Any) -> DuplexDeliverResult[Any]:
        self._guard()
        return self._harness.co_speak(percept)

    def steer(self, percept: Any, reason: str = "steer") -> DuplexDeliverResult[Any]:
        self._guard()
        return self._harness.steer(percept, reason)

    def follow_up(self, percept: Any) -> DuplexDeliverResult[Any]:
        self._guard()
        return self._harness.follow_up(percept)

    def emit_dsl(self, dsl_script: str) -> List[StreamActionUpdate[Any, Any]]:
        self._guard()
        text = dsl_script if dsl_script.endswith("\n") else f"{dsl_script}\n"
        return self._harness.feed_tokens(text)

    def set_model(self, **patch: Any) -> DuplexModelState:
        self._guard()
        return self._harness.kernel.set_model(extension=self._meta.name, **patch)


class ExtensionAPI:
    """Declarative registration object `pi` passed into `extension(pi)` (`CoreExtensionAPI` parity)."""

    def __init__(self, harness: "DuplexHarness[Any, Any, Any]", meta: ExtensionSourceMeta) -> None:
        self._harness = harness
        self._meta = meta
        self.ui = DuplexUIFacade(harness.kernel, meta)

    def name(self, extension_name: str) -> None:
        self._meta.name = extension_name

    def on(self, event: DuplexHookName, handler: Callable[..., Any]) -> None:
        self._harness.kernel.register_hook(self._meta, event, handler)

    def observe(self, channel_or_fn: Union[str, Callable[..., Any]], maybe_fn: Optional[Callable[..., Any]] = None) -> None:
        if callable(channel_or_fn):
            self._harness.kernel.register_observer(self._meta, "*", channel_or_fn)
        elif maybe_fn is not None:
            self._harness.kernel.register_observer(self._meta, channel_or_fn, maybe_fn)

    def register_verb(self, spec: CoreVerbSpec[Any, Any, Any]) -> None:
        self._harness.register_verb(spec, owner=self._meta)

    def register_command(self, name: str, handler: Callable[..., Any], description: Optional[str] = None) -> None:
        self._harness.kernel.register_command(self._meta, name, handler, description)

    def register_shortcut(self, shortcut: str, handler: Callable[..., Any], description: Optional[str] = None) -> None:
        self._harness.kernel.register_shortcut(self._meta, shortcut, handler, description)

    def register_flag(self, name: str, default: Optional[DuplexFlagValue] = None) -> None:
        self._harness.kernel.register_flag(name, default)

    def get_flag(self, name: str) -> Optional[DuplexFlagValue]:
        return self._harness.get_flag(name)

    def set_verb_mask(self, rule: Optional[VerbMaskRule]) -> VerbMaskDelta:
        return self._harness.set_verb_mask(self._meta.name, rule)

    def append_entry(self, custom_type: str, data: Any) -> DuplexJournalEntry:
        return self._harness.append_entry(custom_type, data, self._meta.name)

    def get_entries(self, custom_type: Optional[str] = None) -> List[DuplexJournalEntry]:
        return self._harness.get_entries(custom_type)


class DuplexHarness(Generic[TPercept, TAction, TPreview]):
    """
    Domain-agnostic Full-Duplex Stream Harness (`DuplexHarness<TPercept, TAction, TPreview>` parity).

    Couples concurrent sensory delivery (`co_speak`, `steer`, `follow_up`) with dual-speed
    non-blocking action dispatch (inline `< 1 ms` primitives vs. detached async slow tools).
    """

    def __init__(
        self,
        base_prompt: str = "",
        extensions: Sequence[Callable[[ExtensionAPI], Any]] = (),
        ui_bindings: Optional[Dict[str, Any]] = None,
        flags: Optional[Dict[str, DuplexFlagValue]] = None,
        follow_up_mode: DuplexQueueMode = "one-at-a-time",
        multiline_blocks: Sequence[MultilineBlockSpec[TAction, TPreview]] = (),
        fallback_parse_line: Optional[Callable[[str], Optional[Dict[str, Any]]]] = None,
        on_action_updates: Optional[Callable[[List[StreamActionUpdate[TAction, TPreview]], int], None]] = None,
        on_feedback: Optional[Callable[[ToolResultEvent[Any]], None]] = None,
    ) -> None:
        self.base_prompt = base_prompt
        self.kernel: DuplexKernelEngine[TPercept, TAction, TPreview] = DuplexKernelEngine(
            ui_bindings=ui_bindings,
            flags=flags,
            follow_up_mode=follow_up_mode,
        )
        self.shared_state = self.kernel.shared_state
        self.ledger = self.kernel.ledger
        self.events = self.kernel.events
        self.parser: PrefixVerbStreamParser[TAction, TPreview] = PrefixVerbStreamParser(
            multiline_blocks=multiline_blocks,
            fallback_parse_line=fallback_parse_line,
        )
        self.on_action_updates = on_action_updates
        self.on_feedback = on_feedback

        self._impulse_seq = 0
        self._call_seq = 0
        self._motor_ack_seq = 0
        self._builtin_verbs: List[CoreVerbSpec[TAction, TPercept, TPreview]] = []
        self._verb_specs: Dict[str, CoreVerbSpec[TAction, TPercept, TPreview]] = {}

        self._epoch_signal = ExecutionSignal()
        self._session_signal = ExecutionSignal()
        self._in_flight_tasks: Set[asyncio.Task[Any]] = set()
        self._seq_queues: Dict[str, asyncio.Future[None]] = {}
        self._follow_ups: Deque[TPercept] = deque()
        self._confirmed_lines_in_epoch: List[str] = []

        self._runtime_meta = ExtensionSourceMeta(name="runtime", generation=1, active=True)

        for ext in extensions:
            self.use(ext)

    @property
    def epoch(self) -> int:
        return self.kernel.epoch

    @property
    def generation(self) -> int:
        return self.kernel.generation

    @property
    def in_flight_effects(self) -> int:
        return len(self._in_flight_tasks)

    @property
    def is_quiescent(self) -> bool:
        return not self.parser.has_pending_line and len(self._in_flight_tasks) == 0

    def _ctx(self, meta: ExtensionSourceMeta, mode: DuplexDeliveryMode = "ambient") -> ExtensionContext:
        return ExtensionContext(self, meta, delivery_mode=mode)

    def register_builtin_verb(self, spec: CoreVerbSpec[TAction, TPercept, TPreview]) -> None:
        self._builtin_verbs.append(spec)
        self._install_verb_spec(spec)

    def register_verb(self, spec: CoreVerbSpec[TAction, TPercept, TPreview], owner: Optional[ExtensionSourceMeta] = None) -> None:
        self._install_verb_spec(spec)

    def _install_verb_spec(self, spec: CoreVerbSpec[TAction, TPercept, TPreview]) -> None:
        v = spec.verb.lower()
        self._verb_specs[v] = spec
        for a in spec.aliases:
            self._verb_specs[a.lower()] = spec
        self.parser.register_verb(spec)
        self.kernel.register_verb_meta(spec.verb, spec.tier, spec.aliases)

    def use(self, extension: Callable[[ExtensionAPI], Any]) -> "DuplexHarness[TPercept, TAction, TPreview]":
        idx = len(self.kernel._ext_metas) + 1
        meta = ExtensionSourceMeta(name=f"ext_{idx}", generation=self.generation, active=True)
        self.kernel._ext_metas.append(meta)
        api = ExtensionAPI(self, meta)
        td = extension(api)
        if callable(td):
            self.kernel._teardowns.append((meta, td))
        return self

    async def reload(self, extensions: Sequence[Callable[[ExtensionAPI], Any]] = ()) -> int:
        """Unwinds all extensions in LIFO order, increments `generation`, and remounts cleanly."""
        await self.kernel.unwind_lifo_for_reload("reload", lambda m: self._ctx(m))
        self._runtime_meta = ExtensionSourceMeta(name="runtime", generation=self.generation, active=True)
        self.parser.unregister_all_verbs()
        self._verb_specs.clear()
        self.kernel._verb_tiers.clear()
        self.kernel._verb_aliases.clear()
        for b in self._builtin_verbs:
            self._install_verb_spec(b)
        for ext in extensions:
            self.use(ext)
        await self.kernel.fire_session_start("reload", lambda m: self._ctx(m))
        return self.generation

    def set_verb_mask(self, owner: str, rule: Optional[VerbMaskRule]) -> VerbMaskDelta:
        return self.kernel.set_scoped_verb_mask(owner, rule)

    def get_active_verbs(self) -> Optional[List[str]]:
        return self.kernel.get_active_verbs()

    def get_flag(self, name: str) -> Optional[DuplexFlagValue]:
        return self.kernel.get_flag(name)

    def set_flag(self, name: str, value: Optional[DuplexFlagValue]) -> None:
        self.kernel.set_flag(name, value)

    def append_entry(self, custom_type: str, data: Any, extension: str = "runtime") -> DuplexJournalEntry:
        return self.ledger.append_entry(custom_type, data, extension, self.epoch, self.generation)

    def get_entries(self, custom_type: Optional[str] = None) -> List[DuplexJournalEntry]:
        return self.ledger.get_entries(custom_type)

    def build_system_prompt(self) -> str:
        return self.kernel.build_prompt(self.base_prompt, lambda m: self._ctx(m))

    def watch(self) -> DuplexWatchHandle:
        return self.kernel.watch(self.is_quiescent, self.in_flight_effects, len(self._follow_ups))

    def on(self, event: DuplexHookName, handler: Callable[..., Any]) -> None:
        self.kernel.register_hook(self._runtime_meta, event, handler)

    def observe(self, channel_or_fn: Union[str, Callable[..., Any]], maybe_fn: Optional[Callable[..., Any]] = None) -> None:
        if callable(channel_or_fn):
            self.kernel.register_observer(self._runtime_meta, "*", channel_or_fn)
        elif maybe_fn is not None:
            self.kernel.register_observer(self._runtime_meta, channel_or_fn, maybe_fn)

    # ---------------- Sensory Stream Delivery & Preemption ---------------- #

    def co_speak(self, percept: TPercept) -> DuplexDeliverResult[TPercept]:
        filtered, dropped_by = self.kernel.filter_percept(percept, lambda m: self._ctx(m, "co-speech"))
        if filtered is None:
            return DuplexDeliverResult("co-speech", False, False, False, self.epoch, None, dropped_by)
        self.kernel.emit_observation(
            "percept",
            {"epoch": self.epoch, "delivery_mode": "co-speech", "percept": filtered},
            lambda m: self._ctx(m, "co-speech"),
        )
        return DuplexDeliverResult("co-speech", True, False, False, self.epoch, filtered)

    def steer(self, percept: TPercept, reason: str = "user_barge_in") -> DuplexDeliverResult[TPercept]:
        self.preempt(reason)
        filtered, dropped_by = self.kernel.filter_percept(percept, lambda m: self._ctx(m, "interrupt"))
        if filtered is None:
            return DuplexDeliverResult("interrupt", False, False, True, self.epoch, None, dropped_by)
        self.kernel.emit_observation(
            "percept",
            {"epoch": self.epoch, "delivery_mode": "interrupt", "percept": filtered},
            lambda m: self._ctx(m, "interrupt"),
        )
        return DuplexDeliverResult("interrupt", True, False, True, self.epoch, filtered)

    def follow_up(self, percept: TPercept) -> DuplexDeliverResult[TPercept]:
        filtered, dropped_by = self.kernel.filter_percept(percept, lambda m: self._ctx(m, "follow-up"))
        if filtered is None:
            return DuplexDeliverResult("follow-up", False, False, False, self.epoch, None, dropped_by)
        if self.is_quiescent:
            self.kernel.emit_observation(
                "percept",
                {"epoch": self.epoch, "delivery_mode": "follow-up", "percept": filtered},
                lambda m: self._ctx(m, "follow-up"),
            )
            return DuplexDeliverResult("follow-up", True, False, False, self.epoch, filtered)
        self._follow_ups.append(filtered)
        return DuplexDeliverResult("follow-up", True, True, False, self.epoch, filtered)

    def preempt(self, reason: str = "preempt") -> CorePreemptEvent[TAction, TPreview, TPercept]:
        """Monotonic causal epoch preemption (`epoch++`, tail rollback, signal cancellation)."""
        prev_epoch = self.kernel.epoch
        self.kernel.epoch += 1
        cancelled = self.parser.abort(prev_epoch, reason)
        discarded = list(self._follow_ups)
        self._follow_ups.clear()

        # Truncate unconfirmed streaming assistant chunks back to confirmed motor lines
        self.ledger.truncate_unconfirmed_assistant_tail(self._confirmed_lines_in_epoch, prev_epoch)
        self._confirmed_lines_in_epoch.clear()

        # Abort in-flight epoch-linked slow tools
        self._epoch_signal.abort(reason)
        self._epoch_signal = ExecutionSignal()

        evt = CorePreemptEvent(
            epoch=self.kernel.epoch,
            previous_epoch=prev_epoch,
            reason=reason,
            cancelled_updates=cancelled,
            discarded_follow_ups=discarded,
        )
        if cancelled and self.on_action_updates:
            self.on_action_updates(cancelled, prev_epoch)
        self.kernel.notify_preempt(evt, lambda m: self._ctx(m, "interrupt"))
        self.kernel.emit_observation("preempt", evt, lambda m: self._ctx(m, "interrupt"))
        return evt

    # ---------------- Dual-Speed Motor Stream Dispatch ---------------- #

    def feed_tokens(self, chunk: str, source_epoch: Optional[int] = None) -> List[StreamActionUpdate[TAction, TPreview]]:
        ev_epoch = source_epoch if source_epoch is not None else self.epoch
        if ev_epoch < self.epoch:
            return []

        self.ledger.append_text("assistant_dsl", chunk, epoch=ev_epoch)
        parsed_entries = self.parser.feed(chunk, epoch=ev_epoch)
        emitted: List[StreamActionUpdate[TAction, TPreview]] = []

        for entry in parsed_entries:
            upd = entry.update
            if upd.epoch < self.epoch:
                continue

            if upd.op in ("begin", "delta"):
                self._impulse_seq += 1
                imp = CoreImpulse(
                    seq=self._impulse_seq,
                    epoch=upd.epoch,
                    update=upd,
                    verb=entry.spec.verb if entry.spec else None,
                    emitted_at_ms=time.time() * 1000.0,
                )
                emitted.append(upd)
                self.kernel.emit_observation("action", imp, lambda m: self._ctx(m))
                continue

            if upd.op == "ready":
                verb_name = entry.spec.verb if entry.spec else (_action_discriminant(upd.action) or "")
                # Enforce scoped composable VerbMask (pinned safety verbs always pass)
                if verb_name and not self.kernel.is_verb_allowed(verb_name):
                    continue

                self._impulse_seq += 1
                imp = CoreImpulse(
                    seq=self._impulse_seq,
                    epoch=upd.epoch,
                    update=upd,
                    verb=verb_name,
                    params=entry.params,
                    emitted_at_ms=time.time() * 1000.0,
                )

                verdict = self.kernel.evaluate_before_action(imp, lambda m: self._ctx(m))
                if verdict["action"] == "block":
                    if verdict.get("preempt"):
                        self.preempt(verdict["reason"])
                    continue

                final_imp: CoreImpulse[TAction, TPreview] = verdict["impulse"]
                final_verb = final_imp.verb or verb_name
                if final_verb and not self.kernel.is_verb_allowed(final_verb):
                    continue

                emitted.append(final_imp.update)
                self.kernel.emit_observation("action", final_imp, lambda m: self._ctx(m))

                # Dual-speed fork: if verb has `execute` (slow / async effect or gate), detach off-loop!
                resolved_spec = self._verb_specs.get(final_verb.lower()) if final_verb else entry.spec
                if resolved_spec is not None and resolved_spec.execute is not None and not verdict.get("skip_execute"):
                    self._spawn_detached_effect(resolved_spec, final_imp)

        if emitted and self.on_action_updates:
            self.on_action_updates(emitted, self.epoch)
        return emitted

    def _spawn_detached_effect(
        self,
        spec: CoreVerbSpec[TAction, TPercept, TPreview],
        imp: CoreImpulse[TAction, TPreview],
    ) -> None:
        self._call_seq += 1
        call_id = f"call_{self._call_seq}"
        call_epoch = imp.epoch
        linked_sig, cleanup_sig = create_linked_execution_signal([self._epoch_signal, self._session_signal])
        eff_ctx = ExtensionContext(
            self,
            self._runtime_meta,
            call_id=call_id,
            call_epoch=call_epoch,
            signal=linked_sig,
        )
        params = imp.params if imp.params is not None else imp.update.action

        async def _run() -> None:
            t0 = time.perf_counter()
            status: ToolReceiptStatus = "ok"
            output: Any = None
            err_msg: Optional[str] = None
            is_err = False
            try:
                res = spec.execute(params, eff_ctx)  # type: ignore[misc]
                if inspect.isawaitable(res):
                    res = await res
                if isinstance(res, dict) and "receipt_status" in res:
                    status = res["receipt_status"]
                    output = res.get("output")
                    extra_details = res.get("details")
                else:
                    output = res
                    extra_details = None
            except Exception as exc:
                is_err = True
                status = "error"
                err_msg = str(exc)
            finally:
                cleanup_sig()

            dur_ms = (time.perf_counter() - t0) * 1000.0
            fenced = call_epoch < self.epoch or linked_sig.aborted
            if fenced and not is_err:
                status = "fenced"

            ev = ToolResultEvent(
                verb=spec.verb,
                call_id=call_id,
                epoch=call_epoch,
                params=params,
                status=status,
                output=output,
                details=dict(extra_details) if isinstance(extra_details, dict) else {},
                partial=False,
                fenced=fenced,
                is_error=is_err,
                error=err_msg,
                duration_ms=dur_ms,
            )
            ev = self.kernel.reduce_tool_result(ev, lambda m: self._ctx(m))
            self.kernel.emit_observation("tool_result", ev, lambda m: self._ctx(m))
            if not ev.fenced and not ev.suppressed and self.on_feedback:
                self.on_feedback(ev)

        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            # Synchronous no-event-loop fallback for pure sync unit calls
            res = spec.execute(params, eff_ctx)  # type: ignore[misc]
            if inspect.iscoroutine(res):
                res.close()
            cleanup_sig()
            return

        if spec.execution_mode == "sequential":
            prev_fut = self._seq_queues.get(spec.verb)
            gate = loop.create_future()
            self._seq_queues[spec.verb] = gate

            async def _seq_wrapper() -> None:
                if prev_fut is not None and not prev_fut.done():
                    await prev_fut
                try:
                    await _run()
                finally:
                    if not gate.done():
                        gate.set_result(None)

            task = loop.create_task(_seq_wrapper())
        else:
            task = loop.create_task(_run())

        self._in_flight_tasks.add(task)
        task.add_done_callback(self._on_task_done)

    def _on_task_done(self, task: asyncio.Task[Any]) -> None:
        self._in_flight_tasks.discard(task)
        if self.is_quiescent and self._follow_ups:
            if self.kernel.follow_up_mode == "all":
                items = list(self._follow_ups)
                self._follow_ups.clear()
                for it in items:
                    self.kernel.emit_observation(
                        "percept",
                        {"epoch": self.epoch, "delivery_mode": "follow-up", "percept": it},
                        lambda m: self._ctx(m, "follow-up"),
                    )
            else:
                it = self._follow_ups.popleft()
                self.kernel.emit_observation(
                    "percept",
                    {"epoch": self.epoch, "delivery_mode": "follow-up", "percept": it},
                    lambda m: self._ctx(m, "follow-up"),
                )

    def acknowledge_motor(self, completed_lines: Sequence[str], duration_ms: float = 0.5) -> CoreMotorAck:
        self._motor_ack_seq += 1
        self._confirmed_lines_in_epoch.extend(completed_lines)
        ack = CoreMotorAck(
            batch_seq=self._motor_ack_seq,
            epoch=self.epoch,
            completed_count=len(completed_lines),
            duration_ms=duration_ms,
            completed_lines=list(completed_lines),
        )
        self.kernel.emit_observation("motor_ack", ack, lambda m: self._ctx(m))
        return ack

    def compact(self, note: Optional[str] = None, warmup_frame_seq: Optional[int] = None) -> WindowResetSummary:
        evt = CompactHookEvent(
            window_id=self.ledger.window_id,
            used_percent=self.ledger.used_percent,
            token_position=self.ledger.token_position,
            requested_note=note,
        )
        summary_text = self.kernel.reduce_before_compact(evt, lambda m: self._ctx(m))
        res = self.ledger.reset_window(summary_text, warmup_frame_seq=warmup_frame_seq, epoch=self.epoch)
        self.kernel.emit_observation(
            "window_compact",
            {
                "previous_window_id": res.previous_window_id,
                "new_window_id": res.new_window_id,
                "carried_summary": res.carried_summary,
                "token_position": res.token_position,
            },
            lambda m: self._ctx(m),
        )
        return res


def create_causal_span_extension(
    on_span: Callable[[Dict[str, Any]], None],
    name: str = "core:causal-spans",
    trace_prefix: str = "skydive",
) -> Callable[[ExtensionAPI], None]:
    """Zero-backpressure Plane 3 causal span collector (`createCausalSpanExtension` parity)."""

    def _ext(pi: ExtensionAPI) -> None:
        pi.name(name)
        seq = 0
        in_flight: Dict[str, tuple[float, int]] = {}

        def _record(ev: Dict[str, Any], ctx: ExtensionContext) -> None:
            nonlocal seq
            now_ms = time.time() * 1000.0
            ch = ev["channel"]
            p = ev["payload"]

            if ch == "percept":
                seq += 1
                on_span(
                    {
                        "trace_id": f"{trace_prefix}:epoch:{p['epoch']}",
                        "span_id": f"sp_{seq}",
                        "epoch": p["epoch"],
                        "generation": ctx.generation,
                        "name": "duplex.percept",
                        "start_ms": now_ms,
                        "dur_ms": 0.05,
                        "status": "ok",
                        "tid": 1,
                        "attributes": {"delivery_mode": p["delivery_mode"]},
                    }
                )
            elif ch == "action":
                upd = p.update
                if upd.op == "begin":
                    in_flight[upd.id] = (p.emitted_at_ms or now_ms, 0)
                elif upd.op == "delta":
                    if upd.id in in_flight:
                        t0, dc = in_flight[upd.id]
                        in_flight[upd.id] = (t0, dc + 1)
                else:
                    t0, dc = in_flight.pop(upd.id, (p.emitted_at_ms or now_ms, 0))
                    end_ms = p.emitted_at_ms or now_ms
                    on_span(
                        {
                            "trace_id": f"{trace_prefix}:epoch:{p.epoch}",
                            "span_id": upd.id,
                            "epoch": p.epoch,
                            "generation": ctx.generation,
                            "name": "duplex.impulse",
                            "start_ms": t0,
                            "dur_ms": max(0.05, end_ms - t0),
                            "status": "cancelled" if upd.op == "cancelled" else "ok",
                            "tid": 4,
                            "attributes": {"verb": p.verb, "delta_chunks": dc, "rewritten": p.rewritten_from is not None},
                        }
                    )
            elif ch == "tool_result":
                seq += 1
                st = "error" if p.is_error else ("fenced" if p.fenced else ("cancelled" if p.status in ("review_cancelled", "blocked") else "ok"))
                on_span(
                    {
                        "trace_id": f"{trace_prefix}:epoch:{p.epoch}",
                        "span_id": f"sp_{seq}",
                        "epoch": p.epoch,
                        "generation": ctx.generation,
                        "name": "duplex.verb.execute",
                        "start_ms": now_ms - p.duration_ms,
                        "dur_ms": max(0.1, p.duration_ms),
                        "status": st,
                        "tid": 5,
                        "attributes": {"verb": p.verb, "receipt_status": p.status, "fenced": p.fenced},
                    }
                )
            elif ch == "preempt":
                seq += 1
                in_flight.clear()
                on_span(
                    {
                        "trace_id": f"{trace_prefix}:epoch:{p.previous_epoch}",
                        "span_id": f"sp_{seq}",
                        "epoch": p.epoch,
                        "generation": ctx.generation,
                        "name": "duplex.epoch.preempt",
                        "start_ms": now_ms,
                        "dur_ms": 0.02,
                        "status": "ok",
                        "tid": 3,
                        "attributes": {"previous_epoch": p.previous_epoch, "next_epoch": p.epoch, "reason": p.reason},
                    }
                )

        pi.observe("*", _record)
        pi.on("session_shutdown", lambda _e, _c: in_flight.clear())

    return _ext


def spans_to_perfetto_trace(spans: Sequence[Dict[str, Any]]) -> Dict[str, Any]:
    """Exports collected causal spans as a standard Chrome/Perfetto Trace JSON object."""
    events: List[Dict[str, Any]] = [
        {"name": "thread_name", "ph": "M", "pid": 1, "tid": 1, "args": {"name": "1_Sensory_Stream"}},
        {"name": "thread_name", "ph": "M", "pid": 1, "tid": 3, "args": {"name": "3_Epoch_And_Valve"}},
        {"name": "thread_name", "ph": "M", "pid": 1, "tid": 4, "args": {"name": "4_Inline_Fast_Tool"}},
        {"name": "thread_name", "ph": "M", "pid": 1, "tid": 5, "args": {"name": "5_Detached_Slow_Tool"}},
    ]
    base_ms = min((s["start_ms"] for s in spans), default=0.0)
    for sp in spans:
        events.append(
            {
                "name": sp["name"],
                "cat": sp["status"],
                "ph": "X",
                "pid": 1,
                "tid": sp.get("tid", 4),
                "ts": round((sp["start_ms"] - base_ms) * 1000.0),
                "dur": max(1, round(sp["dur_ms"] * 1000.0)),
                "args": sp.get("attributes", {}),
            }
        )
    return {"displayTimeUnit": "ms", "traceEvents": events}
