import { spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { createRequire } from "node:module";
import { basename, dirname, join } from "node:path";
import { PROG_VERSION } from "../../packages/p4/src/transport.ts";
import { defaultLibraryPath } from "../../packages/p4-native/src/executable.ts";
import { locateToolchain, REPO_ROOT } from "../../packages/testkit/src/toolchain.ts";
import { hash } from "./hash.ts";
import { libraryNotices, noticeSection, runtimeNotices } from "./notices.ts";

const windows = process.platform === "win32";
const saneTarget = `${process.platform}-${process.arch}`;
const target = process.platform === "linux" ? `${saneTarget}-glibc` : saneTarget;
const supported = new Set([
  "darwin-arm64",
  "darwin-x64",
  "linux-arm64-glibc",
  "linux-x64-glibc",
  "win32-x64",
]);
if (process.argv.slice(2).length || !supported.has(target))
  throw new Error(
    "package:local builds only the current verified native target; see Slice 10 for musl",
  );
if (process.platform === "linux" && spawnSync("getconf", ["GNU_LIBC_VERSION"]).status !== 0)
  throw new Error("Cannot bundle the pinned GNU P4API on a musl host");

function run(executable: string, args: string[], cwd = REPO_ROOT) {
  const result = spawnSync(executable, args, { cwd, stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0)
    throw new Error(`${executable} ${args.join(" ")} failed (${result.signal ?? result.status})`);
}

/** The ffi-rs addon for this target: the native file of its platform package. */
function ffiAddon(): string {
  const abi = { linux: "-gnu", win32: "-msvc" }[process.platform as string] ?? "";
  const native = createRequire(join(REPO_ROOT, "packages/p4-native/package.json"));
  const ffi = createRequire(native.resolve("ffi-rs"));
  return ffi.resolve(`@yuuang/ffi-rs-${saneTarget}${abi}`);
}

const pin = await locateToolchain({ verify: true });
const library = defaultLibraryPath();
if (!existsSync(library)) throw new Error("Run vp run native:build before packaging");
const name = `rip4-${PROG_VERSION}-${target}`;
const root = join(REPO_ROOT, ".lab", "packages");
const notices = runtimeNotices(join(REPO_ROOT, "apps/tui/package.json"));
const binary = windows ? "rip4.exe" : "rip4";
const archive = `${name}${windows ? ".zip" : ".tar.gz"}`;
await mkdir(root, { recursive: true });
const scratch = await mkdtemp(join(root, ".stage-"));
const stage = join(scratch, name);
try {
  await mkdir(stage);
  const compiled = join(stage, binary);

  // 1. Build library dist outputs.
  run("vp", ["run", "build"]);

  // 2. Bundle self-contained CJS worker scripts for Node SEA embedding.
  run("vp", ["-C", "apps/tui", "pack", "-F", "workers"]);

  // 3. Build standalone Node SEA executable via `vp pack` (apps/tui/vite.config.ts).
  run("vp", ["-C", "apps/tui", "pack", "-F", "cli"]);

  const builtExe = join(REPO_ROOT, "apps/tui/build", binary);
  if (!existsSync(builtExe)) throw new Error(`Expected packed executable at ${builtExe}`);
  await copyFile(builtExe, compiled);
  if (!windows) await chmod(compiled, 0o755);

  const stagedLibrary = join(stage, basename(library));
  await copyFile(library, stagedLibrary);
  if (process.platform === "linux") run("strip", ["--strip-debug", stagedLibrary]);

  await copyFile(ffiAddon(), join(stage, "ffi-rs.node"));

  // Audit the copy of libp4x that ships: every component found in it needs its notice.
  const shim = libraryNotices(
    await readFile(stagedLibrary),
    await readFile(join(REPO_ROOT, "THIRD_PARTY_NOTICES.md"), "utf8"),
  );
  const runtimePolicy = await readFile(
    join(REPO_ROOT, "scripts/release/runtime-notices.txt"),
    "utf8",
  );
  // vp pack embeds the Node.js that runs this script; ship that release's own LICENSE,
  // which carries the notices of everything the Node binary links (V8, OpenSSL, ICU...).
  const nodeHome = dirname(realpathSync(process.execPath));
  const nodeLicense = [join(nodeHome, "LICENSE"), join(nodeHome, "..", "LICENSE")].find(existsSync);
  if (!nodeLicense) throw new Error(`No LICENSE beside the Node.js runtime at ${nodeHome}`);
  const nodeText = await readFile(nodeLicense, "utf8");
  if (!nodeText.includes("Node.js is licensed for use as follows"))
    throw new Error(`${nodeLicense} is not the Node.js LICENSE`);
  await writeFile(
    join(stage, "THIRD_PARTY_NOTICES.md"),
    // No `Source:` line: component sections are reserved for what libp4x embeds (notices.ts).
    `${shim.text}\n${runtimePolicy.trimEnd()}\n\n${noticeSection(`Node.js ${process.version} LICENSE`, nodeText.trimEnd())}\n${notices.text}`,
  );

  await copyFile(join(REPO_ROOT, "LICENSE"), join(stage, "LICENSE"));

  const files = [
    binary,
    basename(library),
    "ffi-rs.node",
    "LICENSE",
    "THIRD_PARTY_NOTICES.md",
  ].sort();
  const manifest = {
    schema: 1,
    version: PROG_VERSION,
    target,
    node: process.version,
    p4api: pin.release,
    license: "MIT",
    channel: "release",
    redistributable: true,
    deferred: ["signing-and-notarization"],
    libp4xComponents: shim.components,
    packages: notices.packages,
    files: await Promise.all(
      files.map(async (file) => ({
        file,
        bytes: (await stat(join(stage, file))).size,
        sha256: await hash(join(stage, file)),
      })),
    ),
  };
  await writeFile(join(stage, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);

  const archivePath = join(scratch, archive);
  if (windows) {
    run("powershell", [
      "-NoProfile",
      "-Command",
      `Compress-Archive -Path ${JSON.stringify(stage)} -DestinationPath ${JSON.stringify(archivePath)} -Force`,
    ]);
  } else {
    run("tar", ["-czf", archivePath, "-C", scratch, name]);
  }

  const archiveSha = await hash(archivePath);
  await writeFile(join(scratch, `${archive}.sha256`), `${archiveSha}  ${archive}\n`);
  const finalFolder = join(root, name);
  await rm(finalFolder, { recursive: true, force: true });
  await rename(stage, finalFolder);
  await rename(archivePath, join(root, archive));
  await rename(join(scratch, `${archive}.sha256`), join(root, `${archive}.sha256`));
  console.log(`Built ${join(root, archive)}\nSHA-256: ${archiveSha}`);
} finally {
  await rm(scratch, { recursive: true, force: true });
}
