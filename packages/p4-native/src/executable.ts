import { spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve, sep } from "node:path";
import { isSea } from "node:sea";

export const compiled = isSea();

let resolvedNode: string | undefined;

function nodeExecutable(): string {
  if (process.env.RIP4_NODE) return process.env.RIP4_NODE;
  if (!(process.versions as Record<string, string | undefined>).bun) return process.execPath;
  if (resolvedNode) return resolvedNode;
  const probe = spawnSync("node", ["-p", "process.execPath"], {
    encoding: "utf8",
    timeout: 5000,
    windowsHide: true,
  });
  resolvedNode = probe.status === 0 && probe.stdout.trim() ? probe.stdout.trim() : "node";
  return resolvedNode;
}

/** `name.js` when this package runs compiled (`dist/`), `name.ts` from source. */
export const siblingModule = (name: string, from: string = import.meta.url): string =>
  `${name}${from.endsWith(".ts") ? ".ts" : ".js"}`;

/** `RIP4_NODE` replaces the running executable, except in a compiled rip4. */
export function hostCommand(): string[] {
  if (compiled) return [process.execPath, "host"];
  return [
    nodeExecutable(),
    "--disable-warning=ExperimentalWarning",
    resolve(import.meta.dirname, siblingModule("host-main")),
  ];
}

/**
 * An Electron app keeps its packages in an archive that only Electron's own file
 * functions can read. Native code loads the copy that packagers put beside it.
 */
export const outsideArchive = (path: string): string =>
  path.replace(`.asar${sep}`, `.asar.unpacked${sep}`);

/** The library of the npm package for this platform, an optional dependency. */
function packagedLibrary(name: string): string | undefined {
  try {
    const manifest = createRequire(import.meta.url).resolve(
      `@rip4/libp4x-${process.platform}-${process.arch}/package.json`,
    );
    const path = join(dirname(manifest), name);
    const unpacked = outsideArchive(path);
    return existsSync(unpacked) ? unpacked : path;
  } catch {
    return undefined;
  }
}

/**
 * `RIP4_LIBP4X_PATH`, else beside a compiled rip4, else the installed npm package,
 * else the repository's own build.
 */
export function defaultLibraryPath(): string {
  if (process.env.RIP4_LIBP4X_PATH) return resolve(process.env.RIP4_LIBP4X_PATH);
  const extension =
    process.platform === "darwin" ? "dylib" : process.platform === "win32" ? "dll" : "so";
  const name = `libp4x.${extension}`;
  if (compiled) return resolve(dirname(realpathSync.native(process.execPath)), name);
  return (
    packagedLibrary(name) ??
    resolve(import.meta.dirname, `../../../.lab/native/${process.platform}-${process.arch}/${name}`)
  );
}
