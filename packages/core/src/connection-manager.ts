import { StorageNotices } from "./storage-notices.ts";
import { Rip4Error } from "./errors.ts";
import { explainError, type ShellError } from "./operations.ts";
import type { ConnectionSettings } from "@rip4/p4";
import {
  connect,
  connectionFailureStatus,
  type ConnectionPrompts,
  type ConnectionSession,
  type OpenTransport,
} from "./connection.ts";
import { ProfileStore, type Profile, type ProfileInput } from "./profiles.ts";
import { resolveSettings } from "./settings.ts";
import { ShellController, shellSource, type ShellSource } from "./shell.ts";

type Explicit = Partial<Pick<ConnectionSettings, "port" | "user" | "client" | "charset" | "host">>;
type Env = Record<string, string | undefined>;

/** A saved profile, or the connection found in the environment and P4CONFIG (never saved). */
export type ConnectionRow = Profile & { readonly discovered?: true };
/**
 * A question the connection needs answered: trust a fingerprint, a secret
 * (password, OTP) typed without echo, or other text the server asks for.
 */
export interface ConnectionChallenge {
  readonly kind: "trust" | "secret" | "text";
  readonly text: string;
  /** `"yes"` trusts; a secret answers the prompt; undefined refuses or cancels. */
  answer(value?: string): void;
}
export interface ConnectionState {
  readonly rows: readonly ConnectionRow[];
  /** The row whose session is open. */
  readonly current: string | undefined;
  readonly session: ConnectionSession | undefined;
  readonly statuses: Readonly<Record<string, string>>;
  readonly connecting: boolean;
  readonly error: string | undefined;
  /** `error` with its typed code and hint, for a front end that shows them. */
  readonly failure: ShellError | undefined;
  readonly challenge: ConnectionChallenge | undefined;
}
export interface ConnectionManagerOptions {
  readonly store?: ProfileStore;
  readonly shell?: ShellController;
  readonly cwd?: string;
  readonly env?: Env;
  /** Settings given on the command line; they win over a discovered connection's. */
  readonly explicit?: Explicit;
  /**
   * Answers that replace the in-window `challenge` for one kind of question:
   * the desktop approves a TLS fingerprint in a native dialog the window
   * cannot answer, while a password or OTP is still asked as a challenge. A
   * prompt left out is asked as a challenge.
   */
  readonly prompts?: Partial<ConnectionPrompts>;
  /**
   * Wraps the session's shell source before the shell takes it, for example to
   * ask for consent before a review reads local files.
   */
  readonly decorate?: (source: ShellSource, row: ConnectionRow) => ShellSource;
  /**
   * Checks a row's port before anything is resolved or opened and returns the
   * port to use; it throws (with user copy) to refuse the connection. The
   * desktop accepts only network endpoints here.
   */
  readonly checkEndpoint?: (port: string) => string;
  /**
   * The error shown when a session opens signed out on a transport that cannot
   * sign in itself (stock p4). The default names the terminal UI's key; `false`
   * shows none.
   */
  readonly stockLoginHint?: string | false;
  /**
   * Where damaged-file notices go. Several managers (one per desktop window)
   * share one so that each file is told once; the shell's stores are added.
   */
  readonly notices?: StorageNotices;
}
const STOCK_LOGIN_HINT = "Log in with stock p4 for this server, then press Enter to reconnect.";
const cancelled = (error: unknown) => (error as Error | undefined)?.name === "AbortError";
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * The connection lifecycle shared by both front ends: the saved and discovered
 * connections, opening one (with trust and sign-in prompts surfaced as a
 * `challenge` the UI answers), handing it to the `ShellController`, and
 * editing, removing, signing out and closing. A view renders `getSnapshot()`
 * and calls these methods; it holds no session of its own.
 */
export class ConnectionManager {
  readonly shell: ShellController;
  private state: ConnectionState = Object.freeze({
    rows: [],
    current: undefined,
    session: undefined,
    statuses: {},
    connecting: false,
    error: undefined,
    failure: undefined,
    challenge: undefined,
  });
  private readonly listeners = new Set<() => void>();
  private discovered: ConnectionRow | undefined;
  private operation: AbortController | undefined;
  private closed = false;
  constructor(
    private readonly open_: OpenTransport,
    private readonly options: ConnectionManagerOptions = {},
  ) {
    this.shell = options.shell ?? new ShellController();
    this.store = options.store ?? new ProfileStore();
    this.notices = options.notices ?? new StorageNotices([]);
    this.stopNotices = [this.store.storage, ...this.shell.storage].map((document) =>
      this.notices.add(document),
    );
  }
  private readonly stopNotices: (() => void)[];
  /** Damaged local files set aside by the profile store or the shell's stores, each told once. */
  readonly notices: StorageNotices;
  readonly store: ProfileStore;
  getSnapshot = () => this.state;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  private set(values: Partial<ConnectionState>) {
    this.state = Object.freeze({ ...this.state, ...values });
    for (const listener of this.listeners) listener();
  }
  private status(id: string, value: string) {
    this.set({ statuses: { ...this.state.statuses, [id]: value } });
  }
  private resolve(explicit: Explicit) {
    return resolveSettings({
      explicit,
      ...(this.options.cwd ? { cwd: this.options.cwd } : {}),
      ...(this.options.env ? { env: this.options.env } : {}),
    });
  }

  private fail(cause: unknown) {
    const failure = explainError(cause);
    this.set({ error: failure.message, failure });
  }
  /** Re-read saved profiles; the discovered row, if any, stays first. */
  async reload() {
    const saved = await this.store.read();
    this.set({ rows: [...(this.discovered ? [this.discovered] : []), ...saved.profiles] });
    return saved;
  }

  /**
   * Find the environment's connection, read the saved ones and open the one to
   * start with: the command line's, else the last used, else the discovered one.
   * Returns the row it opened.
   */
  async start(): Promise<ConnectionRow | undefined> {
    const explicit = this.options.explicit ?? {};
    const saved = await this.discover();
    const rows = this.state.rows;
    const first =
      (Object.keys(explicit).length ? this.discovered : undefined) ??
      rows.find((row) => row.id === saved.active) ??
      this.discovered;
    if (first && !this.closed) await this.open(first.id);
    return first;
  }

  /**
   * Find the environment's connection and read the saved ones, without opening
   * any (the desktop opens one only when the user picks it).
   */
  async discover() {
    const explicit = this.options.explicit ?? {};
    const resolved = await this.resolve(explicit);
    if (resolved.origins.port !== "default" && resolved.settings.port && resolved.settings.user) {
      const { port, user, client, charset } = resolved.settings;
      this.discovered = {
        id: "discovered",
        name: resolved.configFile ? "P4CONFIG" : "Current Perforce settings",
        port,
        user,
        ...(client ? { client } : {}),
        ...(charset ? { charset } : {}),
        discovered: true,
      };
    } else this.discovered = undefined;
    return await this.reload();
  }

  private ask(kind: ConnectionChallenge["kind"], text: string, signal: AbortSignal) {
    signal.throwIfAborted();
    return new Promise<string | undefined>((resolve, reject) => {
      const done = () => {
        signal.removeEventListener("abort", abort);
        if (this.state.challenge === challenge) this.set({ challenge: undefined });
      };
      const abort = () => {
        done();
        reject(signal.reason);
      };
      const challenge: ConnectionChallenge = {
        kind,
        text,
        answer(value) {
          done();
          resolve(value);
        },
      };
      signal.addEventListener("abort", abort, { once: true });
      this.set({ challenge });
    });
  }
  private readonly prompts: ConnectionPrompts = {
    trust: async ({ port, fingerprint }, signal) =>
      (await this.ask(
        "trust",
        `Verify the fingerprint for ${port} with your administrator:\n${fingerprint}`,
        signal,
      )) === "yes",
    prompt: async (prompt, signal) => {
      const value = await this.ask(prompt.secret ? "secret" : "text", prompt.text.trim(), signal);
      if (value === undefined) throw new DOMException("Login cancelled", "AbortError");
      return value;
    },
  };

  /**
   * Close the current session and open `id`. Resolves when it is open and the
   * shell has taken it, or has failed; a cancelled attempt is not an error.
   */
  async open(id: string, authenticate = true): Promise<ConnectionSession | undefined> {
    const row = this.state.rows.find((item) => item.id === id);
    if (!row || this.operation || this.closed) return undefined;
    const abort = new AbortController();
    this.operation = abort;
    this.set({ error: undefined, failure: undefined, connecting: true });
    let session: ConnectionSession | undefined;
    try {
      const { id: _id, name: _name, discovered, ...fields } = row;
      const check = this.options.checkEndpoint;
      const chosen = discovered ? { ...fields, ...this.options.explicit } : fields;
      // A refused endpoint leaves the open session as it is.
      const explicit = check ? { ...chosen, port: check(chosen.port ?? "") } : chosen;
      await this.shell.close();
      this.set({ session: undefined, current: undefined });
      const { settings } = await this.resolve(explicit);
      if (this.closed || abort.signal.aborted) throw new DOMException("Cancelled", "AbortError");
      const injected = this.options.prompts;
      const prompts: ConnectionPrompts = {
        trust: injected?.trust ?? this.prompts.trust,
        prompt: injected?.prompt ?? this.prompts.prompt,
      };
      session = await connect(this.open_, settings, prompts, {
        signal: abort.signal,
        authenticate,
      });
      if (this.closed || abort.signal.aborted) throw new DOMException("Cancelled", "AbortError");
      const source = shellSource(session, {
        port: settings.port ?? row.port,
        ...(discovered ? {} : { profile: row.id, store: this.store }),
      });
      // The shell takes the session before the row says it is open; if it
      // cannot, or the attempt was cancelled meanwhile, nothing stays open.
      await this.shell.replace(
        this.options.decorate ? this.options.decorate(source, row) : source,
        abort.signal,
      );
      if (this.closed || abort.signal.aborted) throw new DOMException("Cancelled", "AbortError");
      this.set({ session, current: row.id });
      this.status(row.id, session.status);
      if (!discovered) await this.store.select(row.id);
      const hint = this.options.stockLoginHint ?? STOCK_LOGIN_HINT;
      if (session.status === "signed-out" && !session.p4.transport.persistent && hint)
        this.fail(new Rip4Error("not-signed-in", hint));
      return session;
    } catch (cause) {
      if (session && this.state.session !== session) {
        await this.shell.replace().catch(() => {});
        await session.close().catch(() => {});
      }
      const aborted = abort.signal.aborted || cancelled(cause);
      if (!aborted) this.fail(cause);
      this.status(row.id, aborted ? "not connected" : connectionFailureStatus(cause));
      return undefined;
    } finally {
      this.operation = undefined;
      this.set({ connecting: false });
    }
  }
  /** Abort a connection or sign-in attempt, refusing any prompt it is waiting on. */
  cancel() {
    this.operation?.abort();
    this.state.challenge?.answer();
  }
  private async drop() {
    const current = this.state.current;
    await this.shell.close();
    this.set({ session: undefined, current: undefined });
    if (current) this.status(current, "not connected");
  }
  /** Close the open session (and any attempt to open one); the rows stay. */
  async disconnect() {
    this.cancel();
    this.set({ error: undefined, failure: undefined });
    await this.drop();
  }

  /** Save a new profile (no `id`) or edit one; editing the open profile closes its session. */
  async save(input: ProfileInput, id?: string): Promise<Profile> {
    // An edit keeps the approved Swarm binding while the account it was made for stays.
    const before = id ? (await this.store.read()).profiles.find((p) => p.id === id) : undefined;
    const { swarm: _ignored, ...fields } = input;
    const keep =
      before?.swarm &&
      before.swarm.port === input.port.trim() &&
      before.swarm.user === input.user.trim()
        ? { swarm: before.swarm }
        : {};
    const saved = await this.store.save({ ...fields, ...keep }, id);
    if (id && id === this.state.current) await this.drop();
    await this.reload();
    return saved;
  }
  async remove(id: string) {
    if (this.state.current === id) await this.drop();
    await this.store.remove(id);
    await this.reload();
  }
  async logout() {
    const { session, current } = this.state;
    if (!session || !current) return;
    await session.logout();
    this.status(current, session.status);
  }
  /**
   * Sign the open session in again, prompting for the password (and second
   * factor when the server asks for one). `cancel()` or refusing the prompt
   * ends it without an error. Resolves to whether the session is signed in.
   */
  login(): Promise<boolean> {
    return this.signIn(false);
  }
  /** Sign in again, asking for every factor (multi-factor sign-in). */
  mfa(): Promise<boolean> {
    return this.signIn(true);
  }
  private async signIn(mfa: boolean): Promise<boolean> {
    const { session, current } = this.state;
    if (!session || !current || this.operation || this.closed) return false;
    const abort = new AbortController();
    this.operation = abort;
    this.set({ error: undefined, failure: undefined, connecting: true });
    try {
      // Not given `abort.signal`: cancelling refuses the prompt instead, so the
      // session's sign-in settles before another one can start.
      await session.login(undefined, mfa);
      return true;
    } catch (cause) {
      if (!cancelled(cause)) this.fail(cause);
      return false;
    } finally {
      this.operation = undefined;
      if (this.state.session === session) this.status(current, session.status);
      this.set({ connecting: false });
    }
  }
  report(error: unknown) {
    if (cancelled(error)) return;
    this.set({ error: message(error), failure: explainError(error) });
  }
  async close() {
    this.closed = true;
    this.operation?.abort();
    for (const stop of this.stopNotices.splice(0)) stop();
    if (!this.options.notices) this.notices.close();
    await this.shell.close();
  }
}
