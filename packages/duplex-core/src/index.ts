/**
 * `@openskydive/duplex-core` — Domain-Agnostic Full-Duplex Agent Microkernel
 *
 * Module layout:
 * - `./types.ts`         — Core types, verb specs, and unified `bus.on(...)` extension API
 * - `./stream-parser.ts` — Zero-regex `O(1)` incremental prefix-verb stream parser (`PrefixVerbStreamParser`)
 * - `./kernel.ts`        — Extension lifecycle sockets, verb registry, quiescence queue, & `(epoch, generation)` fencing (`DuplexKernelEngine`)
 * - `./bus.ts`           — Domain-agnostic full-duplex session bus (`DuplexBus`)
 * - `./spans.ts`         — Detached `epoch`-scoped span trace collector (`createCoreSpanExtension`)
 */

export * from "./types.js";
export * from "./stream-parser.js";
export * from "./kernel.js";
export * from "./bus.js";
export * from "./spans.js";
