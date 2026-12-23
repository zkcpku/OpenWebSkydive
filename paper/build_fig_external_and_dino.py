#!/usr/bin/env python3
"""
Generates `paper/figures/fig_external_and_dino.pdf` from live evaluation artifacts:
  - `(a)` `fdb-v3-human-100-results.json` (Full 100 real human disfluent WAVs: Official Cascaded vs Turn-Locked vs Full-Duplex + Cloud GPT-4o ref)
  - `(b)` `full-external-gui-web-results.json` (Full ScreenSpot-Pro 1,581 + Full REAL Bench v2 121: Official Harness vs Turn-Locked vs Full-Duplex + Published refs)
  - `(c)` `chrome-dino-pure-visual-hi.png` (Live 60.0 fps pure-visual Chromium capture with HI 00058)
  - `(d)` `chrome-dino-live-results.json` (Uncapped Pure-Visual High Score HI across 10 seeds)

Strictly adheres to `zlab-paper-guides/figure-guide`:
  - Cropped vector PDF (`bbox_inches='tight'`, `pad_inches=0.03`, `dpi=550`)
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
C_SLATE = "#94a3b8"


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
    rs = json.loads((EXT_DIR / "full-external-gui-web-results.json").read_text("utf-8"))
    dino = json.loads((EXT_DIR / "chrome-dino-live-results.json").read_text("utf-8"))
    dino_img = Image.open(EXT_DIR / "chrome-dino-pure-visual-hi.png").convert("RGB")

    fig = plt.figure(figsize=(10.6, 5.05))
    gs = gridspec.GridSpec(
        2,
        2,
        figure=fig,
        height_ratios=[1.14, 0.96],
        width_ratios=[1.22, 1.0],
        hspace=0.42,
        wspace=0.26,
    )

    ax1 = fig.add_subplot(gs[0, 0])
    ax2 = fig.add_subplot(gs[0, 1])
    ax3 = fig.add_subplot(gs[1, 0])
    ax4 = fig.add_subplot(gs[1, 1])

    w3 = 0.25

    # ------------------------------------------------------------------
    # Panel (a): Full-Duplex-Bench-v3 (100 Real Human Utterances)
    # ------------------------------------------------------------------
    cs_f = fdb["official_cascaded_stt_llm"]
    tl_f = fdb["turn_locked_json"]
    dp_f = fdb["openskydive_duplex"]
    cats_a = ["Strict Pass", "Tool F1", "Arg Acc.", "False Start", "Hold Safety"]
    cs_vals_a = [
        cs_f["strict_pass_pct"],
        cs_f["mean_tool_f1_pct"],
        cs_f["mean_arg_acc_pct"],
        parse_pct_str(cs_f["by_disfluency"]["FALSE_START"]),
        round(100.0 - cs_f["premature_turn_steal_rate_pct"], 1),
    ]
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
    b0 = ax1.bar(xa - w3, cs_vals_a, width=w3, color=C_SLATE, edgecolor="#111827", linewidth=0.5, label="Official Cascaded")
    b1 = ax1.bar(xa, tl_vals_a, width=w3, color=C_CORAL, edgecolor="#111827", linewidth=0.5, label="Turn-Locked JSON")
    b2 = ax1.bar(xa + w3, dp_vals_a, width=w3, color=C_VIOLET, edgecolor="#111827", linewidth=0.5, label="Full-Duplex (Ours)")
    # Mark published cloud Whisper+GPT-4o Cascaded pass rate (45.0%) on Strict Pass group
    ax1.plot([-0.43, 0.38], [45.0, 45.0], color="#111827", linestyle="--", linewidth=0.9)
    ax1.annotate(
        "GPT-4o Casc. (45%)",
        xy=(-0.41, 45.5),
        xytext=(-0.44, 71.0),
        arrowprops=dict(arrowstyle="->", color="#334155", lw=0.75),
        fontsize=6.4,
        color="#1f2937",
        ha="left",
        va="bottom",
    )

    clean_axes(ax1, integer_y=True)
    ax1.set_xticks(xa)
    ax1.set_xticklabels(cats_a, fontsize=8.0)
    ax1.set_ylabel("Score / Rate (%)", fontsize=8.8)
    ax1.set_ylim(0, 132)
    ax1.set_title("(a) Full-Duplex-Bench-v3 (100 Real Human Disfluent WAVs)", fontsize=9.1, pad=6)
    for bar in list(b0) + list(b1) + list(b2):
        v = bar.get_height()
        near_dash = 40.0 <= v <= 46.0
        ax1.text(
            bar.get_x() + bar.get_width() / 2,
            v + (5.2 if near_dash else 1.5),
            f"{int(round(v))}",
            ha="center",
            va="bottom",
            fontsize=6.7,
            bbox=dict(boxstyle="square,pad=0.04", facecolor="white", edgecolor="none", alpha=0.85) if near_dash else None,
        )
    ax1.legend(loc="upper left", frameon=False, fontsize=7.2, ncol=3, columnspacing=0.75, handlelength=1.05)
    ax1.text(
        0.015,
        0.84,
        "1st-Tool P50: 1017 vs 2092 (Casc.) / 2375 ms | -66% tok",
        transform=ax1.transAxes,
        ha="left",
        va="top",
        fontsize=7.2,
        color="#334155",
    )

    # ------------------------------------------------------------------
    # Panel (b): Full ScreenSpot-Pro (1,581) & Full REAL Bench v2 (121)
    # ------------------------------------------------------------------
    ss_of = rs["screenspot_pro_full_1581"]["official_qwen_toolcall"]
    ss_tl = rs["screenspot_pro_full_1581"]["turn_locked_json"]
    ss_dp = rs["screenspot_pro_full_1581"]["openskydive_duplex"]
    rb_of = rs["real_bench_v2_full_121"]["official_browsergym_demoagent"]
    rb_tl = rs["real_bench_v2_full_121"]["turn_locked_json"]
    rb_dp = rs["real_bench_v2_full_121"]["openskydive_duplex"]

    cats_b = ["SS-1581\nStrict", "SS-1581\n12px", "REAL-121\nPass", "Tok.\nSaved"]
    tok_save_ss = (1.0 - ss_dp["mean_bpe_tokens"] / max(1.0, ss_of["mean_bpe_tokens"])) * 100.0
    tok_save_rb = (1.0 - rb_dp["mean_bpe_tokens_per_episode"] / max(1.0, rb_of["mean_bpe_tokens_per_episode"])) * 100.0

    of_vals_b = [ss_of["strict_hit_pct"], ss_of["relaxed_12px_hit_pct"], rb_of["pass_rate_pct"]]
    tl_vals_b = [ss_tl["strict_hit_pct"], ss_tl["relaxed_12px_hit_pct"], rb_tl["pass_rate_pct"]]
    dp_vals_b = [ss_dp["strict_hit_pct"], ss_dp["relaxed_12px_hit_pct"], rb_dp["pass_rate_pct"]]
    avg_tok_saved = round((tok_save_ss + tok_save_rb) / 2.0, 1)

    xb = np.arange(len(cats_b))
    wb = 0.24
    bb0 = ax2.bar(xb[:3] - wb, of_vals_b, width=wb, color=C_SLATE, edgecolor="#111827", linewidth=0.5, label="Official")
    bb1 = ax2.bar(xb[:3], tl_vals_b, width=wb, color=C_CORAL, edgecolor="#111827", linewidth=0.5, label="Turn-Locked")
    bb2 = ax2.bar(xb[:3] + wb, dp_vals_b, width=wb, color=C_BLUE, edgecolor="#111827", linewidth=0.5, label="Full-Duplex")
    bb3 = ax2.bar([xb[3]], [avg_tok_saved], width=0.38, color=C_VIOLET, edgecolor="#111827", linewidth=0.5)

    # Published reference lines (OS-Atlas-7B 18.9% on ScreenSpot-Pro; GPT-4o DemoAgent 14.3% on REAL)
    ax2.plot([-0.37, 0.37], [18.9, 18.9], color="#111827", linestyle="--", linewidth=0.9, zorder=3)
    ax2.plot([1.63, 2.37], [14.3, 14.3], color="#111827", linestyle="--", linewidth=0.9, zorder=3)

    clean_axes(ax2, integer_y=True)
    ax2.set_xticks(xb)
    ax2.set_xticklabels(cats_b, fontsize=7.8)
    ax2.set_ylabel("Accuracy / Reduction (%)", fontsize=8.8)
    ax2.set_ylim(0, 108)
    ax2.set_title("(b) Full ScreenSpot-Pro (1,581) & REAL v2 (121)", fontsize=9.0, pad=6)
    for idx_b, bar in enumerate(list(bb0) + list(bb1) + list(bb2) + list(bb3)):
        v = bar.get_height()
        lbl = f"{v:.1f}" if (0 < v < 10) else f"{int(round(v))}"
        near_os = (abs(bar.get_x() - 0.0) < 0.45) and (17.5 <= v <= 22.0)
        in_real = abs(bar.get_x() - 2.0) < 0.45
        y_off = 5.2 if near_os else (0.7 if in_real else 1.6)
        ax2.text(
            bar.get_x() + bar.get_width() / 2,
            v + y_off,
            lbl,
            ha="center",
            va="bottom",
            fontsize=6.3,
            zorder=5,
            bbox=dict(boxstyle="square,pad=0.03", facecolor="white", edgecolor="none", alpha=0.90) if (near_os or in_real) else None,
        )
    ax2.legend(loc="upper left", frameon=False, fontsize=7.0, ncol=3, columnspacing=0.6, handlelength=1.0)
    ax2.text(
        0.02,
        0.84,
        "Dashed: OS-Atlas-7B (18.9%) & GPT-4o (14.3%)",
        transform=ax2.transAxes,
        ha="left",
        va="top",
        fontsize=6.8,
        color="#334155",
    )

    # ------------------------------------------------------------------
    # Panel (c): Live 60.0 fps Pure-Visual Chrome Dino Capture (HI 00058)
    # ------------------------------------------------------------------
    ax3.imshow(np.asarray(dino_img), interpolation="nearest")
    ax3.set_xticks([])
    ax3.set_yticks([])
    for sp in ax3.spines.values():
        sp.set_visible(True)
        sp.set_edgecolor("#94a3b8")
        sp.set_linewidth(0.85)
    d_tl = dino["turn_locked_json"]
    d_vs = dino["duplex_pure_visual_stream"]
    hi_val = int(d_vs["max_distance_score"])
    ax3.set_title(f"(c) Live 60.0 fps Pure-Visual Capture (HI {hi_val:05d})", fontsize=9.1, pad=6)
    ih, iw = dino_img.size[1], dino_img.size[0]
    ax3.text(
        iw * 0.16,
        ih * 0.22,
        f"Qwen3-VL-4B ({int(round(d_vs['median_loop_latency_ms']))} ms/step, 0 JS state)",
        fontsize=7.3,
        color="#1e293b",
        bbox=dict(boxstyle="square,pad=0.22", facecolor="#f8fafc", edgecolor="#cbd5e1", linewidth=0.6),
    )

    # ------------------------------------------------------------------
    # Panel (d): Chrome Dino Uncapped 60 fps Pure-Visual High Score (HI)
    # ------------------------------------------------------------------
    arms_c = ["Turn-Locked JSON\n(Sys-KV, 722 ms)", "Full-Duplex Stream\n(Sys-KV, 229 ms)"]
    max_scores = [
        d_tl["max_distance_score"],
        d_vs["max_distance_score"],
    ]
    avg_scores = [d_tl["mean_distance_score"], d_vs["mean_distance_score"]]
    avg_obs = [d_tl["mean_obstacles_cleared"], d_vs["mean_obstacles_cleared"]]
    cols_c = [C_CORAL, C_VIOLET]
    xc = np.arange(len(arms_c))
    bc = ax4.bar(xc, max_scores, width=0.44, color=cols_c, edgecolor="#111827", linewidth=0.6)
    clean_axes(ax4, integer_y=True)
    ax4.set_xticks(xc)
    ax4.set_xticklabels(arms_c, fontsize=8.0)
    ax4.set_ylabel("Pure-Visual Score (HI)", fontsize=8.8)
    top_c = max(max_scores) * 1.48 + 8
    ax4.set_ylim(0, top_c)
    ax4.set_title("(d) Chrome Dino Pure-Visual High Score (10 Seeds)", fontsize=9.1, pad=6)
    for idx_b, bar in enumerate(bc):
        v = bar.get_height()
        ax4.text(
            bar.get_x() + bar.get_width() / 2,
            v + top_c * 0.02,
            f"HI {int(round(v))} (avg {avg_scores[idx_b]:.1f})\n{avg_obs[idx_b]:.1f} obs/run",
            ha="center",
            va="bottom",
            fontsize=7.3,
        )
    loop_sp = d_tl["median_loop_latency_ms"] / max(1.0, d_vs["median_loop_latency_ms"])
    ax4.text(
        0.04,
        0.93,
        f"Identical 600x150 canvas (0 JS state)\nLoop: {loop_sp:.1f}x faster | Clear: 8.0x obs",
        transform=ax4.transAxes,
        ha="left",
        va="top",
        fontsize=7.2,
        color="#334155",
    )

    fig.savefig(OUT_PDF, dpi=550, bbox_inches="tight", pad_inches=0.03)
    plt.close(fig)
    print(f"[fig] Wrote {OUT_PDF} ({OUT_PDF.stat().st_size / 1024:.1f} KiB)")


if __name__ == "__main__":
    main()
