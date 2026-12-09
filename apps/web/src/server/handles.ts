import { randomUUID } from "node:crypto";

/**
 * Opaque tokens for one kind of row. Each token stands for a stable key from core
 * (profile id, client name, change key, file key, operation id), so a snapshot that
 * replaces its array (a progress tick, a refresh) keeps every token valid. A table
 * forgets its tokens only when its scope changes (another connection, workspace or
 * review), and holds at most `limit`, dropping the oldest first.
 */
export class Handles {
  #scope: unknown;
  readonly #byKey = new Map<string, string>();
  readonly #byToken = new Map<string, string>();
  constructor(private readonly limit = 4096) {}
  scope(value: unknown) {
    if (Object.is(this.#scope, value)) return;
    this.#scope = value;
    this.#byKey.clear();
    this.#byToken.clear();
  }
  id(key: string): string {
    const known = this.#byKey.get(key);
    if (known) return known;
    if (this.#byKey.size >= this.limit) {
      const [oldKey, oldToken] = this.#byKey.entries().next().value!;
      this.#byKey.delete(oldKey);
      this.#byToken.delete(oldToken);
    }
    const token = randomUUID();
    this.#byKey.set(key, token);
    this.#byToken.set(token, key);
    return token;
  }
  key(token: string): string {
    const value = this.#byToken.get(token);
    if (value === undefined) throw new Error("Unknown or expired handle");
    return value;
  }
  /** The row a token stands for, or an error when that row has left the list. */
  find<T>(token: string, rows: readonly T[], keyOf: (row: T) => string): T {
    const key = this.key(token);
    const row = rows.find((item) => keyOf(item) === key);
    if (row === undefined) throw new Error("Unknown or expired handle");
    return row;
  }
}

/** Shortens a value before it is sent to the renderer. */
export const brief = (value: unknown) => String(value ?? "").slice(0, 512);
