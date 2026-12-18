import readline from "node:readline";
import type { DuplexFlagValue } from "@openskydive/protocol";
import { AgentOverChromeBridge } from "./bridge-agent.js";

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, any>;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string };
}

export const OPENSKYDIVE_MCP_TOOLS = [
  {
    name: "openskydive_inspect",
    description:
      "Inspect the live Chrome tab's 9-step structurally pruned Accessibility Tree with exact @(x,y) coordinates in <5ms.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "openskydive_tap",
    description:
      "Click an interactive element on the live Chrome tab by its visible label or text (auto-scrolls if below the fold).",
    inputSchema: {
      type: "object",
      properties: {
        target: { type: "string", description: "Visible button/link text or accessible label" },
      },
      required: ["target"],
    },
  },
  {
    name: "openskydive_input",
    description:
      "Type text into a live Chrome input/textarea field via Skydive LiveTyping (<35ms AXTree fast-path).",
    inputSchema: {
      type: "object",
      properties: {
        target: { type: "string", description: "Field label, placeholder, or aria-label" },
        value: { type: "string", description: "Literal text to enter" },
        clearFirst: { type: "boolean", description: "Select-all and clear existing text first" },
        pressEnter: { type: "boolean", description: "Press Enter after typing" },
      },
      required: ["target", "value"],
    },
  },
  {
    name: "openskydive_select",
    description:
      "Select an <option> in a native HTML <select> dropdown by option text or value without OS menu blocking.",
    inputSchema: {
      type: "object",
      properties: {
        target: { type: "string", description: "Select dropdown label or aria-label" },
        option: { type: "string", description: "Option visible text or value" },
      },
      required: ["target", "option"],
    },
  },
  {
    name: "openskydive_scroll",
    description: "Scroll the live Chrome tab viewport in the specified direction.",
    inputSchema: {
      type: "object",
      properties: {
        direction: { type: "string", enum: ["down", "up", "left", "right"] },
        distance: { type: "number", description: "Scroll distance in CSS pixels (default: 360)" },
      },
    },
  },
  {
    name: "openskydive_assert",
    description:
      "Verify that expected text appears on the live Chrome tab within timeoutMs (returns matched AXTree line).",
    inputSchema: {
      type: "object",
      properties: {
        expected: { type: "string", description: "Expected visible text substring" },
        timeoutMs: { type: "number", description: "Timeout in milliseconds (default: 2500)" },
      },
      required: ["expected"],
    },
  },
  {
    name: "openskydive_dsl",
    description:
      "Execute raw Skydive DSL lines directly on the live Chrome tab (click, move, text, platter, box, circle, label, goto).",
    inputSchema: {
      type: "object",
      properties: {
        dsl: { type: "string", description: "Newline-delimited Skydive DSL commands" },
      },
      required: ["dsl"],
    },
  },
  {
    name: "openskydive_preempt",
    description: "Immediately preempt and cancel any in-flight browser actions (0ms emergency stop).",
    inputSchema: {
      type: "object",
      properties: {
        reason: { type: "string" },
      },
    },
  },
  {
    name: "openskydive_extensions",
    description:
      "Inspect or hot-reload Full-Duplex `DuplexExtension` plugins, custom DSL verbs, and causal epoch telemetry.",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: [
            "status",
            "reload",
            "command",
            "set_verbs",
            "set_flag",
            "cospeak",
            "steer",
            "followup",
            "spans",
            "perfetto",
          ],
          description:
            "Inspect mounted extensions ('status'), hot-reload ('reload'), execute a slash command ('command'), update active verbs ('set_verbs'), set an extension flag ('set_flag'), deliver intent via the Full-Duplex Triad ('cospeak' | 'steer' | 'followup'), or export causal epoch telemetry ('spans' | 'perfetto')",
        },
        text: {
          type: "string",
          description: "Instruction text when action is 'cospeak', 'steer', or 'followup'",
        },
        command: {
          type: "string",
          description: "Slash command to execute when action='command' (e.g. '/guide on' or '/pins')",
        },
        verbs: {
          type: ["array", "null"],
          items: { type: "string" },
          description: "Active verb whitelist (or null for all verbs) when action='set_verbs'",
        },
        flag: {
          type: "string",
          description: "Extension flag name when action='set_flag' (e.g. 'guide')",
        },
        value: {
          type: ["boolean", "string"],
          description: "Extension flag value when action='set_flag'",
        },
      },
    },
  },
] as const;

/**
 * Handles a single MCP JSON-RPC 2.0 request against an `AgentOverChromeBridge` instance.
 * Returns `null` for JSON-RPC notifications (`id === undefined`).
 */
export async function handleMcpJsonRpcRequest(
  agent: AgentOverChromeBridge,
  req: JsonRpcRequest,
  connectTimeoutMs = 15_000
): Promise<JsonRpcResponse | null> {
  if (req.id === undefined) {
    // Notifications (e.g. `notifications/initialized`) require no response
    return null;
  }

  try {
    switch (req.method) {
      case "initialize": {
        await agent.start();
        return {
          jsonrpc: "2.0",
          id: req.id,
          result: {
            protocolVersion: req.params?.protocolVersion || "2024-11-05",
            capabilities: { tools: {} },
            serverInfo: { name: "openskydive-browser-mcp", version: "0.1.0" },
          },
        };
      }

      case "ping": {
        return { jsonrpc: "2.0", id: req.id, result: {} };
      }

      case "tools/list": {
        return {
          jsonrpc: "2.0",
          id: req.id,
          result: { tools: OPENSKYDIVE_MCP_TOOLS },
        };
      }

      case "tools/call": {
        const toolName = String(req.params?.name ?? "");
        const args = (req.params?.arguments ?? {}) as Record<string, any>;

        if (toolName !== "openskydive_preempt" && toolName !== "openskydive_extensions") {
          await agent.connectCurrentTab({ timeout: connectTimeoutMs });
        }

        let textResult = "";
        switch (toolName) {
          case "openskydive_inspect": {
            const ax = await agent.inspectAXTree();
            textResult = `(${ax.nodeCount} nodes)\n${ax.diffMarkdown}`;
            break;
          }
          case "openskydive_tap": {
            const res = await agent.aiTap(String(args.target ?? ""));
            textResult = JSON.stringify(res);
            break;
          }
          case "openskydive_input": {
            const res = await agent.aiInput(String(args.value ?? ""), String(args.target ?? ""), {
              clearFirst: Boolean(args.clearFirst),
              pressEnter: Boolean(args.pressEnter),
            });
            textResult = JSON.stringify(res);
            break;
          }
          case "openskydive_select": {
            const res = await agent.aiSelect(String(args.option ?? ""), String(args.target ?? ""));
            textResult = JSON.stringify(res);
            break;
          }
          case "openskydive_scroll": {
            await agent.aiScroll({
              direction: args.direction ?? "down",
              distance: args.distance ? Number(args.distance) : 360,
            });
            textResult = JSON.stringify({ ok: true });
            break;
          }
          case "openskydive_assert": {
            const res = await agent.aiAssert(String(args.expected ?? ""), undefined, {
              timeoutMs: args.timeoutMs ? Number(args.timeoutMs) : 2500,
            });
            textResult = JSON.stringify(res);
            break;
          }
          case "openskydive_dsl": {
            const res = await agent.execDsl(String(args.dsl ?? ""));
            textResult = JSON.stringify(res);
            break;
          }
          case "openskydive_preempt": {
            const ok = agent.preempt(String(args.reason ?? "mcp_preempt"));
            textResult = JSON.stringify({ ok });
            break;
          }
          case "openskydive_extensions": {
            await agent.start();
            if (args.action === "reload") {
              const reloaded = await agent.reloadExtensions();
              textResult = JSON.stringify({
                ok: true,
                ...reloaded,
                duplexKernel: agent.getDuplexDiagnostics(),
              });
            } else if (args.action === "command") {
              const cmdRes = await agent.executeCommand(String(args.command ?? ""));
              textResult = JSON.stringify({ ok: cmdRes.handled, ...cmdRes });
            } else if (args.action === "set_verbs") {
              const nextVerbs = Array.isArray(args.verbs)
                ? args.verbs.map((v: unknown) => String(v).trim()).filter(Boolean)
                : null;
              const diag = await agent.setActiveVerbs(nextVerbs);
              textResult = JSON.stringify({
                ok: true,
                activeVerbs: diag.activeVerbs,
                customVerbs: diag.customVerbs,
              });
            } else if (args.action === "set_flag") {
              const flagName = String(args.flag ?? "").trim();
              if (!flagName || (typeof args.value !== "boolean" && typeof args.value !== "string")) {
                throw new Error("set_flag requires non-empty 'flag' and boolean/string 'value'");
              }
              const diag = await agent.setFlag(flagName, args.value);
              textResult = JSON.stringify({
                ok: true,
                flags: diag.flags,
                statuses: diag.statuses,
              });
            } else if (args.action === "cospeak") {
              const text = String(args.text ?? "").trim();
              if (!text) throw new Error("cospeak requires non-empty 'text'");
              const out = await agent.aiCoSpeak(text);
              textResult = JSON.stringify({ ok: true, mode: "co-speech", ...out });
            } else if (args.action === "steer") {
              const text = String(args.text ?? "").trim();
              if (!text) throw new Error("steer requires non-empty 'text'");
              const out = await agent.aiSteer(text);
              textResult = JSON.stringify({ ok: true, mode: "interrupt", ...out });
            } else if (args.action === "followup") {
              const text = String(args.text ?? "").trim();
              if (!text) throw new Error("followup requires non-empty 'text'");
              const out = await agent.aiFollowUp(text);
              textResult = JSON.stringify({ ok: true, mode: "follow-up", ...out });
            } else if (args.action === "spans") {
              const spans = agent.getSpans();
              textResult = JSON.stringify({ ok: true, count: spans.length, spans });
            } else if (args.action === "perfetto") {
              textResult = agent.exportPerfettoTraceJson();
            } else {
              await agent.start();
              textResult = JSON.stringify({
                ok: true,
                loadedPaths: agent.loadedExtensionPaths(),
                loadErrors: agent.extensionLoadErrors(),
                duplexKernel: agent.getDuplexDiagnostics(),
              });
            }
            break;
          }
          default:
            return {
              jsonrpc: "2.0",
              id: req.id,
              error: { code: -32601, message: `Unknown MCP tool: ${toolName}` },
            };
        }

        return {
          jsonrpc: "2.0",
          id: req.id,
          result: {
            content: [{ type: "text", text: textResult }],
          },
        };
      }

      default:
        return {
          jsonrpc: "2.0",
          id: req.id,
          error: { code: -32601, message: `Method not found: ${req.method}` },
        };
    }
  } catch (err: any) {
    return {
      jsonrpc: "2.0",
      id: req.id,
      result: {
        isError: true,
        content: [{ type: "text", text: String(err?.message ?? err) }],
      },
    };
  }
}

/**
 * Starts the standard newline-delimited JSON-RPC 2.0 MCP Server on `process.stdin` / `process.stdout`
 * (logging diagnostic status solely to `process.stderr` per MCP stdio specification).
 */
export async function startOpenSkydiveMcpStdioServer(
  port = 8787,
  host = "127.0.0.1",
  extensionPaths?: string[],
  autoDiscoverExtensions = true,
  flags?: Record<string, DuplexFlagValue>
): Promise<void> {
  const agent = new AgentOverChromeBridge({
    port,
    host,
    extensionPaths,
    autoDiscoverExtensions,
    flags,
  });
  const wsUrl = await agent.start();
  process.stderr.write(`[OpenSkydive MCP] Bridge listening on ${wsUrl} (stdio JSON-RPC 2.0 ready)\n`);

  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  let serialQueue: Promise<void> = Promise.resolve();

  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    serialQueue = serialQueue
      .then(async () => {
        try {
          const req = JSON.parse(trimmed) as JsonRpcRequest;
          const resp = await handleMcpJsonRpcRequest(agent, req);
          if (resp) {
            process.stdout.write(`${JSON.stringify(resp)}\n`);
          }
        } catch (err: any) {
          process.stdout.write(
            `${JSON.stringify({
              jsonrpc: "2.0",
              id: null,
              error: { code: -32700, message: `Parse error: ${err?.message ?? err}` },
            })}\n`
          );
        }
      })
      .catch(() => {});
  });

  rl.on("close", () => {
    void serialQueue.finally(async () => {
      await agent.destroy();
      process.exit(0);
    });
  });
}
