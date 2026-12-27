// Publishes the npm packages of one release: `npm-publish.ts <folder> [npm flags]`, where the
// folder holds one `npm-<target>` folder per target, as release.yml uploads them.
// A version on npm can never be replaced, so everything is checked before the first upload.
// Packages that others depend on go first, and a second run continues where one stopped.
//
// npm trusts a workflow only for a package that exists, so a new package's first version is
// published by a person: download the release run's `npm-*` artifacts, `npm login`, run this,
// then for each package
//   npm trust github <package> --repo runreal/rip4 --file release.yml --env npm --allow-publish
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { PROG_VERSION } from "../../packages/p4/src/transport.ts";
import { NPM_TARGETS } from "./npm-targets.ts";

const [folder, ...flags] = process.argv.slice(2);
if (!folder) throw new Error("Usage: npm-publish.ts <folder> [npm flags]");

if (process.platform === "win32") throw new Error("Publish from macOS or Linux");

function npm(args: string[], stdio: "pipe" | "inherit" = "pipe") {
  // Elsewhere, since npm refuses to run in a repository that asks for pnpm.
  const result = spawnSync("npm", args, { cwd: tmpdir(), encoding: "utf8", stdio });
  if (result.error) throw result.error;
  return result;
}

// The JavaScript packages are the same from every target; Linux's are used.
const packages = [
  ...NPM_TARGETS.map((target) => ({ name: `@rip4/libp4x-${target}`, from: target })),
  ...["p4", "swarm", "p4-native"].map((name) => ({ name: `@rip4/${name}`, from: "linux-x64" })),
].map(({ name, from }) => {
  const file = `${name.slice(1).replace("/", "-")}-${PROG_VERSION}.tgz`;
  return { name, path: resolve(folder, `npm-${from}`, file) };
});

for (const { name, path } of packages) {
  if (!existsSync(path)) throw new Error(`Missing ${path}`);
  const packed = spawnSync("tar", ["-xzOf", path, "package/package.json"], { encoding: "utf8" });
  const manifest = JSON.parse(packed.stdout) as { name: string; version: string };
  if (manifest.name !== name || manifest.version !== PROG_VERSION)
    throw new Error(`${path} holds ${manifest.name}@${manifest.version}`);
}

const registry = flags.filter((flag) => flag.startsWith("--registry="));
const pending = packages.filter(({ name, path }) => {
  const found = npm(["view", `${name}@${PROG_VERSION}`, "dist.integrity", "--json", ...registry]);
  // npm prints nothing when the package exists without this version.
  const output = found.stdout.trim();
  const reply: unknown = output ? JSON.parse(output) : undefined;
  if (found.status !== 0) {
    if ((reply as { error?: { code?: string } } | undefined)?.error?.code === "E404") return true;
    throw new Error(`Cannot look up ${name}: ${found.stderr || output}`);
  }
  if (reply === undefined) return true;
  const integrity = `sha512-${createHash("sha512").update(readFileSync(path)).digest("base64")}`;
  if (reply !== integrity)
    throw new Error(`${name}@${PROG_VERSION} is on npm already, with other contents`);
  console.log(`${name}@${PROG_VERSION} is on npm already`);
  return false;
});

for (const { name, path } of pending) {
  console.log(`Publishing ${name}@${PROG_VERSION}`);
  const { status } = npm(["publish", path, "--access", "public", ...flags], "inherit");
  if (status !== 0) throw new Error(`Publishing ${name} failed; run this again to continue`);
}
