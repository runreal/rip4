import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import { CliTransport, P4 } from "@rip4/p4";
import { LabServer, seed, type Seeded } from "@rip4/testkit";
import { changeDiffs, reviewQueue } from "../src/index.ts";

let server: LabServer;
let seeded: Seeded;
let p4: P4;

beforeAll(async () => {
  server = await LabServer.start();
  seeded = await seed(server);
  p4 = new P4(
    new CliTransport({
      port: server.p4port,
      user: "dev",
      client: "dev-main",
      cwd: server.workspaceRoot("dev-main"),
      env: server.env(),
      executable: server.toolchain.p4,
    }),
  );
}, 30_000);
afterAll(() => server?.stop());

test("pending change: have revision against workspace files", async () => {
  const diffs = await changeDiffs(p4, { kind: "pending", change: seeded.pending });
  const util = diffs.find((diff) => diff.depotFile === "//depot/src/util.ts")!;
  expect(util.patch).toContain("-export const greet = (name: string) => `hello ${name}`;");
  expect(util.patch).toContain(
    "+export const greet = (name: string) => `HELLO ${name.toUpperCase()}`;",
  );
  expect([util.additions, util.deletions]).toEqual([1, 1]);
  const added = diffs.find((diff) => diff.depotFile === "//depot/src/shout.ts")!;
  expect([added.action, added.additions, added.deletions]).toEqual(["add", 1, 0]);
});

test("submitted change: previous revision against submitted revision", async () => {
  const [diff] = await changeDiffs(p4, { kind: "submitted", change: seeded.submitted[1]! });
  expect(diff!.oldLabel).toBe("#1");
  expect(diff!.patch).toContain("+import { greet } from './util';");
});

test("shelved binary file is reported without a patch", async () => {
  const [diff] = await changeDiffs(p4, { kind: "shelved", change: seeded.shelved });
  expect(diff).toMatchObject({ depotFile: "//depot/assets/logo.bin", binary: true });
  expect(diff!.patch).toBeUndefined();
});

test("review queue lists own changes and only shelved work of others", async () => {
  const queue = await reviewQueue(p4, { user: "dev", client: "dev-main" });
  expect(queue.map((entry) => `${entry.source.kind}:${entry.source.change}`)).toEqual([
    "pending:default",
    `shelved:${seeded.shelved}`,
    `pending:${seeded.pending}`,
  ]);
});
