// What the native shim needs from the operating system, read from the shim's own
// headers so `rip4 doctor` can say why a load fails before or after it does:
// - Mach-O: the minimum macOS version (LC_BUILD_VERSION, or LC_VERSION_MIN_MACOSX).
// - ELF: the highest GLIBC_ and GLIBCXX_ symbol versions in .gnu.version_r.
// Windows shims carry no comparable requirement and report none.
import { spawnSync } from "node:child_process";
import { closeSync, fstatSync, openSync, readSync } from "node:fs";

export interface LibraryRequirement {
  /** For example "macOS 12.0" or "glibc 2.38, libstdc++ GLIBCXX_3.4.30". */
  requires?: string;
  /** The running system's version, for example "macOS 27.2.1" or "glibc 2.39". */
  system?: string;
  /** False when the system is known to be older than the requirement. */
  satisfied?: boolean;
  /** Why the requirement could not be read. */
  error?: string;
}

type Version = number[];
const parse = (text: string): Version => text.split(".").map((part) => Number(part));
const compare = (a: Version, b: Version) => {
  for (let index = 0; index < Math.max(a.length, b.length); index++) {
    const delta = (a[index] ?? 0) - (b[index] ?? 0);
    if (delta) return delta;
  }
  return 0;
};

function read(fd: number, offset: number, length: number) {
  const buffer = Buffer.alloc(length);
  const bytes = readSync(fd, buffer, 0, length, offset);
  if (bytes !== length) throw new Error("truncated library header");
  return buffer;
}

/** Minimum macOS version of a thin 64-bit Mach-O file, as "major.minor[.patch]". */
export function machoMinimumMacos(fd: number): string | undefined {
  const header = read(fd, 0, 32);
  if (header.readUInt32LE(0) !== 0xfeedfacf) throw new Error("not a 64-bit Mach-O library");
  const count = header.readUInt32LE(16);
  const commands = read(fd, 32, header.readUInt32LE(20));
  let offset = 0;
  for (let index = 0; index < count && offset + 8 <= commands.length; index++) {
    const command = commands.readUInt32LE(offset);
    const size = commands.readUInt32LE(offset + 4);
    // LC_BUILD_VERSION: platform at +8 (1 = macOS), minos at +12.
    // LC_VERSION_MIN_MACOSX: version at +8. Both encode xxxx.yy.zz.
    const packed =
      command === 0x32 && commands.readUInt32LE(offset + 8) === 1
        ? commands.readUInt32LE(offset + 12)
        : command === 0x24
          ? commands.readUInt32LE(offset + 8)
          : undefined;
    if (packed !== undefined) {
      const patch = packed & 0xff;
      return `${packed >>> 16}.${(packed >>> 8) & 0xff}${patch ? `.${patch}` : ""}`;
    }
    if (size < 8) break;
    offset += size;
  }
  return undefined;
}

/** Highest symbol version per prefix (GLIBC_, GLIBCXX_) a little-endian ELF64 library needs. */
export function elfVersionNeeds(fd: number): { glibc?: string; glibcxx?: string } {
  const header = read(fd, 0, 64);
  if (header.readUInt32BE(0) !== 0x7f454c46) throw new Error("not an ELF library");
  if (header[4] !== 2 || header[5] !== 1) throw new Error("not a little-endian ELF64 library");
  const sectionOffset = Number(header.readBigUInt64LE(0x28));
  const entrySize = header.readUInt16LE(0x3a);
  const sectionCount = header.readUInt16LE(0x3c);
  const sections = read(fd, sectionOffset, entrySize * sectionCount);
  const section = (index: number) => {
    const base = index * entrySize;
    return {
      type: sections.readUInt32LE(base + 4),
      offset: Number(sections.readBigUInt64LE(base + 0x18)),
      size: Number(sections.readBigUInt64LE(base + 0x20)),
      link: sections.readUInt32LE(base + 0x28),
      info: sections.readUInt32LE(base + 0x2c),
    };
  };
  const best: { glibc?: string; glibcxx?: string } = {};
  for (let index = 0; index < sectionCount; index++) {
    const needs = section(index);
    if (needs.type !== 0x6ffffffe) continue; // SHT_GNU_verneed
    const strings = section(needs.link);
    const table = read(fd, strings.offset, strings.size);
    const name = (at: number) => table.toString("latin1", at, table.indexOf(0, at));
    const data = read(fd, needs.offset, needs.size);
    let entry = 0;
    for (let count = 0; count < needs.info; count++) {
      let aux = entry + data.readUInt32LE(entry + 8);
      for (let auxCount = data.readUInt16LE(entry + 2); auxCount > 0; auxCount--) {
        const version = /^GLIBC(XX)?_(\d+(?:\.\d+)*)$/.exec(name(data.readUInt32LE(aux + 8)));
        if (version) {
          const key = version[1] ? "glibcxx" : "glibc";
          if (!best[key] || compare(parse(version[2]!), parse(best[key])) > 0)
            best[key] = version[2]!;
        }
        const next = data.readUInt32LE(aux + 12);
        if (!next) break;
        aux += next;
      }
      const next = data.readUInt32LE(entry + 12);
      if (!next) break;
      entry += next;
    }
  }
  return best;
}

function systemVersion(platform: NodeJS.Platform) {
  const query =
    platform === "darwin"
      ? spawnSync("sw_vers", ["-productVersion"], { encoding: "utf8", timeout: 2000 })
      : spawnSync("getconf", ["GNU_LIBC_VERSION"], { encoding: "utf8", timeout: 2000 });
  if (query.status !== 0) return undefined;
  const text = query.stdout.trim();
  return platform === "darwin" ? text : /^glibc (\S+)$/.exec(text)?.[1];
}

/** Read the shim's OS requirement and compare it with the running system. */
export function libraryRequirement(
  path: string,
  platform: NodeJS.Platform = process.platform,
  system: string | undefined = platform === "win32" ? undefined : systemVersion(platform),
): LibraryRequirement {
  if (platform === "win32") return {};
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch (error) {
    return { error: (error as NodeJS.ErrnoException).code ?? (error as Error).message };
  }
  try {
    if (!fstatSync(fd).isFile()) return { error: "not a regular file" };
    if (platform === "darwin") {
      const minimum = machoMinimumMacos(fd);
      if (!minimum) return { error: "no minimum macOS version recorded" };
      return {
        requires: `macOS ${minimum}`,
        ...(system && {
          system: `macOS ${system}`,
          satisfied: compare(parse(system), parse(minimum)) >= 0,
        }),
      };
    }
    const { glibc, glibcxx } = elfVersionNeeds(fd);
    const parts = [glibc && `glibc ${glibc}`, glibcxx && `libstdc++ GLIBCXX_${glibcxx}`];
    if (!glibc) return { requires: parts.filter(Boolean).join(", ") || "no glibc version" };
    return {
      requires: parts.filter(Boolean).join(", "),
      ...(system && {
        system: `glibc ${system}`,
        satisfied: compare(parse(system), parse(glibc)) >= 0,
      }),
    };
  } catch (error) {
    return { error: (error as Error).message };
  } finally {
    closeSync(fd);
  }
}
