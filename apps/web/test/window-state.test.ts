import { writeFile } from "node:fs/promises";
import { afterEach, expect, test } from "vite-plus/test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ProfileStore,
  StorageNotices,
  UiStateStore,
  WorkspaceMutationCoordinator,
} from "@rip4/core";
import { LAB_PASSWORD, LabServer } from "@rip4/testkit";
import { openTestHost } from "../../../packages/p4-native/test/fixture-host.ts";
import type { TransportPool } from "../src/server/host-pool.ts";
import { Handles, WindowState, type WindowOptions } from "../src/server/window-state.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function windowState(options: Partial<WindowOptions> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "rip4-window-"));
  dirs.push(dir);
  return new WindowState({
    profiles: new ProfileStore(join(dir, "profiles.json")),
    ui: new UiStateStore(join(dir, "ui-state.json")),
    pool: {} as TransportPool,
    notify: () => {},
    allowLocalReview: async () => undefined,
    trustServer: async () => false,
    coordinator: new WorkspaceMutationCoordinator(),
    // No discovered row from the developer's own Perforce settings.
    env: {},
    cwd: dir,
    ...options,
  });
}

test("an operation that reports progress keeps its handle and can be cancelled", async () => {
  const state = windowState();
  const started = Promise.withResolvers<(done: number) => void>();
  const op = state.shell.operations.run("Sync workspace", (signal, progress) => {
    started.resolve((done) =>
      progress({
        kind: "progress",
        unit: "files",
        done,
        total: 3,
        description: `${done} of 3 files`,
        finished: false,
      }),
    );
    return new Promise((_, reject) =>
      signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
    );
  });
  const tick = await started.promise;
  const before = state.state().activities[0]!;
  expect(before.cancellable).toBe(true);
  // Every tick replaces core's operations array; the token must survive it.
  for (let done = 1; done <= 3; done++) tick(done);
  const after = state.state().activities[0]!;
  expect(after.progress).toBe("3 of 3 files");
  expect(after.id).toBe(before.id);
  state.cancel(after.id);
  await expect(op.result).rejects.toBeDefined();
  expect(state.state().activities[0]).toMatchObject({ id: before.id, phase: "cancelled" });
  expect(state.state().activities[0]!.cancellable).toBe(false);
  await state.close();
});

test("activity and notices never show an absolute local path to the window", async () => {
  const state = windowState();
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  // P4API names the local file it transfers (observed during a submit on 2026.1/3141402).
  const op = state.shell.operations.run("Submit change", async (_signal, progress) => {
    progress({
      kind: "progress",
      unit: "bytes",
      done: 10,
      total: 100,
      description: "/Users/someone/lab/ws/dev-main/services/billing/client.ts",
      finished: false,
    });
    started.resolve();
    await release.promise;
  });
  await started.promise;
  // No workspace is open here, so only the file's name remains.
  expect(state.state().activities[0]).toMatchObject({
    label: "Submit change",
    progress: "…/client.ts",
  });
  state.toolFinished("File edit", "Completed · /Users/someone/lab/ws/dev-main/src/app.ts opened");
  expect(state.state().toolNotice).toBe("File edit: Completed · …/app.ts opened");
  release.resolve();
  await op.result;
  await state.close();
});

test("an operation that cannot be cancelled is not offered a cancel", async () => {
  const state = windowState();
  const release = Promise.withResolvers<void>();
  const op = state.shell.operations.run("Submit", () => release.promise, { dynamicCancel: true });
  await Promise.resolve();
  expect(state.state().activities[0]!.cancellable).toBe(false);
  release.resolve();
  await op.result;
  await state.close();
});

test("handles name stable keys, expire with their scope and stay bounded", () => {
  const table = new Handles(2);
  table.scope("connection-1");
  const a = table.id("a");
  expect(table.id("a")).toBe(a);
  expect(table.find(a, [{ k: "b" }, { k: "a" }], (row) => row.k)).toEqual({ k: "a" });
  expect(() => table.find(a, [{ k: "b" }], (row) => row.k)).toThrow(/expired/);
  table.scope("connection-1");
  expect(table.key(a)).toBe("a");
  table.id("b");
  table.id("c");
  expect(() => table.key(a)).toThrow(/expired/);
  const c = table.id("c");
  table.scope("connection-2");
  expect(() => table.key(c)).toThrow(/expired/);
});

test("TLS trust is decided by the native callback; the window only answers the password", async () => {
  const lab = await LabServer.start({ secure: true });
  try {
    const pool: TransportPool = { open: (s) => openTestHost(s), close: async () => {} };
    const open = async (trusted: boolean) => {
      const asked: { port: string; fingerprint: string }[] = [];
      const kinds: string[] = [];
      const state: WindowState = windowState({
        profiles: new ProfileStore(join(lab.base, `profiles-${trusted}.json`)),
        pool,
        env: lab.env(),
        cwd: lab.base,
        trustServer: async (port, fingerprint) => {
          asked.push({ port, fingerprint });
          return trusted;
        },
        notify: () => {
          const prompt = state.state().prompt;
          if (!prompt) return;
          kinds.push(prompt.kind);
          state.answer(prompt.id, LAB_PASSWORD);
        },
      });
      await state.save({ name: "Official fixture", port: lab.p4port, user: "dev" });
      await state.connect(state.list("profiles").rows[0]!.id);
      return { state, asked, kinds };
    };
    const declined = await open(false);
    expect(declined.asked).toHaveLength(1);
    expect(declined.kinds).toEqual([]);
    expect(declined.state.state().connected).toBe(false);
    expect(declined.state.state().error).not.toBe("");
    expect(existsSync(lab.env().P4TRUST!)).toBe(false);
    await declined.state.close();

    const accepted = await open(true);
    expect(accepted.asked).toHaveLength(1);
    expect(accepted.asked[0]!.port).toBe(lab.p4port);
    expect(accepted.asked[0]!.fingerprint).toMatch(/^[0-9A-F]{2}(:[0-9A-F]{2})+$/);
    expect(accepted.kinds).toEqual(["secret"]);
    expect(accepted.state.state()).toMatchObject({ connected: true, user: "dev", error: "" });
    expect(existsSync(lab.env().P4TRUST!)).toBe(true);
    await accepted.state.close();
  } finally {
    await lab.stop();
  }
}, 60_000);

test("a section list is sent whole and filtered in main, not paged", async () => {
  const state = windowState();
  for (let i = 0; i < 70; i++)
    await state.save({ name: `Server ${i}`, port: `host${i}.example:1666`, user: "dev" });
  const all = state.list("profiles");
  // More than the old 64-row page, in one reply.
  expect(all.total).toBe(70);
  expect(all.rows).toHaveLength(70);
  const some = state.list("profiles", "SERVER 6");
  expect(some.rows.map((row) => row.label).sort()).toEqual(
    ["Server 6", ...Array.from({ length: 10 }, (_, i) => `Server 6${i}`)].sort(),
  );
  expect(some.total).toBe(11);
  // Tokens are stable across lists, so a filtered row still connects to the same profile.
  expect(all.rows.find((row) => row.label === "Server 6")!.id).toBe(
    some.rows.find((row) => row.label === "Server 6")!.id,
  );
  await state.close();
});

/** Answers every password prompt the window shows with `value`. */
function answering(get: () => WindowState, value: string) {
  return () => {
    const prompt = get().state().prompt;
    if (prompt) get().answer(prompt.id, value);
  };
}

test("editing the open connection closes its session; removal needs the native confirmation", async () => {
  const lab = await LabServer.start();
  try {
    const removals: string[] = [];
    let allow = false;
    const path = join(lab.base, "edit", "connections.json");
    const state = windowState({
      profiles: new ProfileStore(path),
      pool: { open: (s) => openTestHost(s), close: async () => {} },
      env: lab.env(),
      cwd: lab.base,
      confirmRemove: async (name) => (removals.push(name), allow),
    });
    try {
      await state.save({
        name: "Fixture",
        port: lab.p4port,
        user: "dev",
        // The fixture server is not in Unicode mode, so `none` is the charset it accepts.
        charset: "none",
      });
      await state.loadProfiles();
      const id = state.list("profiles").rows.find((row) => !row.discovered)!.id;
      expect(state.profile(id)).toEqual({
        name: "Fixture",
        port: lab.p4port,
        user: "dev",
        // The fixture server is not in Unicode mode, so `none` is the charset it accepts.
        charset: "none",
      });
      await state.connect(id);
      expect(state.state()).toMatchObject({ connected: true, session: "signed-in", user: "dev" });
      expect(state.list("profiles").rows.find((row) => row.id === id)).toMatchObject({
        current: true,
        status: "logged-in",
      });

      await state.edit(id, { name: "Fixture renamed", port: lab.p4port, user: "dev" });
      expect(state.state()).toMatchObject({ connected: false, session: "none" });
      expect(state.list("profiles").rows.find((row) => row.id === id)).toMatchObject({
        label: "Fixture renamed",
        status: "not connected",
      });
      const saved = JSON.parse(readFileSync(path, "utf8")) as { profiles: { name: string }[] };
      expect(saved.profiles.map((p) => p.name)).toEqual(["Fixture renamed"]);
      expect(state.profile(id).charset).toBeUndefined();

      // Declined in the native dialog: nothing is removed.
      await state.remove(id);
      expect(removals).toEqual(["Fixture renamed"]);
      expect(state.list("profiles").rows.some((row) => row.id === id)).toBe(true);
      allow = true;
      await state.remove(id);
      expect(state.list("profiles").rows.some((row) => row.id === id)).toBe(false);
      expect((await new ProfileStore(path).read()).profiles).toEqual([]);
    } finally {
      await state.close();
    }
  } finally {
    await lab.stop();
  }
}, 60_000);

test("signing out leaves the session open but signed out; signing in again restores it", async () => {
  const lab = await LabServer.start({ secure: true });
  try {
    let state: WindowState | undefined;
    state = windowState({
      profiles: new ProfileStore(join(lab.base, "logout", "connections.json")),
      pool: { open: (s) => openTestHost(s), close: async () => {} },
      env: lab.env(),
      cwd: lab.base,
      trustServer: async () => true,
      notify: answering(() => state!, LAB_PASSWORD),
    });
    try {
      await state.save({ name: "Secure", port: lab.p4port, user: "dev" });
      await state.loadProfiles();
      const id = state.list("profiles").rows.find((row) => !row.discovered)!.id;
      await state.connect(id);
      expect(state.state()).toMatchObject({ connected: true, session: "signed-in" });

      await state.logout();
      // Not connected for the window, whatever else the session still holds.
      expect(state.state()).toMatchObject({ connected: false, session: "signed-out" });
      expect(state.list("profiles").rows.find((row) => row.id === id)?.status).toBe("signed-out");
      expect(() => state!.refresh()).toThrow(/not ready/);
      expect((await lab.p4(["login", "-s"]).catch((error: Error) => error)) instanceof Error).toBe(
        true,
      );

      await state.signIn(false);
      expect(state.state()).toMatchObject({ connected: true, session: "signed-in", error: "" });
      expect((await lab.p4(["login", "-s"])).stdout).toContain("dev");
    } finally {
      await state.close();
    }
  } finally {
    await lab.stop();
  }
}, 60_000);

test("a discovered connection is listed after the saved ones and its rsh: endpoint is refused", async () => {
  let opened = 0;
  const state = windowState({
    pool: {
      open: () => {
        opened++;
        throw new Error("no transport in this test");
      },
      close: async () => {},
    },
    env: { P4PORT: "rsh:/bin/sh -c true", P4USER: "dev" },
  });
  try {
    await state.save({ name: "Saved", port: "host.example:1666", user: "dev" });
    await state.loadProfiles();
    const rows = state.list("profiles").rows;
    expect(rows.map((row) => [row.label, !!row.discovered])).toEqual([
      ["Saved", false],
      ["Current Perforce settings", true],
    ]);
    const discovered = rows[1]!;
    expect(() => state.profile(discovered.id)).toThrow(/not saved/);
    await expect(state.remove(discovered.id)).rejects.toThrow(/not saved/);
    await state.connect(discovered.id);
    expect(state.state()).toMatchObject({ connected: false, session: "none" });
    expect(state.state().error).toMatch(/TCP or TLS/);
    expect(opened).toBe(0);
  } finally {
    await state.close();
  }
});

test("damaged settings are told once across windows that share notices, without the path", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rip4-notice-"));
  dirs.push(dir);
  const path = join(dir, "connections.json");
  await writeFile(path, "{ damaged");
  const profiles = new ProfileStore(path);
  const notices = new StorageNotices([profiles.storage]);
  const first = windowState({ profiles, notices });
  const second = windowState({ profiles, notices });
  try {
    await first.loadProfiles();
    await second.loadProfiles();
    expect(first.state().notices).toHaveLength(1);
    expect(first.state().notices[0]).toContain("Connection settings");
    expect(first.state().notices[0]).not.toContain(dir);
    expect(first.noticeDetails()[0]).toContain(dir);
    second.dismissNotices();
    expect(first.state().notices).toEqual([]);
    await first.loadProfiles();
    expect(first.state().notices).toEqual([]);
  } finally {
    await first.close();
    await second.close();
  }
});

test("the review heading, stale flag, theme and transport come from core", async () => {
  const state = windowState({ theme: () => "light" });
  try {
    expect(state.state()).toMatchObject({
      theme: "light",
      stale: false,
      heading: "",
      transport: "",
      errorCode: "",
      errorHint: "",
    });
  } finally {
    await state.close();
  }
});
