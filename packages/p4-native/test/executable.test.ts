// Locating the session host and libp4x when running from source.
import { expect, test } from "vite-plus/test";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { REPO_ROOT } from "@rip4/testkit";
import { defaultLibraryPath, hostCommand } from "../src/executable.ts";

const source = resolve(import.meta.dirname, "../src/executable.ts");

test("the source host command is p4-native's own entry point and probes libp4x", () => {
  const [bin, ...args] = hostCommand();
  // The host must not depend on a front end (it used to start apps/tui/src/main.tsx).
  expect(args).toEqual([
    "--disable-warning=ExperimentalWarning",
    resolve(REPO_ROOT, "packages/p4-native/src/host-main.ts"),
  ]);
  const probe = spawnSync(bin!, [...args, "--probe"], { encoding: "utf8", timeout: 10_000 });
  expect(probe.stderr).toBe("");
  expect(probe.stdout).toMatch(/^libp4x ABI \d+\n$/);
  expect(probe.status).toBe(0);
});

// Library hosts run under Node, which has import.meta.dirname.
test("executable.ts resolves the library under Node", () => {
  const script = `import(${JSON.stringify(pathToFileURL(source).href)}).then((m) => console.log(m.defaultLibraryPath()))`;
  const node = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    encoding: "utf8",
  });
  expect(node.stderr).toBe("");
  expect(node.stdout.trim()).toBe(defaultLibraryPath());
});
