import { expect, test } from "vite-plus/test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { LabServer, seed } from "@rip4/testkit";
import { CliTransport, P4 } from "@rip4/p4";
import { openTestHost } from "../../p4-native/test/fixture-host.ts";
import { ReviewSession } from "../src/index.ts";
import { depotLineEnds } from "../src/session.ts";

test("depotLineEnds reads a workspace file as stock p4 does for each LineEnd", () => {
  const crlf = "a\r\nb\r\n",
    cr = "a\rb\r";
  expect(depotLineEnds(crlf, "win", "darwin")).toBe("a\nb\n");
  expect(depotLineEnds(crlf, "share", "linux")).toBe("a\nb\n");
  expect(depotLineEnds(crlf, "local", "win32")).toBe("a\nb\n");
  expect(depotLineEnds(crlf, "local", "darwin")).toBe(crlf);
  expect(depotLineEnds(crlf, "unix", "win32")).toBe(crlf);
  expect(depotLineEnds(cr, "mac", "linux")).toBe("a\nb\n");
  // A lone CR is content under CRLF translation, as it is for p4.
  expect(depotLineEnds("a\rb\r\n", "win", "linux")).toBe("a\rb\n");
});

// LineEnd win translates CRLF on every platform, so this reproduces what a
// Windows workspace with LineEnd local shows, against the pinned p4d.
for (const native of [false, true]) {
  test(`${native ? "native" : "CLI"}: a CRLF workspace file diffs like stock p4 under LineEnd win`, async () => {
    const server = await LabServer.start();
    let p4: P4 | undefined;
    try {
      await seed(server);
      const cwd = server.workspaceRoot("dev-win");
      await mkdir(cwd, { recursive: true });
      await server.p4(["client", "-i"], {
        user: "dev",
        stdin: `Client: dev-win\n\nOwner: dev\n\nRoot: ${cwd}\n\nOptions: noallwrite noclobber nocompress unlocked nomodtime rmdir\n\nLineEnd: win\n\nView:\n\t//depot/... //dev-win/...\n`,
      });
      const dev = { user: "dev", client: "dev-win", cwd };
      const stock = (args: string[]) => server.p4(args, dev);
      await stock(["sync", "-q"]);
      const settings = { ...dev, port: server.p4port, env: server.env() };
      p4 = new P4(
        native
          ? openTestHost(settings)
          : new CliTransport({ ...settings, executable: server.toolchain.p4 }),
        { strict: true },
      );
      const change = await p4.createChange("CRLF edits");
      const readme = join(cwd, "README.md"),
        added = join(cwd, "src", "crlf.ts");
      await stock(["edit", "-c", String(change), readme]);
      await writeFile(readme, "# Sample\r\n\r\nA synthetic project.\r\nOne more line.\r\n");
      await writeFile(added, "export const crlf = true;\r\n");
      await stock(["add", "-c", String(change), added]);
      const stockDiff = (await stock(["diff", "-du", readme])).stdout;
      expect(stockDiff).toContain("+One more line.");
      expect(stockDiff).not.toContain("-# Sample");

      const signal = new AbortController().signal;
      for (const lineEnd of [undefined, "win"]) {
        const review = await ReviewSession.open(
          p4,
          { kind: "pending", change },
          { server: server.p4port, root: cwd, ...(lineEnd ? { lineEnd } : {}) },
          signal,
        );
        const load = (path: string) =>
          review.load(
            review.files.find((file) => file.identity.path === path)!.identity.key,
            signal,
          );
        const edited = await load("//depot/README.md");
        expect([edited.additions, edited.deletions]).toEqual([1, 0]);
        expect(edited.patch).toContain("+One more line.");
        expect(edited.patch).not.toContain("\r");
        const add = await load("//depot/src/crlf.ts");
        expect([add.additions, add.deletions]).toEqual([1, 0]);
        expect(add.patch).not.toContain("\r");
      }
    } finally {
      await p4?.close();
      await server.stop();
    }
  });
}
