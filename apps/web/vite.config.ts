import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin } from "vite-plus";

const outDir = fileURLToPath(new URL("./dist/client/", import.meta.url));
// Records every module the client bundle and its workers contain, so packaging
// can check that each bundled npm package has a reviewed notice
// (scripts/release/notices.ts). Written beside the build, never served.
const inputsDir = fileURLToPath(new URL("./dist/inputs/", import.meta.url));
const recorded = new Map<string, Set<string>>();
function bundleInputs(name: string): Plugin {
  return {
    name: "rip4-bundle-inputs",
    generateBundle(_options, bundle) {
      const ids = recorded.get(name) ?? new Set<string>();
      recorded.set(name, ids);
      for (const item of Object.values(bundle))
        if (item.type === "chunk")
          for (const id of item.moduleIds) if (!id.startsWith("\0")) ids.add(id.split("?")[0]!);
      mkdirSync(inputsDir, { recursive: true });
      writeFileSync(join(inputsDir, `${name}.json`), JSON.stringify([...ids].sort(), null, 1));
    },
  };
}

export default defineConfig({
  root: fileURLToPath(new URL("./src/client/", import.meta.url)),
  base: "/",
  build: { outDir, emptyOutDir: true, sourcemap: false },
  worker: { format: "es", plugins: () => [bundleInputs("client-worker")] },
  plugins: [bundleInputs("client")],
});
