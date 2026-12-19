/**
 * In-memory Virtual File System (`vfs.*` & `*** Begin Patch`).
 * Supports session-level (`memory.md`, `preferences.md`) and per-task (`v1/notes.md`)
 * virtual files with `list`, `read`, `write`, `append`, `search`, and anchor-based
 * `*** Begin Patch` ... `*** End Patch` incremental mutations.
 */
import type { SpokenTaskState, VfsStateSnapshotPayload } from "./events.js";

/** Hard UTF-8 byte ceiling for full workspace snapshots (`7 MiB`). */
export const MAX_VFS_SNAPSHOT_BYTES = 7 * 1024 * 1024;
const VFS_UTF8_ENCODER = new TextEncoder();

export interface VFSFileEntry {
  path: string;
  content: string;
  revision: number;
  updatedAt: number;
}

export class VirtualFileSystem {
  private files = new Map<string, VFSFileEntry>();
  private mutations = 0;

  get mutationCount(): number {
    return this.mutations;
  }

  /** Monotonically increasing optimistic-concurrency revision across all VFS mutations (`0` at cold start). */
  get revision(): number {
    return this.mutations;
  }

  constructor(initialFiles?: Record<string, string>) {
    const now = Date.now();
    this.files.set("memory.md", {
      path: "memory.md",
      content: initialFiles?.["memory.md"] ?? "# Account Memory\n",
      revision: 0,
      updatedAt: now,
    });
    this.files.set("preferences.md", {
      path: "preferences.md",
      content: initialFiles?.["preferences.md"] ?? "# User Preferences\n",
      revision: 0,
      updatedAt: now,
    });
    if (initialFiles) {
      for (const [k, v] of Object.entries(initialFiles)) {
        if (k !== "memory.md" && k !== "preferences.md") {
          this.write(k, v);
        }
      }
    }
  }

  private normalizePath(p: string): string {
    return p.trim().replace(/^\/+/, "");
  }

  list(prefix = ""): VFSFileEntry[] {
    const norm = this.normalizePath(prefix);
    return Array.from(this.files.values())
      .filter((f) => !norm || f.path.startsWith(norm))
      .sort((a, b) => a.path.localeCompare(b.path));
  }

  read(path: string, offsetLine = 1, limitLines = 200): string {
    const entry = this.files.get(this.normalizePath(path));
    if (!entry) return `(File not found: ${path})`;
    const lines = entry.content.split("\n");
    const start = Math.max(0, offsetLine - 1);
    return lines
      .slice(start, start + limitLines)
      .map((line, idx) => `${start + idx + 1}| ${line}`)
      .join("\n");
  }

  readRaw(path: string): string | undefined {
    return this.files.get(this.normalizePath(path))?.content;
  }

  write(path: string, content: string): VFSFileEntry {
    const norm = this.normalizePath(path);
    const prev = this.files.get(norm);
    const next: VFSFileEntry = {
      path: norm,
      content,
      revision: (prev?.revision ?? 0) + 1,
      updatedAt: Date.now(),
    };
    this.files.set(norm, next);
    this.mutations += 1;
    return next;
  }

  append(path: string, content: string): VFSFileEntry {
    const norm = this.normalizePath(path);
    const prev = this.files.get(norm)?.content ?? "";
    const sep = prev && !prev.endsWith("\n") ? "\n" : "";
    return this.write(norm, `${prev}${sep}${content}`);
  }

  delete(path: string): boolean {
    const ok = this.files.delete(this.normalizePath(path));
    if (ok) this.mutations += 1;
    return ok;
  }

  search(query: string): string {
    const q = query.trim().toLowerCase();
    if (!q) return "(Empty search query)";
    const hits: string[] = [];
    for (const file of this.files.values()) {
      const lines = file.content.split("\n");
      lines.forEach((line, i) => {
        if (line.toLowerCase().includes(q)) {
          hits.push(`${file.path}:${i + 1}: ${line}`);
        }
      });
    }
    return hits.length > 0 ? hits.join("\n") : `(No matches for "${query}")`;
  }

  /**
   * Parses and applies Skydive's `*** Begin Patch` ... `*** End Patch` grammar:
   * - `*** Add File: <path>`
   * - `*** Update File: <path>` (with `@@` context hunks using ` `, `-`, `+` prefixes)
   * - `*** Delete File: <path>`
   */
  applyPatch(patchText: string): { applied: string[]; errors: string[] } {
    const lines = patchText.replace(/\r\n/g, "\n").split("\n");
    const beginIdx = lines.findIndex((l) => l.trim() === "*** Begin Patch");
    const endIdx = lines.findIndex((l) => l.trim() === "*** End Patch");
    if (beginIdx === -1 || endIdx === -1 || endIdx <= beginIdx) {
      return { applied: [], errors: ["Missing *** Begin Patch / *** End Patch markers"] };
    }

    const body = lines.slice(beginIdx + 1, endIdx);
    const applied: string[] = [];
    const errors: string[] = [];

    let i = 0;
    while (i < body.length) {
      const header = body[i].trim();
      if (!header) {
        i++;
        continue;
      }

      if (header.startsWith("*** Add File:")) {
        const path = this.normalizePath(header.slice("*** Add File:".length));
        i++;
        const addedLines: string[] = [];
        while (i < body.length && !body[i].startsWith("*** ")) {
          const line = body[i];
          addedLines.push(line.startsWith("+") ? line.slice(1) : line);
          i++;
        }
        this.write(path, addedLines.join("\n"));
        applied.push(`added ${path}`);
        continue;
      }

      if (header.startsWith("*** Delete File:")) {
        const path = this.normalizePath(header.slice("*** Delete File:".length));
        this.delete(path);
        applied.push(`deleted ${path}`);
        i++;
        continue;
      }

      if (header.startsWith("*** Update File:")) {
        const path = this.normalizePath(header.slice("*** Update File:".length));
        i++;
        const chunkLines: string[] = [];
        while (i < body.length && !body[i].startsWith("*** ")) {
          chunkLines.push(body[i]);
          i++;
        }
        const existing = this.files.get(path);
        if (!existing) {
          errors.push(`Cannot update missing file: ${path}`);
          continue;
        }
        const updated = this.applyUnifiedHunks(existing.content, chunkLines);
        if (updated.ok) {
          this.write(path, updated.content);
          applied.push(`updated ${path}`);
        } else {
          errors.push(`${path}: ${updated.error}`);
        }
        continue;
      }

      i++;
    }

    return { applied, errors };
  }

  private applyUnifiedHunks(
    original: string,
    hunkLines: string[]
  ): { ok: true; content: string } | { ok: false; error: string } {
    const fileLines = original.split("\n");
    const hunks: string[][] = [];
    let current: string[] = [];

    for (const line of hunkLines) {
      if (line.startsWith("@@")) {
        if (current.length > 0) hunks.push(current);
        current = [];
      } else {
        current.push(line);
      }
    }
    if (current.length > 0) hunks.push(current);

    let searchStart = 0;
    for (const hunk of hunks) {
      const oldBlock: string[] = [];
      const newBlock: string[] = [];
      for (const l of hunk) {
        if (l.startsWith("-")) {
          oldBlock.push(l.slice(1));
        } else if (l.startsWith("+")) {
          newBlock.push(l.slice(1));
        } else if (l.startsWith(" ")) {
          oldBlock.push(l.slice(1));
          newBlock.push(l.slice(1));
        } else {
          oldBlock.push(l);
          newBlock.push(l);
        }
      }

      if (oldBlock.length === 0) {
        fileLines.push(...newBlock);
        continue;
      }

      let matchAt = -1;
      for (let pos = searchStart; pos <= fileLines.length - oldBlock.length; pos++) {
        let matches = true;
        for (let k = 0; k < oldBlock.length; k++) {
          if (fileLines[pos + k] !== oldBlock[k]) {
            matches = false;
            break;
          }
        }
        if (matches) {
          matchAt = pos;
          break;
        }
      }

      if (matchAt === -1) {
        return { ok: false, error: `Context anchor not found for: "${oldBlock[0]}"` };
      }

      fileLines.splice(matchAt, oldBlock.length, ...newBlock);
      searchStart = matchAt + newBlock.length;
    }

    return { ok: true, content: fileLines.join("\n") };
  }

  snapshotDigest(maxChars = 1200): string {
    const out: string[] = [];
    for (const f of this.list()) {
      const preview = f.content.trim();
      if (!preview) continue;
      out.push(`### ${f.path} (rev ${f.revision})\n${preview}`);
    }
    const joined = out.join("\n\n");
    return joined.length <= maxChars ? joined : `${joined.slice(0, maxChars)}...`;
  }

  /**
   * Exports a full state snapshot with optimistic `revision` (and optional `tasks`)
   * for cold-start or reconnect sync, enforcing the 7 MiB UTF-8 payload ceiling.
   */
  exportStateSnapshot(tasks?: Iterable<SpokenTaskState>): VfsStateSnapshotPayload {
    const snapshot: VfsStateSnapshotPayload = {
      revision: this.mutations,
      files: this.list().map((f) => ({
        path: f.path,
        content: f.content,
        revision: f.revision,
      })),
      ...(tasks ? { tasks: [...tasks].map((t) => ({ ...t })) } : {}),
    };
    const byteLen = VFS_UTF8_ENCODER.encode(JSON.stringify(snapshot)).byteLength;
    if (byteLen > MAX_VFS_SNAPSHOT_BYTES) {
      throw new Error(
        `OpenSkydive VFS state snapshot exceeds the ${MAX_VFS_SNAPSHOT_BYTES}-byte limit (${byteLen} bytes).`
      );
    }
    return snapshot;
  }

  /**
   * Restores a `VfsStateSnapshotPayload` unless the incoming `revision` is older than
   * the current optimistic-lock `revision` (`force: true` bypasses the version check).
   */
  restoreStateSnapshot(
    snapshot: VfsStateSnapshotPayload,
    opts?: { force?: boolean; activeTasks?: Map<string, SpokenTaskState> }
  ): { applied: boolean; revision: number; conflictRevision?: number } {
    const byteLen = VFS_UTF8_ENCODER.encode(JSON.stringify(snapshot)).byteLength;
    if (byteLen > MAX_VFS_SNAPSHOT_BYTES) {
      throw new Error(
        `OpenSkydive VFS state snapshot exceeds the ${MAX_VFS_SNAPSHOT_BYTES}-byte limit (${byteLen} bytes).`
      );
    }
    if (!opts?.force && snapshot.revision < this.mutations) {
      return {
        applied: false,
        revision: this.mutations,
        conflictRevision: this.mutations,
      };
    }
    const now = Date.now();
    this.files.clear();
    for (const entry of snapshot.files) {
      const norm = this.normalizePath(entry.path);
      if (!norm) continue;
      this.files.set(norm, {
        path: norm,
        content: entry.content,
        revision: Math.max(0, entry.revision),
        updatedAt: now,
      });
    }
    if (!this.files.has("memory.md")) {
      this.files.set("memory.md", {
        path: "memory.md",
        content: "# Account Memory\n",
        revision: 0,
        updatedAt: now,
      });
    }
    if (!this.files.has("preferences.md")) {
      this.files.set("preferences.md", {
        path: "preferences.md",
        content: "# User Preferences\n",
        revision: 0,
        updatedAt: now,
      });
    }
    if (opts?.activeTasks && snapshot.tasks) {
      opts.activeTasks.clear();
      for (const t of snapshot.tasks) {
        opts.activeTasks.set(t.alias, { ...t });
      }
    }
    this.mutations = Math.max(this.mutations, snapshot.revision);
    return { applied: true, revision: this.mutations };
  }
}
