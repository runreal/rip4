import { BusyError, PlanStaleError } from "./errors.ts";
import { randomUUID } from "node:crypto";
import { P4CommandError, type P4 } from "@rip4/p4";
import { JsonStore, type StoredDocument } from "./json-store.ts";
import type { NoteEdit, ReviewProvider, ReviewState, ReviewThread } from "@rip4/review";
export type { NoteKind, NoteScope, ReviewThread, Placement } from "@rip4/review";

const limit = 2 * 1024 * 1024;
type Review = { connection: string; change: string; state?: ReviewState; threads: ReviewThread[] };
type Document = { reviews: Review[] };

function body(text: string) {
  const value = text.trim().replace(/\r\n/g, "\n");
  // oxlint-disable-next-line no-control-regex -- reject terminal control bytes
  if (!value || value.length > 2048 || /[\x00-\x08\x0b-\x1f\x7f]/.test(value))
    throw new Error("Enter a note of 1–2,048 characters without control characters");
  return value;
}

const isString = (value: unknown): value is string => typeof value === "string";
const isLine = (value: unknown) => Number.isSafeInteger(value) && (value as number) >= 0;
const strings = (value: unknown) => Array.isArray(value) && value.every(isString);

function validAnchor(anchor: unknown): boolean {
  if (!anchor || typeof anchor !== "object") return false;
  const a = anchor as Record<string, unknown>;
  if (a.kind === "change") return true;
  if (!isString(a.file)) return false;
  if (a.kind === "file") return true;
  return (
    a.kind === "line" &&
    (a.side === "old" || a.side === "new") &&
    isLine(a.start) &&
    isLine(a.end) &&
    isString(a.revision) &&
    isString(a.fingerprint) &&
    typeof a.unique === "boolean" &&
    strings(a.text) &&
    strings(a.before) &&
    strings(a.after)
  );
}

function validThread(thread: unknown): boolean {
  if (!thread || typeof thread !== "object") return false;
  const t = thread as Record<string, unknown>;
  return (
    isString(t.id) &&
    (t.kind === "comment" || t.kind === "suggestion" || t.kind === "concern") &&
    isString(t.title) &&
    typeof t.resolved === "boolean" &&
    validAnchor(t.anchor) &&
    Array.isArray(t.messages) &&
    t.messages.length > 0 &&
    t.messages.every(
      (m: unknown) =>
        !!m &&
        typeof m === "object" &&
        isString((m as { id?: unknown }).id) &&
        isString((m as { text?: unknown }).text),
    )
  );
}

/** Every stored review and thread is checked; one invalid entry sets the whole file aside. */
function parseDocument(data: Record<string, unknown>): Document {
  const reviews = data.reviews;
  if (
    !Array.isArray(reviews) ||
    !reviews.every(
      (review: unknown) =>
        !!review &&
        typeof review === "object" &&
        isString((review as Review).connection) &&
        isString((review as Review).change) &&
        [undefined, "open", "closed"].includes((review as Review).state) &&
        Array.isArray((review as Review).threads) &&
        (review as Review).threads.every(validThread),
    )
  )
    throw new Error("Invalid local review notes");
  return { reviews: reviews as Review[] };
}

export class LocalReviewProvider implements ReviewProvider {
  readonly capabilities = Object.freeze({ votes: false, shared: false, threadState: true });
  private waiting = 0;
  private readonly store: JsonStore<Document>;
  constructor(readonly path: string) {
    this.store = new JsonStore<Document>({
      path,
      version: 1,
      label: "Local review notes",
      parse: parseDocument,
      empty: () => ({ reviews: [] }),
      // Notes are the user's own words: a newer version's file is never set aside.
      otherVersion: "refuse",
      maxBytes: limit,
      indent: 0,
    });
  }
  /** Files set aside because they could not be read (kept next to the original). */
  get quarantined(): readonly string[] {
    return this.store.quarantined;
  }
  /** The stored document, for notices about files set aside. */
  get storage(): StoredDocument {
    return this.store;
  }
  private read(): Promise<Document> {
    return this.store.read();
  }
  async list(connection: string) {
    return (await this.read()).reviews
      .filter((review) => review.connection === connection)
      .map((review) => review.change);
  }
  async threads(connection: string, change: string) {
    return (
      (await this.read()).reviews.find(
        (review) => review.connection === connection && review.change === change,
      )?.threads ?? []
    );
  }
  async vote(): Promise<void> {
    throw new Error("Votes are not available for local reviews");
  }
  async state(connection: string, change: string): Promise<ReviewState | undefined> {
    const review = (await this.read()).reviews.find(
      (review) => review.connection === connection && review.change === change,
    );
    return review?.state ?? (review ? "open" : undefined);
  }
  setState(connection: string, change: string, state: ReviewState) {
    return this.transact(connection, change, { action: "state", state });
  }
  write(connection: string, change: string, edit: NoteEdit) {
    return this.transact(connection, change, edit);
  }
  /**
   * Remove this connection's notes on pending or shelved changes that are no
   * longer pending on the server (deleted, or submitted and so renumbered or
   * closed): no review can open them again. `pending` is asked once per stored
   * change, outside the store's lock; an error from it stops the prune with
   * nothing removed. Notes on submitted changes and revision ranges are kept.
   * Returns the review keys removed.
   */
  async prune(
    connection: string,
    pending: (change: number) => Promise<boolean>,
    signal?: AbortSignal,
  ): Promise<string[]> {
    const gone = new Set<string>();
    for (const review of (await this.read()).reviews) {
      if (review.connection !== connection) continue;
      const change = pendingChange(review.change);
      signal?.throwIfAborted();
      if (change !== undefined && !(await pending(change))) gone.add(review.change);
    }
    signal?.throwIfAborted();
    if (!gone.size) return [];
    const removed: string[] = [];
    await this.store.update((document) => {
      document.reviews = document.reviews.filter((review) => {
        const drop = review.connection === connection && gone.has(review.change);
        if (drop) removed.push(review.change);
        return !drop;
      });
    });
    return removed;
  }
  private async transact(
    connection: string,
    change: string,
    edit: NoteEdit | { action: "state"; state: ReviewState },
  ): Promise<void> {
    if (this.waiting >= 16) throw new BusyError("Too many pending note writes");
    this.waiting++;
    try {
      await this.store.update((document) => apply(document, connection, change, edit));
    } finally {
      this.waiting--;
    }
  }
}

/**
 * Generic EV_EMPTY: `describe -s N` for a change that does not exist warns
 * "N - no such changelist." (severity 2, generic 17, id 6509 on P4API), observed
 * on the pinned p4d through both transports; see `annotations.test.ts`.
 */
const EV_EMPTY = 17;
/** Whether `change` exists on the server and is still pending, for `LocalReviewProvider.prune`. */
export async function changeIsPending(p4: P4, change: number): Promise<boolean> {
  try {
    return (await p4.describe(change)).status === "pending";
  } catch (error) {
    if (
      error instanceof P4CommandError &&
      error.messages.length > 0 &&
      error.messages.every((message) => message.generic === EV_EMPTY)
    )
      return false;
    throw error;
  }
}

/** The change number of a pending or shelved review key (see `ReviewNotes`), else undefined. */
function pendingChange(key: string): number | undefined {
  let value: unknown;
  try {
    value = JSON.parse(key);
  } catch {
    return undefined;
  }
  if (!Array.isArray(value) || (value[0] !== "pending" && value[0] !== "shelved")) return;
  const change = value[1];
  return Number.isSafeInteger(change) && change > 0 ? change : undefined;
}

function apply(
  document: Document,
  connection: string,
  change: string,
  edit: NoteEdit | { action: "state"; state: ReviewState },
) {
  let review = document.reviews.find(
    (review) => review.connection === connection && review.change === change,
  );
  if (!review && (edit.action === "add" || edit.action === "state")) {
    review = { connection, change, threads: [] };
    document.reviews.push(review);
  }
  if (!review) throw new PlanStaleError("Review no longer exists");
  const { threads } = review;
  if (edit.action === "state") review.state = edit.state;
  else if (edit.action === "add") {
    if (threads.length >= 128) throw new Error("This review has 128 threads");
    const id = randomUUID();
    threads.push({
      id,
      kind: edit.kind,
      anchor: edit.anchor,
      title: edit.title,
      messages: [{ id, text: body(edit.text) }],
      resolved: false,
    });
  } else {
    const index = threads.findIndex((thread) => thread.id === edit.id);
    const thread = threads[index];
    if (!thread) throw new PlanStaleError("Thread no longer exists");
    if (edit.action === "resolve") threads[index] = { ...thread, resolved: edit.resolved };
    else if (edit.action === "reply") {
      if (thread.messages.length >= 16) throw new Error("This thread has 16 messages");
      threads[index] = {
        ...thread,
        messages: [...thread.messages, { id: randomUUID(), text: body(edit.text) }],
      };
    } else {
      const i = thread.messages.findIndex((message) => message.id === edit.message);
      if (i < 0) throw new PlanStaleError("Message no longer exists");
      if (edit.action === "delete" && i === 0) threads.splice(index, 1);
      else {
        const messages = [...thread.messages];
        if (edit.action === "delete") messages.splice(i, 1);
        else messages[i] = { id: edit.message, text: body(edit.text) };
        threads[index] = { ...thread, messages };
      }
    }
  }
  if (!threads.length && !review.state)
    document.reviews = document.reviews.filter((item) => item !== review);
}

export function exportReviewNotes(threads: readonly ReviewThread[], format: "markdown" | "text") {
  // oxlint-disable-next-line no-control-regex -- exports must not contain terminal control bytes
  const clean = (s: string) => s.replace(/[\x00-\x09\x0b-\x1f\x7f]/g, "�");
  const render = (s: string) =>
    format === "markdown"
      ? clean(s).replace(/[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]/g, "\\$&")
      : clean(s);
  return (
    threads
      .map((thread) => {
        const { anchor } = thread;
        const label =
          anchor.kind === "line"
            ? `${thread.title} (${anchor.side} ${anchor.start}–${anchor.end})`
            : thread.title;
        return [
          `${format === "markdown" ? "## " : ""}${render(label)} · ${thread.kind}${thread.resolved ? " (resolved)" : ""}`,
          ...thread.messages.map((msg, i) => (i ? "Reply: " : "") + render(msg.text)),
        ].join("\n\n");
      })
      .join("\n\n") + (threads.length ? "\n" : "")
  );
}

export interface NoteView {
  id: string;
  kind: ReviewThread["kind"];
  title: string;
  scope: import("@rip4/review").NoteScope["kind"];
  selected: boolean;
  available: boolean;
  side?: import("@rip4/review").LineSide;
  placement?: import("@rip4/review").Placement;
  resolved: boolean;
  messageCount: number;
  messages: readonly { id: string; text: string }[];
}
export type NoteCommand =
  | { action: "add"; kind: ReviewThread["kind"]; scope: "change" | "file" }
  | {
      action: "add";
      kind: ReviewThread["kind"];
      scope: "line";
      side: import("@rip4/review").LineSide;
      start: number;
      end: number;
    };
export type NoteWrite = (NoteCommand & { text: string }) | Exclude<NoteEdit, { action: "add" }>;
