import {
  P4,
  P4CommandError,
  P4ConnectionError,
  authIssue,
  installTrust,
  issueAllHostsTicket,
  login,
  loginStatus,
  logout,
  parsePort,
  trustIssue,
  trustedFingerprint,
  type AuthPrompt,
  type CommandArg,
  type ConnectionSettings,
  type Info,
  type Output,
  type RunOptions,
  type TicketStatus,
  type Transport,
} from "@rip4/p4";

import { Rip4Error } from "./errors.ts";

export type OpenTransport = (settings: ConnectionSettings) => Transport;
export interface ConnectionPrompts {
  trust(
    details: { port: string; fingerprint: string },
    signal: AbortSignal,
  ): boolean | Promise<boolean>;
  prompt: AuthPrompt;
}
export class FingerprintChangedError extends Error {
  constructor(
    readonly port: string,
    readonly fingerprint: string,
  ) {
    super(
      `The Perforce fingerprint for ${port} changed to ${fingerprint}. Connection refused. Verify the change with your administrator.`,
    );
    this.name = "FingerprintChangedError";
  }
}
export class TrustDeclinedError extends Error {
  constructor() {
    super("Perforce fingerprint was not approved");
    this.name = "TrustDeclinedError";
  }
}

export class SignedOutError extends Rip4Error {
  constructor() {
    super("not-signed-in", "Signed out of Perforce. Sign in from Connections to continue.");
  }
}

export function connectionFailureStatus(
  error: unknown,
): "not connected" | "unreachable" | "connection failed" {
  if (error instanceof TrustDeclinedError || (error as Error | undefined)?.name === "AbortError")
    return "not connected";
  if (
    !(error instanceof FingerprintChangedError) &&
    ((error instanceof P4CommandError &&
      !trustIssue(error) &&
      error.messages.some((message) => message.generic === 38)) ||
      (error instanceof P4ConnectionError && error.during === "connect"))
  )
    return "unreachable";
  return "connection failed";
}

function awaitSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    void promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

interface Shared {
  root: Transport;
  prompts: ConnectionPrompts;
  lifetime: AbortController;
  ticket: TicketStatus | undefined;
  expiry: number | undefined;
  /** The in-flight sign-in; `mfa` is true when it only runs the second factor. */
  refreshing: { promise: Promise<TicketStatus>; mfa: boolean } | undefined;
  /**
   * Set after a sign-in was declined or failed, or after logout. While set,
   * commands never prompt: they return the server's authentication error.
   * Only an explicit `ConnectionSession.login()` prompts and clears it.
   */
  signedOut: boolean;
}

class SessionTransport implements Transport {
  readonly kind: string;
  readonly persistent: boolean;
  constructor(
    private readonly raw: Transport,
    private readonly shared: Shared,
  ) {
    this.kind = raw.kind;
    this.persistent = raw.persistent;
  }
  with(settings: ConnectionSettings): Transport {
    // A workspace rebind can share ticket state. Identity changes must open a
    // new managed session rather than applying the old account's prompts.
    const { client, cwd, ...identity } = settings;
    if (Object.keys(identity).length)
      throw new Error("Open a new Perforce connection to change account settings");
    return new SessionTransport(
      this.raw.with({
        ...(client !== undefined ? { client } : {}),
        ...(cwd !== undefined ? { cwd } : {}),
      }),
      this.shared,
    );
  }
  close() {
    this.shared.lifetime.abort();
    return this.shared.root.close();
  }

  async *run(
    command: string,
    args: readonly CommandArg[],
    options: RunOptions = {},
  ): AsyncGenerator<Output> {
    options.signal?.throwIfAborted();
    this.shared.lifetime.signal.throwIfAborted();
    const expired = this.shared.expiry !== undefined && Date.now() >= this.shared.expiry;
    if (expired && this.persistent && !this.shared.signedOut)
      await awaitSignal(refresh(this.shared), options.signal);
    let retried = false;
    for (;;) {
      let authenticatedOutput = false;
      let retry: "login" | "mfa" | undefined;
      for await (const output of this.raw.run(command, args, options)) {
        const issue = output.kind === "message" ? authIssue(output) : undefined;
        if (issue === "required" || issue === "expired" || issue === "mfa") {
          setTicket(this.shared);
          if (
            !retried &&
            !authenticatedOutput &&
            this.persistent &&
            !this.shared.signedOut &&
            safeRead(command, args)
          ) {
            retry = issue === "mfa" ? "mfa" : "login";
            break;
          }
        }
        // Never replay after producing an observable response to the caller.
        authenticatedOutput = true;
        yield output;
      }
      if (!retry) return;
      await awaitSignal(refresh(this.shared, retry === "mfa"), options.signal);
      retried = true;
    }
  }
}

function safeRead(command: string, args: readonly CommandArg[]): boolean {
  if (["info", "clients", "changes", "fstat", "files", "opened", "describe"].includes(command))
    return true;
  if (command === "print")
    return args.every((arg) => typeof arg === "string" && !arg.startsWith("-"));
  if (command === "client" || command === "change") return args[0] === "-o";
  return command === "sync" && args.includes("-n");
}

function setTicket(shared: Shared, value?: TicketStatus) {
  shared.ticket = value;
  shared.expiry = value?.expiresIn === undefined ? undefined : Date.now() + value.expiresIn * 1000;
}

function usable(shared: Shared): TicketStatus | undefined {
  const { ticket, expiry } = shared;
  return ticket && !ticket.mfaRequired && (expiry === undefined || expiry > Date.now())
    ? ticket
    : undefined;
}

/**
 * Signs in once for every concurrent caller. A full login also completes the
 * second factor, so it serves an MFA request; an MFA-only sign-in cannot serve
 * a caller that needs a full login, which waits for it and then signs in itself
 * if the ticket is still not usable. `explicit` is a user's sign-in action, the
 * only kind that may prompt after the session was signed out.
 */
function refresh(shared: Shared, mfa = false, explicit = false): Promise<TicketStatus> {
  const current = shared.refreshing;
  if (current && (!current.mfa || mfa)) return current.promise;
  if (current)
    return current.promise.then(
      (status) => usable(shared) ?? status,
      () => (explicit ? refresh(shared, mfa, explicit) : Promise.reject(signedOutError())),
    );
  if (shared.signedOut && !explicit) return Promise.reject(signedOutError());
  const pending = login(new P4(shared.root), {
    prompt: shared.prompts.prompt,
    signal: shared.lifetime.signal,
    mfa,
  });
  const result = pending
    .then(
      (status) => {
        setTicket(shared, status);
        shared.signedOut = false;
        return status;
      },
      (error: unknown) => {
        shared.signedOut = true;
        throw error;
      },
    )
    .finally(() => {
      shared.refreshing = undefined;
    });
  shared.refreshing = { promise: result, mfa };
  return result;
}

function signedOutError() {
  return new SignedOutError();
}

export class ConnectionSession {
  readonly p4: P4;
  readonly warning: string | undefined;
  constructor(
    private readonly shared: Shared,
    readonly info: Info,
    readonly connectionSettings: ConnectionSettings = {},
    /** The trusted primary fingerprint of a TLS server; undefined for cleartext. */
    readonly fingerprint?: string,
  ) {
    this.p4 = new P4(new SessionTransport(shared.root, shared));
    if (!/\/2026\.1\//.test(info.serverVersion))
      this.warning = `Server ${info.serverVersion} is outside the supported P4D 2026.1 release.`;
  }
  get status(): "logged-in" | "expiring" | "signed-out" {
    if (
      !this.shared.ticket ||
      this.shared.ticket.mfaRequired ||
      (this.shared.expiry !== undefined && this.shared.expiry <= Date.now())
    )
      return "signed-out";
    return this.shared.expiry !== undefined && this.shared.expiry - Date.now() < 5 * 60000
      ? "expiring"
      : "logged-in";
  }
  /**
   * Issues a ticket valid from any host for the approved Swarm server at
   * `url`, after the user enters their password, and returns it without
   * storing it: Swarm runs Perforce commands from its own machine, so the
   * host-restricted session ticket is not usable there. The caller holds it
   * in memory only.
   */
  async issueSwarmTicket(url: string, signal: AbortSignal): Promise<string> {
    const issued = await issueAllHostsTicket(new P4(this.shared.root), {
      signal,
      prompt: (prompt, abort) =>
        this.shared.prompts.prompt(
          {
            ...prompt,
            text: `Swarm at ${url} needs a Perforce ticket valid from any host. rip4 asks Perforce for one and keeps it in memory for this session only. ${prompt.text}`,
          },
          abort,
        ),
    });
    signal.throwIfAborted();
    if (issued.user !== this.info.userName)
      throw new Error("Perforce issued a ticket for another account");
    return issued.ticket;
  }
  get ticket() {
    return this.shared.ticket;
  }
  /**
   * True after a declined or failed sign-in, or a logout: commands no longer
   * prompt and background work should pause until `login()` succeeds.
   */
  get needsSignIn(): boolean {
    return this.shared.signedOut;
  }
  /** The user's explicit sign-in: always prompts, and clears `needsSignIn` on success. */
  login(signal?: AbortSignal, mfa = false) {
    return awaitSignal(refresh(this.shared, mfa, true), signal);
  }
  async logout(signal?: AbortSignal): Promise<void> {
    if (this.shared.refreshing)
      await awaitSignal(
        this.shared.refreshing.promise.catch(() => undefined),
        signal,
      );
    await logout(new P4(this.shared.root), signal);
    setTicket(this.shared);
    this.shared.signedOut = true;
  }
  close() {
    return this.p4.close();
  }
}

export async function connect(
  open: OpenTransport,
  settings: ConnectionSettings,
  prompts: ConnectionPrompts,
  options: { signal?: AbortSignal; authenticate?: boolean } = {},
): Promise<ConnectionSession> {
  const signal = options.signal ?? new AbortController().signal;
  const port = settings.port ?? "perforce:1666";
  signal.throwIfAborted();
  let raw = open(settings);
  let unauthenticated = new P4(raw);
  const probe = () => unauthenticated.run("info", [], { signal });
  let fingerprint: string | undefined;
  try {
    try {
      await probe();
    } catch (error) {
      const issue = trustIssue(error);
      if (!issue || !parsePort(port).tls) throw error;
      if (issue.kind === "changed") throw new FingerprintChangedError(port, issue.fingerprint);
      if (
        !(await awaitSignal(
          Promise.resolve(prompts.trust({ port, fingerprint: issue.fingerprint }, signal)),
          signal,
        ))
      )
        throw new TrustDeclinedError();
      signal.throwIfAborted();
      await raw.close();
      raw = open(settings);
      unauthenticated = new P4(raw);
      try {
        await probe();
        throw new Error(
          "Perforce trust changed while waiting for approval; reconnect to verify the endpoint",
        );
      } catch (checkError) {
        const check = trustIssue(checkError);
        if (!check) throw checkError;
        if (check.kind === "changed" || check.fingerprint !== issue.fingerprint)
          throw new FingerprintChangedError(port, check.fingerprint);
      }
      await installTrust(unauthenticated, issue.fingerprint, signal);
      fingerprint = issue.fingerprint;
      await raw.close();
      raw = open(settings);
      unauthenticated = new P4(raw);
      try {
        await probe();
      } catch (verificationError) {
        const mismatch = trustIssue(verificationError);
        if (mismatch?.kind === "changed")
          throw new FingerprintChangedError(port, mismatch.fingerprint);
        throw verificationError;
      }
    }
    const shared: Shared = {
      root: raw,
      lifetime: new AbortController(),
      prompts,
      ticket: undefined,
      expiry: undefined,
      refreshing: undefined,
      signedOut: false,
    };
    const existing = await loginStatus(unauthenticated, signal);
    setTicket(shared, existing);
    if ((!existing || existing.mfaRequired) && options.authenticate !== false && raw.persistent) {
      // Unlike a live session, cancelled initial setup owns the transport and
      // can cancel its own underlying login, not just its wait.
      const abort = () => shared.lifetime.abort(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
      try {
        await awaitSignal(refresh(shared, existing?.mfaRequired, true), signal);
      } finally {
        signal.removeEventListener("abort", abort);
      }
    }
    const info = await unauthenticated.withSignal(signal).info();
    // The fingerprint keys local per-server state; an unreadable trust file never blocks connecting.
    fingerprint ??= await trustedFingerprint(unauthenticated, port, signal).catch(() => undefined);
    signal.throwIfAborted();
    return new ConnectionSession(shared, info, settings, fingerprint);
  } catch (error) {
    await raw.close();
    throw error;
  }
}
