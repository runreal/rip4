// Properties of the libp4x built by `vp run native:build` that the shipped library
// depends on: the macOS deployment target, OpenSSL's compiled-in directories, and
// the Linux hardening flags. Each reads the built binary, not the build script.
import { describe, expect, test } from "vite-plus/test";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { MACOS_DEPLOYMENT_TARGETS, OPENSSL_UNUSED_DIR } from "@rip4/testkit";
import { defaultLibraryPath } from "../src/executable.ts";

const library = defaultLibraryPath();
const platform = `${process.platform}-${process.arch}`;

function tool(bin: string, args: string[]): string {
  const result = spawnSync(bin, args, { encoding: "utf8" });
  if (result.error) throw new Error(`Cannot run ${bin}: ${result.error.message}`);
  expect(result.status).toBe(0);
  return result.stdout;
}

describe("built libp4x", () => {
  test.runIf(process.platform === "darwin")("targets the vendor's oldest macOS", () => {
    const loads = tool("otool", ["-l", library]);
    const build = loads.slice(loads.indexOf("cmd LC_BUILD_VERSION"));
    expect(build.match(/minos (\S+)/)?.[1]).toBe(MACOS_DEPLOYMENT_TARGETS[platform]);
  });

  test("OpenSSL's compiled-in directories cannot be a host path", () => {
    const text = readFileSync(library).toString("latin1");
    expect(text).toContain(`OPENSSLDIR: "${OPENSSL_UNUSED_DIR}"`);
    expect(text).toContain(`MODULESDIR: "${OPENSSL_UNUSED_DIR}`);
    expect(text).not.toContain("/usr/local/ssl");
    expect(text).not.toContain(".lab/build");
  });

  test.runIf(process.platform === "linux")(
    "is linked with full RELRO and no executable stack",
    () => {
      const headers = tool("readelf", ["-lW", library]);
      expect(headers).toContain("GNU_RELRO");
      expect(headers).toMatch(/GNU_STACK\s+(?:\S+\s+){5}RW\s/);
      expect(tool("readelf", ["-dW", library])).toMatch(/BIND_NOW|FLAGS.*\bNOW\b/);
    },
  );
});
