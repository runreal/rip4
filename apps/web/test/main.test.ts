import { setTimeout as delay } from "node:timers/promises";
import { expect, test } from "vite-plus/test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { assetPath, CSP, CSP_HEADER } from "../src/server/assets.ts";
import { drain } from "../src/server/quit.ts";
import { chooseTransport } from "../src/server/startup.ts";

test("the CSP header matches the page's meta tag, and only built assets are served", () => {
  const html = readFileSync(join(import.meta.dirname, "../src/client/index.html"), "utf8");
  expect(/http-equiv="Content-Security-Policy"\s+content="([^"]+)"/.exec(html)?.[1]).toBe(CSP);
  expect(CSP_HEADER.startsWith(CSP)).toBe(true);
  expect(assetPath("GET", "/")).toBe("index.html");
  expect(assetPath("GET", "/index.html")).toBe("index.html");
  expect(assetPath("HEAD", "/assets/worker-1.js")).toBe("assets/worker-1.js");
  for (const [method, path, search] of [
    ["POST", "/index.html", ""],
    ["GET", "/index.html", "?x=1"],
    ["GET", "/assets/../../secret.js", ""],
    ["GET", "/assets/..js", ""],
    ["GET", "/outside.txt", ""],
    ["GET", "/assets/sub/x.js", ""],
    ["GET", "/assets/x.map", ""],
    ["GET", "/main.tsx", ""],
  ] as const)
    expect(assetPath(method, path, search)).toBeUndefined();
});

test("startup uses the host, falls back to a working stock p4, or explains why neither", () => {
  const calls: string[] = [];
  const fake =
    (host: boolean, cli: boolean) =>
    (command: string, args: string[]): { status: number; stdout: string; stderr: string } => {
      calls.push([command, ...args].join(" "));
      if (args[0] === "host")
        return host
          ? { status: 0, stdout: "libp4x ABI 3\n", stderr: "" }
          : { status: 1, stdout: "", stderr: "dlopen failed" };
      return cli
        ? { status: 0, stdout: "Rev. P4/MACOSX12ARM64/2026.1/3141402 (2026/05/01).\n", stderr: "" }
        : { status: 1, stdout: "", stderr: "" };
    };
  const base = { hostCommand: ["/opt/bin/rip4", "host"], env: {} };
  expect(chooseTransport({ ...base, compiled: true, run: fake(true, false) })).toEqual({
    kind: "native",
    command: ["/opt/bin/rip4", "host"],
  });
  // Compiled: never PATH, and RIP4_P4 must be absolute.
  const compiled = chooseTransport({ ...base, compiled: true, run: fake(false, true) });
  expect(compiled).toMatchObject({ kind: "none" });
  expect(compiled.kind === "none" && compiled.reason).toMatch(/dlopen failed.*RIP4_P4/);
  expect(
    chooseTransport({ ...base, env: { RIP4_P4: "p4" }, compiled: true, run: fake(false, true) }),
  ).toMatchObject({ kind: "none", reason: expect.stringMatching(/absolute/) });
  expect(
    chooseTransport({
      ...base,
      env: { RIP4_P4: "/opt/p4" },
      compiled: true,
      run: fake(false, true),
    }),
  ).toMatchObject({ kind: "cli", executable: "/opt/p4", reason: expect.stringMatching(/dlopen/) });
  expect(chooseTransport({ ...base, compiled: false, run: fake(false, true) })).toMatchObject({
    kind: "cli",
    executable: "p4",
  });
  expect(chooseTransport({ ...base, compiled: false, run: fake(false, false) })).toMatchObject({
    kind: "none",
    reason: expect.stringMatching(/stock p4 at p4 did not answer/),
  });
  expect(calls).toContain("/opt/bin/rip4 host --probe");
});

test("quit waits for cleanup, asks while an operation runs, and never hangs on silence", async () => {
  expect(
    await drain(
      Promise.resolve(),
      () => ["Submit"],
      async () => "quit",
      5,
    ),
  ).toBe("settled");
  // Nothing named still runs: a stuck cleanup does not hold the app.
  expect(
    await drain(
      new Promise(() => {}),
      () => [],
      async () => "wait",
      5,
    ),
  ).toBe("abandoned");
  // A running submit is named; waiting once, then quitting.
  const asked: string[][] = [];
  let answers = 0;
  expect(
    await drain(
      new Promise(() => {}),
      () => ["Submit change 12"],
      async (labels) => {
        asked.push([...labels]);
        return ++answers > 1 ? "quit" : "wait";
      },
      5,
    ),
  ).toBe("abandoned");
  expect(asked).toEqual([["Submit change 12"], ["Submit change 12"]]);
  // The question closes itself when the work finishes while it is open.
  const finish = Promise.withResolvers<void>();
  let closed = false;
  const outcome = drain(
    finish.promise,
    () => ["Submit change 12"],
    (_labels, signal) =>
      new Promise((resolve) =>
        signal.addEventListener("abort", () => {
          closed = true;
          resolve("wait");
        }),
      ),
    5,
  );
  await delay(20);
  finish.resolve();
  expect(await outcome).toBe("settled");
  expect(closed).toBe(true);
});
