import fs from "node:fs";
import * as nodeModule from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  DuplexAgent,
  compileDeclarativeExtension,
  defineDuplexExtension,
  parseDeclarativeExtensionManifest,
  type AsyncDuplexExtension,
  type DeclarativeExtensionManifest,
  type DuplexExtension,
  type DuplexFlagValue,
} from "@openskydive/protocol";
import { parseMidsceneWorkflowYaml } from "./workflow-runner.js";

export interface OpenSkydivePackageManifest {
  extensions?: string[];
  declarative?: Array<string | DeclarativeExtensionManifest>;
  prompts?: string[];
  workflows?: string[];
}

export interface ExtensionLoadError {
  path: string;
  error: string;
}

export interface LoadExtensionsOptions {
  cwd?: string;
  /** Auto-discover `.openskydive/extensions/*.{ts,mjs,js}` (and `<subdir>/index.*`) in `cwd` (default: `true`). */
  autoDiscover?: boolean;
  /** Also discover global `~/.openskydive/extensions` (`pi` `~/.pi/agent/extensions` counterpart). */
  includeGlobal?: boolean;
  /** Optional custom global extensions directory override (primarily for isolated tests). */
  globalDir?: string;
  /** Bust ESM module cache on reload so live file edits take effect immediately (`pi /reload` style). */
  cacheBust?: boolean;
  /** When `true`, also isolate import/factory errors in explicit `-e` paths into `loadErrors` instead of throwing. */
  isolateExplicitErrors?: boolean;
  /** Initial CLI / SDK extension flag values (`--guide`, `--custom-flag=value`) visible during validation. */
  flags?: Record<string, DuplexFlagValue>;
}

const EXT_FILE_RE = /\.(?:m?ts|m?js)$/i;
const DECLARATIVE_EXT_FILE_RE = /\.ext\.json$/i;
const DTS_FILE_RE = /\.d\.m?ts$/i;
const TS_FILE_RE = /\.m?ts$/i;
const SUBDIR_INDEX_CANDIDATES = ["index.ts", "index.mts", "index.mjs", "index.js"];

function isExtensionSourceFile(fileName: string): boolean {
  return EXT_FILE_RE.test(fileName) && !DTS_FILE_RE.test(fileName);
}

function isDeclarativeExtensionFile(fileName: string): boolean {
  return DECLARATIVE_EXT_FILE_RE.test(fileName);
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
    if (
      entry.isFile() &&
      (isExtensionSourceFile(entry.name) || isDeclarativeExtensionFile(entry.name))
    ) {
      discovered.push(fullPath);
    } else if (entry.isDirectory()) {
      const subPkgJson = path.join(fullPath, "package.json");
      if (hasOpenSkydivePackageManifest(subPkgJson)) {
        discovered.push(subPkgJson);
        continue;
      }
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

function hasOpenSkydivePackageManifest(pkgJsonPath: string): boolean {
  if (!fs.existsSync(pkgJsonPath)) return false;
  try {
    const parsed = JSON.parse(fs.readFileSync(pkgJsonPath, "utf8")) as Record<string, unknown>;
    return Boolean(parsed && typeof parsed.openskydive === "object" && parsed.openskydive !== null);
  } catch {
    return false;
  }
}

function discoverPackageManifestsInDir(packagesDir: string): string[] {
  if (!fs.existsSync(packagesDir)) return [];
  let stat: fs.Stats;
  try {
    stat = fs.statSync(packagesDir);
  } catch {
    return [];
  }
  if (!stat.isDirectory()) return [];
  const entries = fs.readdirSync(packagesDir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name)
  );
  const out: string[] = [];
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    const full = path.join(packagesDir, entry.name);
    if (entry.isDirectory()) {
      // Support scoped `@scope/pkg` directories as well as direct `pkg` directories
      if (entry.name.startsWith("@")) {
        out.push(...discoverPackageManifestsInDir(full));
        continue;
      }
      const pkgJson = path.join(full, "package.json");
      if (hasOpenSkydivePackageManifest(pkgJson)) {
        out.push(pkgJson);
      }
    }
  }
  return out;
}

function buildPackageResourceExtension(
  packageName: string,
  pkgDir: string,
  manifest: OpenSkydivePackageManifest,
  loadErrors: ExtensionLoadError[]
): DuplexExtension | null {
  const promptItems: Array<{ stem: string; content: string }> = [];
  const workflowItems: Array<{
    stem: string;
    taskCount: number;
    dslLines: string[];
    prompts: string[];
  }> = [];

  for (const relPrompt of manifest.prompts ?? []) {
    if (typeof relPrompt !== "string" || !relPrompt.trim()) continue;
    const pPath = path.resolve(pkgDir, relPrompt.trim());
    if (!fs.existsSync(pPath)) {
      loadErrors.push({ path: pPath, error: `Prompt file in package "${packageName}" not found: ${pPath}` });
      continue;
    }
    const content = fs.readFileSync(pPath, "utf8").trim();
    if (!content) continue;
    const stem = path
      .basename(pPath)
      .replace(/\.[^.]+$/, "")
      .toLowerCase();
    promptItems.push({ stem, content });
  }

  for (const relWf of manifest.workflows ?? []) {
    if (typeof relWf !== "string" || !relWf.trim()) continue;
    const wfPath = path.resolve(pkgDir, relWf.trim());
    if (!fs.existsSync(wfPath)) {
      loadErrors.push({ path: wfPath, error: `Workflow file in package "${packageName}" not found: ${wfPath}` });
      continue;
    }
    try {
      const parsed = parseMidsceneWorkflowYaml(fs.readFileSync(wfPath, "utf8"));
      const stem = path
        .basename(wfPath)
        .replace(/\.[^.]+$/, "")
        .toLowerCase();
      const dslLines: string[] = [];
      const prompts: string[] = [];
      for (const task of parsed.tasks) {
        for (const step of task.flow ?? []) {
          if (step.dsl) dslLines.push(String(step.dsl).trim());
          else if (step.aiAct || step.ai) prompts.push(String(step.aiAct ?? step.ai).trim());
          else if (step.aiTap) prompts.push(`Click "${step.aiTap}"`);
        }
      }
      workflowItems.push({
        stem,
        taskCount: parsed.tasks.length,
        dslLines,
        prompts,
      });
    } catch (err) {
      loadErrors.push({
        path: wfPath,
        error: `Invalid workflow in package "${packageName}": ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  if (promptItems.length === 0 && workflowItems.length === 0) {
    return null;
  }

  return defineDuplexExtension((pi) => {
    pi.name(`pkg:${packageName}`);
    if (promptItems.length > 0) {
      const combinedSnippet = promptItems.map((p) => p.content).join("\n\n");
      pi.on("before_prompt", (basePrompt) => `${basePrompt}\n\n${combinedSnippet}`);
      for (const p of promptItems) {
        pi.registerCommand(`prompt:${p.stem}`, {
          description: `Run prompt template "${p.stem}" from ${packageName}`,
          handler: (args, ctx) => {
            const rendered = p.content
              .replace(/\$ARGUMENTS/g, args)
              .replace(/\{\{\s*args\s*\}\}/g, args)
              .trim();
            ctx.steer(args && rendered === p.content ? `${rendered}\n\n${args}` : rendered);
            return `Dispatched prompt:${p.stem}`;
          },
        });
      }
    }

    for (const wf of workflowItems) {
      pi.registerCommand(`workflow:${wf.stem}`, {
        description: `Trigger workflow "${wf.stem}" (${wf.taskCount} task(s)) from ${packageName}`,
        handler: (_args, ctx) => {
          for (const block of wf.dslLines) {
            ctx.emitDsl(block);
          }
          if (wf.prompts.length > 0) {
            ctx.steer(wf.prompts.join("\n"));
          }
          return `Triggered workflow:${wf.stem} (${wf.dslLines.length} DSL block(s), ${wf.prompts.length} prompt step(s))`;
        },
      });
    }
  });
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
  throw new Error(
    `Unable to transpile TypeScript extension "${filePath}": install typescript or use Node >= 22.13.`
  );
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
    // Fall through to ESM `import.meta.resolve`
  }
  if (typeof import.meta.resolve === "function") {
    try {
      return import.meta.resolve(spec);
    } catch (err) {
      if (spec === "@openskydive/duplex-core" || spec === "@openskydive/stream") {
        const pkgFolder = spec.split("/")[1];
        try {
          const protoFile = fileURLToPath(import.meta.resolve("@openskydive/protocol"));
          let dir = path.dirname(protoFile);
          for (let depth = 0; depth < 6; depth++) {
            const nmEntry = path.join(
              dir,
              "node_modules",
              "@openskydive",
              pkgFolder,
              "dist",
              "src",
              "index.js"
            );
            if (fs.existsSync(nmEntry)) {
              return pathToFileURL(nmEntry).href;
            }
            const siblingEntry = path.join(dir, pkgFolder, "dist", "src", "index.js");
            if (fs.existsSync(siblingEntry)) {
              return pathToFileURL(siblingEntry).href;
            }
            const parent = path.dirname(dir);
            if (parent === dir) break;
            dir = parent;
          }
        } catch {
          // Fall through and rethrow original resolution error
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

  let rewritten = jsBody;
  let astHandled = false;
  const ts = await loadTypeScriptCompiler();
  if (ts) {
    try {
      const sf = ts.createSourceFile(
        realPath,
        jsBody,
        ts.ScriptTarget.ES2022,
        false,
        ts.ScriptKind.JS
      );
      const spans: Array<{
        start: number;
        end: number;
        spec?: string;
        literalReplacement?: string;
      }> = [];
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
 * Identity helper retained for compatibility: `DuplexKernelEngine` (`useAsync` /
 * `reloadExtensionsAsync`) now mounts `AsyncDuplexExtension` factories natively per session
 * with zero fake `stagingBus` and 100% isolated per-session closure state.
 */
export async function resolveAsyncExtension(
  ext: AsyncDuplexExtension,
  _initialFlags?: Record<string, DuplexFlagValue>
): Promise<DuplexExtension> {
  return ext as unknown as DuplexExtension;
}

async function validateExtensionFactory(
  fn: AsyncDuplexExtension,
  initialFlags?: Record<string, DuplexFlagValue>
): Promise<DuplexExtension> {
  let mountFault: unknown = null;
  const probeProviders = new Set<string>([
    "vllm-omni-duplex",
    "dashscope-omni",
    "gemini-live",
    "openai-compat-sse",
    "mock",
  ]);
  const probe = new DuplexAgent({
    flags: initialFlags,
    extensionHostBindings: {
      registerProvider: (name: string) => probeProviders.add(name.trim()),
      unregisterProvider: (name: string) => probeProviders.delete(name.trim()),
      listProviders: () => [...probeProviders],
    },
    onExtensionError: (_hook, err) => {
      mountFault = err;
    },
  });
  try {
    await probe.useAsync(fn);
  } finally {
    await probe.disposeAsync();
  }
  if (mountFault) {
    throw mountFault;
  }
  return fn as unknown as DuplexExtension;
}

async function extractExtensionsFromModule(
  mod: any,
  sourcePath: string,
  initialFlags?: Record<string, DuplexFlagValue>
): Promise<DuplexExtension[]> {
  const candidate = mod?.default ?? mod?.extension ?? mod?.extensions ?? mod;
  if (typeof candidate === "function") {
    return [await validateExtensionFactory(candidate as AsyncDuplexExtension, initialFlags)];
  }
  if (Array.isArray(candidate) && candidate.every((fn) => typeof fn === "function")) {
    const resolved: DuplexExtension[] = [];
    for (const fn of candidate) {
      resolved.push(await validateExtensionFactory(fn as AsyncDuplexExtension, initialFlags));
    }
    return resolved;
  }
  throw new Error(
    `Invalid DuplexExtension module "${sourcePath}": expected default export from defineDuplexExtension((pi) => { ... }).`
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
    const parsed = JSON.parse(raw) as {
      extensions?: unknown;
      packages?: unknown;
      noExtensions?: unknown;
    };
    if (parsed?.noExtensions === true) return [];
    const items = [
      ...(Array.isArray(parsed?.packages) ? parsed.packages : []),
      ...(Array.isArray(parsed?.extensions) ? parsed.extensions : []),
    ];
    if (items.length === 0) return [];
    const out: string[] = [];
    for (const item of items) {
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
        const pkgJson = path.join(resolved, "package.json");
        if (hasOpenSkydivePackageManifest(pkgJson)) {
          out.push(pkgJson);
        } else {
          out.push(...discoverExtensionFilesInDir(resolved));
        }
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
  const includeGlobal =
    opts.includeGlobal ?? (opts.globalDir !== undefined || opts.cwd === undefined);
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
      const pkgJson = path.join(resolved, "package.json");
      if (hasOpenSkydivePackageManifest(pkgJson)) {
        pushUnique(pkgJson, true);
      } else {
        const subFiles = discoverExtensionFilesInDir(resolved);
        for (const f of subFiles) pushUnique(f, true);
      }
    } else {
      pushUnique(resolved, true);
    }
  }

  if (autoDiscover) {
    const cwdPkgJson = path.join(cwd, "package.json");
    if (hasOpenSkydivePackageManifest(cwdPkgJson)) {
      pushUnique(cwdPkgJson, false);
    }
    const localRoot = path.join(cwd, ".openskydive");
    const localDir = path.join(localRoot, "extensions");
    for (const f of discoverExtensionFilesInDir(localDir)) {
      pushUnique(f, false);
    }
    for (const pkgFile of discoverPackageManifestsInDir(path.join(localRoot, "packages"))) {
      pushUnique(pkgFile, false);
    }
    for (const f of discoverSettingsExtensions(
      path.join(localRoot, "settings.json"),
      cwd,
      loadErrors
    )) {
      pushUnique(f, false);
    }
    if (includeGlobal) {
      const globalDir = opts.globalDir ?? path.join(os.homedir(), ".openskydive", "extensions");
      const globalRoot = opts.globalDir
        ? path.dirname(opts.globalDir)
        : path.join(os.homedir(), ".openskydive");
      for (const f of discoverExtensionFilesInDir(globalDir)) {
        pushUnique(f, false);
      }
      for (const pkgFile of discoverPackageManifestsInDir(path.join(globalRoot, "packages"))) {
        pushUnique(pkgFile, false);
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
  const stamp = opts.cacheBust
    ? `?reload=${Date.now()}_${Math.random().toString(36).slice(2, 7)}`
    : "";
  const compiledModuleCache = new Map<string, string>();

  const loadSingleEntry = async (filePath: string, explicit: boolean): Promise<void> => {
    try {
      if (path.basename(filePath) === "package.json") {
        const pkgRaw = JSON.parse(fs.readFileSync(filePath, "utf8")) as {
          name?: string;
          openskydive?: OpenSkydivePackageManifest;
        };
        const manifest = pkgRaw.openskydive;
        if (!manifest || typeof manifest !== "object") {
          throw new Error(`Missing "openskydive" manifest object in ${filePath}`);
        }
        const pkgDir = path.dirname(filePath);
        const pkgName =
          (typeof pkgRaw.name === "string" && pkgRaw.name.trim()) || path.basename(pkgDir);

        for (const relExt of manifest.extensions ?? []) {
          if (typeof relExt !== "string" || !relExt.trim()) continue;
          const target = path.resolve(pkgDir, relExt.trim());
          if (!fs.existsSync(target)) {
            loadErrors.push({
              path: target,
              error: `Extension "${relExt}" declared in ${filePath} not found`,
            });
            continue;
          }
          if (fs.statSync(target).isDirectory()) {
            for (const sub of discoverExtensionFilesInDir(target)) {
              await loadSingleEntry(sub, explicit);
            }
          } else {
            await loadSingleEntry(target, explicit);
          }
        }

        for (const declItem of manifest.declarative ?? []) {
          if (typeof declItem === "string") {
            const declPath = path.resolve(pkgDir, declItem.trim());
            await loadSingleEntry(declPath, explicit);
          } else if (declItem && typeof declItem === "object") {
            const compiled = compileDeclarativeExtension(
              parseDeclarativeExtensionManifest(declItem as unknown as Record<string, unknown>)
            );
            extensions.push(await validateExtensionFactory(compiled, opts.flags));
          }
        }

        const resourceExt = buildPackageResourceExtension(
          pkgName,
          pkgDir,
          manifest,
          loadErrors
        );
        if (resourceExt) {
          extensions.push(await validateExtensionFactory(resourceExt, opts.flags));
        }
        loadedPaths.push(filePath);
        return;
      }

      if (/\.json$/i.test(filePath)) {
        const rawJson = fs.readFileSync(filePath, "utf8");
        const manifest = parseDeclarativeExtensionManifest(rawJson);
        const compiled = compileDeclarativeExtension(manifest);
        extensions.push(await validateExtensionFactory(compiled, opts.flags));
        loadedPaths.push(filePath);
        return;
      }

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
  };

  for (const { filePath, explicit } of candidateEntries) {
    await loadSingleEntry(filePath, explicit);
  }

  return { extensions, loadedPaths, loadErrors };
}

export function extractExtensionCliFlags(
  rawArgs: readonly string[]
): Record<string, DuplexFlagValue> {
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
