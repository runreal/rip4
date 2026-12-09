import { expect, test } from "vite-plus/test";
import { mkdir, open, readFile, symlink, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { LabServer, seed } from "@rip4/testkit";
import { CliTransport, P4, workspaceLiteral, type Transport } from "@rip4/p4";
import { openTestHost } from "../../p4-native/test/fixture-host.ts";
import { FileService, browserPage, revisionReview, WorkspaceService } from "../src/index.ts";

const signal = () => new AbortController().signal;
for (const native of [false, true]) {
  test(`${native ? "native" : "CLI"}: 100 MiB offline scan honours P4IGNORE, exact selected opens and clean`, async () => {
    const server = await LabServer.start();
    let p4: P4 | undefined;
    try {
      await seed(server);
      const client = "dev-main",
        cwd = server.workspaceRoot(client);
      const ws = { client, Root: cwd },
        stock = (args: string[]) => server.p4(args, { client, cwd });
      const settings = {
        port: server.p4port,
        client,
        cwd,
        user: "dev",
        env: { ...server.env(), P4IGNORE: ".rip4ignore" },
      };
      p4 = new P4(
        native
          ? openTestHost(settings)
          : new CliTransport({ ...settings, executable: server.toolchain.p4 }),
        { strict: true },
      );
      const service = new FileService(p4, "dev"),
        dir = join(cwd, "offline08");
      await mkdir(dir);
      await writeFile(join(cwd, ".rip4ignore"), "*.noise\n.rip4ignore\n");
      const base = await p4.createChange("100 MiB offline baseline");
      const large = join(dir, "large.bin");
      const fd = await open(large, "w");
      await fd.truncate(100 * 1024 * 1024);
      await fd.write(Uint8Array.of(11, 12, 13, 14), 0, 4, 64 * 1024 * 1024);
      await fd.close();
      await writeFile(join(dir, "removed.txt"), "missing on disk\n");
      await writeFile(join(dir, "tracked.txt"), "saved text\n");
      await stock(["add", "-t", "binary+F", "-c", String(base), "offline08/large.bin"]);
      await stock(["add", "-c", String(base), "offline08/removed.txt", "offline08/tracked.txt"]);
      await p4.submit(base);
      await stock(["edit", "offline08/large.bin"]); // temporarily toggles mode on noallwrite
      await stock(["revert", "-k", "offline08/large.bin"]); // remove open without touching working bytes
      const changed = await open(large, "r+");
      await changed.write(Uint8Array.of(81, 82, 83, 84), 0, 4, 64 * 1024 * 1024);
      await changed.close();
      await unlink(join(dir, "removed.txt"));
      await writeFile(join(dir, "new.txt"), "chosen add\n");
      await writeFile(join(dir, "leave.txt"), "not selected\n");
      await writeFile(join(dir, "skip.noise"), "ignored forever\n");
      const scope = {
        kind: "recursive" as const,
        directory: workspaceLiteral(client, "offline08"),
      };
      const t = performance.now();
      const preview = await service.scan(ws, scope, "reconcile", signal());
      if (process.env.RIP4_MEASURE)
        console.log(
          `${native ? "native" : "CLI"} 100 MiB reconcile preview: ${(performance.now() - t).toFixed(1)} ms`,
        );
      expect(preview.rows.map((row) => [row.action, row.file.path]).sort()).toEqual([
        ["add", "//depot/offline08/leave.txt"],
        ["add", "//depot/offline08/new.txt"],
        ["delete", "//depot/offline08/removed.txt"],
        ["edit", "//depot/offline08/large.bin"],
      ]);
      const change = await p4.createChange("Exact reconcile subset");
      const exact = preview.rows.filter(
        (row) => row.file.path.endsWith("large.bin") || row.file.path.endsWith("new.txt"),
      );
      const plan = service.choose(
        preview,
        exact.map((row) => row.key),
        change,
      );
      const result = await service.apply(ws, plan, false, signal());
      expect(result.failed).toBe(false);
      expect((await p4.opened({ change })).map((file) => file.depotFile).sort()).toEqual(
        exact.map((item) => item.file.path).sort(),
      );
      const after = await service.scan(ws, scope, "reconcile", signal());
      expect(after.rows.map((row) => row.file.path).sort()).toEqual([
        "//depot/offline08/leave.txt",
        "//depot/offline08/removed.txt",
      ]);

      const stale = service.choose(
        after,
        [after.rows.find((item) => item.file.path.endsWith("leave.txt"))!.key],
        change,
      );
      await writeFile(join(dir, "leave.txt"), "preview drift with more bytes\n");
      await expect(service.apply(ws, stale, false, signal())).rejects.toThrow("no longer match");
      const clean = await service.scan(ws, scope, "clean", signal());
      const remove = service.choose(
        clean,
        [clean.rows.find((item) => item.file.path.endsWith("leave.txt"))!.key],
        "default",
      );
      await expect(service.apply(ws, remove, false, signal())).rejects.toThrow("Confirm");
      expect((await service.apply(ws, remove, true, signal())).failed).toBe(false);
      await expect(readFile(join(dir, "leave.txt"))).rejects.toHaveProperty("code", "ENOENT");
      await expect(readFile(join(dir, "removed.txt"))).rejects.toHaveProperty("code", "ENOENT");
      expect(await readFile(join(dir, "skip.noise"), "utf8")).toBe("ignored forever\n");
      expect(await readFile(join(dir, "new.txt"), "utf8")).toBe("chosen add\n");
      const ctl = new AbortController();
      const baseTransport = p4.transport;
      const wrap = (base: Transport): Transport => ({
        kind: base.kind,
        persistent: base.persistent,
        with: (scope) => wrap(base.with(scope)),
        close: () => base.close(),
        async *run(command, args, options) {
          for await (const row of base.run(command, args, options)) {
            if (command === "reconcile" && row.kind === "stat") ctl.abort();
            yield row;
          }
        },
      });
      const cancellable = new FileService(new P4(wrap(baseTransport)), "dev");
      await expect(cancellable.scan(ws, scope, "reconcile", ctl.signal)).rejects.toMatchObject({
        name: "AbortError",
      });
      expect((await p4.opened({ change })).length).toBe(2);
    } finally {
      await p4?.close();
      await server.stop();
    }
  }, 40_000);
}

test("shallow browser, file plans, lock, revert, history and exact sync are bound to mapped paths", async () => {
  const server = await LabServer.start();
  let p4: P4 | undefined;
  try {
    await seed(server);
    const client = "dev-main",
      cwd = server.workspaceRoot(client),
      ws = { client, Root: cwd };
    p4 = new P4(openTestHost({ port: server.p4port, client, cwd, user: "dev", env: server.env() }));
    const service = new FileService(p4, "dev");
    const roots = await service.browse(ws, "depot", undefined, signal());
    expect(roots.rows.map((item) => item.name)).toEqual(["depot"]);
    const workspace = await service.browse(ws, "workspace", undefined, signal());
    expect(workspace.rows.map((item) => item.name)).toEqual(
      expect.arrayContaining(["assets", "src", "README.md"]),
    );
    expect(workspace.rows.some((item) => item.name === "app.ts")).toBe(false);
    const src = workspace.rows.find((item) => item.name === "src")!;
    const nested = await service.browse(ws, "workspace", src.identity, signal());
    expect(nested.rows.find((item) => item.name === "app.ts")).toMatchObject({
      state: expect.arrayContaining(["other open", "synced"]),
    });
    expect(nested.rows.find((item) => item.name === "util.ts")).toMatchObject({
      state: expect.arrayContaining(["opened"]),
    });
    const file = nested.rows.find((item) => item.name === "app.ts")!;
    expect(
      (await service.history(ws, file.identity, signal())).revisions.map((item) => item.revision),
    ).toEqual([2, 1]);
    expect((await service.sizes(ws, file.identity, signal()))[0]?.revision).toBe(2);
    // "Show in review" for a file: its two latest revisions, or its pending change while open.
    const latest = await service.reviewSource(ws, file, signal());
    expect(latest.source).toMatchObject({ kind: "revisions", before: 1, after: 2 });
    expect(latest.focus).toBeUndefined();
    expect(
      await service.reviewSource(ws, { identity: file.identity, change: 7 }, signal()),
    ).toEqual({ source: { kind: "pending", change: 7 }, focus: [file.identity.key] });
    const assets = await service.browse(
      ws,
      "workspace",
      workspace.rows.find((item) => item.name === "assets")!.identity,
      signal(),
    );
    const logo = assets.rows.find((item) => item.name === "logo.bin")!;
    await expect(service.reviewSource(ws, { identity: logo.identity }, signal())).rejects.toThrow(
      "fewer than two",
    );
    expect(revisionReview(file.identity, 3, 1)).toEqual({
      kind: "revisions",
      file: file.identity,
      before: 1,
      after: 3,
    });
    expect(() => revisionReview(file.identity, 2, 2)).toThrow("two different");
    const scoped = await service.syncScope(ws, file, signal());
    const workspaces = new WorkspaceService(p4, "fixture");
    const sync = await workspaces.preview(client, { fileScope: scoped }, signal());
    expect(sync.target).toMatch(/^\/\/depot\/src\/app\.ts@\d+$/);
    expect((await workspaces.execute(sync, true, signal())).failed).toBe(0);
    const feature = { client: "dev-feature", Root: server.workspaceRoot("dev-feature") };
    const featureRoot = await service.browse(feature, "workspace", undefined, signal());
    const featureSrc = await service.browse(
      feature,
      "workspace",
      featureRoot.rows.find((item) => item.name === "src")!.identity,
      signal(),
    );
    const stale = featureSrc.rows.find((item) => item.name === "app.ts")!;
    expect(stale.state).toContain("out of date");
    const focused = await workspaces.preview(
      feature.client,
      { fileScope: await service.syncScope(feature, stale, signal()) },
      signal(),
    );
    expect(focused.files).toBe(1);
    expect((await workspaces.execute(focused, true, signal())).updated).toBe(1);
    expect(
      (
        await server.p4(["have", "//depot/src/app.ts"], {
          client: feature.client,
          cwd: feature.Root,
        })
      ).stdout,
    ).toContain("#2");

    const newfile = join(cwd, "candidate.txt");
    await writeFile(newfile, "new file\n");
    const id = workspaceLiteral(client, "candidate.txt");
    const change = await p4.createChange("File plans fixture");
    expect(
      (
        await service.execute(
          ws,
          await service.planFile(ws, id, { kind: "add", change }, signal()),
          false,
          signal(),
        )
      ).failed,
    ).toBe(false);
    const revert = await service.planFile(ws, id, { kind: "revert" }, signal());
    await expect(service.execute(ws, revert, false, signal())).rejects.toThrow("Confirm");
    expect(await readFile(newfile, "utf8")).toBe("new file\n");
    await service.execute(ws, revert, true, signal());
    expect(await readFile(newfile, "utf8")).toBe("new file\n");
    await service.execute(
      ws,
      await service.planFile(ws, file.identity, { kind: "edit", change }, signal()),
      false,
      signal(),
    );
    const lock = await service.planFile(ws, file.identity, { kind: "lock" }, signal());
    expect((await service.execute(ws, lock, false, signal())).failed).toBe(false);
    expect((await server.p4(["opened", "-c", String(change)], { client, cwd })).stdout).toContain(
      "*locked*",
    );
    expect(
      (
        await service.execute(
          ws,
          await service.planFile(ws, file.identity, { kind: "unlock" }, signal()),
          false,
          signal(),
        )
      ).failed,
    ).toBe(false);
    const original = await readFile(join(cwd, "src", "app.ts"), "utf8");
    const move = await service.planFile(
      ws,
      file.identity,
      { kind: "move", change, destination: "src/app-renamed.ts" },
      signal(),
    );
    await expect(service.execute(ws, move, false, signal())).rejects.toThrow("Confirm");
    expect(await readFile(join(cwd, "src", "app.ts"), "utf8")).toBe(original);
    expect((await service.execute(ws, move, true, signal())).failed).toBe(false);
    expect(await readFile(join(cwd, "src", "app-renamed.ts"), "utf8")).toBe(original);
    await expect(service.planFile(ws, file.identity, { kind: "revert" }, signal())).rejects.toThrow(
      "both halves",
    );
    if (process.platform !== "win32") {
      const outside = join(server.base, "outside.txt");
      await writeFile(outside, "outside preserved\n");
      await symlink(outside, join(cwd, "symlink.txt"));
      await expect(
        service.planFile(
          ws,
          workspaceLiteral(client, "symlink.txt"),
          { kind: "add", change },
          signal(),
        ),
      ).rejects.toThrow("Symlinks");
      expect(await readFile(outside, "utf8")).toBe("outside preserved\n");
    }
    expect(browserPage(workspace, "readme", 0).rows.map((item) => item.name)).toEqual([
      "README.md",
    ]);
  } finally {
    await p4?.close();
    await server.stop();
  }
}, 20_000);
