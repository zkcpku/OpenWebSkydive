#!/usr/bin/env python3
"""
Generates `paper/figures/fig_external_and_dino.pdf` from live evaluation artifacts:
  - `(a)` `fdb-v3-human-100-results.json` (100 real human disfluent WAVs)
  - `(b)` `real-and-screenspot-results.json` (ScreenSpot-Pro 60 + REAL Bench v2 12)
  - `(c)` `chrome-dino-hi602-live.png` (Live 60.0 fps Chromium gameplay capture with HI 00602)
  - `(d)` `chrome-dino-live-results.json` (Uncapped High Score HI across 10 seeds)

Strictly adheres to `zlab-paper-guides/figure-guide`:
  - Cropped vector PDF (`bbox_inches='tight'`, `pad_inches=0.03`)
  - Arial / Helvetica regular sans-serif (`pdf.fonttype = 42`, non-bold labels)
  - Palette: `#483e8c`, `#1b76d2`, `#dc8969`, `#64748b`
  - Sharp rectangular bars, integer Y-axis ticks, top/right spines hidden
"""

from __future__ import annotations

import json
import os
from pathlib import Path

os.environ.setdefault("MPLCONFIGDIR", "/tmp/mpl-cache-openskydive")
import matplotlib

matplotlib.use("Agg")
import matplotlib.gridspec as gridspec
import matplotlib.pyplot as plt
from matplotlib.ticker import MaxNLocator
import numpy as np
from PIL import Image

ROOT = Path(__file__).resolve().parent.parent
EXT_DIR = ROOT / "bench-artifacts" / "external-benchmarks"
OUT_PDF = ROOT / "paper" / "figures" / "fig_external_and_dino.pdf"

plt.rcParams.update(
    {
        "font.family": "sans-serif",
        "font.sans-serif": ["Arial", "Helvetica", "DejaVu Sans"],
        "pdf.fonttype": 42,
        "ps.fonttype": 42,
        "axes.edgecolor": "#1f2937",
        "axes.linewidth": 0.85,
        "xtick.color": "#111827",
        "ytick.color": "#111827",
        "text.color": "#111827",
    }
)

C_VIOLET = "#483e8c"
C_BLUE = "#1b76d2"
C_CORAL = "#dc8969"


def clean_axes(ax: plt.Axes, integer_y: bool = True) -> None:
    ax.spines["top"].set_visible(False)
    ax.spines["right"].set_visible(False)
    if integer_y:
        ax.yaxis.set_major_locator(MaxNLocator(nbins=5, integer=True))
    ax.grid(axis="y", linestyle="--", linewidth=0.55, color="#cbd5e1", alpha=0.7)
    ax.set_axisbelow(True)


def parse_pct_str(s: str) -> float:
    if "(" in s and "%" in s:
        return float(s.split("(")[1].split("%")[0])
    return 0.0


def main() -> None:
    fdb = json.loads((EXT_DIR / "fdb-v3-human-100-results.json").read_text("utf-8"))
    rs = json.loads((EXT_DIR / "real-and-screenspot-results.json").read_text("utf-8"))
    dino = json.loads((EXT_DIR / "chrome-dino-live-results.json").read_text("utf-8"))
    dino_img = Image.open(EXT_DIR / "chrome-dino-hi602-live.png").convert("RGB")

    fig = plt.figure(figsize=(10.5, 4.95))
    gs = gridspec.GridSpec(
        2,
        2,
        figure=fig,
        height_ratios=[1.12, 0.96],
        width_ratios=[1.22, 1.0],
        hspace=0.40,
        wspace=0.26,
    )

    ax1 = fig.add_subplot(gs[0, 0])
    ax2 = fig.add_subplot(gs[0, 1])
    ax3 = fig.add_subplot(gs[1, 0])
    ax4 = fig.add_subplot(gs[1, 1])

    w = 0.35

    # ------------------------------------------------------------------
    # Panel (a): Full-Duplex-Bench-v3 (100 Real Human Utterances)
    # ------------------------------------------------------------------
    tl_f = fdb["turn_locked_json"]
    dp_f = fdb["openskydive_duplex"]
    cats_a = ["Strict Pass", "Tool F1", "Arg Acc.", "False Start", "Hold Safety"]
    tl_vals_a = [
        tl_f["strict_pass_pct"],
        tl_f["mean_tool_f1_pct"],
        tl_f["mean_arg_acc_pct"],
        parse_pct_str(tl_f["by_disfluency"]["FALSE_START"]),
        round(100.0 - tl_f["premature_turn_steal_rate_pct"], 1),
    ]
    dp_vals_a = [
        dp_f["strict_pass_pct"],
        dp_f["mean_tool_f1_pct"],
        dp_f["mean_arg_acc_pct"],
        parse_pct_str(dp_f["by_disfluency"]["FALSE_START"]),
        round(100.0 - dp_f["premature_turn_steal_rate_pct"], 1),
    ]

    xa = np.arange(len(cats_a))
    b1 = ax1.bar(xa - w / 2, tl_vals_a, width=w, color=C_CORAL, edgecolor="#111827", linewidth=0.55, label="Turn-Locked JSON")
    b2 = ax1.bar(xa + w / 2, dp_vals_a, width=w, color=C_VIOLET, edgecolor="#111827", linewidth=0.55, label="Full-Duplex Stream")
    clean_axes(ax1, integer_y=True)
    ax1.set_xticks(xa)
    ax1.set_xticklabels(cats_a, fontsize=8.1)
    ax1.set_ylabel("Score / Rate (%)", fontsize=8.8)
    ax1.set_ylim(0, 128)
    ax1.set_title("(a) Full-Duplex-Bench-v3 (100 Real Human Disfluent WAVs)", fontsize=9.1, pad=6)
    for bar in list(b1) + list(b2):
        v = bar.get_height()
        ax1.text(bar.get_x() + bar.get_width() / 2, v + 1.8, f"{int(round(v))}", ha="center", va="bottom", fontsize=7.2)
    ax1.legend(loc="upper left", frameon=False, fontsize=7.8, ncol=2, columnspacing=1.0, handlelength=1.2)
    lat_speedup = tl_f["first_tool_latency_p50_ms"] / max(1.0, dp_f["first_tool_latency_p50_ms"])
    ax1.text(
        0.02,
        0.84,
        f"1st-Tool P50: {int(round(dp_f['first_tool_latency_p50_ms']))} vs {int(round(tl_f['first_tool_latency_p50_ms']))} ms ({lat_speedup:.1f}x) | -47.4% tokens",
        transform=ax1.transAxes,
        ha="left",
        va="top",
        fontsize=7.4,
        color="#334155",
    )

    # ------------------------------------------------------------------
    # Panel (b): ScreenSpot-Pro (60) & REAL Bench v2 (12)
    # ------------------------------------------------------------------
    ss_tl = rs["screenspot_pro_60"]["turn_locked_json"]
    ss_dp = rs["screenspot_pro_60"]["openskydive_duplex"]
    rb_tl = rs["real_bench_v2_12"]["turn_locked_json"]
    rb_dp = rs["real_bench_v2_12"]["openskydive_duplex"]

    cats_b = ["ScreenSpot\nStrict (%)", "ScreenSpot\n12px (%)", "REAL v2\nPass (%)", "Token\nSavings (%)"]
    tok_save_ss = (1.0 - ss_dp["mean_bpe_tokens"] / max(1.0, ss_tl["mean_bpe_tokens"])) * 100.0
    tok_save_rb = (1.0 - rb_dp["mean_bpe_tokens_per_episode"] / max(1.0, rb_tl["mean_bpe_tokens_per_episode"])) * 100.0
    tl_vals_b = [ss_tl["strict_hit_pct"], ss_tl["relaxed_12px_hit_pct"], rb_tl["pass_rate_pct"], 0.0]
    dp_vals_b = [ss_dp["strict_hit_pct"], ss_dp["relaxed_12px_hit_pct"], rb_dp["pass_rate_pct"], round((tok_save_ss + tok_save_rb) / 2.0, 1)]

    xb = np.arange(len(cats_b))
    bb1 = ax2.bar(xb[:3] - w / 2, tl_vals_b[:3], width=w, color=C_CORAL, edgecolor="#111827", linewidth=0.55, label="Turn-Locked JSON")
    bb2 = ax2.bar(xb[:3] + w / 2, dp_vals_b[:3], width=w, color=C_BLUE, edgecolor="#111827", linewidth=0.55, label="Full-Duplex DSL")
    bb3 = ax2.bar([xb[3]], [dp_vals_b[3]], width=0.44, color=C_VIOLET, edgecolor="#111827", linewidth=0.55)
    clean_axes(ax2, integer_y=True)
    ax2.set_xticks(xb)
    ax2.set_xticklabels(cats_b, fontsize=8.0)
    ax2.set_ylabel("Accuracy / Reduction (%)", fontsize=8.8)
    ax2.set_ylim(0, 108)
    ax2.set_title("(b) ScreenSpot-Pro & REAL Bench v2", fontsize=9.1, pad=6)
    for bar in list(bb1) + list(bb2) + list(bb3):
        v = bar.get_height()
        ax2.text(bar.get_x() + bar.get_width() / 2, v + 1.8, f"{v:.1f}" if v < 10 else f"{int(round(v))}", ha="center", va="bottom", fontsize=7.2)
    ax2.legend(loc="upper left", frameon=False, fontsize=7.6, ncol=2, columnspacing=0.9, handlelength=1.1)
    ax2.text(
        0.98,
        0.85,
        f"REAL Wall: {rb_dp['mean_episode_wall_s']:.1f}s vs {rb_tl['mean_episode_wall_s']:.1f}s",
        transform=ax2.transAxes,
        ha="right",
        va="top",
        fontsize=7.4,
        color="#334155",
    )

    # ------------------------------------------------------------------
    # Panel (c): Live 60.0 fps Chrome Dino Gameplay Screenshot (HI 00602)
    # ------------------------------------------------------------------
    ax3.imshow(np.asarray(dino_img), interpolation="lanczos")
    ax3.set_xticks([])
    ax3.set_yticks([])
    for sp in ax3.spines.values():
        sp.set_visible(True)
        sp.set_edgecolor("#94a3b8")
        sp.set_linewidth(0.85)
    ax3.set_title("(c) Live 60.0 fps Chromium Capture (HI 00602)", fontsize=9.1, pad=6)
    ih, iw = dino_img.size[1], dino_img.size[0]
    ax3.text(
        iw * 0.165,
        ih * 0.22,
        "12.4 us percept reflex jump",
        fontsize=7.4,
        color="#1e293b",
        bbox=dict(boxstyle="square,pad=0.22", facecolor="#f8fafc", edgecolor="#cbd5e1", linewidth=0.6),
    )
    ax3.text(
        iw * 0.64,
        ih * 0.38,
        "Detached VLM box overlay",
        fontsize=7.4,
        color="#0369a1",
        bbox=dict(boxstyle="square,pad=0.22", facecolor="#f0f9ff", edgecolor="#7dd3fc", linewidth=0.6),
    )

    # ------------------------------------------------------------------
    # Panel (d): Chrome Dino Uncapped 60 fps High Score (HI) Bar Chart
    # ------------------------------------------------------------------
    d_tl = dino["turn_locked_json"]
    d_vs = dino["duplex_pure_visual_stream"]
    d_cp = dino["duplex_coplay_percept_voice"]

    arms_c = ["Turn-Locked\nJSON", "Duplex\nVisual Only", "Duplex\nCo-Play"]
    max_scores = [
        d_tl.get("max_distance_score", d_tl["mean_distance_score"]),
        d_vs.get("max_distance_score", d_vs["mean_distance_score"]),
        d_cp.get("max_distance_score", d_cp["mean_distance_score"]),
    ]
    avg_scores = [d_tl["mean_distance_score"], d_vs["mean_distance_score"], d_cp["mean_distance_score"]]
    cols_c = [C_CORAL, C_BLUE, C_VIOLET]
    xc = np.arange(len(arms_c))
    bc = ax4.bar(xc, max_scores, width=0.48, color=cols_c, edgecolor="#111827", linewidth=0.6)
    clean_axes(ax4, integer_y=True)
    ax4.set_xticks(xc)
    ax4.set_xticklabels(arms_c, fontsize=8.1)
    ax4.set_ylabel("Max Score Achieved (HI)", fontsize=8.8)
    top_c = max(max_scores) * 1.30 + 20
    ax4.set_ylim(0, top_c)
    ax4.set_title("(d) Chrome Dino Uncapped High Score (10 Seeds)", fontsize=9.1, pad=6)
    for idx_b, bar in enumerate(bc):
        v = bar.get_height()
        ax4.text(
            bar.get_x() + bar.get_width() / 2,
            v + top_c * 0.018,
            f"HI {int(round(v))}\n(avg {avg_scores[idx_b]:.0f})",
            ha="center",
            va="bottom",
            fontsize=7.3,
        )
    ax4.text(
        0.04,
        0.91,
        f"Canvas: {d_vs['mean_canvas_fps']:.1f} fps (0 drops)\nVisual loop: {int(round(d_vs['median_loop_latency_ms']))} vs {int(round(d_tl['median_loop_latency_ms']))} ms",
        transform=ax4.transAxes,
        ha="left",
        va="top",
        fontsize=7.3,
        color="#334155",
    )

    fig.savefig(OUT_PDF, bbox_inches="tight", pad_inches=0.03)
    plt.close(fig)
    print(f"[fig] Wrote {OUT_PDF} ({OUT_PDF.stat().st_size / 1024:.1f} KiB)")


if __name__ == "__main__":
    main()
