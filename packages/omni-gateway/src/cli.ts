#!/usr/bin/env node
import fs from "node:fs";
import { AgentOverChromeBridge } from "./bridge-agent.js";
import { startOmniGatewayServer } from "./index.js";
import { startOpenSkydiveMcpStdioServer } from "./mcp-server.js";
import { loadMidsceneWorkflowFile, runWorkflowOnBridge } from "./workflow-runner.js";

const args = process.argv.slice(2);
const subcmd = args[0] && !args[0].startsWith("-") ? args[0] : "serve";

function collectFlagValues(flags: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (flags.includes(args[i]) && i + 1 < args.length) {
      out.push(args[i + 1]);
      i += 1;
    }
  }
  return out;
}

function readSingleFlag(flag: string): string | undefined {
  const idx = args.indexOf(flag);
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : undefined;
}

const cliExtensionPaths = collectFlagValues(["-e", "--extension"]);

if (subcmd === "mcp") {
  const port = Number(readSingleFlag("--port") || process.env.PORT || 8787);
  const host = readSingleFlag("--host") || process.env.HOST || "127.0.0.1";
  await startOpenSkydiveMcpStdioServer(port, host, cliExtensionPaths);
} else if (subcmd === "run") {
  const workflowPath = args[1];
  if (!workflowPath) {
    console.error("Usage: openskydive-gateway run <workflow.yaml|json> [--port 8787] [--output report.json] [-e ext.ts|ext.mjs]");
    process.exit(1);
  }

  const port = Number(readSingleFlag("--port") || process.env.PORT || 8787);
  const host = readSingleFlag("--host") || process.env.HOST || "127.0.0.1";
  const connectTimeoutMs = Number(readSingleFlag("--connect-timeout") || 30_000);
  const outPath = readSingleFlag("--output");

  const workflow = loadMidsceneWorkflowFile(workflowPath);
  const agent = new AgentOverChromeBridge({
    port,
    host,
    serverListeningTimeout: connectTimeoutMs,
    extensionPaths: cliExtensionPaths,
  });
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
  const port = Number(readSingleFlag("--port") || process.env.PORT || 8787);
  const host = readSingleFlag("--host") || process.env.HOST || "127.0.0.1";
  const extensionPaths = collectFlagValues(["-e", "--extension"]);

  const handle = await startOmniGatewayServer(port, host, { extensionPaths });
  console.log(`[OpenSkydive Gateway] Listening on ${handle.url}`);
  console.log(`[OpenSkydive Gateway] Health check: http://${host}:${handle.port}/health`);
  if (handle.loadedExtensionPaths().length > 0) {
    console.log(
      `[OpenSkydive Gateway] Mounted DuplexExtensions (${handle.loadedExtensionPaths().length}):\n` +
        handle.loadedExtensionPaths().map((p) => `  • ${p}`).join("\n")
    );
  }
  console.log(
    `[OpenSkydive Gateway] Supported backends & commands:\n` +
      `  1. vllm-omni-duplex  -> Local MLX Qwen3-VL-4B / MiniCPM-o 4.5 (ws://127.0.0.1:8099/v1/realtime?duplex=1)\n` +
      `  2. gemini-live       -> Direct BidiGenerateContent WebSocket\n` +
      `  3. openai-compat-sse -> Local vLLM / SGLang / Ollama (/v1/chat/completions)\n` +
      `  4. dashscope-omni    -> Qwen-Omni-Realtime WebSocket\n` +
      `  5. Duplex Extensions -> openskydive-gateway -e ./examples/extensions/deferred-verbs-extension.ts\n` +
      `  6. Hot-Reload Exts   -> curl -X POST http://${host}:${handle.port}/api/extensions/reload\n` +
      `  7. CLI YAML Runner   -> openskydive-gateway run examples/expense-workflow.yaml\n` +
      `  8. MCP Stdio Server  -> openskydive-gateway mcp --port 8787`
  );

  process.on("SIGINT", async () => {
    await handle.close();
    process.exit(0);
  });
}
