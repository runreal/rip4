import { setTimeout as delay } from "node:timers/promises";
import { createServer, connect as tcpConnect, type Socket } from "node:net";
import { randomFillSync } from "node:crypto";
import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import {
  existsSync,
  chmodSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  openSync,
  closeSync,
  writeSync,
  statSync,
} from "node:fs";
import { join } from "node:path";
import { LabServer, seed } from "@rip4/testkit";
import { openTestHost } from "../../p4-native/test/fixture-host.ts";
import {
  CliTransport,
  P4,
  clientFields,
  dirs,
  have,
  streams,
  where,
  workspaceSpec,
} from "@rip4/p4";
import {
  RemoteWorkspaceError,
  ShellController,
  UiStateStore,
  WorkspaceService,
  Operations,
  QueryClient,
  WorkspaceMutationCoordinator,
  connect,
  draftFrom,
  remoteReason,
  shellSource,
  queryTags,
  MutationRunner,
  type MutationTarget,
} from "../src/index.ts";

let lab: LabServer;
beforeAll(async () => {
  lab = await LabServer.start();
  await seed(lab);
}, 30000);
afterAll(() => lab?.stop());

for (const kind of ["native", "cli"] as const) {
  test(`${kind}: official workspace forms, mapping queries, frozen sync, clobber and safe delete`, async () => {
    const settings = {
      port: lab.p4port,
      user: "dev",
      client: "dev-main",
      cwd: lab.workspaceRoot("dev-main"),
      env: lab.env(),
    };
    const transport =
      kind === "native"
        ? openTestHost(settings)
        : new CliTransport({ ...settings, executable: lab.toolchain.p4 });
    const p4 = new P4(transport);
    const workspace = `slice04-${kind}`;
    const service = new WorkspaceService(p4, kind);
    const signal = new AbortController().signal;
    try {
      expect((await clientFields(p4)).find((field) => field.name === "LineEnd")?.values).toContain(
        "unix",
      );
      const draft = await service.template(workspace, "dev-main");
      const root = lab.workspaceRoot(workspace);
      await service.create(
        {
          ...draft,
          root,
          altRoots: [join(lab.base, "alternative one"), join(lab.base, "alternative two")],
        },
        "dev-main",
      );
      const detail = await service.details(workspace);
      expect(detail.root).toBe(root);
      expect(detail.view).toEqual([`//depot/... //${workspace}/...`]);
      expect(detail.altRoots).toHaveLength(2);
      expect((await p4.clients({ nameFilter: workspace })).map((client) => client.client)).toEqual([
        workspace,
      ]);
      const first = await service.preview(workspace, {});
      expect(first.files).toBeGreaterThanOrEqual(4);
      expect(first.target).toBe(`//${workspace}/...@${first.revision}`);
      expect(existsSync(root)).toBe(false);
      expect((await lab.p4(["have"], { client: workspace, check: false })).stdout).not.toContain(
        "#",
      );
      const report = await service.execute(first, true, signal);
      expect(report.failed).toBe(0);
      expect(readFileSync(join(root, "README.md"), "utf8")).toContain("A synthetic project");
      const bound = p4.with({ client: workspace, cwd: root });
      expect((await where(bound, ["//depot/src/..."]))[0]?.path).toContain(root);
      expect((await have(bound)).length).toBe(first.files);
      expect((await dirs(bound, ["//depot/*"])).map((dir) => dir.dir)).toContain("//depot/src");
      const summary = await service.summary(workspace);
      expect(summary.files).toBe(0);

      const touch = join(lab.workspaceRoot("dev-main"), "src", "app.ts");
      await lab.p4(["edit", "src/app.ts"], {
        client: "dev-main",
        cwd: lab.workspaceRoot("dev-main"),
      });
      writeFileSync(touch, `export const ${kind}New = true;\n`);
      const added = `src/fresh-${kind}.ts`;
      writeFileSync(join(lab.workspaceRoot("dev-main"), added), "new file\n");
      await lab.p4(["add", added], { client: "dev-main", cwd: lab.workspaceRoot("dev-main") });
      await lab.p4(["submit", "-d", "Workspace fixture update", "src/..."], {
        client: "dev-main",
        cwd: lab.workspaceRoot("dev-main"),
      });
      const readonly = join(root, "src", "app.ts");
      chmodSync(readonly, 0o644);
      writeFileSync(readonly, "LOCAL CONTENT\n");
      const update = await service.preview(workspace, { folder: "src" });
      const partial = await service.execute(update, true, signal);
      expect(partial.attention).toContainEqual(
        expect.objectContaining({ reason: "clobber", path: readonly }),
      );
      expect(partial.failed).toBe(1);
      expect(partial.updated).toBe(1);
      expect(existsSync(join(root, added))).toBe(true);
      expect(readFileSync(readonly, "utf8")).toBe("LOCAL CONTENT\n");
      const forced = await service.preview(workspace, { folder: "src", mode: "force" });
      expect((await service.execute(forced, true, signal)).failed).toBe(0);
      expect(readFileSync(readonly, "utf8")).toContain(`${kind}New`);
      const stale = await service.preview(workspace, {});
      const toNarrow = (basis: typeof detail) =>
        service.reviewEdit(basis, {
          ...draftFrom(basis),
          view: [
            `//depot/src/... //${workspace}/src/...`,
            `-//depot/src/util.ts //${workspace}/src/util.ts`,
          ],
        });
      expect(toNarrow(detail).impact).toContain("exact file impact is not estimated");
      await expect(service.update(toNarrow(detail), false)).rejects.toThrow("confirm");
      await service.update(toNarrow(detail), true);
      expect((await workspaceSpec(p4, workspace)).view).toHaveLength(2);
      await expect(service.execute(stale, true, signal)).rejects.toThrow("changed since preview");
      const next = await service.preview(workspace, {});
      const narrowed = await service.execute(next, true, signal);
      expect(narrowed.failed).toBe(0);
      await lab.p4(["edit", "src/app.ts"], { client: workspace, cwd: root });
      await expect(service.remove(workspace)).rejects.toThrow("opened files");
      await lab.p4(["revert", "src/app.ts"], { client: workspace, cwd: root });
      await service.remove(workspace);
      expect((await lab.p4(["clients", "-e", workspace])).stdout).not.toContain(workspace);
      expect(existsSync(readonly)).toBe(true);
    } finally {
      await p4.close();
    }
  }, 40000);
}

test("official streams are listed, generated automatically, and a workspace switches streams", async () => {
  await lab.p4(["depot", "-i"], {
    stdin: "Depot: streams\nOwner: dev\nType: stream\nStreamDepth: 1\nMap: streams/...\n",
  });
  for (const [name, parent, type] of [
    ["main", "none", "mainline"],
    ["feature", "//streams/main", "development"],
  ])
    await lab.p4(["stream", "-i"], {
      stdin: `Stream: //streams/${name}\nOwner: dev\nName: ${name}\nParent: ${parent}\nType: ${type}\nParentView: inherit\nPaths:\n\tshare ...\n`,
    });
  const p4 = new P4(openTestHost({ port: lab.p4port, user: "dev", cwd: lab.base, env: lab.env() }));
  const service = new WorkspaceService(p4, "stream-fixture");
  try {
    expect((await streams(p4, { path: "//streams/..." })).map((item) => item.path).sort()).toEqual([
      "//streams/feature",
      "//streams/main",
    ]);
    const name = "stream-fixture";
    await service.create({
      ...(await service.template(name)),
      root: lab.workspaceRoot(name),
      stream: "//streams/main",
    });
    const spec = await service.details(name);
    expect(spec.stream).toBe("//streams/main");
    expect(spec.view.join("\n")).toContain("//streams/main/...");
    await service.update(
      service.reviewEdit(spec, { ...draftFrom(spec), stream: "//streams/feature" }),
      true,
    );
    expect((await service.details(name)).stream).toBe("//streams/feature");
    expect((await lab.p4(["client", "-o", name])).stdout).toContain("//streams/feature/...");
    await service.remove(name);
  } finally {
    await p4.close();
  }
}, 30000);

/** Records every network estimate the shell asks for, with the signal it passed. */
class CountingService extends WorkspaceService {
  readonly calls: { name: string; signal: AbortSignal | undefined }[] = [];
  override summary(name: string, signal?: AbortSignal) {
    this.calls.push({ name, signal });
    return super.summary(name, signal);
  }
}
const until = async (check: () => boolean, what: string) => {
  for (let i = 0; i < 400 && !check(); i++) await delay(10);
  if (!check()) throw new Error(`timed out waiting for ${what}`);
};
const devSession = () =>
  connect(
    openTestHost,
    {
      port: lab.p4port,
      user: "dev",
      client: "dev-main",
      cwd: lab.workspaceRoot("dev-main"),
      env: lab.env(),
    },
    { trust: () => false, prompt: () => "" },
  );

test("the network estimate is measured on open, after a write and on refresh, never on a timer; a switch cancels it", async () => {
  const session = await devSession();
  const base = shellSource(session, { port: lab.p4port });
  const service = new CountingService(session.p4, base.key);
  const shell = new ShellController(new UiStateStore(join(lab.base, "meter", "ui.json")));
  try {
    await shell.replace({ ...base, manage: service });
    await until(() => !!shell.getSnapshot().workspaceSummary, "the first estimate");
    const first = shell.getSnapshot().workspaceSummary!;
    expect(service.calls.map((call) => call.name)).toEqual(["dev-main"]);
    expect(typeof first.measuredAt).toBe("number");
    expect(first.measuredAt).toBeLessThanOrEqual(Date.now());
    // No timer: nothing more is asked of the server while the workspace sits open.
    await delay(300);
    expect(service.calls).toHaveLength(1);

    // Opening another workspace measures it; leaving before it finishes cancels it.
    const away = shell.switchWorkspace("dev-feature");
    expect(service.calls.at(-1)?.name).toBe("dev-feature");
    const back = shell.switchWorkspace("dev-main");
    expect(service.calls.at(-2)?.signal?.aborted).toBe(true);
    await Promise.all([away, back]);
    await until(
      () => shell.getSnapshot().workspaceSummary?.measuredAt !== first.measuredAt,
      "re-open",
    );
    expect(shell.getSnapshot().client).toBe("dev-main");
    const opened = service.calls.length;

    shell.refresh();
    await until(() => service.calls.length > opened, "refresh");
    await until(() => !shell.operations.getSnapshot().some((op) => op.phase === "running"), "idle");
    const refreshed = service.calls.length;

    await shell.runWorkspaceChange("Fixture write", async () => {}).result;
    await until(() => service.calls.length > refreshed, "the post-write estimate");
    expect(service.calls.slice(opened).map((call) => call.name)).toEqual(
      service.calls.slice(opened).map(() => "dev-main"),
    );
  } finally {
    await shell.close();
  }
}, 30000);

test("an aborted estimate rejects instead of finishing on the shared connection", async () => {
  const p4 = new P4(openTestHost({ port: lab.p4port, user: "dev", cwd: lab.base, env: lab.env() }));
  try {
    const service = new WorkspaceService(p4, "abort-fixture");
    const cancel = new AbortController();
    cancel.abort();
    await expect(service.summary("dev-feature", cancel.signal)).rejects.toMatchObject({
      name: "AbortError",
    });
    expect((await service.summary("dev-feature")).files).toBeGreaterThan(0);
  } finally {
    await p4.close();
  }
}, 20000);

test("workspaces of another host, or hostless ones whose root is missing, are remote: sync and file writes are refused", async () => {
  const here = lab.workspaceRoot("remote-here");
  mkdirSync(here, { recursive: true });
  const specs = {
    "remote-other": `Host: elsewhere-box\nRoot: ${lab.workspaceRoot("remote-other")}`,
    "remote-gone": `Root: ${join(lab.base, "not-on-this-machine")}`,
    "remote-here": `Root: ${here}`,
    "remote-alt": `Root: ${join(lab.base, "missing-primary")}\nAltRoots:\n\t${here}`,
  };
  for (const [name, fields] of Object.entries(specs))
    await lab.p4(["client", "-i"], {
      stdin: `Client: ${name}\nOwner: dev\n${fields}\nView:\n\t//depot/... //${name}/...\n`,
    });
  const session = await devSession();
  const shell = new ShellController(new UiStateStore(join(lab.base, "remote", "ui.json")));
  try {
    const host = session.info.clientHost;
    expect(
      await remoteReason({ Host: host.toUpperCase(), Root: "/nowhere" }, host),
    ).toBeUndefined();
    await shell.replace(shellSource(session, { port: lab.p4port }));
    await until(() => shell.getSnapshot().status === "ready", "the workspace list");
    const marks = Object.fromEntries(
      shell
        .getSnapshot()
        .workspaces.filter((row) => row.client.startsWith("remote-"))
        .map((row) => [row.client, row.remote]),
    );
    expect(marks).toEqual({
      "remote-other": expect.stringContaining("belongs to host elsewhere-box"),
      "remote-gone": expect.stringContaining("has no Host"),
      "remote-here": undefined,
      "remote-alt": undefined,
    });
    // The seeded workspaces have no Host either, but their roots exist here.
    expect(shell.getSnapshot().workspaces.find((row) => row.client === "dev-main")?.remote).toBe(
      undefined,
    );

    const service = shell.workspaceService!;
    for (const name of ["remote-other", "remote-gone"])
      await expect(service.preview(name, {})).rejects.toBeInstanceOf(RemoteWorkspaceError);
    expect((await service.preview("remote-here", {})).files).toBeGreaterThan(0);

    await shell.switchWorkspace("remote-gone");
    await until(() => shell.getSnapshot().client === "remote-gone", "the switch");
    expect(shell.getSnapshot().workspaceSummary).toBeUndefined();
    const refusals = [
      () => shell.executeFiles({} as never, true),
      () => shell.applyFileScan({} as never, true),
      () => shell.runChangelistChange("Revert", { kind: "revert" } as never, true),
      () => shell.executeSubmit({} as never),
      () => shell.syncForResolve({} as never),
      () => shell.resolveFiles({} as never, "safe" as never, []),
      () => shell.executeSync({ client: "remote-gone" } as never, true),
    ];
    for (const refuse of refusals) expect(refuse).toThrow(RemoteWorkspaceError);
    expect(existsSync(join(lab.base, "not-on-this-machine"))).toBe(false);
  } finally {
    await shell.close();
    for (const name of Object.keys(specs)) await lab.p4(["client", "-d", name]);
  }
}, 30000);

test("on a case-insensitive server a workspace name matches the server's case handling", async () => {
  const insensitive = await LabServer.start({ caseInsensitive: true });
  const p4 = new P4(
    openTestHost({
      port: insensitive.p4port,
      user: "dev",
      cwd: insensitive.base,
      env: insensitive.env(),
    }),
  );
  try {
    expect((await p4.info()).caseHandling).toBe("insensitive");
    const service = new WorkspaceService(p4, "case-fixture");
    const root = insensitive.workspaceRoot("Case-WS");
    await service.create({ ...(await service.template("Case-WS")), root });
    // Before R04-3 `CASE-ws` was not found by an exact comparison, so create went
    // on and `client -i` rewrote the existing Case-WS form.
    await expect(
      service.create({ ...(await service.template("CASE-ws")), root: join(root, "other") }),
    ).rejects.toThrow("already exists");
    expect((await service.details("Case-WS")).root).toBe(root);
    const copy = await service.template("case-copy", "case-ws");
    expect(copy.view).toEqual(["//depot/... //case-copy/..."]);
    await service.remove("case-ws");
    expect((await p4.clients({ nameFilter: "Case-WS" })).length).toBe(0);
  } finally {
    await p4.close();
    await insensitive.stop();
  }
}, 30000);

test("metadata-only preview requires confirmation and only changes the have list", async () => {
  const p4 = new P4(openTestHost({ port: lab.p4port, user: "dev", cwd: lab.base, env: lab.env() }));
  const service = new WorkspaceService(p4, "metadata-fixture");
  const name = "metadata-fixture";
  const root = lab.workspaceRoot(name);
  const signal = new AbortController().signal;
  try {
    await service.create({ ...(await service.template(name)), root });
    const draft = await service.preview(name, { folder: "src", mode: "metadata", change: 2 });
    expect(draft.mode).toBe("metadata");
    expect(existsSync(root)).toBe(false);
    await expect(service.execute(draft, false, signal)).rejects.toThrow("Confirm");
    const plan = await service.preview(name, { folder: "src", mode: "metadata", change: 2 });
    const report = await service.execute(plan, true, signal);
    expect(report.failed).toBe(0);
    expect(existsSync(root)).toBe(false);
    expect((await lab.p4(["have"], { client: name })).stdout).toContain("src/app.ts#2");
    await service.remove(name);
  } finally {
    await p4.close();
  }
}, 30000);

test("acknowledged native sync cancellation reconciles before writes resume; resync completes", async () => {
  const leaf = "slice04-large.bin",
    size = 100 * 1024 * 1024;
  const cwd = lab.workspaceRoot("dev-main");
  const fd = openSync(join(cwd, leaf), "w");
  try {
    const block = Buffer.alloc(1024 * 1024);
    for (let i = 0; i < size; i += block.length) writeSync(fd, randomFillSync(block));
  } finally {
    closeSync(fd);
  }
  await lab.p4(["add", "-t", "binary+F", leaf], { client: "dev-main", cwd });
  await lab.p4(["submit", "-d", "Sync cancellation fixture", leaf], { client: "dev-main", cwd });
  let throttle = true;
  const sockets = new Set<Socket>();
  const relay = createServer((client) => {
    const upstream = tcpConnect(lab.port, "127.0.0.1");
    for (const socket of [client, upstream]) {
      sockets.add(socket);
      socket.on("error", () => {});
      socket.once("close", () => {
        sockets.delete(socket);
        client.destroy();
        upstream.destroy();
      });
    }
    client.pipe(upstream);
    upstream.on("data", (data: Buffer) => {
      upstream.pause();
      client.write(data, () => {
        if (throttle) setTimeout(() => upstream.resume(), 3);
        else upstream.resume();
      });
    });
  });
  await new Promise<void>((ok) => relay.listen(0, "127.0.0.1", ok));
  const address = relay.address();
  if (!address || typeof address === "string") throw new Error("missing relay address");
  const p4 = new P4(
    openTestHost({ port: `127.0.0.1:${address.port}`, user: "dev", cwd, env: lab.env() }),
  );
  const service = new WorkspaceService(p4, "cancel-fixture");
  const operations = new Operations();
  // The workspace lease is the one write gate (what ShellController.runMutation uses).
  const writes = new MutationRunner(
    operations,
    new WorkspaceMutationCoordinator(),
    new QueryClient(),
    {},
  );
  const name = "cancel-workspace";
  const target: MutationTarget = {
    server: "cancel-fixture",
    workspace: name,
    tags: [queryTags.workspace(name)],
    live: () => true,
    started: () => {},
    settled: () => {},
  };
  const root = lab.workspaceRoot(name);
  try {
    await service.create({
      ...(await service.template(name)),
      root,
      view: [`//depot/${leaf} //${name}/${leaf}`],
    });
    const plan = await service.preview(name, {});
    let report: Awaited<ReturnType<WorkspaceService["execute"]>> | undefined;
    let overlap: Promise<void> | undefined;
    let when = 0;
    const op = writes.run("Sync workspace", target, async (signal, onProgress) => {
      report = await service.execute(plan, true, signal, (progress) => {
        onProgress(progress);
        if (progress.unit === "bytes" && progress.done > 0 && !progress.finished && !when) {
          when = performance.now();
          operations.cancel(op.id);
          expect(operations.getSnapshot()[0]?.phase).toBe("cancelling");
          overlap = (async () => {
            await writes.run("Delete", target, () => service.remove(name)).result;
          })();
          void overlap.catch(() => {});
        }
      });
    });
    await expect(op.result).rejects.toMatchObject({ name: "AbortError" });
    expect(when).toBeGreaterThan(0);
    expect(operations.getSnapshot()[0]?.phase).toBe("cancelled");
    expect(report).toMatchObject({
      cancelled: true,
      reconciled: { summary: { files: 1 }, haveSample: 0, openedSample: 0 },
    });
    expect(overlap).toBeDefined();
    await expect(overlap!).rejects.toThrow("acknowledge cancellation");
    expect(existsSync(join(root, leaf))).toBe(false);
    expect(
      (await lab.p4(["have", `//depot/${leaf}`], { client: name, check: false })).stdout,
    ).not.toContain("#1");
    throttle = false;
    const resumed = await service.preview(name, {});
    await service.execute(resumed, true, new AbortController().signal);
    expect(statSync(join(root, leaf)).size).toBe(size);
    expect((await lab.p4(["have", `//depot/${leaf}`], { client: name })).stdout).toContain("#1");
    await service.remove(name);
  } finally {
    await p4.close();
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((ok) => relay.close(() => ok()));
  }
}, 45000);
