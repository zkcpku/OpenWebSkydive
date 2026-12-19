import assert from "node:assert/strict";
import test from "node:test";
import {
  CascadedDuplexProvider,
  EventStream,
  GeminiLiveProvider,
  VllmOmniProvider,
  WS_READY_STATE_OPEN,
  createStreamProvider,
  listStreamProviders,
  registerStreamProvider,
  unregisterStreamProvider,
  type DuplexStreamEvent,
  type IsomorphicWebSocketFactory,
} from "../src/index.js";

function makeSseResponse(deltas: string[], status = 200): Response {
  if (status !== 200) {
    return new Response("model_busy: capacity saturated", { status });
  }
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const d of deltas) {
        controller.enqueue(
          encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: d } }] })}\n\n`)
        );
      }
      controller.enqueue(encoder.encode("data: [DONE]\n\n"));
      controller.close();
    },
  });
  return new Response(body, {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  });
}

test("EventStream enforces producer-consumer decoupling and terminal closing", async () => {
  const stream = new EventStream<{ type: string; n: number }, number>(
    (evt) => evt.type === "done",
    (evt) => evt.n * 10
  );
  stream.push({ type: "step", n: 1 });
  stream.push({ type: "step", n: 2 });
  stream.push({ type: "done", n: 3 });
  stream.push({ type: "ignored_after_done", n: 99 });

  const seen: number[] = [];
  for await (const item of stream) {
    seen.push(item.n);
  }
  assert.deepEqual(seen, [1, 2, 3]);
  assert.equal(await stream.result(), 30);
});

test("CascadedDuplexProvider preserves 100% KV-cache historical prefix while rotating ephemeralTail & resetting windows", async () => {
  const capturedBodies: Array<Record<string, any>> = [];
  let turnIndex = 0;

  const provider = new CascadedDuplexProvider({
    fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
      capturedBodies.push(JSON.parse(String(init?.body ?? "{}")));
      turnIndex += 1;
      return makeSseResponse([`move ${turnIndex * 100},200\n`, `click ${turnIndex * 100},200\n`]);
    }) as typeof fetch,
  });

  const deltas: string[] = [];
  let completedTurns = 0;
  let resetAckedWindow = -1;

  await provider.connect(
    {
      provider: "cascaded-sse",
      endpoint: "http://127.0.0.1:18080/v1/chat/completions",
      model: "gpt-6.1-terra",
      reasoningEffort: "none",
      strictGrammar: true,
    },
    "SYSTEM_BASE_PROMPT",
    {
      onTokenDelta: (d) => deltas.push(d),
      onUserTranscriptDelta: () => {},
      onTurnCompleted: () => {
        completedTurns += 1;
      },
      onWindowResetAck: (wid) => {
        resetAckedWindow = wid;
      },
      onError: (c, m) => {
        throw new Error(`${c}: ${m}`);
      },
    },
    "root ::= line+"
  );

  provider.pushVideoFrame({
    frameSeq: 1,
    captureTs: 1001,
    tabGeneration: 1,
    width: 1280,
    height: 800,
    jpegBase64: "FRAME_1_B64",
    fingerprint: 111,
  });

  provider.pushTurn({
    role: "user",
    cleanText: "Fill the invoice title",
    ephemeralTail: "Monotonic time: 1.000\nRound-trip time: 0.032\nConfirmed commands: (none)",
  });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(completedTurns, 1);

  // Turn 2: ephemeralTail changes completely (new monotonic clock, new RTT, new Confirmed commands),
  // yet Turn 1 inside `messages[1]` MUST stay 100% free of Turn 1's ephemeralTail!
  provider.pushVideoFrame({
    frameSeq: 2,
    captureTs: 2050,
    tabGeneration: 1,
    width: 1280,
    height: 800,
    jpegBase64: "FRAME_2_B64",
    fingerprint: 222,
  });
  provider.pushTurn({
    role: "user",
    cleanText: "Now click Submit",
    ephemeralTail:
      "Monotonic time: 2.050\nRound-trip time: 0.028\nConfirmed commands:\n#1 move 100,200\n#2 click 100,200",
  });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(completedTurns, 2);

  const req2Messages = capturedBodies[1].messages;
  assert.equal(req2Messages[0].content, "SYSTEM_BASE_PROMPT");
  const historicalUserTurn1Text = req2Messages[1].content[0].text as string;
  assert.equal(historicalUserTurn1Text, "User: Fill the invoice title");
  assert.equal(
    historicalUserTurn1Text.includes("Monotonic time"),
    false,
    "Historical prefix must NEVER be polluted by transient PromptMetadata"
  );

  const liveTailText = req2Messages[3].content[0].text as string;
  assert.ok(liveTailText.includes("Confirmed commands:\n#1 move 100,200"));
  assert.ok(liveTailText.includes("User: Now click Submit"));

  // True `/compact` window rotation via `resetWindow`
  provider.resetWindow({
    windowId: 2,
    carriedSummary: "Invoice title filled and submitted",
    stateDigest: "v1/notes.md (rev 1)",
    warmupFrame: {
      frameSeq: 3,
      captureTs: 3000,
      tabGeneration: 1,
      width: 1280,
      height: 800,
      jpegBase64: "WARMUP_FRAME_3",
      fingerprint: 333,
    },
  });
  assert.equal(resetAckedWindow, 2);
  const snap = provider.getHistorySnapshot();
  assert.equal(snap.length, 2);
  assert.ok(snap[0].cleanText.includes("[Window #2 Carried Summary]: Invoice title filled"));
  assert.equal(snap[0].frame?.jpegBase64, "WARMUP_FRAME_3");

  await provider.close();
});

test("CascadedDuplexProvider coalesces intermediate frames during post-click quiet period and reports 429 in-band", async () => {
  const seenFrames: string[] = [];
  let returnBusy = false;

  const provider = new CascadedDuplexProvider({
    pullEphemeralTail: (f) => `FrameSeq=${f?.frameSeq}`,
    fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
      if (returnBusy) return makeSseResponse([], 429);
      const body = JSON.parse(String(init?.body ?? "{}"));
      const lastMsg = body.messages[body.messages.length - 1];
      const imgPart = lastMsg.content.find((p: any) => p.type === "image_url");
      seenFrames.push(imgPart?.image_url?.url ?? "");
      return makeSseResponse(["idle\n"]);
    }) as typeof fetch,
  });

  const errors: DuplexStreamEvent[] = [];
  await provider.connect(
    {
      provider: "cascaded-sse",
      autoFrameLoopMs: 20,
      clickQuietPeriodMs: 80,
    },
    "SYS",
    {
      onTokenDelta: () => {},
      onUserTranscriptDelta: () => {},
      onTurnCompleted: () => {},
      onError: (code, message, meta) => {
        errors.push({
          type: "error",
          code,
          message,
          suggestFallbackSpeed: meta?.suggestFallbackSpeed,
        });
      },
    }
  );

  // Trigger post-click quiet period (`80ms`) and push 3 rapid intermediate animation frames:
  provider.notifyActuation("click", 80);
  provider.pushVideoFrame({
    frameSeq: 10,
    captureTs: 10,
    tabGeneration: 1,
    width: 800,
    height: 600,
    jpegBase64: "MID_ANIM_10",
    fingerprint: 10,
  });
  provider.pushVideoFrame({
    frameSeq: 11,
    captureTs: 25,
    tabGeneration: 1,
    width: 800,
    height: 600,
    jpegBase64: "MID_ANIM_11",
    fingerprint: 11,
  });
  provider.pushVideoFrame({
    frameSeq: 12,
    captureTs: 40,
    tabGeneration: 1,
    width: 800,
    height: 600,
    jpegBase64: "SETTLED_12",
    fingerprint: 12,
  });

  await new Promise((r) => setTimeout(r, 130));
  assert.deepEqual(
    seenFrames,
    ["data:image/jpeg;base64,SETTLED_12"],
    "Intermediate frames 10 & 11 were coalesced during post-click settle window; only frame 12 was sent"
  );

  // Verify 429 surfaces in-band with `suggestFallbackSpeed: true` without throwing
  returnBusy = true;
  provider.pushTurn({ role: "user", cleanText: "Test busy fallback" });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(errors.length, 1);
  assert.equal(errors[0].type === "error" && errors[0].suggestFallbackSpeed, true);

  await provider.close();
});

test("Isomorphic VllmOmniProvider & GeminiLiveProvider share unified WS transport with 4-msg barge-in and delta instruction sync", async () => {
  const sentVllm: Array<Record<string, any>> = [];
  const fakeVllmFactory: IsomorphicWebSocketFactory = (_url, opts) => {
    queueMicrotask(() => {
      opts.onOpen();
      opts.onMessage(
        JSON.stringify({
          type: "session.created",
          session: {
            model: "openbmb/MiniCPM-o-4_5",
            capabilities: { supports_barge_in: true, optional_input_modalities: ["text"] },
          },
        })
      );
    });
    return {
      readyState: WS_READY_STATE_OPEN,
      bufferedAmount: 0,
      send: (raw) => sentVllm.push(JSON.parse(raw)),
      close: () => opts.onClose(1000, "ok"),
    };
  };

  const vllm = new VllmOmniProvider({ webSocketFactory: fakeVllmFactory });
  await vllm.connect({ provider: "vllm-omni-duplex" }, "SYS", {
    onTokenDelta: () => {},
    onUserTranscriptDelta: () => {},
    onTurnCompleted: () => {},
    onError: () => {},
  });
  vllm.interrupt("user_barge_in");
  const interruptTypes = sentVllm.slice(-4).map((m) => m.type);
  assert.deepEqual(interruptTypes, [
    "barge_in",
    "response.cancel",
    "output_audio_buffer.clear",
    "input_audio_buffer.clear",
  ]);
  await vllm.close();

  const sentGemini: Array<Record<string, any>> = [];
  const fakeGeminiFactory: IsomorphicWebSocketFactory = (_url, opts) => {
    queueMicrotask(() => {
      opts.onOpen();
      opts.onMessage(JSON.stringify({ setupComplete: {} }));
    });
    return {
      readyState: WS_READY_STATE_OPEN,
      bufferedAmount: 0,
      send: (raw) => sentGemini.push(JSON.parse(raw)),
      close: () => opts.onClose(1000, "ok"),
    };
  };

  const gemini = new GeminiLiveProvider({ webSocketFactory: fakeGeminiFactory });
  await gemini.connect({ provider: "gemini-live", apiKey: "test-key" }, "HUGE_5KB_PROMPT", {
    onTokenDelta: () => {},
    onUserTranscriptDelta: () => {},
    onTurnCompleted: () => {},
    onError: () => {},
  });
  gemini.updateSessionInstructions({
    fullPrompt: "HUGE_5KB_PROMPT_UPDATED",
    deltaNotice: "[Active verbs updated: +cite, +tag]",
  });
  const deltaMsg = sentGemini[sentGemini.length - 1];
  assert.equal(
    deltaMsg.clientContent.turns[0].parts[0].text,
    "[Active verbs updated: +cite, +tag]",
    "Gemini Live received compact 1-line deltaNotice instead of full 5KB prompt spam"
  );
  await gemini.close();
});

test("Isomorphic StreamProviderRegistry (`registerStreamProvider` / `createStreamProvider`) works across direct & gateway names", async () => {
  registerStreamProvider("custom-webrtc-omni", (env) => ({
    async connect() {
      const tail = env?.pullEphemeralTail?.(null) ?? "none";
      return {
        model: `webrtc:${tail}`,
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

  try {
    assert.ok(listStreamProviders().includes("custom-webrtc-omni"));
    const directPort = createStreamProvider("direct-custom-webrtc-omni", {
      pullEphemeralTail: () => "ok-tail",
    });
    const res = await directPort.connect({ provider: "custom-webrtc-omni" }, "SYS", {
      onTokenDelta: () => {},
      onUserTranscriptDelta: () => {},
      onTurnCompleted: () => {},
      onError: () => {},
    });
    assert.equal(res.model, "webrtc:ok-tail");
  } finally {
    assert.equal(unregisterStreamProvider("custom-webrtc-omni"), true);
    assert.ok(!listStreamProviders().includes("custom-webrtc-omni"));
  }
});
