"""
`openskydive.timeline` — Unified Streaming Context Timeline & Zero-Token Journal.

Aligns 1-to-1 with `@openskydive/duplex-core/src/timeline.ts`:
  1. Tracks 1D `token_position` across video keyframes, active speech spans, and streaming DSL lines.
  2. Multi-chunk tail rollback (`truncate_unconfirmed_assistant_tail`) on `epoch++` barge-in.
  3. Bounded `archived_windows` compaction (`reset_window`, `format_windows_digest`).
  4. Zero-token durable extension journal (`append_entry` / `get_entries`) surviving `/reload` & `/compact`.
"""

from __future__ import annotations

from dataclasses import dataclass, field
import json
import math
import time
from typing import Any, Dict, List, Literal, Optional, Sequence

from .types import DuplexJournalEntry

TimelineItemRole = Literal[
    "user_text",
    "voice_span",
    "video_keyframe",
    "assistant_dsl",
    "tool_receipt",
    "nack_receipt",
    "supersede_marker",
    "ax_inspect",
    "window_reset",
]


@dataclass
class TimelineEntry:
    cursor: int
    window_id: int
    epoch: int
    token_position: int
    role: TimelineItemRole
    content: str
    frame_seq: Optional[int] = None
    audio_frames: Optional[int] = None
    token_offset: Optional[int] = None
    recorded_at: float = field(default_factory=lambda: time.time() * 1000.0)


@dataclass
class ArchivedWindowRecord:
    window_id: int
    summary: str
    start_token_pos: int
    end_token_pos: int
    entry_count: int
    entries: List[TimelineEntry]
    compacted_at: float


@dataclass
class WindowResetSummary:
    previous_window_id: int
    new_window_id: int
    dropped_entries: int
    carried_summary: str
    token_position: int
    warmup_frame_seq: Optional[int] = None


class TimelineLedger:
    """Streaming Context Timeline & Durable Journal (`TimelineLedger` parity)."""

    def __init__(
        self,
        max_window_tokens: int = 16_384,
        context_reset_percent: float = 80.0,
        max_archived_windows: int = 12,
    ) -> None:
        self._window_id = 1
        self._next_cursor = 1
        self._token_pos = 0
        self._window_used = 0
        self._assistant_offset = 0

        self.max_window_tokens = max(256, max_window_tokens)
        norm_pct = context_reset_percent * 100.0 if 0 < context_reset_percent <= 1.0 else context_reset_percent
        self.reset_percent = min(99.0, max(10.0, norm_pct))
        self.max_archived_windows = max(2, max_archived_windows)

        self._active_entries: List[TimelineEntry] = []
        self._archived_windows: List[ArchivedWindowRecord] = []
        self._journal_entries: List[DuplexJournalEntry] = []
        self._journal_seq = 0

    @property
    def window_id(self) -> int:
        return self._window_id

    @property
    def token_position(self) -> int:
        return self._token_pos

    @property
    def used_tokens(self) -> int:
        return self._window_used

    @property
    def remaining_tokens(self) -> int:
        return max(0, self.max_window_tokens - self._window_used)

    @property
    def used_percent(self) -> int:
        return min(100, round((self._window_used / self.max_window_tokens) * 100))

    @property
    def entry_count(self) -> int:
        return len(self._journal_entries)

    @property
    def active_entries(self) -> List[TimelineEntry]:
        return list(self._active_entries)

    def should_auto_reset(self) -> bool:
        return self.used_percent >= self.reset_percent

    def append_text(self, role: TimelineItemRole, text: str, epoch: int = 1) -> TimelineEntry:
        est_tokens = max(1, math.ceil(len(text) / 3.5))
        entry = TimelineEntry(
            cursor=self._next_cursor,
            window_id=self._window_id,
            epoch=epoch,
            token_position=self._token_pos,
            role=role,
            content=text,
            token_offset=self._assistant_offset if role == "assistant_dsl" else None,
        )
        self._next_cursor += 1
        if role == "assistant_dsl":
            self._assistant_offset += len(text)
        else:
            self._assistant_offset = 0
        self._token_pos += est_tokens
        self._window_used += est_tokens
        self._active_entries.append(entry)
        return entry

    def append_media_span(
        self,
        frame_seq: Optional[int] = None,
        audio_frames: int = 0,
        is_speech: bool = True,
        epoch: int = 1,
    ) -> Optional[TimelineEntry]:
        if frame_seq is None and not is_speech:
            return None
        video_tokens = 256 if frame_seq is not None else 0
        audio_tokens = audio_frames * 2
        total = video_tokens + audio_tokens
        if total <= 0:
            return None
        label = f"[keyframe #{frame_seq}]" if frame_seq is not None else f"[audio_span frames={audio_frames}]"
        entry = TimelineEntry(
            cursor=self._next_cursor,
            window_id=self._window_id,
            epoch=epoch,
            token_position=self._token_pos,
            role="video_keyframe" if frame_seq is not None else "voice_span",
            content=label,
            frame_seq=frame_seq,
            audio_frames=audio_frames or None,
        )
        self._next_cursor += 1
        self._token_pos += total
        self._window_used += total
        self._active_entries.append(entry)
        return entry

    def truncate_unconfirmed_assistant_tail(
        self,
        confirmed_command_lines: Sequence[str],
        preempted_epoch: Optional[int] = None,
    ) -> None:
        """Rolls back all trailing `assistant_dsl` chunks of `preempted_epoch` back to confirmed lines."""
        remove_start = len(self._active_entries)
        while remove_start > 0:
            cand = self._active_entries[remove_start - 1]
            if cand.role != "assistant_dsl":
                break
            if preempted_epoch is not None and cand.epoch != preempted_epoch:
                break
            remove_start -= 1

        if remove_start == len(self._active_entries):
            return

        removed = self._active_entries[remove_start:]
        del self._active_entries[remove_start:]
        for r in removed:
            reclaimed = max(1, math.ceil(len(r.content) / 3.5))
            self._token_pos = max(0, self._token_pos - reclaimed)
            self._window_used = max(0, self._window_used - reclaimed)
        self._assistant_offset = 0

        if confirmed_command_lines:
            confirmed_text = "\n".join(confirmed_command_lines) + "\n"
            ep = preempted_epoch if preempted_epoch is not None else (removed[0].epoch if removed else 1)
            self.append_text("assistant_dsl", confirmed_text, epoch=ep)

    def append_supersede_marker(
        self,
        new_epoch: int,
        replacement_clause: Optional[str] = None,
    ) -> Dict[str, Optional[TimelineEntry]]:
        """Append-only course-correction marker (`Concurrency.antt` Theorem 22): preserves all prior prefix tokens."""
        marker = self.append_text(
            "supersede_marker",
            f"[superseded@e{new_epoch}: prior clause overridden by user self-repair]",
            epoch=new_epoch,
        )
        clean_rep = (replacement_clause or "").strip()
        replacement = (
            self.append_text("user_text", clean_rep, epoch=new_epoch) if clean_rep else None
        )
        return {"marker": marker, "replacement": replacement}

    def reset_window(
        self,
        carried_summary: str = "",
        warmup_frame_seq: Optional[int] = None,
        epoch: int = 1,
    ) -> WindowResetSummary:
        prev_id = self._window_id
        dropped = len(self._active_entries)
        if self._active_entries:
            start_pos = self._active_entries[0].token_position
            end_pos = self._token_pos
            self._archived_windows.append(
                ArchivedWindowRecord(
                    window_id=prev_id,
                    summary=carried_summary or f"Window #{prev_id} ({dropped} items)",
                    start_token_pos=start_pos,
                    end_token_pos=end_pos,
                    entry_count=dropped,
                    entries=list(self._active_entries),
                    compacted_at=time.time() * 1000.0,
                )
            )
            if len(self._archived_windows) > self.max_archived_windows:
                self._archived_windows.pop(0)

        self._window_id += 1
        self._active_entries.clear()
        self._window_used = 0
        self._assistant_offset = 0

        if carried_summary:
            self.append_text("window_reset", carried_summary, epoch=epoch)
        if warmup_frame_seq is not None:
            self.append_media_span(frame_seq=warmup_frame_seq, epoch=epoch)

        return WindowResetSummary(
            previous_window_id=prev_id,
            new_window_id=self._window_id,
            dropped_entries=dropped,
            carried_summary=carried_summary,
            token_position=self._token_pos,
            warmup_frame_seq=warmup_frame_seq,
        )

    def format_windows_digest(self) -> str:
        if not self._archived_windows:
            return "(No archived context windows)"
        return "\n".join(
            f"Window #{w.window_id} [{w.entry_count} items, tok {w.start_token_pos}..{w.end_token_pos}]: {w.summary}"
            for w in self._archived_windows
        )

    def format_window_items(self, window_id: int) -> str:
        for w in self._archived_windows:
            if w.window_id == window_id:
                return "\n".join(f"[{e.role}] {e.content.strip()}" for e in w.entries)
        return f"(Window #{window_id} not found)"

    def append_entry(
        self,
        custom_type: str,
        data: Any,
        extension: str,
        epoch: int,
        generation: int,
    ) -> DuplexJournalEntry:
        self._journal_seq += 1
        entry = DuplexJournalEntry(
            id=f"jnl_{self._journal_seq}",
            custom_type=custom_type,
            data=data,
            extension=extension,
            epoch=epoch,
            generation=generation,
            ts=time.time() * 1000.0,
        )
        self._journal_entries.append(entry)
        return entry

    def get_entries(self, custom_type: Optional[str] = None) -> List[DuplexJournalEntry]:
        if custom_type is None:
            return list(self._journal_entries)
        return [e for e in self._journal_entries if e.custom_type == custom_type]

    def export_entries_jsonl(self) -> str:
        return "\n".join(
            json.dumps(
                {
                    "id": e.id,
                    "customType": e.custom_type,
                    "data": e.data,
                    "extension": e.extension,
                    "epoch": e.epoch,
                    "generation": e.generation,
                    "ts": e.ts,
                },
                ensure_ascii=False,
            )
            for e in self._journal_entries
        )
