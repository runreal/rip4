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
      deps: { alwaysBundle: [/.*/], onlyBundle: false },
    },
    {
      name: "cli",
      entry: ["src/main.ts"],
      format: "es",
      platform: "node",
      outDir: join(here, "dist/cli"),
      clean: true,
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
