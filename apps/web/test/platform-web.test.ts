import { setTimeout as delay } from "node:timers/promises";
import { afterEach, expect, test } from "vite-plus/test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Push } from "../src/shared/api.ts";
import { TabPlatform } from "../src/server/platform-web.ts";
import { describe, type Consent } from "../src/server/platform.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function home() {
  // realpathSync.native expands Windows 8.3 short paths (e.g. RUNNER~1) to match fs/promises.realpath.
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "rip4-pick-")));
  dirs.push(dir);
  mkdirSync(join(dir, "work", "inner"), { recursive: true });
  mkdirSync(join(dir, ".hidden"));
  writeFileSync(join(dir, "ca.pem"), "x");
  writeFileSync(join(dir, "notes.txt"), "x");
  return dir;
}

test("a workspace-root pick lists folders as handles and returns the chosen folder", async () => {
  const root = home();
  const pushes: Push[] = [];
  const platform = new TabPlatform((push) => pushes.push(push), root);
  const picked = platform.pickPath("workspace-root");
  const ask = pushes.find((push) => push.type === "pick");
  if (ask?.type !== "pick") throw new Error("no pick pushed");
  const top = await platform.browse(ask.id, "");
  expect(top.path).toBe(root);
  // Folders only, hidden ones left out; the page receives handles, not paths.
  expect(top.entries.map((entry) => entry.name)).toEqual(["work"]);
  expect(JSON.stringify(top.entries)).not.toContain(root);
  const work = await platform.browse(ask.id, top.entries[0]!.id);
  // A handle from an older listing is no longer valid.
  expect(() => platform.pick(ask.id, top.here)).toThrow();
  platform.pick(ask.id, work.here);
  expect(await picked).toBe(join(root, "work"));
  // The pick is over; it cannot be answered again.
  expect(() => platform.pick(ask.id, "")).toThrow();
});

test("a certificate pick lists likely files first and refuses a folder as the answer", async () => {
  const root = home();
  const pushes: Push[] = [];
  const platform = new TabPlatform((push) => pushes.push(push), root);
  const picked = platform.pickPath("swarm-ca");
  const ask = pushes.find((push) => push.type === "pick");
  if (ask?.type !== "pick") throw new Error("no pick pushed");
  const top = await platform.browse(ask.id, "");
  expect(top.entries.map((entry) => entry.name)).toEqual(["work", "ca.pem", "notes.txt"]);
  expect(() => platform.pick(ask.id, top.entries[0]!.id)).toThrow("Choose a file");
  platform.pick(ask.id, top.entries[1]!.id);
  expect(await picked).toBe(join(root, "ca.pem"));
});

test("an aborted consent is withdrawn from the tab and declined; closing declines the rest", async () => {
  const pushes: Push[] = [];
  const platform = new TabPlatform((push) => pushes.push(push), tmpdir());
  const abort = new AbortController();
  const first = platform.consent(
    { kind: "trust", port: "ssl:p4:1666", fingerprint: "AA" },
    abort.signal,
  );
  abort.abort();
  expect(await first).toBe(false);
  expect(pushes.map((push) => push.type)).toEqual(["consent", "consent-closed"]);
  const second = platform.consent({ kind: "merge", result: "r" });
  const pick = platform.pickPath("swarm-ca");
  platform.close();
  expect(await second).toBe(false);
  expect(await pick).toBeUndefined();
  expect(await platform.consent({ kind: "merge", result: "r" })).toBe(false);
});

test("every consent kind reaches the tab with its wording and is decided only by the answer", async () => {
  const consents: Consent[] = [
    { kind: "remove", name: "Fixture" },
    { kind: "local-root", port: "ssl:p4:1666", client: "dev-main", root: "/work/dev-main" },
    { kind: "trust", port: "ssl:p4:1666", fingerprint: "AB:CD:EF" },
    {
      kind: "write",
      title: "Revert files",
      notice: "Local edits are lost",
      rows: [{ label: "//depot/a.txt", detail: "edit" }],
      count: 1,
    },
    { kind: "merge", result: "merged text" },
    { kind: "swarm", message: "Publish review", detail: "https://swarm.test", accept: "Publish" },
  ];
  for (const consent of consents)
    for (const accepted of [true, false]) {
      const pushes: Push[] = [];
      const platform = new TabPlatform((push) => pushes.push(push), tmpdir());
      const decided = platform.consent(consent);
      const ask = pushes.find((push) => push.type === "consent");
      if (ask?.type !== "consent") throw new Error(`no ${consent.kind} consent pushed`);
      expect(ask.kind).toBe(consent.kind);
      expect(ask.text).toEqual(describe(consent));
      expect(ask.text.title.length).toBeGreaterThan(0);
      expect(ask.text.accept.length).toBeGreaterThan(0);
      // Nothing is decided before the tab answers, and an answer counts once.
      expect(await Promise.race([decided, delay(5).then(() => "pending")])).toBe("pending");
      platform.answer(ask.id, accepted);
      expect(await decided).toBe(accepted);
      expect(() => platform.answer(ask.id, true)).toThrow();
    }
});
