import { randomUUID } from "node:crypto";
import {
  changeKey,
  ConnectionManager,
  explainError,
  progressText,
  reviewHeadingText,
  setAsideLabel,
  setAsideText,
  ShellController,
  StorageNotices,
  workspaceChoices,
  withoutLocalPaths,
  ProfileStore,
  UiStateStore,
  type ConnectionChallenge,
  type ConnectionRow,
  type ConnectionSession,
  type Profile,
  type ShellError,
  type Workspace,
  type WorkspaceMutationCoordinator,
} from "@rip4/core";
import {
  LIST_LIMIT,
  type MainCommand,
  type ProfileFields,
  type Prompt,
  type Row,
  type RowList,
  type Section,
  type State,
  type ThemeChoice,
  type NoteRequest,
  type NoteReply,
} from "../shared/api.ts";
import { brief, Handles } from "./handles.ts";
import type { TransportPool } from "./host-pool.ts";
import { ReviewState, type OpenEditor, type ReviewCall } from "./review.ts";
import { networkEndpoint } from "./validate.ts";

export { Handles } from "./handles.ts";
const rowKey = (row: ConnectionRow) => row.id;
const workspaceKey = (workspace: Workspace) => workspace.client;
const operationKey = (operation: { id: number }) => String(operation.id);
/** The fields that make a saved connection the one a session was opened with. */
const identity = (row: ConnectionRow | undefined) =>
  row && JSON.stringify([row.port, row.user, row.client ?? "", row.charset ?? ""]);

export interface WindowOptions {
  profiles: ProfileStore;
  ui: UiStateStore;
  pool: TransportPool;
  notify: () => void;
  /** Native, window-scoped consent for local file reads; resolves to the canonical root. */
  allowLocalReview: (
    profile: Profile,
    workspace: Workspace,
    signal: AbortSignal,
  ) => Promise<string | undefined>;
  /** Native approval of a TLS fingerprint; the renderer cannot answer it. */
  trustServer: (port: string, fingerprint: string, signal: AbortSignal) => Promise<boolean>;
  /** Native confirmation before a saved connection is removed; refused when left out. */
  confirmRemove?: (name: string) => Promise<boolean>;
  coordinator: WorkspaceMutationCoordinator;
  /** Damaged-file notices shared by every window, so each file is told once. */
  notices?: StorageNotices;
  /** The theme every window shows; the system's when left out. */
  theme?: () => ThemeChoice;
  /** Shown as the window's warning when core has none (for example the CLI fallback). */
  notice?: string;
  /** Where settings resolve from; the process environment and directory by default (tests isolate them). */
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  /** P4 flags from the command line (`-p -u -c -C -H`), which seed the discovered connection. */
  explicit?: Partial<Record<"port" | "user" | "client" | "charset" | "host", string>>;
  /** Opens a checked workspace file at a line in the user's editor; refused when left out. */
  openEditor?: OpenEditor;
}

/**
 * One window's view of the shared core: the connection lifecycle is core's
 * `ConnectionManager` (saved and discovered rows, sign-in prompts, sign out,
 * edit and remove), the workspace and review are its `ShellController`. This
 * class turns their snapshots into the renderer's `State` and rows with
 * opaque handles, and answers the window's requests.
 */
export class WindowState {
  readonly shell: ShellController;
  readonly #manager: ConnectionManager;
  readonly #unlisten: (() => void)[];
  readonly #tables = {
    profiles: new Handles(),
    workspaces: new Handles(),
    changes: new Handles(),
    operations: new Handles(),
  };
  /** The open review: its files, diff chunks and notes (`review.ts`). */
  readonly #review: ReviewState;
  /** Prompt ids the renderer answers by; a challenge's id lives as long as it does. */
  readonly #prompts = new WeakMap<ConnectionChallenge, string>();
  /** A token per open session: handles of one session never name rows of another. */
  #session?: ConnectionSession | undefined;
  #connection?: string | undefined;
  /** The row as it was when its session opened. */
  #opened?: string | undefined;
  #discovered = false;
  #closed = false;
  #version = 0;
  /** Tool views reload when the query client invalidates server state or the workspace changes. */
  #toolScope = "";
  #toolRevision = 0;
  /** A failure of the window's own (the session host exited). */
  #error?: ShellError | undefined;
  #toolNotice = "";
  #timer?: ReturnType<typeof setTimeout> | undefined;
  private readonly notify: () => void;
  private readonly allowLocalReview: WindowOptions["allowLocalReview"];
  private readonly confirmRemove: NonNullable<WindowOptions["confirmRemove"]>;
  private readonly theme: () => ThemeChoice;
  private readonly notice: string;
  constructor(options: WindowOptions) {
    this.notify = options.notify;
    this.allowLocalReview = options.allowLocalReview;
    this.confirmRemove = options.confirmRemove ?? (async () => false);
    this.theme = options.theme ?? (() => "system");
    this.notice = options.notice ?? "";
    this.shell = new ShellController(options.ui, undefined, options.coordinator);
    const pool = options.pool;
    this.#manager = new ConnectionManager(
      (settings) =>
        pool.open(settings, (error) => {
          this.#error = explainError(error);
          this.publish();
        }),
      {
        store: options.profiles,
        shell: this.shell,
        ...(options.notices ? { notices: options.notices } : {}),
        ...(options.env ? { env: options.env } : {}),
        ...(options.cwd ? { cwd: options.cwd } : {}),
        ...(options.explicit ? { explicit: options.explicit } : {}),
        // Connection endpoints are TCP/TLS only, for saved and discovered rows alike.
        checkEndpoint: networkEndpoint,
        // The fingerprint is a native decision; passwords and OTPs are asked in the window.
        prompts: {
          trust: async ({ port, fingerprint }, signal) => {
            signal.throwIfAborted();
            if (this.#closed) throw new Error("Window closed");
            const trusted = await options.trustServer(port, fingerprint, signal);
            signal.throwIfAborted();
            return trusted;
          },
        },
        stockLoginHint: "Sign in with stock p4 (p4 login) for this server, then connect again.",
        decorate: (source, row) => {
          const review = source.review!;
          return {
            ...source,
            review: async (workspace, selection, signal) => {
              const root =
                selection.kind === "pending"
                  ? await this.allowLocalReview(row, workspace, signal)
                  : undefined;
              if (selection.kind === "pending" && !root)
                throw new Error("Local preview declined. Shelved changes remain available.");
              signal.throwIfAborted();
              const result = await review(workspace, selection, signal);
              return root ? result.restrictLocalRoot(root, signal) : result;
            },
          };
        },
      },
    );
    this.#review = new ReviewState(
      this.shell,
      () => this.publish(),
      () => this.#closed,
      options.openEditor,
    );
    this.#unlisten = [
      this.shell.subscribe(() => this.publish()),
      this.shell.operations.subscribe(() => this.publish()),
      this.#manager.subscribe(() => this.publish()),
      this.#manager.notices.subscribe(() => this.publish()),
    ];
  }
  // --- Window chrome: snapshot, section lists, operations, refresh and close ---
  /** Tell the renderer something changed (debounced); also used when the shared theme changes. */
  publish() {
    if (this.#closed) return;
    this.#version++;
    if (!this.#timer)
      this.#timer = setTimeout(() => {
        this.#timer = undefined;
        if (!this.#closed) this.notify();
      }, 16);
  }
  private sync() {
    const c = this.#manager.getSnapshot();
    if (c.session !== this.#session) {
      this.#session = c.session;
      this.#connection = c.session ? randomUUID() : undefined;
      this.#opened = identity(c.rows.find((row) => row.id === c.current));
    }
    const s = this.shell.getSnapshot();
    const operations = this.shell.operations.getSnapshot();
    const tables = this.#tables;
    const { files, diff } = this.#review.sync(s);
    // Profiles and operations have ids that are unique for the process; the rest
    // are scoped to what they belong to, so a token never names a row elsewhere.
    tables.workspaces.scope(this.#connection);
    tables.changes.scope(JSON.stringify([this.#connection ?? "", s.client]));
    return { c, s, tables, files, diff, operations };
  }
  /** Signed in on an open session: the workbench can be shown and used. */
  private get ready(): boolean {
    const session = this.#manager.getSnapshot().session;
    return !this.#closed && !!session && session.status !== "signed-out";
  }
  private toolRevision(client: string): number {
    const scope = JSON.stringify([this.shell.activeConnectionContext?.revision ?? -1, client]);
    if (scope !== this.#toolScope) {
      this.#toolScope = scope;
      this.#toolRevision++;
    }
    return this.#toolRevision;
  }
  state(): State {
    const { c, s, files, diff, tables, operations } = this.sync();
    const challenge = c.challenge?.kind === "trust" ? undefined : c.challenge;
    let promptId = challenge && this.#prompts.get(challenge);
    if (challenge && !promptId) {
      promptId = randomUUID();
      this.#prompts.set(challenge, promptId);
    }
    const session = c.session;
    const error = this.#error ?? c.failure ?? s.error;
    const selected = s.queue.find((item) => changeKey(item) === s.selected);
    // Activity text never shows an absolute local path: relative to the root, or a name.
    const root = s.workspaces.find((item) => item.client === s.client)?.Root;
    return {
      version: this.#version,
      toolRevision: this.toolRevision(s.client),
      toolNotice: brief(withoutLocalPaths(this.#toolNotice, root)),
      connected: this.ready,
      session: !session ? "none" : session.status === "signed-out" ? "signed-out" : "signed-in",
      busy: c.connecting,
      user: brief(s.user),
      transport: brief(s.transport),
      workspace: brief(s.client),
      error: brief(error?.message),
      errorCode: error?.code ?? "",
      errorHint: error && error.code !== "unknown" ? brief(error.hint) : "",
      warning: brief(s.warning || session?.warning || this.notice),
      stale: s.paneStale,
      heading: brief(reviewHeadingText(s.reviewing, selected)),
      theme: this.theme(),
      notices: this.#manager.notices.getSnapshot().map((item) => brief(setAsideLabel(item))),
      counts: {
        profiles: c.rows.length,
        workspaces: s.workspaces.length,
        changes: s.queue.length,
        files: files.length,
      },
      ...(this.shell.swarm?.status ? { swarm: this.shell.swarm?.status } : {}),
      ...(this.shell.swarm?.status?.enabled
        ? { swarmInline: this.shell.swarm?.viewport ?? [] }
        : {}),
      ...this.#review.fields(s, files, diff),
      ...(challenge && promptId
        ? {
            prompt: {
              id: promptId,
              kind: challenge.kind as Prompt["kind"],
              text: brief(challenge.text),
            },
          }
        : {}),
      activities: operations.slice(0, 16).map((op) => ({
        id: tables.operations.id(operationKey(op)),
        cancellable: op.phase === "running" && op.cancellable !== false,
        label: brief(withoutLocalPaths(op.label, root)),
        phase:
          op.stopRequested && op.phase === "running" ? "finishing, cannot be cancelled" : op.phase,
        ...(op.progress ? { progress: brief(progressText(op.progress, root)) } : {}),
      })),
    };
  }
  /**
   * The whole list for a section, or the rows whose label or detail contains
   * `filter` (ignoring case). At most `LIST_LIMIT` rows are sent; `total` says
   * how many matched, so the window can say a narrower filter is needed.
   */
  list(section: Section, filter = ""): RowList {
    const { c, s, files, tables } = this.sync();
    const all: (() => Row)[] =
      section === "profiles"
        ? // Saved connections first; the discovered one (never saved) after them.
          [
            ...c.rows.filter((row) => !row.discovered),
            ...c.rows.filter((row) => row.discovered),
          ].map((item) => () => ({
            id: tables.profiles.id(rowKey(item)),
            label: brief(item.name),
            detail: brief(
              `${item.user} • ${item.port}${item.discovered ? " • from the environment" : ""}`,
            ),
            status:
              item.id === c.current && c.session
                ? c.session.status
                : (c.statuses[item.id] ?? "not checked"),
            ...(item.id === c.current && c.session ? { current: true } : {}),
            ...(item.discovered ? { discovered: true } : {}),
          }))
        : section === "workspaces"
          ? // Switcher order: the previous workspace first, the open one last (core).
            workspaceChoices(s).map(({ workspace, current }) => () => ({
              id: tables.workspaces.id(workspaceKey(workspace)),
              label: brief(workspace.client),
              detail: brief(workspace.remote ? `Remote: ${workspace.remote}` : workspace.Stream),
              ...(current ? { current: true } : {}),
            }))
          : section === "changes"
            ? s.queue.map((item) => () => ({
                id: tables.changes.id(changeKey(item)),
                label: brief(item.title),
                detail: `${item.source.kind} ${item.source.change}`,
                ...(changeKey(item) === s.selected ? { current: true } : {}),
              }))
            : this.#review.fileRows(s, files);
    const needle = filter.trim().toLowerCase();
    const rows: Row[] = [];
    let total = 0;
    for (const make of all) {
      // Rows are built lazily so a filtered list does not mint a token for every row.
      if (!needle && total >= LIST_LIMIT) {
        total = all.length;
        break;
      }
      const row = make();
      if (needle && !`${row.label}\n${row.detail ?? ""}`.toLowerCase().includes(needle)) continue;
      total++;
      if (rows.length < LIST_LIMIT) rows.push(row);
    }
    return { rows, total };
  }
  toolFinished(label: string, result: string) {
    if (!this.#closed) {
      this.#toolNotice = brief(`${label}: ${result}`);
      this.publish();
    }
  }
  async select(section: "workspaces" | "changes" | "files", id: string) {
    if (!this.ready || this.#manager.getSnapshot().connecting)
      throw new Error("Workspace is not ready");
    const { s, files, tables } = this.sync();
    if (section === "workspaces")
      return await this.shell.switchWorkspace(
        tables.workspaces.find(id, s.workspaces, workspaceKey).client,
      );
    if (section === "changes")
      return await this.shell.openReview(tables.changes.find(id, s.queue, changeKey).source);
    await this.#review.selectFile(id, files);
  }
  cancel(id: string) {
    const { c, tables, operations } = this.sync();
    if (c.challenge && id === this.#prompts.get(c.challenge)) {
      // Refusing the prompt ends the sign-in it belongs to; that is not an error.
      this.#manager.cancel();
      return;
    }
    this.shell.operations.cancel(tables.operations.find(id, operations, operationKey).id);
  }
  refresh() {
    if (!this.ready || this.#manager.getSnapshot().connecting)
      throw new Error("Workspace is not ready");
    this.#error = undefined;
    this.shell.refresh();
    this.publish();
  }
  /** A global command main runs for the window (`MAIN_COMMANDS` except the shared theme). */
  async command(id: Exclude<MainCommand, "theme">) {
    if (id === "refresh") return this.refresh();
    if (!this.ready) throw new Error("Workspace is not ready");
    if (id === "next-workspace") return await this.shell.stepWorkspace(1);
    if (id === "next-change") return await this.shell.stepChange(1);
    if (id === "previous-change") return await this.shell.stepChange(-1);
    const active = this.shell.operations
      .getSnapshot()
      .find((op) => op.phase === "running" && op.cancellable !== false);
    if (active) this.shell.operations.cancel(active.id);
  }
  async close() {
    if (this.#closed) return;
    this.#closed = true;
    clearTimeout(this.#timer);
    this.#unlisten.forEach((close) => close());
    await this.#manager.close();
  }
  // --- Connection lifecycle: delegated to core's ConnectionManager ---
  /**
   * Read the connections (the first time also the one found in the environment
   * or P4CONFIG). A saved connection that changed or went away in another
   * window closes its session here too.
   */
  async loadProfiles() {
    this.sync();
    if (this.#discovered) await this.#manager.reload();
    else {
      await this.#manager.discover();
      this.#discovered = true;
    }
    const c = this.#manager.getSnapshot();
    const current = c.rows.find((row) => row.id === c.current);
    if (c.session && !current?.discovered && identity(current) !== this.#opened)
      await this.#manager.disconnect();
    this.publish();
  }
  private savedRow(id: string): ConnectionRow {
    const { c } = this.sync();
    const row = this.#tables.profiles.find(id, c.rows, rowKey);
    if (row.discovered) throw new Error("The connection found in the environment is not saved");
    return row;
  }
  async save(fields: ProfileFields) {
    await this.#manager.save(fields);
    this.publish();
  }
  /** The saved fields of a connection, for its edit form. */
  profile(id: string): ProfileFields {
    const row = this.savedRow(id);
    return {
      name: row.name,
      port: row.port,
      user: row.user,
      ...(row.client ? { client: row.client } : {}),
      ...(row.charset ? { charset: row.charset } : {}),
    };
  }
  /** Save changes to a connection; editing the open one closes its session. */
  async edit(id: string, fields: ProfileFields) {
    const row = this.savedRow(id);
    await this.#manager.save(fields, row.id);
    this.publish();
  }
  async remove(id: string) {
    const row = this.savedRow(id);
    if (!(await this.confirmRemove(row.name)) || this.#closed) return;
    await this.#manager.remove(row.id);
    this.publish();
  }
  answer(id: string, value: string) {
    const challenge = this.#manager.getSnapshot().challenge;
    if (!challenge || challenge.kind === "trust" || this.#prompts.get(challenge) !== id)
      throw new Error("Unknown or expired prompt");
    challenge.answer(value);
  }
  async connect(id: string) {
    const { c } = this.sync();
    const row = this.#tables.profiles.find(id, c.rows, rowKey);
    if (c.connecting || this.#closed) throw new Error("Connection is not available");
    this.#error = undefined;
    this.#toolNotice = "";
    await this.#manager.open(row.id);
  }
  /** Close the session (or the attempt to open one); the connections stay. */
  async disconnect() {
    this.#toolNotice = "";
    this.#error = undefined;
    await this.#manager.disconnect();
    this.publish();
  }
  async logout() {
    if (this.#closed || !this.#manager.getSnapshot().session) throw new Error("Not connected");
    await this.#manager.logout();
    this.publish();
  }
  /** Sign in again on the open session (`mfa` asks for every factor), then reload it. */
  async signIn(mfa: boolean) {
    const { c } = this.sync();
    if (this.#closed || !c.session || c.connecting) throw new Error("Not connected");
    this.#error = undefined;
    const signed = mfa ? await this.#manager.mfa() : await this.#manager.login();
    if (signed && this.ready) this.shell.refresh();
    this.publish();
  }
  /** The damaged-file notices with their local paths, for a native dialog only. */
  noticeDetails(): string[] {
    return this.#manager.notices.getSnapshot().map(setAsideText);
  }
  dismissNotices() {
    this.#manager.notices.acknowledge();
  }
  async authorizeWorkspace(workspace: Workspace, signal: AbortSignal) {
    const c = this.#manager.getSnapshot();
    const row = c.session ? c.rows.find((item) => item.id === c.current) : undefined;
    return row && !this.#closed ? this.allowLocalReview(row, workspace, signal) : undefined;
  }
  // --- Review: delegated to ReviewState (review.ts) once a review is open ---
  async notes(
    reviewId: string,
    request: NoteRequest,
    clipboard: (text: string) => void,
  ): Promise<NoteReply> {
    const { s, files } = this.sync();
    if (!this.ready || !s.review) throw new Error("Review is not ready");
    return this.#review.request(reviewId, files, request, clipboard);
  }
  /** A review tool request (visible files, patches, marks, options, search, editor). */
  async reviewTool(call: ReviewCall) {
    const { s, files } = this.sync();
    if (!this.ready || !s.review) throw new Error("Review is not ready");
    return this.#review.tool(call, s, files);
  }
  chunk(id: string, index: number) {
    const { diff } = this.sync();
    return this.#review.chunk(id, index, diff);
  }
}
