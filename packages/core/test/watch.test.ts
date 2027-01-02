import { EventEmitter } from "node:events";
import type { FSWatcher } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, expect, test, vi } from "vite-plus/test";
import { CliTransport, P4 } from "@rip4/p4";
import { LabServer, seed, type Seeded } from "@rip4/testkit";
import {
  ShellController,
  shellSource,
  UiStateStore,
  WorkspaceWatcher,
  type ConnectionSession,
  type ShellSource,
} from "../src/index.ts";

let server: LabServer;
let seeded: Seeded;
let storeDir: string;

beforeAll(async () => {
  server = await LabServer.start();
  seeded = await seed(server);
  storeDir = await mkdtemp(join(tmpdir(), "rip4-watch-test-"));
}, 30_000);

afterAll(async () => {
  await server?.stop();
  if (storeDir) await rm(storeDir, { recursive: true, force: true });
});

async function waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error("Timed out waiting for condition");
    await new Promise((r) => setTimeout(r, 40));
  }
}

/**
 * Write a file and wait for the watcher to react. On macOS under heavy parallel
 * test load, FSEvents can take >100ms after `fs.watch` returns to attach; if the
 * first write landed during warmup, touch the file again after 400ms.
 */
async function writeAndWait(
  filePath: string,
  content: string,
  predicate: () => boolean,
  timeoutMs = 5_000,
): Promise<void> {
  await writeFile(filePath, content);
  const start = Date.now();
  let lastTouch = start;
  while (!predicate()) {
    const now = Date.now();
    if (now - start > timeoutMs) throw new Error("Timed out waiting for condition");
    if (now - lastTouch >= 400) {
      await writeFile(filePath, content);
      lastTouch = now;
    }
    await new Promise((r) => setTimeout(r, 40));
  }
}

test("watch mode auto-reloads open pending diff on external workspace save and pauses when signed out", async () => {
  const root = server.workspaceRoot("dev-main");
  const p4 = new P4(
    new CliTransport({
      port: server.p4port,
      user: "dev",
      client: "dev-main",
      cwd: root,
      env: server.env(),
      executable: server.toolchain.p4,
    }),
  );
  const info = await p4.info();
  let signedOut = false;
  const session: ConnectionSession = {
    p4,
    info,
    get needsSignIn() {
      return signedOut;
    },
    close: () => p4.close(),
  } as unknown as ConnectionSession;

  const shell = new ShellController(
    new UiStateStore(join(storeDir, "ui.json")),
    undefined,
    undefined,
    undefined,
    50,
  );
  const refreshes = vi.spyOn(shell, "refreshPendingReview").mock.results;
  try {
    await shell.replace(shellSource(session, { port: server.p4port }));
    await shell.openReview({ kind: "pending", change: seeded.pending });

    const utilFile = shell
      .getSnapshot()
      .review!.files.find((f) => f.identity.path === "//depot/src/util.ts")!;
    await shell.selectReviewFile(utilFile.identity.key);
    expect(shell.getSnapshot().reviewDiffs[utilFile.identity.key]?.patch).toContain("HELLO");

    shell.setWatchEnabled(true);
    expect(shell.getSnapshot().watchEnabled).toBe(true);
    expect(shell.getSnapshot().watchActive).toBe(true);

    // External save to workspace file should auto-reload the diff
    const diskPath = join(root, "src", "util.ts");
    await writeAndWait(
      diskPath,
      "export const greet = (name: string) => `WATCHED ${name.toUpperCase()}`;\n",
      () =>
        shell.getSnapshot().reviewDiffs[utilFile.identity.key]?.patch?.includes("WATCHED") ?? false,
    );
    expect(shell.getSnapshot().reviewDiffs[utilFile.identity.key]?.patch).toContain("WATCHED");

    // One save can be reported twice (file and directory watcher), so another refresh may
    // still be running. It started signed in and would rightly read the next edit: let it finish.
    for (let settled = -1; settled !== refreshes.length;) {
      settled = refreshes.length;
      await Promise.all(refreshes.map((refresh) => refresh.value));
    }

    // When signed out, watch mode pauses and ignores external saves
    signedOut = true;
    await writeFile(
      diskPath,
      "export const greet = (name: string) => `SIGNED_OUT_EDIT ${name}`;\n",
    );
    await new Promise((r) => setTimeout(r, 200));
    expect(shell.getSnapshot().reviewDiffs[utilFile.identity.key]?.patch).not.toContain(
      "SIGNED_OUT_EDIT",
    );

    // Switching to a submitted CL deactivates the watcher
    signedOut = false;
    await shell.openReview({ kind: "submitted", change: seeded.submitted[1]! });
    expect(shell.getSnapshot().watchEnabled).toBe(true);
    expect(shell.getSnapshot().watchActive).toBe(false);

    // Disabling watch turns it off cleanly
    shell.setWatchEnabled(false);
    expect(shell.getSnapshot().watchEnabled).toBe(false);
    expect(shell.getSnapshot().watchActive).toBe(false);
  } finally {
    await shell.close();
  }
}, 20_000);

function createFakeWatchFactory() {
  const created: {
    dir: string;
    recursive: boolean;
    emitter: EventEmitter & { close: () => void; closed: boolean };
    listener: (event: string, filename: string | Buffer | null) => void;
  }[] = [];

  const watchFn = ((
    dir: string,
    opts: { recursive?: boolean },
    listener: (event: string, filename: string | Buffer | null) => void,
  ) => {
    const emitter = Object.assign(new EventEmitter(), {
      closed: false,
      close() {
        this.closed = true;
      },
      ref() {
        return this;
      },
      unref() {
        return this;
      },
    });
    created.push({ dir, recursive: !!opts.recursive, emitter, listener });
    return emitter as unknown as FSWatcher;
  }) as unknown as typeof import("node:fs").watch;

  return { created, watchFn };
}

test("WorkspaceWatcher coalesces bursts, bounds continuous writes with maxWaitMs, and cancels on stop (F4, G2)", async () => {
  const { created, watchFn } = createFakeWatchFactory();
  const batches: ReadonlySet<string>[] = [];
  const watcher = new WorkspaceWatcher({
    debounceMs: 60,
    maxWaitMs: 140,
    isPaused: () => false,
    onChange: (paths) => batches.push(paths),
    watchFn,
  });

  watcher.start("/fake/root");
  expect(watcher.active).toBe(true);
  const w = created[0]!;

  // Burst of rapid writes coalesces into one callback with both paths.
  w.listener("change", "src/a.ts");
  w.listener("change", "src/b.ts");
  w.listener("change", "src/a.ts");
  // Ignored paths do not appear.
  w.listener("change", ".git/index");
  w.listener("change", "src/a.ts.swp");
  await waitFor(() => batches.length === 1, 1_000);
  expect(batches.length).toBe(1);
  expect(batches[0]!.has(resolve("/fake/root", "src/a.ts"))).toBe(true);
  expect(batches[0]!.has(resolve("/fake/root", "src/b.ts"))).toBe(true);
  expect(batches[0]!.size).toBe(2);

  // Continuous writes faster than debounceMs still flush within maxWaitMs.
  const start = Date.now();
  const interval = setInterval(() => {
    w.listener("change", "src/build.ts");
  }, 25);
  try {
    await waitFor(() => batches.length >= 2, 1_000);
    expect(Date.now() - start).toBeLessThan(600);
  } finally {
    clearInterval(interval);
  }

  // Cancellation via stop() drops pending timers and prevents onChange from firing.
  const countBeforeStop = batches.length;
  w.listener("change", "src/cancelled.ts");
  watcher.stop();
  expect(watcher.active).toBe(false);
  expect(w.emitter.closed).toBe(true);
  await new Promise((r) => setTimeout(r, 120));
  expect(batches.length).toBe(countBeforeStop);
});

test("WorkspaceWatcher marks dead watcher inactive on error and allows re-attaching (F2, G2)", async () => {
  const { created, watchFn } = createFakeWatchFactory();
  const stateChanges: boolean[] = [];
  const watcher = new WorkspaceWatcher({
    debounceMs: 30,
    isPaused: () => false,
    onChange: () => {},
    onStateChange: (active) => stateChanges.push(active),
    watchFn,
  });

  watcher.start("/fake/disappearing");
  expect(watcher.active).toBe(true);
  expect(watcher.root).toBe("/fake/disappearing");

  // Simulate directory removal error (ENOENT).
  const err = Object.assign(new Error("ENOENT: no such file or directory"), { code: "ENOENT" });
  created[0]!.emitter.emit("error", err);

  expect(watcher.active).toBe(false);
  expect(watcher.root).toBeUndefined();
  expect(created[0]!.emitter.closed).toBe(true);
  expect(stateChanges).toEqual([false]);

  // Calling start() with the same root re-attaches cleanly (was previously a no-op).
  watcher.start("/fake/disappearing");
  expect(watcher.active).toBe(true);
  expect(created.length).toBe(2);
  watcher.stop();
});

test("WorkspaceWatcher falls back to non-recursive fallbackDirs on async recursive error (F3)", async () => {
  const { created, watchFn } = createFakeWatchFactory();
  const batches: ReadonlySet<string>[] = [];
  const stateChanges: boolean[] = [];
  const watcher = new WorkspaceWatcher({
    debounceMs: 30,
    isPaused: () => false,
    onChange: (paths) => batches.push(paths),
    onStateChange: (active) => stateChanges.push(active),
    watchFn,
  });

  watcher.start("/linux/ws", ["/linux/ws/src"]);
  expect(created.length).toBe(1);
  expect(created[0]!.recursive).toBe(true);

  // Simulate async recursive watch failure on Linux.
  const err = Object.assign(new Error("Recursive watch not supported"), {
    code: "ERR_FEATURE_UNAVAILABLE_ON_PLATFORM",
  });
  created[0]!.emitter.emit("error", err);

  // Watcher should have fallen back to non-recursive watches on root + fallbackDirs.
  expect(watcher.active).toBe(true);
  expect(stateChanges).toEqual([]);
  const nonRecursiveDirs = created.filter((c) => !c.recursive).map((c) => c.dir);
  expect(nonRecursiveDirs).toContain("/linux/ws");
  expect(nonRecursiveDirs).toContain("/linux/ws/src");

  const srcWatcher = created.find((c) => !c.recursive && c.dir === "/linux/ws/src")!;
  srcWatcher.listener("change", "util.ts");
  await waitFor(() => batches.length === 1, 1_000);
  expect(batches[0]!.has(resolve("/linux/ws/src", "util.ts"))).toBe(true);
  watcher.stop();
});

test("WorkspaceWatcher defers events while paused and flushes on resume (F4, G2)", async () => {
  const { created, watchFn } = createFakeWatchFactory();
  let paused = true;
  const batches: ReadonlySet<string>[] = [];
  const watcher = new WorkspaceWatcher({
    debounceMs: 30,
    isPaused: () => paused,
    onChange: (paths) => batches.push(paths),
    watchFn,
  });

  watcher.start("/fake/ws");
  created[0]!.listener("change", "src/a.ts");
  await new Promise((r) => setTimeout(r, 80));
  expect(batches.length).toBe(0);
  expect(watcher.hasDeferred).toBe(true);

  paused = false;
  watcher.resume();
  await waitFor(() => batches.length === 1, 1_000);
  expect(batches[0]!.has(resolve("/fake/ws", "src/a.ts"))).toBe(true);
  expect(watcher.hasDeferred).toBe(false);
  watcher.stop();
});

test("ShellController watch mode handles mutations, sign-out/sign-in, workspace switch, effective root, selective invalidation, and error paths (F2-F6, G2)", async () => {
  const rootA = join(server.base, "watch-wsA");
  const rootB = join(server.base, "watch-wsB");
  const altRoot = join(server.base, "watch-alt");
  await mkdir(join(rootA, "src"), { recursive: true });
  await mkdir(join(rootB, "src"), { recursive: true });
  await mkdir(altRoot, { recursive: true });
  const fileA1 = join(rootA, "src", "one.ts");
  const fileA2 = join(rootA, "src", "two.ts");
  const fileB1 = join(rootB, "src", "b.ts");
  await writeFile(fileA1, "v1\n");
  await writeFile(fileA2, "two-v1\n");
  await writeFile(fileB1, "b-v1\n");

  let signedOut = false;
  let failReviewOpen = false;
  let failNextLoad = false;
  let loadCountA1 = 0;
  let loadCountA2 = 0;
  let loadCountB1 = 0;
  let blockLoadA1: (() => void) | undefined;

  const makeReview = (client: string, change: number) => {
    const files =
      client === "ws-a"
        ? [
            {
              identity: { path: "//depot/src/one.ts", key: "//depot/src/one.ts" },
              action: "edit",
              type: "text",
              oldLabel: "#1",
              newLabel: " (workspace)",
            },
            {
              identity: { path: "//depot/src/two.ts", key: "//depot/src/two.ts" },
              action: "edit",
              type: "text",
              oldLabel: "#1",
              newLabel: " (workspace)",
            },
          ]
        : [
            {
              identity: { path: "//depot/src/b.ts", key: "//depot/src/b.ts" },
              action: "edit",
              type: "text",
              oldLabel: "#1",
              newLabel: " (workspace)",
            },
          ];
    return {
      source: { kind: "pending" as const, change },
      files,
      async load(key: string, signal: AbortSignal) {
        if (failNextLoad) {
          failNextLoad = false;
          throw new Error("Simulated transient load error");
        }
        if (key === "//depot/src/one.ts" && blockLoadA1) {
          await new Promise<void>((res, rej) => {
            signal.addEventListener(
              "abort",
              () => rej(Object.assign(new Error("aborted"), { name: "AbortError" })),
              { once: true },
            );
            blockLoadA1 = res;
          });
        }
        if (key === "//depot/src/one.ts") {
          loadCountA1++;
          return {
            depotFile: key,
            action: "edit",
            type: "text",
            oldLabel: "#1",
            newLabel: " (workspace)",
            localPath: fileA1,
            patch: `--- a\n+++ b\n@@ -1 +1 @@\n-old\n+one-load-${loadCountA1}\n`,
            binary: false,
            additions: 1,
            deletions: 1,
          };
        }
        if (key === "//depot/src/two.ts") {
          loadCountA2++;
          return {
            depotFile: key,
            action: "edit",
            type: "text",
            oldLabel: "#1",
            newLabel: " (workspace)",
            localPath: fileA2,
            patch: `--- a\n+++ b\n@@ -1 +1 @@\n-old\n+two-load-${loadCountA2}\n`,
            binary: false,
            additions: 1,
            deletions: 1,
          };
        }
        loadCountB1++;
        return {
          depotFile: key,
          action: "edit",
          type: "text",
          oldLabel: "#1",
          newLabel: " (workspace)",
          localPath: fileB1,
          patch: `--- a\n+++ b\n@@ -1 +1 @@\n-old\n+b-load-${loadCountB1}\n`,
          binary: false,
          additions: 1,
          deletions: 1,
        };
      },
      async loadMany() {},
      restrict() {
        return this;
      },
    };
  };

  let releaseWsBSwitch: (() => void) | undefined;
  const source: ShellSource = {
    key: "test-watch-shell",
    user: "dev",
    transport: "cli",
    initial: "ws-a",
    needsSignIn: () => signedOut,
    workspaces: async () => [
      { client: "ws-a", Root: rootA },
      { client: "ws-b", Root: rootB },
      { client: "ws-null", Root: "null" },
      {
        client: "ws-alt",
        Root: join(rootA, "does-not-exist"),
        AltRoots: [{ AltRoots: altRoot }],
      },
    ],
    queue: async (ws) => {
      if (ws.client === "ws-b" && releaseWsBSwitch) {
        await new Promise<void>((res) => {
          releaseWsBSwitch = res;
        });
      }
      return [
        {
          source: { kind: "pending", change: 10 },
          title: `Pending in ${ws.client}`,
          owner: "dev",
          client: ws.client,
          local: true,
        },
      ];
    },
    review: async (ws, revSource) => {
      if (failReviewOpen) throw new Error("Simulated openReview failure");
      const ch =
        revSource.kind === "pending" && typeof revSource.change === "number"
          ? revSource.change
          : 10;
      return makeReview(ws.client, ch) as never;
    },
    close: async () => {},
  };

  const shell = new ShellController(
    new UiStateStore(join(storeDir, "ui-g2.json")),
    undefined,
    undefined,
    undefined,
    40,
  );
  try {
    await shell.replace(source);
    await shell.selectReviewFile("//depot/src/one.ts");
    await shell.selectReviewFile("//depot/src/two.ts");
    await shell.selectReviewFile("//depot/src/one.ts");

    // Without watch mode, coming back to the app reloads only the files saved meanwhile.
    const awayA1 = loadCountA1;
    const awayA2 = loadCountA2;
    await shell.setFocused(true);
    await shell.setFocused(false);
    await shell.setFocused(true);
    expect([loadCountA1, loadCountA2]).toEqual([awayA1, awayA2]);
    await shell.setFocused(false);
    await new Promise((r) => setTimeout(r, 20));
    await writeFile(fileA1, "saved while away\n");
    await shell.setFocused(true);
    expect([loadCountA1, loadCountA2]).toEqual([awayA1 + 1, awayA2]);
    expect(shell.getSnapshot().reviewDiffs["//depot/src/one.ts"]?.patch).toContain(
      `one-load-${loadCountA1}`,
    );

    shell.setWatchEnabled(true);
    expect(shell.getSnapshot().watchActive).toBe(true);

    // F4: Selective invalidation reloads only the changed file without wiping other loaded diffs.
    const a1Before = loadCountA1;
    const a2Before = loadCountA2;
    await shell.refreshPendingReview(new Set([resolve(fileA1)]));
    expect(loadCountA1).toBe(a1Before + 1);
    expect(loadCountA2).toBe(a2Before);
    expect(shell.getSnapshot().reviewDiffs["//depot/src/two.ts"]).toBeDefined();

    // Editing an unrelated file on disk does not reload one.ts or wipe two.ts.
    const a1Unrelated = loadCountA1;
    await shell.refreshPendingReview(new Set([resolve(rootA, "dist", "unrelated.js")]));
    expect(loadCountA1).toBe(a1Unrelated);
    expect(shell.getSnapshot().reviewDiffs["//depot/src/two.ts"]).toBeDefined();

    // Real external write to one.ts triggers reload via fs.watch.
    const a1WatchBefore = loadCountA1;
    await writeAndWait(fileA1, "v2\n", () => loadCountA1 > a1WatchBefore, 5_000);

    // F4/G2: Pause during mutation and defer until mutation settles.
    let finishMutation!: () => void;
    const mut = shell.runMutation("Test write", async () => {
      await new Promise<void>((res) => {
        finishMutation = res;
      });
    });
    const a1DuringMut = loadCountA1;
    await writeFile(fileA1, "v3-during-mutation\n");
    await new Promise((r) => setTimeout(r, 120));
    expect(loadCountA1).toBe(a1DuringMut);
    finishMutation();
    await mut.result;
    // After mutation reload settles, diff is reloaded.
    await waitFor(() => loadCountA1 > a1DuringMut, 3_000);

    // F5: refreshPendingReview error must not strand reviewLoading: true.
    blockLoadA1 = () => {};
    const pendingSelect = shell.selectReviewFile("//depot/src/one.ts", { context: 6 });
    expect(shell.getSnapshot().reviewLoading).toBe(true);
    failNextLoad = true;
    await shell.refreshPendingReview();
    await pendingSelect;
    blockLoadA1 = undefined;
    expect(shell.getSnapshot().reviewLoading).toBe(false);

    // F6: Sign-out clears watchActive and defers edits; sign-in + syncWatcher resumes.
    signedOut = true;
    shell.syncWatcher();
    expect(shell.getSnapshot().watchActive).toBe(false);
    const a1SignedOut = loadCountA1;
    await writeFile(fileA1, "v4-signed-out\n");
    await new Promise((r) => setTimeout(r, 120));
    expect(loadCountA1).toBe(a1SignedOut);
    signedOut = false;
    shell.syncWatcher();
    expect(shell.getSnapshot().watchActive).toBe(true);

    // F6: Workspace switch stops old watcher immediately so old-root events never refresh new pane.
    releaseWsBSwitch = () => {};
    const switchPromise = shell.switchWorkspace("ws-b");
    expect(shell.getSnapshot().watchActive).toBe(false);
    const b1Before = loadCountB1;
    await writeFile(fileA1, "v5-old-root-during-switch\n");
    await new Promise((r) => setTimeout(r, 100));
    expect(loadCountB1).toBe(b1Before);
    releaseWsBSwitch!();
    releaseWsBSwitch = undefined;
    await switchPromise;
    await waitFor(() => shell.getSnapshot().watchActive === true, 3_000);

    // F3: Effective root skips "null" root and uses AltRoots when main Root does not exist.
    await shell.switchWorkspace("ws-null");
    expect(shell.getSnapshot().watchActive).toBe(false);
    await shell.switchWorkspace("ws-alt");
    expect(shell.getSnapshot().watchActive).toBe(true);

    // F6: Failed openReview clears watchActive instead of leaving it stale.
    failReviewOpen = true;
    await shell.openReview({ kind: "pending", change: 99 });
    expect(shell.getSnapshot().watchActive).toBe(false);
    failReviewOpen = false;
  } finally {
    await shell.close();
    await rm(rootA, { recursive: true, force: true });
    await rm(rootB, { recursive: true, force: true });
    await rm(altRoot, { recursive: true, force: true });
  }
}, 20_000);

test("WorkspaceWatcher setFocusFile delivers saves even when recursive root watcher drops events", async () => {
  const { created, watchFn } = createFakeWatchFactory();
  const batches: ReadonlySet<string>[] = [];
  const watcher = new WorkspaceWatcher({
    debounceMs: 15,
    maxWaitMs: 60,
    isPaused: () => false,
    onChange: (changed) => batches.push(changed),
    watchFn,
  });

  watcher.start(resolve("/ws/root"));
  expect(created).toHaveLength(1);
  expect(created[0]!.recursive).toBe(true);

  const focused = resolve("/ws/root/big/d000/f0000.ts");
  watcher.setFocusFile(focused);
  expect(created).toHaveLength(2);
  expect(created[1]!.dir).toBe(focused);
  expect(created[1]!.recursive).toBe(false);

  // Root watcher emits nothing (simulating macOS FSEvents drop on large trees);
  // direct file watcher still delivers the resolved file path.
  created[1]!.listener("change", "f0000.ts");
  await waitFor(() => batches.length === 1);
  expect(batches[0]!.has(focused)).toBe(true);

  // Atomic save (`rename`) triggers reload and closes the stale file watcher so re-focus re-attaches.
  created[1]!.listener("rename", "f0000.ts");
  await waitFor(() => batches.length === 2);
  expect(created[1]!.emitter.closed).toBe(true);

  watcher.setFocusFile(focused);
  expect(created).toHaveLength(3);
  expect(created[2]!.emitter.closed).toBe(false);

  watcher.stop();
  expect(created[0]!.emitter.closed).toBe(true);
  expect(created[2]!.emitter.closed).toBe(true);
});
