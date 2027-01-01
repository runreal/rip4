import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { hostCommand as defaultHostCommand } from "./executable.ts";
import {
  connectionCodePage,
  inheritedCharset,
  laneFor,
  systemCodePage,
  UnicodeModes,
  type CodePage,
  type CommandArg,
  type ConnectionSettings,
  type MergeFiles,
  type Output,
  type Prompt,
  type RunOptions,
  type Transport,
} from "@rip4/p4";
import { ANSWER_BYTES, WINDOW, type HostSettings } from "./session-control.ts";
import {
  FrameReader,
  Kind,
  MAX_CONTROL,
  VERSION,
  frame,
  json,
  outputs,
  packArgs,
  parseJson,
  requestError,
  type Frame,
} from "./wire.ts";

export interface SidecarOptions extends ConnectionSettings {
  hostCommand?: string[];
  /** The libp4x to load, for example from an application's own resources folder. */
  libraryPath?: string;
}

/**
 * The host's environment: `env` (the process environment when absent) plus what
 * the host needs to start, which a cleaned `env` does not carry.
 */
export function hostEnvironment(
  env: ConnectionSettings["env"],
  libraryPath?: string,
  electron = process.versions.electron !== undefined,
): NodeJS.ProcessEnv {
  // What the caller names wins over what this process happens to run with.
  const library = libraryPath ?? env?.RIP4_LIBP4X_PATH ?? process.env.RIP4_LIBP4X_PATH;
  return {
    ...(env ?? process.env),
    ...(library ? { RIP4_LIBP4X_PATH: library } : {}),
    // Without it an Electron executable starts the application, not Node.js.
    ...(electron ? { ELECTRON_RUN_AS_NODE: "1" } : {}),
  };
}
/**
 * The host answers a cancel within its own grace period (it retires a worker
 * that does not stop). Failing to answer at all means the host is wedged.
 */
const HOST_CANCEL_DEADLINE_MS = 10_000;
const sameEnv = (a: ConnectionSettings["env"], b: ConnectionSettings["env"]) =>
  a === b ||
  (!!a &&
    !!b &&
    JSON.stringify(Object.entries(a).sort(([x], [y]) => x.localeCompare(y))) ===
      JSON.stringify(Object.entries(b).sort(([x], [y]) => x.localeCompare(y))));
interface Pending {
  queue: Buffer[];
  wake?: (() => void) | undefined;
  terminal: boolean;
  error?: Error;
  controller: AbortController;
  onPrompt: RunOptions["onPrompt"];
  onMerge: RunOptions["onMerge"];
  cancel(reason: unknown): void;
}

/**
 * The host is a console program: on Windows, without `windowsHide`, a parent
 * without a console (a GUI or a detached server) gets a console window flashed
 * for every host.
 */
export const HOST_SPAWN = { stdio: "pipe", windowsHide: true } as const;

class Host {
  readonly child: ChildProcessWithoutNullStreams;
  readonly pending = new Map<number, Pending>();
  readonly ready: Promise<void>;
  failure?: Error;
  private next = 0;
  private accept!: () => void;
  private reject!: (error: Error) => void;
  private handshaken = false;
  private readonly onFailure: (error: Error) => void;

  constructor(command: string[], env: NodeJS.ProcessEnv, onFailure: (error: Error) => void) {
    this.onFailure = onFailure;
    this.ready = new Promise((ok, fail) => {
      this.accept = ok;
      this.reject = fail;
    });
    void this.ready.catch(() => {});
    this.child = spawn(command[0]!, command.slice(1), { ...HOST_SPAWN, env });
    this.child.stderr.pipe(process.stderr, { end: false });
    const timeout = setTimeout(() => this.fail(new Error("rip4 host handshake timed out")), 15_000);
    void this.ready.then(
      () => clearTimeout(timeout),
      () => clearTimeout(timeout),
    );
    const reader = new FrameReader();
    this.child.stdout.on("data", (chunk: Buffer) => {
      try {
        for (const message of reader.push(chunk)) this.receive(message);
      } catch (error) {
        this.fail(error as Error);
      }
    });
    this.child.stdout.on("end", () => {
      try {
        reader.finish();
      } catch (error) {
        this.fail(error as Error);
      }
    });
    this.child.stdin.on("error", (error) => this.fail(error));
    this.child.on("error", (error) => this.fail(error));
    this.child.on("close", (code, signal) =>
      this.fail(new Error(`rip4 session host exited (${signal ?? code})`)),
    );
    const hello = Buffer.alloc(4);
    hello.writeUInt32LE(VERSION);
    this.send(Kind.Hello, 0, hello);
  }
  requestId() {
    if (this.pending.size >= 64) throw new Error("rip4 host request limit reached");
    do {
      this.next = (this.next + 1) >>> 0 || 1;
    } while (this.pending.has(this.next));
    return this.next;
  }
  send(kind: Kind, id: number, body?: Uint8Array) {
    if (!this.failure) this.child.stdin.write(frame(kind, id, body));
  }
  fail(error: Error) {
    if (this.failure) return;
    this.failure = error;
    this.reject(error);
    for (const pending of this.pending.values()) {
      pending.terminal = true;
      pending.controller.abort(error);
      pending.wake?.();
    }
    this.pending.clear();
    this.child.kill("SIGKILL");
    this.onFailure(error);
  }
  private receive({ kind, id, body }: Frame) {
    if (!this.handshaken) {
      if (kind !== Kind.Hello || id !== 0 || body.length !== 4 || body.readUInt32LE() !== VERSION)
        throw new Error("incompatible rip4 host protocol");
      this.handshaken = true;
      this.accept();
      return;
    }
    const pending = this.pending.get(id);
    if (!pending) throw new Error("unexpected rip4 host request id");
    if (kind === Kind.Output) {
      if (!pending.controller.signal.aborted) {
        if (pending.queue.length >= WINDOW) throw new Error("rip4 host exceeded output credit");
        pending.queue.push(body);
      }
    } else if (kind === Kind.Done || kind === Kind.Error) {
      if (kind === Kind.Done && body.length) throw new Error("invalid rip4 host done frame");
      pending.terminal = true;
      if (kind === Kind.Error) pending.error = requestError(body);
      this.pending.delete(id);
    } else if (kind === Kind.Prompt || kind === Kind.Merge) {
      const value = parseJson(body) as Prompt & MergeFiles;
      if (
        !value ||
        (kind === Kind.Prompt
          ? typeof value.text !== "string" || typeof value.secret !== "boolean"
          : [value.base, value.yours, value.theirs, value.result].some(
              (name) => typeof name !== "string",
            ))
      )
        throw new Error("invalid rip4 host prompt");
      if (!pending.controller.signal.aborted) {
        void Promise.resolve()
          .then(async () => {
            const { signal } = pending.controller;
            let reply: string;
            if (kind === Kind.Merge) {
              const { base, yours, theirs, result } = value;
              const decision = pending.onMerge
                ? await pending.onMerge({ base, yours, theirs, result }, signal)
                : "skip";
              if (decision !== "accept" && decision !== "skip")
                throw new Error("invalid manual merge decision");
              reply = decision;
            } else {
              if (!pending.onPrompt) throw new Error("Perforce requires an interactive answer");
              reply = await pending.onPrompt(value, signal);
            }
            const answer = Buffer.from(reply);
            try {
              if (answer.length >= ANSWER_BYTES || answer.includes(0))
                throw new Error("invalid Perforce prompt answer");
              if (!pending.terminal && !pending.controller.signal.aborted)
                this.send(Kind.Answer, id, answer);
            } finally {
              answer.fill(0);
            }
          })
          .catch((error) => {
            if (!pending.terminal) pending.cancel(error);
          });
      }
    } else throw new Error("invalid rip4 host response");
    pending.wake?.();
  }
}

interface Shared {
  command: string[];
  host?: Host;
  failures?: Set<(error: Error) => void>;
  closed: boolean;
  env?: ConnectionSettings["env"];
  libraryPath?: string | undefined;
  /** Whether each server is in Unicode mode. */
  unicode: UnicodeModes;
  /** The charset that P4API finds in its own settings, by server and folder. */
  charsets: Map<string, Promise<string | undefined>>;
}
export class SidecarTransport implements Transport {
  readonly kind = "p4api-sidecar";
  readonly persistent = true;
  private readonly settings: ConnectionSettings;
  private readonly shared: Shared;
  private readonly owner: boolean;
  private constructor(settings: ConnectionSettings, shared: Shared, owner: boolean) {
    this.settings = settings;
    this.shared = shared;
    this.owner = owner;
  }

  static open(options: SidecarOptions = {}): SidecarTransport {
    const { hostCommand, libraryPath, ...settings } = options;
    const command = hostCommand ?? defaultHostCommand();
    return new SidecarTransport(
      settings,
      {
        command,
        closed: false,
        env: settings.env,
        libraryPath,
        unicode: new UnicodeModes(),
        charsets: new Map(),
      },
      true,
    );
  }

  get hostPid(): number | undefined {
    return this.shared.host?.child.pid;
  }

  subscribeHostFailure(listener: (error: Error) => void): () => void {
    const listeners = (this.shared.failures ??= new Set());
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  /**
   * The environment belongs to the host process and is fixed when it starts;
   * a different `env` needs its own `SidecarTransport.open`.
   */
  with(settings: ConnectionSettings): SidecarTransport {
    if ("env" in settings && !sameEnv(settings.env, this.shared.env))
      throw new Error("A different Perforce environment needs its own session host");
    return new SidecarTransport({ ...this.settings, ...settings }, this.shared, false);
  }

  async *run(
    command: string,
    args: readonly CommandArg[],
    options: RunOptions = {},
  ): AsyncGenerator<Output> {
    const { port, charset } = this.settings;
    const cwd = options.cwd ?? this.settings.cwd;
    const lane = options.lane ?? laneFor(command);
    // Asked before the first command: a lane cannot run another one while records wait.
    // `trust` comes before the server says anything.
    const page =
      command === "trust"
        ? undefined
        : await connectionCodePage(charset, () =>
            this.shared.unicode.get(
              port || `cwd:${cwd ?? ""}`,
              // Another account has its own connection, whose lane does not wait for this one.
              JSON.stringify([lane, this.settings.user, this.settings.host, charset]),
              options.signal,
              (signal) => {
                const { client: _client, ...settings } = this.settings;
                return new SidecarTransport(settings, this.shared, false).execute("info", ["-s"], {
                  lane,
                  signal,
                  ...(cwd ? { cwd } : {}),
                });
              },
            ),
          );
    yield* this.execute(command, args, options, page);
  }

  /** The code page that P4API opens local files in and takes settings in: none with a charset. */
  private async localCodePage(settings: HostSettings): Promise<CodePage | undefined> {
    const { port, user, host, cwd, charset } = settings;
    const env = this.shared.env ?? process.env;
    const page = systemCodePage();
    if (
      !page ||
      ![user, host, cwd, env.P4TICKETS, env.P4TRUST, env.P4ENVIRO].some(
        (value) => value && /[^\0-\x7f]/.test(value),
      )
    )
      return undefined;
    let effective = charset;
    if (!effective) {
      const { charsets } = this.shared;
      const key = JSON.stringify([port, cwd]);
      let inherited = charsets.get(key);
      if (!inherited) {
        inherited = inheritedCharset({
          ...(port ? { port } : {}),
          ...(cwd ? { cwd } : {}),
          ...(this.shared.env ? { env: this.shared.env } : {}),
        }).catch(() => undefined);
        charsets.set(key, inherited);
      }
      effective = await inherited;
    }
    return !effective || /^none$/i.test(effective) ? page : undefined;
  }

  private async *execute(
    command: string,
    args: readonly CommandArg[],
    options: RunOptions,
    page?: CodePage,
  ): AsyncGenerator<Output> {
    options.signal?.throwIfAborted();
    if (this.shared.closed) throw new Error("rip4 session transport is closed");
    // Only connection fields cross the wire; the environment went to the host at spawn.
    const settings: HostSettings = {};
    for (const key of [
      "port",
      "user",
      "client",
      "charset",
      "host",
      "cwd",
      "program",
      "programVersion",
    ] as const) {
      const value = key === "cwd" ? (options.cwd ?? this.settings.cwd) : this.settings[key];
      if (value !== undefined) settings[key] = value;
    }
    if (page) settings.codePage = String(page.number);
    const system = await this.localCodePage(settings);
    if (system) settings.systemCodePage = String(system.number);
    const body = json({
      command,
      args: packArgs(args),
      settings,
      lane: options.lane ?? laneFor(command),
      input: options.input,
      progress: options.progress ?? !!options.onProgress,
    });
    if (body.length > MAX_CONTROL) throw new Error("rip4 host command too large");
    const current = this.shared.host;
    const host =
      current && !current.failure
        ? current
        : (this.shared.host = new Host(
            this.shared.command,
            hostEnvironment(this.shared.env, this.shared.libraryPath),
            (error) => {
              if (!this.shared.closed) {
                for (const listener of this.shared.failures ?? []) listener(error);
              }
            },
          ));
    await host.ready;
    options.signal?.throwIfAborted();
    if (host.failure) throw host.failure;
    const id = host.requestId();
    const controller = new AbortController();
    let cancelTimeout: ReturnType<typeof setTimeout> | undefined;
    const pending: Pending = {
      queue: [],
      terminal: false,
      controller,
      onPrompt: options.onPrompt,
      onMerge: options.onMerge,
      cancel(reason) {
        if (controller.signal.aborted) return;
        controller.abort(reason);
        pending.queue.length = 0;
        if (!pending.terminal) {
          host.send(Kind.Cancel, id);
          cancelTimeout = setTimeout(() => {
            if (!pending.terminal)
              host.fail(new Error("rip4 host did not acknowledge cancellation"));
          }, HOST_CANCEL_DEADLINE_MS);
          cancelTimeout.unref();
        }
        pending.wake?.();
      },
    };
    const signalAbort = () => pending.cancel(options.signal?.reason);
    const wait = async () => {
      await new Promise<void>((ok) => {
        pending.wake = ok;
      });
      pending.wake = undefined;
    };
    options.signal?.addEventListener("abort", signalAbort, { once: true });
    host.pending.set(id, pending);
    host.send(Kind.Run, id, body);
    try {
      for (;;) {
        if (controller.signal.aborted) break;
        const batch = pending.queue.shift();
        if (batch) {
          const decode = outputs(batch, page);
          for (;;) {
            let item: IteratorResult<Output>;
            try {
              item = decode.next();
            } catch (error) {
              host.fail(error as Error);
              throw error;
            }
            if (item.done || controller.signal.aborted) break;
            if (item.value.kind === "progress") options.onProgress?.(item.value);
            yield item.value;
          }
          if (!pending.terminal && !controller.signal.aborted) host.send(Kind.Credit, id);
          continue;
        }
        if (pending.terminal) break;
        await wait();
      }
      if (controller.signal.aborted) throw controller.signal.reason;
      if (pending.error) throw pending.error;
    } finally {
      options.signal?.removeEventListener("abort", signalAbort);
      if (!pending.terminal) {
        pending.cancel(new DOMException("Perforce stream was closed", "AbortError"));
        while (!pending.terminal) await wait();
      }
      if (cancelTimeout) clearTimeout(cancelTimeout);
    }
  }

  async close(): Promise<void> {
    if (!this.owner || this.shared.closed) return;
    this.shared.closed = true;
    const host = this.shared.host;
    if (!host || host.failure) return;
    const closed = new Promise<void>((ok) => host.child.once("close", () => ok()));
    host.child.stdin.end();
    const timeout = setTimeout(() => host.child.kill("SIGKILL"), 1000);
    await closed;
    clearTimeout(timeout);
  }
}
