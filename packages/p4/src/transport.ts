// The seam between typed commands and whatever actually talks to the server.
//
// The output model mirrors the public P4API `ClientUser` callback set
// (OutputStat / OutputInfo / Message / OutputText / OutputBinary), which is also
// what `p4 -G` serialises. Any transport that can produce these events can sit
// under the typed layer: the stock CLI, in-process P4API, or a future native
// protocol implementation.

/** One tagged record. Values are strings; see `rawBytes` for non-UTF-8 values. */
export type TaggedRecord = Record<string, string>;

const RAW = Symbol.for("rip4.rawBytes");

/**
 * Perforce values are byte strings (paths on non-Unicode servers need not be
 * UTF-8). Values that are not valid UTF-8 are decoded with replacement
 * characters for display, and their exact bytes are kept here.
 */
export function rawBytes(record: TaggedRecord, key: string): Uint8Array | undefined {
  return (record as { [RAW]?: Map<string, Uint8Array> })[RAW]?.get(key);
}

const strict = new TextDecoder("utf-8", { fatal: true });
const lossy = new TextDecoder("utf-8");

export function setField(record: TaggedRecord, key: string, bytes: Uint8Array): void {
  try {
    record[key] = strict.decode(bytes);
  } catch {
    record[key] = lossy.decode(bytes);
    const holder = record as { [RAW]?: Map<string, Uint8Array> };
    if (!holder[RAW]) Object.defineProperty(holder, RAW, { value: new Map(), enumerable: false });
    holder[RAW]!.set(key, new Uint8Array(bytes));
  }
}

/** Severity levels as defined by the public P4API `Error` class. */
export const Severity = { Empty: 0, Info: 1, Warning: 2, Failed: 3, Fatal: 4 } as const;

export type CommandArg = string | Uint8Array;
export interface Prompt {
  text: string;
  secret: boolean;
}
export interface Progress {
  kind: "progress";
  unit: "files" | "bytes";
  done: number;
  total?: number;
  description: string;
  finished: boolean;
}

export type Output =
  | { kind: "stat"; record: TaggedRecord }
  | { kind: "info"; level: number; text: string }
  | {
      kind: "message";
      severity: number;
      generic: number;
      /** Unique code of the first part (P4API transports only). */
      id?: number;
      /** Every part's unique code when the error has more than one part. */
      ids?: readonly number[];
      text: string;
    }
  | Progress
  | { kind: "text" | "binary"; data: Uint8Array };

/** Local file names of a manual three-way text merge during `resolve`. */
export interface MergeFiles {
  base: string;
  yours: string;
  theirs: string;
  result: string;
}
/** `accept` takes the edited result file; `skip` leaves the file unresolved. */
export type MergeDecision = "accept" | "skip";

/**
 * A persistent transport runs the commands of one server and user on one
 * connection per lane, in order. File transfers and long workspace scans run on
 * the `transfer` lane so the `interactive` lane (listings, diffs, info) is not
 * held behind them.
 */
export type Lane = "interactive" | "transfer";
const TRANSFER_COMMANDS: ReadonlySet<string> = new Set([
  "sync",
  "submit",
  "shelve",
  "unshelve",
  "reconcile",
  "clean",
  "resolve",
]);
/** The default lane of a command; `RunOptions.lane` overrides it. */
export const laneFor = (command: string): Lane =>
  TRANSFER_COMMANDS.has(command) ? "transfer" : "interactive";

export interface RunOptions {
  /** Form passed to commands that take `-i`, as tagged fields (`View0`, `View1`, ...). */
  input?: TaggedRecord;
  /** Working directory for resolving relative paths; defaults to the connection's. */
  cwd?: string;
  signal?: AbortSignal;
  /** A rejected or unanswered prompt cancels the command. CLI does not expose prompts. */
  onPrompt?: (prompt: Prompt, signal: AbortSignal) => string | Promise<string>;
  /**
   * Asked once per file during a `resolve` that needs a manual text merge.
   * Without it such files are skipped. Kept apart from `onPrompt`, so server
   * prompt text can never be taken for a merge request. CLI does not expose it.
   */
  onMerge?: (files: MergeFiles, signal: AbortSignal) => MergeDecision | Promise<MergeDecision>;
  /** Overrides `laneFor(command)` on persistent transports. */
  lane?: Lane;
  /** Enable vendor progress callbacks when supported. */
  progress?: boolean;
  onProgress?: (progress: Progress) => void;
}

export interface ConnectionSettings {
  /** P4PORT, e.g. `ssl:perforce.example.com:1666`. */
  port?: string;
  user?: string;
  client?: string;
  charset?: string;
  host?: string;
  cwd?: string;
  /** Replaces the process environment for the transport (used for test isolation). */
  env?: Record<string, string>;
}

export interface Transport {
  /** Short identifier used in diagnostics and benchmarks, e.g. `cli` or `p4api`. */
  readonly kind: string;
  /** Whether consecutive commands reuse one server connection. */
  readonly persistent: boolean;
  /** A lazy, single-use stream. Breaking iteration cancels unfinished work. */
  run(command: string, args: readonly CommandArg[], options?: RunOptions): AsyncIterable<Output>;
  /** A transport bound to different settings (workspace switch, impersonation). */
  with(settings: ConnectionSettings): Transport;
  close(): Promise<void>;
}

/** The identity this project reports to servers (`prog`), never the stock client's. */
export const PROG_NAME = "rip4";
export const PROG_VERSION = "0.0.1";

export async function collect<T>(stream: AsyncIterable<T>): Promise<T[]> {
  const values: T[] = [];
  for await (const value of stream) values.push(value);
  return values;
}
