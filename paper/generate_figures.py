#!/usr/bin/env python3
"""
Generates cropped publication-grade vector PDF figures for `paper/main.tex`
from `TencentNews-Stream-20` (20 >=60s continuous streaming voice episodes, 100 checkpoints),
strictly adhering to `zlab-paper-guides/figure-guide`:
  - Cropped vector PDFs (`bbox_inches='tight'`, `pad_inches=0.03`)
  - Arial / Helvetica regular sans-serif typography (`pdf.fonttype = 42`, non-bold labels)
  - Restrained scientific palette: `#483e8c`, `#1b76d2`, `#dc8969`, `#4b5563`
  - Pure sharp rectangular bars (zero rounded corners), integer Y-axis ticks, top/right spines hidden
"""

from __future__ import annotations

import json
from pathlib import Path
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
import matplotlib.patches as mpatches
from matplotlib.ticker import MaxNLocator
from PIL import Image
import numpy as np

ROOT = Path(__file__).resolve().parent.parent
ART = ROOT / "bench-artifacts" / "tencent-news-stream-20"
LEGACY_ART = ROOT / "bench-artifacts" / "tencent-news-50"
FIG_DIR = ROOT / "paper" / "figures"
FIG_DIR.mkdir(parents=True, exist_ok=True)

plt.rcParams.update({
    "font.family": "sans-serif",
    "font.sans-serif": ["Arial", "Helvetica", "DejaVu Sans"],
    "pdf.fonttype": 42,
    "ps.fonttype": 42,
    "axes.edgecolor": "#1f2937",
    "axes.linewidth": 0.85,
    "xtick.color": "#111827",
    "ytick.color": "#111827",
    "text.color": "#111827",
})

C_VIOLET = "#483e8c"
C_BLUE = "#1b76d2"
C_CORAL = "#dc8969"
C_SLATE = "#64748b"


def clean_axes(ax, integer_y: bool = True) -> None:
    ax.spines["top"].set_visible(False)
    ax.spines["right"].set_visible(False)
    if integer_y:
        ax.yaxis.set_major_locator(MaxNLocator(nbins=6, integer=True))
    ax.grid(axis="y", linestyle="--", linewidth=0.55, color="#cbd5e1", alpha=0.7)
    ax.set_axisbelow(True)


def build_fig2_ttft_and_tokens(ablations: dict, results: dict) -> None:
    fig, (ax1, ax2) = plt.subplots(1, 2, figsize=(10.0, 3.45), gridspec_kw={"width_ratios": [1.38, 1.0]})

    # Panel (a): Clause-level TTFT across the 20 >=60s continuous voice streams on Mac mini (M4 Pro)
    all_samples = [float(x) for x in ablations["ttft_stats"]["all_samples_ms"]]
    xs = np.arange(len(all_samples))
    cols = [C_VIOLET if v < 900.0 else C_CORAL for v in all_samples]

    ax1.bar(xs, all_samples, width=0.78, color=cols, edgecolor="#111827", linewidth=0.25)
    clean_axes(ax1, integer_y=True)
    step = max(1, len(all_samples) // 8)
    tick_idx = list(range(0, len(all_samples), step))
    ax1.set_xticks(tick_idx)
    ax1.set_xticklabels([f"C{i + 1}" for i in tick_idx], fontsize=8.3)
    ax1.set_ylabel("Clause Time to First Token (ms)", fontsize=9.2)
    ax1.set_xlabel("Spoken Clause Sequence Across 20 Minute-Long Streams (M4 Pro)", fontsize=8.7)
    ax1.set_title("(a) Live Qwen3-VL-4B Clause TTFT Under Continuous Voice Streaming", fontsize=9.5, pad=7)

    med_warm = ablations["ttft_stats"]["median_warm_ms"]
    speedup = ablations["ttft_stats"]["speedup_median_x"]
    ax1.axhline(med_warm, color=C_VIOLET, linestyle=":", linewidth=1.15)
    top_y = max(all_samples) if all_samples else 2000.0
    ax1.set_ylim(0, top_y * 1.18)
    ax1.annotate(
        f"Warm prefix median: {int(round(med_warm))} ms ({speedup:.1f}x faster)",
        xy=(len(all_samples) * 0.45, med_warm + 35),
        xytext=(len(all_samples) * 0.18, top_y * 0.56),
        arrowprops=dict(arrowstyle="->", color="#111827", lw=0.95),
        bbox=dict(boxstyle="square,pad=0.18", fc="white", ec="none", alpha=0.90),
        ha="left",
        va="bottom",
        fontsize=8.2,
        color="#111827",
    )

    legend_handles = [
        mpatches.Patch(facecolor=C_CORAL, edgecolor="#111827", linewidth=0.35, label="Cold / Post-Nav Prefill"),
        mpatches.Patch(facecolor=C_VIOLET, edgecolor="#111827", linewidth=0.35, label="Warm Co-Speech Prefix Hit"),
    ]
    ax1.legend(
        handles=legend_handles,
        loc="upper right",
        frameon=True,
        facecolor="white",
        framealpha=0.90,
        edgecolor="none",
        fontsize=8.0,
    )

    # Panel (b): Mean Action Token Cost (`Qwen3-VL-4B` BPE Tokenizer)
    tstats = ablations["token_stats"]
    labels = ["OpenAI\nTool JSON", "Anthropic\nComputer JSON", "Streaming\nLine DSL"]
    means = [
        tstats["mean_openai_tokens_per_action"],
        tstats["mean_anthropic_tokens_per_action"],
        tstats["mean_dsl_tokens_per_action"],
    ]
    x2 = np.arange(len(labels))
    rects = ax2.bar(x2, means, width=0.52, color=[C_CORAL, C_BLUE, C_VIOLET], edgecolor="#111827", linewidth=0.5)
    clean_axes(ax2, integer_y=True)
    ax2.set_xticks(x2)
    ax2.set_xticklabels(labels, fontsize=8.6)
    ax2.set_ylabel("Mean BPE Tokens per Action", fontsize=9.2)
    ax2.set_title("(b) Output Serialization Cost (Qwen3-VL BPE)", fontsize=9.5, pad=7)
    ax2.set_ylim(0, max(means) * 1.24)

    for rect, val in zip(rects, means):
        ax2.text(
            rect.get_x() + rect.get_width() / 2,
            val + 1.2,
            f"{val:.1f}",
            ha="center",
            va="bottom",
            fontsize=8.5,
        )

    red_pct = tstats["token_reduction_vs_openai_pct"]
    ax2.annotate(
        f"-{red_pct:.1f}% tokens",
        xy=(2, means[2] + 5.0),
        xytext=(1.36, means[0] * 0.68),
        arrowprops=dict(arrowstyle="->", color="#111827", lw=0.95),
        fontsize=8.4,
        color="#111827",
    )

    fig.tight_layout(pad=1.05)
    fig.savefig(FIG_DIR / "fig2_ttft_and_tokens.pdf", format="pdf", bbox_inches="tight", pad_inches=0.03)
    plt.close(fig)


def build_fig3_parser_and_valve(ablations: dict) -> None:
    mb = ablations["microbench"]
    fig, (ax1, ax2) = plt.subplots(1, 2, figsize=(9.8, 3.3))

    p_labels = ["TypeScript V8\n(parseDslLine)", "Rust Gateway\n(Zero-Regex Slice)"]
    p_m_lps = [
        mb["ts_parser_lines_per_sec"] / 1e6,
        mb["rust_parser_lines_per_sec"] / 1e6,
    ]
    x1 = np.arange(len(p_labels))
    r1 = ax1.bar(x1, p_m_lps, width=0.46, color=[C_BLUE, C_VIOLET], edgecolor="#111827", linewidth=0.5)
    clean_axes(ax1, integer_y=True)
    ax1.set_xticks(x1)
    ax1.set_xticklabels(p_labels, fontsize=8.6)
    ax1.set_ylabel("Throughput (Million lines / s)", fontsize=9.2)
    ax1.set_title("(a) Streaming Line Parser Throughput", fontsize=9.6, pad=7)
    ax1.set_ylim(0, max(p_m_lps) * 1.26)
    for rect, val, ns in zip(r1, p_m_lps, [mb["ts_parser_ns_per_line"], mb["rust_parser_ns_per_line"]]):
        ax1.text(
            rect.get_x() + rect.get_width() / 2,
            val + max(p_m_lps) * 0.03,
            f"{val:.2f}M/s ({ns:.0f} ns)",
            ha="center",
            va="bottom",
            fontsize=8.2,
        )

    v_labels = ["Rust Declarative\nIn-Process", "Cross-Process\nNDJSON Worker", "TypeScript V8\nHook Bus"]
    v_us = [
        mb["rust_inproc_declarative_valve_ns"] / 1000.0,
        mb["rust_crossproc_ndjson_worker_valve_ns"] / 1000.0,
        mb["ts_inproc_valve_ns_per_action"] / 1000.0,
    ]
    x2 = np.arange(len(v_labels))
    r2 = ax2.bar(x2, v_us, width=0.48, color=[C_VIOLET, C_CORAL, C_BLUE], edgecolor="#111827", linewidth=0.5)
    clean_axes(ax2, integer_y=True)
    ax2.set_xticks(x2)
    ax2.set_xticklabels(v_labels, fontsize=8.5)
    ax2.set_ylabel("Mean Interception Latency (µs)", fontsize=9.2)
    ax2.set_title("(b) Inline Safety Valve Overhead (<1% of 16.7 ms Frame)", fontsize=9.6, pad=7)
    ax2.set_ylim(0, max(v_us) * 1.26)
    for rect, val in zip(r2, v_us):
        ax2.text(
            rect.get_x() + rect.get_width() / 2,
            val + max(v_us) * 0.03,
            f"{val:.1f} µs",
            ha="center",
            va="bottom",
            fontsize=8.2,
        )

    fig.tight_layout(pad=1.05)
    fig.savefig(FIG_DIR / "fig3_parser_and_valve.pdf", format="pdf", bbox_inches="tight", pad_inches=0.03)
    plt.close(fig)


def build_fig4_replica_and_suites(ablations: dict) -> None:
    fig, (ax1, ax2) = plt.subplots(1, 2, figsize=(10.1, 3.55), gridspec_kw={"width_ratios": [1.20, 1.0]})

    shot_path = ART / "qqnews-replica-digest-overlay.png"
    if not shot_path.exists():
        shot_path = LEGACY_ART / "real-qqnews-digest-overlay.png"
    if shot_path.exists():
        img = Image.open(shot_path)
        w, h = img.size
        cropped = img.crop((0, 0, w, int(h * 0.68)))
        ax1.imshow(cropped)
    ax1.set_xticks([])
    ax1.set_yticks([])
    for sp in ax1.spines.values():
        sp.set_edgecolor("#111827")
        sp.set_linewidth(0.95)
    ax1.set_title("(a) Frozen news.qq.com Replica & Live Plugin Overlay", fontsize=9.5, pad=6)

    suites = ablations["suite_stats"]
    names = [s["label"] for s in suites]
    rates_pct = [float(s["checkpoint_rate_pct"]) for s in suites]
    counts = [f"{s['checkpoints_passed']}/{s['checkpoints_total']} ({s['checkpoint_rate_pct']:.0f}%)" for s in suites]
    y_pos = np.arange(len(names))
    b_cols = [C_VIOLET, C_BLUE, C_VIOLET, C_CORAL]

    rects = ax2.barh(y_pos, rates_pct, height=0.52, color=b_cols[: len(suites)], edgecolor="#111827", linewidth=0.45)
    ax2.spines["top"].set_visible(False)
    ax2.spines["right"].set_visible(False)
    ax2.xaxis.set_major_locator(MaxNLocator(nbins=5, integer=True))
    ax2.grid(axis="x", linestyle="--", linewidth=0.55, color="#cbd5e1", alpha=0.7)
    ax2.set_axisbelow(True)
    ax2.set_yticks(y_pos)
    ax2.set_yticklabels(names, fontsize=8.4)
    ax2.invert_yaxis()
    ax2.set_xlabel("Checkpoint Completion Rate (%)", fontsize=9.0)
    ax2.set_title("(b) TencentNews-Stream-20 Suite Completion (100 Checkpoints)", fontsize=9.5, pad=6)
    ax2.set_xlim(0, 128)
    for rect, val, ct in zip(rects, rates_pct, counts):
        ax2.text(
            val + 2.2,
            rect.get_y() + rect.get_height() / 2,
            ct,
            ha="left",
            va="center",
            fontsize=8.2,
        )

    fig.tight_layout(pad=1.0)
    fig.savefig(FIG_DIR / "fig4_qqnews_live_traces.pdf", format="pdf", bbox_inches="tight", pad_inches=0.03)
    plt.close(fig)


def main() -> None:
    import build_fig1_svg_pdf
    import build_flame_charts

    results = json.loads((ART / "tencent-news-stream-20-results.json").read_text(encoding="utf-8"))
    ablations = json.loads((ART / "tencent-news-stream-ablations.json").read_text(encoding="utf-8"))

    build_fig1_svg_pdf.main()
    build_fig2_ttft_and_tokens(ablations, results)
    build_fig3_parser_and_valve(ablations)
    build_fig4_replica_and_suites(ablations)
    build_flame_charts.main()
    print("Generated all main & 20-episode 60s+ flame-chart vector PDF figures in", FIG_DIR)


if __name__ == "__main__":
    main()
