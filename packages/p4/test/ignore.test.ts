// Local P4IGNORE matching, checked against stock `p4 ignores -i`.
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import { LabServer } from "@rip4/testkit";
import { loadP4IgnoreRules, matchP4Ignore, parseP4IgnoreRules } from "../src/index.ts";

let server: LabServer;
let root: string;
beforeAll(async () => {
  server = await LabServer.start();
  root = join(server.base, "ignore");
}, 30_000);
afterAll(() => server?.stop());

const write = (path: string, text: string) => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
};

/** Both answers for `names` in one directory, which is where rules are looked up from. */
async function compare(directory: string, names: readonly string[], env: Record<string, string>) {
  const cwd = join(root, directory);
  mkdirSync(cwd, { recursive: true });
  const paths = names.map((name) => join(cwd, name));
  const stock = spawnSync(server.toolchain.p4, ["ignores", "-i", ...paths], {
    cwd,
    env,
    encoding: "utf8",
  });
  expect(stock.stderr).toBe("");
  const expected = stock.stdout
    .split(/\r?\n/)
    .flatMap((line) => /^(.+) ignored$/.exec(line)?.[1] ?? []);
  const rules = await loadP4IgnoreRules(cwd, { env });
  return { actual: paths.filter((path) => matchP4Ignore(path, rules).ignored), expected };
}

const NAMES = ["x", "X", "a", "b", "ab", "axb", "a.o", "lib.o", "x.c", "#h", "a?b", "t%41", "s p"];
const DIRECTORIES = ["", "x", "a", "a/x", "a/x/b", "a/b", "sub", "sub/x", "sub/a/b"];

test("each kind of rule matches what stock p4 matches", async () => {
  const env = { ...server.env(), P4IGNORE: ".single" };
  // One directory per rule set, so that rules do not mask each other.
  const sets = [
    ["x"],
    ["/x"],
    ["x/"],
    ["/x/"],
    ["*.o", "!lib.o"],
    ["*"],
    ["/*"],
    ["/"],
    ["a/b"],
    ["a/*"],
    ["a/**"],
    ["a/**/b"],
    ["**/x"],
    ["/**/x"],
    ["**/*.o"],
    ["*/x"],
    ["*x*"],
    ["a**b"],
    ["a*b"],
    ["a?b"],
    ["[ab]"],
    ["\\#h", "# x"],
    ["t%41", "  s p  "],
    ["x...", "..."],
    ["*", "!a/"],
    ["!x", "x"],
    ["a/", "!a/x"],
    ["*.o/"],
  ];
  let ignored = 0;
  let checked = 0;
  for (const [index, lines] of sets.entries()) {
    write(`set${index}/.single`, `${lines.join(index % 2 ? "\r\n" : "\n")}\n`);
    // One process per set: every path sits in the directory of the ignore file or
    // below it, and no other ignore file is in between.
    const names = DIRECTORIES.flatMap((directory) => NAMES.map((name) => join(directory, name)));
    const { actual, expected } = await compare(`set${index}`, names, env);
    expect(actual, lines.join(" | ")).toEqual(expected);
    ignored += expected.length;
    checked += names.length;
  }
  // The comparison would also pass if p4 never ignored anything, or always did.
  expect(ignored).toBeGreaterThan(checked / 10);
  expect(ignored).toBeLessThan(checked);
}, 60_000);

test("files combine by name, then by distance, as in stock p4", async () => {
  write("multi/.one", "x\n!ab\n/a\n");
  write("multi/.two", "ab\naxb\n");
  write("multi/deep/.one", "!x\n");
  write("multi/deep/.two", "x\nb\n");
  write("multi/by-path", "a.o\n/x.c\nsub/ab\n");
  write("multi/.p4ignore", "x\n");
  write("multi/p4ignore.txt", "!x\nb\n");
  const byPath = join(root, "multi/by-path");
  const names = [...NAMES, ".p4root", ".p4config.rip4-lab", "sub/ab"];
  const { P4CONFIG: _config, ...noConfig } = server.env();
  let ignored = 0;
  for (const env of [
    server.env(),
    noConfig,
    { ...server.env(), P4IGNORE: ".one" },
    { ...server.env(), P4IGNORE: ".one;.two" },
    { ...server.env(), P4IGNORE: ".two;.one" },
    { ...server.env(), P4IGNORE: `${byPath};.one` },
    { ...server.env(), P4IGNORE: `.one;${byPath}` },
  ])
    for (const directory of ["multi", "multi/deep", "multi/deep/er"]) {
      const { actual, expected } = await compare(directory, names, env);
      expect(actual, `${env.P4IGNORE} in ${directory}`).toEqual(expected);
      ignored += expected.length;
    }
  expect(ignored).toBeGreaterThan(20);
}, 30_000);

test("the deciding rule is reported, and case can be chosen", () => {
  const directory = join(root, "pure");
  const text = "# note\nBuild/\n!Build/keep\n";
  const file = join(directory, ".p4ignore");
  const rules = parseP4IgnoreRules(text, { directory, file, caseInsensitive: false });
  expect(rules.map((rule) => [rule.text, rule.line])).toEqual([
    ["!Build/keep", 3],
    ["Build/", 2],
  ]);
  expect(matchP4Ignore(join(directory, "Build/out"), rules)).toMatchObject({
    ignored: true,
    rule: { line: 2, file },
  });
  expect(matchP4Ignore(join(directory, "Build/keep"), rules)).toMatchObject({
    ignored: false,
    rule: { line: 3 },
  });
  expect(matchP4Ignore(join(directory, "build/out"), rules)).toEqual({ ignored: false });
  const folded = parseP4IgnoreRules(text, { directory, caseInsensitive: true });
  expect(matchP4Ignore(join(directory, "build/out"), folded).ignored).toBe(true);
});
