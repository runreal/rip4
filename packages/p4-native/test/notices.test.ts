// THIRD_PARTY_NOTICES.md for libp4x: the components found in the built shim each
// have a notice, and every notice copied from a pinned tool is that tool's text.
import { expect, test } from "vite-plus/test";
import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { LabServer, REPO_ROOT, locateToolchain } from "@rip4/testkit";
import {
  embeddedComponents,
  libraryNotices,
  parseNotices,
  vendorSections,
} from "../../../scripts/release/notices.ts";
import { defaultLibraryPath } from "../src/executable.ts";

const noticesFile = join(REPO_ROOT, "THIRD_PARTY_NOTICES.md");
// Found with `strings` in libp4x built from the pinned P4API 2026.1/3141402 on
// darwin-arm64, linux-arm64 and linux-x64. libc++ is macOS only: Linux P4API
// uses libstdc++. The darwin-x64 P4API alone embeds optional-lite and any-lite
// (seen on the hosted macos-15-intel runner).
const EXPECTED = [
  "Perforce P4API",
  "OpenSSL",
  "CDC File Transfer",
  "sol2",
  "Lua",
  "cURL",
  "Lua-cURLv3",
  "LuaSQLite3",
  "lua-cjson",
  "argparse (Lua)",
  "SQLite",
  ...(process.platform === "darwin" ? ["libc++ and libc++abi"] : []),
  "JSON for Modern C++",
  "zlib",
  "BLAKE3",
  ...(process.platform === "darwin" && process.arch === "x64"
    ? ["optional-lite and any-lite"]
    : []),
];

test("every component embedded in the built libp4x has a notice", async () => {
  const library = new Uint8Array(await readFile(defaultLibraryPath()));
  const { components, text } = libraryNotices(library, await readFile(noticesFile, "utf8"));
  expect(components).toEqual(EXPECTED);
  for (const name of components) expect(text).toContain(`\n## ${name}\n`);
});

test("an embedded component without a notice fails packaging", async () => {
  const notices = await readFile(noticesFile, "utf8");
  const shim = new TextEncoder().encode("Lua 5.3 ... <jemalloc>: invalid conf ...");
  expect(embeddedComponents(shim)).toEqual(["Perforce P4API", "OpenSSL", "Lua", "jemalloc"]);
  expect(() => libraryNotices(shim, notices)).toThrow(/embeds jemalloc without a notice/);
  const { preamble, blocks } = parseNotices(notices);
  const withoutLua = [
    preamble,
    ...[...blocks].filter(([name]) => name !== "Lua").map(([, b]) => b.text),
  ].join("\n\n");
  expect(() => libraryNotices(shim, withoutLua)).toThrow(/embeds Lua, jemalloc without/);
  expect(() => libraryNotices(shim, notices.replace("\n## Lua\n", "\n## Luau\n"))).toThrow(
    /unknown component Luau/,
  );
});

test("notice texts are the pinned tools' own text", async () => {
  const { blocks } = parseNotices(await readFile(noticesFile, "utf8"));
  const server = await LabServer.start();
  try {
    const legal = {
      p4: vendorSections((await server.p4(["help", "-l", "legal"])).stdout),
      p4d: vendorSections((await server.p4(["help", "legal"])).stdout),
    };
    const library = (await readFile(defaultLibraryPath())).toString("latin1");
    const toolchain = await locateToolchain({ verify: false });
    let checked = 0;
    for (const [name, { source, body }] of blocks) {
      const vendor =
        /^pinned (p4|p4d) 2026\.1\/3141402, p4 help(?: -l)? legal, section (".*")$/.exec(source);
      if (vendor) {
        const section = legal[vendor[1] as "p4" | "p4d"].get(JSON.parse(vendor[2]!) as string);
        expect(section, name).toBe(body);
      } else if (name === "OpenSSL") {
        const archive = join(toolchain.dir, "openssl-3.5.9.tar.gz");
        const tar =
          process.platform === "win32"
            ? resolve(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe")
            : "tar";
        const license = spawnSync(tar, ["-xOzf", archive, "openssl-3.5.9/LICENSE.txt"], {
          encoding: "utf8",
        });
        expect(license.status).toBe(0);
        expect(body.endsWith(`\n\n${license.stdout.replaceAll("\r\n", "\n").trimEnd()}`)).toBe(
          true,
        );
      } else if (name === "argparse (Lua)") {
        expect(library).toContain(body);
      } else {
        expect(name).toBe("SQLite"); // the one entry without a licence text
        expect(body).toContain("none is copied here");
        continue;
      }
      checked++;
    }
    expect(checked).toBe(blocks.size - 1);
  } finally {
    await server.stop();
  }
});
