import fs from "node:fs";
import * as nodeModule from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type {
  AsyncDuplexExtension,
  DuplexExtension,
  DuplexFlagSpec,
  DuplexFlagValue,
} from "@openskydive/protocol";

export interface ExtensionLoadError {
  path: string;
  error: string;
}

export interface LoadExtensionsOptions {
  cwd?: string;
  /** Auto-discover `.openskydive/extensions/*.{ts,mjs,js}` (and `<subdir>/index.*`) in `cwd` (default: `true`). */
  autoDiscover?: boolean;
  /** Also discover global `~/.openskydive/extensions` (`pi` `~/.pi/agent/extensions` counterpart). Defaults to `true` when `cwd` is not overridden. */
  includeGlobal?: boolean;
  /** Optional custom global extensions directory override (primarily for isolated tests). */
  globalDir?: string;
  /** Bust ESM module cache on reload so live file edits take effect immediately (`pi /reload` style). */
  cacheBust?: boolean;
  /** When `true`, also isolate import/factory errors in explicit `-e` paths into `loadErrors` instead of throwing. */
  isolateExplicitErrors?: boolean;
  /** Initial CLI / SDK extension flag values (`--guide`, `--custom-flag=value`) visible during async extension staging. */
  flags?: Record<string, DuplexFlagValue>;
}

const EXT_FILE_RE = /\.(?:m?ts|m?js)$/i;
const DTS_FILE_RE = /\.d\.m?ts$/i;
const TS_FILE_RE = /\.m?ts$/i;
const SUBDIR_INDEX_CANDIDATES = ["index.ts", "index.mts", "index.mjs", "index.js"];

function isExtensionSourceFile(fileName: string): boolean {
  return EXT_FILE_RE.test(fileName) && !DTS_FILE_RE.test(fileName);
}

function discoverExtensionFilesInDir(dirPath: string): string[] {
  if (!fs.existsSync(dirPath)) return [];
  let stat: fs.Stats;
  try {
    stat = fs.statSync(dirPath);
  } catch {
    return [];
  }
  if (!stat.isDirectory()) return [];

  const entries = fs.readdirSync(dirPath, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name)
  );
  const discovered: string[] = [];

  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isFile() && isExtensionSourceFile(entry.name)) {
      discovered.push(fullPath);
    } else if (entry.isDirectory()) {
      for (const idxName of SUBDIR_INDEX_CANDIDATES) {
        const idxPath = path.join(fullPath, idxName);
        if (fs.existsSync(idxPath) && fs.statSync(idxPath).isFile()) {
          discovered.push(idxPath);
          break;
        }
      }
    }
  }
  return discovered;
}

let cachedTsCompiler: any | null | undefined;
async function loadTypeScriptCompiler(): Promise<any | null> {
  if (cachedTsCompiler !== undefined) return cachedTsCompiler;
  try {
    const tsMod: any = await import("typescript");
    cachedTsCompiler = tsMod.default ?? tsMod;
  } catch {
    cachedTsCompiler = null;
  }
  return cachedTsCompiler;
}

async function transpileTypeScriptToEsm(source: string, filePath: string): Promise<string> {
  const ts = await loadTypeScriptCompiler();
  if (ts) {
    const out = ts.transpileModule(source, {
      fileName: filePath,
      compilerOptions: {
        module: ts.ModuleKind.ESNext,
        target: ts.ScriptTarget.ES2022,
        esModuleInterop: true,
      },
    });
    return out.outputText as string;
  }

  const stripFn = (nodeModule as unknown as {
    stripTypeScriptTypes?: (code: string, opts?: { mode?: "strip" | "transform" }) => string;
  }).stripTypeScriptTypes;
  if (typeof stripFn === "function") {
    return stripFn(source, { mode: "strip" });
  }
  throw new Error(`Unable to transpile TypeScript extension "${filePath}": install typescript or use Node >= 22.13.`);
}

function resolveRelativeExtensionImport(baseDir: string, spec: string): string | null {
  const direct = path.resolve(baseDir, spec);
  if (fs.existsSync(direct) && fs.statSync(direct).isFile()) return direct;

  if (/\.(?:m?js)$/i.test(spec)) {
    const tsSwap = direct.replace(/\.(m?)js$/i, ".$1ts");
    if (fs.existsSync(tsSwap) && fs.statSync(tsSwap).isFile()) return tsSwap;
  }

  for (const suffix of [".ts", ".mts", ".mjs", ".js"]) {
    const withExt = `${direct}${suffix}`;
    if (fs.existsSync(withExt) && fs.statSync(withExt).isFile()) return withExt;
  }

  if (fs.existsSync(direct) && fs.statSync(direct).isDirectory()) {
    for (const idx of SUBDIR_INDEX_CANDIDATES) {
      const idxPath = path.join(direct, idx);
      if (fs.existsSync(idxPath) && fs.statSync(idxPath).isFile()) return idxPath;
    }
  }
  return null;
}

function resolveBareSpecifierToUrl(spec: string, fromFilePath: string): string {
  if (spec === "@openskydive/omni-gateway") {
    return new URL("./index.js", import.meta.url).href;
  }
  try {
    const localReq = nodeModule.createRequire(fromFilePath);
    return pathToFileURL(localReq.resolve(spec)).href;
  } catch {
    // Fall through to ESM `import.meta.resolve` (handles `"exports": { "import": ... }` packages
    // such as `@openskydive/protocol` & `@openskydive/duplex-core` without local node_modules!)
  }
  if (typeof import.meta.resolve === "function") {
    try {
      return import.meta.resolve(spec);
    } catch (err) {
      if (spec === "@openskydive/duplex-core") {
        try {
          const protoFile = fileURLToPath(import.meta.resolve("@openskydive/protocol"));
          let dir = path.dirname(protoFile);
          for (let depth = 0; depth < 6; depth++) {
            const nmEntry = path.join(dir, "node_modules", "@openskydive", "duplex-core", "dist", "src", "index.js");
            if (fs.existsSync(nmEntry)) {
              return pathToFileURL(nmEntry).href;
            }
            const siblingEntry = path.join(dir, "duplex-core", "dist", "src", "index.js");
            if (fs.existsSync(siblingEntry)) {
              return pathToFileURL(siblingEntry).href;
            }
            const parent = path.dirname(dir);
            if (parent === dir) break;
            dir = parent;
          }
        } catch {
          // Fall through and rethrow original resolution error below
        }
      }
      throw err;
    }
  }
  return spec;
}

async function compileExtensionModuleToDataUrl(
  filePath: string,
  stamp: string,
  compiledCache: Map<string, string>
): Promise<string> {
  const realPath = fs.realpathSync(filePath);
  const existing = compiledCache.get(realPath);
  if (existing) return existing;

  const rawSource = fs.readFileSync(realPath, "utf8");
  const isTs = TS_FILE_RE.test(realPath) && !DTS_FILE_RE.test(realPath);
  const jsBody = isTs ? await transpileTypeScriptToEsm(rawSource, realPath) : rawSource;
  const baseDir = path.dirname(realPath);

  const resolveSpec = async (spec: string): Promise<string> => {
    if (
      spec.startsWith("node:") ||
      spec.startsWith("data:") ||
      spec.startsWith("file:") ||
      spec.startsWith("http:") ||
      spec.startsWith("https:")
    ) {
      return spec;
    }
    if (spec.startsWith("./") || spec.startsWith("../") || path.isAbsolute(spec)) {
      const target = resolveRelativeExtensionImport(baseDir, spec);
      if (!target) {
        return `${pathToFileURL(path.resolve(baseDir, spec)).href}${stamp}`;
      }
      if (isExtensionSourceFile(target)) {
        return compileExtensionModuleToDataUrl(target, stamp, compiledCache);
      }
      return `${pathToFileURL(target).href}${stamp}`;
    }
    return resolveBareSpecifierToUrl(spec, realPath);
  };

  // Rewrite ESM module specifiers via TypeScript AST (zero false positives on strings/identifiers like `"where_from"`),
  // with statement-anchored fallback when `typescript` is unavailable.
  let rewritten = jsBody;
  let astHandled = false;
  const ts = await loadTypeScriptCompiler();
  if (ts) {
    try {
      const sf = ts.createSourceFile(realPath, jsBody, ts.ScriptTarget.ES2022, false, ts.ScriptKind.JS);
    const spans: Array<{ start: number; end: number; spec?: string; literalReplacement?: string }> = [];
    const realFileUrl = pathToFileURL(realPath).href;
    const visit = (node: any) => {
      if (
        (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
        node.moduleSpecifier &&
        ts.isStringLiteral(node.moduleSpecifier)
      ) {
        spans.push({
          start: node.moduleSpecifier.getStart(sf),
          end: node.moduleSpecifier.getEnd(),
          spec: node.moduleSpecifier.text,
        });
      } else if (
        ts.isCallExpression(node) &&
        node.expression?.kind === ts.SyntaxKind.ImportKeyword &&
        node.arguments?.length >= 1 &&
        ts.isStringLiteral(node.arguments[0])
      ) {
        spans.push({
          start: node.arguments[0].getStart(sf),
          end: node.arguments[0].getEnd(),
          spec: node.arguments[0].text,
        });
      } else if (
        ts.isPropertyAccessExpression(node) &&
        ts.isMetaProperty(node.expression) &&
        node.expression.keywordToken === ts.SyntaxKind.ImportKeyword &&
        node.expression.name?.text === "meta"
      ) {
        const prop = node.name?.text;
        if (prop === "url") {
          spans.push({
            start: node.getStart(sf),
            end: node.getEnd(),
            literalReplacement: JSON.stringify(realFileUrl),
          });
          return;
        }
        if (prop === "dirname") {
          spans.push({
            start: node.getStart(sf),
            end: node.getEnd(),
            literalReplacement: JSON.stringify(baseDir),
          });
          return;
        }
        if (prop === "filename") {
          spans.push({
            start: node.getStart(sf),
            end: node.getEnd(),
            literalReplacement: JSON.stringify(realPath),
          });
          return;
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
    spans.sort((a, b) => a.start - b.start);
    if (spans.length > 0) {
      let cursor = 0;
      const chunks: string[] = [];
      for (const s of spans) {
        chunks.push(jsBody.slice(cursor, s.start));
        if (s.literalReplacement !== undefined) {
          chunks.push(s.literalReplacement);
        } else if (s.spec !== undefined) {
          const resolved = await resolveSpec(s.spec);
          chunks.push(JSON.stringify(resolved));
        }
        cursor = s.end;
      }
      chunks.push(jsBody.slice(cursor));
      rewritten = chunks.join("");
    }
      astHandled = true;
    } catch {
      // Fallback below when AST parse fails
    }
  }

  if (!astHandled) {
    const specPattern =
      /((?:^|[;\r\n])\s*(?:import|export)\b[^;\r\n]*?\bfrom\s*["'])([^"'\r\n]+)(["'])|((?:^|[;\r\n])\s*import\s*["'])([^"'\r\n]+)(["'])|(\bimport\s*\(\s*["'])([^"'\r\n]+)(["']\s*\))/g;
    const matches = Array.from(jsBody.matchAll(specPattern));
    if (matches.length > 0) {
      let cursor = 0;
      const chunks: string[] = [];
      for (const m of matches) {
        const idx = m.index ?? 0;
        chunks.push(jsBody.slice(cursor, idx));
        if (m[2] !== undefined) {
          chunks.push(`${m[1]}${await resolveSpec(m[2])}${m[3]}`);
        } else if (m[5] !== undefined) {
          chunks.push(`${m[4]}${await resolveSpec(m[5])}${m[6]}`);
        } else if (m[8] !== undefined) {
          chunks.push(`${m[7]}${await resolveSpec(m[8])}${m[9]}`);
        } else {
          chunks.push(m[0]);
        }
        cursor = idx + m[0].length;
      }
      chunks.push(jsBody.slice(cursor));
      rewritten = chunks.join("");
    }
  }

  const withSourceUrl = `${rewritten}\n//# sourceURL=${pathToFileURL(realPath).href}${stamp}\n`;
  const dataUrl = `data:text/javascript;base64,${Buffer.from(withSourceUrl, "utf8").toString("base64")}`;
  compiledCache.set(realPath, dataUrl);
  return dataUrl;
}

/**
 * Resolves an `AsyncDuplexExtension` (`export default async function(bus) { ... }`, `pi` parity)
 * by executing one-time async startup work against a staging recorder at load / `/reload` time,
 * returning a pure synchronous `DuplexExtension` that mounts in `< 0.05 ms` on every live session.
 */
export async function resolveAsyncExtension(
  ext: AsyncDuplexExtension,
  initialFlags?: Record<string, DuplexFlagValue>
): Promise<DuplexExtension> {
  if (ext.constructor?.name !== "AsyncFunction") {
    return ext as DuplexExtension;
  }
  const steps: Array<(liveBus: any) => void> = [];
  let stagedName = ext.name || "async-ext";
  let activeVerbsSnapshot: string[] | null = null;
  const stagedStatuses = new Map<string, string>();
  const stagedFlagSpecs = new Map<string, DuplexFlagSpec>();
  const stagedFlagValues = new Map<string, DuplexFlagValue>();
  if (initialFlags) {
    for (const [rawKey, val] of Object.entries(initialFlags)) {
      const cleanKey = rawKey.trim().replace(/^--+/, "").toLowerCase();
      if (cleanKey && (typeof val === "boolean" || typeof val === "string")) {
        stagedFlagValues.set(cleanKey, val);
      }
    }
  }
  const stagedEntries: Array<{
    id: string;
    customType: string;
    data: any;
    extension: string;
    epoch: number;
    generation: number;
    ts: number;
  }> = [];
  let stagedEntrySeq = 0;
  const knownProviders = new Set<string>([
    "vllm-omni-duplex",
    "dashscope-omni",
    "gemini-live",
    "openai-compat-sse",
    "mock",
  ]);
  const stagingBus: Record<string, any> = {
    name: (n: string) => {
      if (n.trim()) stagedName = n.trim();
      steps.push((b) => b.name(n));
    },
    events: {
      on: (event: string, handler: (payload: any) => void) => {
        let liveOff: (() => void) | null = null;
        let unsubscribed = false;
        steps.push((b) => {
          if (!unsubscribed) {
            liveOff = b.events.on(event, handler);
          }
        });
        return () => {
          unsubscribed = true;
          liveOff?.();
        };
      },
      emit: (event: string, payload?: unknown) => {
        steps.push((b) => b.events.emit(event, payload));
      },
    },
    ui: {
      hasUI: false,
      notify: (message: string, level: "info" | "warning" | "error" = "info") => {
        steps.push((b) => b.ui?.notify?.(message, level));
      },
      setStatus: (key: string, text: string | undefined) => {
        const cleanKey = key.trim();
        if (cleanKey) {
          if (text === undefined || text === "") stagedStatuses.delete(cleanKey);
          else stagedStatuses.set(cleanKey, text);
        }
        steps.push((b) => b.ui?.setStatus?.(key, text));
      },
      getStatuses: () => {
        const out: Record<string, string> = {};
        for (const [k, v] of stagedStatuses.entries()) out[k] = v;
        return out;
      },
    },
    appendEntry: <TData = unknown>(customType: string, data: TData) => {
      const cleanType = customType.trim();
      if (!cleanType) {
        throw new Error("Duplex appendEntry requires a non-empty customType.");
      }
      const entry = {
        id: `staged_${++stagedEntrySeq}`,
        customType: cleanType,
        data,
        extension: stagedName,
        epoch: 1,
        generation: 1,
        ts: Date.now(),
      };
      stagedEntries.push(entry);
      steps.push((b) => b.appendEntry?.(cleanType, data));
      return entry;
    },
    getEntries: (customType?: string) => {
      const filterType = customType?.trim();
      const matched = filterType
        ? stagedEntries.filter((e) => e.customType === filterType)
        : stagedEntries;
      return matched.map((e) => ({ ...e, extension: stagedName }));
    },
    on: (event: string, handler: any) => {
      steps.push((b) => (b as any).on(event, handler));
    },
    onPercept: (filter: any) => {
      steps.push((b) => b.onPercept(filter));
    },
    onImpulse: (valve: any) => {
      steps.push((b) => b.onImpulse(valve));
    },
    onVerbResult: (mutator: any) => {
      steps.push((b) => b.onVerbResult(mutator));
    },
    tap: (channel: any, observer: any) => {
      steps.push((b) => b.tap(channel, observer));
    },
    registerVerb: (spec: any) => {
      steps.push((b) => b.registerVerb(spec));
    },
    registerCommand: (cmdName: string, spec: any) => {
      steps.push((b) => b.registerCommand(cmdName, spec));
    },
    registerFlag: (flagName: string, spec: DuplexFlagSpec) => {
      const cleanFlag = flagName.trim().replace(/^--+/, "").toLowerCase();
      if (cleanFlag && !stagedFlagSpecs.has(cleanFlag)) {
        stagedFlagSpecs.set(cleanFlag, spec);
      }
      steps.push((b) => b.registerFlag?.(flagName, spec));
    },
    getFlag: (flagName: string): DuplexFlagValue | undefined => {
      const cleanFlag = flagName.trim().replace(/^--+/, "").toLowerCase();
      if (!cleanFlag) return undefined;
      if (stagedFlagValues.has(cleanFlag)) {
        const rawVal = stagedFlagValues.get(cleanFlag)!;
        const spec = stagedFlagSpecs.get(cleanFlag);
        if (spec?.type === "boolean" && typeof rawVal === "string") {
          const lower = rawVal.trim().toLowerCase();
          if (lower === "true" || lower === "1") return true;
          if (lower === "false" || lower === "0") return false;
        }
        return rawVal;
      }
      return stagedFlagSpecs.get(cleanFlag)?.default;
    },
    setActiveVerbs: (verbs: readonly string[] | null) => {
      activeVerbsSnapshot = verbs ? [...verbs] : null;
      steps.push((b) => b.setActiveVerbs(verbs));
    },
    getActiveVerbs: () => (activeVerbsSnapshot ? [...activeVerbsSnapshot] : null),
    onPrompt: (mutator: any) => {
      steps.push((b) => b.onPrompt(mutator));
    },
    onModelPayload: (mutator: any) => {
      steps.push((b) => b.onModelPayload?.(mutator));
    },
    onCompact: (mutator: any) => {
      steps.push((b) => b.onCompact(mutator));
    },
    onPreempt: (listener: any) => {
      steps.push((b) => b.onPreempt(listener));
    },
    onDispose: (cleanup: () => void) => {
      steps.push((b) => b.onDispose(cleanup));
    },
    registerProvider: (providerName: string, factory: any) => {
      knownProviders.add(providerName.trim());
      steps.push((b) => b.registerProvider?.(providerName, factory));
    },
    unregisterProvider: (providerName: string) => {
      const removed = knownProviders.delete(providerName.trim());
      steps.push((b) => b.unregisterProvider?.(providerName));
      return removed;
    },
    listProviders: () => [...knownProviders],
  };

  const cleanup = await ext(stagingBus as any);
  const replayExt: DuplexExtension = (liveBus) => {
    for (const step of steps) {
      step(liveBus);
    }
    if (typeof cleanup === "function") {
      return cleanup;
    }
  };
  return replayExt;
}

async function extractExtensionsFromModule(
  mod: any,
  sourcePath: string,
  initialFlags?: Record<string, DuplexFlagValue>
): Promise<DuplexExtension[]> {
  const candidate = mod?.default ?? mod?.extension ?? mod?.extensions ?? mod;
  if (typeof candidate === "function") {
    return [await resolveAsyncExtension(candidate as AsyncDuplexExtension, initialFlags)];
  }
  if (Array.isArray(candidate) && candidate.every((fn) => typeof fn === "function")) {
    const resolved: DuplexExtension[] = [];
    for (const fn of candidate) {
      resolved.push(await resolveAsyncExtension(fn as AsyncDuplexExtension, initialFlags));
    }
    return resolved;
  }
  throw new Error(
    `Invalid DuplexExtension module "${sourcePath}": expected default export from defineDuplexExtension((bus) => { ... }).`
  );
}

function discoverSettingsExtensions(
  settingsFilePath: string,
  baseDir: string,
  loadErrors: ExtensionLoadError[]
): string[] {
  if (!fs.existsSync(settingsFilePath)) return [];
  try {
    const raw = fs.readFileSync(settingsFilePath, "utf8");
    const parsed = JSON.parse(raw) as { extensions?: unknown; noExtensions?: unknown };
    if (parsed?.noExtensions === true) return [];
    if (!Array.isArray(parsed?.extensions)) return [];
    const out: string[] = [];
    for (const item of parsed.extensions) {
      if (typeof item !== "string" || !item.trim()) continue;
      const resolved = path.resolve(baseDir, item.trim());
      if (!fs.existsSync(resolved)) {
        loadErrors.push({
          path: resolved,
          error: `Configured extension in ${settingsFilePath} not found: ${resolved}`,
        });
        continue;
      }
      if (fs.statSync(resolved).isDirectory()) {
        out.push(...discoverExtensionFilesInDir(resolved));
      } else {
        out.push(resolved);
      }
    }
    return out;
  } catch (err) {
    loadErrors.push({
      path: settingsFilePath,
      error: `Invalid settings.json: ${err instanceof Error ? err.message : String(err)}`,
    });
    return [];
  }
}

/**
 * Discovers and dynamically imports single-file TypeScript & JavaScript `DuplexExtension`
 * modules (`.ts`, `.mts`, `.mjs`, `.js` + `<subdir>/index.*`) in deterministic `pi`-parity precedence order:
 *   1. Explicit CLI `-e / --extension` paths (highest precedence — wins first-mounted verb & valve order)
 *   2. Project `.openskydive/extensions/` + `.openskydive/settings.json` `"extensions"`
 *   3. User global `~/.openskydive/extensions/` + `~/.openskydive/settings.json` `"extensions"`
 *
 * Auto-discovered modules are fault-isolated (`pi` loader parity): a syntax or factory error in one
 * discovered file is recorded in `loadErrors` without crashing healthy extensions or `/reload`.
 */
export async function loadDuplexExtensions(
  explicitPaths: string[] = [],
  opts: LoadExtensionsOptions = {}
): Promise<{
  extensions: DuplexExtension[];
  loadedPaths: string[];
  loadErrors: ExtensionLoadError[];
}> {
  const cwd = opts.cwd ?? process.cwd();
  const autoDiscover = opts.autoDiscover !== false;
  const includeGlobal = opts.includeGlobal ?? (opts.globalDir !== undefined || opts.cwd === undefined);
  const candidateEntries: Array<{ filePath: string; explicit: boolean }> = [];
  const seenPaths = new Set<string>();
  const loadErrors: ExtensionLoadError[] = [];

  const pushUnique = (filePath: string, explicit: boolean) => {
    const normalized = path.resolve(filePath);
    if (!seenPaths.has(normalized)) {
      seenPaths.add(normalized);
      candidateEntries.push({ filePath: normalized, explicit });
    }
  };

  // 1. Explicit CLI `-e / --extension` paths take highest precedence (`pi` Section 4.3 parity)
  for (const raw of explicitPaths) {
    if (!raw?.trim()) continue;
    const resolved = path.resolve(cwd, raw.trim());
    if (!fs.existsSync(resolved)) {
      const msg = `DuplexExtension file not found: ${resolved}`;
      if (opts.isolateExplicitErrors) {
        loadErrors.push({ path: resolved, error: msg });
        continue;
      }
      throw new Error(msg);
    }
    if (fs.statSync(resolved).isDirectory()) {
      const subFiles = discoverExtensionFilesInDir(resolved);
      for (const f of subFiles) pushUnique(f, true);
    } else {
      pushUnique(resolved, true);
    }
  }

  // 2. Project `.openskydive/extensions` + `.openskydive/settings.json` ->
  // 3. Global `~/.openskydive/extensions` + `~/.openskydive/settings.json`
  if (autoDiscover) {
    const localRoot = path.join(cwd, ".openskydive");
    const localDir = path.join(localRoot, "extensions");
    for (const f of discoverExtensionFilesInDir(localDir)) {
      pushUnique(f, false);
    }
    for (const f of discoverSettingsExtensions(path.join(localRoot, "settings.json"), cwd, loadErrors)) {
      pushUnique(f, false);
    }
    if (includeGlobal) {
      const globalDir = opts.globalDir ?? path.join(os.homedir(), ".openskydive", "extensions");
      const globalRoot = opts.globalDir ? path.dirname(opts.globalDir) : path.join(os.homedir(), ".openskydive");
      for (const f of discoverExtensionFilesInDir(globalDir)) {
        pushUnique(f, false);
      }
      for (const f of discoverSettingsExtensions(
        path.join(globalRoot, "settings.json"),
        globalRoot,
        loadErrors
      )) {
        pushUnique(f, false);
      }
    }
  }

  const extensions: DuplexExtension[] = [];
  const loadedPaths: string[] = [];
  const stamp = opts.cacheBust ? `?reload=${Date.now()}_${Math.random().toString(36).slice(2, 7)}` : "";
  const compiledModuleCache = new Map<string, string>();

  for (const { filePath, explicit } of candidateEntries) {
    try {
      const isTsFile = TS_FILE_RE.test(filePath) && !DTS_FILE_RE.test(filePath);
      const needsVirtualCompile =
        isTsFile ||
        (() => {
          const src = fs.readFileSync(filePath, "utf8");
          return src.includes("@openskydive/") || /\.m?ts["']/i.test(src);
        })();
      const importTarget = needsVirtualCompile
        ? await compileExtensionModuleToDataUrl(filePath, stamp, compiledModuleCache)
        : `${pathToFileURL(filePath).href}${stamp}`;
      const mod = await import(importTarget);
      const extracted = await extractExtensionsFromModule(mod, filePath, opts.flags);
      extensions.push(...extracted);
      loadedPaths.push(filePath);
    } catch (err) {
      if (explicit && !opts.isolateExplicitErrors) {
        throw err;
      }
      loadErrors.push({
        path: filePath,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return { extensions, loadedPaths, loadErrors };
}

/**
 * Extracts custom extension CLI flags (`--guide`, `--guide=strict`, `--no-guide`, `--custom-flag value`)
 * alongside built-in OpenSkydive CLI options (`pi` `registerFlag` / `getFlag` CLI parity).
 */
export function extractExtensionCliFlags(rawArgs: readonly string[]): Record<string, DuplexFlagValue> {
  const BUILTIN_VALUE_FLAGS = new Set([
    "-e",
    "--extension",
    "--port",
    "--host",
    "--connect-timeout",
    "--output",
  ]);
  const BUILTIN_BOOL_FLAGS = new Set(["--no-extensions", "-ne", "--help", "-h"]);
  const out: Record<string, DuplexFlagValue> = {};
  const hasSubcmd = Boolean(rawArgs[0] && !rawArgs[0].startsWith("-"));
  const sub = hasSubcmd ? rawArgs[0] : "serve";

  for (let i = 0; i < rawArgs.length; i++) {
    const tok = rawArgs[i];
    if (i === 0 && hasSubcmd) continue;
    if (i === 1 && sub === "run" && !tok.startsWith("-")) continue;

    if (BUILTIN_VALUE_FLAGS.has(tok)) {
      i += 1;
      continue;
    }
    if (BUILTIN_BOOL_FLAGS.has(tok)) {
      continue;
    }
    if (!tok.startsWith("--") || tok === "--") {
      continue;
    }
    const eqIdx = tok.indexOf("=");
    if (eqIdx > 2) {
      const name = tok.slice(2, eqIdx).trim().toLowerCase();
      const val = tok.slice(eqIdx + 1);
      if (!BUILTIN_VALUE_FLAGS.has(`--${name}`) && !BUILTIN_BOOL_FLAGS.has(`--${name}`)) {
        out[name] = val;
      }
      continue;
    }
    const body = tok.slice(2).trim().toLowerCase();
    if (!body) continue;
    if (body.startsWith("no-") && body.length > 3) {
      out[body.slice(3)] = false;
      continue;
    }
    if (i + 1 < rawArgs.length && !rawArgs[i + 1].startsWith("-")) {
      out[body] = rawArgs[++i];
    } else {
      out[body] = true;
    }
  }
  return out;
}
