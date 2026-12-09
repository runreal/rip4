import { constants } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

const MAX_READ_BYTES = 512 * 1024;
const MAX_RULE_BYTES = 16 * 1024;
const MAX_SEARCH_FILE_BYTES = 256 * 1024;
const MAX_SEARCH_FILES = 400;
const MAX_SEARCH_MATCHES = 40;
const SKIP_DIRS = new Set([
  ".git",
  ".hg",
  ".svn",
  ".lab",
  "node_modules",
  "dist",
  "build",
  "target",
  ".next",
  ".turbo",
]);

function safeInside(root: string, candidate: string): boolean {
  const part = relative(root, candidate);
  return (
    part === "" || (!!part && part !== ".." && !part.startsWith(`..${sep}`) && !isAbsolute(part))
  );
}

function isBinaryBuffer(buf: Uint8Array): boolean {
  const len = Math.min(buf.byteLength, 4096);
  for (let i = 0; i < len; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

/**
 * Verify every path component below `workspaceRoot` is a real non-symlink entry
 * and open the file with `O_RDONLY | O_NOFOLLOW` so symlinks or path traversal
 * can never escape the workspace root.
 */
export async function readWorkspaceFileSafely(
  workspaceRoot: string,
  targetPath: string,
  options: { maxBytes?: number; signal?: AbortSignal } = {},
): Promise<{ canonicalPath: string; relativePath: string; content: string; truncated: boolean }> {
  options.signal?.throwIfAborted();
  const maxBytes = options.maxBytes ?? MAX_READ_BYTES;
  const rootStat = await lstat(workspaceRoot);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    throw new Error("Workspace root is unavailable or is a symlink");
  }
  const safeRoot = await realpath(workspaceRoot);
  const resolved = isAbsolute(targetPath) ? resolve(targetPath) : resolve(safeRoot, targetPath);
  if (!safeInside(safeRoot, resolved) || resolved === safeRoot) {
    throw new Error("Path escapes the active workspace root");
  }
  const rel = relative(safeRoot, resolved);
  let walk = safeRoot;
  for (const part of rel.split(sep)) {
    if (!part || part === ".") continue;
    walk = resolve(walk, part);
    const st = await lstat(walk);
    if (st.isSymbolicLink()) throw new Error("Symlinks are not followed during workspace reads");
  }
  const canonical = await realpath(walk);
  if (!safeInside(safeRoot, canonical) || canonical !== walk) {
    throw new Error("Canonical path escaped workspace root");
  }
  const handle = await open(
    walk,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
  );
  try {
    const [actual, named] = await Promise.all([handle.stat(), lstat(walk)]);
    if (!actual.isFile() || actual.dev !== named.dev || actual.ino !== named.ino) {
      throw new Error("Target is not a stable regular file");
    }
    const toRead = Math.min(actual.size, maxBytes);
    const buffer = Buffer.alloc(toRead);
    let offset = 0;
    while (offset < toRead) {
      options.signal?.throwIfAborted();
      const { bytesRead } = await handle.read(buffer, offset, toRead - offset, offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
    }
    const slice = buffer.subarray(0, offset);
    if (isBinaryBuffer(slice)) {
      throw new Error("Target file appears to be binary");
    }
    return {
      canonicalPath: canonical,
      // Forward slashes on every platform: the path is shown to the model and the user.
      relativePath: relative(safeRoot, canonical).split(sep).join("/"),
      content: slice.toString("utf8"),
      truncated: actual.size > maxBytes,
    };
  } finally {
    await handle.close();
  }
}

export interface WorkspaceSearchMatch {
  readonly path: string;
  readonly line: number;
  readonly text: string;
}

/**
 * Bounded, symlink-safe literal substring search inside `workspaceRoot`.
 */
export async function searchWorkspaceSafely(
  workspaceRoot: string,
  query: string,
  options: {
    subpath?: string;
    caseSensitive?: boolean;
    maxMatches?: number;
    signal?: AbortSignal;
  } = {},
): Promise<{ matches: WorkspaceSearchMatch[]; filesScanned: number; truncated: boolean }> {
  const needle = options.caseSensitive ? query : query.toLowerCase();
  if (!needle) return { matches: [], filesScanned: 0, truncated: false };
  const maxMatches = Math.min(
    Math.max(1, options.maxMatches ?? MAX_SEARCH_MATCHES),
    MAX_SEARCH_MATCHES,
  );

  const rootStat = await lstat(workspaceRoot);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    throw new Error("Workspace root is unavailable or is a symlink");
  }
  const safeRoot = await realpath(workspaceRoot);
  let startDir = safeRoot;
  if (options.subpath) {
    const candidate = isAbsolute(options.subpath)
      ? resolve(options.subpath)
      : resolve(safeRoot, options.subpath);
    if (!safeInside(safeRoot, candidate)) {
      throw new Error("Search subpath escapes the active workspace root");
    }
    const rel = relative(safeRoot, candidate);
    let walk = safeRoot;
    for (const part of rel.split(sep)) {
      if (!part || part === ".") continue;
      walk = resolve(walk, part);
      if ((await lstat(walk)).isSymbolicLink()) {
        throw new Error("Symlinks are not followed during workspace search");
      }
    }
    startDir = walk;
  }

  const matches: WorkspaceSearchMatch[] = [];
  let filesScanned = 0;
  let truncated = false;
  const queue: string[] = [startDir];

  while (queue.length > 0 && matches.length < maxMatches) {
    options.signal?.throwIfAborted();
    const current = queue.shift()!;
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (matches.length >= maxMatches) {
        truncated = true;
        break;
      }
      if (entry.isSymbolicLink()) continue;
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) queue.push(full);
        continue;
      }
      if (!entry.isFile()) continue;
      if (filesScanned >= MAX_SEARCH_FILES) {
        truncated = true;
        break;
      }
      filesScanned++;
      try {
        const read = await readWorkspaceFileSafely(safeRoot, full, {
          maxBytes: MAX_SEARCH_FILE_BYTES,
          ...(options.signal ? { signal: options.signal } : {}),
        });
        const lines = read.content.replace(/\r\n/g, "\n").split("\n");
        for (let i = 0; i < lines.length; i++) {
          const lineText = lines[i]!;
          const hay = options.caseSensitive ? lineText : lineText.toLowerCase();
          if (hay.includes(needle)) {
            matches.push({
              path: read.relativePath,
              line: i + 1,
              text: lineText.length > 240 ? `${lineText.slice(0, 240)}…` : lineText,
            });
            if (matches.length >= maxMatches) {
              truncated = true;
              break;
            }
          }
        }
      } catch {
        // Ignore binary or unreadable files during search.
      }
    }
  }

  return { matches, filesScanned, truncated };
}

/**
 * Load bounded project review guidelines (`REVIEW.md` and `AGENTS.md`) from
 * the workspace root if present.
 */
export async function loadWorkspaceProjectRules(
  workspaceRoot: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const sections: string[] = [];
  for (const filename of ["REVIEW.md", "AGENTS.md"]) {
    try {
      const file = await readWorkspaceFileSafely(workspaceRoot, filename, {
        maxBytes: MAX_RULE_BYTES,
        ...(signal ? { signal } : {}),
      });
      if (file.content.trim()) {
        sections.push(`### ${filename}\n\n${file.content.trim()}`);
      }
    } catch {
      // Missing or unreadable rule file is normal.
    }
  }
  return sections.length ? sections.join("\n\n") : undefined;
}
