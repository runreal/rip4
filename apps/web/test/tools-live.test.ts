import { setTimeout as delay } from "node:timers/promises";
import { readFile } from "node:fs/promises";
import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ProfileStore, UiStateStore, WorkspaceMutationCoordinator } from "@rip4/core";
import { LabServer, seed, type Seeded } from "@rip4/testkit";
import { openTestHost } from "../../../packages/p4-native/test/fixture-host.ts";
import type { TransportPool } from "../src/server/host-pool.ts";
import { DesktopTools, type NativeTools } from "../src/server/tools/index.ts";
import { WindowState } from "../src/server/window-state.ts";

// The desktop tool requests against the pinned official p4d: typed input is
// refused before core, plans are single use, and history rows open what core
// says a revision means.
let lab: LabServer, seeded: Seeded, state: WindowState, tools: DesktopTools;
const confirmed: string[] = [];

beforeAll(async () => {
  lab = await LabServer.start();
  seeded = await seed(lab);
  const root = lab.workspaceRoot("dev-main");
  const pool: TransportPool = { open: (s) => openTestHost(s), close: async () => {} };
  state = new WindowState({
    profiles: new ProfileStore(join(lab.base, "profiles.json")),
    ui: new UiStateStore(join(lab.base, "ui-state.json")),
    pool,
    notify: () => {},
    allowLocalReview: async () => root,
    trustServer: async () => false,
    coordinator: new WorkspaceMutationCoordinator(),
    env: lab.env(),
    cwd: root,
  });
  await state.save({ name: "Fixture", port: lab.p4port, user: "dev", client: "dev-main" });
  await state.connect(state.list("profiles").rows[0]!.id);
  expect(state.state()).toMatchObject({ connected: true, workspace: "dev-main", error: "" });
  const native: NativeTools = {
    authorize: async () => root,
    chooseFolder: async () => root,
    confirm: async (title) => (confirmed.push(title), true),
    integrate: async () => {},
    manual: { confirm: async () => false },
    finished: () => {},
  };
  tools = new DesktopTools(state.shell, native);
}, 60_000);
afterAll(async () => {
  tools?.close();
  await state?.close();
  await lab?.stop();
});

test("input that does not match the action's type never reaches core", async () => {
  await expect(tools.call("changes", { scope: "everything" })).rejects.toThrow(/Unsupported/);
  await expect(tools.call("no-such-tool", {})).rejects.toThrow(/Unsupported desktop tool/);
  await expect(tools.call("opened", { change: "not-a-handle" })).rejects.toThrow(/handle/);
  await expect(tools.call("resolve-plan", { mode: "auto", files: [] })).rejects.toThrow(
    /Unsupported/,
  );
  const page = await tools.call("changes", { scope: "workspace" });
  expect(page.rows.map((row) => row.label)).toContainEqual(
    expect.stringContaining(String(seeded.pending)),
  );
});

test("a changelist preview applies once; deleting a change with files is refused", async () => {
  const { plan } = await tools.call("change-plan", {
    action: "create",
    description: "Created from the desktop test",
  });
  expect(await tools.call("apply", { id: plan.id })).toEqual({
    notice: expect.stringMatching(/^Created change \d+$/),
  });
  await expect(tools.call("apply", { id: plan.id })).rejects.toThrow(/Preview again/);
  await expect(tools.call("apply", { id: plan.id })).rejects.toHaveProperty("code", "plan-stale");
  const created = await lab.p4(["changes", "-s", "pending", "-c", "dev-main"], { user: "dev" });
  expect(created.stdout.match(/Created from the desktop test/g)).toHaveLength(1);

  // The seeded pending change has open files; the library refuses before deleting.
  const rows = (await tools.call("changes", { scope: "workspace" })).rows;
  const pending = rows.find((row) => row.label.startsWith(`${seeded.pending} `))!;
  const remove = await tools.call("change-plan", { action: "delete", change: pending.id });
  await expect(tools.call("apply", { id: remove.plan.id })).rejects.toThrow(
    "Only an empty changelist can be deleted",
  );
  const still = await lab.p4(["changes", "-s", "pending", "-c", "dev-main"], { user: "dev" });
  expect(still.stdout).toContain(`Change ${seeded.pending} `);
}, 60_000);

test("a first revision opens its submitted change, where the file is an add", async () => {
  const top = await tools.call("browse", { view: "depot" });
  const depot = top.rows.find((row) => row.label === "depot")!;
  const listing = await tools.call("browse", { view: "depot", folder: depot.id });
  const readme = listing.rows.find((row) => row.label === "README.md")!;
  const history = await tools.call("history", { file: readme.id });
  expect(history.rows.map((row) => row.label)).toEqual([`#1 · change ${seeded.submitted[0]}`]);
  await tools.call("history-open", { id: history.rows[0]!.id });
  const review = state.shell.getSnapshot().review!;
  expect(review.source).toEqual({ kind: "submitted", change: seeded.submitted[0]! });
  expect(review.files.map((file) => [file.identity.path, file.action])).toEqual([
    ["//depot/README.md", "add"],
  ]);

  // A later revision opens against the one before it.
  const util = listing.rows.find((row) => row.label === "src")!;
  const src = await tools.call("browse", { view: "depot", folder: util.id });
  const app = src.rows.find((row) => row.label === "app.ts")!;
  const revisions = await tools.call("history", { file: app.id });
  await tools.call("history-open", { id: revisions.rows[0]!.id });
  expect(state.shell.getSnapshot().review!.source).toMatchObject({
    kind: "revisions",
    before: 1,
    after: 2,
  });
}, 60_000);

const stock = (args: string[], user = "dev", client = "dev-main") =>
  lab.p4(args, { user, client, cwd: lab.workspaceRoot(client) });
/**
 * Waits until the shell's query versions stop moving: a write refreshes the
 * workspace after it settles, and a refresh retires the window's handles.
 */
async function settle() {
  let context = state.shell.activeWorkspaceContext,
    steady = 0;
  for (let i = 0; i < 200 && steady < 6; i++) {
    if (context?.current()) steady++;
    else {
      context = state.shell.activeWorkspaceContext;
      steady = 0;
    }
    await delay(50);
  }
}
/** Applies a held plan and returns its notice and its per-file result rows. */
async function applied(id: string) {
  const reply = await tools.call("apply", { id });
  await settle();
  const report = reply.report ? await tools.call("report", { id: reply.report }) : undefined;
  return { notice: reply.notice, rows: report?.rows.map((row) => [row.label, row.detail]) ?? [] };
}
async function workspaceRow(...names: string[]) {
  await settle();
  let page = await tools.call("browse", { view: "workspace" });
  for (const name of names.slice(0, -1)) {
    const folder = page.rows.find((row) => row.label === name)!;
    page = await tools.call("browse", { view: "workspace", folder: folder.id });
  }
  return { row: page.rows.find((row) => row.label === names.at(-1))!, page };
}

test("a changelist file type change opens the ticked file with the checked type", async () => {
  const rows = (await tools.call("changes", { scope: "workspace" })).rows;
  const pending = rows.find((row) => row.label.startsWith(`${seeded.pending} `))!;
  const files = await tools.call("opened", { change: pending.id });
  const shout = files.rows.find((row) => row.label.endsWith("/shout.ts"))!;
  await expect(
    tools.call("change-plan", {
      action: "type",
      change: pending.id,
      files: [shout.id],
      type: "text plus",
    }),
  ).rejects.toThrow(/Perforce file type/);
  const { plan } = await tools.call("change-plan", {
    action: "type",
    change: pending.id,
    files: [shout.id],
    type: "binary+l",
  });
  expect(plan.notice).toBe("New file type: binary+l");
  const result = await applied(plan.id);
  expect(result.notice).toMatch(/^Completed/);
  expect(result.rows).toContainEqual(["//depot/src/shout.ts", "applied"]);
  expect((await stock(["opened", "//depot/src/shout.ts"])).stdout).toContain("(binary+l)");
  expect((await stock(["opened", "//depot/src/util.ts"])).stdout).toContain("(text)");
}, 60_000);

test("other users' shelves filter by user and depot path, and one opens for review", async () => {
  await stock(["shelve", "-c", String(seeded.alicePending)], "alice", "alice-main");
  const shelves = async (filter?: string) =>
    (await tools.call("changes", { scope: "shared", ...(filter ? { filter } : {}) })).rows.map(
      (row) => row.label.split(" · ")[0],
    );
  const alice = String(seeded.alicePending);
  expect(await shelves()).toContain(alice);
  // dev's own shelf is not another user's.
  expect(await shelves()).not.toContain(String(seeded.shelved));
  expect(await shelves("alice")).toEqual([alice]);
  expect(await shelves("bob")).toEqual([]);
  expect(await shelves("//depot/src/...")).toEqual([alice]);
  expect(await shelves("alice //depot/assets/...")).toEqual([]);
  await expect(shelves("alice bob")).rejects.toThrow(/one user name/);
  await expect(shelves("alice depot/src")).rejects.toThrow(/one user name/);
  const page = await tools.call("changes", { scope: "shared", filter: "alice", max: 1 });
  expect(page).toMatchObject({ more: true, max: 1, total: 1 });
  const row = page.rows[0]!;
  expect(row.detail).toContain("alice@alice-main");
  const files = await tools.call("opened", { change: row.id, shelf: true });
  expect(files.rows.map((file) => file.label)).toEqual(["//depot/src/app.ts"]);
  await tools.call("change-review", { change: row.id, shelf: true });
  expect(state.shell.getSnapshot().review?.source).toEqual({
    kind: "shelved",
    change: seeded.alicePending,
  });
}, 60_000);

test("a sync to a changelist number moves the have list there and reports each file", async () => {
  const { row: app } = await workspaceRow("src", "app.ts");
  await expect(
    tools.call("sync-plan", { mode: "normal", file: app.id, revision: "head" }),
  ).rejects.toThrow(/positive submitted changelist number/);
  const { plan } = await tools.call("sync-plan", {
    mode: "normal",
    file: app.id,
    revision: String(seeded.submitted[0]),
  });
  const result = await applied(plan.id);
  expect(result.notice).toBe("Updated 1 files");
  expect(result.rows).toEqual([
    ["Sync finished · 1 updated · 0 errors", undefined],
    ["//depot/src/app.ts#1", "updated"],
  ]);
  expect((await stock(["have", "//depot/src/app.ts"])).stdout).toContain("//depot/src/app.ts#1");
  const again = (await workspaceRow("src", "app.ts")).row;
  const back = await tools.call("sync-plan", { mode: "normal", file: again.id });
  await applied(back.plan.id);
  expect((await stock(["have", "//depot/src/app.ts"])).stdout).toContain("//depot/src/app.ts#2");
}, 60_000);

test("a file moves into another browsed folder of the workspace", async () => {
  const { row: logo } = await workspaceRow("assets", "logo.bin");
  const { row: src } = await workspaceRow("src");
  const { plan } = await tools.call("file-plan", {
    action: "move",
    file: logo.id,
    folder: src.id,
    name: "logo-moved.bin",
  });
  const preview = await tools.call("preview", { id: plan.id });
  expect(preview.rows.map((row) => [row.label, row.detail])).toEqual([
    ["//depot/assets/logo.bin", "move"],
    ["//depot/src/logo-moved.bin", "Destination"],
  ]);
  const result = await applied(plan.id);
  expect(result.notice).toMatch(/^Completed/);
  const opened = (await stock(["opened", "//depot/src/logo-moved.bin"])).stdout;
  expect(opened).toContain("move/add");
}, 60_000);

test("add on a folder scans it and opens the chosen new files", async () => {
  const root = lab.workspaceRoot("dev-main");
  await mkdir(join(root, "fresh", "deep"), { recursive: true });
  await writeFile(join(root, "fresh", "one.txt"), "one\n");
  await writeFile(join(root, "fresh", "deep", "two.txt"), "two\n");
  await writeFile(join(root, "outside.txt"), "not in the folder\n");
  const { row: fresh } = await workspaceRow("fresh");
  await expect(
    tools.call("scan", { mode: "clean", folder: fresh.id, only: "add" }),
  ).rejects.toThrow(/workspace folder/);
  const scan = await tools.call("scan", { mode: "reconcile", folder: fresh.id, only: "add" });
  expect(scan.total).toBe(2);
  const candidates = await tools.call("candidates", {});
  expect(candidates.rows.map((row) => [row.label, row.detail]).sort()).toEqual([
    ["//depot/fresh/deep/two.txt", "add"],
    ["//depot/fresh/one.txt", "add"],
  ]);
  const { plan } = await tools.call("scan-plan", { files: [], all: true });
  expect(plan.count).toBe(2);
  const result = await applied(plan.id);
  expect(result.notice).toMatch(/^Completed/);
  const opened = (await stock(["opened"])).stdout;
  expect(opened).toContain("//depot/fresh/one.txt#1 - add");
  expect(opened).toContain("//depot/fresh/deep/two.txt#1 - add");
  expect(opened).not.toContain("outside.txt");
}, 60_000);

async function newChange(description: string, client = "dev-main") {
  const created = await lab.p4(["change", "-i"], {
    user: "dev",
    client,
    cwd: lab.workspaceRoot(client),
    stdin: `Change: new\n\nClient: ${client}\n\nUser: dev\n\nDescription:\n\t${description}\n`,
  });
  return Number(/Change (\d+) created/.exec(created.stdout)![1]);
}
async function changeRow(change: number) {
  await settle();
  const rows = (await tools.call("changes", { scope: "workspace" })).rows;
  return rows.find((row) => row.label.startsWith(`${change} `))!.id;
}
/** Previews, reviews and applies a submit of an inventory's selection. */
async function submitted(inventory: string) {
  const { plan } = await tools.call("submit-plan", { inventory });
  await tools.call("submit-review", { id: plan.id });
  const reply = await tools.call("apply", { id: plan.id });
  await settle();
  return { reply, report: await tools.call("report", { id: reply.report! }) };
}

test("an out-of-date submit stays pending; sync then resolve, and a fresh retry submits", async () => {
  const main = lab.workspaceRoot("dev-main"),
    feature = lab.workspaceRoot("dev-feature");
  await mkdir(join(main, "wp5"), { recursive: true });
  await writeFile(join(main, "wp5", "ood.txt"), "a\nb\nc\n");
  const base = await newChange("WP5 base");
  await stock(["add", "-c", String(base), "wp5/ood.txt"]);
  await stock(["submit", "-c", String(base)]);
  await stock(["sync", "//depot/wp5/ood.txt"], "dev", "dev-feature");
  await stock(["edit", "//depot/wp5/ood.txt"], "dev", "dev-feature");
  await writeFile(join(feature, "wp5", "ood.txt"), "a\nb\ntheirs\n");
  await stock(["submit", "-d", "WP5 upstream", "//depot/wp5/ood.txt"], "dev", "dev-feature");
  const change = await newChange("WP5 out of date");
  await stock(["edit", "-c", String(change), "wp5/ood.txt"]);
  await writeFile(join(main, "wp5", "ood.txt"), "ours\nb\nc\n");

  const inventory = await tools.call("submit-inventory", { change: await changeRow(change) });
  expect(inventory).toMatchObject({ total: 1, selected: 1, description: "WP5 out of date" });
  const refused = await submitted(inventory.inventory);
  expect(refused.reply.notice).toMatch(new RegExp(`^pending change ${change} · out-of-date`));
  expect(refused.report.submit).toMatchObject({
    state: "pending",
    issue: "out-of-date",
    headline: `Change ${change} is still pending`,
    sync: true,
  });
  const target = refused.report.submit!.target!;

  const sync = await tools.call("sync-resolve-plan", { target });
  // The open file is not changed by the sync, only scheduled for resolve (core counts it).
  expect((await applied(sync.plan.id)).notice).toBe(
    "1 file to resolve · //depot/wp5/ood.txt#2 - is opened and not being changed",
  );
  const resolves = await tools.call("resolve", { target });
  expect(resolves).toMatchObject({ total: 1, unmapped: 0, change: String(change) });
  expect(resolves.rows[0]!.detail).toContain("//depot/wp5/ood.txt#2");
  const { plan } = await tools.call("resolve-plan", {
    mode: "merge",
    files: [],
    preview: resolves.preview,
  });
  const resolved = await applied(plan.id);
  expect(resolved.notice).toMatch(/^Resolve finished/);
  expect(resolved.rows[0]).toEqual(["1 resolved records · 0 remaining", undefined]);
  expect((await tools.call("resolve", { target })).total).toBe(0);
  expect(await readFile(join(main, "wp5", "ood.txt"), "utf8")).toBe("ours\nb\ntheirs\n");

  const retry = await tools.call("submit-inventory", { target });
  const done = await submitted(retry.inventory);
  expect(done.report.submit).toMatchObject({ state: "submitted" });
  expect(done.reply.notice).toBe(
    `submitted change ${done.report.submit!.headline.split(" ").at(-1)}`,
  );
  expect(done.report.rows.map((row) => row.label)).not.toContain(done.report.submit!.headline);
  expect((await stock(["changes", "-s", "submitted", "-m", "1"])).stdout).toContain(
    "WP5 out of date",
  );
  // The submit renumbered the change its final review had open: the window moved off
  // it without an error, and the submitted change is not read again as pending.
  expect(state.state()).toMatchObject({ error: "" });
  expect(state.shell.getSnapshot().review?.source).not.toEqual({ kind: "pending", change });
  await expect(tools.call("submit-inventory", { target: retry.target })).rejects.toThrow(
    /no longer available/,
  );
}, 90_000);

test("a moved pair is selected and submitted together", async () => {
  const main = lab.workspaceRoot("dev-main");
  await mkdir(join(main, "wp5"), { recursive: true });
  await writeFile(join(main, "wp5", "pair.txt"), "pair\n");
  const base = await newChange("WP5 pair base");
  await stock(["add", "-c", String(base), "wp5/pair.txt"]);
  await stock(["submit", "-c", String(base)]);
  const change = await newChange("WP5 moved pair");
  await stock(["edit", "-c", String(change), "wp5/pair.txt"]);
  await stock(["move", "-c", String(change), "wp5/pair.txt", "wp5/paired.txt"]);

  const inventory = await tools.call("submit-inventory", { change: await changeRow(change) });
  expect(inventory.rows.map((row) => row.label).sort()).toEqual([
    "//depot/wp5/pair.txt",
    "//depot/wp5/paired.txt",
  ]);
  const toggle = (row: number) =>
    tools.call("submit-files", { inventory: inventory.inventory, toggle: inventory.rows[row]!.id });
  expect((await toggle(0)).selected).toBe(0);
  expect((await toggle(1)).selected).toBe(2);
  expect((await toggle(1)).checked).toEqual([]);
  await expect(tools.call("submit-plan", { inventory: inventory.inventory })).rejects.toThrow(
    /No files to submit/,
  );
  expect((await toggle(0)).selected).toBe(2);
  const done = await submitted(inventory.inventory);
  expect(done.report.submit).toMatchObject({ state: "submitted" });
  const described = (await stock(["describe", "-s", String(change)])).stdout;
  expect(described).toContain("//depot/wp5/paired.txt#1 move/add");
  expect(described).toContain("//depot/wp5/pair.txt#2 move/delete");
}, 90_000);

test("history searches by user, depot path and change range; a local path is refused", async () => {
  const [first, second] = seeded.submitted as [number, number];
  const labels = async (input: Record<string, string>) =>
    (await tools.call("history", input)).rows.map((row) => row.label);
  expect(await labels({ user: "alice" })).toEqual([`${second} · Import greet explicitly`]);
  expect(
    await labels({ path: "//depot/src/...", from: String(first), to: String(second) }),
  ).toEqual([`${second} · Import greet explicitly`, `${first} · Initial import`]);
  expect(await labels({ path: "//depot/README.md", to: String(second) })).toEqual([
    `${first} · Initial import`,
  ]);
  for (const input of [
    { path: lab.workspaceRoot("dev-main") },
    { path: "//depot/src/app.ts#2" },
    { user: "alice bob" },
    { from: "3", to: "2" },
  ])
    await expect(tools.call("history", input)).rejects.toThrow(/depot path|user|not be after/);
  await expect(tools.call("history", { path: "x".repeat(1025) })).rejects.toThrow(/Invalid path/);
}, 60_000);

test("the selected review file's revisions compare as a revision review", async () => {
  tools.review = (call) => state.reviewTool(call);
  const page = await tools.call("history", { user: "alice" });
  await tools.call("history-open", { id: page.rows[0]!.id });
  for (let i = 0; i < 100 && !state.shell.getSnapshot().reviewFile; i++) await delay(50);
  const versions = await tools.call("review-versions", {});
  expect(versions.path).toBe("//depot/src/app.ts");
  expect(versions.rows.map((row) => row.label)).toEqual([
    `#2 · change ${seeded.submitted[1]} · alice`,
    `#1 · change ${seeded.submitted[0]} · dev`,
  ]);
  await tools.call("history-compare", {
    before: versions.rows[1]!.id,
    after: versions.rows[0]!.id,
  });
  expect(state.state().heading).toBe("//depot/src/app.ts#1 → #2");
  // The stream reads the comparison's patch by its file handle once core has loaded it.
  let row = state.list("files").rows[0]!;
  for (let i = 0; i < 100 && !row.review?.patch; i++) {
    await delay(50);
    row = state.list("files").rows[0]!;
  }
  const patch = await tools.call("review-patch", { file: row.id, index: 0 });
  expect(patch.diff).toBe(row.review!.patch!.id);
  expect(patch.text).toContain("+import { greet } from './util';");
}, 60_000);
