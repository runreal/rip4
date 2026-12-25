import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { availableParallelism } from "node:os";
import { resolve } from "node:path";
import {
  MACOS_DEPLOYMENT_TARGETS,
  OPENSSL_UNUSED_DIR,
  prepareNativeSources,
  REPO_ROOT,
  windowsGenerator,
} from "../packages/testkit/src/toolchain.ts";

const platform = `${process.platform}-${process.arch}`;
const targets: Record<string, string> = {
  "darwin-arm64": "darwin64-arm64-cc",
  "darwin-x64": "darwin64-x86_64-cc",
  "linux-x64": "linux-x86_64",
  "linux-arm64": "linux-aarch64",
  "win32-x64": "VC-WIN64A",
};

function run(bin: string, args: string[], cwd: string, env?: NodeJS.ProcessEnv) {
  const proc = spawnSync(bin, args, { cwd, stdio: "inherit", env: env ?? process.env });
  if (proc.error) throw new Error(`Cannot launch ${bin}: ${proc.error.message}`);
  if (proc.status !== 0)
    throw new Error(`${bin} failed (status ${proc.status}, signal ${proc.signal})`);
}

function output(bin: string, args: string[]): string {
  const proc = spawnSync(bin, args, { encoding: "utf8", windowsHide: true });
  return proc.status === 0 ? proc.stdout.trim() : "";
}

function visualStudio(): string {
  const vswhere = resolve(
    process.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)",
    "Microsoft Visual Studio/Installer/vswhere.exe",
  );
  return windowsGenerator({
    override: process.env.RIP4_CMAKE_GENERATOR,
    active: process.env.VisualStudioVersion,
    installed: output(vswhere, [
      "-latest",
      "-products",
      "*",
      "-requires",
      "Microsoft.VisualStudio.Component.VC.Tools.x86.x64",
      "-property",
      "installationVersion",
    ]),
    known: output("cmake", ["--help"]),
  });
}

const target = targets[platform];
if (!target) throw new Error(`Unsupported native target: ${platform}`);
const windows = process.platform === "win32";
const macos = MACOS_DEPLOYMENT_TARGETS[platform];
if (process.platform === "darwin" && !macos) throw new Error(`No macOS target for ${platform}`);
const env = macos ? { ...process.env, MACOSX_DEPLOYMENT_TARGET: macos } : process.env;
const { sdkDir, opensslSource, opensslSha } = await prepareNativeSources();
const out = resolve(REPO_ROOT, ".lab/native", platform);
const build = resolve(REPO_ROOT, ".lab/build", platform);
// OpenSSL never reads a configuration file on its own (no-autoload-config), and its
// compiled-in directories cannot be a writable or build-host path such as /usr/local/ssl.
const opensslOptions = [
  target,
  "no-shared",
  "no-tests",
  "no-module",
  "no-autoload-config",
  `--prefix=${OPENSSL_UNUSED_DIR}`,
  `--openssldir=${OPENSSL_UNUSED_DIR}`,
  ...(windows ? ["no-asm"] : ["-fPIC"]),
  ...(macos ? [`-mmacosx-version-min=${macos}`] : []),
];
// Rebuild OpenSSL whenever its source or options change.
const opensslKey = createHash("sha256")
  .update(JSON.stringify([opensslSha, opensslOptions]))
  .digest("hex")
  .slice(0, 16);
const ssl = resolve(build, `openssl-${opensslKey}`);
const marker = resolve(ssl, ".built");
const parallel = String(Math.min(availableParallelism(), 8));

if (!existsSync(marker)) {
  await rm(ssl, { recursive: true, force: true });
  await mkdir(ssl, { recursive: true });
  // OpenSSL's Windows build needs a native Windows perl. The MSYS perl that Git's
  // shell puts first on PATH lacks modules Configure loads (first hosted build,
  // 2026-11-26: "Can't locate OpenSSL/fallback.pm" with Windows-style paths).
  const strawberry = "C:\\Strawberry\\perl\\bin\\perl.exe";
  const perl = process.env.RIP4_PERL ?? (windows && existsSync(strawberry) ? strawberry : "perl");
  // Configure derives the source directory from this path and writes it into the
  // makefile, where a backslash can escape what follows it.
  const script = resolve(opensslSource, "Configure");
  const configure = windows ? script.replaceAll("\\", "/") : script;
  run(perl, [configure, ...opensslOptions], ssl, env);
  run(
    windows ? "nmake" : "make",
    windows ? ["/nologo", "build_libs"] : ["-s", "-j", parallel, "build_libs"],
    ssl,
    env,
  );
  await writeFile(marker, "");
}

const native = resolve(REPO_ROOT, "packages/p4-native/native");
const nativeBuild = resolve(build, "cmake");
const generator = windows ? visualStudio() : undefined;
// A cache configured from another checkout path (a moved or copied repository) or
// for another generator makes cmake refuse to run; start that build directory over.
const cache = resolve(nativeBuild, "CMakeCache.txt");
if (existsSync(cache)) {
  const text = await readFile(cache, "utf8");
  const home = /^CMAKE_HOME_DIRECTORY:INTERNAL=(.*)$/m.exec(text)?.[1]?.trim();
  const previous = /^CMAKE_GENERATOR:INTERNAL=(.*)$/m.exec(text)?.[1]?.trim();
  if ((home !== undefined && resolve(home) !== native) || (generator && previous !== generator))
    await rm(nativeBuild, { recursive: true, force: true });
}
run(
  "cmake",
  [
    "-S",
    native,
    "-B",
    nativeBuild,
    ...(generator ? ["-G", generator] : []),
    // Only the Visual Studio generators take a platform.
    ...(generator?.startsWith("Visual Studio") ? ["-A", "x64"] : []),
    ...(process.platform === "darwin"
      ? [
          `-DCMAKE_OSX_ARCHITECTURES=${process.arch === "arm64" ? "arm64" : "x86_64"}`,
          `-DCMAKE_OSX_DEPLOYMENT_TARGET=${macos}`,
        ]
      : []),
    `-DRIP4_WERROR=${process.env.RIP4_WERROR === "1" ? "ON" : "OFF"}`,
    "-DCMAKE_BUILD_TYPE=Release",
    `-DP4API_DIR=${sdkDir}`,
    `-DOPENSSL_DIR=${ssl}`,
    `-DRIP4_OUTPUT_DIR=${out}`,
  ],
  REPO_ROOT,
  env,
);
run(
  "cmake",
  ["--build", nativeBuild, "--config", "Release", "--parallel", parallel],
  REPO_ROOT,
  env,
);
