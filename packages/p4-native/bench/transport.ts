#!/usr/bin/env vpx
// Spike 02 measurement: per-command latency of the three transports against a
// seeded loopback reference p4d. Loopback has ~0 RTT and no TLS or ticket
// check, so this is the *floor* of what a persistent connection saves: every
// extra connection on a real server also pays handshake round trips.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CliTransport, P4, type Transport } from "@rip4/p4";
import { LabServer, seed } from "@rip4/testkit";
import { SidecarTransport } from "../src/index.ts";
import { calibrate, delayedLink, percentile } from "../../testkit/bench/link.ts";

const ROUNDS = Number(process.env.ROUNDS ?? 40);
const FILES = Number(process.env.FILES ?? 2000);

const delay = Number(process.env.P4_BENCH_DELAY_MS ?? 0);
const server = await LabServer.start();
const link = await delayedLink(server.port, delay);
const transports: Transport[] = [];
try {
  await seed(server);
  const root = server.workspaceRoot("dev-main");
  mkdirSync(join(root, "bulk"), { recursive: true });
  for (let i = 0; i < FILES; i++)
    writeFileSync(join(root, "bulk", `file-${String(i).padStart(5, "0")}.txt`), `line ${i}\n`);
  await server.p4(["-q", "add", "bulk/..."], { client: "dev-main", cwd: root });
  await server.p4(["-q", "submit", "-d", `Bulk ${FILES} files`, "bulk/..."], {
    client: "dev-main",
    cwd: root,
  });

  const settings = {
    port: link.p4port,
    user: "dev",
    client: "dev-main",
    cwd: root,
    env: server.env(),
  };
  transports.push(
    new CliTransport({ ...settings, executable: server.toolchain.p4 }),
    SidecarTransport.open(settings),
  );
  const workloads: [string, (p4: P4) => Promise<unknown>][] = [
    ["info", (p4) => p4.info()],
    ["changes -s pending", (p4) => p4.changes({ status: "pending" })],
    ["opened", (p4) => p4.opened()],
    ["describe -s (1 file)", (p4) => p4.describe(2)],
    [`fstat (${FILES} files)`, (p4) => p4.fstat(["//depot/bulk/..."])],
    ["print (1 small file)", (p4) => p4.print(["//depot/src/app.ts"])],
    [
      "switch workspace + info",
      (p4) => p4.with({ client: "dev-feature", cwd: server.workspaceRoot("dev-feature") }).info(),
    ],
  ];

  const peers = transports.map((transport) => new P4(transport));
  for (const p4 of peers) await p4.info();
  const measured = await calibrate(delay);
  console.log(
    `median / p95 ms per command, ${ROUNDS} alternating rounds, target RTT ${delay * 2} ms (echo median ${measured.medianMs.toFixed(1)} ms), p4d ${server.toolchain.release}, ${process.platform}-${process.arch}, node ${process.version}\n`,
  );
  console.log("| workload | stock CLI | native session host | CLI / native median |");
  console.log("| --- | ---: | ---: | ---: |");
  for (const [name, work] of workloads) {
    const times = [[] as number[], [] as number[]];
    for (let round = 0; round < ROUNDS; round++) {
      for (const index of round % 2 === 0 ? [0, 1] : [1, 0]) {
        const started = performance.now();
        await work(peers[index]!);
        times[index]!.push(performance.now() - started);
      }
    }
    const cli = percentile(times[0]!, 0.5),
      native = percentile(times[1]!, 0.5);
    console.log(
      `| ${name} | ${cli.toFixed(2)} / ${percentile(times[0]!, 0.95).toFixed(2)} | ${native.toFixed(2)} / ${percentile(times[1]!, 0.95).toFixed(2)} | ${(cli / native).toFixed(2)}x |`,
    );
  }
} finally {
  for (const transport of transports) await transport.close();
  await link.close();
  await server.stop();
}
