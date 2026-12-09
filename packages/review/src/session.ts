import { constants } from "node:fs";
import { lstat, open, realpath, type FileHandle } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import {
  FilesSchema,
  P4CommandError,
  describeWithIdentity,
  Severity,
  fileArgument,
  fileIdentity,
  fileScope,
  openedWithMappings,
  parse,
  rawBytes,
  revisionSpec,
  type CommandArg,
  type DepotFile,
  type FileIdentity,
  type P4,
  type P4Message,
} from "@rip4/p4";
import { associateReviewContent, reviewSide } from "./annotations.ts";
import { diffEngine, WORKER_LIMITS, type DiffEngine, type DiffLane } from "./diff-engine.ts";
import { countPatch, type PatchCounts } from "./patch.ts";
import type { ChangeSource, FileDiff } from "./index.ts";

export interface RangeScope {
  /** Depot or workspace path pattern, such as `//depot/src/...` or `//client/...`. */
  readonly path?: string;
  /** Folder identity searched recursively (takes precedence over `path`, matching `HistoryFilter`). */
  readonly folder?: FileIdentity;
  /** Restrict to submitted changelists by this user within `[from, to]`. */
  readonly user?: string;
  /** Restrict to specific submitted changelist numbers within `[from, to]`. */
  readonly changes?: readonly number[];
  /** Maximum number of depot files to include in the range manifest (defaults to `MAX_RANGE_FILES`). */
  readonly maxFiles?: number;
}
export type ReviewSource =
  | ChangeSource
  | { kind: "revisions"; file: FileIdentity; before: number; after: number }
  | { kind: "range"; from: number; to: number; scope?: RangeScope };
export interface ReviewFile {
  readonly identity: FileIdentity;
  readonly action: string;
  readonly type: string;
  readonly oldLabel: string;
  readonly newLabel: string;
  readonly estimatedBytes?: number;
  readonly movedFrom?: FileIdentity;
}
interface DepotSide {
  path: FileIdentity;
  suffix: string;
  immutable: boolean;
}
interface Entry extends Omit<ReviewFile, "action" | "oldLabel" | "movedFrom"> {
  action: string;
  oldLabel: string;
  movedFrom?: FileIdentity;
  before?: DepotSide;
  after?: DepotSide;
  beforeType?: string;
  local?: string;
}
/** `context: "file"` shows every line of the file around the changes (the whole-file view). */
export type DiffOptions = { context?: number | "file"; whitespace?: "exact" | "ignore" };
/** The largest side of a text diff (with a diff worker; inline diffs keep 1 MiB, see `diff-engine.ts`). */
export const MAX_REVIEW_BYTES = WORKER_LIMITS.bytes;
/** The most bytes `previewBytes` reads for one side of an image preview. */
export const MAX_PREVIEW_BYTES = 32 * 1024 * 1024;
/** Shown for a file whose diff ran out of its budget; such a result is not kept (R06-10). */
export const DIFF_BUDGET_SUMMARY = "Text diff exceeded computation budget.";
/** True for a result that may succeed on another try (its diff ran out of time). */
export const exceededBudget = (diff: FileDiff) => diff.summary === DIFF_BUDGET_SUMMARY;
/** Default maximum number of depot files included in a range review manifest. */
export const MAX_RANGE_FILES = 10_000;
/** Depot sides per batched print, and the bytes one batched print may stream. */
const BATCH_FILES = 64;
const BATCH_BYTES = 16 * 1024 * 1024;
const BASELINE_CONCURRENCY = 4;
const MAX_MOVE_CHAIN_HOPS = 4;
const TEXT_TYPES = /^(text|unicode|utf8|utf16)(?:\+|$)/;
const added = (action: string) => /add|branch|import/.test(action);
const deleted = (action: string) =>
  action.includes("delete") || action === "purge" || action === "archive";
const empty = new Uint8Array(0);
const text = new TextDecoder("utf-8", { ignoreBOM: true });
class LargeFile extends Error {}
class UnsafeFile extends Error {}

export class RevisionCache {
  private readonly entries = new Map<string, Uint8Array>();
  private readonly counted = new Map<string, PatchCounts>();
  /** Line counts by content identity (see `ReviewSession.countKey`), least recently used first. */
  count(key: string, value?: PatchCounts): PatchCounts | undefined {
    const hit = this.counted.get(key);
    this.counted.delete(key);
    const kept = value ?? hit;
    if (kept) this.counted.set(key, kept);
    if (this.counted.size > 8192) this.counted.delete(this.counted.keys().next().value!);
    return kept;
  }
  private used = 0;
  constructor(private readonly budget = 12 * 1024 * 1024) {}
  get(key: string) {
    const value = this.entries.get(key);
    if (value) {
      this.entries.delete(key);
      this.entries.set(key, value);
    }
    return value;
  }
  put(key: string, value: Uint8Array) {
    if (value.byteLength > this.budget) return;
    const old = this.entries.get(key);
    if (old) this.used -= old.byteLength;
    this.entries.delete(key);
    this.entries.set(key, value);
    this.used += value.byteLength;
    while (this.used > this.budget || this.entries.size > 256) {
      const oldest = this.entries.keys().next().value!;
      this.used -= this.entries.get(oldest)!.byteLength;
      this.entries.delete(oldest);
    }
  }
}

const appendArg = (base: CommandArg, selector: string): CommandArg =>
  typeof base === "string" ? base + selector : Buffer.concat([base, Buffer.from(selector)]);
const suffix = (file: FileIdentity, selector: string): CommandArg =>
  appendArg(fileArgument(file), selector);

interface QueriedFile {
  readonly record: DepotFile;
  readonly identity: FileIdentity;
}

async function queryFiles(
  p4: P4,
  args: readonly CommandArg[],
  maxFiles?: number,
): Promise<{ files: QueriedFile[]; truncated: boolean }> {
  const files: QueriedFile[] = [];
  let truncated = false;
  const allStrings = args.every((arg): arg is string => typeof arg === "string");
  if (allStrings) {
    for await (const record of p4.filesStream([...args])) {
      if (maxFiles !== undefined && files.length >= maxFiles) {
        truncated = true;
        break;
      }
      files.push({ record, identity: fileIdentity({ depotFile: record.depotFile }) });
    }
    return { files, truncated };
  }
  const failures: P4Message[] = [];
  for await (const output of p4.outputs("files", args)) {
    if (output.kind === "stat" && output.record.depotFile) {
      if (maxFiles !== undefined && files.length >= maxFiles) {
        truncated = true;
        break;
      }
      const record = parse(FilesSchema, output.record, { strict: p4.strictSchemas });
      files.push({ record, identity: fileIdentity(output.record) });
    } else if (output.kind === "message" && output.severity >= Severity.Failed) {
      const { kind: _kind, ...message } = output;
      failures.push(message);
    }
  }
  if (failures.length > 0) throw new P4CommandError("files", args, failures);
  return { files, truncated };
}

async function mapConcurrent<T, R>(
  items: readonly T[],
  concurrency: number,
  signal: AbortSignal,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = Array.from<R>({ length: items.length });
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      signal.throwIfAborted();
      const index = next++;
      results[index] = await fn(items[index]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => worker()));
  return results;
}

function movedFromInFilelog(
  record: Record<string, string>,
): { from: FileIdentity; erev: number } | undefined {
  let bestRevIndex = -1;
  let bestSuffix: string | undefined;
  for (const key of Object.keys(record)) {
    const match = /^how(\d+),(\d+)$/.exec(key);
    if (!match || record[key] !== "moved from") continue;
    const revIndex = Number(match[1]);
    if (revIndex > bestRevIndex) {
      bestRevIndex = revIndex;
      bestSuffix = `${match[1]},${match[2]}`;
    }
  }
  if (!bestSuffix) return undefined;
  const fileField = `file${bestSuffix}`;
  if (!record[fileField]) return undefined;
  const from = fileIdentity(record, fileField);
  const erev = Number(record[`erev${bestSuffix}`]?.slice(1)) || 0;
  return { from, erev };
}
function safeInside(root: string, file: string): boolean {
  const part = relative(root, file);
  return !!part && part !== ".." && !part.startsWith(".." + sep) && !isAbsolute(part);
}
async function withStableWorkspaceFile<T>(
  root: string,
  candidate: string,
  signal: AbortSignal,
  action: (file: FileHandle, canonical: string, size: number) => Promise<T>,
): Promise<T> {
  signal.throwIfAborted();
  if ((await lstat(root)).isSymbolicLink())
    throw new UnsafeFile("Workspace root symlink not followed");
  const safeRoot = await realpath(root);
  const path = resolve(candidate);
  if (!isAbsolute(candidate) || !safeInside(resolve(root), path))
    throw new UnsafeFile("Path outside workspace");
  // Check every component. The final descriptor must still match the verified path
  // before any content is read, and NOFOLLOW rejects swaps at the final component.
  const rel = relative(resolve(root), path);
  let walk = safeRoot;
  for (const part of rel.split(sep)) {
    walk = resolve(walk, part);
    if ((await lstat(walk)).isSymbolicLink()) throw new UnsafeFile("Symlink not followed");
  }
  const canonical = await realpath(walk);
  if (!safeInside(safeRoot, canonical) || canonical !== walk)
    throw new UnsafeFile("Path escaped workspace");
  const handle = await open(
    walk,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
  );
  try {
    const [actual, named] = await Promise.all([handle.stat(), lstat(walk)]);
    if (
      !actual.isFile() ||
      named.isSymbolicLink() ||
      actual.ino !== named.ino ||
      actual.dev !== named.dev ||
      (await realpath(walk)) !== canonical
    )
      throw new UnsafeFile("Not a stable regular file");
    signal.throwIfAborted();
    return await action(handle, canonical, actual.size);
  } finally {
    await handle.close();
  }
}

/** Revalidate immediately before giving a platform integration a mapped path. */
export function verifyWorkspaceFile(root: string, candidate: string, signal: AbortSignal) {
  return withStableWorkspaceFile(root, candidate, signal, async (_file, canonical) => canonical);
}

async function safeLocal(
  root: string,
  candidate: string,
  signal: AbortSignal,
  limit = MAX_REVIEW_BYTES,
): Promise<Uint8Array> {
  return withStableWorkspaceFile(root, candidate, signal, async (handle, _canonical, size) => {
    if (size > limit) throw new LargeFile();
    const buffer = new Uint8Array(Math.min(limit + 1, size + 1));
    let offset = 0;
    while (offset < buffer.length) {
      signal.throwIfAborted();
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset > limit || offset > size) throw new LargeFile();
    return buffer.slice(0, offset);
  });
}
function decode(bytes: Uint8Array) {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder("utf-16le").decode(bytes);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder("utf-16be").decode(bytes);
  return text.decode(bytes);
}
/** Perforce text file types, whose line endings a workspace's LineEnd translates. */
function textType(type: string) {
  return /^(?:[kxlc]*text|x?unicode|x?utf8|x?utf16)$/.test(type.split("+")[0] ?? "");
}
/**
 * A workspace text file as stock p4 reads it for diff and submit under the
 * client's LineEnd ("p4 client", LineEnd, Helix Core Command Reference):
 * `local` uses the platform's ending (CRLF on Windows), `win` and `share` read
 * CRLF as LF, `mac` reads CR as LF, `unix` translates nothing.
 */
export function depotLineEnds(
  text: string,
  lineEnd: string,
  platform: NodeJS.Platform = process.platform,
): string {
  switch (lineEnd.toLowerCase()) {
    case "win":
    case "share":
      return text.replace(/\r\n/g, "\n");
    case "mac":
      return text.replace(/\r/g, "\n");
    case "local":
      return platform === "win32" ? text.replace(/\r\n/g, "\n") : text;
    default:
      return text;
  }
}
function lines(value: string, limit: number) {
  let count = 1;
  for (let i = value.indexOf("\n"); i !== -1; i = value.indexOf("\n", i + 1))
    if (++count > limit) throw new LargeFile();
  return count;
}

export class ReviewSession {
  readonly files: readonly ReviewFile[];
  readonly truncated: boolean;
  private readonly entries = new Map<string, Entry>();
  private constructor(
    readonly source: ReviewSource,
    private readonly p4: P4,
    private readonly server: string,
    private readonly root: string,
    private readonly cache: RevisionCache,
    entries: Entry[],
    private readonly diffs: DiffEngine,
    private readonly approvedRoot?: string,
    truncated = false,
  ) {
    this.truncated = truncated;
    this.files = Object.freeze(
      entries.map((entry) => {
        this.entries.set(entry.identity.key, entry);
        const { before: _b, after: _a, local: _l, beforeType: _bt, ...metadata } = entry;
        return Object.freeze(metadata);
      }),
    );
  }
  static async open(
    p4: P4,
    source: ReviewSource,
    options: {
      server: string;
      root?: string;
      /**
       * The workspace root the server resolves for this client and cwd, when
       * the caller knows it; a pending review then needs no `info`.
       */
      effectiveRoot?: string;
      /**
       * The client's LineEnd, when the caller knows it; a pending review that
       * diffs a workspace file otherwise reads it once with `client -o`.
       */
      lineEnd?: string;
      cache?: RevisionCache;
      diffs?: DiffEngine;
    },
    signal: AbortSignal,
  ) {
    const bound = p4.withSignal(signal);
    // Start the diff worker while the manifest loads, so the first diff does not wait for it.
    (options.diffs ?? diffEngine()).warm();
    const entries: Entry[] = [];
    let root = options.root ?? "";
    let prefetched: readonly Record<string, string>[] = [];
    let truncated = false;
    if (source.kind === "pending") {
      // The workspace root as the server resolves it: the caller's when it
      // knows it (`effectiveRoot`), else one `info` (R06-12).
      root = options.effectiveRoot ?? (await bound.info()).clientRoot ?? root;
      // The change's files and their workspace mappings in one command, so
      // neither the first diff nor the first visible files need an fstat.
      const opened = (await openedWithMappings(bound, source.change)).sort(
        (a, b) => Number(added(a.action ?? "")) - Number(added(b.action ?? "")),
      );
      prefetched = opened.map((file) => file.record);
      const openedKeys = new Map(opened.map((item) => [item.identity.key, item]));
      const moved = new Set(
        opened
          .filter((item) => item.action === "move/add" && item.movedIdentity)
          .map((item) => item.movedIdentity!.key),
      );
      for (const file of opened) {
        const action = file.action ?? "";
        if (action === "move/delete" && moved.has(file.identity.key)) continue;
        const origin =
          file.action === "move/add" && file.movedIdentity
            ? openedKeys.get(file.movedIdentity.key)
            : undefined;
        const old = origin ?? file;
        const oldLabel =
          (!added(action) || origin) && typeof old.haveRev === "number" ? `#${old.haveRev}` : "";
        entries.push({
          identity: file.identity,
          action: origin ? "move" : action,
          type: file.type ?? file.headType ?? "unknown",
          oldLabel,
          newLabel: " (workspace)",
          ...(origin ? { movedFrom: origin.identity } : {}),
          ...(oldLabel
            ? { before: { path: old.identity, suffix: oldLabel, immutable: true } }
            : {}),
        });
      }
    } else if (source.kind === "revisions") {
      if (![source.before, source.after].every((n) => Number.isSafeInteger(n) && n > 0))
        throw new Error("Enter positive revision numbers");
      const probe = (await bound.run("files", [revisionSpec(source.file, source.after)]))
        .records[0];
      const old = (await bound.run("files", [revisionSpec(source.file, source.before)])).records[0];
      if (!probe || !old) throw new Error("Both depot revisions must exist");
      const oldLabel = `#${source.before}`,
        newLabel = `#${source.after}`;
      entries.push({
        identity: source.file,
        action: probe.action ?? "edit",
        type: probe.type ?? "unknown",
        ...(old.type ? { beforeType: old.type } : {}),
        oldLabel,
        newLabel,
        ...(!deleted(old.action ?? "")
          ? { before: { path: source.file, suffix: oldLabel, immutable: true } }
          : {}),
        ...(!deleted(probe.action ?? "")
          ? { after: { path: source.file, suffix: newLabel, immutable: true } }
          : {}),
      });
    } else if (source.kind === "range") {
      if (
        !Number.isSafeInteger(source.from) ||
        !Number.isSafeInteger(source.to) ||
        source.from < 1 ||
        source.to < source.from
      )
        throw new Error("Enter an ordered positive changelist range");
      const scope = source.scope;
      const maxFiles = scope?.maxFiles ?? MAX_RANGE_FILES;
      if (!Number.isSafeInteger(maxFiles) || maxFiles < 1)
        throw new Error("Enter a positive maxFiles limit");
      const basePath: CommandArg = scope?.folder
        ? fileScope({ kind: "recursive", directory: scope.folder })
        : scope?.path || "//...";
      if (
        typeof basePath === "string" &&
        (!basePath.startsWith("//") || /[\0\n\r#@]/.test(basePath))
      )
        throw new Error("Enter a depot or workspace path, such as //depot/src/...");
      let scopedChanges: number[] | undefined;
      if (scope?.changes !== undefined) {
        if (!scope.changes.every((n) => Number.isSafeInteger(n) && n >= 1))
          throw new Error("Enter positive changelist numbers");
        scopedChanges = [
          ...new Set(scope.changes.filter((n) => n >= source.from && n <= source.to)),
        ].sort((a, b) => a - b);
      }

      type RangeCandidate = {
        identity: FileIdentity;
        afterRev: number;
        afterAction: string;
        type: string;
      };
      let candidates: RangeCandidate[] = [];
      if (scope?.user || scopedChanges !== undefined) {
        let targetChanges: number[];
        if (scope?.user) {
          const found = await bound.changes({
            status: "submitted",
            user: scope.user,
            path: appendArg(basePath, `@${source.from},${source.to}`),
          });
          const userSet = new Set(found.map((c) => c.change));
          targetChanges =
            scopedChanges !== undefined
              ? scopedChanges.filter((c) => userSet.has(c))
              : [...userSet]
                  .filter((c) => c >= source.from && c <= source.to)
                  .sort((a, b) => a - b);
        } else {
          targetChanges = scopedChanges!;
        }
        const byKey = new Map<string, RangeCandidate>();
        for (let i = 0; i < targetChanges.length && !truncated; i += BATCH_FILES) {
          signal.throwIfAborted();
          const chunk = targetChanges.slice(i, i + BATCH_FILES);
          const args = chunk.map((c) => appendArg(basePath, `@=${c}`));
          const { files } = await queryFiles(bound, args);
          for (const { record, identity } of files) {
            if (record.rev < 1) continue;
            const existing = byKey.get(identity.key);
            if (existing) {
              if (record.rev >= existing.afterRev) {
                existing.afterRev = record.rev;
                existing.afterAction = record.action || "edit";
                existing.type = record.type || "unknown";
              }
            } else if (byKey.size >= maxFiles) {
              truncated = true;
              break;
            } else {
              byKey.set(identity.key, {
                identity,
                afterRev: record.rev,
                afterAction: record.action || "edit",
                type: record.type || "unknown",
              });
            }
          }
        }
        candidates = [...byKey.values()];
      } else {
        const res = await queryFiles(
          bound,
          [appendArg(basePath, `@${source.from},${source.to}`)],
          maxFiles,
        );
        truncated = res.truncated;
        for (const { record, identity } of res.files) {
          if (record.rev < 1) continue;
          candidates.push({
            identity,
            afterRev: record.rev,
            afterAction: record.action || "edit",
            type: record.type || "unknown",
          });
        }
      }

      const beforeByKey = new Map<string, { rev: number; action: string; type: string }>();
      if (source.from > 1 && candidates.length > 0) {
        const chunks: RangeCandidate[][] = [];
        for (let i = 0; i < candidates.length; i += BATCH_FILES)
          chunks.push(candidates.slice(i, i + BATCH_FILES));
        const batches = await mapConcurrent(chunks, BASELINE_CONCURRENCY, signal, async (chunk) => {
          const args = chunk.map((item) => suffix(item.identity, `@${source.from - 1}`));
          return (await queryFiles(bound, args)).files;
        });
        for (const batch of batches) {
          for (const { record, identity } of batch) {
            if (record.rev > 0) {
              beforeByKey.set(identity.key, {
                rev: record.rev,
                action: record.action,
                type: record.type,
              });
            }
          }
        }
      }

      const moveDeleteOrigins = new Map<
        string,
        { identity: FileIdentity; rev: number; type: string }
      >();
      const newDestinations: { entry: Entry; afterAction: string }[] = [];
      for (const item of candidates) {
        const prev = beforeByKey.get(item.identity.key);
        const existedBefore = !!prev && !deleted(prev.action);
        const existsAfter = !deleted(item.afterAction);
        if (!existedBefore && !existsAfter) continue;
        const action = !existedBefore
          ? item.afterAction === "branch" || item.afterAction === "import"
            ? item.afterAction
            : "add"
          : !existsAfter
            ? item.afterAction === "purge" || item.afterAction === "archive"
              ? item.afterAction
              : "delete"
            : item.afterAction === "integrate"
              ? "integrate"
              : "edit";
        const oldLabel = existedBefore ? `#${prev!.rev}` : "";
        const newLabel = `#${item.afterRev}`;
        const entry: Entry = {
          identity: item.identity,
          action,
          type: item.type,
          oldLabel,
          newLabel,
          ...(existedBefore
            ? {
                before: { path: item.identity, suffix: oldLabel, immutable: true },
                beforeType: prev!.type,
              }
            : {}),
          ...(existsAfter
            ? { after: { path: item.identity, suffix: newLabel, immutable: true } }
            : {}),
        };
        entries.push(entry);
        if (existedBefore && !existsAfter && item.afterAction === "move/delete") {
          moveDeleteOrigins.set(item.identity.key, {
            identity: item.identity,
            rev: prev!.rev,
            type: prev!.type,
          });
        } else if (!existedBefore && existsAfter) {
          newDestinations.push({ entry, afterAction: item.afterAction });
        }
      }

      const hasExplicitMoveAdd = newDestinations.some((d) => d.afterAction === "move/add");
      if (newDestinations.length > 0 && (moveDeleteOrigins.size > 0 || hasExplicitMoveAdd)) {
        const toInspect =
          moveDeleteOrigins.size > 0
            ? newDestinations
            : newDestinations.filter((d) => d.afterAction === "move/add");
        const rangeSelector = `@${source.from},${source.to}`;
        const fetchMoveOrigins = async (identities: readonly FileIdentity[]) => {
          const chunks: FileIdentity[][] = [];
          for (let i = 0; i < identities.length; i += BATCH_FILES)
            chunks.push(identities.slice(i, i + BATCH_FILES));
          const map = new Map<string, FileIdentity>();
          const batches = await mapConcurrent(
            chunks,
            BASELINE_CONCURRENCY,
            signal,
            async (chunk) => {
              const args = chunk.map((id) => suffix(id, rangeSelector));
              return (await bound.run("filelog", args)).records;
            },
          );
          for (const records of batches) {
            for (const record of records) {
              if (!record.depotFile) continue;
              const moved = movedFromInFilelog(record);
              if (moved) map.set(fileIdentity(record).key, moved.from);
            }
          }
          return map;
        };

        const initialOrigins = await fetchMoveOrigins(toInspect.map((d) => d.entry.identity));
        const resolved = new Map<string, FileIdentity>();
        const visited = new Map<string, Set<string>>();
        let pendingHops: { destKey: string; current: FileIdentity }[] = [];
        for (const { entry } of toInspect) {
          const origin = initialOrigins.get(entry.identity.key);
          if (!origin) continue;
          resolved.set(entry.identity.key, origin);
          if (!moveDeleteOrigins.has(origin.key)) {
            visited.set(entry.identity.key, new Set([entry.identity.key, origin.key]));
            pendingHops.push({ destKey: entry.identity.key, current: origin });
          }
        }
        for (let hop = 0; hop < MAX_MOVE_CHAIN_HOPS && pendingHops.length > 0; hop++) {
          const uniqueTargets = new Map<string, FileIdentity>();
          for (const item of pendingHops) uniqueTargets.set(item.current.key, item.current);
          const nextOrigins = await fetchMoveOrigins([...uniqueTargets.values()]);
          const nextPending: { destKey: string; current: FileIdentity }[] = [];
          for (const item of pendingHops) {
            const prev = nextOrigins.get(item.current.key);
            if (!prev) continue;
            const seen = visited.get(item.destKey)!;
            if (seen.has(prev.key)) continue;
            seen.add(prev.key);
            resolved.set(item.destKey, prev);
            if (!moveDeleteOrigins.has(prev.key)) {
              nextPending.push({ destKey: item.destKey, current: prev });
            }
          }
          pendingHops = nextPending;
        }

        const pairedOrigins = new Set<string>();
        const externalCandidates: { entry: Entry; origin: FileIdentity }[] = [];
        for (const { entry, afterAction } of toInspect) {
          const origin = resolved.get(entry.identity.key);
          if (!origin) continue;
          const localOrigin = moveDeleteOrigins.get(origin.key);
          if (localOrigin && !pairedOrigins.has(origin.key)) {
            pairedOrigins.add(origin.key);
            entry.movedFrom = localOrigin.identity;
            entry.action = "move";
            entry.oldLabel = `#${localOrigin.rev}`;
            entry.before = { path: localOrigin.identity, suffix: entry.oldLabel, immutable: true };
            entry.beforeType = localOrigin.type;
          } else if (
            afterAction === "move/add" &&
            source.from > 1 &&
            !beforeByKey.has(origin.key)
          ) {
            externalCandidates.push({ entry, origin });
          }
        }

        if (externalCandidates.length > 0) {
          const uniqueExt = new Map<string, FileIdentity>();
          for (const item of externalCandidates) uniqueExt.set(item.origin.key, item.origin);
          const extList = [...uniqueExt.values()];
          const extChunks: FileIdentity[][] = [];
          for (let i = 0; i < extList.length; i += BATCH_FILES)
            extChunks.push(extList.slice(i, i + BATCH_FILES));
          const extBefore = new Map<string, { rev: number; action: string; type: string }>();
          const batches = await mapConcurrent(
            extChunks,
            BASELINE_CONCURRENCY,
            signal,
            async (chunk) => {
              const args = chunk.map((id) => suffix(id, `@${source.from - 1}`));
              return (await queryFiles(bound, args)).files;
            },
          );
          for (const batch of batches) {
            for (const { record, identity } of batch) {
              if (record.rev > 0) {
                extBefore.set(identity.key, {
                  rev: record.rev,
                  action: record.action,
                  type: record.type,
                });
              }
            }
          }
          for (const { entry, origin } of externalCandidates) {
            const prev = extBefore.get(origin.key);
            if (!prev || deleted(prev.action)) continue;
            entry.movedFrom = origin;
            entry.action = "move";
            entry.oldLabel = `#${prev.rev}`;
            entry.before = { path: origin, suffix: entry.oldLabel, immutable: true };
            entry.beforeType = prev.type;
          }
        }

        for (let i = entries.length - 1; i >= 0; i--) {
          const entry = entries[i]!;
          if (pairedOrigins.has(entry.identity.key)) entries.splice(i, 1);
        }
      }
    } else {
      const shelved = source.kind === "shelved";
      const described = await describeWithIdentity(bound, source.change, shelved);
      for (const [i, file] of described.files.entries()) {
        const identity = described.identities[i]!;
        const { action, type } = file;
        const rev = typeof file.rev === "number" ? file.rev : 0;
        const oldRev = shelved ? rev : rev - 1;
        const oldLabel = !added(action) && oldRev > 0 ? `#${oldRev}` : "";
        const newLabel = shelved ? `@=${source.change}` : `#${rev}`;
        entries.push({
          identity,
          action,
          type,
          oldLabel,
          newLabel,
          ...(file.fileSize === undefined ? {} : { estimatedBytes: file.fileSize }),
          ...(oldLabel ? { before: { path: identity, suffix: oldLabel, immutable: true } } : {}),
          ...(!deleted(action)
            ? { after: { path: identity, suffix: newLabel, immutable: !shelved } }
            : {}),
        });
      }
    }
    if (source.kind === "shelved" || source.kind === "submitted") {
      const moves = entries.filter((entry) => entry.action === "move/add");
      const origins = new Set<string>();
      const byKey = new Map(moves.map((entry) => [entry.identity.key, entry]));
      for (let i = 0; i < moves.length; i += 64) {
        const chunk = moves.slice(i, i + 64);
        const shelved = source.kind === "shelved";
        const args = shelved ? ["-Or", "-Rs", "-e", String(source.change)] : ["-m", "1"];
        const paths = chunk.map((entry) =>
          shelved ? fileArgument(entry.identity) : suffix(entry.identity, entry.newLabel),
        );
        const { records } = await bound.run(shelved ? "fstat" : "filelog", [...args, ...paths]);
        for (const record of records) {
          if (!record.depotFile) continue;
          const entry = byKey.get(fileIdentity(record).key);
          if (!entry) continue;
          const integration = Object.keys(record)
            .find((key) => /^how0,\d+$/.test(key) && record[key] === "moved from")
            ?.slice(3);
          const field = shelved
            ? "movedFile"
            : integration === undefined
              ? ""
              : `file${integration}`;
          const from = record[field] ? fileIdentity(record, field) : undefined;
          const rev = shelved
            ? Number(record.movedRev)
            : Number(record[`erev${integration}`]?.slice(1));
          if (!from || !rev) continue;
          origins.add(from.key);
          entry.movedFrom = from;
          entry.oldLabel = `#${rev}`;
          entry.before = { path: from, suffix: entry.oldLabel, immutable: true };
          entry.action = "move";
        }
      }
      for (let i = entries.length - 1; i >= 0; i--) {
        const entry = entries[i]!;
        if (entry.action === "move/delete" && origins.has(entry.identity.key)) entries.splice(i, 1);
      }
    }
    signal.throwIfAborted();
    const session = new ReviewSession(
      Object.freeze({ ...source }),
      p4,
      options.server,
      root,
      options.cache ?? new RevisionCache(),
      entries,
      options.diffs ?? diffEngine(),
      undefined,
      truncated,
    );
    for (const record of prefetched) {
      if (!record.depotFile) continue;
      const key = fileIdentity(record).key;
      if (session.entries.has(key)) session.prefetched.set(key, session.mapped(record));
    }
    if (options.lineEnd !== undefined) session.lineEnd = Promise.resolve(options.lineEnd);
    return session;
  }
  /** The client's LineEnd, read at most once per session (and shared by its restrictions). */
  private lineEnd: Promise<string> | undefined;
  private async workspaceLineEnd(signal: AbortSignal): Promise<string> {
    // Shared by concurrent loads, so not bound to the one that asked first; a
    // failure is retried by the next load.
    this.lineEnd ??= this.p4
      .clientSpec()
      .then((spec) => spec.LineEnd)
      .catch((error: unknown) => {
        this.lineEnd = undefined;
        throw error;
      });
    const lineEnd = await this.lineEnd;
    signal.throwIfAborted();
    return lineEnd;
  }
  private derive(session: ReviewSession) {
    session.lineEnd = this.lineEnd;
    return session;
  }
  /**
   * Workspace mappings from the manifest's own fstat, each used once (by the
   * first load of its file); later loads ask the server again.
   */
  private readonly prefetched = new Map<string, string | undefined>();
  /** Bind a desktop consent to the effective client root, not a server's later remap. */
  async restrictLocalRoot(root: string, signal: AbortSignal): Promise<ReviewSession> {
    signal.throwIfAborted();
    if (this.source.kind !== "pending") return this;
    if (
      !this.root ||
      !isAbsolute(root) ||
      root !== (await realpath(root)) ||
      (await lstat(this.root)).isSymbolicLink() ||
      (await realpath(this.root)) !== root
    )
      throw new UnsafeFile("Workspace root differs from the approved preview root");
    signal.throwIfAborted();
    return this.derive(
      new ReviewSession(
        this.source,
        this.p4,
        this.server,
        this.root,
        this.cache,
        [...this.entries.values()],
        this.diffs,
        root,
        this.truncated,
      ),
    );
  }

  /** A submit review uses the same lazy session restricted to its frozen checklist. */
  restrict(keys: readonly string[]): ReviewSession {
    const selected = new Set(keys);
    return this.derive(
      new ReviewSession(
        this.source,
        this.p4,
        this.server,
        this.root,
        this.cache,
        [...this.entries.values()].filter((entry) => selected.has(entry.identity.key)),
        this.diffs,
        this.approvedRoot,
        this.truncated,
      ),
    );
  }

  private async depot(
    p4: P4,
    side: DepotSide | undefined,
    signal: AbortSignal,
    limit = MAX_REVIEW_BYTES,
  ) {
    if (!side) return empty;
    const key = JSON.stringify([this.server, side.path.key, side.suffix]);
    const hit = side.immutable ? this.cache.get(key) : undefined;
    if (hit) {
      if (hit.byteLength > limit) throw new LargeFile();
      return hit;
    }
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const event of p4.outputs("print", ["-q", suffix(side.path, side.suffix)])) {
      signal.throwIfAborted();
      if (event.kind === "message" && event.severity >= Severity.Warning)
        throw new P4CommandError("print", [side.path.path], [event]);
      if (event.kind !== "text" && event.kind !== "binary") continue;
      size += event.data.byteLength;
      if (size > limit) throw new LargeFile();
      chunks.push(event.data);
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
    if (side.immutable) this.cache.put(key, bytes);
    return bytes;
  }
  /**
   * Depot sides for several files in bounded batches: one `print` (not `-q`, so
   * each file's content follows its own record) for up to BATCH_FILES sides,
   * streaming at most BATCH_BYTES. A side over `limit` comes back as "large";
   * a side the server did not print, or one cut off by the byte bound, is left
   * out, and the caller loads that file on its own when it is needed.
   */
  private async depotMany(
    p4: P4,
    sides: readonly DepotSide[],
    signal: AbortSignal,
    limit: number,
  ): Promise<Map<string, Uint8Array | "large">> {
    const out = new Map<string, Uint8Array | "large">();
    const sideKey = (side: DepotSide) => JSON.stringify([this.server, side.path.key, side.suffix]);
    let pending: DepotSide[] = [];
    for (const side of sides) {
      const key = sideKey(side);
      if (out.has(key)) continue;
      const hit = side.immutable ? this.cache.get(key) : undefined;
      if (hit) out.set(key, hit.byteLength > limit ? "large" : hit);
      else if (!pending.some((item) => sideKey(item) === key)) pending.push(side);
    }
    while (pending.length) {
      // One path once per print, so each record names exactly one requested side.
      const chunk: DepotSide[] = [],
        later: DepotSide[] = [];
      for (const side of pending) {
        if (chunk.length < BATCH_FILES && !chunk.some((item) => item.path.key === side.path.key))
          chunk.push(side);
        else later.push(side);
      }
      pending = later;
      const byPath = new Map(chunk.map((side) => [side.path.key, side]));
      const stop = new AbortController();
      const bounded = p4.withSignal(AbortSignal.any([signal, stop.signal]));
      let current: { side: DepotSide; chunks: Uint8Array[]; size: number } | undefined;
      let streamed = 0;
      const complete = () => {
        if (!current) return;
        const { side, chunks, size } = current;
        current = undefined;
        if (size > limit) return void out.set(sideKey(side), "large");
        const bytes = new Uint8Array(size);
        let offset = 0;
        for (const part of chunks) {
          bytes.set(part, offset);
          offset += part.length;
        }
        if (side.immutable) this.cache.put(sideKey(side), bytes);
        out.set(sideKey(side), bytes);
      };
      try {
        const args = chunk.map((side) => suffix(side.path, side.suffix));
        for await (const event of bounded.outputs("print", args)) {
          signal.throwIfAborted();
          if (event.kind === "stat") {
            complete();
            if (!event.record.depotFile) continue;
            const side = byPath.get(fileIdentity(event.record).key);
            current = side && { side, chunks: [], size: 0 };
            continue;
          }
          if ((event.kind !== "text" && event.kind !== "binary") || !current) continue;
          streamed += event.data.byteLength;
          if (streamed > BATCH_BYTES) {
            current = undefined;
            stop.abort();
            break;
          }
          current.size += event.data.byteLength;
          // Past the cap the rest of this file is not kept; the next record starts another.
          if (current.size <= limit) current.chunks.push(event.data);
          else current.chunks.length = 0;
        }
        complete();
      } catch (error) {
        signal.throwIfAborted();
        if (!stop.signal.aborted) throw error;
      } finally {
        stop.abort();
      }
    }
    return out;
  }
  /** The checked local path a workspace `fstat` record maps to. */
  private mapped(record: Record<string, string> | undefined) {
    if (!record?.clientFile || rawBytes(record, "clientFile")) return undefined;
    const mapped = record.clientFile;
    if (!isAbsolute(mapped) || !safeInside(resolve(this.root), resolve(mapped))) return undefined;
    return mapped;
  }
  /** `localPath` for several files with one `fstat`. */
  private async localPaths(
    entries: readonly Entry[],
    signal: AbortSignal,
  ): Promise<Map<string, string | undefined>> {
    const out = new Map<string, string | undefined>();
    const wanted = entries.filter((entry) => !deleted(entry.action));
    if (this.source.kind !== "pending" || !this.root || !wanted.length) return out;
    if (
      this.approvedRoot &&
      ((await lstat(this.root)).isSymbolicLink() ||
        (await realpath(this.root)) !== this.approvedRoot)
    )
      throw new UnsafeFile("Workspace root differs from the approved preview root");
    for (const entry of wanted) {
      const key = entry.identity.key;
      const early = this.prefetched.get(key);
      this.prefetched.delete(key);
      if (early) out.set(key, early);
    }
    const ask = wanted.filter((entry) => !out.has(entry.identity.key));
    if (!ask.length) return out;
    const byKey = new Set(ask.map((entry) => entry.identity.key));
    const { records } = await this.p4.withSignal(signal).run(
      "fstat",
      ask.map((entry) => fileArgument(entry.identity)),
    );
    for (const record of records) {
      if (!record.depotFile) continue;
      const key = fileIdentity(record).key;
      if (byKey.has(key)) out.set(key, this.mapped(record));
    }
    return out;
  }
  async localPath(key: string, signal: AbortSignal, validate = false): Promise<string | undefined> {
    const entry = this.entries.get(key);
    if (this.source.kind !== "pending" || !entry || deleted(entry.action) || !this.root) return;
    if (
      this.approvedRoot &&
      ((await lstat(this.root)).isSymbolicLink() ||
        (await realpath(this.root)) !== this.approvedRoot)
    )
      throw new UnsafeFile("Workspace root differs from the approved preview root");
    const early = validate ? undefined : this.prefetched.get(key);
    this.prefetched.delete(key);
    const mapped =
      early ??
      this.mapped(
        (await this.p4.withSignal(signal).run("fstat", [fileArgument(entry.identity)])).records[0],
      );
    if (!mapped) return;
    if (validate) {
      return verifyWorkspaceFile(this.approvedRoot ?? this.root, mapped, signal).catch(
        (error: unknown) => {
          signal.throwIfAborted();
          if (error instanceof UnsafeFile || (error as NodeJS.ErrnoException).code === "ENOENT")
            return undefined;
          if ((error as NodeJS.ErrnoException).code)
            throw new UnsafeFile("Mapped file is unavailable");
          throw error;
        },
      );
    }
    return mapped;
  }
  /** Selected manifest entry only; never take a caller-supplied revision or path. */
  async previewBytes(
    key: string,
    signal: AbortSignal,
    limit: number,
    approvedRoot = this.approvedRoot,
  ): Promise<{ before?: Uint8Array; after?: Uint8Array }> {
    signal.throwIfAborted();
    const entry = this.entries.get(key);
    if (!entry || entry.type.startsWith("symlink")) throw new Error("File is not previewable");
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_PREVIEW_BYTES)
      throw new Error("Invalid image input budget");
    const cancel = new AbortController();
    const scoped = AbortSignal.any([signal, cancel.signal]);
    const p4 = this.p4.withSignal(scoped);
    try {
      let local: Uint8Array | undefined;
      if (this.source.kind === "pending" && !deleted(entry.action)) {
        if (
          !approvedRoot ||
          !this.root ||
          (this.approvedRoot && this.approvedRoot !== approvedRoot) ||
          (await lstat(this.root)).isSymbolicLink() ||
          (await realpath(this.root)) !== approvedRoot
        )
          throw new UnsafeFile("Workspace root differs from the approved preview root");
        const path = await this.localPath(key, scoped);
        if (!path) throw new UnsafeFile("No safe workspace mapping");
        local = await safeLocal(approvedRoot, path, scoped, limit);
      }
      const [before, after] = await Promise.all([
        entry.before ? this.depot(p4, entry.before, scoped, limit) : undefined,
        local ?? (entry.after ? this.depot(p4, entry.after, scoped, limit) : undefined),
      ]);
      scoped.throwIfAborted();
      return { ...(before ? { before } : {}), ...(after ? { after } : {}) };
    } catch (error) {
      if (error instanceof LargeFile) throw new Error("Image exceeds the preview input budget");
      if ((error as NodeJS.ErrnoException).code) throw new Error("Image preview is unavailable");
      throw error;
    } finally {
      cancel.abort();
    }
  }

  /** The result for a file that needs no text diff (symlink, binary, known to be large). */
  private early(entry: Entry): FileDiff | undefined {
    const base = this.base(entry);
    if (entry.type.startsWith("symlink") || entry.beforeType?.startsWith("symlink"))
      return { ...base, summary: "Symlink; target is not followed." };
    const afterText = TEXT_TYPES.test(entry.type);
    const beforeText = !entry.beforeType || TEXT_TYPES.test(entry.beforeType);
    if (!afterText || !beforeText) {
      const summary =
        entry.beforeType && entry.beforeType !== entry.type
          ? `File type changed (${entry.beforeType} -> ${entry.type}); no text diff.`
          : "Binary file, no text diff.";
      return { ...base, binary: true, summary };
    }
    if ((entry.estimatedBytes ?? 0) > this.diffs.limits.bytes)
      return { ...base, summary: "Large file, no inline diff." };
    return undefined;
  }
  private base(entry: Entry): FileDiff {
    const { action, type, oldLabel, newLabel, identity } = entry;
    return {
      depotFile: identity.path,
      action,
      type,
      oldLabel,
      newLabel,
      binary: false,
      additions: 0,
      deletions: 0,
    };
  }
  private failed(entry: Entry, error: unknown): FileDiff {
    const base = this.base(entry);
    if (error instanceof LargeFile) return { ...base, summary: "Large file, no inline diff." };
    if (error instanceof UnsafeFile || (error as NodeJS.ErrnoException).code === "ENOENT")
      return { ...base, summary: `Workspace content unavailable: ${(error as Error).message}` };
    throw error;
  }

  /**
   * Load one file's diff. `lane` picks the diff worker: "selected" for the file
   * on screen, "background" for work ahead of it (see `diff-engine.ts`).
   */
  async load(
    key: string,
    signal: AbortSignal,
    options: DiffOptions = {},
    lane: DiffLane = "selected",
  ): Promise<FileDiff> {
    signal.throwIfAborted();
    const entry = this.entries.get(key);
    if (!entry) throw new Error("Unknown review file");
    const early = this.early(entry);
    if (early) return early;
    const abort = new AbortController();
    const scoped = AbortSignal.any([signal, abort.signal]);
    const p4 = this.p4.withSignal(scoped);
    const limit = this.diffs.limits.bytes;
    try {
      const path = await this.localPath(key, scoped);
      if (this.source.kind === "pending" && !deleted(entry.action) && !path)
        throw new UnsafeFile("No safe workspace mapping");
      const local = path
        ? await safeLocal(this.approvedRoot ?? this.root, path, scoped, limit)
        : undefined;
      const [before, after] = await Promise.all([
        this.depot(p4, entry.before, scoped, limit),
        local ?? this.depot(p4, entry.after, scoped, limit),
      ]);
      scoped.throwIfAborted();
      return (await this.build(
        entry,
        path,
        before,
        after,
        !!local,
        options,
        lane,
        scoped,
      )) as FileDiff;
    } catch (error) {
      return this.failed(entry, error);
    } finally {
      abort.abort();
    }
  }

  /**
   * A key for a file's line counts that changes whenever either side's content
   * can have changed: immutable depot revisions by name, a workspace file by
   * its inode, size and times. Undefined when a side is mutable (a shelf).
   */
  private async countKey(entry: Entry, path: string | undefined, options: DiffOptions) {
    let after: unknown = null;
    if (path) {
      const stat = await lstat(path);
      if (!stat.isFile()) return undefined;
      after = ["local", path, stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs];
    } else if (entry.after) {
      if (!entry.after.immutable) return undefined;
      after = [entry.after.path.key, entry.after.suffix];
    }
    const before = entry.before ? [entry.before.path.key, entry.before.suffix] : null;
    return JSON.stringify([this.server, before, after, options.whitespace === "ignore"]);
  }

  /**
   * Load several files for rows ahead of the viewport and for counts, batched
   * (R06-9): their workspace mappings with one `fstat` (none when the manifest
   * brought them), depot sides in bounded `print` batches (`depotMany`), and
   * diffs one at a time on the background lane. `onFile` gets each loaded diff
   * as it is ready. Files in `countOnly` report through `onCount` with their
   * added and deleted lines only: their patches stay in the worker, and a
   * count already known for the same content (`RevisionCache.count`) needs no
   * print and no diff. A file the batch could not fetch is skipped; `load` it
   * on its own when it is needed.
   */
  async loadMany(
    keys: readonly string[],
    signal: AbortSignal,
    options: DiffOptions,
    onFile: (key: string, diff: FileDiff) => void,
    countOnly: ReadonlySet<string> = new Set(),
    onCount: (key: string, counts: PatchCounts) => void = () => {},
  ): Promise<void> {
    signal.throwIfAborted();
    let textual: Entry[] = [];
    for (const key of new Set(keys)) {
      const entry = this.entries.get(key);
      if (!entry) continue;
      const early = this.early(entry);
      if (early) onFile(key, early);
      else textual.push(entry);
    }
    if (!textual.length) return;
    const abort = new AbortController();
    const scoped = AbortSignal.any([signal, abort.signal]);
    const limit = this.diffs.limits.bytes;
    const sideKey = (side: DepotSide) => JSON.stringify([this.server, side.path.key, side.suffix]);
    try {
      const pending = this.source.kind === "pending";
      const paths = await this.localPaths(textual, scoped);
      const countKeys = new Map<string, string>();
      for (const entry of textual) {
        const key = entry.identity.key;
        if (!countOnly.has(key)) continue;
        const path = paths.get(key);
        if (pending && !deleted(entry.action) && !path) continue;
        const id = await this.countKey(entry, path, options).catch(() => undefined);
        if (!id) continue;
        const known = this.cache.count(id);
        if (known) onCount(key, known);
        else countKeys.set(key, id);
      }
      // Files whose counts were known are done.
      textual = textual.filter(
        (entry) => !countOnly.has(entry.identity.key) || countKeys.has(entry.identity.key),
      );
      const sides = textual.flatMap((entry) => [
        ...(entry.before ? [entry.before] : []),
        ...(!pending && entry.after ? [entry.after] : []),
      ]);
      const content = await this.depotMany(this.p4, sides, scoped, limit);
      for (const entry of textual) {
        scoped.throwIfAborted();
        const key = entry.identity.key;
        const counting = countOnly.has(key);
        const side = (item: DepotSide | undefined) => (item ? content.get(sideKey(item)) : empty);
        const left = side(entry.before);
        if (left === undefined) continue;
        try {
          if (left === "large") throw new LargeFile();
          let right: Uint8Array | "large" | undefined, path: string | undefined;
          if (pending && !deleted(entry.action)) {
            path = paths.get(key);
            if (!path) throw new UnsafeFile("No safe workspace mapping");
            right = await safeLocal(this.approvedRoot ?? this.root, path, scoped, limit);
          } else right = side(pending ? undefined : entry.after);
          if (right === undefined) continue;
          if (right === "large") throw new LargeFile();
          const built = await this.build(
            entry,
            path,
            left,
            right,
            !!path,
            options,
            "background",
            scoped,
            counting,
          );
          if (!("depotFile" in built)) {
            const id = countKeys.get(key);
            if (id) this.cache.count(id, built);
            onCount(key, built);
          } else if (!counting) onFile(key, built);
        } catch (error) {
          scoped.throwIfAborted();
          if (error instanceof LargeFile || error instanceof UnsafeFile) {
            if (!counting) onFile(key, this.failed(entry, error));
          } else if (!(error as NodeJS.ErrnoException).code) throw error;
        }
      }
    } finally {
      abort.abort();
    }
  }

  private async build(
    entry: Entry,
    path: string | undefined,
    left: Uint8Array,
    right: Uint8Array,
    local: boolean,
    options: DiffOptions,
    lane: DiffLane,
    signal: AbortSignal,
    countOnly = false,
  ): Promise<FileDiff | PatchCounts> {
    const { oldLabel, newLabel, identity } = entry;
    const base = this.base(entry);
    const before = decode(left);
    let after = decode(right);
    // The depot side is LF; read the workspace side as p4 does under the client LineEnd.
    if (local && textType(entry.type))
      after = depotLineEnds(after, await this.workspaceLineEnd(signal));
    const cap = this.diffs.limits.lines;
    const longest = Math.max(lines(before, cap), lines(after, cap));
    const result = await this.diffs.patch(
      {
        oldName: `${entry.movedFrom?.path ?? identity.path}${oldLabel}`,
        newName: `${identity.path}${newLabel}`,
        before,
        after,
        context:
          options.context === "file" ? longest : Math.max(0, Math.min(100, options.context ?? 3)),
        ignoreWhitespace: options.whitespace === "ignore",
        countOnly,
      },
      lane,
      signal,
    );
    if (result.kind === "large") throw new LargeFile();
    if (result.kind === "budget") return { ...base, summary: DIFF_BUDGET_SUMMARY };
    if (result.kind === "counts")
      return { additions: result.additions, deletions: result.deletions };
    const patch = result.patch;
    const { additions, deletions } = countPatch(patch);
    return associateReviewContent(
      { ...base, patch, additions, deletions, ...(path ? { localPath: path } : {}) },
      {
        ...(entry.before
          ? {
              old: reviewSide(
                JSON.stringify([entry.before.path.key, entry.before.suffix]),
                left,
                before,
                true,
              ),
            }
          : {}),
        ...(entry.after || local
          ? {
              new: reviewSide(
                JSON.stringify([identity.key, newLabel]),
                right,
                after,
                entry.after?.immutable === true,
              ),
            }
          : {}),
      },
    );
  }
}
