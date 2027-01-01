import { setTimeout as delay } from "node:timers/promises";
// Session host behaviour against the real p4d: lanes, time-based flushing,
// cancellation that the native call cannot see, and the record size bound.
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, connect, type Server, type Socket } from "node:net";
import { basename, join } from "node:path";
import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import {
  CliTransport,
  collect,
  laneFor,
  P4,
  P4CommandError,
  authIssue,
  type ConnectionSettings,
  type Transport,
} from "@rip4/p4";
import { LAB_PASSWORD, LabServer, seed } from "@rip4/testkit";
import { defaultLibraryPath } from "../src/executable.ts";
import { openTestHost } from "./fixture-host.ts";

let server: LabServer;
let settings: ConnectionSettings;
beforeAll(async () => {
  server = await LabServer.start();
  await seed(server);
  settings = {
    port: server.p4port,
    user: "dev",
    client: "dev-main",
    cwd: server.workspaceRoot("dev-main"),
    env: server.env(),
  };
}, 30000);
afterAll(() => server?.stop());

async function listen(proxy: Server): Promise<number> {
  await new Promise<void>((ok) => proxy.listen(0, "127.0.0.1", ok));
  const address = proxy.address();
  if (!address || typeof address === "string") throw new Error("missing fixture address");
  return address.port;
}

test("transfer commands default to their own lane", () => {
  for (const command of ["sync", "submit", "shelve", "unshelve", "reconcile", "clean", "resolve"])
    expect(laneFor(command)).toBe("transfer");
  for (const command of ["info", "fstat", "opened", "describe", "print", "changes"])
    expect(laneFor(command)).toBe("interactive");
});

test("a stalled sync does not delay info for the same server and user", async () => {
  const transport = openTestHost(settings);
  try {
    // Progress records flush one by one; holding the iterator after the first
    // exhausts the two output credits, so the sync's worker blocks.
    const stalled = transport
      .run("sync", ["-f", "//depot/..."], { progress: true })
      [Symbol.asyncIterator]();
    expect((await stalled.next()).done).toBe(false);
    await delay(200);
    const info = await new P4(transport).withSignal(AbortSignal.timeout(3000)).info();
    expect(info.userName).toBe("dev");
    await stalled.return?.(undefined);
  } finally {
    await transport.close();
  }
}, 15000);

test("a prompt-blocked command on the transfer lane does not delay the interactive lane", async () => {
  const transport = openTestHost(settings);
  const controller = new AbortController();
  let prompted!: () => void;
  const waiting = new Promise<void>((ok) => {
    prompted = ok;
  });
  try {
    const blocked = collect(
      transport.run("passwd", [], {
        lane: "transfer",
        signal: controller.signal,
        onPrompt: (_prompt, signal) => {
          prompted();
          return new Promise((_ok, reject) =>
            signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
          );
        },
      }),
    );
    void blocked.catch(() => {});
    await waiting;
    const info = await new P4(transport).withSignal(AbortSignal.timeout(3000)).info();
    expect(info.userName).toBe("dev");
    controller.abort();
    await expect(blocked).rejects.toMatchObject({ name: "AbortError" });
  } finally {
    await transport.close();
  }
}, 15000);

test("a slow stream delivers records before it ends, not only on size", async () => {
  const folder = join(settings.cwd!, "trickle");
  mkdirSync(folder);
  for (let i = 0; i < 200; i++) writeFileSync(join(folder, `${i}.txt`), "trickle\n");
  await server.p4(["add", "trickle/..."], { client: "dev-main", cwd: settings.cwd! });
  await server.p4(["submit", "-d", "Trickle fixture", "trickle/..."], {
    client: "dev-main",
    cwd: settings.cwd!,
  });
  // Pace server-to-client bytes to about 100 KiB/s. The whole fstat is well
  // under one 64 KiB batch, so only the time-based flush can deliver early.
  const sockets = new Set<Socket>();
  const proxy = createServer((client) => {
    const upstream = connect(server.port, "127.0.0.1");
    for (const socket of [client, upstream]) {
      sockets.add(socket);
      socket.on("error", () => {});
      socket.once("close", () => {
        client.destroy();
        upstream.destroy();
      });
    }
    client.pipe(upstream);
    upstream.on("data", (data: Buffer) => {
      upstream.pause();
      let at = 0;
      const pump = () => {
        if (at >= data.length) return upstream.resume();
        client.write(data.subarray(at, at + 1024));
        at += 1024;
        setTimeout(pump, 10);
      };
      pump();
    });
  });
  const transport = openTestHost({ ...settings, port: `127.0.0.1:${await listen(proxy)}` });
  try {
    const p4 = new P4(transport);
    await p4.info();
    const arrived: number[] = [];
    for await (const _record of p4.fstatStream(["//depot/trickle/..."]))
      arrived.push(performance.now());
    expect(arrived.length).toBe(200);
    const last = arrived.at(-1)!;
    expect(last - arrived[0]!).toBeGreaterThan(300);
    // Records after the first arrived well before the end of the stream.
    expect(arrived.slice(1).filter((at) => last - at > 150).length).toBeGreaterThan(0);
  } finally {
    await transport.close();
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((ok) => proxy.close(() => ok()));
  }
}, 30000);

/** A listener that accepts and never speaks. */
async function silentServer() {
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
  });
  const port = `127.0.0.1:${await listen(server)}`;
  return {
    port,
    server,
    sockets,
    close() {
      for (const socket of sockets) socket.destroy();
      server.close();
    },
  };
}

test("a cancel stops a connect to a server that accepts and never answers", async () => {
  // R01-11, observed on 2026.1/3141402: ClientApi::Init waits for the server's
  // first reply. Before libp4x ABI 5 it did not poll for cancellation there, so
  // each cancel retired a worker after the 2 s grace, and retired workers
  // count toward the host's cap of 16.
  const silent = await silentServer();
  const transport = openTestHost(settings);
  try {
    for (let attempt = 0; attempt < 17; attempt++) {
      const stuck = new AbortController();
      const hanging = collect(
        transport.with({ port: silent.port }).run("info", [], { signal: stuck.signal }),
      );
      void hanging.catch(() => {});
      await delay(100);
      const cancelledAt = performance.now();
      stuck.abort();
      await expect(hanging).rejects.toMatchObject({ name: "AbortError" });
      expect(performance.now() - cancelledAt).toBeLessThan(1000);
    }
    expect((await new P4(transport).info()).userName).toBe("dev");
  } finally {
    silent.close();
    await transport.close();
  }
}, 20000);

test("a connect to a server that never answers fails after the connect timeout", async () => {
  // Plain: libp4x's own 10 s deadline on Init. TLS: the handshake does not
  // poll, so ssl.client.timeout (10 s, set by libp4x) bounds it.
  const silent = await silentServer();
  const transport = openTestHost(settings);
  try {
    const startedAt = performance.now();
    const plain = collect(transport.with({ port: silent.port }).run("info", []));
    const tls = collect(transport.with({ port: `ssl:${silent.port}` }).run("info", []));
    await expect(plain).rejects.toThrow(/did not answer within 10 seconds/);
    await expect(tls).rejects.toThrow(
      /SSL connect to ssl:127\.0\.0\.1:\d+ timed out|could not connect to ssl:127\.0\.0\.1:\d+ within 12 seconds/,
    );
    expect(performance.now() - startedAt).toBeLessThan(14000);
    expect((await new P4(transport).info()).userName).toBe("dev");
  } finally {
    silent.close();
    await transport.close();
  }
}, 30000);

test("a cancel the native call cannot see retires that connection only", async () => {
  // The TLS handshake inside ClientApi::Init does not poll for cancellation
  // (observed on 2026.1/3141402), so a cancel there is one the native call
  // cannot see until ssl.client.timeout.
  const sockets = new Set<Socket>();
  const silent = createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
  });
  const silentPort = `ssl:127.0.0.1:${await listen(silent)}`;
  const transport = openTestHost(settings);
  try {
    // An unrelated command in flight on another connection, waiting on a prompt.
    let prompted!: () => void;
    const waiting = new Promise<void>((ok) => {
      prompted = ok;
    });
    const other = new AbortController();
    let otherSettled = false;
    const inFlight = collect(
      transport.with({ user: "alice", client: "alice-main" }).run("passwd", [], {
        signal: other.signal,
        onPrompt: (_prompt, signal) => {
          prompted();
          return new Promise((_ok, reject) =>
            signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
          );
        },
      }),
    ).finally(() => {
      otherSettled = true;
    });
    void inFlight.catch(() => {});
    await waiting;
    const pid = transport.hostPid;

    const stuck = new AbortController();
    const hanging = collect(
      transport.with({ port: silentPort }).run("info", [], { signal: stuck.signal }),
    );
    void hanging.catch(() => {});
    // Queued behind the stuck command on the same connection.
    const queued = collect(transport.with({ port: silentPort }).run("info", []));
    void queued.catch(() => {});
    await delay(200);
    const cancelledAt = performance.now();
    stuck.abort();
    await expect(hanging).rejects.toMatchObject({ name: "AbortError" });
    expect(performance.now() - cancelledAt).toBeLessThan(4000);

    // The queued command moved to a fresh worker and really ran: with the
    // listener closed it fails to connect instead of waiting for ever.
    // close() stops accepting at once; its callback waits for open sockets.
    silent.close();
    await expect(queued).rejects.toThrow(/connect/i);

    expect(transport.hostPid).toBe(pid);
    expect(otherSettled).toBe(false);
    expect((await new P4(transport).info()).userName).toBe("dev");
    other.abort();
    await expect(inFlight).rejects.toMatchObject({ name: "AbortError" });
  } finally {
    for (const socket of sockets) socket.destroy();
    await transport.close();
  }
}, 20000);

test("the host bounds a connect P4API does not, and stuck connects leave the live cap free", async () => {
  // R01-12. A TCP connect to an address that never answers SYN polls no
  // KeepAlive inside ClientApi::Init and lasts the operating system's connect
  // timeout (75 s observed on macOS 27.2 with p4 2026.1/3141402 and
  // 10.255.255.1; net.maxwait does not bound it). A blackhole cannot be made
  // reliably on loopback without privileges, so this uses the TLS handshake
  // to a silent listener, which also polls nothing until ssl.client.timeout
  // (10 s), with the host's 12 s connect deadline lowered to 1 s.
  const sockets = new Set<Socket>();
  const silent = createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
  });
  const silentPort = `ssl:127.0.0.1:${await listen(silent)}`;
  const transport = openTestHost({
    ...settings,
    env: { ...settings.env, RIP4_CONNECT_DEADLINE_MS: "1000" },
  });
  try {
    const wave = async (from: number) => {
      const startedAt = performance.now();
      // As many stuck connections as the live cap, each its own identity.
      const results = await Promise.allSettled(
        Array.from({ length: 16 }, (_, index) =>
          collect(
            transport.with({ port: silentPort, user: `stuck${from + index}` }).run("info", []),
          ),
        ),
      );
      for (const result of results) {
        expect(result.status).toBe("rejected");
        expect((result as PromiseRejectedResult).reason).toMatchObject({
          name: "P4ConnectionError",
          during: "connect",
        });
        expect(String((result as PromiseRejectedResult).reason)).toMatch(
          /could not connect to ssl:127\.0\.0\.1:\d+ within 1 seconds/,
        );
      }
      // Before the 10 s of ssl.client.timeout, so it was the host's deadline that ended them.
      expect(performance.now() - startedAt).toBeLessThan(9000);
    };
    await wave(0);
    // Before R01-12 the 16 retired workers counted toward the cap of 16, so a
    // new connection was refused with "connection limit reached".
    expect((await new P4(transport).info()).userName).toBe("dev");
    // Retired workers have their own bound (32) until their native calls return.
    await wave(16);
    await expect(
      collect(transport.with({ port: silentPort, user: "stuck32" }).run("info", [])),
    ).rejects.toThrow(/32 connections are still waiting for the operating system/);
  } finally {
    for (const socket of sockets) socket.destroy();
    silent.close();
    await transport.close();
  }
}, 30000);

test("a record over the size bound is reported as such, not as a cancel", async () => {
  const path = "//depot/src/app.ts";
  await server.p4(["attribute", "-f", "-i", "-n", "oversize", path], {
    client: "dev-main",
    cwd: settings.cwd!,
    stdin: Buffer.alloc(17 * 1024 * 1024, 0x61),
  });
  const transport = openTestHost(settings);
  try {
    await expect(collect(transport.run("fstat", ["-Oa", path]))).rejects.toThrow(
      /larger than rip4's 16 MiB bound/,
    );
    expect((await new P4(transport).info()).userName).toBe("dev");
  } finally {
    await transport.close();
    await server.p4(["attribute", "-f", "-n", "oversize", path], { client: "dev-main" });
  }
}, 30000);

test("reused per-owner control buffers cleanly handle burst sequential and queued commands (slice 22)", async () => {
  const transport = openTestHost(settings);
  const p4 = new P4(transport);
  try {
    // 100 sequential commands reusing the same owner control block
    for (let i = 0; i < 100; i++) {
      const info = await p4.info();
      expect(info.userName).toBe("dev");
    }
    // 12 concurrent queued commands sharing one owner lane
    const results = await Promise.all(
      Array.from({ length: 12 }, () => p4.run("files", ["//depot/src/app.ts"])),
    );
    for (const res of results) {
      expect(res.records[0]?.depotFile).toBe("//depot/src/app.ts");
    }
  } finally {
    await transport.close();
  }
}, 30000);

test("browser SSO (HandleUrl) stops p4 login immediately with an SSO error instead of hanging", async () => {
  const ssoServer = await LabServer.start({ secure: true });
  try {
    await ssoServer.p4(["trust", "-y"]);
    await ssoServer.p4(["login"], { stdin: `${LAB_PASSWORD}\n` });
    await ssoServer.p4(["configure", "set", "server.extensions.allow.unsigned=1"]);
    await ssoServer.p4(["configure", "set", "auth.sso.nonldap=1"]);
    const extDir = join(ssoServer.base, "sso-ext");
    await ssoServer.p4(["extension", "--sample", extDir], { cwd: ssoServer.base });
    writeFileSync(
      join(extDir, "main.lua"),
      [
        'package.path = Helix.Core.Server.GetArchDirFileName("?.lua")',
        "function GlobalConfigFields() return {} end",
        "function InstanceConfigFields() return {} end",
        'function InstanceConfigEvents() return { ["auth-pre-sso"] = "auth", ["auth-check-sso"] = "auth" } end',
        'function AuthPreSSO() return true, "unused", "https://sso.example.test/login", false end',
        "function AuthCheckSSO()",
        "  local deadline = os.time() + 15",
        "  while os.time() < deadline do end",
        '  return false, "timed out waiting for SSO"',
        "end",
        "",
      ].join("\n"),
    );
    await ssoServer.p4(["extension", "--package", extDir], { cwd: ssoServer.base });
    const pkg = join(ssoServer.base, "sso-ext.p4-extension");
    await ssoServer.p4(["extension", "--install", pkg, "--allow-unsigned", "-y"]);
    const manifest = JSON.parse(readFileSync(join(extDir, "manifest.json"), "utf8")) as {
      namespace: string;
      name: string;
    };
    const extKey = `${manifest.namespace}::${manifest.name}`;
    const globalSpec = (
      await ssoServer.p4(["extension", "--configure", extKey, "-o"])
    ).stdout.replaceAll("sampleExtensionsUser", "dev");
    await ssoServer.p4(["extension", "--configure", extKey, "-i"], {
      stdin: globalSpec,
    });
    const instSpec = (
      await ssoServer.p4(["extension", "--configure", extKey, "--name", "sso-fixture-inst", "-o"])
    ).stdout;
    await ssoServer.p4(["extension", "--configure", extKey, "--name", "sso-fixture-inst", "-i"], {
      stdin: instSpec,
    });
    await ssoServer.restart();
    const ssoTransport = openTestHost({
      port: ssoServer.p4port,
      user: "dev",
      env: { ...ssoServer.env({ user: "dev" }), P4TICKETS: join(ssoServer.base, "sso-tickets") },
    });
    try {
      const p4 = new P4(ssoTransport);
      const startedAt = performance.now();
      let caught: unknown;
      try {
        await p4.run("login", []);
      } catch (error) {
        caught = error;
      }
      const elapsed = performance.now() - startedAt;
      expect(caught).toBeInstanceOf(P4CommandError);
      const err = caught as P4CommandError;
      expect(err.message).toContain("rip4: Perforce SSO requires your usual Perforce login tool.");
      expect(err.messages.some((m) => authIssue(m) === "sso")).toBe(true);
      // Must abort promptly instead of waiting 15 s for AuthCheckSSO.
      expect(elapsed).toBeLessThan(5000);
      // The worker cleanly reset the dropped connection, so subsequent commands work.
      expect((await p4.info()).userName).toBe("dev");
    } finally {
      await ssoTransport.close();
    }
  } finally {
    await ssoServer.stop();
  }
}, 30000);

test("libraryPath selects the library, with the host's environment cleaned", async () => {
  const missing = join(server.base, "no-such-libp4x");
  const wrong = openTestHost({ ...settings, libraryPath: missing });
  try {
    await expect(collect(wrong.run("info", []))).rejects.toThrow(missing);
  } finally {
    await wrong.close();
  }
  const copy = join(server.base, `copied ${basename(defaultLibraryPath())}`);
  copyFileSync(defaultLibraryPath(), copy);
  const transport = openTestHost({ ...settings, libraryPath: copy });
  try {
    expect((await new P4(transport).info()).userName).toBe("dev");
  } finally {
    await transport.close();
  }
});

test("records larger than the poll buffer arrive whole, between small ones", async () => {
  const path = "//depot/src/app.ts";
  // Around the 256 KiB poll buffer, and well over it.
  for (const size of [256 * 1024 - 1, 256 * 1024, 5 * 1024 * 1024]) {
    const value = Buffer.alloc(size, "0123456789abcdef");
    await server.p4(["attribute", "-f", "-i", "-n", "large", path], {
      client: "dev-main",
      cwd: settings.cwd!,
      stdin: value,
    });
    const transport = openTestHost(settings);
    try {
      const { records } = await new P4(transport).run("fstat", [
        "-Oa",
        path,
        "//depot/src/util.ts",
      ]);
      expect(records.map((record) => record.depotFile)).toEqual([path, "//depot/src/util.ts"]);
      expect(records[0]!["attr-large"] === value.toString()).toBe(true);
    } finally {
      await transport.close();
    }
  }
  await server.p4(["attribute", "-f", "-n", "large", path], { client: "dev-main" });
}, 30000);

test("connections that all start at once share one loaded library", async () => {
  // ffi-rs keeps its libraries and symbols in unlocked process-wide tables; the
  // host fills them before its first worker. Every worker here makes its first call
  // at about the same time.
  for (let round = 0; round < 3; round++) {
    const transport = openTestHost(settings);
    try {
      const users = Array.from({ length: 16 }, (_, index) => `burst${index}`);
      const infos = await Promise.all(users.map((user) => new P4(transport.with({ user })).info()));
      expect(infos.map((info) => info.userName)).toEqual(users);
    } finally {
      await transport.close();
    }
  }
}, 30000);

test("a diff is command output, as from stock p4, and leaves the frame stream alone", async () => {
  const cwd = server.workspaceRoot("dev-main");
  const names = ["large.txt", "same.txt", "raw.bin"];
  const at = { client: "dev-main", cwd };
  // Larger than one batch of the host.
  const large = (word: string) =>
    Array.from({ length: 20_000 }, (_, line) => `line ${line} ${line % 2 ? word : ""}\n`).join("");
  writeFileSync(join(cwd, "large.txt"), large("before"));
  writeFileSync(join(cwd, "same.txt"), "same\n");
  writeFileSync(join(cwd, "raw.bin"), Buffer.from([0, 1, 2]));
  await server.p4(["add", ...names], at);
  for (const name of names) await server.p4(["submit", "-d", name, name], at);
  await server.p4(["edit", ...names], at);
  writeFileSync(join(cwd, "large.txt"), large("after"));
  writeFileSync(join(cwd, "raw.bin"), Buffer.from([0, 1, 3]));
  // Stock p4 would start this program, and wait for whoever closes its window.
  const native = openTestHost({ ...settings, env: { ...settings.env, P4DIFF: "false" } });
  const stock = new CliTransport({ ...settings, executable: server.toolchain.p4 });
  try {
    const diff = async (transport: Transport, flags: string[]) => {
      const { records, outputs } = await new P4(transport).run("diff", [...flags, ...names]);
      const chunks = outputs.flatMap((output) => (output.kind === "text" ? [output.data] : []));
      return {
        files: records.map((file) => file.depotFile),
        text: Buffer.concat(chunks).toString(),
      };
    };
    for (const flags of [["-du"], ["-dc1"], ["-dw"], []]) {
      const result = await diff(native, flags);
      expect(result).toEqual(await diff(stock, flags));
      expect(result.text).toContain("(... files differ ...)");
      expect(result.text.length).toBeGreaterThan(400_000);
    }
    expect((await new P4(native).info()).userName).toBe("dev");
  } finally {
    await native.close();
    await stock.close();
    await server.p4(["revert", ...names], at);
  }
}, 30_000);
