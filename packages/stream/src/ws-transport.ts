/**
 * Minimal runtime-neutral WebSocket interface shared by Browser/Chrome MV3 `globalThis.WebSocket`
 * and Node.js `ws` (`WebSocket`), eliminating dual-copied provider adapters across hosts.
 */
export interface IsomorphicWebSocket {
  readonly readyState: number;
  readonly bufferedAmount: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export interface WebSocketOpenOptions {
  headers?: Record<string, string>;
  onOpen: () => void;
  onMessage: (text: string) => void;
  onError: (err: Error) => void;
  onClose: (code?: number, reason?: string) => void;
}

export type IsomorphicWebSocketFactory = (
  url: string,
  options: WebSocketOpenOptions
) => IsomorphicWebSocket;

export const WS_READY_STATE_OPEN = 1;

function decodeMessageData(data: unknown): string {
  if (typeof data === "string") return data;
  if (data instanceof ArrayBuffer) {
    return new TextDecoder().decode(new Uint8Array(data));
  }
  if (ArrayBuffer.isView(data)) {
    return new TextDecoder().decode(
      new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
    );
  }
  return String(data ?? "");
}

/**
 * Default browser / standard WebSocket factory using `globalThis.WebSocket`.
 * Note: Standard WHATWG `WebSocket` does not accept custom HTTP request headers;
 * Node.js hosts pass `createNodeWebSocketFactory(ws.WebSocket)` when header auth is needed.
 */
export const defaultBrowserWebSocketFactory: IsomorphicWebSocketFactory = (
  url,
  opts
) => {
  const WS = globalThis.WebSocket;
  if (typeof WS !== "function") {
    throw new Error(
      "No global WebSocket implementation found. Pass a custom webSocketFactory in Node.js."
    );
  }
  const sock = new WS(url);
  sock.addEventListener("open", () => opts.onOpen());
  sock.addEventListener("message", (evt: MessageEvent) => {
    if (typeof Blob !== "undefined" && evt.data instanceof Blob) {
      void evt.data.text().then(
        (txt) => opts.onMessage(txt),
        (err) => opts.onError(err instanceof Error ? err : new Error(String(err)))
      );
      return;
    }
    opts.onMessage(decodeMessageData(evt.data));
  });
  sock.addEventListener("error", () => {
    opts.onError(new Error(`WebSocket transport error (${url.split("?")[0]})`));
  });
  sock.addEventListener("close", (evt: CloseEvent) => {
    opts.onClose(evt.code, evt.reason);
  });
  return {
    get readyState() {
      return sock.readyState;
    },
    get bufferedAmount() {
      return sock.bufferedAmount ?? 0;
    },
    send(data: string) {
      sock.send(data);
    },
    close(code?: number, reason?: string) {
      sock.close(code, reason);
    },
  };
};

/**
 * Wraps a Node.js `ws`-compatible constructor (`new WS(url, { headers })`) into an
 * `IsomorphicWebSocketFactory` while supporting custom `Authorization` headers.
 */
export function createNodeWebSocketFactory(
  NodeWS: new (
    url: string,
    opts?: { headers?: Record<string, string> }
  ) => {
    readonly readyState: number;
    readonly bufferedAmount?: number;
    send(data: string): void;
    close(code?: number, reason?: string): void;
    on(event: "open", cb: () => void): void;
    on(event: "message", cb: (raw: unknown) => void): void;
    on(event: "error", cb: (err: Error) => void): void;
    on(event: "close", cb: (code: number, reason: unknown) => void): void;
  }
): IsomorphicWebSocketFactory {
  return (url, opts) => {
    const hasHeaders = opts.headers && Object.keys(opts.headers).length > 0;
    const sock = hasHeaders ? new NodeWS(url, { headers: opts.headers }) : new NodeWS(url);
    sock.on("open", () => opts.onOpen());
    sock.on("message", (raw) => {
      if (typeof raw === "string") {
        opts.onMessage(raw);
      } else if (raw && typeof (raw as { toString?: unknown }).toString === "function") {
        opts.onMessage((raw as { toString(enc?: string): string }).toString("utf8"));
      } else {
        opts.onMessage(decodeMessageData(raw));
      }
    });
    sock.on("error", (err) => {
      opts.onError(err instanceof Error ? err : new Error(String(err)));
    });
    sock.on("close", (code, reason) => {
      opts.onClose(code, typeof reason === "string" ? reason : String(reason ?? ""));
    });
    return {
      get readyState() {
        return sock.readyState;
      },
      get bufferedAmount() {
        return sock.bufferedAmount ?? 0;
      },
      send(data: string) {
        sock.send(data);
      },
      close(code?: number, reason?: string) {
        sock.close(code, reason);
      },
    };
  };
}
