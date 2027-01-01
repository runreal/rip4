// Connections that the network ended while they were quiet, as firewalls and VPNs do.
import type { ChildProcess } from "node:child_process";
import { connect, createServer, type Socket } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import { collect, P4 } from "@rip4/p4";
import { LabServer, seed } from "@rip4/testkit";
import { openTestHost } from "./fixture-host.ts";

const IDLE_MS = 500;
const QUIET_MS = IDLE_MS + 300;

let server: LabServer;
beforeAll(async () => {
  server = await LabServer.start();
  await seed(server);
}, 30000);
afterAll(() => server?.stop());

/** A session through a proxy that can lose the connections it has, telling both sides or neither. */
async function throughProxy() {
  const pairs = new Set<{ client: Socket; upstream: Socket }>();
  let opened = 0;
  const proxy = createServer((client) => {
    opened++;
    const upstream = connect(server.port, "127.0.0.1");
    const pair = { client, upstream };
    pairs.add(pair);
    for (const socket of [client, upstream]) {
      socket.on("error", () => {});
      socket.once("close", () => {
        pairs.delete(pair);
        client.destroy();
        upstream.destroy();
      });
    }
    client.pipe(upstream).pipe(client);
  });
  await new Promise<void>((ok) => proxy.listen(0, "127.0.0.1", ok));
  const address = proxy.address();
  if (!address || typeof address === "string") throw new Error("missing proxy address");
  const cwd = server.workspaceRoot("dev-main");
  const transport = openTestHost({
    port: `127.0.0.1:${address.port}`,
    user: "dev",
    client: "dev-main",
    cwd,
    env: { ...server.env(), RIP4_IDLE_CHECK_MS: String(IDLE_MS) },
  });
  const drop = () => {
    for (const { client, upstream } of pairs) {
      client.destroy();
      upstream.destroy();
    }
  };
  return {
    p4: new P4(transport),
    transport,
    opened: () => opened,
    drop,
    /** Nothing gets through any more, and no side hears of it. */
    lose: () => {
      for (const { client, upstream } of pairs) {
        client.unpipe(upstream);
        upstream.unpipe(client);
        client.resume();
        upstream.resume();
      }
    },
    /** One command that changes something, unlike `P4.createChange`, which reads first. */
    create: (description: string) =>
      collect(
        transport.run("change", ["-i"], {
          input: { Change: "new", Client: "dev-main", User: "dev", Description: description },
        }),
      ),
    /** How often the server did it, asked without the proxy. */
    created: async (description: string) => {
      const { stdout } = await server.p4(["changes", "-l", "-s", "pending"], {
        user: "dev",
        client: "dev-main",
        cwd,
      });
      return stdout.split(description).length - 1;
    },
    close: async () => {
      await transport.close();
      drop();
      await new Promise<void>((ok) => proxy.close(() => ok()));
    },
  };
}

test.each(["drop", "lose"] as const)(
  "a change after a quiet connection was ended (%s) is made once, on a new one",
  async (end) => {
    const session = await throughProxy();
    try {
      await session.p4.info();
      session[end]();
      await delay(QUIET_MS);
      const startedAt = performance.now();
      await session.create(`Quiet ${end}`);
      expect(performance.now() - startedAt).toBeLessThan(10_000);
      expect(await session.created(`Quiet ${end}`)).toBe(1);
      expect(session.opened()).toBe(2);
    } finally {
      await session.close();
    }
  },
  30000,
);

test("a quiet connection that still answers is kept", async () => {
  const session = await throughProxy();
  try {
    await session.p4.info();
    await delay(QUIET_MS);
    await session.create("Quiet kept");
    expect(await session.created("Quiet kept")).toBe(1);
    expect(session.opened()).toBe(1);
  } finally {
    await session.close();
  }
}, 30000);

test("a command cancelled before it starts does not vouch for the connection", async () => {
  const session = await throughProxy();
  try {
    await session.p4.info();
    session.drop();
    await delay(QUIET_MS);
    // Both in one write, so that the worker finds the command cancelled already.
    const { stdin } = (
      session.transport as unknown as { shared: { host: { child: ChildProcess } } }
    ).shared.host.child;
    stdin!.cork();
    const controller = new AbortController();
    const cancelled = collect(session.transport.run("info", [], { signal: controller.signal }));
    await delay(20);
    controller.abort();
    stdin!.uncork();
    await cancelled.catch(() => {});
    await session.create("After a cancel");
    expect(await session.created("After a cancel")).toBe(1);
  } finally {
    await session.close();
  }
}, 30000);

test("a change sent on a connection that just dropped is not sent again", async () => {
  const session = await throughProxy();
  try {
    await session.p4.info();
    session.drop();
    // Too soon to be checked first.
    await expect(session.create("Just dropped")).rejects.toMatchObject({
      name: "P4ConnectionError",
      during: "command",
      message: expect.stringContaining("command not replayed"),
    });
    await session.p4.info();
    expect(await session.created("Just dropped")).toBe(0);
  } finally {
    await session.close();
  }
}, 30000);
