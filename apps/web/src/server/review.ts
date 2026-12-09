import { randomUUID } from "node:crypto";
import {
  lineTarget,
  nextContext,
  parsePatch,
  type FileDiff,
  type ShellController,
  type ShellSnapshot,
} from "@rip4/core";
import {
  CHUNK,
  PATCH_LIMIT,
  type NoteReply,
  type NoteRequest,
  type NoteView,
  type ReviewAction,
  type ReviewRow,
  type Row,
  type State,
  type ToolOutput,
} from "../shared/api.ts";
import { brief, Handles } from "./handles.ts";
import type { ToolCall } from "./tool-input.ts";

/** Note threads per page sent to the renderer (its pager steps by the same number). */
const NOTE_PAGE = 8;
/** Inline notes sent for the whole stream; the notes panel pages through the rest. */
const INLINE_NOTES = 512;
/** A search through every file stops after this long. */
const SEARCH_DEADLINE = 45_000;
const OVER_LIMIT = "Diff exceeds the web preview limit.";
const noFiles = Object.freeze([]);
export const fileKey = (file: { identity: { key: string } }) => file.identity.key;

type ReviewFiles = NonNullable<ShellSnapshot["review"]>["files"] | typeof noFiles;
type Diff = ShellSnapshot["diffs"][number] | undefined;
/** A review tool request, already parsed by `toolRequest`. */
export type ReviewCall = Extract<ToolCall, { action: ReviewAction }>;
/** Opens a checked workspace file at a line in the user's editor (a native action of main). */
export type OpenEditor = (path: string, line: number) => Promise<void>;

/**
 * One window's open review as the renderer sees it: handles for its files,
 * its loaded diffs and its notes, patches sent in chunks, and the review's
 * requests (visible files, marks, options, search, the editor). Every handle
 * is scoped to the review, so a token of one review never names a file or a
 * diff of another. `WindowState` owns the connection and delegates here.
 */
export class ReviewState {
  readonly files = new Handles();
  readonly diff = new Handles();
  readonly notes = new Handles();
  /** One token per loaded diff (a file's patch under the options it was loaded with). */
  readonly patches = new Handles();
  #serial = new WeakMap<FileDiff, number>();
  #serials = 0;
  #reviewOwner: unknown;
  #reviewId = "";
  #noteOwner: unknown;
  #noteFile: unknown;
  #noteDiff: unknown;
  #noteTokens = new Map<string, string>();
  #noteById = new Map<string, string>();
  #search: AbortController | undefined;
  constructor(
    private readonly shell: ShellController,
    private readonly publish: () => void,
    private readonly closed: () => boolean,
    private readonly editor: OpenEditor = async () => {
      throw new Error("No editor is available in this window");
    },
  ) {}

  /** Rescopes the review's handles to `s`, so a token never names a row of another review. */
  sync(s: ShellSnapshot): { files: ReviewFiles; diff: Diff } {
    const files: ReviewFiles = s.review?.files ?? noFiles;
    const diff = s.diffs[0];
    if (
      this.#noteOwner !== s.review ||
      this.#noteFile !== s.reviewFile ||
      this.#noteDiff !== diff
    ) {
      this.#noteOwner = s.review;
      this.#noteFile = s.reviewFile;
      this.#noteDiff = diff;
      this.notes.scope({});
      this.#noteTokens.clear();
      this.#noteById.clear();
    }
    if (this.#reviewOwner !== s.review) {
      this.#reviewOwner = s.review;
      this.#reviewId = s.review ? randomUUID() : "";
      this.#serial = new WeakMap();
      this.#search?.abort();
    }
    this.files.scope(s.review);
    this.patches.scope(s.review);
    this.diff.scope(diff);
    return { files, diff };
  }

  /** The review's part of the window snapshot: notes handle, selected file and diff summary. */
  fields(s: ShellSnapshot, files: ReviewFiles, diff: Diff): Partial<State> {
    const selected = files.find((f) => f.identity.key === s.reviewFile);
    const options = this.shell.reviewOptions;
    return {
      ...(s.review ? { notes: this.notes.id("notes") } : {}),
      ...(selected ? { selectedFile: this.files.id(fileKey(selected)) } : {}),
      ...(s.review
        ? {
            review: {
              id: this.#reviewId,
              context: options.context ?? 3,
              ignore: options.whitespace === "ignore",
              revisions: s.review.source.kind === "revisions",
            },
          }
        : {}),
      ...(diff
        ? {
            diff: {
              id: this.diff.id("diff"),
              name: brief(diff.depotFile),
              summary: (diff.patch?.length ?? 0) > PATCH_LIMIT ? OVER_LIMIT : brief(diff.summary),
              length: (diff.patch?.length ?? 0) <= PATCH_LIMIT ? (diff.patch?.length ?? 0) : 0,
            },
          }
        : {}),
    };
  }

  /**
   * The diff core has loaded for `key`: the selected file's own (once it is
   * that file's, never a neighbour's), else one of the visible files'.
   */
  private loaded(s: ShellSnapshot, key: string): FileDiff | undefined {
    const file = s.review?.files.find((item) => item.identity.key === key);
    if (!file) return undefined;
    const own = s.diffs[0];
    if (key === s.reviewFile && !s.reviewLoading && own?.depotFile === file.identity.path)
      return own;
    return s.reviewDiffs[key];
  }
  private patchId(key: string, diff: FileDiff) {
    let serial = this.#serial.get(diff);
    if (serial === undefined) this.#serial.set(diff, (serial = ++this.#serials));
    return this.patches.id(`${key}\0${serial}`);
  }

  /** Row builders for the changed-files section, built lazily by the caller. */
  fileRows(s: ShellSnapshot, files: ReviewFiles): (() => Row)[] {
    const marks = new Set(s.reviewed);
    return files.map((item) => () => {
      const key = fileKey(item);
      const diff = this.loaded(s, key);
      const count: { additions: number; deletions: number } | undefined =
        s.reviewCounts[key] ??
        (diff?.patch !== undefined
          ? { additions: diff.additions, deletions: diff.deletions }
          : undefined);
      const fits = !!diff?.patch && diff.patch.length <= PATCH_LIMIT;
      const review: ReviewRow = {
        reviewed: marks.has(this.shell.reviewMarkKey(key)),
        labels: brief(`${item.oldLabel} → ${item.newLabel}`),
        ...(count ? { additions: count.additions, deletions: count.deletions } : {}),
        ...(item.movedFrom ? { movedFrom: brief(item.movedFrom.path) } : {}),
        ...(diff && fits
          ? { patch: { id: this.patchId(key, diff), length: diff.patch!.length } }
          : {}),
        ...(diff && !fits
          ? { summary: diff.patch ? OVER_LIMIT : brief(diff.summary || "No text diff.") }
          : {}),
      };
      return {
        id: this.files.id(key),
        label: brief(item.identity.path),
        detail: brief(item.action),
        review,
      };
    });
  }

  async selectFile(id: string, files: ReviewFiles) {
    await this.shell.selectReviewFile(this.files.find(id, files, fileKey).identity.key);
  }

  /** One review tool request; the caller has checked that a review is open. */
  async tool(
    call: ReviewCall,
    s: ShellSnapshot,
    files: ReviewFiles,
  ): Promise<ToolOutput<ReviewAction>> {
    const key = (id: string) => fileKey(this.files.find(id, files, fileKey));
    switch (call.action) {
      case "review-visible": {
        const shown = call.input.files.map(key);
        this.shell.showReviewFiles(shown, (call.input.counts ?? []).map(key));
        return {};
      }
      case "review-patch": {
        const file = key(call.input.file);
        const diff = this.loaded(s, file);
        // Only the loaded diff of this very file: never a neighbour's, never one over the limit.
        if (!diff?.patch || diff.patch.length > PATCH_LIMIT)
          throw new Error("That file's diff is not loaded");
        if (call.input.index * CHUNK >= diff.patch.length) throw new Error("Chunk outside preview");
        return {
          diff: this.patchId(file, diff),
          length: diff.patch.length,
          text: diff.patch.slice(call.input.index * CHUNK, (call.input.index + 1) * CHUNK),
        };
      }
      case "review-mark": {
        const file = key(call.input.file);
        await this.shell.toggleReviewed(file);
        return {
          reviewed: this.shell.getSnapshot().reviewed.includes(this.shell.reviewMarkKey(file)),
        };
      }
      case "review-options": {
        const now = this.shell.reviewOptions;
        const context = call.input.expand ? nextContext(now.context ?? 3) : (now.context ?? 3);
        const ignore = call.input.ignore ?? now.whitespace === "ignore";
        const selected = s.reviewFile ?? files[0]?.identity.key;
        if (!selected) throw new Error("The review has no files");
        // Reloading with other options replaces every loaded diff (and so every patch handle).
        await this.shell.selectReviewFile(selected, {
          context,
          whitespace: ignore ? "ignore" : "exact",
        });
        return { context, ignore };
      }
      case "review-search":
        return this.search(call.input, s, key);
      case "review-editor": {
        const file = key(call.input.file);
        const review = s.review;
        if (review?.source.kind !== "pending")
          throw new Error("Only a mapped workspace file can open in your editor");
        // A fresh literal mapping under the approved root; the renderer never names the path.
        const path = await review.localPath(file, AbortSignal.timeout(SEARCH_DEADLINE), true);
        if (!path) throw new Error("The workspace file changed or is unsafe to open");
        if (this.closed() || this.shell.getSnapshot().review !== review)
          throw new Error("Review changed");
        await this.editor(path, Math.max(1, call.input.line ?? 1));
        return {};
      }
    }
  }

  /** Find the next diff line containing `query`; the match's file is selected so it loads. */
  private async search(
    input: Extract<ReviewCall, { action: "review-search" }>["input"],
    s: ShellSnapshot,
    key: (id: string) => string,
  ): Promise<ToolOutput<"review-search">> {
    this.#search?.abort();
    const request = new AbortController();
    this.#search = request;
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(SEARCH_DEADLINE)]);
    const review = s.review;
    const from = input.file === undefined ? s.reviewFile : key(input.file);
    const here = from === undefined ? undefined : this.loaded(s, from);
    const found = await this.shell.searchReview(
      input.query,
      { key: from, line: input.index ?? -1 },
      signal,
      here?.patch ? parsePatch(here.patch) : undefined,
    );
    if (!found) return {};
    if (this.shell.getSnapshot().review !== review) throw new Error("Review changed");
    if (this.shell.getSnapshot().reviewFile !== found.key)
      await this.shell.selectReviewFile(found.key);
    signal.throwIfAborted();
    const now = this.shell.getSnapshot();
    const diff = this.loaded(now, found.key);
    const target = diff?.patch ? lineTarget(parsePatch(diff.patch).lines[found.line]) : undefined;
    const file = now.review?.files.find((item) => item.identity.key === found.key);
    if (now.review !== review || !target || !file) return {};
    return {
      match: {
        file: this.files.id(found.key),
        path: brief(file.identity.path),
        side: target.side,
        line: target.line,
        index: found.line,
        text: brief(found.text.trim()).slice(0, 240),
      },
    };
  }

  /** One notes request; the caller has checked that a review is open. */
  async request(
    reviewId: string,
    files: ReviewFiles,
    request: NoteRequest,
    clipboard: (text: string) => void,
  ): Promise<NoteReply> {
    this.notes.key(reviewId);
    const resync = () => this.sync(this.shell.getSnapshot());
    const token = (id: string) => {
      const known = this.#noteTokens.get(id);
      if (known) return known;
      if (this.#noteTokens.size >= 4096) throw new Error("Note handle limit; reopen the review");
      const uuid = randomUUID();
      this.#noteTokens.set(id, uuid);
      this.#noteById.set(uuid, id);
      return uuid;
    };
    const owned = (id: string) => {
      const known = this.#noteById.get(id);
      if (!known) throw new Error("Unknown note handle");
      return known;
    };
    if (request.action === "list") {
      const result = await this.shell.notes.list({
        offset: request.offset,
        limit: NOTE_PAGE,
      });
      resync();
      this.notes.key(reviewId);
      const counts: Record<string, number> = {};
      for (const [key, count] of Object.entries(result.counts))
        if (files.some((file) => fileKey(file) === key)) counts[this.files.id(key)] = count;
      const packed = (view: (typeof result.rows)[number]) => ({
        ...view,
        title: brief(view.title),
        id: token(view.id),
        messages: view.messages.map((msg) => ({ ...msg, id: token(msg.id) })),
      });
      // The diff shows the first message of each inline note, cut to one short paragraph.
      const inline = (view: (typeof result.rows)[number]) =>
        packed({
          ...view,
          messages: view.messages
            .slice(0, 1)
            .map((msg) => ({ ...msg, text: msg.text.slice(0, 240) })),
        });
      const byFile: Record<string, NoteView[]> = {};
      let sent = 0;
      for (const [key, views] of Object.entries(result.byFile)) {
        if (sent >= INLINE_NOTES || !files.some((file) => fileKey(file) === key)) continue;
        const shown = views.slice(0, INLINE_NOTES - sent);
        sent += shown.length;
        byFile[this.files.id(key)] = shown.map(inline);
      }
      return {
        total: result.total,
        rows: result.rows.map(packed),
        inline: result.inline.map(inline),
        byFile,
        counts,
      };
    }
    if (request.action === "copy") {
      const value = await this.shell.notes.export(request.format);
      resync();
      this.notes.key(reviewId);
      if (this.closed()) throw new Error("Review window closed");
      clipboard(value);
      return {};
    }
    if (request.action === "jump") {
      const jump = await this.shell.notes.jump(owned(request.id));
      const next = resync();
      const selected = this.shell.getSnapshot().reviewFile;
      return {
        jump: {
          ...jump,
          ...(next.diff ? { diffId: this.diff.id("diff") } : {}),
          ...(selected ? { file: this.files.id(selected) } : {}),
        },
      };
    }
    if (request.action === "add") await this.shell.notes.write(request);
    else if (request.action === "edit" || request.action === "delete")
      await this.shell.notes.write({
        ...request,
        id: owned(request.id),
        message: owned(request.message),
      });
    else await this.shell.notes.write({ ...request, id: owned(request.id) });
    this.publish();
    return {};
  }

  /** One `CHUNK` of the selected diff's patch, for a patch within `PATCH_LIMIT`. */
  chunk(id: string, index: number, diff: Diff) {
    this.diff.key(id);
    const text = diff?.patch;
    if (!text || text.length > PATCH_LIMIT || index * CHUNK >= text.length)
      throw new Error("Chunk outside preview");
    return text.slice(index * CHUNK, (index + 1) * CHUNK);
  }
}
