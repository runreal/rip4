import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite-plus";

const here = fileURLToPath(new URL(".", import.meta.url));
const root = resolve(here, "../..");
const workersDir = join(here, "dist/workers");

function seaAssets(): Record<string, string> {
  const assets: Record<string, string> = {};
  const workers: [string, string][] = [
    ["session-worker.js", join(workersDir, "session-worker.cjs")],
    ["diff-worker.js", join(workersDir, "diff-worker.cjs")],
  ];
  for (const [key, file] of workers) {
    if (existsSync(file)) assets[key] = file;
  }
  return assets;
}

/**
 * ffi-rs loads its native addon from an npm package per platform. A single
 * executable has no node_modules, so both bundles load the copy that
 * scripts/release/package.ts puts beside the executable, like libp4x.
 */
const ADDON = "\0rip4-ffi-rs-addon:";
const bundledFfiAddon = {
  name: "rip4:ffi-rs-addon",
  // One module per name: ffi-rs tries several, and a module that failed to load once
  // would come back empty for the next, hiding the reason.
  resolveId: (id: string) =>
    /^(?:@yuuang\/ffi-rs-|\.\/ffi-rs\..*\.node$)/.test(id) ? `${ADDON}${id}.cjs` : undefined,
  load: (id: string) =>
    id.startsWith(ADDON)
      ? `const { realpathSync } = require("node:fs");
const { dirname, join } = require("node:path");
const addon = { exports: {} };
process.dlopen(addon, join(dirname(realpathSync.native(process.execPath)), "ffi-rs.node"));
module.exports = addon.exports;`
      : undefined,
  // Its search beside its own file; an ES module bundle has no __dirname.
  transform: (code: string, id: string) =>
    /[\\/]ffi-rs[\\/]index\.js$/.test(id) ? code.replaceAll("__dirname", '""') : undefined,
};

export default defineConfig({
  resolve: {
    conditions: ["source"],
  },
  pack: [
    {
      name: "workers",
      entry: {
        "session-worker": resolve(root, "packages/p4-native/src/session-worker.ts"),
        "diff-worker": resolve(root, "packages/review/src/diff-worker.ts"),
      },
      format: "cjs",
      platform: "node",
      outDir: workersDir,
      clean: true,
      plugins: [bundledFfiAddon],
      deps: { alwaysBundle: [/.*/], onlyBundle: false },
    },
    {
      name: "cli",
      entry: ["src/main.ts"],
      format: "es",
      platform: "node",
      outDir: join(here, "dist/cli"),
      clean: true,
      plugins: [bundledFfiAddon],
      deps: { alwaysBundle: [/.*/], onlyBundle: false },
      exe: {
        fileName: "rip4",
        outDir: join(here, "build"),
        seaConfig: {
          disableExperimentalSEAWarning: true,
          execArgv: ["--disable-warning=ExperimentalWarning"],
          execArgvExtension: "none",
          assets: seaAssets(),
        },
      },
    },
  ],
});
