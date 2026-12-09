import { expect, test } from "vite-plus/test";
import { CliTransport, P4 } from "@rip4/p4";
import { openTestHost } from "../../p4-native/test/fixture-host.ts";
import { LabServer, seed } from "@rip4/testkit";
import { join } from "node:path";
import { writeFile } from "node:fs/promises";
import {
  ChangelistRuleError,
  ChangelistService,
  fileRequest,
  needsConfirmation,
  parseChangeTarget,
  parseShelfFilter,
  reviewSourceFor,
  ShellController,
  UiStateStore,
  WorkspaceService,
  type PendingRow,
} from "../src/index.ts";

for (const native of [true, false]) {
  test(`${native ? "native" : "CLI"}: changelist service checks inventory drift, other opens, and shared shelves`, async () => {
    const lab = await LabServer.start();
    const session = new AbortController();
    let p4: P4 | undefined;
    try {
      const seeded = await seed(lab);
      const cwd = lab.workspaceRoot("dev-main");
      const settings = { port: lab.p4port, user: "dev", client: "dev-main", cwd, env: lab.env() };
      p4 = new P4(
        native
          ? openTestHost(settings)
          : new CliTransport({ ...settings, executable: lab.toolchain.p4 }),
        { strict: true },
      );
      const service = new ChangelistService(p4, "fixture", "dev");
      const workspace = { client: "dev-main", Root: cwd };
      const signal = session.signal;
      const current = await service.list(workspace, "workspace", signal);
      expect(current[0]?.change).toBe("default");
      expect(current.find((row) => row.change === seeded.pending)?.count).toBe(2);
      const stock = (args: string[]) => lab.p4(args, settings);
      const alice = { user: "alice", client: "alice-main", cwd: lab.workspaceRoot("alice-main") };
      await lab.p4(["shelve", "-c", String(seeded.alicePending)], alice);
      const shared = await service.list(workspace, "shared", signal);
      const someone = shared.find((row) => row.change === seeded.alicePending)!;
      expect(someone.user).toBe("alice");
      expect((await service.files(workspace, someone, true, signal))[0]?.identity.path).toBe(
        "//depot/src/app.ts",
      );
      await lab.p4(["edit", "README.md"], alice);
      const files = await service.files(workspace, current[0]!, false, signal);
      expect(files[0]?.others).toContain("alice@alice-main");
      await writeFile(join(cwd, "README.md"), "local work\n");
      const plan = await service.plan(
        workspace,
        {
          kind: "files",
          source: current[0]!,
          keys: [],
          all: true,
          operation: { kind: "revert", change: "default" },
        },
        signal,
      );
      await expect(service.execute(workspace, plan, false, signal)).rejects.toThrow("Confirm");
      await expect(
        service.execute({ ...workspace, Root: lab.base }, plan, true, signal),
      ).rejects.toThrow("workspace changed");
      await expect(
        new ChangelistService(p4, "fixture", "dev").execute(workspace, plan, true, signal),
      ).rejects.toThrow("workspace changed");
      const other = lab.workspaceRoot("dev-feature");
      await lab.p4(["edit", "README.md"], { client: "dev-feature", cwd: other });
      expect(
        (await service.list(workspace, "mine", signal)).some(
          (row) => row.client === "dev-feature" && row.change === "default" && row.count === 1,
        ),
      ).toBe(true);
      await stock(["edit", "src/app.ts"]);
      await expect(service.execute(workspace, plan, true, signal)).rejects.toThrow("files changed");
      expect((await stock(["opened", "-c", "default"])).stdout).toContain("README.md");
      const shelf = current.find((row) => row.change === seeded.shelved)!;
      const remove = await service.plan(
        workspace,
        {
          kind: "files",
          source: shelf,
          keys: [],
          all: true,
          operation: { kind: "delete-shelf", change: seeded.shelved },
        },
        signal,
      );
      await expect(service.execute(workspace, remove, false, signal)).rejects.toThrow("Confirm");
      const report = await service.execute(workspace, remove, true, signal);
      expect(report.files).toEqual([expect.objectContaining({ state: "applied" })]);
      // A plan is used once: before, a second execute re-planned and reached the server.
      await expect(service.execute(workspace, remove, true, signal)).rejects.toThrow(
        "Make a new preview",
      );
      expect(
        (await service.list(workspace, "workspace", signal)).find(
          (row) => row.change === seeded.shelved,
        )?.shelf,
      ).toBe(false);
    } finally {
      await p4?.close();
      await lab.stop();
    }
  }, 30000);

  test(`${native ? "native" : "CLI"}: an operation on a change with no files says so`, async () => {
    // R05-9: before, survey refused with "The selected files changed".
    const lab = await LabServer.start();
    let p4: P4 | undefined;
    try {
      await seed(lab);
      const cwd = lab.workspaceRoot("dev-main");
      const settings = { port: lab.p4port, user: "dev", client: "dev-main", cwd, env: lab.env() };
      p4 = new P4(
        native
          ? openTestHost(settings)
          : new CliTransport({ ...settings, executable: lab.toolchain.p4 }),
        { strict: true },
      );
      const service = new ChangelistService(p4, "fixture", "dev");
      const workspace = { client: "dev-main", Root: cwd };
      const signal = new AbortController().signal;
      const empty = await p4.createChange("Nothing in here");
      const row = (await service.list(workspace, "workspace", signal)).find(
        (item) => item.change === empty,
      )!;
      expect(row.count).toBe(0);
      for (const operation of [
        { kind: "shelve", change: empty },
        { kind: "lock", change: empty },
      ] as const)
        await expect(
          service.plan(
            workspace,
            { kind: "files", source: row, keys: [], all: true, operation },
            signal,
          ),
        ).rejects.toThrow(`Change ${empty} has no open files.`);
      await expect(
        service.plan(
          workspace,
          {
            kind: "files",
            source: row,
            keys: [],
            all: true,
            operation: { kind: "delete-shelf", change: empty },
          },
          signal,
        ),
      ).rejects.toThrow(`Change ${empty} has no shelved files.`);
    } finally {
      await p4?.close();
      await lab.stop();
    }
  }, 30000);
}

test("shared mutation gate stays held through cancellation acknowledgement and reconciliation", async () => {
  const lab = await LabServer.start();
  const shell = new ShellController(new UiStateStore(join(lab.base, "state.json")));
  const p4 = new P4(new CliTransport({ executable: lab.toolchain.p4, env: lab.env() }));
  const ws = { client: "dev-main", Root: lab.base };
  let finish!: () => void;
  let start!: () => void;
  const ready = new Promise<void>((resolve) => {
    start = resolve;
  });
  const release = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const service = new ChangelistService(p4, "gate", "dev");
  try {
    await shell.replace({
      key: "gate",
      user: "dev",
      initial: ws.client,
      transport: "test",
      manage: new WorkspaceService(p4, "gate"),
      changelists: service,
      workspaces: async () => [ws],
      queue: async () => [],
      diff: async () => [],
      close: () => p4.close(),
    });
    const pending = shell.runWorkspaceChange("held fixture", async (_service, signal) => {
      start();
      await release;
      signal.throwIfAborted();
    });
    void pending.result.catch(() => {});
    await ready;
    shell.operations.cancel(pending.id);
    expect(shell.operations.getSnapshot()[0]?.phase).toBe("cancelling");
    expect(() =>
      shell.runChangelistChange("overlap", { kind: "create", description: "never sent" }),
    ).toThrow("Wait");
    finish();
    await expect(pending.result).rejects.toHaveProperty("name", "AbortError");
    // Invalidated when the write started and again when its cancellation was acknowledged.
    expect(shell.query.version(shell.workspaceTag(ws.client))).toBe(2);
  } finally {
    finish?.();
    await shell.close();
    await lab.stop();
  }
});

test("changelist rules: confirmation, shelf side, targets, filters and review source", () => {
  const row: PendingRow = {
    change: 7,
    description: "x",
    client: "dev-main",
    user: "dev",
    shelf: true,
  };
  expect(needsConfirmation({ kind: "revert", change: 7 })).toBe(true);
  expect(needsConfirmation({ kind: "revert", change: 7, unchanged: true })).toBe(false);
  expect(needsConfirmation({ kind: "delete-shelf", change: 7 })).toBe(true);
  expect(needsConfirmation({ kind: "shelve", change: 7 })).toBe(false);
  // Shelf-side operations chosen on opened files act on the whole shelf.
  expect(
    fileRequest(
      row,
      { kind: "unshelve", change: 7, target: "default" },
      {
        shelf: false,
        keys: ["k"],
        whole: false,
      },
    ),
  ).toMatchObject({ all: true, keys: [] });
  expect(() =>
    fileRequest(row, { kind: "lock", change: 7 }, { shelf: true, keys: ["k"], whole: false }),
  ).toThrow("Switch to open files first");
  expect(() =>
    fileRequest(
      { ...row, shelf: false },
      { kind: "delete-shelf", change: 7 },
      {
        shelf: false,
        keys: [],
        whole: true,
      },
    ),
  ).toThrow("no shelved files");
  expect(() =>
    fileRequest(row, { kind: "lock", change: 7 }, { shelf: false, keys: [], whole: false }),
  ).toThrow(ChangelistRuleError);
  expect(parseChangeTarget(" default ")).toBe("default");
  expect(parseChangeTarget("12")).toBe(12);
  for (const bad of ["0", "-1", "1e3", "x", ""]) expect(() => parseChangeTarget(bad)).toThrow();
  expect(parseShelfFilter("")).toEqual({});
  expect(parseShelfFilter("alice //depot/my dir/...")).toEqual({
    user: "alice",
    path: "//depot/my dir/...",
  });
  expect(() => parseShelfFilter("a b")).toThrow();
  expect(reviewSourceFor(row, { shelf: false, client: "other" })).toEqual({
    kind: "shelved",
    change: 7,
  });
  expect(reviewSourceFor(row, { shelf: false, client: "dev-main" })).toEqual({
    kind: "pending",
    change: 7,
  });
  expect(() =>
    reviewSourceFor({ ...row, shelf: false }, { shelf: false, client: "other" }),
  ).toThrow("owning workspace");
});

test("changelist service: create ignores JobView jobs, raw destructive requests refuse, batches report per change, shelves are bounded", async () => {
  const lab = await LabServer.start();
  const cwd = lab.workspaceRoot("dev-main");
  const settings = { client: "dev-main", cwd };
  const p4 = new P4(new CliTransport({ executable: lab.toolchain.p4, env: lab.env(), cwd }), {
    strict: true,
  }).with({ client: "dev-main" });
  const signal = new AbortController().signal;
  try {
    const seeded = await seed(lab);
    const service = new ChangelistService(p4, "fixture", "dev");
    const workspace = { client: "dev-main", Root: cwd };
    const stock = (args: string[], stdin?: string) =>
      lab.p4(args, { ...settings, ...(stdin === undefined ? {} : { stdin }) });

    // JobView: the server pre-fills matching jobs into `change -o`.
    await stock(["job", "-i"], "Job: new\nStatus: open\nUser: dev\nDescription:\n\tFixture job\n");
    const user = (await stock(["user", "-o"])).stdout;
    await stock(
      ["user", "-i", "-f"],
      user.replace(/\nEmail:/, "\nJobView:\tstatus=open\n\nEmail:"),
    );
    expect((await stock(["change", "-o"])).stdout).toContain("job000001");
    const created = (
      await service.execute(workspace, { kind: "create", description: "No jobs" }, false, signal)
    ).created!;
    expect((await stock(["fixes", "-c", String(created)])).stdout.trim()).toBe("");
    expect((await stock(["change", "-o", String(created)])).stdout).not.toContain("job000001");

    // A raw request of a destructive kind never reaches the server; a harmless one runs.
    const rows = await service.list(workspace, "workspace", signal);
    const pending = rows.find((row) => row.change === seeded.pending)!;
    await expect(
      service.execute(
        workspace,
        {
          kind: "files",
          operation: { kind: "revert", change: seeded.pending },
          source: pending,
          keys: [],
          all: true,
        },
        true,
        signal,
      ),
    ).rejects.toThrow("Preview this operation");
    const shelfRow = rows.find((row) => row.change === seeded.shelved)!;
    await expect(
      service.execute(
        workspace,
        {
          kind: "files",
          operation: { kind: "delete-shelf", change: seeded.shelved },
          source: shelfRow,
          keys: [],
          all: true,
        },
        true,
        signal,
      ),
    ).rejects.toThrow("Preview this operation");
    expect((await stock(["opened", "-c", String(seeded.pending)])).stdout).toContain("src/util.ts");
    expect((await stock(["describe", "-S", "-s", String(seeded.shelved)])).stdout).toContain(
      "logo.bin",
    );

    // A batch reports a refused change and still applies the others.
    const report = await service.executeAll(
      workspace,
      [
        { kind: "delete", change: seeded.pending },
        { kind: "delete", change: created },
        {
          kind: "files",
          operation: { kind: "lock", change: seeded.pending },
          source: pending,
          keys: [],
          all: true,
        },
      ],
      false,
      signal,
    );
    expect(report.failed).toBe(true);
    expect(report.diagnostics[0]?.text).toContain(`Change ${seeded.pending}:`);
    expect((await stock(["changes", "-s", "pending", "-c", "dev-main"])).stdout).not.toContain(
      `Change ${created} `,
    );
    expect((await stock(["opened", "-c", String(seeded.pending)])).stdout).toContain("*locked*");

    // Other users' shelves: bounded by -m, filtered by user and path on the server.
    const alice = { user: "alice", client: "alice-main", cwd: lab.workspaceRoot("alice-main") };
    await lab.p4(["shelve", "-c", String(seeded.alicePending)], alice);
    const all = await service.shelves(workspace, {}, signal);
    expect(all.rows.map((row) => row.change)).toEqual([seeded.alicePending]);
    expect(all.more).toBe(false);
    // The newest shelf is alice's, so a one-change page has it and says more may exist.
    const first = await service.shelves(workspace, { max: 1 }, signal);
    expect(first).toMatchObject({ more: true, max: 1 });
    expect(first.rows.map((row) => row.change)).toEqual([seeded.alicePending]);
    expect((await service.shelves(workspace, { user: "nobody" }, signal)).rows).toEqual([]);
    expect((await service.shelves(workspace, { path: "//depot/assets/..." }, signal)).rows).toEqual(
      [],
    );
    expect(
      (await service.shelves(workspace, { user: "alice", path: "//depot/src/..." }, signal)).rows
        .length,
    ).toBe(1);
    await expect(service.shelves(workspace, { user: "-a" }, signal)).rejects.toThrow("user name");
    await expect(service.shelves(workspace, { path: "src/..." }, signal)).rejects.toThrow("//");
    await expect(service.shelves(workspace, { max: 0 }, signal)).rejects.toThrow("between");
  } finally {
    await p4.close();
    await lab.stop();
  }
}, 30000);
