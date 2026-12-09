// Seeds a disposable pinned p4d with a game-studio style repository for the README
// hero recording, and keeps it running. Everything is synthetic and generated here.
//   vpx --conditions=source --disable-warning=ExperimentalWarning scripts/capture/hero/serve.ts
// Writes .lab/hero/state.json once ready; SIGTERM/SIGINT stops the server.
import { mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { dirname, join } from "node:path";
import { LabServer, REPO_ROOT } from "@rip4/testkit";
import { addedFile, content, description, files, FULL_NAMES, USERS, type User } from "./content.ts";

const OUT = join(REPO_ROOT, ".lab", "hero");
const STATE = join(OUT, "state.json");
mkdirSync(OUT, { recursive: true });
rmSync(STATE, { force: true });

const HISTORY: Record<User, number> = { mira: 140, jonas: 120, kai: 110, sana: 100, theo: 110 };
const SHELVES_PER_USER = 500;
/** The proxy port shown on screen; the p4d itself listens on a random free port. */
const DISPLAY_PORT = 1666;

const t0 = performance.now();
const log = (message: string) =>
  console.log(`[${((performance.now() - t0) / 1000).toFixed(1).padStart(6)}s] ${message}`);

// A neutral parent, so no path on screen names the account the recording ran under.
mkdirSync("/tmp/ember", { recursive: true });
const parent = realpathSync("/tmp/ember");
const server = await LabServer.start({ verify: true, parent });
const proxy = createServer((socket) => {
  const upstream = createConnection({ host: "127.0.0.1", port: server.port });
  socket.pipe(upstream).pipe(socket);
  socket.on("error", () => upstream.destroy());
  upstream.on("error", () => socket.destroy());
});
let stopping = false;
const stop = async () => {
  if (stopping) return;
  stopping = true;
  proxy.close();
  await server.stop();
  process.exit(0);
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);

try {
  const client = (user: User) => `${user}-ember`;
  const root = (name: string) => server.workspaceRoot(name);
  const run = (user: User, args: string[], stdin?: string, name = client(user)) =>
    server.p4(args, {
      user,
      client: name,
      cwd: root(name),
      ...(stdin === undefined ? {} : { stdin }),
    });
  const write = (name: string, path: string, text: string) => {
    const full = join(root(name), path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, text);
  };
  const newChange = async (user: User, text: string) => {
    const body = text.split("\n").join("\n\t");
    const out = (
      await run(
        user,
        ["change", "-i"],
        `Change: new\n\nClient: ${client(user)}\n\nUser: ${user}\n\nDescription:\n\t${body}\n`,
      )
    ).stdout;
    return Number(/Change (\d+) created/.exec(out)![1]);
  };

  for (const user of USERS)
    await server.p4(["user", "-i"], {
      user,
      stdin: `User: ${user}\n\nEmail: ${user}@ember.example\n\nFullName: ${FULL_NAMES[user]}\n`,
    });
  await server.p4(["depot", "-i"], {
    user: "mira",
    stdin: "Depot: ember\n\nType: local\n\nMap: ember/...\n\nDescription:\n\tEmber game project.\n",
  });
  const clients: [User, string][] = [
    ...USERS.map((user): [User, string] => [user, client(user)]),
    ["mira", "mira-ember-release"],
    ["mira", "mira-perf-lab"],
  ];
  for (const [user, name] of clients) {
    mkdirSync(root(name), { recursive: true });
    await server.p4(["client", "-i"], {
      user,
      stdin: `Client: ${name}\n\nOwner: ${user}\n\nRoot: ${root(name)}\n\nOptions: noallwrite noclobber nocompress unlocked nomodtime rmdir\n\nLineEnd: unix\n\nView:\n\t//ember/... //${name}/...\n`,
    });
  }

  // 1. Import.
  const all = files();
  const rev = new Map<string, number>();
  for (const file of all) {
    write(client("mira"), file.path, content(file, 0));
    rev.set(file.path, 0);
  }
  const list = join(server.base, "import.list");
  writeFileSync(list, all.map((file) => file.path).join("\n") + "\n");
  await run("mira", ["-x", list, "add", "-t", "text"]);
  await run("mira", ["submit", "-d", "Initial import of the Ember project"]);
  for (const user of USERS.slice(1)) await run(user, ["sync", "-q"]);
  log(`imported ${all.length} files`);

  // 2. Submitted history: every user edits only the files they own, so nothing conflicts.
  const owned = (user: User) => all.filter((file) => file.owner === user);
  const plain = (user: User, index: number) =>
    description(user, index).replace(/^(WIP: |\[review\] |Shelved for QA: )/, "");
  await Promise.all(
    USERS.map(async (user) => {
      const mine = owned(user);
      for (let i = 0; i < HISTORY[user]; i++) {
        const touched = [
          ...new Set(
            [0, 1, 2].slice(0, 1 + (i % 3)).map((k) => mine[(i * 5 + k * 7) % mine.length]!),
          ),
        ];
        await run(user, ["edit", ...touched.map((file) => file.path)]);
        for (const file of touched) {
          const next = rev.get(file.path)! + 1;
          rev.set(file.path, next);
          write(client(user), file.path, content(file, next));
        }
        await run(user, ["submit", "-d", plain(user, i)]);
      }
      log(`${user}: ${HISTORY[user]} submitted`);
    }),
  );
  for (const user of USERS) await run(user, ["sync", "-q"]);

  // 3. Teammates' shelves.
  await Promise.all(
    USERS.slice(1).map(async (user) => {
      const mine = owned(user);
      for (let i = 0; i < SHELVES_PER_USER; i++) {
        const change = await newChange(user, description(user, i + 7));
        const touched = [
          ...new Set(
            [0, 1].slice(0, 1 + (i % 2)).map((k) => mine[(i * 3 + k * 11) % mine.length]!),
          ),
        ];
        await run(user, ["edit", "-c", String(change), ...touched.map((file) => file.path)]);
        for (const file of touched)
          write(client(user), file.path, content(file, rev.get(file.path)! + 1 + (i % 3)));
        await run(user, ["shelve", "-c", String(change)]);
        await run(user, ["revert", "-k", "-c", String(change), "//..."]);
      }
      log(`${user}: ${SHELVES_PER_USER} shelves`);
    }),
  );

  // 4. Mira's own pending work: three substantial changelists and a tail of small ones.
  const mira = owned("mira");
  const byPath = (path: string) => mira.find((file) => file.path.endsWith(path))!;
  const used = new Set<string>();
  const editFiles = async (change: number, paths: readonly string[], bump = 2) => {
    const targets = paths.map(byPath);
    await run("mira", ["edit", "-c", String(change), ...targets.map((file) => file.path)]);
    for (const file of targets) {
      used.add(file.path);
      write(client("mira"), file.path, content(file, rev.get(file.path)! + bump));
    }
  };
  const tail = mira.filter((file) => !file.path.endsWith(".cs"));
  const small: number[] = [];
  for (let i = 0; i < 18; i++)
    small.push(await newChange("mira", description("mira", 1 + (i % 10))));

  const vulkan = await newChange(
    "mira",
    "RHI: pool Vulkan descriptor sets per frame\n\nDescriptor sets are now recycled per frame instead of per draw, and\nD3D12 barrier batching moves into its own translation unit.",
  );
  await editFiles(vulkan, [
    "Private/VulkanDescriptorPool.cpp",
    "Public/VulkanDescriptorPool.h",
    "Private/VulkanPipelineCache.cpp",
    "Private/ResourcePool.cpp",
  ]);
  const barriers = byPath("Private/D3D12Barriers.cpp").path;
  used.add(barriers);
  await run("mira", ["edit", "-c", String(vulkan), barriers]);
  await run("mira", [
    "move",
    "-c",
    String(vulkan),
    barriers,
    barriers.replace("D3D12Barriers", "D3D12BarrierBatcher"),
  ]);
  const readback = byPath("Public/GPUReadback.h").path;
  used.add(readback);
  await run("mira", ["delete", "-c", String(vulkan), readback]);

  const tsr = await newChange(
    "mira",
    "TSR: reduce ghosting on thin foliage\n\nRejects history more aggressively where velocity disagrees with depth.",
  );
  await editFiles(tsr, [
    "Private/TemporalUpscaler.cpp",
    "Public/TemporalUpscaler.h",
    "Private/SceneVisibility.cpp",
    "Private/PostProcessBloom.cpp",
    "Config/DefaultScalability.ini",
  ]);

  const shadows = await newChange(
    "mira",
    "Fix shadow cascade flicker on Metal\n\nStabilize cascade splits against sub-pixel camera jitter and fence\nasync compute before the shadow depth pass. Adds a small stabilizer\nthat snaps cascade bounds to texel increments.",
  );
  await editFiles(
    shadows,
    [
      "Private/ShadowCascades.cpp",
      "Public/ShadowCascades.h",
      "Private/VirtualShadowMaps.cpp",
      "Private/DeferredLighting.cpp",
      "Private/MetalAsyncCompute.cpp",
      "Public/MetalAsyncCompute.h",
      "Private/MetalCommandBuffer.cpp",
      "Config/DefaultEngine.ini",
    ],
    3,
  );
  const stabilizer = "Source/Runtime/Renderer/Private/ShadowCascadeStabilizer.cpp";
  write(client("mira"), stabilizer, addedFile(stabilizer, "ShadowCascadeStabilizer", "Renderer"));
  await run("mira", ["add", "-c", String(shadows), "-t", "text", stabilizer]);

  const remaining = tail.filter((file) => !used.has(file.path));
  for (const [i, change] of small.entries()) {
    const file = remaining[i % remaining.length]!;
    if (i % 4 === 3 || used.has(file.path)) continue;
    await editFiles(change, [file.path], 1);
    if (i % 5 === 0) await run("mira", ["shelve", "-c", String(change)]);
  }
  log("mira's pending work opened");

  await new Promise<void>((resolve, reject) => {
    proxy.once("error", reject);
    proxy.listen(DISPLAY_PORT, "127.0.0.1", resolve);
  });

  const count = async (args: string[]) =>
    (await server.p4(args, { user: "mira" })).stdout.trim().split("\n").filter(Boolean).length;
  const env = server.env({ user: "mira" });
  delete env.P4PORT;
  delete env.P4USER;
  delete env.P4CLIENT;
  const state = {
    release: server.toolchain.release,
    port: `localhost:${DISPLAY_PORT}`,
    p4port: server.p4port,
    base: server.base,
    env,
    cwd: server.base,
    shadows,
    counts: {
      files: all.length + 1,
      submitted: await count(["changes", "-s", "submitted"]),
      pending: await count(["changes", "-s", "pending"]),
      shelved: await count(["changes", "-s", "shelved"]),
    },
    seedSeconds: Math.round((performance.now() - t0) / 1000),
  };
  writeFileSync(STATE, JSON.stringify(state, null, 2));
  log(`ready on ${state.port} (p4d ${server.p4port}): ${JSON.stringify(state.counts)}`);
} catch (error) {
  console.error(error);
  await stop();
}
