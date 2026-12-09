import { setTimeout as delay } from "node:timers/promises";
import { connect } from "node:net";
import { afterEach, expect, test } from "vite-plus/test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProfileStore, UiStateStore } from "@rip4/core";
import type { Outcome, Push, RowList } from "../src/shared/api.ts";
import { mapAssets } from "../src/server/assets.ts";
import type { TransportPool } from "../src/server/host-pool.ts";
import type { AppPlatform } from "../src/server/platform.ts";
import { startWeb, type WebServer } from "../src/server/server.ts";

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
});

const quiet: AppPlatform = {
  inform: async () => {},
  fatal: () => {},
  quitWhileRunning: async () => "quit",
};

async function serve() {
  const dir = mkdtempSync(join(tmpdir(), "rip4-web-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "home", "projects"), { recursive: true });
  writeFileSync(join(dir, "home", "ca.pem"), "x");
  let closed = 0;
  const pool: TransportPool = {
    open: () => {
      throw new Error("no Perforce in this test");
    },
    close: async () => {
      closed++;
    },
  };
  const server = await startWeb({
    pool,
    assets: mapAssets(
      new Map([
        ["index.html", async () => new TextEncoder().encode("<!doctype html>")],
        ["assets/app-1.js", async () => new TextEncoder().encode("1")],
      ]),
    ),
    app: quiet,
    home: join(dir, "home"),
    env: {},
    cwd: dir,
    profiles: new ProfileStore(join(dir, "profiles.json")),
    ui: new UiStateStore(join(dir, "ui-state.json")),
    keys: join(dir, "keys.json"),
  });
  cleanup.push(() => server.stop());
  return { server, dir, closed: () => closed };
}

/** What the page's requests carry once the key bought the cookie. */
const admitted = (server: WebServer) => ({
  Cookie: `rip4-${server.port}=${server.key}`,
  Origin: server.origin,
});

/** A tab: its socket, the pushes it received, and API calls under its id. */
async function tab(server: WebServer) {
  const pushes: Push[] = [];
  const waiting: [(push: Push) => boolean, (push: Push) => void][] = [];
  const socket = new WebSocket(`${server.origin.replace("http", "ws")}/socket`, {
    headers: admitted(server),
  } as unknown as string[]);
  const hello = Promise.withResolvers<string>();
  socket.addEventListener("message", ({ data }) => {
    const push = JSON.parse(String(data)) as Push;
    if (push.type === "hello") return hello.resolve(push.tab);
    const index = waiting.findIndex(([match]) => match(push));
    if (index < 0) return pushes.push(push);
    waiting.splice(index, 1)[0]![1](push);
  });
  cleanup.push(() => socket.close());
  const id = await hello.promise;
  const call = async <T>(op: string, ...args: unknown[]): Promise<Outcome<T>> => {
    const response = await fetch(`${server.origin}/api`, {
      method: "POST",
      headers: { ...admitted(server), "Content-Type": "application/json", "X-Rip4-Tab": id },
      body: JSON.stringify({ op, args }),
    });
    expect(response.status).toBe(200);
    return (await response.json()) as Outcome<T>;
  };
  const next = <T extends Push["type"]>(type: T) =>
    new Promise<Extract<Push, { type: T }>>((resolve) => {
      const seen = pushes.find((push) => push.type === type);
      if (seen) {
        pushes.splice(pushes.indexOf(seen), 1);
        resolve(seen as Extract<Push, { type: T }>);
      } else waiting.push([(push) => push.type === type, resolve as (push: Push) => void]);
    });
  return { id, socket, call, next };
}

test("assets are the allowlist only, with the CSP header", async () => {
  const { server } = await serve();
  const get = (path: string) => fetch(`${server.origin}${path}`, { headers: admitted(server) });
  const page = await get("/");
  expect(page.status).toBe(200);
  expect(await page.text()).toBe("<!doctype html>");
  expect(page.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
  expect((await get("/assets/app-1.js")).status).toBe(200);
  for (const path of [
    "/assets/missing.js",
    "/../etc/passwd",
    "/assets/app-1.js?x=1",
    "/src/main.tsx",
  ])
    expect((await get(path)).status).toBe(404);
  expect((await get("/api")).status).toBe(405);
});

test("without the run's cookie only the unlock page is served, and only the key buys it", async () => {
  const { server } = await serve();
  expect(server.url).toBe(`${server.origin}/#key=${server.key}`);
  const page = await fetch(`${server.origin}/`);
  expect(page.status).toBe(200);
  expect(await page.text()).toContain('<script src="/unlock.js">');
  expect(page.headers.get("content-security-policy")).toContain("script-src 'self'");
  expect((await fetch(`${server.origin}/unlock.js`)).status).toBe(200);
  expect((await fetch(`${server.origin}/assets/app-1.js`)).status).toBe(401);
  expect(
    (await fetch(`${server.origin}/socket`, { headers: { Origin: server.origin } })).status,
  ).toBe(401);
  const api = await fetch(`${server.origin}/api`, {
    method: "POST",
    headers: { Origin: server.origin },
    body: "{}",
  });
  expect(api.status).toBe(401);
  const wrongCookie = await fetch(`${server.origin}/assets/app-1.js`, {
    headers: { Cookie: `rip4-${server.port}=${"x".repeat(server.key.length)}` },
  });
  expect(wrongCookie.status).toBe(401);

  const exchange = (key: unknown, origin = server.origin) =>
    fetch(`${server.origin}/session`, {
      method: "POST",
      headers: { Origin: origin, "Content-Type": "application/json" },
      body: JSON.stringify({ key }),
    });
  expect((await exchange("wrong")).status).toBe(401);
  expect((await exchange(server.key, "http://evil.test")).status).toBe(403);
  const bought = await exchange(server.key);
  expect(bought.status).toBe(204);
  const cookie = bought.headers.get("set-cookie") ?? "";
  expect(cookie).toBe(`rip4-${server.port}=${server.key}; HttpOnly; SameSite=Strict; Path=/`);
});

test("a wrong Host, Origin or fetch site is refused on every path", async () => {
  const { server } = await serve();
  /** The status of a hand-written request: fetch would set Host and Origin itself. */
  const raw = async (lines: string[]) => {
    const reply = Promise.withResolvers<string>();
    const chunks: string[] = [];
    const conn = await new Promise<import("node:net").Socket>((resolve, reject) => {
      const socket = connect(server.port, "127.0.0.1", () => resolve(socket));
      socket.once("error", reject);
      socket.on("data", (data: Buffer) => {
        chunks.push(data.toString("utf8"));
        if (chunks.join("").includes("\r\n\r\n")) reply.resolve(chunks.join(""));
      });
    });
    conn.write(`${lines.join("\r\n")}\r\n\r\n`);
    const text = await reply.promise;
    conn.end();
    return Number(/^HTTP\/1\.1 (\d+)/.exec(text)?.[1]);
  };
  const cookie = `Cookie: rip4-${server.port}=${server.key}`;
  // DNS rebinding: the right address under another name.
  expect(await raw(["GET / HTTP/1.1", "Host: evil.test", cookie])).toBe(403);
  expect(await raw(["GET / HTTP/1.1", `Host: localhost:${server.port}`, cookie])).toBe(403);
  expect(await raw(["GET / HTTP/1.1", `Host: 127.0.0.1:${server.port}`, cookie])).toBe(200);
  // A page elsewhere cannot use the API, even with the cookie.
  for (const origin of ["Origin: http://evil.test", "Origin: null", ""])
    expect(
      await raw(
        [
          "POST /api HTTP/1.1",
          `Host: 127.0.0.1:${server.port}`,
          cookie,
          origin,
          "Content-Length: 2",
        ].filter(Boolean),
      ),
    ).toBe(403);
  // A cross-site navigation or subresource load is refused too.
  expect(
    await raw([
      "GET / HTTP/1.1",
      `Host: 127.0.0.1:${server.port}`,
      cookie,
      "Sec-Fetch-Site: cross-site",
    ]),
  ).toBe(403);
  expect(
    await raw(["GET / HTTP/1.1", `Host: 127.0.0.1:${server.port}`, cookie, "Sec-Fetch-Site: none"]),
  ).toBe(200);
  // The socket from another origin.
  expect(
    await raw([
      "GET /socket HTTP/1.1",
      `Host: 127.0.0.1:${server.port}`,
      cookie,
      "Origin: http://evil.test",
      "Connection: Upgrade",
      "Upgrade: websocket",
      "Sec-WebSocket-Version: 13",
      "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
    ]),
  ).toBe(403);
});

test("the API answers only a tab with an open socket", async () => {
  const { server } = await serve();
  const refused = await fetch(`${server.origin}/api`, {
    method: "POST",
    headers: { ...admitted(server), "X-Rip4-Tab": "00000000-0000-0000-0000-000000000000" },
    body: JSON.stringify({ op: "state", args: [] }),
  });
  expect(refused.status).toBe(409);
  const one = await tab(server);
  const state = await one.call<{ version: number }>("state");
  expect(state.ok).toBe(true);
  const bad = await one.call("command", "rm -rf");
  expect(bad.ok).toBe(false);
  // Tabs do not share handles: a second tab's request names its own.
  const two = await tab(server);
  expect(two.id).not.toBe(one.id);
});

test("removing a connection waits for the tab's consent, and a decline keeps it", async () => {
  const { server } = await serve();
  const page = await tab(server);
  expect((await page.call("save", { name: "Lab", port: "localhost:1666", user: "me" })).ok).toBe(
    true,
  );
  const rows = await page.call<RowList>("list", "profiles", "");
  const row = rows.ok && rows.value.rows.find((item) => item.label.includes("Lab"));
  if (!row) throw new Error("saved connection missing");

  const declined = page.call("remove", row.id);
  const asked = await page.next("consent");
  expect(asked.kind).toBe("remove");
  expect(asked.text.message).toContain("Lab");
  expect((await page.call("consent", asked.id, false)).ok).toBe(true);
  await declined;
  // An answered consent cannot be answered again.
  expect((await page.call("consent", asked.id, true)).ok).toBe(false);
  let after = await page.call<RowList>("list", "profiles", "");
  expect(after.ok && after.value.rows.some((item) => item.id === row.id)).toBe(true);

  const accepted = page.call("remove", row.id);
  const again = await page.next("consent");
  await page.call("consent", again.id, true);
  expect((await accepted).ok).toBe(true);
  after = await page.call<RowList>("list", "profiles", "");
  expect(after.ok && after.value.rows.some((item) => item.label.includes("Lab"))).toBe(false);
});

test("a consent is declined when its tab closes", async () => {
  const { server } = await serve();
  const page = await tab(server);
  await page.call("save", { name: "Lab", port: "localhost:1666", user: "me" });
  const rows = await page.call<RowList>("list", "profiles", "");
  const row = rows.ok && rows.value.rows.find((item) => item.label.includes("Lab"));
  if (!row) throw new Error("saved connection missing");
  const second = await tab(server);
  void page.call("remove", row.id).catch(() => undefined);
  await page.next("consent");
  page.socket.close();
  // The other tab still sees the connection: closing declined the removal.
  await delay(100);
  const after = await second.call<RowList>("list", "profiles", "");
  expect(after.ok && after.value.rows.some((item) => item.label.includes("Lab"))).toBe(true);
});

test("quit stops the server and closes the session hosts", async () => {
  const { server, closed } = await serve();
  const page = await tab(server);
  const reply = await page.call<{ running: string[] }>("quit", false);
  expect(reply.ok && reply.value.running).toEqual([]);
  expect(await page.next("stopped")).toEqual({ type: "stopped" });
  await server.stopped;
  expect(closed()).toBe(1);
  expect(await fetch(server.origin).catch(() => "refused")).toBe("refused");
});
