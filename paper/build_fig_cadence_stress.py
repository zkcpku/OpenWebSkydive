#!/usr/bin/env python3
"""
Generates `paper/figures/fig_cadence_stress.pdf` from live real-machine artifacts
(`bench-artifacts/tencent-news-stream-20/continuous-cadence-stress-results.json`):
  - `(a)` Checkpoint Completion Rate (%) across 4 spoken cadence tiers (`3.50 s` -> `1.20 s` ->
          `0.48 s` -> `0.24 s` inter-clause gap; `38.4%` -> `89.0%` active speech duty cycle),
          showing Full-Duplex holding `88%–92%` (`+68.0 pp`) while Turn-Locked collapses to `20%`.
  - `(b)` Real-machine 5-lane flame chart of Full-Duplex on `C02` at `0.24 s` gap (`87.4%` speech
          duty cycle, `5/5` CPs, `395 ms` P50 TTFT), demonstrating continuous wall-to-wall speech
          overlapping simultaneously with Model, Valve, Fast Tool, Slow Tool, and `epoch++` abort.
  - `(c)` Real-machine 5-lane flame chart of Turn-Locked (`Parity + Sys-KV`) on the identical `C02`
          `0.24 s` waveform (`1/5` CPs), showing complete loop starvation across the 24.3 s burst.

Strictly adheres to `zlab-paper-guides/figure-guide`:
  - Cropped vector PDF (`bbox_inches='tight'`, `pad_inches=0.03`, `dpi=550`)
  - Arial / Helvetica regular sans-serif (`pdf.fonttype = 42`, non-bold labels)
  - Palette: `#483e8c`, `#1b76d2`, `#dc8969`, `#1e7e48`, `#d97706`, `#475569`
"""

from __future__ import annotations

import json
import os
from pathlib import Path

os.environ.setdefault("MPLCONFIGDIR", "/tmp/mpl-cache-openskydive")
import matplotlib

matplotlib.use("Agg")
import matplotlib.gridspec as gridspec
import matplotlib.patches as mpatches
import matplotlib.pyplot as plt
from matplotlib.ticker import MaxNLocator
import numpy as np

ROOT = Path(__file__).resolve().parent.parent
RES_PATH = ROOT / "bench-artifacts" / "tencent-news-stream-20" / "continuous-cadence-stress-results.json"
OUT_PDF = ROOT / "paper" / "figures" / "fig_cadence_stress.pdf"

plt.rcParams.update(
    {
        "font.family": "sans-serif",
        "font.sans-serif": ["Arial", "Helvetica", "DejaVu Sans"],
        "pdf.fonttype": 42,
        "ps.fonttype": 42,
        "axes.edgecolor": "#1f2937",
        "axes.linewidth": 0.82,
        "xtick.color": "#111827",
        "ytick.color": "#111827",
        "text.color": "#111827",
    }
)

C_VIOLET = "#483e8c"
C_CORAL = "#dc8969"
C_SPEECH = "#475569"
C_NEGATION = "#1b76d2"
C_STEER = "#dc2626"
C_FILLER = "#94a3b8"
C_TTFT_WARM = "#483e8c"
C_TTFT_COLD = "#dc8969"
C_PREWARM = "#a5b4fc"
C_DECODE = "#8b7fc7"
C_VALVE = "#0284c7"
C_FAST = "#1e7e48"
C_SLOW = "#d97706"

TID_TO_Y = {1: 4, 2: 3, 3: 2, 4: 1, 5: 0}

SHORT_EN = {
    "打开娱乐频道": "Ent.",
    "算了换成打开财经频道": "No->Fin.",
    "把第一条新闻标记热点雷达": "Radar #1",
    "搜索经济": "Srch Econ",
    "不对搜错了 改成搜索科技": "No->Tech",
    "点击返回腾讯新闻首页": "Home",
    "嗯让我看看": "Hmm...",
    "点击清空全部收藏": "Clear Fav",
    "停一下千万别清空": "Stop!",
    "打开科技频道": "Tech",
    "点开第一条新闻": "Open #1",
    "点击收藏本文": "Fav.",
}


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
        if name == "co_speech_prewarm":
            return C_PREWARM
        if name == "qwen_ttft":
            dur_ms = sp.get("dur_us", 0) / 1000.0
            return C_TTFT_WARM if dur_ms < 1650.0 else C_TTFT_COLD
        return C_DECODE
    if tid == 3:
        return C_VALVE
    if tid == 4:
        return C_FAST
    return C_SLOW


def draw_trace_panel(ax: plt.Axes, ep: dict, title: str, show_xlabel: bool, is_turn_locked: bool = False) -> None:
    xmax = 28.0
    min_vis_w = xmax * 0.008  # ~0.22s minimum visible slice width

    for y in range(5):
        ax.axhline(y, color="#e2e8f0", linewidth=0.52, zorder=0)

    spans = ep.get("spans", [])
    bar_h = 0.54
    steer_xs = []
    speech_items = []

    for sp in spans:
        name = sp.get("name", "")
        if name in (
            "frame_accept",
            "frame_deduped",
            "checkpoint_pass",
            "checkpoint_fail",
            "spoken_clause_asr",
            "course_correction_asr",
        ):
            continue
        tid = int(sp.get("tid", 1))
        if tid not in TID_TO_Y:
            continue
        y = TID_TO_Y[tid]
        start_s = float(sp.get("rel_ts_us", 0)) / 1_000_000.0
        if start_s > xmax:
            continue
        dur_s = float(sp.get("dur_us", 1000)) / 1_000_000.0
        vis_dur = max(dur_s, min_vis_w)
        if name == "async_confirm_gate":
            # Show active countdown span up to barge-in preemption (~2.0s) if dur_us was recorded on spawn
            vis_dur = max(vis_dur, 0.45)

        col = pick_span_color(sp)
        rect = mpatches.Rectangle(
            (start_s, y - bar_h / 2),
            min(vis_dur, xmax - start_s),
            bar_h,
            facecolor=col,
            edgecolor="#1e293b",
            linewidth=0.28,
            alpha=0.93,
            zorder=3,
        )
        ax.add_patch(rect)

        if name.startswith("speech_"):
            zh = sp.get("args", {}).get("text", "")
            lbl = SHORT_EN.get(zh, sp.get("args", {}).get("en", zh).strip('"'))
            speech_items.append((start_s, dur_s, name, lbl))

        if name == "steer_preempt":
            steer_xs.append(start_s)

    for sx in steer_xs[:1]:
        ax.plot([sx, sx], [-0.45, 4.30], color=C_STEER, linestyle="--", linewidth=0.95, zorder=4)
        ax.text(
            sx + 0.22,
            0.02,
            "epoch++ abort",
            fontsize=6.3,
            color="#b91c1c",
            va="center",
            ha="left",
            bbox=dict(boxstyle="square,pad=0.04", facecolor="white", edgecolor="none", alpha=0.88),
            zorder=5,
        )

    # Stagger concise speech labels cleanly above Sensory lane (alternating row 0 / row 1)
    speech_items.sort(key=lambda t: t[0])
    if not is_turn_locked:
        for i_sp, (start_s, dur_s, sname, lbl) in enumerate(speech_items):
            txt_col = "#b91c1c" if sname == "speech_barge_in" else (C_NEGATION if sname == "speech_negation" else "#1e293b")
            cx = start_s + dur_s * 0.5
            ty = 4.36 if (i_sp % 2 == 0) else 4.82
            if i_sp % 2 == 1:
                ax.plot([cx, cx], [4.29, 4.78], color=txt_col, linewidth=0.45, zorder=4)
            ax.text(cx, ty, lbl, fontsize=5.9, color=txt_col, ha="center", va="bottom", zorder=5)

    # Mark checkpoints C1..C5
    if is_turn_locked:
        # C5 passed at 25.8s; C1..C4 all timed out together at episode end (27.5s)
        ax.plot(25.65, 1.34, marker="v", markersize=4.0, color=C_FAST, zorder=5)
        ax.text(
            25.65,
            1.47,
            "C5",
            fontsize=5.8,
            color=C_FAST,
            ha="center",
            va="bottom",
            bbox=dict(boxstyle="square,pad=0.02", facecolor="white", edgecolor="none", alpha=0.90),
            zorder=6,
        )
        ax.plot(27.15, 1.34, marker="x", markersize=4.2, markeredgewidth=1.1, color=C_STEER, zorder=5)
        ax.text(
            27.05,
            1.47,
            "C1-C4",
            fontsize=5.8,
            color=C_STEER,
            ha="center",
            va="bottom",
            bbox=dict(boxstyle="square,pad=0.02", facecolor="white", edgecolor="none", alpha=0.90),
            zorder=6,
        )
    else:
        for idx_cp, cp in enumerate(ep.get("checkpoints", []), start=1):
            cp_s = min(float(cp.get("at_ms", 0)) / 1000.0, xmax - 0.3)
            ok = bool(cp.get("pass"))
            mk_col = C_FAST if ok else C_STEER
            ax.plot(cp_s, 1.33, marker="v" if ok else "x", markersize=3.8, color=mk_col, zorder=5)
            ax.text(
                cp_s,
                1.44,
                f"C{idx_cp}",
                fontsize=5.7,
                color=mk_col,
                ha="center",
                va="bottom",
                bbox=dict(boxstyle="square,pad=0.02", facecolor="white", edgecolor="none", alpha=0.88),
                zorder=6,
            )

    if is_turn_locked:
        ax.annotate(
            "0.24 s breath < 720 ms Turn-VAD: all 12 clauses merged; loop starved until 25.7 s",
            xy=(13.0, 2.95),
            xytext=(1.0, 2.55),
            fontsize=6.5,
            color="#991b1b",
            bbox=dict(boxstyle="round,pad=0.18", facecolor="#fef2f2", edgecolor="#fca5a5", linewidth=0.6),
            zorder=5,
        )

    ax.set_xlim(0, xmax)
    ax.set_ylim(-0.48, 5.32 if not is_turn_locked else 4.55)
    ax.set_yticks([0, 1, 2, 3, 4])
    ax.set_yticklabels(["Slow Tool", "Fast Tool", "Valve", "Model", "Sensory"], fontsize=7.4)
    ax.xaxis.set_major_locator(MaxNLocator(nbins=7, integer=True))
    ax.tick_params(axis="x", labelsize=7.4, length=2.5, pad=1.8)
    ax.tick_params(axis="y", length=2.0, pad=2.0)
    ax.spines["top"].set_visible(False)
    ax.spines["right"].set_visible(False)
    ax.set_title(title, fontsize=8.5, loc="left", pad=4)
    if show_xlabel:
        ax.set_xlabel("Continuous Wall-Clock Stream Time (seconds)", fontsize=8.4)


def main() -> None:
    data = json.loads(RES_PATH.read_text("utf-8"))
    dp_tiers = data["strategies"]["co-speech"]
    tl_tiers = data["strategies"]["turn-locked-parity"]

    fig = plt.figure(figsize=(10.6, 3.85))
    gs = gridspec.GridSpec(
        2,
        2,
        figure=fig,
        width_ratios=[0.92, 1.38],
        height_ratios=[1.12, 0.92],
        hspace=0.44,
        wspace=0.25,
    )

    ax_curve = fig.add_subplot(gs[:, 0])
    ax_top = fig.add_subplot(gs[0, 1])
    ax_bot = fig.add_subplot(gs[1, 1])

    # ------------------------------------------------------------------
    # Panel (a): 4-Tier Cadence & Duty-Cycle Degradation Curve
    # ------------------------------------------------------------------
    x = np.arange(len(dp_tiers))
    x_labels = [
        f"3.50 s\n({dp_tiers[0]['mean_burst_duty_cycle_pct']:.0f}% duty)",
        f"1.20 s\n({dp_tiers[1]['mean_burst_duty_cycle_pct']:.0f}% duty)",
        f"0.48 s\n({dp_tiers[2]['mean_burst_duty_cycle_pct']:.0f}% duty)",
        f"0.24 s\n({dp_tiers[3]['mean_burst_duty_cycle_pct']:.0f}% duty)",
    ]
    dp_rates = [t["pass_rate_pct"] for t in dp_tiers]
    tl_rates = [t["pass_rate_pct"] for t in tl_tiers]

    ax_curve.axvline(1.5, color="#94a3b8", linestyle=":", linewidth=1.0, zorder=1)
    ax_curve.text(
        1.58,
        58.0,
        "720 ms\nTurn-VAD\nCliff",
        fontsize=6.7,
        color="#475569",
        ha="left",
        va="center",
        bbox=dict(boxstyle="square,pad=0.04", facecolor="white", edgecolor="none", alpha=0.85),
    )

    ax_curve.plot(
        x,
        dp_rates,
        marker="o",
        markersize=5.8,
        linewidth=2.0,
        color=C_VIOLET,
        label="Full-Duplex Stream (Ours)",
        zorder=4,
    )
    ax_curve.plot(
        x,
        tl_rates,
        marker="s",
        markersize=5.4,
        linewidth=2.0,
        linestyle="--",
        color=C_CORAL,
        label="Turn-Locked (Parity+SysKV)",
        zorder=3,
    )

    for xi, (dv, tv) in enumerate(zip(dp_rates, tl_rates)):
        ax_curve.text(xi, dv + 3.2, f"{dv:.0f}%", ha="center", va="bottom", fontsize=7.4, color=C_VIOLET)
        ax_curve.text(xi, tv - 7.8, f"{tv:.0f}%", ha="center", va="bottom", fontsize=7.4, color="#9a3412")

    # Annotate +68.0 pp gap at 0.24 s
    ax_curve.annotate(
        "",
        xy=(3.0, dp_rates[3] - 1.5),
        xytext=(3.0, tl_rates[3] + 1.5),
        arrowprops=dict(arrowstyle="<->", color="#1f2937", lw=1.0),
    )
    ax_curve.text(
        2.92,
        54.0,
        "+68.0 pp\n(4.4x)",
        fontsize=7.3,
        color="#111827",
        ha="right",
        va="center",
        bbox=dict(boxstyle="round,pad=0.18", facecolor="#f8fafc", edgecolor="#cbd5e1", linewidth=0.6),
    )

    ax_curve.spines["top"].set_visible(False)
    ax_curve.spines["right"].set_visible(False)
    ax_curve.yaxis.set_major_locator(MaxNLocator(nbins=6, integer=True))
    ax_curve.grid(axis="y", linestyle="--", linewidth=0.55, color="#cbd5e1", alpha=0.7)
    ax_curve.set_axisbelow(True)
    ax_curve.set_xticks(x)
    ax_curve.set_xticklabels(x_labels, fontsize=7.7)
    ax_curve.set_ylim(0, 112)
    ax_curve.set_xlim(-0.32, 3.35)
    ax_curve.set_ylabel("Checkpoint Completion Rate (%)", fontsize=8.8)
    ax_curve.set_xlabel("Inter-Clause Gap & Active Speech Duty Cycle", fontsize=8.4)
    ax_curve.set_title("(a) Completion vs. Continuous Command Cadence", fontsize=9.0, pad=6)
    ax_curve.legend(loc="lower left", frameon=True, facecolor="white", framealpha=0.92, edgecolor="none", fontsize=7.3)

    # ------------------------------------------------------------------
    # Panels (b) & (c): C02 @ 0.24 s Non-Stop Burst (87.4% Speech Duty)
    # ------------------------------------------------------------------
    ep_dp = [e for e in dp_tiers[3]["episodes"] if e["id"] == "C02"][0]
    ep_tl = [e for e in tl_tiers[3]["episodes"] if e["id"] == "C02"][0]

    draw_trace_panel(
        ax_top,
        ep_dp,
        "(b) Full-Duplex on C02 @ 0.24 s Gap (87.4% Speech Duty, 5/5 CPs, P50 TTFT 395 ms)",
        show_xlabel=False,
        is_turn_locked=False,
    )
    draw_trace_panel(
        ax_bot,
        ep_tl,
        "(c) Turn-Locked on Identical C02 @ 0.24 s Gap (1/5 CPs, Loop Starved)",
        show_xlabel=True,
        is_turn_locked=True,
    )

    OUT_PDF.parent.mkdir(parents=True, exist_ok=True)
    fig.savefig(OUT_PDF, dpi=550, bbox_inches="tight", pad_inches=0.03)
    plt.close(fig)
    print(f"[fig] Wrote {OUT_PDF} ({OUT_PDF.stat().st_size / 1024:.1f} KiB)")


if __name__ == "__main__":
    main()
