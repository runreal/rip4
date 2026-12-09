import { PlanBook, planScope, type Plan } from "./plan.ts";
import { lstat, opendir, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import {
  addFiles,
  changeFiles,
  dirs,
  editFiles,
  fileFacts,
  fileHistory,
  fileIdentity,
  fileScope,
  fileSizes,
  scanFiles,
  scanTargetable,
  where,
  workspaceLiteral,
  type ChangeNumber,
  type FileEvent,
  type FileFacts,
  type FileIdentity,
  type FileOutput,
  type FileScope,
  type LocalTarget,
  type P4,
  type Progress,
  type ScanAction,
} from "@rip4/p4";
import { verifyWorkspaceFile, type ReviewSource } from "@rip4/review";
import { workspaceCwd } from "./workspaces.ts";
import type { Workspace } from "./shell.ts";

export type BrowserView = "depot" | "workspace";
export type FileState =
  | "synced"
  | "out of date"
  | "opened"
  | "other open"
  | "locked"
  | "not in depot"
  | "not synced"
  | "symlink"
  | "unsupported path";
export interface FileRow {
  readonly key: string;
  readonly name: string;
  readonly kind: "directory" | "file";
  readonly identity: FileIdentity;
  readonly state: readonly FileState[];
  readonly local?: string;
  readonly disabled?: boolean;
  readonly head?: number;
  readonly change?: ChangeNumber;
  readonly type?: string;
}
export interface FileListing {
  readonly view: BrowserView;
  readonly workspace: string;
  readonly directory: FileIdentity | undefined;
  readonly rows: readonly FileRow[];
}
export const BROWSER_DIRECTORY_LIMIT = 100_000;
export const BROWSER_PAGE_SIZE = 500;
/**
 * One page of a directory listing whose names contain `filter` (case-insensitive).
 * `size` is the page length: the terminal UI shows `BROWSER_PAGE_SIZE`, the
 * desktop its 64-row tool page. An offset past the end shows the last page.
 */
export const browserPage = (
  listing: FileListing,
  filter: string,
  offset: number,
  size = BROWSER_PAGE_SIZE,
) => {
  const needle = filter.toLowerCase().trim();
  const matches = needle
    ? listing.rows.filter((item) => item.name.toLowerCase().includes(needle))
    : listing.rows;
  const start = Math.min(
    Math.max(0, offset),
    Math.floor(Math.max(0, matches.length - 1) / size) * size,
  );
  return {
    rows: matches.slice(start, start + size),
    start,
    total: matches.length,
    next: start + size < matches.length ? start + size : undefined,
  };
};
export type ScanMode = "reconcile" | "clean";
export interface LocalCandidate {
  readonly key: string;
  readonly file: FileIdentity;
  readonly local: string;
  readonly action: string;
  readonly type?: string;
  readonly signature: string;
}
export interface LocalScan {
  readonly workspace: Readonly<Workspace>;
  readonly root: string;
  readonly scope: FileScope;
  readonly mode: ScanMode;
  readonly rows: readonly LocalCandidate[];
  readonly diagnostics: readonly string[];
  readonly skipped: number;
}
/** Redeemed once by `apply`; the fingerprint covers the root and each chosen row's local state. */
export type ScanPlan = Plan<ScanChoice, "scan">;
/** Redeemed once by `execute`; the fingerprint covers the root, mapping, open state and local stamp. */
export type FilePlan = Plan<FilePreview, "file">;
export interface ScanChoice {
  readonly scan: LocalScan;
  readonly rows: readonly LocalCandidate[];
  readonly change: ChangeNumber;
  readonly confirm: boolean;
}
export type FileIntent =
  | { kind: "add" | "edit" | "delete"; change: ChangeNumber; type?: string }
  | { kind: "move"; change: ChangeNumber; destination: string; type?: string }
  | { kind: "revert" | "lock" | "unlock" };
/** A reconcile of one folder, shown filtered to one action (`only`). */
export interface FolderIntentScan {
  readonly mode: "reconcile";
  readonly scope: FileScope;
  readonly only: "add" | "edit" | "delete";
}
/** Refusal for a folder action other than add, edit or delete, or outside the workspace view. */
export const FOLDER_INTENT_REFUSED =
  "Choose an exact file, or scan/sync a mapped workspace folder.";
/**
 * Add, edit or delete on a folder is a reconcile scan of that folder, shown
 * filtered to that action, so the user picks the exact files before any
 * write. Other actions (and any folder in the depot view) need an exact file
 * and are refused with `FOLDER_INTENT_REFUSED`.
 */
export function folderIntentScan(
  intent: FileIntent,
  directory: FileIdentity,
  view: BrowserView = "workspace",
): FolderIntentScan {
  if (
    view !== "workspace" ||
    (intent.kind !== "add" && intent.kind !== "edit" && intent.kind !== "delete")
  )
    throw new Error(FOLDER_INTENT_REFUSED);
  return { mode: "reconcile", scope: { kind: "recursive", directory }, only: intent.kind };
}
/** The rows of a scan a view lists: all of them, or those whose action is `only`. */
export function scanCandidates(
  scan: Pick<LocalScan, "rows"> | undefined,
  only?: string,
): readonly LocalCandidate[] {
  return scan?.rows.filter((row) => !only || row.action === only) ?? [];
}
export interface FilePreview {
  readonly workspace: Readonly<Workspace>;
  readonly root: string;
  readonly intent: FileIntent;
  readonly file: FileIdentity;
  readonly local: string;
  readonly destination?: { readonly file: FileIdentity; readonly local: string };
  readonly opened?: ChangeNumber;
  readonly confirm: boolean;
}
export interface FileReport {
  readonly rows: readonly FileEvent[];
  readonly output: readonly string[];
  readonly failed: boolean;
}
const scanFingerprint = (root: string, rows: readonly (readonly unknown[])[]) =>
  JSON.stringify([root, rows]);
const identity = (name: string) => fileIdentity({ depotFile: name });
const within = (root: string, path: string, allowRoot = false) => {
  const part = relative(root, path);
  return (
    (allowRoot || !!part) && part !== ".." && !part.startsWith(".." + sep) && !isAbsolute(part)
  );
};
const parent = (name: string) => name.slice(0, name.lastIndexOf("/"));
const leaf = (name: string, relativeLocal = false) => {
  const part = relativeLocal ? basename(name) : (name.split("/").at(-1) ?? "");
  return relativeLocal
    ? part
    : part.replace(/%(25|23|40|2A)/gi, (_, code: string) =>
        String.fromCharCode(parseInt(code, 16)),
      );
};
const stat = async (path: string) => {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
};
async function safeLocal(
  root: string,
  path: string,
  { allowMissing = false, directory = false } = {},
): Promise<string> {
  if (!isAbsolute(path) || !within(resolve(root), resolve(path), directory))
    throw new Error("Path is outside the workspace");
  const rootInfo = await stat(resolve(root));
  if (!rootInfo && allowMissing) return resolve(path);
  if (rootInfo?.isSymbolicLink()) throw new Error("Workspace root symlinks are not followed");
  let current = await realpath(root);
  const parts = relative(resolve(root), resolve(path)).split(sep).filter(Boolean);
  for (let i = 0; i < parts.length; i++) {
    current = resolve(current, parts[i]!);
    const item = await stat(current);
    if (!item && allowMissing)
      return current + (i === parts.length - 1 ? "" : sep + parts.slice(i + 1).join(sep));
    if (!item || item.isSymbolicLink() || (i < parts.length - 1 && !item.isDirectory()))
      throw new Error("Symlinks and non-directory workspace ancestors are not followed");
  }
  const item = await stat(current);
  if (item && (directory ? !item.isDirectory() : !item.isFile()))
    throw new Error("Not a regular workspace file");
  return current;
}
/** The server's local syntax for a canonical path below `root` (which may sit under a symlinked ancestor). */
async function clientPath(root: string, local: string): Promise<LocalTarget> {
  return { kind: "local", path: resolve(root, relative(await realpath(root), local)) };
}
/** The depot directory holding `file`, keeping raw bytes when the identity has them. */
function parentDirectory(file: FileIdentity): FileIdentity {
  if (!file.bytes) return identity(parent(file.path));
  const raw = Buffer.from(file.bytes, "hex");
  const bytes = raw.subarray(0, raw.lastIndexOf(0x2f)).toString("hex");
  return Object.freeze({ path: parent(file.path), key: `bytes:${bytes}`, bytes });
}
async function stamp(path: string) {
  const item = await stat(path);
  return item
    ? JSON.stringify([item.dev, item.ino, item.size, item.mtimeMs, item.ctimeMs])
    : "missing";
}

/** Review two depot revisions of one file, oldest first. */
export function revisionReview(
  file: FileIdentity,
  a: number,
  b: number,
): Extract<ReviewSource, { kind: "revisions" }> {
  if (![a, b].every((n) => Number.isSafeInteger(n) && n > 0) || a === b)
    throw new Error("Choose two different revisions");
  return { kind: "revisions", file, before: Math.min(a, b), after: Math.max(a, b) };
}

/**
 * What one row of a file's history opens: that revision against the one
 * before it. The first revision has nothing before it, so it opens the change
 * that submitted it, focused on the file, where it shows as the add.
 */
export function revisionAgainstPrevious(
  file: FileIdentity,
  row: { readonly revision: number; readonly change: number },
): { source: ReviewSource; focus?: readonly string[] } {
  if (!Number.isSafeInteger(row.revision) || row.revision < 1)
    throw new Error("Choose a depot revision");
  if (row.revision === 1) {
    if (!Number.isSafeInteger(row.change) || row.change < 1)
      throw new Error("The revision has no submitted change");
    return { source: { kind: "submitted", change: row.change }, focus: [file.key] };
  }
  return { source: revisionReview(file, row.revision - 1, row.revision) };
}

/**
 * The workspace-relative destination for renaming a file in its own folder.
 * `local` is the file's mapped path under `root`; `name` is a plain base name
 * with no Perforce wildcard (`@ # % *`), path separator or `..`.
 */
export function siblingDestination(root: string, local: string, name: string): string {
  if (!name || name === "." || name === ".." || /[/:\\@%#*\r\n\0]/.test(name))
    throw new Error("Enter a plain destination name");
  const folder = relative(root, dirname(local));
  if (folder.startsWith("..") || isAbsolute(folder))
    throw new Error("The file is outside the workspace root");
  return [...(folder ? folder.split(sep) : []), name].join("/");
}

/**
 * The workspace-relative destination for moving a file into a browsed folder
 * of the workspace tree. `directory` is that folder's identity (`//client` for
 * the root, `//client/a/b` below it); `name` is a plain base name as for
 * `siblingDestination`. A folder outside the client, or one whose name is not
 * representable as text, is refused.
 */
export function folderDestination(client: string, directory: FileIdentity, name: string): string {
  if (!name || name === "." || name === ".." || /[/:\\@%#*\r\n\0]/.test(name))
    throw new Error("Enter a plain destination name");
  const prefix = `//${client}`;
  if (directory.bytes || (directory.path !== prefix && !directory.path.startsWith(prefix + "/")))
    throw new Error("Choose a folder of the active workspace tree");
  const parts = directory.path
    .slice(prefix.length)
    .split("/")
    .filter(Boolean)
    .map((part) => leaf(part));
  if (parts.some((part) => part === "." || part === ".." || part.includes("...")))
    throw new Error("Choose a folder of the active workspace tree");
  return [...parts, name].join("/");
}

export class FileService {
  private readonly scans = new WeakSet<LocalScan>();
  private readonly plans = new PlanBook();
  constructor(
    private readonly p4: P4,
    private readonly user: string,
  ) {}
  private async bind(ws: Workspace, signal: AbortSignal) {
    signal.throwIfAborted();
    const p4 = this.p4
      .with({ client: ws.client, cwd: await workspaceCwd(ws.Root) })
      .withSignal(signal);
    const root = (await p4.info()).clientRoot ?? ws.Root;
    return { p4, root };
  }
  private async verifiedMapping(p4: P4, root: string, file: FileIdentity) {
    const maps = (await where(p4, [fileScope({ kind: "literal", file })])).filter(
      (row) => !row.excluded,
    );
    if (new Set(maps.map((row) => fileIdentity(row.raw, "path").key)).size > 1)
      throw new Error("File maps to multiple workspace paths; choose an unambiguous mapping.");
    const mapped = maps.at(-1);
    if (!mapped?.path || fileIdentity(mapped.raw, "path").bytes)
      throw new Error("File has no safe mapping in the active workspace");
    return {
      path: await safeLocal(root, mapped.path, { allowMissing: true }),
      file: fileIdentity(mapped.raw),
    };
  }
  /** Bind a desktop-only capability to the exact root approved in native UI. */
  async requireDesktopRoot(ws: Workspace, expected: string, signal: AbortSignal): Promise<void> {
    const { root } = await this.bind(ws, signal);
    if (
      (await lstat(ws.Root)).isSymbolicLink() ||
      (await realpath(ws.Root)) !== expected ||
      (await realpath(root)) !== expected
    )
      throw new Error("Effective workspace root differs from the approved folder");
    signal.throwIfAborted();
  }

  /** Main-process integration only: re-resolve the selected literal and recheck the file. */
  async desktopPath(
    ws: Workspace,
    file: FileIdentity,
    signal: AbortSignal,
    expected?: string,
  ): Promise<string> {
    try {
      const { p4, root } = await this.bind(ws, signal);
      const approved = await realpath(ws.Root);
      if (
        (expected !== undefined && expected !== approved) ||
        (await lstat(ws.Root)).isSymbolicLink() ||
        (await realpath(root)) !== approved
      )
        throw new Error("Workspace root differs from the selected workspace");
      const mapped = await this.verifiedMapping(p4, root, file);
      return await verifyWorkspaceFile(approved, mapped.path, signal);
    } catch (error) {
      signal.throwIfAborted();
      if ((error as NodeJS.ErrnoException).code) throw new Error("Mapped file is unavailable");
      throw error;
    }
  }

  private async targetChange(p4: P4, ws: Workspace, change: ChangeNumber) {
    if (change !== "default") {
      const spec = await p4.changeSpec(change);
      if (
        spec.Status !== "pending" ||
        spec.Change !== String(change) ||
        spec.Client !== ws.client ||
        spec.User !== this.user
      )
        throw new Error("Choose a pending changelist in the active workspace");
    }
  }

  async browse(
    ws: Workspace,
    view: BrowserView,
    folder: FileIdentity | undefined,
    signal: AbortSignal,
  ): Promise<FileListing> {
    const { p4, root } = await this.bind(ws, signal);
    const rows = new Map<string, FileRow>();
    const add = (row: FileRow) => {
      if (!rows.has(row.key) && rows.size >= BROWSER_DIRECTORY_LIMIT)
        throw new Error(
          "This directory exceeds the 100,000-entry safety cap. Open a narrower mapped directory.",
        );
      rows.set(row.key, Object.freeze(row));
    };
    if (view === "depot" && !folder) {
      const { records } = await p4.run("depots");
      for (const record of records)
        if (record.name) {
          const entry = identity("//" + record.name);
          add({ key: entry.key, name: record.name, kind: "directory", identity: entry, state: [] });
        }
    } else {
      const directory = folder ?? identity("//" + ws.client);
      if (
        view === "workspace" &&
        directory.path !== `//${ws.client}` &&
        !directory.path.startsWith(`//${ws.client}/`)
      )
        throw new Error("Workspace directories must be under the current client");
      const scope = { kind: "children", directory } as const;
      let localDir: string | undefined;
      const canonicalRoot =
        view === "workspace"
          ? await safeLocal(root, root, { directory: true, allowMissing: true })
          : root;
      const present = new Map<string, { symlink: boolean; folder: boolean }>();
      if (view === "workspace") {
        const encoded = directory.path.slice(ws.client.length + 2).replace(/^\//, "");
        const parts = encoded
          .split("/")
          .filter(Boolean)
          .map((value) => leaf(value));
        localDir = await safeLocal(root, resolve(root, ...parts), {
          directory: true,
          allowMissing: true,
        });
        try {
          const handle = await opendir(localDir);
          for await (const entry of handle) {
            signal.throwIfAborted();
            if (present.size >= BROWSER_DIRECTORY_LIMIT)
              throw new Error(
                "This directory exceeds the 100,000-entry safety cap; open a narrower folder.",
              );
            present.set(entry.name, {
              symlink: entry.isSymbolicLink(),
              folder: entry.isDirectory(),
            });
          }
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
      }
      const virtual: FileIdentity[] = [];
      for (const record of await dirs(p4, [fileScope(scope)])) {
        signal.throwIfAborted();
        if (!record.dir) continue;
        const depot = fileIdentity(record.raw, "dir");
        if (view === "depot")
          add({
            key: depot.key,
            name: leaf(depot.path),
            kind: "directory",
            identity: depot,
            state: [],
          });
        else {
          if (virtual.length >= BROWSER_DIRECTORY_LIMIT)
            throw new Error("Directory limit exceeded");
          virtual.push(depot);
        }
      }
      for (let i = 0; i < virtual.length; i += 128) {
        const batch = virtual
          .slice(i, i + 128)
          .map((directory) => fileScope({ kind: "recursive", directory }));
        for (const map of await where(p4, batch)) {
          if (
            map.excluded ||
            !map.clientFile.endsWith("/...") ||
            fileIdentity(map.raw, "clientFile").bytes
          )
            continue;
          const client = map.clientFile.slice(0, -4),
            name = leaf(client);
          if (parent(client) !== directory.path || present.get(name)?.symlink) continue;
          const item = identity(client);
          add({
            key: item.key,
            name,
            kind: "directory",
            identity: item,
            state: [],
            ...(localDir ? { local: resolve(localDir, name) } : {}),
          });
        }
      }
      const seen = new Set<string>();
      const compact = (facts: FileFacts): FileRow | undefined => {
        // fstat includes deleted heads intentionally, but a missing/deleted
        // head is not browsable unless it still exists on disk or is open.
        const mapped =
          facts.local &&
          !facts.local.bytes &&
          isAbsolute(facts.local.path) &&
          within(root, facts.local.path)
            ? facts.local.path
            : undefined;
        const name = mapped && view === "workspace" ? leaf(mapped, true) : leaf(facts.file.path);
        const onDisk = present.get(name);
        if (
          view === "workspace" &&
          (!mapped ||
            !localDir ||
            relative(resolve(root), dirname(mapped)) !== relative(canonicalRoot, localDir) ||
            onDisk?.folder)
        )
          return;
        if (facts.headAction?.includes("delete") && !facts.action && !onDisk) return;
        const state: FileState[] = [];
        if (onDisk?.symlink || facts.type?.startsWith("symlink")) state.push("symlink");
        if (facts.action) state.push("opened");
        if (facts.others) state.push("other open");
        if (facts.oursLocked || facts.othersLocked || (facts.type?.includes("+l") && facts.others))
          state.push("locked");
        if (facts.have === undefined || (view === "workspace" && !onDisk)) state.push("not synced");
        else if (facts.head !== undefined && facts.have < facts.head) state.push("out of date");
        else state.push("synced");
        seen.add(name);
        return {
          key: facts.file.key,
          name,
          kind: "file",
          identity: facts.file,
          state: Object.freeze(state),
          ...(mapped ? { local: mapped } : {}),
          ...(facts.head === undefined ? {} : { head: facts.head }),
          ...(facts.type ? { type: facts.type } : {}),
          ...(facts.change === undefined ? {} : { change: facts.change }),
        };
      };
      for await (const facts of fileFacts(p4, scope, { mapped: view === "workspace" })) {
        const result = compact(facts);
        if (result) add(result);
      }
      if (view === "workspace" && localDir) {
        const prefix = directory.path.slice(ws.client.length + 2).replace(/^\//, "");
        const displayPrefix = prefix
          .split("/")
          .filter(Boolean)
          .map((value) => leaf(value))
          .join("/");
        for (const [name, item] of present) {
          if (seen.has(name)) continue;
          if (name.includes("...") || /[\r\n\0\\�]/.test(name)) {
            const key = `unsupported:${name}`;
            add({
              key,
              name: JSON.stringify(name),
              kind: item.folder ? "directory" : "file",
              identity: Object.freeze({ path: "", key }),
              state: ["unsupported path"],
              disabled: true,
            });
            continue;
          }
          const entry = workspaceLiteral(
            ws.client,
            displayPrefix ? displayPrefix + "/" + name : name,
          );
          add({
            key: entry.key,
            name,
            kind: item.folder ? "directory" : "file",
            identity: entry,
            local: resolve(localDir, name),
            state: item.symlink ? ["symlink"] : item.folder ? [] : ["not in depot"],
          });
        }
      }
    }
    return Object.freeze({
      view,
      workspace: ws.client,
      directory: folder,
      rows: Object.freeze(
        [...rows.values()].sort(
          (a, b) =>
            Number(b.kind === "directory") - Number(a.kind === "directory") ||
            a.name.localeCompare(b.name) ||
            a.key.localeCompare(b.key),
        ),
      ),
    });
  }

  rootScope(ws: Workspace): FileScope {
    return { kind: "recursive", directory: identity("//" + ws.client) };
  }

  async syncScope(ws: Workspace, row: FileRow, signal: AbortSignal): Promise<FileScope> {
    const { p4, root } = await this.bind(ws, signal);
    if (row.kind === "file") {
      const mapped = await this.verifiedMapping(p4, root, row.identity);
      return { kind: "literal", file: mapped.file };
    }
    const scope = { kind: "recursive", directory: row.identity } as const;
    const mappings = (await where(p4, [fileScope(scope)])).filter((item) => !item.excluded);
    if (!mappings.length) throw new Error("Folder is not mapped in this workspace");
    for (const mapped of mappings) {
      const recursiveLocal =
        mapped.path.endsWith("/...") ||
        (process.platform === "win32" && mapped.path.endsWith("\\..."));
      if (!recursiveLocal || fileIdentity(mapped.raw, "path").bytes)
        throw new Error("Folder does not have a safe workspace mapping");
      await safeLocal(root, mapped.path.slice(0, -4), { directory: true, allowMissing: true });
    }
    return scope;
  }

  async history(ws: Workspace, file: FileIdentity, signal: AbortSignal) {
    const { p4 } = await this.bind(ws, signal);
    const depot = (await where(p4, [fileScope({ kind: "literal", file })]))
      .filter((row) => !row.excluded)
      .at(-1);
    const target = depot ? fileIdentity(depot.raw) : file;
    return { file: target, revisions: await fileHistory(p4, target) };
  }
  /**
   * What "show in review" opens for a browser file: its pending change,
   * focused on the file, while it is open; otherwise its two latest depot
   * revisions.
   */
  async reviewSource(
    ws: Workspace,
    file: { readonly identity: FileIdentity; readonly change?: ChangeNumber },
    signal: AbortSignal,
  ): Promise<{ source: ReviewSource; focus?: readonly string[] }> {
    if (file.change !== undefined)
      return { source: { kind: "pending", change: file.change }, focus: [file.identity.key] };
    const { file: depot, revisions } = await this.history(ws, file.identity, signal);
    const [current, older] = revisions;
    if (!current || !older) throw new Error("This file has fewer than two depot revisions");
    return { source: revisionReview(depot, older.revision, current.revision) };
  }
  async sizes(ws: Workspace, file: FileIdentity, signal: AbortSignal) {
    return fileSizes((await this.bind(ws, signal)).p4, [file]);
  }

  private async gather(
    p4: P4,
    root: string,
    targets: readonly (FileScope | LocalTarget)[],
    mode: ScanMode,
    signal: AbortSignal,
    progress?: (p: Progress) => void,
    only?: ReadonlySet<string>,
  ) {
    const rows: LocalCandidate[] = [],
      diagnostics: string[] = [];
    let skipped = 0;
    for await (const event of scanFiles(p4, mode, targets, { preview: true })) {
      signal.throwIfAborted();
      if (event.kind === "progress") {
        progress?.(event);
        continue;
      }
      if (event.kind === "diagnostic") {
        if (event.failed) throw new Error(event.message.text);
        diagnostics.push(event.message.text);
        continue;
      }
      if (event.kind === "info") {
        diagnostics.push(event.text);
        continue;
      }
      const row = event.row;
      if (only && !only.has(row.file.key)) continue;
      if (!row.local || row.local.bytes) {
        skipped++;
        continue;
      }
      let local: string;
      try {
        local = await safeLocal(root, row.local.path, { allowMissing: true });
      } catch {
        skipped++;
        continue;
      }
      if (rows.length >= BROWSER_DIRECTORY_LIMIT)
        throw new Error("Scan exceeds the 100,000-candidate safety cap. Choose a smaller folder.");
      const signature = JSON.stringify([
        row.file.key,
        row.action,
        row.type,
        row.raw.workRev,
        row.raw.rev,
        await stamp(local),
      ]);
      rows.push(
        Object.freeze({
          key: row.file.key,
          file: row.file,
          local,
          action: row.action,
          ...(row.type ? { type: row.type } : {}),
          signature,
        }),
      );
    }
    return { rows, diagnostics, skipped };
  }
  /**
   * Preview exact files again. A local path names a file exactly unless it
   * contains `*`, which reconcile and clean expand (see LocalTarget); those
   * files are found through their depot directory and kept by identity.
   */
  private async exact(
    p4: P4,
    root: string,
    files: readonly { readonly file: FileIdentity; readonly local: string }[],
    mode: ScanMode,
    signal: AbortSignal,
    progress?: (p: Progress) => void,
  ) {
    const rows: LocalCandidate[] = [];
    const named = files.filter((item) => scanTargetable(item.local));
    for (let start = 0; start < named.length; start += 64) {
      const targets = await Promise.all(
        named.slice(start, start + 64).map((item) => clientPath(root, item.local)),
      );
      rows.push(...(await this.gather(p4, root, targets, mode, signal, progress)).rows);
    }
    const folders = new Map<string, { directory: FileIdentity; keys: Set<string> }>();
    for (const item of files.filter((entry) => !scanTargetable(entry.local))) {
      const directory = parentDirectory(item.file);
      const entry = folders.get(directory.key) ?? { directory, keys: new Set<string>() };
      entry.keys.add(item.file.key);
      folders.set(directory.key, entry);
    }
    for (const { directory, keys } of folders.values()) {
      const scope = { kind: "children", directory } as const;
      rows.push(...(await this.gather(p4, root, [scope], mode, signal, progress, keys)).rows);
    }
    return rows;
  }
  async scan(
    ws: Workspace,
    scope: FileScope,
    mode: ScanMode,
    signal: AbortSignal,
    progress?: (p: Progress) => void,
  ): Promise<LocalScan> {
    const { p4, root } = await this.bind(ws, signal);
    let literal: { file: FileIdentity; local: string } | undefined;
    if (scope.kind === "literal") {
      const mapped = await this.verifiedMapping(p4, root, scope.file);
      literal = { file: mapped.file, local: mapped.path };
    } else {
      // An explicit workspace directory is required before the SDK walks disk.
      const folder = scope.directory.path;
      if (
        scope.directory.bytes ||
        (folder !== `//${ws.client}` && !folder.startsWith(`//${ws.client}/`))
      )
        throw new Error("Scan a workspace directory (not a depot-wide pattern)");
      const relativeName = folder
        .slice(ws.client.length + 2)
        .split("/")
        .filter(Boolean)
        .map((part) => leaf(part))
        .join(sep);
      await safeLocal(root, resolve(root, relativeName), { directory: true });
    }
    const result = literal
      ? {
          rows: await this.exact(p4, root, [literal], mode, signal, progress),
          diagnostics: [],
          skipped: 0,
        }
      : await this.gather(p4, root, [scope], mode, signal, progress);
    const frozen = Object.freeze({
      workspace: Object.freeze({ ...ws }),
      root,
      scope: Object.freeze({ ...scope }),
      mode,
      rows: Object.freeze(result.rows),
      diagnostics: Object.freeze(result.diagnostics),
      skipped: result.skipped,
    });
    this.scans.add(frozen);
    return frozen;
  }
  choose(scan: LocalScan, keys: readonly string[], change: ChangeNumber): ScanPlan {
    if (!this.scans.has(scan)) throw new Error("Run a new scan");
    const requested = new Set(keys);
    const rows = scan.rows.filter((row) => requested.has(row.key));
    if (!rows.length || rows.length !== requested.size)
      throw new Error("Choose exact reviewed candidates");
    const starred = rows.find((row) => !scanTargetable(row.local));
    if (scan.mode === "clean" && starred)
      throw new Error(
        `Perforce clean expands * in a local path, so ${basename(starred.local)} cannot be cleaned alone. Use stock p4 for it.`,
      );
    return this.plans.issue(
      "scan",
      planScope(scan.workspace),
      scanFingerprint(
        scan.root,
        rows.map((row) => [row.key, row.signature]),
      ),
      { scan, rows: Object.freeze(rows), change, confirm: scan.mode === "clean" },
    );
  }
  async apply(
    ws: Workspace,
    plan: ScanPlan,
    confirmed: boolean,
    signal: AbortSignal,
    progress?: (p: Progress) => void,
  ): Promise<FileReport> {
    const expected = {
      kind: "scan",
      scope: planScope(ws),
      stale: "Workspace changed. Scan again.",
      drift: "Workspace root or local changes no longer match the preview. Scan again.",
    };
    this.plans.check(plan, expected.kind, expected.scope, expected.stale);
    if (plan.confirm && !confirmed) throw new Error("Confirm the clean preview");
    const { p4, root } = await this.bind(ws, signal);
    if (plan.scan.mode === "reconcile") await this.targetChange(p4, ws, plan.change);
    await this.plans.redeem(plan, expected, async () => {
      const current = new Map<string, LocalCandidate>();
      for (const item of await this.exact(p4, root, plan.rows, plan.scan.mode, signal, progress))
        current.set(item.key, item);
      // An extra row reported for a chosen path is drift as much as a changed one.
      const seen = plan.rows.map((row) => [row.key, current.get(row.key)?.signature]);
      if (current.size !== plan.rows.length) seen.push(["", String(current.size)]);
      return { fingerprint: scanFingerprint(root, seen), value: undefined };
    });
    const report = { rows: [] as FileEvent[], output: [] as string[], failed: false };
    const locals = await Promise.all(plan.rows.map((row) => clientPath(root, row.local)));
    const batches = <T>(items: readonly T[], run: (batch: T[]) => AsyncIterable<FileOutput>) =>
      (async () => {
        for (let start = 0; start < items.length; start += 64)
          await this.events(run(items.slice(start, start + 64)), report, progress);
      })();
    if (plan.scan.mode === "clean") await batches(locals, (batch) => scanFiles(p4, "clean", batch));
    else {
      // Each reviewed candidate opens with the stock command for its action:
      // reconcile expands * in an exact local path, and add -f, edit and
      // delete name the file exactly (see LocalTarget).
      const change = plan.change;
      for (const action of ["add", "edit", "delete"] as ScanAction[]) {
        const chosen = plan.rows.flatMap((row, i) => (row.action === action ? [i] : []));
        await (action === "add"
          ? batches(
              chosen.map((i) => locals[i]!),
              (batch) => addFiles(p4, { change }, batch),
            )
          : batches(
              chosen.map((i) => plan.rows[i]!.file),
              (batch) => editFiles(p4, { kind: action, change }, batch),
            ));
      }
    }
    const reported = new Set(report.rows.map((row) => row.file.key));
    if (plan.rows.some((row) => !reported.has(row.key))) {
      report.failed = true;
      report.output.push(
        "Perforce did not report every selected file. Refresh to verify the current state.",
      );
    }
    return report;
  }

  async planFile(
    ws: Workspace,
    file: FileIdentity,
    intent: FileIntent,
    signal: AbortSignal,
  ): Promise<FilePlan> {
    const { fingerprint, body } = await this.surveyFile(ws, file, intent, signal);
    return this.plans.issue("file", planScope(ws), fingerprint, body);
  }
  private async surveyFile(
    ws: Workspace,
    file: FileIdentity,
    intent: FileIntent,
    signal: AbortSignal,
  ): Promise<{ fingerprint: string; body: FilePreview }> {
    const { p4, root } = await this.bind(ws, signal);
    const mapped = await this.verifiedMapping(p4, root, file);
    if ("change" in intent) await this.targetChange(p4, ws, intent.change);
    let opened: ChangeNumber | undefined;
    for await (const facts of fileFacts(p4, { kind: "literal", file: mapped.file })) {
      if (facts.action) opened = facts.change;
      if (
        (facts.moved || facts.action?.startsWith("move/")) &&
        ["revert", "delete", "move"].includes(intent.kind)
      )
        throw new Error(
          "This action would affect both halves of a pending move. Review the pair in the changelist manager.",
        );
    }
    let destination: FilePlan["destination"];
    if (intent.kind === "move") {
      if (opened !== undefined && opened !== intent.change)
        throw new Error("Choose the source file's current changelist");
      const target = await this.verifiedMapping(
        p4,
        root,
        workspaceLiteral(ws.client, intent.destination),
      );
      if (await stat(target.path)) throw new Error("The move destination already exists locally");
      if (!(await stat(dirname(target.path)))?.isDirectory())
        throw new Error("Create the destination folder first");
      for await (const facts of fileFacts(p4, { kind: "literal", file: target.file })) {
        if (facts.headAction && !facts.headAction.includes("delete"))
          throw new Error("The move destination already exists in the depot");
      }
      destination = Object.freeze({ file: target.file, local: target.path });
    }
    if (
      (intent.kind === "revert" || intent.kind === "lock" || intent.kind === "unlock") &&
      opened === undefined
    )
      throw new Error("Open the file in this workspace first");
    const body: FilePreview = {
      workspace: Object.freeze({ ...ws }),
      root,
      intent: Object.freeze({ ...intent }),
      file: mapped.file,
      local: mapped.path,
      ...(destination ? { destination } : {}),
      ...(opened === undefined ? {} : { opened }),
      confirm: ["move", "delete", "revert"].includes(intent.kind),
    };
    return {
      body,
      fingerprint: JSON.stringify([
        root,
        mapped.file.key,
        mapped.path,
        opened,
        await stamp(mapped.path),
        destination?.file.key,
        destination?.local,
      ]),
    };
  }

  async execute(
    ws: Workspace,
    plan: FilePlan,
    confirmed: boolean,
    signal: AbortSignal,
  ): Promise<FileReport> {
    const expected = {
      kind: "file",
      scope: planScope(ws),
      stale: "Workspace changed. Preview again.",
      drift: "The reviewed file changed. Preview again.",
    };
    this.plans.check(plan, expected.kind, expected.scope, expected.stale);
    if (plan.confirm && !confirmed) throw new Error("Confirm the exact selected file");
    await this.plans.redeem(plan, expected, async () => ({
      fingerprint: (await this.surveyFile(ws, plan.file, plan.intent, signal)).fingerprint,
      value: undefined,
    }));
    const { p4, root } = await this.bind(ws, signal);
    const report = { rows: [] as FileEvent[], output: [] as string[], failed: false };
    const { intent } = plan;
    switch (intent.kind) {
      case "add":
        await this.events(addFiles(p4, intent, [await clientPath(root, plan.local)]), report);
        break;
      case "edit":
      case "delete":
        await this.events(
          editFiles(p4, { ...intent, kind: intent.kind as "edit" | "delete" }, [plan.file]),
          report,
        );
        break;
      case "move":
        if (plan.opened === undefined) {
          await this.events(
            editFiles(p4, { kind: "edit", change: intent.change }, [plan.file]),
            report,
          );
          if (report.failed || !report.rows.length) return report;
        }
        const before = report.rows.length;
        await this.events(
          editFiles(
            p4,
            {
              kind: "move",
              change: intent.change,
              destination: plan.destination!.file,
              ...(intent.type ? { type: intent.type } : {}),
            },
            [plan.file],
          ),
          report,
        );
        if (report.rows.length === before) {
          report.failed = true;
          report.output.push("Move was not acknowledged; check the source file’s open state.");
        }
        break;
      default:
        for await (const event of changeFiles(p4, { kind: intent.kind, change: plan.opened! }, [
          plan.file,
        ])) {
          if (event.kind === "diagnostic") {
            report.output.push(event.message.text);
            report.failed ||= event.failed;
          } else
            report.rows.push({
              file: event.identity,
              action: event.record.action ?? intent.kind,
              raw: event.record,
            });
        }
    }
    if (!report.rows.length) {
      report.failed = true;
      if (!report.output.length)
        report.output.push("Perforce did not report a result for the selected file.");
    }
    return report;
  }
  private async events(
    stream: AsyncIterable<FileOutput>,
    report: { rows: FileEvent[]; output: string[]; failed: boolean },
    progress?: (p: Progress) => void,
  ) {
    for await (const event of stream) {
      if (event.kind === "file") report.rows.push(event.row);
      else if (event.kind === "info") report.output.push(event.text);
      else if (event.kind === "progress") progress?.(event);
      else {
        report.output.push(event.message.text);
        report.failed ||= event.failed;
      }
    }
  }
}
