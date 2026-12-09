import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { LAB_PASSWORD, LabServer } from "@rip4/testkit";
import { poll, wait, WebRun } from "./web.ts";

// Slice 16 WP2, served by rip4 --web against the pinned official p4d (secure
// defaults): connections (add, edit, remove, charset, the discovered row,
// sign out, sign in again), the damaged-settings notice, the command palette,
// help with keys.json overrides, the theme in the shared UI state, and the
// connections view over an open session. Results are checked with stock p4
// and the files rip4 writes, never only through the page.
const log = (step: string) => console.log(`Web chrome: ${step}`);

const lab = await LabServer.start({ secure: true });
let run: WebRun | undefined;
try {
  await lab.p4(["trust", "-y"]);
  await lab.p4(["login"], { stdin: `${LAB_PASSWORD}\n` });
  // One workspace with one submitted file (seed() needs a second signed-in user).
  const client = "dev-main";
  const root = lab.workspaceRoot(client);
  await mkdir(root, { recursive: true });
  await lab.p4(["client", "-i"], {
    stdin: `Client: ${client}\nOwner: dev\nRoot: ${root}\nOptions: noallwrite noclobber nocompress unlocked nomodtime rmdir\nSubmitOptions: submitunchanged\nLineEnd: unix\nView:\n\t//depot/... //${client}/...\n`,
  });
  await writeFile(join(root, "chrome.txt"), "chrome fixture\n");
  await lab.p4(["add", "chrome.txt"], { client, cwd: root });
  await lab.p4(["submit", "-d", "Chrome fixture"], { client, cwd: root });
  const config = join(lab.base, "chrome profiles");
  await mkdir(config, { recursive: true });
  const connections = join(config, "connections.json");
  const uiState = join(config, "ui-state.json");
  // Damaged saved connections: set aside on first read and told once.
  await writeFile(connections, "{ damaged connections");
  // The server reads keys.json; the page receives the keys after the override.
  await writeFile(join(config, "keys.json"), JSON.stringify({ refresh: ["f5"] }));
  const saved = async () =>
    // Absent until the first save after the damaged file was set aside.
    (
      JSON.parse(await readFile(connections, "utf8").catch(() => '{"profiles":[]}')) as {
        profiles: { name: string; port: string; user: string; client?: string; charset?: string }[];
      }
    ).profiles;
  const launch = () =>
    WebRun.start({
      env: { ...lab.env({ client }), RIP4_CONFIG_DIR: config },
      base: lab.base,
      colorScheme: "light",
      // Removing a connection and the local-root review are asked in the page.
      consent: (shown) =>
        shown.kind === "remove" ||
        (shown.kind === "local-root" && shown.detail.includes(lab.base + "/ws/")),
    });

  run = await launch();
  const page = run.page;
  const state = (tab = page) => run!.state(tab);
  const settle = (tab: typeof page, accept: Parameters<WebRun["settle"]>[1], label: string) =>
    run!.settle(tab, accept, label);

  // --- The damaged-settings notice: a label in the page, the path only on request ---
  const notice = page.getByRole("status", { name: "Settings set aside" });
  await notice.getByText(/Connection settings could not be read/).waitFor(wait);
  assert.ok(!(await notice.innerText()).includes(lab.base), "the status shows no local path");
  assert.ok(!JSON.stringify((await state()).notices).includes(lab.base));
  await notice.getByRole("button", { name: "Show file locations" }).click(wait);
  const details = page.getByRole("dialog", { name: "Settings set aside" });
  await details.waitFor(wait);
  assert.match(await details.innerText(), /connections\.json/);
  await details.getByRole("button", { name: "OK" }).click(wait);
  await notice.getByRole("button", { name: "Dismiss" }).click(wait);
  await notice.waitFor({ state: "hidden", ...wait });
  const opening = run.context.waitForEvent("page", wait);
  await page.getByRole("button", { name: "New tab" }).click(wait);
  const second = await opening;
  await second.waitForLoadState();
  await settle(second, (s) => s.counts.profiles >= 1, "second tab");
  assert.deepEqual((await state(second)).notices, [], "told once, not again in a new tab");
  await second.close();
  log("damaged connections.json was told once, its path only on request");

  // --- The discovered connection row (environment), listed after saved ones ---
  await page.getByRole("button", { name: /^Current Perforce settings|^P4CONFIG/ }).waitFor(wait);

  // --- Add, edit and remove saved connections, checked in connections.json ---
  const form = (name: string) => page.getByRole("form", { name });
  await page.getByRole("button", { name: "Add connection" }).click(wait);
  await form("New connection").getByLabel("Name").fill("Chrome fixture");
  await form("New connection").getByLabel("Server").fill(lab.p4port);
  await form("New connection").getByLabel("User").fill("dev");
  await form("New connection").getByLabel("Workspace (optional)").fill(client);
  await form("New connection").getByLabel("Charset (optional)").fill("none");
  await form("New connection").getByRole("button", { name: "Save connection" }).click(wait);
  await poll(saved, (p) => p.some((item) => item.name === "Chrome fixture"), "saved profile");
  assert.deepEqual(
    (await saved()).map(({ name, port, user, client, charset }) => ({
      name,
      port,
      user,
      client,
      charset,
    })),
    [{ name: "Chrome fixture", port: lab.p4port, user: "dev", client, charset: "none" }],
  );
  await page.getByRole("button", { name: "Edit Chrome fixture" }).click(wait);
  await form("Edit connection").getByLabel("Name").fill("Chrome edited");
  await form("Edit connection").getByRole("button", { name: "Save changes" }).click(wait);
  await poll(saved, (p) => p.length === 1 && p[0]!.name === "Chrome edited", "edited profile");
  assert.equal((await saved())[0]!.charset, "none");
  await page.getByRole("button", { name: "Add connection" }).click(wait);
  await form("New connection").getByLabel("Name").fill("Disposable");
  await form("New connection").getByLabel("Server").fill(lab.p4port);
  await form("New connection").getByLabel("User").fill("dev");
  await form("New connection").getByRole("button", { name: "Save connection" }).click(wait);
  await poll(saved, (p) => p.length === 2, "second profile");
  await page.getByRole("button", { name: "Remove Disposable" }).click(wait);
  await poll(saved, (p) => p.length === 1 && p[0]!.name === "Chrome edited", "removed profile");
  assert.ok(run.consents.some((item) => item.title === "Remove connection"));
  // A refused endpoint is refused by the server even when the form is bypassed.
  const refused = await run.call(page, "save", {
    name: "unsafe",
    port: "rsh:/bin/true",
    user: "dev",
  });
  assert.equal(refused.ok, false);
  log("added, edited (charset kept) and removed connections; connections.json matches");

  // --- Connect; user and transport in the header; per-row status ---
  await page.getByRole("button", { name: /^Chrome edited/ }).click(wait);
  await page.getByLabel("Active workspace").getByText(client, { exact: true }).waitFor(wait);
  const connected = await settle(page, (s) => s.connected && s.workspace === client, "connect");
  assert.equal(connected.session, "signed-in");
  await page.getByLabel("Signed in as").getByText("dev").waitFor(wait);
  assert.ok(connected.transport, "the transport is named");

  // --- Command palette runs "Refresh workspace"; F5 (keys.json) runs it too ---
  const refreshes = async () =>
    (await state(page)).activities.filter(
      (item) => item.label === "Refresh workspace" && item.phase === "finished",
    ).length;
  const before = await refreshes();
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.keyboard.press("Control+p");
  const palette = page.getByRole("dialog", { name: "Command palette" });
  await palette.getByLabel("Command", { exact: true }).fill("Refresh workspace");
  await palette.getByLabel("Command", { exact: true }).press("Enter");
  await palette.waitFor({ state: "hidden", ...wait });
  await poll(refreshes, (n) => n > before, "palette refresh");
  const afterPalette = await refreshes();
  await page.keyboard.press("F5");
  await poll(refreshes, (n) => n > afterPalette, "F5 refresh");
  log("palette and the keys.json shortcut ran Refresh workspace");

  // --- Help lists the commands with their keys after overrides ---
  await page.keyboard.press("?");
  const help = page.getByRole("dialog", { name: "Help and key bindings" });
  await help.waitFor(wait);
  const text = await help.innerText();
  for (const expected of ["F5", "Refresh workspace", "Next changelist", "Command palette"])
    assert.ok(text.includes(expected), `help lists ${expected}`);
  assert.ok(/J\s+Next changelist/.test(text), "help shows J for Next changelist");
  await help.getByRole("button", { name: "Close" }).click(wait);
  await help.waitFor({ state: "hidden", ...wait });

  // --- Theme: follows the browser until toggled, then stored in the shared UI state ---
  assert.equal((await state(page)).theme, "system");
  await page.getByRole("button", { name: "Toggle theme" }).click(wait);
  const chosen = "dark"; // the browser is light
  await settle(page, (s) => s.theme === chosen, "theme toggle");
  await poll(
    async () =>
      JSON.parse(await readFile(uiState, "utf8").catch(() => "{}")) as Record<string, unknown>,
    (ui) => ui.theme === chosen && ui.themeChosen === true,
    "stored theme",
  );
  assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), chosen);
  log(`theme toggled to ${chosen} and stored in ui-state.json`);

  // --- The connections view over the open session, and back ---
  await page.getByRole("button", { name: "Connections", exact: true }).click(wait);
  await page.getByRole("heading", { name: "Connections", exact: true }).waitFor(wait);
  assert.equal((await state(page)).connected, true, "the session stays open");
  await page.getByRole("button", { name: "Back to workspace" }).click(wait);
  await page.getByLabel("Active workspace").getByText(client, { exact: true }).waitFor(wait);

  // --- Sign out (stock p4 sees no ticket), then sign in again in the window ---
  await page.getByRole("button", { name: "Connections", exact: true }).click(wait);
  const actions = page.getByRole("toolbar", { name: "Chrome edited actions" });
  await actions.getByText("Signed in").waitFor(wait);
  await actions.getByRole("button", { name: "Sign out" }).click(wait);
  await settle(page, (s) => s.session === "signed-out" && !s.connected, "sign out");
  await actions.getByText("Signed out").waitFor(wait);
  const status = await lab.p4(["login", "-s"]).then(
    () => "valid",
    () => "refused",
  );
  assert.equal(status, "refused", "stock p4 login -s fails after sign out");
  await actions.getByRole("button", { name: "Sign in", exact: true }).click(wait);
  await page.getByText("Enter password:", { exact: true }).waitFor(wait);
  await page.getByLabel("Answer").fill(LAB_PASSWORD);
  await page.getByRole("button", { name: "Continue", exact: true }).click(wait);
  await settle(page, (s) => s.connected && s.session === "signed-in", "sign in again");
  await page.getByLabel("Active workspace").getByText(client, { exact: true }).waitFor(wait);
  assert.match((await lab.p4(["login", "-s"])).stdout, /dev/);
  log("signed out (stock p4 login -s refused) and signed in again with the window's prompt");

  assert.equal(await run.stop(), 0);

  // --- A new start: no notice again, the stored theme applies ---
  run = await launch();
  await run.settle(run.page, (s) => s.counts.profiles >= 1, "restart");
  const restarted = await run.state();
  assert.deepEqual(restarted.notices, []);
  assert.equal(restarted.theme, chosen);
  await run.page.locator(`html[data-theme="${chosen}"]`).waitFor(wait);
  assert.equal(await run.stop(), 0);
  run = undefined;
  console.log("Web chrome: connections, notice, palette, help, theme and sign-in passed.");
} finally {
  await run?.stop().catch(() => undefined);
  await lab.stop();
}
