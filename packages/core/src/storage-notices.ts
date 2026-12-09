import type { StoredDocument } from "./json-store.ts";

/** A damaged local file a store moved aside, and where the kept copy is. */
export interface SetAside {
  /** Words for the document, such as "Connection settings". */
  readonly label: string;
  /** The file the store reads; it starts empty again. */
  readonly path: string;
  /** The damaged copy, kept next to it. */
  readonly kept: string;
}

/** One line a front end can show for `item`. */
export const setAsideText = (item: SetAside) =>
  `${item.label} could not be read and were reset; the damaged file is kept at ${item.kept}`;
/** `setAsideText` without the local path, for a view that must not be handed one. */
export const setAsideLabel = (item: SetAside) =>
  `${item.label} could not be read and were reset; the damaged file is kept beside the original.`;

/**
 * Files set aside by a set of stores, each reported once (R03-12): `getSnapshot`
 * holds what has not been acknowledged yet, and `acknowledge` clears it. A
 * front end shows the snapshot and acknowledges once the user has seen it.
 */
export class StorageNotices {
  private readonly reported = new Set<string>();
  private pending: readonly SetAside[] = Object.freeze([]);
  private readonly listeners = new Set<() => void>();
  private readonly stops: (() => void)[] = [];

  private readonly watched = new Map<StoredDocument, { stop: () => void; users: number }>();

  constructor(documents: readonly StoredDocument[]) {
    for (const document of documents) this.stops.push(this.add(document));
  }

  /**
   * Watch one more document (a store opened later, such as a new window's);
   * a document already watched is not watched twice. Returns a function that
   * stops this watch.
   */
  add(document: StoredDocument): () => void {
    let entry = this.watched.get(document);
    if (!entry) {
      entry = { stop: document.onQuarantine(() => this.gather(document)), users: 0 };
      this.watched.set(document, entry);
      this.gather(document);
    }
    entry.users++;
    let stopped = false;
    return () => {
      if (stopped) return;
      stopped = true;
      const current = this.watched.get(document);
      if (current && --current.users === 0) {
        current.stop();
        this.watched.delete(document);
      }
    };
  }

  getSnapshot = () => this.pending;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  /** The user has seen every notice in the snapshot. */
  acknowledge(): void {
    if (!this.pending.length) return;
    this.pending = Object.freeze([]);
    this.notify();
  }

  close(): void {
    this.stops.splice(0);
    for (const entry of this.watched.values()) entry.stop();
    this.watched.clear();
  }

  private gather(document: StoredDocument) {
    const fresh = document.quarantined
      .filter((kept) => !this.reported.has(kept))
      .map((kept) => Object.freeze({ label: document.label, path: document.path, kept }));
    if (!fresh.length) return;
    for (const item of fresh) this.reported.add(item.kept);
    this.pending = Object.freeze([...this.pending, ...fresh]);
    this.notify();
  }

  private notify() {
    for (const listener of this.listeners) listener();
  }
}
