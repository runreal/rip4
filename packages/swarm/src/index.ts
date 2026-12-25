import { Buffer } from "node:buffer";
import { request as httpsRequest } from "node:https";
import { Readable } from "node:stream";
import { rootCertificates } from "node:tls";
import {
  LENIENT,
  STRICT,
  SwarmSchemaError,
  gateVersion,
  parseCommentPage,
  parseCommentWrite,
  parseCreatedReview,
  parseFiles,
  parseGroups,
  parseReviewDetail,
  parseReviewList,
  parseTransition,
  parseTransitions,
  parseVersion,
  parseVote,
  reviewAppendResult,
  supportedSwarm,
  taskState,
  type ParseMode,
  type SwarmComment,
  type SwarmCommentContext,
  type SwarmReview,
  type SwarmTaskState,
  type SwarmVersionGate,
} from "./schema.ts";

export * from "./schema.ts";
const BODY_LIMIT = 4 * 1024 * 1024;
/** Pages of 100 comments read before the client refuses rather than drop the rest. */
const COMMENT_PAGES = 100;
const REVIEW_STATES = ["needsReview", "needsRevision", "approved", "rejected", "archived"] as const;
export type SwarmReviewState = (typeof REVIEW_STATES)[number];
export type SwarmVoteValue = "up" | "down" | "clear";
export interface SwarmClientOptions {
  readonly baseUrl: string;
  readonly user: string;
  /**
   * Supplies the Perforce ticket. It may prompt the user: it runs before the
   * request deadline starts, so a prompt is bounded only by the caller's signal.
   */
  readonly ticket: (signal: AbortSignal) => string | Promise<string>;
  /** Test fixtures only. Never enable for a saved or discovered production profile. */
  readonly allowLoopbackHttp?: boolean;
  readonly fetch?: typeof fetch;
  /**
   * PEM certificate(s) of a private certificate authority trusted for this
   * server in addition to the default roots. Uses `node:https`, which honours
   * it under both Bun and Node; global `fetch` under Node ignores
   * TLS options. Not combinable with `fetch`.
   */
  readonly ca?: string;
  /** Fail on an unreadable row or undeclared field instead of skipping it (tests, live suite). */
  readonly strict?: boolean;
  /** Deadline for one HTTP exchange, not including ticket acquisition. */
  readonly timeoutMs?: number;
}
export interface SwarmReviewFilter {
  readonly author?: string;
  readonly participant?: string;
  /** Any of these states. */
  readonly state?: SwarmReviewState | readonly SwarmReviewState[];
  readonly currentUser?: "author" | "participant";
  /** Only reviews of this changelist. */
  readonly change?: number;
  readonly max?: number;
  readonly after?: number;
}
export interface SwarmReviewCreate {
  readonly description?: string;
  readonly reviewers?: readonly string[];
}
export interface SwarmReviewPage {
  readonly reviews: readonly SwarmReview[];
  readonly lastSeen: number | null;
  readonly totalCount: number | null;
  /** Rows Swarm sent that could not be read; they are not in `reviews`. */
  readonly skipped: number;
}
export interface SwarmCommentList {
  readonly comments: readonly SwarmComment[];
  /** Rows Swarm sent that could not be read; they are not in `comments`. */
  readonly skipped: number;
}
export interface SwarmCommentInput {
  readonly body: string;
  readonly context?: SwarmCommentContext;
  readonly taskState?: SwarmTaskState;
}
export type SwarmErrorKind =
  | "configuration"
  | "version"
  | "authentication"
  | "http"
  | "dns"
  | "tls"
  | "network"
  | "protocol"
  | "limit"
  | "timeout";
export class SwarmError extends Error {
  constructor(
    readonly kind: SwarmErrorKind,
    message: string,
    readonly status?: number,
    /** The platform error code of a network failure, such as ENOTFOUND or CERT_HAS_EXPIRED. */
    readonly code?: string,
  ) {
    super(message);
    this.name = "SwarmError";
  }
}

/**
 * Error codes observed for fetch and node:https on Bun 1.4.5 and Node 26.13.1
 * (loopback refusal, an untrusted self-signed loopback certificate, and an
 * unresolvable `.invalid` name): Bun puts `code` on the error, Node's fetch
 * puts it on `cause`. The TLS list is OpenSSL's verification codes as Node
 * names them.
 */
const DNS_CODES = new Set(["ENOTFOUND", "EAI_AGAIN", "EAI_NONAME", "EAI_FAIL", "EAI_NODATA"]);
const TLS_CODE =
  /^(?:CERT_|UNABLE_TO_|DEPTH_ZERO_SELF_SIGNED_CERT$|SELF_SIGNED_CERT_IN_CHAIN$|ERR_TLS_|ERR_SSL_|HOSTNAME_MISMATCH$|INVALID_CA$|INVALID_PURPOSE$)/;
const UNREACHABLE: Record<string, string> = {
  ECONNREFUSED: "Swarm refused the connection",
  ECONNRESET: "Swarm closed the connection",
  ETIMEDOUT: "The connection to Swarm timed out",
  EHOSTUNREACH: "The Swarm host is unreachable",
  ENETUNREACH: "The Swarm network is unreachable",
};
function errorCode(error: unknown): string | undefined {
  for (const value of [error, (error as { cause?: unknown } | undefined)?.cause]) {
    const code = (value as { code?: unknown } | undefined)?.code;
    if (typeof code === "string" && /^[A-Z][A-Z0-9_]{1,63}$/.test(code)) return code;
  }
}
/** Classifies a transport failure without echoing its message, which may carry request data. */
export function swarmNetworkError(error: unknown): SwarmError {
  const code = errorCode(error);
  if (code && DNS_CODES.has(code))
    return new SwarmError(
      "dns",
      `Could not resolve the Swarm host name (${code})`,
      undefined,
      code,
    );
  if (code && TLS_CODE.test(code))
    return new SwarmError(
      "tls",
      `Swarm's HTTPS certificate was not accepted (${code}). If your organisation uses a private certificate authority, add its certificate in Swarm settings.`,
      undefined,
      code,
    );
  if (code && UNREACHABLE[code])
    return new SwarmError("network", `${UNREACHABLE[code]} (${code})`, undefined, code);
  return new SwarmError(
    "network",
    "Could not reach the configured Swarm server" + (code ? ` (${code})` : ""),
    undefined,
    code,
  );
}
const NULL_BODY = new Set([101, 103, 204, 205, 304]);
/** A minimal fetch over node:https that trusts the default roots plus `ca`. Never follows redirects. */
export function caFetch(ca: string): typeof fetch {
  const trust = [...rootCertificates, ca];
  return ((input: string | URL | Request, init?: RequestInit) =>
    new Promise<Response>((resolve, reject) => {
      const url = new URL(String(input));
      if (url.protocol !== "https:") {
        reject(new SwarmError("configuration", "A private certificate authority needs HTTPS"));
        return;
      }
      const headers: Record<string, string> = {};
      new Headers(init?.headers).forEach((value, key) => {
        headers[key] = value;
      });
      const req = httpsRequest(
        url,
        {
          method: init?.method ?? "GET",
          headers,
          ca: trust,
          ...(init?.signal ? { signal: init.signal } : {}),
        },
        (res) => {
          const head = new Headers();
          for (const [key, value] of Object.entries(res.headers))
            if (value !== undefined) head.set(key, Array.isArray(value) ? value.join(", ") : value);
          const status = res.statusCode ?? 0;
          const body = NULL_BODY.has(status)
            ? null
            : (Readable.toWeb(res) as unknown as ReadableStream<Uint8Array>);
          if (!body) res.resume();
          resolve(
            new Response(body, { status, statusText: res.statusMessage ?? "", headers: head }),
          );
        },
      );
      req.on("error", reject);
      req.end(typeof init?.body === "string" ? init.body : undefined);
    })) as typeof fetch;
}

export function normalizeSwarmUrl(input: string, allowLoopbackHttp = false): string {
  const source = input.trim();
  if (
    !/^https?:\/\//i.test(source) ||
    source.length > 2048 ||
    /[?#\\%\s]/u.test(source) ||
    !/^https?:\/\/[^/@]+(?:\/[a-zA-Z0-9._~/-]*)?$/i.test(source) ||
    /(?:^|\/)\.{1,2}(?:\/|$)/.test(source)
  )
    throw new SwarmError(
      "configuration",
      "Enter a plain HTTPS Swarm base URL without credentials, query or fragment",
    );
  let url: URL;
  try {
    url = new URL(source);
  } catch {
    throw new SwarmError("configuration", "Invalid Swarm base URL");
  }
  if (
    url.username ||
    url.password ||
    (url.protocol !== "https:" &&
      !(
        allowLoopbackHttp &&
        url.protocol === "http:" &&
        (url.hostname === "127.0.0.1" || url.hostname === "[::1]")
      ))
  )
    throw new SwarmError(
      "configuration",
      "Swarm requires HTTPS (cleartext is only supported for isolated loopback tests)",
    );
  return url.origin + url.pathname.replace(/\/+$/, "");
}

function positive(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1)
    throw new Error("Swarm IDs and versions must be positive integers");
  return value;
}
function boundedText(value: string, max: number, nonEmpty = true): string {
  if (
    typeof value !== "string" ||
    (nonEmpty && !value.trim()) ||
    value.length > max ||
    value.includes("\0")
  )
    throw new Error("Invalid or oversized Swarm text");
  return value;
}
function userName(value: string): string {
  const user = boundedText(value, 256);
  if (
    /[\s:]/u.test(user) ||
    [...user].some((ch) => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127)
  )
    throw new Error("Invalid Swarm account name");
  return user;
}
function reviewState(value: string): SwarmReviewState {
  if (!(REVIEW_STATES as readonly string[]).includes(value))
    throw new Error("Unsupported Swarm review state");
  return value as SwarmReviewState;
}
function reviewContext(context: SwarmCommentContext | undefined) {
  if (!context) return undefined;
  if (context.comment !== undefined) {
    if (
      context.file !== undefined ||
      context.leftLine !== undefined ||
      context.rightLine !== undefined ||
      context.content !== undefined ||
      context.version !== undefined
    )
      throw new Error("A reply cannot change its incident anchor");
    return { comment: positive(context.comment) };
  }
  if (context.file === undefined || context.version === undefined)
    throw new Error("An inline comment needs a file and explicit review version");
  const file = boundedText(context.file, 4096);
  if (!file.startsWith("//") || /[\r\n]/u.test(file)) throw new Error("Invalid comment depot path");
  const version = positive(context.version);
  const leftLine = context.leftLine ?? null,
    rightLine = context.rightLine ?? null;
  if (leftLine === null && rightLine === null && context.content === undefined)
    return { file, version };
  if ((leftLine === null) === (rightLine === null))
    throw new Error("Choose exactly one side of an inline comment");
  if (leftLine !== null) positive(leftLine);
  if (rightLine !== null) positive(rightLine);
  if (!context.content || !context.content.length || context.content.length > 200)
    throw new Error("Inline comments require bounded surrounding file content");
  const content = context.content.map((x) => boundedText(x, 8192, false));
  if (Buffer.byteLength(JSON.stringify(content)) > 64 * 1024)
    throw new Error("Inline comment context is too large");
  return { file, leftLine, rightLine, content, version };
}
function relay<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    void promise.catch(() => {});
    return Promise.reject(signal.reason);
  }
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    void promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

export class SwarmClient {
  readonly baseUrl: string;
  readonly user: string;
  private readonly ticket: SwarmClientOptions["ticket"];
  private readonly send: typeof fetch;
  private readonly timeoutMs: number;
  private readonly mode: ParseMode;
  private gate?: Promise<SwarmVersionGate>;

  constructor(options: SwarmClientOptions) {
    this.baseUrl = normalizeSwarmUrl(options.baseUrl, options.allowLoopbackHttp);
    this.user = userName(options.user);
    this.ticket = options.ticket;
    if (options.ca !== undefined && options.fetch)
      throw new Error("Choose either a private certificate authority or a fetch implementation");
    if (options.ca !== undefined && !/-----BEGIN CERTIFICATE-----/.test(options.ca))
      throw new SwarmError(
        "configuration",
        "The certificate authority file is not a PEM certificate",
      );
    this.send =
      options.fetch ??
      (options.ca !== undefined ? caFetch(options.ca) : globalThis.fetch.bind(globalThis));
    this.mode = options.strict ? STRICT : LENIENT;
    this.timeoutMs = options.timeoutMs ?? 10_000;
    if (!Number.isSafeInteger(this.timeoutMs) || this.timeoutMs < 1 || this.timeoutMs > 60_000)
      throw new Error("Invalid Swarm timeout");
  }

  reviewUrl(id: number): string {
    return this.baseUrl + "/reviews/" + positive(id);
  }

  /**
   * Probes the version anonymously. Accepts the supported release at or above
   * its minimum build; a newer build carries `warning`.
   */
  async check(signal?: AbortSignal): Promise<SwarmVersionGate> {
    signal?.throwIfAborted();
    if (!this.gate) {
      const probe = this.request("/api/version", { authenticated: false }).then((raw) => {
        const value = gateVersion(parseVersion(raw, this.mode));
        if (!value)
          throw new SwarmError(
            "version",
            `Unsupported P4 Code Review server; this client requires ${supportedSwarm.release} build ${supportedSwarm.minimumBuild} or a newer build of that release`,
          );
        return Object.freeze({ ...value, apiVersions: Object.freeze([...value.apiVersions]) });
      });
      this.gate = probe;
      void probe.catch(() => {
        if (this.gate === probe) delete this.gate;
      });
    }
    return signal ? relay(this.gate, signal) : this.gate;
  }

  async list(filter?: SwarmReviewFilter, signal?: AbortSignal) {
    return (await this.listPage(filter, signal)).reviews;
  }
  async listPage(filter: SwarmReviewFilter = {}, signal?: AbortSignal): Promise<SwarmReviewPage> {
    const query = new URLSearchParams();
    const max = positive(filter.max ?? 50);
    if (max > 100) throw new Error("At most 100 reviews can be requested per page");
    query.set("max", String(max));
    if (
      filter.currentUser !== undefined &&
      filter.currentUser !== "author" &&
      filter.currentUser !== "participant"
    )
      throw new Error("Invalid current-user filter");
    const author = filter.currentUser === "author" ? this.user : filter.author;
    const participant = filter.currentUser === "participant" ? this.user : filter.participant;
    if (author !== undefined) query.set("author[]", userName(author));
    if (participant !== undefined) query.set("participants[]", userName(participant));
    for (const state of filter.state === undefined ? [] : [filter.state].flat())
      query.append("state[]", reviewState(state));
    if (filter.change !== undefined) query.set("change[]", String(positive(filter.change)));
    if (filter.after !== undefined) query.set("after", String(positive(filter.after)));
    return parseReviewList(
      await this.request("/api/v9/reviews?" + query, { signal }),
      max,
      this.mode,
    );
  }
  async groups(options: { max?: number; after?: string } = {}, signal?: AbortSignal) {
    const max = positive(options.max ?? 50);
    if (max > 100) throw new Error("At most 100 groups can be requested per page");
    const query = new URLSearchParams({ fields: "Group", max: String(max) });
    if (options.after !== undefined) query.set("after", userName(options.after));
    return parseGroups(await this.request("/api/v9/groups?" + query, { signal }), max, this.mode);
  }
  /** Append optional named reviewers only. Never replace participants or alter voting rules. */
  async appendReviewers(id: number, names: readonly string[], signal?: AbortSignal) {
    if (!Array.isArray(names) || names.length < 1 || names.length > 100)
      throw new Error("Supply 1 to 100 named Swarm reviewers");
    const unique = [...new Set(names.map(userName))];
    const before = await this.get(id, signal);
    const added = unique.filter((name) => !Object.hasOwn(before.participants, name));
    if (!added.length) return { added };
    reviewAppendResult(
      await this.request("/api/v11/reviews/" + positive(id) + "/participants", {
        signal,
        body: { participants: { users: Object.fromEntries(added.map((name) => [name, []])) } },
      }),
      added,
      this.mode,
    );
    return { added };
  }
  async get(id: number, signal?: AbortSignal) {
    const review = parseReviewDetail(
      await this.request("/api/v11/reviews/" + positive(id), { signal }),
      this.mode,
    );
    if (review.id !== id) throw new SwarmSchemaError("review.id", "the requested review");
    return review;
  }
  async files(id: number, version: number, signal?: AbortSignal) {
    return parseFiles(
      await this.request(
        "/api/v11/reviews/" + positive(id) + "/files?from=0&to=" + positive(version),
        { signal },
      ),
      this.mode,
    );
  }
  async create(shelf: number, options: SwarmReviewCreate = {}, signal?: AbortSignal) {
    const reviewers = options.reviewers;
    if (reviewers && (!Array.isArray(reviewers) || reviewers.length > 100))
      throw new Error("Too many Swarm reviewers");
    return parseCreatedReview(
      await this.request("/api/v9/reviews", {
        signal,
        body: {
          change: positive(shelf),
          ...(options.description !== undefined
            ? { description: boundedText(options.description, 65_536) }
            : {}),
          ...(reviewers ? { reviewers: [...new Set(reviewers.map(userName))] } : {}),
        },
      }),
      true,
      this.mode,
    );
  }
  async update(id: number, shelf: number, signal?: AbortSignal) {
    // v9 schedules the new shelf version; get() reads the authoritative versions after Swarm processes it.
    const review = parseCreatedReview(
      await this.request("/api/v9/reviews/" + positive(id) + "/changes", {
        signal,
        body: { change: positive(shelf), mode: "replace" },
      }),
      false,
      this.mode,
    );
    if (review.id !== id) throw new SwarmSchemaError("review.id", "the requested review");
    return review;
  }
  /**
   * Every comment of a review, paged 100 at a time. Rows that cannot be read
   * are counted in `skipped`; a review with more than 10,000 comments is
   * refused with a `limit` error rather than shown in part.
   */
  async comments(id: number, signal?: AbortSignal): Promise<SwarmCommentList> {
    const route = "/api/v11/comments/reviews/" + positive(id);
    const comments: SwarmComment[] = [];
    let skipped = 0;
    let after: number | null = null;
    for (let page = 0; page < COMMENT_PAGES; page++) {
      const data = parseCommentPage(
        await this.request(route + "?max=100" + (after !== null ? "&after=" + after : ""), {
          signal,
        }),
        id,
        100,
        this.mode,
      );
      comments.push(...data.comments);
      skipped += data.skipped;
      const seen = data.comments.length + data.skipped;
      const next = data.lastSeen;
      if (
        !seen ||
        next === null ||
        (data.totalCount !== null && comments.length + skipped >= data.totalCount) ||
        seen < 100
      )
        return { comments, skipped };
      if (after !== null && next <= after)
        throw new SwarmSchemaError("comments.lastSeen", "an advancing cursor");
      after = next;
    }
    throw new SwarmError("limit", "Swarm comment count exceeds the client safety limit");
  }
  async addComment(id: number, input: SwarmCommentInput, signal?: AbortSignal) {
    const context = reviewContext(input.context);
    return parseCommentWrite(
      await this.request("/api/v11/comments/reviews/" + positive(id), {
        signal,
        body: {
          body: boundedText(input.body, 65_536),
          ...(context ? { context } : {}),
          ...(input.taskState !== undefined ? { taskState: taskState(input.taskState) } : {}),
        },
      }),
      id,
      this.mode,
    );
  }
  async editComment(
    id: number,
    input: { taskState?: SwarmTaskState; body?: string },
    signal?: AbortSignal,
  ) {
    if (input.taskState === undefined && input.body === undefined)
      throw new Error("No Swarm comment fields to edit");
    const comment = parseCommentWrite(
      await this.request("/api/v11/comments/" + positive(id) + "/edit", {
        signal,
        body: {
          ...(input.taskState !== undefined ? { taskState: taskState(input.taskState) } : {}),
          ...(input.body !== undefined ? { body: boundedText(input.body, 65_536) } : {}),
        },
      }),
      undefined,
      this.mode,
    );
    if (comment.id !== id) throw new SwarmSchemaError("comment.id", "the requested comment");
    return comment;
  }
  async vote(id: number, version: number, value: SwarmVoteValue, signal?: AbortSignal) {
    if (value !== "up" && value !== "down" && value !== "clear")
      throw new Error("Invalid Swarm vote");
    const vote = parseVote(
      await this.request("/api/v11/reviews/" + positive(id) + "/vote", {
        signal,
        body: { vote: value, version: positive(version) },
      }),
      this.mode,
    );
    if (vote.version !== version || vote.isStale)
      throw new SwarmSchemaError("vote.version", "the explicit current version");
    return vote;
  }
  async transitions(
    id: number,
    signal?: AbortSignal,
  ): Promise<Readonly<Partial<Record<SwarmReviewState, string>>>> {
    const choices = parseTransitions(
      await this.request("/api/v11/reviews/" + positive(id) + "/transitions", { signal }),
      this.mode,
    );
    const allowed: Partial<Record<SwarmReviewState, string>> = {};
    for (const state of REVIEW_STATES)
      if (choices[state] !== undefined) allowed[state] = choices[state];
    return allowed;
  }

  async transition(id: number, state: SwarmReviewState, signal?: AbortSignal) {
    const changed = parseTransition(
      await this.request("/api/v11/reviews/" + positive(id) + "/transitions", {
        signal,
        body: { transition: reviewState(state) },
      }),
      this.mode,
    );
    if (changed.state !== state)
      throw new SwarmSchemaError("transition.state", "the requested state");
    return changed;
  }

  /** Runs the ticket callback under the caller's signal only: a user prompt has no deadline. */
  private async acquire(caller: AbortSignal | undefined): Promise<string> {
    const signal = caller ?? new AbortController().signal;
    let ticket: unknown;
    try {
      ticket = await relay(
        Promise.resolve().then(() => {
          signal.throwIfAborted();
          return this.ticket(signal);
        }),
        signal,
      );
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof SwarmError) throw error;
      throw new SwarmError("authentication", "No usable Perforce ticket is available");
    }
    if (typeof ticket !== "string" || !/^[a-zA-Z0-9]{32}$/.test(ticket))
      throw new SwarmError("authentication", "No usable Perforce ticket is available");
    return ticket;
  }

  private async request(
    path: string,
    options: { signal?: AbortSignal | undefined; body?: object; authenticated?: boolean },
  ): Promise<unknown> {
    const caller = options.signal;
    caller?.throwIfAborted();
    const headers = new Headers({ accept: "application/json" });
    if (options.authenticated !== false) {
      await this.check(caller);
      const ticket = await this.acquire(caller);
      headers.set(
        "authorization",
        "Basic " + Buffer.from(this.user + ":" + ticket, "utf8").toString("base64"),
      );
    }
    // The deadline covers the HTTP exchange only, from here.
    const timeout = AbortSignal.timeout(this.timeoutMs);
    const signal = caller ? AbortSignal.any([caller, timeout]) : timeout;
    try {
      const body = options.body === undefined ? undefined : JSON.stringify(options.body);
      if (body !== undefined) headers.set("content-type", "application/json");
      signal.throwIfAborted();
      let response: Response;
      try {
        response = await relay(
          this.send(this.baseUrl + path, {
            method: body === undefined ? "GET" : "POST",
            headers,
            ...(body !== undefined ? { body } : {}),
            signal,
            redirect: "manual",
            credentials: "omit",
            cache: "no-store",
            referrerPolicy: "no-referrer",
          }),
          signal,
        );
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof SwarmError) throw error;
        throw swarmNetworkError(error);
      } finally {
        headers.delete("authorization");
      }
      if (!response.ok || response.redirected) {
        void response.body?.cancel().catch(() => {});
        if (response.redirected || (response.status >= 300 && response.status < 400))
          throw new SwarmError(
            "protocol",
            "Swarm redirected the API request; no redirect was followed",
            response.status,
          );
        if (response.status === 401)
          throw new SwarmError("authentication", "Swarm rejected the Perforce ticket", 401);
        throw new SwarmError(
          "http",
          "Swarm rejected the request (HTTP " + response.status + ")",
          response.status,
        );
      }
      if (!/^application\/json(?:\s*;|$)/i.test(response.headers.get("content-type") ?? "")) {
        void response.body?.cancel().catch(() => {});
        throw new SwarmError("protocol", "Swarm API did not return JSON");
      }
      const declared = Number(response.headers.get("content-length"));
      if (declared > BODY_LIMIT) {
        void response.body?.cancel().catch(() => {});
        throw new SwarmError("limit", "Swarm response exceeds the client safety limit");
      }
      if (!response.body) throw new SwarmError("protocol", "Swarm returned no response body");
      const reader = response.body.getReader();
      const decoder = new TextDecoder("utf-8", { fatal: true });
      const parts: string[] = [];
      let received = 0,
        complete = false;
      try {
        for (;;) {
          const { value, done } = await relay(reader.read(), signal);
          if (done) {
            complete = true;
            break;
          }
          received += value.byteLength;
          if (received > BODY_LIMIT)
            throw new SwarmError("limit", "Swarm response exceeds the client safety limit");
          parts.push(decoder.decode(value, { stream: true }));
        }
        parts.push(decoder.decode());
        return JSON.parse(parts.join("")) as unknown;
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof SwarmError) throw error;
        throw new SwarmError("protocol", "Swarm returned invalid JSON or an interrupted response");
      } finally {
        if (!complete) void reader.cancel().catch(() => {});
        else reader.releaseLock();
      }
    } catch (error) {
      if (options.signal?.aborted) throw options.signal.reason;
      if (timeout.aborted) throw new SwarmError("timeout", "Swarm request timed out");
      throw error;
    }
  }
}
