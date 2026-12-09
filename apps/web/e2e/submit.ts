import { setTimeout as delay } from "node:timers/promises";
// Slice 16 WP5 end to end: submit from the inventory, the result view after a
// refusal, sync then resolve, a retry through a fresh plan and review, a moved
// pair, and the three-way view before a manual merge tool runs. Served by
// rip4 --web against the pinned official p4d; every result checked with stock p4.
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Page } from "playwright";
import { LabServer, seed } from "@rip4/testkit";
import { ProfileStore } from "@rip4/core";
import { poll, wait, WebRun, type ConsentShown } from "./web.ts";

const log = (scope: string) => console.log(`Web submit: ${scope}`);
let run: WebRun | undefined;
const panel = (page: Page) => page.getByRole("region", { name: "Workspace tools" });
const region = (page: Page, name: string) => panel(page).getByRole("region", { name });
const tab = (page: Page, name: string) =>
  panel(page)
    .getByRole("navigation", { name: "Tool tabs" })
    .getByRole("button", { name, exact: true })
    .click(wait);
const button = (page: Page, name: string | RegExp) =>
  panel(page).getByRole("button", { name, exact: typeof name === "string" });
const dialog = (page: Page) => page.getByRole("dialog", { name: "Confirm command preview" });
const state = (page: Page) => run!.state(page);
const refresh = async (page: Page) => {
  const before = (await state(page)).toolRevision;
  await page.getByRole("button", { name: "Refresh", exact: true }).click(wait);
  await poll(
    () => state(page),
    (s) =>
      s.toolRevision !== before &&
      s.activities.find((item) => item.label === "Refresh workspace")?.phase === "finished",
    "refresh",
  );
};
/** Applies the plan in the dialog; `during` runs while the apply is underway. */
async function apply(page: Page, label: RegExp, during?: () => Promise<void>) {
  await dialog(page).waitFor(wait);
  const before = (await state(page)).toolRevision;
  await dialog(page).getByRole("button", { name: "Apply preview" }).click(wait);
  await during?.();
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
/** The submit view's preview, its required final review, and the write consent. */
async function send(page: Page, label: RegExp) {
  await button(page, "Preview submit").click(wait);
  await dialog(page).getByRole("button", { name: "Open final review" }).click(wait);
  await button(page, "Return to submit confirmation").click(wait);
  await dialog(page).getByRole("checkbox", { name: "Review complete" }).check(wait);
  await apply(page, label);
}

const lab = await LabServer.start();
try {
  await seed(lab);
  const main = lab.workspaceRoot("dev-main"),
    feature = lab.workspaceRoot("dev-feature");
  const stock = (args: string[], client = "dev-main") =>
    lab.p4(args, { client, user: "dev", cwd: lab.workspaceRoot(client) });
  const newChange = async (description: string, client = "dev-main") =>
    Number(
      /Change (\d+) created/.exec(
        (
          await lab.p4(["change", "-i"], {
            client,
            user: "dev",
            cwd: lab.workspaceRoot(client),
            stdin: `Change: new\n\nClient: ${client}\n\nUser: dev\n\nDescription:\n\t${description}\n`,
          })
        ).stdout,
      )![1],
    );
  /** A submitted file, then a newer revision from dev-feature, then an edit in dev-main. */
  const conflict = async (name: string, description: string, ours: string, theirs: string) => {
    await mkdir(join(main, "wp5"), { recursive: true });
    await writeFile(join(main, "wp5", name), "a\nb\nc\n");
    const base = await newChange(`Base for ${name}`);
    await stock(["add", "-c", String(base), `wp5/${name}`]);
    await stock(["submit", "-c", String(base)]);
    await stock(["sync", `//depot/wp5/${name}`], "dev-feature");
    await stock(["edit", `//depot/wp5/${name}`], "dev-feature");
    await writeFile(join(feature, "wp5", name), theirs);
    await stock(["submit", "-d", `Upstream ${name}`, `//depot/wp5/${name}`], "dev-feature");
    const change = await newChange(description);
    await stock(["edit", "-c", String(change), `wp5/${name}`]);
    await writeFile(join(main, "wp5", name), ours);
    return change;
  };
  const merger = join(lab.base, "capture-merge"),
    mergedArgs = join(lab.base, "merge.argv");
  await writeFile(
    merger,
    [
      "#!/bin/sh",
      `printf '%s' "$#" > '${mergedArgs}'`,
      'printf "%s\\n" ours2 b theirs2 > "$4"',
      "",
    ].join(String.fromCharCode(10)),
    { mode: 0o755 },
  );
  const profiles = join(lab.base, "web profiles");
  await new ProfileStore(join(profiles, "connections.json")).save({
    name: "Submit fixture",
    port: lab.p4port,
    user: "dev",
    client: "dev-main",
  });
  // Consents answered in the page as the user would; any other consent is left
  // open (and fails the wait that follows) and recorded for the check below.
  const expected = (shown: ConsentShown) =>
    (shown.kind === "local-root" && shown.detail.includes(lab.base + "/ws/")) ||
    (shown.kind === "merge" &&
      shown.title === "Accept external merge result?" &&
      shown.detail.includes("ours2") &&
      shown.detail.includes("theirs2")) ||
    (shown.kind === "write" &&
      shown.accept === "Apply reviewed operation" &&
      shown.detail.includes("preview items"));
  const mergeAccepted = () => run!.consents.some((shown) => shown.kind === "merge");
  run = await WebRun.start({
    env: { ...lab.env({ client: "dev-main" }), RIP4_CONFIG_DIR: profiles, P4MERGE: merger },
    base: lab.base,
    consent: (shown) => (expected(shown) ? true : undefined),
  });
  try {
    const page = run.page;
    await page.getByRole("button", { name: /^Submit fixture/ }).click(wait);
    await page.getByText("now with shouting", { exact: false }).first().waitFor(wait);
    await page.getByRole("button", { name: "Workspace tools", exact: true }).click(wait);

    // An out-of-date submit: the refusal and its advice in the result view.
    const stale = await conflict("ood.txt", "E2E out of date", "ours\nb\nc\n", "a\nb\ntheirs\n");
    await refresh(page);
    await tab(page, "Changes");
    await button(page, new RegExp(`^${stale} · E2E out of date`)).click(wait);
    await button(page, "Submit changelist").click(wait);
    const submitView = region(page, "Submit changelist");
    await submitView.getByText("1 of 1 files selected").waitFor(wait);
    await poll(
      () => submitView.getByLabel("Submit description").inputValue(),
      (value) => value === "E2E out of date",
      "description prefill",
    );
    await send(page, new RegExp(`Submit changelist: pending change ${stale} · out-of-date`));
    const resultView = region(page, "Submit result");
    await resultView
      .getByRole("heading", { name: `Change ${stale} is still pending` })
      .waitFor(wait);
    await resultView.getByText(/^Sync the reviewed files, preview resolves/).waitFor(wait);
    assert.match(
      (await stock(["changes", "-s", "pending", "-c", "dev-main"])).stdout,
      new RegExp(`Change ${stale} `),
    );
    log("an out-of-date submit stays pending and shows the refusal and advice");

    // Sync these files, then preview resolves; a merge resolve; then a fresh retry.
    await resultView
      .getByRole("button", { name: "Sync these files, then preview resolves" })
      .click(wait);
    // The open file is not changed by the sync, only scheduled for resolve.
    await apply(page, /Sync files needing resolve: 1 file to resolve · /);
    const resolveView = region(page, "Resolve files");
    await resolveView.getByText("1 pending resolves · all when none selected").waitFor(wait);
    await resolveView.getByText(/← \/\/depot\/wp5\/ood\.txt#2/).waitFor(wait);
    await resolveView.getByLabel("Resolve mode").selectOption("merge");
    await button(page, "Preview resolve").click(wait);
    await apply(page, /merge resolve: Resolve finished/);
    await resolveView.getByText("0 pending resolves", { exact: false }).waitFor(wait);
    await panel(page)
      .getByRole("region", { name: "Operation result" })
      .getByText("1 resolved records · 0 remaining")
      .waitFor(wait);
    assert.equal(await readFile(join(main, "wp5", "ood.txt"), "utf8"), "ours\nb\ntheirs\n");
    await button(page, "Back to submit result").click(wait);
    await resultView.getByRole("button", { name: "Retry submit" }).click(wait);
    await region(page, "Submit changelist").getByText("1 of 1 files selected").waitFor(wait);
    await send(page, /Submit changelist: submitted change \d+$/);
    await resultView.getByRole("heading", { name: /^Submitted change \d+$/ }).waitFor(wait);
    // The submit renumbered the change under review: no error, no failed reload,
    // and the result's server lines page correctly.
    await noErrorBanner(page, "after the retry submit");
    const failed = (await state(page)).activities.filter((item) => item.phase === "error");
    assert.deepEqual(failed, []);
    assert.equal(await resultView.getByText(/^1–0 of/).count(), 0);
    assert.match(
      (await stock(["changes", "-s", "submitted", "-m", "1"])).stdout,
      /E2E out of date/,
    );
    assert.match((await stock(["files", "//depot/wp5/ood.txt"])).stdout, /#3 - edit/);
    log(
      "sync these files, then preview resolves: merge resolve and a retry (p4 changes -s submitted)",
    );

    // A moved pair is selected and submitted together.
    await writeFile(join(main, "wp5", "pair.txt"), "pair\n");
    const pairBase = await newChange("E2E pair base");
    await stock(["add", "-c", String(pairBase), "wp5/pair.txt"]);
    await stock(["submit", "-c", String(pairBase)]);
    const moved = await newChange("E2E moved pair");
    await stock(["edit", "-c", String(moved), "wp5/pair.txt"]);
    await stock(["move", "-c", String(moved), "wp5/pair.txt", "wp5/paired.txt"]);
    await refresh(page);
    await button(page, new RegExp(`^${moved} · E2E moved pair`)).click(wait);
    await button(page, "Submit changelist").click(wait);
    const pairView = region(page, "Submit changelist");
    await pairView.getByText("2 of 2 files selected").waitFor(wait);
    const half = (name: string) =>
      pairView.getByRole("checkbox", { name: new RegExp(`^//depot/wp5/${name}\\.txt `) });
    // Controlled by the server's selection: a click asks it, the box follows its reply.
    await half("paired").click(wait);
    await pairView.getByText("0 of 2 files selected").waitFor(wait);
    // Clearing one half of the move cleared its mate (core's toggleSubmitFile).
    assert.equal(await half("pair").isChecked(), false);
    await half("pair").click(wait);
    await pairView.getByText("2 of 2 files selected").waitFor(wait);
    assert.equal(await half("paired").isChecked(), true);
    await send(page, new RegExp(`Submit changelist: submitted change ${moved}`));
    const described = (await stock(["describe", "-s", String(moved)])).stdout;
    assert.match(described, /\/\/depot\/wp5\/paired\.txt#1 move\/add/);
    assert.match(described, /\/\/depot\/wp5\/pair\.txt#2 move\/delete/);
    log("a moved pair toggles and submits together (p4 describe checked)");

    // The manual merge shows three sides in the page before the tool runs.
    const manual = await conflict(
      "manual.txt",
      "E2E manual merge",
      "ours2\nb\nc\n",
      "a\nb\ntheirs2\n",
    );
    await stock(["sync", "wp5/manual.txt"]);
    await refresh(page);
    await button(page, new RegExp(`^${manual} · E2E manual merge`)).click(wait);
    await button(page, "List unresolved files").click(wait);
    await resolveView.getByText("1 pending resolves", { exact: false }).waitFor(wait);
    await resolveView.getByLabel("Resolve mode").selectOption("manual");
    await button(page, "Preview resolve").click(wait);
    await apply(page, /manual resolve: Resolve finished/, async () => {
      const merge = page.getByRole("dialog", { name: "Three-way merge view" });
      await merge.waitFor(wait).catch(async (error: unknown) => {
        const now = await state(page);
        const waiting = await run!.call(page, "tool", "merge", {});
        console.error(
          "No three-way view:",
          now.error,
          now.toolNotice,
          JSON.stringify(waiting),
          JSON.stringify(now.activities.slice(0, 3)),
        );
        throw error;
      });
      const sides = merge.getByRole("navigation", { name: "Merge sides" });
      assert.deepEqual(await sides.getByRole("button").allTextContents(), [
        "base → yours (your edits)",
        "base → theirs (their edits)",
        "yours → result (what the merge changes)",
      ]);
      for (const [name, label] of [
        ["base → yours (your edits)", "yours"],
        ["base → theirs (their edits)", "theirs"],
        ["yours → result (what the merge changes)", "result"],
      ] as const) {
        await sides.getByRole("button", { name }).click(wait);
        const side = merge.getByTestId("merge-side");
        await poll(
          async () => [await side.getAttribute("data-side"), await side.locator(".empty").count()],
          ([shown, empty]) => shown === label && empty === 0,
          `merge side ${label} drawn`,
        );
      }
      // Nothing has run the tool or accepted anything yet.
      await assert.rejects(readFile(mergedArgs, "utf8"), /ENOENT/);
      assert.equal(mergeAccepted(), false);
      await merge.getByRole("button", { name: "Continue to merge tool" }).click(wait);
    });
    assert.equal(await readFile(mergedArgs, "utf8"), "4");
    assert.equal(mergeAccepted(), true);
    assert.equal(await readFile(join(main, "wp5", "manual.txt"), "utf8"), "ours2\nb\ntheirs2\n");
    assert.match((await stock(["resolved", "wp5/manual.txt"])).stdout, /merge from|edit from/);
    log("the manual merge shows three sides before the tool runs; acceptance is a consent");
    assert.deepEqual(
      run.consents.filter((shown) => !expected(shown)),
      [],
      "only the expected consents were shown",
    );
    assert.equal(await run.stop(), 0);
    run = undefined;
    console.log("Web submit: passed.");
  } finally {
    await run?.stop().catch(() => undefined);
  }
} finally {
  await lab.stop();
}
