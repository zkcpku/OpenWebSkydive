#!/usr/bin/env python3
"""
Minimalist End-to-End Full-Duplex Agent Demo on Tencent News (`news.qq.com`).

Demonstrates 1-to-1 conceptual & behavioral parity across TypeScript, Rattle/Rust, and Python:
  1. Loads the exact cross-language JSON plugin manifests from `examples/rattle-plugins/`.
  2. Registers an idiomatic Python async slow-tool extension (`radar`) alongside `< 0.1 ms` sync hooks.
  3. Verifies KV-cache prefix invariance (`OutboundModelTurn.clean_text` vs. `ephemeral_tail`).
  4. Exercises dual-speed inline fast verbs (`m512,384`, `s-280`) + custom `digest` macro expansion.
  5. Triggers inline `before_action` safety valve (`click` -> detached `confirm 5000`), interrupts
     mid-countdown via `steer("停一下...")` (`epoch: 1 -> 2`, fencing stale receipt to `status="fenced"`),
     and hot-reloads extensions in LIFO order (`generation: 1 -> 2`).
"""

from __future__ import annotations

import asyncio
from pathlib import Path
import sys
from typing import Any, Dict, List

ROOT_DIR = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT_DIR / "python"))

from openskydive import (  # noqa: E402
    CoreVerbSpec,
    DuplexAgent,
    ExtensionAPI,
    ExtensionContext,
    StreamVideoFrame,
    ToolResultEvent,
    compile_declarative_extension,
    create_causal_span_extension,
    spans_to_perfetto_trace,
)


def create_topic_radar_extension(delay_s: float = 0.04):
    """Idiomatic 20-line Python extension registering a detached slow `radar` verb."""

    def extension(pi: ExtensionAPI) -> None:
        pi.name("qqnews-topic-radar-py")

        async def run_radar(params: Dict[str, Any], ctx: ExtensionContext) -> str:
            await asyncio.sleep(delay_s)  # Detached off-loop; never stalls inline fast actions!
            if ctx.is_stale():
                return "(stale radar aborted)"
            channel = params["channel"]
            summary = f"[Radar:{channel}] Top cluster: AI Infra & Full-Duplex Agents (heat 98.4)"
            ctx.vfs.write(f"qqnews/radar_{channel}.md", f"# {summary}\n")
            return summary

        pi.register_verb(
            CoreVerbSpec(
                verb="radar",
                tier="standard",
                syntax="radar <channel>",
                execution_mode="sequential",
                parse=lambda raw_args, _line, _tok: (
                    {"action": {"kind": "custom", "verb": "radar", "channel": raw_args.strip()}, "params": {"channel": raw_args.strip()}}
                    if raw_args.strip()
                    else None
                ),
                execute=run_radar,
            )
        )

    return extension


async def main() -> None:
    plugin_dir = ROOT_DIR / "examples" / "rattle-plugins"
    copilot_ext = compile_declarative_extension((plugin_dir / "01-qqnews-copilot.json").read_text("utf-8"))
    safety_ext = compile_declarative_extension((plugin_dir / "02-danger-confirm-guard.json").read_text("utf-8"))

    spans: List[Dict[str, Any]] = []
    receipts: List[ToolResultEvent[Any]] = []
    motor_log: List[str] = []

    agent = DuplexAgent(
        coord_space="norm1000",
        viewport_width=1280,
        viewport_height=800,
        extensions=[
            create_causal_span_extension(spans.append),
            copilot_ext,
            safety_ext,
            create_topic_radar_extension(delay_s=0.03),
        ],
        on_motor_updates=lambda updates, ep: motor_log.extend(
            f"[ep={ep}:{u.op}] {u.action.get('kind') if isinstance(u.action, dict) else u.raw_line}"
            for u in updates
        ),
        on_tool_feedback=receipts.append,
    )
    agent.kernel.observe("tool_result", lambda ev, _ctx: receipts.append(ev) if ev.fenced else None)

    # 1. Ingest live Tencent News portal frame & verify Prefix KV-Cache invariance
    frame_1 = StreamVideoFrame(
        frame_seq=1,
        capture_ts=1000.0,
        tab_generation=1,
        width=1280,
        height=800,
        jpeg_base64="stub_jpeg_frame_1",
        url="https://news.qq.com/",
        title="腾讯网 - 热点资讯",
        ui_grounding="[card rect=120,180,620,310] 具身与全双工智能体架构突破\n[btn @(860,640)] 清空浏览记录",
    )
    agent.ingest_frame(frame_1)
    turn_1 = agent.project_outbound_turn("user", "浏览腾讯新闻要闻并摘录简报", frame_1)

    frame_2 = StreamVideoFrame(
        frame_seq=2,
        capture_ts=1500.0,
        tab_generation=1,
        width=1280,
        height=800,
        jpeg_base64="stub_jpeg_frame_2",
        url="https://news.qq.com/ch/tech",
        title="腾讯新闻 - 科技频道",
        ui_grounding="[card rect=120,180,620,310] 具身与全双工智能体架构突破\n[btn @(860,640)] 清空浏览记录",
    )
    turn_2 = agent.project_outbound_turn("user", "浏览腾讯新闻要闻并摘录简报", frame_2)
    assert turn_1.clean_text == turn_2.clean_text, "Prefix clean_text must remain 100% invariant!"
    assert turn_1.ephemeral_tail != turn_2.ephemeral_tail

    # 2. Stream chunked `<think>` + inline fast verbs (`m512,384`, `s-280`) + custom `digest` verb
    for chunk in ("<thi", "nk>定位科技要闻卡片</th", "ink>m500,250\ns-280\n", "digest 120,180,620,310 : 全双工智能体架构突破\n"):
        agent.feed_tokens(chunk)
    agent.acknowledge_motor(["m500,250", "s-280"])
    await asyncio.sleep(0.01)

    # 3. Model attempts destructive click -> rewritten inline (<0.1ms) into detached `confirm 5000`
    agent.feed_tokens("click 860,640\n")
    await asyncio.sleep(0.005)  # `confirm` countdown is now running asynchronously off-loop!

    # 4. User barges in mid-stream -> `epoch` 1 -> 2, fences `confirm` receipt, steers to `radar`!
    barge = agent.steer("停一下，先别清空记录，扫描一下 tech 频道热点")
    assert barge.preempted and agent.epoch == 2
    await asyncio.sleep(0.01)

    # 5. Model streams slow `radar tech` AND inline fast `m300,220` concurrently without stalling
    agent.feed_tokens("radar tech\nm300,220\n")
    await asyncio.sleep(0.05)

    # 6. Hot-reload extensions in LIFO order (`generation: 1 -> 2`)
    new_gen = await agent.reload([copilot_ext, safety_ext])
    perfetto = spans_to_perfetto_trace(spans)

    print("=== OpenSkydive Python Full-Duplex Harness Demo (Tencent News) ===")
    print(f"Epoch: {agent.epoch} | Generation after LIFO /reload: {new_gen}")
    print(f"Active verbs on news.qq.com ({len(agent.get_active_verbs() or [])}): includes digest={'digest' in (agent.get_active_verbs() or [])}")
    print(f"Prefix KV-cache clean_text invariant: {turn_1.clean_text == turn_2.clean_text}")
    print(f"VFS qqnews/digest.md -> {agent.vfs.read_raw('qqnews/digest.md')!r}")
    print(f"VFS qqnews/radar_tech.md -> {agent.vfs.read_raw('qqnews/radar_tech.md')!r}")
    print("Tool receipts:", [(r.verb, r.status, f"ep={r.epoch}", f"fenced={r.fenced}") for r in receipts])
    print(f"Valve calls: {agent.kernel.valve_calls} (max {agent.kernel.max_valve_us:.1f} us) | Perfetto trace events: {len(perfetto['traceEvents'])}")


if __name__ == "__main__":
    asyncio.run(main())
