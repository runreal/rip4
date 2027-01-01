import { spawn } from "node:child_process";
import { createHash, randomFillSync } from "node:crypto";
import {
  existsSync,
  openSync,
  closeSync,
  readFileSync,
  mkdirSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { createServer, connect, type Socket } from "node:net";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { expect, test, beforeAll, afterAll } from "vite-plus/test";
import { collect, P4, type ConnectionSettings } from "@rip4/p4";
import { LabServer, seed } from "@rip4/testkit";
import { openTestHost } from "./fixture-host.ts";
import { frame, Kind } from "../src/wire.ts";
import { delayedLink } from "../../testkit/bench/link.ts";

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

test("host mode rejects invalid protocol versions and exits on parent EOF", async () => {
  for (const invalid of [true, false]) {
    const host = spawn(process.execPath, [
      "--import=vite-plus/register",
      "--disable-warning=ExperimentalWarning",
      resolve(import.meta.dirname, "../../../apps/tui/src/main.ts"),
      "host",
    ]);
    const exited = new Promise<number | null>((done) => host.once("close", done));
    if (invalid) host.stdin.write(frame(Kind.Hello, 0, Buffer.alloc(4)));
    host.stdin.end();
    expect(await exited).toBe(invalid ? 2 : 0);
  }
});

test("abort while waiting for an asynchronous prompt; another connection stays usable", async () => {
  const transport = openTestHost(settings);
  const controller = new AbortController();
  let prompted!: () => void;
  const waiting = new Promise<void>((ok) => {
    prompted = ok;
  });
  try {
    expect(transport.hostPid).toBeUndefined();
    const first = collect(
      transport.run("passwd", [], {
        signal: controller.signal,
        onPrompt: (_prompt, signal) => {
          prompted();
          return new Promise((_ok, reject) =>
            signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
          );
        },
      }),
    );
    void first.catch(() => {});
    await waiting;
    const other = new P4(transport.with({ user: "alice", client: "alice-main" }));
    expect((await other.info()).userName).toBe("alice");
    const when = performance.now();
    controller.abort();
    await expect(first).rejects.toMatchObject({ name: "AbortError" });
    expect(performance.now() - when).toBeLessThan(500);
    expect((await new P4(transport).info()).userName).toBe("dev");
  } finally {
    await transport.close();
  }
}, 10000);

test("a crashed host fails one in-flight request and the next request starts fresh", async () => {
  const transport = openTestHost(settings);
  try {
    let waiting!: () => void;
    const prompted = new Promise<void>((ok) => {
      waiting = ok;
    });
    const first = collect(
      transport.run("passwd", [], {
        onPrompt: () => {
          waiting();
          return new Promise(() => {});
        },
      }),
    );
    void first.catch(() => {});
    await prompted;
    const dead = transport.hostPid!;
    process.kill(dead, "SIGKILL");
    await expect(first).rejects.toThrow(/session host exited/);
    expect((await new P4(transport).info()).userName).toBe("dev");
    expect(transport.hostPid).not.toBe(dead);
  } finally {
    await transport.close();
  }
}, 10000);

test("100 MiB sync reports real vendor progress and cancels without marking a partial file have", async () => {
  const name = "cancel-fixture.bin";
  const source = join(server.workspaceRoot("dev-main"), name);
  const local = join(server.workspaceRoot("dev-feature"), name);
  const size = 100 * 1024 * 1024;
  const fd = openSync(source, "w");
  try {
    const chunk = Buffer.alloc(1024 * 1024);
    for (let at = 0; at < size; at += chunk.length) writeSync(fd, randomFillSync(chunk));
  } finally {
    closeSync(fd);
  }
  await server.p4(["add", "-t", "binary+F", name], { client: "dev-main", cwd: settings.cwd! });
  await server.p4(["submit", "-d", "Cancelable transfer fixture", name], {
    client: "dev-main",
    cwd: settings.cwd!,
  });
  // Pace only server-to-client bytes so abort is exercised during a real
  // transfer, not after loopback already filled the OS buffers.
  const sockets = new Set<Socket>();
  let throttle = true;
  const proxy = createServer((client) => {
    const upstream = connect(server.port, "127.0.0.1");
    for (const socket of [client, upstream]) {
      sockets.add(socket);
      socket.on("error", () => {});
      socket.once("close", () => {
        sockets.delete(socket);
        client.destroy();
        upstream.destroy();
      });
    }
    client.pipe(upstream);
    upstream.on("data", (data: Buffer) => {
      upstream.pause();
      client.write(data, () => {
        if (throttle) setTimeout(() => upstream.resume(), 3);
        else upstream.resume();
      });
    });
  });
  await new Promise<void>((ok) => proxy.listen(0, "127.0.0.1", ok));
  const address = proxy.address();
  if (!address || typeof address === "string") throw new Error("missing fixture proxy address");
  const transport = openTestHost({ ...settings, port: `127.0.0.1:${address.port}` });
  const controller = new AbortController();
  let cancelledAt = 0;
  try {
    const bound = transport.with({
      client: "dev-feature",
      cwd: server.workspaceRoot("dev-feature"),
    });
    const transfer = collect(
      bound.run("sync", [`//depot/${name}`], {
        signal: controller.signal,
        onProgress(progress) {
          if (
            progress.unit === "bytes" &&
            !progress.finished &&
            progress.done > 0 &&
            !cancelledAt
          ) {
            cancelledAt = performance.now();
            controller.abort();
          }
        },
      }),
    );
    await expect(transfer).rejects.toMatchObject({ name: "AbortError" });
    const elapsed = performance.now() - cancelledAt;
    expect(cancelledAt).toBeGreaterThan(0);
    expect(elapsed).toBeLessThan(500);
    const have = await server.p4(["have", `//depot/${name}`], {
      client: "dev-feature",
      check: false,
    });
    expect(have.stdout).not.toContain("#1");
    expect(existsSync(local)).toBe(false);
    throttle = false;
    await collect(bound.run("sync", [`//depot/${name}`]));
    expect(statSync(local).size).toBe(size);
    if (process.env.RIP4_MEASURE)
      console.log(`100 MiB sync cancel acknowledged in ${elapsed.toFixed(1)} ms`);
  } finally {
    await transport.close();
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((ok) => proxy.close(() => ok()));
  }
}, 45000);

test("async prompt answers travel back through the native callback", async () => {
  const transport = openTestHost({ ...settings, user: "alice", client: "alice-main" });
  try {
    let prompts = 0;
    const result = await new P4(transport).run("passwd", [], {
      async onPrompt(prompt) {
        expect(prompt.secret).toBe(true);
        prompts++;
        await delay(1);
        return "fixture-only-Test-1234!";
      },
    });
    expect(prompts).toBe(2);
    expect(result.info.join(" ")).toMatch(/password (updated|changed)/i);
  } finally {
    await transport.close();
  }
}, 10000);

// R09-1. Observed on p4d 2026.1/3141402 with the pinned P4API: with the server's
// automatic parallel settings, P4API's own transfer threads call the ClientUser
// and its KeepAlive while the thread of the command waits in join(). Before the shim confined its
// FFI callbacks to the calling thread this deadlocked once a transfer outlived
// the 50 ms flush interval; before that, typed sync and submit forced
// --parallel=0. The files are sized so the transfer threads outlive it.
test("typed native sync and submit follow the server's automatic parallel transfer", async () => {
  const lab = await LabServer.start();
  const link = await delayedLink(lab.port, 0);
  const feature = { client: "dev-feature", cwd: lab.workspaceRoot("dev-feature") };
  const p4 = new P4(openTestHost({ ...settings, ...feature, port: link.p4port, env: lab.env() }));
  const md5 = (path: string) =>
    createHash("md5").update(readFileSync(path)).digest("hex").toUpperCase();
  try {
    await seed(lab);
    for (const value of [
      "net.parallel.max=4",
      "net.parallel.threads=4",
      "net.parallel.min=2",
      "net.parallel.batch=2",
      "net.parallel.submit.threads=4",
      "net.parallel.submit.min=2",
      "net.parallel.submit.batch=2",
    ])
      await lab.p4(["configure", "set", value]);
    const dev = { client: "dev-main", cwd: lab.workspaceRoot("dev-main") };
    const count = 12,
      size = 2 * 1024 * 1024;
    const local = (root: string, i: number) => join(root, "parallel", `${i}.bin`);
    const expected = Array.from({ length: count }, (_, i) => `//depot/parallel/${i}.bin`);
    mkdirSync(join(dev.cwd, "parallel"));
    for (let i = 0; i < count; i++)
      writeFileSync(local(dev.cwd, i), randomFillSync(new Uint8Array(size)));
    await lab.p4(["add", "-t", "binary", ...expected], dev);
    await lab.p4(["submit", "-d", "Parallel transfer fixture", "//depot/parallel/..."], dev);
    await p4.info();

    const beforeSync = link.stats().connections;
    const files = await p4.sync(["//depot/parallel/..."], { signal: AbortSignal.timeout(15000) });
    expect(files.map((file) => file.depotFile).sort()).toEqual([...expected].sort());
    // The transfer lane's connection plus the server's transfer connections.
    expect(link.stats().connections - beforeSync).toBeGreaterThan(2);
    for (let i = 0; i < count; i++) expect(md5(local(feature.cwd, i))).toBe(md5(local(dev.cwd, i)));
    const missing = await lab.p4(["diff", "-sd", "//depot/parallel/..."], feature);
    const changed = await lab.p4(["diff", "-se", "//depot/parallel/..."], feature);
    expect(missing.stdout + changed.stdout).toBe("");

    // Cancel a forced parallel resync early: it ends promptly and the have
    // list claims nothing that is missing or differs on disk.
    const cancelled = Date.now();
    await p4
      .sync(["//depot/parallel/..."], { force: true, signal: AbortSignal.timeout(20) })
      .catch(() => undefined);
    expect(Date.now() - cancelled).toBeLessThan(5000);
    const afterCancel = await lab.p4(["diff", "-sd", "//depot/parallel/..."], feature);
    const changedAfterCancel = await lab.p4(["diff", "-se", "//depot/parallel/..."], feature);
    expect(afterCancel.stdout + changedAfterCancel.stdout).toBe("");
    await p4.sync(["//depot/parallel/..."], { signal: AbortSignal.timeout(15000) });

    const change = await p4.createChange("Parallel submit");
    await lab.p4(["edit", "-c", String(change), "//depot/parallel/..."], feature);
    for (let i = 0; i < count; i++)
      writeFileSync(local(feature.cwd, i), randomFillSync(new Uint8Array(size)));
    const beforeSubmit = link.stats().connections;
    const submitted = await p4.submit(change);
    expect(link.stats().connections - beforeSubmit).toBeGreaterThan(1);
    const stored = await lab.p4(["-ztag", "fstat", "-Ol", `//depot/parallel/...@=${submitted}`]);
    const digests = [
      ...stored.stdout.matchAll(
        /^\.\.\. depotFile \/\/depot\/parallel\/(\d+)\.bin$|^\.\.\. digest (\w+)$/gm,
      ),
    ];
    const byFile = new Map<number, string>();
    for (let i = 0, file = -1; i < digests.length; i++) {
      if (digests[i]![1] !== undefined) file = Number(digests[i]![1]);
      else byFile.set(file, digests[i]![2]!);
    }
    expect(byFile.size).toBe(count);
    for (let i = 0; i < count; i++) expect(byFile.get(i)).toBe(md5(local(feature.cwd, i)));
  } finally {
    await p4.close();
    await link.close();
    await lab.stop();
  }
}, 60000);

// Observed on p4d 2026.1/3141402: the thread of the command gets the record of each file, but the
// error of each file that cannot be written comes on a transfer thread, while the former waits in
// join(). Those were held until the end, and above 16 MiB of them the sync was stopped.
test("a parallel sync delivers the error of every file, and cancels while errors wait", async () => {
  const lab = await LabServer.start();
  const client = "many-errors";
  const cwd = lab.workspaceRoot(client);
  const link = await delayedLink(lab.port, 0);
  const settings = { port: link.p4port, user: "dev", client, cwd, env: lab.env() };
  const p4 = new P4(openTestHost(settings));
  const names = 200,
    copies = 90,
    count = names * copies;
  try {
    // Without the last one, a sync of so few bytes is not parallel.
    for (const name of ["max=4", "threads=4", "min=2", "minsize=1"])
      await lab.p4(["configure", "set", `net.parallel.${name}`]);
    // Long local paths make long messages, so that fewer files are needed.
    const long = Array.from({ length: 3 }, (_, i) => String(i).repeat(200)).join("/");
    const source = { client: "source", cwd: lab.workspaceRoot("source") };
    const spec = (name: string, root: string, view: string) =>
      lab.p4(["client", "-i"], {
        stdin: `Client: ${name}\n\nOwner: dev\n\nRoot: ${root}\n\nLineEnd: unix\n\nView:\n${view}`,
      });
    mkdirSync(join(source.cwd, "a"), { recursive: true });
    mkdirSync(cwd, { recursive: true });
    await spec(source.client, source.cwd, "\t//depot/... //source/...\n");
    await spec(
      client,
      cwd,
      `\t//depot/many/... //${client}/blocked/${long}/...\n\t//depot/a/... //${client}/a/...\n`,
    );
    for (let i = 0; i < names; i++) writeFileSync(join(source.cwd, "a", `${i}.txt`), `${i}\n`);
    await lab.p4(["-q", "add", "a/..."], source);
    await lab.p4(["-q", "submit", "-d", "Files"], source);
    const populate = (from: string, to: string) =>
      lab.p4(["-q", "populate", "-d", "Copies", `//depot/${from}/...`, `//depot/${to}/...`]);
    for (let i = 0; i < 10; i++) await populate("a", `tens/${i}`);
    for (let i = 0; i < copies / 10; i++) await populate("tens", `many/${i}`);
    // A file in the place of their directory: none of the copies can be written.
    writeFileSync(join(cwd, "blocked"), "");

    await p4.info();
    const before = link.stats().connections;
    let files = 0,
      errors = 0,
      bytes = 0;
    for await (const event of p4.outputs("sync", ["//depot/..."])) {
      if (event.kind === "stat") files++;
      if (event.kind !== "message" || event.severity < 3) continue;
      errors++;
      bytes += event.text.length;
    }
    // The connection of the transfer lane, and those of the transfer threads.
    expect(link.stats().connections - before).toBeGreaterThan(2);
    expect(files).toBe(count + names);
    expect(errors).toBe(count);
    expect(bytes).toBeGreaterThan(16 * 1024 * 1024);
    // The files that can be written are there, and only those are in the have list.
    for (let i = 0; i < names; i++)
      expect(readFileSync(join(cwd, "a", `${i}.txt`), "utf8")).toBe(`${i}\n`);
    const have = await lab.p4(["-F", "%depotFile%", "have"], settings);
    expect(have.stdout.trim().split("\n")).toHaveLength(names);

    // Not reading stops the transfer threads at the full queue; a cancel must still end them.
    const controller = new AbortController();
    let cancelled = 0;
    await expect(
      (async () => {
        // 2,000 files give far more errors than the queue holds.
        for await (const event of p4.outputs("sync", ["//depot/many/0/..."], {
          signal: controller.signal,
        })) {
          if (event.kind !== "message") continue;
          await delay(300);
          cancelled = performance.now();
          controller.abort();
        }
      })(),
    ).rejects.toMatchObject({ name: "AbortError" });
    // Below the 2 seconds after which the host gives up on a connection.
    expect(performance.now() - cancelled).toBeLessThan(1500);
    expect((await p4.info()).clientName).toBe(client);
  } finally {
    await p4.close();
    await link.close();
    await lab.stop();
  }
}, 60000);
