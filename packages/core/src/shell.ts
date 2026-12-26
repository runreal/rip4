import { SwarmIntegration, type SwarmStatus } from "./swarm.ts";
import type { ProfileStore } from "./profiles.ts";
import { LocalReviewProvider, changeIsPending } from "./annotations.ts";
import { ReviewNotes } from "./review-notes.ts";
import {
  ReviewAgentController,
  type ReviewAgentControllerOptions,
} from "./ai-review-controller.ts";
import { AiConfigStore } from "./ai-config.ts";
import { FileService, type FilePlan, type ScanPlan } from "./files.ts";
import {
  SubmissionService,
  type SubmitPlan,
  type ResolvePlan,
  type ManualMerge,
} from "./submission.ts";
import type { ResolveMode } from "@rip4/p4";
import { realpathSync, statSync } from "node:fs";
import { stat } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { ReviewMarks } from "./review-state.ts";
import { ChangelistService, type ChangePlan, type ChangeRequest } from "./changelists.ts";
import {
  exceededBudget,
  findInReview,
  reviewQueue,
  ReviewSession,
  RevisionCache,
  type ReviewProvider,
  type ReviewSource,
  type ReviewFile,
  type DiffOptions,
  type ChangeEntry,
  type ChangeSource,
  type FileDiff,
  type ParsedDiff,
  type ReviewMatch,
} from "@rip4/review";
import type { ConnectionSession } from "./connection.ts";
import { explainError, Operations, type ShellError } from "./operations.ts";
import { WorkspaceMutationCoordinator } from "./mutations.ts";
import { MutationRunner, type MutationOptions, type MutationWork } from "./mutation-runner.ts";
import { mutationNamespace, serverIdentity } from "./server-identity.ts";
import { QueryClient, queryTags, tagsIntersect, type QueryTag } from "./query.ts";
import { UiStateStore, type Theme } from "./ui-state.ts";
import type { StoredDocument } from "./json-store.ts";
import { WorkspaceSummaryMeter, type MeasuredSummary } from "./workspace-summary.ts";
import { WorkspaceWatcher } from "./watch.ts";
import {
  RemoteWorkspaceError,
  WorkspaceService,
  remoteReason,
  workspaceCwd,
  type SyncPlan,
  type SyncReport,
} from "./workspaces.ts";
import {
  fileHistory,
  fileScope,
  type CommandArg,
  type FileIdentity,
  type FileRevision,
  type Progress,
} from "@rip4/p4";

export interface Workspace {
  readonly client: string;
  readonly Root: string;
  readonly Stream?: string;
  readonly Host?: string;
  /** The spec's alternate roots, when the source knows them (`clients` lists them). */
  readonly AltRoots?: readonly { readonly AltRoots: string }[];
  /** The spec's LineEnd, when the source knows it (`clients` lists it). */
  readonly LineEnd?: string;
  /**
   * Set when this machine must not sync or change files in the workspace (see
   * `remoteReason`): its `Host` names another machine, or it has no `Host` and
   * none of its roots exists here. Server reads (review, history) still work.
   */
  readonly remote?: string;
}
export interface ShellSource {
  readonly key: string;
  readonly setupSwarm?: (shell: ShellController, notify: () => void) => SwarmIntegration;
  /** Actual Perforce endpoint namespace, independent of saved profile ID and user. */
  readonly mutationServer?: string;
  /** Stable server identity for local per-server state such as notes (see `serverIdentity`). */
  readonly serverKey?: string;
  readonly workspaceCaseInsensitive?: boolean;
  readonly user: string;
  readonly transport: string;
  readonly initial: string;
  readonly warning?: string;
  /** True while the account is signed out; background refreshes pause instead of prompting. */
  needsSignIn?(): boolean;
  /** Whether a change still exists and is pending; the shell prunes local notes with it. */
  changeIsPending?(change: number, signal: AbortSignal): Promise<boolean>;
  readonly manage?: WorkspaceService;
  readonly changelists?: ChangelistService;
  readonly submissions?: SubmissionService;
  readonly files?: FileService;
  workspaces(signal: AbortSignal): Promise<readonly Workspace[]>;
  queue(workspace: Workspace, signal: AbortSignal): Promise<readonly ChangeEntry[]>;
  diff?(
    workspace: Workspace,
    source: ChangeSource,
    signal: AbortSignal,
  ): Promise<readonly FileDiff[]>;
  review?(workspace: Workspace, source: ReviewSource, signal: AbortSignal): Promise<ReviewSession>;
  history?(
    workspace: Workspace,
    filters: HistoryFilter,
    signal: AbortSignal,
  ): Promise<readonly ChangeEntry[]>;
  versions?(
    workspace: Workspace,
    file: ReviewFile,
    signal: AbortSignal,
  ): Promise<readonly FileRevision[]>;
  close(): Promise<void>;
}
export interface HistoryFilter {
  /** A typed depot or workspace path pattern, such as //depot/src/... */
  readonly path?: string;
  /** A folder row from the file browser, searched recursively by its exact identity. */
  readonly folder?: FileIdentity;
  readonly user?: string;
  readonly from?: number;
  readonly to?: number;
}
export type { ReviewSource, ReviewFile, DiffOptions };
export function shellSource(
  session: ConnectionSession,
  identity: { profile?: string; port: string; store?: ProfileStore },
): ShellSource {
  const user = session.info.userName;
  const revisions = new RevisionCache();
  const key = JSON.stringify([identity.profile ?? "discovered", identity.port, user]);
  const bound = async (workspace: Workspace, signal: AbortSignal) =>
    session.p4
      .with({ client: workspace.client, cwd: await workspaceCwd(workspace.Root) })
      .withSignal(signal);
  return {
    key,
    ...(identity.profile && identity.store
      ? {
          setupSwarm: (shell: ShellController, notify: () => void) =>
            new SwarmIntegration(
              { store: identity.store!, profile: identity.profile!, port: identity.port, user },
              session,
              shell,
              notify,
            ),
        }
      : {}),
    mutationServer: mutationNamespace(session.info, identity.port),
    serverKey: serverIdentity({
      info: session.info,
      port: identity.port,
      fingerprint: session.fingerprint,
    }),
    workspaceCaseInsensitive: session.info.caseHandling === "insensitive",
    manage: new WorkspaceService(session.p4, key),
    changelists: new ChangelistService(session.p4, key, user),
    submissions: new SubmissionService(session.p4, user),
    files: new FileService(session.p4, user),
    user,
    transport: session.p4.transport.kind,
    initial: session.info.clientName,
    ...(session.warning ? { warning: session.warning } : {}),
    needsSignIn: () => session.needsSignIn,
    changeIsPending: (change, signal) => changeIsPending(session.p4.withSignal(signal), change),
    workspaces: async (signal) =>
      Promise.all(
        (await session.p4.withSignal(signal).clients({ user })).map(async (row) => {
          const remote = await remoteReason(
            { Host: row.Host, Root: row.Root, altRoots: row.AltRoots.map((item) => item.AltRoots) },
            session.info.clientHost,
          );
          return Object.freeze({ ...row, ...(remote ? { remote } : {}) });
        }),
      ),
    queue: async (workspace, signal) =>
      reviewQueue(await bound(workspace, signal), { user, client: workspace.client }),
    review: async (workspace, source, signal) =>
      ReviewSession.open(
        // The manifest's signal is not retained by the session's future selected-file requests.
        session.p4.with({ client: workspace.client, cwd: await workspaceCwd(workspace.Root) }),
        source,
        {
          server: identity.port,
          root: workspace.Root,
          // With no AltRoots the client root is Root whatever the cwd ("If none
          // of the roots match the current working directory, the main client
          // workspace root is used": p4 client, AltRoots, Helix Core Command
          // Reference), so the review needs no `info` (R06-12).
          ...(workspace.AltRoots?.length === 0 && isAbsolute(workspace.Root)
            ? { effectiveRoot: workspace.Root }
            : {}),
          // How the workspace side of a pending diff is read (CRLF under LineEnd local on Windows).
          ...(workspace.LineEnd ? { lineEnd: workspace.LineEnd } : {}),
          cache: revisions,
        },
        signal,
      ),
    history: async (workspace, filters, signal) => {
      const path: CommandArg = filters.folder
        ? fileScope({ kind: "recursive", directory: filters.folder })
        : filters.path || `//${workspace.client}/...`;
      if (typeof path === "string" && (!path.startsWith("//") || /[\0\n\r#@]/.test(path)))
        throw new Error("Enter a depot or workspace path, such as //depot/src/...");
      const range = [filters.from, filters.to];
      if (
        range.some((n) => n !== undefined && (!Number.isSafeInteger(n) || n < 1)) ||
        (filters.from !== undefined && filters.to !== undefined && filters.from > filters.to)
      )
        throw new Error("Enter an ordered positive changelist range");
      const tag = range.some((n) => n !== undefined)
        ? `@${filters.from ?? 1},${filters.to ?? "now"}`
        : "";
      const fileSpec =
        typeof path === "string" ? path + tag : Buffer.concat([path, Buffer.from(tag)]);
      return (
        await (
          await bound(workspace, signal)
        ).changes({
          status: "submitted",
          path: fileSpec,
          max: 100,
          ...(filters.user ? { user: filters.user } : {}),
        })
      ).map((change) => ({
        source: { kind: "submitted", change: change.change },
        title: change.desc.split("\n")[0] ?? "",
        owner: change.user,
        client: change.client,
        local: false,
      }));
    },
    versions: async (workspace, file, signal) =>
      fileHistory(await bound(workspace, signal), file.identity),
    close: () => session.close(),
  };
}
export type ShellChange = ChangeEntry;
export type ShellDiff = FileDiff;
/** Loaded review diffs kept at once, and their patch text in UTF-16 code units. */
const MAX_LOADED = 64;
const MAX_LOADED_PATCH = 8 * 1024 * 1024;
/** Background results are published together at most this often, so a batch repaints a few times. */
const PUBLISH_EVERY_MS = 80;
/** History rows remembered to name a change opened from them. */
const MAX_KNOWN = 1024;
export const changeKey = (entry: ChangeEntry) =>
  JSON.stringify([entry.source.kind, entry.source.change]);
interface Pane {
  readonly queue: readonly ChangeEntry[];
  readonly selected: string | undefined;
  readonly diffs: readonly FileDiff[];
  readonly review: ReviewSession | undefined;
}
const blank: Pane = Object.freeze({
  queue: Object.freeze([]),
  selected: undefined,
  diffs: Object.freeze([]),
  review: undefined,
});
export interface ShellSnapshot extends Pane {
  readonly user: string;
  readonly transport: string;
  readonly warning: string | undefined;
  readonly client: string;
  readonly workspaces: readonly Workspace[];
  readonly recent: readonly string[];
  readonly theme: Theme;
  /** Persisted sidebar column width, when explicitly resized by the user. */
  readonly sidebarColumns?: number | undefined;
  /** The last network estimate for `client`, with its age; never polled. */
  readonly workspaceSummary: MeasuredSummary | undefined;
  readonly syncReport: SyncReport | undefined;
  readonly paneStale: boolean;
  readonly reviewFile: string | undefined;
  readonly reviewLoading: boolean;
  readonly reviewed: readonly string[];
  readonly reviewCounts: Readonly<Record<string, { additions: number; deletions: number }>>;
  /**
   * Loaded diffs of the open review by file key: the selected file and the
   * files a front end said are visible (`showReviewFiles`), bounded and
   * least-recently-used. A file not here is not loaded yet (R06-8).
   */
  readonly reviewDiffs: Readonly<Record<string, FileDiff>>;
  readonly status: "loading" | "ready" | "error";
  readonly error: ShellError | undefined;
  /** Swarm's state for this connection; undefined when the connection has no saved profile. */
  readonly swarm: SwarmStatus | undefined;
  /** True when watch mode is enabled by the user or `--watch`. */
  readonly watchEnabled: boolean;
  /** True when watch mode is actively observing the local pending workspace. */
  readonly watchActive: boolean;
  /**
   * What the main frame shows, named even when it is not a row of `queue`
   * (a submitted change opened from history, a revision pair, a Swarm
   * review): R03-32.
   */
  readonly reviewing: ReviewHeading | undefined;
}
/** The name of what is being reviewed. */
export interface ReviewHeading {
  /** For example "Change 7 (submitted)" or "//depot/a.ts#2 → #3". */
  readonly label: string;
  /** The change's description, first line; empty when unknown. */
  readonly title: string;
  readonly owner: string;
  readonly client: string;
  /** True when it is the selected row of `queue`. */
  readonly queued: boolean;
}
const empty: ShellSnapshot = Object.freeze({
  ...blank,
  user: "",
  transport: "",
  warning: undefined,
  client: "",
  workspaces: [],
  recent: [],
  theme: "dark",
  status: "loading",
  workspaceSummary: undefined,
  syncReport: undefined,
  paneStale: false,
  reviewed: [],
  reviewCounts: Object.freeze({}),
  reviewDiffs: Object.freeze({}),
  reviewFile: undefined,
  reviewLoading: false,
  error: undefined,
  swarm: undefined,
  watchEnabled: false,
  watchActive: false,
  reviewing: undefined,
});
/**
 * The workspaces in switcher order (R03-31): the most recently used first,
 * without the open one, so the first choice is the previous workspace and
 * choosing it toggles between the two; then the rest by name; the open
 * workspace last, marked `current`.
 */
export function workspaceChoices(
  snapshot: Pick<ShellSnapshot, "workspaces" | "client" | "recent">,
): readonly { readonly workspace: Workspace; readonly current: boolean }[] {
  const rank = (client: string) => {
    if (client === snapshot.client) return Number.MAX_SAFE_INTEGER;
    const index = snapshot.recent.indexOf(client);
    return index < 0 ? snapshot.recent.length : index;
  };
  return [...snapshot.workspaces]
    .sort((a, b) => rank(a.client) - rank(b.client) || a.client.localeCompare(b.client))
    .map((workspace) => ({ workspace, current: workspace.client === snapshot.client }));
}
export class ShellController {
  readonly operations = new Operations();
  /** Server reads for the active connection, keyed and tagged; subscribe for staleness. */
  readonly query = new QueryClient();
  private readonly writes: MutationRunner;
  /** Local review notes for the open review. */
  readonly notes: ReviewNotes;
  /** Embedded libfx agentic code review controller for the open review. */
  readonly ai: ReviewAgentController;
  private readonly listeners = new Set<() => void>();
  private source: ShellSource | undefined;
  private snapshot = empty;
  private epoch = 0;
  private swarm_: SwarmIntegration | undefined;
  private unsubscribeMutations?: () => void;
  private view = 0;
  private readonly summaries = new WorkspaceSummaryMeter((client, workspaceSummary) => {
    if (this.snapshot.client === client) this.publish({ workspaceSummary });
  });
  private reloadRequest: AbortController | undefined;
  private paneKey: QueryTag | undefined;
  private fileRequest: AbortController | undefined;
  private previewRequest: AbortController | undefined;
  private reviewPrefs: DiffOptions = {};
  private countRequest: AbortController | undefined;
  /** Loaded diffs of `loadedFor` with the current options, least recently used first. */
  private readonly loaded = new Map<string, FileDiff>();
  /** Files the background has tried for `loadedFor` (loaded or not loadable in a batch). */
  private readonly attempted = new Set<string>();
  /** Files the background has tried to count for `loadedFor`. */
  private readonly countTried = new Set<string>();
  private loadedFor: ReviewSession | undefined;
  private visibleKeys: readonly string[] = [];
  private countKeys: readonly string[] = [];
  private aheadKey: string | undefined;
  /** Counts waiting for the next `publishLoaded`. */
  private readonly counts = new Map<string, { additions: number; deletions: number }>();
  private publishTimer: ReturnType<typeof setTimeout> | undefined;
  private batch:
    | { review: ReviewSession; request: AbortController; started: boolean; again: boolean }
    | undefined;
  private diffKey: QueryTag | undefined;
  private readonly known = new Map<string, ChangeEntry>();
  private watchEnabled_ = false;
  private deferredWatchRefresh = false;
  private readonly watcher: WorkspaceWatcher;
  /** Stamps of the loaded diffs' workspace files, taken when the app lost the focus. */
  private blurStamps: Promise<ReadonlyMap<string, string>> | undefined;
  constructor(
    private readonly persistence = new UiStateStore(),
    private readonly reviewMarks = new ReviewMarks(
      join(dirname(persistence.path), "reviewed.json"),
    ),
    private readonly mutationCoordinator = new WorkspaceMutationCoordinator(),
    private readonly noteProvider: ReviewProvider = new LocalReviewProvider(
      join(dirname(persistence.path), "annotations.json"),
    ),
    watchDebounceMs = 200,
    aiOptions?: ReviewAgentControllerOptions,
  ) {
    this.writes = new MutationRunner(this.operations, mutationCoordinator, this.query, this);
    this.watcher = new WorkspaceWatcher({
      debounceMs: watchDebounceMs,
      isPaused: () =>
        !this.watchEnabled_ ||
        !this.source ||
        !!this.source.needsSignIn?.() ||
        this.writes.active ||
        this.snapshot.review?.source.kind !== "pending",
      onChange: (changedPaths) => {
        void this.refreshPendingReview(changedPaths);
      },
      onStateChange: (active) => {
        if (this.snapshot.watchActive !== active) {
          this.publish({ watchActive: active });
        }
      },
      onPausedEvent: () => {
        if (this.source?.needsSignIn?.()) {
          this.deferredWatchRefresh = true;
          if (this.snapshot.watchActive) {
            this.publish({ watchActive: false });
          }
        }
      },
    });
    const connectionKey = () =>
      this.source &&
      JSON.stringify([
        this.source.serverKey ?? this.source.mutationServer ?? this.source.key,
        this.source.user,
      ]);
    this.notes = new ReviewNotes(noteProvider, {
      pane: () => this.snapshot,
      connection: connectionKey,
      selectReviewFile: (key) => this.selectReviewFile(key),
    });
    const configDir = dirname(persistence.path);
    this.ai = new ReviewAgentController(
      {
        pane: () => {
          const ws = this.snapshot.workspaces.find((w) => w.client === this.snapshot.client);
          return {
            review: this.snapshot.review,
            reviewFile: this.snapshot.reviewFile,
            diffs: this.snapshot.diffs,
            reviewDiffs: this.snapshot.reviewDiffs,
            reviewCounts: this.snapshot.reviewCounts,
            client: this.snapshot.client,
            ...(ws && !ws.remote ? { workspaceRoot: ws.Root } : {}),
            ...(this.snapshot.reviewing?.label
              ? { changeLabel: this.snapshot.reviewing.label }
              : {}),
            ...(this.snapshot.reviewing?.title
              ? { changeTitle: this.snapshot.reviewing.title }
              : {}),
            ...(this.source?.serverKey ? { server: this.source.serverKey } : {}),
            reviewLoading: this.snapshot.reviewLoading,
            paneStale: this.snapshot.paneStale,
          };
        },
        connection: connectionKey,
        selectReviewFile: (key) => this.selectReviewFile(key),
        readNotes: () => this.notes.threads().catch(() => []),
        addNote: (edit) => this.notes.write(edit),
      },
      join(configDir, "ai-findings.json"),
      {
        configStore: new AiConfigStore(join(configDir, "ai-review.json")),
        profilesDir: join(configDir, "review-profiles"),
        ...aiOptions,
      },
    );
  }
  getSnapshot = () => this.snapshot;
  subscribe = (callback: () => void) => {
    this.listeners.add(callback);
    return () => {
      this.listeners.delete(callback);
    };
  };
  /** The local documents this controller keeps, for notices about damaged files (R03-12). */
  get storage(): readonly StoredDocument[] {
    return [
      this.persistence.storage,
      this.reviewMarks.storage,
      ...(this.noteProvider instanceof LocalReviewProvider ? [this.noteProvider.storage] : []),
      ...this.ai.storage,
    ];
  }

  private publish(values: Partial<ShellSnapshot>) {
    const next = { ...this.snapshot, ...values };
    if ("queue" in values || "selected" in values || "review" in values)
      next.reviewing = this.heading(next);
    this.snapshot = Object.freeze(next);
    for (const callback of this.listeners) callback();
  }

  async replace(source?: ShellSource, signal?: AbortSignal): Promise<void> {
    if (source === this.source) return;
    const previous = this.source;
    this.swarm_?.close();
    this.swarm_ = source?.setupSwarm?.(this, () => this.publish({ swarm: this.swarm_?.status }));
    const epoch = ++this.epoch;
    this.source = source;
    this.known.clear();
    this.unsubscribeMutations?.();
    delete this.unsubscribeMutations;
    if (source) {
      this.unsubscribeMutations = this.mutationCoordinator.subscribe(
        source.mutationServer ?? source.key,
        ({ owner, tags }) => {
          if (owner !== this && this.source === source) this.invalidatePeerMutation(tags);
        },
      );
    }
    if (this.swarm_) void this.swarm_.load();
    this.pruneRequest?.abort();
    this.ai.cancel();
    this.abortReview();
    this.view++;
    this.query.clear();
    this.abortReload();
    // A non-cancellable operation (a submit in its commit window) is awaited, never aborted.
    const unfinished = this.operations.cancelAll();
    this.stopSummary();
    this.watcher.stop();
    this.deferredWatchRefresh = false;
    this.paneKey = undefined;
    this.diffKey = undefined;
    this.publish({
      ...empty,
      theme: this.snapshot.theme,
      watchEnabled: this.watchEnabled_,
      watchActive: false,
      user: source?.user ?? "",
      transport: source?.transport ?? "",
      warning: source?.warning,
      swarm: this.swarm_?.status,
    });
    try {
      await unfinished;
      await this.writes.idle();
      await previous?.close();
      if (!source || epoch !== this.epoch) return;
      signal?.throwIfAborted();
      await this.persistence.flush();
      const [persisted, reviewed] = await Promise.all([
        this.persistence.read(),
        this.reviewMarks.read(),
      ]);
      if (epoch !== this.epoch) return;
      signal?.throwIfAborted();
      this.publish({
        theme: persisted.theme,
        ...(persisted.sidebarColumns !== undefined
          ? { sidebarColumns: persisted.sidebarColumns }
          : {}),
        reviewed,
        recent: persisted.workspaces.find((item) => item.key === source.key)?.recent ?? [],
      });
      await this.loadWorkspaces(source, epoch, false, this.view, signal);
      signal?.throwIfAborted();
      if (epoch === this.epoch) this.pruneNotes(source);
    } catch (error) {
      if (epoch === this.epoch) {
        if (signal?.aborted) {
          this.stopSummary();
          throw error;
        }
        this.publish({ status: "error", error: explainError(error) });
        this.syncWatcher();
      }
    }
  }
  /** Settles when the last connection's note prune has finished (for tests). */
  pruned: Promise<readonly string[]> = Promise.resolve([]);
  private pruneRequest: AbortController | undefined;
  /**
   * Once per connection, in the background: drop local notes on changes that
   * are no longer pending. Best effort; a failure keeps every note.
   */
  private pruneNotes(source: ShellSource) {
    const check = source.changeIsPending;
    if (!check) return;
    const request = new AbortController();
    this.pruneRequest = request;
    this.pruned = Promise.all([
      this.notes.prune((change) => check(change, request.signal), request.signal).catch(() => []),
      this.ai.prune((change) => check(change, request.signal), request.signal).catch(() => []),
    ]).then(([notesRemoved]) => notesRemoved);
  }
  async close(): Promise<void> {
    await this.replace();
    await this.persistence.flush();
    await this.reviewMarks.flush();
  }

  private async loadWorkspaces(
    source: ShellSource,
    epoch: number,
    fresh = false,
    expectedView = this.view,
    cancel?: AbortSignal,
    preferred?: string,
  ): Promise<void> {
    cancel?.throwIfAborted();
    const key = ["workspaces"];
    const request = this.query.fetch(
      key,
      async (signal) => Object.freeze([...(await source.workspaces(signal))]),
      { tags: [queryTags.workspaces], fresh },
    );
    const abort = () => this.query.cancel(key, request);
    if (cancel?.aborted) abort();
    else cancel?.addEventListener("abort", abort, { once: true });
    let workspaces: readonly Workspace[];
    try {
      workspaces = await request;
      cancel?.throwIfAborted();
    } finally {
      cancel?.removeEventListener("abort", abort);
    }
    if (epoch !== this.epoch || this.view !== expectedView) return;
    cancel?.throwIfAborted();
    const chosen =
      [preferred ?? "", this.snapshot.client, ...this.snapshot.recent, source.initial].find(
        (candidate) => workspaces.some((item) => item.client === candidate),
      ) ?? workspaces[0]?.client;
    this.publish({ workspaces });
    if (chosen) {
      await this.switchWorkspace(chosen, {
        fresh,
        remember: false,
        propagate: fresh,
        ...(cancel ? { cancel } : {}),
      });
      cancel?.throwIfAborted();
    } else {
      this.publish({ ...blank, client: "", paneStale: false, status: "ready", error: undefined });
      this.syncWatcher();
    }
  }

  switchWorkspace(
    name: string,
    {
      fresh = false,
      remember = true,
      propagate = false,
      cancel,
    }: { fresh?: boolean; remember?: boolean; propagate?: boolean; cancel?: AbortSignal } = {},
  ): Promise<void> {
    const source = this.source;
    const workspace = this.snapshot.workspaces.find((item) => item.client === name);
    if (!source || !workspace || cancel?.aborted) return Promise.resolve();
    const key: QueryTag = ["pane", workspace.client, workspace.Root];
    const tags = this.paneTags(workspace.client);
    const stamp = this.query.stamp(tags);
    const prior = this.snapshot;
    this.abortReview();
    if (prior.client !== name) {
      this.watcher.stop();
      this.deferredWatchRefresh = false;
    }
    const current = fresh && prior.client === name && prior.review ? prior : undefined;
    const warm = this.query.peek<Pane>(key) ?? current;
    const epoch = this.epoch,
      view = ++this.view;
    if (this.paneKey && JSON.stringify(key) !== JSON.stringify(this.paneKey))
      this.query.cancel(this.paneKey);
    if (this.diffKey) this.query.cancel(this.diffKey);
    this.diffKey = undefined;
    this.paneKey = key;
    const recent = remember
      ? Object.freeze([name, ...this.snapshot.recent.filter((item) => item !== name)].slice(0, 12))
      : this.snapshot.recent;
    this.publish({
      ...(warm ?? blank),
      client: name,
      status: warm ? "ready" : "loading",
      paneStale: !!warm,
      reviewCounts: Object.freeze({}),
      reviewDiffs: Object.freeze({}),
      reviewFile:
        warm?.review?.files.find((file) => file.identity.path === warm?.diffs[0]?.depotFile)
          ?.identity.key ?? warm?.review?.files[0]?.identity.key,
      reviewLoading: !!warm?.review?.files.length && warm.diffs.length === 0,
      error: undefined,
      recent,
      ...(prior.client !== name ? { workspaceSummary: undefined, watchActive: false } : {}),
    });
    if (remember)
      void this.persistence.remember(source.key, name).catch((error) => {
        if (epoch === this.epoch && view === this.view)
          this.publish({ error: explainError(error) });
      });
    // Measure on open and on a fresh reload (an explicit refresh or after a write).
    if (prior.client !== name || !prior.workspaceSummary || fresh) this.startSummary(name);
    const request = this.query.fetch<Pane>(
      key,
      async (signal) => {
        const queue = Object.freeze([...(await source.queue(workspace, signal))]);
        signal.throwIfAborted();
        const selected = queue.find((entry) => changeKey(entry) === warm?.selected) ?? queue[0];
        const previousSource = warm?.review?.source;
        // A numbered pending or shelved change can disappear between loads: a submit
        // renumbers it, or it is deleted. Keeping it would ask the server for a change
        // that no longer exists ("Change N unknown") on every reload.
        const gone = (kind: "pending" | "shelved", change: number) =>
          !queue.some(
            (entry) =>
              "change" in entry.source &&
              entry.source.change === change &&
              (kind === "pending" || entry.source.kind === "shelved"),
          );
        const existing = !(
          (previousSource?.kind === "shelved" || previousSource?.kind === "pending") &&
          typeof previousSource.change === "number" &&
          gone(previousSource.kind, previousSource.change)
        );
        const reviewSource = previousSource && existing ? previousSource : selected?.source;
        const review =
          reviewSource && source.review
            ? await source.review(workspace, reviewSource, signal)
            : undefined;
        const diffs =
          !review && selected && source.diff
            ? Object.freeze([...(await source.diff(workspace, selected.source, signal))])
            : blank.diffs;
        return Object.freeze({
          queue,
          selected: (existing ? warm?.selected : undefined) ?? (selected && changeKey(selected)),
          diffs,
          review,
        });
      },
      { tags, fresh: fresh || !!warm },
    );
    const abort = () => this.query.cancel(key, request);
    if (cancel?.aborted) abort();
    else cancel?.addEventListener("abort", abort, { once: true });
    return request
      .then(
        (pane) => {
          if (epoch === this.epoch && view === this.view) {
            const preferredFile = this.snapshot.reviewFile;
            this.publish({
              ...pane,
              status: "ready",
              paneStale: false,
              error: undefined,
              reviewFile: undefined,
              reviewLoading: false,
            });
            this.syncWatcher();
            this.startReviewFile(pane.review, preferredFile);
          }
        },
        (error) => {
          if (epoch !== this.epoch || view !== this.view) return;
          if ((error as Error).name === "AbortError") {
            // Restore only the pane fields this load replaced; everything else (mutation
            // version, theme, workspaces, reports) may have been published since.
            if (prior.client === name) {
              this.resetLoaded(prior.review, prior.reviewDiffs);
              this.publish({
                queue: prior.queue,
                selected: prior.selected,
                diffs: prior.diffs,
                review: prior.review,
                reviewFile: prior.reviewFile,
                reviewLoading: prior.reviewLoading,
                reviewCounts: prior.reviewCounts,
                reviewDiffs: prior.reviewDiffs,
                status: prior.status,
                error: prior.error,
                paneStale: prior.paneStale || !stamp.current(),
              });
              this.syncWatcher();
            } else if (!cancel?.aborted) {
              this.publish({ status: "ready" });
              this.syncWatcher();
            }
          } else {
            this.publish({ status: "error", error: explainError(error) });
            this.syncWatcher();
            if (propagate) throw error;
          }
        },
      )
      .finally(() => cancel?.removeEventListener("abort", abort));
  }

  selectChange(index: number): Promise<void> {
    const source = this.source,
      entry = this.snapshot.queue[index];
    const workspace = this.snapshot.workspaces.find((item) => item.client === this.snapshot.client);
    if (!source || !workspace || !entry || !this.paneKey) return Promise.resolve();
    return this.selectSource(workspace, entry.source, changeKey(entry));
  }

  async openReview(review: ReviewSource, fileKeys?: readonly string[]) {
    const workspace =
      this.changelistContext?.workspace ??
      this.snapshot.workspaces.find((item) => item.client === this.snapshot.client);
    if (workspace) {
      const selected =
        review.kind === "range"
          ? JSON.stringify([review.kind, review.from, review.to])
          : JSON.stringify([review.kind, "change" in review ? review.change : review.file.key]);
      await this.selectSource(workspace, review, selected, fileKeys);
    }
  }

  private async selectSource(
    workspace: Workspace,
    reviewSource: ReviewSource,
    selected: string,
    fileKeys?: readonly string[],
  ) {
    const source = this.source;
    if (!source || !this.paneKey) return;
    const parent = this.paneKey,
      key: QueryTag = ["diff", ...parent.slice(1), selected];
    const tags = this.paneTags(workspace.client);
    const epoch = this.epoch,
      view = ++this.view;
    if (this.diffKey && JSON.stringify(this.diffKey) !== JSON.stringify(key))
      this.query.cancel(this.diffKey);
    this.diffKey = key;
    this.query.cancel(parent);
    this.abortReview();
    this.watcher.stop();
    this.deferredWatchRefresh = false;
    this.publish({
      selected,
      review: undefined,
      reviewCounts: Object.freeze({}),
      reviewDiffs: Object.freeze({}),
      reviewFile: undefined,
      reviewLoading: !!source.review,
      watchActive: false,
      error: undefined,
      diffs: source.review
        ? blank.diffs
        : (this.query.peek<readonly FileDiff[]>(key) ?? blank.diffs),
    });
    try {
      if (source.review) {
        const request = new AbortController();
        this.previewRequest = request;
        const manifest = await source.review(workspace, reviewSource, request.signal);
        const review = fileKeys ? manifest.restrict(fileKeys) : manifest;
        if (epoch !== this.epoch || view !== this.view || request.signal.aborted) return;
        this.publish({ review, reviewLoading: false, status: "ready", paneStale: false });
        this.syncWatcher();
        this.startReviewFile(review);
      } else if (
        source.diff &&
        reviewSource.kind !== "revisions" &&
        reviewSource.kind !== "range"
      ) {
        const diffs = await this.query.fetch(
          key,
          async (signal) =>
            Object.freeze([...(await source.diff!(workspace, reviewSource, signal))]),
          { tags },
        );
        if (epoch !== this.epoch || view !== this.view) return;
        this.query.put(
          parent,
          Object.freeze({ queue: this.snapshot.queue, selected, diffs, review: undefined }),
          tags,
        );
        this.publish({ diffs, status: "ready" });
        this.syncWatcher();
      }
    } catch (error) {
      if (epoch === this.epoch && view === this.view && (error as Error).name !== "AbortError") {
        this.publish({ status: "error", reviewLoading: false, error: explainError(error) });
        this.syncWatcher();
      }
    }
  }

  async history(filters: HistoryFilter, signal: AbortSignal): Promise<readonly ChangeEntry[]> {
    const workspace = this.snapshot.workspaces.find((item) => item.client === this.snapshot.client);
    const source = this.source;
    if (!workspace || !source?.history) return [];
    const found = await source.history(workspace, filters, signal);
    // Remembered so a change opened from these results is named in the main frame.
    if (source === this.source)
      for (const entry of found) {
        this.known.delete(changeKey(entry));
        this.known.set(changeKey(entry), entry);
        if (this.known.size > MAX_KNOWN) this.known.delete(this.known.keys().next().value!);
      }
    return found;
  }

  private heading(snapshot: ShellSnapshot): ReviewHeading | undefined {
    const queued = snapshot.queue.find((entry) => changeKey(entry) === snapshot.selected);
    const source: ReviewSource | undefined =
      snapshot.review?.source ?? queued?.source ?? this.known.get(snapshot.selected ?? "")?.source;
    if (!source && !snapshot.selected) return undefined;
    if (source?.kind === "revisions")
      return Object.freeze({
        label: `${source.file.path}#${source.before} → #${source.after}`,
        title: "",
        owner: "",
        client: "",
        queued: false,
      });
    if (source?.kind === "range")
      return Object.freeze({
        label: `Changes @${source.from},@${source.to}`,
        title: "",
        owner: "",
        client: "",
        queued: false,
      });
    const entry = queued ?? this.known.get(snapshot.selected ?? "");
    const change = source?.change ?? entry?.source.change;
    const kind = source?.kind ?? entry?.source.kind;
    return Object.freeze({
      label:
        change === "default"
          ? "Default changelist"
          : `Change ${change ?? "?"}${kind && kind !== "pending" ? ` (${kind})` : ""}`,
      title: entry?.title ?? "",
      owner: entry?.owner ?? "",
      client: entry?.client ?? "",
      queued: !!queued,
    });
  }

  versions(file: ReviewFile, signal: AbortSignal) {
    const workspace = this.snapshot.workspaces.find((item) => item.client === this.snapshot.client);
    return workspace && this.source?.versions
      ? this.source.versions(workspace, file, signal)
      : Promise.resolve([]);
  }

  private abortReview() {
    this.fileRequest?.abort();
    this.previewRequest?.abort();
    this.countRequest?.abort();
    this.resetLoaded(undefined);
  }

  /** Forget the loaded diffs (another review, other options), or adopt `from`'s. */
  private resetLoaded(
    review: ReviewSession | undefined,
    from?: Readonly<Record<string, FileDiff>>,
  ) {
    this.loaded.clear();
    this.attempted.clear();
    this.countTried.clear();
    this.counts.clear();
    clearTimeout(this.publishTimer);
    this.publishTimer = undefined;
    this.loadedFor = review;
    for (const [key, diff] of Object.entries(from ?? {})) this.loaded.set(key, diff);
  }

  private startReviewFile(session: ReviewSession | undefined, preferred?: string) {
    const selected =
      session?.files.find((file) => file.identity.key === preferred) ?? session?.files[0];
    if (selected) void this.selectReviewFile(selected.identity.key);
  }

  async selectReviewFile(key: string, prefs?: DiffOptions) {
    const review = this.snapshot.review;
    if (!review || !review.files.some((file) => file.identity.key === key)) return;
    this.fileRequest?.abort();
    if (this.loadedFor !== review) this.resetLoaded(review);
    if (prefs) {
      const changed =
        (this.reviewPrefs.context ?? 3) !== (prefs.context ?? 3) ||
        (this.reviewPrefs.whitespace ?? "exact") !== (prefs.whitespace ?? "exact");
      this.reviewPrefs = prefs;
      if (changed) {
        this.countRequest?.abort();
        this.resetLoaded(review);
        this.publish({ reviewCounts: Object.freeze({}), reviewDiffs: Object.freeze({}) });
      }
    }
    const request = new AbortController(),
      previous = this.loaded.get(key);
    this.fileRequest = request;
    const guard = () =>
      this.fileRequest === request && !request.signal.aborted && this.snapshot.review === review;
    // The neighbour after (or before) the selected file loads with the visible files.
    const index = review.files.findIndex((file) => file.identity.key === key);
    this.aheadKey = (review.files[index + 1] ?? review.files[index - 1])?.identity.key;
    this.publish({
      reviewFile: key,
      reviewLoading: !previous,
      diffs: previous ? [previous] : blank.diffs,
      error: undefined,
    });
    try {
      // The selected file has its own diff lane; background loads never hold it up (R06-10).
      const diff = previous ?? (await review.load(key, request.signal, this.reviewPrefs));
      if (!guard()) return;
      const diffs = Object.freeze([diff]);
      this.remember(review, key, diff);
      this.publish({ diffs, reviewLoading: false });
      if (this.paneKey)
        this.query.put(
          this.paneKey,
          Object.freeze({
            queue: this.snapshot.queue,
            selected: this.snapshot.selected,
            diffs,
            review,
          }),
          this.paneTags(this.snapshot.client),
        );
      this.loadVisible();
    } catch (error) {
      if (guard()) this.publish({ reviewLoading: false, error: explainError(error) });
    }
  }

  /** The diff options the selected file was loaded with (context and whitespace). */
  get reviewOptions(): DiffOptions {
    return this.reviewPrefs;
  }

  /**
   * Search the displayed diff of every review file, from line `from.line` of
   * file `from.key` (see `findInReview`). `current` is the selected file's
   * parsed diff, so it is not loaded again.
   */
  searchReview(
    query: string,
    from: { key: string | undefined; line: number },
    signal: AbortSignal,
    current?: ParsedDiff,
  ): Promise<ReviewMatch | undefined> {
    const review = this.snapshot.review;
    if (!review) return Promise.resolve(undefined);
    return findInReview(review, query, from, this.reviewPrefs, signal, current);
  }

  /**
   * Say which review files a view shows (the files in and near a diff
   * stream's viewport), and which it only needs counts for (`counts`: its
   * file list window). They load in the background with the current
   * options, after the selected file, batched (R06-9: one fstat and bounded
   * prints per call, see `ReviewSession.loadMany`), and land in
   * `reviewDiffs` and `reviewCounts`; counted files keep no diff, and a count
   * already known for the same content costs no command. A new call replaces the previous one; any
   * navigation of the review cancels it. At most 64 files per call; a file is
   * tried once per review and options, except that a diff over its budget is
   * not kept, so selecting that file tries it again (R06-10).
   */
  showReviewFiles(keys: readonly string[], counts: readonly string[] = []) {
    this.visibleKeys = keys.slice(0, 64);
    this.countKeys = counts.slice(0, 64);
    this.loadVisible();
  }
  /** Count the files a list shows, without keeping their diffs (see `showReviewFiles`). */
  countReviewFiles(keys: readonly string[]) {
    this.showReviewFiles(this.visibleKeys, keys);
  }

  private loadVisible() {
    const review = this.snapshot.review;
    if (!review) return;
    if (this.loadedFor !== review) this.resetLoaded(review);
    const wantedNow = () => {
      const known = new Set(review.files.map((file) => file.identity.key));
      const shown = [...new Set([...(this.aheadKey ? [this.aheadKey] : []), ...this.visibleKeys])]
        .filter((key) => known.has(key) && !this.loaded.has(key) && !this.attempted.has(key))
        .slice(0, 64);
      const counted = this.countKeys.filter(
        (key) =>
          known.has(key) &&
          !shown.includes(key) &&
          !this.loaded.has(key) &&
          !this.countTried.has(key) &&
          !this.counts.has(key) &&
          !(key in this.snapshot.reviewCounts),
      );
      return { shown, counted: counted.slice(0, Math.max(0, 64 - shown.length)) };
    };
    // One batch at a time: a batch that has not started picks up the latest keys
    // when it starts; one that has started finishes, then the next one runs.
    if (this.batch?.review === review && !this.batch.request.signal.aborted) {
      if (this.batch.started) this.batch.again = true;
      return;
    }
    const first = wantedNow();
    if (!first.shown.length && !first.counted.length) return;
    const request = new AbortController();
    this.countRequest = request;
    const batch = { review, request, started: false, again: false };
    this.batch = batch;
    const live = () => !request.signal.aborted && this.snapshot.review === review;
    const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    void (async () => {
      try {
        // Coalesce a burst of window changes; the selected file goes first.
        await pause(60);
        while (live() && this.snapshot.reviewLoading) await pause(40);
        if (!live()) return;
        const { shown, counted } = wantedNow();
        batch.started = true;
        const wanted = [...shown, ...counted];
        if (!wanted.length) return;
        await review.loadMany(
          wanted,
          request.signal,
          this.reviewPrefs,
          (key, diff) => {
            if (!live()) return;
            this.attempted.add(key);
            this.remember(review, key, diff, true);
          },
          new Set(counted),
          (key, count) => {
            if (!live()) return;
            this.countTried.add(key);
            this.counts.set(key, count);
            this.publishTimer ??= setTimeout(() => this.publishLoaded(review), PUBLISH_EVERY_MS);
          },
        );
        if (live()) {
          for (const key of shown) this.attempted.add(key);
          for (const key of counted) this.countTried.add(key);
        }
      } catch {
        /* background loading never displaces a selected result */
      } finally {
        if (this.batch === batch) {
          this.batch = undefined;
          if (batch.again && live()) this.loadVisible();
        }
      }
    })();
  }

  /**
   * Keep a loaded diff (never one over its budget) and publish it with its
   * count; `later` (background results) publishes with the next few results.
   */
  private remember(review: ReviewSession, key: string, diff: FileDiff, later = false) {
    if (this.loadedFor !== review) return;
    if (!exceededBudget(diff)) {
      this.loaded.delete(key);
      this.loaded.set(key, diff);
      let bytes = 0;
      for (const item of this.loaded.values()) bytes += item.patch?.length ?? 0;
      for (const [oldest, item] of this.loaded) {
        if (this.loaded.size <= MAX_LOADED && bytes <= MAX_LOADED_PATCH) break;
        if (oldest === key || oldest === this.snapshot.reviewFile) continue;
        this.loaded.delete(oldest);
        bytes -= item.patch?.length ?? 0;
      }
    }
    if (diff.patch !== undefined)
      this.counts.set(key, { additions: diff.additions, deletions: diff.deletions });
    if (diff.localPath) {
      this.watcher.addFallbackDirs([dirname(diff.localPath)]);
      if (key === this.snapshot.reviewFile) {
        this.watcher.setFocusFile(diff.localPath);
      }
    }
    if (later) {
      this.publishTimer ??= setTimeout(() => this.publishLoaded(review), PUBLISH_EVERY_MS);
      return;
    }
    this.publishLoaded(review);
  }
  private publishLoaded(review: ReviewSession) {
    clearTimeout(this.publishTimer);
    this.publishTimer = undefined;
    if (this.loadedFor !== review || this.snapshot.review !== review) return;
    const counts = Object.entries(this.snapshot.reviewCounts).filter(
      ([key]) => !this.counts.has(key),
    );
    this.publish({
      reviewDiffs: Object.freeze(Object.fromEntries(this.loaded)),
      reviewCounts: Object.freeze(Object.fromEntries([...counts, ...this.counts].slice(-512))),
    });
    this.counts.clear();
  }

  reviewMarkKey(key: string): string {
    const source = this.snapshot.review?.source;
    const workspace = source?.kind === "pending" ? this.snapshot.client : undefined;
    const identity =
      source?.kind === "revisions"
        ? [source.kind, source.file.key, source.before, source.after]
        : source?.kind === "range"
          ? [source.kind, source.from, source.to]
          : source
            ? [source.kind, source.change]
            : undefined;
    return JSON.stringify([this.source?.key, workspace, identity, key]);
  }

  /** The Swarm integration for a saved profile; undefined for a discovered connection. */
  get swarm(): SwarmIntegration | undefined {
    return this.swarm_;
  }
  requireSwarm(): SwarmIntegration {
    if (!this.swarm_) throw new Error("Save a connection profile to use Swarm");
    return this.swarm_;
  }

  async toggleReviewed(key: string) {
    const epoch = this.epoch;
    const reviewed = await this.reviewMarks.toggle(this.reviewMarkKey(key));
    if (epoch === this.epoch) this.publish({ reviewed });
  }

  stepChange(delta: number): Promise<void> {
    const index = this.snapshot.queue.findIndex(
      (item) => changeKey(item) === this.snapshot.selected,
    );
    return this.selectChange(Math.max(0, Math.min(this.snapshot.queue.length - 1, index + delta)));
  }
  stepWorkspace(delta: number): Promise<void> {
    const ws = this.snapshot.workspaces;
    const index = ws.findIndex((item) => item.client === this.snapshot.client);
    return ws.length
      ? this.switchWorkspace(ws[(index + delta + ws.length) % ws.length]!.client)
      : Promise.resolve();
  }
  refresh(): void {
    const source = this.source;
    if (!source) return;
    this.abortReview();
    this.abortReload();
    this.publish({ paneStale: !!this.snapshot.review });
    const epoch = this.epoch,
      initialView = this.view;
    const { result } = this.operations.run("Refresh workspace", async (signal) => {
      if (epoch !== this.epoch || this.view !== initialView) return;
      this.query.invalidate([[]]);
      await this.loadWorkspaces(source, epoch, true, initialView, signal);
      signal.throwIfAborted();
    });
    void result.catch((error) => {
      if (
        epoch === this.epoch &&
        this.view === initialView &&
        (error as Error).name !== "AbortError"
      ) {
        this.publish({ status: "error", error: explainError(error) });
        this.syncWatcher();
      }
    });
  }
  /** Tags the active pane reads: its workspace and the depot (shelved changes in the queue). */
  private paneTags(client: string): readonly QueryTag[] {
    return [this.workspaceTag(client), queryTags.depot];
  }
  /** A workspace tag spelled as the server compares names, so peers' tags meet ours. */
  workspaceTag(client: string): QueryTag {
    return queryTags.workspace(
      this.source?.workspaceCaseInsensitive ? client.toLowerCase() : client,
    );
  }

  private invalidatePeerMutation(tags: readonly QueryTag[]) {
    this.query.invalidate(tags);
    const visible = [...this.paneTags(this.snapshot.client), queryTags.workspaces];
    if (!tags.some((tag) => visible.some((mine) => tagsIntersect(tag, mine)))) return;
    this.view++;
    this.abortReview();
    this.abortReload();
    this.publish({ paneStale: true });
    // A write of ours still running reloads when it settles, which covers this notice.
    if (!this.writes.active) this.refresh();
  }

  /**
   * The active connection, for work that spans several calls. `current()` turns
   * false when the connection is replaced or any of its server state is
   * invalidated (a write, a peer's write, a refresh); `revision` changes with it.
   */
  get activeConnectionContext() {
    const source = this.source;
    if (!source) return;
    const stamp = this.query.stamp([[]]);
    return {
      source,
      revision: this.query.version([]),
      current: () => this.source === source && stamp.current(),
    };
  }

  /** As above for the selected workspace; stale once another is selected or its state changes. */
  get activeWorkspaceContext() {
    const source = this.source;
    const workspace = this.snapshot.workspaces.find((item) => item.client === this.snapshot.client);
    if (!source || !workspace) return;
    const stamp = this.query.stamp([this.workspaceTag(workspace.client), queryTags.workspaces]);
    return {
      source,
      workspace,
      revision: this.query.version([]),
      current: () =>
        this.source === source &&
        stamp.current() &&
        this.snapshot.workspaces.some(
          (item) =>
            item.client === this.snapshot.client &&
            item.client === workspace.client &&
            item.Root === workspace.Root &&
            item.Stream === workspace.Stream,
        ),
    };
  }

  private readonly contexts = new Map<string, { workspace: Workspace; service: unknown }>();
  private context<T>(name: string, service: T | undefined) {
    const workspace = this.snapshot.workspaces.find((item) => item.client === this.snapshot.client);
    if (!workspace || !service) {
      this.contexts.delete(name);
      return undefined;
    }
    const known = this.contexts.get(name);
    if (known?.workspace === workspace && known.service === service)
      return known as { workspace: Workspace; service: T };
    const next = Object.freeze({ workspace, service });
    this.contexts.set(name, next);
    return next;
  }
  get workspaceService(): WorkspaceService | undefined {
    return this.source?.manage;
  }

  private stopSummary() {
    this.summaries.stop();
  }
  /** One estimate, cancelled by the next; a remote workspace has nothing to sync here. */
  private startSummary(name: string) {
    const source = this.source;
    const workspace = this.snapshot.workspaces.find((item) => item.client === name);
    if (workspace?.remote) return this.summaries.stop();
    this.summaries.measure(this.workspaceService, name, () => !!source?.needsSignIn?.());
  }

  /** Refuse sync and file writes in a workspace this machine does not own. */
  private requireLocal(workspace: Workspace) {
    if (workspace.remote) throw new RemoteWorkspaceError(workspace.client, workspace.remote);
  }

  /** Workspace spec writes (create, edit, delete); they change the workspace list too. */
  runWorkspaceChange<T>(
    label: string,
    work: (
      service: WorkspaceService,
      signal: AbortSignal,
      progress: (p: Progress) => void,
    ) => Promise<T>,
    preferred?: string,
    target?: string,
  ): { id: number; result: Promise<T> } {
    const service = this.workspaceService;
    if (!service) throw new Error("No workspace connection is active");
    const workspace = target ?? preferred;
    return this.runMutation(
      label,
      (signal, progress) => work(service, signal, progress),
      preferred,
      {
        ...(workspace ? { workspace } : {}),
        tags: [queryTags.workspaces, this.workspaceTag(workspace || this.snapshot.client)],
      },
    );
  }

  /** Stable while the active workspace record and service are, so views can subscribe to it. */
  get changelistContext() {
    return this.context("changelists", this.source?.changelists);
  }

  /** Runs one request or plan, or several in order as one operation (see `ChangelistService.executeAll`). */
  runChangelistChange(
    label: string,
    request: ChangeRequest | ChangePlan | readonly (ChangeRequest | ChangePlan)[],
    confirmed = false,
  ) {
    const context = this.changelistContext;
    if (!context) throw new Error("No workspace connection is active");
    this.requireLocal(context.workspace);
    const requests: readonly (ChangeRequest | ChangePlan)[] = Array.isArray(request)
      ? request
      : [request as ChangeRequest | ChangePlan];
    if (!requests.length) throw new Error("Choose a changelist");
    const shared = requests.some((item) =>
      ["shelve", "unshelve", "delete-shelf", "delete"].includes(
        "request" in item
          ? item.request.operation.kind
          : item.kind === "files"
            ? item.operation.kind
            : item.kind,
      ),
    );
    return this.runMutation(
      label,
      (signal) => context.service.executeAll(context.workspace, requests, confirmed, signal),
      undefined,
      {
        tags: [this.workspaceTag(context.workspace.client), ...(shared ? [queryTags.depot] : [])],
      },
    );
  }

  /** Stable while the active workspace record and service are, so views can subscribe to it. */
  get fileContext() {
    return this.context("files", this.source?.files);
  }

  executeFiles(plan: FilePlan, confirmed = false) {
    const context = this.fileContext;
    if (!context) throw new Error("No active file browser workspace");
    this.requireLocal(context.workspace);
    return this.runMutation(
      `File ${plan.intent.kind}`,
      (signal) => context.service.execute(context.workspace, plan, confirmed, signal),
      undefined,
      { tags: [this.workspaceTag(context.workspace.client)] },
    );
  }

  applyFileScan(plan: ScanPlan, confirmed = false) {
    const context = this.fileContext;
    if (!context) throw new Error("No active file browser workspace");
    this.requireLocal(context.workspace);
    return this.runMutation(
      plan.scan.mode === "clean" ? "Clean reviewed files" : "Reconcile reviewed files",
      (signal, progress) =>
        context.service.apply(context.workspace, plan, confirmed, signal, progress),
      undefined,
      { tags: [this.workspaceTag(context.workspace.client)] },
    );
  }

  /** Stable while the active workspace record and service are, so views can subscribe to it. */
  get submissionContext() {
    return this.context("submissions", this.source?.submissions);
  }

  executeSubmit(plan: SubmitPlan) {
    const context = this.submissionContext;
    if (!context) throw new Error("No Perforce workspace is active");
    this.requireLocal(context.workspace);
    return this.runMutation(
      "Submit change",
      (signal, progress, cancellable) =>
        context.service.submit(context.workspace, plan, signal, progress, cancellable),
      undefined,
      {
        dynamicCancel: true,
        returnOnAbort: true,
        tags: [this.workspaceTag(context.workspace.client), queryTags.depot],
      },
    );
  }

  resolveFiles(
    plan: ResolvePlan,
    mode: ResolveMode,
    keys: readonly string[],
    confirmed = false,
    manual?: ManualMerge,
  ) {
    const context = this.submissionContext;
    if (!context) throw new Error("No Perforce workspace is active");
    this.requireLocal(context.workspace);
    return this.runMutation(
      "Resolve files",
      (signal) =>
        context.service.resolve(context.workspace, plan, mode, keys, confirmed, signal, manual),
      undefined,
      { tags: [this.workspaceTag(context.workspace.client)] },
    );
  }

  syncForResolve(plan: SubmitPlan) {
    const context = this.submissionContext;
    if (!context) throw new Error("No Perforce workspace is active");
    this.requireLocal(context.workspace);
    return this.runMutation(
      "Sync files needing resolve",
      (signal) => context.service.syncForResolve(context.workspace, plan, signal),
      undefined,
      { tags: [this.workspaceTag(context.workspace.client)] },
    );
  }

  /**
   * Run one write through the single gate (`MutationRunner`): the workspace lease,
   * tag invalidation at start and settle, then a cancellable reload of the panes.
   * `result` settles after that reload.
   */
  runMutation<T>(
    label: string,
    work: MutationWork<T>,
    preferred?: string,
    options: MutationOptions = {},
  ) {
    const source = this.source;
    if (!source) throw new Error("No connection is active");
    const { workspace, tags, ...run } = options;
    const name = workspace ?? (this.snapshot.client || source.initial);
    const epoch = this.epoch;
    const op = this.writes.run(
      label,
      {
        server: source.mutationServer ?? source.key,
        workspace: source.workspaceCaseInsensitive ? name.toLowerCase() : name,
        tags: tags ?? [this.workspaceTag(name), queryTags.depot],
        live: () => epoch === this.epoch,
        started: () => {
          this.abortReload();
          if (this.snapshot.review) {
            this.abortReview();
            this.view++;
            this.publish({ paneStale: true, reviewLoading: false });
          }
        },
        settled: () => {
          this.abortReview();
          this.publish({ paneStale: true });
        },
      },
      work,
      run,
    );
    // The reload reads fresh state, which covers a peer write seen meanwhile.
    const reload = () => this.reloadAfterMutation(source, epoch, preferred);
    const result = op.result.then(
      async (value) => {
        await reload();
        return value;
      },
      async (error: unknown) => {
        await reload();
        throw error;
      },
    );
    return { id: op.id, result };
  }

  private abortReload() {
    this.reloadRequest?.abort();
    this.reloadRequest = undefined;
  }

  /** Fresh descriptors before any pane is rebound to an edited root; cancellable, holds no lease. */
  private async reloadAfterMutation(source: ShellSource, epoch: number, preferred?: string) {
    if (epoch !== this.epoch || this.source !== source) return;
    this.abortReload();
    const request = new AbortController();
    this.reloadRequest = request;
    try {
      await this.loadWorkspaces(source, epoch, true, this.view, request.signal, preferred);
    } catch (error) {
      if (epoch === this.epoch && !request.signal.aborted) {
        this.publish({ error: explainError(error) });
        this.syncWatcher();
      }
    } finally {
      if (this.reloadRequest === request) this.reloadRequest = undefined;
      if (epoch === this.epoch) this.watcher.resume();
    }
  }

  executeSync(plan: SyncPlan, confirmed: boolean) {
    const epoch = this.epoch;
    const workspace = this.snapshot.workspaces.find((item) => item.client === plan.client);
    if (workspace) this.requireLocal(workspace);
    return this.runWorkspaceChange(
      "Sync workspace",
      async (service, signal, progress) => {
        const report = await service.execute(plan, confirmed, signal, progress);
        if (epoch === this.epoch && plan.client === this.snapshot.client)
          this.publish({ syncReport: report });
        return report;
      },
      undefined,
      plan.client,
    );
  }

  setTheme(theme: Theme): void {
    this.publish({ theme });
    void this.persistence
      .theme(theme)
      .catch((error) => this.publish({ error: explainError(error) }));
  }

  setSidebarColumns(columns: number | undefined): void {
    const next = columns === undefined ? undefined : Math.round(columns);
    this.publish(next === undefined ? { sidebarColumns: undefined } : { sidebarColumns: next });
    void this.persistence
      .sidebarColumns(next)
      .catch((error) => this.publish({ error: explainError(error) }));
  }

  /** Enable or disable live workspace watching for pending changelist diffs. */
  setWatchEnabled(enabled: boolean): void {
    if (this.watchEnabled_ === enabled) {
      this.syncWatcher();
      return;
    }
    this.watchEnabled_ = enabled;
    this.syncWatcher();
  }

  /**
   * Synchronize the workspace watcher with the current connection, auth state,
   * active workspace effective root, and open review kind.
   */
  syncWatcher(): void {
    const source = this.source;
    const workspace = this.snapshot.workspaces.find((item) => item.client === this.snapshot.client);
    const effectiveRoot = workspace ? this.resolveWatchRoot(workspace) : undefined;
    const shouldWatch =
      this.watchEnabled_ &&
      !!source &&
      !source.needsSignIn?.() &&
      !!workspace &&
      !workspace.remote &&
      !!effectiveRoot &&
      this.snapshot.review?.source.kind === "pending";
    if (shouldWatch) {
      this.watcher.start(effectiveRoot, this.watchFallbackDirs());
      const activeKey = this.snapshot.reviewFile;
      const activeDiff =
        (activeKey
          ? (this.loaded.get(activeKey) ?? this.snapshot.reviewDiffs[activeKey])
          : undefined) ?? this.snapshot.diffs[0];
      this.watcher.setFocusFile(activeDiff?.localPath);
    } else {
      this.watcher.stop();
    }
    const watchActive = this.watcher.active;
    if (
      this.snapshot.watchEnabled !== this.watchEnabled_ ||
      this.snapshot.watchActive !== watchActive
    ) {
      this.publish({ watchEnabled: this.watchEnabled_, watchActive });
    }
    if (shouldWatch && watchActive) {
      if (this.deferredWatchRefresh) {
        this.deferredWatchRefresh = false;
        void this.refreshPendingReview();
      } else {
        this.watcher.resume();
      }
    }
  }

  private resolveWatchRoot(workspace: Workspace): string | undefined {
    const candidates = [
      workspace.Root,
      ...(workspace.AltRoots?.map((item) => item.AltRoots) ?? []),
    ];
    for (const candidate of candidates) {
      if (!candidate || candidate === "null" || !isAbsolute(candidate)) continue;
      try {
        if (statSync(candidate).isDirectory()) return candidate;
      } catch {
        // Candidate root does not exist on this machine; try next AltRoot.
      }
    }
    return undefined;
  }

  private watchFallbackDirs(): string[] {
    const dirs = new Set<string>();
    for (const diff of this.loaded.values()) {
      if (diff.localPath) dirs.add(dirname(diff.localPath));
    }
    for (const diff of this.snapshot.diffs) {
      if (diff.localPath) dirs.add(dirname(diff.localPath));
    }
    return [...dirs];
  }

  /**
   * Tell the shell that the app lost or got back the user's focus. On return, the
   * open pending review reloads the files saved in between (another window's
   * editor, a build). Nothing is asked of the server unless a file changed, and
   * watch mode, which sees saves as they happen, needs none of this.
   */
  async setFocused(focused: boolean): Promise<void> {
    if (!focused) {
      this.blurStamps =
        this.snapshot.review?.source.kind === "pending" ? this.stampLoaded() : undefined;
      return;
    }
    const before = this.blurStamps;
    this.blurStamps = undefined;
    const review = this.snapshot.review;
    if (!before || !review) return;
    const [old, now] = await Promise.all([before, this.stampLoaded()]);
    if (this.snapshot.review !== review || this.snapshot.watchActive) return;
    const changed = new Set<string>();
    for (const [path, stamp] of now) {
      if (old.has(path) && old.get(path) !== stamp) changed.add(path);
    }
    if (changed.size) await this.reloadPendingReview(changed);
  }

  /** What identifies the saved contents of each loaded diff's workspace file. */
  private async stampLoaded(): Promise<ReadonlyMap<string, string>> {
    const paths = new Set<string>();
    for (const { localPath } of this.loaded.values()) if (localPath) paths.add(resolve(localPath));
    return new Map(
      await Promise.all(
        [...paths].map(async (path): Promise<[string, string]> => {
          const info = await stat(path).catch(() => undefined);
          return [path, info ? `${info.mtimeMs}:${info.size}:${info.ino}` : "missing"];
        }),
      ),
    );
  }

  /**
   * Reload the currently open pending review diff in-place after an external
   * workspace file save without disrupting the user's selected file.
   */
  async refreshPendingReview(changedPaths?: ReadonlySet<string>): Promise<void> {
    if (this.watchEnabled_) await this.reloadPendingReview(changedPaths);
  }

  private async reloadPendingReview(changedPaths?: ReadonlySet<string>): Promise<void> {
    const source = this.source;
    const review = this.snapshot.review;
    if (
      !source ||
      source.needsSignIn?.() ||
      this.writes.active ||
      !review ||
      review.source.kind !== "pending"
    ) {
      return;
    }
    const key = this.snapshot.reviewFile ?? review.files[0]?.identity.key;
    if (!key) return;

    let invalidatedSelected = true;
    let invalidatedAny = false;
    if (changedPaths && changedPaths.size > 0 && this.loadedFor === review) {
      const matchesChanged = (localPath: string | undefined): boolean => {
        if (!localPath) return true;
        const resolved = resolve(localPath);
        let real: string | undefined;
        try {
          const r = realpathSync(resolved);
          if (r !== resolved) real = r;
        } catch {
          // File may have been deleted; fall back to resolved path only.
        }
        for (const changed of changedPaths) {
          if (
            resolved === changed ||
            resolved.startsWith(changed + sep) ||
            (real !== undefined && (real === changed || real.startsWith(changed + sep)))
          ) {
            return true;
          }
        }
        return false;
      };
      for (const [loadedKey, diff] of this.loaded) {
        if (matchesChanged(diff.localPath)) {
          this.loaded.delete(loadedKey);
          this.attempted.delete(loadedKey);
          this.countTried.delete(loadedKey);
          this.counts.delete(loadedKey);
          invalidatedAny = true;
        }
      }
      invalidatedSelected = !this.loaded.has(key);
      if (!invalidatedSelected) {
        if (invalidatedAny) {
          this.publishLoaded(review);
          this.loadVisible();
        }
        return;
      }
    } else {
      this.countRequest?.abort();
      this.resetLoaded(review);
    }

    this.fileRequest?.abort();
    const request = new AbortController();
    this.fileRequest = request;
    const guard = () =>
      this.fileRequest === request && !request.signal.aborted && this.snapshot.review === review;
    try {
      const diff = await review.load(key, request.signal, this.reviewPrefs);
      if (!guard()) return;
      const diffs = Object.freeze([diff]);
      this.remember(review, key, diff);
      this.publish({ diffs, reviewLoading: false });
      this.loadVisible();
    } catch {
      // External watch reloads never displace the open view with transient errors,
      // but must not leave reviewLoading stranded at true if an in-flight load was aborted.
      if (guard() && this.snapshot.reviewLoading) {
        this.publish({ reviewLoading: false });
      }
    }
  }
}
