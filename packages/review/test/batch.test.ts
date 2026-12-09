import { expect, test } from "vite-plus/test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { LabServer, seed } from "@rip4/testkit";
import { CliTransport, P4, type Transport } from "@rip4/p4";
import { openTestHost } from "../../p4-native/test/fixture-host.ts";
import { ReviewSession, RevisionCache, type FileDiff } from "../src/index.ts";

// R06-9: a window of review files loads with one fstat and bounded prints,
// not an fstat and a print per file, and gives the same diffs as `load`.
for (const native of [false, true]) {
  test(`${native ? "native" : "CLI"}: a window of review files loads in one fstat and one print per side`, async () => {
    const server = await LabServer.start();
    let owner: P4 | undefined;
    try {
      await seed(server);
      const cwd = server.workspaceRoot("dev-main"),
        dev = { user: "dev", client: "dev-main", cwd };
      const settings = { ...dev, port: server.p4port, env: server.env() };
      const tx = native
        ? openTestHost(settings)
        : new CliTransport({ ...settings, executable: server.toolchain.p4 });
      owner = new P4(tx, { strict: true });
      const calls: string[] = [];
      const wrap = (transport: Transport): Transport => ({
        kind: transport.kind,
        persistent: transport.persistent,
        close: () => transport.close(),
        with: (scope) => wrap(transport.with(scope)),
        run(command, args, options) {
          calls.push(command);
          return transport.run(command, args, options);
        },
      });
      const p4 = new P4(wrap(tx), { strict: true });
      const stock = (args: string[]) => server.p4(args, dev);
      await mkdir(join(cwd, "batch"));
      const names = Array.from(
        { length: 24 },
        (_, i) => `batch/f${String(i).padStart(2, "0")}.txt`,
      );
      const body = (i: number, changed: boolean) =>
        Array.from(
          { length: 40 + i * 10 },
          (_, line) => `${i}:${line}${changed && line % 7 === 3 ? " changed" : ""}`,
        ).join("\n") + "\n";
      for (const [i, name] of names.entries()) await writeFile(join(cwd, name), body(i, false));
      await writeFile(join(cwd, "batch/gone.txt"), "to be deleted\n");
      await writeFile(join(cwd, "batch/image.bin"), Uint8Array.of(0, 1, 2));
      await stock(["add", ...names, "batch/gone.txt"]);
      await stock(["add", "-t", "binary", "batch/image.bin"]);
      await stock(["submit", "-d", "batch base"]);
      const change = await p4.createChange("Batched review");
      await stock(["edit", "-c", String(change), ...names, "batch/image.bin"]);
      await stock(["delete", "-c", String(change), "batch/gone.txt"]);
      for (const [i, name] of names.entries()) await writeFile(join(cwd, name), body(i, true));
      await writeFile(join(cwd, "batch/new.txt"), "brand new\n");
      await stock(["add", "-c", String(change), "batch/new.txt"]);
      const signal = new AbortController().signal;
      const open = (kind: "pending" | "shelved" | "submitted", cache = new RevisionCache()) =>
        ReviewSession.open(
          p4,
          { kind, change },
          // As the shell does: the workspace row's LineEnd, so no `client -o` is needed.
          { server: server.p4port, root: cwd, cache, lineEnd: "unix" },
          signal,
        );
      const batched = async (session: ReviewSession) => {
        const got = new Map<string, FileDiff>();
        calls.length = 0;
        await session.loadMany(
          session.files.map((file) => file.identity.key),
          signal,
          {},
          (key, diff) => got.set(key, diff),
        );
        return { got, commands: [...calls] };
      };
      const single = async (session: ReviewSession) => {
        const out = new Map<string, FileDiff>();
        for (const file of session.files)
          out.set(file.identity.key, await session.load(file.identity.key, signal));
        return out;
      };
      const same = (left: Map<string, FileDiff>, right: Map<string, FileDiff>) => {
        expect([...left.keys()].sort()).toEqual([...right.keys()].sort());
        for (const [key, diff] of left) {
          const other = right.get(key)!;
          expect([diff.patch, diff.summary, diff.additions, diff.deletions]).toEqual([
            other.patch,
            other.summary,
            other.additions,
            other.deletions,
          ]);
        }
      };

      calls.length = 0;
      const pending = await open("pending");
      // The manifest brings the workspace mappings with the file list, in one
      // command (fstat -Ro -e); info resolves the root (R06-12).
      expect(calls.sort()).toEqual(["fstat", "info"]);
      calls.length = 0;
      const known = await ReviewSession.open(
        p4,
        { kind: "pending", change },
        { server: server.p4port, root: cwd, effectiveRoot: cwd },
        signal,
      );
      // A caller that knows the effective root saves the info.
      expect(calls).toEqual(["fstat"]);
      expect(known.files.map((file) => file.identity.key)).toEqual(
        pending.files.map((file) => file.identity.key),
      );
      expect(pending.files).toHaveLength(27);
      const window = await batched(pending);
      expect(window.commands).toEqual(["print"]);
      // Mappings are used once; asked again, the window costs one fstat (depot sides are cached).
      expect((await batched(pending)).commands).toEqual(["fstat"]);
      expect(window.got.size).toBe(27);
      expect(
        window.got.get(pending.files.find((f) => f.type === "binary")!.identity.key)?.binary,
      ).toBe(true);
      same(window.got, await single(await open("pending")));
      expect(
        [...window.got.values()].reduce((sum, diff) => sum + diff.additions, 0),
      ).toBeGreaterThan(names.length);

      await stock(["shelve", "-c", String(change)]);
      const shelved = await batched(await open("shelved"));
      // Old and new sides of one path go in separate prints; nothing maps the workspace.
      expect(shelved.commands).toEqual(["print", "print"]);
      same(shelved.got, await single(await open("shelved")));
      await stock(["shelve", "-d", "-c", String(change)]);
      expect(await p4.submit(change)).toBe(change);
      const submitted = await batched(await open("submitted"));
      expect(submitted.commands).toEqual(["print", "print"]);
      same(submitted.got, await single(await open("submitted")));
    } finally {
      await owner?.close();
      await server.stop();
    }
  }, 60_000);
}
