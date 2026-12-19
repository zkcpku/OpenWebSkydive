import http from "node:http";
import { WebSocketServer } from "ws";
import {
  DuplexAgent,
  createHostDuplexExtensions,
  formatPerfettoTraceJson,
  type AVASTimingSnapshot,
  type AsyncDuplexExtension,
  type ClientToGatewayEvent,
  type DuplexDiagnostics,
  type DuplexExtension,
  type DuplexExtensionAPI,
  type DuplexFlagValue,
  type DuplexSpanRecord,
} from "@openskydive/protocol";
import { listStreamProviders, resolveStreamProvider } from "@openskydive/stream";
import { loadDuplexExtensions, type ExtensionLoadError } from "./extension-loader.js";
import type { OmniProviderFactory } from "./providers.js";
import { SkydiveGatewaySession } from "./session.js";

export interface GatewayExtensionAPI extends DuplexExtensionAPI {
  registerProvider: (name: string, factory: OmniProviderFactory) => void;
  unregisterProvider: (name: string) => boolean;
  listProviders: () => string[];
}

export function defineGatewayExtension(
  ext: (pi: GatewayExtensionAPI) => void | (() => void) | Promise<void | (() => void)>
): DuplexExtension {
  return ext as unknown as DuplexExtension;
}

export interface BridgeSessionSummary {
  sessionId: string;
  provider: string;
  url: string;
  title: string;
  viewport: { width: number; height: number };
  cssViewport?: { width: number; height: number };
  windowId: number;
  windowUsedPercent: number;
  timing: AVASTimingSnapshot;
  duplexKernel?: DuplexDiagnostics;
}

export interface StartOmniGatewayOptions {
  extensions?: ReadonlyArray<DuplexExtension | AsyncDuplexExtension>;
  extensionPaths?: string[];
  autoDiscoverExtensions?: boolean;
  providers?: Record<string, OmniProviderFactory>;
  flags?: Record<string, DuplexFlagValue>;
  cwd?: string;
}

export interface GatewayServerHandle {
  port: number;
  url: string;
  loadedExtensionPaths: () => string[];
  extensionLoadErrors: () => ExtensionLoadError[];
  registerProvider: (name: string, factory: OmniProviderFactory) => void;
  unregisterProvider: (name: string) => boolean;
  listProviders: () => string[];
  reloadExtensions: (
    extraExtensions?: ReadonlyArray<DuplexExtension | AsyncDuplexExtension>
  ) => Promise<{
    loadedPaths: string[];
    loadErrors: ExtensionLoadError[];
    updatedSessions: number;
  }>;
  setActiveVerbs: (verbs: readonly string[] | null, sessionId?: string) => DuplexDiagnostics;
  setFlag: (name: string, value: DuplexFlagValue, sessionId?: string) => DuplexDiagnostics;
  getDiagnostics: (sessionId?: string) => DuplexDiagnostics;
  getSpans: (sessionId?: string) => readonly DuplexSpanRecord[];
  exportPerfettoTraceJson: (sessionId?: string) => string;
  listSessions: () => BridgeSessionSummary[];
  dispatchDsl: (dslScript: string, sessionId?: string) => { sessionId: string; readyCount: number };
  dispatchDslAndWait: (
    dslScript: string,
    sessionId?: string,
    timeoutMs?: number
  ) => Promise<{ completedLines: string[]; executionMs: number; sleepCreditSavedMs: number }>;
  inspectAXTree: (
    sessionId?: string,
    timeoutMs?: number
  ) => Promise<{ diffMarkdown: string; nodeCount: number }>;
  submitPrompt: (text: string, sessionId?: string) => Promise<{ sessionId: string }>;
  steer: (
    text: string,
    sessionId?: string
  ) => Promise<{ sessionId: string; epoch: number }>;
  coSpeak: (
    text: string,
    sessionId?: string
  ) => { sessionId: string; accepted: boolean; epoch: number };
  followUp: (
    text: string,
    sessionId?: string
  ) => { sessionId: string; queued: boolean; epoch: number };
  executeCommand: (
    command: string,
    sessionId?: string
  ) => Promise<{ sessionId: string; handled: boolean; name: string; output?: string }>;
  preempt: (reason?: string, sessionId?: string) => boolean;
  close: () => Promise<void>;
}

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, any>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > 1024 * 1024) throw new Error("Payload too large");
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  return raw ? JSON.parse(raw) : {};
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  });
  res.end(JSON.stringify(payload));
}

export async function startOmniGatewayServer(
  port = 8787,
  host = "127.0.0.1",
  options: StartOmniGatewayOptions = {}
): Promise<GatewayServerHandle> {
  const sessions = new Map<string, SkydiveGatewaySession>();
  const requiredToken = process.env.OPENSKYDIVE_BRIDGE_TOKEN?.trim();
  const sdkProviders = new Map<string, OmniProviderFactory>();
  const extensionProviders = new Map<string, OmniProviderFactory>();
  if (options.providers) {
    for (const [k, fn] of Object.entries(options.providers)) {
      const clean = k.trim().toLowerCase();
      if (clean && typeof fn === "function") sdkProviders.set(clean, fn);
    }
  }

  const listProviders = (): string[] => {
    const merged = new Set<string>(listStreamProviders());
    for (const k of extensionProviders.keys()) merged.add(k);
    for (const k of sdkProviders.keys()) merged.add(k);
    return [...merged];
  };

  const resolveProvider = (kind: string): OmniProviderFactory | undefined => {
    const clean = kind.trim().toLowerCase();
    return (
      sdkProviders.get(clean) ??
      extensionProviders.get(clean) ??
      resolveStreamProvider(clean)
    );
  };

  const extensionHostBindings = {
    registerProvider: (name: string, factory: OmniProviderFactory) => {
      const clean = name.trim().toLowerCase();
      if (!clean || /\s/.test(clean)) {
        throw new Error(`Invalid Omni provider "${name}": provider name must be a single token.`);
      }
      extensionProviders.set(clean, factory);
    },
    unregisterProvider: (name: string) => extensionProviders.delete(name.trim().toLowerCase()),
    listProviders,
  };

  const activeFlags: Record<string, DuplexFlagValue> = {};
  if (options.flags) {
    for (const [rawKey, val] of Object.entries(options.flags)) {
      const clean = rawKey.trim().replace(/^--+/, "").toLowerCase();
      if (clean && (typeof val === "boolean" || typeof val === "string")) {
        activeFlags[clean] = val;
      }
    }
  }

  const initialLoaded = await loadDuplexExtensions(options.extensionPaths ?? [], {
    cwd: options.cwd,
    autoDiscover: options.autoDiscoverExtensions,
    cacheBust: false,
    flags: activeFlags,
  });
  let activeLoadedPaths = initialLoaded.loadedPaths;
  let activeLoadErrors = initialLoaded.loadErrors;
  let activeExtensions: Array<DuplexExtension | AsyncDuplexExtension> = [
    ...(options.extensions ?? []),
    ...initialLoaded.extensions,
  ];

  const headlessSpans: DuplexSpanRecord[] = [];
  const buildHeadlessExtensionSet = (
    userExts: ReadonlyArray<DuplexExtension | AsyncDuplexExtension>
  ) =>
    createHostDuplexExtensions({
      relayName: "gateway:headless-relay",
      onSpan: (span) => {
        headlessSpans.push(span);
        if (headlessSpans.length > 512) headlessSpans.shift();
      },
      userExtensions: userExts,
    });

  const headlessKernel = new DuplexAgent({
    flags: activeFlags,
    extensionHostBindings,
  });
  await headlessKernel.reloadExtensionsAsync(buildHeadlessExtensionSet(activeExtensions));

  const reloadAllExtensions = async (
    extraExtensions?: ReadonlyArray<DuplexExtension | AsyncDuplexExtension>
  ) => {
    const reloaded = await loadDuplexExtensions(options.extensionPaths ?? [], {
      cwd: options.cwd,
      autoDiscover: options.autoDiscoverExtensions,
      cacheBust: true,
      flags: activeFlags,
    });
    activeLoadedPaths = reloaded.loadedPaths;
    activeLoadErrors = reloaded.loadErrors;
    activeExtensions = [
      ...(extraExtensions ?? options.extensions ?? []),
      ...reloaded.extensions,
    ];
    extensionProviders.clear();
    await headlessKernel.reloadExtensionsAsync(buildHeadlessExtensionSet(activeExtensions));
    await Promise.all(
      Array.from(sessions.values()).map((session) =>
        session.reloadExtensionsAsync(activeExtensions)
      )
    );
    return {
      loadedPaths: activeLoadedPaths,
      loadErrors: activeLoadErrors,
      updatedSessions: sessions.size,
    };
  };

  const resolveSession = (explicitId?: string): SkydiveGatewaySession => {
    if (explicitId) {
      const found = sessions.get(explicitId);
      if (!found) throw new Error(`Bridge session not found: ${explicitId}`);
      return found;
    }
    const all = Array.from(sessions.values());
    if (all.length === 0) {
      throw new Error(
        "No Chrome Extension tab connected to Gateway Bridge. Open SidePanel -> Gateway Bridge -> Connect."
      );
    }
    return all[all.length - 1];
  };

  const runGatewayCommand = async (
    rawCommand: string,
    explicitSessionId?: string
  ): Promise<{ sessionId: string; handled: boolean; name: string; output?: string }> => {
    const hasTarget = Boolean(explicitSessionId) || sessions.size > 0;
    const targetSession = hasTarget ? resolveSession(explicitSessionId) : null;
    const out = targetSession
      ? await targetSession.executeCommand(rawCommand)
      : await headlessKernel.executeCommand(rawCommand);
    const sessionId = targetSession ? targetSession.id : "headless";
    if (out.handled) {
      return { sessionId, ...out };
    }
    const cmdToken =
      rawCommand.trim().replace(/^\/+/, "").split(/\s+/)[0]?.toLowerCase() ?? "";
    if (cmdToken === "reload") {
      const r = await reloadAllExtensions();
      const names = (
        targetSession ? targetSession.getDiagnostics() : headlessKernel.diagnostics()
      ).extensions;
      return {
        sessionId,
        handled: true,
        name: "reload",
        output: `Reloaded [${names.join(", ")}] (${r.loadedPaths.length} file(s), ${r.updatedSessions} active session(s))`,
      };
    }
    return { sessionId, ...out };
  };

  const httpServer = http.createServer(async (req, res) => {
    if (req.method === "OPTIONS") {
      sendJson(res, 204, {});
      return;
    }

    const reqUrl = new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`);

    if (reqUrl.pathname === "/health") {
      sendJson(res, 200, {
        ok: true,
        service: "openskydive-omni-gateway",
        protocol: "openskydive-v2",
        paradigm: "full-duplex-bus",
        connectedSessions: sessions.size,
        loadedExtensions: activeLoadedPaths,
        extensionLoadErrors: activeLoadErrors,
        providers: listProviders(),
      });
      return;
    }

    if (reqUrl.pathname.startsWith("/api/")) {
      if (requiredToken) {
        const auth = req.headers.authorization ?? "";
        if (auth !== `Bearer ${requiredToken}`) {
          sendJson(res, 401, {
            ok: false,
            error: "Unauthorized: invalid OPENSKYDIVE_BRIDGE_TOKEN",
          });
          return;
        }
      }

      try {
        if (req.method === "GET" && reqUrl.pathname === "/api/sessions") {
          const sessionList = Array.from(sessions.values());
          await Promise.all(sessionList.map((s) => s.ready()));
          sendJson(res, 200, {
            ok: true,
            sessions: sessionList.map((s) => s.getSummary()),
          });
          return;
        }

        if (req.method === "GET" && reqUrl.pathname === "/api/extensions") {
          const latestSession =
            sessions.size > 0
              ? Array.from(sessions.values())[sessions.size - 1]
              : null;
          if (latestSession) await latestSession.ready();
          const activeDiag = latestSession
            ? latestSession.getDiagnostics()
            : headlessKernel.diagnostics();
          sendJson(res, 200, {
            ok: true,
            loadedPaths: [...activeLoadedPaths],
            loadErrors: [...activeLoadErrors],
            loadedExtensions: activeDiag.extensions,
            commands: activeDiag.commands,
            shortcuts: activeDiag.shortcuts,
            flags: activeDiag.flags,
            flagConflicts: activeDiag.flagConflicts,
            customVerbs: activeDiag.customVerbs,
            verbConflicts: activeDiag.verbConflicts,
            activeVerbs: activeDiag.activeVerbs,
            statuses: activeDiag.statuses,
            widgets: activeDiag.widgets,
            model: activeDiag.model,
            entryCount: activeDiag.entryCount,
            motorBatchesAcked: activeDiag.motorBatchesAcked,
            inFlightVerbs: activeDiag.inFlightVerbs,
            followUpQueued: activeDiag.followUpQueued,
            quiescent: activeDiag.quiescent,
            providers: listProviders(),
            activeSessions: sessions.size,
          });
          return;
        }

        if (req.method === "POST" && reqUrl.pathname === "/api/verbs") {
          const body = await readJsonBody(req);
          const nextVerbs: string[] | null =
            body.verbs === null
              ? null
              : Array.isArray(body.verbs)
                ? body.verbs.map((v: unknown) => String(v).trim()).filter(Boolean)
                : (() => {
                    throw new Error("Expected 'verbs' to be string[] or null");
                  })();
          const hasTarget = Boolean(body.sessionId) || sessions.size > 0;
          const targetSession = hasTarget ? resolveSession(body.sessionId) : null;
          if (targetSession) await targetSession.ready();
          if (!body.sessionId) {
            headlessKernel.setActiveVerbs(nextVerbs);
          }
          const diag = targetSession
            ? targetSession.setActiveVerbs(nextVerbs)
            : headlessKernel.diagnostics();
          sendJson(res, 200, {
            ok: true,
            sessionId: targetSession ? targetSession.id : "headless",
            activeVerbs: diag.activeVerbs,
            customVerbs: diag.customVerbs,
          });
          return;
        }

        if (req.method === "POST" && reqUrl.pathname === "/api/extensions/reload") {
          const out = await reloadAllExtensions();
          sendJson(res, 200, {
            ok: true,
            ...out,
            loadedExtensions: headlessKernel.diagnostics().extensions,
            reloadedSessions: out.updatedSessions,
          });
          return;
        }

        if (req.method === "POST" && reqUrl.pathname === "/api/commands") {
          const body = await readJsonBody(req);
          if (typeof body.command !== "string" || !body.command.trim()) {
            sendJson(res, 400, { ok: false, error: "Missing non-empty 'command' string" });
            return;
          }
          const cmdOut = await runGatewayCommand(body.command, body.sessionId);
          sendJson(res, 200, { ok: true, ...cmdOut });
          return;
        }

        if (req.method === "POST" && reqUrl.pathname === "/api/dsl") {
          const body = await readJsonBody(req);
          if (typeof body.dsl !== "string" || !body.dsl.trim()) {
            sendJson(res, 400, { ok: false, error: "Missing non-empty 'dsl' string" });
            return;
          }
          const target = resolveSession(body.sessionId);
          await target.ready();
          const readyCount = target.dispatchExternalDsl(body.dsl);
          sendJson(res, 200, { ok: true, sessionId: target.id, readyCount });
          return;
        }

        if (
          req.method === "POST" &&
          (reqUrl.pathname === "/api/prompt" || reqUrl.pathname === "/api/steer")
        ) {
          const body = await readJsonBody(req);
          if (typeof body.text !== "string" || !body.text.trim()) {
            sendJson(res, 400, { ok: false, error: "Missing non-empty 'text' string" });
            return;
          }
          const target = resolveSession(body.sessionId);
          await target.submitExternalPrompt(body.text);
          sendJson(res, 200, {
            ok: true,
            sessionId: target.id,
            epoch: target.getDiagnostics().epoch,
          });
          return;
        }

        if (req.method === "POST" && reqUrl.pathname === "/api/followup") {
          const body = await readJsonBody(req);
          if (typeof body.text !== "string" || !body.text.trim()) {
            sendJson(res, 400, { ok: false, error: "Missing non-empty 'text' string" });
            return;
          }
          const target = resolveSession(body.sessionId);
          await target.ready();
          const out = target.followUpExternal(body.text);
          sendJson(res, 200, { ok: true, sessionId: target.id, ...out });
          return;
        }

        if (req.method === "POST" && reqUrl.pathname === "/api/cospeak") {
          const body = await readJsonBody(req);
          if (typeof body.text !== "string" || !body.text.trim()) {
            sendJson(res, 400, { ok: false, error: "Missing non-empty `text` string" });
            return;
          }
          const target = resolveSession(body.sessionId);
          await target.ready();
          const out = target.coSpeakExternal(body.text);
          sendJson(res, 200, { ok: true, sessionId: target.id, ...out });
          return;
        }

        if (req.method === "POST" && reqUrl.pathname === "/api/inspect") {
          const body = await readJsonBody(req);
          const target = resolveSession(body.sessionId);
          const result = await target.inspectExternalAXTree(body.timeoutMs);
          sendJson(res, 200, { ok: true, sessionId: target.id, ...result });
          return;
        }

        if (req.method === "GET" && reqUrl.pathname === "/api/spans") {
          const explicitSessionId = reqUrl.searchParams.get("sessionId") ?? undefined;
          const hasTarget = Boolean(explicitSessionId) || sessions.size > 0;
          const target = hasTarget ? resolveSession(explicitSessionId) : null;
          if (target) await target.ready();
          const spans = target ? target.getSpans() : [...headlessSpans];
          sendJson(res, 200, {
            ok: true,
            sessionId: target ? target.id : "headless",
            count: spans.length,
            spans,
          });
          return;
        }

        if (req.method === "GET" && reqUrl.pathname === "/api/traces/perfetto") {
          const explicitSessionId = reqUrl.searchParams.get("sessionId") ?? undefined;
          const hasTarget = Boolean(explicitSessionId) || sessions.size > 0;
          const target = hasTarget ? resolveSession(explicitSessionId) : null;
          if (target) await target.ready();
          const rawJson = target
            ? target.exportPerfettoTraceJson()
            : formatPerfettoTraceJson(headlessSpans, {
                processName: "OpenWebSkydive Gateway (headless)",
              });
          res.writeHead(200, {
            "Content-Type": "application/json; charset=utf-8",
            "Access-Control-Allow-Origin": "*",
          });
          res.end(rawJson);
          return;
        }

        if (req.method === "POST" && reqUrl.pathname === "/api/preempt") {
          const body = await readJsonBody(req);
          const target = resolveSession(body.sessionId);
          await target.ready();
          target.preemptExternal(reasonFromBody(body));
          sendJson(res, 200, { ok: true, sessionId: target.id });
          return;
        }
      } catch (err: any) {
        sendJson(res, 400, { ok: false, error: String(err?.message ?? err) });
        return;
      }
    }

    res.writeHead(404);
    res.end(
      "OpenSkydive Gateway: connect via WebSocket at /realtime/sd or REST at /api/sessions"
    );
  });

  const wss = new WebSocketServer({ server: httpServer });

  wss.on("connection", (ws, req) => {
    const url = req.url ?? "";
    if (!url.startsWith("/realtime/sd")) {
      ws.close(1008, "Invalid path; expected /realtime/sd");
      return;
    }

    if (requiredToken) {
      const parsedUrl = new URL(url, "http://127.0.0.1");
      const queryToken = parsedUrl.searchParams.get("token")?.trim();
      const authHeader = req.headers.authorization ?? "";
      const bearerOk = authHeader === `Bearer ${requiredToken}`;
      if (!bearerOk && queryToken !== requiredToken) {
        ws.close(1008, "Unauthorized: invalid OPENSKYDIVE_BRIDGE_TOKEN");
        return;
      }
    }

    const session = new SkydiveGatewaySession(ws, activeExtensions, {
      resolveProvider,
      extensionHostBindings,
      flags: activeFlags,
      onWsCommand: async (command) => {
        const res = await runGatewayCommand(command, session.id);
        return { handled: res.handled, name: res.name, output: res.output };
      },
      onWsReload: async () => {
        await reloadAllExtensions();
      },
    });
    sessions.set(session.id, session);

    let msgChain: Promise<void> = session.ready();

    ws.on("message", (raw) => {
      let evt: ClientToGatewayEvent;
      try {
        evt = JSON.parse(raw.toString()) as ClientToGatewayEvent;
      } catch (err: any) {
        ws.send(
          JSON.stringify({
            type: "error",
            code: "invalid_json",
            message: String(err?.message ?? err),
          })
        );
        return;
      }
      msgChain = msgChain
        .then(() => session.handleClientEvent(evt))
        .catch((err) => {
          if (ws.readyState === ws.OPEN) {
            ws.send(
              JSON.stringify({
                type: "error",
                code: "session_event_error",
                message: String(err?.message ?? err),
              })
            );
          }
        });
    });

    ws.on("close", () => {
      sessions.delete(session.id);
      void session.close();
    });
  });

  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(port, host, () => resolve());
  });

  const addr = httpServer.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : port;

  return {
    port: actualPort,
    url: `ws://${host}:${actualPort}/realtime/sd?protocol=openskydive-v1`,
    loadedExtensionPaths: () => [...activeLoadedPaths],
    extensionLoadErrors: () => [...activeLoadErrors],
    registerProvider: (name: string, factory: OmniProviderFactory) => {
      const clean = name.trim().toLowerCase();
      if (!clean || /\s/.test(clean)) {
        throw new Error(`Invalid Omni provider "${name}": provider name must be a single token.`);
      }
      sdkProviders.set(clean, factory);
    },
    unregisterProvider: (name: string) => sdkProviders.delete(name.trim().toLowerCase()),
    listProviders,
    reloadExtensions: reloadAllExtensions,
    setActiveVerbs: (verbs: readonly string[] | null, sessionId?: string) => {
      if (!sessionId) {
        headlessKernel.setActiveVerbs(verbs);
      }
      if (sessionId || sessions.size > 0) {
        return resolveSession(sessionId).setActiveVerbs(verbs);
      }
      return headlessKernel.diagnostics();
    },
    setFlag: (name: string, value: DuplexFlagValue, sessionId?: string) => {
      const clean = name.trim().replace(/^--+/, "").toLowerCase();
      if (!sessionId && clean) {
        activeFlags[clean] = value;
        headlessKernel.setFlag(clean, value);
        for (const s of sessions.values()) {
          s.setFlag(clean, value);
        }
      }
      if (sessionId) {
        return resolveSession(sessionId).setFlag(name, value);
      }
      if (sessions.size > 0) {
        return resolveSession(undefined).getDiagnostics();
      }
      return headlessKernel.diagnostics();
    },
    getDiagnostics: (sessionId?: string) => {
      if (sessionId || sessions.size > 0) {
        return resolveSession(sessionId).getDiagnostics();
      }
      return headlessKernel.diagnostics();
    },
    getSpans: (sessionId?: string) => {
      if (sessionId || sessions.size > 0) {
        return resolveSession(sessionId).getSpans();
      }
      return [...headlessSpans];
    },
    exportPerfettoTraceJson: (sessionId?: string) => {
      if (sessionId || sessions.size > 0) {
        return resolveSession(sessionId).exportPerfettoTraceJson();
      }
      return formatPerfettoTraceJson(headlessSpans, {
        processName: "OpenWebSkydive Gateway (headless)",
      });
    },
    listSessions: () => Array.from(sessions.values()).map((s) => s.getSummary()),
    dispatchDsl: (dslScript: string, sessionId?: string) => {
      const s = resolveSession(sessionId);
      return { sessionId: s.id, readyCount: s.dispatchExternalDsl(dslScript) };
    },
    dispatchDslAndWait: async (dslScript: string, sessionId?: string, timeoutMs?: number) => {
      const s = resolveSession(sessionId);
      return s.dispatchExternalDslAndWait(dslScript, timeoutMs);
    },
    inspectAXTree: async (sessionId?: string, timeoutMs?: number) => {
      const s = resolveSession(sessionId);
      return s.inspectExternalAXTree(timeoutMs);
    },
    submitPrompt: async (text: string, sessionId?: string) => {
      const s = resolveSession(sessionId);
      await s.submitExternalPrompt(text);
      return { sessionId: s.id };
    },
    steer: async (text: string, sessionId?: string) => {
      const hasTarget = Boolean(sessionId) || sessions.size > 0;
      if (!hasTarget) {
        const res = headlessKernel.steer(text);
        return { sessionId: "headless", epoch: res.epoch };
      }
      const s = resolveSession(sessionId);
      await s.submitExternalPrompt(text);
      return { sessionId: s.id, epoch: s.getDiagnostics().epoch };
    },
    coSpeak: (text: string, sessionId?: string) => {
      const hasTarget = Boolean(sessionId) || sessions.size > 0;
      if (!hasTarget) {
        const res = headlessKernel.coSpeak(text);
        return { sessionId: "headless", accepted: res.accepted, epoch: res.epoch };
      }
      const s = resolveSession(sessionId);
      const out = s.coSpeakExternal(text);
      return { sessionId: s.id, ...out };
    },
    followUp: (text: string, sessionId?: string) => {
      const hasTarget = Boolean(sessionId) || sessions.size > 0;
      if (!hasTarget) {
        const res = headlessKernel.followUp(text);
        return { sessionId: "headless", queued: res.queued, epoch: res.epoch };
      }
      const s = resolveSession(sessionId);
      const out = s.followUpExternal(text);
      return { sessionId: s.id, ...out };
    },
    executeCommand: async (command: string, sessionId?: string) => {
      return runGatewayCommand(command, sessionId);
    },
    preempt: (reason?: string, sessionId?: string) => {
      try {
        const s = resolveSession(sessionId);
        s.preemptExternal(reason);
        return true;
      } catch {
        return false;
      }
    },
    close: async () => {
      await headlessKernel.disposeAsync();
      await Promise.allSettled(Array.from(sessions.values()).map((s) => s.close()));
      sessions.clear();
      for (const client of wss.clients) {
        client.terminate();
      }
      await new Promise<void>((resolve) => {
        wss.close(() => {
          httpServer.closeAllConnections?.();
          httpServer.close(() => resolve());
        });
      });
    },
  };
}

function reasonFromBody(body: Record<string, any>): string | undefined {
  return typeof body?.reason === "string" ? body.reason : undefined;
}

export {
  DuplexAgent,
  HostSessionCoordinator,
  defineDuplexExtension,
  createStandardDuplexExtensions,
  createHostDuplexExtensions,
  vaultShieldExtension,
  frameDedupeExtension,
  bargeInReflexExtension,
  guardianValveExtension,
  workspaceStateExtension,
  coPilotGuideExtension,
  uiGroundingScaffoldExtension,
  causalSpanExtension,
  spansToChromeTraceEvents,
  formatPerfettoTraceJson,
} from "@openskydive/protocol";
export * from "./extension-loader.js";
export * from "./session.js";
export * from "./bridge-agent.js";
export * from "./workflow-runner.js";
export * from "./mcp-server.js";
export * from "./providers.js";
