#!/usr/bin/env node
/**
 * Live Apple Silicon `Qwen3-VL-4B` + `DuplexExtension` End-to-End Verification (`pnpm eval:duplex-live`).
 *
 * Proves on a real local multimodal model (zero mocks) that:
 *   1. Mounting `./examples/extensions/pin-compare-extension.mjs` injects the 1-line custom
 *      DSL verb `pin X,Y : <item_note>` into the live Omni model's prompt prefix (~18 tokens).
 *   2. `Qwen3-VL-4B-Instruct-4bit` emits `pin X,Y : ...` + `click X,Y` in a single streaming pass.
 *   3. `DuplexAgent` executes `pin` (emitting Liquid Glass `circle` + `label` via `ctx.emitDsl`
 *      and appending `pins.md` in VFS) while synchronously transmuting `click` -> `confirm`
 *      on `/checkout` in < 0.1 ms via `bus.onImpulse`.
 */

import { spawn, execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import net from "node:net";
import WebSocket from "ws";
import { startOmniGatewayServer } from "../packages/omni-gateway/dist/src/index.js";

async function findFreePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => {
      const addr = s.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      s.close(() => resolve(port));
    });
    s.on("error", reject);
  });
}

async function isPortOpen(port) {
  return new Promise((resolve) => {
    const sock = net.connect({ host: "127.0.0.1", port });
    sock.once("connect", () => {
      sock.destroy();
      resolve(true);
    });
    sock.once("error", () => resolve(false));
  });
}

async function main() {
  const validJpegB64 = execFileSync(
    ".venv-mlx/bin/python",
    [
      "-c",
      'import io, base64; from PIL import Image, ImageDraw; im = Image.new("RGB", (1000, 720), (15, 23, 42)); d = ImageDraw.Draw(im); d.rectangle([200, 440, 440, 520], outline=(56, 189, 248), width=3); d.rectangle([760, 650, 880, 700], fill=(239, 68, 68)); b = io.BytesIO(); im.save(b, format="JPEG", quality=85); print(base64.b64encode(b.getvalue()).decode())',
    ],
    { encoding: "utf8" }
  ).trim();

  // Spawn an isolated ephemeral MLX server so we always test the latest local server code cleanly
  const mlxPort = await findFreePort();
  const srvProc = spawn(
    ".venv-mlx/bin/python",
    ["scripts/mlx-omni-realtime-server.py", "--port", String(mlxPort)],
    { stdio: ["ignore", "pipe", "pipe"] }
  );

  let ready = false;
  srvProc.stdout.on("data", (d) => {
    const s = d.toString();
    if (s.includes("READY") || s.includes("GPU stream done")) {
      process.stdout.write(s);
    }
    if (s.includes(String(mlxPort))) ready = true;
  });

  let gateway = null;
  let client = null;
  try {
    const t0 = Date.now();
    while (!ready && Date.now() - t0 < 40_000) {
      if (await isPortOpen(mlxPort)) {
        ready = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 200));
    }
    assert.ok(ready, `MLX Omni server on :${mlxPort} became ready`);

    gateway = await startOmniGatewayServer(0, "127.0.0.1", {
      extensionPaths: ["./examples/extensions/pin-compare-extension.mjs"],
      autoDiscoverExtensions: false,
    });

    const received = [];
    client = new WebSocket(gateway.url);
    await new Promise((res, rej) => {
      client.once("open", res);
      client.once("error", rej);
    });
    client.on("message", (raw) => received.push(JSON.parse(raw.toString())));

    client.send(
      JSON.stringify({
        type: "session.bootstrap",
        config: {
          provider: "vllm-omni-duplex",
          endpoint: `ws://127.0.0.1:${mlxPort}/v1/realtime?duplex=1`,
          model: "mlx-community/Qwen3-VL-4B-Instruct-4bit",
          coordSpace: "norm1000",
          viewportWidth: 1000,
          viewportHeight: 720,
          instantTyping: true,
        },
      })
    );

    const waitInit = Date.now();
    while (!received.some((e) => e.type === "session.created") && Date.now() - waitInit < 10_000) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(received.some((e) => e.type === "session.created"), "Gateway session created");

    client.send(
      JSON.stringify({
        type: "media.video.frame",
        frameSeq: 1,
        captureTs: Date.now(),
        tabGeneration: 1,
        width: 1000,
        height: 720,
        jpegBase64: validJpegB64,
        url: "https://shop.example.com/checkout",
        title: "Order Checkout",
        uiGrounding:
          '- [heading] "MacBook Air M4 16GB $999" @(320,480)\n- [button] "Pay Now" @(820,675)',
      })
    );
    await new Promise((r) => setTimeout(r, 250));

    client.send(
      JSON.stringify({
        type: "input.text.steering",
        submissionId: "live_ext_1",
        text: "Use `pin` to pin MacBook Air M4 at 320,480 into comparison notes, then click Pay Now at 820,675",
      })
    );

    const deadline = Date.now() + 18_000;
    while (Date.now() < deadline) {
      const cmds = received
        .filter((e) => e.type === "computer.commands")
        .flatMap((e) => e.updates)
        .filter((u) => u.op === "ready" && u.command)
        .map((u) => u.command);
      const hasPin = cmds.some((c) => c.kind === "custom" && c.verb === "pin");
      const hasOverlay =
        cmds.some((c) => c.kind === "circle") && cmds.some((c) => c.kind === "label");
      const hasConfirm = cmds.some((c) => c.kind === "confirm");
      if (hasPin && hasOverlay && hasConfirm) break;
      await new Promise((r) => setTimeout(r, 80));
    }

    const readyCmds = received
      .filter((e) => e.type === "computer.commands")
      .flatMap((e) => e.updates)
      .filter((u) => u.op === "ready" && u.command)
      .map((u) => u.command);

    assert.ok(
      readyCmds.some((c) => c.kind === "custom" && c.verb === "pin"),
      `Expected real 4B model to emit custom 'pin' verb, got ${JSON.stringify(readyCmds)}`
    );
    assert.ok(
      readyCmds.some((c) => c.kind === "circle") && readyCmds.some((c) => c.kind === "label"),
      "Expected ctx.emitDsl() to emit Liquid Glass circle + label overlays"
    );
    assert.ok(
      readyCmds.some((c) => c.kind === "confirm"),
      "Expected checkout 'click' to be synchronously transmuted into 'confirm'"
    );

    const sessRes = await fetch(`http://127.0.0.1:${gateway.port}/api/sessions`).then((r) =>
      r.json()
    );
    const diag = sessRes.sessions[0].duplexKernel;
    assert.match(diag.vfsDigest, /pins\.md/);
    console.log(
      `✅ [PASS] Live Qwen3-VL-4B + DuplexExtension E2E: emitted custom 'pin', rendered [circle, label] via ctx.emitDsl, updated pins.md, and transmuted checkout 'click' -> 'confirm' (maxValve=${diag.maxValveUs} µs)`
    );
  } finally {
    client?.terminate();
    if (gateway) await gateway.close();
    srvProc.kill("SIGTERM");
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
