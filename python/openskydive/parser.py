"""
`openskydive.parser` — O(1) Incremental Prefix-Verb Stream Parser.

Aligns 1-to-1 with:
  - TypeScript `@openskydive/duplex-core/src/stream-parser.ts` (`PrefixVerbStreamParser`)
  - Rust / Rattle `crates/rattle-duplex-gateway/src/dsl_parser.rs` (`StreamDslParser`)
"""

from __future__ import annotations

from dataclasses import dataclass
import re
from typing import Any, Callable, Dict, Generic, List, Mapping, Optional, Sequence, TypeVar

from .types import CoreVerbSpec, StreamActionUpdate

TAction = TypeVar("TAction")
TPreview = TypeVar("TPreview")

_CTRL_TAG_RE = re.compile(r"<\|[^|>]*\|>")


def split_verb_head(trimmed: str, verbs: Optional[Mapping[str, Any]] = None) -> tuple[str, str]:
    """Splits a trimmed DSL line into `(verb_lower, raw_args)`, including spaceless `m512,384`."""
    n = len(trimmed)
    i = 0
    while i < n and trimmed[i] not in (" ", "\t", ":"):
        i += 1
    token_lower = trimmed[:i].lower()

    def skip_sep(pos: int) -> str:
        while pos < n and trimmed[pos] in (" ", "\t"):
            pos += 1
        if pos < n and trimmed[pos] == ":":
            pos += 1
            while pos < n and trimmed[pos] in (" ", "\t"):
                pos += 1
        return trimmed[pos:]

    if verbs is None or token_lower in verbs:
        return token_lower, skip_sep(i)

    # Spaceless harmonic short-verb + numeric coordinate (`move512,384`, `m512,384`, `c420,310`, `s-320`)
    k = 0
    while k < i and (("a" <= token_lower[k] <= "z") or token_lower[k] in ("_", ".")):
        k += 1
    if 0 < k < i and (trimmed[k].isdigit() or trimmed[k] in ("+", "-")):
        alpha_verb = token_lower[:k]
        if alpha_verb in verbs:
            return alpha_verb, trimmed[k:]

    return token_lower, skip_sep(i)


def _trailing_tag_prefix_len(text: str, tag: str) -> int:
    max_len = min(len(text), len(tag) - 1)
    for ln in range(max_len, 0, -1):
        if text[-ln] == "<" and tag.startswith(text[-ln:]):
            return ln
    return 0


@dataclass
class MultilineBlockSpec(Generic[TAction, TPreview]):
    open_line: str
    close_line: str
    verb_name: str
    parse_block: Callable[[List[str]], Optional[Dict[str, Any]]]


@dataclass
class ParsedStreamEntry(Generic[TAction, TPreview]):
    update: StreamActionUpdate[TAction, TPreview]
    spec: Optional[CoreVerbSpec[TAction, Any, TPreview]] = None
    params: Any = None
    streamed_delta_count: int = 0


class PrefixVerbStreamParser(Generic[TAction, TPreview]):
    """Chunk-streaming DSL parser stripping `<think>` blocks and emitting `begin`/`delta`/`ready`/`cancelled`."""

    def __init__(
        self,
        id_prefix: str = "act",
        enable_speculative_previews: bool = True,
        on_thinking_delta: Optional[Callable[[str], None]] = None,
        multiline_blocks: Sequence[MultilineBlockSpec[TAction, TPreview]] = (),
        fallback_parse_line: Optional[Callable[[str], Optional[Dict[str, Any]]]] = None,
    ) -> None:
        self.id_prefix = id_prefix
        self.enable_speculative_previews = enable_speculative_previews
        self.on_thinking_delta = on_thinking_delta
        self.multiline_blocks = list(multiline_blocks)
        self.fallback_parse_line = fallback_parse_line

        self._verbs: Dict[str, CoreVerbSpec[TAction, Any, TPreview]] = {}
        self._line_buf = ""
        self._tag_hold_buf = ""
        self._think_buf = ""
        self._inside_think = False
        self._active_block: Optional[tuple[MultilineBlockSpec[TAction, TPreview], List[str]]] = None
        self._active_id: Optional[str] = None
        self._emitted_delta_count = 0
        self._seq = 0

    @property
    def has_pending_line(self) -> bool:
        return bool(self._line_buf.strip() or self._active_block is not None)

    def register_verb(self, spec: CoreVerbSpec[TAction, Any, TPreview]) -> None:
        self._verbs[spec.verb.lower()] = spec
        for alias in spec.aliases:
            self._verbs[alias.lower()] = spec

    def unregister_all_verbs(self) -> None:
        self._verbs.clear()

    def _next_id(self) -> str:
        self._seq += 1
        return f"{self.id_prefix}_{self._seq}"

    def _strip_think_and_control(self, chunk: str) -> str:
        data = self._tag_hold_buf + chunk
        self._tag_hold_buf = ""
        out_parts: List[str] = []

        while data:
            if self._inside_think:
                close_idx = data.find("</think>")
                if close_idx != -1:
                    thought = data[:close_idx]
                    if thought and self.on_thinking_delta:
                        self.on_thinking_delta(thought)
                    self._think_buf = ""
                    self._inside_think = False
                    data = data[close_idx + len("</think>") :]
                    continue
                hold = _trailing_tag_prefix_len(data, "</think>")
                emit = data[: len(data) - hold] if hold else data
                if emit:
                    self._think_buf += emit
                    if self.on_thinking_delta:
                        self.on_thinking_delta(emit)
                if hold:
                    self._tag_hold_buf = data[-hold:]
                break
            else:
                open_idx = data.find("<think>")
                if open_idx != -1:
                    before = data[:open_idx]
                    if before:
                        out_parts.append(before)
                    self._inside_think = True
                    self._think_buf = ""
                    data = data[open_idx + len("<think>") :]
                    continue
                hold = _trailing_tag_prefix_len(data, "<think>")
                emit = data[: len(data) - hold] if hold else data
                if emit:
                    out_parts.append(emit)
                if hold:
                    self._tag_hold_buf = data[-hold:]
                break

        cleaned = _CTRL_TAG_RE.sub("", "".join(out_parts))
        return cleaned

    def feed(self, token_chunk: str, epoch: int = 1) -> List[ParsedStreamEntry[TAction, TPreview]]:
        cleaned = self._strip_think_and_control(token_chunk)
        if not cleaned:
            return []

        results: List[ParsedStreamEntry[TAction, TPreview]] = []
        self._line_buf += cleaned.replace("\r\n", "\n").replace("\r", "\n")

        while "\n" in self._line_buf:
            nl = self._line_buf.index("\n")
            raw_line = self._line_buf[:nl]
            self._line_buf = self._line_buf[nl + 1 :]
            self._finalize_line(raw_line, epoch, results)

        # Speculative pre-newline `begin` / `delta` on partial trailing line
        partial = self._line_buf.strip()
        if partial and self._active_block is None and self.enable_speculative_previews:
            self._emit_speculative_partial(partial, epoch, results)

        return results

    def _emit_speculative_partial(
        self,
        partial: str,
        epoch: int,
        out: List[ParsedStreamEntry[TAction, TPreview]],
    ) -> None:
        if partial.startswith("#") or partial.startswith("//") or partial.startswith("```"):
            return
        # Require whitespace, colon, or coordinate digit after verb before firing `begin`
        has_delim = any(c in partial for c in (" ", "\t", ":")) or any(c.isdigit() for c in partial)
        if not has_delim:
            return

        verb_lower, raw_args = split_verb_head(partial, self._verbs)
        spec = self._verbs.get(verb_lower)
        if spec is None:
            return

        if self._active_id is None:
            self._active_id = self._next_id()
            self._emitted_delta_count = 0
            preview = spec.preview(raw_args, verb_lower) if spec.preview else None
            out.append(
                ParsedStreamEntry(
                    update=StreamActionUpdate(
                        id=self._active_id,
                        op="begin",
                        epoch=epoch,
                        raw_line=partial,
                        preview=preview,
                    ),
                    spec=spec,
                )
            )

        if spec.streaming_delta and raw_args:
            if callable(spec.streaming_delta):
                ext = spec.streaming_delta(
                    raw_args,
                    {"prev_count": self._emitted_delta_count, "is_finalizing": False},
                    verb_lower,
                )
                if ext is not None:
                    self._emitted_delta_count = int(ext["next_count"])
                    out.append(
                        ParsedStreamEntry(
                            update=StreamActionUpdate(
                                id=self._active_id,
                                op="delta",
                                epoch=epoch,
                                raw_line=partial,
                                delta=ext["delta"],
                            ),
                            spec=spec,
                        )
                    )
            elif len(raw_args) > self._emitted_delta_count:
                delta_txt = raw_args[self._emitted_delta_count :]
                self._emitted_delta_count = len(raw_args)
                out.append(
                    ParsedStreamEntry(
                        update=StreamActionUpdate(
                            id=self._active_id,
                            op="delta",
                            epoch=epoch,
                            raw_line=partial,
                            delta=delta_txt,
                        ),
                        spec=spec,
                    )
                )

    def _finalize_line(
        self,
        raw_line: str,
        epoch: int,
        out: List[ParsedStreamEntry[TAction, TPreview]],
    ) -> None:
        trimmed = raw_line.strip()

        # Multiline fenced block handling (e.g. `*** Begin Patch` ... `*** End Patch`)
        if self._active_block is not None:
            b_spec, lines = self._active_block
            lines.append(raw_line)
            if trimmed == b_spec.close_line:
                self._active_block = None
                parsed_b = b_spec.parse_block(lines)
                act_id = self._active_id or self._next_id()
                self._active_id = None
                self._emitted_delta_count = 0
                if parsed_b is not None:
                    v_spec = self._verbs.get(b_spec.verb_name.lower())
                    out.append(
                        ParsedStreamEntry(
                            update=StreamActionUpdate(
                                id=act_id,
                                op="ready",
                                epoch=epoch,
                                raw_line="\n".join(lines),
                                action=parsed_b["action"],
                                preview=parsed_b.get("preview"),
                            ),
                            spec=v_spec,
                            params=parsed_b.get("params"),
                        )
                    )
            return

        for mb in self.multiline_blocks:
            if trimmed == mb.open_line:
                self._active_block = (mb, [raw_line])
                if self._active_id is None:
                    self._active_id = self._next_id()
                return

        if not trimmed or trimmed.startswith("#") or trimmed.startswith("//") or trimmed.startswith("```"):
            self._active_id = None
            self._emitted_delta_count = 0
            return

        act_id = self._active_id or self._next_id()
        delta_cnt = self._emitted_delta_count
        self._active_id = None
        self._emitted_delta_count = 0

        verb_lower, raw_args = split_verb_head(trimmed, self._verbs)
        spec = self._verbs.get(verb_lower)
        if spec is not None:
            parsed = spec.parse(raw_args, trimmed, verb_lower)
            if parsed is not None:
                out.append(
                    ParsedStreamEntry(
                        update=StreamActionUpdate(
                            id=act_id,
                            op="ready",
                            epoch=epoch,
                            raw_line=trimmed,
                            action=parsed["action"],
                            preview=parsed.get("preview"),
                        ),
                        spec=spec,
                        params=parsed.get("params"),
                        streamed_delta_count=delta_cnt,
                    )
                )
                return

        if self.fallback_parse_line is not None:
            fb = self.fallback_parse_line(trimmed)
            if fb is not None:
                v_spec = self._verbs.get(str(fb.get("verb_name", verb_lower)).lower())
                out.append(
                    ParsedStreamEntry(
                        update=StreamActionUpdate(
                            id=act_id,
                            op="ready",
                            epoch=epoch,
                            raw_line=trimmed,
                            action=fb["action"],
                            preview=fb.get("preview"),
                        ),
                        spec=v_spec,
                        params=fb.get("params"),
                        streamed_delta_count=delta_cnt,
                    )
                )

    def flush(self, epoch: int = 1) -> List[ParsedStreamEntry[TAction, TPreview]]:
        results: List[ParsedStreamEntry[TAction, TPreview]] = []
        # Recover if upstream truncated an unclosed `<think>` block containing trailing DSL
        if self._inside_think and self._think_buf:
            self._inside_think = False
            self._think_buf = ""
        if self._tag_hold_buf:
            self._line_buf += self._tag_hold_buf
            self._tag_hold_buf = ""
        if self._line_buf.strip():
            rem = self._line_buf
            self._line_buf = ""
            self._finalize_line(rem, epoch, results)
        else:
            self._line_buf = ""
        return results

    def abort(self, epoch: int, reason: str = "preempted") -> List[StreamActionUpdate[TAction, TPreview]]:
        cancelled: List[StreamActionUpdate[TAction, TPreview]] = []
        if self._active_id is not None or self._line_buf.strip() or self._active_block is not None:
            cid = self._active_id or self._next_id()
            cancelled.append(
                StreamActionUpdate(
                    id=cid,
                    op="cancelled",
                    epoch=epoch,
                    raw_line=self._line_buf.strip() or None,
                    reason=reason,
                )
            )
        self._line_buf = ""
        self._tag_hold_buf = ""
        self._think_buf = ""
        self._inside_think = False
        self._active_block = None
        self._active_id = None
        self._emitted_delta_count = 0
        return cancelled
