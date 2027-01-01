import {
  P4CommandError,
  P4ConnectionError,
  authIssue,
  classifySubmit,
  type P4Message,
  type Progress,
} from "@rip4/p4";
import { Rip4Error, type ErrorCode } from "./errors.ts";

export interface ShellError {
  readonly code: ErrorCode;
  readonly message: string;
  readonly hint: string;
}

const HINTS: Record<ErrorCode, string> = {
  "plan-stale": "Preview again; the server or workspace changed since the last preview.",
  busy: "Wait for the current operation to finish, then retry.",
  "not-signed-in": "Reconnect or sign in from Connections.",
  permission: "Check access with your Perforce administrator.",
  "out-of-date": "Refresh your workspace or sync the affected files before retrying.",
  "needs-resolve": "Resolve the affected files in Perforce before retrying.",
  network: "Check the server and network, then reconnect.",
  refused: "Read the Perforce message above, then retry.",
  storage: "Check the rip4 settings folder; a damaged file was set aside.",
  unknown: "Refresh to retry, or check the Perforce message above.",
};

// P4API generic codes from the pinned SDK's errornum.h.
const EV_NOTYET = 5;
const EV_PROTECT = 6;
const EV_COMM = 38;

/**
 * Classify one server diagnostic. Observed on 2026.1/3141402: a submit that is
 * out of date and one with merges pending both have generic EV_NOTYET and
 * start with id 7210 ("Submit failed"); the native transport reports every
 * part's id, and 7213 / 7212 tell them apart (see `classifySubmit`). The CLI
 * reports no ids, so its text decides.
 */
function classify(message: P4Message): ErrorCode | undefined {
  if (message.severity < 3) return;
  if (authIssue(message)) return "not-signed-in";
  if (message.generic === EV_PROTECT) return "permission";
  if (message.generic === EV_COMM) return "network";
  if (message.generic === EV_NOTYET) {
    const issue = message.id === undefined ? undefined : classifySubmit(message);
    if (issue === "needs-resolve" || issue === "out-of-date") return issue;
    if (
      /\b(merges still pending|must resolve|needs resolve|unresolved files)\b/i.test(message.text)
    )
      return "needs-resolve";
    if (/\b(out of date|must sync|not at head revision)\b/i.test(message.text))
      return "out-of-date";
  }
}

const PRIORITY: readonly ErrorCode[] = [
  "not-signed-in",
  "network",
  "permission",
  "needs-resolve",
  "out-of-date",
];

export function errorCode(error: unknown): ErrorCode {
  if (error instanceof Rip4Error) return error.code;
  if (error instanceof P4CommandError) {
    const found = new Set(error.messages.map(classify));
    return PRIORITY.find((code) => found.has(code)) ?? "refused";
  }
  if (error instanceof P4ConnectionError) return "network";
  // rip4's own failure (not server text): every connection went with the host.
  if (error instanceof Error && error.message.includes("rip4 session host exited"))
    return "network";
  return "unknown";
}

export function explainError(error: unknown): ShellError {
  const message = error instanceof Error ? error.message : String(error);
  const code = errorCode(error);
  return { code, message, hint: HINTS[code] };
}

export interface Operation {
  readonly id: number;
  readonly label: string;
  /** There is no queue: a write that cannot take its lease fails with `BusyError` instead. */
  readonly phase: "running" | "cancelling" | "finished" | "cancelled" | "error";
  readonly progress?: Progress;
  readonly cancellable?: boolean;
  /** A stop was requested while the operation could not be cancelled; it runs to completion. */
  readonly stopRequested?: boolean;
  readonly error?: ShellError;
}
export class Operations {
  private next = 0;
  private readonly controls = new Map<
    number,
    { control: AbortController; settled: Promise<void>; hold(): void }
  >();
  private readonly listeners = new Set<() => void>();
  private snapshot: readonly Operation[] = [];
  getSnapshot = () => this.snapshot;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  private publish(operation: Operation) {
    const next = [operation, ...this.snapshot.filter((item) => item.id !== operation.id)];
    const active = next.filter((op) => op.phase === "running" || op.phase === "cancelling");
    const finished = next
      .filter((op) => op.phase !== "running" && op.phase !== "cancelling")
      .slice(0, 12);
    this.snapshot = Object.freeze([...active, ...finished]);
    for (const listener of this.listeners) listener();
  }
  run<T>(
    label: string,
    task: (
      signal: AbortSignal,
      progress: (value: Progress) => void,
      cancellable: (value: boolean) => void,
    ) => Promise<T>,
    {
      acknowledge = false,
      dynamicCancel = false,
      returnOnAbort = false,
    }: { acknowledge?: boolean; dynamicCancel?: boolean; returnOnAbort?: boolean } = {},
  ) {
    const id = ++this.next;
    const control = new AbortController();
    let row: Operation = {
      id,
      label,
      phase: "running",
      ...(dynamicCancel ? { cancellable: false } : {}),
    };
    this.publish(row);
    const result = Promise.resolve()
      .then(async () => {
        control.signal.throwIfAborted();
        const promise = task(
          control.signal,
          (progress) => {
            if (this.controls.has(id) && !control.signal.aborted)
              this.publish((row = { ...row, progress }));
          },
          (cancellable) => {
            if (this.controls.has(id) && !control.signal.aborted && row.cancellable !== cancellable)
              this.publish((row = { ...row, cancellable }));
          },
        );
        const cancelling = () => this.publish((row = { ...row, phase: "cancelling" }));
        if (acknowledge) {
          if (control.signal.aborted) cancelling();
          else control.signal.addEventListener("abort", cancelling, { once: true });
        }
        const value = await (acknowledge
          ? promise.finally(() => control.signal.removeEventListener("abort", cancelling))
          : new Promise<T>((resolve, reject) => {
              const abort = () => reject(control.signal.reason);
              if (control.signal.aborted) abort();
              else control.signal.addEventListener("abort", abort, { once: true });
              void promise
                .then(resolve, reject)
                .finally(() => control.signal.removeEventListener("abort", abort));
            }));
        if (!returnOnAbort) control.signal.throwIfAborted();
        this.publish({ ...row, phase: control.signal.aborted ? "cancelled" : "finished" });
        return value;
      })
      .catch((error) => {
        this.publish(
          control.signal.aborted
            ? { ...row, phase: "cancelled" }
            : { ...row, phase: "error", error: explainError(error) },
        );
        throw error;
      })
      .finally(() => {
        this.controls.delete(id);
      });
    this.controls.set(id, {
      control,
      settled: result.then(
        () => {},
        () => {},
      ),
      hold: () => {
        if (this.controls.has(id) && !row.stopRequested)
          this.publish((row = { ...row, stopRequested: true }));
      },
    });
    return { id, result };
  }
  cancel(id: number): void {
    if (this.snapshot.find((item) => item.id === id)?.cancellable !== false)
      this.controls.get(id)?.control.abort();
  }
  /**
   * Cancel every operation that may be cancelled now. An operation that cannot be
   * cancelled (a submit in its commit window) is marked `stopRequested` and left to
   * finish; the returned promise settles when all of them have settled.
   */
  cancelAll(): Promise<void> {
    const waiting: Promise<void>[] = [];
    for (const [id, entry] of this.controls) {
      if (this.snapshot.find((item) => item.id === id)?.cancellable === false) {
        entry.hold();
        waiting.push(entry.settled);
      } else entry.control.abort();
    }
    return Promise.all(waiting).then(() => {});
  }
}
