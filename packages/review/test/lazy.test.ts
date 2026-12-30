import { expect, test } from "vite-plus/test";
import { mkdir, writeFile, truncate, symlink, unlink } from "node:fs/promises";
import { join } from "node:path";
import { LabServer, seed } from "@rip4/testkit";
import {
  P4,
  CliTransport,
  connectionCodePage,
  encodeArgument,
  fileArgument,
  fileHistory,
  fileIdentity,
  revisionSpec,
  type FileIdentity,
  type Transport,
} from "@rip4/p4";
import { openTestHost } from "../../p4-native/test/fixture-host.ts";
import {
  MAX_REVIEW_BYTES,
  ReviewSession,
  RevisionCache,
  createAnchor,
  locateAnchor,
} from "../src/index.ts";

/** The bytes the server gets for this file. Windows reads names in its code page, so they can be text. */
const sentBytes = (file: FileIdentity) => {
  const sent = fileArgument(file);
  return Buffer.from(
    typeof sent === "string" ? encodeArgument(sent, connectionCodePage({ env: {} })) : sent,
  ).toString("hex");
};
const utf16 = (value: string) =>
  Buffer.concat([Buffer.from([255, 254]), Buffer.from(value, "utf16le")]);
function hunks(patch: string): string {
  const lines = patch.replaceAll("\r\n", "\n").split("\n");
  const first = lines.findIndex((line) => line.startsWith("@@"));
  return first === -1 ? "" : lines.slice(first).join("\n").replace(/\n+$/, "");
}
function describePatch(stdout: string, path: string): string {
  return stdout.split(/^==== /m).find((section) => section.startsWith(path + "#")) ?? "";
}

for (const native of [false, true]) {
  test(`${native ? "native" : "CLI"}: lazy review aligns with stock hunks and handles add/delete/move, UTF-16, binary and large files`, async () => {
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
      const before = await p4.createChange("Review corpus start");
      const edit = "//depot/r-edit.txt",
        move = "//depot/r-move-from.txt",
        moved = "//depot/r-move-to.txt",
        unicode = "//depot/r-utf.txt",
        removed = "//depot/r-removed.txt",
        added = "//depot/r-added.txt",
        large = "//depot/r-large.txt",
        binary = "//depot/r-binary.bin";
      const paths = [edit, move, unicode, removed, large, binary];
      const local = (path: string) => join(cwd, path.split("/").at(-1)!);
      const stock = (args: string[]) => server.p4(args, dev);
      const base = "alpha\nbeta\ngamma\ndelta\nlast without newline";
      const changed = "alpha\nCHANGED title\ngamma\ndelta\nnew last without newline";
      for (const path of paths)
        await writeFile(
          local(path),
          path === unicode
            ? utf16("before\nline two\n")
            : path === binary
              ? Uint8Array.of(0, 1, 2)
              : base,
        );
      await stock([
        "add",
        "-c",
        String(before),
        ...paths.filter((item) => item !== unicode && item !== binary),
      ]);
      await stock(["add", "-t", "binary", "-c", String(before), binary]);
      await stock(["add", "-t", "utf16", "-c", String(before), unicode]);
      await p4.submit(before);
      const current = await p4.createChange("Review corpus");
      await stock(["edit", "-c", String(current), edit, move, unicode, large, binary]);
      await stock(["move", "-c", String(current), move, moved]);
      await stock(["delete", "-c", String(current), removed]);
      await writeFile(local(added), "something new\n");
      await stock(["add", "-c", String(current), added]);
      await writeFile(local(edit), changed);
      await writeFile(local(moved), changed);
      await writeFile(local(unicode), utf16("after\nline two\n"));
      await writeFile(local(binary), Uint8Array.of(0, 4, 8));
      await truncate(local(large), 50 * 1024 * 1024);
      const cache = new RevisionCache();
      const signal = new AbortController().signal;
      const session = async (kind: "pending" | "shelved" | "submitted") =>
        ReviewSession.open(
          p4,
          { kind, change: current },
          { server: server.p4port, root: cwd, cache },
          signal,
        );
      calls.length = 0;
      const pending = await session("pending");
      expect(calls).not.toContain("print");
      expect(pending.files).toHaveLength(7);
      const get = async (review: ReviewSession, path: string) =>
        review.load(review.files.find((item) => item.identity.path === path)!.identity.key, signal);
      expect((await get(pending, edit)).patch).toBeDefined();
      expect(calls.filter((command) => command === "print")).toHaveLength(1);
      await writeFile(local(edit), base.replace("beta", "  be ta  "));
      const ignored = await pending.load(
        pending.files.find((item) => item.identity.path === edit)!.identity.key,
        signal,
        { whitespace: "ignore" },
      );
      expect(ignored.additions).toBe(0);
      expect(ignored.deletions).toBe(0);
      await writeFile(local(edit), changed);
      const stockEdit = await stock(["diff", "-du", edit]);
      expect(hunks((await get(pending, edit)).patch!)).toBe(hunks(stockEdit.stdout));
      expect(calls.filter((command) => command === "print")).toHaveLength(1);
      expect((await get(pending, large)).summary).toContain("Large file");
      expect(calls.filter((command) => command === "print")).toHaveLength(1);
      expect((await get(pending, binary)).binary).toBe(true);
      expect((await get(pending, removed)).deletions).toBe(5);
      expect((await get(pending, added)).additions).toBe(1);
      expect(pending.files.find((item) => item.identity.path === moved)?.movedFrom?.path).toBe(
        move,
      );
      expect(hunks((await get(pending, moved)).patch!)).toBe(
        hunks((await stock(["diff", "-du", moved])).stdout),
      );
      expect((await get(pending, unicode)).patch).toContain("+after");
      await truncate(local(large), 0);
      await writeFile(local(large), "tiny shelf\n");
      if (process.platform !== "win32") {
        await unlink(local(edit));
        await symlink(join(server.base, "not-workspace.txt"), local(edit));
        await writeFile(join(server.base, "not-workspace.txt"), "OUTSIDE MUST NOT APPEAR");
        expect((await get(pending, edit)).summary).toContain("Symlink");
        await unlink(local(edit));
        await writeFile(local(edit), changed);
      }

      await stock(["shelve", "-c", String(current)]);
      const shelved = await session("shelved");
      expect(shelved.files.map((item) => item.identity.path)).not.toContain(move);
      const stockShelf = (await stock(["describe", "-S", "-du", String(current)])).stdout;
      for (const path of [edit, moved, unicode]) {
        expect(hunks((await get(shelved, path)).patch!)).toBe(
          hunks(describePatch(stockShelf, path)),
        );
      }
      expect((await get(shelved, added)).additions).toBe(1);
      expect((await get(shelved, removed)).deletions).toBe(5);
      expect((await get(shelved, binary)).binary).toBe(true);
      await stock(["shelve", "-d", "-c", String(current)]);
      expect(await p4.submit(current)).toBe(current);
      const submitted = await session("submitted");
      expect(submitted.files.map((item) => item.identity.path)).not.toContain(move);
      const stockSubmitted = (await stock(["describe", "-du", String(current)])).stdout;
      for (const path of [edit, moved, unicode]) {
        expect(hunks((await get(submitted, path)).patch!)).toBe(
          hunks(describePatch(stockSubmitted, path)),
        );
      }
      expect((await get(submitted, added)).additions).toBe(1);
      expect((await get(submitted, removed)).deletions).toBe(5);
      expect((await get(submitted, binary)).binary).toBe(true);
      const identity = fileIdentity({ depotFile: edit });
      expect((await fileHistory(p4, identity)).map((item) => item.revision)).toEqual([2, 1]);
      expect(revisionSpec(identity, 1)).toBe(edit + "#1");
      const compared = await ReviewSession.open(
        p4,
        { kind: "revisions", file: identity, before: 1, after: 2 },
        { server: server.p4port, cache },
        signal,
      );
      const comparedDiff = await get(compared, edit);
      expect(hunks(comparedDiff.patch!)).toBe(
        hunks((await stock(["diff2", "-du", edit + "#1", edit + "#2"])).stdout),
      );
      await expect(compared.load(identity.key, AbortSignal.abort())).rejects.toMatchObject({
        name: "AbortError",
      });
      expect(MAX_REVIEW_BYTES).toBeLessThan(50 * 1024 * 1024);
      const rawClient = "review-raw";
      const rawRoot = server.workspaceRoot(rawClient);
      await mkdir(rawRoot, { recursive: true });
      const rawPath = Buffer.concat([
        Buffer.from("//depot/review-byte-"),
        Buffer.from([0xff]),
        Buffer.from(".txt"),
      ]);
      await server.p4(["client", "-i"], {
        ...dev,
        client: rawClient,
        stdin: Buffer.concat([
          Buffer.from(`Client: ${rawClient}\n\nOwner: dev\n\nRoot: ${rawRoot}\n\nView:\n\t`),
          rawPath,
          Buffer.from(` //${rawClient}/fixture.txt\n`),
        ]),
      });
      const raw = p4.with({ client: rawClient, cwd: rawRoot });
      const rawStock = (args: string[]) =>
        server.p4(args, { ...dev, client: rawClient, cwd: rawRoot });
      const first = await raw.createChange("Raw base");
      await writeFile(join(rawRoot, "fixture.txt"), "before\n");
      await rawStock(["add", "-t", "text", "-c", String(first), "fixture.txt"]);
      // A macOS lab depot cannot archive an invalid-UTF-8 disk name.
      // The open metadata and raw fstat argument are still exercised live.
      const rawSession = await ReviewSession.open(
        raw,
        { kind: "pending", change: first },
        { server: server.p4port, root: rawRoot, cache },
        signal,
      );
      expect(sentBytes(rawSession.files[0]!.identity)).toBe(rawPath.toString("hex"));
      const rawDiff = await rawSession.load(rawSession.files[0]!.identity.key, signal);
      expect(rawDiff.patch).toContain("+before");
      const anchored = createAnchor(
        { kind: "line", file: rawSession.files[0]!.identity.key, side: "new", start: 1, end: 1 },
        rawDiff,
      );
      if (anchored.kind !== "line") throw new Error("Expected raw line anchor");
      expect(anchored.file).toBe(rawSession.files[0]!.identity.key);
      expect(locateAnchor(anchored, rawDiff)).toEqual({ start: 1, end: 1 });
    } finally {
      await owner?.close();
      await server.stop();
    }
  }, 30_000);
}

test("a depot stream that crosses the inline cap is closed without draining remaining chunks", async () => {
  const rawPath = Buffer.concat([
    Buffer.from("//depot/large-"),
    Buffer.from([0xff]),
    Buffer.from(".txt"),
  ]);
  const identity = {
    ...fileIdentity({ depotFile: "//depot/large-�.txt" }),
    bytes: rawPath.toString("hex"),
  };
  let closed = false,
    readPastLimit = false;
  const transport: Transport = {
    kind: "bounded-fixture",
    persistent: false,
    with: () => transport,
    close: async () => {},
    async *run(cmd, args) {
      if (cmd === "files") {
        expect(Buffer.from(args[0]!)).toEqual(
          Buffer.concat([rawPath, Buffer.from(String(args[0]!).slice(-2))]),
        );
        yield { kind: "stat", record: { type: "text", action: "edit" } };
        return;
      }
      if (cmd !== "print") return;
      expect(Buffer.from(args[1]!)).toEqual(
        Buffer.concat([rawPath, Buffer.from(String(args[1]!).slice(-2))]),
      );
      if (String(args[1]).endsWith("#2")) {
        yield { kind: "text", data: Buffer.from("small\n") };
        return;
      }
      try {
        yield { kind: "text", data: new Uint8Array(MAX_REVIEW_BYTES) };
        yield { kind: "text", data: Uint8Array.of(10) };
        readPastLimit = true;
        yield { kind: "text", data: Uint8Array.of(11) };
      } finally {
        closed = true;
      }
    },
  };
  const signal = new AbortController().signal;
  const session = await ReviewSession.open(
    new P4(transport),
    { kind: "revisions", file: identity, before: 1, after: 2 },
    { server: "fixture" },
    signal,
  );
  expect((await session.load(identity.key, signal)).summary).toContain("Large file");
  expect(closed).toBe(true);
  expect(readPastLimit).toBe(false);
});
