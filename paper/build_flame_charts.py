#!/usr/bin/env python3
"""
Renders real-machine 5-lane panoramic flame-chart timeline figures (`fig_flame_s1.pdf` .. `fig_flame_s4.pdf`)
for ALL 20 >=60-second continuous streaming voice episodes (`S01` .. `S20`, 100 checkpoints)
of the `TencentNews-Stream-20` benchmark executed on Apple Mac mini (M4 Pro, 64 GB)
with local `Qwen3-VL-4B-Instruct-4bit`, `SenseVoiceSmall`, and `rattle-duplex-gateway`.

Follows `zlab-paper-guides/figure-guide`:
  - Vector PDF (`pdf.fonttype = 42`), Arial sans-serif typography
  - Pure sharp rectangular flame bars (no rounded corners), integer X-axis second ticks (`0..65 s`)
  - 4 pages x 5 full-width horizontal panels/page (`5x1` stack) = all 20 minute-long episodes
"""

from __future__ import annotations

import json
from pathlib import Path
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
import matplotlib.patches as mpatches
from matplotlib.ticker import MaxNLocator
import numpy as np

ROOT = Path(__file__).resolve().parent.parent
RES_PATH = ROOT / "bench-artifacts" / "tencent-news-stream-20" / "tencent-news-stream-20-results.json"
FIG_DIR = ROOT / "paper" / "figures"
FIG_DIR.mkdir(parents=True, exist_ok=True)

plt.rcParams.update({
    "font.family": "sans-serif",
    "font.sans-serif": ["Arial", "Helvetica", "DejaVu Sans"],
    "pdf.fonttype": 42,
    "ps.fonttype": 42,
    "axes.edgecolor": "#1f2937",
    "axes.linewidth": 0.78,
    "xtick.color": "#111827",
    "ytick.color": "#111827",
    "text.color": "#111827",
})

# Scientific palette aligned with figure-guide
C_SPEECH = "#475569"
C_NEGATION = "#1b76d2"
C_STEER = "#dc2626"
C_FILLER = "#94a3b8"
C_TTFT_WARM = "#483e8c"
C_TTFT_COLD = "#dc8969"
C_DECODE = "#8b7fc7"
C_VALVE = "#0284c7"
C_FAST = "#1e7e48"
C_SLOW = "#d97706"

TID_TO_Y = {1: 4, 2: 3, 3: 2, 4: 1, 5: 0}

SUITES = [
    ("fig_flame_s1.pdf", "Suite I: Multi-Hop Portal & Secondary /rain/a/ Navigation with Self-Repair (S01 to S05)", 0, 5),
    ("fig_flame_s2.pdf", "Suite II: Live Co-Browsing Visual Annotation & Mid-Stream Erase/Revision (S06 to S10)", 5, 10),
    ("fig_flame_s3.pdf", "Suite III: Detached Slow Tools, Search Re-Query & Secondary Article Synthesis (S11 to S15)", 10, 15),
    ("fig_flame_s4.pdf", "Suite IV: Dynamic Plugins, LIFO Hot-Reload & Destructive Mid-Countdown Aborts (S16 to S20)", 15, 20),
]


def pick_span_color(sp: dict) -> str:
    tid = int(sp.get("tid", 1))
    name = sp.get("name", "")
    if name in ("steer_preempt", "speech_barge_in", "response_cancel_steer"):
        return C_STEER
    if name in ("speech_negation", "course_correction", "course_correction_asr"):
        return C_NEGATION
    if name == "speech_filler":
        return C_FILLER
    if tid == 1:
        return C_SPEECH
    if tid == 2:
        if name == "qwen_ttft":
            dur_ms = sp.get("dur_us", 0) / 1000.0
            return C_TTFT_WARM if dur_ms < 900.0 else C_TTFT_COLD
        return C_DECODE
    if tid == 3:
        return C_VALVE
    if tid == 4:
        return C_FAST
    return C_SLOW


def draw_episode_panel(ax, ep: dict) -> None:
    wall_s = max(float(ep.get("wall_s", ep.get("audio_duration_s", 62.0))), 60.0)
    xmax = int(np.ceil(wall_s + 1.5))
    min_vis_w = xmax * 0.0055  # ~0.35s minimum visible width so 12us valve & <1ms motor slices render crisply

    for y in range(5):
        ax.axhline(y, color="#e2e8f0", linewidth=0.55, zorder=0)

    spans = ep.get("spans", [])
    steer_xs: list[float] = []
    cc_xs: list[float] = []
    reload_xs: list[float] = []

    for sp in spans:
        name = sp.get("name", "")
        if name in ("frame_accept", "frame_deduped", "checkpoint_pass", "checkpoint_fail"):
            continue
        tid = int(sp.get("tid", 1))
        if tid not in TID_TO_Y:
            continue

        start_s = sp.get("rel_ts_us", 0) / 1e6
        if start_s > xmax:
            continue
        raw_dur_s = sp.get("dur_us", 0) / 1e6

        if name == "async_confirm_gate":
            # Clamp visual bar if preempted early by steer_preempt
            next_steers = [
                s2.get("rel_ts_us", 0) / 1e6
                for s2 in spans
                if s2.get("name") in ("steer_preempt", "response_cancel_steer") and (s2.get("rel_ts_us", 0) / 1e6) > start_s
            ]
            raw_dur_s = min(5.0, (min(next_steers) - start_s) if next_steers else 5.0)

        vis_dur = max(min_vis_w, min(raw_dur_s, xmax - start_s))
        col = pick_span_color(sp)
        y = TID_TO_Y[tid]

        ax.barh(
            y,
            vis_dur,
            left=start_s,
            height=0.58,
            color=col,
            edgecolor="#111827",
            linewidth=0.35,
            zorder=3,
        )

        if name == "steer_preempt":
            if all(abs(start_s - prev) > 2.0 for prev in steer_xs):
                steer_xs.append(start_s)
        elif name == "course_correction":
            if all(abs(start_s - prev) > 2.0 for prev in cc_xs):
                cc_xs.append(start_s)
        elif name == "hot_reload_lifo":
            reload_xs.append(start_s)

    for sx in steer_xs:
        ax.axvline(sx, color=C_STEER, linestyle="--", linewidth=0.95, zorder=4)
        ax.text(
            min(sx + 0.45, xmax - 5.5),
            4.34,
            "abort (epoch++)",
            fontsize=6.8,
            color=C_STEER,
            va="bottom",
            ha="left",
        )

    for cx in cc_xs:
        ax.axvline(cx, color=C_NEGATION, linestyle=":", linewidth=0.88, zorder=4)
        ax.text(
            min(cx + 0.45, xmax - 5.0),
            4.34,
            "negate/revise",
            fontsize=6.6,
            color=C_NEGATION,
            va="bottom",
            ha="left",
        )

    for rx in reload_xs:
        ax.axvline(rx, color="#0f766e", linestyle="-.", linewidth=0.88, zorder=4)
        ax.text(
            min(rx + 0.45, xmax - 5.0),
            2.36,
            "LIFO reload",
            fontsize=6.6,
            color="#0f766e",
            va="bottom",
            ha="left",
        )

    # Mark checkpoint verification points cleanly along y=1.36
    for idx, cp in enumerate(ep.get("checkpoints", []), start=1):
        cp_s = float(cp.get("at_ms", 0)) / 1000.0
        if 0 < cp_s <= xmax:
            ok = bool(cp.get("pass"))
            mk_col = C_FAST if ok else C_STEER
            ax.plot(cp_s, 1.38, marker="v", markersize=3.6, color=mk_col, zorder=5)
            ax.text(cp_s, 1.47, f"C{idx}", fontsize=6.1, color=mk_col, ha="center", va="bottom")

    ax.set_xlim(0, xmax)
    ax.set_ylim(-0.52, 4.72)
    ax.set_yticks([0, 1, 2, 3, 4])
    ax.set_yticklabels(["Slow Tool", "Fast Tool", "Valve", "Model", "Sensory"], fontsize=7.6)
    ax.xaxis.set_major_locator(MaxNLocator(nbins=8, integer=True))
    ax.tick_params(axis="x", labelsize=7.4, length=2.5, pad=1.8)
    ax.tick_params(axis="y", length=2.0, pad=2.2)
    ax.spines["top"].set_visible(False)
    ax.spines["right"].set_visible(False)
    ax.grid(axis="x", linestyle=":", linewidth=0.45, color="#cbd5e1", alpha=0.8)

    cp_p = ep.get("checkpoints_passed", 0)
    cp_t = ep.get("checkpoints_total", 5)
    ttft = ep.get("mean_clause_ttft_ms")
    ttft_s = f", mean TTFT {int(round(ttft))} ms" if isinstance(ttft, (int, float)) else ""
    hdr = (
        f"{ep['id']} [{cp_p}/{cp_t} Checkpoints] {ep['title']} "
        f"(Stream {ep['audio_duration_s']:.1f} s{ttft_s})"
    )
    title_col = "#111827" if cp_p == cp_t else "#9a3412"
    ax.set_title(hdr, fontsize=8.2, color=title_col, loc="left", pad=3.2)


def main() -> None:
    data = json.loads(RES_PATH.read_text(encoding="utf-8"))
    episodes = data["episodes"]
    assert len(episodes) == 20, f"Expected 20 episodes, got {len(episodes)}"

    legend_handles = [
        mpatches.Patch(facecolor=C_SPEECH, edgecolor="#111827", linewidth=0.35, label="Spoken Clause (16 kHz PCM)"),
        mpatches.Patch(facecolor=C_NEGATION, edgecolor="#111827", linewidth=0.35, label="Mid-Stream Negation / Self-Repair"),
        mpatches.Patch(facecolor=C_STEER, edgecolor="#111827", linewidth=0.35, label="Barge-In Abort (epoch++)"),
        mpatches.Patch(facecolor=C_TTFT_WARM, edgecolor="#111827", linewidth=0.35, label="Qwen3-VL Warm Prefix TTFT"),
        mpatches.Patch(facecolor=C_TTFT_COLD, edgecolor="#111827", linewidth=0.35, label="Cold / Nav Prefill TTFT"),
        mpatches.Patch(facecolor=C_DECODE, edgecolor="#111827", linewidth=0.35, label="Streaming Token Decode"),
        mpatches.Patch(facecolor=C_FAST, edgecolor="#111827", linewidth=0.35, label="Inline Fast Action (<1 ms)"),
        mpatches.Patch(facecolor=C_SLOW, edgecolor="#111827", linewidth=0.35, label="Detached Slow Tool / 5 s Gate"),
    ]

    for fname, suite_title, i0, i1 in SUITES:
        subset = episodes[i0:i1]
        fig, axes = plt.subplots(5, 1, figsize=(10.2, 10.6))
        fig.suptitle(suite_title, fontsize=10.0, y=0.992, color="#111827")
        fig.legend(
            handles=legend_handles,
            loc="upper center",
            bbox_to_anchor=(0.5, 0.971),
            ncol=4,
            frameon=False,
            fontsize=7.4,
            handlelength=1.1,
            columnspacing=1.05,
        )

        for idx, ep in enumerate(subset):
            ax = axes[idx]
            draw_episode_panel(ax, ep)
            if idx == 4:
                ax.set_xlabel("Continuous Streaming Voice Session Wall-Clock Time (seconds)", fontsize=8.2, labelpad=3.0)

        fig.tight_layout(rect=[0.0, 0.0, 1.0, 0.928], h_pad=0.92)
        out_pdf = FIG_DIR / fname
        fig.savefig(out_pdf, format="pdf", bbox_inches="tight", pad_inches=0.03)
        plt.close(fig)
        print(f"Saved 5-episode 60s+ panoramic flame chart page -> {out_pdf}")


if __name__ == "__main__":
    main()
