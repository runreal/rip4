import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { dirname, join, parse, resolve } from "node:path";

type Metadata = {
  name: string;
  version: string;
  license?: string;
  dependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  peerDependenciesMeta?: Record<string, { optional?: boolean }>;
};

const readMetadata = (manifest: string): Metadata =>
  JSON.parse(readFileSync(manifest, "utf8")) as Metadata;

function findManifest(name: string, parent: string) {
  // Resolve a manifest without evaluating JS or depending on require conditions.
  let directory = dirname(parent);
  for (;;) {
    const candidate = join(directory, "node_modules", name, "package.json");
    if (existsSync(candidate)) return realpathSync(candidate);
    if (directory === parse(directory).root) return;
    directory = dirname(directory);
  }
}

/**
 * Runtime packages whose npm distribution carries the full licence text inside
 * README.md rather than a standalone LICENSE file. Each entry is verified by
 * hand and extracted fail-closed from the package's README.
 */
const README_LICENCE_HEADINGS: Record<string, { license: string; heading: string }> = {
  // Reached through @pierre/diffs. The 0.4.1 tarball ships dist/, lru.d.ts,
  // package.json and README.md (which ends with the full MIT licence text).
  "lru_map@0.4.1": { license: "MIT", heading: "# MIT license" },
};

/** Dependencies that `overrides` in pnpm-workspace.yaml leaves out: build tools no bundle contains. */
const LEFT_OUT: ReadonlySet<string> = new Set(["tui>scriptc"]);

/** Collect the selected runtime closure, including peers. */
export function runtimeNotices(app: string) {
  const seen = new Set<string>();
  const included = new Map<string, { dep: Metadata; text: string; files: string[] }>();
  // SPDX short identifiers match case-insensitively (@pierre/* declare "apache-2.0").
  const allowed = new Set(
    ["MIT", "BSD-2-Clause", "BSD-3-Clause", "Apache-2.0", "ISC", "0BSD"].map((id) =>
      id.toLowerCase(),
    ),
  );
  const visit = (manifest: string) => {
    if (seen.has(manifest)) return;
    seen.add(manifest);
    const dep = readMetadata(manifest);
    const directory = dirname(manifest);
    const key = `${dep.name}@${dep.version}`;
    if (!dep.name.startsWith("@rip4/")) {
      const files = readdirSync(directory)
        .filter((file) =>
          /^(LICENSE|LICENCE|COPYING|COPYRIGHT|NOTICE|PATENTS|AUTHORS)([.-]|$)/i.test(file),
        )
        .filter((file) => statSync(join(directory, file)).isFile())
        .sort();
      const readmeEntry = !files.length ? README_LICENCE_HEADINGS[key] : undefined;
      const fromReadme = readmeEntry !== undefined && readmeEntry.license === dep.license;
      if (!dep.license || !allowed.has(dep.license.toLowerCase()) || (!files.length && !fromReadme))
        throw new Error(
          `Review license and notices for ${key} (${dep.license ?? "missing"}) before packaging`,
        );
      let text: string;
      let recordedFiles = files;
      if (fromReadme) {
        const readmePath = join(directory, "README.md");
        if (!existsSync(readmePath))
          throw new Error(`Expected README.md containing ${readmeEntry.heading} in ${key}`);
        const readme = readFileSync(readmePath, "utf8").replaceAll("\r\n", "\n");
        const index = readme.indexOf(`\n${readmeEntry.heading}\n`);
        if (index === -1)
          throw new Error(`Could not find ${readmeEntry.heading} in ${key} README.md`);
        const section = readme.slice(index + 1).trimEnd();
        if (!section.includes("Permission is hereby granted"))
          throw new Error(`Unexpected licence text under ${readmeEntry.heading} in ${key}`);
        text = `--- README.md (${readmeEntry.heading}) ---\n${section}`;
        recordedFiles = ["README.md"];
      } else {
        text = files
          .map(
            (file) => `--- ${file} ---\n${readFileSync(join(directory, file), "utf8").trimEnd()}`,
          )
          .join("\n\n");
      }
      included.set(key, { dep, text, files: recordedFiles });
    }
    for (const name of [
      ...new Set([
        ...Object.keys(dep.dependencies ?? {}),
        ...Object.keys(dep.peerDependencies ?? {}),
      ]),
    ].sort()) {
      // Type peers do not contain runtime code.
      if (name.startsWith("@types/") || LEFT_OUT.has(`${dep.name}>${name}`)) continue;
      const child = findManifest(name, manifest);
      if (!child && dep.peerDependenciesMeta?.[name]?.optional && !dep.dependencies?.[name])
        continue;
      if (!child) throw new Error(`Missing ${name} from ${key}`);
      visit(child);
    }
  };
  visit(app);
  const entries = [...included.keys()].sort().map((key) => included.get(key)!);
  return {
    text: entries
      .map(
        ({ dep, text }) =>
          `\n\n${noticeSection(`${dep.name} ${dep.version} (${dep.license})`, text)}\n`,
      )
      .join(""),
    packages: entries.map(({ dep, files }) => ({
      name: dep.name,
      version: dep.version,
      license: dep.license,
      files,
    })),
  };
}

/**
 * Components that can be statically linked into libp4x through P4API, with byte
 * markers that survive `strip --strip-debug` (string literals and RTTI names).
 * The inventory was taken with `strings` on libp4x built from the pinned P4API
 * 2026.1/3141402 for darwin-arm64, linux-arm64 and linux-x64 (see Slice 10).
 * A component with `notice: false` has no committed notice: it was not found in
 * any inspected shim, so finding it fails packaging until its text is added.
 */
export const LIBP4X_COMPONENTS: readonly {
  name: string;
  markers: readonly string[];
  always?: boolean;
  notice?: false;
}[] = [
  { name: "Perforce P4API", markers: [], always: true },
  { name: "OpenSSL", markers: ["OpenSSL 3."], always: true },
  { name: "CDC File Transfer", markers: ["cdc_ft"] },
  { name: "sol2", markers: ["p4sol53", "sol::"] },
  { name: "Lua", markers: ["Lua 5."] },
  { name: "cURL", markers: ["libcurl/"] },
  { name: "Lua-cURLv3", markers: ["Lua-cURL"] },
  { name: "LuaSQLite3", markers: ["lsqlite3"] },
  { name: "lua-cjson", markers: ["cjson"] },
  { name: "argparse (Lua)", markers: ["Peter Melnichenko"] },
  { name: "SQLite", markers: ["SQLite format 3"] },
  { name: "libc++ and libc++abi", markers: ["NSt3__1"] },
  { name: "JSON for Modern C++", markers: ["nlohmann"] },
  { name: "zlib", markers: ["invalid distance too far back"] },
  { name: "BLAKE3", markers: ["blake3", "BLAKE3"] },
  // Found in the darwin-x64 shim (first hosted build, 2026-11-26); not in the arm64 or Linux ones.
  { name: "optional-lite and any-lite", markers: ["N6nonstd", "_ZN6nonstd"] },
  // Listed by the pinned p4d's `p4 help legal` or common in P4API builds, but not
  // present in any inspected libp4x. mimalloc appears only as tunable help text
  // ("Exposed mimalloc option"), so its marker is the allocator's own prefix.
  { name: "jemalloc", markers: ["<jemalloc>"], notice: false },
  { name: "mimalloc", markers: ["mimalloc: "], notice: false },
  { name: "TinyXML-2", markers: ["tinyxml2"], notice: false },
  { name: "SafeInt", markers: ["SafeInt"], notice: false },
  { name: "mINI", markers: ["mINI", "INIStructure"], notice: false },
  { name: "jsmn", markers: ["jsmn"], notice: false },
  { name: "OpenLDAP", markers: ["OpenLDAP", "ldap_initialize"], notice: false },
  { name: "Cyrus SASL", markers: ["sasl_client_new"], notice: false },
  { name: "Rust libraries", markers: ["/rustc/", "rust_panic"], notice: false },
  { name: "zstd", markers: ["ZSTD_", "Unknown frame descriptor"], notice: false },
  { name: "nghttp2", markers: ["nghttp2_session"], notice: false },
];

/** Components whose marker occurs in the library bytes (always-linked ones included). */
export function embeddedComponents(bytes: Uint8Array) {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return LIBP4X_COMPONENTS.filter(
    ({ markers, always }) => always || markers.some((marker) => buffer.includes(marker)),
  ).map(({ name }) => name);
}

/** A Markdown code fence longer than any run of backticks in `text`. */
export function fence(text: string) {
  const longest = Math.max(0, ...[...text.matchAll(/`+/g)].map((run) => run[0].length));
  return "`".repeat(Math.max(3, longest + 1));
}

/** One notice section: a heading, its source line and the verbatim text in a fence. */
export function noticeSection(heading: string, body: string, source?: string) {
  const f = fence(body);
  return `## ${heading}\n\n${source ? `Source: ${source}\n\n` : ""}${f}text\n${body}\n${f}`;
}

const BLOCK = /^## (.+)\n\nSource: (.+)\n\n(`{3,})text\n([\s\S]*?)\n\3$/gm;

/**
 * Split THIRD_PARTY_NOTICES.md into its preamble and component sections (a `##`
 * heading followed by a `Source:` line). Sections without a `Source:` line, such
 * as the runtime notices a bundle appends, are not components.
 */
export function parseNotices(text: string) {
  const normal = text.replaceAll("\r\n", "\n");
  const first = normal.search(/^## /m);
  const preamble = (first === -1 ? normal : normal.slice(0, first)).trimEnd();
  const blocks = new Map<string, { source: string; body: string; text: string }>();
  for (const [, name, source, , body] of normal.matchAll(BLOCK)) {
    if (blocks.has(name!)) throw new Error(`Duplicate notice for ${name}`);
    blocks.set(name!, { source: source!, body: body!, text: noticeSection(name!, body!, source) });
  }
  return { preamble, blocks };
}

/**
 * The notice text for one shim: the preamble plus the block of every component
 * embedded in it. Fails when an embedded component has no notice, and when the
 * notices name a component that the inventory does not know.
 */
export function libraryNotices(bytes: Uint8Array, notices: string) {
  const { preamble, blocks } = parseNotices(notices);
  const known = new Set(LIBP4X_COMPONENTS.filter((c) => c.notice !== false).map((c) => c.name));
  for (const name of blocks.keys())
    if (!known.has(name)) throw new Error(`Notice for unknown component ${name}`);
  const components = embeddedComponents(bytes);
  const missing = components.filter((name) => !blocks.has(name));
  if (missing.length)
    throw new Error(
      `libp4x embeds ${missing.join(", ")} without a notice; add the text from the pinned vendor legal output or the component's own distribution`,
    );
  return {
    components,
    text: [preamble, ...components.map((name) => blocks.get(name)!.text)].join("\n\n") + "\n",
  };
}

/**
 * Sections of `p4 help [-l] legal` output, keyed by their title lines. A title is
 * the run of non-empty lines above a 15-30 dash underline; the 4-space indent of
 * the vendor output is removed. A section runs to the next title.
 */
export function vendorSections(output: string) {
  const lines = output
    .replaceAll("\r\n", "\n")
    .split("\n")
    .map((line) => line.replace(/^ {4}/, "").trimEnd());
  const starts: { title: string; start: number }[] = [];
  for (let index = 1; index < lines.length; index++) {
    if (!/^-{15,30}$/.test(lines[index]!) || !lines[index - 1]) continue;
    let start = index - 1;
    while (start > 0 && lines[start - 1]) start--;
    starts.push({ title: lines.slice(start, index).join("\n"), start });
  }
  return new Map(
    starts.map(({ title, start }, index) => [
      title,
      lines
        .slice(start, starts[index + 1]?.start ?? lines.length)
        .join("\n")
        .trimEnd(),
    ]),
  );
}

/** Detect actual bundled npm inputs without trusting a declared closure alone. */
export function assertBundleNotices(
  root: string,
  inputs: readonly string[],
  packages: readonly { name: string; version: string }[],
) {
  const reviewed = new Set(packages.map(({ name, version }) => `${name}@${version}`));
  const bundled = new Set<string>();
  for (const file of inputs) {
    if (!file.replaceAll("\\", "/").includes("node_modules/")) continue;
    let directory = dirname(realpathSync(resolve(root, file)));
    while (directory !== parse(directory).root) {
      const manifest = join(directory, "package.json");
      if (existsSync(manifest)) {
        const { name, version } = readMetadata(manifest);
        if (!name || !version) {
          directory = dirname(directory);
          continue;
        }
        const key = `${name}@${version}`;
        if (!reviewed.has(key))
          throw new Error(`Bundled input ${file} has no reviewed notice for ${key}`);
        bundled.add(key);
        break;
      }
      directory = dirname(directory);
    }
    if (directory === parse(directory).root) throw new Error(`Cannot audit bundled input ${file}`);
  }
  return [...bundled].sort();
}
