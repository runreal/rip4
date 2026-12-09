/** Compare stock p4 sync and the app session host on identical verified bytes. */
import { createReadStream, constants } from "node:fs";
import { createHash } from "node:crypto";
import { cp, mkdir, stat } from "node:fs/promises";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { LabServer, seed } from "../src/index.ts";
import { P4 } from "../../p4/src/index.ts";
import { SidecarTransport } from "../../p4-native/src/index.ts";
import { fixture } from "./corpus.ts";
import { calibrate, delayedLink, percentile } from "./link.ts";

const input = process.env.GAME_FIXTURE;
if (!input)
  throw new Error(
    "Set GAME_FIXTURE to a generated game_fixture.py directory (no real project files)",
  );
const { manifest, source } = await fixture(input);
if (manifest.recipe !== "synthetic-game-v1" || manifest.file_count !== 332)
  throw new Error("Expected the synthetic game corpus");
const timeoutMs = Number(process.env.TRANSFER_TIMEOUT_MS ?? 120_000);
const oneWay = Number(process.env.P4_BENCH_DELAY_MS ?? 40),
  rounds = Number(process.env.ROUNDS ?? 3);
const threads = Number(process.env.PARALLEL_THREADS ?? 0);
if (!Number.isInteger(rounds) || rounds < 1 || rounds > 20 || ![0, 2, 4, 8].includes(threads))
  throw new Error("Invalid transfer workload");
const flag = threads ? `--parallel=threads=${threads},batch=8,min=2` : "--parallel=0";
const lab = await LabServer.start(),
  link = await delayedLink(lab.port, oneWay);
const log = (value: unknown) => console.log(JSON.stringify(value));
async function verify(root: string) {
  let bytes = 0;
  for (const entry of manifest.files) {
    const path = join(root, "game09", entry.path);
    const info = await stat(path);
    if (info.size !== entry.size_bytes) throw new Error("Fixture size mismatch: " + entry.path);
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(path)) hash.update(chunk);
    if (hash.digest("hex") !== entry.sha256)
      throw new Error("Fixture content mismatch: " + entry.path);
    bytes += info.size;
  }
  return bytes;
}
const scope = "//depot/game09/...";
const dev = { client: "dev-main", cwd: lab.workspaceRoot("dev-main") };
const settings = { port: link.p4port, user: "dev", env: lab.env() };
const times = { cli: [] as number[], native: [] as number[] };
const create = async (client: string) => {
  const cwd = lab.workspaceRoot(client);
  await mkdir(cwd, { recursive: true });
  const spec = `Client: ${client}\n\nOwner: dev\n\nRoot: ${cwd}\n\nLineEnd: unix\n\nOptions: noallwrite noclobber nocompress unlocked nomodtime rmdir\n\nView:\n\t//depot/game09/... //${client}/game09/...\n`;
  await lab.p4(["client", "-i"], { client, cwd, stdin: spec });
  return { client, cwd };
};
try {
  log({
    event: "fixture",
    recipe: manifest.recipe,
    files: manifest.file_count,
    bytes: manifest.size_bytes,
    hash: manifest.tree_sha256,
    flag,
    calibrated: await calibrate(oneWay),
    rttMs: oneWay * 2,
    rounds,
    server: lab.toolchain.release,
    platform: process.platform,
    arch: process.arch,
  });
  await seed(lab);
  if (threads) await lab.p4(["configure", "set", `net.parallel.max=${threads}`], dev);
  await cp(source, join(dev.cwd, "game09"), {
    recursive: true,
    mode: constants.COPYFILE_FICLONE,
    errorOnExist: true,
    force: false,
  });
  // Explicit typemap for the game's binary groups; do not rewrite manifest bytes.
  await lab.p4(["typemap", "-i"], {
    ...dev,
    stdin:
      "TypeMap:\n\tbinary //depot/game09/....bin\n\tbinary+l //depot/game09/....mesh.bin\n\tbinary+l //depot/game09/....level.bin\n",
  });
  await lab.p4(["-q", "reconcile", "-a", "//dev-main/game09/..."], dev);
  await lab.p4(["-q", "submit", "-d", "Synthetic game fixture", scope], dev);
  // Warm the server archive independently, outside either timed client.
  const warm = await create("sync09-warm");
  await lab.p4(["-q", "sync", scope], warm);
  await verify(warm.cwd);
  for (let i = 0; i < rounds; i++) {
    for (const kind of (i % 2 === 0 ? ["cli", "native"] : ["native", "cli"]) as (
      | "cli"
      | "native"
    )[]) {
      const ws = await create(`sync09-${i}-${kind}`);
      const before = link.stats(),
        start = performance.now();
      if (kind === "cli") {
        const child = spawn(lab.toolchain.p4, ["-q", "sync", flag, scope], {
          cwd: ws.cwd,
          env: { ...lab.env({ client: ws.client }), P4PORT: link.p4port },
          stdio: ["ignore", "ignore", "pipe"],
        });
        let error = "";
        child.stderr.on("data", (chunk) => {
          if (error.length < 16000) error += chunk;
        });
        const timeout = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
        try {
          await new Promise<void>((resolve, reject) => {
            child.once("error", reject);
            child.once("close", (code) =>
              code === 0 ? resolve() : reject(new Error(error || `Stock sync exited ${code}`)),
            );
          });
        } finally {
          clearTimeout(timeout);
        }
      } else {
        const p4 = new P4(SidecarTransport.open({ ...settings, ...ws }));
        try {
          const timeout = AbortSignal.timeout(timeoutMs);
          let files = 0;
          // The same explicit vendor flag as the stock run, so both sides use
          // identical parallel settings.
          for await (const event of p4.outputs("sync", [flag, scope], { signal: timeout })) {
            if (event.kind === "stat" && event.record.depotFile) files++;
            if (event.kind === "message" && event.severity >= 3) throw new Error(event.text);
          }
          if (files !== manifest.file_count) throw new Error(`Native sync reported ${files} paths`);
        } finally {
          // Record command completion, not teardown (stock exits naturally).
          times[kind].push(performance.now() - start);
          await p4.close();
        }
      }
      if (kind === "cli") times[kind].push(performance.now() - start);
      const after = link.stats(),
        duration = times[kind].at(-1)!;
      const verifiedBytes = await verify(ws.cwd);
      if (verifiedBytes !== manifest.size_bytes) throw new Error("Verified byte count mismatch");
      log({
        event: "sample",
        kind,
        round: i + 1,
        ms: duration,
        verifiedBytes,
        connections: after.connections - before.connections,
        wireDown: after.towardsClient - before.towardsClient,
      });
    }
  }
  const native = percentile(times.native, 0.5),
    cli = percentile(times.cli, 0.5);
  log({
    event: "result",
    bytes: manifest.size_bytes,
    nativeMedianMs: native,
    cliMedianMs: cli,
    nativeP95Ms: percentile(times.native, 0.95),
    cliP95Ms: percentile(times.cli, 0.95),
    nativeOverCli: native / cli,
    targetMet: native <= cli,
  });
  if (process.env.BENCH_ENFORCE === "1" && native > cli)
    throw new Error("Native slower than stock on this fixture and setting");
} finally {
  await link.close();
  await lab.stop();
}
