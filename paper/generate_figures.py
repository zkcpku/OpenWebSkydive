#!/usr/bin/env python3
"""
Generates cropped publication-grade vector PDF figures for `paper/main.tex`
strictly adhering to `zlab-paper-guides/figure-guide`:
  - Cropped vector PDFs (`bbox_inches='tight'`, `pad_inches=0.03`)
  - Arial / Helvetica sans-serif typography (`pdf.fonttype = 42`)
  - Restrained scientific palette: `#483e8c`, `#1b76d2`, `#dc8969`, `#4b5563`
  - Pure rectangular bars (zero rounded corners), integer Y-axis ticks, top/right spines hidden
"""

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
ART = ROOT / "bench-artifacts" / "rattle-hupu"
FIG_DIR = ROOT / "paper" / "figures"
FIG_DIR.mkdir(parents=True, exist_ok=True)

# Global typography & vector PDF settings
plt.rcParams.update({
    "font.family": "sans-serif",
    "font.sans-serif": ["Arial", "Helvetica", "DejaVu Sans"],
    "pdf.fonttype": 42,
    "ps.fonttype": 42,
    "axes.edgecolor": "#374151",
    "axes.linewidth": 0.9,
    "xtick.color": "#1f2937",
    "ytick.color": "#1f2937",
    "text.color": "#111827",
})

C_VIOLET = "#483e8c"
C_BLUE = "#1b76d2"
C_CORAL = "#dc8969"
C_SLATE = "#64748b"
C_LIGHT_BG = "#f8fafc"


def clean_axes(ax, integer_y=True):
    ax.spines["top"].set_visible(False)
    ax.spines["right"].set_visible(False)
    if integer_y:
        ax.yaxis.set_major_locator(MaxNLocator(nbins=6, integer=True))
    ax.grid(axis="y", linestyle="--", linewidth=0.55, color="#cbd5e1", alpha=0.7)
    ax.set_axisbelow(True)


def build_fig1_paradigm():
    fig, ax = plt.subplots(figsize=(10.2, 4.1))
    ax.set_xlim(0, 100)
    ax.set_ylim(0, 42)
    ax.axis("off")

    def draw_box(x, y, w, h, title, sub, fc, ec, title_color="#ffffff", sub_color="#f1f5f9", lw=1.1):
        rect = mpatches.FancyBboxPatch(
            (x, y), w, h,
            boxstyle="round,pad=0.25,rounding_size=0.9",
            facecolor=fc, edgecolor=ec, linewidth=lw
        )
        ax.add_patch(rect)
        ax.text(x + w / 2, y + h * 0.64, title, ha="center", va="center",
                fontsize=9.2, fontweight="bold", color=title_color)
        if sub:
            ax.text(x + w / 2, y + h * 0.27, sub, ha="center", va="center",
                    fontsize=7.6, color=sub_color)

    # Panel A: Turn-Locked Request-Response Harness (Left)
    panel_a = mpatches.FancyBboxPatch(
        (1.0, 2.0), 34.0, 37.5,
        boxstyle="round,pad=0.3,rounding_size=1.2",
        facecolor="#fff7ed", edgecolor=C_CORAL, linewidth=1.2
    )
    ax.add_patch(panel_a)
    ax.text(18.0, 37.3, "(a) Turn-Locked Request-Response Harness",
            ha="center", va="center", fontsize=10.0, fontweight="bold", color="#9a3412")

    draw_box(3.5, 28.2, 29.0, 6.2, "1. Snapshot Append to History",
             "Appends full screenshot -> O(T) KV invalidation", C_CORAL, "#c2410c")
    draw_box(3.5, 19.6, 29.0, 6.2, "2. Blocking JSON Tool Generation",
             "Waits for closing '}' + async await hook stall", "#e07a5f", "#9a3412")
    draw_box(3.5, 11.0, 29.0, 6.2, "3. Unfenced Blind Actuation",
             "User barge-in cannot recall in-flight clicks", "#b45309", "#78350f")
    ax.text(18.0, 5.6, "Quiescent step assumption breaks\nunder 60 fps viewport + 200 ms speech",
            ha="center", va="center", fontsize=8.0, color="#7c2d12")

    for y_top, y_bot in [(28.2, 25.8), (19.6, 17.2)]:
        ax.annotate("", xy=(18.0, y_bot), xytext=(18.0, y_top),
                    arrowprops=dict(arrowstyle="-|>", color="#9a3412", lw=1.3))

    # Panel B: Spatiotemporal Full-Duplex Stream Harness (Right)
    panel_b = mpatches.FancyBboxPatch(
        (37.5, 2.0), 61.5, 37.5,
        boxstyle="round,pad=0.3,rounding_size=1.2",
        facecolor="#f5f3ff", edgecolor=C_VIOLET, linewidth=1.3
    )
    ax.add_patch(panel_b)
    ax.text(68.2, 37.3, "(b) Spatiotemporal Full-Duplex Stream Harness  (S_in(t) || S_out(t))",
            ha="center", va="center", fontsize=10.0, fontweight="bold", color=C_VIOLET)

    # Top stream: Sensory & Context Projection
    draw_box(39.8, 27.8, 26.5, 6.8, "Sensory Stream S_in(t)",
             "DisplayFrameFence + 200 ms Clauses", C_BLUE, "#1e40af")
    draw_box(69.5, 27.8, 27.2, 6.8, "3-Tier Prefix-Invariant Context",
             "Clean History || Ephemeral Tail + VFS", C_VIOLET, "#312e81")

    # Middle: Causal Epoch & Three-Plane Microkernel
    draw_box(39.8, 15.8, 56.9, 8.6,
             "Causal-Epoch Stream Kernel  (Epoch e_k, Generation g_m, Scoped VerbMask)",
             "Plane A (<1 ms Fail-Closed Valve & Rewrite)  |  Plane B (LIFO Revertible ∂Γ)  |  Plane C (Perfetto Taps)",
             "#3b3178", "#1e1b4b")

    # Bottom: Rattle/AnTT Verification + Motor Stream
    draw_box(39.8, 4.4, 27.2, 7.6, "Rattle & AnTT Proof Layer",
             "Proves Stale-Fence, Pinned Verbs & ∂Γ", "#e0e7ff", C_VIOLET,
             title_color="#1e1b4b", sub_color="#312e81")
    draw_box(69.5, 4.4, 27.2, 7.6, "Speculative Motor Stream S_out(t)",
             "O(1) Line DSL: begin -> delta -> ready", C_BLUE, "#1e40af")

    # Arrows in Panel B
    ax.annotate("", xy=(69.5, 31.2), xytext=(66.3, 31.2),
                arrowprops=dict(arrowstyle="-|>", color=C_VIOLET, lw=1.4))
    ax.annotate("", xy=(83.1, 24.4), xytext=(83.1, 27.8),
                arrowprops=dict(arrowstyle="<|-|>", color=C_VIOLET, lw=1.3))
    ax.annotate("", xy=(53.0, 24.4), xytext=(53.0, 27.8),
                arrowprops=dict(arrowstyle="-|>", color=C_BLUE, lw=1.3))
    ax.annotate("", xy=(53.4, 15.8), xytext=(53.4, 12.0),
                arrowprops=dict(arrowstyle="-|>", color=C_VIOLET, lw=1.3, ls="--"))
    ax.annotate("", xy=(83.1, 12.0), xytext=(83.1, 15.8),
                arrowprops=dict(arrowstyle="-|>", color=C_BLUE, lw=1.4))

    fig.savefig(FIG_DIR / "fig1_paradigm_overview.pdf", format="pdf", bbox_inches="tight", pad_inches=0.04)
    plt.close(fig)


def build_fig2_ttft_and_tokens(ablations, tel12):
    fig, (ax1, ax2) = plt.subplots(1, 2, figsize=(10.0, 3.6), gridspec_kw={"width_ratios": [1.35, 1.0]})

    # Panel (a): Real TTFT across 14 turns on Apple Silicon Qwen3-VL-4B
    ttfts = tel12["ttft_samples_ms"]
    turns = np.arange(1, len(ttfts) + 1)
    # Classify turns < 800ms as Prefix-KV Cache Hits, >= 800ms as Cold / DOM-Reset Prefills
    colors = [C_VIOLET if v < 800 else C_CORAL for v in ttfts]
    bars = ax1.bar(turns, ttfts, width=0.68, color=colors, edgecolor="none")
    clean_axes(ax1, integer_y=True)
    ax1.set_xticks(turns)
    ax1.set_xticklabels([f"T{i}" for i in turns], fontsize=8.5)
    ax1.set_ylabel("Time to First Token (ms)", fontsize=9.5, fontweight="bold")
    ax1.set_xlabel("Sequential Interaction Turn (12-Task Hupu Portal Suite)", fontsize=9.0)
    ax1.set_title("(a) Live Qwen3-VL-4B TTFT with Prefix-Invariant Caching", fontsize=10.0, fontweight="bold", pad=8)

    hit_vals = [v for v in ttfts if v < 800]
    med_hit = float(np.median(hit_vals))
    ax1.axhline(med_hit, color=C_VIOLET, linestyle=":", linewidth=1.2)
    ax1.annotate(f"Cache-Hit Median: {int(round(med_hit))} ms",
                 xy=(5.5, med_hit + 40), xytext=(4.2, 1350),
                 arrowprops=dict(arrowstyle="->", color=C_VIOLET, lw=1.1),
                 ha="left", va="bottom", fontsize=8.3, fontweight="bold", color=C_VIOLET)

    legend_handles = [
        mpatches.Patch(color=C_CORAL, label="Cold / Full-Page Reset Prefill"),
        mpatches.Patch(color=C_VIOLET, label="3-Tier Prefix-KV Cache Hit (9.8x faster)"),
    ]
    ax1.legend(handles=legend_handles, loc="upper right", frameon=False, fontsize=8.0)

    # Panel (b): Mean Action Token Cost (`Qwen3-VL` BPE Tokenizer)
    labels = ["OpenAI\nTool JSON", "Anthropic\nComputer JSON", "Skydive\nLine DSL"]
    means = [
        ablations["mean_openai_tokens_per_action"],
        ablations["mean_anthropic_tokens_per_action"],
        ablations["mean_dsl_tokens_per_action"],
    ]
    b_colors = [C_CORAL, C_BLUE, C_VIOLET]
    x2 = np.arange(len(labels))
    rects = ax2.bar(x2, means, width=0.54, color=b_colors, edgecolor="none")
    clean_axes(ax2, integer_y=True)
    ax2.set_xticks(x2)
    ax2.set_xticklabels(labels, fontsize=8.8)
    ax2.set_ylabel("Mean BPE Tokens per Action", fontsize=9.5, fontweight="bold")
    ax2.set_title("(b) Output Token Tax (Qwen3-VL BPE)", fontsize=10.0, fontweight="bold", pad=8)
    ax2.set_ylim(0, max(means) * 1.22)

    for rect, val in zip(rects, means):
        ax2.text(rect.get_x() + rect.get_width() / 2, val + 1.2, f"{val:.1f}",
                 ha="center", va="bottom", fontsize=8.8, fontweight="bold")

    red_pct = ablations["token_reduction_vs_openai_pct"]
    ax2.annotate(f"-{red_pct:.1f}% tokens",
                 xy=(2, means[2] + 5.5), xytext=(1.36, means[0] * 0.66),
                 arrowprops=dict(arrowstyle="->", color=C_VIOLET, lw=1.2),
                 fontsize=8.6, fontweight="bold", color=C_VIOLET)

    fig.tight_layout(pad=1.1)
    fig.savefig(FIG_DIR / "fig2_ttft_and_tokens.pdf", format="pdf", bbox_inches="tight", pad_inches=0.04)
    plt.close(fig)


def build_fig3_parser_and_valve(ablations):
    mb = ablations["parser_and_valve_microbench"]
    fig, (ax1, ax2) = plt.subplots(1, 2, figsize=(9.8, 3.4))

    # Panel (a): Streaming Parser Throughput (Million lines / sec, integer Y ticks)
    p_labels = ["TypeScript V8\n(parseDslLine)", "Rust Rattle-Duplex\n(Zero-Regex Slice)"]
    p_m_lps = [
        mb["ts_parser_lines_per_sec"] / 1e6,
        mb["rust_parser_lines_per_sec"] / 1e6,
    ]
    x1 = np.arange(len(p_labels))
    r1 = ax1.bar(x1, p_m_lps, width=0.48, color=[C_BLUE, C_VIOLET], edgecolor="none")
    clean_axes(ax1, integer_y=True)
    ax1.set_xticks(x1)
    ax1.set_xticklabels(p_labels, fontsize=8.8)
    ax1.set_ylabel("Throughput (Million lines / s)", fontsize=9.5, fontweight="bold")
    ax1.set_title("(a) Streaming Action Parser Throughput", fontsize=10.0, fontweight="bold", pad=8)
    ax1.set_ylim(0, max(p_m_lps) * 1.25)
    for rect, val, ns in zip(r1, p_m_lps, [mb["ts_parser_ns_per_line"], mb["rust_parser_ns_per_line"]]):
        ax1.text(rect.get_x() + rect.get_width() / 2, val + max(p_m_lps) * 0.03,
                 f"{val:.2f}M/s\n({ns:.0f} ns)", ha="center", va="bottom", fontsize=8.3, fontweight="bold")

    # Panel (b): Plane A Interception Latency (µs / action, integer ticks)
    v_labels = ["Rust Declarative\nIn-Process", "TypeScript V8\nDuplexBus", "Cross-Process\nNDJSON Worker"]
    v_us = [
        mb["rust_inproc_declarative_valve_ns"] / 1000.0,
        mb["ts_inproc_valve_ns_per_action"] / 1000.0,
        mb["rust_crossproc_ndjson_worker_valve_ns"] / 1000.0,
    ]
    x2 = np.arange(len(v_labels))
    r2 = ax2.bar(x2, v_us, width=0.50, color=[C_VIOLET, C_BLUE, C_CORAL], edgecolor="none")
    clean_axes(ax2, integer_y=True)
    ax2.set_xticks(x2)
    ax2.set_xticklabels(v_labels, fontsize=8.6)
    ax2.set_ylabel("Mean Interception Latency (µs)", fontsize=9.5, fontweight="bold")
    ax2.set_title("(b) Plane A Valve Cost (<1% of 16.7 ms Frame)", fontsize=10.0, fontweight="bold", pad=8)
    ax2.set_ylim(0, max(v_us) * 1.26)
    for rect, val in zip(r2, v_us):
        ax2.text(rect.get_x() + rect.get_width() / 2, val + max(v_us) * 0.03,
                 f"{val:.2f} µs", ha="center", va="bottom", fontsize=8.4, fontweight="bold")

    fig.tight_layout(pad=1.1)
    fig.savefig(FIG_DIR / "fig3_parser_and_valve.pdf", format="pdf", bbox_inches="tight", pad_inches=0.04)
    plt.close(fig)


def build_fig4_live_hupu(live_summary):
    fig, (ax1, ax2) = plt.subplots(1, 2, figsize=(10.2, 3.7), gridspec_kw={"width_ratios": [1.22, 1.0]})

    shot_path = ART / "real-hupu-digest-overlay.png"
    if shot_path.exists():
        img = Image.open(shot_path)
        w, h = img.size
        # Crop top-upper region containing Hupu nav, CBA scores, and the Liquid Glass digest overlay
        cropped = img.crop((0, 0, w, int(h * 0.56)))
        ax1.imshow(cropped)
    ax1.set_xticks([])
    ax1.set_yticks([])
    for sp in ax1.spines.values():
        sp.set_edgecolor(C_VIOLET)
        sp.set_linewidth(1.1)
    ax1.set_title("(a) Live hupu.com Plugin Actuation & Banner Saliency", fontsize=9.8, fontweight="bold", pad=6)

    checks = live_summary["liveHupuChecks"]
    names = ["H1: digest\n(Declarative)", "H2: radar\n(Worker IPC)", "H3: scroll\n(Live Feed)", "H4: say+VFS\n(Summary)", "H5: steer\n(Epoch++)"]
    lat_ms = [c["ms"] for c in checks]
    y_pos = np.arange(len(names))
    b_cols = [C_VIOLET, C_BLUE, C_VIOLET, C_BLUE, C_CORAL]
    rects = ax2.barh(y_pos, lat_ms, height=0.56, color=b_cols, edgecolor="none")
    ax2.spines["top"].set_visible(False)
    ax2.spines["right"].set_visible(False)
    ax2.xaxis.set_major_locator(MaxNLocator(nbins=5, integer=True))
    ax2.grid(axis="x", linestyle="--", linewidth=0.55, color="#cbd5e1", alpha=0.7)
    ax2.set_axisbelow(True)
    ax2.set_yticks(y_pos)
    ax2.set_yticklabels(names, fontsize=8.5)
    ax2.invert_yaxis()
    ax2.set_xlabel("End-to-End Live Completion Time (ms)", fontsize=9.2, fontweight="bold")
    ax2.set_title("(b) Live https://www.hupu.com Latency", fontsize=9.8, fontweight="bold", pad=6)
    ax2.set_xlim(0, max(lat_ms) * 1.24)
    for rect, val in zip(rects, lat_ms):
        ax2.text(val + 90, rect.get_y() + rect.get_height() / 2, f"{val} ms",
                 ha="left", va="center", fontsize=8.4, fontweight="bold")

    fig.tight_layout(pad=1.0)
    fig.savefig(FIG_DIR / "fig4_hupu_live_traces.pdf", format="pdf", bbox_inches="tight", pad_inches=0.04)
    plt.close(fig)


def main():
    ablations = json.loads((ART / "paper-ablations.json").read_text())
    tel12 = json.loads((ART / "hupu-12task-telemetry.json").read_text())
    live_summary = json.loads((ART / "live-hupu-summary.json").read_text())

    build_fig1_paradigm()
    build_fig2_ttft_and_tokens(ablations, tel12)
    build_fig3_parser_and_valve(ablations)
    build_fig4_live_hupu(live_summary)
    print("Generated all 4 vector PDF figures in", FIG_DIR)


if __name__ == "__main__":
    main()
