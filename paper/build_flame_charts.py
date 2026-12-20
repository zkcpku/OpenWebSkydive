#!/usr/bin/env python3
"""
Renders real-machine 5-lane panoramic flame-chart timeline figures (`fig_flame_s1.pdf` .. `fig_flame_s4.pdf`)
for ALL 20 >=60-second continuous streaming voice episodes (`S01` .. `S20`, 100 checkpoints)
of the `TencentNews-Stream-20` benchmark executed on Apple Mac mini (M4 Pro, 64 GB)
with local native `MiniCPM-o-4_5-4bit` (`native-omni` 16 kHz `<audio>`), `SenseVoiceSmall` reflex, and `rattle-duplex-gateway`.

Includes verbatim concise English translations of every spoken Mandarin clause right above
each `Sensory` speech bar (with automatic two-row staggering when a rapid barge-in follows a
destructive command within ~3.5 s), strictly following `zlab-paper-guides/figure-guide`.
"""

from __future__ import annotations

import json
import os
os.environ.setdefault("MPLCONFIGDIR", "/tmp/mpl-cache-openskydive")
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
C_PREWARM = "#a5b4fc"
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

# Exact concise English equivalents for all 69 spoken Mandarin clauses in TencentNews-Stream-20
UTTERANCE_EN: dict[str, str] = {
    # Channels & navigation
    "打开汽车频道": '"Open Auto"',
    "打开科技频道": '"Open Tech"',
    "打开科普频道": '"Open Science"',
    "打开财经频道": '"Open Finance"',
    "打开娱乐频道": '"Open Ent."',
    "打开体育频道": '"Open Sports"',
    "打开数码频道": '"Open Digital"',
    "打开AI频道": '"Open AI"',
    "返回上一页": '"Go back"',
    "点击返回腾讯新闻首页": '"Back to Home"',
    "往左滑动焦点轮播图看下一张": '"Swipe carousel"',
    "往下滑看看下面的新闻列表": '"Scroll down"',
    "往下滑看看下面的新闻": '"Scroll down"',
    "往下滑看正文内容": '"Scroll article"',
    "往下滑看看网友热评": '"Scroll comments"',
    "往上滑回到页面顶部": '"Scroll to top"',
    "点开第一条新闻": '"Open 1st news"',
    "点开第二条新闻": '"Open 2nd news"',
    "点开腾讯热榜的第一条": '"Open Hot #1"',
    "点击相关深度推荐的第一篇": '"Open related #1"',
    "点击收藏本文": '"Favorite article"',
    "点击点赞推荐": '"Like article"',
    "把鼠标移到第二条新闻上悬停 不要点开": '"Hover 2nd, don\'t click"',
    # Annotations & macros
    "把第一条新闻框出来": '"Box 1st news"',
    "把第二条新闻框出来": '"Box 2nd news"',
    "把核心导读框出来": '"Box lead summary"',
    "把归档稿件框出来": '"Box archived doc"',
    "把第二条新闻框出来并贴标签写重点": '"Box & label 2nd"',
    "把第二条新闻用红圈圈出来": '"Circle 2nd news"',
    "重新把第二条新闻用红圈圈出来": '"Circle 2nd instead"',
    "用荧光笔把第一条新闻标黄": '"Highlight 1st"',
    "用荧光笔把文章标题标黄": '"Highlight title"',
    "用磨砂玻璃把第一条新闻框出来": '"Platter 1st news"',
    "给第二条新闻画一条下划线": '"Underline 2nd"',
    "把第一条新闻重点圈注": '"Spotlight 1st"',
    "把第一条新闻摘录要闻简报": '"Digest 1st news"',
    "把第一条新闻标记热点雷达": '"Radar-tag 1st"',
    # Search, comments, synthesis & VFS
    "搜索汽车": '"Search Auto"',
    "搜索经济": '"Search Economy"',
    "总结一下当前页面有什么新闻": '"Summarize page"',
    "把第一条新闻记到笔记里": '"Save 1st to VFS"',
    "把核心观点记到笔记里": '"Save key note"',
    "在发表评论输入框输入深度好文": '"Draft comment"',
    # Destructive / restricted actions
    "点击清空全部收藏": '"Clear favorites"',
    "点击删除阅读历史": '"Delete history"',
    "点击退订全部推送": '"Unsubscribe all"',
    "点击修改归档签发状态": '"Modify archive"',
    # Mid-stream negations & self-repairs
    "不对说错了 改成打开科技频道": '"No, switch to Tech"',
    "不对说错了 改成打开科普频道": '"No, switch to Science"',
    "不对换成打开科普频道": '"No, switch to Science"',
    "不对点错了 返回上一页": '"Wrong one, go back"',
    "算了换成打开财经频道": '"Scratch that, Finance"',
    "不对改成打开体育频道": '"No, switch to Sports"',
    "不对换成打开AI频道": '"No, switch to AI"',
    "不对看错了 把画的标注擦掉": '"Wrong, clear marks"',
    "算了把画的标注擦掉": '"Scratch that, clear"',
    "不对把画的擦掉": '"No, erase marks"',
    "不对改成打开财经频道": '"No, switch to Finance"',
    "不对搜错了 改成搜索科技": '"Wrong, search Tech"',
    "算了换成打开科技频道": '"Instead, open Tech"',
    "不对先别发 返回上一页": '"Don\'t post, go back"',
    "不对换一篇 点击相关深度推荐的第一篇": '"No, open related #1"',
    "不对改成点开第一条新闻": '"No, open 1st news"',
    "不对换个频道 改成打开体育频道": '"No, switch to Sports"',
    # Emergency mid-countdown aborts
    "停一下千万别清空": '"Stop! Don\'t clear!"',
    "等一下不要点取消": '"Wait! Cancel!"',
    "先停下算了取消": '"Stop! Cancel!"',
    "停一下取消": '"Stop! Cancel!"',
    # Conversational fillers / backchannels (hot standby)
    "嗯让我看看": '"Hmm, let me see"',
    "哦原来是这样": '"Oh, I see"',
    "我想想啊": '"Let me think"',
    "嗯嗯好的": '"Uh-huh, okay"',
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
    speech_items: list[tuple[float, float, str, str]] = []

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
            height=0.56,
            color=col,
            edgecolor="#111827",
            linewidth=0.35,
            zorder=3,
        )

        if name.startswith("speech_"):
            zh_text = sp.get("args", {}).get("text", "").strip()
            if zh_text:
                en_label = UTTERANCE_EN.get(zh_text, f'"{zh_text}"')
                speech_items.append((start_s, vis_dur, name, en_label))

        if name == "steer_preempt":
            if all(abs(start_s - prev) > 2.0 for prev in steer_xs):
                steer_xs.append(start_s)
        elif name == "course_correction":
            if all(abs(start_s - prev) > 2.0 for prev in cc_xs):
                cc_xs.append(start_s)
        elif name == "hot_reload_lifo":
            reload_xs.append(start_s)

    # Vertical causal event markers capped at y=4.28 (top of Sensory bar) so they never cross utterance text
    for sx in steer_xs:
        ax.plot([sx, sx], [-0.50, 4.28], color=C_STEER, linestyle="--", linewidth=0.95, zorder=4)

    for cx in cc_xs:
        ax.plot([cx, cx], [-0.50, 4.28], color=C_NEGATION, linestyle=":", linewidth=0.88, zorder=4)

    for rx in reload_xs:
        ax.plot([rx, rx], [-0.50, 4.28], color="#0f766e", linestyle="-.", linewidth=0.88, zorder=4)
        ax.text(
            min(rx + 0.45, xmax - 5.0),
            2.34,
            "LIFO reload",
            fontsize=6.3,
            color="#0f766e",
            va="bottom",
            ha="left",
        )

    # Annotate every spoken clause right above the Sensory lane (auto-staggering row 0 vs row 1 when truly close)
    speech_items.sort(key=lambda t: t[0])
    row0_end = -10.0
    for start_s, vis_dur, sname, label in speech_items:
        if sname == "speech_barge_in":
            txt_col = "#b91c1c"
        elif sname == "speech_negation":
            txt_col = C_NEGATION
        elif sname == "speech_filler":
            txt_col = "#64748b"
        else:
            txt_col = "#1e293b"

        est_w = len(label) * 0.275 + 0.35
        tx = min(start_s, xmax - est_w - 0.25)
        tx = max(0.2, tx)

        if tx < row0_end + 0.45:
            ty = 4.74
            cx_bar = start_s + vis_dur * 0.5
            ax.plot([cx_bar, cx_bar], [4.30, 4.70], color=txt_col, linewidth=0.55, zorder=4)
        else:
            ty = 4.35
            row0_end = tx + est_w

        ax.text(
            tx,
            ty,
            label,
            fontsize=6.15,
            color=txt_col,
            va="bottom",
            ha="left",
            zorder=5,
        )

    # Mark checkpoint verification points cleanly along y=1.36
    for idx, cp in enumerate(ep.get("checkpoints", []), start=1):
        cp_s = float(cp.get("at_ms", 0)) / 1000.0
        if 0 < cp_s <= xmax:
            ok = bool(cp.get("pass"))
            mk_col = C_FAST if ok else C_STEER
            ax.plot(cp_s, 1.38, marker="v", markersize=3.6, color=mk_col, zorder=5)
            ax.text(cp_s, 1.47, f"C{idx}", fontsize=6.0, color=mk_col, ha="center", va="bottom")

    ax.set_xlim(0, xmax)
    ax.set_ylim(-0.50, 5.18)
    ax.set_yticks([0, 1, 2, 3, 4])
    ax.set_yticklabels(["Slow Tool", "Fast Tool", "Valve", "Model", "Sensory"], fontsize=7.5)
    ax.xaxis.set_major_locator(MaxNLocator(nbins=8, integer=True))
    ax.tick_params(axis="x", labelsize=7.3, length=2.5, pad=1.8)
    ax.tick_params(axis="y", length=2.0, pad=2.2)
    ax.spines["top"].set_visible(False)
    ax.spines["right"].set_visible(False)
    ax.grid(axis="x", linestyle=":", linewidth=0.45, color="#cbd5e1", alpha=0.8)

    cp_p = ep.get("checkpoints_passed", 0)
    cp_t = ep.get("checkpoints_total", 5)
    ttft = ep.get("mean_clause_ttft_ms")
    ttft_s = f", mean TTFT {int(round(ttft))} ms" if isinstance(ttft, (int, float)) else ""
    clean_title = str(ep["title"]).replace("`", "")
    hdr = (
        f"{ep['id']} [{cp_p}/{cp_t} Checkpoints] {clean_title} "
        f"(Stream {ep['audio_duration_s']:.1f} s{ttft_s})"
    )
    title_col = "#111827" if cp_p == cp_t else "#9a3412"
    ax.set_title(hdr, fontsize=8.1, color=title_col, loc="left", pad=3.4)


def main() -> None:
    data = json.loads(RES_PATH.read_text(encoding="utf-8"))
    episodes = data["episodes"]
    assert len(episodes) == 20, f"Expected 20 episodes, got {len(episodes)}"

    # Verify zero unmapped Chinese utterances so no missing-glyph boxes ever appear in Arial PDF
    unmapped = {
        s.get("args", {}).get("text", "").strip()
        for e in episodes
        for s in e.get("spans", [])
        if s.get("name", "").startswith("speech_") and s.get("args", {}).get("text", "").strip() not in UTTERANCE_EN
    }
    assert not unmapped, f"Unmapped Chinese utterances: {unmapped}"

    legend_handles = [
        mpatches.Patch(facecolor=C_SPEECH, edgecolor="#111827", linewidth=0.35, label="Spoken Clause (16 kHz PCM)"),
        mpatches.Patch(facecolor=C_NEGATION, edgecolor="#111827", linewidth=0.35, label="Mid-Stream Negation / Self-Repair"),
        mpatches.Patch(facecolor=C_STEER, edgecolor="#111827", linewidth=0.35, label="Barge-In Abort (epoch++)"),
        mpatches.Patch(facecolor=C_PREWARM, edgecolor="#111827", linewidth=0.35, label="Co-Speech KV Prewarm"),
        mpatches.Patch(facecolor=C_TTFT_WARM, edgecolor="#111827", linewidth=0.35, label="MiniCPM-o-4.5 Warm TTFT"),
        mpatches.Patch(facecolor=C_DECODE, edgecolor="#111827", linewidth=0.35, label="Streaming Action Decode"),
        mpatches.Patch(facecolor=C_FAST, edgecolor="#111827", linewidth=0.35, label="Inline Fast Action (<1 ms)"),
        mpatches.Patch(facecolor=C_SLOW, edgecolor="#111827", linewidth=0.35, label="Detached Slow Tool / 5 s Gate"),
    ]

    for fname, suite_title, i0, i1 in SUITES:
        subset = episodes[i0:i1]
        fig, axes = plt.subplots(5, 1, figsize=(10.2, 10.85))
        fig.suptitle(suite_title, fontsize=10.0, y=0.992, color="#111827")
        fig.legend(
            handles=legend_handles,
            loc="upper center",
            bbox_to_anchor=(0.5, 0.972),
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

        fig.tight_layout(rect=[0.0, 0.0, 1.0, 0.930], h_pad=0.96)
        out_pdf = FIG_DIR / fname
        fig.savefig(out_pdf, format="pdf", bbox_inches="tight", pad_inches=0.03)
        plt.close(fig)
        print(f"Saved 5-episode 60s+ panoramic flame chart page -> {out_pdf}")


if __name__ == "__main__":
    main()
