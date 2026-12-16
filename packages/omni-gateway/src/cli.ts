#!/usr/bin/env node
import fs from "node:fs";
import { AgentOverChromeBridge } from "./bridge-agent.js";
import { startOmniGatewayServer } from "./index.js";
import { startOpenSkydiveMcpStdioServer } from "./mcp-server.js";
import { loadMidsceneWorkflowFile, runWorkflowOnBridge } from "./workflow-runner.js";

const args = process.argv.slice(2);
const subcmd = args[0];

if (subcmd === "mcp") {
  const portIdx = args.indexOf("--port");
  const port = Number((portIdx >= 0 ? args[portIdx + 1] : undefined) || process.env.PORT || 8787);
  const hostIdx = args.indexOf("--host");
  const host = (hostIdx >= 0 ? args[hostIdx + 1] : undefined) || process.env.HOST || "127.0.0.1";
  await startOpenSkydiveMcpStdioServer(port, host);
} else if (subcmd === "run") {
  const workflowPath = args[1];
  if (!workflowPath) {
    console.error("Usage: openskydive-gateway run <workflow.yaml|json> [--port 8787] [--output report.json]");
    process.exit(1);
  }

  const readFlag = (flag: string): string | undefined => {
    const i = args.indexOf(flag);
    return i >= 0 && i + 1 < args.length ? args[i + 1] : undefined;
  };

  const port = Number(readFlag("--port") || process.env.PORT || 8787);
  const host = readFlag("--host") || process.env.HOST || "127.0.0.1";
  const connectTimeoutMs = Number(readFlag("--connect-timeout") || 30_000);
  const outPath = readFlag("--output");

  const workflow = loadMidsceneWorkflowFile(workflowPath);
  const agent = new AgentOverChromeBridge({ port, host, serverListeningTimeout: connectTimeoutMs });
  const wsUrl = await agent.start();
  console.log(`[OpenSkydive CLI] Waiting for Chrome Extension Gateway Bridge on ${wsUrl} ...`);

  try {
    const report = await runWorkflowOnBridge(agent, workflow, {
      connectTimeoutMs,
      navigateIfUrlProvided: Boolean(workflow.web?.url && workflow.web?.bridgeMode === "newTabWithUrl"),
    });
    for (const task of report.tasks) {
      console.log(`\n✓ Task: ${task.name} (${task.durationMs}ms)`);
      for (const step of task.steps) {
        const fp = step.matchedFastPath ? " [AX fast-path]" : "";
        console.log(`  [${step.index}] ${step.summary} — ${step.durationMs}ms${fp}`);
      }
    }
    console.log(`\n[OpenSkydive CLI] Workflow completed in ${report.totalDurationMs}ms on ${report.url}`);
    if (outPath) {
      fs.writeFileSync(outPath, JSON.stringify(report, null, 2));
      console.log(`[OpenSkydive CLI] Saved report -> ${outPath}`);
    }
  } finally {
    await agent.destroy();
  }
} else {
  const port = Number(process.env.PORT || 8787);
  const host = process.env.HOST || "127.0.0.1";

  const handle = await startOmniGatewayServer(port, host);
  console.log(`[OpenSkydive Gateway] Listening on ${handle.url}`);
  console.log(`[OpenSkydive Gateway] Health check: http://${host}:${handle.port}/health`);
  console.log(
    `[OpenSkydive Gateway] Supported backends & commands:\n` +
      `  1. vllm-omni-duplex  -> Open-source MiniCPM-o 4.5 / Qwen3-Omni (ws://127.0.0.1:8099/v1/realtime?duplex=1)\n` +
      `  2. gemini-live       -> Direct BidiGenerateContent WebSocket\n` +
      `  3. openai-compat-sse -> Local vLLM / SGLang / Ollama (/v1/chat/completions)\n` +
      `  4. dashscope-omni    -> Qwen-Omni-Realtime WebSocket\n` +
      `  5. CLI YAML Runner   -> openskydive-gateway run examples/expense-workflow.yaml\n` +
      `  6. MCP Stdio Server  -> openskydive-gateway mcp --port 8787`
  );

  process.on("SIGINT", async () => {
    await handle.close();
    process.exit(0);
  });
}
