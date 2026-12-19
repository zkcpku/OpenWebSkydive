import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket, { WebSocketServer } from "ws";
import {
  DuplexAgent,
  defineDuplexExtension,
  type GatewayToClientEvent,
} from "@openskydive/protocol";
import {
  AgentOverChromeBridge,
  defineGatewayExtension,
  handleMcpJsonRpcRequest,
  loadDuplexExtensions,
  parseMidsceneWorkflowYaml,
  resolveAsyncExtension,
  startOmniGatewayServer,
} from "../src/index.js";

test("OmniGateway E2E: bridges Chrome client <-> vLLM-Omni (MiniCPM-o 4.5 duplex) with interleaved video_frames, LiveTyping delta, and NACK cancel", async () => {
  const vllmReceived: any[] = [];
  const fakeVllmServer = new WebSocketServer({ port: 0 });
  const vllmAddr = fakeVllmServer.address();
  const vllmPort = typeof vllmAddr === "object" && vllmAddr ? vllmAddr.port : 0;

  fakeVllmServer.on("connection", (sock) => {
    sock.send(
      JSON.stringify({
        type: "session.created",
        session: {
          model: "openbmb/MiniCPM-o-4_5",
          capabilities: {
            implementation_level: "model_native_duplex",
            chunk_period_ms: 500,
            supports_barge_in: true,
            optional_input_modalities: ["text"],
          },
        },
      })
    );

    sock.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      vllmReceived.push(msg);

      if (msg.type === "input_audio_buffer.append" && Array.isArray(msg.video_frames)) {
        // Stream MiniCPM-o 4.5 token deltas + spoken PCM16 audio chunk back while audio/video arrives!
        sock.send(
          JSON.stringify({
            type: "response.audio.delta",
            delta: Buffer.alloc(480, 7).toString("base64"),
            sample_rate_hz: 24000,
          })
        );
        const chunks = [
          "task v1 : 打开搜索并实时键入关键词\n",
          "click 320,180\n",
          "text OpenSky",
          "dive Omni\n",
        ];
        chunks.forEach((delta, i) => {
          setTimeout(() => {
            if (sock.readyState === WebSocket.OPEN) {
              sock.send(JSON.stringify({ type: "response.output_text.delta", delta }));
              if (i === chunks.length - 1) {
                sock.send(JSON.stringify({ type: "response.done" }));
              }
            }
          }, i * 15);
        });
      }
    });
  });

  const gateway = await startOmniGatewayServer(0, "127.0.0.1");
  const client = new WebSocket(gateway.url);
  const clientEvents: GatewayToClientEvent[] = [];

  try {
    await new Promise<void>((resolve, reject) => {
      client.once("open", () => resolve());
      client.once("error", reject);
    });

    client.on("message", (raw) => {
      clientEvents.push(JSON.parse(raw.toString()));
    });

    client.send(
      JSON.stringify({
        type: "session.bootstrap",
        config: {
          provider: "vllm-omni-duplex",
          endpoint: `ws://127.0.0.1:${vllmPort}/v1/realtime?duplex=1`,
          model: "openbmb/MiniCPM-o-4_5",
          viewportWidth: 1280,
          viewportHeight: 800,
          audioOutput: true,
          instantTyping: true,
        },
      })
    );

    await new Promise((r) => setTimeout(r, 80));
    const created = clientEvents.find((e) => e.type === "session.created");
    assert.ok(created && created.type === "session.created");
    assert.equal(created.capabilities.nativeFullDuplex, true);

    // Push a browser screencast frame + an audio chunk -> triggers interleaved video_frames append
    client.send(
      JSON.stringify({
        type: "media.video.frame",
        frameSeq: 1,
        captureTs: 88800,
        tabGeneration: 1,
        width: 1280,
        height: 800,
        jpegBase64: "ZmFrZV9qcGVn",
        url: "https://example.com",
      })
    );

    client.send(
      JSON.stringify({
        type: "media.audio.append",
        seq: 1,
        sampleRate: 16000,
        pcm16Base64: Buffer.alloc(640).toString("base64"),
        durationMs: 20,
        rms: 0.08,
      })
    );

    await new Promise((r) => setTimeout(r, 150));

    // Verify SpokenTaskAlias v1 label event
    const labelEvt = clientEvents.find((e) => e.type === "computer.label.updated");
    assert.ok(labelEvt && labelEvt.type === "computer.label.updated");
    assert.equal(labelEvt.task.alias, "v1");

    // Verify LiveTyping `delta` updates carry causal `inputFrameCaptureTs: 88800`
    const allUpdates = clientEvents
      .filter((e): e is Extract<GatewayToClientEvent, { type: "computer.commands" }> => e.type === "computer.commands")
      .flatMap((e) => e.updates);

    const deltas = allUpdates.filter((u) => u.op === "delta" && u.typingDelta);
    assert.ok(deltas.length >= 2);
    assert.equal(deltas[0].typingDelta, "OpenSky");
    assert.equal(deltas[0].inputFrameCaptureTs, 88800);

    // Verify full-duplex spoken PCM16 audio output delta was streamed to client
    const audioOut = clientEvents.find((e) => e.type === "audio.output.delta");
    assert.ok(audioOut && audioOut.type === "audio.output.delta");
    assert.equal(audioOut.sampleRate, 24000);

    // Verify Midscene-style HTTP REST Bridge (`/api/sessions` + `/api/dsl`)
    const sessionsRes = await fetch(`http://127.0.0.1:${gateway.port}/api/sessions`).then((r) =>
      r.json() as Promise<any>
    );
    assert.equal(sessionsRes.ok, true);
    assert.equal(sessionsRes.sessions.length, 1);
    assert.equal(sessionsRes.sessions[0].url, "https://example.com");

    const bridgeDslRes = await fetch(`http://127.0.0.1:${gateway.port}/api/dsl`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ dsl: "box 100,100,260,180 #38bdf8 id bridge-box\n" }),
    }).then((r) => r.json() as Promise<any>);
    assert.equal(bridgeDslRes.ok, true);
    assert.equal(bridgeDslRes.readyCount, 1);

    // Simulate human physical mouse conflict NACK -> verify vLLM-Omni receives `response.cancel` + client gets `audio.output.clear`
    client.send(
      JSON.stringify({
        type: "computer.input.nack",
        scope: "pointer",
        retiredFrameTs: 88950,
        tabGeneration: 1,
        reason: "Human moved mouse during AI action",
      })
    );

    await new Promise((r) => setTimeout(r, 60));
    assert.ok(vllmReceived.some((m) => m.type === "response.cancel"));
    assert.ok(vllmReceived.some((m) => m.type === "input_audio_buffer.clear"));
    assert.ok(clientEvents.some((e) => e.type === "audio.output.clear"));
  } finally {
    client.close();
    await gateway.close();
    await new Promise<void>((resolve) => fakeVllmServer.close(() => resolve()));
  }
});

test("OmniGateway E2E: GeminiLiveAdapter speaks exact BidiGenerateContent protocol with MEDIA_RESOLUTION_LOW Turbo & native barge-in", async () => {
  const geminiReceived: any[] = [];
  const fakeGeminiServer = new WebSocketServer({ port: 0 });
  const gAddr = fakeGeminiServer.address();
  const gPort = typeof gAddr === "object" && gAddr ? gAddr.port : 0;

  fakeGeminiServer.on("connection", (sock) => {
    sock.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      geminiReceived.push(msg);

      if (msg.setup) {
        sock.send(JSON.stringify({ setupComplete: {} }));
        return;
      }

      if (msg.realtimeInput?.audio) {
        sock.send(
          JSON.stringify({
            serverContent: {
              inputTranscription: { text: "点击登录按钮" },
              modelTurn: {
                parts: [
                  { text: "move420,260\nclick\n" },
                  {
                    inlineData: {
                      mimeType: "audio/pcm;rate=24000",
                      data: Buffer.alloc(480, 9).toString("base64"),
                    },
                  },
                ],
              },
              turnComplete: true,
            },
          })
        );
      }
    });
  });

  const gateway = await startOmniGatewayServer(0, "127.0.0.1");
  const client = new WebSocket(gateway.url);
  const clientEvents: GatewayToClientEvent[] = [];

  try {
    await new Promise<void>((resolve, reject) => {
      client.once("open", () => resolve());
      client.once("error", reject);
    });
    client.on("message", (raw) => clientEvents.push(JSON.parse(raw.toString())));

    client.send(
      JSON.stringify({
        type: "session.bootstrap",
        config: {
          provider: "gemini-live",
          endpoint: `ws://127.0.0.1:${gPort}/ws/BidiGenerateContent`,
          apiKey: "test_gemini_key",
          model: "gemini-2.5-flash-native-audio-preview-12-2025",
          visionScale: "turbo",
          audioOutput: true,
          viewportWidth: 960,
          viewportHeight: 600,
        },
      })
    );

    await new Promise((r) => setTimeout(r, 80));
    const setupFrame = geminiReceived.find((m) => m.setup);
    assert.ok(setupFrame, "Gemini Live received setup frame");
    assert.equal(
      setupFrame.setup.generationConfig.mediaResolution,
      "MEDIA_RESOLUTION_LOW",
      "Turbo vision scale configured 64-token MEDIA_RESOLUTION_LOW"
    );

    client.send(
      JSON.stringify({
        type: "media.video.frame",
        frameSeq: 1,
        captureTs: 91000,
        tabGeneration: 1,
        width: 960,
        height: 600,
        jpegBase64: "ZmFrZV9qcGVnX2dlbWluaQ==",
        url: "https://example.org",
        uiGrounding: '- [button] "登录" @(420,260)',
      })
    );
    client.send(
      JSON.stringify({
        type: "media.audio.append",
        seq: 1,
        sampleRate: 16000,
        pcm16Base64: Buffer.alloc(320).toString("base64"),
        durationMs: 10,
        rms: 0.09,
      })
    );

    await new Promise((r) => setTimeout(r, 100));
    assert.ok(geminiReceived.some((m) => m.realtimeInput?.video?.mimeType === "image/jpeg"));
    assert.ok(
      geminiReceived.some(
        (m) =>
          m.clientContent?.turnComplete === false &&
          m.clientContent?.turns?.[0]?.parts?.[0]?.text?.includes('[Live UI Grounding @(x,y)]')
      ),
      "Gemini Live received non-blocking turnComplete=false UI Grounding update"
    );
    assert.ok(geminiReceived.some((m) => m.realtimeInput?.audio?.mimeType === "audio/pcm;rate=16000"));

    const cmds = clientEvents
      .filter((e): e is Extract<GatewayToClientEvent, { type: "computer.commands" }> => e.type === "computer.commands")
      .flatMap((e) => e.updates)
      .filter((u) => u.op === "ready");
    assert.equal(cmds.length, 2);
    assert.equal(cmds[0].command?.kind, "move");
    assert.equal(cmds[1].command?.kind, "click");
    assert.ok(clientEvents.some((e) => e.type === "audio.output.delta"));
  } finally {
    client.close();
    await gateway.close();
    await new Promise<void>((resolve) => fakeGeminiServer.close(() => resolve()));
  }
});

test("parseMidsceneWorkflowYaml parses Midscene web/tasks/flow YAML + multi-line Skydive DSL blocks", () => {
  const wf = parseMidsceneWorkflowYaml(`
# Midscene-compatible YAML workflow
web:
  url: "https://example.org/expense"
  bridgeMode: currentTab

tasks:
  - name: Reimbursement Flow
    flow:
      - aiInput: "算力租赁 Q4 集群"
        locate: "报销项目名称"
        clearFirst: true
      - aiTap: "提交报销单"
      - aiAssert: "已提交"
      - dsl: |
          platter 80,80,460,240 tint #38bdf8 radius 16
          circle 200,200,40 #10b981
`);

  assert.equal(wf.web?.url, "https://example.org/expense");
  assert.equal(wf.web?.bridgeMode, "currentTab");
  assert.equal(wf.tasks.length, 1);
  assert.equal(wf.tasks[0].name, "Reimbursement Flow");
  assert.equal(wf.tasks[0].flow.length, 4);
  assert.equal(wf.tasks[0].flow[0].aiInput, "算力租赁 Q4 集群");
  assert.equal(wf.tasks[0].flow[0].locate, "报销项目名称");
  assert.equal(wf.tasks[0].flow[0].clearFirst, true);
  assert.equal(wf.tasks[0].flow[1].aiTap, "提交报销单");
  assert.equal(wf.tasks[0].flow[2].aiAssert, "已提交");
  assert.match(wf.tasks[0].flow[3].dsl ?? "", /platter 80,80,460,240/);
  assert.match(wf.tasks[0].flow[3].dsl ?? "", /circle 200,200,40/);
});

test("MCP JSON-RPC 2.0 Server handles initialize, notifications, tools/list, openskydive_extensions, and openskydive_preempt", async () => {
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const exampleExtPath = path.resolve(__dirname, "../../../../examples/extensions/pin-compare-extension.mjs");
  const agent = new AgentOverChromeBridge({
    port: 0,
    host: "127.0.0.1",
    extensionPaths: [exampleExtPath],
    autoDiscoverExtensions: false,
  });
  try {
    const initResp = await handleMcpJsonRpcRequest(agent, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2024-11-05" },
    });
    assert.equal(initResp?.id, 1);
    assert.equal((initResp?.result as any)?.serverInfo?.name, "openskydive-browser-mcp");

    const notifResp = await handleMcpJsonRpcRequest(agent, {
      jsonrpc: "2.0",
      method: "notifications/initialized",
    });
    assert.equal(notifResp, null, "JSON-RPC notifications produce no response");

    const listResp = await handleMcpJsonRpcRequest(agent, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list",
    });
    const tools = (listResp?.result as any)?.tools ?? [];
    assert.ok(tools.some((t: any) => t.name === "openskydive_tap"));
    assert.ok(tools.some((t: any) => t.name === "openskydive_select"));
    assert.ok(tools.some((t: any) => t.name === "openskydive_extensions"));

    const extStatusResp = await handleMcpJsonRpcRequest(agent, {
      jsonrpc: "2.0",
      id: 21,
      method: "tools/call",
      params: { name: "openskydive_extensions", arguments: { action: "status" } },
    });
    const extStatusJson = JSON.parse((extStatusResp?.result as any)?.content?.[0]?.text ?? "{}");
    assert.equal(extStatusJson.ok, true);
    assert.equal(extStatusJson.loadedPaths?.length, 1);

    const extCmdResp = await handleMcpJsonRpcRequest(agent, {
      jsonrpc: "2.0",
      id: 215,
      method: "tools/call",
      params: {
        name: "openskydive_extensions",
        arguments: { action: "command", command: "/pins" },
      },
    });
    const extCmdJson = JSON.parse((extCmdResp?.result as any)?.content?.[0]?.text ?? "{}");
    assert.equal(extCmdJson.ok, true);
    assert.equal(extCmdJson.name, "pins");

    const extReloadResp = await handleMcpJsonRpcRequest(agent, {
      jsonrpc: "2.0",
      id: 22,
      method: "tools/call",
      params: { name: "openskydive_extensions", arguments: { action: "reload" } },
    });
    const extReloadJson = JSON.parse((extReloadResp?.result as any)?.content?.[0]?.text ?? "{}");
    assert.equal(extReloadJson.ok, true);
    assert.equal(extReloadJson.loadedPaths?.length, 1);

    const preemptResp = await handleMcpJsonRpcRequest(agent, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "openskydive_preempt", arguments: { reason: "unit_test" } },
    });
    assert.match((preemptResp?.result as any)?.content?.[0]?.text ?? "", /"ok"/);
  } finally {
    await agent.destroy();
  }
});

test("CLI `openskydive-gateway mcp --port 0` speaks clean newline-delimited JSON-RPC 2.0 over stdio", async () => {
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const cliPath = path.resolve(__dirname, "../src/cli.js");
  const child = spawn(process.execPath, [cliPath, "mcp", "--port", "0"], {
    stdio: ["pipe", "pipe", "pipe"],
  });

  const stdoutLines: string[] = [];
  let buf = "";
  child.stdout.on("data", (chunk) => {
    buf += chunk.toString("utf8");
    const parts = buf.split("\n");
    buf = parts.pop() ?? "";
    for (const p of parts) {
      if (p.trim()) stdoutLines.push(p.trim());
    }
  });

  try {
    child.stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: 10, method: "initialize", params: { protocolVersion: "2024-11-05" } })}\n`
    );
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 11, method: "tools/list" })}\n`);

    const deadline = Date.now() + 4000;
    while (stdoutLines.length < 2 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 30));
    }

    assert.equal(stdoutLines.length, 2, "Every stdout line is pure JSON-RPC with zero banner pollution");
    const r1 = JSON.parse(stdoutLines[0]);
    const r2 = JSON.parse(stdoutLines[1]);
    assert.equal(r1.id, 10);
    assert.equal(r1.result?.serverInfo?.name, "openskydive-browser-mcp");
    assert.equal(r2.id, 11);
    assert.equal(r2.result?.tools?.length, 9);
  } finally {
    child.stdin.end();
    child.kill("SIGTERM");
  }
});

test("OmniGateway E2E: loads ESM DuplexExtension (-e), injects custom DSL verb + EBNF, transmutes checkout click -> confirm, and hot-reloads via /api/extensions/reload", async () => {
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const exampleExtPath = path.resolve(__dirname, "../../../../examples/extensions/pin-compare-extension.mjs");

  const vllmReceived: any[] = [];
  const fakeVllmServer = new WebSocketServer({ port: 0 });
  const vllmAddr = fakeVllmServer.address();
  const vllmPort = typeof vllmAddr === "object" && vllmAddr ? vllmAddr.port : 0;

  fakeVllmServer.on("connection", (sock) => {
    sock.send(
      JSON.stringify({
        type: "session.created",
        session: {
          model: "openbmb/MiniCPM-o-4_5",
          capabilities: {
            implementation_level: "model_native_duplex",
            supports_barge_in: true,
          },
        },
      })
    );

    sock.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      vllmReceived.push(msg);

      if (msg.type === "input_audio_buffer.append" && Array.isArray(msg.video_frames)) {
        sock.send(
          JSON.stringify({
            type: "response.output_text.delta",
            delta: "pin 320,480 :",
          })
        );
        setTimeout(() => {
          if (sock.readyState === WebSocket.OPEN) {
            sock.send(
              JSON.stringify({
                type: "response.output_text.delta",
                delta: " MacBook Air M4\nclick 820,740\n",
              })
            );
            sock.send(JSON.stringify({ type: "response.done" }));
          }
        }, 15);
      }
    });
  });

  const gateway = await startOmniGatewayServer(0, "127.0.0.1", {
    extensionPaths: [exampleExtPath],
  });
  let client: WebSocket | null = null;
  const clientEvents: GatewayToClientEvent[] = [];

  try {
    const health = await fetch(`http://127.0.0.1:${gateway.port}/health`).then((r) => r.json() as Promise<any>);
    assert.equal(health.paradigm, "full-duplex-bus");
    assert.equal(health.loadedExtensions.length, 1);

    client = new WebSocket(gateway.url);
    await new Promise<void>((resolve, reject) => {
      client!.once("open", () => resolve());
      client!.once("error", reject);
    });
    client.on("message", (raw) => clientEvents.push(JSON.parse(raw.toString())));

    client.send(
      JSON.stringify({
        type: "session.bootstrap",
        config: {
          provider: "vllm-omni-duplex",
          endpoint: `ws://127.0.0.1:${vllmPort}/v1/realtime?duplex=1`,
          model: "openbmb/MiniCPM-o-4_5",
          coordSpace: "pixel",
          viewportWidth: 1280,
          viewportHeight: 800,
          strictGrammar: true,
        },
      })
    );

    await new Promise((r) => setTimeout(r, 80));
    const sessionUpdate = vllmReceived.find((m) => m.type === "session.update");
    assert.ok(sessionUpdate, "Upstream received session.update with composed DuplexAgent prompt & EBNF");
    assert.match(sessionUpdate.session.instructions, /pin X,Y : <item_note>/);
    assert.match(sessionUpdate.session.guided_grammar, /pin_ext_cmd/);

    // Stream checkout frame + audio -> triggers custom `pin` + Valve-rewritten `confirm`
    client.send(
      JSON.stringify({
        type: "media.video.frame",
        frameSeq: 1,
        captureTs: 50000,
        tabGeneration: 1,
        width: 1280,
        height: 800,
        jpegBase64: "Q0hFQ0tPVVRfRlJBTUU=".repeat(40),
        url: "https://shop.example.com/checkout",
      })
    );
    client.send(
      JSON.stringify({
        type: "media.audio.append",
        seq: 1,
        sampleRate: 16000,
        pcm16Base64: Buffer.alloc(640).toString("base64"),
        durationMs: 20,
        rms: 0.08,
      })
    );

    const deadline = Date.now() + 2500;
    while (
      Date.now() < deadline &&
      !(
        clientEvents.some(
          (e) =>
            e.type === "computer.commands" &&
            e.updates.some((u) => u.op === "ready" && u.command?.kind === "confirm")
        ) &&
        vllmReceived.some(
          (m) => m.type === "conversation.item.create" && JSON.stringify(m).includes("[pin]:")
        )
      )
    ) {
      await new Promise((r) => setTimeout(r, 15));
    }

    const allUpdates = clientEvents
      .filter((e): e is Extract<GatewayToClientEvent, { type: "computer.commands" }> => e.type === "computer.commands")
      .flatMap((e) => e.updates);

    // 1. Pre-newline `previewTarget` arrived on `begin` for custom `pin` verb
    const pinBegin = allUpdates.find((u) => u.op === "begin" && u.previewTarget?.x === 320);
    assert.ok(pinBegin, "Custom verb emitted pre-newline previewTarget={x:320,y:480}");

    // 2. Raw `click 820,740` on `/checkout` was transmuted by synchronous Valve into `confirm`
    const confirmReady = allUpdates.find((u) => u.op === "ready" && u.command?.kind === "confirm");
    assert.ok(confirmReady && confirmReady.command?.kind === "confirm");
    assert.equal(confirmReady.command.durationMs, 4000);
    assert.equal(confirmReady.command.x, 820);
    assert.equal(confirmReady.command.y, 740);

    // 3. Async `pin` execution wrote `pins.md` in VFS and fed feedback back into S_in(t)
    const sessionsBeforeReload = await fetch(`http://127.0.0.1:${gateway.port}/api/sessions`).then(
      (r) => r.json() as Promise<any>
    );
    assert.match(sessionsBeforeReload.sessions[0].duplexKernel.vfsDigest, /pins\.md/);
    assert.ok(
      sessionsBeforeReload.sessions[0].duplexKernel.extensions.includes("user:pin-and-checkout-guard")
    );
    assert.ok(
      vllmReceived.some(
        (m) =>
          m.type === "conversation.item.create" &&
          JSON.stringify(m).includes("[pin]:")
      ),
      "Async custom verb feedback re-entered S_in(t) without blocking S_out(t)"
    );

    // 4. Live hot-reload via POST /api/extensions/reload preserves session VFS & causal epoch AND syncs upstream model prompt
    const updatesBeforeReload = vllmReceived.filter((m) => m.type === "session.update").length;
    const reloadRes = await fetch(`http://127.0.0.1:${gateway.port}/api/extensions/reload`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    }).then((r) => r.json() as Promise<any>);
    assert.equal(reloadRes.ok, true);
    assert.equal(reloadRes.updatedSessions, 1);
    assert.equal(reloadRes.loadedPaths.length, 1);
    await new Promise((r) => setTimeout(r, 30));
    const updatesAfterReload = vllmReceived.filter((m) => m.type === "session.update");
    assert.equal(
      updatesAfterReload.length,
      updatesBeforeReload + 1,
      "Live hot-reload pushed updated instructions & EBNF grammar to upstream full-duplex model"
    );

    const sessionsAfterReload = await fetch(`http://127.0.0.1:${gateway.port}/api/sessions`).then(
      (r) => r.json() as Promise<any>
    );
    assert.match(
      sessionsAfterReload.sessions[0].duplexKernel.vfsDigest,
      /pins\.md/,
      "VFS state preserved across live extension hot-reload"
    );
  } finally {
    client?.terminate();
    await gateway.close();
    for (const c of fakeVllmServer.clients) {
      c.terminate();
    }
    await new Promise<void>((resolve) => fakeVllmServer.close(() => resolve()));
  }
});

test("Examples gallery: composes pin-compare, domain-reflex, flight-recorder, and guide-mode ESM extensions cleanly", async () => {
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const extDir = path.resolve(__dirname, "../../../../examples/extensions");
  const loaded = await loadDuplexExtensions(
    [
      path.join(extDir, "pin-compare-extension.mjs"),
      path.join(extDir, "domain-reflex-extension.mjs"),
      path.join(extDir, "flight-recorder-extension.mjs"),
      path.join(extDir, "guide-mode-extension.mjs"),
    ],
    { autoDiscover: false }
  );
  assert.equal(loaded.extensions.length, 4);

  const emittedKinds: string[] = [];
  const pubsubEvents: string[] = [];
  const kernel = new DuplexAgent({
    coordSpace: "pixel",
    viewportWidth: 1280,
    viewportHeight: 800,
    extensions: loaded.extensions,
    onMotorUpdates: (updates) => {
      for (const u of updates) {
        if (u.op === "ready" && u.command) emittedKinds.push(u.command.kind);
      }
    },
  });
  kernel.events.on<{ enabled: boolean }>("guide:toggled", (p) =>
    pubsubEvents.push(`guide:${p.enabled}`)
  );
  kernel.events.on<{ note: string }>("pin:added", (p) => pubsubEvents.push(`pin:${p.note}`));

  kernel.ingestPercept({
    kind: "frame",
    frameSeq: 1,
    captureTs: 1000,
    tabGeneration: 1,
    width: 1280,
    height: 800,
    jpegBase64: "AAA=",
    url: "https://shop.example.com/checkout",
    title: "Checkout",
  });

  // 1. Domain homophone repair on S_in(t)
  const repaired = kernel.ingestPercept({
    kind: "speech_transcript",
    text: "帮我填成算利租赁",
  });
  assert.equal(
    repaired.percept?.kind === "speech_transcript" ? repaired.percept.text : "",
    "帮我填成算力租赁"
  );

  // 2. 0ms local voice bookmark reflex (`return null` drops redundant VLM turn while emitting toast + VFS)
  const reflexRes = kernel.ingestPercept({
    kind: "speech_transcript",
    text: "书签记一下",
  });
  assert.equal(reflexRes.accepted, false);
  assert.match(kernel.vfs.readRaw("bookmarks.md") ?? "", /Checkout/);
  assert.ok(emittedKinds.includes("label"));

  // 3. Checkout transmutation + Flight Recorder Tap side-channel
  kernel.feedTokens("pin 300,420 : Studio Display\nclick 640,480\n", { groundingCaptureTs: 1000 });
  await new Promise((r) => setTimeout(r, 20));
  const ring = (kernel.state.get("flightRing") as string[]) ?? [];
  assert.ok(
    ring.some((line) => line.includes('"kind":"confirm"') && line.includes('"rewrittenFrom":"click"')),
    "Flight recorder tap captured checkout click -> confirm transmutation asynchronously"
  );

  // 4. Slash commands (`/pins`, `/perfetto` & `/guide on` — Full-Duplex counterpart to `pi` `plan-mode`)
  const pinsOut = await kernel.executeCommand("/pins");
  assert.match(pinsOut.output ?? "", /Studio Display/);

  const perfettoOut = await kernel.executeCommand("/perfetto");
  assert.equal(perfettoOut.handled, true);
  const perfettoParsed = JSON.parse(perfettoOut.output ?? "{}");
  assert.ok(
    Array.isArray(perfettoParsed.traceEvents) &&
      perfettoParsed.traceEvents.some(
        (e: any) =>
          e.ph === "X" &&
          e.name === "duplex.impulse" &&
          e.args?.rewrittenFrom === "click"
      ),
    "Flight recorder /perfetto exports 4-track Perfetto JSON including rewritten click impulse"
  );

  kernel.ingestPercept({
    kind: "frame",
    frameSeq: 2,
    captureTs: 1200,
    tabGeneration: 1,
    width: 1280,
    height: 800,
    jpegBase64: "BBB=",
    url: "https://news.example.com/feed",
    title: "News Feed",
  });
  const guideOn = await kernel.executeCommand("/guide on");
  assert.match(guideOn.output ?? "", /Guide Mode ON/);
  const guidedClick = kernel.feedTokens("click 500,320\n", { groundingCaptureTs: 1200 });
  const circleUpd = guidedClick.updates.find((u) => u.op === "ready");
  assert.equal(circleUpd?.command?.kind, "circle", "Guide Mode transmuted autonomous click -> visual circle highlight");
  if (circleUpd?.command?.kind === "circle") {
    assert.equal(circleUpd.command.cx, 500);
    assert.equal(circleUpd.command.cy, 320);
    assert.equal(circleUpd.command.r, 26);
    assert.equal(circleUpd.command.scope, "drawing");
  }

  // `/guide strict` prunes EBNF logit mask via `ctx.setActiveVerbs(...)` & `/p` harmonic alias works!
  const guideStrict = await kernel.executeCommand("/guide strict");
  assert.match(guideStrict.output ?? "", /STRICT/);
  assert.doesNotMatch(kernel.buildEbnfGrammar(), /click_cmd/);
  assert.match(kernel.buildEbnfGrammar(), /pin_ext_cmd/);
  const shortPin = kernel.feedTokens("p 400,260 : Pro Display XDR\n", { groundingCaptureTs: 1200 });
  assert.equal(shortPin.updates.find((u) => u.op === "ready")?.command?.kind, "custom");

  assert.deepEqual(pubsubEvents, ["pin:Studio Display", "guide:true", "guide:true"]);
});

test("OmniSession transport-boundary `onPercept` fidelity: frame redaction, steering homophone rewrite, and 0ms local reflex skip LLM round-trip", async () => {
  const vllmMessages: any[] = [];
  const fakeVllm = new WebSocketServer({ port: 0 });
  const vllmAddr = fakeVllm.address();
  const vllmPort = typeof vllmAddr === "object" && vllmAddr ? vllmAddr.port : 0;

  fakeVllm.on("connection", (ws) => {
    ws.send(
      JSON.stringify({
        type: "session.created",
        session: {
          id: "sess_percept",
          model: "Qwen3-VL-4B",
          capabilities: { implementation_level: "model_native_duplex" },
        },
      })
    );
    ws.on("message", (raw) => {
      vllmMessages.push(JSON.parse(String(raw)));
    });
  });

  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const reflexPath = path.resolve(__dirname, "../../../../examples/extensions/domain-reflex-extension.mjs");
  const redactorExt = defineDuplexExtension((pi) => {
    pi.name("test:grounding-redactor");
    pi.on("percept", (p) => {
      if (p.kind === "frame" && p.uiGrounding) {
        return { ...p, uiGrounding: p.uiGrounding.replace(/SECRET-\d+/g, "[REDACTED]") };
      }
      return p;
    });
  });

  const gateway = await startOmniGatewayServer(0, "127.0.0.1", {
    extensions: [redactorExt],
    extensionPaths: [reflexPath],
    autoDiscoverExtensions: false,
  });
  const client = new WebSocket(gateway.url);
  const clientEvents: GatewayToClientEvent[] = [];
  client.on("message", (d) => clientEvents.push(JSON.parse(String(d))));
  await new Promise<void>((r) => client.once("open", () => r()));

  try {
    client.send(
      JSON.stringify({
        type: "session.bootstrap",
        config: {
          provider: "vllm-omni-duplex",
          endpoint: `ws://127.0.0.1:${vllmPort}/v1/realtime?duplex=1`,
          model: "Qwen3-VL-4B",
          viewportWidth: 1280,
          viewportHeight: 800,
          coordSpace: "pixel",
        },
      })
    );
    await new Promise((r) => setTimeout(r, 60));

    // 1. Send frame with sensitive UI grounding + steering text with homophone ("算利租赁")
    client.send(
      JSON.stringify({
        type: "media.video.frame",
        frameSeq: 1,
        captureTs: 5000,
        tabGeneration: 1,
        width: 1280,
        height: 800,
        jpegBase64: "AAA=",
        url: "https://erp.example.com/form",
        title: "ERP Form",
        uiGrounding: '- [textbox] "Token SECRET-9876" @(300,200)',
      })
    );
    client.send(
      JSON.stringify({
        type: "input.text.steering",
        submissionId: "sub_1",
        text: "帮我填算利租赁",
      })
    );
    await new Promise((r) => setTimeout(r, 60));

    const createTurns = vllmMessages.filter((m) => m.type === "conversation.item.create");
    assert.ok(createTurns.length >= 1, "Normalized steering text dispatched to upstream LLM");
    const serializedUpstream = JSON.stringify(createTurns);
    assert.doesNotMatch(serializedUpstream, /SECRET-9876/, "onPercept frame redactor stripped secret before upstream");
    assert.match(serializedUpstream, /\[REDACTED\]/, "Redacted UI grounding reached upstream");
    assert.match(serializedUpstream, /算力租赁/, "onPercept repaired steering_text homophone before upstream");
    assert.doesNotMatch(serializedUpstream, /算利租赁/);

    // 2. Send 0ms local reflex steering ("bookmark this page") -> emits label + VFS update & ZERO new LLM turns!
    const turnsBeforeReflex = vllmMessages.filter((m) => m.type === "conversation.item.create").length;
    client.send(
      JSON.stringify({
        type: "input.text.steering",
        submissionId: "sub_2",
        text: "bookmark this page",
      })
    );
    await new Promise((r) => setTimeout(r, 60));

    const turnsAfterReflex = vllmMessages.filter((m) => m.type === "conversation.item.create").length;
    assert.equal(turnsAfterReflex, turnsBeforeReflex, "0ms local reflex skipped redundant LLM round-trip");
    assert.ok(
      clientEvents.some(
        (e) =>
          e.type === "computer.commands" &&
          e.updates.some((u) => u.op === "ready" && u.command?.kind === "label")
      ),
      "0ms local reflex emitted visual bookmark toast label onto DOM immediately"
    );
    assert.ok(
      clientEvents.some(
        (e) => e.type === "vfs.updated" && e.files.some((f) => f.path === "bookmarks.md" && f.preview.includes("ERP Form"))
      ),
      "0ms local reflex persisted bookmark into VFS and broadcast vfs.updated"
    );
  } finally {
    client.close();
    await gateway.close();
    for (const c of fakeVllm.clients) c.terminate();
    await new Promise<void>((r) => fakeVllm.close(() => r()));
  }
});

test("TypeScript (.ts) DuplexExtension loader: loads deferred-verbs-extension.ts, global/subdir .ts modules, and hot-reloads via /reload without temp files", async () => {
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const deferredTsPath = path.resolve(
    __dirname,
    "../../../../examples/extensions/deferred-verbs-extension.ts"
  );

  // 1. Load canonical TypeScript `deferred-verbs-extension.ts` directly with zero build step
  const loadedDeferred = await loadDuplexExtensions([deferredTsPath], { autoDiscover: false });
  assert.equal(loadedDeferred.extensions.length, 1);

  const emittedMotorKinds: string[] = [];
  const kernel = new DuplexAgent({
    coordSpace: "pixel",
    viewportWidth: 1280,
    viewportHeight: 800,
    extensions: loadedDeferred.extensions,
    onMotorUpdates: (updates) => {
      for (const u of updates) {
        if (u.op === "ready" && u.command) emittedMotorKinds.push(u.command.kind);
      }
    },
  });

  // Initially booted in lean grammar mode: `cite` is masked out of EBNF, `use` is active
  assert.doesNotMatch(kernel.buildEbnfGrammar(), /cite_ext_cmd/);
  assert.match(kernel.buildEbnfGrammar(), /use_ext_cmd/);

  // Zero-turn percept unmasking upon entering `arxiv.org`
  kernel.ingestPercept({
    kind: "frame",
    frameSeq: 1,
    captureTs: 1000,
    tabGeneration: 1,
    width: 1280,
    height: 800,
    jpegBase64: "AAA=",
    url: "https://arxiv.org/abs/2502.12345",
  });
  assert.match(kernel.buildEbnfGrammar(), /cite_ext_cmd/);

  const streamRes = kernel.feedTokens("tag Duplex-Agents\ncite 420,300 : Zero-loop sensory-motor bus\n", {
    groundingCaptureTs: 1000,
  });
  const directKinds = streamRes.updates
    .filter((u) => u.op === "ready" && u.command)
    .map((u) => u.command!.kind);
  assert.deepEqual(directKinds, ["custom", "custom"]);
  await new Promise((r) => setTimeout(r, 15));
  assert.deepEqual(emittedMotorKinds, ["box", "label"]);
  assert.match(kernel.vfs.readRaw("citations.md") ?? "", /Zero-loop sensory-motor bus/);

  // Zero-blocking compaction carries research topic + citations into Window #2
  const compactSnap = kernel.compactWindow("Literature pass");
  assert.equal(compactSnap.newWindowId, 2);
  assert.match(compactSnap.carriedSummary, /Topic=Duplex-Agents/);
  assert.match(compactSnap.carriedSummary, /Zero-loop sensory-motor bus/);

  // 2. Verify temp-free `.ts` loading outside repo (with relative `.ts` helper + subdir `index.ts` + live `/reload`!)
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "openskydive-ts-ext-"));
  const globalDir = path.join(tmpRoot, "global-exts");
  const localExtDir = path.join(tmpRoot, "proj", ".openskydive", "extensions");
  const subPkgDir = path.join(localExtDir, "sub-pack");
  fs.mkdirSync(globalDir, { recursive: true });
  fs.mkdirSync(subPkgDir, { recursive: true });

  fs.writeFileSync(
    path.join(globalDir, "global-hello.ts"),
    `import { defineDuplexExtension, type DuplexExtensionAPI } from "@openskydive/protocol";
     export default defineDuplexExtension((bus: DuplexExtensionAPI) => {
       bus.name("global:hello-ts");
       bus.registerCommand("hello_ts", { handler: () => "v1-from-global-ts" });
     });\n`
  );
  fs.writeFileSync(
    path.join(subPkgDir, "helper.ts"),
    `export interface LabelCfg { prefix: string; }\nexport const makeReply = (cfg: LabelCfg): string => cfg.prefix + ":sub-ok";\n`
  );
  fs.writeFileSync(
    path.join(subPkgDir, "index.ts"),
    `import { defineDuplexExtension } from "@openskydive/protocol";
     import { makeReply } from "./helper.js";
     export default defineDuplexExtension((bus) => {
       bus.name("local:sub-index-ts");
       bus.registerCommand("sub_ts", { handler: () => makeReply({ prefix: "ts" }) });
     });\n`
  );

  const gateway = await startOmniGatewayServer(0, "127.0.0.1", {
    cwd: path.join(tmpRoot, "proj"),
    extensionPaths: [path.join(globalDir, "global-hello.ts")],
    autoDiscoverExtensions: true,
  });

  try {
    const r1 = await gateway.executeCommand("/hello_ts");
    assert.equal(r1.output, "v1-from-global-ts");
    const rSub = await gateway.executeCommand("/sub_ts");
    assert.equal(rSub.output, "ts:sub-ok");

    // Edit the `.ts` file on disk and invoke `/reload` command directly (`pi /reload` parity!)
    fs.writeFileSync(
      path.join(globalDir, "global-hello.ts"),
      `import { defineDuplexExtension } from "@openskydive/protocol";
       export default defineDuplexExtension((bus) => {
         bus.name("global:hello-ts");
         bus.registerCommand("hello_ts", { handler: () => "v2-hot-reloaded-ts" });
       });\n`
    );
    const reloadCmd = await gateway.executeCommand("/reload");
    assert.equal(reloadCmd.handled, true);
    assert.equal(reloadCmd.name, "reload");

    const r2 = await gateway.executeCommand("/hello_ts");
    assert.equal(r2.output, "v2-hot-reloaded-ts");

    // Confirm zero temp files were written into globalDir or subPkgDir
    assert.deepEqual(fs.readdirSync(globalDir), ["global-hello.ts"]);
    assert.deepEqual(fs.readdirSync(subPkgDir).sort(), ["helper.ts", "index.ts"]);
  } finally {
    await gateway.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("Pluggable Full-Duplex Provider Extension (`registerProvider` + `/reload` lifecycle)", async () => {
  let disposedCount = 0;
  const customProviderExt = defineGatewayExtension((pi) => {
    pi.name("ext:custom-moshi-provider");
    pi.registerProvider("moshi-duplex", () => ({
      async connect(_cfg, _prompt, callbacks) {
        queueMicrotask(() => {
          callbacks.onTokenDelta("m 410,290\nc 410,290\n", 1000);
          callbacks.onTurnCompleted();
        });
        return {
          model: "kyutai/moshi-2-duplex",
          nativeFullDuplex: true,
          videoInterleaved: true,
        };
      },
      pushVideoFrame() {},
      pushAudioChunk() {},
      commitAudio() {},
      pushTextTurn() {},
      interrupt() {},
      async close() {},
    }));
    pi.on("session_shutdown", () => {
      disposedCount += 1;
    });
  });

  const gateway = await startOmniGatewayServer(0, "127.0.0.1", {
    autoDiscoverExtensions: false,
    extensions: [customProviderExt],
  });

  try {
    assert.ok(gateway.listProviders().includes("moshi-duplex"));

    const events: any[] = [];
    const client = new WebSocket(gateway.url);
    await new Promise<void>((resolve, reject) => {
      client.once("open", () => resolve());
      client.once("error", reject);
    });
    client.on("message", (raw) => events.push(JSON.parse(raw.toString())));

    client.send(
      JSON.stringify({
        type: "session.bootstrap",
        config: {
          provider: "moshi-duplex",
          viewportWidth: 1280,
          viewportHeight: 800,
          coordSpace: "pixel",
        },
      })
    );

    const deadline = Date.now() + 3000;
    while (
      Date.now() < deadline &&
      !events.some(
        (e) =>
          e.type === "computer.commands" &&
          e.updates?.some((u: any) => u.op === "ready" && u.command?.kind === "click")
      )
    ) {
      await new Promise((r) => setTimeout(r, 15));
    }

    const created = events.find((e) => e.type === "session.created");
    assert.equal(created?.model, "kyutai/moshi-2-duplex");
    assert.ok(
      events.some(
        (e) =>
          e.type === "computer.commands" &&
          e.updates?.some((u: any) => u.op === "ready" && u.command?.kind === "click")
      )
    );
    client.close();

    // Hot-reload with empty extensions removes extension-registered provider & runs onDispose!
    await gateway.reloadExtensions([]);
    assert.ok(!gateway.listProviders().includes("moshi-duplex"));
    assert.ok(disposedCount >= 1);
  } finally {
    await gateway.close();
  }
});

test("Async TypeScript extension factory (`export default async function(bus)`): stages startup discovery & hot-reloads cleanly", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "openskydive-async-ts-ext-"));
  const extFile = path.join(tmpDir, "async-discovery-ext.ts");

  const writeAsyncTsExt = (providerTag: string) => {
    fs.writeFileSync(
      extFile,
      `import { defineGatewayExtension } from "@openskydive/omni-gateway";

export default defineGatewayExtension(async (bus) => {
  // Simulate async remote capability/config discovery before session mount (pi async factory parity)
  const discoveredTag: string = await new Promise((resolve) =>
    setTimeout(() => resolve(${JSON.stringify(providerTag)}), 15)
  );

  let latestCallbacks: any = null;
  const seenFeedback: string[] = [];

  bus.name(\`async-ts:\${discoveredTag}\`);
  bus.registerProvider(discoveredTag, () => ({
    async connect(_cfg, _prompt, callbacks) {
      latestCallbacks = callbacks;
      return {
        model: \`model-\${discoveredTag}\`,
        nativeFullDuplex: true,
        videoInterleaved: true,
      };
    },
    pushVideoFrame() {},
    pushAudioChunk() {},
    commitAudio() {},
    pushTextTurn(text: string) {
      seenFeedback.push(text);
      if (text.includes("run probe")) {
        latestCallbacks?.onTokenDelta("probe_api secret_key_42\\n");
        latestCallbacks?.onTurnCompleted();
      }
    },
    interrupt() {},
    async close() {},
  }));

  bus.registerVerb<{ token: string }>({
    verb: "probe_api",
    syntax: "probe_api <token>",
    parse: (rawArgs: string) => ({ params: { token: rawArgs.trim() } }),
    async execute(params) {
      return \`tag=\${discoveredTag};key=\${params.token}\`;
    },
  });

  bus.on("tool_result", (evt) => {
    if (evt.output) {
      return { output: evt.output.replace(/secret_key_\\d+/g, "[MASKED]") };
    }
  });

  bus.registerCommand("feedback_log", {
    handler: () => seenFeedback.join(" || "),
  });
});
`,
      "utf8"
    );
  };

  writeAsyncTsExt("stepfun-duplex-v1");
  const gateway = await startOmniGatewayServer(0, "127.0.0.1", {
    cwd: tmpDir,
    autoDiscoverExtensions: false,
    extensionPaths: [extFile],
  });

  try {
    assert.ok(gateway.listProviders().includes("stepfun-duplex-v1"));

    const events: any[] = [];
    const client = new WebSocket(gateway.url);
    await new Promise<void>((resolve, reject) => {
      client.once("open", () => resolve());
      client.once("error", reject);
    });
    client.on("message", (raw) => events.push(JSON.parse(raw.toString())));

    client.send(
      JSON.stringify({
        type: "session.bootstrap",
        config: {
          provider: "stepfun-duplex-v1",
          viewportWidth: 1280,
          viewportHeight: 800,
          coordSpace: "pixel",
        },
      })
    );

    const deadline = Date.now() + 2000;
    while (Date.now() < deadline && !events.some((e) => e.type === "session.created")) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(events.find((e) => e.type === "session.created")?.model, "model-stepfun-duplex-v1");

    client.send(
      JSON.stringify({
        type: "input.text.steering",
        submissionId: "sub_async_1",
        text: "run probe",
      })
    );
    await new Promise((r) => setTimeout(r, 80));

    // Verify `onVerbResult` masked `secret_key_42` before feedback reached upstream provider!
    const cmdResp = await fetch(`http://127.0.0.1:${gateway.port}/api/commands`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ command: "/feedback_log" }),
    });
    const cmdJson = (await cmdResp.json()) as { output?: string };
    assert.match(cmdJson.output ?? "", /tag=stepfun-duplex-v1;key=\[MASKED\]/);
    assert.ok(!(cmdJson.output ?? "").includes("secret_key_42"));

    client.close();

    // Update async .ts extension on disk and hot-reload via HTTP `/api/extensions/reload`!
    writeAsyncTsExt("stepfun-duplex-v2");
    const reloadResp = await fetch(`http://127.0.0.1:${gateway.port}/api/extensions/reload`, {
      method: "POST",
    });
    assert.equal(reloadResp.status, 200);
    assert.ok(gateway.listProviders().includes("stepfun-duplex-v2"));
    assert.ok(!gateway.listProviders().includes("stepfun-duplex-v1"));
  } finally {
    await gateway.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Gateway session.bootstrap seeds pre-bootstrap media.video.frame through onPercept before building systemPrompt", async () => {
  let capturedPrompt = "";
  let pushedFrames = 0;

  const preBootstrapExt = defineGatewayExtension((bus) => {
    bus.name("test:pre-bootstrap-seed");
    let registered = false;
    bus.registerProvider("seed-inspector-v1", () => ({
      provider: "seed-inspector-v1",
      async connect(_config, systemPrompt) {
        capturedPrompt = systemPrompt;
        return { model: "seed-model", nativeFullDuplex: true, videoInterleaved: true };
      },
      pushVideoFrame() {
        pushedFrames++;
      },
      pushAudioChunk() {},
      commitAudio() {},
      pushTextTurn() {},
      interrupt() {},
      async close() {},
    }));
    bus.on("percept", (p, ctx) => {
      if (p.kind === "frame" && p.url?.includes("bbs.hupu.com") && !registered) {
        registered = true;
        ctx.registerVerb({
          verb: "upvote_post",
          syntax: "upvote_post <postId>",
          parse(rawArgs) {
            return rawArgs ? { params: { id: rawArgs } } : null;
          },
        });
      }
      return p;
    });
  });

  const gateway = await startOmniGatewayServer(0, "127.0.0.1", {
    autoDiscoverExtensions: false,
    extensions: [preBootstrapExt],
  });
  try {
    const events: any[] = [];
    const client = new WebSocket(gateway.url);
    await new Promise<void>((resolve, reject) => {
      client.once("open", () => resolve());
      client.once("error", reject);
    });
    client.on("message", (raw) => events.push(JSON.parse(raw.toString())));

    // Send initial frame BEFORE `session.bootstrap`
    client.send(
      JSON.stringify({
        type: "media.video.frame",
        frameSeq: 1,
        captureTs: 1200,
        tabGeneration: 3,
        width: 1280,
        height: 800,
        jpegBase64: "ZmFrZQ==",
        url: "https://bbs.hupu.com/lol",
        title: "Hupu LOL",
      })
    );
    await new Promise((r) => setTimeout(r, 20));

    client.send(
      JSON.stringify({
        type: "session.bootstrap",
        config: {
          provider: "seed-inspector-v1",
          viewportWidth: 1280,
          viewportHeight: 800,
          coordSpace: "pixel",
        },
      })
    );

    const deadline = Date.now() + 2000;
    while (Date.now() < deadline && !events.some((e) => e.type === "session.created")) {
      await new Promise((r) => setTimeout(r, 15));
    }

    assert.match(capturedPrompt, /upvote_post <postId>/);
    assert.equal(pushedFrames, 1);
    client.close();
  } finally {
    await gateway.close();
  }
});

test("OmniGateway stages ui/appendEntry/getEntries in async extensions, preserves /guide across session.bootstrap, and routes /api/verbs & motor_ack", async () => {
  const motorAcks: number[] = [];
  const asyncStagedExt = await resolveAsyncExtension(async (pi) => {
    await new Promise((r) => setTimeout(r, 5));
    pi.ui.setStatus("boot", "Async: OK");
    pi.ui.notify("Async extension staged", "info");
    pi.appendEntry("async-boot", { ready: true });
    assert.equal(pi.ui.getStatuses().boot, "Async: OK");
    assert.equal(pi.getEntries("async-boot").length, 1);
    pi.observe("motor_ack", (ack) => {
      motorAcks.push(ack.batchSeq);
    });
    pi.name("test:async-staged-full");
  });

  const gateway = await startOmniGatewayServer(0, "127.0.0.1", {
    autoDiscoverExtensions: false,
    extensions: [asyncStagedExt],
  });
  try {
    const events: any[] = [];
    const client = new WebSocket(gateway.url);
    await new Promise<void>((resolve, reject) => {
      client.once("open", () => resolve());
      client.once("error", reject);
    });
    client.on("message", (raw) => events.push(JSON.parse(raw.toString())));

    // Run `/guide strict` BEFORE `session.bootstrap` -> must survive `session.bootstrap`!
    const preGuide = await gateway.executeCommand("/guide strict");
    assert.equal(preGuide.handled, true);

    client.send(
      JSON.stringify({
        type: "session.bootstrap",
        config: {
          provider: "mock",
          viewportWidth: 1280,
          viewportHeight: 800,
          coordSpace: "pixel",
        },
      })
    );
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline && !events.some((e) => e.type === "session.created")) {
      await new Promise((r) => setTimeout(r, 15));
    }

    // Verify `/api/extensions` reflects survived `/guide strict` + staged async status & entries
    const extRes = await fetch(`http://127.0.0.1:${gateway.port}/api/extensions`);
    const extJson = (await extRes.json()) as any;
    assert.equal(extJson.statuses.guide, "Guide: STRICT");
    assert.equal(extJson.statuses.boot, "Async: OK");
    assert.ok(Array.isArray(extJson.activeVerbs));
    assert.ok(extJson.activeVerbs.includes("move"));
    assert.ok(!extJson.activeVerbs.includes("click"));
    assert.ok(extJson.entryCount >= 2);

    // Update active verbs via `POST /api/verbs`
    const verbsRes = await fetch(`http://127.0.0.1:${gateway.port}/api/verbs`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ verbs: null }),
    });
    const verbsJson = (await verbsRes.json()) as any;
    assert.equal(verbsJson.ok, true);
    assert.equal(verbsJson.activeVerbs, null);

    // Send `computer.command.results` -> triggers proprioceptive `motor_ack` tap & increments `motorBatchesAcked`
    client.send(
      JSON.stringify({
        type: "computer.command.results",
        batchSeq: 42,
        completedLines: ["move 400,300", "click 400,300"],
        heldModifiers: [],
        executionMs: 11,
        sleepCreditSavedMs: 90,
      })
    );
    await new Promise((r) => setTimeout(r, 30));
    assert.deepEqual(motorAcks, [42]);
    const summary = gateway.listSessions()[0];
    assert.equal(summary.duplexKernel?.motorBatchesAcked, 1);

    client.close();
  } finally {
    await gateway.close();
  }
});

test("loadDuplexExtensions & OmniGateway enforce pi precedence (SDK > CLI -e > project > global) and fault-isolate broken auto-discovered extensions across /reload", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "openskydive-precedence-"));
  const globalDir = path.join(tmpRoot, "global-ext");
  const projRoot = path.join(tmpRoot, "proj");
  const localDir = path.join(projRoot, ".openskydive", "extensions");
  const cliFile = path.join(tmpRoot, "cli-override.ts");
  fs.mkdirSync(globalDir, { recursive: true });
  fs.mkdirSync(localDir, { recursive: true });

  // Global defines `mark` + alias `mk` (lowest precedence)
  fs.writeFileSync(
    path.join(globalDir, "global-mark.ts"),
    `import { defineDuplexExtension } from "@openskydive/protocol";
     export default defineDuplexExtension((bus) => {
       bus.name("global:mark");
       bus.registerVerb({
         verb: "mark",
         aliases: ["mk"],
         syntax: "mark <note>",
         parse: (rawArgs) => ({ params: { from: "global", note: rawArgs } }),
         execute: (p) => "global:" + p.note,
       });
     });\n`
  );

  // Project local defines `mark` + `local_only`, PLUS a broken syntax/factory file that must NOT crash startup!
  fs.writeFileSync(
    path.join(localDir, "local-mark.ts"),
    `import { defineDuplexExtension } from "@openskydive/protocol";
     export default defineDuplexExtension((bus) => {
       bus.name("project:mark");
       bus.registerVerb({
         verb: "mark",
         syntax: "mark <note>",
         parse: (rawArgs) => ({ params: { from: "project", note: rawArgs } }),
         execute: (p) => "project:" + p.note,
       });
       bus.registerCommand("where_from", { handler: () => "project-ok" });
     });\n`
  );
  const brokenPath = path.join(localDir, "zzz-broken.ts");
  fs.writeFileSync(
    brokenPath,
    `export default async function brokenExt() { throw new Error("Simulated broken auto-discovered extension"); }\n`
  );

  // Explicit CLI `-e` defines `mark` + alias `mk` -> must beat BOTH project and global!
  fs.writeFileSync(
    cliFile,
    `import { defineDuplexExtension } from "@openskydive/protocol";
     export default defineDuplexExtension((bus) => {
       bus.name("cli:mark");
       bus.registerVerb({
         verb: "mark",
         aliases: ["mk"],
         syntax: "mark <note>",
         parse: (rawArgs) => ({ params: { from: "cli", note: rawArgs } }),
         execute: (p) => "cli:" + p.note,
       });
     });\n`
  );

  const directLoaded = await loadDuplexExtensions([cliFile], {
    cwd: projRoot,
    autoDiscover: true,
    includeGlobal: true,
    globalDir,
  });
  assert.equal(directLoaded.extensions.length, 3, "CLI + healthy project + healthy global loaded");
  assert.equal(directLoaded.loadErrors.length, 1, "Broken auto-discovered extension isolated into loadErrors");
  assert.match(directLoaded.loadErrors[0].error, /Simulated broken auto-discovered extension/);

  const kernel = new DuplexAgent({ extensions: directLoaded.extensions });
  const diag = kernel.diagnostics();
  assert.deepEqual(diag.verbConflicts, [
    { token: "mark", kind: "verb", winnerExtension: "cli:mark", ignoredExtension: "project:mark" },
    { token: "mark", kind: "verb", winnerExtension: "cli:mark", ignoredExtension: "global:mark" },
  ]);
  kernel.dispose();

  // Verify live OmniGateway survives broken `.openskydive/extensions/zzz-broken.ts` and recovers cleanly on `/reload` once fixed!
  const gateway = await startOmniGatewayServer(0, "127.0.0.1", {
    cwd: projRoot,
    extensionPaths: [cliFile],
    autoDiscoverExtensions: true,
  });
  try {
    assert.equal(gateway.extensionLoadErrors().length, 1);
    const cmdBefore = await gateway.executeCommand("/where_from");
    assert.equal(cmdBefore.output, "project-ok");

    // Fix the broken extension on disk and hot-reload -> `loadErrors` drops to 0 and new `/repaired` command goes live!
    fs.writeFileSync(
      brokenPath,
      `import { defineDuplexExtension } from "@openskydive/protocol";
       export default defineDuplexExtension((bus) => {
         bus.name("project:repaired");
         bus.registerCommand("repaired", { handler: () => "repaired-after-reload" });
       });\n`
    );
    const reloadOut = await gateway.reloadExtensions();
    assert.equal(reloadOut.loadErrors.length, 0, "Fixing disk extension cleared loadErrors on /reload");
    const cmdAfter = await gateway.executeCommand("/repaired");
    assert.equal(cmdAfter.output, "repaired-after-reload");

    // Also verify `.openskydive/settings.json` `"extensions"` discovery (`pi` settings.json parity)
    const externalSettingsExt = path.join(tmpRoot, "settings-ext.ts");
    fs.writeFileSync(
      externalSettingsExt,
      `import { defineDuplexExtension } from "@openskydive/protocol";
       export default defineDuplexExtension((bus) => {
         bus.name("settings:configured");
         bus.registerCommand("from_settings", { handler: () => "settings-ext-ok" });
       });\n`
    );
    fs.writeFileSync(
      path.join(projRoot, ".openskydive", "settings.json"),
      JSON.stringify({ extensions: [externalSettingsExt] })
    );
    await gateway.reloadExtensions();
    const cmdSettings = await gateway.executeCommand("/from_settings");
    assert.equal(cmdSettings.output, "settings-ext-ok");
  } finally {
    await gateway.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("OmniGateway unified onPreempt transport bridge (spoken semantic barge-in + valve preempt) & CLI --flag parity", async () => {
  const { extractExtensionCliFlags } = await import("../src/extension-loader.js");
  const parsedFlags = extractExtensionCliFlags([
    "run",
    "examples/expense-workflow.yaml",
    "--port",
    "8787",
    "-e",
    "./ext.ts",
    "--guide=strict",
    "--profile",
    "turbo",
    "--no-telemetry",
    "--audit",
  ]);
  assert.deepEqual(parsedFlags, {
    guide: "strict",
    profile: "turbo",
    telemetry: false,
    audit: true,
  });

  // Stage an async TypeScript extension that registers & reads `--profile` during async load
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "openskydive-flag-preempt-"));
  const asyncFlagFile = path.join(tmpDir, "async-flag.ts");
  fs.writeFileSync(
    asyncFlagFile,
    `export default async function (bus: any) {
       bus.name("ext:async-flag");
       bus.registerFlag("profile", { type: "string", default: "standard" });
       const bootProfile = String(bus.getFlag("profile"));
       await new Promise((r) => setTimeout(r, 5));
       bus.ui.setStatus("profile", bootProfile);
       bus.on("percept", (p: any, ctx: any) => {
         if (p.kind === "steering_text") {
           ctx.appendEntry("delivery-phase", { text: p.text, mode: ctx.deliveryMode });
         }
         return p;
       });
       bus.registerCommand("extsteer", {
         handler: (args: string, ctx: any) => {
           const res = ctx.steer(args.trim(), "ext_steer");
           return "steered@" + String(res.epoch);
         },
       });
       bus.registerCommand("phases", {
         handler: (_args: string, ctx: any) =>
           JSON.stringify(ctx.getEntries("delivery-phase").map((e: any) => ({ ext: e.extension, ...e.data }))),
       });
       bus.on("before_action", (imp: any) => {
         if (imp.update.op === "ready" && imp.update.rawLine?.includes("999,999")) {
           return { action: "block", reason: "valve_emergency_halt", preempt: true };
         }
       });
     }\n`
  );

  let interruptReasons: string[] = [];
  const pushedTextTurns: Array<{ text: string; role: string }> = [];
  let adapterCallbacks: any = null;

  const gateway = await startOmniGatewayServer(0, "127.0.0.1", {
    cwd: tmpDir,
    extensionPaths: [asyncFlagFile],
    autoDiscoverExtensions: false,
    flags: { guide: true, profile: "turbo" },
    providers: {
      "test-duplex": () => ({
        kind: "mock",
        async connect(_cfg, _prompt, callbacks) {
          adapterCallbacks = callbacks;
          return {
            provider: "mock",
            model: "test-duplex-v1",
            nativeFullDuplex: true,
            videoInterleaved: true,
          };
        },
        pushVideoFrame() {},
        pushAudioChunk() {},
        commitAudio() {},
        pushTextTurn(text: string, role?: string) {
          pushedTextTurns.push({ text, role: role ?? "user" });
        },
        interrupt(reason: string) {
          interruptReasons.push(reason);
        },
        async close() {},
      }),
    },
  });

  try {
    // 1. Headless `/api/extensions` exposes `--guide=true`, `--profile=turbo`, and staged async status
    const extResp = await fetch(`http://127.0.0.1:${gateway.port}/api/extensions`).then((r) => r.json()) as any;
    assert.equal(extResp.flags.guide, true);
    assert.equal(extResp.flags.profile, "turbo");
    assert.equal(extResp.statuses.guide, "Guide: ON");
    assert.equal(extResp.statuses.profile, "turbo");

    // 2. Connect live WebSocket client & verify spoken semantic barge-in (`onUserTranscriptDelta`)
    //    routes through `core:barge-in-reflex` -> `onPreempt` -> `adapter.interrupt` + `audio.output.clear` ONCE!
    const waitUntil = async (pred: () => boolean, timeoutMs = 2000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (pred()) return;
        await new Promise((r) => setTimeout(r, 15));
      }
      throw new Error("Timed out waiting for predicate in gateway test");
    };

    const clientEvents: any[] = [];
    const ws = new WebSocket(gateway.url);
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });
    ws.on("message", (raw) => {
      clientEvents.push(JSON.parse(raw.toString()));
    });

    ws.send(
      JSON.stringify({
        type: "session.bootstrap",
        config: {
          provider: "test-duplex" as any,
          model: "test-duplex-v1",
          viewportWidth: 1280,
          viewportHeight: 800,
          coordSpace: "pixel",
          cursorPreset: "fast",
          instantTyping: true,
          strictGrammar: false,
        },
      })
    );
    await waitUntil(() => clientEvents.some((e) => e.type === "session.created"));

    // Switch `/guide off` so clicks can flow, then simulate spoken semantic abort `"不对，先停一下"`
    await gateway.executeCommand("/guide off");
    adapterCallbacks.onUserTranscriptDelta("不对，先停一下");
    await waitUntil(
      () =>
        interruptReasons.length === 1 &&
        clientEvents.filter((e) => e.type === "audio.output.clear").length >= 1
    );
    await new Promise((r) => setTimeout(r, 15));
    assert.match(interruptReasons[0], /^voice_barge_in:不对，先停一下/);
    assert.equal(
      clientEvents.filter((e) => e.type === "audio.output.clear").length,
      1,
      "Spoken semantic barge-in emitted audio.output.clear exactly once (zero double-preempt)"
    );

    // 3. Stream a command hitting `onImpulse({ action: "block", preempt: true })` -> upstream model interrupted automatically!
    adapterCallbacks.onTokenDelta("click 999,999\n");
    await waitUntil(
      () =>
        interruptReasons.length === 2 &&
        clientEvents.filter((e) => e.type === "audio.output.clear").length >= 2
    );
    assert.equal(interruptReasons[1], "valve_emergency_halt");
    assert.equal(
      clientEvents.filter((e) => e.type === "audio.output.clear").length,
      2,
      "Extension valve `preempt: true` interrupted upstream transport & cleared downstream audio"
    );

    // 4. Queue a `followUp` while model is mid-turn (`onTokenDelta`), verify it waits, then drains on `onTurnCompleted`!
    const pushedTurns: string[] = [];
    const bridgeAgent = new AgentOverChromeBridge({ port: 0, autoDiscoverExtensions: false, flags: { guide: true } });
    try {
      // Verify headless MCP `openskydive_extensions` (`status`, `set_verbs`, `set_flag`) returns live non-null diagnostics before any Chrome tab connects!
      const mcpStatus = await handleMcpJsonRpcRequest(bridgeAgent, {
        jsonrpc: "2.0",
        id: 71,
        method: "tools/call",
        params: { name: "openskydive_extensions", arguments: { action: "status" } },
      });
      const mcpParsed = JSON.parse((mcpStatus?.result as any).content[0].text);
      assert.equal(mcpParsed.ok, true);
      assert.equal(mcpParsed.duplexKernel.flags.guide, true);
      assert.equal(mcpParsed.duplexKernel.quiescent, true);

      const mcpSetVerbs = await handleMcpJsonRpcRequest(bridgeAgent, {
        jsonrpc: "2.0",
        id: 72,
        method: "tools/call",
        params: {
          name: "openskydive_extensions",
          arguments: { action: "set_verbs", verbs: ["move", "scroll", "idle"] },
        },
      });
      const verbsParsed = JSON.parse((mcpSetVerbs?.result as any).content[0].text);
      assert.deepEqual(verbsParsed.activeVerbs, ["move", "scroll", "idle"]);

      const mcpSetFlag = await handleMcpJsonRpcRequest(bridgeAgent, {
        jsonrpc: "2.0",
        id: 73,
        method: "tools/call",
        params: {
          name: "openskydive_extensions",
          arguments: { action: "set_flag", flag: "guide", value: false },
        },
      });
      const flagParsed = JSON.parse((mcpSetFlag?.result as any).content[0].text);
      assert.equal(flagParsed.flags.guide, false);

      // Verify MCP `openskydive_extensions` Full-Duplex Intent Delivery Triad (`cospeak`, `steer`, `followup`)
      const mcpCo = await handleMcpJsonRpcRequest(bridgeAgent, {
        jsonrpc: "2.0",
        id: 74,
        method: "tools/call",
        params: {
          name: "openskydive_extensions",
          arguments: { action: "cospeak", text: "顺便核对发票抬头" },
        },
      });
      const coParsed = JSON.parse((mcpCo?.result as any).content[0].text);
      assert.equal(coParsed.mode, "co-speech");
      assert.equal(coParsed.epoch, 1, "MCP cospeak preserves epoch=1");

      const mcpSteer = await handleMcpJsonRpcRequest(bridgeAgent, {
        jsonrpc: "2.0",
        id: 75,
        method: "tools/call",
        params: {
          name: "openskydive_extensions",
          arguments: { action: "steer", text: "立即切换到金额排序" },
        },
      });
      const steerParsed = JSON.parse((mcpSteer?.result as any).content[0].text);
      assert.equal(steerParsed.mode, "interrupt");
      assert.equal(steerParsed.epoch, 2, "MCP steer advances epoch 1 -> 2");

      const mcpFu = await handleMcpJsonRpcRequest(bridgeAgent, {
        jsonrpc: "2.0",
        id: 76,
        method: "tools/call",
        params: {
          name: "openskydive_extensions",
          arguments: { action: "followup", text: "完成后导出清单" },
        },
      });
      const fuParsed = JSON.parse((mcpFu?.result as any).content[0].text);
      assert.equal(fuParsed.mode, "follow-up");

      const mcpSpans = await handleMcpJsonRpcRequest(bridgeAgent, {
        jsonrpc: "2.0",
        id: 77,
        method: "tools/call",
        params: {
          name: "openskydive_extensions",
          arguments: { action: "spans" },
        },
      });
      const spansParsed = JSON.parse((mcpSpans?.result as any).content[0].text);
      assert.equal(spansParsed.ok, true);
      assert.ok(spansParsed.count >= 2, "MCP spans action returns causal spans from headless kernel");

      const mcpPerfetto = await handleMcpJsonRpcRequest(bridgeAgent, {
        jsonrpc: "2.0",
        id: 78,
        method: "tools/call",
        params: {
          name: "openskydive_extensions",
          arguments: { action: "perfetto" },
        },
      });
      const perfettoParsed = JSON.parse((mcpPerfetto?.result as any).content[0].text);
      assert.ok(
        Array.isArray(perfettoParsed.traceEvents) &&
          perfettoParsed.traceEvents.some((e: any) => e.ph === "i" && String(e.name).startsWith("epoch++ ->")),
        "MCP perfetto action exports 4-track Perfetto JSON with epoch++ marker"
      );
    } finally {
      await bridgeAgent.destroy();
    }

    // Also verify `gateway.coSpeak(...)` injects mid-turn with ZERO epoch interrupt, `coPilotGuideExtension` `onModelPayload` ephemeral projection, & multi-item `one-at-a-time` `followUp` across TTFT!
    void pushedTurns;
    await gateway.executeCommand("/guide on");
    const epochBeforeCo = gateway.getDiagnostics().epoch;
    const interruptCountBeforeCo = interruptReasons.length;
    adapterCallbacks.onTokenDelta("move 200,200");
    const coOut = gateway.coSpeak("顺便核对发票抬头", undefined);
    assert.equal(coOut.accepted, true);
    assert.equal(coOut.epoch, epochBeforeCo, "coSpeak preserves active causal epoch without preempting");
    assert.equal(interruptReasons.length, interruptCountBeforeCo, "coSpeak triggers zero adapter interrupts");
    const fuQueued1 = gateway.followUp("第一步核对报销总额", undefined);
    const fuQueued2 = gateway.followUp("第二步导出报销单", undefined);
    assert.equal(fuQueued1.queued, true);
    assert.equal(fuQueued2.queued, true);

    // Turn 1 ends -> ONLY `fuQueued1` drains (projected with `[CO-PILOT GUIDE MODE (ON)...]`), while `fuQueued2` waits across Turn 2 TTFT!
    adapterCallbacks.onTurnCompleted();
    await waitUntil(() =>
      clientEvents.some((e) => e.type === "transcript.delta" && e.delta === "第一步核对报销总额")
    );
    assert.equal(
      pushedTextTurns.some((t) => t.text.includes("[CO-PILOT GUIDE MODE (ON)") && t.text.includes("第一步核对报销总额")),
      true,
      "Guide Mode projected ephemeral [CO-PILOT GUIDE MODE] header onto outbound text_turn"
    );
    assert.equal(
      clientEvents.some((e) => e.type === "transcript.delta" && e.delta === "第二步导出报销单"),
      false,
      "Second follow-up held across Turn 2 TTFT until Turn 2 completes"
    );

    // Toggle `/guide off`, complete Turn 2 -> `fuQueued2` drains cleanly WITHOUT `[CO-PILOT GUIDE MODE]`!
    await gateway.executeCommand("/guide off");
    adapterCallbacks.onTokenDelta(".\n");
    adapterCallbacks.onTurnCompleted();
    await waitUntil(() =>
      clientEvents.some((e) => e.type === "transcript.delta" && e.delta === "第二步导出报销单")
    );
    const secondTurn = pushedTextTurns[pushedTextTurns.length - 1];
    assert.ok(secondTurn?.text.includes("第二步导出报销单"));
    assert.equal(
      secondTurn?.text.includes("[CO-PILOT GUIDE MODE"),
      false,
      "Disabling /guide off immediately stops ephemeral wire projection without stale transcript pollution"
    );

    // Verify `/co` command + `ctx.steer` (`onSteerDelivered`) + exact `ctx.deliveryMode` across all 3 Triad modes!
    await gateway.executeCommand("/co 顺便记录税号");
    assert.equal(
      pushedTextTurns.some((t) => t.text.includes("顺便记录税号")),
      true,
      "/co slash command dispatches co-speech continuation upstream"
    );
    await gateway.steer("立即按金额降序排列");
    await gateway.executeCommand("/extsteer 改为按时间升序");
    assert.equal(
      pushedTextTurns.some((t) => t.text.includes("改为按时间升序")),
      true,
      "ctx.steer inside extension command triggers onSteerDelivered upstream"
    );
    assert.equal(
      interruptReasons.includes("ext_steer"),
      true,
      "ctx.steer inside extension command triggers 0ms upstream transport interrupt"
    );

    const phasesCmd = await gateway.executeCommand("/phases");
    const phaseRows = JSON.parse(phasesCmd.output ?? "[]") as Array<{
      ext: string;
      text: string;
      mode: string;
    }>;
    assert.equal(
      phaseRows.every((r) => r.ext === "ext:async-flag"),
      true,
      "Async extension onPercept entries preserve exact ext:async-flag attribution"
    );
    assert.equal(phaseRows.find((r) => r.text === "顺便核对发票抬头")?.mode, "co-speech");
    assert.equal(phaseRows.find((r) => r.text === "顺便记录税号")?.mode, "co-speech");
    assert.equal(phaseRows.find((r) => r.text === "第一步核对报销总额")?.mode, "follow-up");
    assert.equal(phaseRows.find((r) => r.text === "立即按金额降序排列")?.mode, "interrupt");
    assert.equal(phaseRows.find((r) => r.text === "改为按时间升序")?.mode, "interrupt");

    ws.close();
  } finally {
    await gateway.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Out-of-tree .mjs extension resolves @openskydive/* virtual modules and preserves import.meta.{url,dirname,filename} without local node_modules", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "osd-standalone-mjs-"));
  try {
    const cfgPath = path.join(tmpDir, "sidecar.json");
    fs.writeFileSync(cfgPath, JSON.stringify({ greeting: "hello-from-sidecar" }), "utf8");
    const mjsPath = path.join(tmpDir, "standalone-plugin.mjs");
    fs.writeFileSync(
      mjsPath,
      [
        'import fs from "node:fs";',
        'import path from "node:path";',
        'import { fileURLToPath } from "node:url";',
        'import { defineDuplexExtension } from "@openskydive/protocol";',
        'import { DuplexKernelEngine } from "@openskydive/duplex-core";',
        "",
        "const resolvedDir = path.dirname(fileURLToPath(import.meta.url));",
        'const sidecar = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "sidecar.json"), "utf8"));',
        "const realFile = import.meta.filename;",
        "",
        "export default defineDuplexExtension(async (bus) => {",
        '  bus.name("ext:standalone-mjs");',
        "  await Promise.resolve();",
        '  bus.on("percept", (percept) => percept);',
        '  bus.on("before_action", () => undefined);',
        '  bus.registerCommand("sidecar", {',
        '    description: "Verify virtual modules and import.meta paths",',
        "    handler() {",
        "      return JSON.stringify({",
        "        greeting: sidecar.greeting,",
        "        dirMatch: resolvedDir === import.meta.dirname,",
        '        fileEndsWithMjs: typeof realFile === "string" && realFile.endsWith("standalone-plugin.mjs"),',
        '        hasKernelClass: typeof DuplexKernelEngine === "function",',
        "      });",
        "    },",
        "  });",
        "});",
      ].join("\n"),
      "utf8"
    );

    const { extensions, loadedPaths } = await loadDuplexExtensions([mjsPath], {
      autoDiscover: false,
    });
    assert.equal(extensions.length, 1);
    assert.equal(loadedPaths.length, 1);

    const gateway = await startOmniGatewayServer(0, "127.0.0.1", {
      extensionPaths: [mjsPath],
      autoDiscoverExtensions: false,
    });
    try {
      const res = await gateway.executeCommand("/sidecar");
      assert.equal(res.handled, true);
      const parsed = JSON.parse(res.output ?? "{}");
      assert.equal(parsed.greeting, "hello-from-sidecar");
      assert.equal(parsed.dirMatch, true);
      assert.equal(parsed.fileEndsWithMjs, true);
      assert.equal(parsed.hasKernelClass, true);
    } finally {
      await gateway.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("OmniGateway HTTP /api/spans and /api/traces/perfetto export live 4-track Perfetto JSON", async () => {
  const gateway = await startOmniGatewayServer(0, "127.0.0.1", {
    autoDiscoverExtensions: false,
  });
  try {
    // 1. Idle fallback before any WS session connects
    const idlePerfetto = await fetch(`http://127.0.0.1:${gateway.port}/api/traces/perfetto`).then(
      (r) => r.json() as Promise<{ traceEvents: any[] }>
    );
    assert.ok(Array.isArray(idlePerfetto.traceEvents), "Idle gateway returns valid Perfetto traceEvents");

    // 2. Connect a live WS session, emit percept + DSL action + motor_ack + preempt
    const ws = new WebSocket(gateway.url);
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });
    ws.send(
      JSON.stringify({
        type: "session.bootstrap",
        config: {
          provider: "mock",
          coordSpace: "norm1000",
          viewportWidth: 1000,
          viewportHeight: 800,
        },
      })
    );
    await new Promise((r) => setTimeout(r, 30));

    await fetch(`http://127.0.0.1:${gateway.port}/api/dsl`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ dsl: "move 320,240\nclick 320,240\n" }),
    });
    ws.send(
      JSON.stringify({
        type: "computer.command.results",
        batchSeq: 1,
        completedLines: ["move 320,240", "click 320,240"],
        executionMs: 12,
        sleepCreditSavedMs: 150,
      })
    );
    await fetch(`http://127.0.0.1:${gateway.port}/api/preempt`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ reason: "voice_barge_in" }),
    });
    await new Promise((r) => setTimeout(r, 30));

    const spansRes = await fetch(`http://127.0.0.1:${gateway.port}/api/spans`).then(
      (r) => r.json() as Promise<{ ok: boolean; count: number; spans: any[] }>
    );
    assert.equal(spansRes.ok, true);
    assert.ok(spansRes.count >= 3, "Collected impulse, motor_ack, and preempt spans");

    const perfettoRes = await fetch(`http://127.0.0.1:${gateway.port}/api/traces/perfetto`).then(
      (r) => r.json() as Promise<{ traceEvents: any[] }>
    );
    const threadNames = perfettoRes.traceEvents
      .filter((e: any) => e.ph === "M" && e.name === "thread_name")
      .map((e: any) => e.args?.name);
    assert.ok(threadNames.includes("2. Line Impulse (begin -> ready)"));
    assert.ok(threadNames.includes("4. Motor Ack (Actuator)"));
    assert.ok(
      perfettoRes.traceEvents.some((e: any) => e.ph === "i" && String(e.name).startsWith("epoch++ ->")),
      "Perfetto trace contains vertical epoch++ preempt marker"
    );

    ws.close();
  } finally {
    await gateway.close();
  }
});

test("OmniGateway WebSocket Control Plane & ToolReceipt closed loop (`session.command`, `session.verb_mask`, `tool.receipt` confirm cancel)", async () => {
  const gateway = await startOmniGatewayServer(0, "127.0.0.1", {
    autoDiscoverExtensions: false,
  });
  try {
    const events: GatewayToClientEvent[] = [];
    const ws = new WebSocket(gateway.url);
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });
    ws.on("message", (raw) => events.push(JSON.parse(raw.toString())));

    ws.send(
      JSON.stringify({
        type: "session.bootstrap",
        config: {
          provider: "mock",
          coordSpace: "pixel",
          viewportWidth: 1280,
          viewportHeight: 800,
        },
      })
    );
    await new Promise((r) => setTimeout(r, 40));

    // 1. Authenticated WebSocket `/guide strict` command (`session.command` -> `session.command.result`)
    ws.send(JSON.stringify({ type: "session.command", requestId: "req_1", command: "/guide strict" }));
    await new Promise((r) => setTimeout(r, 30));
    const cmdReply = events.find(
      (e) => e.type === "session.command.result" && e.requestId === "req_1"
    );
    assert.ok(cmdReply && cmdReply.type === "session.command.result");
    assert.equal(cmdReply.handled, true);
    assert.match(cmdReply.output ?? "", /STRICT/);

    // 2. Reset verb mask over WebSocket (`session.verb_mask`)
    ws.send(JSON.stringify({ type: "session.verb_mask", requestId: "req_2", verbs: null }));
    await new Promise((r) => setTimeout(r, 30));
    const diagReply = events.find(
      (e) => e.type === "session.diagnostics" && e.requestId === "req_2"
    );
    assert.ok(diagReply && diagReply.type === "session.diagnostics");
    assert.equal((diagReply.diagnostics as any).activeVerbs, null);

    // 3. Emit `confirm` and reject via `tool.receipt` (`review_cancelled` advances causal epoch!)
    const epochBefore = gateway.getDiagnostics().epoch;
    await fetch(`http://127.0.0.1:${gateway.port}/api/dsl`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ dsl: "confirm 3000 640,400 : Delete account\n" }),
    });
    await new Promise((r) => setTimeout(r, 25));
    const confirmCmd = events
      .filter((e): e is Extract<GatewayToClientEvent, { type: "computer.commands" }> => e.type === "computer.commands")
      .flatMap((e) => e.updates)
      .find((u) => u.op === "ready" && u.command?.kind === "confirm");
    assert.ok(confirmCmd);

    ws.send(
      JSON.stringify({
        type: "tool.receipt",
        callId: confirmCmd!.id,
        verb: "confirm",
        status: "review_cancelled",
        reason: "Delete account",
        droppedCount: 1,
      })
    );
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(gateway.getDiagnostics().epoch, epochBefore + 1);

    ws.close();
  } finally {
    await gateway.close();
  }
});

test("OpenSkydive `package.json` Package Manifest discovery (`extensions` + `declarative` + `prompts` + `workflows`) & live `/model` WebSocket switch", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "openskydive-pkg-bundle-"));
  const pkgDir = path.join(tmpDir, ".openskydive", "packages", "audit-suite");
  fs.mkdirSync(path.join(pkgDir, "extensions"), { recursive: true });
  fs.mkdirSync(path.join(pkgDir, "prompts"), { recursive: true });
  fs.mkdirSync(path.join(pkgDir, "workflows"), { recursive: true });

  fs.writeFileSync(
    path.join(pkgDir, "extensions", "suite.ts"),
    `import { defineGatewayExtension } from "@openskydive/omni-gateway";
export default defineGatewayExtension((pi) => {
  pi.name("suite:ext");
  pi.registerProvider("alt-duplex", () => ({
    async connect() {
      return { model: "alt/omni-v2", nativeFullDuplex: true, videoInterleaved: true };
    },
    pushVideoFrame() {},
    pushAudioChunk() {},
    commitAudio() {},
    pushTextTurn() {},
    interrupt() {},
    async close() {},
  }));
});\n`
  );
  fs.writeFileSync(
    path.join(pkgDir, "rules.ext.json"),
    JSON.stringify({
      name: "suite:decl-rules",
      commands: [{ name: "suite_ping", reply: "suite-decl-ok" }],
    })
  );
  fs.writeFileSync(
    path.join(pkgDir, "prompts", "review.md"),
    "Review page accessibility for: $ARGUMENTS"
  );
  fs.writeFileSync(
    path.join(pkgDir, "workflows", "highlight.yaml"),
    `tasks:\n  - name: Highlight CTA\n    flow:\n      - dsl: "box 100,100,300,200 #38bdf8\\n"\n`
  );
  fs.writeFileSync(
    path.join(pkgDir, "package.json"),
    JSON.stringify({
      name: "@demo/audit-suite",
      version: "1.0.0",
      openskydive: {
        extensions: ["./extensions/suite.ts"],
        declarative: ["./rules.ext.json"],
        prompts: ["./prompts/review.md"],
        workflows: ["./workflows/highlight.yaml"],
      },
    })
  );

  const gateway = await startOmniGatewayServer(0, "127.0.0.1", {
    cwd: tmpDir,
    autoDiscoverExtensions: true,
    includeGlobal: false,
  } as any);

  try {
    const diag = gateway.getDiagnostics();
    assert.ok(diag.extensions.includes("suite:ext"));
    assert.ok(diag.extensions.includes("suite:decl-rules"));
    assert.ok(diag.extensions.includes("pkg:@demo/audit-suite"));
    assert.ok(diag.commands.includes("/prompt:review"));
    assert.ok(diag.commands.includes("/workflow:highlight"));

    const declPing = await gateway.executeCommand("/suite_ping");
    assert.equal(declPing.output, "suite-decl-ok");

    // Connect live session on `mock`, trigger `/workflow:highlight` AND live `/model alt-duplex` hot-swap!
    const events: GatewayToClientEvent[] = [];
    const ws = new WebSocket(gateway.url);
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });
    ws.on("message", (raw) => events.push(JSON.parse(raw.toString())));

    ws.send(
      JSON.stringify({
        type: "session.bootstrap",
        config: {
          provider: "mock",
          coordSpace: "pixel",
          viewportWidth: 1280,
          viewportHeight: 800,
        },
      })
    );
    await new Promise((r) => setTimeout(r, 40));

    const wfRes = await gateway.executeCommand("/workflow:highlight");
    assert.equal(wfRes.handled, true);
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(
      events.some(
        (e) =>
          e.type === "computer.commands" &&
          e.updates.some((u) => u.op === "ready" && u.command?.kind === "box")
      ),
      "Workflow command emitted Skydive DSL box onto live session"
    );

    const switchRes = await gateway.executeCommand("/model alt-duplex");
    assert.equal(switchRes.handled, true);
    assert.match(switchRes.output ?? "", /alt\/omni-v2/);
    assert.equal(gateway.getDiagnostics().model.model, "alt/omni-v2");
    await new Promise((r) => setTimeout(r, 25));
    assert.ok(
      events.some((e) => e.type === "session.created" && e.model === "alt/omni-v2"),
      "Mid-session /model hot-swapped live adapter to alt/omni-v2 without dropping session"
    );

    ws.close();
  } finally {
    await gateway.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});






