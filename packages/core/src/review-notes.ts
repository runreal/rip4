import { createAnchor, locateAnchor, type FileDiff, type ReviewProvider } from "@rip4/review";
import type { ReviewSession } from "@rip4/review";
import {
  LocalReviewProvider,
  exportReviewNotes,
  type NoteView,
  type NoteWrite,
} from "./annotations.ts";
import { BusyError, PlanStaleError } from "./errors.ts";

/** What notes read from the review pane at the moment of a call. */
export interface NotePane {
  readonly review: ReviewSession | undefined;
  readonly reviewFile: string | undefined;
  readonly diffs: readonly FileDiff[];
  /** Loaded diffs by file key, for placing notes on files other than the selected one. */
  readonly reviewDiffs?: Readonly<Record<string, FileDiff>>;
  readonly client: string;
  readonly reviewLoading: boolean;
  readonly paneStale: boolean;
}

export interface NoteHost {
  pane(): NotePane;
  /** Stable key for the connected server and user (see `serverIdentity`); undefined when offline. */
  connection(): string | undefined;
  selectReviewFile(key: string): Promise<void>;
}

export interface NoteList {
  readonly rows: NoteView[];
  readonly total: number;
  /** Unresolved file and line notes per review file key. */
  readonly counts: Record<string, number>;
  /** Every file and line note on the selected file, complete; views decide how much to show. */
  readonly inline: NoteView[];
  /**
   * Every file and line note by file key, placed against that file's loaded
   * diff (`reviewDiffs`), so a view can show notes on every file it streams.
   */
  readonly byFile: Readonly<Record<string, NoteView[]>>;
}

/**
 * Local review notes for the open review. Each call reads the pane once and
 * refuses with `PlanStaleError` if the review moved while it waited, which is
 * this component's only generation check.
 */
export class ReviewNotes {
  constructor(
    private readonly provider: ReviewProvider,
    private readonly host: NoteHost,
  ) {}

  private context() {
    const pane = this.host.pane();
    const { review, reviewFile, diffs, client, reviewLoading, paneStale } = pane;
    const source = review?.source;
    const connection = this.host.connection();
    if (!source || !connection) throw new Error("Open a review first");
    const change = JSON.stringify(
      source.kind === "revisions"
        ? [source.kind, source.file.key, source.before, source.after]
        : source.kind === "range"
          ? [source.kind, source.from, source.to]
          : [source.kind, source.change, source.kind === "pending" ? client : null],
    );
    return {
      connection,
      change,
      review,
      reviewFile,
      stale: paneStale,
      diff: reviewLoading || paneStale ? undefined : diffs[0],
      loaded: paneStale ? {} : (pane.reviewDiffs ?? {}),
    };
  }

  /** Threads of the open review and of up to 20 shelved changes, for publishing to Swarm. */
  async forSwarm(changes: readonly number[]) {
    const c = this.context();
    const keys = new Set([
      c.change,
      ...changes.slice(0, 20).map((change) => JSON.stringify(["shelved", change, null])),
    ]);
    const threads = new Map<string, Awaited<ReturnType<ReviewProvider["threads"]>>[number]>();
    for (const key of keys) {
      for (const thread of await this.provider.threads(c.connection, key))
        threads.set(thread.id, thread);
    }
    if (c.review !== this.host.pane().review) throw new PlanStaleError("Review changed");
    return [...threads.values()];
  }

  /** One page of threads (`limit` rows from `offset`; all when no limit), plus counts and inline notes. */
  async list({ offset = 0, limit }: { offset?: number; limit?: number } = {}): Promise<NoteList> {
    const c = this.context();
    const notes = await this.provider.threads(c.connection, c.change);
    const now = this.host.pane();
    if (c.review !== now.review || c.reviewFile !== now.reviewFile)
      throw new PlanStaleError("Review changed; reopen notes");
    if (!notes.length) return { rows: [], inline: [], byFile: {}, total: 0, counts: {} };
    const keys = new Set(c.review?.files.map((file) => file.identity.key));
    const counts = new Map<string, number>();
    for (const note of notes)
      if (!note.resolved && note.anchor.kind !== "change")
        counts.set(note.anchor.file, (counts.get(note.anchor.file) ?? 0) + 1);
    const view = (note: (typeof notes)[number]): NoteView => {
      const anchor = note.anchor;
      const selected = anchor.kind === "change" || anchor.file === c.reviewFile;
      return {
        id: note.id,
        kind: note.kind,
        title: note.title,
        scope: anchor.kind,
        selected,
        available: anchor.kind !== "change" && keys.has(anchor.file),
        resolved: note.resolved,
        messages: note.messages,
        messageCount: note.messages.length,
        ...(anchor.kind === "line"
          ? {
              side: anchor.side,
              placement: !keys.has(anchor.file)
                ? "outdated"
                : locateAnchor(anchor, selected ? c.diff : c.loaded[anchor.file]),
            }
          : {}),
      };
    };
    const rows = notes.slice(offset, limit === undefined ? undefined : offset + limit).map(view);
    const byFile: Record<string, NoteView[]> = {};
    for (const note of notes)
      if (note.anchor.kind !== "change") (byFile[note.anchor.file] ??= []).push(view(note));
    const inline = c.reviewFile ? (byFile[c.reviewFile] ?? []) : [];
    return { rows, total: notes.length, counts: Object.fromEntries(counts), inline, byFile };
  }

  async write(edit: NoteWrite): Promise<void> {
    const c = this.context();
    if (c.stale) throw new BusyError("Wait for the review to refresh");
    if (edit.action !== "add")
      return void (await this.provider.write(c.connection, c.change, edit));
    if (edit.scope === "change")
      return void (await this.provider.write(c.connection, c.change, {
        action: "add",
        kind: edit.kind,
        anchor: { kind: "change" },
        title: "Change",
        text: edit.text,
      }));
    const file = c.review?.files.find((f) => f.identity.key === c.reviewFile);
    if (!file) throw new Error("Select a review file");
    const anchor = createAnchor(
      edit.scope !== "line"
        ? { kind: "file", file: file.identity.key }
        : {
            kind: "line",
            file: file.identity.key,
            side: edit.side,
            start: edit.start,
            end: edit.end,
          },
      c.diff,
    );
    await this.provider.write(c.connection, c.change, {
      action: "add",
      kind: edit.kind,
      anchor,
      title: file.identity.path,
      text: edit.text,
    });
  }

  /** Select the note's file and return where its anchor lands in the loaded diff. */
  async jump(id: string) {
    const c = this.context();
    const thread = (await this.provider.threads(c.connection, c.change)).find(
      (note) => note.id === id,
    );
    if (!thread || thread.anchor.kind === "change" || c.review !== this.host.pane().review)
      throw new Error("Note no longer has an available file");
    const anchor = thread.anchor;
    if (!c.review?.files.some((file) => file.identity.key === anchor.file))
      throw new Error("Note file is no longer in the review");
    if (c.reviewFile !== anchor.file || this.host.pane().reviewLoading)
      await this.host.selectReviewFile(anchor.file);
    const next = this.context();
    if (c.review !== next.review || next.reviewFile !== anchor.file)
      throw new PlanStaleError("Review changed");
    return anchor.kind === "line"
      ? { side: anchor.side, placement: locateAnchor(anchor, next.diff) }
      : {};
  }

  /**
   * Drop local notes on this connection's changes that are no longer pending
   * (see `LocalReviewProvider.prune`). Other providers keep their own notes.
   */
  async prune(pending: (change: number) => Promise<boolean>, signal?: AbortSignal) {
    const connection = this.host.connection();
    if (!connection || !(this.provider instanceof LocalReviewProvider)) return [];
    return this.provider.prune(connection, pending, signal);
  }

  async export(format: "text" | "markdown") {
    const c = this.context();
    const result = await this.provider.threads(c.connection, c.change);
    if (c.review !== this.host.pane().review) throw new PlanStaleError("Review changed");
    return exportReviewNotes(result, format);
  }

  /** Raw threads of the open review, for combined agent feedback export. */
  async threads() {
    const c = this.context();
    const result = await this.provider.threads(c.connection, c.change);
    if (c.review !== this.host.pane().review) throw new PlanStaleError("Review changed");
    return result;
  }
}
