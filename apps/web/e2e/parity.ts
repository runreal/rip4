import { setTimeout as delay } from "node:timers/promises";
import assert from "node:assert/strict";
import { chmod, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import type { Page } from "playwright";
import { LabServer, REPO_ROOT, seed, spawnPty } from "@rip4/testkit";
import { ProfileStore } from "@rip4/core";
import { choosePath, poll, wait, WebRun, type ConsentShown } from "./web.ts";

const stockLog = (scope: string) => console.log(`Web parity: ${scope}`);
let run: WebRun;
const panel = (page: Page) => page.getByRole("region", { name: "Workspace tools" });
const tab = (page: Page, name: string) =>
  panel(page)
    .getByRole("navigation", { name: "Tool tabs" })
    .getByRole("button", { name, exact: true })
    .click(wait);
const button = (page: Page, name: string | RegExp) =>
  panel(page).getByRole("button", { name, exact: typeof name === "string" });
const dialog = (page: Page) => page.getByRole("dialog", { name: "Confirm command preview" });
const state = (page: Page) => run.state(page);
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
async function apply(page: Page, label: string | RegExp) {
  await dialog(page).waitFor(wait);
  const select = typeof label === "string" ? new RegExp(label, "i") : label;
  const before = (await state(page)).toolRevision;
  await dialog(page).getByRole("button", { name: "Apply preview" }).click(wait);
  await poll(
    () => state(page),
    (s) => s.toolRevision !== before && select.test(s.toolNotice),
    `apply ${label}`,
  );
  await dialog(page).waitFor({ state: "hidden", ...wait });
}
/** Submits the selected changelist from its inventory, only the files `only` names when given. */
async function submit(page: Page, description: string, only?: RegExp) {
  await button(page, "Submit changelist").click(wait);
  const view = panel(page).getByRole("region", { name: "Submit changelist" });
  await view.waitFor(wait);
  if (only) {
    // The selection is main's: each click waits for its reply.
    await view.getByRole("button", { name: "Clear selection" }).click(wait);
    await view.getByText(/^0 of \d+ files selected$/).waitFor(wait);
    await view.getByRole("checkbox", { name: only }).click(wait);
    await view.getByText(/^1 of \d+ files selected$/).waitFor(wait);
  }
  await view.getByLabel("Submit description").fill(description);
  await button(page, "Preview submit").click(wait);
  await dialog(page).getByRole("button", { name: "Open final review" }).click(wait);
  await button(page, "Return to submit confirmation").click(wait);
  await dialog(page).getByRole("checkbox", { name: "Review complete" }).check(wait);
  await apply(page, /Submit changelist: submitted/);
}
function tinyPng(rgb: number[]) {
  function crc(data: Uint8Array) {
    let value = 0xffffffff;
    for (const byte of data) {
      value ^= byte;
      for (let k = 0; k < 8; k++) value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0);
    }
    return (value ^ 0xffffffff) >>> 0;
  }
  const chunk = (name: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(name), data]),
      length = Buffer.alloc(4),
      check = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    check.writeUInt32BE(crc(body));
    return Buffer.concat([length, body, check]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(1);
  header.writeUInt32BE(1, 4);
  header[8] = 8;
  header[9] = 2;
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(Buffer.from([0, ...rgb]))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

async function interop(page: Page, lab: LabServer, profiles: string) {
  if (process.platform === "win32") return;
  // The terminal UI from source, or the packaged binary under test (RIP4_E2E_EXE).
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
  const term = spawnPty([...command, "-p", lab.p4port, "-u", "dev", "-c", "dev-main"], {
    cwd: lab.workspaceRoot("dev-main"),
    env: { ...lab.env({ client: "dev-main" }), RIP4_CONFIG_DIR: profiles, TERM: "xterm-256color" },
    rows: 42,
    cols: 150,
    onData(bytes) {
      frame = (frame + bytes.toString())
        // oxlint-disable-next-line no-control-regex -- capture visible PTY text
        .replace(/\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|\x1b\\)|[()][A-Za-z]|[=>])/g, "")
        .slice(-35_000);
    },
  });
  const seen = async (text: string) =>
    poll(
      async () => frame,
      (f) => f.includes(text),
      `TUI ${text}`,
    );
  const key = (value: string) => term.write(value);
  try {
    await seen("now with shouting");
    key("p");
    await seen("Changelists · Workspace");
    key("n");
    await seen("New changelist description:");
    key("Created from TUI parity");
    await seen("Created from TUI parity");
    key("\r");
    await seen("Created change ");
    await refresh(page);
    await tab(page, "Changes");
    await button(page, /Created from TUI parity/).click(wait);
    await panel(page).getByLabel("Changelist description").fill("Edited from Web parity");
    await button(page, "Preview description edit").click(wait);
    await apply(page, /Edit changelist: Completed/);
    frame = "";
    key("r");
    await seen("Edited from Web parity");
    stockLog("actual TUI → Web refresh and Web → TUI refresh");
    key("\x1b");
    await delay(70);
    key("q");
    assert.equal(await Promise.race([term.exited, delay(5000).then(() => -1)]), 0);
  } finally {
    if (term.exitCode === null) term.kill();
    term.close();
    await term.exited;
  }
}

const lab = await LabServer.start();
try {
  await seed(lab);
  const root = lab.workspaceRoot("desktop12"),
    dev = lab.workspaceRoot("dev-main"),
    other = lab.workspaceRoot("dev-feature");
  await mkdir(root, { recursive: true });
  const stock = (args: string[], client = "dev-main", check = true) =>
    lab.p4(args, { client, cwd: lab.workspaceRoot(client), check });
  const setup = async () => {
    await writeFile(join(dev, "resolve12.txt"), "a\nb\nc\n");
    await writeFile(join(dev, "picture12.png"), tinyPng([200, 12, 30]));
    const base = (
      await lab.p4(["change", "-i"], {
        client: "dev-main",
        cwd: dev,
        stdin: "Change: new\n\nClient: dev-main\n\nUser: dev\n\nDescription:\n\tParity base\n",
      })
    ).stdout.match(/Change (\d+) created/)?.[1];
    assert.ok(base);
    await stock(["add", "-c", base, "resolve12.txt", "picture12.png"]);
    await stock(["submit", "-c", base]);
    await stock(["edit", "picture12.png"]);
    await writeFile(join(dev, "picture12.png"), tinyPng([20, 200, 30]));
    await stock(["submit", "-d", "Parity image update", "picture12.png"]);
  };
  await setup();
  const profiles = join(lab.base, "web profiles");
  await new ProfileStore(join(profiles, "connections.json")).save({
    name: "Parity fixture",
    port: lab.p4port,
    user: "dev",
    client: "dev-main",
  });
  const editor = join(lab.base, "capture-editor"),
    captured = join(lab.base, "editor.argv");
  await writeFile(editor, `#!/bin/sh\nprintf '%s\\n' "$1" > '${captured}'\n`, { mode: 0o755 });
  const merger = join(lab.base, "capture-merge"),
    mergedArgs = join(lab.base, "merge.argv");
  const mergeScript = [
    "#!/bin/sh",
    `printf '%s' "$#" > '${mergedArgs}'`,
    'printf "%s\\n" ours2 b theirs2 > "$4"',
    "",
  ].join(String.fromCharCode(10));
  await writeFile(merger, mergeScript, { mode: 0o755 });
  // Consents are answered in the page; an unexpected one is declined and fails the run.
  const unexpected: ConsentShown[] = [];
  run = await WebRun.start({
    env: {
      ...lab.env({ client: "dev-main" }),
      RIP4_CONFIG_DIR: profiles,
      // P4EDITOR comes before VISUAL (core resolveEditor), and LabServer.env() sets it to "false".
      P4EDITOR: editor,
      VISUAL: editor,
      P4MERGE: merger,
    },
    base: lab.base,
    consent: (shown) => {
      const expected =
        (shown.kind === "local-root" && shown.detail.includes(lab.base + "/ws/")) ||
        (shown.kind === "merge" &&
          shown.detail.includes("ours2") &&
          shown.detail.includes("theirs2")) ||
        (shown.kind === "write" &&
          shown.accept === "Apply reviewed operation" &&
          shown.detail.includes("preview items"));
      if (!expected) unexpected.push(shown);
      return expected;
    },
    // The folder pick is walked below (choosePath), not by a pick policy.
  });
  try {
    const page = run.page;
    await page.getByRole("button", { name: /^Parity fixture/ }).click(wait);
    await page.getByText("now with shouting", { exact: false }).first().waitFor(wait);
    await page.getByRole("button", { name: "Workspace tools", exact: true }).click(wait);

    await button(page, "New workspace").click(wait);
    await panel(page).getByLabel("Workspace name").fill("desktop12");
    await panel(page).getByLabel("Description", { exact: true }).fill("Web parity workspace");
    await panel(page).getByLabel("View mappings").fill("//depot/... //desktop12/...");
    await button(page, "Choose workspace folder").click(wait);
    await choosePath(page, "workspace-root", root);
    await panel(page).getByText(root, { exact: true }).waitFor(wait);
    await button(page, "Preview workspace creation").click(wait);
    await apply(page, /Create workspace: Workspace created/);
    await poll(
      () => state(page),
      (s) => s.workspace === "desktop12",
      "new active workspace",
    );
    assert.match((await stock(["client", "-o", "desktop12"])).stdout, /Web parity workspace/);
    await panel(page).getByLabel("Sync mode").selectOption("metadata");
    await button(page, "Preview sync").click(wait);
    await dialog(page)
      .getByText(/changes the have list without transferring files/)
      .waitFor(wait);
    await apply(page, /Sync preview: Updated/);
    assert.match((await stock(["have", "//desktop12/..."], "desktop12")).stdout, /README[.]md/);
    await assert.rejects(stat(join(root, "README.md")), /ENOENT/);
    await stock(["sync", "-k", "//desktop12/...#none"], "desktop12");
    await panel(page).getByLabel("Sync mode").selectOption("normal");
    await button(page, "Preview sync").click(wait);
    await dialog(page)
      .getByText(/Exact scope at change/)
      .waitFor(wait);
    await apply(page, /Sync preview: Updated/);
    assert.match((await stock(["have", "//desktop12/..."], "desktop12")).stdout, /picture12\.png/);
    assert.match(await readFile(join(root, "README.md"), "utf8"), /synthetic project/);
    await chmod(join(root, "README.md"), 0o644);
    await writeFile(join(root, "README.md"), "writable local fixture" + String.fromCharCode(10));
    await panel(page).getByLabel("Sync mode").selectOption("force");
    await button(page, "Preview sync").click(wait);
    await dialog(page)
      .getByText(/can overwrite writable workspace files/)
      .waitFor(wait);
    await apply(page, /Sync preview: Updated/);
    assert.match(await readFile(join(root, "README.md"), "utf8"), /synthetic project/);
    await button(page, "Edit current workspace").click(wait);
    await panel(page).getByLabel("View mappings").fill("//depot/src/... //desktop12/src/...");
    await button(page, "Preview workspace edit").click(wait);
    await dialog(page).getByText("Mapping removed", { exact: true }).waitFor(wait);
    await apply(page, /Edit workspace: Workspace updated/);
    assert.match((await stock(["client", "-o", "desktop12"])).stdout, /\/\/depot\/src\/\.\.\./);
    await button(page, "Preview workspace deletion").click(wait);
    await apply(page, /Delete workspace: Workspace deleted/);
    assert.equal((await stock(["clients", "-e", "desktop12"])).stdout.trim(), "");
    assert.ok((await stat(join(root, "README.md"))).isFile());
    await page
      .getByRole("region", { name: "Workspaces" })
      .getByRole("button", { name: /^dev-main/ })
      .click(wait);
    await poll(
      () => state(page),
      (s) => s.workspace === "dev-main",
      "restore workspace",
    );
    stockLog(
      "04 create, normal/force/metadata sync, edit root mapping, delete and stock have/form checks",
    );

    await interop(page, lab, profiles);
    await tab(page, "Changes");
    await panel(page).getByLabel("Changelist description").fill("Web numbered change");
    await button(page, "Preview new changelist").click(wait);
    await apply(page, /Create changelist: Created change/);
    const result = await stock(["changes", "-s", "pending", "-c", "dev-main"]);
    const number = result.stdout.match(/Change (\d+)[^\n]*Web numbered change/)?.[1];
    assert.ok(number);
    await tab(page, "Files");
    await button(page, /^resolve12\.txt/).click(wait);
    await button(page, "Preview file edit").click(wait);
    await apply(page, /File edit: Completed/);
    assert.match((await stock(["opened", "resolve12.txt"])).stdout, /default change/);
    await writeFile(join(dev, "resolve12.txt"), "ours\nb\nc\n");
    await tab(page, "Changes");
    await button(page, /default · Default changelist/i).click(wait);
    await panel(page)
      .getByLabel(/resolve12\.txt/)
      .dragTo(button(page, /Web numbered change/));
    await apply(page, /move.*: Completed/i);
    assert.match((await stock(["opened", "resolve12.txt"])).stdout, new RegExp(`change ${number}`));
    await button(page, /Web numbered change/).click(wait);
    await panel(page)
      .getByRole("checkbox", { name: /resolve12\.txt/ })
      .check(wait);
    await button(page, "Preview shelve").click(wait);
    await apply(page, /shelve.*: Completed/i);
    assert.match((await stock(["describe", "-S", number])).stdout, /resolve12\.txt/);
    await button(page, /Web numbered change/).click(wait);
    await panel(page)
      .getByRole("checkbox", { name: /resolve12\.txt/ })
      .check(wait);
    await button(page, "Preview revert").click(wait);
    await apply(page, /revert.*: Completed/i);
    assert.equal(await readFile(join(dev, "resolve12.txt"), "utf8"), "a\nb\nc\n");
    await panel(page).getByRole("checkbox", { name: "Show shelved files" }).check(wait);
    await button(page, /Web numbered change/).click(wait);
    await panel(page)
      .getByRole("checkbox", { name: /resolve12\.txt/ })
      .check(wait);
    await button(page, "Preview unshelve").click(wait);
    await apply(page, /unshelve.*: Completed/i);
    assert.equal(await readFile(join(dev, "resolve12.txt"), "utf8"), "ours\nb\nc\n");
    stockLog("05 create, description edit, actual drag-to-preview, shelve, revert and unshelve");

    await stock(["sync", "resolve12.txt"], "dev-feature");
    await stock(["edit", "resolve12.txt"], "dev-feature");
    await writeFile(join(other, "resolve12.txt"), "a\nb\ntheirs\n");
    await stock(["submit", "-d", "Parity upstream", "resolve12.txt"], "dev-feature");
    await tab(page, "Files");
    await button(page, /^resolve12\.txt/).click(wait);
    await button(page, "Preview selected file sync").click(wait);
    await apply(page, /Sync preview: (Updated|Some actions)/);
    await tab(page, "Changes");
    await panel(page).getByRole("checkbox", { name: "Show shelved files" }).uncheck(wait);
    await button(page, /default · Default changelist/i).click(wait);
    await button(page, "List unresolved files").click(wait);
    await panel(page)
      .getByRole("checkbox", { name: /resolve12\.txt/ })
      .check(wait);
    await panel(page).getByLabel("Resolve mode").selectOption("merge");
    await button(page, "Preview resolve").click(wait);
    await apply(page, /merge resolve: Resolve finished/);
    assert.equal(await readFile(join(dev, "resolve12.txt"), "utf8"), "ours\nb\ntheirs\n");
    assert.match((await stock(["resolved", "resolve12.txt"])).stdout, /merge from/);
    await button(page, /default · Default changelist/i).click(wait);
    await panel(page)
      .getByRole("checkbox", { name: /resolve12\.txt/ })
      .check(wait);
    await submit(page, "Web resolved submit", /resolve12\.txt/);
    assert.match(
      (await stock(["changes", "-s", "submitted", "-m", "1"])).stdout,
      /Web resolved submit/,
    );
    assert.match((await stock(["files", "//depot/resolve12.txt"])).stdout, /#3/);
    stockLog("07 actual automatic resolve with stock verify and final review/submit");

    await tab(page, "Files");
    await button(page, /^resolve12[.]txt/).click(wait);
    await button(page, "Preview file edit").click(wait);
    await apply(page, /File edit: Completed/);
    await writeFile(
      join(dev, "resolve12.txt"),
      ["ours2", "b", "theirs", ""].join(String.fromCharCode(10)),
    );
    await stock(["sync", "resolve12.txt"], "dev-feature");
    await stock(["edit", "resolve12.txt"], "dev-feature");
    await writeFile(
      join(other, "resolve12.txt"),
      ["ours", "b", "theirs2", ""].join(String.fromCharCode(10)),
    );
    await stock(["submit", "-d", "Parity manual upstream", "resolve12.txt"], "dev-feature");
    await refresh(page);
    await button(page, /^resolve12[.]txt/).click(wait);
    await button(page, "Preview selected file sync").click(wait);
    await apply(page, /Sync preview: (Updated|Some actions)/);
    await tab(page, "Changes");
    await button(page, /default · Default changelist/i).click(wait);
    await button(page, "List unresolved files").click(wait);
    await panel(page)
      .getByRole("checkbox", { name: /resolve12[.]txt/ })
      .check(wait);
    await panel(page).getByLabel("Resolve mode").selectOption("manual");
    await button(page, "Preview resolve").click(wait);
    {
      // The three-way view comes before the merge tool runs; acceptance stays native.
      await dialog(page).waitFor(wait);
      const before = (await state(page)).toolRevision;
      await dialog(page).getByRole("button", { name: "Apply preview" }).click(wait);
      const merge = page.getByRole("dialog", { name: "Three-way merge view" });
      await merge.waitFor(wait);
      assert.deepEqual(
        await merge
          .getByRole("navigation", { name: "Merge sides" })
          .getByRole("button")
          .allTextContents(),
        [
          "base → yours (your edits)",
          "base → theirs (their edits)",
          "yours → result (what the merge changes)",
        ],
      );
      await assert.rejects(readFile(mergedArgs, "utf8"), /ENOENT/);
      await merge.getByRole("button", { name: "Continue to merge tool" }).click(wait);
      await poll(
        () => state(page),
        (s) => s.toolRevision !== before && /manual resolve: Resolve finished/.test(s.toolNotice),
        "manual resolve",
      );
      await dialog(page).waitFor({ state: "hidden", ...wait });
    }
    assert.equal(await readFile(mergedArgs, "utf8"), "4");
    assert.equal(
      await readFile(join(dev, "resolve12.txt"), "utf8"),
      ["ours2", "b", "theirs2", ""].join(String.fromCharCode(10)),
    );
    stockLog("07 external merge executable argv, reviewed result and mapped file writeback");

    await writeFile(join(dev, "new12.txt"), "web candidate\n");
    await writeFile(join(dev, "clean12.txt"), "temporary file\n");
    await tab(page, "Files");
    await button(page, "Scan for reconcile").click(wait);
    await panel(page)
      .getByRole("checkbox", { name: /new12\.txt/ })
      .check(wait);
    await button(page, "Preview selected scan changes").click(wait);
    await apply(page, /Reconcile workspace files: Completed/i);
    assert.match((await stock(["opened", "new12.txt"])).stdout, /add/);
    assert.doesNotMatch((await stock(["opened"])).stdout, /clean12\.txt/);
    await button(page, "Scan for clean").click(wait);
    await panel(page)
      .getByRole("checkbox", { name: /clean12\.txt/ })
      .check(wait);
    await button(page, "Preview selected scan changes").click(wait);
    await apply(page, /Clean workspace files: Completed/i);
    await assert.rejects(stat(join(dev, "clean12.txt")), /ENOENT/);
    await button(page, /^resolve12\.txt/).click(wait);
    await button(page, "File history").click(wait);
    await panel(page)
      .getByRole("button", { name: /^#3 · change/ })
      .click(wait);
    await page.getByTestId("real-diff").waitFor(wait);
    await button(page, "Open in editor").click(wait);
    await poll(
      () => readFile(captured, "utf8").catch(() => ""),
      (t) => t === join(dev, "resolve12.txt") + "\n",
      "literal editor argument",
    );
    await button(page, "Reveal in file manager").click(wait);
    // The recording `open -R` / `xdg-open` stub receives the mapped path (or its folder).
    const revealTarget = process.platform === "darwin" ? join(dev, "resolve12.txt") : dev;
    await poll(
      () => run.revealed(),
      (lines) => lines.some((line) => line.endsWith(revealTarget)),
      "mapped reveal",
    );
    assert.ok(
      (await run.revealed()).every((line) => line.includes(lab.base + "/ws/dev-main")),
      "only the mapped workspace file is revealed",
    );
    await button(page, /^picture12\.png/).click(wait);
    await button(page, "Compare images").click(wait);
    const image = panel(page).getByRole("region", { name: "Image comparison" });
    await image.getByRole("img", { name: "Before" }).waitFor(wait);
    await image.getByRole("img", { name: "After" }).waitFor(wait);
    assert.match(
      (await image.getByRole("img", { name: "After" }).getAttribute("src")) ?? "",
      /^data:image\/png;base64,/,
    );
    await image.getByRole("checkbox", { name: "Swipe comparison" }).check(wait);
    await image.getByRole("slider", { name: "Image divider" }).waitFor(wait);
    await button(page, "Preview file delete").click(wait);
    await dialog(page).getByText("//depot/picture12.png", { exact: true }).waitFor(wait);
    await apply(page, /File delete: Completed/i);
    assert.match((await stock(["opened", "picture12.png"])).stdout, /delete/);
    await assert.rejects(stat(join(dev, "picture12.png")), /ENOENT/);
    await button(page, /^resolve12[.]txt/).click(wait);
    await panel(page).getByLabel("New basename").fill("resolve12-moved.txt");
    await button(page, "Preview file move").click(wait);
    await dialog(page).getByText("//depot/resolve12-moved.txt", { exact: true }).waitFor(wait);
    await apply(page, /File move: Completed/i);
    assert.ok((await stock(["opened", "resolve12-moved.txt"])).stdout.includes("move/add"));
    assert.match(await readFile(join(dev, "resolve12-moved.txt"), "utf8"), /theirs/);
    const opening = run.context.waitForEvent("page", wait);
    await page.getByRole("button", { name: "New tab", exact: true }).click(wait);
    const peer = await opening;
    await peer.waitForLoadState();
    await peer.getByRole("button", { name: /^Parity fixture/ }).click(wait);
    await peer.getByText("now with shouting", { exact: false }).first().waitFor(wait);
    const prepare = (tab: Page, description: string) =>
      run
        .value(tab, "tool", "change-plan", { action: "create", description })
        .then((value) => (value as { plan: { id: string } }).plan.id);
    const first = await prepare(page, "Concurrent web first"),
      second = await prepare(peer, "Concurrent web second");
    const attempt = (tab: Page, id: string) =>
      run.call(tab, "tool", "apply", { id }).then(
        (reply) => reply.ok,
        () => false,
      );
    assert.equal(await attempt(peer, first), false, "Cross-tab plan must fail");
    const parallel = await Promise.all([attempt(page, first), attempt(peer, second)]);
    assert.equal(parallel.filter(Boolean).length, 1, "Only one workspace mutation may enter");
    assert.equal(await attempt(page, first), false, "A consumed/expired plan must not replay");
    assert.equal(
      (await stock(["changes", "-s", "pending", "-c", "dev-main"])).stdout.match(
        /Concurrent web (first|second)/g,
      )?.length,
      1,
    );
    stockLog("cross-tab plans, competing writes and one-use semantics");
    stockLog(
      "06/08 verified history, canonical paired PNG/swipe, exact reconcile+clean, rename/delete, editor/reveal",
    );
    assert.deepEqual(unexpected, [], "no unexpected consent was shown");
    assert.ok(run.consents.some((shown) => shown.kind === "local-root"));
    assert.ok(run.consents.some((shown) => shown.kind === "merge"));
    assert.ok(run.consents.some((shown) => shown.kind === "write"));
  } finally {
    assert.equal(await run.stop(), 0, "rip4 --web exits cleanly");
  }
} finally {
  await lab.stop();
}
