import type { CoreVerbSpec, StreamActionUpdate } from "./types.js";

function splitVerbHead(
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

  // Spaceless 1-token short verb + numeric coordinate fast path (e.g. `r420,180`, `m-12,8`)
  let k = 0;
  while (k < i) {
    const ch = tokenLower.charCodeAt(k);
    if ((ch >= 97 && ch <= 122) || ch === 95) k++;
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

/** Max-7-char tail check for partial `<think>` / `</think>` prefix across chunk boundaries. */
function trailingThinkPrefixLen(str: string, tag: string): number {
  const maxCheck = Math.min(str.length, tag.length - 1);
  for (let len = maxCheck; len >= 1; len--) {
    if (str.charCodeAt(str.length - len) === 60 && tag.startsWith(str.slice(str.length - len))) {
      return len;
    }
  }
  return 0;
}

/**
 * Domain-agnostic `O(1)` verb-indexed incremental DSL stream parser.
 * Strips `<think>...</think>` blocks on the fly (even split byte-by-byte across chunks)
 * and emits `begin` / `delta` / `ready` / `cancelled`.
 */
export class PrefixVerbStreamParser<TAction, TPreview = unknown> {
  private readonly verbs = new Map<string, CoreVerbSpec<TAction, any, TPreview, any>>();
  private lineBuf = "";
  private openTagHoldBuf = "";
  private thinkBuf = "";
  private activeId: string | null = null;
  private emittedDeltaLen = 0;
  private insideThink = false;
  private seq = 0;
  private readonly idPrefix: string;

  constructor(idPrefix = "act") {
    this.idPrefix = idPrefix;
  }

  /** Creates an isolated stream parser sharing the registered verb lookup table (for concurrent `emitDsl`). */
  fork(idPrefix: string): PrefixVerbStreamParser<TAction, TPreview> {
    const child = new PrefixVerbStreamParser<TAction, TPreview>(idPrefix);
    for (const [k, v] of this.verbs.entries()) {
      child.verbs.set(k, v);
    }
    return child;
  }

  registerVerb(spec: CoreVerbSpec<TAction, any, TPreview, any>): void {
    const primary = spec.verb.trim().toLowerCase();
    this.verbs.set(primary, spec);
    if (spec.aliases) {
      for (const alias of spec.aliases) {
        this.verbs.set(alias.trim().toLowerCase(), spec);
      }
    }
  }

  clearVerbs(): void {
    this.verbs.clear();
  }

  get hasPendingLine(): boolean {
    return this.insideThink || this.openTagHoldBuf.length > 0 || this.lineBuf.trim().length > 0;
  }

  parseLine(
    rawLine: string
  ): {
    spec: CoreVerbSpec<TAction, any, TPreview, any>;
    action: TAction;
    params?: unknown;
    preview?: TPreview;
  } | null {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.charCodeAt(0) === 35) return null; // '#' comment
    const { verbLower, rawArgs } = splitVerbHead(trimmed, this.verbs);
    const spec = this.verbs.get(verbLower);
    if (!spec) return null;
    const parsed = spec.parse(rawArgs, rawLine);
    if (!parsed) return null;
    return { spec, ...parsed };
  }

  feed(
    chunk: string,
    epoch: number
  ): Array<{
    update: StreamActionUpdate<TAction, TPreview>;
    spec?: CoreVerbSpec<TAction, any, TPreview, any>;
    params?: unknown;
  }> {
    const out: Array<{
      update: StreamActionUpdate<TAction, any>;
      spec?: CoreVerbSpec<TAction, any, TPreview, any>;
      params?: unknown;
    }> = [];
    if (!chunk) return out;

    let rem = this.openTagHoldBuf ? this.openTagHoldBuf + chunk : chunk;
    this.openTagHoldBuf = "";
    while (rem.length > 0) {
      if (this.insideThink) {
        const combined = this.thinkBuf ? this.thinkBuf + rem : rem;
        const closeIdx = combined.indexOf("</think>");
        if (closeIdx === -1) {
          const holdLen = trailingThinkPrefixLen(combined, "</think>");
          this.thinkBuf = holdLen > 0 ? combined.slice(combined.length - holdLen) : "";
          return out;
        }
        this.thinkBuf = "";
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
        const holdLen = trailingThinkPrefixLen(rem, "<think>");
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
  ): Array<{
    update: StreamActionUpdate<TAction, TPreview>;
    spec?: CoreVerbSpec<TAction, any, TPreview, any>;
    params?: unknown;
  }> {
    const out: Array<{
      update: StreamActionUpdate<TAction, TPreview>;
      spec?: CoreVerbSpec<TAction, any, TPreview, any>;
      params?: unknown;
    }> = [];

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
      const pre = this.trySpeculative(epoch, true);
      if (pre) out.push(...pre);
      const raw = this.lineBuf;
      const trimmed = raw.trim();
      const id = this.activeId ?? `${this.idPrefix}_${++this.seq}`;
      const parsed = trimmed ? this.parseLine(raw) : null;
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
      this.lineBuf = "";
      this.activeId = null;
      this.emittedDeltaLen = 0;
      cursor = nlIdx + 1;
    }

    if (this.lineBuf.length > 0) {
      const specUpdates = this.trySpeculative(epoch, false);
      if (specUpdates) out.push(...specUpdates);
    }
    return out;
  }

  private trySpeculative(
    epoch: number,
    isFinalizing = false
  ): Array<{
    update: StreamActionUpdate<TAction, TPreview>;
    spec?: CoreVerbSpec<TAction, any, TPreview, any>;
  }> | null {
    const leading = this.lineBuf.trimStart();
    if (leading.length < 2) return null;
    const { verbLower, rawArgs } = splitVerbHead(leading, this.verbs);
    if (!rawArgs && !leading.endsWith(" ")) return null;
    const spec = this.verbs.get(verbLower);
    if (!spec) return null;

    if (spec.streamingDelta) {
      const out: Array<{
        update: StreamActionUpdate<TAction, TPreview>;
        spec?: CoreVerbSpec<TAction, any, TPreview, any>;
      }> = [];
      if (!this.activeId) {
        this.activeId = `${this.idPrefix}_${++this.seq}`;
        out.push({ update: { id: this.activeId, op: "begin", epoch }, spec });
      }
      let safeLen = rawArgs.length;
      if (!isFinalizing && safeLen > 0) {
        if (rawArgs.charCodeAt(safeLen - 1) === 13) {
          safeLen -= 1;
        }
        if (safeLen > 0) {
          const tailCode = rawArgs.charCodeAt(safeLen - 1);
          if (tailCode >= 0xd800 && tailCode <= 0xdbff) {
            safeLen -= 1;
          }
        }
      }
      if (safeLen > this.emittedDeltaLen) {
        const delta = rawArgs.slice(this.emittedDeltaLen, safeLen);
        this.emittedDeltaLen = safeLen;
        out.push({ update: { id: this.activeId, op: "delta", epoch, delta }, spec });
      }
      return out.length > 0 ? out : null;
    }

    if (!this.activeId && spec.preview && rawArgs) {
      const pt = spec.preview(rawArgs);
      if (pt !== null && pt !== undefined) {
        this.activeId = `${this.idPrefix}_${++this.seq}`;
        return [{ update: { id: this.activeId, op: "begin", epoch, preview: pt }, spec }];
      }
    }
    return null;
  }

  flush(epoch: number) {
    if (this.openTagHoldBuf) {
      this.lineBuf += this.openTagHoldBuf;
      this.openTagHoldBuf = "";
    }
    this.thinkBuf = "";
    this.insideThink = false;
    return this.lineBuf.trim() ? this.consumeClean("\n", epoch) : [];
  }

  cancelInFlight(reason: string, epoch: number): StreamActionUpdate<TAction, TPreview>[] {
    const out: StreamActionUpdate<TAction, TPreview>[] = [];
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
    this.activeId = null;
    this.emittedDeltaLen = 0;
    this.insideThink = false;
    return out;
  }
}
