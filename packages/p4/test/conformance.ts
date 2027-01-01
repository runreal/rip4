// Transport conformance suite. Every transport (stock CLI, in-process P4API,
// anything later) must pass the same typed-command checks against the same
// seeded reference p4d. Schemas run in strict mode here, so a field the server
// sends that the schema does not declare fails the test.
import { writeFile } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, test } from "vite-plus/test";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LabServer, seed, type Seeded } from "@rip4/testkit";
import {
  P4,
  PROG_VERSION,
  changeFiles,
  deleteChange,
  editChange,
  openedWithIdentity,
  openedWithMappings,
  collect,
  addFiles,
  editFiles,
  fileFacts,
  fileIdentity,
  fileSizes,
  scanFiles,
  P4CommandError,
  P4SizeLimitError,
  systemCodePage,
  rawBytes,
  saveWorkspace,
  clientFields,
  diff2,
  dirs,
  have,
  ignores,
  printPair,
  property,
  streams,
  switchStream,
  syncArgs,
  syncEvents,
  syncQuiet,
  where,
  workspaceSpec,
  type ConnectionSettings,
  type Transport,
} from "../src/index.ts";

export type TransportFactory = (
  server: LabServer,
  settings: ConnectionSettings,
) => Transport | Promise<Transport>;

export function transportConformance(name: string, factory: TransportFactory): void {
  describe(`transport conformance: ${name}`, () => {
    let server: LabServer;
    let seeded: Seeded;
    let p4: P4;

    beforeAll(async () => {
      server = await LabServer.start();
      seeded = await seed(server);
      const env = { ...server.env(), P4IGNORE: ".rip4ignore" };
      const transport = await factory(server, {
        port: server.p4port,
        user: "dev",
        client: "dev-main",
        cwd: server.workspaceRoot("dev-main"),
        env,
      });
      p4 = new P4(transport, { strict: true });
    }, 30_000);

    afterAll(async () => {
      await p4?.close();
      await server?.stop();
    });

    test("info reports the pinned server and the bound workspace", async () => {
      const info = await p4.info();
      expect(info.serverVersion).toContain("P4D/");
      expect(info.serverVersion).toContain(`/${server.toolchain.release}`);
      if (process.platform === "linux") {
        expect(typeof info.memoryManager).toBe("string");
        expect(typeof info.transportInfo).toBe("string");
      }
      expect(info.userName).toBe("dev");
      expect(info.clientName).toBe("dev-main");
      expect(info.clientRoot).toBe(server.workspaceRoot("dev-main"));
      expect(typeof info.tzoffset).toBe("number");
    });

    test("clients lists a user's workspaces", async () => {
      const clients = await p4.clients({ user: "dev" });
      expect(clients.map((client) => client.client).sort()).toEqual(["dev-feature", "dev-main"]);
      expect(clients[0]!.Update).toBeInstanceOf(Date);
      expect(clients[0]!.Options).toContain("noallwrite");
    });

    test("client spec collects the view into a list", async () => {
      const spec = await p4.clientSpec("dev-main");
      expect(spec.Client).toBe("dev-main");
      expect(spec.View).toEqual([{ View: "//depot/... //dev-main/..." }]);
    });

    test("pending changes carry status and the shelved flag", async () => {
      const pending = await p4.changes({ status: "pending", user: "dev" });
      expect(pending.map((change) => change.change).sort()).toEqual(
        [seeded.pending, seeded.shelved].sort(),
      );
      const byNumber = new Map(pending.map((change) => [change.change, change]));
      expect(byNumber.get(seeded.shelved)!.shelved).toBe(true);
      expect(byNumber.get(seeded.pending)!.shelved).toBe(false);
      expect(byNumber.get(seeded.pending)!.desc).toBe("WIP: shout the greeting\n");
    });

    test("describe lists the files of submitted and shelved changes", async () => {
      const submitted = await p4.describe(seeded.submitted[1]!);
      expect(submitted.status).toBe("submitted");
      expect(submitted.files).toEqual([
        expect.objectContaining({
          depotFile: "//depot/src/app.ts",
          action: "edit",
          rev: 2,
          type: "text",
        }),
      ]);
      const shelved = await p4.describe(seeded.shelved, { shelved: true });
      expect(shelved.files.map((file) => file.depotFile)).toEqual(["//depot/assets/logo.bin"]);
    });

    test("opened distinguishes numbered and default changelists", async () => {
      const opened = await p4.opened();
      const summary = opened
        .map((file) => `${file.depotFile} ${file.action} ${file.change}`)
        .sort();
      expect(summary).toEqual([
        "//depot/README.md edit default",
        `//depot/src/shout.ts add ${seeded.pending}`,
        `//depot/src/util.ts edit ${seeded.pending}`,
      ]);
      expect(opened.find((file) => file.action === "add")!.haveRev).toBe("none");
      const everyone = await p4.opened({ allClients: true });
      expect(everyone.some((file) => file.user === "alice")).toBe(true);
    });

    test("fstat exposes other users' opens as a list", async () => {
      const stats = await p4.fstat(["//depot/src/..."]);
      const app = stats.find((stat) => stat.depotFile === "//depot/src/app.ts")!;
      expect(app.headRev).toBe(2);
      expect(app.others).toEqual([
        { otherOpen: "alice@alice-main", otherAction: "edit", otherChange: seeded.alicePending },
      ]);
    });

    test("sync preview reports pending updates for a stale workspace", async () => {
      const stale = p4.with({ client: "dev-feature", cwd: server.workspaceRoot("dev-feature") });
      const preview = await stale.sync([], { preview: true });
      expect(preview.map((file) => `${file.depotFile}#${file.rev} ${file.action}`)).toEqual([
        "//depot/src/app.ts#2 updated",
      ]);
      const upToDate = await p4.run("sync", ["-n"]);
      expect(upToDate.records).toEqual([]);
      expect(upToDate.warnings.map((warning) => warning.text)).toEqual(["File(s) up-to-date."]);
    });

    test("print stops above its size limit", async () => {
      const file = "//depot/assets/logo.bin#1";
      expect((await p4.print([file], { maxBytes: 4096 }))[0]!.content).toHaveLength(4096);
      const error = await p4.print([file], { maxBytes: 4095 }).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(P4SizeLimitError);
      expect(error).toMatchObject({ path: "//depot/assets/logo.bin", maxBytes: 4095 });
      // The limit is for the whole command.
      await expect(p4.print([file, file], { maxBytes: 4096 })).rejects.toThrow(P4SizeLimitError);
      expect((await p4.info()).userName).toBe("dev");
      await expect(p4.print(["//nowhere/a.txt"], { maxBytes: 1 })).rejects.toThrow(P4CommandError);
    });

    test("the server logs rip4, or the program that the settings name", async () => {
      await p4.run("counters");
      await p4.with({ program: "lab-app", programVersion: "7.8" }).run("counters");
      const log = readFileSync(join(server.base, "p4d.log"), "utf8");
      const programs = [...log.matchAll(/\[([^\]]*)\] 'user-counters/g)].map(([, name]) => name);
      expect(programs).toEqual([`rip4/${PROG_VERSION}`, "lab-app/7.8"]);
    });

    test("a server that is not there is a connection error", async () => {
      const error = await p4
        .with({ port: "127.0.0.1:1" })
        .info()
        .catch((caught: unknown) => caught);
      // By name: a transport of another package throws the class of the built package.
      expect(error).toMatchObject({ name: "P4ConnectionError", during: "connect" });
    });

    test("print returns exact bytes for text, binary and shelved revisions", async () => {
      const [have] = await p4.print(["//depot/src/util.ts#have"]);
      expect(new TextDecoder().decode(have!.content)).toBe(
        "export const greet = (name: string) => `hello ${name}`;\n",
      );
      const [binary] = await p4.print(["//depot/assets/logo.bin#1"]);
      expect(binary!.content).toEqual(new Uint8Array(4096).map((_, i) => (i * 31) & 0xff));
      const [shelved] = await p4.print([`//depot/assets/logo.bin@=${seeded.shelved}`]);
      expect(shelved!.content).toEqual(new Uint8Array(4096).map((_, i) => (i * 17) & 0xff));
    });

    test("typed streams match the collected calls and can be stopped early", async () => {
      const paths = ["//depot/src/..."];
      expect(await collect(p4.fstatStream(paths))).toEqual(await p4.fstat(paths));
      expect(await collect(p4.changesStream({ status: "pending" }))).toEqual(
        await p4.changes({ status: "pending" }),
      );
      expect(await collect(p4.filesStream(paths))).toEqual(await p4.files(paths));
      const bound = p4.with({ client: "dev-feature", cwd: server.workspaceRoot("dev-feature") });
      expect(await collect(bound.syncStream([], { preview: true }))).toEqual(
        await bound.sync([], { preview: true }),
      );
      for await (const file of p4.filesStream(paths)) {
        expect(file.depotFile.startsWith("//depot/src/")).toBe(true);
        break;
      }
      expect((await p4.info()).userName).toBe("dev");
    });

    test("abort after the first record does not yield additional records", async () => {
      const controller = new AbortController();
      const stream = p4
        .fstatStream(["//depot/..."], { signal: controller.signal })
        [Symbol.asyncIterator]();
      const first = await stream.next();
      expect(first.done).toBe(false);
      controller.abort();
      await expect(stream.next()).rejects.toMatchObject({ name: "AbortError" });
    });

    test("an already aborted command does not start", async () => {
      await expect(p4.run("info", [], { signal: AbortSignal.abort() })).rejects.toMatchObject({
        name: "AbortError",
      });
    });

    test("failures raise P4CommandError with the server's message", async () => {
      const failure = await p4.describe(999_999).catch((error) => error);
      expect(failure).toBeInstanceOf(P4CommandError);
      const message = (failure as P4CommandError).messages[0]!;
      expect(message.text).toContain("999999");
      if (p4.transport.persistent) expect(message.id).toBeGreaterThan(0);
      else expect(message.id).toBeUndefined();
    });

    test("write path: create change, edit, submit, then revert a second edit", async () => {
      const change = await p4.createChange("Conformance: tweak app");
      expect(change).toBeGreaterThan(seeded.alicePending);
      const [opened] = await p4.edit(["//depot/assets/logo.bin"], { change });
      expect(opened!.action).toBe("edit");
      const local = join(server.workspaceRoot("dev-main"), "assets/logo.bin");
      await writeFile(local, new Uint8Array([1, 2, 3]));
      const spec = await p4.changeSpec(change);
      expect(spec.Files).toEqual([{ Files: "//depot/assets/logo.bin" }]);
      const submitted = await p4.submit(change);
      const described = await p4.describe(submitted);
      expect(described.status).toBe("submitted");
      expect(described.files[0]!.fileSize).toBe(3);

      await p4.edit(["//depot/assets/logo.bin"]);
      const [reverted] = await p4.revert(["//depot/assets/logo.bin"]);
      expect(reverted!.action).toBe("reverted");
      expect(readFileSync(local)).toEqual(Buffer.from([1, 2, 3]));
    });
    test("retains original path bytes from a non-Unicode depot", async () => {
      const client = "raw-fixture";
      const root = server.workspaceRoot(client);
      mkdirSync(root, { recursive: true });
      const depotFile = Buffer.concat([
        Buffer.from("//depot/byte-"),
        Buffer.from([0xff]),
        Buffer.from(".bin"),
      ]);
      // Map an invalid-UTF-8 depot path to an ASCII local name. This does not
      // rely on the host filesystem supporting invalid UTF-8 filenames.
      const spec = Buffer.concat([
        Buffer.from(`Client: ${client}\n\nOwner: dev\n\nRoot: ${root}\n\nView:\n\t`),
        depotFile,
        Buffer.from(` //${client}/fixture.bin\n`),
      ]);
      await server.p4(["client", "-i"], { client, stdin: spec });
      writeFileSync(join(root, "fixture.bin"), "fixture");
      await server.p4(["add", "-t", "binary", "fixture.bin"], { client, cwd: root });
      const bound = p4.with({ client, cwd: root });
      const { records } = await bound.run("opened", []);
      const roundTrip = await bound.run("opened", [depotFile]);
      const page = systemCodePage()?.decode(depotFile);
      for (const record of [records[0]!, roundTrip.records[0]!]) {
        expect(record.depotFile).toBe(page ?? "//depot/byte-�.bin");
        expect(rawBytes(record, "depotFile")).toEqual(page ? undefined : new Uint8Array(depotFile));
      }
      const [file] = await openedWithIdentity(bound);
      const change = await bound.createChange("Raw path identity");
      const move = await collect(
        changeFiles(bound, { kind: "move", target: change }, [file!.identity]),
      );
      expect(move).toContainEqual(
        expect.objectContaining({ kind: "file", identity: file!.identity }),
      );
      expect((await openedWithIdentity(bound, { change }))[0]?.identity).toEqual(file!.identity);
    });

    // Needs a system code page with these letters, as Western European Windows has.
    test.runIf(systemCodePage()?.encode("öé"))(
      "Windows names keep their letters on a non-Unicode server",
      async () => {
        const client = "büro-fixture";
        const root = join(server.workspaceRoot(client), "Büro");
        mkdirSync(root, { recursive: true });
        await p4.run("client", ["-i"], {
          input: {
            Client: client,
            Owner: "dev",
            Root: root,
            View0: `//depot/ansi/... //${client}/...`,
          },
        });
        const bound = p4.with({ client, cwd: root });
        const local = join(root, "Größe é.txt");
        writeFileSync(local, "one\n");
        await bound.run("job", ["-i"], {
          input: { Job: "café", Status: "open", User: "dev", Description: "work" },
        });
        const [job] = (await bound.run("job", ["-o", "café"])).records;
        expect(job).toMatchObject({ Job: "café", Description: "work\n" });
        const change = await bound.createChange("Prüfung");
        expect((await bound.run("change", ["-o", String(change)])).records[0]!.Client).toBe(client);
        const spec = await workspaceSpec(bound, client);
        await saveWorkspace(bound, { ...spec, description: "Büro 東京" }, spec);
        expect((await workspaceSpec(bound, client)).fields.Description).toContain("Büro 東京");
        await bound.run("add", ["-c", String(change), local]);
        const depotFile = "//depot/ansi/Größe é.txt";
        // Stock p4 sees the same single-byte name.
        const stock = await server.p4(["-ztag", "opened"], { client, cwd: root });
        expect(stock.stdout).not.toContain("Ã");
        const [opened] = await openedWithIdentity(bound, { change });
        expect(opened!.identity).toEqual({ path: depotFile, key: `text:${depotFile}` });
        const [mapped] = await openedWithMappings(bound, change);
        expect(mapped!.clientFile).toBe(local);
        expect((await bound.run("fstat", [local])).records[0]!.clientFile).toBe(local);
        await editChange(bound, change, "Prüfung 東京");
        expect((await bound.changeSpec(change)).Files).toEqual([{ Files: depotFile }]);
        const submitted = await bound.submit(change);
        const described = await bound.describe(submitted);
        expect(described.desc).toContain("Prüfung 東京");
        expect(described.files[0]!.depotFile).toBe(depotFile);

        // A name another system added as UTF-8 has its code page spelling on disk.
        const foreign = Buffer.from("//depot/ansi/ö.txt");
        await bound.run("copy", ["-v", depotFile, foreign]);
        const [copied] = await openedWithIdentity(bound);
        expect(copied!.identity.path).toBe("//depot/ansi/Ã¶.txt");
        const again = await bound.run("opened", [copied!.identity.path]);
        expect(again.records[0]!.depotFile).toBe(copied!.identity.path);
        const missing = `${copied!.identity.path}x`;
        const { warnings } = await bound.run("fstat", [missing]);
        expect(warnings.map(({ text }) => text).join()).toContain(missing);
        await bound.run("revert", ["//depot/ansi/..."]);

        if (!bound.transport.persistent) return;
        // The bytes of this name are valid UTF-8 for another one.
        const merged = join(root, "Ã¶.txt");
        const save = async (text: string, submit = true) => {
          await writeFile(merged, text);
          if (submit) await bound.run("submit", ["-d", "merge", merged]);
        };
        await bound.run("add", [merged]);
        await save("base\n");
        await bound.run("edit", [merged]);
        await save("theirs\n");
        await bound.run("sync", [`${merged}#1`]);
        await bound.run("edit", [merged]);
        await save("yours\n", false);
        await bound.run("sync", [merged]);
        const files: string[] = [];
        await bound.run("resolve", [merged], {
          onMerge: ({ yours }) => {
            files.push(yours);
            return "skip";
          },
        });
        expect(files).toEqual([merged]);
        await bound.run("revert", [merged]);
      },
    );

    test("reads UTF-8 depot paths against a Unicode-mode p4d", async () => {
      const unicode = await LabServer.start({ unicode: true });
      try {
        const client = "unicode-fixture";
        const cwd = unicode.workspaceRoot(client);
        mkdirSync(cwd, { recursive: true });
        await unicode.p4(["client", "-i"], {
          client,
          stdin: `Client: ${client}\n\nOwner: dev\n\nRoot: ${cwd}\n\nView:\n\t//depot/... //${client}/...\n`,
        });
        const depotFile = "//depot/東京.bin";
        writeFileSync(join(cwd, "東京.bin"), "fixture");
        // Pass the UTF-8 filename via `-x -` so Windows p4.exe (ANSI argv) does not mangle it to `??.bin`.
        await unicode.p4(["-x", "-", "add", "-t", "binary"], {
          client,
          cwd,
          stdin: "東京.bin\n",
        });
        const transport = await factory(unicode, {
          port: unicode.p4port,
          user: "dev",
          client,
          cwd,
          charset: "utf8",
          env: unicode.env(),
        });
        const typed = new P4(transport, { strict: true });
        try {
          expect((await typed.opened())[0]!.depotFile).toBe(depotFile);
          const { records } = await typed.run("opened", []);
          expect(rawBytes(records[0]!, "depotFile")).toBeUndefined();
          // The name also works as an argument, which Windows' p4.exe cannot take directly.
          const [found] = await typed.opened({ paths: [depotFile] });
          expect(found!.depotFile).toBe(depotFile);
          if (process.platform === "win32") {
            // P4 finds the charset itself, and then takes its settings as UTF-8 too.
            const folder = join(cwd, "Büro");
            mkdirSync(folder, { recursive: true });
            const { P4CHARSET: _utf8, ...plain } = unicode.env();
            writeFileSync(join(folder, ".p4inherit"), "P4CHARSET=utf8\n");
            // p4.exe takes its own options in the code page.
            const user = name === "stock p4 CLI (-G)" ? "dev" : "büro";
            for (const extra of [{ P4CHARSET: "utf8" }, { P4CONFIG: ".p4inherit" }]) {
              const inherited = new P4(
                await factory(unicode, {
                  port: unicode.p4port,
                  user,
                  client,
                  cwd: folder,
                  env: { ...plain, ...extra },
                }),
              );
              try {
                const { records } = await inherited.run("info", []);
                if ("P4CHARSET" in extra || name === "stock p4 CLI (-G)") {
                  expect(records[0]!.userName).toBe(user);
                  expect(records[0]!.clientCwd!.toLowerCase()).toBe(folder.toLowerCase());
                  const [found] = await inherited.opened({ allClients: true, paths: [depotFile] });
                  expect(found?.depotFile).toBe(depotFile);
                } else expect(records[0]!.clientCwd).toBeDefined();
              } finally {
                await inherited.close();
              }
            }
          }
          // Without the setting, the name is not taken for the system's code page.
          writeFileSync(join(cwd, ".p4charset"), "P4CHARSET=utf8\n");
          const { P4CHARSET: _charset, ...env } = unicode.env();
          const settings = { port: unicode.p4port, user: "dev", client, cwd };
          for (const [extra, expected] of [
            [{ P4CONFIG: ".p4charset" }, depotFile],
            [{}, undefined],
          ] as const) {
            const other = new P4(
              await factory(unicode, { ...settings, env: { ...env, ...extra } }),
            );
            try {
              const { records } = await other.run("opened", []);
              const record = records[0];
              // P4 may lose letters here, but none may turn into another one.
              if (record && record.depotFile !== depotFile)
                expect(record.depotFile).toMatch(/^[ -~\ufffd]+$/);
              if (expected && name === "stock p4 CLI (-G)")
                expect(record?.depotFile).toBe(expected);
            } finally {
              await other.close();
            }
          }
        } finally {
          await typed.close();
        }
      } finally {
        await unicode.stop();
      }
    }, 30_000);
    test("changelist mutations agree with stock p4, with live pending and shelf state", async () => {
      const client = "dev-main",
        cwd = server.workspaceRoot(client);
      const stock = (args: string[]) => server.p4(args, { client, cwd });
      const change = await p4.createChange("Slice 05 temporary");
      await editChange(p4, change, "Slice 05 revised");
      expect((await stock(["changes", "-s", "pending", "-l"])).stdout).toContain(
        "Slice 05 revised",
      );

      const read = async () =>
        (await openedWithIdentity(p4)).find((item) => item.depotFile === "//depot/README.md")!;
      const identity = (await read()).identity;
      const apply = async (operation: Parameters<typeof changeFiles>[1]) =>
        collect(changeFiles(p4, operation, [identity]));
      const original = readFileSync(join(cwd, "README.md"));
      try {
        expect(await apply({ kind: "move", target: change })).toContainEqual(
          expect.objectContaining({ kind: "file" }),
        );
        expect((await stock(["opened", "-c", String(change)])).stdout).toContain(identity.path);
        await expect(deleteChange(p4, change)).rejects.toThrow("empty");
        await apply({ kind: "type", type: "binary+F" });
        expect((await read()).type).toBe("binary+F");
        expect(await apply({ kind: "lock", change })).toContainEqual(
          expect.objectContaining({ kind: "file" }),
        );
        expect((await stock(["opened", "-c", String(change)])).stdout).toContain("*locked*");
        await apply({ kind: "unlock", change });
        expect((await stock(["opened", "-c", String(change)])).stdout).not.toContain("*locked*");
        writeFileSync(join(cwd, "README.md"), "slice05 modified\n");
        await apply({ kind: "revert", change, unchanged: true });
        expect((await read()).change).toBe(change);
        expect(await apply({ kind: "shelve", change })).toContainEqual(
          expect.objectContaining({ kind: "file" }),
        );
        expect((await stock(["describe", "-S", "-s", String(change)])).stdout).toContain(
          identity.path,
        );
        await apply({ kind: "revert", change });
        expect(await read()).toBeUndefined();
        expect(await apply({ kind: "unshelve", change, target: "default" })).toContainEqual(
          expect.objectContaining({ kind: "file" }),
        );
        expect((await stock(["opened", "-c", "default"])).stdout).toContain(identity.path);
        expect(readFileSync(join(cwd, "README.md"), "utf8")).toBe("slice05 modified\n");
        await apply({ kind: "delete-shelf", change });
        expect(
          (await server.p4(["describe", "-S", "-s", String(change)], { client, cwd, check: false }))
            .stdout,
        ).not.toContain(identity.path);
        await deleteChange(p4, change);
        expect((await stock(["changes", "-s", "pending"])).stdout).not.toContain(
          `Change ${change} `,
        );
      } finally {
        if (!(await read())) await stock(["edit", identity.path]);
        writeFileSync(join(cwd, "README.md"), original);
      }
    });

    test("print reads a file that a shelf adds, which has no revision yet", async () => {
      const dev = { client: "dev-main", cwd: server.workspaceRoot("dev-main") };
      const path = "//depot/shelved-add.txt";
      const change = await p4.createChange("Shelved add");
      writeFileSync(join(dev.cwd, "shelved-add.txt"), "new\n");
      await server.p4(["add", "-c", String(change), path], dev);
      await server.p4(["shelve", "-c", String(change)], dev);
      const [added] = await p4.print([`${path}@=${change}`]);
      expect(added).toMatchObject({ depotFile: path, rev: "none", change, action: "add" });
      expect(new TextDecoder().decode(added!.content)).toBe("new\n");
      await server.p4(["shelve", "-d", "-c", String(change)], dev);
      await server.p4(["revert", "-w", path], dev);
      await server.p4(["change", "-d", String(change)], dev);
    });

    test("an exclusive unshelve refusal is not counted as a success", async () => {
      const dev = { client: "dev-main", cwd: server.workspaceRoot("dev-main") };
      const alice = {
        user: "alice",
        client: "alice-main",
        cwd: server.workspaceRoot("alice-main"),
      };
      const path = "//depot/slice05-exclusive.bin";
      const fixture = await p4.createChange("Exclusive fixture");
      writeFileSync(join(dev.cwd, "slice05-exclusive.bin"), Uint8Array.of(1, 2, 3));
      await server.p4(["add", "-t", "binary+l", "-c", String(fixture), path], dev);
      await p4.submit(fixture);
      const shelf = await p4.createChange("Exclusive shelf");
      await server.p4(["edit", "-c", String(shelf), path], dev);
      const second = "//depot/assets/logo.bin";
      await server.p4(["edit", "-c", String(shelf), second], dev);
      const files = (await openedWithIdentity(p4, { change: shelf })).map((item) => item.identity);
      const exclusive = files.find((item) => item.path === path)!;
      await collect(changeFiles(p4, { kind: "shelve", change: shelf }, files));
      await collect(changeFiles(p4, { kind: "revert", change: shelf }, files));
      await server.p4(["sync", path], alice);
      await server.p4(["edit", path], alice);
      const stock = await server.p4(["unshelve", "-s", String(shelf), "-c", "default", path], {
        ...dev,
        check: false,
      });
      const result = await collect(
        changeFiles(p4, { kind: "unshelve", change: shelf, target: "default" }, files),
      );
      expect(stock.exitCode).toBe(0);
      expect(result).toContainEqual(
        expect.objectContaining({
          kind: "diagnostic",
          failed: true,
          identity: exclusive,
          message: expect.objectContaining({ severity: 2, generic: 0 }),
        }),
      );
      expect(result).toContainEqual(
        expect.objectContaining({
          kind: "file",
          identity: expect.objectContaining({ path: second }),
        }),
      );
      const opened = await server.p4(["opened", "-c", "default"], dev);
      expect(opened.stdout).toContain(second);
      expect(opened.stdout).not.toContain(path);
    });

    test("typed file actions, sizes, filtered fstat, ignore and exclusive edit agree with stock", async () => {
      const dev = { client: "dev-main", cwd: server.workspaceRoot("dev-main") };
      const alice = {
        user: "alice",
        client: "alice-main",
        cwd: server.workspaceRoot("alice-main"),
      };
      const stock = (args: string[]) => server.p4(args, dev);
      const local = (name: string) => join(dev.cwd, name);
      const id = (name: string) => fileIdentity({ depotFile: "//depot/" + name });
      const file = id("l08/asset.asset"),
        moved = id("l08/moved.asset");
      mkdirSync(local("l08"));
      writeFileSync(local(".rip4ignore"), "*.noise\n.rip4ignore\n");
      writeFileSync(local("l08/asset.asset"), Uint8Array.of(1, 2, 3, 0));
      writeFileSync(local("l08/test.noise"), "ignored");
      await server.p4(["typemap", "-i"], {
        ...dev,
        stdin: "TypeMap:\n\tbinary+l //depot/....asset\n",
      });
      const shallow = { kind: "children" as const, directory: id("l08") };
      const status = await collect(scanFiles(p4, "status", [shallow]));
      expect(
        status.filter((event) => event.kind === "file").map((event) => event.row.file.path),
      ).toEqual([file.path]);
      const change = await p4.createChange("Files conformance");
      const added = await collect(
        addFiles(p4, { change }, [{ kind: "local", path: local("l08/asset.asset") }]),
      );
      expect(added).toContainEqual(
        expect.objectContaining({
          kind: "file",
          row: expect.objectContaining({ type: "binary+l" }),
        }),
      );
      expect((await stock(["opened", "-c", String(change)])).stdout).toContain("(binary+l)");
      await p4.submit(change);
      expect((await fileSizes(p4, [file]))[0]?.bytes).toBe(4);
      expect(
        (await collect(fileFacts(p4, shallow, { mapped: true, filter: "headType=binary+l" })))[0]
          ?.head,
      ).toBe(1);
      const sparse = await collect(
        fileFacts(p4, { kind: "literal", file }, { fields: ["headRev"] }),
      );
      expect(sparse[0]?.head).toBe(1);
      expect(Object.keys(sparse[0]!.raw).sort()).toEqual(["depotFile", "headRev"]);
      await server.p4(["sync", file.path], alice);
      await server.p4(["edit", file.path], alice);
      try {
        const denied = await collect(editFiles(p4, { kind: "edit", change: "default" }, [file]));
        expect(denied).toContainEqual(
          expect.objectContaining({ kind: "diagnostic", failed: true }),
        );
        expect((await p4.opened()).some((item) => item.depotFile === file.path)).toBe(false);
      } finally {
        await server.p4(["revert", file.path], alice);
      }
      const pending = await p4.createChange("Move file conformance");
      await collect(editFiles(p4, { kind: "edit", change: pending }, [file]));
      await collect(editFiles(p4, { kind: "move", change: pending, destination: moved }, [file]));
      expect((await stock(["opened", "-c", String(pending)])).stdout).toContain("move/add");
      await stock(["revert", "-c", String(pending), file.path, moved.path]);
      const removed = await collect(editFiles(p4, { kind: "delete", change: pending }, [file]));
      expect(removed).toContainEqual(
        expect.objectContaining({
          kind: "file",
          row: expect.objectContaining({ action: "delete" }),
        }),
      );
      expect((await stock(["opened", "-c", String(pending)])).stdout).toContain(" - delete ");
      await stock(["revert", "-c", String(pending), file.path]);
      writeFileSync(local("l08/extra.txt"), "clean fixture");
      const clean = await collect(scanFiles(p4, "clean", [shallow], { preview: true }));
      expect(
        clean.filter((event) => event.kind === "file").map((event) => event.row.file.path),
      ).toEqual(["//depot/l08/extra.txt"]);
      expect(() =>
        scanFiles(p4, "clean", [{ kind: "literal", file: id("l08/extra.txt") }]),
      ).toThrow("local path");
      await collect(scanFiles(p4, "clean", [{ kind: "local", path: local("l08/extra.txt") }]));
      expect(() => readFileSync(local("l08/extra.txt"))).toThrow();
      expect(readFileSync(local("l08/test.noise"), "utf8")).toBe("ignored");
    });

    test("workspace queries parse under their observed schemas", async () => {
      const fields = await clientFields(p4);
      expect(fields.find((field) => field.name === "Client")).toMatchObject({ required: true });
      expect(fields.find((field) => field.name === "LineEnd")?.values).toContain("unix");
      const template = await workspaceSpec(p4, "conf-template", "dev-main");
      expect(template.view).toEqual(["//depot/... //conf-template/..."]);
      expect(typeof template.fields.Host).toBe("string");

      const root = server.workspaceRoot("conf-narrow");
      await server.p4(["client", "-i"], {
        stdin: `Client: conf-narrow\nOwner: dev\nRoot: ${root}\nView:\n\t//depot/... //conf-narrow/...\n\t-//depot/src/util.ts //conf-narrow/src/util.ts\n`,
      });
      const narrow = p4.with({ client: "conf-narrow", cwd: server.base });
      const mapped = await where(narrow, ["//depot/src/util.ts", "//depot/README.md"]);
      expect(mapped.map((row) => [row.depotFile, row.excluded])).toEqual([
        ["//depot/src/util.ts", true],
        ["//depot/README.md", false],
      ]);
      expect(mapped[1]!.path).toBe(join(root, "README.md"));

      const synced = await have(p4, ["//depot/src/..."]);
      expect(synced.map((row) => `${row.depotFile}#${row.rev}`)).toEqual([
        "//depot/src/app.ts#2",
        "//depot/src/util.ts#1",
      ]);
      expect(synced[0]!.syncTime).toBeInstanceOf(Date);
      expect((await dirs(p4, ["//depot/*"])).map((row) => row.dir)).toEqual(
        expect.arrayContaining(["//depot/assets", "//depot/src"]),
      );
      const preview = await collect(syncEvents(narrow, ["//depot/src/..."], { preview: true }));
      expect(preview.flatMap((row) => (row.kind === "file" ? [row.file.depotFile] : []))).toEqual(
        expect.arrayContaining(["//depot/src/app.ts"]),
      );
      // Quiet: totals in place of the files, one record for each path that has something to do.
      const parallel = { threads: 2, batch: 1, min: 1, minSize: 1 };
      const both = ["//depot/src/...", "//depot/README.md"];
      await server.p4(["configure", "set", "net.parallel.max=2"]);
      try {
        expect(await syncQuiet(narrow, both, { populate: true, parallel })).toEqual({
          files: 2,
          bytes: 116,
          failures: 0,
        });
        expect(await have(narrow, ["//conf-narrow/..."]).catch(() => [])).toEqual([]);
        const notices: string[] = [];
        chmodSync(join(root, "README.md"), 0o644);
        const blocked = await syncQuiet(narrow, both, {
          parallel,
          onNotice: (notice) => notices.push(`${notice.reason} ${notice.path}`),
        });
        expect(blocked.failures).toBe(1);
        expect(notices).toEqual([`clobber ${join(root, "README.md")}`]);
        expect((await syncQuiet(narrow, both, { force: true, parallel: false })).failures).toBe(0);
        expect(await syncQuiet(narrow, both)).toEqual({ files: 0, bytes: 0, failures: 0 });
      } finally {
        await server.p4(["configure", "unset", "net.parallel.max"]);
      }
      expect(syncArgs(["a"], { parallel: { threads: 4, batchSize: 9, minSize: 7 } })).toEqual([
        "--parallel=threads=4,batchsize=9,minsize=7",
        "a",
      ]);
      expect(() => syncArgs([], { parallel: { threads: 0 } })).toThrow(/threads/);
      expect(() => syncArgs([], { parallel: {} as never })).toThrow(/threads/);
      expect(() => syncArgs([], { parallel: { threads: 2, batch: 2 ** 31 } })).toThrow(/batch/);
      expect(() => syncArgs([], { populate: true, force: true })).toThrow(/Populate/);
      await server.p4(["client", "-d", "conf-narrow"]);

      await server.p4(["depot", "-i"], {
        stdin:
          "Depot: confstreams\nOwner: dev\nType: stream\nStreamDepth: 1\nMap: confstreams/...\n",
      });
      for (const [name, parent, type, view] of [
        ["main", "none", "mainline", "inherit"],
        ["rel", "//confstreams/main", "release", "noinherit"],
      ])
        await server.p4(["stream", "-i"], {
          stdin: `Stream: //confstreams/${name}\nOwner: dev\nName: ${name}\nParent: ${parent}\nType: ${type}\nParentView: ${view}\nPaths:\n\tshare ...\n`,
        });
      const listed = await streams(p4, { path: "//confstreams/..." });
      expect(listed.map((row) => [row.path, row.type, row.parent])).toEqual([
        ["//confstreams/main", "mainline", undefined],
        ["//confstreams/rel", "release", "//confstreams/main"],
      ]);
      expect(listed[0]!.record.Update).toBeInstanceOf(Date);
      await server.p4(["client", "-i"], {
        stdin: `Client: conf-stream\nOwner: dev\nRoot: ${server.workspaceRoot("conf-stream")}\nStream: //confstreams/main\n`,
      });
      const bound = await workspaceSpec(p4, "conf-stream");
      expect(bound.stream).toBe("//confstreams/main");
      expect(bound.view).toEqual(["//confstreams/main/... //conf-stream/..."]);

      // Give main a file; rel branches from it at its (empty) state.
      const streamRoot = server.workspaceRoot("conf-stream");
      mkdirSync(streamRoot, { recursive: true });
      writeFileSync(join(streamRoot, "only-main.txt"), "main\n");
      const stock = { client: "conf-stream", cwd: streamRoot };
      // A connection of its own: p4d 2026.1/3141402 reads the depot list once per
      // connection, so one opened before the depot was made finds no file in it.
      const streamed = new P4(
        await factory(server, {
          port: server.p4port,
          user: "dev",
          client: "conf-stream",
          cwd: streamRoot,
          env: server.env(),
        }),
        { strict: true },
      );
      await server.p4(["add", "only-main.txt"], stock);
      await expect(switchStream(streamed, "//confstreams/rel")).rejects.toThrow(/files opened/);
      await server.p4(["submit", "-d", "Stream file"], stock);
      expect(await switchStream(streamed, "//confstreams/rel")).toEqual([]);
      expect((await workspaceSpec(p4, "conf-stream")).stream).toBe("//confstreams/rel");
      expect((await streamed.sync()).map((file) => file.action)).toEqual(["deleted"]);
      const elsewhere = streamed.with({ client: "dev-main" });
      const back = await switchStream(elsewhere, "//confstreams/main", {
        client: "conf-stream",
        sync: true,
      });
      expect(back.map((file) => [file.depotFile, file.action])).toEqual([
        ["//confstreams/main/only-main.txt", "added"],
      ]);
      await expect(switchStream(streamed, "//confstreams/none")).rejects.toThrow(/exist/);
      await expect(switchStream(streamed, "main")).rejects.toThrow("Enter a stream name");
      await streamed.close();
      await server.p4(["client", "-d", "conf-stream"]);
    });

    test("diff2 pairs revisions and printPair reads both sides", async () => {
      const app = "//depot/src/app.ts";
      expect(await diff2(p4, `${app}#1`, `${app}#2`)).toEqual([
        expect.objectContaining({
          status: "content",
          left: { depotFile: app, rev: 1, type: "text" },
          right: { depotFile: app, rev: 2, type: "text" },
        }),
      ]);
      const status = async (left: string, right: string, changedOnly = false) =>
        (await diff2(p4, left, right, { changedOnly })).map((pair) => pair.status);
      expect(await status(`${app}#1`, `${app}#1`)).toEqual(["identical"]);
      expect(await status(`${app}#1`, `${app}#1`, true)).toEqual([]);
      expect(await status("//depot/src/...@1", "//depot/src/...@2", true)).toEqual(["content"]);
      expect(await diff2(p4, "//depot/none/a", "//depot/none/b")).toEqual([]);
      const [left] = await diff2(p4, app, "//depot/none/a");
      expect(left).toMatchObject({ status: "left only", left: { depotFile: app } });
      expect(left).not.toHaveProperty("right");
      const [right] = await diff2(p4, "//depot/none/a", app);
      expect(right).toMatchObject({ status: "right only", right: { depotFile: app } });
      expect(right).not.toHaveProperty("left");

      const pair = await printPair(p4, `${app}#1`, `${app}#2`);
      // Stock p4 writes text with CRLF to a Windows console stream; the library keeps LF.
      const stock = async (path: string) =>
        (await server.p4(["print", "-q", path])).stdout.replaceAll("\r\n", "\n");
      expect(Buffer.from(pair.left!.content).toString()).toBe(await stock(`${app}#1`));
      expect(Buffer.from(pair.right!.content).toString()).toBe(await stock(`${app}#2`));
      expect(Object.keys(await printPair(p4, "//depot/none/a", app))).toEqual(["right"]);
      const change = await p4.createChange("shelved delete", { excludeJobs: true });
      await p4.run("delete", ["-c", String(change), app]);
      await p4.run("shelve", ["-c", String(change)]);
      expect(Object.keys(await printPair(p4, app, `${app}@=${change}`))).toEqual(["left"]);
      await p4.run("shelve", ["-d", "-c", String(change)]);
      await p4.run("revert", ["-c", String(change), app]);
      await p4.run("change", ["-d", String(change)]);
      await expect(printPair(p4, "//depot/src/...", app)).rejects.toThrow("Name one file");
    });

    test("property reads the value that applies, or nothing", async () => {
      expect(await property(p4, "P4.Swarm.URL")).toBeUndefined();
      const set = (value: string, sequence: string) =>
        server.p4(["property", "-a", "-n", "P4.Swarm.URL", "-v", value, "-s", sequence]);
      await set("https://old.example/", "1");
      await set("https://swarm.example/", "2");
      expect(await property(p4, "P4.Swarm.URL")).toBe("https://swarm.example/");
      for (const sequence of ["1", "2"])
        await server.p4(["property", "-d", "-n", "P4.Swarm.URL", "-s", sequence]);
      // A value for one user carries who it is for.
      const own = ["-n", "P4.Swarm.URL", "-s", "3", "-u", "dev"];
      await server.p4(["property", "-a", "-v", "https://dev.example/", ...own]);
      expect(await property(p4, "P4.Swarm.URL")).toBe("https://dev.example/");
      await server.p4(["property", "-d", ...own]);
    });

    test("ignores reports the paths P4IGNORE excludes", async () => {
      const root = server.workspaceRoot("dev-main");
      writeFileSync(join(root, ".rip4ignore"), "*.noise\n");
      const paths = ["a.noise", "a b.noise", "a#1.noise", "a.txt"].map((name) => join(root, name));
      expect(await ignores(p4, paths)).toEqual(paths.slice(0, 3));
      expect(await ignores(p4, [paths[3]!])).toEqual([]);
      expect((await p4.opened()).some((file) => file.depotFile.endsWith(".noise"))).toBe(false);
      expect(await ignores(p4, [])).toEqual([]);
    });

    test("tagged records from the server have no prototype", async () => {
      const { records } = await p4.run("fstat", ["//depot/src/app.ts"]);
      expect(Object.getPrototypeOf(records[0]!)).toBeNull();
      expect(records[0]!.constructor).toBeUndefined();
    });

    test("a per-file failure in a streamed sync does not end the stream", async () => {
      const dev = { client: "dev-main", cwd: server.workspaceRoot("dev-main") };
      const feature = { client: "dev-feature", cwd: server.workspaceRoot("dev-feature") };
      const names = ["a.txt", "b.txt", "c.txt", "d.txt"];
      mkdirSync(join(dev.cwd, "r015"));
      for (const name of names) writeFileSync(join(dev.cwd, "r015", name), `${name}\n`);
      await server.p4(["add", "r015/..."], dev);
      await server.p4(["submit", "-d", "Streamed failure fixture", "r015/..."], dev);
      // Writable local files the sync may not clobber: a.txt and c.txt.
      mkdirSync(join(feature.cwd, "r015"), { recursive: true });
      for (const name of ["a.txt", "c.txt"])
        writeFileSync(join(feature.cwd, "r015", name), "mine\n");
      const bound = p4.with(feature);

      const synced: string[] = [];
      const failure = await (async () => {
        for await (const file of bound.syncStream(["//depot/r015/a.txt", "//depot/r015/b.txt"]))
          synced.push(file.depotFile);
      })().catch((error) => error);
      expect(synced).toContain("//depot/r015/b.txt");
      expect(failure).toBeInstanceOf(P4CommandError);
      expect((failure as P4CommandError).messages).toEqual([
        expect.objectContaining({ severity: 3, text: expect.stringContaining("clobber") }),
      ]);

      const reported: string[] = [];
      const files = await collect(
        bound.syncStream(["//depot/r015/c.txt", "//depot/r015/d.txt"], {
          onFailure: (message) => reported.push(message.text),
        }),
      );
      expect(files.map((file) => file.depotFile)).toContain("//depot/r015/d.txt");
      expect(reported).toEqual([expect.stringContaining("clobber")]);
      expect(readFileSync(join(feature.cwd, "r015/d.txt"), "utf8")).toBe("d.txt\n");
    });

    test("fstat -Ro -e lists a change's open files with mappings, as opened does", async () => {
      // R06-12: a pending review's manifest is this one command. Last, since
      // it submits files and so changes the counts earlier tests expect.
      const dev = { client: "dev-main", cwd: server.workspaceRoot("dev-main") };
      const stock = (args: string[]) => server.p4(args, dev);
      mkdirSync(join(dev.cwd, "manifest"));
      for (const name of ["kept", "gone", "from"])
        writeFileSync(join(dev.cwd, "manifest", `${name}.txt`), `${name}\n`);
      await stock(["add", "manifest/..."]);
      await stock(["submit", "-d", "Manifest conformance base"]);
      const change = await p4.createChange("Manifest conformance");
      try {
        await stock(["edit", "-c", String(change), "manifest/kept.txt", "manifest/from.txt"]);
        await stock(["delete", "-c", String(change), "manifest/gone.txt"]);
        await stock(["move", "-c", String(change), "manifest/from.txt", "manifest/to.txt"]);
        writeFileSync(join(dev.cwd, "manifest", "new.txt"), "new\n");
        await stock(["add", "-c", String(change), "manifest/new.txt"]);
        const summary = (rows: { depotFile: string; action: string; type?: string }[]) =>
          rows.map((row) => `${row.depotFile} ${row.action} ${row.type}`).sort();
        for (const target of [change, "default"] as const) {
          const mapped = await openedWithMappings(p4, target);
          const opened = await openedWithIdentity(p4, { change: target });
          expect(summary(mapped as { depotFile: string; action: string }[])).toEqual(
            summary(opened),
          );
          for (const file of mapped) {
            const twin = opened.find((item) => item.identity.key === file.identity.key)!;
            expect(file.movedIdentity?.key).toBe(twin.movedIdentity?.key);
            expect(file.haveRev ?? "none").toBe(twin.haveRev);
            expect(file.clientFile!.startsWith(dev.cwd)).toBe(true);
          }
        }
        const mapped = await openedWithMappings(p4, change);
        expect(mapped.find((file) => file.action === "move/add")?.movedRev).toBe(1);
        expect(mapped.find((file) => file.action === "add")?.haveRev).toBeUndefined();
        // An empty change lists nothing rather than failing.
        const empty = await p4.createChange("Manifest conformance, empty");
        expect(await openedWithMappings(p4, empty)).toEqual([]);
        await deleteChange(p4, empty);
      } finally {
        await stock(["revert", "-c", String(change), "//..."]);
        await deleteChange(p4, change);
      }
    });

    test("files lists depot revisions across a changelist range @from,to and @(from-1) baseline", async () => {
      const dev = { client: "dev-main", cwd: server.workspaceRoot("dev-main") };
      const stock = (args: string[]) => server.p4(args, dev);
      mkdirSync(join(dev.cwd, "range-conf"), { recursive: true });
      writeFileSync(join(dev.cwd, "range-conf/edited.txt"), "v1\n");
      writeFileSync(join(dev.cwd, "range-conf/deleted.txt"), "gone\n");
      writeFileSync(join(dev.cwd, "range-conf/old-name.txt"), "move me\n");
      await stock(["add", "range-conf/..."]);
      await stock(["submit", "-d", "Range conformance base", "range-conf/..."]);
      const baseCl = (await p4.changes({ status: "submitted", max: 1 }))[0]!.change;

      await stock(["edit", "range-conf/edited.txt", "range-conf/old-name.txt"]);
      writeFileSync(join(dev.cwd, "range-conf/edited.txt"), "v2\n");
      writeFileSync(join(dev.cwd, "range-conf/added.txt"), "brand new\n");
      await stock(["add", "range-conf/added.txt"]);
      await stock(["move", "range-conf/old-name.txt", "range-conf/new-name.txt"]);
      await stock(["submit", "-d", "Range conformance start", "range-conf/..."]);
      const from = (await p4.changes({ status: "submitted", max: 1 }))[0]!.change;

      await stock(["delete", "range-conf/deleted.txt"]);
      await stock(["submit", "-d", "Range conformance end", "range-conf/..."]);
      const to = (await p4.changes({ status: "submitted", max: 1 }))[0]!.change;

      const inRange = await p4.files([`//depot/range-conf/...@${from},${to}`]);
      const byPath = new Map(inRange.map((f) => [f.depotFile, f]));
      expect(byPath.get("//depot/range-conf/edited.txt")).toMatchObject({
        depotFile: "//depot/range-conf/edited.txt",
        rev: 2,
        change: from,
        action: "edit",
        type: "text",
      });
      expect(byPath.get("//depot/range-conf/added.txt")).toMatchObject({
        depotFile: "//depot/range-conf/added.txt",
        rev: 1,
        change: from,
        action: "add",
        type: "text",
      });
      expect(byPath.get("//depot/range-conf/deleted.txt")).toMatchObject({
        depotFile: "//depot/range-conf/deleted.txt",
        rev: 2,
        change: to,
        action: "delete",
        type: "text",
      });
      expect(byPath.get("//depot/range-conf/old-name.txt")).toMatchObject({
        depotFile: "//depot/range-conf/old-name.txt",
        rev: 2,
        change: from,
        action: "move/delete",
      });
      expect(byPath.get("//depot/range-conf/new-name.txt")).toMatchObject({
        depotFile: "//depot/range-conf/new-name.txt",
        rev: 1,
        change: from,
        action: "move/add",
      });

      // Baseline at @(from-1) returns pre-existing files and silently omits files added in range.
      const before = await p4.files([
        `//depot/range-conf/edited.txt@${from - 1}`,
        `//depot/range-conf/deleted.txt@${from - 1}`,
        `//depot/range-conf/added.txt@${from - 1}`,
      ]);
      expect(before.map((f) => `${f.depotFile}#${f.rev} ${f.action} ${f.change}`).sort()).toEqual([
        `//depot/range-conf/deleted.txt#1 add ${baseCl}`,
        `//depot/range-conf/edited.txt#1 add ${baseCl}`,
      ]);

      // Standalone missing-at-baseline query returns empty without error.
      const missing = await p4.files([`//depot/range-conf/added.txt@${from - 1}`]);
      expect(missing).toEqual([]);

      // Exact single-changelist @=cl query matches only that CL's files.
      const exactTo = await p4.files([`//depot/range-conf/...@=${to}`]);
      expect(exactTo.map((f) => `${f.depotFile}#${f.rev} ${f.action}`)).toEqual([
        "//depot/range-conf/deleted.txt#2 delete",
      ]);
    });
  });
}
