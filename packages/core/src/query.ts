/**
 * A tag names the server state a query reads or a mutation changes, from the
 * general to the specific: `["workspace", client]`, `["workspace", client,
 * "change", 12]`, `["depot"]`. Two tags intersect when one is a prefix of the
 * other, so invalidating a workspace reaches its changes and invalidating one
 * change reaches a query over the whole workspace. The empty tag is everything.
 */
export type QueryTag = readonly (string | number)[];

export const queryTags = {
  /** Every workspace's descriptor (the `clients` list and each spec). */
  workspaces: ["workspaces"] as QueryTag,
  /** One workspace's opened files, have list, pending changes and local files. */
  workspace: (client: string): QueryTag => ["workspace", client],
  /** One pending change in a workspace. */
  change: (client: string, change: number | "default"): QueryTag => [
    "workspace",
    client,
    "change",
    change,
  ],
  /** Depot state shared by every workspace: submitted and shelved changes, heads. */
  depot: ["depot"] as QueryTag,
} as const;

export function tagsIntersect(a: QueryTag, b: QueryTag): boolean {
  const length = Math.min(a.length, b.length);
  for (let i = 0; i < length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** Records the tag versions at one moment; `current()` turns false once any of them is invalidated. */
export interface QueryStamp {
  current(): boolean;
}

interface Load<T> {
  readonly controller: AbortController;
  readonly promise: Promise<T>;
  /** Hands the waiters of a superseded load to the load that replaced it. */
  readonly follow: (next: Promise<T>) => void;
}
interface Entry<T> {
  value?: T;
  tags: readonly QueryTag[];
  load?: Load<T>;
}

/**
 * One keyed query client per connection. Queries declare the tags they read;
 * mutations invalidate the tags they change, which removes matching values,
 * aborts matching loads and notifies subscribers. Identity is removed before
 * aborting, so a late success or error cannot affect a newer load. Eviction is
 * least recently used.
 */
export class QueryClient {
  private readonly entries = new Map<string, Entry<unknown>>();
  private readonly versions = new Map<string, { tag: QueryTag; version: number }>();
  private readonly listeners = new Set<{ tag: QueryTag; listener: () => void }>();
  constructor(private readonly max = 96) {}

  private static id(key: QueryTag) {
    return JSON.stringify(key);
  }
  private touch(id: string, entry: Entry<unknown>) {
    this.entries.delete(id);
    this.entries.set(id, entry);
    while (this.entries.size > this.max) {
      const [oldest, evicted] = this.entries.entries().next().value!;
      this.entries.delete(oldest);
      evicted.load?.controller.abort();
    }
  }

  peek<T>(key: QueryTag): T | undefined {
    const id = QueryClient.id(key);
    const entry = this.entries.get(id);
    if (entry?.value === undefined) return undefined;
    this.touch(id, entry);
    return entry.value as T;
  }

  put<T>(key: QueryTag, value: T, tags: readonly QueryTag[]): void {
    const id = QueryClient.id(key);
    this.entries.get(id)?.load?.controller.abort();
    this.entries.delete(id);
    this.touch(id, { value, tags });
  }

  /**
   * Return the cached value, join a load in flight, or start one. `fresh` never
   * returns a value or a load that began before the call: it starts a new load,
   * aborts the older one and hands that load's waiters the new result.
   */
  fetch<T>(
    key: QueryTag,
    loader: (signal: AbortSignal) => Promise<T>,
    { tags = [key], fresh = false }: { tags?: readonly QueryTag[]; fresh?: boolean } = {},
  ): Promise<T> {
    const id = QueryClient.id(key);
    const old = this.entries.get(id) as Entry<T> | undefined;
    if (!fresh && old?.load) {
      this.touch(id, old as unknown as Entry<unknown>);
      return old.load.promise;
    }
    if (!fresh && old?.value !== undefined) {
      this.touch(id, old as unknown as Entry<unknown>);
      return Promise.resolve(old.value);
    }
    const entry: Entry<T> = old ?? { tags };
    entry.tags = tags;
    const superseded = entry.load;
    const controller = new AbortController();
    let follow!: (next: Promise<T>) => void;
    let followed = false;
    const promise = new Promise<T>((resolve, reject) => {
      follow = (next) => {
        followed = true;
        resolve(next);
      };
      Promise.resolve()
        .then(() => {
          controller.signal.throwIfAborted();
          return loader(controller.signal);
        })
        .then((value) => {
          controller.signal.throwIfAborted();
          if (this.entries.get(id) === entry && entry.load?.promise === promise) {
            entry.value = value;
            delete entry.load;
          }
          return value;
        })
        .catch((error: unknown) => {
          if (this.entries.get(id) === entry && entry.load?.promise === promise) {
            delete entry.load;
            if (entry.value === undefined) this.entries.delete(id);
          }
          throw error;
        })
        .then(
          (value) => {
            if (!followed) resolve(value);
          },
          (error: unknown) => {
            if (!followed) reject(error);
          },
        );
    });
    entry.load = { controller, promise, follow };
    this.touch(id, entry as unknown as Entry<unknown>);
    if (superseded) {
      superseded.follow(promise);
      superseded.controller.abort();
    }
    return promise;
  }

  /** Abort a load in flight (only `request`, when given), keeping any value already cached. */
  cancel(key: QueryTag, request?: Promise<unknown>): void {
    const id = QueryClient.id(key);
    const entry = this.entries.get(id);
    const load = entry?.load;
    if (!entry || !load || (request && load.promise !== request)) return;
    delete entry.load;
    if (entry.value === undefined) this.entries.delete(id);
    load.controller.abort();
  }

  /** Remove and abort every query reading any of `tags`, then notify their subscribers. */
  invalidate(tags: readonly QueryTag[]): void {
    const hit = (candidate: readonly QueryTag[]) =>
      candidate.some((one) => tags.some((tag) => tagsIntersect(one, tag)));
    const aborted: AbortController[] = [];
    for (const [id, entry] of this.entries) {
      if (!hit(entry.tags)) continue;
      this.entries.delete(id);
      if (entry.load) aborted.push(entry.load.controller);
    }
    for (const counter of this.versions.values()) if (hit([counter.tag])) counter.version++;
    for (const controller of aborted) controller.abort();
    for (const { tag, listener } of this.listeners)
      if (hit([tag]))
        try {
          listener();
        } catch {
          /* One observer cannot block another or the invalidation. */
        }
  }

  /** Forget everything (a new connection); every stamp turns stale. */
  clear(): void {
    this.invalidate([[]]);
  }

  /** A number that changes whenever `tag` is invalidated; usable as a render dependency. */
  version(tag: QueryTag): number {
    const id = QueryClient.id(tag);
    let counter = this.versions.get(id);
    if (!counter) this.versions.set(id, (counter = { tag, version: 0 }));
    return counter.version;
  }

  stamp(tags: readonly QueryTag[]): QueryStamp {
    const seen = tags.map((tag) => [tag, this.version(tag)] as const);
    return { current: () => seen.every(([tag, version]) => this.version(tag) === version) };
  }

  subscribe(tag: QueryTag, listener: () => void): () => void {
    const row = { tag, listener };
    this.listeners.add(row);
    return () => {
      this.listeners.delete(row);
    };
  }
}
