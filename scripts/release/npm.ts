// Packs the npm packages into .lab/npm/ and checks them from a clean install:
// @rip4/p4, @rip4/p4-native and @rip4/swarm (compiled JavaScript), and @rip4/libp4x-<target>
// with this platform's library. Publishing is left to a person. Every target's own
// runner makes its library package; the JavaScript ones are the same everywhere.
// `--pack` only packs and `--check` only checks, so that a release can store what it
// packed before the check runs other people's packages.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { PROG_VERSION } from "../../packages/p4/src/transport.ts";
import { defaultLibraryPath } from "../../packages/p4-native/src/executable.ts";
import { LabServer, REPO_ROOT, seed } from "../../packages/testkit/src/index.ts";
import { libraryNotices } from "./notices.ts";

/** The targets that release.yml builds. Alpine is absent: P4API needs glibc. */
const TARGETS = ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64", "win32-x64"];
const target = `${process.platform}-${process.arch}`;
if (!TARGETS.includes(target)) throw new Error(`No npm package for ${target}`);
const windows = process.platform === "win32";

function run(bin: string, args: string[], cwd: string, env = process.env): string {
  // npm is a batch file on Windows, which only a shell can start.
  const shell = windows && bin === "npm";
  // Node joins the arguments for a shell without quoting them.
  const argv = shell ? args.map((arg) => (/^[\w@./=:\\-]+$/.test(arg) ? arg : `"${arg}"`)) : args;
  const result = spawnSync(bin, argv, { cwd, env, encoding: "utf8", shell });
  if (result.error) throw result.error;
  if (result.status !== 0)
    throw new Error(`${bin} ${args.join(" ")} failed: ${result.stderr || result.stdout}`);
  return result.stdout;
}

const out = join(REPO_ROOT, ".lab", "npm");
const step = process.argv[2];
if (step !== undefined && step !== "--pack" && step !== "--check")
  throw new Error("Usage: npm.ts [--pack | --check]");
const scratch = mkdtempSync(join(tmpdir(), "rip4 npm "));

type Manifest = Record<string, unknown>;
const shared = {
  version: PROG_VERSION,
  license: "MIT",
  repository: { type: "git", url: "git+https://github.com/runreal/rip4.git" },
};

function pack(name: string, manifest: Manifest, fill: (stage: string) => void): string {
  const stage = join(scratch, name.replace("/", "-"));
  mkdirSync(stage, { recursive: true });
  fill(stage);
  cpSync(join(REPO_ROOT, "LICENSE"), join(stage, "LICENSE"));
  writeFileSync(
    join(stage, "package.json"),
    `${JSON.stringify({ name, ...shared, ...manifest }, null, 2)}\n`,
  );
  run("npm", ["pack", "--pack-destination", out], stage);
  return tarball(name);
}
const tarball = (name: string) =>
  join(out, `${name.replace("@", "").replace("/", "-")}-${PROG_VERSION}.tgz`);

/** The repository's manifest without what only the workspace uses. */
function library(folder: string, extra: Manifest = {}): string {
  const root = join(REPO_ROOT, "packages", folder);
  if (!existsSync(join(root, "dist"))) throw new Error("Run vp run build before packing");
  const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
    name: string;
    description: string;
    exports: Record<string, string | { types: string; default: string }>;
    dependencies?: Record<string, string>;
  };
  const exports = Object.fromEntries(
    Object.entries(manifest.exports).flatMap(([path, entry]) =>
      typeof entry === "string" ? [] : [[path, { types: entry.types, default: entry.default }]],
    ),
  );
  const dependencies = Object.fromEntries(
    Object.entries(manifest.dependencies ?? {}).map(([name, range]) => [
      name,
      range.startsWith("workspace:") ? PROG_VERSION : range,
    ]),
  );
  return pack(
    manifest.name,
    {
      description: manifest.description,
      type: "module",
      engines: { node: ">=24" },
      exports,
      dependencies,
      ...extra,
    },
    (stage) => cpSync(join(root, "dist"), join(stage, "dist"), { recursive: true }),
  );
}

function packAll(): void {
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  const shim = defaultLibraryPath();
  if (!existsSync(shim)) throw new Error("Run vp run native:build before packing");
  const [os, cpu] = target.split("-");
  library("p4");
  library("p4-native", {
    optionalDependencies: Object.fromEntries(
      TARGETS.map((name) => [`@rip4/libp4x-${name}`, PROG_VERSION]),
    ),
  });
  library("swarm");
  pack(
    `@rip4/libp4x-${target}`,
    {
      description: `libp4x for ${target}: rip4's C interface to the Perforce P4API`,
      os: [os],
      cpu: [cpu],
      ...(os === "linux" ? { libc: ["glibc"] } : {}),
    },
    (stage) => {
      const copy = join(stage, basename(shim));
      cpSync(shim, copy);
      if (os === "linux") run("strip", ["--strip-debug", copy], stage);
      const notices = readFileSync(join(REPO_ROOT, "THIRD_PARTY_NOTICES.md"), "utf8");
      writeFileSync(
        join(stage, "THIRD_PARTY_NOTICES.md"),
        libraryNotices(readFileSync(copy), notices).text,
      );
    },
  );
}

/** Installs the tarballs the way a consumer would, away from this repository, and uses them. */
async function check(): Promise<void> {
  const tarballs = ["p4", "p4-native", `libp4x-${target}`, "swarm"].map((name) =>
    tarball(`@rip4/${name}`),
  );
  for (const path of tarballs) if (!existsSync(path)) throw new Error(`${path} is not packed`);
  const consumer = join(scratch, "consumer");
  mkdirSync(consumer);
  const file = (path: string) => `file:${path}`;
  const stub = join(scratch, "stub");
  mkdirSync(stub);
  writeFileSync(join(stub, "package.json"), JSON.stringify({ name: "stub", version: "0.0.0" }));
  const [p4, native, libp4x, swarm] = tarballs as [string, string, string, string];
  writeFileSync(
    join(consumer, "package.json"),
    JSON.stringify({
      private: true,
      type: "module",
      dependencies: {
        "@rip4/p4": file(p4),
        "@rip4/p4-native": file(native),
        [`@rip4/libp4x-${target}`]: file(libp4x),
        "@rip4/swarm": file(swarm),
      },
      // Nothing named @rip4 may come from the registry, where anybody could have put it.
      overrides: {
        "@rip4/p4": "$@rip4/p4",
        ...Object.fromEntries(
          TARGETS.map((name) => [
            `@rip4/libp4x-${name}`,
            name === target ? `$@rip4/libp4x-${name}` : file(stub),
          ]),
        ),
      },
    }),
  );
  const flags = ["--ignore-scripts", "--no-audit", "--no-fund", "--loglevel=error"];
  run("npm", ["install", ...flags], consumer);
  const server = await LabServer.start();
  try {
    await seed(server);
    writeFileSync(
      join(consumer, "check.js"),
      `import { P4 } from "@rip4/p4";
import { SidecarTransport, defaultLibraryPath } from "@rip4/p4-native";
import { SwarmClient } from "@rip4/swarm";
new SwarmClient({ baseUrl: "https://swarm.invalid", user: "dev", ticket: () => "" });
const transport = SidecarTransport.open(JSON.parse(process.env.SETTINGS));
const { userName } = await new P4(transport).info();
await transport.close();
console.log(JSON.stringify({ userName, library: defaultLibraryPath() }));
`,
    );
    const { RIP4_LIBP4X_PATH: _path, ...env } = process.env;
    const settings = {
      port: server.p4port,
      user: "dev",
      client: "dev-main",
      cwd: server.workspaceRoot("dev-main"),
      env: server.env(),
    };
    const result = JSON.parse(
      run(process.execPath, ["check.js"], consumer, { ...env, SETTINGS: JSON.stringify(settings) }),
    ) as { userName: string; library: string };
    assert.equal(result.userName, "dev");
    assert.ok(result.library.includes(join("@rip4", `libp4x-${target}`)), result.library);
  } finally {
    await server.stop();
  }
  console.log(`Used from a clean install:\n${tarballs.join("\n")}`);
}

try {
  if (step !== "--check") packAll();
  if (step !== "--pack") await check();
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
