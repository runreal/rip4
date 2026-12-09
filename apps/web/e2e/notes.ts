import { setTimeout as delay } from "node:timers/promises";
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Page } from "playwright";
import { LocalReviewProvider, ProfileStore } from "@rip4/core";
import { LabServer, REPO_ROOT, seed, spawnPty } from "@rip4/testkit";
import type { NoteRequest } from "../src/shared/api.ts";
import { wait, WebRun } from "./web.ts";

// Local review notes served by rip4 --web against the pinned official p4d:
// inline notes and badges, CRUD, export to the clipboard, per-tab isolation of
// note handles, the terminal UI writing to the same on-disk review, a restart
// and re-anchoring after the official shelf is replaced.
const waitFor = async (check: () => boolean | Promise<boolean>, label: string) => {
  const until = performance.now() + wait.timeout;
  while (!(await check())) {
    if (performance.now() >= until) throw new Error("Timed out: " + label);
    await delay(35);
  }
};
const ledger = (page: Page) => page.getByRole("complementary", { name: "Local review notes" });
const button = (page: Page, name: string) =>
  ledger(page).getByRole("button", { name, exact: true });
const lab = await LabServer.start();
try {
  await seed(lab);
  const client = "dev-main",
    user = "dev",
    cwd = lab.workspaceRoot(client);
  const opt = { cwd, client, user };
  const stock = (args: string[]) => lab.p4(args, opt);
  const form = async (title: string) => {
    const response = await lab.p4(["change", "-i"], {
      ...opt,
      stdin: `Change: new\n\nClient: ${client}\n\nUser: ${user}\n\nDescription:\n\t${title}\n`,
    });
    const id = response.stdout.match(/Change (\d+) created/)?.[1];
    assert.ok(id);
    return id;
  };
  const file = join(cwd, "annotation13.txt");
  await writeFile(file, "first\nKEEP ANCHOR\nolder material\nlast\n");
  const submitted = await form("Annotation base");
  await stock(["add", "-c", submitted, file]);
  await stock(["submit", "-c", submitted]);
  const shelf = await form("Annotation reanchor fixture");
  await stock(["edit", "-c", shelf, file]);
  await writeFile(file, "first\nKEEP ANCHOR\nreplace this original\nlast\n");
  await stock(["shelve", "-c", shelf]);
  const profiles = join(lab.base, "shared annotation profiles");
  const provider = new LocalReviewProvider(join(profiles, "annotations.json"));
  await new ProfileStore(join(profiles, "connections.json")).save({
    name: "Annotation fixture",
    port: lab.p4port,
    user,
    client,
  });
  const env = { ...lab.env({ client }), RIP4_CONFIG_DIR: profiles };
  const launch = () =>
    WebRun.start({
      env,
      base: lab.base,
      // The local-root review is accepted only for the fixture workspace.
      consent: (shown) =>
        shown.kind === "local-root" ? shown.detail.includes(lab.base + "/ws/") : undefined,
    });
  const open = async (page: Page) => {
    await page.getByRole("button", { name: /^Annotation fixture/ }).click(wait);
    await page.getByLabel("Active workspace").getByText(client, { exact: true }).waitFor(wait);
    await page
      .getByRole("button", { name: new RegExp(`Annotation reanchor fixture.*shelved ${shelf}`) })
      .click(wait)
      .catch(async (error: unknown) => {
        console.error(
          "fixture queue",
          await page.getByRole("region", { name: "Changes", exact: true }).innerText(),
        );
        console.error("stock shelf", (await stock(["changes", "-s", "shelved"])).stdout);
        throw error;
      });
    await page
      .getByTestId("real-diff")
      .getByText(/KEEP ANCHOR/)
      .first()
      .waitFor(wait);
    await page.getByRole("button", { name: "Review notes", exact: true }).click(wait);
  };
  const add = async (
    page: Page,
    start: number,
    text: string,
    side: "old" | "new" = "new",
    kind = "comment",
  ) => {
    await button(page, "Add note").click(wait);
    await ledger(page).getByLabel("Kind").selectOption(kind);
    await ledger(page).getByLabel("Scope").selectOption("line");
    await ledger(page).getByLabel("Side").selectOption(side);
    await ledger(page).getByLabel("Start").fill(String(start));
    await ledger(page).getByLabel("End").fill(String(start));
    await ledger(page).getByLabel("Note text").fill(text);
    await button(page, "Save note").click(wait);
    await ledger(page).getByText(text, { exact: true }).waitFor(wait);
  };
  let run = await launch();
  try {
    let page = run.page;
    // Headless Chromium refuses clipboard writes from an unfocused page unless granted.
    await run.context.grantPermissions(["clipboard-read", "clipboard-write"], {
      origin: run.origin,
    });
    await open(page);
    await add(page, 2, "Keep this note [literal]", "new", "suggestion");
    await add(page, 3, "This concern must become outdated", "new", "concern");
    await add(page, 3, "Old revision remains fixed", "old");
    await page
      .getByTestId("inline-note")
      .getByText(/Keep this note/)
      .waitFor(wait);
    await page.locator('[title="3 open notes"]').waitFor(wait);
    for (const scope of ["file", "change"]) {
      await button(page, "Add note").click(wait);
      await ledger(page).getByLabel("Scope").selectOption(scope);
      const body = `${scope} scoped note`;
      await ledger(page).getByLabel("Note text").fill(body);
      await button(page, "Save note").click(wait);
      const thread = ledger(page).getByRole("article").filter({ hasText: body });
      await thread.waitFor(wait);
      await thread.getByRole("button", { name: "Delete", exact: true }).click(wait);
      await thread.getByRole("button", { name: "Confirm delete", exact: true }).click(wait);
      await thread.waitFor({ ...wait, state: "hidden" });
    }
    const stable = () => ledger(page).getByRole("article").filter({ hasText: "Keep this note" });
    await stable().getByRole("button", { name: "Reply", exact: true }).click(wait);
    await ledger(page).getByLabel("Note text").fill("Reply on web");
    await button(page, "Save note").click(wait);
    await stable().getByText("Reply: Reply on web", { exact: true }).waitFor(wait);
    await stable().getByRole("button", { name: "Edit", exact: true }).last().click(wait);
    await ledger(page).getByLabel("Note text").fill("Edited web reply");
    await button(page, "Save note").click(wait);
    await stable().getByText("Reply: Edited web reply", { exact: true }).waitFor(wait);
    await stable().getByRole("button", { name: "Resolve", exact: true }).click(wait);
    await stable().getByText("Resolved", { exact: true }).waitFor(wait);
    await stable().getByRole("button", { name: "Reopen", exact: true }).click(wait);
    await stable().getByRole("button", { name: "Resolve", exact: true }).waitFor(wait);
    await stable().getByRole("button", { name: "Delete", exact: true }).last().click(wait);
    await stable().getByRole("button", { name: "Confirm delete", exact: true }).click(wait);
    await stable()
      .getByText("Reply: Edited web reply")
      .waitFor({ ...wait, state: "hidden" });
    await button(page, "Copy Markdown").click(wait);
    // Copies reach the tab as `copy` pushes; the page writes them to the clipboard.
    const captured = () =>
      run
        .pushes(page)
        .flatMap((push) => (push.type === "copy" ? [push.text] : []))
        .at(-1);
    await waitFor(
      async () => (await captured())?.includes("\\[literal\\]") ?? false,
      "Markdown escaped",
    );
    await button(page, "Copy plain text").click(wait);
    await waitFor(
      async () => (await captured())?.includes("Keep this note [literal]") ?? false,
      "plain export",
    );
    await waitFor(
      async () =>
        (await page.evaluate(() => navigator.clipboard.readText())) === (await captured()),
      "the page wrote the copy to the clipboard",
    );

    const handle = (await run.state(page)).notes!;
    const listed = await run.value(page, "notes", handle, { action: "list", offset: 0 });
    const id = listed.rows![0]!.id;
    const opening = run.context.waitForEvent("page", wait);
    await page.getByRole("button", { name: "New tab" }).click(wait);
    const second = await opening;
    await second.waitForLoadState();
    await open(second);
    // Each tab has its own handles: the first tab's is refused in the second, and
    // invalid writes through the second tab's own handle are refused too.
    const own = (await run.state(second)).notes!;
    const checks: [string, NoteRequest][] = [
      [handle, { action: "list", offset: 0 }],
      [own, { action: "resolve", id, resolved: true }],
      [
        own,
        {
          action: "add",
          kind: "comment",
          scope: "line",
          side: "new",
          start: 100,
          end: 100,
          text: "not a line",
        },
      ],
      [
        own,
        {
          action: "add",
          kind: "comment",
          scope: "file",
          file: "//other",
          text: "not allowed",
        } as unknown as NoteRequest,
      ],
      [own, { action: "add", kind: "comment", scope: "file", text: "x".repeat(50000) }],
    ];
    for (const [review, action] of checks) {
      const reply = await run.call(second, "notes", review, action);
      assert.equal(reply.ok, false, `refused: ${JSON.stringify(action).slice(0, 120)}`);
    }
    // Exercise the terminal UI against the same on-disk review while the web
    // UI remains open. No copy from a real terminal is needed.
    if (process.platform !== "win32") {
      const exe = process.env.RIP4_E2E_EXE;
      const command = exe
        ? [exe]
        : [
            process.execPath,
            "--import=vite-plus/register",
            "--disable-warning=ExperimentalWarning",
            join(REPO_ROOT, "apps/tui/src/main.ts"),
          ];
      let frame = "";
      const term = spawnPty([...command, "-p", lab.p4port, "-u", user, "-c", client], {
        cwd,
        env: { ...env, TERM: "xterm-256color" },
        rows: 42,
        cols: 150,
        onData(bytes) {
          frame = (frame + bytes.toString())
            // oxlint-disable-next-line no-control-regex -- inspect PTY text only
            .replace(
              // oxlint-disable-next-line no-control-regex -- inspect PTY text only
              /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|\x1b\\)|[()][A-Za-z]|[=>])/g,
              "",
            )
            .slice(-24_000);
        },
      });
      const seen = (text: string) =>
        waitFor(() => frame.includes(text), `TUI ${text}`).catch((error: unknown) => {
          console.error("fixture terminal", term.exitCode, JSON.stringify(frame.slice(-2400)));
          throw error;
        });
      const key = (text: string) => term.write(text);
      try {
        await seen("now with shouting");
        // Next changelist is Shift+J since the one command catalogue (R03-21); `j`
        // moves the diff cursor (R13-5).
        key("J");
        await seen("annotation13.txt");
        await seen("KEEP ANCHOR");
        key("b");
        await seen("Local review notes");
        await seen("Keep this note");
        frame = "";
        key("r");
        await seen("Reply to thread:");
        key("Reply from real TUI");
        await seen("Reply from real TUI");
        key("\r");
        await stable().getByText("Reply: Reply from real TUI", { exact: true }).waitFor(wait);
        key("\x1b");
        await delay(90);
        key("q");
        assert.equal(await Promise.race([term.exited, delay(5000).then(() => -1)]), 0);
      } finally {
        if (term.exitCode === null) term.kill();
        term.close();
        await term.exited;
      }
    }

    await writeFile(file, "inserted\nfirst\nKEEP ANCHOR\nrevised material\nlast\n");
    await stock(["shelve", "-f", "-c", shelf]);
    await page.getByRole("button", { name: "Refresh", exact: true }).click(wait);
    const relocated = async () => {
      await stable()
        .getByText(/new 3–3/)
        .waitFor(wait);
      await ledger(page)
        .getByRole("article")
        .filter({ hasText: "This concern" })
        .getByText("Outdated", { exact: true })
        .waitFor(wait);
      await ledger(page)
        .getByRole("article")
        .filter({ hasText: "Old revision" })
        .getByText(/old 3–3/)
        .waitFor(wait);
    };
    await relocated();
    assert.equal(await run.stop(), 0);
    run = await launch();
    page = run.page;
    await open(page);
    await relocated();
    await stable().getByRole("button", { name: "Jump to note" }).click(wait);
    await page
      .getByTestId("inline-note")
      .getByText(/Keep this note/)
      .waitFor(wait);
    const keys = JSON.parse(await readFile(provider.path, "utf8")) as {
      reviews: { connection: string; change: string }[];
    };
    assert.equal(keys.reviews.length, 1);
    const threads = await provider.threads(keys.reviews[0]!.connection, keys.reviews[0]!.change);
    assert.equal(threads.length, 3);
    const anchor = threads[0]?.anchor;
    assert.ok(anchor?.kind === "line" && anchor.start === 2);
    assert.equal(await run.stop(), 0);
    console.log(
      "Web notes: Pierre inline/badge, CRUD, local export, tab isolation, TUI interop, restart and official shelf replacement passed.",
    );
  } finally {
    await run.stop().catch(() => {});
  }
} finally {
  await lab.stop();
}
