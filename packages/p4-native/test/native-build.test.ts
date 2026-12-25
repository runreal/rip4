// Properties of the libp4x built by `vp run native:build` that the shipped library
// depends on: the macOS deployment target, OpenSSL's compiled-in directories, and
// the Linux hardening flags. Each reads the built binary, not the build script.
import { describe, expect, test } from "vite-plus/test";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { MACOS_DEPLOYMENT_TARGETS, OPENSSL_UNUSED_DIR, windowsGenerator } from "@rip4/testkit";
import { defaultLibraryPath } from "../src/executable.ts";

const library = defaultLibraryPath();
const platform = `${process.platform}-${process.arch}`;

function tool(bin: string, args: string[]): string {
  const result = spawnSync(bin, args, { encoding: "utf8" });
  if (result.error) throw new Error(`Cannot run ${bin}: ${result.error.message}`);
  expect(result.status).toBe(0);
  return result.stdout;
}

test("the Windows generator follows the active or installed Visual Studio", () => {
  const known = "* Visual Studio 18 2026 = ...\n* Visual Studio 17 2022 = ...";
  const [vs2022, vs2026] = ["Visual Studio 17 2022", "Visual Studio 18 2026"];
  expect(windowsGenerator({ installed: "18.1.2", known })).toBe(vs2026);
  expect(windowsGenerator({ installed: "17.14.1", known })).toBe(vs2022);
  // The developer prompt decides over a newer installation.
  expect(windowsGenerator({ active: "17.0", installed: "18.1.2", known })).toBe(vs2022);
  // A CMake older than 4.2 does not know Visual Studio 2026.
  expect(windowsGenerator({ installed: "18.1.2", known: vs2022 })).toBe(vs2022);
  expect(windowsGenerator({ known })).toBe(vs2022);
  expect(windowsGenerator({ override: "Ninja", installed: "18.1.2", known })).toBe("Ninja");
});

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
