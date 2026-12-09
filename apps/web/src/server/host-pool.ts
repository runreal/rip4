import {
  CliTransport,
  type CommandArg,
  type ConnectionSettings,
  type Output,
  type RunOptions,
  type Transport,
} from "@rip4/p4";
import { compiled, hostCommand, SidecarTransport } from "@rip4/p4-native";

/** Whether this is the compiled `rip4` binary (it never searches PATH for `p4`). */
export const compiledBuild = compiled;

interface Entry {
  owner: SidecarTransport;
  borrowers: Set<(error: Error) => void>;
}
interface LeaseState {
  life: AbortController;
  active: Set<Promise<void>>;
  release: () => void;
}
class Lease implements Transport {
  readonly kind = "p4api-sidecar";
  readonly persistent = true;
  constructor(
    private raw: SidecarTransport,
    private lease: LeaseState,
  ) {}
  with(settings: ConnectionSettings): Transport {
    return new Lease(this.raw.with(settings), this.lease);
  }
  async *run(
    command: string,
    args: readonly CommandArg[],
    options: RunOptions = {},
  ): AsyncGenerator<Output> {
    const lifetime = this.lease.life.signal;
    const signal = options.signal ? AbortSignal.any([lifetime, options.signal]) : lifetime;
    signal.throwIfAborted();
    const done = Promise.withResolvers<void>();
    this.lease.active.add(done.promise);
    try {
      yield* this.raw.run(command, args, { ...options, signal });
    } finally {
      done.resolve();
      this.lease.active.delete(done.promise);
    }
  }
  async close() {
    this.lease.life.abort();
    await Promise.allSettled(this.lease.active);
    this.lease.release();
  }
}
/** Where a window gets its transport: the shared session host, or stock `p4`. */
export interface TransportPool {
  open(settings: ConnectionSettings, onFailure: (error: Error) => void): Transport;
  close(): Promise<void>;
}
/**
 * The fallback when the bundled host cannot start: one stock `p4` process per
 * command. It has no prompts or manual merges: core does not sign in over it
 * (`connect` authenticates only on a persistent transport), so it uses a ticket
 * from an earlier `p4 login`, as the terminal UI's CLI fallback does.
 */
export class CliPool implements TransportPool {
  #closing = false;
  constructor(private readonly executable: string) {}
  open(settings: ConnectionSettings): Transport {
    if (this.#closing) throw new Error("rip4 is stopping");
    return new CliTransport({ executable: this.executable }).with(settings);
  }
  async close() {
    this.#closing = true;
  }
}
/** The command that starts this build's session host: `rip4 host`, or the source entry. */
export const sessionHostCommand = (): string[] => hostCommand();

export class HostPool implements TransportPool {
  readonly #entries = new Map<string, Entry>();
  #closing = false;
  /** `command` starts one session host, for example `["/usr/local/bin/rip4", "host"]`. */
  constructor(private readonly command: readonly string[] = hostCommand()) {}
  open(settings: ConnectionSettings, onFailure: (error: Error) => void): Transport {
    if (this.#closing) throw new Error("rip4 is stopping");
    const key = JSON.stringify(
      Object.entries(settings.env ?? {}).sort(([a], [b]) => a.localeCompare(b)),
    );
    let entry = this.#entries.get(key);
    if (!entry) {
      if (this.#entries.size >= 8) {
        const idle = [...this.#entries].find(([, value]) => value.borrowers.size === 0);
        if (!idle) throw new Error("Too many separate Perforce environments");
        this.#entries.delete(idle[0]);
        idle[1].owner
          .close()
          .catch((error: unknown) => console.error("Session host cleanup:", error));
      }
      const owner = SidecarTransport.open({
        hostCommand: [...this.command],
        ...(settings.env ? { env: settings.env } : {}),
      });
      const borrowers = new Set<(error: Error) => void>();
      owner.subscribeHostFailure((error) => {
        for (const borrower of borrowers) borrower(error);
      });
      entry = { owner, borrowers };
      this.#entries.set(key, entry);
    }
    const { owner, borrowers } = entry;
    const listener = (error: Error) => onFailure(error);
    borrowers.add(listener);
    return new Lease(owner.with(settings), {
      life: new AbortController(),
      active: new Set(),
      release: () => {
        borrowers.delete(listener);
      },
    });
  }
  pids(): number[] {
    return [...this.#entries.values()].flatMap(({ owner }) =>
      owner.hostPid ? [owner.hostPid] : [],
    );
  }
  async close() {
    this.#closing = true;
    await Promise.all([...this.#entries.values()].map(({ owner }) => owner.close()));
    this.#entries.clear();
  }
}
