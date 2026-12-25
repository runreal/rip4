// Official test tools and native build inputs, hash-pinned before use.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, rename, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { pipeline } from "node:stream/promises";
import manifest from "../../../toolchain.json" with { type: "json" };

export const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));

/**
 * Oldest macOS each native target supports: what the pinned vendor builds target
 * (toolchain.json vendorBase: bin.macosx12arm64, bin.macosx1015x86_64). Without an
 * explicit target the compiler uses the build host's OS version.
 */
export const MACOS_DEPLOYMENT_TARGETS: Readonly<Record<string, string>> = {
  "darwin-arm64": "12.0",
  "darwin-x64": "10.15",
};

/**
 * The CMake generator for the Windows build. `active` is VisualStudioVersion of the
 * developer prompt, whose nmake builds OpenSSL; `installed` is the newest version
 * found; `known` is what this CMake offers (Visual Studio 2026 needs CMake 4.2).
 */
export function windowsGenerator({
  override,
  active,
  installed,
  known,
}: {
  override?: string | undefined;
  active?: string | undefined;
  installed?: string | undefined;
  known: string;
}): string {
  if (override) return override;
  const newest = "Visual Studio 18 2026";
  const major = Number.parseInt(active || installed || "", 10);
  return major === 18 && known.includes(newest) ? newest : "Visual Studio 17 2022";
}

/**
 * OpenSSL's compiled-in OPENSSLDIR, ENGINESDIR and MODULESDIR root. Nothing can be
 * created below /dev/null, so OpenSSL never reads files from a writable or
 * build-host path. On Windows it is under System32, writable only by the system.
 */
export const OPENSSL_UNUSED_DIR =
  process.platform === "win32"
    ? "C:\\Windows\\System32\\rip4-openssl-unused"
    : "/dev/null/rip4-openssl";
const platforms = manifest.platforms;
type Artifact = { path: string; sha256: string };
const key = `${process.platform}-${process.arch}`;
const dir = resolve(REPO_ROOT, process.env.RIP4_P4_TOOLS ?? `.lab/tools/${key}`);

function getPin() {
  if (!Object.hasOwn(platforms, key)) throw new Error(`No pinned Perforce toolchain for ${key}`);
  return platforms[key as keyof typeof platforms];
}

async function verify(path: string, pin: Artifact) {
  if (!existsSync(path))
    throw new Error(`Missing pinned artifact at ${path}. Run vp run lab:fetch.`);
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  const actual = hash.digest("hex");
  if (actual !== pin.sha256)
    throw new Error(`${path}: got SHA-256 ${actual}; expected ${pin.sha256}`);
}

async function download(artifact: Artifact, url: string, executable = false) {
  const output = resolve(dir, artifact.path);
  if (existsSync(output)) {
    await verify(output, artifact);
  } else {
    const scratch = await mkdtemp(resolve(dir, ".download-"));
    try {
      const temp = resolve(scratch, artifact.path);
      const response = await fetch(url, { signal: AbortSignal.timeout(180_000) });
      if (!response.ok || !response.body) throw new Error(`${url}: HTTP ${response.status}`);
      const reader = response.body.getReader();
      async function* chunks() {
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) return;
            yield value;
          }
        } finally {
          await reader.cancel();
        }
      }
      await pipeline(chunks(), createWriteStream(temp, { flags: "wx" }));
      await verify(temp, artifact);
      await rename(temp, output);
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  }
  if (executable && process.platform !== "win32") await chmod(output, 0o755);
}

async function extract(artifact: Artifact, name: string, marker: string): Promise<string> {
  const output = resolve(dir, `${name}-${artifact.sha256}`);
  if (existsSync(resolve(output, marker))) return output;
  const scratch = await mkdtemp(resolve(dir, ".extract-"));
  try {
    // bsdtar on Windows and macOS supports zip and gzip; Linux uses gzip pins.
    const tar =
      process.platform === "win32"
        ? resolve(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe")
        : "tar";
    const result = spawnSync(tar, ["-xf", resolve(dir, artifact.path), "-C", scratch], {
      stdio: "inherit",
    });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`tar could not extract ${artifact.path}`);
    const dirs = (await readdir(scratch, { withFileTypes: true })).filter((entry) =>
      entry.isDirectory(),
    );
    const root = [scratch, ...dirs.map((entry) => resolve(scratch, entry.name))].find((candidate) =>
      existsSync(resolve(candidate, marker)),
    );
    if (!root) throw new Error(`${artifact.path} did not contain ${marker}`);
    await rename(root, output);
    return output;
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

export async function fetchToolchain() {
  const pin = getPin();
  await mkdir(dir, { recursive: true });
  await Promise.all([
    ...Object.entries(pin.artifacts).map(([name, artifact]) =>
      download(artifact, new URL(artifact.path, pin.vendorBase).href, name !== "sdk"),
    ),
    download(manifest.openssl, manifest.openssl.url),
  ]);
  await prepareNativeSources();
  return locateToolchain({ verify: true });
}

export async function prepareNativeSources() {
  const {
    artifacts: { sdk },
  } = getPin();
  await Promise.all([
    verify(resolve(dir, sdk.path), sdk),
    verify(resolve(dir, manifest.openssl.path), manifest.openssl),
  ]);
  return {
    sdkDir: await extract(sdk, "sdk", "include/p4/clientapi.h"),
    opensslSource: await extract(manifest.openssl, "openssl-src", "Configure"),
    opensslSha: manifest.openssl.sha256,
  };
}

export interface Toolchain {
  release: string;
  dir: string;
  p4: string;
  p4d: string;
  sdkDir: string | undefined;
}

export async function locateToolchain(options: { verify?: boolean } = {}): Promise<Toolchain> {
  const { artifacts } = getPin();
  const p4 = resolve(dir, artifacts.p4.path);
  const p4d = resolve(dir, artifacts.p4d.path);
  if (options.verify) {
    await Promise.all(
      [...Object.values(artifacts), manifest.openssl].map((artifact) =>
        verify(resolve(dir, artifact.path), artifact),
      ),
    );
  } else {
    for (const path of [p4, p4d]) {
      if (!existsSync(path))
        throw new Error(`Missing pinned executable at ${path}. Run vp run lab:fetch.`);
    }
  }
  const sdkDir = resolve(dir, `sdk-${artifacts.sdk.sha256}`);
  return {
    release: `${manifest.release}/${manifest.build}`,
    dir,
    p4,
    p4d,
    sdkDir: existsSync(resolve(sdkDir, "include/p4/clientapi.h")) ? sdkDir : undefined,
  };
}
