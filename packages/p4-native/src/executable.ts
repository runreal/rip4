import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { isSea } from "node:sea";

export const compiled = isSea();

let resolvedNode: string | undefined;

function nodeExecutable(): string {
  if (!(process.versions as Record<string, string | undefined>).bun) return process.execPath;
  if (process.env.RIP4_NODE) return process.env.RIP4_NODE;
  if (resolvedNode) return resolvedNode;
  const probe = spawnSync("node", ["-p", "process.execPath"], {
    encoding: "utf8",
    timeout: 5000,
    windowsHide: true,
  });
  resolvedNode = probe.status === 0 && probe.stdout.trim() ? probe.stdout.trim() : "node";
  return resolvedNode;
}

export function hostCommand(): string[] {
  if (compiled) return [process.execPath, "host"];
  return [
    nodeExecutable(),
    "--disable-warning=ExperimentalWarning",
    resolve(import.meta.dirname, "host-main.ts"),
  ];
}

export function defaultLibraryPath(): string {
  const extension =
    process.platform === "darwin" ? "dylib" : process.platform === "win32" ? "dll" : "so";
  return compiled
    ? resolve(dirname(realpathSync.native(process.execPath)), `libp4x.${extension}`)
    : resolve(
        import.meta.dirname,
        `../../../.lab/native/${process.platform}-${process.arch}/libp4x.${extension}`,
      );
}
