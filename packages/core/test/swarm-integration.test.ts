import { setTimeout as delay } from "node:timers/promises";
/**
 * SwarmIntegration against the real pinned p4d (secure defaults, session host)
 * and a loopback HTTPS stand-in for Swarm signed by a test-only private CA.
 * The stand-in serves only the shapes the client's own unit tests use; the
 * real Swarm is exercised by the opt-in live suite (swarm-provider-live).
 */
import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer, type Server } from "node:https";
import net from "node:net";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { LabServer, LAB_PASSWORD } from "@rip4/testkit";
import { supportedSwarmVersion } from "@rip4/swarm";
import type { ConnectionSettings } from "@rip4/p4";
import { openTestHost } from "../../p4-native/test/fixture-host.ts";
import {
  connect,
  ProfileStore,
  resolveSettings,
  shellSource,
  ShellController,
  type ConnectionPrompts,
  type ConnectionSession,
  type SwarmWatch,
} from "../src/index.ts";

const fixtures = join(import.meta.dirname, "fixtures");
const caFile = join(fixtures, "swarm-loopback-cert.pem");
let lab: LabServer;
let settings: ConnectionSettings;
let session: ConnectionSession;
const asked: string[] = [];
let password = LAB_PASSWORD;
const prompts: ConnectionPrompts = {
  trust: () => true,
  prompt: (prompt) => {
    asked.push(prompt.text);
    return password;
  },
};
const seen: { path: string; authorization?: string }[] = [];
let reported = supportedSwarmVersion;
/** How the stand-in answers the review list: normally, with a server error, or after a delay. */
let listing: { mode: "ok" | "fail" | "slow"; at: number[]; closed: number } = {
  mode: "ok",
  at: [],
  closed: 0,
};
let swarm: Server;
let url: string;

beforeAll(async () => {
  lab = await LabServer.start({ secure: true, ssl: false });
  settings = (await resolveSettings({ cwd: lab.base, env: lab.env() })).settings;
  session = await connect(openTestHost, settings, prompts);
  swarm = createServer(
    {
      key: readFileSync(join(fixtures, "swarm-loopback-key.pem")),
      cert: readFileSync(caFile),
    },
    (request, response) => {
      seen.push({
        path: request.url ?? "",
        ...(request.headers.authorization ? { authorization: request.headers.authorization } : {}),
      });
      const json = (value: unknown) =>
        response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(value));
      if (request.url === "/api/version")
        return json({ version: reported, apiVersions: [9, 10, 11], year: "2026" });
      if (request.url?.startsWith("/api/v9/reviews?")) {
        listing.at.push(performance.now());
        if (listing.mode === "fail") return response.writeHead(500).end();
        if (listing.mode === "slow") {
          const timer = setTimeout(() => json({ reviews: [], lastSeen: null, totalCount: 0 }), 400);
          response.on("close", () => {
            if (!response.writableEnded) listing.closed++;
            clearTimeout(timer);
          });
          return;
        }
        return json({
          reviews: [
            {
              id: 9,
              author: "other",
              description: "Polled review",
              state: "needsReview",
              participants: { other: [] },
            },
          ],
          lastSeen: 9,
          totalCount: 1,
        });
      }
      response.writeHead(404).end();
    },
  );
  await new Promise<void>((done) => swarm.listen(0, "127.0.0.1", done));
  url = "https://127.0.0.1:" + (swarm.address() as AddressInfo).port;
}, 60_000);
afterAll(async () => {
  await session?.close();
  swarm?.closeAllConnections();
  await new Promise<void>((done) => (swarm ? swarm.close(() => done()) : done()));
  await lab?.stop();
});

/** A shell on its own session (closing a shell closes its session). */
async function open(store: ProfileStore, profile: string) {
  const own = await connect(openTestHost, settings, prompts);
  const shell = new ShellController();
  await shell.replace(shellSource(own, { profile, port: lab.p4port, store }));
  return shell;
}
async function shellFor(name: string) {
  const store = new ProfileStore(join(lab.base, "config-" + name, "connections.json"));
  const profile = await store.save({ name, port: lab.p4port, user: "dev" });
  const shell = await open(store, profile.id);
  asked.length = 0;
  return { shell, store, profile };
}

/** Counts every in-process fetch and TCP connect (node:http, node:https and node:net all connect a Socket). */
function tripwire() {
  const calls: string[] = [];
  const fetch = globalThis.fetch;
  const connect = net.Socket.prototype.connect;
  globalThis.fetch = (async () => {
    calls.push("fetch");
    throw new Error("tripwire: no HTTP request is allowed");
  }) as unknown as typeof globalThis.fetch;
  net.Socket.prototype.connect = function (this: net.Socket, ...args: unknown[]) {
    const first = args[0] as { path?: unknown } | string | undefined;
    // An IPC path is the session host, not a network connection.
    if (!(typeof first === "string" || (first && typeof first === "object" && first.path)))
      calls.push("socket");
    return (connect as (...a: unknown[]) => net.Socket).apply(this, args);
  } as typeof connect;
  return {
    calls,
    restore() {
      globalThis.fetch = fetch;
      net.Socket.prototype.connect = connect;
    },
  };
}

test("with no Swarm URL the core makes no HTTP request or TCP connection", async () => {
  const trap = tripwire();
  try {
    // The trap itself must see both kinds of traffic.
    await expect(fetch("https://127.0.0.1:1/")).rejects.toThrow("tripwire");
    await new Promise<void>((done) => net.connect(1, "127.0.0.1").on("error", () => done()));
    expect(trap.calls).toEqual(["fetch", "socket"]);
    trap.calls.length = 0;

    const { shell } = await shellFor("off");
    const integration = shell.requireSwarm();
    await integration.load();
    await integration.suggest();
    expect(integration.status.enabled).toBe(false);
    await expect(integration.call("list", { filter: "all" })).rejects.toThrow("Swarm is off");
    integration.watch({ kind: "list", filter: "all" });
    await delay(50);
    integration.watch(undefined);
    await shell.replace(undefined);
    expect(trap.calls).toEqual([]);
  } finally {
    trap.restore();
  }
});

test("configure issues an all-hosts ticket in memory after consent; load never prompts", async () => {
  const tickets = settings.env!.P4TICKETS!;
  const before = await readFile(tickets, "utf8");
  const { shell, store, profile } = await shellFor("on");
  seen.length = 0;
  const integration = shell.requireSwarm();
  // The pinned build has no warning; the CA is the only trust for the loopback certificate.
  await integration.configure(url, { caFile });
  // The status names the approved URL and that a private CA is trusted, never the CA path.
  expect(integration.status).toMatchObject({ enabled: true, url, privateCa: true });
  expect(JSON.stringify(integration.status)).not.toContain(caFile);
  expect(integration.status.warning).toBeUndefined();
  expect(asked).toHaveLength(1);
  expect(asked[0]).toContain(`Swarm at ${url} needs a Perforce ticket valid from any host`);
  expect(asked[0]).toContain("Enter password:");
  const sent = seen.find((entry) => entry.authorization)?.authorization ?? "";
  const [user, ticket] = Buffer.from(sent.replace(/^Basic /, ""), "base64")
    .toString("utf8")
    .split(":");
  expect(user).toBe("dev");
  expect(ticket).toMatch(/^[A-F0-9]{32}$/);
  // The ticket is a real Perforce ticket and was not written to the ticket file.
  expect((await lab.p4(["-P", ticket!, "login", "-s"])).exitCode).toBe(0);
  expect(await readFile(tickets, "utf8")).toBe(before);
  expect((await store.read()).profiles.find((p) => p.id === profile.id)?.swarm).toEqual({
    url,
    port: lab.p4port,
    user: "dev",
    caFile,
  });

  // The held ticket serves later requests without another prompt.
  await integration.call("list", { filter: "all" });
  expect(asked).toHaveLength(1);

  // A restored binding probes the version anonymously and does not prompt.
  seen.length = 0;
  const restored = await open(store, profile.id);
  await restored.requireSwarm().load();
  expect(restored.requireSwarm().status.enabled).toBe(true);
  expect(asked).toHaveLength(1);
  expect(seen.every((entry) => entry.path === "/api/version" && !entry.authorization)).toBe(true);
  // Background refresh never prompts: without a ticket it waits.
  restored.requireSwarm().watch({ kind: "list", filter: "all" });
  await delay(50);
  restored.requireSwarm().watch(undefined);
  expect(asked).toHaveLength(1);
  await restored.replace(undefined);
  await shell.replace(undefined);
});

test("a newer build warns, an older build or untrusted certificate disables, a wrong password fails", async () => {
  const { shell } = await shellFor("gate");
  const integration = shell.requireSwarm();
  try {
    reported = supportedSwarmVersion.replace("3138518", "3138600");
    await integration.configure(url, { caFile });
    expect(integration.status.warning).toContain("newer than the tested build 3138518");

    reported = supportedSwarmVersion.replace("3138518", "3138000");
    await expect(integration.configure(url, { caFile })).rejects.toMatchObject({
      kind: "version",
    });
    expect(integration.status.enabled).toBe(false);
    reported = supportedSwarmVersion;

    await expect(integration.configure(url)).rejects.toMatchObject({ kind: "tls" });
    expect(integration.status).toMatchObject({ enabled: false });
    expect(integration.status.status).toContain("not accepted");

    password = "wrong-password";
    await expect(integration.configure(url, { caFile })).rejects.toMatchObject({
      kind: "authentication",
    });
    expect(integration.status.status).toContain("Password invalid.");
  } finally {
    password = LAB_PASSWORD;
    reported = supportedSwarmVersion;
    await shell.replace(undefined);
  }
});

test("core polls the watched queue with backoff and jitter, and a new target aborts the request in flight", async () => {
  const { shell } = await shellFor("poll");
  const integration = shell.requireSwarm();
  try {
    await integration.configure(url, { caFile });
    integration.pollTiming = { baseMs: 20, maxMs: 160, jitter: 0.2 };
    listing = { mode: "ok", at: [], closed: 0 };
    integration.watch({ kind: "list", filter: "all" });
    for (let i = 0; i < 100 && !integration.status.feed; i++) await delay(10);
    expect(integration.status.feed).toMatchObject({
      target: { kind: "list", filter: "all" },
      reply: { reviews: [{ id: 9, description: "Polled review" }] },
    });
    // Watching the same target again keeps the one timer.
    integration.watch({ kind: "list", filter: "all" });

    // Failures double the interval up to the ceiling; jitter keeps each within 20%.
    listing = { mode: "fail", at: [], closed: 0 };
    const before = integration.status.feed!.serial;
    for (let i = 0; i < 200 && listing.at.length < 6; i++) await delay(10);
    const gaps = listing.at.slice(1).map((at, i) => at - listing.at[i]!);
    expect(gaps.length).toBeGreaterThanOrEqual(5);
    expect(gaps.at(-1)!).toBeGreaterThan(gaps[0]! * 2);
    expect(Math.max(...gaps)).toBeLessThan(160 * 1.2 + 60);
    expect(integration.status.feed!.serial).toBe(before);

    // A slow request is aborted when the target changes, and nothing is published for it.
    listing = { mode: "slow", at: [], closed: 0 };
    integration.pollTiming = { baseMs: 20, maxMs: 20, jitter: 0 };
    integration.watch({ kind: "list", filter: "mine" });
    for (let i = 0; i < 100 && !listing.at.length; i++) await delay(10);
    expect(listing.at.length).toBe(1);
    integration.watch(undefined);
    for (let i = 0; i < 100 && !listing.closed; i++) await delay(10);
    expect(listing.closed).toBe(1);
    await delay(450);
    expect(integration.status.feed!.serial).toBe(before);
    expect(listing.at.length).toBe(1);
    expect(() =>
      integration.watch({ kind: "list", filter: "nobody" } as unknown as SwarmWatch),
    ).toThrow("Invalid Swarm queue");
  } finally {
    listing = { mode: "ok", at: [], closed: 0 };
    await shell.replace(undefined);
  }
});
