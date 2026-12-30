import { expect, test } from "vite-plus/test";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { LabServer } from "@rip4/testkit";
import {
  CliTransport,
  P4,
  connectionCodePage,
  encodeArgument,
  fileArgument,
  fileIdentity,
  workspaceLiteral,
  type FileIdentity,
} from "@rip4/p4";
import { ReviewSession } from "@rip4/review";
import { openTestHost } from "../../p4-native/test/fixture-host.ts";
import { FileService, WorkspaceService, connect, shellSource } from "../src/index.ts";

// Perforce reserves @ # % * in depot syntax; stock `p4 add` refuses such local
// names without -f, and the server stores them as %40 %23 %25 %2A
// (observed on p4d 2026.1/3141402, `p4 help add`).
const signal = () => new AbortController().signal;
const readText = async (path: string) => (await readFile(path, "utf8")).replaceAll("\r\n", "\n");
// NTFS forbids `*` in filenames, so Windows tests cover `@ # %`.
const WILDCARDS =
  process.platform === "win32" ? (["@", "#", "%"] as const) : (["@", "#", "%", "*"] as const);
/** The bytes the server gets for this file. Windows reads names in its code page, so they can be text. */
const sentBytes = (file: FileIdentity) => {
  const sent = fileArgument(file);
  return Buffer.from(
    typeof sent === "string" ? encodeArgument(sent, connectionCodePage({ env: {} })) : sent,
  ).toString("hex");
};
/** Submitted change descriptions under a browser folder, through the shell's history source. */
async function folderHistory(
  server: LabServer,
  native: boolean,
  ws: { client: string; Root: string },
  folder: FileIdentity,
) {
  const session = await connect(
    (options) =>
      native
        ? openTestHost(options)
        : new CliTransport({ ...options, executable: server.toolchain.p4 }),
    { port: server.p4port, user: "dev", client: ws.client, cwd: ws.Root, env: server.env() },
    { trust: () => false, prompt: () => Promise.reject(new Error("no prompt expected")) },
    { authenticate: false },
  );
  try {
    return (await shellSource(session, { port: server.p4port }).history!(ws, { folder }, signal()))
      .map((entry) => entry.title)
      .sort();
  } finally {
    await session.close();
  }
}

for (const native of [false, true]) {
  test(`${native ? "native" : "CLI"}: local and depot paths containing @ # % * through add, reconcile, edit, sync, revert and review`, async () => {
    const server = await LabServer.start();
    let p4: P4 | undefined;
    try {
      const client = "paths",
        cwd = server.workspaceRoot(client),
        ws = { client, Root: cwd };
      await mkdir(cwd, { recursive: true });
      await server.p4(["client", "-i"], {
        client,
        stdin: `Client: ${client}\n\nOwner: dev\n\nRoot: ${cwd}\n\nOptions: noallwrite noclobber nocompress unlocked nomodtime normdir\n\nView:\n\t//depot/... //${client}/...\n`,
      });
      const settings = { port: server.p4port, client, cwd, user: "dev", env: server.env() };
      p4 = new P4(
        native
          ? openTestHost(settings)
          : new CliTransport({ ...settings, executable: server.toolchain.p4 }),
        { strict: true },
      );
      const service = new FileService(p4, "dev"),
        workspaces = new WorkspaceService(p4, "dev");
      const stock = (args: string[]) => server.p4(args, { client, cwd });
      const encode = (name: string) =>
        name.replace(/[%#@*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
      const folders = WILDCARDS.map((c) => `dir${c}x`);
      const files = (folder: string) => WILDCARDS.map((c) => `${folder}/plan${c}y.txt`);
      const scanned = (folder: string) => WILDCARDS.map((c) => `${folder}/scan${c}y.txt`);
      for (const folder of folders) {
        await mkdir(join(cwd, folder));
        for (const name of [...files(folder), ...scanned(folder)])
          await writeFile(join(cwd, name), `first ${name}\n`);
      }

      // add through file plans (one exact literal each)
      const change = await p4.createChange("Wildcard paths");
      for (const folder of folders)
        for (const name of files(folder)) {
          const plan = await service.planFile(
            ws,
            workspaceLiteral(client, name),
            { kind: "add", change },
            signal(),
          );
          const report = await service.execute(ws, plan, false, signal());
          expect({ name, ...report, rows: report.rows.length }).toMatchObject({
            name,
            failed: false,
            rows: 1,
          });
        }
      // add through a reconcile preview of each folder
      for (const folder of folders) {
        const preview = await service.scan(
          ws,
          { kind: "recursive", directory: workspaceLiteral(client, folder) },
          "reconcile",
          signal(),
        );
        expect(preview.rows.map((row) => row.file.path).sort()).toEqual(
          scanned(folder)
            .map((name) => `//depot/${encode(name)}`)
            .sort(),
        );
        const report = await service.apply(
          ws,
          service.choose(
            preview,
            preview.rows.map((row) => row.key),
            change,
          ),
          false,
          signal(),
        );
        expect(report).toMatchObject({ failed: false });
      }
      const all = folders.flatMap((folder) => [...files(folder), ...scanned(folder)]);
      expect((await p4.opened({ change })).map((file) => file.depotFile).sort()).toEqual(
        all.map((name) => `//depot/${encode(name)}`).sort(),
      );

      // review the pending adds: every local file is read back
      const pending = await ReviewSession.open(
        p4,
        { kind: "pending", change },
        { server: server.p4port, root: cwd },
        signal(),
      );
      expect(pending.files.length).toBe(all.length);
      for (const file of pending.files) {
        const diff = await pending.load(file.identity.key, signal());
        expect(diff.patch).toContain("+first ");
      }
      await p4.submit(change);

      // browse a wildcard folder, then edit, review, revert through file plans
      const root = await service.browse(ws, "workspace", undefined, signal());
      expect(root.rows.map((row) => row.name).sort()).toEqual([...folders].sort());
      const edit = await p4.createChange("Wildcard edits");
      for (const folder of folders) {
        const listing = await service.browse(
          ws,
          "workspace",
          root.rows.find((row) => row.name === folder)!.identity,
          signal(),
        );
        expect(listing.rows.map((row) => [row.name, row.state])).toEqual(
          [...files(folder), ...scanned(folder)]
            .map((name) => name.slice(folder.length + 1))
            .sort((a, b) => a.localeCompare(b))
            .map((name) => [name, ["synced"]]),
        );
        for (const row of listing.rows.filter((item) => item.name.startsWith("plan"))) {
          const report = await service.execute(
            ws,
            await service.planFile(ws, row.identity, { kind: "edit", change: edit }, signal()),
            false,
            signal(),
          );
          expect({ name: row.name, failed: report.failed }).toEqual({
            name: row.name,
            failed: false,
          });
          await writeFile(row.local!, `second ${row.name}\n`);
        }
      }
      const edited = await ReviewSession.open(
        p4,
        { kind: "pending", change: edit },
        { server: server.p4port, root: cwd },
        signal(),
      );
      expect(edited.files.length).toBe(folders.length * WILDCARDS.length);
      for (const file of edited.files) {
        const diff = await edited.load(file.identity.key, signal());
        expect(diff.patch).toContain("-first ");
        expect(diff.patch).toContain("+second ");
      }
      // reconcile finds an offline edit to a wildcard path
      const offline = join(cwd, folders[0]!, "scan@y.txt");
      await stock(["edit", "-c", String(edit), `//depot/${encode(folders[0]!)}/scan%40y.txt`]);
      await stock(["revert", "-k", `//depot/${encode(folders[0]!)}/scan%40y.txt`]);
      await writeFile(offline, "offline\n");
      const offlineScan = await service.scan(
        ws,
        { kind: "recursive", directory: workspaceLiteral(client, folders[0]!) },
        "reconcile",
        signal(),
      );
      expect(offlineScan.rows.map((row) => [row.action, row.file.path])).toEqual([
        ["edit", `//depot/${encode(folders[0]!)}/scan%40y.txt`],
      ]);
      expect(
        (
          await service.apply(
            ws,
            service.choose(offlineScan, [offlineScan.rows[0]!.key], edit),
            false,
            signal(),
          )
        ).failed,
      ).toBe(false);
      for (const name of files(folders[1]!)) {
        const plan = await service.planFile(
          ws,
          workspaceLiteral(client, name),
          { kind: "revert" },
          signal(),
        );
        expect((await service.execute(ws, plan, true, signal())).failed).toBe(false);
      }
      expect((await p4.opened({ change: edit })).length).toBe(
        (folders.length - 1) * WILDCARDS.length + 1,
      );
      await p4.submit(edit);

      // sync: an exact wildcard file and a wildcard folder back to #1
      await stock(["sync", "-k", "//depot/...#1"]);
      const target: FileIdentity = workspaceLiteral(client, files(folders[2]!)[0]!);
      const exact = await workspaces.preview(
        client,
        {
          fileScope: await service.syncScope(
            ws,
            {
              key: target.key,
              name: "",
              kind: "file",
              identity: target,
              state: [],
            },
            signal(),
          ),
        },
        signal(),
      );
      expect(exact.files).toBe(1);
      expect((await workspaces.execute(exact, true, signal())).failed).toBe(0);
      expect(await readText(join(cwd, files(folders[2]!)[0]!))).toBe(
        `second ${files(folders[2]!)[0]!.slice(folders[2]!.length + 1)}\n`,
      );
      const syncFolder = folders[3] ?? folders[2]!;
      const folder = workspaceLiteral(client, syncFolder);
      const scoped = await workspaces.preview(
        client,
        {
          fileScope: await service.syncScope(
            ws,
            { key: folder.key, name: syncFolder, kind: "directory", identity: folder, state: [] },
            signal(),
          ),
        },
        signal(),
      );
      expect(scoped.files).toBe(folders[3] ? WILDCARDS.length : WILDCARDS.length - 1);
      expect((await workspaces.execute(scoped, true, signal())).failed).toBe(0);

      // history of a wildcard folder row (desktop history uses the row's identity)
      for (const name of [folders[0]!, folders[2]!])
        expect(
          await folderHistory(
            server,
            native,
            ws,
            root.rows.find((row) => row.name === name)!.identity,
          ),
        ).toEqual(["Wildcard edits", "Wildcard paths"]);

      // an exact literal scan, and clean, which expands * in a local path
      const extra = folders.map((folder) => `${folder}/extra#z.txt`);
      const extraUntracked = [
        ...extra,
        ...(process.platform === "win32" ? [] : [`${folders[0]}/extra*z.txt`]),
        `${folders[0]}/extraQQz.txt`,
      ];
      for (const name of extraUntracked) await writeFile(join(cwd, name), "untracked\n");
      const literalFolder = folders.at(-1)!;
      const literal = await service.scan(
        ws,
        { kind: "literal", file: workspaceLiteral(client, `${literalFolder}/extra#z.txt`) },
        "reconcile",
        signal(),
      );
      expect(literal.rows.map((row) => [row.action, row.file.path])).toEqual([
        ["add", `//depot/${encode(literalFolder)}/extra%23z.txt`],
      ]);
      if (process.platform !== "win32") {
        const starred = await service.scan(
          ws,
          { kind: "literal", file: workspaceLiteral(client, `${folders[0]}/extra*z.txt`) },
          "clean",
          signal(),
        );
        expect(starred.rows.map((row) => row.file.path)).toEqual([
          `//depot/${encode(folders[0]!)}/extra%2Az.txt`,
        ]);
        expect(() => service.choose(starred, [starred.rows[0]!.key], "default")).toThrow(
          "expands *",
        );
      }
      const sweep = await service.scan(
        ws,
        { kind: "recursive", directory: workspaceLiteral(client, folders[0]!) },
        "clean",
        signal(),
      );
      const hash = sweep.rows.find((row) => row.local.endsWith("extra#z.txt"))!;
      expect(
        (await service.apply(ws, service.choose(sweep, [hash.key], "default"), true, signal()))
          .failed,
      ).toBe(false);
      await expect(readFile(hash.local)).rejects.toHaveProperty("code", "ENOENT");
      const remainingUntracked = [
        ...(process.platform === "win32" ? [] : [`${folders[0]}/extra*z.txt`]),
        `${folders[0]}/extraQQz.txt`,
      ];
      for (const name of remainingUntracked)
        expect(await readFile(join(cwd, name), "utf8")).toBe("untracked\n");
    } finally {
      await p4?.close();
      await server.stop();
    }
  }, 60_000);
}

for (const native of [false, true]) {
  test(`${native ? "native" : "CLI"}: a non-UTF-8 depot path on a non-Unicode server through sync, edit, reconcile, add, revert and review`, async () => {
    const server = await LabServer.start();
    let p4: P4 | undefined;
    try {
      const client = "raw-paths",
        cwd = server.workspaceRoot(client),
        ws = { client, Root: cwd };
      await mkdir(join(cwd, "ascii"), { recursive: true });
      const raw = Buffer.concat([Buffer.from("//depot/raw-"), Buffer.from([0xff])]);
      // The local side stays ASCII: a macOS disk refuses invalid UTF-8 names.
      await server.p4(["client", "-i"], {
        client,
        stdin: Buffer.concat([
          Buffer.from(
            `Client: ${client}\n\nOwner: dev\n\nRoot: ${cwd}\n\nOptions: noallwrite noclobber nocompress unlocked nomodtime normdir\n\nView:\n\t//depot/ascii/... //${client}/ascii/...\n\t`,
          ),
          raw,
          Buffer.from(`/... //${client}/raw/...\n`),
        ]),
      });
      const settings = { port: server.p4port, client, cwd, user: "dev", env: server.env() };
      p4 = new P4(
        native
          ? openTestHost(settings)
          : new CliTransport({ ...settings, executable: server.toolchain.p4 }),
        { strict: true },
      );
      const service = new FileService(p4, "dev"),
        workspaces = new WorkspaceService(p4, "dev");
      await writeFile(join(cwd, "ascii", "base.txt"), "base\n");
      await server.p4(["add", "ascii/base.txt"], { client, cwd });
      await server.p4(["submit", "-d", "ASCII base"], { client, cwd });
      // A lazy copy needs no archive file under the invalid-UTF-8 depot name,
      // which the macOS lab depot cannot create.
      const rawFile = Buffer.concat([raw, Buffer.from("/base.txt")]);
      await p4.run("integrate", ["//depot/ascii/base.txt", rawFile]);
      await server.p4(["submit", "-d", "Raw lazy copy"], { client, cwd });
      await server.p4(["sync", `//${client}/raw/...#none`], { client, cwd });

      // sync the raw folder through the browser's scope
      const top = await service.browse(ws, "workspace", undefined, signal());
      const folder = top.rows.find((row) => row.name === "raw")!;
      const preview = await workspaces.preview(
        client,
        { fileScope: await service.syncScope(ws, folder, signal()) },
        signal(),
      );
      expect(preview.files).toBe(1);
      expect((await workspaces.execute(preview, true, signal())).failed).toBe(0);
      expect(await readText(join(cwd, "raw", "base.txt"))).toBe("base\n");
      const listing = await service.browse(ws, "workspace", folder.identity, signal());
      const row = listing.rows.find((item) => item.name === "base.txt")!;
      expect(row.state).toEqual(["synced"]);
      expect(sentBytes(row.identity)).toBe(rawFile.toString("hex"));
      expect(await folderHistory(server, native, ws, folder.identity)).toEqual(["Raw lazy copy"]);

      // edit, review and revert the raw file by its exact bytes
      const change = await p4.createChange("Raw edits");
      expect(
        (
          await service.execute(
            ws,
            await service.planFile(ws, row.identity, { kind: "edit", change }, signal()),
            false,
            signal(),
          )
        ).failed,
      ).toBe(false);
      await writeFile(join(cwd, "raw", "base.txt"), "edited\n");
      await writeFile(join(cwd, "raw", "planned.txt"), "planned\n");
      expect(
        (
          await service.execute(
            ws,
            await service.planFile(
              ws,
              workspaceLiteral(client, "raw/planned.txt"),
              { kind: "add", change },
              signal(),
            ),
            false,
            signal(),
          )
        ).failed,
      ).toBe(false);
      const opened = await p4.run("opened", ["-c", String(change)]);
      expect(opened.records.map((record) => sentBytes(fileIdentity(record))).sort()).toEqual(
        [rawFile, Buffer.concat([raw, Buffer.from("/planned.txt")])]
          .map((item) => item.toString("hex"))
          .sort(),
      );
      const review = await ReviewSession.open(
        p4,
        { kind: "pending", change },
        { server: server.p4port, root: cwd },
        signal(),
      );
      const patches = await Promise.all(
        review.files.map(async (file) => (await review.load(file.identity.key, signal())).patch),
      );
      expect(patches.join("\n")).toContain("-base");
      expect(patches.join("\n")).toContain("+edited");
      expect(patches.join("\n")).toContain("+planned");
      const revert = await service.planFile(ws, row.identity, { kind: "revert" }, signal());
      expect((await service.execute(ws, revert, true, signal())).failed).toBe(false);
      expect(await readText(join(cwd, "raw", "base.txt"))).toBe("base\n");

      // reconcile an offline edit and an untracked file under the raw folder
      await chmod(join(cwd, "raw", "base.txt"), 0o644);
      await writeFile(join(cwd, "raw", "base.txt"), "offline\n");
      await writeFile(join(cwd, "raw", "scanned.txt"), "scanned\n");
      const scan = await service.scan(
        ws,
        { kind: "recursive", directory: folder.identity },
        "reconcile",
        signal(),
      );
      expect(scan.rows.map((item) => [item.action, sentBytes(item.file)]).sort()).toEqual(
        [
          ["add", Buffer.concat([raw, Buffer.from("/scanned.txt")]).toString("hex")],
          ["edit", rawFile.toString("hex")],
        ].sort(),
      );
      expect(
        (
          await service.apply(
            ws,
            service.choose(
              scan,
              scan.rows.map((item) => item.key),
              change,
            ),
            false,
            signal(),
          )
        ).failed,
      ).toBe(false);
      expect((await p4.run("opened", ["-c", String(change)])).records.length).toBe(3);
    } finally {
      await p4?.close();
      await server.stop();
    }
  }, 60_000);
}
