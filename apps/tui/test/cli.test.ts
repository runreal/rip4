import { expect, test } from "vite-plus/test";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { parseCommandLine } from "../src/cli.ts";

test("CLI flags are separated from the P4 flags and unknown options are refused", () => {
  expect(parseCommandLine([])).toEqual({ watch: false, p4: [] });
  expect(parseCommandLine(["-p", "ssl:p4:1666", "-u", "me"])).toEqual({
    watch: false,
    p4: ["-p", "ssl:p4:1666", "-u", "me"],
  });
  expect(parseCommandLine(["--watch", "-c", "ws"])).toEqual({
    watch: true,
    p4: ["-c", "ws"],
  });
  for (const bad of [
    ["--web"],
    ["--web", "--no-open"],
    ["--web-port", "8123"],
    ["--no-open"],
    ["--port", "1"],
  ])
    expect(() => parseCommandLine(bad)).toThrow(/Unknown option/);
});

const main = join(import.meta.dirname, "../src/main.ts");
const runMain = ["--import=vite-plus/register", "--disable-warning=ExperimentalWarning", main];

test("rip4 --help lists terminal flags and omits disabled web flags", () => {
  const help = spawnSync(process.execPath, [...runMain, "--help"], { encoding: "utf8" });
  expect(help.status).toBe(0);
  expect(help.stdout).toContain("--watch");
  expect(help.stdout).toContain("rip4 doctor");
  expect(help.stdout).not.toContain("--web");
});

test("a bad terminal UI flag (including disabled --web) is a usage error, not an uncaught exception", () => {
  for (const args of [["--nope"], ["--web"], ["--web-port", "8123"], ["stray"], ["-p"]]) {
    const run = spawnSync(process.execPath, [...runMain, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    expect(run.status).toBe(2);
    expect(run.stderr).toMatch(/^rip4: /);
    expect(run.stderr).not.toContain("    at ");
  }
});
