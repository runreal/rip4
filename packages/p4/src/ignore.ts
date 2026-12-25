// P4IGNORE, evaluated here so that a large workspace needs no server command to
// tell its ignored files. The rules are not .gitignore's. They were read off `p4 ignores -v`
// of p4 2026.1/3141402, which prints the mappings that each rule expands to, and
// test/ignore.test.ts compares the result with that client.
import { readFile } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";
import type { P4 } from "./client.ts";
import { resolveVariable } from "./settings.ts";
import type { CommandArg, RunOptions } from "./transport.ts";

const windows = process.platform === "win32";
/** What p4 reads when P4IGNORE is not set. */
const DEFAULT_NAMES = ".p4ignore;p4ignore.txt";

export interface P4IgnoreRule {
  /** The line as written, without surrounding spaces. */
  readonly text: string;
  /** 1-based line number in `file`. */
  readonly line: number;
  /** Absent for the rules p4 has built in. */
  readonly file?: string;
  /** A `!` rule: what it matches is not ignored. */
  readonly negated: boolean;
  /** Tests an absolute path with `/` separators; absent when the rule can match nothing. */
  readonly expression?: RegExp;
}
export interface P4IgnoreParseOptions {
  /**
   * The directory of the ignore file, which its rules are relative to. Without it
   * a rule applies in every directory and one that starts with `/` never matches,
   * as p4 does for a P4IGNORE that names a file by its path.
   */
  directory?: string;
  file?: string;
  /** Defaults to p4's own choice: true on macOS and Windows. */
  caseInsensitive?: boolean;
}

const slashes = (path: string) => (windows ? path.replaceAll("\\", "/") : path);
const literal = (text: string) => text.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&");

/** `**` crosses directories and `*` does not. `?`, `[` and `%` are ordinary characters. */
const translate = (pattern: string) =>
  pattern
    .split(/(\*+)/)
    .map((part) => (part[0] !== "*" ? literal(part) : part.length > 1 ? ".*" : "[^/]*"))
    .join("");

function expression(
  rule: string,
  { directory, caseInsensitive = process.platform !== "linux" }: P4IgnoreParseOptions,
): RegExp | undefined {
  // p4 reports "SENSELESS JUXTAPOSITION" for its own wildcard, and matches nothing.
  if (rule.includes("...")) return undefined;
  let pattern = slashes(rule);
  // `name/` and `name/**` mean what is below `name`, not a file of that name.
  const below = /\/(?:\*\*+)?$/.exec(pattern);
  if (below) pattern = pattern.slice(0, below.index);
  const anchored = pattern.startsWith("/") || (below !== null && pattern === "");
  if (anchored) pattern = pattern.slice(1);
  // A leading `*` crosses directories, like `**`. `**/x` needs a directory above
  // `x`, even one that holds the ignore file: `x` beside that file is not matched.
  const floating = !anchored && pattern.startsWith("*");
  const body = floating ? `.*${translate(pattern.replace(/^\*+/, ""))}` : translate(pattern);
  const root = directory === undefined ? "" : `${literal(slashes(directory).replace(/\/$/, ""))}/`;
  const start = anchored || floating ? root : `${root}(?:.*/)?`;
  const end = below ? (body ? "/.*" : ".*") : "(?:/.*)?";
  return new RegExp(`^${start}${body}${end}$`, caseInsensitive ? "isu" : "su");
}

/**
 * The rules of one ignore file, the last line first: that is their order of
 * precedence, so the first rule that matches a path decides.
 */
export function parseP4IgnoreRules(
  text: string,
  options: P4IgnoreParseOptions = {},
): P4IgnoreRule[] {
  const rules: P4IgnoreRule[] = [];
  for (const [index, raw] of text.split("\n").entries()) {
    const line = raw.replace(/\r$/, "").replace(/^ +| +$/g, "");
    if (!line || line.startsWith("#")) continue;
    const negated = line.startsWith("!");
    const matches = expression(
      negated ? line.slice(1) : line.startsWith("\\#") ? line.slice(1) : line,
      options,
    );
    rules.push({
      text: line,
      line: index + 1,
      ...(options.file ? { file: options.file } : {}),
      negated,
      ...(matches ? { expression: matches } : {}),
    });
  }
  return rules.reverse();
}

/** Whether `rules` ignore the local file at `path`, and the rule that decided it. */
export function matchP4Ignore(
  path: string,
  rules: readonly P4IgnoreRule[],
): { ignored: boolean; rule?: P4IgnoreRule } {
  const target = slashes(resolve(path));
  const rule = rules.find((item) => item.expression?.test(target));
  return rule ? { ignored: !rule.negated, rule } : { ignored: false };
}

async function readRules(file: string): Promise<string | undefined> {
  try {
    return await readFile(file, "utf8");
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === "ENOENT" || code === "ENOTDIR" || code === "EISDIR") return undefined;
    throw error;
  }
}

/**
 * Every rule that p4 applies to the files directly in `directory`, in order of
 * precedence. A file in a subdirectory may have more: load that directory's own.
 * P4IGNORE and P4CONFIG are resolved as `p4 set` does, from `env` and P4CONFIG files.
 */
export async function loadP4IgnoreRules(
  directory: string,
  {
    env = process.env,
    caseInsensitive,
  }: {
    env?: Readonly<Record<string, string | undefined>>;
    caseInsensitive?: boolean;
  } = {},
): Promise<P4IgnoreRule[]> {
  const cwd = resolve(directory);
  const folding = caseInsensitive === undefined ? {} : { caseInsensitive };
  const [names = DEFAULT_NAMES, config] = await Promise.all([
    resolveVariable("P4IGNORE", { cwd, env }),
    resolveVariable("P4CONFIG", { cwd, env }),
  ]);
  const builtIn = `${config ? `**/${config}` : ""}\n**/.p4root`;
  const rules = parseP4IgnoreRules(builtIn, folding);
  const parents: string[] = [];
  for (let at = cwd; ; at = dirname(at)) {
    parents.push(at);
    if (dirname(at) === at) break;
  }
  // Each name in turn, over all directories: a file of the first name in the root
  // wins over one of the second name beside the path.
  for (const name of names.split(windows ? ";" : /[;:]/).filter(Boolean)) {
    const byPath = isAbsolute(name) || slashes(name).includes("/");
    const candidates = byPath
      ? [{ file: resolve(cwd, name) }]
      : parents.map((parent) => ({ file: resolve(parent, name), directory: parent }));
    const texts = await Promise.all(candidates.map(({ file }) => readRules(file)));
    texts.forEach((text, index) => {
      if (text !== undefined)
        rules.push(...parseP4IgnoreRules(text, { ...candidates[index]!, ...folding }));
    });
  }
  return rules;
}

/**
 * The ones of `paths` (local syntax, inside the workspace) that Perforce itself
 * refuses to add because of P4IGNORE, in absolute form. It previews an add: the
 * `p4 ignores` command exists in the stock client only, not in P4API. So a file
 * that is already in the depot or open is not reported, whatever the rules say.
 */
export async function ignores(
  p4: P4,
  paths: readonly CommandArg[],
  options?: RunOptions,
): Promise<string[]> {
  if (!paths.length) return [];
  // -f takes names with @ # % * as they are; -n opens nothing.
  const { info } = await p4.run("add", ["-n", "-f", ...paths], options);
  return info.flatMap(
    (line) => /^([\s\S]+) - ignored file can't be added\.$/.exec(line.trimEnd())?.[1] ?? [],
  );
}
