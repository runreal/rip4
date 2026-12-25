import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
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

/** `RIP4_LIBP4X_PATH`, else beside a compiled rip4, else the repository's own build. */
export function defaultLibraryPath(): string {
  if (process.env.RIP4_LIBP4X_PATH) return resolve(process.env.RIP4_LIBP4X_PATH);
  const extension =
    process.platform === "darwin" ? "dylib" : process.platform === "win32" ? "dll" : "so";
  return compiled
    ? resolve(dirname(realpathSync.native(process.execPath)), `libp4x.${extension}`)
    : resolve(
        import.meta.dirname,
        `../../../.lab/native/${process.platform}-${process.arch}/libp4x.${extension}`,
      );
}
