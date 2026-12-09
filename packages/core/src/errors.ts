/**
 * Typed errors for core. The message stays human copy; callers branch on
 * `code`, never on the English text.
 */
export type ErrorCode =
  /** A preview, plan or selection no longer matches the server or workspace. */
  | "plan-stale"
  /** Another operation, process or lock holds the resource. */
  | "busy"
  /** The account is signed out, or the ticket is missing, expired or invalid. */
  | "not-signed-in"
  /** Perforce protections refused the operation (generic EV_PROTECT). */
  | "permission"
  /** Files must be synced or resolved against newer revisions first. */
  | "out-of-date"
  /** Merges are pending; resolve before retrying. */
  | "needs-resolve"
  /** The server could not be reached or the connection dropped. */
  | "network"
  /** The server refused the command for another reason. */
  | "refused"
  /** Local rip4 storage is unreadable, from a newer version, or full. */
  | "storage"
  | "unknown";

export class Rip4Error extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = new.target.name;
  }
}

/** A plan or selection went stale between preview and execution. Make a new one. */
export class PlanStaleError extends Rip4Error {
  constructor(message: string, options?: ErrorOptions) {
    super("plan-stale", message, options);
  }
}

/** Something else holds the resource; retry once it finishes. */
export class BusyError extends Rip4Error {
  constructor(message: string, options?: ErrorOptions) {
    super("busy", message, options);
  }
}

/** Local storage cannot be used as it is (unsupported version, over its limit). */
export class StorageError extends Rip4Error {
  constructor(message: string, options?: ErrorOptions) {
    super("storage", message, options);
  }
}
