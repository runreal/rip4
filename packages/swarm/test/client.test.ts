import { setTimeout as delay } from "node:timers/promises";
import { expect, test } from "vite-plus/test";
import { Buffer } from "node:buffer";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import {
  normalizeSwarmUrl,
  supportedSwarmVersion,
  SwarmClient,
  SwarmSchemaError,
} from "../src/index.ts";

const version = { version: supportedSwarmVersion, apiVersions: [9, 10, 11], year: "2026" };
const ticket = "0123456789abcdef0123456789abcdef";
const v11 = (data: object) => ({ error: null, messages: [], data });
const voter = { vote: { value: 1, version: 2, isStale: false } };
const participants = { author: [], reviewer: voter };
const summary = {
  id: 5,
  changes: [4, 6, 7],
  author: "author",
  state: "needsReview",
  description: "Fixture review",
  participants,
  groups: [],
};
const details = {
  ...summary,
  participants: ["author", "reviewer"],
  participantsData: participants,
  versions: [
    { change: 6, pending: true },
    { change: 5, pending: true, archiveChange: 7 },
  ],
};
const context = {
  file: "//depot/sample.txt",
  version: 1,
  leftLine: null,
  rightLine: 3,
  content: ["first", "keep this", "updated"],
};
const comment = {
  id: 1,
  topic: "reviews/5",
  user: "reviewer",
  body: "First",
  context,
  taskState: "open",
};

function client(
  fetcher: (url: URL, options: RequestInit) => Response | Promise<Response>,
  overrides: Partial<ConstructorParameters<typeof SwarmClient>[0]> = {},
) {
  return new SwarmClient({
    baseUrl: "https://fixture.invalid/s",
    user: "reviewer",
    ticket: () => ticket,
    fetch: ((input, init) =>
      Promise.resolve(fetcher(new URL(String(input)), init!))) as typeof fetch,
    ...overrides,
  });
}
function requestBody(init: RequestInit) {
  return JSON.parse(String(init.body)) as Record<string, unknown>;
}
async function local(
  run: (address: string) => Promise<void>,
  handler: (request: IncomingMessage, response: ServerResponse) => void,
) {
  const server = createServer(handler);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  try {
    await run("http://127.0.0.1:" + (server.address() as AddressInfo).port);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
  }
}

test("approved URL is canonical, rejects URL auth/query/fragment, permits only explicit loopback HTTP", () => {
  expect(normalizeSwarmUrl(" https://REVIEW.EXAMPLE:443/instance/// ")).toBe(
    "https://review.example/instance",
  );
  for (const input of [
    "http://127.0.0.1:1234/",
    "https://alice:secret@review.example",
    "https://@review.example",
    "https://review.example?",
    "https://review.example#",
    "https://review.example/../api",
    "https://review.example/%2fnext",
    "https://review.example\\@another.example",
    "file:///tmp/example",
  ])
    expect(() => normalizeSwarmUrl(input)).toThrow();
  expect(normalizeSwarmUrl("http://127.0.0.1:1234/", true)).toBe("http://127.0.0.1:1234");
  expect(normalizeSwarmUrl("http://[::1]:1234/", true)).toBe("http://[::1]:1234");
  expect(() => normalizeSwarmUrl("http://localhost:1234/", true)).toThrow();
});

test("version gate: anonymous, release and minimum build; newer build warns, others refused before any ticket", async () => {
  let probes = 0,
    acquired = 0;
  const reporting = (reported: string) =>
    client(
      (url, init) => {
        probes++;
        expect(url.pathname).toBe("/s/api/version");
        expect(new Headers(init.headers).has("authorization")).toBe(false);
        return Response.json({ ...version, version: reported });
      },
      {
        ticket: () => {
          acquired++;
          return ticket;
        },
      },
    );
  for (const refused of [
    supportedSwarmVersion.replace("3138518", "3138517"),
    supportedSwarmVersion.replace("2026.4", "2026.3"),
    supportedSwarmVersion.replace("2026.4", "2027.1"),
    supportedSwarmVersion.replace("P4 Code Review", "SWARM"),
    "P4 Code Review/2026.4",
  ])
    await expect(reporting(refused).list()).rejects.toMatchObject({ kind: "version" });
  expect(probes).toBe(5);
  expect(acquired).toBe(0);
  expect(await reporting(supportedSwarmVersion).check()).toMatchObject({
    release: "2026.4",
    build: 3138518,
  });
  expect((await reporting(supportedSwarmVersion).check()).warning).toBeUndefined();
  const newer = await reporting(supportedSwarmVersion.replace("3138518", "3140001")).check();
  expect(newer).toMatchObject({ build: 3140001 });
  expect(newer.warning).toContain("newer than the tested build 3138518");
  const missingApi = client(() => Response.json({ ...version, apiVersions: [9, 10] }));
  await expect(missingApi.check()).rejects.toMatchObject({ kind: "version" });
});

test("v9/v11 contracts (hand-typed, see fixtures.test.ts for captures), exact revision and line anchors, no authorization in query", async () => {
  let versionProbes = 0,
    attempts = 0;
  const swarm = client(
    (url, init) => {
      const headers = new Headers(init.headers);
      expect(url.search.includes(ticket)).toBe(false);
      expect(init.redirect).toBe("manual");
      if (url.pathname === "/s/api/version") {
        versionProbes++;
        expect(headers.has("authorization")).toBe(false);
        return Response.json(version);
      }
      expect(headers.get("authorization")).toBe(
        "Basic " + Buffer.from("reviewer:" + ticket).toString("base64"),
      );
      switch (url.pathname) {
        case "/s/api/v9/reviews":
          if (init.method === "POST") {
            expect(requestBody(init)).toEqual({ change: 4, reviewers: ["reviewer"] });
            return Response.json({ review: { ...summary, versions: [] } });
          }
          expect(url.searchParams.get("participants[]")).toBe("reviewer");
          expect(url.searchParams.get("max")).toBe("12");
          return Response.json({ reviews: [summary], totalCount: 1, lastSeen: 5 });
        case "/s/api/v11/reviews/5":
          return Response.json(v11({ reviews: [details] }));
        case "/s/api/v11/reviews/5/files":
          expect(url.searchParams.get("from")).toBe("0");
          expect(url.searchParams.get("to")).toBe("2");
          return Response.json(
            v11({
              root: "//depot",
              limited: false,
              files: [
                {
                  depotFile: "//depot/sample.txt",
                  action: "edit",
                  type: "text",
                  rev: "1",
                  fileSize: "29",
                  digest: "digest",
                },
              ],
            }),
          );
        case "/s/api/v11/comments/reviews/5":
          if (init.method === "GET")
            return Response.json(v11({ comments: [comment], totalCount: 1, lastSeen: 1 }));
          if (requestBody(init).body === "Reply") {
            expect(requestBody(init)).toEqual({ body: "Reply", context: { comment: 1 } });
            return Response.json(
              v11({
                comments: [
                  { ...comment, id: 2, body: "Reply", context: { comment: 1, version: 1 } },
                ],
              }),
            );
          }
          expect(requestBody(init)).toEqual({ body: "First", context });
          return Response.json(v11({ comments: [comment] }));
        case "/s/api/v11/comments/1/edit":
          expect(requestBody(init)).toEqual({ taskState: "addressed" });
          return Response.json(v11({ comments: [{ ...comment, taskState: "addressed" }] }));
        case "/s/api/v11/reviews/5/vote":
          expect(requestBody(init)).toEqual({ version: 2, vote: "up" });
          return Response.json(v11(voter));
        case "/s/api/v11/reviews/5/transitions":
          expect(requestBody(init)).toEqual({ transition: "approved" });
          return Response.json(v11({ state: "approved", stateLabel: "Approved" }));
        default:
          throw new Error("Unexpected fixture path");
      }
    },
    {
      ticket: () => {
        attempts++;
        return ticket;
      },
    },
  );
  await swarm.check();
  expect((await swarm.listPage({ currentUser: "participant", max: 12 })).lastSeen).toBe(5);
  const review = await swarm.get(5);
  expect(review.participants.reviewer).toEqual({ vote: 1, voteVersion: 2, voteStale: false });
  expect(review.versions).toEqual(details.versions);
  expect((await swarm.files(5, 2)).files[0]?.fileSize).toBe(29);
  expect((await swarm.create(4, { reviewers: ["reviewer"] })).versions).toEqual([]);
  expect((await swarm.comments(5)).comments[0]?.context).toEqual(context);
  expect((await swarm.addComment(5, { body: "First", context })).id).toBe(1);
  expect(
    (await swarm.addComment(5, { body: "Reply", context: { comment: 1 } })).context.comment,
  ).toBe(1);
  await expect(swarm.editComment(1, { taskState: "addressed" })).resolves.toMatchObject({
    taskState: "addressed",
  });
  await expect(swarm.vote(5, 2, "up")).resolves.toMatchObject({ version: 2, value: 1 });
  await expect(swarm.transition(5, "approved")).resolves.toMatchObject({ state: "approved" });
  expect(versionProbes).toBe(1);
  expect(attempts).toBe(10);
});
test("a comment on a review that Swarm has not read yet has no version", async () => {
  const posted = { ...comment, body: "Early", context: { version: 0 } };
  const swarm = client((url) => {
    if (url.pathname.endsWith("/api/version")) return Response.json(version);
    return Response.json({ error: null, messages: [], data: { comments: [posted] } });
  });
  expect((await swarm.addComment(5, { body: "Early" })).context).toEqual({});
});
test("typed responses fail closed without printing server or transport secrets", async () => {
  const foreign = (url: URL) =>
    Response.json(
      url.pathname.endsWith("/version")
        ? version
        : v11({ comments: [{ ...comment, topic: "reviews/66" }], totalCount: 1, lastSeen: 1 }),
    );
  // Lenient: a comment of another review is skipped and counted, never shown.
  expect(await client(foreign).comments(5)).toEqual({ comments: [], skipped: 1 });
  await expect(client(foreign, { strict: true }).comments(5)).rejects.toThrow("comment.topic");

  const malformed = client((url) =>
    Response.json(
      url.pathname.endsWith("/version")
        ? version
        : v11({ reviews: [{ ...details, author: { ticket } }] }),
    ),
  );
  await expect(malformed.get(5)).rejects.toBeInstanceOf(SwarmSchemaError);
  const denied = client((url) =>
    url.pathname.endsWith("/version")
      ? Response.json(version)
      : Response.json({ message: ticket }, { status: 401 }),
  );
  try {
    await denied.list();
    throw new Error("unexpected success");
  } catch (error) {
    expect(error).toMatchObject({ kind: "authentication", status: 401 });
    expect(String(error)).not.toContain(ticket);
  }
  const failure = client((url) => {
    if (url.pathname.endsWith("/version")) return Response.json(version);
    throw new Error(ticket);
  });
  try {
    await failure.get(5);
    throw new Error("unexpected success");
  } catch (error) {
    expect(error).toMatchObject({ kind: "network" });
    expect(String(error)).not.toContain(ticket);
  }
});

test("real fetch never follows a redirect and never retries a write", async () => {
  let writes = 0,
    external = 0;
  await local(
    async (address) => {
      const swarm = new SwarmClient({
        baseUrl: address,
        user: "reviewer",
        ticket: () => ticket,
        allowLoopbackHttp: true,
      });
      await expect(swarm.vote(5, 2, "up")).rejects.toMatchObject({ kind: "protocol", status: 307 });
    },
    (request, res) => {
      if (request.url === "/api/version") {
        expect(request.headers.authorization).toBeUndefined();
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(version));
      } else if (request.url === "/api/v11/reviews/5/vote") {
        writes++;
        expect(request.headers.authorization).toBe(
          "Basic " + Buffer.from("reviewer:" + ticket).toString("base64"),
        );
        res.writeHead(307, { location: "/other" }).end();
      } else {
        external++;
        res.writeHead(200).end();
      }
    },
  );
  expect(writes).toBe(1);
  expect(external).toBe(0);
});

test("stream byte limit, delayed ticket abort and request timeout are bounded", async () => {
  const large = client((url) => {
    if (url.pathname.endsWith("/version")) return Response.json(version);
    return new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(4 * 1024 * 1024));
          controller.enqueue(new Uint8Array(1));
          controller.close();
        },
      }),
      { headers: { "content-type": "application/json" } },
    );
  });
  await expect(large.list()).rejects.toMatchObject({ kind: "limit" });
  // A ticket prompt is outside the request deadline: a slow answer still succeeds.
  const slow = client(
    (url) =>
      Response.json(
        url.pathname.endsWith("/version")
          ? version
          : { reviews: [], lastSeen: null, totalCount: 0 },
      ),
    { timeoutMs: 50, ticket: () => delay(150).then(() => ticket) },
  );
  expect(await slow.list()).toEqual([]);
  // The deadline still bounds the HTTP exchange itself.
  const stalled = client(
    (url) => (url.pathname.endsWith("/version") ? Response.json(version) : new Promise(() => {})),
    { timeoutMs: 50 },
  );
  const keepAlive = setTimeout(() => {}, 200);
  try {
    await expect(stalled.list()).rejects.toMatchObject({ kind: "timeout" });
  } finally {
    clearTimeout(keepAlive);
  }
  // A prompt that never answers is ended by the caller's signal, not a timer.
  let authRequests = 0;
  const hung = client(
    (url) => {
      if (url.pathname.endsWith("/version")) return Response.json(version);
      authRequests++;
      return Response.json({});
    },
    { timeoutMs: 50, ticket: () => new Promise(() => {}) },
  );
  const ctr = new AbortController();
  const pending = hung.list({}, ctr.signal);
  setTimeout(() => ctr.abort(), 120);
  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  const before = new AbortController();
  before.abort();
  await expect(hung.list({}, before.signal)).rejects.toMatchObject({ name: "AbortError" });
  expect(authRequests).toBe(0);
});

test("pages public groups and appends only missing optional named reviewers", async () => {
  let posts = 0;
  const api = client((url, init) => {
    if (url.pathname.endsWith("/version")) return Response.json(version);
    if (url.pathname.endsWith("/groups")) {
      expect(init.method).toBe("GET");
      expect(url.searchParams.get("fields")).toBe("Group");
      expect(url.searchParams.get("max")).toBe("2");
      if (url.searchParams.get("after") === "docs")
        return Response.json({ groups: [], lastSeen: null });
      return Response.json({ groups: [{ Group: "docs" }], lastSeen: "docs" });
    }
    if (url.pathname.endsWith("/participants")) {
      posts++;
      expect(init.method).toBe("POST");
      expect(requestBody(init)).toEqual({ participants: { users: { fresh: [] } } });
      return Response.json(v11({ participants: { users: { ...participants, fresh: [] } } }));
    }
    return Response.json(v11({ reviews: [details] }));
  });
  expect(await api.groups({ max: 2 })).toEqual({ groups: [{ id: "docs" }], lastSeen: "docs" });
  expect(await api.groups({ max: 2, after: "docs" })).toEqual({ groups: [], lastSeen: null });
  expect(await api.appendReviewers(5, ["reviewer"])).toEqual({ added: [] });
  expect(await api.appendReviewers(5, ["reviewer", "fresh", "fresh"])).toEqual({
    added: ["fresh"],
  });
  expect(posts).toBe(1);
  await expect(api.appendReviewers(5, ["a b"])).rejects.toThrow("Invalid Swarm account name");
  await expect(api.groups({ max: 101 })).rejects.toThrow("At most 100 groups");
});

test("rejects malformed group pages and reviewer acknowledgments", async () => {
  const api = client((url) => {
    if (url.pathname.endsWith("/version")) return Response.json(version);
    if (url.pathname.endsWith("/groups"))
      return Response.json({ groups: [{ Group: 2 }], lastSeen: "sensitive field" });
    if (url.pathname.endsWith("/participants"))
      return Response.json(v11({ participants: { users: { other: [] } } }));
    return Response.json(v11({ reviews: [details] }));
  });
  await expect(api.groups()).rejects.toBeInstanceOf(SwarmSchemaError);
  await expect(api.appendReviewers(5, ["fresh"])).rejects.toBeInstanceOf(SwarmSchemaError);
});

test("strict mode fails on an undeclared field; lenient lists skip and count unreadable rows", async () => {
  const serve = (body: unknown) => (url: URL) =>
    Response.json(url.pathname.endsWith("/version") ? version : body);
  const extra = { ...summary, unexpected: 1 };
  const list = { reviews: [extra, { ...summary, id: "x" }, summary], totalCount: 3, lastSeen: 5 };
  const lenient = await client(serve(list)).listPage();
  expect(lenient.reviews.map((review) => review.id)).toEqual([5, 5]);
  expect(lenient.skipped).toBe(1);
  const strict = client(serve(list), { strict: true });
  await expect(strict.listPage()).rejects.toThrow("review.unexpected must be a declared field");
  await expect(
    client(serve({ reviews: [summary], totalCount: 1, lastSeen: 5 }), { strict: true }).listPage(),
  ).resolves.toMatchObject({ skipped: 0 });
  // A field name that is not a plain identifier is not echoed.
  await expect(
    client(serve({ ...list, reviews: [{ ...summary, [ticket + "!"]: 1 }] }), {
      strict: true,
    }).listPage(),
  ).rejects.toThrow("review.<unprintable>");
  // An unreadable file row is counted, never silently dropped.
  const files = await client(
    serve(
      v11({
        root: "//depot",
        limited: true,
        files: [
          { depotFile: "//depot/a", action: "edit", type: "text", rev: "1" },
          { depotFile: "relative", action: "edit", type: "text", rev: "1" },
        ],
      }),
    ),
  ).files(5, 1);
  expect(files).toMatchObject({ limited: true, skipped: 1, files: [{ depotFile: "//depot/a" }] });
  // An unreadable envelope still fails in either mode.
  await expect(client(serve({ reviews: "none" })).listPage()).rejects.toBeInstanceOf(
    SwarmSchemaError,
  );
});

test("comment paging reads every page past the old 2,000 comment limit", async () => {
  const total = 2_150;
  let pages = 0;
  const api = client((url) => {
    if (url.pathname.endsWith("/version")) return Response.json(version);
    pages++;
    const after = Number(url.searchParams.get("after") ?? 0);
    const rows = Array.from({ length: Math.min(100, total - after) }, (_, i) => ({
      ...comment,
      id: after + i + 1,
    }));
    return Response.json(v11({ comments: rows, totalCount: total, lastSeen: after + rows.length }));
  });
  const { comments, skipped } = await api.comments(5);
  expect(comments).toHaveLength(total);
  expect(skipped).toBe(0);
  expect(pages).toBe(22);
});

test("network failures are classified by platform code without echoing the error", async () => {
  const failing = (error: unknown) =>
    client((url) => {
      if (url.pathname.endsWith("/version")) return Response.json(version);
      throw error;
    });
  // Shapes observed on Bun 1.4.5 (code on the error) and Node 26.13.1 fetch (code on cause).
  const cases: [unknown, string, string][] = [
    [Object.assign(new TypeError(ticket), { code: "ENOTFOUND" }), "dns", "ENOTFOUND"],
    [
      Object.assign(new TypeError("fetch failed"), {
        cause: Object.assign(new Error(ticket), { code: "ENOTFOUND" }),
      }),
      "dns",
      "ENOTFOUND",
    ],
    [
      Object.assign(new TypeError(ticket), { code: "DEPTH_ZERO_SELF_SIGNED_CERT" }),
      "tls",
      "DEPTH_ZERO_SELF_SIGNED_CERT",
    ],
    [Object.assign(new TypeError(ticket), { code: "CERT_HAS_EXPIRED" }), "tls", "CERT_HAS_EXPIRED"],
    [Object.assign(new TypeError(ticket), { code: "ECONNREFUSED" }), "network", "ECONNREFUSED"],
    [new TypeError(ticket), "network", ""],
  ];
  for (const [error, kind, code] of cases) {
    const failure = await failing(error)
      .get(5)
      .then(
        () => undefined,
        (e: unknown) => e,
      );
    expect(failure).toMatchObject({ kind, ...(code ? { code } : {}) });
    expect(String(failure)).not.toContain(ticket);
  }
});

test("real loopback: refused connection and an untrusted certificate are told apart; a private CA is trusted", async () => {
  const { createServer: createHttps } = await import("node:https");
  const { readFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const fixtures = join(import.meta.dirname, "../../core/test/fixtures");
  const cert = readFileSync(join(fixtures, "swarm-loopback-cert.pem"), "utf8");
  const server = createHttps(
    { key: readFileSync(join(fixtures, "swarm-loopback-key.pem")), cert },
    (request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify(
          request.url === "/api/version" ? version : { reviews: [], lastSeen: null, totalCount: 0 },
        ),
      );
    },
  );
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = "https://127.0.0.1:" + (server.address() as AddressInfo).port;
  try {
    const open = (options: Partial<ConstructorParameters<typeof SwarmClient>[0]> = {}) =>
      new SwarmClient({ baseUrl: address, user: "reviewer", ticket: () => ticket, ...options });
    await expect(open().check()).rejects.toMatchObject({
      kind: "tls",
      code: "DEPTH_ZERO_SELF_SIGNED_CERT",
    });
    expect(await open({ ca: cert }).list()).toEqual([]);
    expect(() => open({ ca: "not a certificate" })).toThrow("PEM");
    expect(() => open({ ca: cert, fetch: globalThis.fetch })).toThrow();
  } finally {
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
  }
  await expect(
    new SwarmClient({ baseUrl: address, user: "reviewer", ticket: () => ticket }).check(),
  ).rejects.toMatchObject({ kind: "network", code: "ECONNREFUSED" });
});

test("a list can ask for several states", async () => {
  const seen: string[][] = [];
  const swarm = client((url) => {
    if (url.pathname.endsWith("/api/version")) return Response.json(version);
    seen.push(url.searchParams.getAll("state[]"));
    return Response.json({ reviews: [], lastSeen: null, totalCount: 0 });
  });
  await swarm.list({ state: ["needsReview", "approved"] });
  await swarm.list({ state: "rejected" });
  await swarm.list();
  expect(seen).toEqual([["needsReview", "approved"], ["rejected"], []]);
});

test("a list can ask for the reviews of one changelist", async () => {
  const seen: (string | null)[] = [];
  const swarm = client((url) => {
    if (url.pathname.endsWith("/api/version")) return Response.json(version);
    seen.push(url.searchParams.get("change[]"));
    return Response.json({ reviews: [], lastSeen: null, totalCount: 0 });
  });
  await swarm.list({ change: 8 });
  await expect(swarm.list({ change: 0 })).rejects.toThrow();
  expect(seen).toEqual(["8"]);
});
