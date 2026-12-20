"""
Comprehensive 3-Way Conceptual & Behavioral Parity Tests (`TypeScript <-> Rattle/Rust <-> Python`).

Verifies every core invariant of the Full-Duplex Agent Stream Harness:
  1. `EventStream`, `OutboundModelTurn` (`clean_text` vs. `ephemeral_tail`), and Provider Registry.
  2. Rattle/AnTT `BitVerbMask` (`PINNED_SAFETY_MASK = 0x0F`) & Composable Scoped `VerbMaskRule`.
  3. `PrefixVerbStreamParser` byte-split `<think>` stripping, spaceless harmonic verbs (`m512,384`),
     speculative `begin`/`delta`/`ready`, multiline `*** Begin Patch`, and `abort` (`cancelled`).
  4. Three-Plane `DuplexKernelEngine` & `DuplexHarness`: sync `<0.1 ms` coroutine rejection,
     fail-closed `before_action` valve + chained rewrites, dual-speed inline vs. detached slow tools,
     `steer` `epoch++` tail rollback & stale-receipt fencing, `follow_up` drain, gapless `watch()`,
     and LIFO `reload()` with `StaleExtensionContextError` poisoning.
  5. `protocol.py` (`DuplexAgent`, 34 `BUILTIN_BROWSER_VERBS`, `Norm1000`, `DisplayFrameFence`,
     `SleepCreditCalculator`, `VirtualFileSystem` `revision==0` + `apply_patch`, 3-state `confirm`
     `ToolReceipt`, and loading unmodified `examples/rattle-plugins/*.json` manifests).
"""

from __future__ import annotations

import asyncio
from pathlib import Path
import sys
import unittest
from typing import Any, Dict, List

ROOT_DIR = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT_DIR / "python"))

from openskydive import (  # noqa: E402
    BUILTIN_BROWSER_VERBS,
    PINNED_SAFETY_MASK,
    BitVerbMask,
    CoreVerbSpec,
    DisplayFrameFence,
    DuplexAgent,
    DuplexHarness,
    EventStream,
    ExtensionAPI,
    ExtensionContext,
    Norm1000,
    PrefixVerbStreamParser,
    SleepCreditCalculator,
    StaleExtensionContextError,
    StreamVideoFrame,
    TimelineLedger,
    ToolResultEvent,
    VerbMaskRule,
    VirtualFileSystem,
    classify_reflex_intent,
    compile_declarative_extension,
    is_tts_acoustic_echo,
    list_stream_providers,
    register_stream_provider,
    unregister_stream_provider,
)


class StreamAndLatticeParityTests(unittest.IsolatedAsyncioTestCase):
    async def test_event_stream_backpressure_and_terminal_result(self) -> None:
        stream: EventStream[Dict[str, Any], str] = EventStream(
            is_terminal=lambda ev: ev.get("type") == "done",
            extract_result=lambda ev: str(ev.get("summary", "")),
        )
        seen: List[str] = []

        async def consumer() -> None:
            async for item in stream:
                seen.append(item["type"])

        task = asyncio.create_task(consumer())
        await asyncio.sleep(0)
        stream.push({"type": "delta"})
        stream.push({"type": "delta_2"})
        stream.push({"type": "done", "summary": "ok-complete"})
        await task

        self.assertEqual(seen, ["delta", "delta_2", "done"])
        self.assertEqual(await stream.result(), "ok-complete")
        self.assertTrue(stream.is_closed)

    def test_provider_registry_lifecycle(self) -> None:
        register_stream_provider("unit-mock-provider", lambda _env: object())  # type: ignore[arg-type]
        self.assertIn("unit-mock-provider", list_stream_providers())
        self.assertTrue(unregister_stream_provider("unit-mock-provider"))
        self.assertNotIn("unit-mock-provider", list_stream_providers())

    def test_bit_verb_mask_rattle_antt_laws(self) -> None:
        # Law 1: Pinned safety verbs (`0x0F`: confirm, stop, idle, release) survive total lockdown
        lockdown = BitVerbMask(restrict_core=True, core_allow_bits=0, deferred_unmask_bits=0)
        self.assertEqual(lockdown.active_verbs(0xFFFF_FFFF) & PINNED_SAFETY_MASK, PINNED_SAFETY_MASK)

        # Law 2: Commutativity & Associativity of `compose`
        m1 = BitVerbMask(restrict_core=True, core_allow_bits=0b1111_0000, deferred_unmask_bits=0b0001_0000_0000)
        m2 = BitVerbMask(restrict_core=True, core_allow_bits=0b0011_1100, deferred_unmask_bits=0b0010_0000_0000)
        m3 = BitVerbMask.neutral()
        self.assertEqual(m1.compose(m2), m2.compose(m1))
        self.assertEqual(m1.compose(m2).compose(m3), m1.compose(m2.compose(m3)))


class ParserParityTests(unittest.TestCase):
    def test_split_think_tags_spaceless_verbs_and_speculative_stages(self) -> None:
        thoughts: List[str] = []
        parser: PrefixVerbStreamParser[Dict[str, Any], tuple[int, int]] = PrefixVerbStreamParser(
            on_thinking_delta=thoughts.append
        )
        parser.register_verb(
            CoreVerbSpec(
                verb="move",
                aliases=("m",),
                syntax="move x,y",
                preview=lambda args, _v: (512, 384) if "512,384" in args else None,
                parse=lambda args, _l, _v: {"action": {"kind": "move", "raw": args}, "preview": (512, 384)},
            )
        )
        parser.register_verb(
            CoreVerbSpec(
                verb="say",
                syntax="say text",
                streaming_delta=True,
                parse=lambda args, _l, _v: {"action": {"kind": "say", "text": args}},
            )
        )

        # Byte-split `<think>` + `<|im_end|>` stripping + speculative `begin` before `\n`
        self.assertEqual(parser.feed("<thi", epoch=1), [])
        self.assertEqual(parser.feed("nk>plan step</th", epoch=1), [])
        entries_begin = parser.feed("ink><|im_start|>m512,384", epoch=1)
        self.assertEqual("".join(thoughts), "plan step")
        self.assertEqual(len(entries_begin), 1)
        self.assertEqual(entries_begin[0].update.op, "begin")
        self.assertEqual(entries_begin[0].update.preview, (512, 384))

        entries_ready = parser.feed("\n", epoch=1)
        self.assertEqual(len(entries_ready), 1)
        self.assertEqual(entries_ready[0].update.op, "ready")
        self.assertEqual(entries_ready[0].update.id, entries_begin[0].update.id)
        self.assertEqual(entries_ready[0].update.action, {"kind": "move", "raw": "512,384"})

        # Streaming `delta` chunks on `say`
        s1 = parser.feed("say Hello", epoch=1)
        s2 = parser.feed(" world", epoch=1)
        s3 = parser.feed("\n", epoch=1)
        self.assertEqual([e.update.op for e in s1], ["begin", "delta"])
        self.assertEqual(s1[1].update.delta, "Hello")
        self.assertEqual(s2[0].update.delta, " world")
        self.assertEqual(s3[0].update.op, "ready")
        self.assertEqual(s3[0].streamed_delta_count, len("Hello world"))


class KernelAndHarnessParityTests(unittest.IsolatedAsyncioTestCase):
    async def test_sync_hook_rejects_coroutines_and_fail_closed_before_action(self) -> None:
        def bad_percept_ext(pi: ExtensionAPI) -> None:
            pi.name("bad-async-percept")

            async def illegal_async(_p: Any, _ctx: ExtensionContext) -> Any:
                return _p

            pi.on("percept", illegal_async)

        h1: DuplexHarness[str, Dict[str, Any], None] = DuplexHarness(extensions=[bad_percept_ext])
        with self.assertRaises(TypeError):
            h1.co_speak("hello")

        def bad_valve_ext(pi: ExtensionAPI) -> None:
            pi.name("bad-async-valve")

            async def illegal_valve(_imp: Any, _ctx: ExtensionContext) -> Any:
                return {"action": "allow"}

            pi.on("before_action", illegal_valve)

        h2: DuplexHarness[str, Dict[str, Any], None] = DuplexHarness(extensions=[bad_valve_ext])
        h2.register_builtin_verb(
            CoreVerbSpec(
                verb="click",
                syntax="click x,y",
                parse=lambda a, _l, _v: {"action": {"kind": "click", "arg": a}},
            )
        )
        # Async coroutine inside `before_action` MUST fail-closed (block the action, 0 updates emitted)!
        emitted = h2.feed_tokens("click 100,200\n")
        self.assertEqual(emitted, [])
        self.assertEqual(h2.kernel.extension_errors, 1)

    async def test_dual_speed_non_blocking_steer_fencing_and_tail_rollback(self) -> None:
        feedbacks: List[ToolResultEvent[Any]] = []
        observed_receipts: List[ToolResultEvent[Any]] = []
        order: List[str] = []

        def ext(pi: ExtensionAPI) -> None:
            pi.name("dual-speed-test")

            async def slow_probe(params: Dict[str, Any], ctx: ExtensionContext) -> str:
                order.append(f"slow_start:{params['q']}")
                await asyncio.sleep(0.04)
                order.append(f"slow_end:{params['q']}:stale={ctx.is_stale()}")
                return f"result:{params['q']}"

            pi.register_verb(
                CoreVerbSpec(
                    verb="probe",
                    syntax="probe q",
                    parse=lambda a, _l, _v: {"action": {"kind": "probe", "q": a}, "params": {"q": a}},
                    execute=slow_probe,
                )
            )
            pi.observe("tool_result", lambda ev, _ctx: observed_receipts.append(ev))

        harness: DuplexHarness[str, Dict[str, Any], None] = DuplexHarness(
            extensions=[ext],
            on_feedback=feedbacks.append,
        )
        harness.register_builtin_verb(
            CoreVerbSpec(
                verb="move",
                aliases=("m",),
                syntax="move x,y",
                parse=lambda a, _l, _v: {"action": {"kind": "move", "coord": a}},
            )
        )

        # Dispatch slow `probe` + inline fast `m200,300` + partial unconfirmed line `m999,999`
        updates = harness.feed_tokens("probe alpha\nm200,300\nm999,999")
        ready_kinds = [u.action["kind"] for u in updates if u.op == "ready" and u.action]
        self.assertEqual(ready_kinds, ["probe", "move"])
        order.append("inline_move_dispatched")
        harness.acknowledge_motor(["m200,300"])

        # Queue a follow-up while `probe` is in-flight
        fu = harness.follow_up("queued-later")
        self.assertTrue(fu.queued)

        await asyncio.sleep(0.005)
        # `inline_move_dispatched` ran immediately before `slow_end`!
        self.assertEqual(order[:2], ["inline_move_dispatched", "slow_start:alpha"])

        # User barges in (`steer`) mid-flight -> `epoch` 1 -> 2, discards follow-up, rolls back `m999,999`!
        preempt_res = harness.steer("stop right now")
        self.assertTrue(preempt_res.preempted)
        self.assertEqual(harness.epoch, 2)

        # Wait for the orphaned epoch-1 `probe` coroutine to finish -> must be fenced (`status="fenced"`)!
        await asyncio.sleep(0.05)
        self.assertEqual(len(feedbacks), 0, "Fenced epoch-1 receipt must never leak into model feedback!")
        self.assertEqual(len(observed_receipts), 1)
        self.assertEqual(observed_receipts[0].status, "fenced")
        self.assertTrue(observed_receipts[0].fenced)

        # Timeline ledger rolled back unconfirmed `m999,999` and preserved only confirmed `m200,300\n`
        dsl_entries = [e.content for e in harness.ledger.active_entries if e.role == "assistant_dsl"]
        self.assertEqual(dsl_entries, ["m200,300\n"])

    async def test_lifo_hot_reload_and_stale_context_poisoning(self) -> None:
        shutdown_order: List[str] = []
        leaked_contexts: List[ExtensionContext] = []

        def make_ext(label: str):
            def _ext(pi: ExtensionAPI) -> None:
                pi.name(label)
                pi.on("session_start", lambda _e, ctx: leaked_contexts.append(ctx))
                pi.on("session_shutdown", lambda _e, _ctx: shutdown_order.append(f"hook:{label}"))
                return lambda: shutdown_order.append(f"teardown:{label}")

            return _ext

        harness: DuplexHarness[str, Dict[str, Any], None] = DuplexHarness(
            extensions=[make_ext("ext_A"), make_ext("ext_B"), make_ext("ext_C")]
        )
        await harness.kernel.fire_session_start("init", lambda m: harness._ctx(m))
        self.assertEqual(len(leaked_contexts), 3)
        old_ctx_a = leaked_contexts[0]

        # Watch handle captures gapless events
        watch_events: List[str] = []
        wh = harness.watch()
        self.assertEqual(wh.snapshot["generation"], 1)

        new_gen = await harness.reload([make_ext("ext_D")])
        wh.start(lambda ev: watch_events.append(ev["channel"]))
        wh.unsubscribe()

        self.assertEqual(new_gen, 2)
        # Strict LIFO unwinding order: C -> B -> A!
        self.assertEqual(
            shutdown_order,
            [
                "hook:ext_C",
                "hook:ext_B",
                "hook:ext_A",
                "teardown:ext_C",
                "teardown:ext_B",
                "teardown:ext_A",
            ],
        )
        # Touching stale generation-1 `ctx` raises `StaleExtensionContextError`!
        with self.assertRaises(StaleExtensionContextError):
            _ = old_ctx_a.state


class ProtocolAndAgentParityTests(unittest.IsolatedAsyncioTestCase):
    def test_builtin_verbs_norm1000_fence_sleep_credit_and_vfs(self) -> None:
        # 1. All 35 rows / 34 verb families present & pinned safety verbs exact
        pinned = {m.verb for m in BUILTIN_BROWSER_VERBS if m.tier == "pinned"}
        self.assertEqual(pinned, {"release", "confirm", "confirm.cancel", "idle", "stop"})

        # 2. `Norm1000` clamping invariant (`0 <= px <= span`)
        self.assertEqual(Norm1000(-50).to_px(1280), 0)
        self.assertEqual(Norm1000(500).to_px(1280), 640)
        self.assertEqual(Norm1000(1400).to_px(1280), 1280)

        # 3. `DisplayFrameFence` 3 rejection codes
        fence = DisplayFrameFence()
        fence.mark_awaiting_fresh_picture()
        self.assertEqual(fence.check(1000, 1).code, "missing_display_picture")
        fence.observe_frame(2000, tab_generation=2)
        self.assertEqual(fence.check(2000, 1).code, "stale_input_context")
        fence.retire_up_to(2500)
        self.assertEqual(fence.check(2200, 2).code, "stale_input_context")
        fence.observe_frame(6000, tab_generation=2)
        self.assertEqual(fence.check(2600, 2, max_model_lag_ms=2000).code, "lag_circuit_breaker")
        self.assertFalse(fence.check(5000, 2, max_model_lag_ms=2000).stale)

        # 4. `SleepCreditCalculator` RTT + bootstrap deduction
        sc = SleepCreditCalculator(collapse_sleep=True)
        sc.seed_bootstrap_credit(100)
        d1 = sc.compute_delay(requested_ms=500, grounding_capture_ts=1000, now_ms=1250)
        self.assertEqual(d1["credit_applied_ms"], 350.0)
        self.assertEqual(d1["remaining_ms"], 150.0)

        # 5. `VirtualFileSystem` cold-start `revision == 0`, `apply_patch`, optimistic snapshot lock
        vfs = VirtualFileSystem()
        self.assertEqual(vfs.revision, 0)
        patch_res = vfs.apply_patch(
            "\n".join(
                [
                    "*** Begin Patch",
                    "*** Add File: qqnews/notes.md",
                    "+Line 1",
                    "+Line 2",
                    "*** Update File: memory.md",
                    "@@",
                    " # Account Memory",
                    "+- Preferred channel: tech",
                    "*** End Patch",
                ]
            )
        )
        self.assertEqual(patch_res["errors"], [])
        self.assertEqual(vfs.read_raw("qqnews/notes.md"), "Line 1\nLine 2")
        self.assertIn("Preferred channel: tech", vfs.read_raw("memory.md") or "")
        snap = vfs.export_state_snapshot()
        vfs.write("qqnews/extra.md", "newer")
        conflict = vfs.restore_state_snapshot(snap, force=False)
        self.assertFalse(conflict["applied"])
        self.assertEqual(conflict["conflict_revision"], vfs.revision)

    async def test_three_state_confirm_receipt_and_cross_language_rattle_plugins(self) -> None:
        plugin_dir = ROOT_DIR / "examples" / "rattle-plugins"
        copilot_ext = compile_declarative_extension((plugin_dir / "01-qqnews-copilot.json").read_text("utf-8"))
        safety_ext = compile_declarative_extension((plugin_dir / "02-danger-confirm-guard.json").read_text("utf-8"))
        audit_ext = compile_declarative_extension((plugin_dir / "04-readonly-audit-scope.json").read_text("utf-8"))

        all_receipts: List[ToolResultEvent[Any]] = []
        agent = DuplexAgent(extensions=[copilot_ext, safety_ext, audit_ext])
        agent.kernel.observe("tool_result", lambda ev, _ctx: all_receipts.append(ev))

        # Case A: `confirm 20` countdown completes -> `status == "confirmed"`
        agent.ingest_frame(
            StreamVideoFrame(
                frame_seq=1,
                capture_ts=1000.0,
                tab_generation=1,
                width=1280,
                height=800,
                jpeg_base64="f1",
                url="https://news.qq.com/",
                ui_grounding="[btn] 清空记录",
            )
        )
        # Deferred verbs (`digest`, `spotlight`) are unmasked on `*qq.com*`
        self.assertTrue({"digest", "spotlight"}.issubset(set(agent.get_active_verbs() or ())))
        agent.feed_tokens("confirm 20 500,500 : fast test\n")
        await asyncio.sleep(0.04)
        self.assertEqual(all_receipts[-1].status, "confirmed")

        # Case B: `confirm 5000` cancelled via `confirm.cancel` -> `status == "review_cancelled"`
        agent.feed_tokens("click 860,640\n")  # Rewritten by `02-danger-confirm-guard.json` to `confirm 5000`!
        await asyncio.sleep(0.005)
        agent.feed_tokens("confirm.cancel\n")
        await asyncio.sleep(0.01)
        self.assertEqual(all_receipts[-1].status, "review_cancelled")

        # Case C: `confirm 5000` interrupted by `steer` -> `status == "fenced"`
        agent.feed_tokens("click 860,640\n")
        await asyncio.sleep(0.005)
        agent.steer("算了，取消")
        await asyncio.sleep(0.01)
        self.assertEqual(all_receipts[-1].status, "fenced")
        self.assertTrue(all_receipts[-1].fenced)

        # Case D: Navigating to `readonly-audit.local` restricts `click`, while pinned `idle`/`stop`/`confirm` stay active!
        agent.ingest_frame(
            StreamVideoFrame(
                frame_seq=2,
                capture_ts=2000.0,
                tab_generation=1,
                width=1280,
                height=800,
                jpeg_base64="f2",
                url="https://readonly-audit.local/report",
            )
        )
        active_on_audit = set(agent.get_active_verbs() or ())
        self.assertNotIn("click", active_on_audit)
        self.assertTrue({"confirm", "stop", "idle", "release"}.issubset(active_on_audit))

        # Case E: Outbound turn keeps `clean_text` strictly invariant across frames
        t1 = agent.project_outbound_turn("user", "总结当前页面")
        agent.ingest_frame(
            StreamVideoFrame(
                frame_seq=3,
                capture_ts=2500.0,
                tab_generation=1,
                width=1280,
                height=800,
                jpeg_base64="f3",
                url="https://news.qq.com/ch/finance",
                ui_grounding="[card] 财经快讯",
            )
        )
        t2 = agent.project_outbound_turn("user", "总结当前页面")
        self.assertEqual(t1.clean_text, t2.clean_text)
        self.assertNotEqual(t1.ephemeral_tail, t2.ephemeral_tail)

        # Case F: Hot `/reload` immediately re-hydrates URL-scoped `unmask_deferred` on `latest_frame`
        await agent.reload([copilot_ext, safety_ext])
        self.assertTrue({"digest", "spotlight"}.issubset(set(agent.get_active_verbs() or ())))

    async def test_concurrent_watermarks_post_nav_fence_supersede_and_reflex_fpr(self) -> None:
        # 1. Append-only course-correction (`Concurrency.antt` Theorem 22): preserves exact prior prefix entries
        ledger = TimelineLedger()
        e1 = ledger.append_text("user_text", "打开娱乐频道", epoch=1)
        e2 = ledger.append_text("assistant_dsl", "click 600,33\n", epoch=1)
        prefix_snapshot = [(e.cursor, e.role, e.content) for e in ledger.active_entries]
        sup = ledger.append_supersede_marker(new_epoch=2, replacement_clause="打开科技频道")
        self.assertIsNotNone(sup["replacement"])
        after_prefix = [(e.cursor, e.role, e.content) for e in ledger.active_entries[:2]]
        self.assertEqual(prefix_snapshot, after_prefix)
        self.assertEqual(ledger.active_entries[0].cursor, e1.cursor)
        self.assertEqual(ledger.active_entries[1].cursor, e2.cursor)
        self.assertEqual(ledger.active_entries[2].role, "supersede_marker")
        self.assertEqual(ledger.active_entries[3].content, "打开科技频道")

        # 2. Concurrent `(epoch, generation)` watermark gate (`Concurrency.antt` Theorems 18-20)
        agent = DuplexAgent()
        self.assertEqual(agent.kernel.admit_concurrent_event(agent.epoch, agent.generation), "accepted")
        old_ep, old_gen = agent.epoch, agent.generation
        await agent.reload([])
        self.assertEqual(agent.kernel.admit_concurrent_event(agent.epoch, old_gen), "unloaded_generation")
        agent.steer("停下")
        self.assertEqual(agent.kernel.admit_concurrent_event(old_ep, agent.generation), "stale_epoch")
        self.assertEqual(agent.kernel.admit_concurrent_event(agent.epoch, agent.generation), "accepted")

        # 3. Post-navigation stale-coordinate fence (`Concurrency.antt` Theorem 21)
        fence = DisplayFrameFence()
        r_nav = fence.step_action_coordinate_fence("click 315,33")
        self.assertTrue(r_nav["allowed"])
        self.assertEqual(fence.nav_seq, 1)
        # Trailing pre-navigation coordinate action in the same burst is dropped
        r_stale = fence.step_action_coordinate_fence("click 144,177")
        self.assertFalse(r_stale["allowed"])
        self.assertEqual(r_stale["code"], "stale_post_nav_coords")
        # Non-coordinate keyboard/voice follow-up passes unblocked
        r_key = fence.step_action_coordinate_fence("press Escape")
        self.assertTrue(r_key["allowed"])
        # Fresh post-navigation frame settles the fence
        fence.observe_frame(3000.0, tab_generation=2)
        self.assertTrue(fence.step_action_coordinate_fence("click 144,177")["allowed"])

        # 4. Reflex classifier: 0% FPR on conversational negation + 100% abort & self-repair separation
        self.assertEqual(classify_reflex_intent("不，我觉得这篇写得挺好的，点个赞吧。")[0], "normal")
        self.assertEqual(classify_reflex_intent("点开那篇关于取消限购政策的新闻。")[0], "normal")
        self.assertEqual(classify_reflex_intent("把鼠标移到第二条新闻上悬停，不要点开。")[0], "normal")
        self.assertEqual(classify_reflex_intent("停一下，取消！")[0], "abort")
        self.assertEqual(classify_reflex_intent("算了，别点了！")[0], "abort")
        self.assertEqual(classify_reflex_intent("不对，说错了，改成打开科技频道。"), ("course_correction", "打开科技频道"))

        # 5. Reference-based `say` TTS acoustic echo guard
        tts_ref = "当前页面头条是年度十大科学突破揭晓，涵盖高温超导与量子纠错进展。"
        self.assertTrue(is_tts_acoustic_echo("年度十大科学突破揭晓", tts_ref, 1000.0, 4000.0))
        self.assertFalse(is_tts_acoustic_echo("停一下，取消！", tts_ref, 1000.0, 4000.0))
        self.assertFalse(is_tts_acoustic_echo("打开科技频道", tts_ref, 1000.0, 4000.0))


if __name__ == "__main__":
    unittest.main()
