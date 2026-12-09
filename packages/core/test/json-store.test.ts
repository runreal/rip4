import { spawn } from "node:child_process";
import { afterEach, expect, test } from "vite-plus/test";
import { mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import {
  BusyError,
  JsonStore,
  LocalReviewProvider,
  ProfileStore,
  ReviewMarks,
  StorageError,
  StorageNotices,
  setAsideText,
  UiStateStore,
} from "../src/index.ts";

const dirs: string[] = [];
async function temp() {
  const dir = await mkdtemp(join(tmpdir(), "rip4-store-"));
  dirs.push(dir);
  return dir;
}
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});
const counter = (path: string, options: { lockTimeoutMs?: number; staleLockMs?: number } = {}) =>
  new JsonStore<{ count: number }>({
    path,
    version: 1,
    label: "Counter",
    parse: (data) => {
      if (!Number.isSafeInteger(data.count)) throw new Error("count");
      return { count: data.count as number };
    },
    empty: () => ({ count: 0 }),
    ...options,
  });
const aside = async (dir: string, name: string) =>
  (await readdir(dir)).filter((file) => file.startsWith(`${name}.corrupt-`));

test("a lock left by a crashed process is recovered", async () => {
  const dir = await temp();
  const path = join(dir, "state.json");
  const module = new URL("../src/json-store.ts", import.meta.url).href;
  // The child takes the lock and never releases it; then it is killed.
  const script = `const { JsonStore } = await import(${JSON.stringify(module)});
    const store = new JsonStore({ path: process.argv[1], version: 1, label: "Counter",
      parse: (d) => d, empty: () => ({ count: 0 }) });
    void store.update(() => { console.log("locked"); return new Promise(() => {}); });`;
  const child = spawn(
    process.execPath,
    ["--input-type=module", "--import=vite-plus/register", "-e", script, path],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  const firstChunk = await new Promise<string>((resolve) => {
    child.stdout.once("data", (chunk: Buffer) => resolve(chunk.toString("utf8")));
  });
  expect(firstChunk).toContain("locked");
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  child.kill("SIGKILL");
  await exited;
  expect((await readdir(dir)).includes("state.json.lock")).toBe(true);
  const started = Date.now();
  await counter(path).update((value) => {
    value.count++;
  });
  expect(Date.now() - started).toBeLessThan(1000);
  expect(await counter(path).read()).toEqual({ count: 1 });
  expect((await readdir(dir)).some((name) => name.includes(".lock"))).toBe(false);
});

test("a live owner's lock is respected until it is old; an ownerless old lock is recovered", async () => {
  const dir = await temp();
  const path = join(dir, "state.json");
  const lock = `${path}.lock`;
  await mkdir(lock);
  const owner = { pid: process.pid, host: hostname(), created: Date.now(), token: "held" };
  await writeFile(join(lock, "owner.json"), JSON.stringify(owner));
  await expect(counter(path, { lockTimeoutMs: 100 }).update(() => {})).rejects.toBeInstanceOf(
    BusyError,
  );
  await writeFile(join(lock, "owner.json"), JSON.stringify({ ...owner, created: 0 }));
  await counter(path, { lockTimeoutMs: 100 }).update((value) => {
    value.count = 5;
  });
  // A crash between creating the directory and writing its owner record.
  await mkdir(lock);
  const old = new Date(Date.now() - 60_000);
  await utimes(lock, old, old);
  await counter(path, { lockTimeoutMs: 100 }).update((value) => {
    value.count++;
  });
  expect(await counter(path).read()).toEqual({ count: 6 });
});

test("concurrent processes never lose an update", async () => {
  const dir = await temp();
  const path = join(dir, "state.json");
  const module = new URL("../src/json-store.ts", import.meta.url).href;
  const script = `const { JsonStore } = await import(${JSON.stringify(module)});
    const store = new JsonStore({ path: process.argv[1], version: 1, label: "Counter",
      parse: (d) => d, empty: () => ({ count: 0 }), lockTimeoutMs: 10000 });
    for (let i = 0; i < 10; i++) await store.update((v) => { v.count++; });`;
  const children = [0, 1, 2].map(() =>
    spawn(
      process.execPath,
      ["--input-type=module", "--import=vite-plus/register", "-e", script, path],
      { stdio: ["ignore", "ignore", "pipe"] },
    ),
  );
  expect(
    await Promise.all(
      children.map(
        (child) => new Promise<number | null>((resolve) => child.once("close", resolve)),
      ),
    ),
  ).toEqual([0, 0, 0]);
  expect(await counter(path).read()).toEqual({ count: 30 });
});

test("corrupt and invalid files are set aside, never silently wiped", async () => {
  const dir = await temp();
  const path = join(dir, "state.json");
  await writeFile(path, "{ not json");
  const store = counter(path);
  expect(await store.read()).toEqual({ count: 0 });
  const [moved] = await aside(dir, "state.json");
  expect(await readFile(join(dir, moved!), "utf8")).toBe("{ not json");
  expect(store.quarantined).toEqual([join(dir, moved!)]);
  await writeFile(path, JSON.stringify({ version: 1, count: "seven" }));
  await store.update((value) => {
    value.count = 1;
  });
  expect(await aside(dir, "state.json")).toHaveLength(2);
  expect(JSON.parse(await readFile(path, "utf8"))).toEqual({ version: 1, count: 1 });
});

test("each store recovers its own way: UI state and marks set aside, profiles and notes refuse", async () => {
  const dir = await temp();
  // UI state from another version no longer blocks the shell.
  const ui = new UiStateStore(join(dir, "ui-state.json"));
  await writeFile(ui.path, JSON.stringify({ version: 9, theme: "light" }));
  expect(await ui.read()).toEqual({ theme: "dark", themeChosen: false, workspaces: [] });
  await ui.remember("server", "one");
  expect((await ui.read()).workspaces).toEqual([{ key: "server", recent: ["one"] }]);
  expect(await aside(dir, "ui-state.json")).toHaveLength(1);

  // Corrupt review marks are kept aside instead of being wiped by the next toggle.
  const marksPath = join(dir, "reviewed.json");
  await writeFile(marksPath, '["unversioned", ');
  const marks = new ReviewMarks(marksPath);
  expect(await marks.toggle("a")).toEqual(["a"]);
  const [kept] = await aside(dir, "reviewed.json");
  expect(await readFile(join(dir, kept!), "utf8")).toBe('["unversioned", ');

  // Newer connection settings are left untouched: reads and writes refuse.
  const profilesPath = join(dir, "connections.json");
  const newer = JSON.stringify({ version: 2, profiles: [], future: true });
  await writeFile(profilesPath, newer);
  const profiles = new ProfileStore(profilesPath);
  await expect(profiles.read()).rejects.toBeInstanceOf(StorageError);
  await expect(profiles.save({ name: "x", port: "p:1666", user: "u" })).rejects.toThrow(
    "another rip4 version",
  );
  expect(await readFile(profilesPath, "utf8")).toBe(newer);

  // A lock directory left by a crashed rip4 no longer locks connections for ever.
  const lockedPath = join(dir, "locked", "connections.json");
  await mkdir(`${lockedPath}.lock`, { recursive: true });
  const long = new Date(Date.now() - 120_000);
  await utimes(`${lockedPath}.lock`, long, long);
  const saved = await new ProfileStore(lockedPath).save({ name: "x", port: "p:1666", user: "u" });
  expect((await new ProfileStore(lockedPath).read()).profiles).toEqual([saved]);

  // Notes with an invalid thread are set aside whole, not partially kept.
  const notesPath = join(dir, "annotations.json");
  await writeFile(
    notesPath,
    JSON.stringify({
      version: 1,
      reviews: [{ connection: "c", change: "1", threads: [{ id: 1, messages: [] }] }],
    }),
  );
  const notes = new LocalReviewProvider(notesPath);
  expect(await notes.threads("c", "1")).toEqual([]);
  expect(notes.quarantined).toHaveLength(1);
});

test("storage notices name each kept copy once, from any store, until acknowledged", async () => {
  const dir = await temp();
  const profiles = new ProfileStore(join(dir, "connections.json"));
  const ui = new UiStateStore(join(dir, "ui-state.json"));
  const marks = new ReviewMarks(join(dir, "reviewed.json"));
  await writeFile(profiles.path, "{ damaged");
  await writeFile(ui.path, "[]");
  const notices = new StorageNotices([profiles.storage, ui.storage, marks.storage]);
  let told = 0;
  notices.subscribe(() => told++);
  expect(notices.getSnapshot()).toEqual([]);
  expect((await profiles.read()).profiles).toEqual([]);
  await ui.read();
  await marks.read();
  const [first, second] = notices.getSnapshot();
  expect(notices.getSnapshot()).toHaveLength(2);
  expect(first).toMatchObject({ label: "Connection settings", path: profiles.path });
  expect(first!.kept.startsWith(`${profiles.path}.corrupt-`)).toBe(true);
  expect(await readFile(first!.kept, "utf8")).toBe("{ damaged");
  expect(second).toMatchObject({ label: "UI settings", path: ui.path });
  expect(setAsideText(first!)).toContain(first!.kept);
  expect(told).toBe(2);
  notices.acknowledge();
  expect(notices.getSnapshot()).toEqual([]);
  // Read again: nothing new was set aside, so nothing is told again.
  await profiles.read();
  await ui.read();
  expect(notices.getSnapshot()).toEqual([]);
  // A store that already set a file aside before the notices were made is still told.
  expect(new StorageNotices([ui.storage]).getSnapshot()).toHaveLength(1);
  notices.close();
});
