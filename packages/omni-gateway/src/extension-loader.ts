import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { DuplexExtension } from "@openskydive/protocol";

export interface LoadExtensionsOptions {
  cwd?: string;
  /** Auto-discover `.openskydive/extensions/*.{mjs,js}` in `cwd` (default: `true`). */
  autoDiscover?: boolean;
  /** Bust ESM module cache on reload so live file edits take effect immediately (`pi /reload` style). */
  cacheBust?: boolean;
}

function extractExtensionsFromModule(mod: any, sourcePath: string): DuplexExtension[] {
  const candidate = mod?.default ?? mod?.extension ?? mod?.extensions ?? mod;
  if (typeof candidate === "function") {
    return [candidate as DuplexExtension];
  }
  if (Array.isArray(candidate) && candidate.every((fn) => typeof fn === "function")) {
    return candidate as DuplexExtension[];
  }
  throw new Error(
    `Invalid DuplexExtension module "${sourcePath}": expected default export from defineDuplexExtension((bus) => { ... }).`
  );
}

/**
 * Discovers and dynamically imports single-file `DuplexExtension` modules
 * from `.openskydive/extensions/` and explicit `-e / --extension` paths.
 */
export async function loadDuplexExtensions(
  explicitPaths: string[] = [],
  opts: LoadExtensionsOptions = {}
): Promise<{ extensions: DuplexExtension[]; loadedPaths: string[] }> {
  const cwd = opts.cwd ?? process.cwd();
  const autoDiscover = opts.autoDiscover !== false;
  const candidateFiles: string[] = [];

  if (autoDiscover) {
    const localDir = path.join(cwd, ".openskydive", "extensions");
    if (fs.existsSync(localDir) && fs.statSync(localDir).isDirectory()) {
      const entries = fs
        .readdirSync(localDir)
        .filter((f) => f.endsWith(".mjs") || f.endsWith(".js"))
        .sort();
      for (const entry of entries) {
        candidateFiles.push(path.join(localDir, entry));
      }
    }
  }

  for (const raw of explicitPaths) {
    if (!raw?.trim()) continue;
    const resolved = path.resolve(cwd, raw.trim());
    if (!fs.existsSync(resolved)) {
      throw new Error(`DuplexExtension file not found: ${resolved}`);
    }
    if (!candidateFiles.includes(resolved)) {
      candidateFiles.push(resolved);
    }
  }

  const extensions: DuplexExtension[] = [];
  const loadedPaths: string[] = [];
  const stamp = opts.cacheBust ? `?reload=${Date.now()}_${Math.random().toString(36).slice(2, 7)}` : "";

  for (const filePath of candidateFiles) {
    const fileUrl = `${pathToFileURL(filePath).href}${stamp}`;
    const mod = await import(fileUrl);
    const extracted = extractExtensionsFromModule(mod, filePath);
    extensions.push(...extracted);
    loadedPaths.push(filePath);
  }

  return { extensions, loadedPaths };
}
