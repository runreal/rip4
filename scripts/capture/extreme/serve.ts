// Seeds a disposable pinned p4d with an extreme data set and keeps it running.
// Everything is synthetic and generated here. Run from the repository root:
//   vpx --conditions=source --disable-warning=ExperimentalWarning scripts/capture/extreme/serve.ts
// Writes .lab/tui-extreme/state.json once the server is ready; SIGTERM/SIGINT stops it.
import { mkdirSync, writeFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { LabServer, seed } from "@rip4/testkit";
import { STATE } from "./paths.ts";

rmSync(STATE, { force: true });

const SCALE = {
  dirs: 200,
  filesPerDir: 100,
  hugeFiles: 4,
  hugeLines: 50_000,
  giantLines: 200_000,
  megaEdits: 5_000,
  megaAdds: 200,
  megaDeletes: 100,
  devHistory: 600,
  aliceHistory: 400,
  devPending: 4_000,
  othersPending: 5_400,
  shelves: 600,
};

const t0 = performance.now();
const log = (message: string) =>
  console.log(`[${((performance.now() - t0) / 1000).toFixed(1).padStart(6)}s] ${message}`);

async function pool<T>(
  items: readonly T[],
  width: number,
  work: (item: T, index: number) => Promise<void>,
) {
  let next = 0;
  await Promise.all(
    Array.from({ length: width }, async () => {
      while (next < items.length) {
        const index = next++;
        await work(items[index]!, index);
      }
    }),
  );
}

const pad = (n: number, width: number) => String(n).padStart(width, "0");
const smallPath = (dir: number, file: number) => `big/d${pad(dir, 3)}/f${pad(file, 4)}.ts`;

function smallFile(dir: number, file: number, revision: number): string {
  const lines: string[] = [`// module d${pad(dir, 3)}/f${pad(file, 4)}`, ""];
  for (let fn = 0; fn < 6; fn++) {
    const bump = revision > 0 && fn === revision % 6 ? ` + ${revision}` : "";
    lines.push(
      `export function compute_${dir}_${file}_${fn}(input: number): number {`,
      `  const scaled = input * ${fn + 2}${bump};`,
      `  return scaled - ${dir + file};`,
      `}`,
      "",
    );
  }
  return lines.join("\n");
}

/** A large TypeScript file of ten-line functions; `revision` rewrites one line in every 100. */
function hugeFile(name: string, lines: number, revision: number): string {
  const out: string[] = [`// ${name}: generated fixture`, ""];
  let fn = 0;
  while (out.length < lines) {
    const edited = revision > 0 && fn % 10 === revision % 10;
    out.push(
      `export function ${name}_step_${fn}(state: Float64Array, dt: number): number {`,
      `  let acc = ${fn};`,
      `  for (let i = 0; i < state.length; i++) {`,
      edited
        ? `    acc += state[i]! * dt * ${revision + 1}; // rev ${revision}`
        : `    acc += state[i]! * dt;`,
      `  }`,
      `  if (acc > ${fn * 3}) {`,
      `    acc -= ${fn};`,
      `  }`,
      `  return acc;`,
      `}`,
    );
    fn++;
  }
  return out.join("\n") + "\n";
}

const changeNumber = (output: string) => {
  const match =
    /Change (\d+) (created|submitted)/.exec(output) ?? /renamed change (\d+)/.exec(output);
  if (!match) throw new Error(`No change number in: ${output}`);
  return Number(match[1]);
};

const server = await LabServer.start({ keep: true, verify: true });
let stopping = false;
const stop = async () => {
  if (stopping) return;
  stopping = true;
  await server.stop();
  process.exit(0);
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);

try {
  const seeded = await seed(server);
  log(`base seed done on ${server.p4port} (${server.base})`);

  const root = (client: string) => server.workspaceRoot(client);
  const run = (user: string, client: string, args: string[], stdin?: string) =>
    server.p4(args, { user, client, cwd: root(client), ...(stdin === undefined ? {} : { stdin }) });
  const newChange = async (user: string, client: string, description: string) =>
    changeNumber(
      (
        await run(
          user,
          client,
          ["change", "-i"],
          `Change: new\n\nClient: ${client}\n\nUser: ${user}\n\nDescription:\n\t${description}\n`,
        )
      ).stdout,
    );
  const write = (client: string, path: string, content: string | Uint8Array) => {
    const full = join(root(client), path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  };
  const listFile = (name: string, paths: readonly string[]) => {
    const file = join(server.base, `${name}.list`);
    writeFileSync(file, paths.join("\n") + "\n");
    return file;
  };

  // 1. One import changelist: 20,000 small files, 4 x 50,000-line files, one 200,000-line file, a binary.
  const importPaths: string[] = [];
  for (let dir = 0; dir < SCALE.dirs; dir++)
    for (let file = 0; file < SCALE.filesPerDir; file++) {
      write("dev-main", smallPath(dir, file), smallFile(dir, file, 0));
      importPaths.push(smallPath(dir, file));
    }
  const huge = Array.from({ length: SCALE.hugeFiles }, (_, i) => `big/huge/h${i}.ts`);
  for (const [i, path] of huge.entries())
    write("dev-main", path, hugeFile(`h${i}`, SCALE.hugeLines, 0));
  write("dev-main", "big/huge/giant.ts", hugeFile("giant", SCALE.giantLines, 0));
  importPaths.push(...huge, "big/huge/giant.ts");
  const binary = new Uint8Array(1 << 20);
  for (let i = 0; i < binary.length; i++) binary[i] = (i * 2654435761) >>> 24;
  write("dev-main", "big/assets/atlas.bin", binary);
  log(`wrote ${importPaths.length + 1} files`);
  await run("dev", "dev-main", ["-x", listFile("import", importPaths), "add", "-t", "text"]);
  await run("dev", "dev-main", ["add", "-t", "binary", "big/assets/atlas.bin"]);
  const importChange = await newChange(
    "dev",
    "dev-main",
    "Import the big tree (20,000 modules, simulation kernels, atlas)",
  );
  await run("dev", "dev-main", ["reopen", "-c", String(importChange), "//depot/big/..."]);
  await run("dev", "dev-main", ["submit", "-c", String(importChange)]);
  log(`import submitted as change ${importChange}`);

  // 2. Submitted history: two authors in parallel on disjoint directories.
  await run("alice", "alice-main", ["sync", "-q", "//depot/big/d15*/...", "//depot/big/d16*/..."]);
  const verbs = [
    "Tune",
    "Fix overflow in",
    "Refactor",
    "Profile and speed up",
    "Harden",
    "Document",
  ];
  const history: number[] = [];
  const author = async (
    user: string,
    client: string,
    count: number,
    firstDir: number,
    dirCount: number,
    special: boolean,
  ) => {
    const revisions = new Map<string, number>();
    for (let i = 0; i < count; i++) {
      const dir = firstDir + (i % dirCount);
      const paths = Array.from({ length: 8 }, (_, k) =>
        smallPath(dir, (i * 7 + k * 13) % SCALE.filesPerDir),
      );
      const unique = [...new Set(paths)];
      const withHuge = special && i % 10 === 0;
      const change = await newChange(
        user,
        client,
        `${verbs[i % verbs.length]} d${pad(dir, 3)} integration step (${user} #${i})`,
      );
      await run(user, client, [
        "edit",
        "-c",
        String(change),
        ...unique,
        ...(withHuge ? [huge[0]!] : []),
      ]);
      for (const path of unique) {
        const revision = (revisions.get(path) ?? 0) + 1;
        revisions.set(path, revision);
        const [, d, f] = /d(\d+)\/f(\d+)/.exec(path)!;
        write(client, path, smallFile(Number(d), Number(f), revision));
      }
      if (withHuge) write(client, huge[0]!, hugeFile("h0", SCALE.hugeLines, i / 10 + 1));
      if (special && i % 50 === 25) {
        const added = `big/d${pad(dir, 3)}/added_${i}.ts`;
        write(client, added, smallFile(dir, 9000 + i, 0));
        await run(user, client, ["add", "-c", String(change), "-t", "text", added]);
      }
      if (special && i % 75 === 40)
        await run(user, client, [
          "delete",
          "-c",
          String(change),
          smallPath(99, i % SCALE.filesPerDir),
        ]);
      if (special && i % 100 === 60) {
        const from = smallPath(98, i % SCALE.filesPerDir);
        await run(user, client, ["edit", "-c", String(change), from]);
        await run(user, client, [
          "move",
          "-c",
          String(change),
          from,
          from.replace(/f(\d+)\.ts$/, "renamed_$1.ts"),
        ]);
      }
      await run(user, client, ["submit", "-c", String(change)]);
      history.push(change);
      if ((i + 1) % 100 === 0) log(`${user}: ${i + 1}/${count} submitted`);
    }
  };
  await Promise.all([
    author("dev", "dev-main", SCALE.devHistory, 50, 48, true),
    author("alice", "alice-main", SCALE.aliceHistory, 150, 10, false),
  ]);
  history.sort((a, b) => a - b);
  log(`submitted history: ${history.length} changes (${history[0]}..${history.at(-1)})`);

  // 3. The mega pending changelist in dev-main.
  const mega = await newChange(
    "dev",
    "dev-main",
    "MEGA: engine-wide numeric kernel rewrite (5,000 modules + simulation kernels)",
  );
  const megaEdits: string[] = [];
  for (let dir = 0; dir < 50; dir++)
    for (let file = 0; file < SCALE.filesPerDir; file++) megaEdits.push(smallPath(dir, file));
  const megaHuge = [huge[1]!, huge[2]!, huge[3]!, "big/huge/giant.ts"];
  await run("dev", "dev-main", [
    "-x",
    listFile("mega-edit", [...megaEdits.slice(0, SCALE.megaEdits), ...megaHuge]),
    "edit",
    "-c",
    String(mega),
  ]);
  await run("dev", "dev-main", ["edit", "-c", String(mega), "big/assets/atlas.bin"]);
  for (const path of megaEdits.slice(0, SCALE.megaEdits)) {
    const [, d, f] = /d(\d+)\/f(\d+)/.exec(path)!;
    write("dev-main", path, smallFile(Number(d), Number(f), 1 + (Number(f) % 5)));
  }
  for (const [i, path] of megaHuge.slice(0, 3).entries())
    write("dev-main", path, hugeFile(`h${i + 1}`, SCALE.hugeLines, i + 2));
  write("dev-main", "big/huge/giant.ts", hugeFile("giant", SCALE.giantLines, 3));
  binary[7] = 255;
  write("dev-main", "big/assets/atlas.bin", binary);
  const megaAdds = Array.from(
    { length: SCALE.megaAdds },
    (_, i) => `big/new/kernel_${pad(i, 4)}.ts`,
  );
  for (const [i, path] of megaAdds.entries()) write("dev-main", path, smallFile(900, i, 0));
  await run("dev", "dev-main", [
    "-x",
    listFile("mega-add", megaAdds),
    "add",
    "-c",
    String(mega),
    "-t",
    "text",
  ]);
  const megaDeletes = Array.from({ length: SCALE.megaDeletes }, (_, i) => smallPath(120, i));
  await run("dev", "dev-main", [
    "-x",
    listFile("mega-delete", megaDeletes),
    "delete",
    "-c",
    String(mega),
  ]);
  log(
    `mega pending change ${mega}: ${SCALE.megaEdits + megaHuge.length + 1} edits, ${megaAdds.length} adds, ${megaDeletes.length} deletes`,
  );

  // 4. Thousands of pending changelists: dev's, other users', and other users' shelves.
  const others = ["bob", "carol", "dmitri"]; // the unlicensed p4d allows five users
  for (const user of others) {
    mkdirSync(root(`${user}-main`), { recursive: true });
    await server.p4(["client", "-i"], {
      user,
      stdin: `Client: ${user}-main\n\nOwner: ${user}\n\nRoot: ${root(`${user}-main`)}\n\nOptions: noallwrite noclobber nocompress unlocked nomodtime rmdir\n\nLineEnd: unix\n\nView:\n\t//depot/... //${user}-main/...\n`,
    });
  }
  const areas = [
    "renderer",
    "physics",
    "audio",
    "net/replication",
    "tools/baker",
    "core/memory",
    "ui/hud",
    "ai/nav",
  ];
  let made = 0;
  const devPending = Array.from({ length: SCALE.devPending }, (_, i) => i);
  let firstDevPending = 0;
  await pool(devPending, 12, async (i) => {
    const change = await newChange(
      "dev",
      "dev-main",
      `WIP ${areas[i % areas.length]}: ${verbs[i % verbs.length]!.toLowerCase()} pass ${i}`,
    );
    if (i === 0) firstDevPending = change;
    if (i % 20 === 0 && i / 20 < 200) {
      const path = smallPath(100 + Math.floor(i / 20 / 100), (i / 20) % 100);
      await run("dev", "dev-main", ["edit", "-c", String(change), path]);
      const [, d, f] = /d(\d+)\/f(\d+)/.exec(path)!;
      write("dev-main", path, smallFile(Number(d), Number(f), 3));
    }
    if (++made % 1000 === 0) log(`dev pending: ${made}/${SCALE.devPending}`);
  });
  made = 0;
  await pool(
    Array.from({ length: SCALE.othersPending }, (_, i) => i),
    12,
    async (i) => {
      const user = others[i % others.length]!;
      await newChange(user, `${user}-main`, `${user} WIP ${areas[i % areas.length]} ${i}`);
      if (++made % 1000 === 0) log(`other users' pending: ${made}/${SCALE.othersPending}`);
    },
  );
  made = 0;
  await pool(
    Array.from({ length: SCALE.shelves }, (_, i) => i),
    8,
    async (i) => {
      const mine = i % 6 === 0;
      const user = mine ? "alice" : others[i % others.length]!;
      const client = `${user}-main`;
      const change = await newChange(
        user,
        client,
        `Shelf for review: ${areas[i % areas.length]} candidate ${i}`,
      );
      if (mine) {
        const path = smallPath(160 + Math.floor(i / 100), i % 100);
        await run(user, client, ["edit", "-c", String(change), path]);
        const [, d, f] = /d(\d+)\/f(\d+)/.exec(path)!;
        write(client, path, smallFile(Number(d), Number(f), 4));
      } else {
        const path = `big/proposals/${user}/proposal_${pad(i, 4)}.ts`;
        write(client, path, smallFile(700, i, 0));
        await run(user, client, ["add", "-c", String(change), "-t", "text", path]);
      }
      await run(user, client, ["shelve", "-c", String(change)]);
      await run(user, client, ["revert", "-k", "-c", String(change), "//..."]);
      if (++made % 200 === 0) log(`shelves: ${made}/${SCALE.shelves}`);
    },
  );

  const counts = {
    files: Number(
      (await server.p4(["-ztag", "-F", "%fileCount%", "sizes", "-s", "//depot/..."])).stdout.trim(),
    ),
    submitted: (await server.p4(["changes", "-s", "submitted"])).stdout.trim().split("\n").length,
    pending: (await server.p4(["changes", "-s", "pending"])).stdout.trim().split("\n").length,
    shelved: (await server.p4(["changes", "-s", "shelved"])).stdout.trim().split("\n").length,
    megaOpened: (await run("dev", "dev-main", ["opened", "-c", String(mega)])).stdout
      .trim()
      .split("\n").length,
  };
  const state = {
    release: server.toolchain.release,
    port: server.p4port,
    base: server.base,
    env: server.env({ client: "dev-main" }),
    cwd: root("dev-main"),
    scale: SCALE,
    counts,
    seeded,
    importChange,
    mega,
    firstDevPending,
    historyFrom: history[0],
    historyTo: history.at(-1),
    seedSeconds: Math.round((performance.now() - t0) / 1000),
    pid: process.pid,
  };
  writeFileSync(STATE, JSON.stringify(state, null, 2));
  log(`ready: ${JSON.stringify(counts)}`);
} catch (error) {
  console.error(error);
  await server.stop();
  process.exit(1);
}
await new Promise(() => {});
