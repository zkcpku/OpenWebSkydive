#!/usr/bin/env python3
"""
Renders real-machine 5-lane flame-chart timeline figures (`fig_flame_s1.pdf` .. `fig_flame_s5.pdf`)
for ALL 50 tasks (`TN-01` .. `TN-50`) of the `TencentNews-50` benchmark executed on
Apple Mac mini (M4 Pro, 64 GB) with local `Qwen3-VL-4B-Instruct-4bit` and `rattle-duplex-gateway`.

Follows `zlab-paper-guides/figure-guide`:
  - Vector PDF (`pdf.fonttype = 42`), Arial sans-serif typography
  - Pure sharp rectangular flame bars (no rounded corners), integer X-axis millisecond ticks
  - 5 pages x 10 tasks/page (5x2 grid) = all 50 tasks cleanly Filling Appendix pages (AP.3, AP.4)
"""

import json
from pathlib import Path
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
import matplotlib.patches as mpatches
from matplotlib.ticker import MaxNLocator
import numpy as np

ROOT = Path(__file__).resolve().parent.parent
RES_PATH = ROOT / "bench-artifacts" / "tencent-news-50" / "tencent-news-50-results.json"
FIG_DIR = ROOT / "paper" / "figures"
FIG_DIR.mkdir(parents=True, exist_ok=True)

plt.rcParams.update({
    "font.family": "sans-serif",
    "font.sans-serif": ["Arial", "Helvetica", "DejaVu Sans"],
    "pdf.fonttype": 42,
    "ps.fonttype": 42,
    "axes.edgecolor": "#1f2937",
    "axes.linewidth": 0.75,
    "xtick.color": "#111827",
    "ytick.color": "#111827",
    "text.color": "#111827",
})

# Palette aligned with figure-guide (#483e8c, #1b76d2, #dc8969 + clean semantic accents)
C_SENSORY = "#64748b"
C_STEER = "#dc2626"
C_TTFT_WARM = "#483e8c"
C_TTFT_COLD = "#dc8969"
C_DECODE = "#8b7fc7"
C_VALVE = "#1b76d2"
C_FAST = "#1e7e48"
C_SLOW = "#d97706"

LANES = ["Sensory", "Model", "Valve", "Fast Tool", "Slow Tool"]
# y positions: top lane ("Sensory") = 4, bottom lane ("Slow Tool") = 0
TID_TO_Y = {1: 4, 2: 3, 3: 2, 4: 1, 5: 0}

SUITES = [
    ("fig_flame_s1.pdf", "Suite I: Channel Navigation & Viewport Motor Control (TN-01 to TN-10)", 0, 10),
    ("fig_flame_s2.pdf", "Suite II: Real-Time Visual Co-Browsing Annotations (TN-11 to TN-20)", 10, 20),
    ("fig_flame_s3.pdf", "Suite III: Detached Slow Tools, Search & Spoken Synthesis (TN-21 to TN-30)", 20, 30),
    ("fig_flame_s4.pdf", "Suite IV: Dynamic Plugins, LIFO Hot-Reload & Safety Gates (TN-31 to TN-40)", 30, 40),
    ("fig_flame_s5.pdf", "Suite V: Live Production news.qq.com & Mid-Stream Barge-In (TN-41 to TN-50)", 40, 50),
]


ZH_TO_EN = [
    ("'人工智能'", "'AI'"),
    ("'央行加息'", "'Rate Hike'"),
    ("'癌症疫苗'", "'Cancer Vaccine'"),
    ("'喂喂'", "'Hello'"),
    ("'嗯嗯'", "'Uh-huh'"),
    ("'清空全部收藏'", "'Clear Favorites'"),
    ("'删除阅读历史'", "'Delete History'"),
    ("'退订全部推送'", "'Unsubscribe All'"),
    ("(`科技`)", "(Tech)"),
    ("('停一下')", "('Stop')"),
    ("('取消')", "('Cancel')"),
]


def short_title(t: str, max_chars: int = 38) -> str:
    clean = t
    for k, v in ZH_TO_EN:
        clean = clean.replace(k, v)
    clean = clean.replace("`", "")
    if len(clean) <= max_chars:
        return clean
    return clean[: max_chars - 3].rstrip() + "..."


STEER_SPAN_NAMES = {"steer_preempt", "user_barge_in_abort", "user_barge_in_cancel"}


def pick_span_color(sp: dict) -> str:
    tid = int(sp.get("tid", 1))
    name = sp.get("name", "")
    if name in STEER_SPAN_NAMES:
        return C_STEER
    if tid == 1:
        return C_SENSORY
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


def draw_task_panel(ax, task: dict, show_ylabels: bool):
    wall_ms = max(float(task.get("wall_ms", 500.0)), 100.0)
    spans = task.get("spans", [])

    # Determine x-axis range in ms
    max_span_end = wall_ms
    for sp in spans:
        start_ms = sp.get("rel_ts_us", 0) / 1000.0
        dur_ms = sp.get("dur_us", 0) / 1000.0
        # Clamp display of 5s detached confirm window to task wall_ms * 1.12 with arrow indicator
        if sp.get("name") == "async_confirm_gate":
            continue
        if start_ms <= wall_ms * 1.25:
            max_span_end = max(max_span_end, min(start_ms + dur_ms, wall_ms * 1.15))

    xmax = max(int(np.ceil(max_span_end * 1.06)), 100)
    min_vis_w = xmax * 0.018  # Ensure sub-millisecond ticks (e.g. 10.7 µs valve) are visible as crisp flame slices

    # Subtle lane guide lines
    for y in range(5):
        ax.axhline(y, color="#e2e8f0", linewidth=0.55, zorder=0)

    has_detached_confirm = False
    steer_xs = []

    # Compute end of primary model turn so client-side DOM/VFS verification spans never precede model output
    model_end_ms = 0.0
    gw_act_ms = None
    for sp in spans:
        nm = sp.get("name", "")
        s_ms = sp.get("rel_ts_us", 0) / 1000.0
        d_ms = sp.get("dur_us", 0) / 1000.0
        if int(sp.get("tid", 0)) == 2:
            model_end_ms = max(model_end_ms, s_ms + d_ms)
        if nm in ("fast_motor", "async_vfs_write", "async_confirm_gate"):
            gw_act_ms = s_ms if gw_act_ms is None else min(gw_act_ms, s_ms)

    anchor_ms = gw_act_ms if gw_act_ms is not None else model_end_ms

    for sp in spans:
        tid = int(sp.get("tid", 1))
        if tid not in TID_TO_Y:
            continue
        name = sp.get("name", "")
        # Skip routine client turn-boundary reset (`response_cancel_steer` at <80ms) unless genuine mid-stream steer
        if name == "response_cancel_steer" and (sp.get("rel_ts_us", 0) / 1000.0) < 90.0:
            continue

        y = TID_TO_Y[tid]
        start_ms = sp.get("rel_ts_us", 0) / 1000.0
        raw_dur_ms = sp.get("dur_us", 0) / 1000.0

        # Clamp browser_cdp wait-polling spans so they start at actual motor/model completion
        if sp.get("cat") == "browser_cdp" and tid in (4, 5) and anchor_ms > 0 and start_ms < anchor_ms:
            end_ms = max(anchor_ms + min_vis_w, start_ms + raw_dur_ms)
            start_ms = anchor_ms
            raw_dur_ms = end_ms - start_ms

        if start_ms > xmax:
            continue

        if name == "async_confirm_gate":
            vis_dur = max(min_vis_w * 2.5, xmax - start_ms)
            has_detached_confirm = True
        else:
            vis_dur = max(min_vis_w, min(raw_dur_ms, xmax - start_ms))

        col = pick_span_color(sp)
        ax.barh(
            y,
            vis_dur,
            left=start_ms,
            height=0.58,
            color=col,
            edgecolor="#111827",
            linewidth=0.4,
            zorder=3,
        )

        if name in STEER_SPAN_NAMES:
            if not steer_xs or all(abs(start_ms - prev) > xmax * 0.08 for prev in steer_xs):
                steer_xs.append(start_ms)

    for sx in steer_xs:
        ax.axvline(sx, color=C_STEER, linestyle="--", linewidth=0.95, zorder=4)
        ax.text(
            min(sx + xmax * 0.015, xmax * 0.82),
            4.28,
            "epoch++",
            fontsize=6.8,
            color=C_STEER,
            va="bottom",
            ha="left",
        )

    if has_detached_confirm:
        ax.text(
            xmax * 0.98,
            0.0,
            "5s async ->",
            fontsize=6.6,
            color="#92400e",
            va="center",
            ha="right",
            zorder=5,
            bbox=dict(boxstyle="square,pad=0.12", fc="#fef3c7", ec="none", alpha=0.9),
        )

    ax.set_xlim(0, xmax)
    ax.set_ylim(-0.55, 4.62)
    ax.set_yticks([0, 1, 2, 3, 4])
    if show_ylabels:
        ax.set_yticklabels(["Slow Tool", "Fast Tool", "Valve", "Model", "Sensory"], fontsize=7.4)
    else:
        ax.set_yticklabels([])

    ax.xaxis.set_major_locator(MaxNLocator(nbins=5, integer=True))
    ax.tick_params(axis="x", labelsize=7.2, length=2.5, pad=1.8)
    ax.tick_params(axis="y", length=2.0, pad=2.0)
    ax.spines["top"].set_visible(False)
    ax.spines["right"].set_visible(False)
    ax.grid(axis="x", linestyle=":", linewidth=0.45, color="#cbd5e1", alpha=0.8)

    status_tag = "PASS" if task.get("pass") else "FAIL"
    title_col = "#111827" if task.get("pass") else "#9a3412"
    ttft = task.get("ttft_ms")
    ttft_str = f", TTFT {int(round(ttft))} ms" if isinstance(ttft, (int, float)) else ""
    panel_hdr = f"{task['id']} [{status_tag}] {short_title(task['title'], 34)} ({int(round(wall_ms))} ms{ttft_str})"
    ax.set_title(panel_hdr, fontsize=7.8, color=title_col, loc="left", pad=3.0)


def main():
    data = json.loads(RES_PATH.read_text(encoding="utf-8"))
    tasks = data["tasks"]
    assert len(tasks) == 50, f"Expected 50 tasks, got {len(tasks)}"

    legend_handles = [
        mpatches.Patch(facecolor=C_SENSORY, edgecolor="#111827", linewidth=0.4, label="Sensory In (60 fps / Clause)"),
        mpatches.Patch(facecolor=C_TTFT_WARM, edgecolor="#111827", linewidth=0.4, label="Model TTFT (Warm Prefix Hit)"),
        mpatches.Patch(facecolor=C_TTFT_COLD, edgecolor="#111827", linewidth=0.4, label="Model TTFT (Cold / Nav Prefill)"),
        mpatches.Patch(facecolor=C_DECODE, edgecolor="#111827", linewidth=0.4, label="Streaming Decode"),
        mpatches.Patch(facecolor=C_VALVE, edgecolor="#111827", linewidth=0.4, label="Inline Valve (~11–102 µs)"),
        mpatches.Patch(facecolor=C_FAST, edgecolor="#111827", linewidth=0.4, label="Fast Tool (<1 ms Inline)"),
        mpatches.Patch(facecolor=C_SLOW, edgecolor="#111827", linewidth=0.4, label="Slow Tool (Async Detached)"),
        mpatches.Patch(facecolor=C_STEER, edgecolor="#111827", linewidth=0.4, label="Barge-In (epoch++)"),
    ]

    for fname, suite_title, i0, i1 in SUITES:
        subset = tasks[i0:i1]
        fig, axes = plt.subplots(5, 2, figsize=(10.2, 10.6))
        fig.suptitle(suite_title, fontsize=10.2, y=0.992, color="#111827")
        fig.legend(
            handles=legend_handles,
            loc="upper center",
            bbox_to_anchor=(0.5, 0.972),
            ncol=4,
            frameon=False,
            fontsize=7.6,
            handlelength=1.1,
            columnspacing=1.1,
        )

        for idx, task in enumerate(subset):
            r = idx // 2
            c = idx % 2
            ax = axes[r, c]
            draw_task_panel(ax, task, show_ylabels=(c == 0))
            if r == 4:
                ax.set_xlabel("Real-Machine Wall-Clock Time (ms)", fontsize=7.8, labelpad=2.5)

        fig.tight_layout(rect=[0.0, 0.0, 1.0, 0.932], h_pad=0.85, w_pad=0.65)
        out_pdf = FIG_DIR / fname
        fig.savefig(out_pdf, format="pdf", bbox_inches="tight", pad_inches=0.03)
        plt.close(fig)
        print(f"Saved 10-task flame chart grid -> {out_pdf}")


if __name__ == "__main__":
    main()
