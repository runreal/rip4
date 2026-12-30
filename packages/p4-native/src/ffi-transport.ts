// libp4x through ffi-rs. ffi-rs works on every Node.js and Electron runtime that
// loads N-API addons (`node:ffi` needs Node 26), but it has no raw pointers into
// JavaScript memory and no callbacks from other threads, so this uses the polled
// half of the ABI only (p4x_connect_*, p4x_exec_*).
import { existsSync } from "node:fs";
import { DataType, close, define, isNullPointer, open, type JsExternal } from "ffi-rs";
import { compiled, defaultLibraryPath } from "./executable.ts";
import {
  PROG_NAME,
  PROG_VERSION,
  decodeText,
  encodeArgument,
  windowsCodePage,
  type CodePage,
  type CommandArg,
  type MergeFiles,
  type Prompt,
  type TaggedRecord,
} from "@rip4/p4";
import { encodeForm } from "./form.ts";
import type { HostSettings } from "./session-control.ts";

const ABI_VERSION = 7;
/** `p4x_run` and `p4x_exec_*` status codes (p4x.h). */
export const RunStatus = {
  Complete: 0,
  Disconnected: 1,
  Cancelled: 2,
  Oversize: 3,
  Stopped: 4,
} as const;
export type RunStatus = (typeof RunStatus)[keyof typeof RunStatus];
export type NativePrompt = ({ kind: "text" } & Prompt) | { kind: "merge"; files: MergeFiles };

/** `p4x_connect_poll` and `p4x_exec_poll` codes (p4x.h). */
const CONNECT_READY = 1;
const Event = {
  None: 0,
  Output: 1,
  Prompt: 2,
  Merge: 3,
  Done: 4,
  BufferTooSmall: 5,
} as const;
const EVENT_META = 8;
/** The reused poll buffer. Most events are about 64 KiB; a larger one gets its own buffer. */
const POLL_BYTES = 256 * 1024;
/** The bound of one event (p4x.h). */
const MAX_EVENT = 16 * 1024 * 1024;
/** How long one native wait lasts, and so how late a cancel can be noticed. */
const POLL_MS = 25;

/** ffi-rs keeps its open libraries by name, in one table for the whole process. */
const LIBRARY = "rip4_p4x";
const { External, I32, U32, U64, U8Array, Void } = DataType;
const signature = <const R extends DataType>(retType: R, ...paramsType: DataType[]) => ({
  library: LIBRARY,
  retType,
  paramsType,
});
const symbols = define({
  p4x_abi_version: signature(U32),
  p4x_set_client: signature(Void, External, U8Array),
  p4x_set_cwd: signature(Void, External, U8Array),
  p4x_disconnect: signature(I32, External),
  p4x_connect_start: signature(External, U8Array, U64),
  p4x_connect_poll: signature(I32, External, U32),
  p4x_connect_cancel: signature(Void, External),
  p4x_connect_finish: signature(External, External, U8Array, U64),
  p4x_exec_start: signature(External, External, U8Array, U8Array, U64, U8Array, U64, I32),
  p4x_exec_poll: signature(I32, External, U32, U8Array, U64, U8Array),
  p4x_exec_answer: signature(I32, External, U8Array, I32),
  p4x_exec_cancel: signature(Void, External),
  p4x_exec_finish: signature(I32, External),
});

function openLibrary(path: string): number {
  if (!existsSync(path))
    throw new Error(
      compiled
        ? `libp4x is missing at ${path}; restore it from the matching rip4 bundle`
        : `libp4x not built at ${path}; run: vp run native:build`,
    );
  open({ library: LIBRARY, path });
  try {
    const actual = symbols.p4x_abi_version([]);
    if (actual !== ABI_VERSION)
      throw new Error(`libp4x ABI ${actual}, expected ${ABI_VERSION}; install the matching shim`);
    return actual;
  } catch (error) {
    close(LIBRARY);
    throw error;
  }
}

export function probeLibrary(): number {
  const version = openLibrary(defaultLibraryPath());
  close(LIBRARY);
  return version;
}

/**
 * Opens libp4x for this thread and every worker started afterwards. ffi-rs
 * keeps libraries and the symbols found in them in process-wide tables with no
 * lock (`LIBRARY_MAP` in its lib.rs), and adds a symbol on its first call. So
 * one thread opens the library and calls every function once, while no other
 * thread uses ffi-rs; after that the tables are only read. Nothing closes the
 * library again. Every call here has a NULL handle, which libp4x ignores.
 */
export function preloadLibrary(): void {
  openLibrary(defaultLibraryPath());
  const none = Buffer.alloc(EVENT_META);
  // Empty settings are refused: the way to get a NULL `External`.
  const null_ = symbols.p4x_connect_start([none, 0]);
  symbols.p4x_connect_poll([null_, 0]);
  symbols.p4x_connect_cancel([null_]);
  symbols.p4x_connect_finish([null_, none, 0]);
  symbols.p4x_set_client([null_, none]);
  symbols.p4x_set_cwd([null_, none]);
  symbols.p4x_exec_start([null_, none, none, 0, none, 0, 0]);
  symbols.p4x_exec_poll([null_, 0, none, 0, none]);
  symbols.p4x_exec_answer([null_, none, -1]);
  symbols.p4x_exec_cancel([null_]);
  symbols.p4x_exec_finish([null_]);
  symbols.p4x_disconnect([null_]);
}

/** NUL-separated list; always at least one byte so the pointer is valid. */
function packed(items: readonly CommandArg[], page?: CodePage): Buffer {
  const words = items.map((item) => (typeof item === "string" ? encodeArgument(item, page) : item));
  const data = Buffer.alloc(
    Math.max(
      1,
      words.reduce((total, word) => total + word.length + 1, 0),
    ),
  );
  let at = 0;
  for (const word of words) {
    if (word.includes(0)) throw new Error("P4 arguments cannot contain NUL");
    data.set(word, at);
    at += word.length + 1;
  }
  return data;
}

const pageOf = ({ codePage }: HostSettings) =>
  codePage ? windowsCodePage(Number(codePage)) : undefined;
const cstring = (text: string, page?: CodePage) => packed([text], page);

function readPrompt(kind: number, text: string, secret: boolean): NativePrompt | undefined {
  if (kind === Event.Prompt) return { kind: "text", text, secret };
  const [base, yours, theirs, result] = text.split("\n");
  if (!base || !yours || !theirs || !result) return undefined;
  return { kind: "merge", files: { base, yours, theirs, result } };
}

/**
 * One P4API connection. The process must have called `preloadLibrary` first.
 * Calls block this thread, but never for longer than `POLL_MS` inside native
 * code, except `reset` during a command or connect that P4API will not stop.
 */
export class FfiConnection {
  private handle: JsExternal | undefined;
  private bound: { client?: string; cwd?: string } = {};
  /** The code page that `bound` and the connect settings were sent in. */
  private codePage: string | undefined;
  private readonly buffer = Buffer.alloc(POLL_BYTES);
  private readonly meta = Buffer.alloc(EVENT_META);

  /** Whether a server connection is open (the next `run` does not connect). */
  get connected(): boolean {
    return this.handle !== undefined;
  }

  /** Whether it was opened with a user or file location in another encoding. */
  isStale({ user, host, codePage }: HostSettings, env: NodeJS.ProcessEnv = process.env): boolean {
    return (
      codePage !== this.codePage &&
      [user, host, env.P4TICKETS, env.P4TRUST, env.P4ENVIRO].some(
        (value) => value && /[^\0-\x7f]/.test(value),
      )
    );
  }

  /**
   * File locations come from this process's environment, which is the host's.
   * `cancel` (index 0) stops a connect that waits on the server.
   */
  connect(options: HostSettings, cancel?: Int32Array, env: NodeJS.ProcessEnv = process.env): void {
    if (this.handle) return;
    const { port, user, client, charset, host, cwd } = options;
    const page = pageOf(options);
    const settings: string[] = [`prog=${PROG_NAME}`, `version=${PROG_VERSION}`];
    const add = (key: string, value: string | undefined) =>
      value && settings.push(`${key}=${value}`);
    add("port", port);
    add("user", user);
    add("client", client);
    add("cwd", cwd);
    add("host", host);
    add("charset", charset);
    add("tickets", env.P4TICKETS);
    add("trust", env.P4TRUST);
    add("enviro", env.P4ENVIRO);
    const bytes = packed(settings, page);
    const connecting = symbols.p4x_connect_start([bytes, bytes.length]);
    if (isNullPointer(connecting)) throw new Error("P4API connect failed: no thread could start");
    let cancelled = false;
    while (symbols.p4x_connect_poll([connecting, POLL_MS]) !== CONNECT_READY) {
      if (cancelled || !cancel || Atomics.load(cancel, 0) === 0) continue;
      cancelled = true;
      symbols.p4x_connect_cancel([connecting]);
    }
    const error = Buffer.alloc(512);
    const handle = symbols.p4x_connect_finish([connecting, error, error.length]);
    if (isNullPointer(handle)) {
      const end = error.indexOf(0);
      throw new Error(
        `P4API connect failed: ${decodeText(end >= 0 ? error.subarray(0, end) : error, page)}`,
      );
    }
    this.handle = handle;
    this.codePage = options.codePage;
    this.bound = { ...(client ? { client } : {}), ...(cwd ? { cwd } : {}) };
  }

  /**
   * `cancel` is a shared 32-bit word (index 0 of the view); setting it to
   * non-zero from any thread stops the command. `output` owns the bytes it is
   * given and returns false to stop the command. Without an end after `limitMs`, the
   * command is stopped as if cancelled.
   */
  run(
    options: HostSettings,
    command: string,
    args: readonly CommandArg[],
    inputRecord: TaggedRecord | undefined,
    progress: boolean,
    output: (bytes: Uint8Array<ArrayBuffer>) => boolean,
    cancel: Int32Array,
    prompt: (value: NativePrompt) => Uint8Array | undefined,
    limitMs = Infinity,
  ): RunStatus {
    try {
      this.connect(options, cancel);
    } catch (error) {
      if (Atomics.load(cancel, 0) !== 0) return RunStatus.Cancelled;
      throw error;
    }
    const { bound } = this;
    const handle = this.handle!;
    const { client, cwd } = options;
    const page = pageOf(options);
    if (options.codePage !== this.codePage) {
      this.codePage = options.codePage;
      bound.client = bound.cwd = "";
    }
    if (client && client !== bound.client) {
      symbols.p4x_set_client([handle, cstring(client, page)]);
      bound.client = client;
    }
    if (cwd && cwd !== bound.cwd) {
      symbols.p4x_set_cwd([handle, cstring(cwd, page)]);
      bound.cwd = cwd;
    }
    const packedArgs = packed(args, page);
    const input = inputRecord ? encodeForm(inputRecord, page) : Buffer.alloc(0);
    const exec = symbols.p4x_exec_start([
      handle,
      cstring(command),
      packedArgs,
      args.length ? packedArgs.length : 0,
      input,
      input.length,
      progress ? 1 : 0,
    ]);
    if (isNullPointer(exec)) throw new Error("P4API could not start the command");
    let status: RunStatus;
    try {
      this.pump(exec, output, cancel, prompt, performance.now() + limitMs, page);
    } finally {
      // Also ends the command when a callback threw.
      status = symbols.p4x_exec_finish([exec]) as RunStatus;
    }
    // The command can end before this thread passes a cancel on. It still counts as
    // cancelled, so that the connection is replaced.
    return status === RunStatus.Complete && Atomics.load(cancel, 0) !== 0
      ? RunStatus.Cancelled
      : status;
  }

  /** Delivers events until the command has ended. */
  private pump(
    exec: JsExternal,
    output: (bytes: Uint8Array<ArrayBuffer>) => boolean,
    cancel: Int32Array,
    prompt: (value: NativePrompt) => Uint8Array | undefined,
    deadline: number,
    page: CodePage | undefined,
  ): void {
    const { meta } = this;
    let buffer = this.buffer;
    let cancelled = false;
    const stop = () => {
      if (!cancelled) symbols.p4x_exec_cancel([exec]);
      cancelled = true;
    };
    for (;;) {
      if (Atomics.load(cancel, 0) !== 0 || performance.now() >= deadline) stop();
      const kind = symbols.p4x_exec_poll([exec, POLL_MS, buffer, buffer.length, meta]);
      const length = meta.readUInt32LE(0);
      switch (kind) {
        case Event.None:
          break;
        case Event.Done:
          return;
        case Event.BufferTooSmall:
          if (length > MAX_EVENT) throw new Error("libp4x reported an impossible event size");
          buffer = Buffer.alloc(length);
          break;
        case Event.Output: {
          const bytes = new Uint8Array(buffer.subarray(0, length));
          buffer = this.buffer;
          if (!output(bytes)) stop();
          break;
        }
        case Event.Prompt:
        case Event.Merge: {
          const data = buffer.subarray(0, length);
          // Merge files are local paths, which are never UTF-8 with a code page.
          const text =
            (kind === Event.Merge ? page?.decode(data) : undefined) ?? decodeText(data, page);
          buffer = this.buffer;
          const request = readPrompt(kind, text, meta.readUInt32LE(4) !== 0);
          const answer = request && prompt(request);
          // A cancelled prompt ends the command. Refusing it instead would let the
          // command complete, and its connection would be used again.
          if (Atomics.load(cancel, 0) !== 0) {
            answer?.fill(0);
            stop();
            break;
          }
          // -1 refuses. The shim also refuses an answer that is too long for it.
          const bytes = Buffer.alloc(Math.max(1, answer?.length ?? 0));
          if (answer) bytes.set(answer);
          const accepted = symbols.p4x_exec_answer([exec, bytes, answer ? answer.length : -1]);
          bytes.fill(0);
          answer?.fill(0);
          if (accepted !== 0) symbols.p4x_exec_answer([exec, bytes, -1]);
          break;
        }
        default:
          throw new Error(`libp4x returned an unknown event ${kind}`);
      }
    }
  }

  reset(): void {
    if (this.handle) symbols.p4x_disconnect([this.handle]);
    this.handle = undefined;
  }
}
