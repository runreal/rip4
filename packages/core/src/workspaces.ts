import { PlanStaleError } from "./errors.ts";
import { PlanBook, type Plan } from "./plan.ts";
import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import { dirname, isAbsolute } from "node:path";
import {
  P4CommandError,
  clientFields,
  clientName,
  deleteWorkspace,
  have,
  fileScope,
  type CommandArg,
  type FileScope,
  saveWorkspace,
  streams,
  syncEvents,
  workspaceSpec,
  type ClientField,
  type P4,
  type Progress,
  type StreamSummary,
  type SyncEvent,
  type SyncOptions,
  type WorkspaceDraft,
  type WorkspaceSpec,
} from "@rip4/p4";
export type { WorkspaceDraft, WorkspaceSpec, StreamSummary } from "@rip4/p4";
export type SyncMode = "normal" | "force" | "metadata";
const modeOptions = (mode: SyncMode): SyncOptions => ({
  force: mode === "force",
  metadataOnly: mode === "metadata",
});
/** A sync form as typed: each field may be blank. */
export interface SyncForm {
  /** A folder of the workspace; blank syncs the whole workspace. */
  readonly folder?: string | undefined;
  /** A submitted changelist number; blank syncs to the pinned head. */
  readonly revision?: string | undefined;
  /** `normal`, `force` or `metadata`; blank is `normal`. */
  readonly mode?: string | undefined;
}
/** The scope of `WorkspaceService.preview` a sync form asks for; throws with user copy when it is invalid. */
export function parseSyncForm(form: SyncForm): {
  folder?: string;
  change?: number;
  mode: SyncMode;
} {
  const folder = form.folder?.trim();
  const revision = form.revision?.trim();
  const mode = form.mode?.trim() || "normal";
  if (revision && !/^\d+$/.test(revision))
    throw new Error("Enter a positive submitted changelist number");
  if (mode !== "normal" && mode !== "force" && mode !== "metadata")
    throw new Error("Mode must be normal, force or metadata");
  return {
    ...(folder ? { folder } : {}),
    ...(revision ? { change: Number(revision) } : {}),
    mode,
  };
}
/**
 * What a new workspace is based on: a template workspace (`client -t`) or a
 * stream, never both. Blank fields are absent; throws with user copy.
 */
export function parseNewWorkspace(form: {
  readonly template?: string | undefined;
  readonly stream?: string | undefined;
}): { template?: string; stream?: string } {
  const template = form.template?.trim();
  const stream = form.stream?.trim();
  if (template && stream) throw new Error("Choose either a template workspace or a stream");
  if (template) clientName(template);
  return { ...(template ? { template } : {}), ...(stream ? { stream } : {}) };
}
/** What a sync in this mode does to the workspace, for a confirmation. */
export function syncImpact(mode: SyncMode): string {
  return mode === "force"
    ? "Force (-f) can overwrite writable workspace files."
    : mode === "metadata"
      ? "Metadata only (-k) changes the have list without transferring files."
      : "Normal sync changes workspace files and the have list.";
}
export interface SyncSummary {
  readonly files: number;
  readonly bytes: number;
}
export interface SyncPreview extends SyncSummary {
  readonly client: string;
  readonly root: string;
  readonly target: string;
  readonly scope?: FileScope;
  readonly revision: number;
  readonly mode: SyncMode;
  readonly sample: readonly SyncEvent[];
}
/** Redeemed once by `WorkspaceService.execute`; the fingerprint covers the spec, root and have state. */
export type SyncPlan = Plan<SyncPreview, "sync">;
export type WorkspaceEdit = Plan<WorkspaceEditBody, "workspace-edit">;
export interface WorkspaceEditBody {
  readonly original: WorkspaceSpec;
  readonly draft: Readonly<WorkspaceDraft>;
  readonly impact: string | undefined;
  readonly removedMappings: readonly string[];
  readonly addedMappings: readonly string[];
}
export interface SyncReport {
  readonly updated: number;
  readonly failed: number;
  readonly cancelled: boolean;
  readonly attention: readonly Extract<SyncEvent, { kind: "notice" }>[];
  readonly rows: readonly SyncEvent[];
  readonly reconciled?: {
    readonly summary: SyncSummary;
    readonly haveSample: number;
    readonly openedSample: number;
  };
  readonly reconcileError?: string;
}
/**
 * Why this machine must not sync or change files in a workspace, or undefined
 * when it may. A `Host` lock is compared case-insensitively, as the server does
 * (observed on P4D 2026.1/3141402: a client with `Host` in capitals syncs from
 * the lower-case host; one with another host is refused with "can only be used
 * from host"). A workspace without a `Host` is local only when its root or one
 * of its alternate roots is a directory here, so another machine's unlocked
 * workspace is never synced into this machine's copy of its path.
 */
export async function remoteReason(
  workspace: {
    readonly Host?: string;
    readonly Root: string;
    readonly altRoots?: readonly string[];
  },
  localHost: string,
): Promise<string | undefined> {
  const host = workspace.Host?.trim();
  if (host)
    return host.toLowerCase() === localHost.toLowerCase()
      ? undefined
      : `belongs to host ${host}; this machine is ${localHost}`;
  for (const root of [workspace.Root, ...(workspace.altRoots ?? [])]) {
    if (!isAbsolute(root)) continue;
    try {
      if ((await stat(root)).isDirectory()) return undefined;
    } catch (error) {
      if (!["ENOENT", "ENOTDIR", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? ""))
        throw error;
    }
  }
  return "has no Host and its root does not exist on this machine; set Host to this machine or create the root first";
}
export class RemoteWorkspaceError extends Error {
  override name = "RemoteWorkspaceError";
  constructor(client: string, reason: string) {
    super(`Workspace ${client} ${reason}. Syncing and file changes are refused here.`);
  }
}

export async function workspaceCwd(root: string): Promise<string> {
  if (!isAbsolute(root)) return process.cwd();
  for (let candidate = root; ; candidate = dirname(candidate)) {
    try {
      if ((await stat(candidate)).isDirectory()) return candidate;
    } catch (error) {
      if (!["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    }
    if (dirname(candidate) === candidate) return process.cwd();
  }
}
const materialIdentity = (spec: WorkspaceSpec) =>
  JSON.stringify(
    Object.entries(spec.fields)
      .filter(([key]) => key !== "Access" && key !== "Update")
      .sort(([a], [b]) => a.localeCompare(b)),
  );
export const draftFrom = (spec: WorkspaceSpec): WorkspaceDraft => ({
  name: spec.name,
  root: spec.root,
  options: spec.options,
  lineEnd: spec.lineEnd,
  view: spec.view,
  altRoots: spec.altRoots,
  ...(spec.fields.Description !== undefined ? { description: spec.fields.Description } : {}),
  ...(spec.stream ? { stream: spec.stream } : {}),
});
function validateDraft(draft: WorkspaceDraft) {
  clientName(draft.name);
  if (!isAbsolute(draft.root)) throw new Error("Workspace root must be an absolute local path");
}
function scopedSyncArg(scope: FileScope, rev: number): CommandArg {
  const exact = fileScope(scope),
    tag = `@${rev}`;
  return typeof exact === "string" ? exact + tag : Buffer.concat([exact, Buffer.from(tag)]);
}
function target(client: string, path?: string): string {
  const trimmed = path?.trim() || "";
  if (/[\r\n\0@#]/.test(trimmed) || trimmed.split("/").includes("..") || trimmed.startsWith("-"))
    throw new Error(
      "Enter a workspace-relative folder or //depot/folder; choose the changelist separately",
    );
  if (!trimmed) return `//${client}/...`;
  const prefix = trimmed.startsWith("//") ? trimmed : `//${client}/${trimmed}`;
  return prefix.endsWith("...") ? prefix : `${prefix.replace(/\/+$/, "")}/...`;
}

const syncFingerprint = (spec: string, root: string, digest: string, files: number) =>
  JSON.stringify([spec, root, digest, files]);

export class WorkspaceService {
  private fieldDefinitions: Promise<readonly ClientField[]> | undefined;
  private caseHandling: Promise<boolean> | undefined;
  private readonly plans = new PlanBook();
  constructor(
    private readonly p4: P4,
    readonly key: string,
  ) {}

  private async bound(spec: WorkspaceSpec, signal?: AbortSignal): Promise<P4> {
    const p4 = this.p4.with({ client: spec.name, cwd: await workspaceCwd(spec.root) });
    return signal ? p4.withSignal(signal) : p4;
  }
  private root(signal?: AbortSignal) {
    return signal ? this.p4.withSignal(signal) : this.p4;
  }
  private definitions(signal?: AbortSignal) {
    return (this.fieldDefinitions ??= clientFields(this.root(signal)).catch((error) => {
      this.fieldDefinitions = undefined;
      throw error;
    }));
  }
  async details(name: string, signal?: AbortSignal): Promise<WorkspaceSpec> {
    return workspaceSpec(this.root(signal), name);
  }
  /** True when the server compares names case-insensitively (`info` caseHandling). */
  private insensitive(p4: P4): Promise<boolean> {
    return (this.caseHandling ??= p4.info().then(
      (info) => info.caseHandling === "insensitive",
      (error) => {
        this.caseHandling = undefined;
        throw error;
      },
    ));
  }
  /** Names are compared the way the server compares them, so `Dev-Main` is `dev-main` on a -C1 server. */
  private async exists(p4: P4, name: string) {
    const [rows, fold] = await Promise.all([
      p4.clients({ nameFilter: clientName(name), max: 1 }),
      this.insensitive(p4),
    ]);
    const key = fold ? name.toLowerCase() : name;
    return rows.some((row) => (fold ? row.client.toLowerCase() : row.client) === key);
  }
  /** Refuse a workspace this machine must not write through (see `remoteReason`). */
  private async requireLocal(spec: WorkspaceSpec, bound: P4): Promise<string> {
    const info = await bound.info();
    const reason = await remoteReason(
      {
        Root: spec.root,
        altRoots: spec.altRoots,
        ...(spec.fields.Host ? { Host: spec.fields.Host } : {}),
      },
      info.clientHost,
    );
    if (reason) throw new RemoteWorkspaceError(spec.name, reason);
    return info.clientRoot ?? spec.root;
  }
  async template(name: string, from?: string, signal?: AbortSignal): Promise<WorkspaceDraft> {
    const root = this.root(signal);
    if (from && !(await this.exists(root, from)))
      throw new Error(`Template workspace ${from} does not exist`);
    return draftFrom(await workspaceSpec(root, name, from));
  }
  listStreams(signal?: AbortSignal): Promise<StreamSummary[]> {
    return streams(this.root(signal), { max: 200 });
  }
  private async estimate(name: string, signal?: AbortSignal): Promise<SyncSummary> {
    const spec = await this.details(name, signal);
    const bound = await this.bound(spec, signal);
    const { info, warnings } = await bound.run("sync", ["-N", `//${name}/...`]);
    const match = info
      .join("\n")
      .match(
        /files added\/updated\/deleted=(\d+)\/(\d+)\/(\d+), bytes added\/updated=(\d+)\/(\d+)/,
      );
    if (match)
      return {
        files: Number(match[1]!) + Number(match[2]!) + Number(match[3]!),
        bytes: Number(match[4]!) + Number(match[5]!),
      };
    if (warnings.some((item) => /up-to-date\.?$/i.test(item.text))) return { files: 0, bytes: 0 };
    throw new Error("Perforce did not return a network estimate");
  }
  /**
   * What a sync to head would move: one `sync -N` over the whole workspace. It
   * is not cached or repeated here; callers measure on open, after a write and
   * on an explicit refresh, and cancel through `signal` when the workspace changes.
   */
  summary(name: string, signal?: AbortSignal): Promise<SyncSummary> {
    return this.estimate(name, signal);
  }
  async create(draft: WorkspaceDraft, template?: string, signal?: AbortSignal): Promise<void> {
    validateDraft(draft);
    const p4 = this.root(signal);
    if (await this.exists(p4, draft.name)) throw new Error("That workspace already exists");
    if (template && !(await this.exists(p4, template)))
      throw new Error("Template workspace no longer exists");
    const basis = await workspaceSpec(p4, draft.name, template);
    const fields = await this.definitions(signal);
    if (await this.exists(p4, draft.name)) throw new Error("That workspace already exists");
    await saveWorkspace(p4, draft, basis, fields);
  }
  reviewEdit(spec: WorkspaceSpec, draft: WorkspaceDraft): WorkspaceEdit {
    validateDraft(draft);
    const mappingChanged =
      spec.root !== draft.root ||
      spec.stream !== draft.stream ||
      JSON.stringify(spec.view) !== JSON.stringify(draft.view) ||
      JSON.stringify(spec.altRoots) !== JSON.stringify(draft.altRoots ?? spec.altRoots);
    return this.plans.issue("workspace-edit", "", materialIdentity(spec), {
      original: spec,
      draft: Object.freeze({
        ...draft,
        view: Object.freeze([...draft.view]),
        ...(draft.altRoots ? { altRoots: Object.freeze([...draft.altRoots]) } : {}),
      }),
      removedMappings: Object.freeze(
        spec.view.filter((line) => spec.stream !== draft.stream || !draft.view.includes(line)),
      ),
      addedMappings: Object.freeze(
        draft.stream ? [] : draft.view.filter((line) => !spec.view.includes(line)),
      ),
      impact: mappingChanged
        ? "Root, stream, or view changed. Paths leaving the view may stop being tracked or be removed on a later sync. Existing local files are not moved by saving; exact file impact is not estimated here."
        : undefined,
    });
  }
  async update(edit: WorkspaceEdit, confirmed: boolean, signal?: AbortSignal): Promise<void> {
    if (edit.impact && !confirmed)
      throw new Error("Review and confirm the mapping impact before saving");
    const p4 = this.root(signal);
    const current = await this.plans.redeem(
      edit,
      {
        kind: "workspace-edit",
        scope: "",
        stale: "Review this workspace edit again",
        drift: "Workspace changed since editing began; reload its form",
      },
      async () => {
        if (!(await this.exists(p4, edit.original.name)))
          throw new Error("Workspace no longer exists");
        const value = await workspaceSpec(p4, edit.original.name);
        return { fingerprint: materialIdentity(value), value };
      },
    );
    await saveWorkspace(p4, edit.draft, current, await this.definitions(signal));
  }
  async remove(name: string, signal?: AbortSignal): Promise<void> {
    const p4 = this.root(signal);
    if (!(await this.exists(p4, name))) throw new Error("Workspace no longer exists");
    const bound = await this.bound(await this.details(name, signal), signal);
    const { records } = await bound.run("opened", ["-m", "1"]);
    if (records.length)
      throw new Error("Workspace has opened files. Submit or revert them before deleting it.");
    await deleteWorkspace(p4, name);
  }

  private async previewBound(bound: P4, path: CommandArg, mode: SyncMode, signal?: AbortSignal) {
    let files = 0,
      fallbackBytes = 0;
    let estimatedBytes: number | undefined;
    const hash = createHash("sha256");
    const sample: SyncEvent[] = [];
    for await (const event of syncEvents(bound, [path], {
      ...modeOptions(mode),
      preview: true,
      ...(signal ? { signal } : {}),
    })) {
      if (sample.length < 64) sample.push(event);
      if (event.kind === "notice") {
        if (event.message.severity >= 3) throw new P4CommandError("sync", [path], [event.message]);
        continue;
      }
      files++;
      const file = event.file;
      estimatedBytes ??= file.totalFileSize;
      fallbackBytes += file.fileSize ?? 0;
      hash.update(
        JSON.stringify([
          event.depotBytes ? Buffer.from(event.depotBytes).toString("base64") : file.depotFile,
          event.clientBytes ? Buffer.from(event.clientBytes).toString("base64") : file.clientFile,
          file.rev,
          file.action,
        ]),
      );
      hash.update("\n");
    }
    return {
      files,
      bytes: estimatedBytes ?? fallbackBytes,
      digest: hash.digest("hex"),
      sample: Object.freeze(sample),
    };
  }
  async preview(
    name: string,
    scope: { folder?: string; change?: number; mode?: SyncMode; fileScope?: FileScope },
    signal?: AbortSignal,
  ): Promise<SyncPlan> {
    if (!(await this.exists(this.root(signal), name)))
      throw new Error("Workspace no longer exists");
    const spec = await this.details(name, signal);
    if (!isAbsolute(spec.root)) throw new Error("Workspace must have an absolute local root");
    const bound = await this.bound(spec, signal);
    const effectiveRoot = await this.requireLocal(spec, bound);
    const revision =
      scope.change ?? (await bound.changes({ status: "submitted", max: 1 }))[0]?.change;
    if (!revision || !Number.isSafeInteger(revision) || revision <= 0)
      throw new Error("Enter a submitted changelist; no submitted head was found");
    if (scope.change !== undefined && (await bound.describe(revision)).status !== "submitted")
      throw new Error("Sync target must be a submitted changelist");
    const path = scope.fileScope
      ? scopedSyncArg(scope.fileScope, revision)
      : `${target(name, scope.folder)}@${revision}`;
    const mode = scope.mode ?? "normal";
    const { digest, ...summary } = await this.previewBound(bound, path, mode, signal);
    return this.plans.issue(
      "sync",
      "",
      syncFingerprint(materialIdentity(spec), effectiveRoot, digest, summary.files),
      {
        client: name,
        root: effectiveRoot,
        target: typeof path === "string" ? path : new TextDecoder().decode(path),
        ...(scope.fileScope ? { scope: Object.freeze({ ...scope.fileScope }) } : {}),
        revision,
        mode,
        ...summary,
      },
    );
  }
  async execute(
    plan: SyncPlan,
    confirmed: boolean,
    signal: AbortSignal,
    progress?: (p: Progress) => void,
  ): Promise<SyncReport> {
    if (!confirmed) throw new Error("Confirm the preview before applying it");
    const arg = plan.scope ? scopedSyncArg(plan.scope, plan.revision) : plan.target;
    const bound = await this.plans.redeem(
      plan,
      {
        kind: "sync",
        scope: "",
        stale: "Preview this sync again",
        drift: "Workspace, its root or have state changed since preview; preview the sync again",
      },
      async () => {
        if (!(await this.exists(this.root(signal), plan.client)))
          throw new PlanStaleError("Workspace changed since preview; preview the sync again");
        const spec = await this.details(plan.client, signal);
        const value = await this.bound(spec, signal);
        const root = await this.requireLocal(spec, value);
        const current = await this.previewBound(value, arg, plan.mode, signal);
        return {
          fingerprint: syncFingerprint(materialIdentity(spec), root, current.digest, current.files),
          value,
        };
      },
    );
    const rows: SyncEvent[] = [],
      attention: Extract<SyncEvent, { kind: "notice" }>[] = [];
    const mappedFailures = new Set<string>();
    const reported = new Map<string, number>();
    let updated = 0,
      failed = 0,
      cancelled = false;
    try {
      for await (const event of syncEvents(bound, [arg], {
        ...modeOptions(plan.mode),
        signal,
        ...(progress ? { onProgress: progress } : {}),
      })) {
        if (rows.length < 500) rows.push(event);
        if (event.kind === "file") {
          updated++;
          if (reported.size < 500)
            reported.set(event.file.clientFile, (reported.get(event.file.clientFile) ?? 0) + 1);
        } else {
          if (attention.length < 200) attention.push(event);
          if (event.message.severity >= 3) {
            failed++;
            if (event.path) mappedFailures.add(event.path);
          }
        }
      }
    } catch (error) {
      if (signal.aborted) cancelled = true;
      else {
        failed++;
        if (attention.length < 200)
          attention.push({
            kind: "notice",
            message: { severity: 3, generic: 0, text: (error as Error).message },
          });
      }
    }
    for (const path of mappedFailures) updated -= reported.get(path) ?? 0;
    const report: SyncReport = { updated, failed, cancelled, attention, rows };
    if (!cancelled && !failed) return report;
    // Do not release the mutation gate until the vendor command unwinds and
    // the same server reconciles what actually made it into have/opened.
    try {
      const fresh = await this.bound(await this.details(plan.client));
      const sample = plan.sample
        .flatMap((row) => (row.kind === "file" ? [row.depotBytes ?? row.file.depotFile] : []))
        .slice(0, 16);
      const [summary, saved, opened] = await Promise.all([
        this.estimate(plan.client),
        sample.length ? have(fresh, sample) : Promise.resolve([]),
        fresh.run("opened", ["-m", "64"]),
      ]);
      return {
        ...report,
        reconciled: { summary, haveSample: saved.length, openedSample: opened.records.length },
      };
    } catch (error) {
      return { ...report, reconcileError: (error as Error).message };
    }
  }
}
