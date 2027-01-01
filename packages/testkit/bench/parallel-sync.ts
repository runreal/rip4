/**
 * Sync very many files, or very large ones, through rip4 and through stock p4 with the same
 * parallel settings. Not part of the test suite: it writes FILES * SIZE bytes per sample.
 *
 *   FILES=200000 SIZE=100 vpx packages/testkit/bench/parallel-sync.ts
 *
 * FILES, SIZE (bytes), THREADS (0 is no parallel), BATCH, ROUNDS, and MODES, a list of:
 *   cli, cli-q        stock p4, without and with `-q` (its output is read and dropped)
 *   native, native-q  rip4, without and with `-q`
 *   *-serial          the same without parallel transfer
 * CLOBBER=1 puts a writable file in the place of each one, so that each gives its own error.
 * UNIQUE is how many different files are submitted; the server makes the others as lazy copies.
 */
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomFillSync } from "node:crypto";
import { createReadStream, readFileSync, readdirSync } from "node:fs";
import { mkdir, readdir, rm, stat, statfs, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { LabServer } from "../src/index.ts";
import { P4 } from "../../p4/src/index.ts";
import { SidecarTransport } from "../../p4-native/src/index.ts";

const script = fileURLToPath(import.meta.url);
const log = (value: unknown) => console.log(JSON.stringify(value));

/** The consumer that is measured: it reads every record and keeps only counts. */
if (process.argv[2] === "consume") {
  const { port, client, cwd, flags } = JSON.parse(process.argv[3]!) as Record<string, string> & {
    flags: string[];
  };
  const p4 = new P4(
    SidecarTransport.open({
      port: port!,
      user: "dev",
      client: client!,
      cwd: cwd!,
      env: process.env as Record<string, string>,
    }),
  );
  let records = 0,
    errors = 0;
  const messages: string[] = [];
  let failure: string | undefined;
  let start = performance.now();
  try {
    await p4.info();
    start = performance.now();
    for await (const event of p4.outputs("sync", flags)) {
      if (event.kind === "stat" && event.record.depotFile) records++;
      else if (event.kind === "message") {
        if (event.severity >= 3) errors++;
        if (messages.length < 5) messages.push(event.text);
      }
    }
  } catch (error) {
    failure = (error as Error).message;
  }
  log({ records, errors, messages, failure, commandMs: Math.round(performance.now() - start) });
  await p4.close();
  process.exit(0);
}

const number = (name: string, fallback: number) => {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isInteger(value) || value < 0) throw new Error(`Invalid ${name}`);
  return value;
};
const files = number("FILES", 200_000);
const size = number("SIZE", 100);
const threads = number("THREADS", 8);
const batch = number("BATCH", 8);
const rounds = number("ROUNDS", 1);
const unique = Math.min(files, number("UNIQUE", size > 65536 ? 64 : 1000));
const modes = (process.env.MODES ?? "cli,native").split(",");
const copies = files / unique;
if (!Number.isInteger(copies)) throw new Error("FILES must be a multiple of UNIQUE");
const DIRECTORY = 100;

/** Process, parent and resident KiB of every process. */
function psRows(): number[][] {
  const { stdout } = spawnSync("ps", ["-axo", "pid=,ppid=,rss="], { encoding: "utf8" });
  return stdout
    .trim()
    .split("\n")
    .map((line) => line.trim().split(/\s+/).map(Number));
}
/** The same from /proc: the Linux test image has no `ps`. */
function processes(): number[][] {
  return readdirSync("/proc")
    .filter((name) => /^\d+$/.test(name))
    .flatMap((pid) => {
      try {
        const status = readFileSync(`/proc/${pid}/status`, "utf8");
        const value = (key: string) =>
          Number(new RegExp(`^${key}:\\s+(\\d+)`, "m").exec(status)?.[1]);
        return [[Number(pid), value("PPid"), value("VmRSS") || 0]];
      } catch {
        return []; // it ended
      }
    });
}

/** Resident memory of a process and its descendants, in MiB. */
function treeMemory(root: number): { total: number; largest: number } {
  const rows = process.platform === "linux" ? processes() : psRows();
  const family = new Set([root]);
  for (let grown = true; grown;) {
    grown = false;
    for (const [pid, parent] of rows)
      if (family.has(parent!) && !family.has(pid!)) grown = Boolean(family.add(pid!));
  }
  const sizes = rows.filter(([pid]) => family.has(pid!)).map(([, , rss]) => rss! / 1024);
  return { total: sizes.reduce((a, b) => a + b, 0), largest: Math.max(0, ...sizes) };
}

interface Sample {
  ms: number;
  peakMiB: number;
  largestMiB: number;
  stdout: string;
  lines: number;
  stderr: string;
  code: number | null;
  cpuSeconds: number | undefined;
}
/** Runs a program; keeps the end of its output and counts the lines. */
async function measure(
  program: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<Sample> {
  const start = performance.now();
  // The shell's `times` gives the processor time of the program and all that it waited for.
  const shell = ["-c", '"$@"; code=$?; times >&2; exit $code', "sh", program, ...args];
  const child = spawn("/bin/sh", shell, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "",
    stderr = "",
    lines = 0,
    peakMiB = 0,
    largestMiB = 0;
  child.stdout.on("data", (chunk: Buffer) => {
    for (const byte of chunk) if (byte === 10) lines++;
    stdout = (stdout + chunk.toString("latin1")).slice(-4000);
  });
  child.stderr.on("data", (chunk: Buffer) => (stderr = (stderr + chunk).slice(-4000)));
  const timer = setInterval(() => {
    const now = treeMemory(child.pid!);
    peakMiB = Math.max(peakMiB, now.total);
    largestMiB = Math.max(largestMiB, now.largest);
  }, 500);
  const code = await new Promise<number | null>((done, fail) => {
    child.once("error", fail);
    child.once("close", done);
  });
  clearInterval(timer);
  // Two lines at the end, `0m0.00s 0m0.00s`: the shell itself, then its children.
  const times = /(\d+)m([\d.]+)s (\d+)m([\d.]+)s\s*$/.exec(stderr)?.slice(1).map(Number);
  const cpuSeconds = times ? times[0]! * 60 + times[1]! + times[2]! * 60 + times[3]! : undefined;
  stderr = stderr.replace(/(\S+m\S+s \S+m\S+s\s*){2}$/, "");
  return {
    ms: performance.now() - start,
    peakMiB: Math.round(peakMiB),
    largestMiB: Math.round(largestMiB),
    stdout,
    lines,
    stderr,
    code,
    cpuSeconds,
  };
}

const digest = async (path: string) => {
  const hash = createHash("md5");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
};

const free = await statfs(process.cwd());
const large = files * Math.max(size, 4096) > 2e9;
// Large samples are deleted one by one, and small ones together at the end.
const need = files * Math.max(size, 4096) * (large ? 1.3 : modes.length * rounds + 1);
if (free.bavail * free.bsize < need * 1.2)
  throw new Error("Not enough free disk for this workload");

const lab = await LabServer.start();
try {
  await lab.p4(["configure", "set", `net.parallel.max=${Math.max(threads, 1)}`]);
  const create = async (client: string) => {
    const cwd = lab.workspaceRoot(client);
    await mkdir(cwd, { recursive: true });
    const options = "noallwrite noclobber nocompress unlocked nomodtime rmdir";
    await lab.p4(["client", "-i"], {
      stdin: `Client: ${client}\n\nOwner: dev\n\nRoot: ${cwd}\n\nLineEnd: unix\n\nOptions: ${options}\n\nView:\n\t//depot/... //${client}/...\n`,
    });
    return { client, cwd };
  };
  const seeding = performance.now();
  const source = await create("source");
  const name = (i: number) =>
    `d${Math.floor(i / DIRECTORY)}/Asset_${String(i).padStart(6, "0")}.uasset`;
  for (let i = 0; i < unique; i++) {
    const path = join(source.cwd, "c0", name(i));
    if (i % DIRECTORY === 0) await mkdir(join(path, ".."), { recursive: true });
    await writeFile(path, randomFillSync(new Uint8Array(size)));
  }
  await lab.p4(["-q", "add", "-t", "binary", "..."], { ...source, cwd: join(source.cwd, "c0") });
  await lab.p4(["-q", "submit", "-d", "Unique files"], source);
  // Lazy copies made by the server: many files without sending them.
  const branch = (from: string, to: string) =>
    lab.p4(["-q", "populate", "-d", "Copies", `//depot/${from}/...`, `//depot/${to}/...`]);
  const tens = copies % 10 === 0 ? copies / 10 : 0;
  for (let i = 1; i < (tens ? 10 : copies); i++) await branch("c0", `c${i}`);
  for (let i = 1; i < tens; i++) {
    const lines = Array.from(
      { length: 10 },
      (_, j) => `\t//depot/c${j}/... //depot/c${i * 10 + j}/...\n`,
    );
    const stdin = `Branch: tens\n\nOwner: dev\n\nView:\n${lines.join("")}`;
    await lab.p4(["branch", "-i"], { stdin });
    await lab.p4(["-q", "populate", "-d", "Copies", "-b", "tens"]);
  }
  log({
    event: "workload",
    files,
    size,
    bytes: files * size,
    unique,
    threads,
    batch,
    platform: process.platform,
    arch: process.arch,
    seedMs: Math.round(performance.now() - seeding),
  });

  for (let round = 0; round < rounds; round++) {
    for (const mode of round % 2 ? [...modes].reverse() : modes) {
      const ws = await create(`w${round}-${mode}`);
      const parallel =
        mode.endsWith("-serial") || !threads
          ? "--parallel=0"
          : `--parallel=threads=${threads},batch=${batch},min=2`;
      const quiet = mode.includes("-q");
      const env = lab.env({ client: ws.client });
      const target = "//depot/...";
      if (process.env.CLOBBER) {
        // Every file fails by itself: a writable file is in its place.
        for (let i = 0; i < files; i++) {
          const path = join(ws.cwd, `c${Math.floor(i / unique)}`, name(i % unique));
          if ((i % unique) % DIRECTORY === 0) await mkdir(join(path, ".."), { recursive: true });
          await writeFile(path, "mine");
        }
      }
      const sample = mode.startsWith("cli")
        ? await measure(
            lab.toolchain.p4,
            ["sync", ...(quiet ? ["-q"] : []), parallel, target],
            ws.cwd,
            env,
          )
        : await measure(
            process.execPath,
            [
              ...process.execArgv,
              script,
              "consume",
              JSON.stringify({
                port: lab.p4port,
                ...ws,
                flags: [...(quiet ? ["-q"] : []), parallel, target],
              }),
            ],
            process.cwd(),
            {
              ...env,
              RIP4_LIBP4X_PATH: process.env.RIP4_LIBP4X_PATH,
              RIP4_TRACE: process.env.RIP4_TRACE,
            },
          );
      // The number of files, the size and contents of one in each folder, and the server's have list.
      let found = 0,
        wrong = 0;
      for (let i = 0; i < copies; i++) {
        const root = join(ws.cwd, `c${i}`);
        const directories = await readdir(root).catch(() => []);
        for (const directory of directories) {
          const names = await readdir(join(root, directory));
          found += names.length;
          const probe = names[i % names.length];
          if (!probe) continue;
          const path = join(root, directory, probe);
          if (
            (await stat(path)).size !== size ||
            (await digest(path)) !== (await digest(join(source.cwd, "c0", directory, probe)))
          )
            wrong++;
        }
      }
      const have = Number(
        /(\d+) files/.exec(
          (await lab.p4(["sizes", "-s", "//depot/...#have"], { ...ws, check: false })).stdout,
        )?.[1] ?? 0,
      );
      const { stdout, stderr, ms, ...rest } = sample;
      const native = mode.startsWith("native");
      log({
        event: "sample",
        mode,
        round,
        ms: Math.round(ms),
        filesPerSecond: Math.round(files / (ms / 1000)),
        mbPerSecond: Math.round((files * size) / 1e6 / (ms / 1000)),
        ...rest,
        found,
        have,
        wrong,
        complete: found === files && have === files && wrong === 0,
        ...(native && stdout ? { consumer: JSON.parse(stdout.trim().split("\n").at(-1)!) } : {}),
        ...(stderr ? { stderr } : {}),
      });
      if (large) await rm(ws.cwd, { recursive: true, force: true });
    }
  }
} finally {
  await lab.stop();
}
