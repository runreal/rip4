// Locating the session host and libp4x when running from source.
import { expect, test } from "vite-plus/test";
import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { REPO_ROOT } from "@rip4/testkit";
import {
  defaultLibraryPath,
  hostCommand,
  outsideArchive,
  siblingModule,
} from "../src/executable.ts";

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

test("compiled modules start compiled siblings", () => {
  expect(siblingModule("host-main", "file:///x/dist/executable.js")).toBe("host-main.js");
  expect(siblingModule("host-main", "file:///x/src/executable.ts")).toBe("host-main.ts");
});

test("RIP4_NODE and RIP4_LIBP4X_PATH replace the defaults", () => {
  const library = defaultLibraryPath();
  try {
    process.env.RIP4_NODE = "/opt/node";
    process.env.RIP4_LIBP4X_PATH = "/opt/libp4x.so";
    expect(hostCommand()[0]).toBe("/opt/node");
    expect(defaultLibraryPath()).toBe(resolve("/opt/libp4x.so"));
  } finally {
    delete process.env.RIP4_NODE;
    delete process.env.RIP4_LIBP4X_PATH;
  }
  expect(defaultLibraryPath()).toBe(library);
});

test("a probe reports a library that cannot be loaded with status 3", () => {
  const [bin, ...args] = hostCommand();
  for (const [path, message] of [
    [resolve(import.meta.dirname, "missing.so"), "libp4x not built at"],
    [import.meta.filename, "rip4 native load: "],
  ] as const) {
    const probe = spawnSync(bin!, [...args, "--probe"], {
      encoding: "utf8",
      timeout: 10_000,
      env: { ...process.env, RIP4_LIBP4X_PATH: path },
    });
    expect(probe.stderr).toContain(message);
    expect(probe.status).toBe(3);
  }
});

test("a library inside an Electron archive is loaded from its unpacked copy", () => {
  const inside = join("Resources", "app.asar", "node_modules", "libp4x.so");
  expect(outsideArchive(inside)).toBe(
    join("Resources", "app.asar.unpacked", "node_modules", "libp4x.so"),
  );
  const plain = join("node_modules", "libp4x.so");
  expect(outsideArchive(plain)).toBe(plain);
});
