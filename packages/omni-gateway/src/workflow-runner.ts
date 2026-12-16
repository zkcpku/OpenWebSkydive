import fs from "node:fs";
import type { AgentOverChromeBridge } from "./bridge-agent.js";

export interface WorkflowTargetConfig {
  url?: string;
  bridgeMode?: "currentTab" | "newTabWithUrl";
}

export interface WorkflowStepSpec {
  aiTap?: string;
  aiInput?: string;
  aiSelect?: string;
  /** Target element description when `aiInput` / `aiSelect` holds the value. */
  locate?: string;
  /** Explicit text value when `aiInput` holds the target element description (Midscene v1 style). */
  value?: string;
  clearFirst?: boolean;
  pressEnter?: boolean;
  aiKeyboardPress?: string;
  aiScroll?: string | { direction?: "down" | "up" | "left" | "right"; distance?: number; locate?: string };
  aiWaitFor?: string;
  aiAssert?: string;
  errorMessage?: string;
  timeoutMs?: number;
  aiAct?: string;
  ai?: string;
  /** OpenSkydive-native multi-line or single-line Skydive DSL block (`platter`, `circle`, `click`, etc.). */
  dsl?: string;
  sleep?: number;
}

export interface WorkflowTaskSpec {
  name: string;
  flow: WorkflowStepSpec[];
}

export interface MidsceneCompatibleWorkflow {
  web?: WorkflowTargetConfig;
  target?: WorkflowTargetConfig;
  tasks: WorkflowTaskSpec[];
}

export interface WorkflowStepResult {
  index: number;
  kind: string;
  summary: string;
  durationMs: number;
  matchedFastPath?: boolean;
}

export interface WorkflowTaskResult {
  name: string;
  durationMs: number;
  steps: WorkflowStepResult[];
}

export interface WorkflowExecutionReport {
  startedAt: string;
  url: string;
  totalDurationMs: number;
  tasks: WorkflowTaskResult[];
}

interface YamlLine {
  indent: number;
  text: string;
}

function parseScalar(raw: string): unknown {
  const s = raw.trim();
  if (!s) return "";
  if (
    (s.startsWith('"') && s.endsWith('"')) ||
    (s.startsWith("'") && s.endsWith("'"))
  ) {
    const inner = s.slice(1, -1);
    return s.startsWith('"')
      ? inner.replace(/\\n/g, "\n").replace(/\\"/g, '"').replace(/\\\\/g, "\\")
      : inner.replace(/''/g, "'");
  }
  if (s === "true") return true;
  if (s === "false") return false;
  if (s === "null" || s === "~") return null;
  if (/^-?\d+(\.\d+)?$/.test(s)) return Number(s);
  return s;
}

function stripInlineComment(line: string): string {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle && line[i - 1] !== "\\") inDouble = !inDouble;
    else if (ch === "#" && !inSingle && !inDouble && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i).trimEnd();
    }
  }
  return line.trimEnd();
}

function splitKeyVal(text: string): [string, string] | null {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle && text[i - 1] !== "\\") inDouble = !inDouble;
    else if (ch === ":" && !inSingle && !inDouble && (i === text.length - 1 || /\s/.test(text[i + 1]))) {
      return [text.slice(0, i).trim(), text.slice(i + 1).trim()];
    }
  }
  return null;
}

/**
 * Zero-dependency parser for Midscene-style `.yaml` / `.yml` / `.json` browser workflows
 * (including nested maps, `- key: value` step lists, and `|` / `>` multi-line DSL blocks).
 */
export function parseMidsceneWorkflowYaml(source: string): MidsceneCompatibleWorkflow {
  const trimmed = source.trim();
  if (trimmed.startsWith("{")) {
    return JSON.parse(trimmed) as MidsceneCompatibleWorkflow;
  }

  const rawLines = source.replace(/\r\n/g, "\n").split("\n");
  const lines: Array<{ indent: number; raw: string; cleaned: string }> = rawLines.map((raw) => {
    const cleaned = stripInlineComment(raw);
    const indent = raw.match(/^ */)?.[0].length ?? 0;
    return { indent, raw, cleaned: cleaned.trim() };
  });

  let idx = 0;
  const skipBlank = () => {
    while (idx < lines.length && !lines[idx].cleaned) idx++;
  };

  const readBlockScalar = (parentIndent: number, foldNewlines: boolean): string => {
    const chunks: string[] = [];
    let blockIndent: number | null = null;
    while (idx < lines.length) {
      const cur = lines[idx];
      if (!cur.raw.trim()) {
        chunks.push("");
        idx++;
        continue;
      }
      if (cur.indent <= parentIndent) break;
      if (blockIndent === null) blockIndent = cur.indent;
      chunks.push(cur.raw.slice(Math.min(blockIndent, cur.indent)));
      idx++;
    }
    while (chunks.length > 0 && chunks[chunks.length - 1] === "") chunks.pop();
    return foldNewlines ? chunks.join(" ").trim() : `${chunks.join("\n")}\n`;
  };

  const parseNode = (minIndent: number): any => {
    skipBlank();
    if (idx >= lines.length || lines[idx].indent < minIndent) return {};

    if (lines[idx].cleaned.startsWith("- ") || lines[idx].cleaned === "-") {
      const listIndent = lines[idx].indent;
      const arr: any[] = [];
      while (idx < lines.length) {
        skipBlank();
        if (idx >= lines.length || lines[idx].indent !== listIndent) break;
        const cur = lines[idx];
        if (!cur.cleaned.startsWith("-")) break;
        const rest = cur.cleaned.slice(1).trim();
        idx++;

        if (!rest) {
          arr.push(parseNode(listIndent + 1));
          continue;
        }

        const kv = splitKeyVal(rest);
        if (!kv) {
          arr.push(parseScalar(rest));
          continue;
        }

        const itemObj: Record<string, any> = {};
        const [k, v] = kv;
        if (v === "|" || v === ">") {
          itemObj[k] = readBlockScalar(listIndent, v === ">");
        } else if (v === "") {
          itemObj[k] = parseNode(listIndent + 2);
        } else {
          itemObj[k] = parseScalar(v);
        }

        // Read sibling properties of the same list-item map at indent > listIndent
        while (idx < lines.length) {
          skipBlank();
          if (idx >= lines.length || lines[idx].indent <= listIndent) break;
          if (lines[idx].cleaned.startsWith("-")) break;
          const propIndent = lines[idx].indent;
          const subKv = splitKeyVal(lines[idx].cleaned);
          if (!subKv) {
            idx++;
            continue;
          }
          idx++;
          const [sk, sv] = subKv;
          if (sv === "|" || sv === ">") {
            itemObj[sk] = readBlockScalar(propIndent, sv === ">");
          } else if (sv === "") {
            itemObj[sk] = parseNode(propIndent + 1);
          } else {
            itemObj[sk] = parseScalar(sv);
          }
        }
        arr.push(itemObj);
      }
      return arr;
    }

    const mapIndent = lines[idx].indent;
    const obj: Record<string, any> = {};
    while (idx < lines.length) {
      skipBlank();
      if (idx >= lines.length || lines[idx].indent < mapIndent) break;
      if (lines[idx].indent > mapIndent || lines[idx].cleaned.startsWith("-")) break;
      const kv = splitKeyVal(lines[idx].cleaned);
      if (!kv) {
        idx++;
        continue;
      }
      const curIndent = lines[idx].indent;
      idx++;
      const [k, v] = kv;
      if (v === "|" || v === ">") {
        obj[k] = readBlockScalar(curIndent, v === ">");
      } else if (v === "") {
        obj[k] = parseNode(curIndent + 1);
      } else {
        obj[k] = parseScalar(v);
      }
    }
    return obj;
  };

  const parsed = parseNode(0) as Partial<MidsceneCompatibleWorkflow>;
  if (!Array.isArray(parsed.tasks)) {
    throw new Error("Invalid workflow YAML: top-level `tasks` array is required.");
  }
  return parsed as MidsceneCompatibleWorkflow;
}

export function loadMidsceneWorkflowFile(filePath: string): MidsceneCompatibleWorkflow {
  return parseMidsceneWorkflowYaml(fs.readFileSync(filePath, "utf8"));
}

/**
 * Executes a parsed `MidsceneCompatibleWorkflow` against a connected `AgentOverChromeBridge`
 * instance, utilizing the `<35ms` 9-step AXTree fast-path and native Skydive DSL execution.
 */
export async function runWorkflowOnBridge(
  agent: AgentOverChromeBridge,
  workflow: MidsceneCompatibleWorkflow,
  options: { connectTimeoutMs?: number; navigateIfUrlProvided?: boolean } = {}
): Promise<WorkflowExecutionReport> {
  const startedAt = new Date().toISOString();
  const tAll = performance.now();
  const targetCfg = workflow.web ?? workflow.target ?? {};
  const connectTimeout = options.connectTimeoutMs ?? 30_000;

  let session = await agent.connectCurrentTab({ timeout: connectTimeout });
  if (
    targetCfg.url &&
    (options.navigateIfUrlProvided ?? targetCfg.bridgeMode === "newTabWithUrl")
  ) {
    session = await agent.connectNewTabWithUrl(targetCfg.url, { timeout: connectTimeout });
  }

  const taskResults: WorkflowTaskResult[] = [];

  for (const task of workflow.tasks) {
    const tTask = performance.now();
    const stepResults: WorkflowStepResult[] = [];
    const flow = Array.isArray(task.flow) ? task.flow : [];

    for (let i = 0; i < flow.length; i++) {
      const step = flow[i];
      const tStep = performance.now();

      if (step.aiInput !== undefined) {
        const hasExplicitValue = step.value !== undefined;
        const textValue = String(hasExplicitValue ? step.value : step.aiInput);
        const targetLabel = String(hasExplicitValue ? step.aiInput : step.locate ?? "");
        if (!targetLabel) {
          throw new Error(`Step #${i + 1} in "${task.name}": \`aiInput\` requires \`locate\` (or \`value\`).`);
        }
        const res = await agent.aiInput(textValue, targetLabel, {
          clearFirst: Boolean(step.clearFirst),
          pressEnter: Boolean(step.pressEnter),
        });
        stepResults.push({
          index: i + 1,
          kind: "aiInput",
          summary: `aiInput "${textValue}" -> "${targetLabel}"`,
          durationMs: Math.round((performance.now() - tStep) * 10) / 10,
          matchedFastPath: res.matchedFastPath,
        });
      } else if (step.aiSelect !== undefined) {
        const targetLabel = String(step.locate ?? "");
        if (!targetLabel) {
          throw new Error(`Step #${i + 1} in "${task.name}": \`aiSelect\` requires \`locate\`.`);
        }
        const res = await agent.aiSelect(String(step.aiSelect), targetLabel);
        stepResults.push({
          index: i + 1,
          kind: "aiSelect",
          summary: `aiSelect "${step.aiSelect}" -> "${targetLabel}"`,
          durationMs: Math.round((performance.now() - tStep) * 10) / 10,
          matchedFastPath: res.matchedFastPath,
        });
      } else if (step.aiTap !== undefined) {
        const res = await agent.aiTap(String(step.aiTap));
        stepResults.push({
          index: i + 1,
          kind: "aiTap",
          summary: `aiTap "${step.aiTap}"`,
          durationMs: Math.round((performance.now() - tStep) * 10) / 10,
          matchedFastPath: res.matchedFastPath,
        });
      } else if (step.aiKeyboardPress !== undefined) {
        await agent.aiKeyboardPress(String(step.aiKeyboardPress));
        stepResults.push({
          index: i + 1,
          kind: "aiKeyboardPress",
          summary: `aiKeyboardPress "${step.aiKeyboardPress}"`,
          durationMs: Math.round((performance.now() - tStep) * 10) / 10,
        });
      } else if (step.aiScroll !== undefined) {
        const scrollCfg =
          typeof step.aiScroll === "string"
            ? { direction: step.aiScroll as "down" | "up" | "left" | "right" }
            : step.aiScroll;
        await agent.aiScroll(scrollCfg, scrollCfg.locate ?? step.locate);
        stepResults.push({
          index: i + 1,
          kind: "aiScroll",
          summary: `aiScroll ${scrollCfg.direction ?? "down"} (${scrollCfg.distance ?? 360}px)`,
          durationMs: Math.round((performance.now() - tStep) * 10) / 10,
        });
      } else if (step.aiWaitFor !== undefined) {
        await agent.aiWaitFor(String(step.aiWaitFor), { timeoutMs: step.timeoutMs });
        stepResults.push({
          index: i + 1,
          kind: "aiWaitFor",
          summary: `aiWaitFor "${step.aiWaitFor}"`,
          durationMs: Math.round((performance.now() - tStep) * 10) / 10,
        });
      } else if (step.aiAssert !== undefined) {
        await agent.aiAssert(String(step.aiAssert), step.errorMessage, { timeoutMs: step.timeoutMs });
        stepResults.push({
          index: i + 1,
          kind: "aiAssert",
          summary: `aiAssert "${step.aiAssert}"`,
          durationMs: Math.round((performance.now() - tStep) * 10) / 10,
        });
      } else if (step.dsl !== undefined) {
        const script = String(step.dsl).endsWith("\n") ? String(step.dsl) : `${step.dsl}\n`;
        await agent.execDsl(script, step.timeoutMs);
        stepResults.push({
          index: i + 1,
          kind: "dsl",
          summary: `dsl (${script.trim().split("\n").length} lines)`,
          durationMs: Math.round((performance.now() - tStep) * 10) / 10,
        });
      } else if (step.sleep !== undefined) {
        const ms = Math.max(0, Number(step.sleep) || 0);
        await new Promise((r) => setTimeout(r, ms));
        stepResults.push({
          index: i + 1,
          kind: "sleep",
          summary: `sleep ${ms}ms`,
          durationMs: Math.round((performance.now() - tStep) * 10) / 10,
        });
      } else if (step.aiAct !== undefined || step.ai !== undefined) {
        const prompt = String(step.aiAct ?? step.ai);
        await agent.aiAct(prompt);
        stepResults.push({
          index: i + 1,
          kind: "aiAct",
          summary: `aiAct "${prompt}"`,
          durationMs: Math.round((performance.now() - tStep) * 10) / 10,
        });
      }
    }

    taskResults.push({
      name: task.name,
      durationMs: Math.round((performance.now() - tTask) * 10) / 10,
      steps: stepResults,
    });
  }

  return {
    startedAt,
    url: session.url,
    totalDurationMs: Math.round((performance.now() - tAll) * 10) / 10,
    tasks: taskResults,
  };
}
