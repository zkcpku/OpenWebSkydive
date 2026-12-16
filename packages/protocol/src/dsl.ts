import type {
  CommandStreamUpdate,
  CoordinateSpace,
  CursorSpeedPreset,
  DslCommand,
  Point2D,
  TypographyStyle,
} from "./events.js";

export interface DslParseContext {
  coordSpace?: CoordinateSpace;
  viewportWidth?: number;
  viewportHeight?: number;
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

/**
 * Logarithmic Fitts-law pointer speed calibration:
 * - `deliberate`: 2,600 pt/s
 * - `balanced`: 5,200 pt/s
 * - `fast` or explicit rate > 5,200 pt/s: 0 ms immediate teleport!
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
  // Logarithmic Fitts-like curve calibrated at 600pt reference distance
  const refMs = (600 / baseSpeed) * 1000;
  const scaled = refMs * (Math.log2(1 + distancePx / 75) / Math.log2(1 + 600 / 75));
  return Math.max(12, Math.min(320, Math.round(scaled)));
}

function mapCoord(rawX: number, rawY: number, ctx: DslParseContext): Point2D {
  if (ctx.coordSpace === "norm1000" && ctx.viewportWidth && ctx.viewportHeight) {
    return {
      x: Math.round((rawX / 1000) * ctx.viewportWidth),
      y: Math.round((rawY / 1000) * ctx.viewportHeight),
    };
  }
  return { x: Math.round(rawX), y: Math.round(rawY) };
}

function parsePair(token: string, ctx: DslParseContext, isRelative = false): Point2D | null {
  const m = token.trim().match(/^([+-]?\d+(?:\.\d+)?)\s*,\s*([+-]?\d+(?:\.\d+)?)$/);
  if (!m) return null;
  if (isRelative) {
    return { x: Math.round(Number(m[1])), y: Math.round(Number(m[2])) };
  }
  return mapCoord(Number(m[1]), Number(m[2]), ctx);
}

/**
 * Normalizes minor VLM formatting slips (e.g. `- click(320, 180)` -> `click 320,180`)
 * while leaving valid Skydive lines untouched.
 */
function normalizeCandidateLine(rawLine: string): string {
  let s = rawLine.trim();
  if (!s) return "";
  // Strip markdown list prefix only if followed by a known command keyword
  s = s.replace(/^(?:[-*]|\d+\.)\s+(?=(?:move|click|double_click|triple_click|drag|scroll|text|press|hold|release|hotkey|goto|back|peek|confirm|sleep|wait|inspect|platter|box|rect|fill|circle|arc|line|polyline|label|ink|pen|bg|eraser|clear|task|vfs|context|say|idle|stop|hangup)\b)/i, "");
  // Convert `click(320, 180)` or `move(500, 300)` into `click 320,180`
  const fnCall = s.match(/^(move|click|double_click|triple_click|scroll)\s*\(\s*([^)]+)\s*\)$/i);
  if (fnCall) {
    const verb = fnCall[1];
    const args = fnCall[2].replace(/\s*,\s*/g, ",");
    return `${verb} ${args}`;
  }
  return s;
}

/**
 * Parses a single compact Skydive DSL line (`Start each command on its own line`).
 */
export function parseDslLine(rawLine: string, ctx: DslParseContext = {}): DslCommand | null {
  const trimmed = normalizeCandidateLine(rawLine);
  if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("//") || trimmed.startsWith("```")) {
    return null;
  }

  const lower = trimmed.toLowerCase();
  if (lower === "idle" || lower === "<idle>") {
    return { kind: "idle", scope: "passive" };
  }
  if (lower === "inspect" || lower === "inspect full") {
    return {
      kind: "inspect",
      ...(lower === "inspect full" ? { full: true } : {}),
      scope: "passive",
    };
  }
  if (lower === "clear" || lower === "annotations.clear") {
    return { kind: "clear", scope: "drawing" };
  }
  if (lower === "back") {
    return { kind: "back", scope: "navigation" };
  }
  if (lower === "confirm.cancel") {
    return { kind: "confirm_cancel", scope: "passive" };
  }
  if (lower === "hangup") {
    return { kind: "stop", hangup: true, scope: "passive" };
  }
  if (lower === "stop" || lower.startsWith("stop ")) {
    const summary = trimmed.slice(4).trim() || undefined;
    return { kind: "stop", summary, scope: "passive" };
  }
  if (lower === "release") {
    return { kind: "release", scope: "passive" };
  }

  // release <target> / hold <target>
  const releaseTarget = trimmed.match(/^release\s+([^\s]+)$/i);
  if (releaseTarget) {
    return { kind: "release", target: releaseTarget[1], scope: "passive" };
  }
  const holdTarget = trimmed.match(/^hold\s+([^\s]+)$/i);
  if (holdTarget) {
    const t = holdTarget[1];
    const isMouse = /^(left|right|middle)$/i.test(t);
    return {
      kind: "hold",
      target: t,
      scope: isMouse ? "mouseButton" : "keyboard",
    };
  }

  // move X,Y [SPEED] | moveX,Y | move +DX,-DY [SPEED]
  const moveMatch = trimmed.match(
    /^move\s*([+-]?\d+(?:\.\d+)?)\s*,\s*([+-]?\d+(?:\.\d+)?)(?:\s+(\d+(?:\.\d+)?))?$/i
  );
  if (moveMatch) {
    const rawX = moveMatch[1];
    const rawY = moveMatch[2];
    const isRel = rawX.startsWith("+") || rawX.startsWith("-") || rawY.startsWith("+") || rawY.startsWith("-");
    const pt = isRel
      ? { x: Math.round(Number(rawX)), y: Math.round(Number(rawY)) }
      : mapCoord(Number(rawX), Number(rawY), ctx);
    const speed = moveMatch[3] ? Number(moveMatch[3]) : undefined;
    return {
      kind: "move",
      x: pt.x,
      y: pt.y,
      relative: isRel || undefined,
      speed,
      scope: "pointer",
    };
  }

  // angle DEGREES
  const angleMatch = trimmed.match(/^angle\s+(-?\d+(?:\.\d+)?)$/i);
  if (angleMatch) {
    const deg = Math.max(-360, Math.min(360, Number(angleMatch[1])));
    return { kind: "angle", degrees: deg, scope: "pointer" };
  }

  // click [left|right|middle] [X,Y] | double_click [X,Y] | triple_click [X,Y]
  const clickMatch = trimmed.match(
    /^(click|double_click|triple_click)(?:\s+(left|right|middle))?(?:\s+(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?))?$/i
  );
  if (clickMatch) {
    const verb = clickMatch[1].toLowerCase();
    const count: 1 | 2 | 3 = verb === "triple_click" ? 3 : verb === "double_click" ? 2 : 1;
    const button = (clickMatch[2]?.toLowerCase() as "left" | "right" | "middle") ?? "left";
    if (clickMatch[3] !== undefined && clickMatch[4] !== undefined) {
      const pt = mapCoord(Number(clickMatch[3]), Number(clickMatch[4]), ctx);
      return { kind: "click", button, count, x: pt.x, y: pt.y, scope: "mouseButton" };
    }
    return { kind: "click", button, count, scope: "mouseButton" };
  }

  // drag X1,Y1 X2,Y2 [X3,Y3 ...] [@SPEED] | drag X1,Y1,X2,Y2
  const drag4Match = trimmed.match(
    /^drag\s+(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)(?:\s+@(\d+(?:\.\d+)?))?$/i
  );
  if (drag4Match) {
    const p1 = mapCoord(Number(drag4Match[1]), Number(drag4Match[2]), ctx);
    const p2 = mapCoord(Number(drag4Match[3]), Number(drag4Match[4]), ctx);
    const speed = drag4Match[5] ? Number(drag4Match[5]) : undefined;
    return { kind: "drag", waypoints: [p1, p2], speed, scope: "mouseButton" };
  }
  if (/^drag\s+/i.test(trimmed)) {
    const tokens = trimmed.slice(4).trim().split(/\s+/);
    const waypoints: Point2D[] = [];
    let speed: number | undefined;
    for (const tok of tokens) {
      if (tok.startsWith("@")) {
        speed = Number(tok.slice(1)) || undefined;
      } else {
        const pt = parsePair(tok, ctx);
        if (pt) waypoints.push(pt);
      }
    }
    if (waypoints.length >= 2) {
      return { kind: "drag", waypoints, speed, scope: "mouseButton" };
    }
  }

  // scroll down|up|left|right [PX] | scroll X,Y down|up [PX] | scroll X,Y DY | scrollDY | scroll DY[,DX]
  const scrollDirMatch = trimmed.match(
    /^scroll(?:\s+([+-]?\d+(?:\.\d+)?\s*,\s*[+-]?\d+(?:\.\d+)?))?\s+(down|up|left|right)(?:\s+(\d+))?$/i
  );
  if (scrollDirMatch) {
    const pt = scrollDirMatch[1] ? parsePair(scrollDirMatch[1], ctx) : null;
    const dir = scrollDirMatch[2].toLowerCase();
    const mag = scrollDirMatch[3] ? Math.max(40, Number(scrollDirMatch[3])) : dir === "left" || dir === "right" ? 360 : 520;
    return {
      kind: "scroll",
      dy: dir === "down" ? mag : dir === "up" ? -mag : 0,
      dx: dir === "right" ? mag : dir === "left" ? -mag : 0,
      ...(pt ? { x: pt.x, y: pt.y } : {}),
      scope: "pointer",
    };
  }
  const scrollTargetNumMatch = trimmed.match(
    /^scroll\s+([+-]?\d+(?:\.\d+)?\s*,\s*[+-]?\d+(?:\.\d+)?)\s+(-?\d+)(?:\s*,\s*(-?\d+))?$/i
  );
  if (scrollTargetNumMatch) {
    const pt = parsePair(scrollTargetNumMatch[1], ctx);
    if (pt) {
      return {
        kind: "scroll",
        x: pt.x,
        y: pt.y,
        dy: Number(scrollTargetNumMatch[2]),
        dx: scrollTargetNumMatch[3] !== undefined ? Number(scrollTargetNumMatch[3]) : 0,
        scope: "pointer",
      };
    }
  }
  const scrollMatch = trimmed.match(/^scroll\s*(-?\d+)(?:\s*,\s*(-?\d+))?$/i);
  if (scrollMatch) {
    return {
      kind: "scroll",
      dy: Number(scrollMatch[1]),
      dx: scrollMatch[2] !== undefined ? Number(scrollMatch[2]) : 0,
      scope: "pointer",
    };
  }

  // text CONTENT
  if (/^text\s+/i.test(rawLine.trimStart())) {
    const leadingTrimmed = rawLine.trimStart();
    const content = leadingTrimmed.replace(/^text\s/i, "").replace(/\r?\n$/, "");
    return { kind: "text", text: content, scope: "keyboard" };
  }

  // press KEY / hotkey MOD+KEY
  const pressMatch = trimmed.match(/^press\s+([^\s]+)$/i);
  if (pressMatch) {
    return { kind: "press", key: pressMatch[1], scope: "keyboard" };
  }
  const hotkeyMatch = trimmed.match(/^hotkey\s+([^\s]+)$/i);
  if (hotkeyMatch) {
    const keys = hotkeyMatch[1].split("+").map((k) => k.trim()).filter(Boolean);
    return { kind: "hotkey", keys, scope: "keyboard" };
  }

  // select X,Y : OPTION_TEXT
  const selectMatch = trimmed.match(
    /^select\s+(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*:\s*(.+)$/i
  );
  if (selectMatch) {
    const pt = mapCoord(Number(selectMatch[1]), Number(selectMatch[2]), ctx);
    return {
      kind: "select",
      x: pt.x,
      y: pt.y,
      option: selectMatch[3].trim(),
      scope: "mouseButton",
    };
  }

  // goto URL / peek TAB_ID
  const gotoMatch = trimmed.match(/^goto\s+(https?:\/\/\S+|about:\S+|file:\/\/\S+)$/i);
  if (gotoMatch) {
    return { kind: "goto", url: gotoMatch[1], scope: "navigation" };
  }
  const peekMatch = trimmed.match(/^peek\s+(?:tab#)?(\d+)$/i);
  if (peekMatch) {
    return { kind: "peek", tabId: Number(peekMatch[1]), scope: "passive" };
  }

  // confirm MS X,Y [: REASON]
  const confirmMatch = trimmed.match(
    /^confirm\s+(\d+)\s+(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)(?:\s*:\s*(.+))?$/i
  );
  if (confirmMatch) {
    const pt = mapCoord(Number(confirmMatch[2]), Number(confirmMatch[3]), ctx);
    return {
      kind: "confirm",
      durationMs: Number(confirmMatch[1]),
      x: pt.x,
      y: pt.y,
      reason: confirmMatch[4]?.trim() || "Sensitive action requires human approval",
      scope: "mouseButton",
    };
  }

  // sleep [MS] & wait TIMESTAMP
  const sleepMatch = trimmed.match(/^sleep(?:\s+(\d+))?$/i);
  if (sleepMatch) {
    return {
      kind: "sleep",
      durationMs: sleepMatch[1] !== undefined ? Number(sleepMatch[1]) : 250,
      scope: "passive",
    };
  }
  const waitMatch = trimmed.match(/^wait\s+(\d+(?:\.\d+)?)$/i);
  if (waitMatch) {
    return { kind: "wait", monotonicSec: Number(waitMatch[1]), scope: "passive" };
  }

  // platter X1,Y1,X2,Y2 | platter X1,Y1 X2,Y2 [tint COLOR] [radius N] [id NAME]
  const platterMatch = trimmed.match(
    /^platter\s+(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)(?:\s*,\s*|\s+)(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)(.*)$/i
  );
  if (platterMatch) {
    const p1 = mapCoord(Number(platterMatch[1]), Number(platterMatch[2]), ctx);
    const p2 = mapCoord(Number(platterMatch[3]), Number(platterMatch[4]), ctx);
    const rest = platterMatch[5] ?? "";
    const tint = rest.match(/\btint\s+(#[0-9a-fA-F]{3,8}|[a-zA-Z]+)/i)?.[1] ??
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

  // box / rect / fill X1,Y1,X2,Y2 | X1,Y1 X2,Y2 [COLOR] [fill COLOR] [stroke COLOR] [width N] [id NAME]
  const boxMatch = trimmed.match(
    /^(box|rect|fill)\s+(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)(?:\s*,\s*|\s+)(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)(.*)$/i
  );
  if (boxMatch) {
    const verb = boxMatch[1].toLowerCase();
    const p1 = mapCoord(Number(boxMatch[2]), Number(boxMatch[3]), ctx);
    const p2 = mapCoord(Number(boxMatch[4]), Number(boxMatch[5]), ctx);
    const rest = boxMatch[6]?.trim() ?? "";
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
      fillColor: fillMatch ?? (verb === "fill" ? color : undefined),
      width,
      id,
      scope: "drawing",
    };
  }

  // circle CX,CY,R | circle CX,CY R [COLOR] [width N] [id NAME]
  const circleMatch = trimmed.match(
    /^circle\s+(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)(?:\s*,\s*|\s+)(\d+(?:\.\d+)?)(.*)$/i
  );
  if (circleMatch) {
    const c = mapCoord(Number(circleMatch[1]), Number(circleMatch[2]), ctx);
    const rawR = Number(circleMatch[3]);
    const scaledR =
      ctx.coordSpace === "norm1000" && ctx.viewportWidth
        ? Math.max(8, Math.round((rawR / 1000) * ctx.viewportWidth))
        : Math.round(rawR);
    const rest = circleMatch[4]?.trim() ?? "";
    const color = rest.match(/(#[0-9a-fA-F]{3,8}|[a-zA-Z]+)/)?.[1] ?? "#38bdf8";
    const width = Number(rest.match(/\bwidth\s+(\d+)/i)?.[1] ?? 2);
    const id = rest.match(/\bid\s+([\w-]+)/i)?.[1];
    return {
      kind: "circle",
      cx: c.x,
      cy: c.y,
      r: scaledR,
      color,
      width,
      id,
      scope: "drawing",
    };
  }

  // arc CX,CY,R,START,END | arc CX,CY R START END [COLOR]
  const arcMatch = trimmed.match(
    /^arc\s+(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)(?:\s*,\s*|\s+)(\d+(?:\.\d+)?)(?:\s*,\s*|\s+)(-?\d+(?:\.\d+)?)(?:\s*,\s*|\s+)(-?\d+(?:\.\d+)?)(.*)$/i
  );
  if (arcMatch) {
    const c = mapCoord(Number(arcMatch[1]), Number(arcMatch[2]), ctx);
    const rawR = Number(arcMatch[3]);
    const scaledR =
      ctx.coordSpace === "norm1000" && ctx.viewportWidth
        ? Math.max(8, Math.round((rawR / 1000) * ctx.viewportWidth))
        : Math.round(rawR);
    const rest = arcMatch[6]?.trim() ?? "";
    const color = rest.match(/(#[0-9a-fA-F]{3,8}|[a-zA-Z]+)/)?.[1] ?? "#38bdf8";
    const width = Number(rest.match(/\bwidth\s+(\d+)/i)?.[1] ?? 2);
    const id = rest.match(/\bid\s+([\w-]+)/i)?.[1];
    return {
      kind: "arc",
      cx: c.x,
      cy: c.y,
      r: scaledR,
      startDeg: Number(arcMatch[4]),
      endDeg: Number(arcMatch[5]),
      color,
      width,
      id,
      scope: "drawing",
    };
  }

  // line X1,Y1,X2,Y2 [COLOR] | line|polyline X1,Y1 X2,Y2 ... [COLOR]
  const line4Match = trimmed.match(
    /^line\s+(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)(.*)$/i
  );
  if (line4Match) {
    const p1 = mapCoord(Number(line4Match[1]), Number(line4Match[2]), ctx);
    const p2 = mapCoord(Number(line4Match[3]), Number(line4Match[4]), ctx);
    const rest = line4Match[5]?.trim() ?? "";
    const color = rest.match(/(#[0-9a-fA-F]{3,8}|[a-zA-Z]+)/)?.[1] ?? "#38bdf8";
    return { kind: "line", points: [p1, p2], color, scope: "drawing" };
  }
  if (/^(?:polyline|line)\s+/i.test(trimmed)) {
    const tokens = trimmed.replace(/^(?:polyline|line)\s+/i, "").trim().split(/\s+/);
    const pts: Point2D[] = [];
    let color = "#38bdf8";
    for (const tok of tokens) {
      const p = parsePair(tok, ctx);
      if (p) pts.push(p);
      else if (/^(#[0-9a-fA-F]{3,8}|[a-zA-Z]+)$/.test(tok)) color = tok;
    }
    if (pts.length >= 2) return { kind: "line", points: pts, color, scope: "drawing" };
  }

  // label X,Y [COLOR] [style STYLE] [emphasized] [id NAME] : TEXT
  const labelMatch = trimmed.match(
    /^label\s+(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)(.*?)\s*:\s*(.+)$/i
  );
  if (labelMatch) {
    const pt = mapCoord(Number(labelMatch[1]), Number(labelMatch[2]), ctx);
    const mods = labelMatch[3]?.trim() ?? "";
    const styleCandidate = mods.match(/\bstyle\s+([a-z0-9]+)/i)?.[1]?.toLowerCase() as TypographyStyle | undefined;
    const style: TypographyStyle = styleCandidate && VALID_STYLES.has(styleCandidate) ? styleCandidate : "callout";
    const emphasized = /\bemphasized\b/i.test(mods);
    const id = mods.match(/\bid\s+([\w-]+)/i)?.[1];
    const color = mods.match(/(#[0-9a-fA-F]{3,8})\b/)?.[1] ??
      mods.split(/\s+/).find((w) => /^[a-zA-Z]+$/.test(w) && !["style", "emphasized", "id", style].includes(w.toLowerCase())) ??
      "#38bdf8";
    return {
      kind: "label",
      x: pt.x,
      y: pt.y,
      color,
      style,
      emphasized: emphasized || undefined,
      id,
      text: labelMatch[4].trim(),
      scope: "drawing",
    };
  }

  // text1 [#COLOR] [SIZE] X,Y:TEXT (handwritten callout text annotation)
  const text1Match = trimmed.match(
    /^text1(?:\s+(#[0-9a-fA-F]{3,8}|[a-zA-Z]+))?(?:\s+(\d+))?\s+(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*:\s*(.+)$/i
  );
  if (text1Match) {
    const color = text1Match[1] ?? "#facc15";
    const size = Number(text1Match[2] ?? 15);
    const pt = mapCoord(Number(text1Match[3]), Number(text1Match[4]), ctx);
    const style: TypographyStyle = size >= 22 ? "title2" : size >= 17 ? "headline" : "callout";
    return {
      kind: "label",
      x: pt.x,
      y: pt.y,
      color,
      style,
      emphasized: true,
      text: text1Match[5].trim(),
      scope: "drawing",
    };
  }

  // ink / pen / pen2..7 / bg / eraser [@SPEED] X1,Y1 X2,Y2 ... [COLOR]
  const inkHead = trimmed.match(/^(ink|pen[2-7]?|bg|eraser)\s+(.+)$/i);
  if (inkHead) {
    const rawTool = inkHead[1].toLowerCase();
    const tool: "pen" | "bg" | "eraser" =
      rawTool === "bg" ? "bg" : rawTool === "eraser" ? "eraser" : "pen";
    const penVariant = rawTool.startsWith("pen") ? Number(rawTool.slice(3) || "1") : 1;
    const penWidthMap: Record<number, number> = { 1: 3.2, 2: 2.0, 3: 4.5, 4: 6.0, 5: 7.5, 6: 9.0, 7: 11.0 };
    const penWidth = tool === "bg" ? 18 : penWidthMap[penVariant] ?? 3.2;

    // Normalize 4-comma form `bg X1,Y1,X2,Y2 #facc15` -> `bg X1,Y1 X2,Y2 #facc15`
    const normalizedTail = inkHead[2].replace(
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
        const pt = parsePair(tok, ctx);
        if (pt) points.push(pt);
        else if (/^(#[0-9a-fA-F]{3,8}|[a-zA-Z]+)$/.test(tok) && !["on", "off", "move", "down", "up", "color"].includes(tok.toLowerCase())) {
          color = tok;
        }
      }
    }
    if (points.length > 0 || tool === "eraser") {
      return { kind: "ink", tool, points, color, penWidth, speedMultiplier, scope: "drawing" };
    }
  }

  // Task management: task [v1] : SUMMARY | task.title v1 : SUMMARY | task.activate v1 | task.queue v2 : SUMMARY | task.finish [v1] | task.dismiss [v1]
  const taskDotMatch = trimmed.match(
    /^task\.(request|title|activate|queue|finish|dismiss)(?:\s+([\w-]+))?(?:\s*:\s*(.+))?$/i
  );
  if (taskDotMatch) {
    const op = taskDotMatch[1].toLowerCase() as
      | "request"
      | "title"
      | "activate"
      | "queue"
      | "finish"
      | "dismiss";
    const rawSummary = taskDotMatch[3]?.trim();
    const summary = rawSummary
      ? new TextDecoder().decode(new TextEncoder().encode(rawSummary).slice(0, 512))
      : undefined;
    return {
      kind: "task",
      op,
      alias: (taskDotMatch[2] || "v1").toLowerCase(),
      summary,
      scope: "passive",
    };
  }
  const taskSimpleMatch = trimmed.match(/^task\s+(v\d+|[\w-]+)\s*:\s*(.+)$/i);
  if (taskSimpleMatch) {
    const rawSummary = taskSimpleMatch[2].trim();
    const bytes = new TextEncoder().encode(rawSummary);
    const summary =
      bytes.byteLength <= 512 ? rawSummary : new TextDecoder().decode(bytes.slice(0, 512));
    return {
      kind: "task",
      op: "request",
      alias: taskSimpleMatch[1].toLowerCase(),
      summary,
      scope: "passive",
    };
  }

  // VFS commands: vfs.list [path] | vfs.read path [offset limit] | vfs.write path : content | vfs.append path : content | vfs.search -- query
  const vfsSearch = trimmed.match(/^vfs\.search\s+--\s+(.+)$/i);
  if (vfsSearch) {
    return { kind: "vfs", op: "search", content: vfsSearch[1].trim(), scope: "passive" };
  }
  const vfsWrite = trimmed.match(/^vfs\.(write|append)\s+([^\s:]+)\s*:\s*(.+)$/i);
  if (vfsWrite) {
    return {
      kind: "vfs",
      op: vfsWrite[1].toLowerCase() as "write" | "append",
      path: vfsWrite[2],
      content: vfsWrite[3],
      scope: "passive",
    };
  }
  const vfsRead = trimmed.match(/^vfs\.read\s+([^\s]+)(?:\s+(\d+)\s+(\d+))?$/i);
  if (vfsRead) {
    return {
      kind: "vfs",
      op: "read",
      path: vfsRead[1],
      offset: vfsRead[2] ? Number(vfsRead[2]) : undefined,
      limit: vfsRead[3] ? Number(vfsRead[3]) : undefined,
      scope: "passive",
    };
  }
  if (/^vfs\.list(?:\s+\S+)?$/i.test(trimmed)) {
    const path = trimmed.slice(8).trim() || undefined;
    return { kind: "vfs", op: "list", path, scope: "passive" };
  }

  // Context window commands: context.remaining | context.new [summary]
  if (/^context\.remaining$/i.test(trimmed)) {
    return { kind: "context", op: "remaining", scope: "passive" };
  }
  const ctxNew = trimmed.match(/^(?:context\.new|newContext)(?:\s*:\s*|\s+)?(.*)$/i);
  if (ctxNew && /^(?:context\.new|newContext)\b/i.test(trimmed)) {
    return {
      kind: "context",
      op: "new",
      summary: ctxNew[1]?.trim() || undefined,
      scope: "passive",
    };
  }

  // History commands: history.windows | history.items [windowId]
  if (/^history\.windows$/i.test(trimmed)) {
    return { kind: "history", op: "windows", scope: "passive" };
  }
  const histItems = trimmed.match(/^history\.items(?:\s+#?(\d+))?$/i);
  if (histItems) {
    return {
      kind: "history",
      op: "items",
      windowId: histItems[1] ? Number(histItems[1]) : undefined,
      scope: "passive",
    };
  }

  // say : TEXT
  const sayMatch = trimmed.match(/^say\s*:\s*(.+)$/i) ?? trimmed.match(/^say\s+(.+)$/i);
  if (sayMatch) {
    return { kind: "say", text: sayMatch[1].trim(), scope: "passive" };
  }

  return null;
}

export interface StreamingDslParserOptions extends DslParseContext {
  idPrefix?: string;
  enableLiveTyping?: boolean;
  onThinkingDelta?: (delta: string) => void;
}

/**
 * Stateful streaming DSL parser implementing Skydive's 4-stage state machine
 * (`begin -> delta -> ready -> cancelled`), `<think>` stripping, speculative
 * LiveTyping & Ink deltas, and multi-line `*** Begin Patch ... *** End Patch` blocks.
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
  private opts: StreamingDslParserOptions;

  constructor(opts: StreamingDslParserOptions = {}) {
    this.opts = {
      enableLiveTyping: true,
      idPrefix: "cmd",
      ...opts,
    };
  }

  updateContext(ctx: Partial<DslParseContext>): void {
    Object.assign(this.opts, ctx);
  }

  feed(
    tokenDelta: string,
    inputFrameCaptureTs: number,
    tabGeneration: number
  ): CommandStreamUpdate[] {
    const updates: CommandStreamUpdate[] = [];
    if (!tokenDelta) return updates;

    let remaining = tokenDelta.replace(/<\|[^|>]+\|>/g, "");
    if (!remaining) return updates;
    while (remaining.length > 0) {
      if (this.insideThinkTag) {
        const closeIdx = remaining.indexOf("</think>");
        if (closeIdx === -1) {
          // Guard against Qwen3 / MiniCPM-o emitting an unclosed `<think>\n` when `enable_thinking=False`
          // followed directly by valid Skydive DSL lines (`click X,Y`, `move X,Y`, `confirm ...`, `idle`).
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
        const finishedLine = this.lineBuffer.replace(/\r$/, "");
        this.lineBuffer = "";
        const finalize = this.finalizeLine(finishedLine, inputFrameCaptureTs, tabGeneration);
        if (finalize) updates.push(...finalize);
      } else {
        this.lineBuffer += ch;
      }
    }

    if (!this.patchLines) {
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

    if (this.opts.enableLiveTyping && /^text\s/i.test(leading)) {
      const body = leading.replace(/^text\s/i, "");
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

    if (/^(?:ink|pen[2-7]?|bg)\s+/i.test(leading) && /\s$/.test(leading)) {
      const tokens = leading.replace(/^(?:ink|pen[2-7]?|bg)\s+/i, "").trim().split(/\s+/);
      const pts: Point2D[] = [];
      for (const tok of tokens) {
        const p = parsePair(tok, this.opts);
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

    // Speculative pre-newline cursor flight (`Pipeline Overlapping`):
    // As soon as `move X,Y `, `click X,Y `, or `confirm MS X,Y :` coordinates finish streaming
    // (before `\n` or `: reason` finishes decoding!), launch `begin` with `previewTarget`!
    if (!this.activeLineId) {
      const preCoord = leading.match(
        /^(?:move\s*|click(?:\s+(?:left|right|middle))?\s+|double_click\s+|triple_click\s+|confirm\s+\d+\s+)(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)(?:\s|:)/i
      );
      if (preCoord) {
        this.activeLineId = this.allocateId();
        const pt = mapCoord(Number(preCoord[1]), Number(preCoord[2]), this.opts);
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

    return null;
  }

  private finalizeLine(
    rawLine: string,
    inputFrameCaptureTs: number,
    tabGeneration: number
  ): CommandStreamUpdate[] | null {
    const trimmed = rawLine.trim();

    // Multi-line VFS `*** Begin Patch` ... `*** End Patch` accumulator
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
