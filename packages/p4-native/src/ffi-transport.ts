import { DynamicLibrary, exportArrayBufferView, getRawPointer, toArrayBuffer } from "node:ffi";
import { existsSync } from "node:fs";
import { compiled, defaultLibraryPath } from "./executable.ts";
import {
  PROG_NAME,
  PROG_VERSION,
  type CommandArg,
  type MergeFiles,
  type Prompt,
  type TaggedRecord,
} from "@rip4/p4";
import { formatForm } from "./form.ts";
import type { HostSettings } from "./session-control.ts";

const ABI_VERSION = 6;
const NULL_PTR = 0n;
/** `p4x_run` return codes (p4x.h). */
export const RunStatus = {
  Complete: 0,
  Disconnected: 1,
  Cancelled: 2,
  Oversize: 3,
  Stopped: 4,
} as const;
export type RunStatus = (typeof RunStatus)[keyof typeof RunStatus];

const PROMPT_MERGE = 1;
/** What a native prompt callback asks for: input text, or a manual merge decision. */
export type NativePrompt = ({ kind: "text" } & Prompt) | { kind: "merge"; files: MergeFiles };
const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** A callback's `"pointer"` argument: node:ffi passes it as a bigint address. */
function pointerArg(value: unknown): bigint {
  if (typeof value !== "bigint") throw new TypeError(`expected a pointer, got ${typeof value}`);
  return value;
}

export { defaultLibraryPath } from "./executable.ts";

const SYMBOLS = {
  p4x_abi_version: { arguments: [], return: "uint32" },
  p4x_connect: {
    arguments: ["pointer", "uint64", "pointer", "pointer", "uint64"],
    return: "pointer",
  },
  p4x_set_client: { arguments: ["pointer", "pointer"], return: "void" },
  p4x_set_cwd: { arguments: ["pointer", "pointer"], return: "void" },
  p4x_run: {
    arguments: [
      "pointer",
      "pointer",
      "pointer",
      "uint64",
      "pointer",
      "uint64",
      "pointer",
      "pointer",
      "pointer",
      "int32",
    ],
    return: "int32",
  },
  p4x_disconnect: { arguments: ["pointer"], return: "int32" },
} as const;

export function probeLibrary(): number {
  const { lib, symbols } = load(defaultLibraryPath());
  try {
    return symbols.p4x_abi_version();
  } finally {
    lib.close();
  }
}

function load(path: string) {
  if (!existsSync(path))
    throw new Error(
      compiled
        ? `libp4x is missing at ${path}; restore it from the matching rip4 bundle`
        : `libp4x not built at ${path}; run: vp run native:build`,
    );
  const lib = new DynamicLibrary(path);
  try {
    const symbols = lib.getFunctions(SYMBOLS);
    const actual = symbols.p4x_abi_version();
    if (actual !== ABI_VERSION) {
      throw new Error(`libp4x ABI ${actual}, expected ${ABI_VERSION}; install the matching shim`);
    }
    return { lib, symbols };
  } catch (error) {
    lib.close();
    throw error;
  }
}

/** NUL-separated list; always at least one byte so the pointer is valid. */
function packed(items: readonly CommandArg[]): Uint8Array {
  const words = items.map((item) => (typeof item === "string" ? encoder.encode(item) : item));
  const data = new Uint8Array(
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

const cstring = (text: string) => packed([text]);

/** Keep ArrayBufferViews reachable across synchronous FFI calls taking raw pointers. */
function keepAlive(views: readonly (ArrayBufferView | undefined)[]): number {
  let bytes = 0;
  for (const view of views) if (view) bytes += view.byteLength;
  return bytes;
}

export class FfiConnection {
  private handle: bigint = NULL_PTR;
  private bound: { client?: string; cwd?: string } = {};
  private readonly loaded = load(defaultLibraryPath());
  private get library() {
    return this.loaded.lib;
  }
  private get symbols() {
    return this.loaded.symbols;
  }

  private context:
    | {
        output(bytes: Uint8Array): boolean;
        prompt(value: NativePrompt): Uint8Array | undefined;
        failure: unknown;
      }
    | undefined;
  private readonly out: bigint;
  private readonly ask: bigint;

  constructor() {
    this.out = this.library.registerCallback(
      { arguments: ["pointer", "uint64"], return: "int32" },
      (data, len) => {
        try {
          const size = Number(len);
          const bytes = size
            ? new Uint8Array(toArrayBuffer(pointerArg(data), size))
            : new Uint8Array(0);
          return this.context!.output(bytes) ? 1 : 0;
        } catch (error) {
          this.context!.failure = error;
          return 0;
        }
      },
    );
    this.ask = this.library.registerCallback(
      {
        arguments: ["int32", "pointer", "uint64", "int32", "pointer", "uint64"],
        return: "int32",
      },
      (kind, data, len, secret, dest, capacity) => {
        try {
          const size = Number(len);
          const text = size
            ? decoder.decode(new Uint8Array(toArrayBuffer(pointerArg(data), size)))
            : "";
          let request: NativePrompt;
          if (kind === PROMPT_MERGE) {
            const [base, yours, theirs, result] = text.split("\n");
            if (!base || !yours || !theirs || !result) return -1;
            request = { kind: "merge", files: { base, yours, theirs, result } };
          } else request = { kind: "text", text, secret: !!secret };
          const answer = this.context!.prompt(request);
          if (!answer || answer.length >= Number(capacity)) return -1;
          if (answer.length > 0) exportArrayBufferView(answer, pointerArg(dest), answer.length);
          const length = answer.length;
          answer.fill(0);
          return length;
        } catch (error) {
          this.context!.failure = error;
          return -1;
        }
      },
    );
  }

  /** Whether a server connection is open (the next `run` does not connect). */
  get connected(): boolean {
    return this.handle !== NULL_PTR;
  }

  /**
   * File locations come from this process's environment, which is the host's.
   * `cancel` (index 0) stops a connect that waits on the server.
   */
  connect(options: HostSettings, cancel?: Int32Array, env: NodeJS.ProcessEnv = process.env): void {
    if (this.handle !== NULL_PTR) return;
    const { port, user, client, charset, host, cwd } = options;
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
    const bytes = packed(settings);
    const error = new Uint8Array(512);
    const handle = this.symbols.p4x_connect(
      getRawPointer(bytes),
      BigInt(bytes.length),
      cancel ? getRawPointer(cancel) : NULL_PTR,
      getRawPointer(error),
      BigInt(error.length),
    );
    keepAlive([bytes, cancel, error]);
    if (handle === NULL_PTR) {
      const end = error.indexOf(0);
      throw new Error(
        `P4API connect failed: ${decoder.decode(end >= 0 ? error.subarray(0, end) : error)}`,
      );
    }
    this.handle = handle;
    this.bound = { ...(client ? { client } : {}), ...(cwd ? { cwd } : {}) };
  }

  /**
   * `cancel` is a shared 32-bit word (index 0 of the view); setting it to
   * non-zero from any thread stops the command. The shim reads it natively.
   */
  run(
    options: HostSettings,
    command: string,
    args: readonly CommandArg[],
    inputRecord: TaggedRecord | undefined,
    progress: boolean,
    output: (bytes: Uint8Array) => boolean,
    cancel: Int32Array,
    prompt: (value: NativePrompt) => Uint8Array | undefined,
  ): RunStatus {
    try {
      this.connect(options, cancel);
    } catch (error) {
      if (Atomics.load(cancel, 0) !== 0) return RunStatus.Cancelled;
      throw error;
    }
    const { symbols, bound } = this;
    const handle = this.handle;
    const { client, cwd } = options;
    if (client && client !== bound.client) {
      const clientBytes = cstring(client);
      symbols.p4x_set_client(handle, getRawPointer(clientBytes));
      keepAlive([clientBytes]);
      bound.client = client;
    }
    if (cwd && cwd !== bound.cwd) {
      const cwdBytes = cstring(cwd);
      symbols.p4x_set_cwd(handle, getRawPointer(cwdBytes));
      keepAlive([cwdBytes]);
      bound.cwd = cwd;
    }
    const commandBytes = cstring(command);
    const packedArgs = packed(args);
    const input = inputRecord ? encoder.encode(formatForm(inputRecord)) : undefined;
    const context = { output, prompt, failure: undefined as unknown };
    this.context = context;
    try {
      const status = symbols.p4x_run(
        handle,
        getRawPointer(commandBytes),
        getRawPointer(packedArgs),
        BigInt(args.length ? packedArgs.length : 0),
        input?.length ? getRawPointer(input) : NULL_PTR,
        BigInt(input?.length ?? 0),
        getRawPointer(cancel),
        this.out,
        this.ask,
        progress ? 1 : 0,
      ) as RunStatus;
      if (context.failure) throw context.failure;
      return status;
    } finally {
      keepAlive([commandBytes, packedArgs, input, cancel]);
      this.context = undefined;
    }
  }

  reset(): void {
    if (this.handle !== NULL_PTR) this.symbols.p4x_disconnect(this.handle);
    this.handle = NULL_PTR;
  }
  close(): void {
    this.reset();
    this.library.unregisterCallback(this.out);
    this.library.unregisterCallback(this.ask);
    this.library.close();
  }
}
