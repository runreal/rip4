import { setTimeout as delay } from "node:timers/promises";
// Slice 16 WP4 end to end: workspace, changelist and file tools served by
// rip4 --web against the pinned official p4d, every result checked with stock p4.
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { Page } from "playwright";
import { LabServer, seed } from "@rip4/testkit";
import { ProfileStore } from "@rip4/core";
import { poll, wait, WebRun, type ConsentShown } from "./web.ts";

const log = (scope: string) => console.log(`Web tools: ${scope}`);
let run: WebRun | undefined;
const panel = (page: Page) => page.getByRole("region", { name: "Workspace tools" });
const tab = (page: Page, name: string) =>
  panel(page)
    .getByRole("navigation", { name: "Tool tabs" })
    .getByRole("button", { name, exact: true })
    .click(wait);
const button = (page: Page, name: string | RegExp) =>
  panel(page).getByRole("button", { name, exact: typeof name === "string" });
const dialog = (page: Page) => page.getByRole("dialog", { name: "Confirm command preview" });
const result = (page: Page) => panel(page).getByRole("region", { name: "Operation result" });
const state = (page: Page) => run!.state(page);
async function apply(page: Page, label: RegExp) {
  await dialog(page).waitFor(wait);
  const before = (await state(page)).toolRevision;
  await dialog(page).getByRole("button", { name: "Apply preview" }).click(wait);
  await poll(
    () => state(page),
    (s) => s.toolRevision !== before && label.test(s.toolNotice),
    `apply ${label}`,
  );
  await dialog(page).waitFor({ state: "hidden", ...wait });
  await noErrorBanner(page, `after ${label}`);
}
/** A successful write and the refresh it starts show no error (a superseded read is dropped). */
async function noErrorBanner(page: Page, where: string) {
  await delay(1200);
  const alert = page.getByRole("alert");
  if (await alert.isVisible()) throw new Error(`error banner ${where}: ${await alert.innerText()}`);
}

const lab = await LabServer.start();
try {
  const seeded = await seed(lab);
  const root = lab.workspaceRoot("tools16");
  await mkdir(root, { recursive: true });
  const stock = (args: string[], client = "dev-main", user = "dev") =>
    lab.p4(args, { client, user, cwd: lab.workspaceRoot(client) });
  // Another user's shelf to filter for and review.
  await stock(["shelve", "-c", String(seeded.alicePending)], "alice-main", "alice");
  const profiles = join(lab.base, "web profiles");
  await new ProfileStore(join(profiles, "connections.json")).save({
    name: "Tools fixture",
    port: lab.p4port,
    user: "dev",
    client: "dev-main",
  });
  // Consents answered in the page as the user would; any other consent is left
  // open (and fails the wait that follows) and recorded for the check below.
  const expected = (shown: ConsentShown) =>
    (shown.kind === "local-root" && shown.detail.includes(lab.base + "/ws/")) ||
    (shown.kind === "write" &&
      shown.accept === "Apply reviewed operation" &&
      shown.detail.includes("preview items"));
  const picks: string[] = [];
  run = await WebRun.start({
    env: { ...lab.env({ client: "dev-main" }), RIP4_CONFIG_DIR: profiles },
    base: lab.base,
    consent: (shown) => (expected(shown) ? true : undefined),
    // The workspace folder is chosen in the page's path browser.
    pick: (kind) => {
      picks.push(kind);
      return kind === "workspace-root" ? root : undefined;
    },
  });
  try {
    const page = run.page;
    await page.getByRole("button", { name: /^Tools fixture/ }).click(wait);
    await page.getByText("now with shouting", { exact: false }).first().waitFor(wait);
    await page.getByRole("button", { name: "Workspace tools", exact: true }).click(wait);

    // Create from a template workspace: the form comes from `client -t dev-main`.
    await button(page, "New workspace").click(wait);
    await panel(page).getByLabel("Workspace name").fill("tools16");
    await panel(page).getByLabel("Template workspace (optional)").fill("dev-main");
    await button(page, "Load template").click(wait);
    await poll(
      () => panel(page).getByLabel("View mappings").inputValue(),
      (value) => value === "//depot/... //tools16/...",
      "template view",
    );
    assert.equal(await panel(page).getByLabel("LineEnd").inputValue(), "unix");
    await button(page, "Choose workspace folder").click(wait);
    await panel(page).getByText(root, { exact: true }).waitFor(wait);
    await button(page, "Preview workspace creation").click(wait);
    await dialog(page).getByText("Template", { exact: true }).waitFor(wait);
    await apply(page, /Create workspace: Workspace created/);
    await poll(
      () => state(page),
      (s) => s.workspace === "tools16",
      "new active workspace",
    );
    const form = (await stock(["client", "-o", "tools16"])).stdout;
    assert.match(form, /^Root:\s+.*tools16$/m);
    assert.match(form, /^Options:\s+noallwrite noclobber nocompress unlocked nomodtime rmdir\b/m);
    assert.match(form, /^View:\n\s+\/\/depot\/\.\.\. \/\/tools16\/\.\.\.$/m);
    log("create from a template workspace (client -o checked)");

    // Sync to an older change; the result lists each file.
    const first = String(seeded.submitted[0]);
    await panel(page).getByLabel("Sync to changelist (blank for head)").fill(first);
    await button(page, "Preview sync").click(wait);
    await dialog(page)
      .getByText(new RegExp(`Exact scope at change ${first}$`))
      .waitFor(wait);
    await apply(page, /Sync preview: Updated/);
    await result(page).getByText("//depot/src/app.ts#1", { exact: true }).waitFor(wait);
    const have = (await stock(["have"], "tools16")).stdout;
    assert.match(have, /\/\/depot\/src\/app\.ts#1 /);
    assert.doesNotMatch(have, /app\.ts#2/);
    await panel(page)
      .getByText(/^Behind head: /)
      .waitFor(wait);
    log("sync to an older change (p4 have checked), per-file report, behind-head header");
    await page
      .getByRole("region", { name: "Workspaces" })
      .getByRole("button", { name: /^dev-main/ })
      .click(wait);
    await poll(
      () => state(page),
      (s) => s.workspace === "dev-main",
      "restore workspace",
    );

    // Other users' shelves, filtered on the server by user; review one.
    await tab(page, "Changes");
    await panel(page).getByLabel("Changelists").selectOption("shared");
    const alice = button(page, new RegExp(`^${seeded.alicePending} · Rename main to run`));
    await alice.waitFor(wait);
    await panel(page).getByLabel("Shelf filter (user and/or //depot/path)").fill("nobody");
    await button(page, "Apply shelf filter").click(wait);
    await alice.waitFor({ state: "detached", ...wait });
    await panel(page).getByLabel("Shelf filter (user and/or //depot/path)").fill("alice");
    await button(page, "Apply shelf filter").click(wait);
    await alice.click(wait);
    await button(page, "Review changelist").click(wait);
    await page.getByTestId("real-diff").getByText("run()", { exact: false }).first().waitFor(wait);
    log("filter shelves by user and review another user's shelf");

    // A whole changelist shelves without ticking a file.
    await panel(page).getByLabel("Changelists").selectOption("workspace");
    const pending = new RegExp(`^${seeded.pending} · WIP: shout the greeting`);
    await button(page, pending).click(wait);
    await poll(
      () => panel(page).getByLabel("Changelist description").inputValue(),
      (value) => value === "WIP: shout the greeting",
      "description prefill",
    );
    await panel(page)
      .getByRole("checkbox", { name: /shout\.ts/ })
      .waitFor(wait);
    await button(page, "Preview shelve").click(wait);
    await dialog(page).getByText("2 items in this preview").waitFor(wait);
    await apply(page, /shelve · \d+: Completed/);
    const shelf = (await stock(["describe", "-S", "-s", String(seeded.pending)])).stdout;
    assert.match(shelf, /\/\/depot\/src\/util\.ts#\d+ edit/);
    assert.match(shelf, /\/\/depot\/src\/shout\.ts#\d+ add/);
    log("shelve a whole change without ticking files (describe -S checked)");

    // A file type change on the ticked file only.
    await button(page, pending).click(wait);
    await panel(page)
      .getByRole("checkbox", { name: /shout\.ts/ })
      .check(wait);
    await panel(page).getByLabel("New file type").fill("binary+l");
    await button(page, "Preview type change").click(wait);
    await apply(page, /type · \d+: Completed/);
    await result(page).getByText("//depot/src/shout.ts", { exact: true }).waitFor(wait);
    assert.match((await stock(["opened", "src/shout.ts"])).stdout, /\(binary\+l\)/);
    assert.match((await stock(["opened", "src/util.ts"])).stdout, /\(text\)/);
    log("change a file type (p4 opened checked), per-file report");

    // Filter names as typed, a key at a time: the field keeps its text and focus
    // (a blocked panel used to disable it, and "r" then reached the Refresh shortcut).
    await tab(page, "Files");
    await button(page, /^assets/).waitFor(wait);
    const filter = panel(page).getByLabel("Filter names");
    const revision = (await state(page)).toolRevision;
    await filter.click(wait);
    await filter.pressSequentially("src", { delay: 60 });
    await button(page, /^assets/).waitFor({ state: "detached", ...wait });
    await button(page, /^src/).waitFor(wait);
    await delay(800);
    assert.equal(await filter.inputValue(), "src");
    assert.equal((await state(page)).toolRevision, revision);
    await filter.fill("");
    await button(page, /^assets/).waitFor(wait);
    log("filter names as typed: the text stays and no refresh is triggered");

    // Move a file into another browsed folder: no path is typed.
    await button(page, /^assets/).click(wait);
    await button(page, "Open selected folder").click(wait);
    await button(page, /^logo\.bin/).click(wait);
    await button(page, "Use as move source").click(wait);
    await button(page, "Root folder").click(wait);
    await button(page, /^src/).click(wait);
    await button(page, "Open selected folder").click(wait);
    await button(page, /^app\.ts/).waitFor(wait);
    await panel(page).getByLabel("New basename").fill("logo-moved.bin");
    await button(page, "Preview move into this folder").click(wait);
    await dialog(page).getByText("//depot/src/logo-moved.bin", { exact: true }).waitFor(wait);
    await apply(page, /File move: Completed/);
    assert.match((await stock(["opened", "src/logo-moved.bin"])).stdout, /move\/add/);
    assert.match((await stock(["opened", "assets/logo.bin"])).stdout, /move\/delete/);
    log("move a file to another folder (p4 opened checked)");
    assert.deepEqual(picks, ["workspace-root"]);
    assert.deepEqual(
      run.consents.filter((shown) => !expected(shown)),
      [],
      "only the expected consents were shown",
    );
    assert.equal(await run.stop(), 0);
    run = undefined;
    console.log("Web tools: passed.");
  } finally {
    await run?.stop().catch(() => undefined);
  }
} finally {
  await lab.stop();
}
