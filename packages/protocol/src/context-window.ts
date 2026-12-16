/**
 * Monotonic 1D `tokenPosition` timeline ledger and rolling `ContextWindowLedger`
 * supporting NACK tail truncation and hot context-window compaction.
 *
 * Tracks interleaved video frames, audio spans, and assistant `(cursor, token_offset)` chunks
 * along a monotonically increasing 1D `tokenPosition` axis, supporting cursor truncation on NACK
 * and hot window resets when token usage reaches `contextResetPercent`.
 */
export interface TimelineEntry {
  ordinal: number;
  windowId: number;
  startPos: number;
  tokenCount: number;
  kind: "media_input" | "user_text" | "assistant_dsl" | "nack_receipt" | "ax_inspect";
  frameSeq?: number;
  audioFrames?: number;
  text?: string;
  truncatedAtOffset?: number;
  timestampMs: number;
}

export interface WindowResetSummary {
  previousWindowId: number;
  newWindowId: number;
  omittedEntryCount: number;
  carriedSummary: string;
}

export class ContextWindowLedger {
  private currentWindowId = 1;
  private tokenPos = 0;
  private windowTokenUsed = 0;
  private nextOrdinal = 1;
  private entries: TimelineEntry[] = [];
  private omittedCount = 0;
  private readonly maxWindowTokens: number;
  private readonly resetPercent: number;

  constructor(opts?: { maxWindowTokens?: number; contextResetPercent?: number }) {
    this.maxWindowTokens = opts?.maxWindowTokens ?? 16_384;
    this.resetPercent = opts?.contextResetPercent ?? 0.8;
  }

  get windowId(): number {
    return this.currentWindowId;
  }

  get tokenPosition(): number {
    return this.tokenPos;
  }

  get usedPercent(): number {
    return Math.min(100, Math.round((this.windowTokenUsed / this.maxWindowTokens) * 100));
  }

  get remainingTokens(): number {
    return Math.max(0, this.maxWindowTokens - this.windowTokenUsed);
  }

  appendMediaSpan(frameSeq: number | undefined, audioFrames: number): TimelineEntry {
    // Visual frame ~256 tokens, audio frame ~4 tokens
    const estTokens = (frameSeq !== undefined ? 256 : 0) + Math.max(1, audioFrames * 2);
    return this.pushEntry({
      kind: "media_input",
      tokenCount: estTokens,
      frameSeq,
      audioFrames,
    });
  }

  appendText(
    kind: "user_text" | "assistant_dsl" | "nack_receipt" | "ax_inspect",
    text: string
  ): TimelineEntry {
    const estTokens = Math.max(1, Math.ceil(text.length / 3.5));
    return this.pushEntry({ kind, tokenCount: estTokens, text });
  }

  /**
   * Truncates the latest assistant stream at `byteOffset` when `NACK` or voice barge-in preempts
   * unexecuted tail commands, keeping causal history aligned with actual browser state.
   */
  truncateLatestAssistantTail(confirmedPrefixText: string): void {
    for (let i = this.entries.length - 1; i >= 0; i--) {
      const e = this.entries[i];
      if (e.windowId === this.currentWindowId && e.kind === "assistant_dsl") {
        e.text = confirmedPrefixText;
        e.truncatedAtOffset = new TextEncoder().encode(confirmedPrefixText).byteLength;
        break;
      }
    }
  }

  shouldAutoReset(): boolean {
    return this.windowTokenUsed >= this.maxWindowTokens * this.resetPercent;
  }

  /**
   * Advances `window_id` (`Opening.Reset`), archiving old media entries into `omittedCount`
   * while carrying forward a compact action summary + VFS notes + `warmupPicture` reference.
   */
  resetWindow(customNote?: string): WindowResetSummary {
    const prevId = this.currentWindowId;
    const prevEntries = this.entries.filter((e) => e.windowId === prevId);
    const recentActions = prevEntries
      .filter((e) => e.kind === "assistant_dsl" && e.text?.trim())
      .slice(-5)
      .map((e) => e.text!.trim().replace(/\n+/g, " ; "))
      .join(" | ");

    this.omittedCount += prevEntries.length;
    this.currentWindowId += 1;
    this.windowTokenUsed = 0;

    const carriedSummary = [
      `[Window #${prevId} -> #${this.currentWindowId} Reset; omitted ${this.omittedCount} historical items]`,
      customNote ? `Summary: ${customNote}` : "",
      recentActions ? `Recent completed DSL: ${recentActions}` : "",
    ]
      .filter(Boolean)
      .join("\n");

    this.appendText("user_text", carriedSummary);

    return {
      previousWindowId: prevId,
      newWindowId: this.currentWindowId,
      omittedEntryCount: this.omittedCount,
      carriedSummary,
    };
  }

  private pushEntry(
    partial: Omit<TimelineEntry, "ordinal" | "windowId" | "startPos" | "timestampMs">
  ): TimelineEntry {
    const entry: TimelineEntry = {
      ordinal: this.nextOrdinal++,
      windowId: this.currentWindowId,
      startPos: this.tokenPos,
      timestampMs: Date.now(),
      ...partial,
    };
    this.tokenPos += partial.tokenCount;
    this.windowTokenUsed += partial.tokenCount;
    this.entries.push(entry);
    return entry;
  }

  getWindowEntries(windowId = this.currentWindowId): TimelineEntry[] {
    return this.entries.filter((e) => e.windowId === windowId);
  }

  formatWindowsDigest(): string {
    const byWin = new Map<number, { count: number; tokens: number }>();
    for (const e of this.entries) {
      const cur = byWin.get(e.windowId) ?? { count: 0, tokens: 0 };
      cur.count += 1;
      cur.tokens += e.tokenCount;
      byWin.set(e.windowId, cur);
    }
    if (byWin.size === 0) return `window #${this.currentWindowId} (empty)`;
    return Array.from(byWin.entries())
      .map(
        ([wid, stat]) =>
          `window #${wid}${wid === this.currentWindowId ? " [ACTIVE]" : ""}: ${stat.count} items, ~${stat.tokens} tokens`
      )
      .join("\n");
  }

  formatWindowItems(windowId = this.currentWindowId): string {
    const list = this.getWindowEntries(windowId).slice(-12);
    if (list.length === 0) return `(no items in window #${windowId})`;
    return list
      .map(
        (e) =>
          `#${e.ordinal} [${e.kind}] pos=${e.startPos}: ${(e.text ?? `frame#${e.frameSeq ?? "-"}`).replace(/\s+/g, " ").slice(0, 96)}`
      )
      .join("\n");
  }
}
