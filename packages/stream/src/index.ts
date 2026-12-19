export * from "./event-stream.js";
export * from "./ws-transport.js";
export * from "./clause-audio.js";
export * from "./types.js";
export * from "./providers/cascaded-sse.js";
export * from "./providers/vllm-omni.js";
export * from "./providers/gemini-live.js";
export * from "./providers/dashscope-omni.js";
export * from "./providers/mock-omni.js";

import { CascadedDuplexProvider } from "./providers/cascaded-sse.js";
import { DashScopeOmniProvider } from "./providers/dashscope-omni.js";
import { GeminiLiveProvider } from "./providers/gemini-live.js";
import { MockDuplexProvider } from "./providers/mock-omni.js";
import { VllmOmniProvider } from "./providers/vllm-omni.js";
import type {
  DuplexProviderFactory,
  DuplexProviderPort,
  StreamProviderEnvironment,
} from "./types.js";

export const BUILTIN_STREAM_PROVIDERS = [
  "vllm-omni-duplex",
  "dashscope-omni",
  "gemini-live",
  "openai-compat-sse",
  "cascaded-sse",
  "mock",
] as const;

export class StreamProviderRegistry {
  private readonly customFactories = new Map<string, DuplexProviderFactory>();

  register(name: string, factory: DuplexProviderFactory): void {
    const clean = name.trim().toLowerCase();
    if (!clean || /\s/.test(clean)) {
      throw new Error(
        `Invalid stream provider "${name}": provider name must be a single non-empty token.`
      );
    }
    this.customFactories.set(clean, factory);
  }

  unregister(name: string): boolean {
    return this.customFactories.delete(name.trim().toLowerCase());
  }

  resolve(name: string): DuplexProviderFactory | undefined {
    const clean = name.trim().toLowerCase();
    return (
      this.customFactories.get(clean) ??
      (clean.startsWith("direct-") ? this.customFactories.get(clean.slice(7)) : undefined)
    );
  }

  list(): string[] {
    const merged = new Set<string>(BUILTIN_STREAM_PROVIDERS);
    for (const key of this.customFactories.keys()) {
      merged.add(key);
    }
    return [...merged];
  }

  clearCustom(): void {
    this.customFactories.clear();
  }
}

export const globalStreamProviderRegistry = new StreamProviderRegistry();

export function registerStreamProvider(name: string, factory: DuplexProviderFactory): void {
  globalStreamProviderRegistry.register(name, factory);
}

export function unregisterStreamProvider(name: string): boolean {
  return globalStreamProviderRegistry.unregister(name);
}

export function resolveStreamProvider(name: string): DuplexProviderFactory | undefined {
  return globalStreamProviderRegistry.resolve(name);
}

export function listStreamProviders(): string[] {
  return globalStreamProviderRegistry.list();
}

export function clearCustomStreamProviders(): void {
  globalStreamProviderRegistry.clearCustom();
}

export function createBuiltinStreamProvider(
  providerName: string,
  env: StreamProviderEnvironment = {},
  opts?: { inspectBeforeAct?: boolean }
): DuplexProviderPort {
  const clean = providerName.trim().toLowerCase();
  switch (clean) {
    case "vllm-omni-duplex":
    case "direct-vllm-omni":
      return new VllmOmniProvider(env);
    case "gemini-live":
    case "direct-gemini-live":
      return new GeminiLiveProvider(env);
    case "dashscope-omni":
      return new DashScopeOmniProvider(env);
    case "openai-compat-sse":
    case "cascaded-sse":
    case "direct-openai-sse":
      return new CascadedDuplexProvider(env);
    case "mock":
    case "direct-mock":
      return new MockDuplexProvider({
        inspectBeforeAct: opts?.inspectBeforeAct ?? clean === "direct-mock",
      });
    default:
      throw new Error(
        `Unknown stream provider "${providerName}". Register custom full-duplex providers via registerStreamProvider() or pi.registerProvider().`
      );
  }
}

/**
 * Isomorphic stream provider factory resolving custom registered providers
 * (`opts.resolveProvider` -> `globalStreamProviderRegistry`) before built-ins.
 */
export function createStreamProvider(
  providerName: string,
  env: StreamProviderEnvironment = {},
  opts?: {
    inspectBeforeAct?: boolean;
    resolveProvider?: (kind: string) => DuplexProviderFactory | undefined;
  }
): DuplexProviderPort {
  const clean = providerName.trim().toLowerCase();
  const custom =
    opts?.resolveProvider?.(clean) ??
    (clean.startsWith("direct-") ? opts?.resolveProvider?.(clean.slice(7)) : undefined) ??
    resolveStreamProvider(clean);
  if (custom) {
    return custom(env);
  }
  return createBuiltinStreamProvider(clean, env, opts);
}
