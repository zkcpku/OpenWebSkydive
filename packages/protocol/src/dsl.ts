import type {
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

export interface CustomVerbDefinition<TParams extends Record<string, unknown> = Record<string, unknown>> {
  /** Single-token or dot-namespaced verb keyword (e.g. `pin`, `shop.compare`). */
  verb: string;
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
  const m = token.trim().match(/^([+-]?\d+(?:\.\d+)?)\s*,\s*([+-]?\d+(?:\.\d+)?)$/);
  if (!m) return null;
  if (isRelative) {
    return { x: Math.round(Number(m[1])), y: Math.round(Number(m[2])) };
  }
  return mapDslCoord(Number(m[1]), Number(m[2]), ctx);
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

/**
 * Extracts the leading DSL verb keyword in O(verb_length) character scan
 * without running full-line regular expressions, handling compact fused forms
 * (`move512,384`, `scroll-240`, `say:hello`, `context.new:summary`).
 */
function extractVerbAndArgs(trimmed: string): { verbLower: string; rawArgs: string } {
  const len = trimmed.length;
  // Compact fused `move512,384` / `move+40,-10`
  if (len > 4) {
    const head4 = trimmed.slice(0, 4).toLowerCase();
    if (head4 === "move") {
      const c4 = trimmed.charCodeAt(4);
      if (c4 === 43 || c4 === 45 || (c4 >= 48 && c4 <= 57)) {
        return { verbLower: "move", rawArgs: trimmed.slice(4) };
      }
    }
  }
  // Compact fused `scroll-240` / `scroll520`
  if (len > 6) {
    const head6 = trimmed.slice(0, 6).toLowerCase();
    if (head6 === "scroll") {
      const c6 = trimmed.charCodeAt(6);
      if (c6 === 43 || c6 === 45 || (c6 >= 48 && c6 <= 57)) {
        return { verbLower: "scroll", rawArgs: trimmed.slice(6) };
      }
    }
  }

  let end = 0;
  while (end < len) {
    const code = trimmed.charCodeAt(end);
    // Delimit at space (32), tab (9), or colon ':' (58)
    if (code === 32 || code === 9 || code === 58) break;
    end++;
  }

  const verbLower = trimmed.slice(0, end).toLowerCase();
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

  const normalizedTail = tail.replace(
    /^(-?\d+(?:\.\d+)?\s*,\s*-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?\s*,\s*-?\d+(?:\.\d+)?)/,
    "$1 $2"
  );
  const tokens = normalizedTail.trim().split(/\s+/);
  const points: Point2D[] = [];
  let color = tool === "bg" ? "#facc15" : "#f43f5e";
  let speedMultiplier = 4;
  for (const tok of tokens) {
    if (tok.startsWith("@")) {
      speedMultiplier = Math.max(1, Math.min(10000, Number(tok.slice(1)) || 4));
    } else {
      const pt = parseDslCoordPair(tok, ctx);
      if (pt) {
        points.push(pt);
      } else if (
        /^(#[0-9a-fA-F]{3,8}|[a-zA-Z]+)$/.test(tok) &&
        !["on", "off", "move", "down", "up", "color"].includes(tok.toLowerCase())
      ) {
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

  const { verbLower, rawArgs } = extractVerbAndArgs(trimmed);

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

  // 2. O(1) Built-in Verb Switch Dispatch
  switch (verbLower) {
    case "idle":
    case "<idle>":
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
      if (!/\s/.test(rawArgs)) return { kind: "release", target: rawArgs, scope: "passive" };
      return null;

    case "hold": {
      if (!rawArgs || /\s/.test(rawArgs)) return null;
      const isMouse = /^(left|right|middle)$/i.test(rawArgs);
      return { kind: "hold", target: rawArgs, scope: isMouse ? "mouseButton" : "keyboard" };
    }

    case "move": {
      const m = rawArgs.match(
        /^([+-]?\d+(?:\.\d+)?)\s*,\s*([+-]?\d+(?:\.\d+)?)(?:\s+(\d+(?:\.\d+)?))?$/
      );
      if (!m) return null;
      const rawX = m[1];
      const rawY = m[2];
      const isRel =
        rawX.startsWith("+") || rawX.startsWith("-") || rawY.startsWith("+") || rawY.startsWith("-");
      const pt = isRel
        ? { x: Math.round(Number(rawX)), y: Math.round(Number(rawY)) }
        : mapDslCoord(Number(rawX), Number(rawY), ctx);
      const speed = m[3] ? Number(m[3]) : undefined;
      return {
        kind: "move",
        x: pt.x,
        y: pt.y,
        relative: isRel || undefined,
        speed,
        scope: "pointer",
      };
    }

    case "angle": {
      const m = rawArgs.match(/^(-?\d+(?:\.\d+)?)$/);
      if (!m) return null;
      const deg = Math.max(-360, Math.min(360, Number(m[1])));
      return { kind: "angle", degrees: deg, scope: "pointer" };
    }

    case "click":
    case "double_click":
    case "triple_click": {
      const count: 1 | 2 | 3 =
        verbLower === "triple_click" ? 3 : verbLower === "double_click" ? 2 : 1;
      if (!rawArgs) {
        return { kind: "click", button: "left", count, scope: "mouseButton" };
      }
      const m = rawArgs.match(
        /^(?:(left|right|middle)(?:\s+|$))?(?:(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?))?$/i
      );
      if (!m) return null;
      const button = (m[1]?.toLowerCase() as "left" | "right" | "middle") ?? "left";
      if (m[2] !== undefined && m[3] !== undefined) {
        const pt = mapDslCoord(Number(m[2]), Number(m[3]), ctx);
        return { kind: "click", button, count, x: pt.x, y: pt.y, scope: "mouseButton" };
      }
      if (m[1]) {
        return { kind: "click", button, count, scope: "mouseButton" };
      }
      return null;
    }

    case "drag": {
      if (!rawArgs) return null;
      const drag4 = rawArgs.match(
        /^(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)(?:\s+@(\d+(?:\.\d+)?))?$/
      );
      if (drag4) {
        const p1 = mapDslCoord(Number(drag4[1]), Number(drag4[2]), ctx);
        const p2 = mapDslCoord(Number(drag4[3]), Number(drag4[4]), ctx);
        const speed = drag4[5] ? Number(drag4[5]) : undefined;
        return { kind: "drag", waypoints: [p1, p2], speed, scope: "mouseButton" };
      }
      const tokens = rawArgs.split(/\s+/);
      const waypoints: Point2D[] = [];
      let speed: number | undefined;
      for (const tok of tokens) {
        if (tok.startsWith("@")) {
          speed = Number(tok.slice(1)) || undefined;
        } else {
          const pt = parseDslCoordPair(tok, ctx);
          if (pt) waypoints.push(pt);
        }
      }
      return waypoints.length >= 2 ? { kind: "drag", waypoints, speed, scope: "mouseButton" } : null;
    }

    case "scroll": {
      if (!rawArgs) return null;
      const dirMatch = rawArgs.match(
        /^(?:([+-]?\d+(?:\.\d+)?\s*,\s*[+-]?\d+(?:\.\d+)?)\s+)?(down|up|left|right)(?:\s+(\d+))?$/i
      );
      if (dirMatch) {
        const pt = dirMatch[1] ? parseDslCoordPair(dirMatch[1], ctx) : null;
        const dir = dirMatch[2].toLowerCase();
        const mag = dirMatch[3]
          ? Math.max(40, Number(dirMatch[3]))
          : dir === "left" || dir === "right"
          ? 360
          : 520;
        return {
          kind: "scroll",
          dy: dir === "down" ? mag : dir === "up" ? -mag : 0,
          dx: dir === "right" ? mag : dir === "left" ? -mag : 0,
          ...(pt ? { x: pt.x, y: pt.y } : {}),
          scope: "pointer",
        };
      }
      const targetNumMatch = rawArgs.match(
        /^([+-]?\d+(?:\.\d+)?\s*,\s*[+-]?\d+(?:\.\d+)?)\s+(-?\d+)(?:\s*,\s*(-?\d+))?$/
      );
      if (targetNumMatch) {
        const pt = parseDslCoordPair(targetNumMatch[1], ctx);
        if (pt) {
          return {
            kind: "scroll",
            x: pt.x,
            y: pt.y,
            dy: Number(targetNumMatch[2]),
            dx: targetNumMatch[3] !== undefined ? Number(targetNumMatch[3]) : 0,
            scope: "pointer",
          };
        }
      }
      const numMatch = rawArgs.match(/^(-?\d+)(?:\s*,\s*(-?\d+))?$/);
      if (numMatch) {
        return {
          kind: "scroll",
          dy: Number(numMatch[1]),
          dx: numMatch[2] !== undefined ? Number(numMatch[2]) : 0,
          scope: "pointer",
        };
      }
      return null;
    }

    case "text": {
      const leadingTrimmed = rawLine.trimStart();
      if (!/^text\s+/i.test(leadingTrimmed)) {
        // Normalized bullet `- text foo` fallback
        if (!rawArgs) return null;
        return { kind: "text", text: rawArgs, scope: "keyboard" };
      }
      const content = leadingTrimmed.slice(5).replace(/\r?\n$/, "");
      return content.length > 0 ? { kind: "text", text: content, scope: "keyboard" } : null;
    }

    case "press":
      return rawArgs && !/\s/.test(rawArgs) ? { kind: "press", key: rawArgs, scope: "keyboard" } : null;

    case "hotkey": {
      if (!rawArgs || /\s/.test(rawArgs)) return null;
      const keys = rawArgs.split("+").map((k) => k.trim()).filter(Boolean);
      return keys.length > 0 ? { kind: "hotkey", keys, scope: "keyboard" } : null;
    }

    case "select": {
      const m = rawArgs.match(/^(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*:\s*(.+)$/);
      if (!m) return null;
      const pt = mapDslCoord(Number(m[1]), Number(m[2]), ctx);
      return { kind: "select", x: pt.x, y: pt.y, option: m[3].trim(), scope: "mouseButton" };
    }

    case "goto":
      return /^[a-zA-Z][a-zA-Z0-9+.-]*:\S+$/i.test(rawArgs)
        ? { kind: "goto", url: rawArgs, scope: "navigation" }
        : null;

    case "peek": {
      const m = rawArgs.match(/^(?:tab#)?(\d+)$/i);
      return m ? { kind: "peek", tabId: Number(m[1]), scope: "passive" } : null;
    }

    case "confirm": {
      const m = rawArgs.match(
        /^(\d+)\s+(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)(?:\s*:\s*(.+))?$/
      );
      if (!m) return null;
      const pt = mapDslCoord(Number(m[2]), Number(m[3]), ctx);
      return {
        kind: "confirm",
        durationMs: Number(m[1]),
        x: pt.x,
        y: pt.y,
        reason: m[4]?.trim() || "Sensitive action requires human approval",
        scope: "mouseButton",
      };
    }

    case "sleep": {
      if (!rawArgs) return { kind: "sleep", durationMs: 250, scope: "passive" };
      if (/^\d+$/.test(rawArgs)) {
        return { kind: "sleep", durationMs: Number(rawArgs), scope: "passive" };
      }
      return null;
    }

    case "wait":
      return /^\d+(?:\.\d+)?$/.test(rawArgs)
        ? { kind: "wait", monotonicSec: Number(rawArgs), scope: "passive" }
        : null;

    case "platter": {
      const m = rawArgs.match(
        /^(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)(?:\s*,\s*|\s+)(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)(.*)$/i
      );
      if (!m) return null;
      const p1 = mapDslCoord(Number(m[1]), Number(m[2]), ctx);
      const p2 = mapDslCoord(Number(m[3]), Number(m[4]), ctx);
      const rest = m[5] ?? "";
      const tint =
        rest.match(/\btint\s+(#[0-9a-fA-F]{3,8}|[a-zA-Z]+)/i)?.[1] ??
        rest.trim().match(/^(#[0-9a-fA-F]{3,8}|[a-zA-Z]+)\b/)?.[1] ??
        "#38bdf8";
      const radius = Number(rest.match(/\bradius\s+(\d+)/i)?.[1] ?? 16);
      const id = rest.match(/\bid\s+([\w-]+)/i)?.[1];
      return {
        kind: "platter",
        x1: p1.x,
        y1: p1.y,
        x2: p2.x,
        y2: p2.y,
        tint,
        radius,
        id,
        scope: "drawing",
      };
    }

    case "box":
    case "rect":
    case "fill": {
      const m = rawArgs.match(
        /^(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)(?:\s*,\s*|\s+)(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)(.*)$/i
      );
      if (!m) return null;
      const p1 = mapDslCoord(Number(m[1]), Number(m[2]), ctx);
      const p2 = mapDslCoord(Number(m[3]), Number(m[4]), ctx);
      const rest = m[5]?.trim() ?? "";
      const strokeMatch = rest.match(/\bstroke\s+(#[0-9a-fA-F]{3,8}|[a-zA-Z]+)/i)?.[1];
      const fillMatch = rest.match(/\bfill\s+(#[0-9a-fA-F]{3,8}|[a-zA-Z]+)/i)?.[1];
      const bareColor = rest.match(/^(#[0-9a-fA-F]{3,8}|[a-zA-Z]+)\b/)?.[1];
      const width = Number(rest.match(/\bwidth\s+(\d+)/i)?.[1] ?? 2);
      const id = rest.match(/\bid\s+([\w-]+)/i)?.[1];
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
      const m = rawArgs.match(
        /^(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)(?:\s*,\s*|\s+)(\d+(?:\.\d+)?)(.*)$/i
      );
      if (!m) return null;
      const c = mapDslCoord(Number(m[1]), Number(m[2]), ctx);
      const rawR = Number(m[3]);
      const scaledR =
        ctx.coordSpace === "norm1000" && ctx.viewportWidth
          ? Math.max(8, Math.round((rawR / 1000) * ctx.viewportWidth))
          : Math.round(rawR);
      const rest = m[4]?.trim() ?? "";
      const color = rest.match(/(#[0-9a-fA-F]{3,8}|[a-zA-Z]+)/)?.[1] ?? "#38bdf8";
      const width = Number(rest.match(/\bwidth\s+(\d+)/i)?.[1] ?? 2);
      const id = rest.match(/\bid\s+([\w-]+)/i)?.[1];
      return { kind: "circle", cx: c.x, cy: c.y, r: scaledR, color, width, id, scope: "drawing" };
    }

    case "arc": {
      const m = rawArgs.match(
        /^(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)(?:\s*,\s*|\s+)(\d+(?:\.\d+)?)(?:\s*,\s*|\s+)(-?\d+(?:\.\d+)?)(?:\s*,\s*|\s+)(-?\d+(?:\.\d+)?)(.*)$/i
      );
      if (!m) return null;
      const c = mapDslCoord(Number(m[1]), Number(m[2]), ctx);
      const rawR = Number(m[3]);
      const scaledR =
        ctx.coordSpace === "norm1000" && ctx.viewportWidth
          ? Math.max(8, Math.round((rawR / 1000) * ctx.viewportWidth))
          : Math.round(rawR);
      const rest = m[6]?.trim() ?? "";
      const color = rest.match(/(#[0-9a-fA-F]{3,8}|[a-zA-Z]+)/)?.[1] ?? "#38bdf8";
      const width = Number(rest.match(/\bwidth\s+(\d+)/i)?.[1] ?? 2);
      const id = rest.match(/\bid\s+([\w-]+)/i)?.[1];
      return {
        kind: "arc",
        cx: c.x,
        cy: c.y,
        r: scaledR,
        startDeg: Number(m[4]),
        endDeg: Number(m[5]),
        color,
        width,
        id,
        scope: "drawing",
      };
    }

    case "line":
    case "polyline": {
      if (verbLower === "line") {
        const line4 = rawArgs.match(
          /^(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)(.*)$/
        );
        if (line4) {
          const p1 = mapDslCoord(Number(line4[1]), Number(line4[2]), ctx);
          const p2 = mapDslCoord(Number(line4[3]), Number(line4[4]), ctx);
          const rest = line4[5]?.trim() ?? "";
          const color = rest.match(/(#[0-9a-fA-F]{3,8}|[a-zA-Z]+)/)?.[1] ?? "#38bdf8";
          return { kind: "line", points: [p1, p2], color, scope: "drawing" };
        }
      }
      if (!rawArgs) return null;
      const tokens = rawArgs.split(/\s+/);
      const pts: Point2D[] = [];
      let color = "#38bdf8";
      for (const tok of tokens) {
        const p = parseDslCoordPair(tok, ctx);
        if (p) pts.push(p);
        else if (/^(#[0-9a-fA-F]{3,8}|[a-zA-Z]+)$/.test(tok)) color = tok;
      }
      return pts.length >= 2 ? { kind: "line", points: pts, color, scope: "drawing" } : null;
    }

    case "label": {
      const m = rawArgs.match(/^(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)(.*?)\s*:\s*(.+)$/i);
      if (!m) return null;
      const pt = mapDslCoord(Number(m[1]), Number(m[2]), ctx);
      const mods = m[3]?.trim() ?? "";
      const styleCandidate = mods.match(/\bstyle\s+([a-z0-9]+)/i)?.[1]?.toLowerCase() as
        | TypographyStyle
        | undefined;
      const style: TypographyStyle =
        styleCandidate && VALID_STYLES.has(styleCandidate) ? styleCandidate : "callout";
      const emphasized = /\bemphasized\b/i.test(mods);
      const id = mods.match(/\bid\s+([\w-]+)/i)?.[1];
      const color =
        mods.match(/(#[0-9a-fA-F]{3,8})\b/)?.[1] ??
        mods
          .split(/\s+/)
          .find(
            (w) =>
              /^[a-zA-Z]+$/.test(w) &&
              !["style", "emphasized", "id", style].includes(w.toLowerCase())
          ) ??
        "#38bdf8";
      return {
        kind: "label",
        x: pt.x,
        y: pt.y,
        color,
        style,
        emphasized: emphasized || undefined,
        id,
        text: m[4].trim(),
        scope: "drawing",
      };
    }

    case "text1": {
      const m = rawArgs.match(
        /^(?:(#[0-9a-fA-F]{3,8}|[a-zA-Z]+)\s+)?(?:(\d+)\s+)?(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*:\s*(.+)$/i
      );
      if (!m) return null;
      const color = m[1] ?? "#facc15";
      const size = Number(m[2] ?? 15);
      const pt = mapDslCoord(Number(m[3]), Number(m[4]), ctx);
      const style: TypographyStyle = size >= 22 ? "title2" : size >= 17 ? "headline" : "callout";
      return {
        kind: "label",
        x: pt.x,
        y: pt.y,
        color,
        style,
        emphasized: true,
        text: m[5].trim(),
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
      const m = rawArgs.match(/^(v\d+|[\w-]+)\s*:\s*(.+)$/i);
      if (!m) return null;
      return {
        kind: "task",
        op: "request",
        alias: m[1].toLowerCase(),
        summary: truncateUtf8(m[2].trim(), 512),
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
      const m = clean.match(/^([\w-]+)?(?:\s*:\s*(.+))?$/);
      if (!m) return null;
      const rawSummary = m[2]?.trim();
      return {
        kind: "task",
        op,
        alias: (m[1] || "v1").toLowerCase(),
        summary: rawSummary ? truncateUtf8(rawSummary, 512) : undefined,
        scope: "passive",
      };
    }

    case "vfs.search": {
      const m = rawArgs.match(/^--\s+(.+)$/);
      return m ? { kind: "vfs", op: "search", content: m[1].trim(), scope: "passive" } : null;
    }

    case "vfs.write":
    case "vfs.append": {
      const m = rawArgs.match(/^([^\s:]+)\s*:\s*(.+)$/);
      if (!m) return null;
      return {
        kind: "vfs",
        op: verbLower === "vfs.write" ? "write" : "append",
        path: m[1],
        content: m[2],
        scope: "passive",
      };
    }

    case "vfs.read": {
      const m = rawArgs.match(/^([^\s]+)(?:\s+(\d+)\s+(\d+))?$/);
      if (!m) return null;
      return {
        kind: "vfs",
        op: "read",
        path: m[1],
        offset: m[2] ? Number(m[2]) : undefined,
        limit: m[3] ? Number(m[3]) : undefined,
        scope: "passive",
      };
    }

    case "vfs.list":
      return !rawArgs || !/\s/.test(rawArgs)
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
      const m = rawArgs.match(/^#?(\d+)$/);
      return m
        ? { kind: "history", op: "items", windowId: Number(m[1]), scope: "passive" }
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
  onThinkingDelta?: (delta: string) => void;
}

/**
 * Zero-stall incremental DSL parser implementing the 4-stage full-duplex motor
 * state machine (`begin -> delta -> ready -> cancelled`), `<think>` stripping,
 * pre-newline speculative pointer flight, LiveTyping & Ink deltas, multi-line
 * VFS patch blocks, and custom extension verb `preview()` / `parse()` hooks.
 */
export class StreamingDslParser {
  private lineBuffer = "";
  private thinkLineBuf = "";
  private insideThinkTag = false;
  private patchLines: string[] | null = null;
  private nextCommandIndex = 1;
  private activeLineId: string | null = null;
  private streamedTextChars = 0;
  private streamedInkCount = 0;
  private readonly customVerbMap = new Map<string, CustomVerbDefinition<any>>();
  private opts: StreamingDslParserOptions;

  constructor(opts: StreamingDslParserOptions = {}) {
    if (opts.customVerbs) {
      for (const [k, v] of opts.customVerbs.entries()) {
        this.customVerbMap.set(k.toLowerCase(), v);
      }
    }
    this.opts = {
      enableLiveTyping: true,
      idPrefix: "cmd",
      ...opts,
      customVerbs: this.customVerbMap,
    };
  }

  registerVerb(spec: CustomVerbDefinition<any>): void {
    this.customVerbMap.set(spec.verb.trim().toLowerCase(), spec);
  }

  unregisterVerb(verb: string): void {
    this.customVerbMap.delete(verb.trim().toLowerCase());
  }

  updateContext(ctx: Partial<DslParseContext>): void {
    if (ctx.customVerbs) {
      this.customVerbMap.clear();
      for (const [k, v] of ctx.customVerbs.entries()) {
        this.customVerbMap.set(k.toLowerCase(), v);
      }
    }
    Object.assign(this.opts, ctx, { customVerbs: this.customVerbMap });
  }

  feed(
    tokenDelta: string,
    inputFrameCaptureTs: number,
    tabGeneration: number
  ): CommandStreamUpdate[] {
    const updates: CommandStreamUpdate[] = [];
    if (!tokenDelta) return updates;

    let remaining = tokenDelta.includes("<|")
      ? tokenDelta.replace(/<\|[^|>]+\|>/g, "")
      : tokenDelta;
    if (!remaining) return updates;

    while (remaining.length > 0) {
      if (this.insideThinkTag) {
        const closeIdx = remaining.indexOf("</think>");
        if (closeIdx === -1) {
          this.thinkLineBuf += remaining;
          const nlIdx = this.thinkLineBuf.indexOf("\n");
          if (nlIdx !== -1) {
            const lines = this.thinkLineBuf.split("\n");
            const tail = lines.pop() ?? "";
            for (let li = 0; li < lines.length; li++) {
              const candidate = lines[li].trim();
              if (candidate && parseDslLine(candidate, this.opts) !== null) {
                this.insideThinkTag = false;
                const recovered = [...lines.slice(li), tail].join("\n");
                this.thinkLineBuf = "";
                remaining = recovered;
                break;
              }
              if (lines[li]) this.opts.onThinkingDelta?.(`${lines[li]}\n`);
            }
            if (this.insideThinkTag) {
              this.thinkLineBuf = tail;
              return updates;
            }
            continue;
          }
          return updates;
        }
        const beforeClose = this.thinkLineBuf + remaining.slice(0, closeIdx);
        this.thinkLineBuf = "";
        if (beforeClose) {
          this.opts.onThinkingDelta?.(beforeClose);
        }
        this.insideThinkTag = false;
        remaining = remaining.slice(closeIdx + "</think>".length);
        continue;
      }

      if (remaining.includes("<")) {
        const openIdx = remaining.indexOf("<think>");
        if (openIdx !== -1) {
          const before = remaining.slice(0, openIdx);
          if (before) {
            updates.push(...this.consumeCleanChars(before, inputFrameCaptureTs, tabGeneration));
          }
          this.insideThinkTag = true;
          remaining = remaining.slice(openIdx + "<think>".length);
          continue;
        }
      }

      updates.push(...this.consumeCleanChars(remaining, inputFrameCaptureTs, tabGeneration));
      remaining = "";
    }

    return updates;
  }

  private consumeCleanChars(
    chunk: string,
    inputFrameCaptureTs: number,
    tabGeneration: number
  ): CommandStreamUpdate[] {
    const updates: CommandStreamUpdate[] = [];

    for (let i = 0; i < chunk.length; i++) {
      const ch = chunk[i];
      if (ch === "\n") {
        if (!this.patchLines) {
          const spec = this.emitSpeculativeDelta(inputFrameCaptureTs, tabGeneration);
          if (spec) updates.push(...spec);
        }
        const finishedLine = this.lineBuffer.endsWith("\r")
          ? this.lineBuffer.slice(0, -1)
          : this.lineBuffer;
        this.lineBuffer = "";
        const finalize = this.finalizeLine(finishedLine, inputFrameCaptureTs, tabGeneration);
        if (finalize) updates.push(...finalize);
      } else {
        this.lineBuffer += ch;
      }
    }

    if (!this.patchLines && this.lineBuffer.length > 0) {
      const trailingSpec = this.emitSpeculativeDelta(inputFrameCaptureTs, tabGeneration);
      if (trailingSpec) updates.push(...trailingSpec);
    }

    return updates;
  }

  private allocateId(): string {
    return `${this.opts.idPrefix}_${this.nextCommandIndex++}`;
  }

  private emitSpeculativeDelta(
    inputFrameCaptureTs: number,
    tabGeneration: number
  ): CommandStreamUpdate[] | null {
    const leading = this.lineBuffer.trimStart();
    if (leading.length < 4) return null;
    const c0 = leading.charCodeAt(0) | 32; // lowercase ASCII fast check

    // 1. LiveTyping (`text ...`)
    if (c0 === 116 && this.opts.enableLiveTyping && /^text\s/i.test(leading)) {
      const body = leading.slice(5);
      const out: CommandStreamUpdate[] = [];
      if (!this.activeLineId) {
        this.activeLineId = this.allocateId();
        this.streamedTextChars = 0;
        out.push({
          id: this.activeLineId,
          op: "begin",
          inputFrameCaptureTs,
          tabGeneration,
        });
      }
      if (body.length > this.streamedTextChars) {
        const delta = body.slice(this.streamedTextChars);
        this.streamedTextChars = body.length;
        out.push({
          id: this.activeLineId,
          op: "delta",
          typingDelta: delta,
          inputFrameCaptureTs,
          tabGeneration,
        });
      }
      return out.length > 0 ? out : null;
    }

    // 2. Streaming Ink (`ink` / `pen` / `bg` ending with whitespace)
    if (
      (c0 === 105 || c0 === 112 || c0 === 98) &&
      leading.endsWith(" ") &&
      /^(?:ink|pen[2-7]?|bg)\s+/i.test(leading)
    ) {
      const { rawArgs } = extractVerbAndArgs(leading);
      const tokens = rawArgs.trim().split(/\s+/);
      const pts: Point2D[] = [];
      for (const tok of tokens) {
        const p = parseDslCoordPair(tok, this.opts);
        if (p) pts.push(p);
      }
      const out: CommandStreamUpdate[] = [];
      if (pts.length > 0 && !this.activeLineId) {
        this.activeLineId = this.allocateId();
        this.streamedInkCount = 0;
        out.push({
          id: this.activeLineId,
          op: "begin",
          previewTarget: pts[0],
          inputFrameCaptureTs,
          tabGeneration,
        });
      }
      if (this.activeLineId && pts.length > this.streamedInkCount) {
        const deltaPts = pts.slice(this.streamedInkCount);
        this.streamedInkCount = pts.length;
        out.push({
          id: this.activeLineId,
          op: "delta",
          inkPointsDelta: deltaPts,
          inputFrameCaptureTs,
          tabGeneration,
        });
      }
      return out.length > 0 ? out : null;
    }

    // 3. Pre-newline speculative cursor flight (`move`, `click`, `double_click`, `triple_click`, `confirm`, or custom verb `preview`)
    if (!this.activeLineId) {
      if (c0 === 109 || c0 === 99 || c0 === 100 || c0 === 116) {
        const preCoord = leading.match(
          /^(?:move\s*|click(?:\s+(?:left|right|middle))?\s+|double_click\s+|triple_click\s+|confirm\s+\d+\s+)(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)(?:\s|:)/i
        );
        if (preCoord) {
          this.activeLineId = this.allocateId();
          const pt = mapDslCoord(Number(preCoord[1]), Number(preCoord[2]), this.opts);
          return [
            {
              id: this.activeLineId,
              op: "begin",
              previewTarget: pt,
              inputFrameCaptureTs,
              tabGeneration,
            },
          ];
        }
      }

      if (this.customVerbMap.size > 0) {
        const { verbLower, rawArgs } = extractVerbAndArgs(leading);
        const customSpec = this.customVerbMap.get(verbLower);
        if (customSpec?.preview && rawArgs.length > 0) {
          const pt = customSpec.preview(rawArgs, {
            ctx: this.opts,
            mapCoord: (x, y) => mapDslCoord(x, y, this.opts),
          });
          if (pt) {
            this.activeLineId = this.allocateId();
            return [
              {
                id: this.activeLineId,
                op: "begin",
                previewTarget: pt,
                inputFrameCaptureTs,
                tabGeneration,
              },
            ];
          }
        }
      }
    }

    return null;
  }

  private finalizeLine(
    rawLine: string,
    inputFrameCaptureTs: number,
    tabGeneration: number
  ): CommandStreamUpdate[] | null {
    const trimmed = rawLine.trim();

    if (trimmed === "vfs.patch") {
      this.patchLines = [];
      return null;
    }
    if (trimmed === "*** Begin Patch") {
      this.patchLines = ["*** Begin Patch"];
      return null;
    }
    if (this.patchLines !== null) {
      if (this.patchLines.length === 0 && trimmed !== "*** Begin Patch") {
        this.patchLines.push("*** Begin Patch");
      }
      this.patchLines.push(rawLine);
      if (trimmed === "*** End Patch") {
        const patchText = this.patchLines.join("\n");
        this.patchLines = null;
        const id = this.allocateId();
        return [
          { id, op: "begin", rawLine: "*** Begin Patch", inputFrameCaptureTs, tabGeneration },
          {
            id,
            op: "ready",
            rawLine: patchText,
            inputFrameCaptureTs,
            tabGeneration,
            command: { kind: "vfs_patch", patchText, scope: "passive" },
          },
        ];
      }
      return null;
    }

    const cmd = parseDslLine(rawLine, this.opts);
    const id = this.activeLineId ?? this.allocateId();
    const hadBegin = this.activeLineId !== null;
    const streamedChars = this.streamedTextChars;

    this.activeLineId = null;
    this.streamedTextChars = 0;
    this.streamedInkCount = 0;

    if (!cmd) {
      if (hadBegin) {
        return [
          {
            id,
            op: "cancelled",
            rawLine,
            inputFrameCaptureTs,
            tabGeneration,
            reason: "Malformed speculative line cancelled",
          },
        ];
      }
      return null;
    }

    const updates: CommandStreamUpdate[] = [];
    if (!hadBegin) {
      const previewTarget =
        cmd.kind === "move" || cmd.kind === "click" || cmd.kind === "confirm"
          ? cmd.x !== undefined && cmd.y !== undefined
            ? { x: cmd.x, y: cmd.y }
            : undefined
          : cmd.kind === "custom"
          ? cmd.previewTarget
          : undefined;
      updates.push({
        id,
        op: "begin",
        rawLine,
        previewTarget,
        inputFrameCaptureTs,
        tabGeneration,
      });
    } else if (cmd.kind === "text") {
      if (cmd.text.length > streamedChars) {
        updates.push({
          id,
          op: "delta",
          typingDelta: cmd.text.slice(streamedChars),
          inputFrameCaptureTs,
          tabGeneration,
        });
      }
      cmd.alreadyStreamedLength = cmd.text.length;
    }

    updates.push({
      id,
      op: "ready",
      rawLine,
      inputFrameCaptureTs,
      tabGeneration,
      command: cmd,
    });
    return updates;
  }

  flush(inputFrameCaptureTs: number, tabGeneration: number): CommandStreamUpdate[] {
    if (this.insideThinkTag) {
      const candidate = this.thinkLineBuf.trim();
      this.thinkLineBuf = "";
      this.insideThinkTag = false;
      if (candidate && parseDslLine(candidate, this.opts) !== null) {
        return this.finalizeLine(candidate, inputFrameCaptureTs, tabGeneration) ?? [];
      }
    }
    if (!this.lineBuffer.trim()) {
      this.lineBuffer = "";
      return [];
    }
    const line = this.lineBuffer;
    this.lineBuffer = "";
    return this.finalizeLine(line, inputFrameCaptureTs, tabGeneration) ?? [];
  }

  cancelInFlight(
    reason: string,
    inputFrameCaptureTs: number,
    tabGeneration: number
  ): CommandStreamUpdate[] {
    this.lineBuffer = "";
    this.thinkLineBuf = "";
    this.insideThinkTag = false;
    this.patchLines = null;
    if (!this.activeLineId) return [];
    const id = this.activeLineId;
    this.activeLineId = null;
    this.streamedTextChars = 0;
    this.streamedInkCount = 0;
    return [
      {
        id,
        op: "cancelled",
        inputFrameCaptureTs,
        tabGeneration,
        reason,
      },
    ];
  }
}
