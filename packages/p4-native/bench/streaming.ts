import { setTimeout as sleep } from "node:timers/promises";
import { isolatedLink } from "../../testkit/bench/isolated-link.ts";
// Acceptance test for record-count-independent host/client memory. This uses
// two real processes and the official server; seeding is outside the sample.
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { P4 } from "@rip4/p4";
import { LabServer, seed } from "@rip4/testkit";
import { SidecarTransport } from "../src/index.ts";
import { calibrate } from "../../testkit/bench/link.ts";

const FILES = Number(process.env.FILES ?? 100_000);
const BOUND = 64 * 1024 * 1024;
const MiB = (n: number) => (n / 1024 / 1024).toFixed(1);
function hostRss(pid: number): number {
  const result = spawnSync("ps", ["-o", "rss=", "-p", String(pid)], { encoding: "utf8" });
  if (result.status !== 0) throw new Error("could not measure host RSS");
  return Number(result.stdout.trim()) * 1024;
}
const delay = Number(process.env.P4_BENCH_DELAY_MS ?? 0);
const server = await LabServer.start();
const link = await isolatedLink(server.port, delay);
const cwd = server.workspaceRoot("dev-main");
const transport = SidecarTransport.open({
  port: link.p4port,
  user: "dev",
  client: "dev-main",
  cwd,
  env: server.env(),
});
try {
  await seed(server);
  const root = join(cwd, "bulk");
  mkdirSync(root);
  for (let i = 0; i < FILES; i++) writeFileSync(join(root, `file-${i}.txt`), "");
  await server.p4(["-q", "add", "bulk/..."], { client: "dev-main", cwd });
  await server.p4(["-q", "submit", "-d", `Bulk ${FILES} files`, "bulk/..."], {
    client: "dev-main",
    cwd,
  });
  const p4 = new P4(transport, { strict: true });
  console.log(
    `Target RTT ${delay * 2} ms; echo median ${(await calibrate(delay)).medianMs.toFixed(1)} ms`,
  );
  await p4.info();
  const pid = transport.hostPid!;
  const beforeHost = hostRss(pid);
  const beforeClient = process.memoryUsage.rss();
  const beforeRelay = hostRss(link.pid);
  let peakRelay = beforeRelay;
  let maxHost = beforeHost,
    maxClient = beforeClient;
  let first = 0,
    count = 0;
  const start = performance.now();
  for await (const record of p4.fstatStream(["//depot/bulk/..."])) {
    if (!record.depotFile.startsWith("//depot/bulk/")) throw new Error("unexpected fixture record");
    if (++count === 1) {
      first = performance.now() - start;
      // Pause the first consumer; two credits cannot cover 100k records.
      await sleep(100);
    }
    if (count % 2048 === 0) {
      maxHost = Math.max(maxHost, hostRss(pid));
      maxClient = Math.max(maxClient, process.memoryUsage.rss());
      peakRelay = Math.max(peakRelay, hostRss(link.pid));
    }
  }
  const total = performance.now() - start;
  const hostDelta = maxHost - beforeHost,
    clientDelta = maxClient - beforeClient;
  console.log(
    `fstat: ${count} records, first ${first.toFixed(1)} ms, last ${total.toFixed(1)} ms (includes 100 ms consumer pause)`,
  );
  console.log(
    `RSS above warm baseline: host ${MiB(hostDelta)} MiB, client ${MiB(clientDelta)} MiB; bound ${MiB(BOUND)} MiB each`,
  );
  console.log(`Separate relay RSS growth: ${MiB(peakRelay - beforeRelay)} MiB`);
  if (count !== FILES || !first || first >= total - 100 || hostDelta > BOUND || clientDelta > BOUND)
    throw new Error("streaming acceptance gate failed");
} finally {
  await transport.close();
  await link.close();
  await server.stop();
}
