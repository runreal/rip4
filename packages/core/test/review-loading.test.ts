import { setTimeout as delay } from "node:timers/promises";
import { expect, test } from "vite-plus/test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LabServer, seed } from "@rip4/testkit";
import { CliTransport, P4, type Transport } from "@rip4/p4";
import { DiffEngine, ReviewSession, RevisionCache } from "@rip4/review";
import { DIFF_BUDGET_SUMMARY, ShellController, UiStateStore } from "../src/index.ts";

const until = async (check: () => boolean, ms = 15_000) => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("Timed out");
    await delay(10);
  }
};

async function reviewShell(files: number, lines: (i: number) => number, diffs: DiffEngine) {
  const lab = await LabServer.start();
  await seed(lab);
  const shell = new ShellController(new UiStateStore(join(lab.base, "ui-state.json")));
  const workspace = { client: "dev-main", Root: lab.workspaceRoot("dev-main") };
  const dev = { user: "dev", client: workspace.client, cwd: workspace.Root };
  await mkdir(join(workspace.Root, "many"));
  const names = Array.from({ length: files }, (_, i) => `many/${String(i).padStart(3, "0")}.ts`);
  const body = (i: number, changed: boolean) =>
    Array.from(
      { length: lines(i) },
      (_, line) => `row ${i} ${line} ${changed && line % 23 === 2 ? "REVISED" : "BASE"}`,
    ).join("\n") + "\n";
  for (const [i, name] of names.entries())
    await writeFile(join(workspace.Root, name), body(i, false));
  await lab.p4(["add", ...names], dev);
  await lab.p4(["submit", "-d", "many base"], dev);
  const out = await lab.p4(["change", "-i"], {
    ...dev,
    stdin: "Change: new\n\nClient: dev-main\n\nUser: dev\n\nDescription:\n\tmany\n",
  });
  const change = Number(/Change (\d+) created/.exec(out.stdout)![1]);
  await lab.p4(["edit", "-c", String(change), ...names], dev);
  for (const [i, name] of names.entries())
    await writeFile(join(workspace.Root, name), body(i, true));
  const cli = new CliTransport({
    port: lab.p4port,
    ...dev,
    env: lab.env(),
    executable: lab.toolchain.p4,
  });
  const commands: string[] = [];
  const wrap = (base: Transport): Transport => ({
    kind: base.kind,
    persistent: base.persistent,
    with: (settings) => wrap(base.with(settings)),
    close: () => base.close(),
    run(command, args, options) {
      commands.push(command);
      return base.run(command, args, options);
    },
  });
  const p4 = new P4(wrap(cli));
  const cache = new RevisionCache();
  await shell.replace({
    key: "lab",
    initial: workspace.client,
    user: "dev",
    transport: cli.kind,
    workspaces: async () => [workspace],
    queue: async () => [],
    review: (_, source, signal) =>
      ReviewSession.open(
        p4,
        source,
        { server: lab.p4port, root: workspace.Root, cache, diffs },
        signal,
      ),
    close: () => p4.close(),
  });
  await until(() => shell.getSnapshot().status === "ready");
  return {
    shell,
    commands,
    change,
    root: workspace.Root,
    names,
    body,
    stop: async () => {
      await shell.close();
      diffs.close();
      await lab.stop();
    },
  };
}

test("visible review files load in one batch: one print for 40 files, mappings from the manifest", async () => {
  const { shell, commands, change, stop } = await reviewShell(40, () => 60, new DiffEngine());
  try {
    await shell.openReview({ kind: "pending", change });
    await until(() => !!shell.getSnapshot().diffs[0]?.patch);
    const keys = shell.getSnapshot().review!.files.map((file) => file.identity.key);
    expect(keys).toHaveLength(40);
    // The selected file's neighbour loads with the visible files, in the same batch.
    await delay(30);
    commands.length = 0;
    shell.showReviewFiles(keys);
    await until(() => Object.keys(shell.getSnapshot().reviewCounts).length === 40);
    await delay(200);
    // The manifest's fstat brought the mappings, so the window needs one print (R06-9).
    expect(commands).toEqual(["print"]);
    const snapshot = shell.getSnapshot();
    expect(Object.keys(snapshot.reviewDiffs).sort()).toEqual([...keys].sort());
    for (const key of keys) {
      expect(snapshot.reviewDiffs[key]!.patch).toContain("REVISED");
      expect(snapshot.reviewCounts[key]).toEqual({ additions: 3, deletions: 3 });
    }
    // Selecting a loaded file issues nothing.
    commands.length = 0;
    await shell.selectReviewFile(keys[20]!);
    expect(shell.getSnapshot().diffs[0]).toBe(snapshot.reviewDiffs[keys[20]!]!);
    expect(commands).toEqual([]);

    // Notes are listed per file and placed against each file's loaded diff, not only the selected one.
    await shell.selectReviewFile(keys[3]!);
    await shell.notes.write({
      action: "add",
      kind: "comment",
      scope: "line",
      side: "new",
      start: 3,
      end: 3,
      text: "On file three",
    });
    await shell.selectReviewFile(keys[20]!);
    const notes = await shell.notes.list();
    expect(notes.inline).toEqual([]);
    expect(notes.byFile[keys[3]!]?.map((note) => [note.selected, note.placement])).toEqual([
      [false, { start: 3, end: 3 }],
    ]);
    expect(commands).toEqual([]);
  } finally {
    await stop();
  }
}, 60_000);

test("a selected file over its diff budget is not kept, and selecting it again recovers", async () => {
  // R06-10: the result "exceeded computation budget" used to be kept for the
  // selected file, so selecting it again showed the same failure.
  const diffs = new DiffEngine({ budgetMs: 5 });
  const { shell, change, stop } = await reviewShell(3, (i) => (i === 0 ? 12_000 : 20), diffs);
  try {
    await shell.openReview({ kind: "pending", change });
    await until(() => !!shell.getSnapshot().diffs[0] && !shell.getSnapshot().reviewLoading);
    const [large, small] = shell.getSnapshot().review!.files.map((file) => file.identity.key);
    expect(shell.getSnapshot().reviewFile).toBe(large);
    expect(shell.getSnapshot().diffs[0]!.summary).toBe(DIFF_BUDGET_SUMMARY);
    shell.showReviewFiles([large!, small!]);
    await until(() => !!shell.getSnapshot().reviewDiffs[small!]);
    expect(shell.getSnapshot().reviewDiffs[large!]).toBeUndefined();
    diffs.budgetMs = 20_000;
    await shell.selectReviewFile(large!);
    expect(shell.getSnapshot().diffs[0]!.patch).toContain("REVISED");
    expect(shell.getSnapshot().reviewDiffs[large!]).toBe(shell.getSnapshot().diffs[0]!);
  } finally {
    await stop();
  }
}, 60_000);

test("a file list's counts keep no diffs, and a reopened review counts unchanged files with no print", async () => {
  const { shell, commands, change, root, names, body, stop } = await reviewShell(
    30,
    () => 40,
    new DiffEngine(),
  );
  try {
    await shell.openReview({ kind: "pending", change });
    await until(() => !!shell.getSnapshot().diffs[0]?.patch);
    const keys = shell.getSnapshot().review!.files.map((file) => file.identity.key);
    shell.showReviewFiles([], keys);
    await until(() => Object.keys(shell.getSnapshot().reviewCounts).length === 30);
    // Only the selected file and its neighbour are kept as diffs.
    expect(Object.keys(shell.getSnapshot().reviewDiffs).length).toBeLessThanOrEqual(2);
    expect(shell.getSnapshot().reviewCounts[keys[10]!]).toEqual({ additions: 2, deletions: 2 });

    // One file changes on disk; the rest are counted from what is known.
    await writeFile(
      join(root, names[10]!),
      body(10, true).replace("row 10 0 BASE", "row 10 0 EDIT"),
    );
    await shell.openReview({ kind: "pending", change });
    await until(() => !!shell.getSnapshot().diffs[0]?.patch);
    await delay(150);
    commands.length = 0;
    shell.showReviewFiles([], keys);
    await until(() => Object.keys(shell.getSnapshot().reviewCounts).length === 30);
    await delay(200);
    // Depot sides come from the revision cache, mappings from the manifest: no command at all.
    expect(commands).toEqual([]);
    expect(shell.getSnapshot().reviewCounts[keys[10]!]).toEqual({ additions: 3, deletions: 3 });
    expect(shell.getSnapshot().reviewCounts[keys[11]!]).toEqual({ additions: 2, deletions: 2 });
  } finally {
    await stop();
  }
}, 60_000);

test("selectReviewFile preserves loaded diffs and counts when diff options have not changed (A5)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "rip4-a5-"));
  const loadCalls: {
    key: string;
    context: number | "file" | undefined;
    whitespace: "exact" | "ignore" | undefined;
  }[] = [];
  const fakeFiles = [
    {
      identity: { path: "//depot/a.ts", key: "//depot/a.ts" },
      action: "edit",
      type: "text",
      oldLabel: "#1",
      newLabel: " (workspace)",
    },
    {
      identity: { path: "//depot/b.ts", key: "//depot/b.ts" },
      action: "edit",
      type: "text",
      oldLabel: "#1",
      newLabel: " (workspace)",
    },
  ];
  const makeDiff = (key: string, ctx: number | "file" = 3) => ({
    depotFile: key,
    action: "edit",
    type: "text",
    oldLabel: "#1",
    newLabel: " (workspace)",
    patch: `--- ${key}\n+++ ${key}\n@@ -1 +1 @@\n-old\n+new-${ctx}\n`,
    binary: false,
    additions: 1,
    deletions: 1,
  });
  const fakeReview = {
    source: { kind: "pending" as const, change: 10 },
    files: fakeFiles,
    async load(
      key: string,
      _signal: AbortSignal,
      opts?: { context?: number | "file"; whitespace?: "exact" | "ignore" },
    ) {
      loadCalls.push({ key, context: opts?.context, whitespace: opts?.whitespace });
      return makeDiff(key, opts?.context ?? 3);
    },
    async loadMany() {},
    restrict() {
      return this;
    },
  };
  const shell = new ShellController(new UiStateStore(join(dir, "ui.json")));
  try {
    await shell.replace({
      key: "test-a5",
      user: "dev",
      transport: "cli",
      initial: "ws",
      workspaces: async () => [{ client: "ws", Root: dir }],
      queue: async () => [
        {
          source: { kind: "pending", change: 10 },
          title: "Pending",
          owner: "dev",
          client: "ws",
          local: true,
        },
      ],
      review: async () => fakeReview as never,
      close: async () => {},
    });
    await shell.selectReviewFile("//depot/a.ts", { context: 3, whitespace: "exact" });
    await shell.selectReviewFile("//depot/b.ts", { context: 3, whitespace: "exact" });
    expect(Object.keys(shell.getSnapshot().reviewDiffs).sort()).toEqual([
      "//depot/a.ts",
      "//depot/b.ts",
    ]);
    expect(shell.getSnapshot().reviewCounts["//depot/a.ts"]).toEqual({
      additions: 1,
      deletions: 1,
    });
    expect(shell.getSnapshot().reviewCounts["//depot/b.ts"]).toEqual({
      additions: 1,
      deletions: 1,
    });

    // Selecting a.ts again with identical prefs hits the cache without wiping reviewDiffs/reviewCounts.
    const countBefore = loadCalls.length;
    await shell.selectReviewFile("//depot/a.ts", { context: 3, whitespace: "exact" });
    expect(loadCalls.length).toBe(countBefore);
    expect(Object.keys(shell.getSnapshot().reviewDiffs).sort()).toEqual([
      "//depot/a.ts",
      "//depot/b.ts",
    ]);

    // Changing context wipes the cache and reloads with the new context.
    await shell.selectReviewFile("//depot/a.ts", { context: 12, whitespace: "exact" });
    expect(loadCalls.length).toBe(countBefore + 1);
    expect(shell.getSnapshot().reviewDiffs["//depot/a.ts"]?.patch).toContain("new-12");
    expect(shell.getSnapshot().reviewDiffs["//depot/b.ts"]).toBeUndefined();
  } finally {
    await shell.close();
    await rm(dir, { recursive: true, force: true });
  }
});
