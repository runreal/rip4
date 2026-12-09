import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { basename, dirname, join } from "node:path";
import { BusyError, StorageError } from "./errors.ts";

/**
 * One local JSON document of rip4 state, shared by every rip4 process.
 *
 * - Stored as `{ "version": n, ...body }` and written atomically (temporary file,
 *   fsync, rename) with mode 0600 in a 0700 directory.
 * - Updates hold a cross-process lock: a directory `<file>.lock` with an owner
 *   record. A lock whose owner process is gone (same host) or that is older than
 *   `staleLockMs` is recovered, so a crash never leaves the store locked.
 * - A document that is not JSON, fails `parse`, or exceeds `maxBytes` is moved
 *   aside to `<file>.corrupt-<time>` (never deleted) and the store starts empty.
 *   A document from another version is moved aside the same way when
 *   `otherVersion` is "quarantine"; with "refuse" it is left alone and every
 *   read and write fails with a StorageError, so newer data is never destroyed.
 */
export interface JsonStoreOptions<T> {
  readonly path: string;
  readonly version: number;
  /** Words for messages, such as "Connection settings". */
  readonly label: string;
  /** Validate the stored body (without `version`) and return the value; throw if invalid. */
  parse(body: Record<string, unknown>): T;
  empty(): T;
  /** The body to store; defaults to the value itself. */
  serialize?(value: T): object;
  readonly maxBytes?: number;
  /** JSON indentation; 0 writes compact JSON. Defaults to 2. */
  readonly indent?: number;
  readonly otherVersion?: "quarantine" | "refuse";
  readonly lockTimeoutMs?: number;
  readonly staleLockMs?: number;
}

interface LockOwner {
  pid: number;
  host: string;
  created: number;
  token: string;
}

const code = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

class Unusable extends Error {
  constructor(
    readonly reason: "corrupt" | "version",
    readonly bytes: Buffer,
  ) {
    super(reason);
  }
}

/** What a front end needs to tell the user that a store set a damaged file aside (R03-12). */
export interface StoredDocument {
  readonly path: string;
  /** Words for messages, such as "Connection settings". */
  readonly label: string;
  /** Files moved aside because they could not be used, oldest first. */
  readonly quarantined: readonly string[];
  /** Called after each file is moved aside. */
  onQuarantine(listener: () => void): () => void;
}

export class JsonStore<T> implements StoredDocument {
  private queue: Promise<unknown> = Promise.resolve();
  private readonly quarantinedPaths: string[] = [];
  private readonly listeners = new Set<() => void>();
  readonly path: string;
  readonly label: string;
  constructor(private readonly options: JsonStoreOptions<T>) {
    this.path = options.path;
    this.label = options.label;
  }

  /** Files this instance moved aside because they could not be used. */
  get quarantined(): readonly string[] {
    return this.quarantinedPaths;
  }

  onQuarantine(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async read(): Promise<T> {
    try {
      return await this.load();
    } catch (error) {
      if (!(error instanceof Unusable)) throw error;
      // Move aside only under the lock, and only the exact bytes judged unusable:
      // a writer may have replaced the file meanwhile.
      return this.locked(() => this.recover(error));
    }
  }

  /**
   * Read, change in place and write under the cross-process lock. If `change`
   * throws, nothing is written and the error is returned.
   */
  update<R>(change: (value: T) => R): Promise<R> {
    return this.commit((value) => ({ next: value, result: change(value) }));
  }

  /** Like `update`, for a value replaced rather than edited. */
  transform(change: (value: T) => T): Promise<T> {
    return this.commit((value) => {
      const next = change(value);
      return { next, result: next };
    });
  }

  private commit<R>(change: (value: T) => { next: T; result: R }): Promise<R> {
    const task = this.queue.then(() =>
      this.locked(async () => {
        let value: T;
        try {
          value = await this.load();
        } catch (error) {
          if (!(error instanceof Unusable)) throw error;
          value = await this.recover(error);
        }
        const { next, result } = change(value);
        await this.write(next);
        return result;
      }),
    );
    this.queue = task.catch(() => {});
    return task;
  }

  /** Settles when every update queued in this instance has settled. */
  async flush(): Promise<void> {
    await this.queue;
  }

  private async load(): Promise<T> {
    const { maxBytes = 4 * 1024 * 1024 } = this.options;
    let bytes: Buffer;
    try {
      const file = await open(this.path, "r");
      try {
        const info = await file.stat();
        if (!info.isFile()) throw new StorageError(`${this.options.label} is not a regular file`);
        bytes = Buffer.alloc(Math.min(info.size, maxBytes) + 1);
        let count = 0;
        while (count < bytes.length) {
          const { bytesRead } = await file.read(bytes, count, bytes.length - count);
          if (!bytesRead) break;
          count += bytesRead;
        }
        bytes = bytes.subarray(0, count);
      } finally {
        await file.close();
      }
    } catch (error) {
      if (code(error) === "ENOENT") return this.options.empty();
      throw error;
    }
    if (bytes.length > maxBytes) throw new Unusable("corrupt", bytes);
    let data: unknown;
    try {
      data = JSON.parse(bytes.toString("utf8"));
    } catch {
      throw new Unusable("corrupt", bytes);
    }
    if (!data || typeof data !== "object" || Array.isArray(data))
      throw new Unusable("corrupt", bytes);
    const { version, ...body } = data as Record<string, unknown>;
    if (version !== this.options.version) {
      if (typeof version === "number" && Number.isSafeInteger(version))
        throw new Unusable("version", bytes);
      throw new Unusable("corrupt", bytes);
    }
    try {
      return this.options.parse(body);
    } catch {
      throw new Unusable("corrupt", bytes);
    }
  }

  /** Called with the lock held. */
  private async recover(problem: Unusable): Promise<T> {
    if (problem.reason === "version" && this.options.otherVersion === "refuse")
      throw new StorageError(
        `${this.options.label} were saved by another rip4 version; they are left unchanged`,
      );
    let current: Buffer;
    try {
      current = await readFile(this.path);
    } catch (error) {
      if (code(error) === "ENOENT") return this.options.empty();
      throw error;
    }
    // Replaced by a writer since it was judged unusable: use the new document.
    if (!current.equals(problem.bytes)) {
      try {
        return await this.load();
      } catch (error) {
        if (!(error instanceof Unusable)) throw error;
        return this.recover(error);
      }
    }
    const aside = `${this.path}.corrupt-${Date.now()}-${randomUUID().slice(0, 8)}`;
    await rename(this.path, aside);
    this.quarantinedPaths.push(aside);
    for (const listener of this.listeners) listener();
    return this.options.empty();
  }

  private async write(value: T) {
    const { maxBytes = 4 * 1024 * 1024, serialize, indent = 2 } = this.options;
    const body = serialize ? serialize(value) : (value as object);
    const json =
      JSON.stringify({ version: this.options.version, ...body }, null, indent || undefined) + "\n";
    if (Buffer.byteLength(json) > maxBytes)
      throw new StorageError(`${this.options.label} are full`);
    const tmp = join(dirname(this.path), `.${basename(this.path)}.${randomUUID()}.tmp`);
    try {
      const file = await open(tmp, "wx", 0o600);
      try {
        await file.writeFile(json);
        await file.sync();
      } finally {
        await file.close();
      }
      await rename(tmp, this.path);
    } finally {
      await rm(tmp, { force: true });
    }
  }

  private async locked<R>(work: () => Promise<R>): Promise<R> {
    const { lockTimeoutMs = 2500, staleLockMs = 30_000 } = this.options;
    const dir = dirname(this.path);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const lock = `${this.path}.lock`;
    const owner: LockOwner = {
      pid: process.pid,
      host: hostname(),
      created: Date.now(),
      token: randomUUID(),
    };
    const deadline = Date.now() + lockTimeoutMs;
    while (true) {
      try {
        await mkdir(lock, { mode: 0o700 });
        try {
          await writeFile(join(lock, "owner.json"), JSON.stringify(owner), { mode: 0o600 });
        } catch (error) {
          // A recoverer removed the directory before the owner record landed: try again.
          if (code(error) === "ENOENT") continue;
          await rm(lock, { recursive: true, force: true });
          throw error;
        }
        break;
      } catch (error) {
        if (code(error) !== "EEXIST") throw error;
        if (await this.breakStale(lock, staleLockMs)) continue;
        if (Date.now() > deadline)
          throw new BusyError(`${this.options.label} are locked by another rip4 process`);
        await sleep(15);
      }
    }
    try {
      return await work();
    } finally {
      await this.unlock(lock, owner.token);
    }
  }

  private async unlock(lock: string, token: string) {
    // Remove only our own lock: a stale-lock recovery elsewhere may have replaced it.
    const held = await readOwner(lock);
    if (held?.token !== token) return;
    await rm(join(lock, "owner.json"), { force: true });
    await rmdir(lock).catch((error: unknown) => {
      if (code(error) !== "ENOENT") throw error;
    });
  }

  /** True when a stale lock was removed and acquisition should retry at once. */
  private async breakStale(lock: string, staleLockMs: number): Promise<boolean> {
    const held = await readOwner(lock);
    let age: number;
    if (held) age = Date.now() - held.created;
    else {
      // Owner record not written yet (or the owner crashed first): judge by the directory.
      try {
        age = Date.now() - (await stat(lock)).mtimeMs;
      } catch (error) {
        if (code(error) === "ENOENT") return true;
        throw error;
      }
    }
    const dead = held !== undefined && held.host === hostname() && !alive(held.pid);
    if (!dead && age < staleLockMs) return false;
    // One recoverer at a time; its own guard is age-limited for the same reason.
    const guard = `${lock}.recover`;
    try {
      await mkdir(guard, { mode: 0o700 });
    } catch (error) {
      if (code(error) !== "EEXIST") throw error;
      try {
        if (Date.now() - (await stat(guard)).mtimeMs > staleLockMs) await rmdir(guard);
      } catch {
        /* another recoverer finished first */
      }
      return false;
    }
    try {
      const again = await readOwner(lock);
      if (again?.token === held?.token) await rm(lock, { recursive: true, force: true });
    } finally {
      await rmdir(guard).catch(() => {});
    }
    return true;
  }
}

async function readOwner(lock: string): Promise<LockOwner | undefined> {
  try {
    const data = JSON.parse(await readFile(join(lock, "owner.json"), "utf8")) as LockOwner;
    return typeof data?.token === "string" && Number.isSafeInteger(data.pid) ? data : undefined;
  } catch {
    return undefined;
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return code(error) === "EPERM";
  }
}
