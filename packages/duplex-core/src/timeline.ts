import type { DuplexJournalEntry } from "./types.js";

export type TimelineItemRole =
  | "user_text"
  | "voice_span"
  | "video_keyframe"
  | "assistant_dsl"
  | "tool_receipt"
  | "nack_receipt"
  | "supersede_marker"
  | "ax_inspect"
  | "window_reset";

export interface TimelineEntry {
  cursor: number;
  windowId: number;
  epoch: number;
  tokenPosition: number;
  role: TimelineItemRole;
  content: string;
  /** Alias for `content` (`ContextWindowLedger` compatibility). */
  text?: string;
  frameSeq?: number;
  audioFrames?: number;
  tokenOffset?: number;
  recordedAt: number;
}

export interface ArchivedWindowRecord {
  windowId: number;
  summary: string;
  startTokenPos: number;
  endTokenPos: number;
  entryCount: number;
  entries: TimelineEntry[];
  compactedAt: number;
}

export interface WindowResetSummary {
  previousWindowId: number;
  newWindowId: number;
  droppedEntries: number;
  warmupFrameSeq?: number;
  carriedSummary: string;
  tokenPosition: number;
}

export interface TimelineLedgerOptions {
  maxWindowTokens?: number;
  contextResetPercent?: number;
  maxArchivedWindows?: number;
}

/**
 * Unified Streaming Context Timeline & Durable Journal (`TimelineLedger`).
 *
 * Implements Skydive `AccountDatabase` + `pi` `Session` invariants:
 *   1. Tracks 1D `tokenPosition` across video keyframes, active speech spans, and `(cursor, tokenOffset)`
 *      streaming assistant chunks.
 *   2. **Multi-Chunk Tail Rollback (`truncateUnconfirmedAssistantTail`)**: on `epoch++` preemption,
 *      truncates ALL unexecuted assistant chunks from the interrupted epoch back to actual confirmed
 *      lines (fixing single-chunk overwrite drift).
 *   3. **True Window Archival (`resetWindow`)**: moves active window entries into bounded `archivedWindows`
 *      queryable via `formatWindowsDigest()` / `formatWindowItems(windowId)` while resetting active window usage.
 *   4. **Zero-Token Durable Journal (`appendEntry` / `getEntries`)**: persists extension state across
 *      `/reload` and `/compact` without entering LLM context.
 */
export class TimelineLedger {
  private currentWindowId = 1;
  private nextCursor = 1;
  private tokenPos = 0;
  private windowTokenUsed = 0;
  private assistantStreamOffset = 0;

  private readonly maxWindowTokens: number;
  private readonly resetPercent: number;
  private readonly maxArchivedWindows: number;

  private activeEntries: TimelineEntry[] = [];
  private readonly archivedWindows: ArchivedWindowRecord[] = [];
  private readonly journalEntries: DuplexJournalEntry<any>[] = [];
  private journalSeq = 0;

  constructor(opts: TimelineLedgerOptions = {}) {
    this.maxWindowTokens = Math.max(256, opts.maxWindowTokens ?? 16_384);
    const rawPct = opts.contextResetPercent ?? 80;
    const normalizedPct = rawPct > 0 && rawPct <= 1 ? rawPct * 100 : rawPct;
    this.resetPercent = Math.min(99, Math.max(10, normalizedPct));
    this.maxArchivedWindows = Math.max(2, opts.maxArchivedWindows ?? 12);
  }

  get windowId(): number {
    return this.currentWindowId;
  }

  get tokenPosition(): number {
    return this.tokenPos;
  }

  get usedTokens(): number {
    return this.windowTokenUsed;
  }

  get remainingTokens(): number {
    return Math.max(0, this.maxWindowTokens - this.windowTokenUsed);
  }

  get usedPercent(): number {
    return Math.min(100, Math.round((this.windowTokenUsed / this.maxWindowTokens) * 100));
  }

  get entryCount(): number {
    return this.journalEntries.length;
  }

  shouldAutoReset(): boolean {
    return this.usedPercent >= this.resetPercent;
  }

  appendText(role: TimelineItemRole, text: string, epoch = 1): TimelineEntry {
    const estTokens = Math.max(1, Math.ceil(text.length / 3.5));
    const entry: TimelineEntry = {
      cursor: this.nextCursor++,
      windowId: this.currentWindowId,
      epoch,
      tokenPosition: this.tokenPos,
      role,
      content: text,
      text,
      tokenOffset: role === "assistant_dsl" ? this.assistantStreamOffset : undefined,
      recordedAt: Date.now(),
    };
    if (role === "assistant_dsl") {
      this.assistantStreamOffset += text.length;
    } else {
      this.assistantStreamOffset = 0;
    }
    this.tokenPos += estTokens;
    this.windowTokenUsed += estTokens;
    this.activeEntries.push(entry);
    return entry;
  }

  appendMediaSpan(
    frameSeqOrOpts:
      | number
      | undefined
      | { frameSeq?: number; audioFrames?: number; isSpeech?: boolean; epoch?: number },
    audioFramesArg?: number
  ): TimelineEntry | null {
    const opts =
      typeof frameSeqOrOpts === "object" && frameSeqOrOpts !== null
        ? frameSeqOrOpts
        : { frameSeq: frameSeqOrOpts, audioFrames: audioFramesArg };
    // Ignore pure dead-silence audio ticks so idle listening doesn't artificially trigger window resets
    if (opts.frameSeq === undefined && opts.isSpeech === false) {
      return null;
    }
    const videoTokens = opts.frameSeq !== undefined ? 256 : 0;
    const audioTokens = (opts.audioFrames ?? 0) * 2;
    const total = videoTokens + audioTokens;
    if (total <= 0) return null;

    const text =
      opts.frameSeq !== undefined
        ? `[keyframe #${opts.frameSeq}]`
        : `[audio_span frames=${opts.audioFrames ?? 0}]`;
    const entry: TimelineEntry = {
      cursor: this.nextCursor++,
      windowId: this.currentWindowId,
      epoch: opts.epoch ?? 1,
      tokenPosition: this.tokenPos,
      role: opts.frameSeq !== undefined ? "video_keyframe" : "voice_span",
      content: text,
      text,
      frameSeq: opts.frameSeq,
      audioFrames: opts.audioFrames,
      recordedAt: Date.now(),
    };
    this.tokenPos += total;
    this.windowTokenUsed += total;
    this.activeEntries.push(entry);
    return entry;
  }

  /**
   * Truncates all trailing `assistant_dsl` chunks belonging to `preemptedEpoch` (or current tail run)
   * back to only the lines confirmed executed by the actuator (`lastOffset` rollback parity).
   */
  truncateUnconfirmedAssistantTail(
    confirmedCommandLines: readonly string[],
    preemptedEpoch?: number
  ): void {
    let removeStart = this.activeEntries.length;
    while (removeStart > 0) {
      const candidate = this.activeEntries[removeStart - 1];
      if (candidate.role !== "assistant_dsl") break;
      if (preemptedEpoch !== undefined && candidate.epoch !== preemptedEpoch) break;
      removeStart -= 1;
    }

    if (removeStart === this.activeEntries.length) return;

    const removed = this.activeEntries.splice(removeStart);
    let reclaimedTokens = 0;
    for (const r of removed) {
      reclaimedTokens += Math.max(1, Math.ceil(r.content.length / 3.5));
    }
    this.windowTokenUsed = Math.max(0, this.windowTokenUsed - reclaimedTokens);
    this.tokenPos = Math.max(0, this.tokenPos - reclaimedTokens);
    this.assistantStreamOffset = 0;

    if (confirmedCommandLines.length > 0) {
      const truncatedPrefix = `${confirmedCommandLines.join("\n")}\n[PREEMPTED_TAIL_TRUNCATED]`;
      this.appendText("assistant_dsl", truncatedPrefix, preemptedEpoch ?? 1);
    }
  }

  /** Backward-compatible alias for `truncateUnconfirmedAssistantTail`. */
  truncateLatestAssistantTail(confirmedLinesOrText: string | readonly string[]): void {
    const lines =
      typeof confirmedLinesOrText === "string"
        ? confirmedLinesOrText
            .split("\n")
            .map((l) => l.trim())
            .filter(Boolean)
        : confirmedLinesOrText;
    this.truncateUnconfirmedAssistantTail(lines);
  }

  /**
   * Append-Only Course-Correction Ledger (`Concurrency.antt` Theorem 22):
   * Never mutates or deletes prior `activeEntries` (`cleanText` prefix bytes remain 100% invariant
   * for GPU Radix/Prefix KV caching). Appends an explicit `[superseded@e<newEpoch>]` marker entry
   * and optional replacement user clause so downstream turns prioritize the latest intent.
   */
  appendSupersedeMarker(
    newEpoch: number,
    replacementClause?: string
  ): { marker: TimelineEntry; replacement?: TimelineEntry } {
    const marker = this.appendText(
      "supersede_marker",
      `[superseded@e${newEpoch}: prior clause overridden by user self-repair]`,
      newEpoch
    );
    const cleanRep = replacementClause?.trim();
    const replacement = cleanRep
      ? this.appendText("user_text", cleanRep, newEpoch)
      : undefined;
    return { marker, replacement };
  }

  resetWindow(
    carriedSummary = "",
    warmupFrameSeq?: number,
    epoch = 1
  ): WindowResetSummary {
    const prevWindow = this.currentWindowId;
    const dropped = this.activeEntries.length;
    const startPos = this.activeEntries[0]?.tokenPosition ?? this.tokenPos;
    const recentActions = this.activeEntries
      .filter((e) => e.role === "assistant_dsl" && e.content.trim())
      .slice(-5)
      .map((e) => e.content.trim().replace(/\n+/g, " ; "))
      .join(" | ");
    const effectiveSummary = [
      carriedSummary.trim(),
      recentActions ? `Recent completed DSL: ${recentActions}` : "",
    ]
      .filter(Boolean)
      .join("\n");

    this.archivedWindows.push({
      windowId: prevWindow,
      summary: effectiveSummary,
      startTokenPos: startPos,
      endTokenPos: this.tokenPos,
      entryCount: dropped,
      entries: this.activeEntries.slice(-32),
      compactedAt: Date.now(),
    });
    if (this.archivedWindows.length > this.maxArchivedWindows) {
      this.archivedWindows.shift();
    }

    this.activeEntries = [];
    this.currentWindowId += 1;
    this.windowTokenUsed = 0;
    this.assistantStreamOffset = 0;

    this.appendText(
      "window_reset",
      `[Window #${this.currentWindowId} opened; prev=#${prevWindow}; warmupFrame=${warmupFrameSeq ?? "none"}]\n${effectiveSummary}`,
      epoch
    );

    return {
      previousWindowId: prevWindow,
      newWindowId: this.currentWindowId,
      droppedEntries: dropped,
      warmupFrameSeq,
      carriedSummary: effectiveSummary,
      tokenPosition: this.tokenPos,
    };
  }

  getWindowEntries(windowId = this.currentWindowId): TimelineEntry[] {
    if (windowId === this.currentWindowId) {
      return [...this.activeEntries];
    }
    return [...(this.archivedWindows.find((w) => w.windowId === windowId)?.entries ?? [])];
  }

  formatWindowsDigest(): string {
    const lines: string[] = [];
    for (const arch of this.archivedWindows) {
      lines.push(
        `Window #${arch.windowId} (archived): ${arch.entryCount} entries, pos ${arch.startTokenPos}..${arch.endTokenPos} — ${arch.summary.slice(0, 120)}`
      );
    }
    lines.push(
      `Window #${this.currentWindowId} (active): ${this.activeEntries.length} entries, used=${this.usedPercent}% (${this.windowTokenUsed}/${this.maxWindowTokens} tokens)`
    );
    return lines.join("\n");
  }

  formatWindowItems(windowId?: number, limit = 16): string {
    const targetId = windowId ?? this.currentWindowId;
    const sourceEntries =
      targetId === this.currentWindowId
        ? this.activeEntries
        : (this.archivedWindows.find((w) => w.windowId === targetId)?.entries ?? []);

    const items = sourceEntries.slice(-limit);
    if (items.length === 0) return `(no entries in window #${targetId})`;
    return items
      .map(
        (e) =>
          `[cursor=${e.cursor} pos=${e.tokenPosition} role=${e.role}] ${e.content.replace(/\s+/g, " ").slice(0, 140)}`
      )
      .join("\n");
  }

  appendEntry<TData = unknown>(
    customType: string,
    data: TData,
    extension: string,
    epoch: number,
    generation: number
  ): DuplexJournalEntry<TData> {
    const cleanType = customType.trim();
    if (!cleanType) {
      throw new Error("Duplex appendEntry requires a non-empty customType.");
    }
    const entry: DuplexJournalEntry<TData> = {
      id: `jrn_${++this.journalSeq}`,
      customType: cleanType,
      data,
      extension,
      epoch,
      generation,
      ts: Date.now(),
    };
    this.journalEntries.push(entry);
    return entry;
  }

  getEntries<TData = unknown>(customType?: string): DuplexJournalEntry<TData>[] {
    const filter = customType?.trim();
    const matched = filter
      ? this.journalEntries.filter((e) => e.customType === filter)
      : this.journalEntries;
    return matched.map((e) => ({ ...e }));
  }

  exportEntriesJsonl(): string {
    if (this.journalEntries.length === 0) return "";
    return `${this.journalEntries.map((e) => JSON.stringify(e)).join("\n")}\n`;
  }

  importEntriesJsonl(jsonl: string): number {
    let imported = 0;
    for (const raw of jsonl.split(/\r?\n/)) {
      const line = raw.trim();
      if (!line) continue;
      try {
        const parsed = JSON.parse(line) as Partial<DuplexJournalEntry<unknown>>;
        if (typeof parsed.customType === "string" && parsed.customType.trim()) {
          this.journalEntries.push({
            id: typeof parsed.id === "string" ? parsed.id : `jrn_${++this.journalSeq}`,
            customType: parsed.customType.trim(),
            data: parsed.data,
            extension: typeof parsed.extension === "string" ? parsed.extension : "imported",
            epoch: typeof parsed.epoch === "number" ? parsed.epoch : 1,
            generation: typeof parsed.generation === "number" ? parsed.generation : 1,
            ts: typeof parsed.ts === "number" ? parsed.ts : Date.now(),
          });
          imported += 1;
        }
      } catch {
        // Skip malformed JSONL lines gracefully
      }
    }
    return imported;
  }

  getActiveEntries(): readonly TimelineEntry[] {
    return this.activeEntries;
  }
}

export { TimelineLedger as ContextWindowLedger };
