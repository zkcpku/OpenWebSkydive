import type { CoreVerbSpec, StreamActionUpdate } from "./types.js";

/**
 * Fast O(1) ASCII verb-head splitter supporting:
 *   1. Exact registered verbs & dot-namespaced verbs (`task.title`, `vfs.read`, `confirm.cancel`)
 *   2. Optional `:` separator (`say : hello`, `label 10,20 : Title`)
 *   3. Spaceless 1-token harmonic short-verb + numeric coordinate (`move512,384`, `m512,384`, `c420,310`, `s-320`)
 */
export function splitVerbHead(
  trimmed: string,
  verbs?: ReadonlyMap<string, unknown>
): { verbLower: string; rawArgs: string } {
  const len = trimmed.length;
  let i = 0;
  while (i < len) {
    const c = trimmed.charCodeAt(i);
    if (c === 32 || c === 9 || c === 58) break;
    i++;
  }
  const tokenLower = trimmed.slice(0, i).toLowerCase();
  if (!verbs || verbs.has(tokenLower)) {
    let j = i;
    while (j < len && (trimmed.charCodeAt(j) === 32 || trimmed.charCodeAt(j) === 9)) j++;
    if (j < len && trimmed.charCodeAt(j) === 58) {
      j++;
      while (j < len && (trimmed.charCodeAt(j) === 32 || trimmed.charCodeAt(j) === 9)) j++;
    }
    return { verbLower: tokenLower, rawArgs: trimmed.slice(j) };
  }

  // Spaceless verb + coordinate fast path (`move512,384`, `m-12,8`, `scroll-240`)
  let k = 0;
  while (k < i) {
    const ch = tokenLower.charCodeAt(k);
    if ((ch >= 97 && ch <= 122) || ch === 95 || ch === 46) k++;
    else break;
  }
  if (k > 0 && k < i) {
    const nextCode = trimmed.charCodeAt(k);
    if ((nextCode >= 48 && nextCode <= 57) || nextCode === 43 || nextCode === 45) {
      const alphaVerb = tokenLower.slice(0, k);
      if (verbs.has(alphaVerb)) {
        return { verbLower: alphaVerb, rawArgs: trimmed.slice(k) };
      }
    }
  }

  let j = i;
  while (j < len && (trimmed.charCodeAt(j) === 32 || trimmed.charCodeAt(j) === 9)) j++;
  if (j < len && trimmed.charCodeAt(j) === 58) {
    j++;
    while (j < len && (trimmed.charCodeAt(j) === 32 || trimmed.charCodeAt(j) === 9)) j++;
  }
  return { verbLower: tokenLower, rawArgs: trimmed.slice(j) };
}

function trailingTagPrefixLen(str: string, tag: string): number {
  const maxCheck = Math.min(str.length, tag.length - 1);
  for (let len = maxCheck; len >= 1; len--) {
    if (str.charCodeAt(str.length - len) === 60 && tag.startsWith(str.slice(str.length - len))) {
      return len;
    }
  }
  return 0;
}

export interface MultilineBlockSpec<TAction, TPreview = unknown> {
  openLine: string;
  closeLine: string;
  verbName: string;
  parseBlock: (lines: string[]) => {
    action: TAction;
    params?: unknown;
    preview?: TPreview;
  } | null;
}

export interface PrefixVerbStreamParserOptions<TAction = unknown, TPreview = unknown> {
  idPrefix?: string;
  enableSpeculativePreviews?: boolean;
  onThinkingDelta?: (delta: string) => void;
  multilineBlocks?: ReadonlyArray<MultilineBlockSpec<TAction, TPreview>>;
  /** Optional fallback line parser when a verb has dynamic prefix forms. */
  fallbackParseLine?: (rawLine: string) => {
    verbName?: string;
    action: TAction;
    params?: unknown;
    preview?: TPreview;
  } | null;
}

export interface ParsedStreamEntry<TAction, TPreview = unknown, TDelta = string> {
  update: StreamActionUpdate<TAction, TPreview, TDelta>;
  spec?: CoreVerbSpec<TAction, any, TPreview, any, TDelta>;
  params?: unknown;
  streamedDeltaCount?: number;
}

/**
 * Unified O(1) Incremental Prefix-Verb Stream Parser (`@openskydive/duplex-core`).
 *
 * Powers BOTH generic `DuplexHarness` domains and the 34-verb `@openskydive/protocol`
 * browser DSL (eliminating the 500-line duplicate parser):
 *   - Byte-split `<think>...</think>` stripping, `onThinkingDelta` emission, and unclosed-`<think>` recovery
 *   - `<|...|>` control token stripping
 *   - Multiline fenced blocks (e.g. `*** Begin Patch ... *** End Patch`)
 *   - CRLF & UTF-16 high-surrogate boundary protection on streaming `delta` chunks
 *   - Speculative pre-`\n` `begin` (`preview`) & `delta` (`streamingDelta`) emission
 */
export class PrefixVerbStreamParser<TAction, TPreview = unknown, TDelta = string> {
  private readonly verbs = new Map<string, CoreVerbSpec<TAction, any, TPreview, any, TDelta>>();
  private lineBuf = "";
  private openTagHoldBuf = "";
  private thinkBuf = "";
  private activeBlock: {
    spec: MultilineBlockSpec<TAction, TPreview>;
    lines: string[];
  } | null = null;
  private activeId: string | null = null;
  private emittedDeltaCount = 0;
  private insideThink = false;
  private seq = 0;
  private opts: Required<Pick<PrefixVerbStreamParserOptions<TAction, TPreview>, "idPrefix" | "enableSpeculativePreviews">> &
    PrefixVerbStreamParserOptions<TAction, TPreview>;

  constructor(
    optsOrPrefix: string | PrefixVerbStreamParserOptions<TAction, TPreview> = "act"
  ) {
    if (typeof optsOrPrefix === "string") {
      this.opts = {
        idPrefix: optsOrPrefix,
        enableSpeculativePreviews: true,
      };
    } else {
      this.opts = {
        idPrefix: optsOrPrefix.idPrefix ?? "act",
        enableSpeculativePreviews: optsOrPrefix.enableSpeculativePreviews !== false,
        ...optsOrPrefix,
      };
    }
  }

  updateOptions(patch: Partial<PrefixVerbStreamParserOptions<TAction, TPreview>>): void {
    Object.assign(this.opts, patch);
  }

  fork(idPrefix: string): PrefixVerbStreamParser<TAction, TPreview, TDelta> {
    const child = new PrefixVerbStreamParser<TAction, TPreview, TDelta>({
      ...this.opts,
      idPrefix,
    });
    for (const [k, v] of this.verbs.entries()) {
      child.verbs.set(k, v);
    }
    return child;
  }

  registerVerb(spec: CoreVerbSpec<TAction, any, TPreview, any, TDelta>): void {
    const primary = spec.verb.trim().toLowerCase();
    this.verbs.set(primary, spec);
    if (spec.aliases) {
      for (const alias of spec.aliases) {
        const clean = alias.trim().toLowerCase();
        if (clean) this.verbs.set(clean, spec);
      }
    }
  }

  unregisterVerb(verb: string): void {
    const key = verb.trim().toLowerCase();
    const spec = this.verbs.get(key);
    this.verbs.delete(key);
    if (spec?.aliases) {
      for (const alias of spec.aliases) {
        this.verbs.delete(alias.trim().toLowerCase());
      }
    }
  }

  clearVerbs(): void {
    this.verbs.clear();
  }

  getVerbMap(): ReadonlyMap<string, CoreVerbSpec<TAction, any, TPreview, any, TDelta>> {
    return this.verbs;
  }

  get hasPendingLine(): boolean {
    return (
      this.insideThink ||
      this.openTagHoldBuf.length > 0 ||
      this.activeBlock !== null ||
      this.lineBuf.trim().length > 0
    );
  }

  parseLine(rawLine: string): {
    spec?: CoreVerbSpec<TAction, any, TPreview, any, TDelta>;
    action: TAction;
    params?: unknown;
    preview?: TPreview;
  } | null {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.charCodeAt(0) === 35) return null; // '#' comment
    const { verbLower, rawArgs } = splitVerbHead(trimmed, this.verbs);
    const spec = this.verbs.get(verbLower);
    if (spec) {
      const parsed = spec.parse(rawArgs, rawLine, verbLower);
      if (parsed) {
        return { spec, ...parsed };
      }
    }
    if (this.opts.fallbackParseLine) {
      const fallback = this.opts.fallbackParseLine(rawLine);
      if (fallback) {
        const fbSpec = fallback.verbName
          ? this.verbs.get(fallback.verbName.toLowerCase())
          : undefined;
        return { spec: fbSpec, ...fallback };
      }
    }
    return null;
  }

  feed(chunk: string, epoch: number): Array<ParsedStreamEntry<TAction, TPreview, TDelta>> {
    const out: Array<ParsedStreamEntry<TAction, TPreview, TDelta>> = [];
    if (!chunk) return out;

    let rem = chunk.includes("<|") ? chunk.replace(/<\|[^|>]+\|>/g, "") : chunk;
    if (this.openTagHoldBuf) {
      rem = this.openTagHoldBuf + rem;
      this.openTagHoldBuf = "";
    }
    if (!rem) return out;

    while (rem.length > 0) {
      if (this.insideThink) {
        const combined = this.thinkBuf ? this.thinkBuf + rem : rem;
        const closeIdx = combined.indexOf("</think>");
        if (closeIdx === -1) {
          this.thinkBuf = combined;
          const nlIdx = this.thinkBuf.indexOf("\n");
          if (nlIdx !== -1) {
            const lines = this.thinkBuf.split("\n");
            const tail = lines.pop() ?? "";
            for (let li = 0; li < lines.length; li++) {
              const candidate = lines[li].trim();
              if (candidate && this.parseLine(candidate) !== null) {
                this.insideThink = false;
                const recovered = [...lines.slice(li), tail].join("\n");
                this.thinkBuf = "";
                rem = recovered;
                break;
              }
              if (lines[li]) this.opts.onThinkingDelta?.(`${lines[li]}\n`);
            }
            if (this.insideThink) {
              this.thinkBuf = tail;
              return out;
            }
            continue;
          }
          return out;
        }
        const beforeClose = combined.slice(0, closeIdx);
        this.thinkBuf = "";
        if (beforeClose) {
          this.opts.onThinkingDelta?.(beforeClose);
        }
        this.insideThink = false;
        rem = combined.slice(closeIdx + 8);
        continue;
      }

      if (rem.includes("<")) {
        const openIdx = rem.indexOf("<think>");
        if (openIdx !== -1) {
          if (openIdx > 0) {
            out.push(...this.consumeClean(rem.slice(0, openIdx), epoch));
          }
          this.insideThink = true;
          this.thinkBuf = "";
          rem = rem.slice(openIdx + 7);
          continue;
        }
        const holdLen = trailingTagPrefixLen(rem, "<think>");
        if (holdLen > 0) {
          this.openTagHoldBuf = rem.slice(rem.length - holdLen);
          rem = rem.slice(0, rem.length - holdLen);
          if (!rem) break;
        }
      }

      out.push(...this.consumeClean(rem, epoch));
      rem = "";
    }

    return out;
  }

  private consumeClean(
    text: string,
    epoch: number
  ): Array<ParsedStreamEntry<TAction, TPreview, TDelta>> {
    const out: Array<ParsedStreamEntry<TAction, TPreview, TDelta>> = [];
    let cursor = 0;

    while (cursor < text.length) {
      const nlIdx = text.indexOf("\n", cursor);
      if (nlIdx === -1) {
        this.lineBuf += cursor === 0 ? text : text.slice(cursor);
        break;
      }
      if (nlIdx > cursor) {
        this.lineBuf += text.slice(cursor, nlIdx);
      }
      if (this.lineBuf.length > 0 && this.lineBuf.charCodeAt(this.lineBuf.length - 1) === 13) {
        this.lineBuf = this.lineBuf.slice(0, -1);
      }

      if (!this.activeBlock && this.opts.enableSpeculativePreviews) {
        const pre = this.trySpeculative(epoch, true);
        if (pre) out.push(...pre);
      }

      const raw = this.lineBuf;
      this.lineBuf = "";
      out.push(...this.finalizeLine(raw, epoch));
      cursor = nlIdx + 1;
    }

    if (!this.activeBlock && this.lineBuf.length > 0 && this.opts.enableSpeculativePreviews) {
      const specUpdates = this.trySpeculative(epoch, false);
      if (specUpdates) out.push(...specUpdates);
    }

    return out;
  }

  private finalizeLine(
    raw: string,
    epoch: number
  ): Array<ParsedStreamEntry<TAction, TPreview, TDelta>> {
    const trimmed = raw.trim();

    if (this.activeBlock) {
      this.activeBlock.lines.push(raw);
      if (trimmed === this.activeBlock.spec.closeLine) {
        const blockSpec = this.activeBlock.spec;
        const lines = this.activeBlock.lines;
        this.activeBlock = null;
        const parsedBlock = blockSpec.parseBlock(lines);
        if (!parsedBlock) return [];
        const id = `${this.opts.idPrefix}_${++this.seq}`;
        const registeredSpec = this.verbs.get(blockSpec.verbName.toLowerCase());
        return [
          {
            update: { id, op: "begin", epoch, rawLine: lines.join("\n"), preview: parsedBlock.preview },
            spec: registeredSpec,
          },
          {
            update: {
              id,
              op: "ready",
              epoch,
              rawLine: lines.join("\n"),
              preview: parsedBlock.preview,
              action: parsedBlock.action,
            },
            spec: registeredSpec,
            params: parsedBlock.params,
          },
        ];
      }
      return [];
    }

    if (this.opts.multilineBlocks && trimmed) {
      for (const blk of this.opts.multilineBlocks) {
        if (trimmed === blk.openLine) {
          this.activeBlock = { spec: blk, lines: [raw] };
          return [];
        }
      }
    }

    const id = this.activeId ?? `${this.opts.idPrefix}_${++this.seq}`;
    const parsed = trimmed ? this.parseLine(raw) : null;
    const out: Array<ParsedStreamEntry<TAction, TPreview, TDelta>> = [];

    if (parsed) {
      if (!this.activeId) {
        out.push({
          update: { id, op: "begin", epoch, rawLine: trimmed, preview: parsed.preview },
          spec: parsed.spec,
        });
      }
      out.push({
        update: {
          id,
          op: "ready",
          epoch,
          rawLine: trimmed,
          preview: parsed.preview,
          action: parsed.action,
        },
        spec: parsed.spec,
        params: parsed.params,
        streamedDeltaCount: this.emittedDeltaCount > 0 ? this.emittedDeltaCount : undefined,
      });
    } else if (this.activeId) {
      out.push({
        update: {
          id: this.activeId,
          op: "cancelled",
          epoch,
          rawLine: trimmed,
          reason: "Unrecognized DSL line",
        },
      });
    }

    this.activeId = null;
    this.emittedDeltaCount = 0;
    return out;
  }

  private trySpeculative(
    epoch: number,
    isFinalizing = false
  ): Array<ParsedStreamEntry<TAction, TPreview, TDelta>> | null {
    const leading = this.lineBuf.trimStart();
    if (leading.length < 2) return null;
    const { verbLower, rawArgs } = splitVerbHead(leading, this.verbs);
    if (!rawArgs && leading.indexOf(" ") === -1 && leading.indexOf("\t") === -1) return null;
    const spec = this.verbs.get(verbLower);
    if (!spec) return null;

    if (spec.streamingDelta) {
      const out: Array<ParsedStreamEntry<TAction, TPreview, TDelta>> = [];
      if (!this.activeId) {
        this.activeId = `${this.opts.idPrefix}_${++this.seq}`;
        out.push({ update: { id: this.activeId, op: "begin", epoch }, spec });
      }
      if (typeof spec.streamingDelta === "function") {
        const custom = spec.streamingDelta(
          rawArgs,
          { prevCount: this.emittedDeltaCount, isFinalizing },
          verbLower
        );
        if (custom) {
          this.emittedDeltaCount = custom.nextCount;
          out.push({
            update: { id: this.activeId, op: "delta", epoch, delta: custom.delta },
            spec,
          });
        }
        return out.length > 0 ? out : null;
      }

      // Built-in string delta (`text ...` / `t ...`) with CRLF & UTF-16 surrogate-pair guard:
      const spaceIdx = leading.search(/[\s]/);
      const rawBody = spaceIdx !== -1 ? leading.slice(spaceIdx + 1) : rawArgs;
      let safeLen = rawBody.length;
      if (!isFinalizing && safeLen > 0) {
        if (rawBody.charCodeAt(safeLen - 1) === 13) {
          safeLen -= 1;
        }
        if (safeLen > 0) {
          const tailCode = rawBody.charCodeAt(safeLen - 1);
          if (tailCode >= 0xd800 && tailCode <= 0xdbff) {
            safeLen -= 1;
          }
        }
      }
      if (safeLen > this.emittedDeltaCount) {
        const delta = rawBody.slice(this.emittedDeltaCount, safeLen) as unknown as TDelta;
        this.emittedDeltaCount = safeLen;
        out.push({ update: { id: this.activeId, op: "delta", epoch, delta }, spec });
      }
      return out.length > 0 ? out : null;
    }

    if (!this.activeId && spec.preview && rawArgs) {
      const pt = spec.preview(rawArgs, verbLower);
      if (pt !== null && pt !== undefined) {
        this.activeId = `${this.opts.idPrefix}_${++this.seq}`;
        return [{ update: { id: this.activeId, op: "begin", epoch, preview: pt }, spec }];
      }
    }
    return null;
  }

  flush(epoch: number): Array<ParsedStreamEntry<TAction, TPreview, TDelta>> {
    const out: Array<ParsedStreamEntry<TAction, TPreview, TDelta>> = [];
    if (this.openTagHoldBuf) {
      this.lineBuf += this.openTagHoldBuf;
      this.openTagHoldBuf = "";
    }
    if (this.insideThink && this.thinkBuf) {
      const candidateLines = this.thinkBuf.split("\n");
      this.thinkBuf = "";
      this.insideThink = false;
      for (const l of candidateLines) {
        if (l.trim() && this.parseLine(l.trim())) {
          out.push(...this.consumeClean(`${l}\n`, epoch));
        } else if (l) {
          this.opts.onThinkingDelta?.(l);
        }
      }
    } else {
      this.thinkBuf = "";
      this.insideThink = false;
    }
    this.activeBlock = null;
    if (this.lineBuf.trim()) {
      out.push(...this.consumeClean("\n", epoch));
    } else if (this.activeId) {
      this.activeId = null;
      this.emittedDeltaCount = 0;
    }
    return out;
  }

  cancelInFlight(
    reason: string,
    epoch: number
  ): StreamActionUpdate<TAction, TPreview, TDelta>[] {
    const out: StreamActionUpdate<TAction, TPreview, TDelta>[] = [];
    if (this.activeId) {
      out.push({
        id: this.activeId,
        op: "cancelled",
        epoch,
        rawLine: this.lineBuf.trim(),
        reason,
      });
    }
    this.lineBuf = "";
    this.openTagHoldBuf = "";
    this.thinkBuf = "";
    this.activeBlock = null;
    this.activeId = null;
    this.emittedDeltaCount = 0;
    this.insideThink = false;
    return out;
  }
}
