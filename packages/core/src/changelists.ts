import { needsConfirmation } from "./changelist-rules.ts";
import { PlanStaleError } from "./errors.ts";
import { PlanBook, planScope, type Plan } from "./plan.ts";
import {
  changeFiles,
  deleteChange,
  describeShelf,
  editChange,
  fileArgument,
  fileIdentity,
  openedWithIdentity,
  parse,
  FstatSchema,
  Severity,
  type ChangeNumber,
  type FileIdentity,
  type FileMutation,
  type P4,
  type P4Message,
} from "@rip4/p4";
import { workspaceCwd } from "./workspaces.ts";
import type { Workspace } from "./shell.ts";

export type ChangelistScope = "workspace" | "mine" | "shared";
export interface PendingRow {
  readonly change: ChangeNumber;
  readonly description: string;
  readonly client: string;
  readonly user: string;
  readonly shelf: boolean;
  readonly count?: number;
}
export interface PendingFile {
  readonly identity: FileIdentity;
  readonly action: string;
  readonly type: string;
  readonly rev: number | "none";
  readonly digest?: string;
  readonly lock: "ours" | "other" | undefined;
  readonly others: readonly string[];
}
/** Changes to a changelist's own spec. None of them loses work. */
export type ChangeEdit =
  | { kind: "create"; description: string }
  | { kind: "edit"; change: number; description: string }
  | { kind: "delete"; change: number };
/** An operation on files of one changelist: every file (`all`) or the exact identity `keys`. */
export interface ChangeFilesRequest {
  kind: "files";
  operation: FileMutation;
  source: PendingRow;
  keys: readonly string[];
  all?: boolean;
}
export type ChangeRequest = ChangeEdit | ChangeFilesRequest;
/** Shelves of other users: a server-side bounded page, newest first. */
export interface ShelfQuery {
  /** Only this user's shelves (`changes -u`). */
  readonly user?: string;
  /** Only shelves with files under this depot path (`changes <path>`). */
  readonly path?: string;
  /** How many changes to ask the server for (`changes -m`); default `SHELF_PAGE`. */
  readonly max?: number;
}
export interface ShelfPage {
  readonly rows: readonly PendingRow[];
  /** The server returned a full page, so more shelves may exist past `max`. */
  readonly more: boolean;
  readonly max: number;
}
export const SHELF_PAGE = 100;
const SHELF_LIMIT = 5000;
export interface ChangePreview {
  readonly workspace: Readonly<Workspace>;
  readonly root: string;
  readonly request: ChangeFilesRequest;
  readonly files: readonly FileIdentity[];
  readonly confirmation: string | undefined;
}
/** Redeemed once by `ChangelistService.execute`; the fingerprint covers the root and each file's state. */
export type ChangePlan = Plan<ChangePreview, "change">;
export interface FileOutcome {
  readonly identity: FileIdentity;
  readonly state: "applied" | "refused" | "unchanged" | "unreported";
  readonly messages: readonly P4Message[];
}
export interface ChangeReport {
  readonly created?: number;
  readonly files: readonly FileOutcome[];
  readonly diagnostics: readonly P4Message[];
  readonly failed: boolean;
}

export class ChangelistService {
  private readonly plans = new PlanBook();
  constructor(
    private readonly p4: P4,
    private readonly connection: string,
    private readonly user: string,
  ) {}
  private async bind(workspace: Workspace, signal: AbortSignal) {
    signal.throwIfAborted();
    return this.p4
      .with({ client: workspace.client, cwd: await workspaceCwd(workspace.Root) })
      .withSignal(signal);
  }
  async list(
    workspace: Workspace,
    scope: ChangelistScope,
    signal: AbortSignal,
  ): Promise<readonly PendingRow[]> {
    if (scope === "shared") return (await this.shelves(workspace, {}, signal)).rows;
    const p4 = await this.bind(workspace, signal);
    const ownWorkspace = scope === "workspace";
    const opened = await openedWithIdentity(p4, ownWorkspace ? {} : { all: true, user: this.user });
    const counts = new Map<string, number>();
    for (const item of opened) {
      const key = JSON.stringify([item.client, item.change]);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    const changes = await p4.changes({
      status: "pending",
      user: this.user,
      ...(ownWorkspace ? { client: workspace.client } : {}),
    });
    const defaultClients = new Set([
      workspace.client,
      ...opened.filter((file) => file.change === "default").map((file) => file.client),
    ]);
    return [
      ...[...defaultClients].map((client) => ({
        change: "default" as const,
        description: "Default changelist",
        client,
        user: this.user,
        shelf: false,
        count: counts.get(JSON.stringify([client, "default"])) ?? 0,
      })),
      ...changes.map((item) => ({
        ...item,
        description: item.desc,
        shelf: item.shelved,
        count: counts.get(JSON.stringify([item.client, item.change])) ?? 0,
      })),
    ];
  }
  /**
   * Other users' shelved changes, bounded and filtered on the server. Shelved
   * changes ignore a revision range (`//...@<N` still lists change N, observed
   * on P4D 2026.1/3141402), so a further page re-asks with a larger `-m`.
   * Descriptions are the server's truncated form (`-L`); the list shows one line.
   */
  async shelves(workspace: Workspace, query: ShelfQuery, signal: AbortSignal): Promise<ShelfPage> {
    const max = query.max ?? SHELF_PAGE;
    if (!Number.isSafeInteger(max) || max < 1 || max > SHELF_LIMIT)
      throw new Error(`Ask for between 1 and ${SHELF_LIMIT} shelves`);
    const user = query.user?.trim();
    const path = query.path?.trim();
    if (user !== undefined && !/^[^\s@#*%-][^\s@#*%]*$/.test(user))
      throw new Error("Enter one Perforce user name");
    if (path !== undefined && (!path.startsWith("//") || /[\0\n]/.test(path)))
      throw new Error("Enter a depot path starting with //");
    const p4 = await this.bind(workspace, signal);
    const changes = await p4.changes({
      status: "shelved",
      max,
      longDescriptions: false,
      ...(user ? { user } : {}),
      ...(path ? { path } : {}),
    });
    return {
      rows: changes
        .filter((item) => item.user !== this.user)
        .map((item) => ({ ...item, description: item.desc, shelf: true })),
      more: changes.length >= max,
      max,
    };
  }
  private async shelf(p4: P4, change: number): Promise<PendingFile[]> {
    const desc = await describeShelf(p4, change);
    return desc.files.map((file, i) => ({
      ...file,
      identity: desc.identities[i]!,
      lock: undefined,
      others: [],
    }));
  }
  async files(
    workspace: Workspace,
    row: PendingRow,
    shelf: boolean,
    signal: AbortSignal,
    { enrich = true }: { enrich?: boolean } = {},
  ): Promise<readonly PendingFile[]> {
    const p4 = await this.bind(workspace, signal);
    if (shelf && row.change !== "default") return this.shelf(p4, row.change);
    const opened = (
      await openedWithIdentity(p4, {
        change: row.change,
        ...(workspace.client !== row.client ? { all: true, user: this.user } : {}),
      })
    ).filter((file) => file.client === row.client);
    const files = opened.map((file): PendingFile => ({
      ...file,
      lock: file.ourLock ? "ours" : undefined,
      others: [],
    }));
    return enrich ? this.fileDetails(workspace, row, files, signal) : files;
  }

  /** Enrich only visible files in the TUI, so 10k opens do not block on 10k fstats. */
  async fileDetails(
    workspace: Workspace,
    row: PendingRow,
    files: readonly PendingFile[],
    signal: AbortSignal,
  ): Promise<readonly PendingFile[]> {
    if (!files.length) return files;
    const p4 = await this.bind(workspace, signal);
    const stats = new Map<string, ReturnType<typeof stat>>();
    const stat = (record: Parameters<typeof fileIdentity>[0]) =>
      parse(FstatSchema, record, { strict: p4.strictSchemas });
    for (let i = 0; i < files.length; i += 128) {
      const paths = files.slice(i, i + 128).map((file) => fileArgument(file.identity));
      for (const record of (await p4.run("fstat", paths)).records)
        stats.set(fileIdentity(record).key, stat(record));
    }
    return files.map((item) => {
      const data = stats.get(item.identity.key);
      const others = data?.others.map((other) => other.otherOpen) ?? [];
      if (workspace.client !== row.client && data?.action && data.actionOwner)
        others.push(`${data.actionOwner}@${workspace.client}`);
      return {
        ...item,
        lock:
          item.lock === "ours" || (row.client === workspace.client && data?.ourLock)
            ? "ours"
            : data?.otherLock || (row.client !== workspace.client && data?.ourLock)
              ? "other"
              : undefined,
        others: [...new Set(others.filter((owner) => owner !== `${row.user}@${row.client}`))],
      };
    });
  }
  async plan(
    workspace: Workspace,
    request: ChangeFilesRequest,
    signal: AbortSignal,
  ): Promise<ChangePlan> {
    const { fingerprint, body } = await this.survey(workspace, request, signal);
    return this.plans.issue("change", planScope(workspace), fingerprint, body);
  }
  private async survey(
    workspace: Workspace,
    request: ChangeFilesRequest,
    signal: AbortSignal,
  ): Promise<{ fingerprint: string; body: ChangePreview }> {
    const { operation, source } = request;
    const shelf = operation.kind === "unshelve" || operation.kind === "delete-shelf";
    if (
      operation.kind !== "unshelve" &&
      (source.client !== workspace.client || source.user !== this.user)
    )
      throw new Error("Switch to the changelist’s workspace before changing it");
    if ("change" in operation && operation.change !== source.change)
      throw new Error("The operation does not match the selected changelist");
    const p4 = await this.bind(workspace, signal);
    if ("target" in operation && operation.target !== "default") {
      const target = await p4.changeSpec(operation.target);
      if (
        target.Change !== String(operation.target) ||
        target.Status !== "pending" ||
        target.Client !== workspace.client ||
        target.User !== this.user
      )
        throw new Error("Choose a pending destination in the current workspace");
    }
    const candidates =
      shelf && source.change !== "default"
        ? await this.shelf(p4, source.change)
        : await openedWithIdentity(p4, { change: source.change });
    if (!candidates.length)
      throw new Error(
        source.change === "default"
          ? "The default changelist has no open files."
          : `Change ${source.change} has no ${shelf ? "shelved" : "open"} files.`,
      );
    const selected = new Set(request.keys);
    const chosen = candidates
      .filter((file) => request.all || selected.has(file.identity.key))
      .sort((a, b) => a.identity.key.localeCompare(b.identity.key));
    const files = chosen.map((file) => file.identity);
    const state = JSON.stringify(
      chosen.map((file) => [
        file.identity.key,
        file.action,
        file.type,
        file.rev,
        "digest" in file ? file.digest : undefined,
      ]),
    );
    if (!files.length || (!request.all && files.length !== selected.size))
      throw new PlanStaleError("The selected files changed. Refresh and select again.");
    const confirmation = !needsConfirmation(operation)
      ? undefined
      : operation.kind === "delete-shelf"
        ? `Delete the shelved copies in change ${source.change}. Unshelved/open files are not removed.`
        : `Revert change ${source.change}. Local edits and open actions for these files will be lost. There is no undo.`;
    const root = (await p4.info()).clientRoot ?? workspace.Root;
    const body: ChangePreview = {
      root,
      workspace: Object.freeze({ ...workspace }),
      request: Object.freeze({
        ...request,
        operation: Object.freeze({ ...operation }),
        source: Object.freeze({ ...source }),
        keys: Object.freeze([...request.keys]),
      }),
      files: Object.freeze(files),
      confirmation,
    };
    return { fingerprint: JSON.stringify([root, state]), body };
  }
  /**
   * Runs several requests or plans in order as one application operation; not
   * atomic. A refusal of one item is reported and the rest still run; a
   * cancellation stops the batch.
   */
  async executeAll(
    workspace: Workspace,
    requests: readonly (ChangeRequest | ChangePlan)[],
    confirmed: boolean,
    signal: AbortSignal,
  ): Promise<ChangeReport> {
    if (requests.length === 1) return this.execute(workspace, requests[0]!, confirmed, signal);
    const files: FileOutcome[] = [];
    const diagnostics: P4Message[] = [];
    let failed = false;
    let created: number | undefined;
    for (const request of requests) {
      signal.throwIfAborted();
      try {
        const report = await this.execute(workspace, request, confirmed, signal);
        files.push(...report.files);
        diagnostics.push(...report.diagnostics);
        failed ||= report.failed;
        created ??= report.created;
      } catch (error) {
        if (signal.aborted) throw error;
        failed = true;
        const change =
          "request" in request
            ? request.request.source.change
            : "change" in request
              ? request.change
              : request.kind === "files"
                ? request.source.change
                : "new";
        diagnostics.push({
          severity: Severity.Failed,
          generic: 0,
          text: `Change ${change}: ${(error as Error).message}`,
        });
      }
    }
    return { ...(created === undefined ? {} : { created }), files, diagnostics, failed };
  }
  async execute(
    workspace: Workspace,
    request: ChangeRequest | ChangePlan,
    confirmed: boolean,
    signal: AbortSignal,
  ): Promise<ChangeReport> {
    const p4 = await this.bind(workspace, signal);
    const empty = { files: [], diagnostics: [], failed: false };
    if (!("request" in request)) {
      if (request.kind === "create") {
        if (!request.description.trim() || request.description.includes("\0"))
          throw new Error("Enter a description");
        // `change -o` pre-fills Jobs from the user's JobView, and `change -i`
        // with them links those jobs at once ("Change N created fixing 1
        // job(s)", observed on P4D 2026.1/3141402). The user never chose them.
        return {
          ...empty,
          created: await p4.createChange(request.description, { excludeJobs: true }),
        };
      }
      if (request.kind === "edit" || request.kind === "delete") {
        const spec = await p4.changeSpec(request.change);
        if (spec.Client !== workspace.client || spec.User !== this.user)
          throw new Error("Switch to the owning workspace first");
        if (request.kind === "edit") await editChange(p4, request.change, request.description);
        else await deleteChange(p4, request.change);
        return empty;
      }
      // Destructive operations run only from a plan the user saw and confirmed.
      if (needsConfirmation(request.operation))
        throw new Error("Preview this operation and confirm it before continuing");
      return this.execute(workspace, await this.plan(workspace, request, signal), false, signal);
    }
    const expected = {
      kind: "change",
      scope: planScope(workspace),
      stale: "Connection or workspace changed. Make a new preview.",
      drift: "Workspace root or changelist files changed. Preview again.",
    };
    this.plans.check(request, expected.kind, expected.scope, expected.stale);
    if (request.confirmation && !confirmed)
      throw new Error("Confirm this exact preview before continuing");
    await this.plans.redeem(request, expected, async () => ({
      fingerprint: (await this.survey(workspace, request.request, signal)).fingerprint,
      value: undefined,
    }));
    const diagnostics: P4Message[] = [];
    const results = new Map(
      request.files.map((identity) => [
        identity.key,
        {
          identity,
          state: "unreported" as FileOutcome["state"],
          messages: [] as P4Message[],
        },
      ]),
    );
    let failed = false;
    const operation = request.request.operation;
    for (let offset = 0; offset < request.files.length; offset += 128) {
      signal.throwIfAborted();
      for await (const event of changeFiles(
        p4,
        operation,
        request.files.slice(offset, offset + 128),
      )) {
        const row = event.identity && results.get(event.identity.key);
        if (event.kind === "file") {
          if (row && row.state !== "refused") row.state = "applied";
        } else {
          failed ||= event.failed;
          if (row) {
            row.messages.push(event.message);
            if (event.failed) row.state = "refused";
          } else diagnostics.push(event.message);
        }
      }
    }
    if (operation.kind === "delete-shelf") {
      const remaining = new Set(
        (await p4.changes({ status: "pending", client: workspace.client, user: this.user })).some(
          (item) => item.change === operation.change && item.shelved,
        )
          ? (await this.shelf(p4, operation.change)).map((file) => file.identity.key)
          : [],
      );
      for (const row of results.values())
        if (row.state === "unreported" && !remaining.has(row.identity.key)) row.state = "applied";
    }
    if (
      operation.kind === "revert" &&
      operation.unchanged &&
      !failed &&
      !diagnostics.some((m) => m.severity > Severity.Warning)
    ) {
      const remaining = new Set(
        (await openedWithIdentity(p4, { change: operation.change })).map(
          (file) => file.identity.key,
        ),
      );
      for (const row of results.values())
        if (row.state === "unreported")
          row.state = remaining.has(row.identity.key) ? "unchanged" : "applied";
    }
    failed ||= [...results.values()].some((row) => row.state === "unreported");
    return { files: [...results.values()], diagnostics, failed };
  }
}
