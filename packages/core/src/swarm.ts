import { PlanStaleError } from "./errors.ts";
import { SwarmReviewProvider } from "./swarm-provider.ts";
import { randomUUID } from "node:crypto";
import { watch, type FSWatcher } from "node:fs";
import { basename, dirname } from "node:path";
import { open } from "node:fs/promises";
import {
  normalizeSwarmUrl,
  SwarmClient,
  SwarmError,
  type SwarmReview as ApiReview,
  type SwarmReviewState,
  type SwarmCommentContext,
  type SwarmComment as ApiComment,
} from "@rip4/swarm";
import {
  createAnchor,
  sharedLineContext,
  type Anchor,
  type FileDiff,
  type ReviewFile,
  type ReviewThread,
  type ReviewSession,
} from "@rip4/review";
import type { ConnectionSession } from "./connection.ts";
import type { ProfileStore } from "./profiles.ts";
import type { ShellController } from "./shell.ts";

export interface SwarmStatus {
  enabled: boolean;
  suggestion?: string;
  status?: string;
  /** The server is a newer build of the supported release than the tested one. */
  warning?: string;
  /** While enabled: the approved base URL, and whether a private CA is trusted for it. */
  url?: string;
  privateCa?: boolean;
  /** The latest background refresh of the watched list or review (see `watch`). */
  feed?: SwarmFeed;
}
/** What the background refresh follows: a review queue, or one open review version. */
export type SwarmWatch =
  | { kind: "list"; filter: "all" | "mine" | "reviewing"; state?: string }
  | { kind: "review"; id: number; version: number };
export interface SwarmFeed {
  readonly target: SwarmWatch;
  readonly reply: SwarmReply;
  /** Increases with each delivered refresh. */
  readonly serial: number;
}
/** Background refresh interval, its ceiling after failures, and the random spread around it. */
export const SWARM_POLL = Object.freeze({ baseMs: 8_000, maxMs: 120_000, jitter: 0.2 });
export interface SwarmReview {
  id: number;
  author: string;
  description: string;
  state: string;
  participants: string[];
  versions: { number: number; change: number; pending: boolean }[];
  votes?: { user: string; value: number; stale: boolean }[];
}
export interface SwarmComment {
  id: number;
  user: string;
  body: string;
  taskState: string;
  parent?: number;
  file?: string;
  line?: number;
  side?: "old" | "new";
  outdated?: boolean;
  canResolve?: boolean;
  unverified?: boolean;
}
export interface SwarmReply {
  reviews?: SwarmReview[];
  review?: SwarmReview;
  comments?: SwarmComment[];
  version?: number;
  files?: { id: string; label: string }[];
  notes?: { id: string; label: string }[];
  notice?: string;
  /** What the reply leaves out and why, so nothing is dropped silently. */
  gaps?: string[];
  web?: string;
}
const gapsOf = (gaps: string[]) => (gaps.length ? { gaps } : {});
interface Binding {
  store: ProfileStore;
  profile: string;
  port: string;
  user: string;
}
interface Active {
  api: ApiReview;
  version: number;
  review: ReviewSession;
  files: Map<string, ReviewFile>;
  notes: Map<string, ReviewThread>;
  comments: Map<number, ApiComment>;
  /** Why some of this version's files, rows or notes are not shown; never silent. */
  gaps: string[];
  /** Comment rows Swarm sent that could not be read, from the latest refresh. */
  skippedComments: number;
}
const states = new Set(["needsReview", "needsRevision", "approved", "rejected", "archived"]);
const slots = new Map<string, Set<() => void>>();
const plural = (count: number, one: string, many = one + "s") =>
  `${count} ${count === 1 ? one : many}`;
/** Reads a private CA certificate file: at most 1 MiB, PEM text with at least one certificate. */
export async function readSwarmCa(path: string): Promise<string> {
  // The error names the failure, never the path: a front end may show it to a
  // window that must not learn local paths (the desktop picks the file natively).
  const file = await open(path, "r").catch((error: NodeJS.ErrnoException) => {
    throw new Error(
      `The certificate authority file could not be read${error.code ? ` (${error.code})` : ""}`,
    );
  });
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > 1024 * 1024)
      throw new Error("The certificate authority file must be a PEM file of at most 1 MiB");
    const text = (
      await file.readFile().catch((error: NodeJS.ErrnoException) => {
        throw new Error(
          `The certificate authority file could not be read${error.code ? ` (${error.code})` : ""}`,
        );
      })
    ).toString("utf8");
    if (!/-----BEGIN CERTIFICATE-----[^]+?-----END CERTIFICATE-----/.test(text))
      throw new Error("The certificate authority file holds no PEM certificate");
    return text;
  } finally {
    await file.close();
  }
}
const numeric = (value: unknown, max = 2 ** 31 - 1) => {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > max)
    throw new Error("Invalid Swarm identifier or version");
  return value;
};
const text = (value: unknown, max: number) => {
  if (typeof value !== "string" || !value.trim() || value.length > max || value.includes("\0"))
    throw new Error("Invalid Swarm text");
  return value.trim();
};
const exact = (data: Record<string, unknown>, keys: string[], optional: string[] = []) => {
  if (
    !keys.every((key) => Object.hasOwn(data, key)) ||
    Object.keys(data).some((key) => !keys.includes(key) && !optional.includes(key))
  )
    throw new Error("Invalid Swarm request fields");
};
function view(review: ApiReview): SwarmReview {
  return {
    id: review.id,
    author: review.author,
    description: review.description,
    state: review.state,
    participants: Object.keys(review.participants),
    versions: review.versions.map((entry, i) => ({
      number: i + 1,
      change: entry.archiveChange ?? entry.change,
      pending: entry.pending,
    })),
    votes: Object.entries(review.participants).flatMap(([user, info]) =>
      info.vote === undefined ? [] : [{ user, value: info.vote, stale: info.voteStale === true }],
    ),
  };
}
function matchesLine(
  diff: FileDiff,
  context: ApiComment["context"],
  side: "old" | "new",
  line: number,
) {
  const expected = context.content?.at(-1)?.replace(/\r?\n$/, "");
  if (expected === undefined) return false;
  try {
    return expected === sharedLineContext(diff, side, line).at(-1);
  } catch {
    return false;
  }
}
function commentView(
  comment: ApiComment,
  active: Active,
  selected?: { path: string; diff: FileDiff },
): SwarmComment {
  const context = comment.context;
  const file = context.file;
  const oldLine = context.leftLine ?? undefined;
  const line = context.rightLine ?? oldLine;
  const side: "old" | "new" = !context.rightLine ? "old" : "new";
  const known =
    !!file &&
    [...active.files.values()].some((item) => !item.identity.bytes && item.identity.path === file);
  const stale =
    file &&
    ((oldLine !== undefined && context.rightLine !== undefined && context.rightLine !== null) ||
      !known ||
      context.version !== active.version ||
      (!!line && !oldLine && !context.rightLine) ||
      (!!line && selected?.path === file && !matchesLine(selected.diff, context, side, line)));
  return {
    id: comment.id,
    user: comment.user,
    body: comment.body,
    taskState: comment.taskState,
    // Any participant may change a task's state (observed on 3138518, live-shapes.test.ts).
    ...(!context.comment && (comment.taskState === "open" || comment.taskState === "addressed")
      ? { canResolve: true }
      : {}),
    ...(context.comment ? { parent: context.comment } : {}),
    ...(file ? { file, ...(stale ? { outdated: true } : {}) } : {}),
    ...(line && !stale
      ? { line, side, ...(selected?.path !== file ? { unverified: true } : {}) }
      : {}),
  };
}

export class SwarmIntegration {
  private requestLifetime = new AbortController();
  private configLifetime = new AbortController();
  private cache: { url: string; client: SwarmClient; ca: boolean } | undefined;
  /** The all-hosts ticket issued for `url`, held in memory only. */
  private secret: { url: string; value: string } | undefined;
  private issuing: { url: string; promise: Promise<string> } | undefined;
  private polling:
    | {
        key: string;
        target: SwarmWatch;
        delay: number;
        timer?: ReturnType<typeof setTimeout>;
        abort?: AbortController;
      }
    | undefined;
  private feedSerial = 0;
  /** Background refresh timing; SWARM_POLL unless a test shortens it. */
  pollTiming: { baseMs: number; maxMs: number; jitter: number } = SWARM_POLL;
  /** Foreground calls in flight; background refresh waits for them (see `watch`). */
  private foreground = 0;
  private active: Active | undefined;
  private watcher: FSWatcher | undefined;
  private visible: SwarmStatus = { enabled: false };
  private versionEpoch = 0;
  private readonly updates: Set<() => void>;
  private readonly changed: () => void;
  constructor(
    private readonly binding: Binding,
    private readonly session: ConnectionSession,
    private readonly shell: ShellController,
    private readonly notify: () => void,
  ) {
    const id = JSON.stringify([binding.store.path, binding.profile]);
    this.updates = slots.get(id) ?? new Set();
    slots.set(id, this.updates);
    this.changed = () => {
      if (this.configLifetime.signal.aborted) return;
      this.reset();
      void this.load().catch(() => {});
    };
    this.updates.add(this.changed);
    this.configLifetime.signal.addEventListener(
      "abort",
      () => {
        this.updates.delete(this.changed);
        if (!this.updates.size) slots.delete(id);
      },
      { once: true },
    );
  }
  get status() {
    return this.visible;
  }
  get viewport(): readonly SwarmComment[] {
    const active = this.active;
    const snapshot = this.shell.getSnapshot();
    const diff = snapshot.diffs[0];
    if (
      !active ||
      active.review !== snapshot.review ||
      snapshot.reviewLoading ||
      snapshot.paneStale ||
      !diff
    )
      return [];
    const file = [...active.files.values()].find(
      (entry) => entry.identity.key === snapshot.reviewFile,
    );
    if (!file) return [];
    const inline: SwarmComment[] = [];
    for (const item of active.comments.values()) {
      const placed = commentView(item, active, {
        path: file.identity.path,
        diff,
      });
      if (!placed.line || placed.file !== file.identity.path) continue;
      inline.push(placed);
    }
    return inline;
  }
  private setStatus(status: SwarmStatus) {
    this.visible = status;
    this.notify();
  }
  private reset() {
    this.watcher?.close();
    this.watcher = undefined;
    this.stopPolling();
    this.requestLifetime.abort();
    this.requestLifetime = new AbortController();
    this.cache = undefined;
    this.secret = undefined;
    this.issuing = undefined;
    this.active = undefined;
    this.versionEpoch++;
    this.setStatus({ enabled: false });
  }
  close() {
    this.watcher?.close();
    this.watcher = undefined;
    this.stopPolling();
    this.configLifetime.abort();
    this.requestLifetime.abort();
    this.active = undefined;
    this.cache = undefined;
    this.secret = undefined;
    this.issuing = undefined;
  }
  private async saved(): Promise<{ url: string; caFile?: string } | undefined> {
    const { store, profile, port, user } = this.binding;
    const selected = (await store.read()).profiles.find((entry) => entry.id === profile);
    if (!selected || selected.port !== port || selected.user !== user)
      throw new Error("Saved connection changed; reconnect before using Swarm");
    const value = selected.swarm;
    return value?.port === port && value.user === user
      ? { url: value.url, ...(value.caFile ? { caFile: value.caFile } : {}) }
      : undefined;
  }
  private begin(signal?: AbortSignal) {
    return AbortSignal.any([
      this.configLifetime.signal,
      this.requestLifetime.signal,
      ...(signal ? [signal] : []),
    ]);
  }
  /**
   * The ticket for `url`: the one already issued this session, or a new
   * all-hosts ticket after the user enters their password. Concurrent requests
   * share one prompt.
   */
  private ticketFor(url: string, signal: AbortSignal): Promise<string> {
    if (this.secret?.url === url) return Promise.resolve(this.secret.value);
    if (this.issuing?.url !== url) {
      const lifetime = this.begin();
      const promise = this.session.issueSwarmTicket(url, lifetime).then(
        (value) => {
          if (this.issuing?.promise === promise) {
            this.secret = { url, value };
            this.issuing = undefined;
          }
          return value;
        },
        (error: unknown) => {
          if (this.issuing?.promise === promise) this.issuing = undefined;
          throw new SwarmError(
            "authentication",
            error instanceof Error
              ? `Could not issue a Swarm ticket: ${error.message.slice(0, 200)}`
              : "Could not issue a Swarm ticket",
          );
        },
      );
      this.issuing = { url, promise };
    }
    const pending = this.issuing!.promise;
    return new Promise<string>((resolve, reject) => {
      if (signal.aborted) return reject(signal.reason);
      const abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
      pending.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
    });
  }
  private make(url: string, ca: string | undefined) {
    return new SwarmClient({
      baseUrl: url,
      user: this.binding.user,
      ...(ca !== undefined ? { ca } : {}),
      ticket: (signal) => this.ticketFor(url, signal),
    });
  }
  private watchConfig() {
    this.watcher?.close();
    try {
      this.watcher = watch(
        dirname(this.binding.store.path),
        { persistent: false },
        (_event, file) => {
          if (file && file !== basename(this.binding.store.path)) return;
          const pinned = this.cache;
          if (!pinned) return;
          void this.saved().then(
            (saved) => {
              if (this.cache === pinned && saved?.url !== pinned.url) this.reset();
            },
            () => {
              if (this.cache === pinned) this.reset();
            },
          );
        },
      );
      this.watcher.on("error", () => {
        this.watcher?.close();
        this.watcher = undefined;
      });
    } catch {
      /* each request still revalidates the exact profile binding */
    }
  }
  /**
   * Restores a saved binding without prompting: only the anonymous version
   * probe runs. The ticket is issued when the user first opens reviews.
   */
  async load() {
    const signal = this.begin();
    try {
      const saved = await this.saved();
      signal.throwIfAborted();
      if (!saved) return;
      const ca = saved.caFile ? await readSwarmCa(saved.caFile) : undefined;
      signal.throwIfAborted();
      await this.connectTo(saved.url, ca, false, signal);
      this.watchConfig();
    } catch (error) {
      if (!signal.aborted) this.fail(error);
    }
  }
  async suggest() {
    const signal = this.begin();
    try {
      const result = await this.session.p4.run("property", ["-l", "-n", "P4.Swarm.URL"], {
        signal,
      });
      const raw = result.records[0]?.value;
      if (raw)
        this.setStatus({
          ...this.status,
          suggestion: normalizeSwarmUrl(raw),
        });
    } catch {
      /* an advertisement is optional, untrusted and never fetched */
    }
  }
  approvedUrl(input: string) {
    return normalizeSwarmUrl(input);
  }
  /**
   * Approves `input` for this profile: checks the version, issues an all-hosts
   * ticket (the user enters their password) and makes one authenticated
   * request before saving. `caFile` names a PEM file of a private
   * certificate authority trusted for this server.
   */
  async configure(input: string, options: { caFile?: string } = {}) {
    const url = this.approvedUrl(input);
    const caFile = options.caFile?.trim() || undefined;
    this.reset();
    const signal = this.begin();
    try {
      await this.saved();
      const ca = caFile ? await readSwarmCa(caFile) : undefined;
      signal.throwIfAborted();
      await this.connectTo(url, ca, true, signal, false);
      await this.binding.store.setSwarm(this.binding.profile, this.binding, url, caFile);
      signal.throwIfAborted();
      this.watchConfig();
      this.announce();
      for (const peer of this.updates) if (peer !== this.changed) peer();
    } catch (error) {
      if (!signal.aborted) this.fail(error);
      throw error;
    }
  }
  async disable() {
    this.reset();
    const signal = this.begin();
    await this.binding.store.setSwarm(this.binding.profile, this.binding);
    signal.throwIfAborted();
    for (const peer of this.updates) if (peer !== this.changed) peer();
  }
  private gate: { release: string; build: number; warning?: string } | undefined;
  private announce() {
    const gate = this.gate;
    this.setStatus({
      enabled: true,
      status: `Connected to Swarm ${gate?.release ?? ""} build ${gate?.build ?? ""}`.trim(),
      ...(gate?.warning ? { warning: gate.warning } : {}),
      ...(this.cache ? { url: this.cache.url, privateCa: this.cache.ca } : {}),
    });
  }
  private async connectTo(
    url: string,
    ca: string | undefined,
    authenticate: boolean,
    signal: AbortSignal,
    announce = true,
  ) {
    const client = this.make(this.approvedUrl(url), ca);
    // The anonymous version probe runs before any ticket is issued or sent.
    const gate = await client.check(signal);
    if (authenticate) await client.list({ max: 1 }, signal);
    signal.throwIfAborted();
    this.gate = {
      release: gate.release,
      build: gate.build,
      ...(gate.warning ? { warning: gate.warning } : {}),
    };
    this.cache = { client, url: client.baseUrl, ca: ca !== undefined };
    if (announce) this.announce();
  }
  private fail(error: unknown) {
    const message = error instanceof Error ? error.message.slice(0, 240) : "Swarm is unavailable";
    this.reset();
    this.setStatus({ enabled: false, status: message });
  }

  /**
   * Follows `target` in the background: one request at a time, every
   * SWARM_POLL.baseMs with random spread, doubling after a failure up to
   * maxMs. Each result is published as `status.feed`. A new target, or
   * undefined, aborts the request in flight, and so does a foreground call;
   * no refresh starts while one runs, so a feed never predates a foreground
   * change. Nothing is polled before the user has a ticket for this session,
   * so polling never prompts.
   */
  watch(target: SwarmWatch | undefined) {
    if (target !== undefined) {
      const data = target as unknown as Record<string, unknown>;
      if (target.kind === "list") {
        exact(data, ["kind", "filter"], ["state"]);
        if (!["all", "mine", "reviewing"].includes(target.filter))
          throw new Error("Invalid Swarm queue");
        if (target.state !== undefined && !states.has(target.state))
          throw new Error("Invalid Swarm state");
      } else if (target.kind === "review") {
        exact(data, ["kind", "id", "version"]);
        numeric(target.id);
        numeric(target.version, 1000);
      } else throw new Error("Invalid Swarm watch");
    }
    const key = target ? JSON.stringify(target) : undefined;
    if (key === this.polling?.key) return;
    this.stopPolling();
    if (!target || !key) return;
    this.polling = { key, target: { ...target }, delay: this.pollTiming.baseMs };
    this.schedule();
  }
  private stopPolling() {
    const polling = this.polling;
    this.polling = undefined;
    if (!polling) return;
    clearTimeout(polling.timer);
    polling.abort?.abort();
  }
  private schedule() {
    const polling = this.polling;
    if (!polling || this.configLifetime.signal.aborted) return;
    const { jitter } = this.pollTiming;
    const spread = 1 - jitter + Math.random() * 2 * jitter;
    polling.timer = setTimeout(() => void this.poll(polling), Math.round(polling.delay * spread));
    (polling.timer as { unref?: () => void }).unref?.();
  }
  private async poll(polling: NonNullable<SwarmIntegration["polling"]>) {
    if (this.polling !== polling) return;
    if (!this.cache || !this.secret || this.secret.url !== this.cache.url || this.foreground > 0) {
      this.schedule();
      return;
    }
    const abort = new AbortController();
    polling.abort = abort;
    const target = polling.target;
    try {
      const reply =
        target.kind === "list"
          ? await this.call(
              "list",
              { filter: target.filter, ...(target.state ? { state: target.state } : {}) },
              abort.signal,
            )
          : await this.call("refresh", { id: target.id, version: target.version }, abort.signal);
      if (this.polling !== polling) return;
      if (!abort.signal.aborted) {
        polling.delay = this.pollTiming.baseMs;
        this.setStatus({
          ...this.visible,
          feed: { target, reply, serial: ++this.feedSerial },
        });
      }
    } catch {
      if (this.polling !== polling) return;
      // An abort by a foreground call is not a failure; anything else backs off.
      if (!abort.signal.aborted) polling.delay = Math.min(this.pollTiming.maxMs, polling.delay * 2);
    } finally {
      if (polling.abort === abort) delete polling.abort;
    }
    this.schedule();
  }

  publishPreview(d: Record<string, unknown>) {
    exact(d, ["id", "version", "note"]);
    const active = this.active;
    const review = numeric(d.id),
      version = numeric(d.version);
    const note = active?.notes.get(text(d.note, 36));
    if (
      !active ||
      active.api.id !== review ||
      active.version !== version ||
      !note ||
      note.messages.length !== 1
    )
      throw new PlanStaleError("Local note selection changed");
    return {
      destination: `Swarm review ${review}, version ${version}`,
      note: note.messages[0]!.text,
    };
  }
  async call(
    action: string,
    data: Record<string, unknown> = {},
    cancel?: AbortSignal,
  ): Promise<SwarmReply> {
    const cache = this.cache;
    if (!cache) throw new Error("Swarm is off. Open Review settings to connect.");
    const signal = this.begin(cancel);
    const background = cancel !== undefined && cancel === this.polling?.abort?.signal;
    if (!background) {
      this.foreground++;
      this.polling?.abort?.abort();
    }
    try {
      // Also detects edits from the other application before another HTTP request.
      if ((await this.saved())?.url !== cache.url) {
        this.reset();
        throw new Error("Swarm settings changed; reconnect");
      }
      signal.throwIfAborted();
      return await this.route(cache.client, cache.url, action, data, signal);
    } catch (error) {
      if (!signal.aborted && error instanceof SwarmError && error.status === 401)
        this.fail(
          new Error(
            "Swarm rejected the Perforce ticket. Reconnect from Review settings to issue a new one.",
          ),
        );
      throw error;
    } finally {
      if (!background) this.foreground--;
    }
  }
  private provider(client: SwarmClient, signal: AbortSignal, context?: SwarmCommentContext) {
    const binding = this.binding;
    return new SwarmReviewProvider(
      {
        baseUrl: client.baseUrl,
        user: client.user,
        listPage: (filters) => client.listPage(filters, signal),
        get: (id) => client.get(id, signal),
        comments: (id) => client.comments(id, signal),
        addComment: (id, input) => client.addComment(id, input, signal),
        editComment: (id, input) => client.editComment(id, input, signal),
        transition: (id, state) => client.transition(id, state, signal),
        vote: (id, version, value) => client.vote(id, version, value, signal),
      },
      {
        identity: JSON.stringify([binding.profile, binding.port, binding.user]),
        publishAnchor: () => context,
        votingVersion: (id) => (this.active?.api.id === id ? this.active.version : undefined),
      },
    );
  }
  private async route(
    client: SwarmClient,
    base: string,
    action: string,
    d: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<SwarmReply> {
    if (action === "list") {
      exact(d, ["filter"], ["state"]);
      const { filter, state } = d;
      if (filter !== "all" && filter !== "mine" && filter !== "reviewing")
        throw new Error("Invalid Swarm queue");
      if (state !== undefined && (typeof state !== "string" || !states.has(state)))
        throw new Error("Invalid Swarm state");
      const page = await client.listPage(
        {
          max: 50,
          ...(state ? { state: state as SwarmReviewState } : {}),
          ...(filter === "mine"
            ? { author: this.binding.user }
            : filter === "reviewing"
              ? { participant: this.binding.user }
              : {}),
        },
        signal,
      );
      return {
        reviews: page.reviews
          .filter((entry) => filter !== "reviewing" || entry.author !== this.binding.user)
          .map(view),
        ...gapsOf([
          ...(page.skipped
            ? [`${plural(page.skipped, "review")} from Swarm could not be read.`]
            : []),
          ...(page.totalCount !== null && page.totalCount > page.reviews.length + page.skipped
            ? [
                `Showing the ${page.reviews.length + page.skipped} most recent of ${page.totalCount} reviews.`,
              ]
            : []),
        ]),
      };
    }
    if (action === "create") {
      exact(d, ["change"], ["reviewers"]);
      const change = numeric(d.change);
      const scope = this.shell.activeWorkspaceContext;
      if (!scope) throw new Error("Select a Perforce workspace");
      const candidates = await this.session.p4.withSignal(signal).changes({
        status: "shelved",
        user: this.binding.user,
        client: scope.workspace.client,
      });
      if (!scope.current())
        throw new PlanStaleError("Perforce workspace changed before requesting review");
      if (!candidates.some((entry) => entry.change === change))
        throw new Error(
          "Shelve this numbered changelist from your active workspace before requesting review.",
        );
      const names =
        d.reviewers === undefined || d.reviewers === ""
          ? []
          : text(d.reviewers, 512).split(/[\s,]+/);
      if (names.length > 32 || names.some((name) => !/^[A-Za-z0-9_.@-]{1,64}$/.test(name)))
        throw new Error("Enter up to 32 Perforce usernames separated by commas");
      const created = await client.create(change, { reviewers: [...new Set(names)] }, signal);
      return {
        review: view(created),
        notice: `Requested Swarm review ${created.id}. It may take a moment for Swarm to index the shelf.`,
      };
    }
    if (action === "open") {
      exact(d, ["id"], ["version"]);
      return this.openReview(
        client,
        numeric(d.id),
        d.version === undefined ? undefined : numeric(d.version, 1000),
        signal,
      );
    }
    if (action === "web") {
      exact(d, ["id"]);
      const review = await client.get(numeric(d.id), signal);
      return { web: `${base}/reviews/${review.id}` };
    }
    const active = this.active;
    const id = numeric(d.id),
      version = numeric(d.version, 1000);
    if (
      !active ||
      active.api.id !== id ||
      active.version !== version ||
      this.shell.getSnapshot().review !== active.review
    )
      throw new Error("Open that Swarm review version first");
    if (action === "refresh") {
      exact(d, ["id", "version"]);
      return this.snapshot(client, active, signal);
    }
    const still = await client.get(id, signal);
    if (active !== this.active) throw new PlanStaleError("Swarm review selection changed");
    const selected = still.versions[version - 1];
    const old = active.api.versions[version - 1];
    if (
      !selected ||
      !old ||
      (selected.archiveChange ?? selected.change) !== (old.archiveChange ?? old.change)
    )
      throw new PlanStaleError("Swarm version changed; reopen it before posting");
    if (action === "vote" || action === "transition") {
      if (version !== still.versions.length)
        throw new Error("Select the latest Swarm review version");
      if (action === "vote") {
        exact(d, ["id", "version", "value"]);
        if (d.value !== "up" && d.value !== "down" && d.value !== "clear")
          throw new Error("Invalid Swarm vote");
        const provider = this.provider(client, signal);
        await provider.vote(
          provider.connection,
          String(id),
          d.value === "up" ? 1 : d.value === "down" ? -1 : 0,
        );
      } else {
        exact(d, ["id", "version", "state"]);
        if (
          d.state !== "approved" &&
          d.state !== "rejected" &&
          d.state !== "needsRevision" &&
          d.state !== "needsReview"
        )
          throw new Error("Invalid Swarm transition");
        await client.transition(id, d.state, signal);
      }
    } else if (action === "resolve") {
      exact(d, ["id", "version", "comment", "resolved"]);
      const ref = active.comments.get(numeric(d.comment));
      if (!ref || ref.context.comment || typeof d.resolved !== "boolean")
        throw new Error("Invalid Swarm thread");
      if (d.resolved ? ref.taskState !== "open" : ref.taskState !== "addressed")
        throw new Error("This Swarm comment does not support that task transition");
      await client.editComment(ref.id, { taskState: d.resolved ? "addressed" : "open" }, signal);
    } else if (action === "reply") {
      exact(d, ["id", "version", "comment", "body"]);
      const ref = active.comments.get(numeric(d.comment));
      if (!ref || ref.context.comment) throw new Error("Select an existing Swarm thread");
      await client.addComment(
        id,
        { body: text(d.body, 65_536), context: { comment: ref.id } },
        signal,
      );
    } else if (action === "comment") {
      exact(d, ["id", "version", "body"], ["file", "side", "line"]);
      const body = text(d.body, 65_536);
      if (d.file === undefined) {
        if (d.side !== undefined || d.line !== undefined)
          throw new Error("Choose an exact Swarm file before adding a line note");
        await client.addComment(id, { body }, signal);
      } else {
        const file = active.files.get(text(d.file, 36));
        if (!file || file.identity.bytes)
          throw new Error("File path is not representable in Swarm");
        const context = await this.context(active, file, d, signal);
        if (active !== this.active) throw new PlanStaleError("Swarm review changed before posting");
        await client.addComment(id, { body, context, taskState: "open" }, signal);
      }
    } else if (action === "publish") {
      exact(d, ["id", "version", "note"]);
      const local = active.notes.get(text(d.note, 36));
      if (!local || local.messages.length !== 1)
        throw new Error("Publish an exact single local note; replies are not copied");
      const anchor = local.anchor;
      let context;
      if (anchor.kind !== "change") {
        const file = [...active.files.values()].find((entry) => entry.identity.key === anchor.file);
        if (!file || file.identity.bytes)
          throw new Error("That local note has no exact matching Swarm file");
        context = await this.context(
          active,
          file,
          anchor.kind === "line" ? { line: anchor.start, side: anchor.side } : {},
          signal,
          anchor,
        );
      }
      if (active !== this.active)
        throw new PlanStaleError("Swarm review changed before publishing");
      const provider = this.provider(client, signal, context);
      await provider.write(provider.connection, String(id), {
        action: "add",
        kind: local.kind,
        anchor,
        title: local.title,
        text: local.messages[0]!.text,
      });
    } else throw new Error("Unknown Swarm operation");
    // A successful mutation is never retried if the independent refresh fails.
    signal.throwIfAborted();
    try {
      return await this.snapshot(client, active, signal);
    } catch {
      return {
        notice: "Swarm accepted the change, but refresh failed. Reopen before posting again.",
      };
    }
  }
  private async context(
    active: Active,
    file: ReviewFile,
    d: Record<string, unknown>,
    signal: AbortSignal,
    exactAnchor?: Anchor,
  ) {
    const base = { file: file.identity.path, version: active.version };
    if (d.line === undefined && d.side === undefined) return base;
    const line = numeric(d.line, 16000);
    if (d.side !== "old" && d.side !== "new") throw new Error("Select the old or new side");
    const side = d.side;
    const diff = await active.review.load(file.identity.key, signal, { context: 6 });
    const scope = { kind: "line", file: file.identity.key, side, start: line, end: line } as const;
    const captured = createAnchor(scope, diff);
    if (captured.kind !== "line") throw new Error("Swarm line is unavailable");
    if (
      exactAnchor?.kind === "line" &&
      (exactAnchor.end !== line || exactAnchor.fingerprint !== captured.fingerprint)
    )
      throw new Error(
        "The local line cannot be published exactly to this version; add a new comment instead",
      );
    return {
      ...base,
      leftLine: side === "old" ? line : null,
      rightLine: side === "new" ? line : null,
      content: sharedLineContext(diff, side, line),
    };
  }
  private async openReview(
    client: SwarmClient,
    id: number,
    wanted: number | undefined,
    signal: AbortSignal,
  ): Promise<SwarmReply> {
    const seq = ++this.versionEpoch;
    const api = await client.get(id, signal);
    const version = wanted ?? api.versions.length;
    const selected = api.versions[version - 1];
    if (!selected)
      return {
        review: view(api),
        notice: "Swarm is still indexing this review version. Refresh to try again.",
      };
    const change = selected.archiveChange ?? selected.change;
    await this.shell.openReview({ kind: selected.pending ? "shelved" : "submitted", change });
    signal.throwIfAborted();
    if (seq !== this.versionEpoch) throw new PlanStaleError("Swarm review selection changed");
    const review = this.shell.getSnapshot().review;
    if (
      !review ||
      review.source.kind === "pending" ||
      review.source.kind === "revisions" ||
      review.source.kind === "range" ||
      review.source.change !== change
    )
      throw new Error("That exact Swarm revision is unavailable in the current workspace");
    const manifest = await client.files(id, version, signal);
    const allowed = new Set(manifest.files.map((file) => file.depotFile));
    const shown = review.files.filter(
      (file) => !file.identity.bytes && allowed.has(file.identity.path),
    );
    const files = new Map(shown.map((file) => [randomUUID(), file]));
    const gaps: string[] = [];
    if (manifest.limited)
      gaps.push("Swarm limited the file list of this version; some files are not listed.");
    if (manifest.skipped)
      gaps.push(`${plural(manifest.skipped, "file row")} from Swarm could not be read.`);
    const raw = review.files.filter(
      (file) => file.identity.bytes && allowed.has(file.identity.path),
    );
    if (raw.length)
      gaps.push(
        `${plural(raw.length, "file")} with paths Swarm cannot address exactly are not shown.`,
      );
    signal.throwIfAborted();
    const local = await this.shell.notes.forSwarm(api.changes);
    signal.throwIfAborted();
    if (seq !== this.versionEpoch) throw new PlanStaleError("Swarm review selection changed");
    const single = local.filter((thread) => thread.messages.length === 1);
    if (single.length < local.length)
      gaps.push(
        `${plural(local.length - single.length, "local note")} with replies cannot be published and ${local.length - single.length === 1 ? "is" : "are"} not offered.`,
      );
    const active: Active = {
      api,
      version,
      review,
      files,
      notes: new Map(single.map((thread) => [randomUUID(), thread])),
      comments: new Map<number, ApiComment>(),
      gaps,
      skippedComments: 0,
    };
    this.active = active;
    return this.snapshot(client, active, signal);
  }
  private async snapshot(
    client: SwarmClient,
    active: Active,
    signal: AbortSignal,
  ): Promise<SwarmReply> {
    const [review, comments] = await Promise.all([
      client.get(active.api.id, signal),
      client.comments(active.api.id, signal),
    ]);
    signal.throwIfAborted();
    if (this.active !== active) throw new PlanStaleError("Swarm review selection changed");
    active.comments = new Map(comments.comments.map((item) => [item.id, item]));
    active.skippedComments = comments.skipped;
    this.notify();
    const snapshot = this.shell.getSnapshot();
    const diff = snapshot.diffs[0];
    const selected =
      active.review === snapshot.review && !snapshot.reviewLoading && diff
        ? { path: diff.depotFile, diff }
        : undefined;
    return {
      review: view(review),
      version: active.version,
      comments: [...active.comments.values()].map((item) => commentView(item, active, selected)),
      files: [...active.files]
        .filter(([, file]) => !file.identity.bytes)
        .map(([id, file]) => ({ id, label: file.identity.path })),
      notes: [...active.notes].map(([id, note]) => ({
        id,
        label: `${note.title}: ${note.messages[0]?.text ?? ""}`,
      })),
      ...gapsOf([
        ...active.gaps,
        ...(comments.skipped
          ? [`${plural(comments.skipped, "comment")} from Swarm could not be read.`]
          : []),
      ]),
    };
  }
}
