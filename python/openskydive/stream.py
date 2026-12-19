"""
`openskydive.stream` — L0 Isomorphic Full-Duplex Stream Port (`@openskydive/stream` parity).

Owns zero session state and zero DSL parsing:
  1. `EventStream[T, R]`: backpressure-decoupled async producer/consumer queue with in-band errors.
  2. `OutboundModelTurn`: separates KV-cacheable `clean_text` from transient `ephemeral_tail`.
  3. `DuplexProviderPort` & provider registry (`register_stream_provider`, `create_stream_provider`).
"""

from __future__ import annotations

import asyncio
from collections import deque
from dataclasses import dataclass, field
from typing import (
     Any,
    AsyncIterator,
    Callable,
    Deque,
    Dict,
    Generic,
    List,
    Literal,
    Optional,
    Protocol,
    TypeVar,
    Union,
)

T = TypeVar("T")
R = TypeVar("R")

StreamCoordSpace = Literal["pixel", "norm1000"]
StreamReasoningEffort = Literal["none", "brief", "low", "medium", "high", "max"]
StreamVisionScale = Literal["hd", "turbo"]


class EventStream(Generic[T, R]):
    """Producer-consumer backpressure-decoupled `AsyncIterable` (`EventStream<T, R>` parity)."""

    def __init__(
        self,
        is_terminal: Optional[Callable[[T], bool]] = None,
        extract_result: Optional[Callable[[T], R]] = None,
    ) -> None:
        self._queue: Deque[T] = deque()
        self._waiters: Deque[asyncio.Future[tuple[bool, Optional[T]]]] = deque()
        self._ended = False
        self._is_terminal = is_terminal
        self._extract_result = extract_result
        self._result_value: Optional[R] = None
        self._result_future: Optional[asyncio.Future[Optional[R]]] = None

    def _ensure_result_future(self) -> asyncio.Future[Optional[R]]:
        if self._result_future is None:
            loop = asyncio.get_running_loop()
            self._result_future = loop.create_future()
            if self._ended:
                self._result_future.set_result(self._result_value)
        return self._result_future

    @property
    def is_closed(self) -> bool:
        return self._ended

    def push(self, event: T) -> None:
        if self._ended:
            return
        if self._is_terminal and self._is_terminal(event):
            self._ended = True
            if self._extract_result:
                self._result_value = self._extract_result(event)

        while self._waiters:
            waiter = self._waiters.popleft()
            if not waiter.done():
                waiter.set_result((False, event))
                break
        else:
            self._queue.append(event)

        if self._ended:
            self._flush_terminal()

    def end(self, result: Optional[R] = None) -> None:
        if self._ended:
            return
        self._ended = True
        if result is not None:
            self._result_value = result
        self._flush_terminal()

    def _flush_terminal(self) -> None:
        while self._waiters:
            waiter = self._waiters.popleft()
            if not waiter.done():
                waiter.set_result((True, None))
        if self._result_future is not None and not self._result_future.done():
            self._result_future.set_result(self._result_value)

    async def result(self) -> Optional[R]:
        return await self._ensure_result_future()

    def __aiter__(self) -> AsyncIterator[T]:
        return self._iterate()

    async def _iterate(self) -> AsyncIterator[T]:
        while True:
            if self._queue:
                yield self._queue.popleft()
                continue
            if self._ended:
                return
            loop = asyncio.get_running_loop()
            fut: asyncio.Future[tuple[bool, Optional[T]]] = loop.create_future()
            self._waiters.append(fut)
            done, val = await fut
            if done:
                return
            yield val  # type: ignore[misc]


@dataclass
class StreamSessionConfig:
    provider: str
    endpoint: Optional[str] = None
    api_key: Optional[str] = None
    model: Optional[str] = None
    coord_space: StreamCoordSpace = "norm1000"
    viewport_width: int = 1280
    viewport_height: int = 820
    reasoning_effort: StreamReasoningEffort = "brief"
    vision_scale: StreamVisionScale = "turbo"
    audio_output: bool = False
    strict_grammar: bool = False
    auto_frame_loop_ms: int = 0
    click_quiet_period_ms: int = 60
    max_retained_visual_turns: int = 2


@dataclass
class StreamVideoFrame:
    frame_seq: int
    capture_ts: float
    tab_generation: int
    width: int
    height: int
    jpeg_base64: str
    url: Optional[str] = None
    title: Optional[str] = None
    ui_grounding: Optional[str] = None
    fingerprint: Optional[int] = None
    deduped: bool = False


@dataclass
class StreamAudioChunk:
    seq: int
    sample_rate: int
    pcm16_base64: str
    duration_ms: float
    rms: float


@dataclass
class OutboundModelTurn:
    """Separates KV-cacheable `clean_text` from zero-history `ephemeral_tail`."""

    role: Literal["user", "feedback"]
    clean_text: str
    ephemeral_tail: Optional[str] = None
    frame: Optional[StreamVideoFrame] = None

    def render_wire_text(self) -> str:
        if self.ephemeral_tail:
            return f"{self.clean_text}\n{self.ephemeral_tail}" if self.clean_text else self.ephemeral_tail
        return self.clean_text


@dataclass
class InstructionSyncUpdate:
    full_prompt: str
    delta_notice: Optional[str] = None
    ebnf_grammar: Optional[str] = None


@dataclass
class WindowResetSeed:
    window_id: int
    carried_summary: str
    state_digest: Optional[str] = None
    warmup_frame: Optional[StreamVideoFrame] = None


@dataclass
class StreamConnectResult:
    model: str
    native_full_duplex: bool = True
    video_interleaved: bool = True
    chunk_period_ms: Optional[int] = None


@dataclass
class StreamProviderCallbacks:
    on_token_delta: Callable[[str, Optional[float]], None]
    on_user_transcript_delta: Callable[[str, bool], None]
    on_turn_completed: Callable[[Optional[Dict[str, float]]], None]
    on_error: Callable[[str, str, Optional[Dict[str, Any]]], None]
    on_audio_output_delta: Optional[Callable[[str, int], None]] = None
    on_audio_output_clear: Optional[Callable[[], None]] = None
    on_server_interjection: Optional[Callable[[str], None]] = None
    on_window_reset_ack: Optional[Callable[[int], None]] = None


class DuplexProviderPort(Protocol):
    """Isomorphic Full-Duplex Model Stream Port (`@openskydive/stream` parity)."""

    events: Optional[EventStream[Dict[str, Any], None]]

    async def connect(
        self,
        config: StreamSessionConfig,
        system_prompt: str,
        callbacks: StreamProviderCallbacks,
        ebnf_grammar: Optional[str] = None,
    ) -> StreamConnectResult: ...

    def update_session_instructions(
        self,
        prompt_or_update: Union[str, InstructionSyncUpdate],
        ebnf_grammar: Optional[str] = None,
    ) -> None: ...

    def push_video_frame(self, frame: StreamVideoFrame) -> None: ...
    def push_audio_chunk(self, audio: StreamAudioChunk) -> None: ...
    def commit_audio(self) -> None: ...
    def push_turn(self, turn: OutboundModelTurn) -> None: ...
    def notify_actuation(self, kind: str, quiet_period_ms: Optional[int] = None) -> None: ...
    def reset_window(self, seed: WindowResetSeed) -> None: ...
    def interrupt(self, reason: str) -> None: ...
    async def close(self) -> None: ...


DuplexProviderFactory = Callable[[Optional[Dict[str, Any]]], DuplexProviderPort]
_PROVIDER_REGISTRY: Dict[str, DuplexProviderFactory] = {}


def register_stream_provider(name: str, factory: DuplexProviderFactory) -> None:
    _PROVIDER_REGISTRY[name.strip().lower()] = factory


def unregister_stream_provider(name: str) -> bool:
    return _PROVIDER_REGISTRY.pop(name.strip().lower(), None) is not None


def list_stream_providers() -> List[str]:
    return sorted(_PROVIDER_REGISTRY.keys())


def create_stream_provider(name: str, env: Optional[Dict[str, Any]] = None) -> DuplexProviderPort:
    key = name.strip().lower()
    if key not in _PROVIDER_REGISTRY:
        raise KeyError(f"Unknown stream provider '{name}'. Registered: {list_stream_providers()}")
    return _PROVIDER_REGISTRY[key](env)
