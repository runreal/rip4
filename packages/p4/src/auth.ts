import { lookup } from "node:dns/promises";
import { readFile } from "node:fs/promises";
import { P4, P4CommandError, type P4Message } from "./client.ts";
import { Severity, collect, type Output, type Prompt, type RunOptions } from "./transport.ts";
import { parsePort } from "./port.ts";

export type AuthPrompt = (prompt: Prompt, signal: AbortSignal) => string | Promise<string>;
export interface TicketStatus {
  user: string;
  expiresIn?: number;
  authenticatedBy?: string;
  mfaRequired?: boolean;
}
export type AuthIssue = "required" | "expired" | "invalid" | "sso" | "mfa";
export type TrustIssue = { kind: "unknown" | "changed"; fingerprint: string };

const FIRST_TRUST = /^The authenticity of '[^\r\n]+' can't be established,/;
const KEY_CHANGED = /^\*+ WARNING P4PORT IDENTIFICATION HAS CHANGED! \*+/;
const FINGERPRINT = /^(?:[A-F0-9]{2}:){19}[A-F0-9]{2}$/i;

/**
 * The fingerprint problem one message reports. P4API adds a part (3150) to the
 * unknown-key error when the certificate chains to a trusted CA but names another
 * host than P4PORT, and puts it first (observed on 2026.1/3141402: ids
 * [3150, 3120]), so every part counts, not only the first.
 */
function messageTrustIssue(message: P4Message): TrustIssue | undefined {
  if (message.severity < 3 || message.generic !== 38) return;
  const ids = message.ids ?? (message.id !== undefined ? [message.id] : undefined);
  const changed = ids ? ids.includes(3121) : KEY_CHANGED.test(message.text);
  const unknown = ids ? ids.includes(3120) : FIRST_TRUST.test(message.text);
  const kind = changed ? "changed" : unknown ? "unknown" : undefined;
  const fingerprint = message.text.split(/\r?\n/).filter((line) => FINGERPRINT.test(line.trim()));
  if (kind && fingerprint.length === 1)
    return { kind, fingerprint: fingerprint[0]!.trim().toUpperCase() };
}

export function trustIssue(error: unknown): TrustIssue | undefined {
  if (!(error instanceof P4CommandError)) return;
  for (const message of error.messages) {
    const issue = messageTrustIssue(message);
    if (issue) return issue;
  }
}

/** The plain text a command printed. A long text arrives in parts that can end anywhere. */
function printed(outputs: readonly Output[]): string {
  const decoder = new TextDecoder();
  let text = "";
  for (const output of outputs)
    if (output.kind === "text") text += decoder.decode(output.data, { stream: true });
  return text + decoder.decode();
}

/** These native identifiers are observed on 2026.1/3141402. The CLI does not
 * expose identifiers in -G; only match complete observed diagnostics. */
export function authIssue(message: P4Message): AuthIssue | undefined {
  if (message.severity < 3) return;
  if (message.id !== undefined) {
    if (message.id === 7189 || message.id === 7486) return "required";
    if (message.id === 7206) return "invalid";
    if (message.id === 7480) return "expired";
    if (message.id === 8059) return "mfa";
    return;
  }
  switch (message.text) {
    case "Perforce password (P4PASSWD) invalid or unset.":
      return message.generic === 36 ? "required" : undefined;
    case "Your session was logged out, please login again.":
      return message.generic === 4 ? "required" : undefined;
    case "Your session has expired, please login again.":
      return message.generic === 4 ? "expired" : undefined;
    case "Password invalid.":
      return message.generic === 4 ? "invalid" : undefined;
    case "rip4: Perforce SSO requires your usual Perforce login tool.":
      return "sso";
    case "Multi factor authentication required! Run 'p4 login2'.":
      return message.generic === 36 ? "mfa" : undefined;
  }
}

function ticket(record: Record<string, string> | undefined): TicketStatus {
  if (!record?.User)
    throw new Error("Perforce login did not report a ticket; use your usual Perforce login tool");
  const text = record.TicketExpiration;
  const expiresIn = text && /^-?\d+$/.test(text) ? Number(text) : undefined;
  return {
    user: record.User,
    ...(expiresIn !== undefined && expiresIn >= 0 ? { expiresIn } : {}),
    ...(record.AuthedBy ? { authenticatedBy: record.AuthedBy } : {}),
    ...(record["2FA"] === "required" ? { mfaRequired: true } : {}),
  };
}
export async function loginStatus(p4: P4, signal?: AbortSignal): Promise<TicketStatus | undefined> {
  try {
    const outcome = await p4.run("login", ["-s"], signal ? { signal } : {});
    const record = outcome.records[0];
    if (record) return ticket(record);
    // Passwordless legacy servers may report an informational login status.
    const who = outcome.info.map((line) => /^User (.+) logged in\.$/.exec(line)).find(Boolean);
    return who?.[1] ? { user: who[1] } : undefined;
  } catch (error) {
    if (
      error instanceof P4CommandError &&
      error.messages.some((m) => ["required", "expired"].includes(authIssue(m) ?? ""))
    )
      return;
    throw error;
  }
}
export async function login(
  p4: P4,
  options: { prompt: AuthPrompt; signal?: AbortSignal; mfa?: boolean },
): Promise<TicketStatus> {
  const run: RunOptions = {
    ...(options.signal ? { signal: options.signal } : {}),
    onPrompt: options.prompt,
  };
  if (!p4.transport.persistent)
    throw new Error("Log in with stock p4 using this server, user and ticket file, then reconnect");
  if (options.mfa) {
    await p4.run("login2", [], run);
    const status = await loginStatus(p4, options.signal);
    if (!status || status.mfaRequired)
      throw new Error(
        "Perforce MFA did not validate this ticket; use your usual Perforce login tool",
      );
    return status;
  }
  let issued: TicketStatus;
  try {
    const outcome = await p4.run("login", [], run);
    issued = ticket(outcome.records[0]);
  } catch (error) {
    if (error instanceof P4CommandError && error.messages.some((m) => authIssue(m) === "mfa"))
      return login(p4, { ...options, mfa: true });
    throw error;
  }
  return issued.mfaRequired ? login(p4, { ...options, mfa: true }) : issued;
}
/**
 * Issues a ticket valid from any host and returns it without storing it
 * (`login -a -p`), for a service such as Swarm that runs commands as the user
 * from another machine. Observed on p4d 2026.1/3141402 through the session
 * host: one "Enter password: " prompt, then an info line holding the 32-digit
 * uppercase hexadecimal ticket and a User/TicketExpiration record; the ticket
 * file is not written. A wrong password fails with id 7206 "Password invalid.".
 * The stock CLI transport cannot answer the prompt, so this needs the host.
 */
export async function issueAllHostsTicket(
  p4: P4,
  options: { prompt: AuthPrompt; signal?: AbortSignal },
): Promise<{ ticket: string; user: string; expiresIn?: number }> {
  if (!p4.transport.persistent)
    throw new Error("Issuing a ticket for another service needs the Perforce session host");
  const outcome = await p4.run("login", ["-a", "-p"], {
    ...(options.signal ? { signal: options.signal } : {}),
    onPrompt: options.prompt,
  });
  const tickets = outcome.info
    .map((line) => line.trim())
    .filter((line) => /^[A-F0-9]{32}$/i.test(line));
  if (tickets.length !== 1) throw new Error("Perforce did not print exactly one ticket");
  const status = ticket(outcome.records[0]);
  return {
    ticket: tickets[0]!,
    user: status.user,
    ...(status.expiresIn !== undefined ? { expiresIn: status.expiresIn } : {}),
  };
}
/**
 * The ticket `p4 login` stored for this account, for a service such as Swarm
 * that signs in with it; undefined when there is none. Perforce writes one
 * `address=user:ticket` line for each server and account, and keys it by the
 * address the server reports in `info`, which can differ from P4PORT, or by
 * `localhost:<auth.id>` when the server has one (`serverCluster` in `info`).
 * As stock p4 2026.1 does, the first line that matches wins and case is ignored
 * in the address.
 *
 * Only the given addresses match. What `info` reports is the server's own claim:
 * a caller that sends the ticket elsewhere must not pass on the claim of a server
 * that the user did not choose, or that server could name any other.
 */
export async function storedTicket(options: {
  /** `env.P4TICKETS` of the resolved settings. */
  ticketsFile: string;
  /** Addresses of the server, preferred first; a transport prefix is ignored. */
  addresses: readonly string[];
  user: string;
}): Promise<string | undefined> {
  let text: string;
  try {
    text = await readFile(options.ticketsFile, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  const tickets = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const match = /^([^=]+)=(.+):([A-Fa-f0-9]{32})$/.exec(line);
    const address = match?.[1]!.toLowerCase();
    if (match?.[2] === options.user && !tickets.has(address!)) tickets.set(address!, match[3]!);
  }
  for (const address of options.addresses) {
    const found = tickets.get(parsePort(address).address.toLowerCase());
    if (found !== undefined) return found;
  }
  return undefined;
}
export async function logout(p4: P4, signal?: AbortSignal): Promise<void> {
  await p4.run("logout", [], signal ? { signal } : {});
}
/**
 * Saves this fingerprint, and no other, for the server (`trust -i`). Perforce
 * does not compare it with the server's key; the next connection does.
 *
 * Observed on 2026.1/3141402 over both transports: for a certificate that chains
 * to a trusted CA but names another host, `trust -i` reports the unknown key as a
 * failure, then saves the fingerprint and prints "Added trust for P4PORT ...".
 * For a self-signed one the same notice is plain text. A failed save prints its
 * own error and no "Added trust". Only the unknown-key notice of a confirmed save
 * is therefore not a failure, and a save that is not confirmed is one.
 */
export async function installTrust(
  p4: P4,
  fingerprint: string,
  signal?: AbortSignal,
): Promise<void> {
  if (!FINGERPRINT.test(fingerprint)) throw new Error("Invalid Perforce fingerprint");
  // Perforce owns the standard trust file. Never force/auto-accept or replace.
  const args = ["-i", fingerprint.toUpperCase()];
  const outputs = await collect(p4.outputs("trust", args, signal ? { signal } : {}));
  const saved = /^Added trust for P4PORT /m.test(printed(outputs));
  const failures: P4Message[] = [];
  for (const output of outputs) {
    if (output.kind !== "message" || output.severity < Severity.Failed) continue;
    const { kind: _kind, ...message } = output;
    if (!saved || messageTrustIssue(message)?.kind !== "unknown") failures.push(message);
  }
  if (failures.length) throw new P4CommandError("trust", args, failures);
  if (!saved) throw new Error("Perforce did not confirm that it saved the fingerprint");
}

/** One spelling per IPv6 address; Perforce shortens them as this does. */
function canonicalHost(host: string): string {
  const url = host.includes(":") ? `http://[${host}]` : undefined;
  return url && URL.canParse(url) ? new URL(url).hostname : host.toLowerCase();
}

/** `host:port` with the host in one spelling; a port without a host is on this machine. */
function splitAddress(address: string): { host: string; port: string } | undefined {
  const [, host, port] = /^(?:(.*):)?(\d+)$/.exec(address) ?? [];
  if (!port) return;
  return { host: host?.replace(/^\[(.+)\]$/, "$1") || "localhost", port };
}

/** The addresses of a name; none when it has none. The system's lookup cannot be cancelled. */
async function resolveHost(
  host: string,
  family: 0 | 4 | 6,
  signal?: AbortSignal,
): Promise<string[]> {
  signal?.throwIfAborted();
  const found = lookup(host, { all: true, family }).then(
    (addresses) => addresses.map(({ address }) => address),
    () => [],
  );
  if (!signal) return found;
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    void found.then(resolve).finally(() => signal.removeEventListener("abort", abort));
  });
}

/**
 * The primary fingerprint the client trusts for a TLS port, read with
 * `p4 trust -l`. Observed on p4 2026.1 over both transports: text lines of
 * `<address> <fingerprint>`; replacement fingerprints are listed only with `-r`.
 *
 * Perforce keys an entry by the IP address it connected to: for
 * `ssl:localhost:1666` that is `127.0.0.1:1666` or, with `ssl6:`, `[::1]:1666`,
 * and a port without a host is a loopback address. Only when a trusted CA signed
 * the certificate for that name does it add an entry for the name. It does not
 * report which address it used, so a name is looked up as P4API does, with the
 * system's resolver.
 *
 * Undefined for a cleartext port, when no entry matches, and when the addresses
 * of a name have different fingerprints, since either could be the server's.
 */
export async function trustedFingerprint(
  p4: P4,
  port: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const parsed = parsePort(port);
  const target = splitAddress(parsed.address);
  if (!parsed.tls || !target) return;
  const outcome = await p4.run("trust", ["-l"], signal ? { signal } : {});
  const trusted = new Map<string, string>();
  for (const line of [...outcome.info, printed(outcome.outputs)].join("\n").split(/\r?\n/)) {
    const [key, fingerprint, ...rest] = line.trim().split(/\s+/);
    const entry = key ? splitAddress(key) : undefined;
    if (!entry || rest.length || !fingerprint || !FINGERPRINT.test(fingerprint)) continue;
    if (entry.port !== target.port) continue;
    const host = canonicalHost(entry.host);
    if (!trusted.has(host)) trusted.set(host, fingerprint.toUpperCase());
  }
  const exact = trusted.get(canonicalHost(target.host));
  if (exact || !trusted.size) return exact;

  const family = parsed.family === "4" ? 4 : parsed.family === "6" ? 6 : 0;
  const found = new Set<string>();
  for (const address of await resolveHost(target.host, family, signal)) {
    const fingerprint = trusted.get(canonicalHost(address));
    if (fingerprint) found.add(fingerprint);
  }
  return found.size === 1 ? [...found][0] : undefined;
}
