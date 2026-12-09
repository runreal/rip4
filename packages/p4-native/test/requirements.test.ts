import { expect, test } from "vite-plus/test";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultLibraryPath } from "../src/executable.ts";
import { libraryRequirement } from "../src/requirements.ts";

/** A minimal little-endian ELF64 with one .gnu.version_r section and its string table. */
function elfWithVersionNeeds(needs: Record<string, string[]>) {
  let strings = "\0";
  const offsetOf = (text: string) => {
    const at = strings.length;
    strings += `${text}\0`;
    return at;
  };
  const entries: Buffer[] = [];
  const files = Object.entries(needs);
  files.forEach(([file, versions], fileIndex) => {
    const entry = Buffer.alloc(16 + 16 * versions.length);
    entry.writeUInt16LE(1, 0);
    entry.writeUInt16LE(versions.length, 2);
    entry.writeUInt32LE(offsetOf(file), 4);
    entry.writeUInt32LE(16, 8);
    entry.writeUInt32LE(fileIndex + 1 < files.length ? entry.length : 0, 12);
    versions.forEach((version, index) => {
      const aux = 16 + 16 * index;
      entry.writeUInt32LE(offsetOf(version), aux + 8);
      entry.writeUInt32LE(index + 1 < versions.length ? 16 : 0, aux + 12);
    });
    entries.push(entry);
  });
  const table = Buffer.from(strings, "latin1");
  const verneed = Buffer.concat(entries);
  const tableOffset = 64;
  const verneedOffset = tableOffset + table.length + ((8 - (table.length % 8)) % 8);
  const sectionOffset = verneedOffset + verneed.length;
  const header = Buffer.alloc(64);
  header.writeUInt32BE(0x7f454c46, 0);
  header[4] = 2; // ELFCLASS64
  header[5] = 1; // little-endian
  header.writeBigUInt64LE(BigInt(sectionOffset), 0x28);
  header.writeUInt16LE(64, 0x3a);
  header.writeUInt16LE(3, 0x3c);
  const sections = Buffer.alloc(64 * 3);
  sections.writeUInt32LE(3, 64 + 4); // SHT_STRTAB
  sections.writeBigUInt64LE(BigInt(tableOffset), 64 + 0x18);
  sections.writeBigUInt64LE(BigInt(table.length), 64 + 0x20);
  sections.writeUInt32LE(0x6ffffffe, 128 + 4); // SHT_GNU_verneed
  sections.writeBigUInt64LE(BigInt(verneedOffset), 128 + 0x18);
  sections.writeBigUInt64LE(BigInt(verneed.length), 128 + 0x20);
  sections.writeUInt32LE(1, 128 + 0x28); // sh_link: the string table
  sections.writeUInt32LE(files.length, 128 + 0x2c); // sh_info: entry count
  const file = Buffer.alloc(sectionOffset + sections.length);
  header.copy(file, 0);
  table.copy(file, tableOffset);
  verneed.copy(file, verneedOffset);
  sections.copy(file, sectionOffset);
  return file;
}

test("an ELF shim reports its highest glibc and libstdc++ versions against the system", async () => {
  const directory = await mkdtemp(join(tmpdir(), "rip4-requirements-"));
  try {
    const library = join(directory, "libp4x.so");
    await writeFile(
      library,
      elfWithVersionNeeds({
        "libc.so.6": ["GLIBC_2.17", "GLIBC_2.38", "GLIBC_2.9"],
        "libstdc++.so.6": ["GLIBCXX_3.4.9", "GLIBCXX_3.4.22", "CXXABI_1.3"],
        "libgcc_s.so.1": ["GCC_4.2.0"],
      }),
    );
    const old = libraryRequirement(library, "linux", "2.35");
    expect(old).toEqual({
      requires: "glibc 2.38, libstdc++ GLIBCXX_3.4.22",
      system: "glibc 2.35",
      satisfied: false,
    });
    expect(libraryRequirement(library, "linux", "2.39").satisfied).toBe(true);
    expect(libraryRequirement(library, "linux", "2.38").satisfied).toBe(true);
    await writeFile(library, "not a library ".repeat(8));
    expect(libraryRequirement(library, "linux", "2.39").error).toMatch(/not an ELF/);
    expect(libraryRequirement(join(directory, "missing.so"), "linux").error).toBe("ENOENT");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("the built shim's requirement matches the platform's own tools", () => {
  const library = defaultLibraryPath();
  const requirement = libraryRequirement(library);
  if (process.platform === "win32") {
    expect(requirement).toEqual({});
    return;
  }
  expect(requirement.error).toBeUndefined();
  expect(requirement.satisfied).toBe(true);
  if (process.platform === "darwin") {
    const otool = spawnSync("otool", ["-l", library], { encoding: "utf8" });
    const minos = /cmd LC_BUILD_VERSION[\s\S]*?minos (\S+)/.exec(otool.stdout)?.[1];
    expect(minos).toBeDefined();
    expect(requirement.requires).toBe(`macOS ${minos}`);
  } else {
    const objdump = spawnSync("objdump", ["-p", library], { encoding: "utf8" });
    if (objdump.status !== 0) return; // binutils not installed: the crafted ELF test covers parsing
    const versions = [...objdump.stdout.matchAll(/\bGLIBC_(\d+(?:\.\d+)*)\b/g)].map((m) => m[1]!);
    const highest = versions
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
      .at(-1);
    expect(requirement.requires?.startsWith(`glibc ${highest}`)).toBe(true);
  }
});
