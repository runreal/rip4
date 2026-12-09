// Slice 16 WP3 end to end: review depth in the web UI (rip4 --web) against the
// pinned official p4d. A 60-file pending change is reviewed as one stream: later
// files load as they scroll into view, `]` and `n` move, search finds a match in
// another file, ignoring whitespace drops a whitespace-only hunk, a reviewed mark
// survives a restart (read back through core's shared store, as the terminal UI
// does), the editor opens the mapped file at the line, and history filters by user.
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Page } from "playwright";
import { LabServer, seed } from "@rip4/testkit";
import { ProfileStore, ReviewMarks } from "@rip4/core";
import { poll, wait, WebRun } from "./web.ts";

const log = (scope: string) => console.log(`Web review: ${scope}`);
let run: WebRun | undefined;
const state = (page: Page) => run!.state(page);
const files = async (page: Page) => (await run!.value(page, "list", "files", "")).rows;
const stream = (page: Page) => page.getByTestId("real-diff");
const attr = (page: Page, name: string) =>
  stream(page).evaluate((el, name) => el.getAttribute(name) ?? "", name);
/** Keys go to the page, not to a focused button or field. */
async function press(page: Page, key: string) {
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.keyboard.press(key);
}
const path = (n: number) => `depth/${String(n).padStart(2, "0")}.ts`;
const depot = (n: number) => `//depot/${path(n)}`;
const FILES = 60;
/** File 0 has three hunks; the last one only re-indents a line. */
function text(n: number, revised: boolean) {
  const lines = n === 0 ? 420 : n <= 5 ? 300 : 5;
  return Array.from({ length: lines }, (_, i) => {
    if (n === 0 && i === 390) return `${revised ? "    " : ""}export const ws = "WS_ONLY_LINE";`;
    if (revised && n === 0 && i === 10) return "export const HUNK_ONE = 1;";
    if (revised && n === 0 && i === 200) return "export const HUNK_TWO = 2;";
    if (revised && n > 0 && i === (n <= 5 ? 20 : 2))
      return `export const FILE_${n}_REVISED = ${n};`;
    if (revised && n === 45 && i === 3) return 'export const needle = "DEPTH_NEEDLE";';
    return `export const line_${n}_${i} = ${i};`;
  })
    .join("\n")
    .concat("\n");
}

const lab = await LabServer.start();
try {
  const seeded = await seed(lab);
  const root = lab.workspaceRoot("dev-main");
  const stock = (args: string[], stdin?: string) =>
    lab.p4(args, { client: "dev-main", user: "dev", cwd: root, ...(stdin ? { stdin } : {}) });
  await mkdir(join(root, "depth"), { recursive: true });
  for (let n = 0; n < FILES; n++) await writeFile(join(root, path(n)), text(n, false));
  const all = Array.from({ length: FILES }, (_, n) => path(n));
  await stock(["add", "-t", "text", ...all]);
  await stock(["submit", "-d", "Review depth base", "//dev-main/depth/..."]);
  const change = (
    await stock(
      ["change", "-i"],
      "Change: new\n\nClient: dev-main\n\nUser: dev\n\nDescription:\n\tReview depth fixture\n",
    )
  ).stdout.match(/Change (\d+) created/)?.[1];
  assert.ok(change);
  await stock(["edit", "-c", change, ...all]);
  for (let n = 0; n < FILES; n++) await writeFile(join(root, path(n)), text(n, true));

  const profiles = join(lab.base, "web profiles");
  await new ProfileStore(join(profiles, "connections.json")).save({
    name: "Review fixture",
    port: lab.p4port,
    user: "dev",
    client: "dev-main",
  });
  // A stand-in editor named like VS Code, so core passes `--goto path:line`.
  const bin = join(lab.base, "editor-bin"),
    captured = join(lab.base, "editor.argv");
  await mkdir(bin, { recursive: true });
  await writeFile(join(bin, "code"), `#!/bin/sh\nprintf '%s\\n' "$@" > '${captured}'\n`, {
    mode: 0o755,
  });
  const launch = async (): Promise<[WebRun, Page]> => {
    run = await WebRun.start({
      base: lab.base,
      env: {
        ...lab.env({ client: "dev-main" }),
        RIP4_CONFIG_DIR: profiles,
        // P4EDITOR comes before VISUAL (core resolveEditor), and LabServer.env() sets it to "false".
        P4EDITOR: join(bin, "code"),
        VISUAL: join(bin, "code"),
      },
      // The local-root review is accepted only for the fixture workspace.
      consent: (shown) =>
        shown.kind === "local-root" ? shown.detail.includes(lab.base + "/ws/") : undefined,
    });
    const page = run.page;
    await page.getByRole("button", { name: /^Review fixture/ }).click(wait);
    await page.getByText("now with shouting", { exact: false }).first().waitFor(wait);
    await page.getByRole("button", { name: /Review depth fixture/ }).click(wait);
    await stream(page).getByText("HUNK_ONE", { exact: false }).first().waitFor(wait);
    return [run, page];
  };
  const fileRow = async (page: Page, n: number) =>
    (await files(page)).find((row) => row.label === depot(n))!;
  const selectedLabel = async (page: Page) => {
    const { selectedFile } = await state(page);
    return (await files(page)).find((row) => row.id === selectedFile)?.label;
  };

  let [app, page] = await launch();
  // Stopping with Ctrl-C must exit 0; after a failure, just stop.
  const stopped = async () => {
    run = undefined;
    assert.equal(await app.stop(), 0);
  };
  const cleanup = () => app.stop().catch(() => undefined);
  try {
    // Only the files in view load: the last file has no patch until it is scrolled to.
    const rows = await files(page);
    assert.equal(rows.length, FILES);
    assert.equal(rows[0]!.label, depot(0));
    assert.equal((await fileRow(page, FILES - 1)).review?.patch, undefined);
    assert.ok(Number(await attr(page, "data-loaded")) < FILES);
    await poll(
      async () => {
        await page.locator(".patch-scroll").evaluate((el) => el.scrollTo({ top: el.scrollHeight }));
        return stream(page)
          .getByText(`FILE_${FILES - 1}_REVISED`, { exact: false })
          .count();
      },
      (count) => count > 0,
      "last file loads once scrolled into view",
    );
    assert.ok((await fileRow(page, FILES - 1)).review?.patch);
    log("later files load as they scroll into view");

    // Back to the top: the first file is the current one; `n` steps through its hunks.
    await page.locator(".patch-scroll").evaluate((el) => el.scrollTo({ top: 0 }));
    await poll(
      () => attr(page, "data-current-file"),
      (v) => v === depot(0),
      "back at the top",
    );
    const top = () => page.locator(".patch-scroll").evaluate((el) => el.scrollTop);
    await press(page, "n");
    await poll(
      () => attr(page, "data-current-hunk"),
      (v) => v === "0",
      "first hunk",
    );
    const atFirst = await top();
    await press(page, "n");
    await poll(
      () => attr(page, "data-current-hunk"),
      (v) => v === "1",
      "second hunk",
    );
    await stream(page).getByText("HUNK_TWO", { exact: false }).first().waitFor(wait);
    await poll(top, (offset) => offset > atFirst, "n scrolls down to the next hunk");
    assert.equal(await attr(page, "data-current-hunks"), "3");
    log("n moves hunk by hunk");
    // Set RIP4_E2E_SHOTS to a folder to keep a picture of the stream for review.
    if (process.env.RIP4_E2E_SHOTS)
      await page.screenshot({ path: join(process.env.RIP4_E2E_SHOTS, "review-stream.png") });

    // Context steps through core's nextContext; ignoring whitespace drops the re-indent hunk.
    await press(page, "+");
    await poll(
      () => state(page),
      (s) => s.review?.context === 6,
      "context 6",
    );
    await press(page, "+");
    await poll(
      () => state(page),
      (s) => s.review?.context === 12,
      "context 12",
    );
    for (const _ of [24, "file", 3]) await press(page, "+");
    await poll(
      () => state(page),
      (s) => s.review?.context === 3,
      "context back to 3",
    );
    await press(page, "i");
    await poll(
      () => state(page),
      (s) => s.review?.ignore === true,
      "ignore whitespace",
    );
    await poll(
      () => attr(page, "data-current-hunks"),
      (v) => v === "2",
      "whitespace hunk gone",
    );
    await press(page, "i");
    await poll(
      () => attr(page, "data-current-hunks"),
      (v) => v === "3",
      "whitespace hunk back",
    );
    log("context 3 → 6 → 12 → 24 → file → 3; ignore whitespace removes a whitespace-only hunk");

    // `]` moves to the next file, which becomes the selected one.
    await press(page, "]");
    await poll(
      () => attr(page, "data-current-file"),
      (v) => v === depot(1),
      "next file",
    );
    await poll(
      () => selectedLabel(page),
      (v) => v === depot(1),
      "next file selected",
    );
    await stream(page).getByText("FILE_1_REVISED", { exact: false }).first().waitFor(wait);
    log("] moves to the next file");

    // Space marks it reviewed in core's shared store.
    await press(page, "Space");
    await poll(
      async () => (await fileRow(page, 1)).review?.reviewed,
      (v) => v === true,
      "reviewed mark",
    );
    const marks = await new ReviewMarks(join(profiles, "reviewed.json")).read();
    const mark = marks
      .map((key) => JSON.parse(key) as unknown[])
      .find((key) => JSON.stringify(key.at(-1)).includes("depth/01.ts"));
    assert.ok(mark, JSON.stringify(marks));
    assert.deepEqual(mark[2], ["pending", Number(change)]);
    log("space marks the file reviewed (reviewed.json read through core)");

    // `o` opens the mapped workspace file at the first changed line; no path left the server.
    await press(page, "o");
    const argv = await poll(
      () => readFile(captured, "utf8").catch(() => ""),
      (t) => t.length > 0,
      "editor launch",
    );
    const [flag, target] = argv.trim().split("\n");
    assert.equal(flag, "--goto");
    const match = /^(.*):(\d+)$/.exec(target ?? "");
    assert.ok(match, argv);
    assert.equal(match[1], join(root, path(1)));
    assert.ok(Number(match[2]) >= 17 && Number(match[2]) <= 21, argv);
    log(`o opens the editor at ${target}`);

    // `/` searches every file's diff; the match is in a file that was not loaded.
    await press(page, "/");
    const box = page.getByRole("searchbox", { name: "Search review diffs" });
    await box.fill("DEPTH_NEEDLE");
    await box.press("Enter");
    await page
      .getByRole("status")
      .getByText(`Match in ${depot(45)}`, { exact: false })
      .waitFor(wait);
    await poll(
      () => selectedLabel(page),
      (v) => v === depot(45),
      "match file selected",
    );
    await stream(page).getByText("DEPTH_NEEDLE", { exact: false }).first().waitFor(wait);
    log("search finds a match in another file");

    // History filtered by user: only alice's submitted change.
    await page.getByRole("button", { name: "Workspace tools", exact: true }).click(wait);
    const panel = page.getByRole("region", { name: "Workspace tools" });
    await panel
      .getByRole("navigation", { name: "Tool tabs" })
      .getByRole("button", { name: "History", exact: true })
      .click(wait);
    await panel.getByLabel("User").fill("alice");
    await panel.getByRole("button", { name: "Search history", exact: true }).click(wait);
    const second = seeded.submitted[1]!;
    await panel
      .getByRole("button", { name: new RegExp(`^${second} · Import greet`) })
      .waitFor(wait);
    await poll(
      () => panel.locator(".tool-rows li").count(),
      (count) => count === 1,
      "only alice's change",
    );
    log("history filtered by user");
    await stopped();
  } finally {
    await cleanup();
  }

  // The mark survives a restart.
  [app, page] = await launch();
  try {
    await poll(
      async () => (await fileRow(page, 1)).review?.reviewed,
      (v) => v === true,
      "mark after restart",
    );
    assert.equal((await fileRow(page, 2)).review?.reviewed, false);
    log("the reviewed mark survives a restart");
    await stopped();
  } finally {
    await cleanup();
  }
} finally {
  await run?.stop().catch(() => undefined);
  await lab.stop();
}
