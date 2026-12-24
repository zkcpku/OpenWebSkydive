#!/usr/bin/env python3
"""
Step 1 & 2 of the Deterministic Codebase Explainer Pipeline:
Synthesizes studio neural narration (Mandarin + English) per architectural stage (~42s total),
trims dead-air margins, measures exact millisecond durations & word offsets,
concatenates master audio tracks, and outputs `timing.json` so `window.seek(t)` locks
every visual transition to voice.
"""

from __future__ import annotations

import asyncio
import json
import subprocess
from pathlib import Path

import edge_tts

ROOT = Path(__file__).resolve().parents[2]
OUT_DIR = ROOT / "bench-artifacts" / "explainer-build"
FFMPEG = Path.home() / ".local" / "bin" / "ffmpeg"
FFPROBE = Path.home() / ".local" / "bin" / "ffprobe"

STAGES_ZH = [
    {
        "id": "percept",
        "step": "01",
        "label": "Percept & KV",
        "file": "scripts/mlx-omni-realtime-server.py",
        "text": "OpenWebSkydive 将阻塞的回合循环重构为全双工流式 Harness：用户开口瞬间后台预热网页缓存，首包仅需 165 毫秒。",
    },
    {
        "id": "timeline",
        "step": "02",
        "label": "Prefix Split",
        "file": "packages/duplex-core/src/timeline.ts",
        "text": "timeline 模块将上下文拆为只追加文本前缀 H-clean 与单帧瞬时尾部，彻底避免历史截图冲刷 GPU 缓存。",
    },
    {
        "id": "parser",
        "step": "03",
        "label": "151ns Line DSL",
        "file": "crates/rattle-duplex-gateway/src/dsl_parser.rs",
        "text": "模型流式输出单行指令，省去百分之八十 JSON Token；Rust 零正则切片每行仅耗 151 纳秒。",
    },
    {
        "id": "valve",
        "step": "04",
        "label": "12.5µs Valve",
        "file": "crates/rattle-duplex-gateway/src/plugins.rs",
        "text": "同步安全阀门在 12.5 微秒内拦截高危点击，将清空收藏当场改写为 5 秒可语音取消的确认门控。",
    },
    {
        "id": "router",
        "step": "05",
        "label": "Fast / Slow Split",
        "file": "packages/protocol/src/duplex-agent.ts",
        "text": "双速路由让亚毫秒框选内联上屏，而 5 秒确认环与文件写入异步剥离后台，绝不拖慢流式模型。",
    },
    {
        "id": "epoch",
        "step": "06",
        "label": "epoch++ Barge-In",
        "file": "crates/rattle-duplex-gateway/src/kernel.rs",
        "text": "中途喊出停下别清，内核零毫秒递增单调时钟 epoch，瞬间解除确认环并丢弃过期回包。",
    },
    {
        "id": "verified",
        "step": "07",
        "label": "AnTT & Bench",
        "file": "rattle-duplex/antt/src/Concurrency.antt",
        "text": "Rust、TS 与 Python 三端一比一对齐并经 AnTT 证明，在 Mac mini 实机评测中任务完成率提升最高达 68 个百分点。",
    },
]

STAGES_EN = [
    {
        "id": "percept",
        "step": "01",
        "label": "Percept & KV",
        "file": "scripts/mlx-omni-realtime-server.py",
        "text": "OpenWebSkydive rethinks the agent harness from blocking turns to streams, pre-warming viewport KV caches during speech for 165-millisecond first-token latency.",
    },
    {
        "id": "timeline",
        "step": "02",
        "label": "Prefix Split",
        "file": "packages/duplex-core/src/timeline.ts",
        "text": "TimelineLedger splits session state into an append-only text prefix H-clean and a transient single-frame tail, keeping GPU prefix caches warm.",
    },
    {
        "id": "parser",
        "step": "03",
        "label": "151ns Line DSL",
        "file": "crates/rattle-duplex-gateway/src/dsl_parser.rs",
        "text": "Streaming single-line commands cuts output tokens by 80 percent, parsed in 151 nanoseconds per line by our zero-regex Rust scanner.",
    },
    {
        "id": "valve",
        "step": "04",
        "label": "12.5µs Valve",
        "file": "crates/rattle-duplex-gateway/src/plugins.rs",
        "text": "A 12.5-microsecond inline guard passes highlights immediately while rewriting risky Clear Favorites clicks into a 5-second voice-cancellable gate.",
    },
    {
        "id": "router",
        "step": "05",
        "label": "Fast / Slow Split",
        "file": "packages/protocol/src/duplex-agent.ts",
        "text": "Dual-speed routing runs fast UI overlays inline under 1 millisecond, while detaching slow countdowns off-loop so tools never stall decoding.",
    },
    {
        "id": "epoch",
        "step": "06",
        "label": "epoch++ Barge-In",
        "file": "crates/rattle-duplex-gateway/src/kernel.rs",
        "text": "When the user barges in saying Stop, cancel, EpochFence increments epoch to 2 in zero milliseconds, disarming the gate and dropping stale callbacks.",
    },
    {
        "id": "verified",
        "step": "07",
        "label": "AnTT & Bench",
        "file": "rattle-duplex/antt/src/Concurrency.antt",
        "text": "Verified across 22 AnTT theorems with Rust, TypeScript, and Python parity, our harness lifts live completion by up to 68 points on an M4 Pro Mac mini.",
    },
]


def probe_duration(path: Path) -> float:
    out = subprocess.check_output(
        [
            str(FFPROBE),
            "-v",
            "error",
            "-show_entries",
            "format=duration",
            "-of",
            "default=noprint_wrappers=1:nokey=1",
            str(path),
        ],
        text=True,
    ).strip()
    return float(out)


async def fetch_tts_with_retry(text: str, voices: list[str], rate: str, mp3_path: Path) -> list[dict]:
    last_err = None
    for attempt in range(6):
        voice = voices[min(attempt // 2, len(voices) - 1)]
        try:
            comm = edge_tts.Communicate(text, voice=voice, rate=rate)
            words = []
            audio_chunks = bytearray()
            async for chunk in comm.stream():
                if chunk["type"] == "audio":
                    audio_chunks.extend(chunk["data"])
                elif chunk["type"] == "WordBoundary":
                    words.append(
                        {
                            "text": chunk["text"],
                            "off": chunk["offset"] / 10_000_000.0,
                            "dur": chunk["duration"] / 10_000_000.0,
                        }
                    )
            if len(audio_chunks) > 500:
                mp3_path.write_bytes(bytes(audio_chunks))
                await asyncio.sleep(0.25)
                return words
        except Exception as e:
            last_err = e
            await asyncio.sleep(0.7 * (attempt + 1))
    raise RuntimeError(f"TTS failed after retries: {last_err}")


async def synth_lang(lang: str, voices: list[str], rate: str, stages: list[dict]) -> dict:
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    lang_dir = OUT_DIR / lang
    lang_dir.mkdir(parents=True, exist_ok=True)

    lead_in = 0.30
    inter_gap = 0.16
    tail_hold = 0.55

    cursor = lead_in
    timeline_stages = []
    concat_inputs: list[Path] = []

    lead_wav = lang_dir / "silence_lead.wav"
    gap_wav = lang_dir / "silence_gap.wav"
    tail_wav = lang_dir / "silence_tail.wav"
    for p, dur in [(lead_wav, lead_in), (gap_wav, inter_gap), (tail_wav, tail_hold)]:
        subprocess.run(
            [
                str(FFMPEG),
                "-y",
                "-f",
                "lavfi",
                "-i",
                "anullsrc=r=24000:cl=mono",
                "-t",
                f"{dur:.3f}",
                str(p),
            ],
            check=True,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )

    concat_inputs.append(lead_wav)

    for idx, st in enumerate(stages):
        mp3_path = lang_dir / f"seg_{idx:02d}_{st['id']}.mp3"
        wav_path = lang_dir / f"seg_{idx:02d}_{st['id']}.wav"

        raw_words = await fetch_tts_with_retry(st["text"], voices, rate, mp3_path)

        # Convert & trim dead silence at start/end for crisp pacing
        subprocess.run(
            [
                str(FFMPEG),
                "-y",
                "-i",
                str(mp3_path),
                "-af",
                "silenceremove=start_periods=1:start_silence=0.05:start_threshold=-45dB,areverse,silenceremove=start_periods=1:start_silence=0.08:start_threshold=-45dB,areverse",
                "-ar",
                "24000",
                "-ac",
                "1",
                str(wav_path),
            ],
            check=True,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        seg_dur = probe_duration(wav_path)
        t_start = round(cursor, 3)
        t_end = round(cursor + seg_dur, 3)
        words = [
            {
                "text": w["text"],
                "t0": round(cursor + min(w["off"], max(0.0, seg_dur - 0.05)), 3),
                "t1": round(cursor + min(w["off"] + w["dur"], seg_dur), 3),
            }
            for w in raw_words
        ]

        timeline_stages.append(
            {
                "index": idx,
                "id": st["id"],
                "step": st["step"],
                "label": st["label"],
                "file": st["file"],
                "narration": st["text"],
                "tStart": t_start,
                "tEnd": t_end,
                "duration": round(seg_dur, 3),
                "words": words,
            }
        )

        concat_inputs.append(wav_path)
        cursor += seg_dur
        if idx < len(stages) - 1:
            concat_inputs.append(gap_wav)
            cursor += inter_gap

    concat_inputs.append(tail_wav)

    concat_list = lang_dir / "concat.txt"
    concat_list.write_text(
        "\n".join(f"file '{p.as_posix()}'" for p in concat_inputs) + "\n",
        encoding="utf-8",
    )
    master_wav = OUT_DIR / f"narration_{lang}.wav"
    subprocess.run(
        [
            str(FFMPEG),
            "-y",
            "-f",
            "concat",
            "-safe",
            "0",
            "-i",
            str(concat_list),
            "-c:a",
            "pcm_s16le",
            str(master_wav),
        ],
        check=True,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    actual_total = round(probe_duration(master_wav), 3)
    print(f"[{lang}] Master narration: {master_wav} ({actual_total:.2f}s across {len(stages)} stages)")
    return {
        "lang": lang,
        "voice": voices[0],
        "totalDuration": actual_total,
        "audioPath": str(master_wav),
        "stages": timeline_stages,
    }


async def main() -> None:
    zh_data = await synth_lang("zh", ["zh-CN-YunxiNeural", "zh-CN-YunjianNeural"], "+18%", STAGES_ZH)
    en_data = await synth_lang("en", ["en-US-GuyNeural", "en-US-ChristopherNeural", "en-US-AriaNeural"], "+14%", STAGES_EN)
    combined = {"zh": zh_data, "en": en_data}
    out_json = OUT_DIR / "timing.json"
    out_json.write_text(json.dumps(combined, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"Wrote {out_json}")


if __name__ == "__main__":
    asyncio.run(main())
