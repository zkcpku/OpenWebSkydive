import {
  PrefixVerbStreamParser,
  type CoreVerbSpec,
  type ParsedStreamEntry,
  type VerbExecutionKind,
  type VerbTier,
} from "@openskydive/duplex-core";
import type {
  ClientCapabilityFlags,
  CommandStreamUpdate,
  CoordinateSpace,
  CursorSpeedPreset,
  DslCommand,
  InputScope,
  Point2D,
  TypographyStyle,
} from "./events.js";

const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder();

export interface CustomVerbParseHelpers {
  ctx: DslParseContext;
  mapCoord: (rawX: number, rawY: number) => Point2D;
  parsePair: (token: string, isRelative?: boolean) => Point2D | null;
}

export interface CustomVerbDefinition<TParams extends object = Record<string, unknown>> {
  /** Single-token or dot-namespaced verb keyword (e.g. `pin`, `shop.compare`). */
  verb: string;
  /** Optional 1-token harmonic short-verb aliases (e.g. `["p"]`). */
  aliases?: readonly string[];
  /** Visibility tier (`"standard"` default, `"pinned"`, or `"deferred"`). */
  tier?: VerbTier;
  /** Execution class (`"effect"` default when `execute` is present, else `"actuate"`). */
  executionKind?: VerbExecutionKind;
  /** Optional required client capability flag (`"canvases" | "ink" | "inspect"`). */
  capability?: keyof ClientCapabilityFlags;
  /** Compact 1-line DSL syntax injected into the system prompt (6-12 tokens). */
  syntax: string;
  /** Optional 1-sentence usage rule for the model. */
  guideline?: string;
  /** Optional EBNF rule body (e.g. `"pin " coord " : " [^\\n]+`). */
  ebnfRule?: string;
  /** Causal input scope for conflict NACKs (default: `"passive"`). */
  scope?: InputScope;
  /** Fast synchronous argument parser (`< 0.05 ms`). */
  parse: (
    rawArgs: string,
    helpers: CustomVerbParseHelpers
  ) => { params: TParams; previewTarget?: Point2D } | null;
  /** Optional speculative pre-newline preview target (`begin` stage before `\n` arrives). */
  preview?: (
    partialArgs: string,
    helpers: Pick<CustomVerbParseHelpers, "ctx" | "mapCoord">
  ) => Point2D | null;
}

export interface BuiltinBrowserVerbMeta {
  verb: string;
  commandKind: Exclude<DslCommand["kind"], "custom">;
  aliases: readonly string[];
  tier: VerbTier;
  executionKind: VerbExecutionKind;
  scope: InputScope;
  capability?: keyof ClientCapabilityFlags;
  ebnfTerm: string;
}

/**
 * Single declarative metadata table for all 34 built-in Skydive Browser DSL verbs.
 * Drives `DuplexKernelEngine` verb registration, Composable `VerbMask`, `ClientCapabilityFlags`,
 * `SKYDIVE_DSL_EBNF_GRAMMAR` rule pruning, and `StreamingDslParser` dispatch with zero drift.
 */
export const BUILTIN_BROWSER_VERBS: ReadonlyArray<BuiltinBrowserVerbMeta> = [
  // Pointer & Mouse (5)
  { verb: "move", commandKind: "move", aliases: ["m"], tier: "standard", executionKind: "actuate", scope: "pointer", ebnfTerm: "move_cmd" },
  { verb: "click", commandKind: "click", aliases: ["c", "tap", "double_click", "dc", "triple_click"], tier: "standard", executionKind: "actuate", scope: "mouseButton", ebnfTerm: "click_cmd" },
  { verb: "drag", commandKind: "drag", aliases: [], tier: "standard", executionKind: "actuate", scope: "mouseButton", ebnfTerm: "drag_cmd" },
  { verb: "angle", commandKind: "angle", aliases: [], tier: "standard", executionKind: "actuate", scope: "pointer", ebnfTerm: "angle_cmd" },
  { verb: "scroll", commandKind: "scroll", aliases: ["s"], tier: "standard", executionKind: "actuate", scope: "pointer", ebnfTerm: "scroll_cmd" },

  // Holds & Keyboard (6)
  { verb: "hold", commandKind: "hold", aliases: [], tier: "standard", executionKind: "actuate", scope: "keyboard", ebnfTerm: "hold_cmd" },
  { verb: "release", commandKind: "release", aliases: [], tier: "pinned", executionKind: "actuate", scope: "passive", ebnfTerm: "release_cmd" },
  { verb: "text", commandKind: "text", aliases: ["t"], tier: "standard", executionKind: "actuate", scope: "keyboard", ebnfTerm: "text_cmd" },
  { verb: "press", commandKind: "press", aliases: ["k"], tier: "standard", executionKind: "actuate", scope: "keyboard", ebnfTerm: "press_cmd" },
  { verb: "hotkey", commandKind: "hotkey", aliases: [], tier: "standard", executionKind: "actuate", scope: "keyboard", ebnfTerm: "hotkey_cmd" },
  { verb: "select", commandKind: "select", aliases: [], tier: "standard", executionKind: "actuate", scope: "mouseButton", ebnfTerm: "select_cmd" },

  // Navigation, Sync & Client Gates/Probes (8)
  { verb: "goto", commandKind: "goto", aliases: [], tier: "standard", executionKind: "actuate", scope: "navigation", ebnfTerm: "nav_cmd" },
  { verb: "back", commandKind: "back", aliases: [], tier: "standard", executionKind: "actuate", scope: "navigation", ebnfTerm: "nav_cmd" },
  { verb: "peek", commandKind: "peek", aliases: [], tier: "standard", executionKind: "actuate", scope: "passive", ebnfTerm: "nav_cmd" },
  { verb: "confirm", commandKind: "confirm", aliases: [], tier: "pinned", executionKind: "gate_or_probe", scope: "mouseButton", ebnfTerm: "confirm_cmd" },
  { verb: "confirm.cancel", commandKind: "confirm_cancel", aliases: [], tier: "pinned", executionKind: "actuate", scope: "passive", ebnfTerm: "confirm_cmd" },
  { verb: "sleep", commandKind: "sleep", aliases: [], tier: "standard", executionKind: "actuate", scope: "passive", ebnfTerm: "sync_cmd" },
  { verb: "wait", commandKind: "wait", aliases: [], tier: "standard", executionKind: "actuate", scope: "passive", ebnfTerm: "sync_cmd" },
  { verb: "inspect", commandKind: "inspect", aliases: [], tier: "standard", executionKind: "gate_or_probe", scope: "passive", capability: "inspect", ebnfTerm: '"inspect"' },

  // Liquid Glass Canvases & Raster Ink (8)
  { verb: "platter", commandKind: "platter", aliases: ["draw"], tier: "standard", executionKind: "actuate", scope: "drawing", capability: "canvases", ebnfTerm: "canvas_cmd" },
  { verb: "box", commandKind: "box", aliases: ["rect", "fill", "draw"], tier: "standard", executionKind: "actuate", scope: "drawing", capability: "canvases", ebnfTerm: "canvas_cmd" },
  { verb: "circle", commandKind: "circle", aliases: ["draw"], tier: "standard", executionKind: "actuate", scope: "drawing", capability: "canvases", ebnfTerm: "canvas_cmd" },
  { verb: "arc", commandKind: "arc", aliases: ["draw"], tier: "standard", executionKind: "actuate", scope: "drawing", capability: "canvases", ebnfTerm: "canvas_cmd" },
  { verb: "line", commandKind: "line", aliases: ["polyline", "draw"], tier: "standard", executionKind: "actuate", scope: "drawing", capability: "canvases", ebnfTerm: "canvas_cmd" },
  { verb: "label", commandKind: "label", aliases: ["draw"], tier: "standard", executionKind: "actuate", scope: "drawing", capability: "canvases", ebnfTerm: "canvas_cmd" },
  { verb: "ink", commandKind: "ink", aliases: ["pen", "pen2", "pen3", "pen4", "pen5", "pen6", "pen7", "bg", "eraser", "text1", "draw"], tier: "standard", executionKind: "actuate", scope: "drawing", capability: "ink", ebnfTerm: "ink_cmd" },
  { verb: "clear", commandKind: "clear", aliases: ["annotations.clear", "draw"], tier: "standard", executionKind: "actuate", scope: "drawing", ebnfTerm: '"clear"' },

  // Host Session / VFS / Timeline / Speech Effects (5 families -> 8 verbs total = 34)
  { verb: "task", commandKind: "task", aliases: ["task.request", "task.title", "task.activate", "task.queue", "task.finish", "task.dismiss"], tier: "standard", executionKind: "effect", scope: "passive", ebnfTerm: "task_cmd" },
  { verb: "vfs", commandKind: "vfs", aliases: ["vfs.write", "vfs.append", "vfs.read", "vfs.list", "vfs.search"], tier: "standard", executionKind: "effect", scope: "passive", ebnfTerm: "vfs_cmd" },
  { verb: "vfs.patch", commandKind: "vfs_patch", aliases: ["vfs_patch"], tier: "standard", executionKind: "effect", scope: "passive", ebnfTerm: "patch_block" },
  { verb: "context", commandKind: "context", aliases: ["context.remaining", "context.new", "newcontext"], tier: "standard", executionKind: "effect", scope: "passive", ebnfTerm: "ctx_cmd" },
  { verb: "history", commandKind: "history", aliases: ["history.windows", "history.items"], tier: "standard", executionKind: "effect", scope: "passive", ebnfTerm: "hist_cmd" },
  { verb: "say", commandKind: "say", aliases: [], tier: "standard", executionKind: "effect", scope: "passive", ebnfTerm: "say_cmd" },
  { verb: "idle", commandKind: "idle", aliases: [".", "<idle>"], tier: "pinned", executionKind: "effect", scope: "passive", ebnfTerm: '"idle"' },
  { verb: "stop", commandKind: "stop", aliases: ["hangup"], tier: "pinned", executionKind: "effect", scope: "passive", ebnfTerm: "stop_cmd" },
] as const;

const BUILTIN_META_BY_KIND = new Map<string, BuiltinBrowserVerbMeta>();
for (const entry of BUILTIN_BROWSER_VERBS) {
  if (!BUILTIN_META_BY_KIND.has(entry.commandKind)) {
    BUILTIN_META_BY_KIND.set(entry.commandKind, entry);
  }
}

export function getBuiltinBrowserVerbForCommand(cmd: DslCommand): BuiltinBrowserVerbMeta | undefined {
  if (cmd.kind === "custom") return undefined;
  return BUILTIN_META_BY_KIND.get(cmd.kind);
}

export interface DslParseContext {
  coordSpace?: CoordinateSpace;
  viewportWidth?: number;
  viewportHeight?: number;
  customVerbs?: ReadonlyMap<string, CustomVerbDefinition<any>>;
}

const VALID_STYLES = new Set<TypographyStyle>([
  "largetitle",
  "title1",
  "title2",
  "title3",
  "headline",
  "body",
  "callout",
  "subheadline",
  "footnote",
  "caption1",
  "caption2",
]);

const PEN_WIDTH_MAP: Record<number, number> = {
  1: 3.2,
  2: 2.0,
  3: 4.5,
  4: 6.0,
  5: 7.5,
  6: 9.0,
  7: 11.0,
};

/**
 * Logarithmic Fitts-law pointer speed calibration:
 * - `deliberate`: 2,600 pt/s
 * - `balanced`: 5,200 pt/s
 * - `fast` or explicit rate > 5,200 pt/s: 0 ms immediate teleport.
 */
export function computePointerMoveDurationMs(
  distancePx: number,
  explicitSpeed?: number,
  preset: CursorSpeedPreset = "balanced"
): number {
  if (distancePx <= 1) return 0;
  if (preset === "fast") return 0;
  if (explicitSpeed !== undefined) {
    if (explicitSpeed > 5200) return 0;
    const clamped = Math.max(1, explicitSpeed);
    return Math.round((distancePx / clamped) * 1000);
  }
  const baseSpeed = preset === "deliberate" ? 2600 : 5200;
  const refMs = (600 / baseSpeed) * 1000;
  const scaled = refMs * (Math.log2(1 + distancePx / 75) / Math.log2(1 + 600 / 75));
  return Math.max(12, Math.min(320, Math.round(scaled)));
}

export function mapDslCoord(rawX: number, rawY: number, ctx: DslParseContext): Point2D {
  if (ctx.coordSpace === "norm1000" && ctx.viewportWidth && ctx.viewportHeight) {
    return {
      x: Math.round((rawX / 1000) * ctx.viewportWidth),
      y: Math.round((rawY / 1000) * ctx.viewportHeight),
    };
  }
  return { x: Math.round(rawX), y: Math.round(rawY) };
}

export function parseDslCoordPair(
  token: string,
  ctx: DslParseContext,
  isRelative = false
): Point2D | null {
  const pair = scanFastCoordPair(token, 0);
  if (!pair) return null;
  for (let i = pair.endIdx; i < token.length; i++) {
    const c = token.charCodeAt(i);
    if (c !== 32 && c !== 9 && c !== 10 && c !== 13) return null;
  }
  if (isRelative) {
    return { x: Math.round(pair.x), y: Math.round(pair.y) };
  }
  return mapDslCoord(pair.x, pair.y, ctx);
}

function truncateUtf8(str: string, maxBytes: number): string {
  if (str.length * 3 <= maxBytes) return str;
  const bytes = UTF8_ENCODER.encode(str);
  return bytes.byteLength <= maxBytes ? str : UTF8_DECODER.decode(bytes.subarray(0, maxBytes));
}

/**
 * Fast-path normalizer: skips regex completely on clean lines, only normalizing
 * markdown list prefixes (`- click 320,180`) or function-call slips (`click(320, 180)`).
 */
function normalizeCandidateLine(rawLine: string): string {
  const s = rawLine.trim();
  if (!s) return "";
  const c0 = s.charCodeAt(0);
  let out = s;
  // '-', '*', or '0'..'9' list prefix
  if (c0 === 45 || c0 === 42 || (c0 >= 48 && c0 <= 57)) {
    out = out.replace(
      /^(?:[-*]|\d+\.)\s+(?=[a-zA-Z_][\w.]*)/,
      ""
    );
  }
  const parenIdx = out.indexOf("(");
  if (parenIdx > 0 && out.endsWith(")")) {
    const spaceIdx = out.indexOf(" ");
    if (spaceIdx === -1 || parenIdx < spaceIdx + 2) {
      const fnCall = out.match(/^(move|click|double_click|triple_click|scroll)\s*\(\s*([^)]+)\s*\)$/i);
      if (fnCall) {
        return `${fnCall[1]} ${fnCall[2].replace(/\s*,\s*/g, ",")}`;
      }
    }
  }
  return out;
}

function isSignOrDigit(code: number): boolean {
  return code === 43 || code === 45 || (code >= 48 && code <= 57);
}

/**
 * Zero-regex ASCII number scanner (`[+-]?\d+(?:\.\d+)?`) for sub-microsecond hot paths.
 */
function scanFastNumber(
  str: string,
  startIdx: number
): { value: number; hasSign: boolean; hasPlus: boolean; isInt: boolean; endIdx: number } | null {
  const len = str.length;
  let i = startIdx;
  while (i < len && (str.charCodeAt(i) === 32 || str.charCodeAt(i) === 9)) i++;
  if (i >= len) return null;

  let hasSign = false;
  let hasPlus = false;
  let sign = 1;
  const first = str.charCodeAt(i);
  if (first === 43 || first === 45) {
    hasSign = true;
    if (first === 43) hasPlus = true;
    else sign = -1;
    i++;
  }
  if (i >= len) return null;

  let intPart = 0;
  let digits = 0;
  while (i < len) {
    const c = str.charCodeAt(i);
    if (c >= 48 && c <= 57) {
      intPart = intPart * 10 + (c - 48);
      digits++;
      i++;
    } else {
      break;
    }
  }
  if (digits === 0) return null;

  let value = intPart;
  let isInt = true;
  if (i < len && str.charCodeAt(i) === 46) {
    isInt = false;
    i++;
    let frac = 0;
    let scale = 1;
    let fracDigits = 0;
    while (i < len) {
      const c = str.charCodeAt(i);
      if (c >= 48 && c <= 57) {
        frac = frac * 10 + (c - 48);
        scale *= 10;
        fracDigits++;
        i++;
      } else {
        break;
      }
    }
    if (fracDigits === 0) return null;
    value += frac / scale;
  }

  return { value: sign * value, hasSign, hasPlus, isInt, endIdx: i };
}

function scanFastCoordPair(
  str: string,
  startIdx = 0
): { x: number; y: number; hasSign: boolean; hasPlus: boolean; endIdx: number } | null {
  const first = scanFastNumber(str, startIdx);
  if (!first) return null;
  const len = str.length;
  let i = first.endIdx;
  while (i < len && (str.charCodeAt(i) === 32 || str.charCodeAt(i) === 9)) i++;
  if (i >= len || str.charCodeAt(i) !== 44) return null; // ','
  const second = scanFastNumber(str, i + 1);
  if (!second) return null;
  return {
    x: first.value,
    y: second.value,
    hasSign: first.hasSign || second.hasSign,
    hasPlus: first.hasPlus || second.hasPlus,
    endIdx: second.endIdx,
  };
}

function scanFastQuadCoords(
  str: string,
  startIdx = 0
): { x1: number; y1: number; x2: number; y2: number; endIdx: number } | null {
  const first = scanFastCoordPair(str, startIdx);
  if (!first || first.hasPlus) return null;
  const len = str.length;
  let i = first.endIdx;
  let sepSeen = false;
  while (i < len && (str.charCodeAt(i) === 32 || str.charCodeAt(i) === 9)) {
    sepSeen = true;
    i++;
  }
  if (i < len && str.charCodeAt(i) === 44) {
    sepSeen = true;
    i++;
  }
  if (!sepSeen) return null;
  const second = scanFastCoordPair(str, i);
  if (!second || second.hasPlus) return null;
  return {
    x1: first.x,
    y1: first.y,
    x2: second.x,
    y2: second.y,
    endIdx: second.endIdx,
  };
}

function hasAsciiWhitespace(str: string): boolean {
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    if (c === 32 || c === 9 || c === 10 || c === 13) return true;
  }
  return false;
}

function isHexColorToken(tok: string): boolean {
  const len = tok.length;
  if (len < 4 || len > 9 || tok.charCodeAt(0) !== 35) return false;
  for (let i = 1; i < len; i++) {
    const c = tok.charCodeAt(i);
    const ok =
      (c >= 48 && c <= 57) ||
      (c >= 65 && c <= 70) ||
      (c >= 97 && c <= 102);
    if (!ok) return false;
  }
  return true;
}

function isAlphaWord(tok: string): boolean {
  if (tok.length === 0) return false;
  for (let i = 0; i < tok.length; i++) {
    const c = tok.charCodeAt(i) | 32;
    if (c < 97 || c > 122) return false;
  }
  return true;
}

function isColorToken(tok: string): boolean {
  return isHexColorToken(tok) || isAlphaWord(tok);
}

function isIdentToken(tok: string): boolean {
  if (tok.length === 0) return false;
  for (let i = 0; i < tok.length; i++) {
    const c = tok.charCodeAt(i);
    const ok =
      (c >= 48 && c <= 57) ||
      (c >= 65 && c <= 90) ||
      (c >= 97 && c <= 122) ||
      c === 95 ||
      c === 45;
    if (!ok) return false;
  }
  return true;
}

function splitWhitespaceTokens(str: string): string[] {
  const out: string[] = [];
  const len = str.length;
  let i = 0;
  while (i < len) {
    while (i < len && (str.charCodeAt(i) === 32 || str.charCodeAt(i) === 9)) i++;
    if (i >= len) break;
    const start = i;
    while (i < len && str.charCodeAt(i) !== 32 && str.charCodeAt(i) !== 9) i++;
    out.push(str.slice(start, i));
  }
  return out;
}

const BUILTIN_EXACT_VERBS = new Set<string>([
  "idle",
  "<idle>",
  ".",
  "inspect",
  "clear",
  "annotations.clear",
  "back",
  "confirm.cancel",
  "hangup",
  "stop",
  "release",
  "hold",
  "move",
  "m",
  "angle",
  "click",
  "c",
  "tap",
  "double_click",
  "dc",
  "triple_click",
  "drag",
  "scroll",
  "s",
  "text",
  "t",
  "press",
  "k",
  "hotkey",
  "select",
  "goto",
  "peek",
  "confirm",
  "sleep",
  "wait",
  "platter",
  "box",
  "rect",
  "fill",
  "circle",
  "arc",
  "line",
  "polyline",
  "label",
  "text1",
  "ink",
  "pen",
  "pen2",
  "pen3",
  "pen4",
  "pen5",
  "pen6",
  "pen7",
  "bg",
  "eraser",
  "task",
  "task.request",
  "task.title",
  "task.activate",
  "task.queue",
  "task.finish",
  "task.dismiss",
  "vfs.search",
  "vfs.write",
  "vfs.append",
  "vfs.read",
  "vfs.list",
  "context.remaining",
  "context.new",
  "newcontext",
  "history.windows",
  "history.items",
  "say",
]);

const SPACELESS_COORD_BUILTIN_VERBS = new Set<string>([
  "m",
  "move",
  "c",
  "click",
  "tap",
  "dc",
  "double_click",
  "triple_click",
  "s",
  "scroll",
  "angle",
  "sleep",
  "wait",
  "peek",
]);

const INK_NON_COLOR_KEYWORDS = new Set<string>(["on", "off", "move", "down", "up", "color"]);

/**
 * Extracts the leading DSL verb keyword in O(verb_length) character scan
 * without running full-line regular expressions, handling compact fused forms
 * (`move512,384`, `m512,384`, `c420,310`, `tap420,310`, `dc300,200`, `s-240`,
 * `pin320,480 : note`, `say:hello`) while preserving digit-suffixed verbs (`pen2`..`pen7`, `text1`).
 */
export function extractVerbAndArgs(
  trimmed: string,
  customVerbs?: ReadonlyMap<string, CustomVerbDefinition<any>>
): { verbLower: string; rawArgs: string } {
  const len = trimmed.length;
  let end = 0;
  let hasUpper = false;
  while (end < len) {
    const code = trimmed.charCodeAt(end);
    // Delimit at space (32), tab (9), or colon ':' (58)
    if (code === 32 || code === 9 || code === 58) break;
    if (code >= 65 && code <= 90) hasUpper = true;
    end++;
  }

  const verbRaw = end === len ? trimmed : trimmed.slice(0, end);
  const verbLower = hasUpper ? verbRaw.toLowerCase() : verbRaw;

  if (!customVerbs?.has(verbLower) && !BUILTIN_EXACT_VERBS.has(verbLower)) {
    let k = 0;
    while (k < end) {
      const ch = verbLower.charCodeAt(k);
      if ((ch >= 97 && ch <= 122) || ch === 95) k++;
      else break;
    }
    if (k > 0 && k < end && isSignOrDigit(trimmed.charCodeAt(k))) {
      const alphaVerb = verbLower.slice(0, k);
      if (customVerbs?.has(alphaVerb) || SPACELESS_COORD_BUILTIN_VERBS.has(alphaVerb)) {
        return {
          verbLower: alphaVerb,
          rawArgs: trimmed.slice(k),
        };
      }
    }
  }

  if (end === len) {
    return { verbLower, rawArgs: "" };
  }
  let argStart = end;
  while (argStart < len) {
    const code = trimmed.charCodeAt(argStart);
    if (code === 32 || code === 9) argStart++;
    else break;
  }
  return { verbLower, rawArgs: trimmed.slice(argStart) };
}

function parseInkCommand(rawTool: string, tail: string, ctx: DslParseContext): DslCommand | null {
  if (!tail) return null;
  const tool: "pen" | "bg" | "eraser" =
    rawTool === "bg" ? "bg" : rawTool === "eraser" ? "eraser" : "pen";
  const penVariant = rawTool.startsWith("pen") ? Number(rawTool.slice(3) || "1") : 1;
  const penWidth = tool === "bg" ? 18 : PEN_WIDTH_MAP[penVariant] ?? 3.2;

  const points: Point2D[] = [];
  let restTail = tail;
  const quad = scanFastQuadCoords(tail, 0);
  if (quad) {
    let commas = 0;
    for (let i = 0; i < quad.endIdx; i++) {
      if (tail.charCodeAt(i) === 44) commas++;
    }
    if (commas === 3) {
      points.push(mapDslCoord(quad.x1, quad.y1, ctx), mapDslCoord(quad.x2, quad.y2, ctx));
      restTail = tail.slice(quad.endIdx);
    }
  }

  const tokens = splitWhitespaceTokens(restTail);
  let color = tool === "bg" ? "#facc15" : "#f43f5e";
  let speedMultiplier = 4;
  for (const tok of tokens) {
    if (tok.charCodeAt(0) === 64) {
      speedMultiplier = Math.max(1, Math.min(10000, Number(tok.slice(1)) || 4));
    } else {
      const pt = parseDslCoordPair(tok, ctx);
      if (pt) {
        points.push(pt);
      } else if (isColorToken(tok) && !INK_NON_COLOR_KEYWORDS.has(tok.toLowerCase())) {
        color = tok;
      }
    }
  }
  if (points.length > 0 || tool === "eraser") {
    return { kind: "ink", tool, points, color, penWidth, speedMultiplier, scope: "drawing" };
  }
  return null;
}

/**
 * O(1) verb-indexed parser for Skydive's 34 built-in DSL commands plus
 * runtime-registered `CustomVerbDefinition` extensions.
 */
export function parseDslLine(rawLine: string, ctx: DslParseContext = {}): DslCommand | null {
  if (!rawLine) return null;
  const trimmed = normalizeCandidateLine(rawLine);
  if (!trimmed) return null;
  const c0 = trimmed.charCodeAt(0);
  // '#', '//', or '```'
  if (
    c0 === 35 ||
    (c0 === 47 && trimmed.charCodeAt(1) === 47) ||
    (c0 === 96 && trimmed.startsWith("```"))
  ) {
    return null;
  }

  const { verbLower, rawArgs } = extractVerbAndArgs(trimmed, ctx.customVerbs);
  return parseDslVerbByToken(verbLower, rawArgs, rawLine, ctx);
}

/**
 * Direct O(1) verb-token dispatcher invoked by `StreamingDslParser` once `PrefixVerbStreamParser`
 * has already scanned `(verbLower, rawArgs)`, eliminating redundant prefix rescanning.
 */
export function parseDslVerbByToken(
  verbLower: string,
  rawArgs: string,
  rawLine: string,
  ctx: DslParseContext = {}
): DslCommand | null {
  // 1. Custom Extension Verbs take precedence (enabling both new verbs & overrides, like `pi.registerTool`)
  const customSpec = ctx.customVerbs?.get(verbLower);
  if (customSpec) {
    const cleanArgs = rawArgs.startsWith(":") ? rawArgs.slice(1).trimStart() : rawArgs;
    const parsed = customSpec.parse(cleanArgs, {
      ctx,
      mapCoord: (x, y) => mapDslCoord(x, y, ctx),
      parsePair: (tok, rel) => parseDslCoordPair(tok, ctx, rel),
    });
    if (!parsed) return null;
    return {
      kind: "custom",
      verb: customSpec.verb,
      rawArgs: cleanArgs,
      params: parsed.params,
      previewTarget: parsed.previewTarget,
      scope: customSpec.scope ?? "passive",
    };
  }

  // 2. O(1) Built-in Verb Switch Dispatch (including 1-token harmonic short-verbs)
  switch (verbLower) {
    case "idle":
    case "<idle>":
    case ".":
      return rawArgs ? null : { kind: "idle", scope: "passive" };

    case "inspect":
      if (!rawArgs) return { kind: "inspect", scope: "passive" };
      if (rawArgs.toLowerCase() === "full") return { kind: "inspect", full: true, scope: "passive" };
      return null;

    case "clear":
    case "annotations.clear":
      return rawArgs ? null : { kind: "clear", scope: "drawing" };

    case "back":
      return rawArgs ? null : { kind: "back", scope: "navigation" };

    case "confirm.cancel":
      return rawArgs ? null : { kind: "confirm_cancel", scope: "passive" };

    case "hangup":
      return rawArgs ? null : { kind: "stop", hangup: true, scope: "passive" };

    case "stop":
      return { kind: "stop", summary: rawArgs || undefined, scope: "passive" };

    case "release":
      if (!rawArgs) return { kind: "release", scope: "passive" };
      if (!hasAsciiWhitespace(rawArgs)) return { kind: "release", target: rawArgs, scope: "passive" };
      return null;

    case "hold": {
      if (!rawArgs || hasAsciiWhitespace(rawArgs)) return null;
      const lower = rawArgs.toLowerCase();
      const isMouse = lower === "left" || lower === "right" || lower === "middle";
      return { kind: "hold", target: rawArgs, scope: isMouse ? "mouseButton" : "keyboard" };
    }

    case "move":
    case "m": {
      const pair = scanFastCoordPair(rawArgs, 0);
      if (!pair) return null;
      let speed: number | undefined;
      let restIdx = pair.endIdx;
      while (restIdx < rawArgs.length && rawArgs.charCodeAt(restIdx) === 32) restIdx++;
      if (restIdx < rawArgs.length) {
        const sp = scanFastNumber(rawArgs, restIdx);
        if (!sp || sp.hasSign || sp.endIdx !== rawArgs.length) return null;
        speed = sp.value;
      }
      const pt = pair.hasSign
        ? { x: Math.round(pair.x), y: Math.round(pair.y) }
        : mapDslCoord(pair.x, pair.y, ctx);
      return {
        kind: "move",
        x: pt.x,
        y: pt.y,
        relative: pair.hasSign || undefined,
        speed,
        scope: "pointer",
      };
    }

    case "angle": {
      const n = scanFastNumber(rawArgs, 0);
      if (!n || n.hasPlus || n.endIdx !== rawArgs.length) return null;
      const deg = Math.max(-360, Math.min(360, n.value));
      return { kind: "angle", degrees: deg, scope: "pointer" };
    }

    case "click":
    case "c":
    case "tap":
    case "double_click":
    case "dc":
    case "triple_click": {
      const count: 1 | 2 | 3 =
        verbLower === "triple_click"
          ? 3
          : verbLower === "double_click" || verbLower === "dc"
          ? 2
          : 1;
      if (!rawArgs) {
        return { kind: "click", button: "left", count, scope: "mouseButton" };
      }
      if (isSignOrDigit(rawArgs.charCodeAt(0))) {
        const pair = scanFastCoordPair(rawArgs, 0);
        if (pair && !pair.hasPlus && pair.endIdx === rawArgs.length) {
          const pt = mapDslCoord(pair.x, pair.y, ctx);
          return { kind: "click", button: "left", count, x: pt.x, y: pt.y, scope: "mouseButton" };
        }
        return null;
      }
      const lowerHead = rawArgs.slice(0, 7).toLowerCase();
      let button: "left" | "right" | "middle" | null = null;
      if (lowerHead === "left" || lowerHead.startsWith("left ") || lowerHead.startsWith("left\t")) {
        button = "left";
      } else if (lowerHead === "right" || lowerHead.startsWith("right ") || lowerHead.startsWith("right\t")) {
        button = "right";
      } else if (lowerHead === "middle" || lowerHead.startsWith("middle ") || lowerHead.startsWith("middle\t")) {
        button = "middle";
      }
      if (!button) return null;
      if (rawArgs.length === button.length) {
        return { kind: "click", button, count, scope: "mouseButton" };
      }
      const pair = scanFastCoordPair(rawArgs, button.length);
      if (pair && !pair.hasPlus && pair.endIdx === rawArgs.length) {
        const pt = mapDslCoord(pair.x, pair.y, ctx);
        return { kind: "click", button, count, x: pt.x, y: pt.y, scope: "mouseButton" };
      }
      return null;
    }

    case "drag": {
      if (!rawArgs) return null;
      const quad = scanFastQuadCoords(rawArgs, 0);
      if (quad) {
        let commas = 0;
        for (let i = 0; i < quad.endIdx; i++) {
          if (rawArgs.charCodeAt(i) === 44) commas++;
        }
        if (commas === 3) {
          let speed: number | undefined;
          let i = quad.endIdx;
          while (i < rawArgs.length && (rawArgs.charCodeAt(i) === 32 || rawArgs.charCodeAt(i) === 9)) i++;
          if (i < rawArgs.length) {
            if (rawArgs.charCodeAt(i) !== 64) return null;
            const sp = scanFastNumber(rawArgs, i + 1);
            if (!sp || sp.hasSign || sp.endIdx !== rawArgs.length) return null;
            speed = sp.value;
          }
          const p1 = mapDslCoord(quad.x1, quad.y1, ctx);
          const p2 = mapDslCoord(quad.x2, quad.y2, ctx);
          return { kind: "drag", waypoints: [p1, p2], speed, scope: "mouseButton" };
        }
      }
      const tokens = splitWhitespaceTokens(rawArgs);
      const waypoints: Point2D[] = [];
      let speed: number | undefined;
      for (const tok of tokens) {
        if (tok.charCodeAt(0) === 64) {
          speed = Number(tok.slice(1)) || undefined;
        } else {
          const pt = parseDslCoordPair(tok, ctx);
          if (pt) waypoints.push(pt);
        }
      }
      return waypoints.length >= 2 ? { kind: "drag", waypoints, speed, scope: "mouseButton" } : null;
    }

    case "scroll":
    case "s": {
      if (!rawArgs) return null;
      const parseDirTail = (tail: string, pt: Point2D | null): DslCommand | null => {
        const lower8 = tail.slice(0, 6).toLowerCase();
        let dir: "down" | "up" | "left" | "right" | null = null;
        if (lower8 === "down" || lower8.startsWith("down ") || lower8.startsWith("down\t")) dir = "down";
        else if (lower8 === "up" || lower8.startsWith("up ") || lower8.startsWith("up\t")) dir = "up";
        else if (lower8 === "left" || lower8.startsWith("left ") || lower8.startsWith("left\t")) dir = "left";
        else if (lower8 === "right" || lower8.startsWith("right ") || lower8.startsWith("right\t")) dir = "right";
        if (!dir) return null;
        const restIdx = dir.length;
        let mag = dir === "left" || dir === "right" ? 360 : 520;
        if (restIdx < tail.length) {
          const magScan = scanFastNumber(tail, restIdx);
          if (!magScan || magScan.hasSign || !magScan.isInt || magScan.endIdx !== tail.length) {
            return null;
          }
          mag = Math.max(40, magScan.value);
        }
        return {
          kind: "scroll",
          dy: dir === "down" ? mag : dir === "up" ? -mag : 0,
          dx: dir === "right" ? mag : dir === "left" ? -mag : 0,
          ...(pt ? { x: pt.x, y: pt.y } : {}),
          scope: "pointer",
        };
      };

      if (!isSignOrDigit(rawArgs.charCodeAt(0))) {
        return parseDirTail(rawArgs, null);
      }

      // Fast numeric scroll (`scroll -320`, `s-320`, `scroll 120,-80`) or coord-targeted scroll (`scroll 420,310 down 400`, `scroll 420,310 -320`)
      const firstNum = scanFastNumber(rawArgs, 0);
      if (!firstNum) return null;
      if (firstNum.endIdx === rawArgs.length) {
        return firstNum.hasPlus
          ? null
          : { kind: "scroll", dy: Math.round(firstNum.value), dx: 0, scope: "pointer" };
      }

      const coordPair = scanFastCoordPair(rawArgs, 0);
      if (coordPair) {
        if (coordPair.endIdx === rawArgs.length) {
          // `scroll DY,DX` (requires integer DY,DX without '+')
          if (
            !coordPair.hasPlus &&
            Number.isInteger(coordPair.x) &&
            Number.isInteger(coordPair.y)
          ) {
            return {
              kind: "scroll",
              dy: coordPair.x,
              dx: coordPair.y,
              scope: "pointer",
            };
          }
          return null;
        }
        // Must have whitespace after `X,Y`
        const sep = rawArgs.charCodeAt(coordPair.endIdx);
        if (sep !== 32 && sep !== 9) return null;
        const tail = rawArgs.slice(coordPair.endIdx).trimStart();
        const pt = mapDslCoord(coordPair.x, coordPair.y, ctx);
        const dirCmd = parseDirTail(tail, pt);
        if (dirCmd) return dirCmd;
        const dyScan = scanFastNumber(tail, 0);
        if (!dyScan || dyScan.hasPlus || !dyScan.isInt) return null;
        if (dyScan.endIdx === tail.length) {
          return { kind: "scroll", x: pt.x, y: pt.y, dy: dyScan.value, dx: 0, scope: "pointer" };
        }
        let ci = dyScan.endIdx;
        while (ci < tail.length && (tail.charCodeAt(ci) === 32 || tail.charCodeAt(ci) === 9)) ci++;
        if (ci >= tail.length || tail.charCodeAt(ci) !== 44) return null;
        const dxScan = scanFastNumber(tail, ci + 1);
        if (!dxScan || dxScan.hasPlus || !dxScan.isInt || dxScan.endIdx !== tail.length) return null;
        return {
          kind: "scroll",
          x: pt.x,
          y: pt.y,
          dy: dyScan.value,
          dx: dxScan.value,
          scope: "pointer",
        };
      }
      return null;
    }

    case "text":
    case "t": {
      let endIdx = rawLine.length;
      if (endIdx > 0 && rawLine.charCodeAt(endIdx - 1) === 10) endIdx--;
      if (endIdx > 0 && rawLine.charCodeAt(endIdx - 1) === 13) endIdx--;
      let startIdx = 0;
      while (startIdx < endIdx && (rawLine.charCodeAt(startIdx) === 32 || rawLine.charCodeAt(startIdx) === 9)) {
        startIdx++;
      }
      if (startIdx >= endIdx) return null;
      const c0 = rawLine.charCodeAt(startIdx) | 32;
      if (c0 === 116) {
        const c1 = startIdx + 1 < endIdx ? rawLine.charCodeAt(startIdx + 1) : 0;
        if (c1 === 32 || c1 === 9) {
          const content = rawLine.slice(startIdx + 2, endIdx);
          return content.length > 0 ? { kind: "text", text: content, scope: "keyboard" } : null;
        }
        if (
          startIdx + 4 < endIdx &&
          (c1 | 32) === 101 &&
          (rawLine.charCodeAt(startIdx + 2) | 32) === 120 &&
          (rawLine.charCodeAt(startIdx + 3) | 32) === 116 &&
          (rawLine.charCodeAt(startIdx + 4) === 32 || rawLine.charCodeAt(startIdx + 4) === 9)
        ) {
          const content = rawLine.slice(startIdx + 5, endIdx);
          return content.length > 0 ? { kind: "text", text: content, scope: "keyboard" } : null;
        }
      }
      // Normalized bullet `- text foo` fallback
      return rawArgs ? { kind: "text", text: rawArgs, scope: "keyboard" } : null;
    }

    case "press":
    case "k":
      return rawArgs && !hasAsciiWhitespace(rawArgs)
        ? { kind: "press", key: rawArgs, scope: "keyboard" }
        : null;

    case "hotkey": {
      if (!rawArgs || hasAsciiWhitespace(rawArgs)) return null;
      const keys = rawArgs.split("+").map((k) => k.trim()).filter(Boolean);
      return keys.length > 0 ? { kind: "hotkey", keys, scope: "keyboard" } : null;
    }

    case "select": {
      const pair = scanFastCoordPair(rawArgs, 0);
      if (!pair || pair.hasPlus) return null;
      let i = pair.endIdx;
      while (i < rawArgs.length && (rawArgs.charCodeAt(i) === 32 || rawArgs.charCodeAt(i) === 9)) i++;
      if (i >= rawArgs.length || rawArgs.charCodeAt(i) !== 58) return null;
      const option = rawArgs.slice(i + 1).trim();
      if (!option) return null;
      const pt = mapDslCoord(pair.x, pair.y, ctx);
      return { kind: "select", x: pt.x, y: pt.y, option, scope: "mouseButton" };
    }

    case "goto": {
      if (!rawArgs || hasAsciiWhitespace(rawArgs)) return null;
      const colonIdx = rawArgs.indexOf(":");
      if (colonIdx <= 0 || colonIdx === rawArgs.length - 1) return null;
      const first = rawArgs.charCodeAt(0) | 32;
      if (first < 97 || first > 122) return null;
      for (let i = 1; i < colonIdx; i++) {
        const c = rawArgs.charCodeAt(i);
        const ok =
          (c >= 48 && c <= 57) ||
          (c >= 65 && c <= 90) ||
          (c >= 97 && c <= 122) ||
          c === 43 ||
          c === 45 ||
          c === 46;
        if (!ok) return null;
      }
      return { kind: "goto", url: rawArgs, scope: "navigation" };
    }

    case "peek": {
      const start =
        rawArgs.length > 4 && rawArgs.slice(0, 4).toLowerCase() === "tab#" ? 4 : 0;
      const num = scanFastNumber(rawArgs, start);
      return num && !num.hasSign && num.isInt && num.endIdx === rawArgs.length
        ? { kind: "peek", tabId: num.value, scope: "passive" }
        : null;
    }

    case "confirm": {
      const dur = scanFastNumber(rawArgs, 0);
      if (!dur || dur.hasSign || !dur.isInt || dur.endIdx >= rawArgs.length) return null;
      const sep = rawArgs.charCodeAt(dur.endIdx);
      if (sep !== 32 && sep !== 9) return null;
      const pair = scanFastCoordPair(rawArgs, dur.endIdx + 1);
      if (!pair || pair.hasPlus) return null;
      let i = pair.endIdx;
      while (i < rawArgs.length && (rawArgs.charCodeAt(i) === 32 || rawArgs.charCodeAt(i) === 9)) i++;
      let reason = "Sensitive action requires human approval";
      if (i < rawArgs.length) {
        if (rawArgs.charCodeAt(i) !== 58) return null;
        const trimmedReason = rawArgs.slice(i + 1).trim();
        if (!trimmedReason) return null;
        reason = trimmedReason;
      }
      const pt = mapDslCoord(pair.x, pair.y, ctx);
      return {
        kind: "confirm",
        durationMs: dur.value,
        x: pt.x,
        y: pt.y,
        reason,
        scope: "mouseButton",
      };
    }

    case "sleep": {
      if (!rawArgs) return { kind: "sleep", durationMs: 250, scope: "passive" };
      const num = scanFastNumber(rawArgs, 0);
      return num && !num.hasSign && num.isInt && num.endIdx === rawArgs.length
        ? { kind: "sleep", durationMs: num.value, scope: "passive" }
        : null;
    }

    case "wait": {
      const num = scanFastNumber(rawArgs, 0);
      return num && !num.hasSign && num.endIdx === rawArgs.length
        ? { kind: "wait", monotonicSec: num.value, scope: "passive" }
        : null;
    }

    case "platter": {
      const quad = scanFastQuadCoords(rawArgs, 0);
      if (!quad) return null;
      const p1 = mapDslCoord(quad.x1, quad.y1, ctx);
      const p2 = mapDslCoord(quad.x2, quad.y2, ctx);
      const tokens = splitWhitespaceTokens(rawArgs.slice(quad.endIdx));
      let explicitTint: string | undefined;
      let bareColor: string | undefined;
      let radius = 16;
      let id: string | undefined;
      for (let i = 0; i < tokens.length; i++) {
        const tok = tokens[i];
        const lower = tok.toLowerCase();
        if (lower === "tint" && i + 1 < tokens.length && isColorToken(tokens[i + 1])) {
          explicitTint = tokens[++i];
        } else if (lower === "radius" && i + 1 < tokens.length) {
          const rn = scanFastNumber(tokens[i + 1], 0);
          if (rn && !rn.hasSign && rn.isInt && rn.endIdx === tokens[i + 1].length) {
            radius = rn.value;
            i++;
          }
        } else if (lower === "id" && i + 1 < tokens.length && isIdentToken(tokens[i + 1])) {
          id = tokens[++i];
        } else if (i === 0 && isColorToken(tok)) {
          bareColor = tok;
        }
      }
      return {
        kind: "platter",
        x1: p1.x,
        y1: p1.y,
        x2: p2.x,
        y2: p2.y,
        tint: explicitTint ?? bareColor ?? "#38bdf8",
        radius,
        id,
        scope: "drawing",
      };
    }

    case "box":
    case "rect":
    case "fill": {
      const quad = scanFastQuadCoords(rawArgs, 0);
      if (!quad) return null;
      const p1 = mapDslCoord(quad.x1, quad.y1, ctx);
      const p2 = mapDslCoord(quad.x2, quad.y2, ctx);
      const tokens = splitWhitespaceTokens(rawArgs.slice(quad.endIdx));
      let strokeMatch: string | undefined;
      let fillMatch: string | undefined;
      let bareColor: string | undefined;
      let width = 2;
      let id: string | undefined;
      for (let i = 0; i < tokens.length; i++) {
        const tok = tokens[i];
        const lower = tok.toLowerCase();
        if (lower === "stroke" && i + 1 < tokens.length && isColorToken(tokens[i + 1])) {
          strokeMatch = tokens[++i];
        } else if (lower === "fill" && i + 1 < tokens.length && isColorToken(tokens[i + 1])) {
          fillMatch = tokens[++i];
        } else if (lower === "width" && i + 1 < tokens.length) {
          const wn = scanFastNumber(tokens[i + 1], 0);
          if (wn && !wn.hasSign && wn.isInt && wn.endIdx === tokens[i + 1].length) {
            width = wn.value;
            i++;
          }
        } else if (lower === "id" && i + 1 < tokens.length && isIdentToken(tokens[i + 1])) {
          id = tokens[++i];
        } else if (i === 0 && isColorToken(tok)) {
          bareColor = tok;
        }
      }
      const color = strokeMatch ?? bareColor ?? "#38bdf8";
      return {
        kind: "box",
        x1: p1.x,
        y1: p1.y,
        x2: p2.x,
        y2: p2.y,
        color,
        fillColor: fillMatch ?? (verbLower === "fill" ? color : undefined),
        width,
        id,
        scope: "drawing",
      };
    }

    case "circle": {
      let cursor = 0;
      let leadHex: string | undefined;
      if (rawArgs.charCodeAt(0) === 35) {
        let sp = 0;
        while (sp < rawArgs.length && rawArgs.charCodeAt(sp) !== 32 && rawArgs.charCodeAt(sp) !== 9) sp++;
        const candidate = rawArgs.slice(0, sp);
        if (isHexColorToken(candidate) && sp < rawArgs.length) {
          leadHex = candidate;
          cursor = sp + 1;
        }
      }
      const center = scanFastCoordPair(rawArgs, cursor);
      if (!center || center.hasPlus) return null;
      let restStart = center.endIdx;
      let rawR = 36;
      let hasExplicitR = false;
      if (restStart < rawArgs.length) {
        let ri = restStart;
        let sepSeen = false;
        while (ri < rawArgs.length && (rawArgs.charCodeAt(ri) === 32 || rawArgs.charCodeAt(ri) === 9)) {
          sepSeen = true;
          ri++;
        }
        if (ri < rawArgs.length && rawArgs.charCodeAt(ri) === 44) {
          sepSeen = true;
          ri++;
        }
        if (sepSeen) {
          const rScan = scanFastNumber(rawArgs, ri);
          if (rScan && !rScan.hasSign) {
            rawR = rScan.value;
            hasExplicitR = true;
            restStart = rScan.endIdx;
          }
        }
      }
      const c = mapDslCoord(center.x, center.y, ctx);
      const scaledR =
        hasExplicitR && ctx.coordSpace === "norm1000" && ctx.viewportWidth
          ? Math.max(8, Math.round((rawR / 1000) * ctx.viewportWidth))
          : Math.round(rawR);
      const tokens = splitWhitespaceTokens(rawArgs.slice(restStart));
      let restColor: string | undefined;
      let width = 2;
      let id: string | undefined;
      for (let i = 0; i < tokens.length; i++) {
        const tok = tokens[i];
        const lower = tok.toLowerCase();
        if (lower === "width" && i + 1 < tokens.length) {
          const wn = scanFastNumber(tokens[i + 1], 0);
          if (wn && !wn.hasSign && wn.isInt && wn.endIdx === tokens[i + 1].length) {
            width = wn.value;
            i++;
            continue;
          }
        } else if (lower === "id" && i + 1 < tokens.length && isIdentToken(tokens[i + 1])) {
          id = tokens[++i];
          continue;
        }
        if (!restColor && isColorToken(tok)) {
          restColor = tok;
        }
      }
      const color = leadHex ?? restColor ?? "#38bdf8";
      return { kind: "circle", cx: c.x, cy: c.y, r: scaledR, color, width, id, scope: "drawing" };
    }

    case "arc": {
      const center = scanFastCoordPair(rawArgs, 0);
      if (!center || center.hasPlus) return null;
      const scanNextSepNum = (fromIdx: number, allowNeg: boolean) => {
        let i = fromIdx;
        let sep = false;
        while (i < rawArgs.length && (rawArgs.charCodeAt(i) === 32 || rawArgs.charCodeAt(i) === 9)) {
          sep = true;
          i++;
        }
        if (i < rawArgs.length && rawArgs.charCodeAt(i) === 44) {
          sep = true;
          i++;
        }
        if (!sep) return null;
        const n = scanFastNumber(rawArgs, i);
        if (!n || n.hasPlus || (!allowNeg && n.hasSign)) return null;
        return n;
      };
      const rNum = scanNextSepNum(center.endIdx, false);
      if (!rNum) return null;
      const startNum = scanNextSepNum(rNum.endIdx, true);
      if (!startNum) return null;
      const endNum = scanNextSepNum(startNum.endIdx, true);
      if (!endNum) return null;
      const c = mapDslCoord(center.x, center.y, ctx);
      const scaledR =
        ctx.coordSpace === "norm1000" && ctx.viewportWidth
          ? Math.max(8, Math.round((rNum.value / 1000) * ctx.viewportWidth))
          : Math.round(rNum.value);
      const tokens = splitWhitespaceTokens(rawArgs.slice(endNum.endIdx));
      let color: string | undefined;
      let width = 2;
      let id: string | undefined;
      for (let i = 0; i < tokens.length; i++) {
        const tok = tokens[i];
        const lower = tok.toLowerCase();
        if (lower === "width" && i + 1 < tokens.length) {
          const wn = scanFastNumber(tokens[i + 1], 0);
          if (wn && !wn.hasSign && wn.isInt && wn.endIdx === tokens[i + 1].length) {
            width = wn.value;
            i++;
            continue;
          }
        } else if (lower === "id" && i + 1 < tokens.length && isIdentToken(tokens[i + 1])) {
          id = tokens[++i];
          continue;
        }
        if (!color && isColorToken(tok)) color = tok;
      }
      return {
        kind: "arc",
        cx: c.x,
        cy: c.y,
        r: scaledR,
        startDeg: startNum.value,
        endDeg: endNum.value,
        color: color ?? "#38bdf8",
        width,
        id,
        scope: "drawing",
      };
    }

    case "line":
    case "polyline": {
      if (!rawArgs) return null;
      if (verbLower === "line") {
        const quad = scanFastQuadCoords(rawArgs, 0);
        if (quad) {
          // Only match 4-comma compact form (`line X1,Y1,X2,Y2 [#hex]`) if a comma separated p1 and p2
          const between = rawArgs.slice(0, quad.endIdx);
          let commas = 0;
          for (let i = 0; i < between.length; i++) {
            if (between.charCodeAt(i) === 44) commas++;
          }
          if (commas === 3) {
            const p1 = mapDslCoord(quad.x1, quad.y1, ctx);
            const p2 = mapDslCoord(quad.x2, quad.y2, ctx);
            const tokens = splitWhitespaceTokens(rawArgs.slice(quad.endIdx));
            const color = tokens.find(isColorToken) ?? "#38bdf8";
            return { kind: "line", points: [p1, p2], color, scope: "drawing" };
          }
        }
      }
      const tokens = splitWhitespaceTokens(rawArgs);
      const pts: Point2D[] = [];
      let color = "#38bdf8";
      for (const tok of tokens) {
        const p = parseDslCoordPair(tok, ctx);
        if (p) pts.push(p);
        else if (isColorToken(tok)) color = tok;
      }
      return pts.length >= 2 ? { kind: "line", points: pts, color, scope: "drawing" } : null;
    }

    case "label": {
      const pair = scanFastCoordPair(rawArgs, 0);
      if (!pair || pair.hasPlus) return null;
      const colonIdx = rawArgs.indexOf(":", pair.endIdx);
      if (colonIdx === -1) return null;
      const text = rawArgs.slice(colonIdx + 1).trim();
      if (!text) return null;
      const pt = mapDslCoord(pair.x, pair.y, ctx);
      const modTokens = splitWhitespaceTokens(rawArgs.slice(pair.endIdx, colonIdx));
      let style: TypographyStyle = "callout";
      let emphasized = false;
      let id: string | undefined;
      let hexColor: string | undefined;
      let alphaColor: string | undefined;
      for (let i = 0; i < modTokens.length; i++) {
        const tok = modTokens[i];
        const lower = tok.toLowerCase();
        if (lower === "style" && i + 1 < modTokens.length) {
          const cand = modTokens[++i].toLowerCase() as TypographyStyle;
          if (VALID_STYLES.has(cand)) style = cand;
        } else if (lower === "emphasized") {
          emphasized = true;
        } else if (lower === "id" && i + 1 < modTokens.length && isIdentToken(modTokens[i + 1])) {
          id = modTokens[++i];
        } else if (!hexColor && isHexColorToken(tok)) {
          hexColor = tok;
        } else if (!alphaColor && isAlphaWord(tok) && lower !== style) {
          alphaColor = tok;
        }
      }
      return {
        kind: "label",
        x: pt.x,
        y: pt.y,
        color: hexColor ?? alphaColor ?? "#38bdf8",
        style,
        emphasized: emphasized || undefined,
        id,
        text,
        scope: "drawing",
      };
    }

    case "text1": {
      const colonIdx = rawArgs.indexOf(":");
      if (colonIdx <= 0) return null;
      const text = rawArgs.slice(colonIdx + 1).trim();
      if (!text) return null;
      const head = rawArgs.slice(0, colonIdx).trim();
      let cursor = 0;
      let color = "#facc15";
      if (head.length > 0 && !isSignOrDigit(head.charCodeAt(0))) {
        let sp = 0;
        while (sp < head.length && head.charCodeAt(sp) !== 32 && head.charCodeAt(sp) !== 9) sp++;
        const cand = head.slice(0, sp);
        if (!isColorToken(cand) || sp >= head.length) return null;
        color = cand;
        cursor = sp;
        while (cursor < head.length && (head.charCodeAt(cursor) === 32 || head.charCodeAt(cursor) === 9)) {
          cursor++;
        }
      }
      let pair = scanFastCoordPair(head, cursor);
      let size = 15;
      if (!pair || pair.endIdx !== head.length) {
        const sizeNum = scanFastNumber(head, cursor);
        if (
          !sizeNum ||
          sizeNum.hasSign ||
          !sizeNum.isInt ||
          sizeNum.endIdx >= head.length ||
          (head.charCodeAt(sizeNum.endIdx) !== 32 && head.charCodeAt(sizeNum.endIdx) !== 9)
        ) {
          return null;
        }
        size = sizeNum.value;
        pair = scanFastCoordPair(head, sizeNum.endIdx + 1);
        if (!pair || pair.hasPlus || pair.endIdx !== head.length) return null;
      } else if (pair.hasPlus) {
        return null;
      }
      const pt = mapDslCoord(pair.x, pair.y, ctx);
      const style: TypographyStyle = size >= 22 ? "title2" : size >= 17 ? "headline" : "callout";
      return {
        kind: "label",
        x: pt.x,
        y: pt.y,
        color,
        style,
        emphasized: true,
        text,
        scope: "drawing",
      };
    }

    case "ink":
    case "pen":
    case "pen2":
    case "pen3":
    case "pen4":
    case "pen5":
    case "pen6":
    case "pen7":
    case "bg":
    case "eraser":
      return parseInkCommand(verbLower, rawArgs, ctx);

    case "task": {
      const colonIdx = rawArgs.indexOf(":");
      if (colonIdx <= 0) return null;
      const aliasRaw = rawArgs.slice(0, colonIdx).trim();
      const summaryRaw = rawArgs.slice(colonIdx + 1).trim();
      if (!aliasRaw || !summaryRaw || !isIdentToken(aliasRaw)) return null;
      return {
        kind: "task",
        op: "request",
        alias: aliasRaw.toLowerCase(),
        summary: truncateUtf8(summaryRaw, 512),
        scope: "passive",
      };
    }

    case "task.request":
    case "task.title":
    case "task.activate":
    case "task.queue":
    case "task.finish":
    case "task.dismiss": {
      const op = verbLower.slice(5) as
        | "request"
        | "title"
        | "activate"
        | "queue"
        | "finish"
        | "dismiss";
      const clean = rawArgs.startsWith(":") ? rawArgs.slice(1).trim() : rawArgs;
      if (!clean) {
        return { kind: "task", op, alias: "v1", scope: "passive" };
      }
      const colonIdx = clean.indexOf(":");
      if (colonIdx === -1) {
        if (!isIdentToken(clean)) return null;
        return { kind: "task", op, alias: clean.toLowerCase(), scope: "passive" };
      }
      const aliasPart = clean.slice(0, colonIdx).trim();
      if (aliasPart && !isIdentToken(aliasPart)) return null;
      const rawSummary = clean.slice(colonIdx + 1).trim();
      if (!rawSummary) return null;
      return {
        kind: "task",
        op,
        alias: (aliasPart || "v1").toLowerCase(),
        summary: truncateUtf8(rawSummary, 512),
        scope: "passive",
      };
    }

    case "vfs.search": {
      if (!rawArgs.startsWith("--")) return null;
      const c2 = rawArgs.charCodeAt(2);
      if (c2 !== 32 && c2 !== 9) return null;
      const content = rawArgs.slice(3).trim();
      return content ? { kind: "vfs", op: "search", content, scope: "passive" } : null;
    }

    case "vfs.write":
    case "vfs.append": {
      const colonIdx = rawArgs.indexOf(":");
      if (colonIdx <= 0) return null;
      const pathPart = rawArgs.slice(0, colonIdx).trimEnd();
      if (!pathPart || hasAsciiWhitespace(pathPart)) return null;
      let valStart = colonIdx + 1;
      while (
        valStart < rawArgs.length &&
        (rawArgs.charCodeAt(valStart) === 32 || rawArgs.charCodeAt(valStart) === 9)
      ) {
        valStart++;
      }
      const content = rawArgs.slice(valStart);
      if (!content) return null;
      return {
        kind: "vfs",
        op: verbLower === "vfs.write" ? "write" : "append",
        path: pathPart,
        content,
        scope: "passive",
      };
    }

    case "vfs.read": {
      if (!rawArgs) return null;
      const tokens = splitWhitespaceTokens(rawArgs);
      if (tokens.length !== 1 && tokens.length !== 3) return null;
      if (tokens.length === 1) {
        return { kind: "vfs", op: "read", path: tokens[0], scope: "passive" };
      }
      const off = scanFastNumber(tokens[1], 0);
      const lim = scanFastNumber(tokens[2], 0);
      if (
        !off ||
        off.hasSign ||
        !off.isInt ||
        off.endIdx !== tokens[1].length ||
        !lim ||
        lim.hasSign ||
        !lim.isInt ||
        lim.endIdx !== tokens[2].length
      ) {
        return null;
      }
      return {
        kind: "vfs",
        op: "read",
        path: tokens[0],
        offset: off.value,
        limit: lim.value,
        scope: "passive",
      };
    }

    case "vfs.list":
      return !rawArgs || !hasAsciiWhitespace(rawArgs)
        ? { kind: "vfs", op: "list", path: rawArgs || undefined, scope: "passive" }
        : null;

    case "context.remaining":
      return rawArgs ? null : { kind: "context", op: "remaining", scope: "passive" };

    case "context.new":
    case "newcontext": {
      const summary = (rawArgs.startsWith(":") ? rawArgs.slice(1) : rawArgs).trim() || undefined;
      return { kind: "context", op: "new", summary, scope: "passive" };
    }

    case "history.windows":
      return rawArgs ? null : { kind: "history", op: "windows", scope: "passive" };

    case "history.items": {
      if (!rawArgs) return { kind: "history", op: "items", scope: "passive" };
      const start = rawArgs.charCodeAt(0) === 35 ? 1 : 0;
      const num = scanFastNumber(rawArgs, start);
      return num && !num.hasSign && num.isInt && num.endIdx === rawArgs.length
        ? { kind: "history", op: "items", windowId: num.value, scope: "passive" }
        : null;
    }

    case "say": {
      const text = (rawArgs.startsWith(":") ? rawArgs.slice(1) : rawArgs).trim();
      return text ? { kind: "say", text, scope: "passive" } : null;
    }

    default:
      return null;
  }
}

export interface StreamingDslParserOptions extends DslParseContext {
  idPrefix?: string;
  enableLiveTyping?: boolean;
  enableSpeculativePreviews?: boolean;
  onThinkingDelta?: (delta: string) => void;
}

function isPreNewlineDelimiter(code: number): boolean {
  return code === 32 || code === 9 || code === 58; // ' ', '\t', ':'
}

/**
 * Zero-regex ASCII scanner for pre-newline cursor flight (`move`/`m`, `click`/`c`/`tap`,
 * `double_click`/`dc`, `triple_click`, `confirm`).
 */
function scanBuiltInPreNewlineTarget(
  verbLower: string,
  rawArgs: string,
  ctx: DslParseContext
): Point2D | null {
  if (!rawArgs) return null;

  if (verbLower === "move" || verbLower === "m") {
    const pair = scanFastCoordPair(rawArgs, 0);
    if (
      pair &&
      !pair.hasSign &&
      pair.endIdx < rawArgs.length &&
      isPreNewlineDelimiter(rawArgs.charCodeAt(pair.endIdx))
    ) {
      return mapDslCoord(pair.x, pair.y, ctx);
    }
    return null;
  }

  if (
    verbLower === "click" ||
    verbLower === "c" ||
    verbLower === "tap" ||
    verbLower === "double_click" ||
    verbLower === "dc" ||
    verbLower === "triple_click"
  ) {
    let startIdx = 0;
    if (verbLower === "click" || verbLower === "c" || verbLower === "tap") {
      const lower = rawArgs.slice(0, 7).toLowerCase();
      if (lower.startsWith("left ") || lower.startsWith("left\t")) startIdx = 5;
      else if (lower.startsWith("right ") || lower.startsWith("right\t")) startIdx = 6;
      else if (lower.startsWith("middle ") || lower.startsWith("middle\t")) startIdx = 7;
    }
    const pair = scanFastCoordPair(rawArgs, startIdx);
    if (
      pair &&
      !pair.hasSign &&
      pair.endIdx < rawArgs.length &&
      isPreNewlineDelimiter(rawArgs.charCodeAt(pair.endIdx))
    ) {
      return mapDslCoord(pair.x, pair.y, ctx);
    }
    return null;
  }

  if (verbLower === "confirm") {
    const dur = scanFastNumber(rawArgs, 0);
    if (
      !dur ||
      dur.hasSign ||
      dur.endIdx >= rawArgs.length ||
      (rawArgs.charCodeAt(dur.endIdx) !== 32 && rawArgs.charCodeAt(dur.endIdx) !== 9)
    ) {
      return null;
    }
    const pair = scanFastCoordPair(rawArgs, dur.endIdx + 1);
    if (
      pair &&
      !pair.hasSign &&
      pair.endIdx < rawArgs.length &&
      isPreNewlineDelimiter(rawArgs.charCodeAt(pair.endIdx))
    ) {
      return mapDslCoord(pair.x, pair.y, ctx);
    }
  }

  return null;
}

/**
 * Browser-typed adapter over `@openskydive/duplex-core`'s `PrefixVerbStreamParser`.
 *
 * Eliminates the legacy duplicate `<think>` / `<|...|>` / surrogate-pair / `*** Begin Patch`
 * state machine while preserving the exact `feed(delta, captureTs, tabGen) -> CommandStreamUpdate[]`
 * contract for `DuplexAgent` and `benchmarks/run-eval.mjs`.
 */
export class StreamingDslParser {
  private readonly coreParser: PrefixVerbStreamParser<DslCommand, Point2D, string | Point2D[]>;
  private readonly customVerbMap = new Map<string, CustomVerbDefinition<any>>();
  private readonly primaryCustomVerbs = new Map<string, CustomVerbDefinition<any>>();
  private opts: StreamingDslParserOptions;
  private pendingFirstInkPt: Point2D | null = null;

  constructor(opts: StreamingDslParserOptions = {}) {
    this.opts = {
      enableLiveTyping: true,
      enableSpeculativePreviews: true,
      idPrefix: "cmd",
      ...opts,
      customVerbs: this.customVerbMap,
    };

    const parseVfsPatchBlock = (lines: string[]) => {
      const normalized = [...lines];
      if (normalized[0]?.trim() === "vfs.patch") {
        normalized.shift();
      }
      if (normalized[0]?.trim() !== "*** Begin Patch") {
        normalized.unshift("*** Begin Patch");
      }
      const patchText = normalized.join("\n");
      return {
        action: { kind: "vfs_patch" as const, patchText, scope: "passive" as const },
      };
    };

    this.coreParser = new PrefixVerbStreamParser<DslCommand, Point2D, string | Point2D[]>({
      idPrefix: this.opts.idPrefix,
      enableSpeculativePreviews: this.opts.enableSpeculativePreviews !== false,
      onThinkingDelta: (d) => this.opts.onThinkingDelta?.(d),
      multilineBlocks: [
        {
          openLine: "*** Begin Patch",
          closeLine: "*** End Patch",
          verbName: "vfs.patch",
          parseBlock: parseVfsPatchBlock,
        },
        {
          openLine: "vfs.patch",
          closeLine: "*** End Patch",
          verbName: "vfs.patch",
          parseBlock: parseVfsPatchBlock,
        },
      ],
      fallbackParseLine: (rawLine) => {
        const action = parseDslLine(rawLine, this.opts);
        if (!action) return null;
        return {
          action,
          preview: this.extractCommandPreview(action),
        };
      },
    });

    if (opts.customVerbs) {
      for (const [k, v] of opts.customVerbs.entries()) {
        this.indexCustomSpec(v, k);
      }
    }
    this.rebuildCoreVerbTable();
  }

  private extractCommandPreview(cmd: DslCommand): Point2D | undefined {
    if (cmd.kind === "move" || cmd.kind === "click" || cmd.kind === "confirm") {
      return cmd.x !== undefined && cmd.y !== undefined ? { x: cmd.x, y: cmd.y } : undefined;
    }
    if (cmd.kind === "custom") {
      return cmd.previewTarget;
    }
    return undefined;
  }

  private indexCustomSpec(spec: CustomVerbDefinition<any>, explicitKey?: string): void {
    const primary = spec.verb.trim().toLowerCase();
    if (primary) {
      this.primaryCustomVerbs.set(primary, spec);
      this.customVerbMap.set(primary, spec);
    }
    if (explicitKey) {
      this.customVerbMap.set(explicitKey.trim().toLowerCase(), spec);
    }
    if (spec.aliases) {
      for (const alias of spec.aliases) {
        const clean = alias.trim().toLowerCase();
        if (clean) this.customVerbMap.set(clean, spec);
      }
    }
  }

  private rebuildCoreVerbTable(): void {
    this.coreParser.clearVerbs();

    // 1. Register all 34 declarative built-in browser verbs
    for (const meta of BUILTIN_BROWSER_VERBS) {
      const parserAliases = meta.aliases.filter((a) => a !== "draw");
      const isPreviewVerb =
        meta.verb === "move" ||
        meta.verb === "click" ||
        meta.verb === "double_click" ||
        meta.verb === "triple_click" ||
        meta.verb === "confirm";

      const coreSpec: CoreVerbSpec<DslCommand, unknown, Point2D, Record<string, unknown>, string | Point2D[]> = {
        verb: meta.verb,
        aliases: parserAliases,
        tier: meta.tier,
        executionKind: meta.executionKind,
        capability: meta.capability,
        syntax: meta.verb,
        ...(isPreviewVerb
          ? {
              preview: (partialArgs, verbLower) =>
                scanBuiltInPreNewlineTarget(verbLower, partialArgs, this.opts),
            }
          : {}),
        ...(meta.verb === "text"
          ? {
              streamingDelta: this.opts.enableLiveTyping !== false,
            }
          : {}),
        ...(meta.verb === "ink"
          ? {
              streamingDelta: (rawArgs, state, verbLower) => {
                if (verbLower === "text1" || verbLower === "eraser") return null;
                if (!state.isFinalizing && !rawArgs.endsWith(" ")) return null;
                const tokens = splitWhitespaceTokens(rawArgs);
                const pts: Point2D[] = [];
                for (const tok of tokens) {
                  const p = parseDslCoordPair(tok, this.opts);
                  if (p) pts.push(p);
                }
                if (pts.length > 0 && state.prevCount === 0) {
                  this.pendingFirstInkPt = pts[0];
                }
                if (pts.length <= state.prevCount) return null;
                return {
                  delta: pts.slice(state.prevCount),
                  nextCount: pts.length,
                };
              },
            }
          : {}),
        parse: (rawArgs, rawLine, verbLower) => {
          // Guard spaceless digits on non-spaceless verbs (e.g. `pen9`) and stray colons (`click : 10,20`)
          const trimmed = rawLine.trim();
          const afterVerbCode =
            verbLower.length < trimmed.length ? trimmed.charCodeAt(verbLower.length) : 0;
          if (
            afterVerbCode !== 0 &&
            afterVerbCode !== 32 &&
            afterVerbCode !== 9 &&
            !(
              afterVerbCode === 58 &&
              (verbLower === "say" ||
                verbLower === "context.new" ||
                verbLower === "newcontext" ||
                verbLower.startsWith("task."))
            ) &&
            !(isSignOrDigit(afterVerbCode) && SPACELESS_COORD_BUILTIN_VERBS.has(verbLower))
          ) {
            return null;
          }
          const action = parseDslVerbByToken(verbLower, rawArgs, rawLine, this.opts);
          if (!action) return null;
          return {
            action,
            preview: this.extractCommandPreview(action),
          };
        },
      };
      this.coreParser.registerVerb(coreSpec);
    }

    // 2. Overlay custom extension verbs (taking precedence over built-ins, `pi` tool-override parity)
    for (const spec of this.primaryCustomVerbs.values()) {
      this.coreParser.registerVerb(this.toCoreCustomVerbSpec(spec));
    }
  }

  private toCoreCustomVerbSpec(
    spec: CustomVerbDefinition<any>
  ): CoreVerbSpec<DslCommand, unknown, Point2D, Record<string, unknown>, string | Point2D[]> {
    return {
      verb: spec.verb,
      aliases: spec.aliases,
      tier: spec.tier,
      executionKind: spec.executionKind,
      capability: spec.capability,
      syntax: spec.syntax,
      ...(spec.preview
        ? {
            preview: (partialArgs) => {
              const cleanArgs = partialArgs.startsWith(":")
                ? partialArgs.slice(1).trimStart()
                : partialArgs;
              return (
                spec.preview!(cleanArgs, {
                  ctx: this.opts,
                  mapCoord: (x, y) => mapDslCoord(x, y, this.opts),
                }) ?? null
              );
            },
          }
        : {}),
      parse: (rawArgs) => {
        const cleanArgs = rawArgs.startsWith(":") ? rawArgs.slice(1).trimStart() : rawArgs;
        const parsed = spec.parse(cleanArgs, {
          ctx: this.opts,
          mapCoord: (x, y) => mapDslCoord(x, y, this.opts),
          parsePair: (tok, rel) => parseDslCoordPair(tok, this.opts, rel),
        });
        if (!parsed) return null;
        const action: DslCommand = {
          kind: "custom",
          verb: spec.verb,
          rawArgs: cleanArgs,
          params: parsed.params,
          previewTarget: parsed.previewTarget,
          scope: spec.scope ?? "passive",
        };
        return {
          action,
          params: parsed.params,
          preview: parsed.previewTarget,
        };
      },
    };
  }

  registerVerb(spec: CustomVerbDefinition<any>): void {
    this.indexCustomSpec(spec);
    this.coreParser.registerVerb(this.toCoreCustomVerbSpec(spec));
  }

  unregisterVerb(verb: string): void {
    const key = verb.trim().toLowerCase();
    const spec = this.primaryCustomVerbs.get(key) ?? this.customVerbMap.get(key);
    if (spec) {
      this.primaryCustomVerbs.delete(spec.verb.trim().toLowerCase());
      this.customVerbMap.delete(spec.verb.trim().toLowerCase());
      if (spec.aliases) {
        for (const alias of spec.aliases) {
          this.customVerbMap.delete(alias.trim().toLowerCase());
        }
      }
    } else {
      this.customVerbMap.delete(key);
    }
    this.rebuildCoreVerbTable();
  }

  updateContext(ctx: Partial<StreamingDslParserOptions>): void {
    const customChanged = ctx.customVerbs !== undefined;
    const liveTypingChanged =
      ctx.enableLiveTyping !== undefined && ctx.enableLiveTyping !== this.opts.enableLiveTyping;
    if (ctx.customVerbs) {
      this.customVerbMap.clear();
      this.primaryCustomVerbs.clear();
      for (const [k, v] of ctx.customVerbs.entries()) {
        this.indexCustomSpec(v, k);
      }
    }
    Object.assign(this.opts, ctx, { customVerbs: this.customVerbMap });
    this.coreParser.updateOptions({
      ...(ctx.idPrefix !== undefined ? { idPrefix: ctx.idPrefix } : {}),
      ...(ctx.enableSpeculativePreviews !== undefined
        ? { enableSpeculativePreviews: ctx.enableSpeculativePreviews }
        : {}),
    });
    if (customChanged || liveTypingChanged) {
      this.rebuildCoreVerbTable();
    }
  }

  get hasPendingLine(): boolean {
    return this.coreParser.hasPendingLine;
  }

  private mapEntries(
    entries: Array<ParsedStreamEntry<DslCommand, Point2D, string | Point2D[]>>,
    inputFrameCaptureTs: number,
    tabGeneration: number
  ): CommandStreamUpdate[] {
    const updates: CommandStreamUpdate[] = [];
    for (const entry of entries) {
      const u = entry.update;
      if (u.op === "begin") {
        const previewTarget = u.preview ?? this.pendingFirstInkPt ?? undefined;
        this.pendingFirstInkPt = null;
        updates.push({
          id: u.id,
          op: "begin",
          ...(u.rawLine !== undefined ? { rawLine: u.rawLine } : {}),
          ...(previewTarget ? { previewTarget } : {}),
          inputFrameCaptureTs,
          tabGeneration,
        });
      } else if (u.op === "delta") {
        if (typeof u.delta === "string") {
          updates.push({
            id: u.id,
            op: "delta",
            typingDelta: u.delta,
            inputFrameCaptureTs,
            tabGeneration,
          });
        } else if (Array.isArray(u.delta)) {
          if (this.pendingFirstInkPt && updates.length > 0) {
            const last = updates[updates.length - 1];
            if (last.op === "begin" && last.id === u.id && !last.previewTarget) {
              last.previewTarget = this.pendingFirstInkPt;
            }
          }
          this.pendingFirstInkPt = null;
          updates.push({
            id: u.id,
            op: "delta",
            inkPointsDelta: u.delta,
            inputFrameCaptureTs,
            tabGeneration,
          });
        }
      } else if (u.op === "ready" && u.action) {
        this.pendingFirstInkPt = null;
        const cmd = u.action;
        if (cmd.kind === "text" && entry.streamedDeltaCount !== undefined) {
          cmd.alreadyStreamedLength = cmd.text.length;
        }
        updates.push({
          id: u.id,
          op: "ready",
          rawLine: u.rawLine,
          inputFrameCaptureTs,
          tabGeneration,
          command: cmd,
        });
      } else if (u.op === "cancelled") {
        this.pendingFirstInkPt = null;
        updates.push({
          id: u.id,
          op: "cancelled",
          ...(u.rawLine !== undefined ? { rawLine: u.rawLine } : {}),
          inputFrameCaptureTs,
          tabGeneration,
          reason: u.reason,
        });
      }
    }
    return updates;
  }

  feed(
    tokenDelta: string,
    inputFrameCaptureTs: number,
    tabGeneration: number
  ): CommandStreamUpdate[] {
    if (!tokenDelta) return [];
    const entries = this.coreParser.feed(tokenDelta, 1);
    return this.mapEntries(entries, inputFrameCaptureTs, tabGeneration);
  }

  flush(inputFrameCaptureTs: number, tabGeneration: number): CommandStreamUpdate[] {
    const entries = this.coreParser.flush(1);
    return this.mapEntries(entries, inputFrameCaptureTs, tabGeneration);
  }

  cancelInFlight(
    reason: string,
    inputFrameCaptureTs: number,
    tabGeneration: number
  ): CommandStreamUpdate[] {
    this.pendingFirstInkPt = null;
    return this.coreParser.cancelInFlight(reason, 1).map((u) => ({
      id: u.id,
      op: "cancelled",
      ...(u.rawLine ? { rawLine: u.rawLine } : {}),
      inputFrameCaptureTs,
      tabGeneration,
      reason: u.reason ?? reason,
    }));
  }
}
