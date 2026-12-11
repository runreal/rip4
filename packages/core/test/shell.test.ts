import { afterEach, expect, test } from "vite-plus/test";
import { P4CommandError } from "@rip4/p4";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  ShellController,
  Operations,
  QueryClient,
  queryTags,
  UiStateStore,
  explainError,
  workspaceChoices,
  type ShellSource,
  type ShellChange,
  type ShellDiff,
} from "../src/index.ts";

function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: Error) => void;
  const promise = new Promise<T>((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  return { promise, resolve, reject };
}
const tick = () => new Promise<void>((ok) => queueMicrotask(ok));
const dirs = new Set<string>();
async function state() {
  const dir = await mkdtemp(join(tmpdir(), "rip4-shell-"));
  dirs.add(dir);
  return new UiStateStore(join(dir, "ui-state.json"));
}
afterEach(async () => {
  for (const dir of dirs) {
    await rm(dir, { recursive: true, force: true });
    dirs.delete(dir);
  }
});
function entry(name: string): ShellChange {
  return {
    title: name,
    owner: "me",
    client: name,
    local: true,
    source: { kind: "pending", change: "default" },
  };
}
function diff(name: string): ShellDiff {
  return {
    depotFile: name,
    action: "edit",
    type: "text",
    oldLabel: "#1",
    newLabel: "local",
    binary: false,
    additions: 0,
    deletions: 0,
  };
}
function source(options: Partial<ShellSource> = {}): ShellSource {
  return {
    key: "profile:port:me",
    user: "me",
    transport: "test",
    initial: "one",
    async workspaces() {
      return [
        { client: "one", Root: "/one" },
        { client: "two", Root: "/two" },
      ];
    },
    async queue(workspace) {
      return [entry(workspace.client)];
    },
    async diff(workspace) {
      return [diff(workspace.client)];
    },
    async close() {},
    ...options,
  };
}

test("query client deduplicates loads and discards stale completions after invalidation", async () => {
  const cache = new QueryClient();
  const obsolete = deferred<number>();
  let calls = 0;
  let token: AbortSignal | undefined;
  const first = cache.fetch(["workspace"], (signal) => {
    calls++;
    token = signal;
    return obsolete.promise;
  });
  expect(cache.fetch(["workspace"], async () => 99)).toBe(first);
  void first.catch(() => {});
  await tick();
  cache.invalidate([[]]);
  expect(token?.aborted).toBe(true);
  expect(await cache.fetch(["workspace"], async () => 2)).toBe(2);
  obsolete.resolve(1);
  await expect(first).rejects.toMatchObject({ name: "AbortError" });
  expect(cache.peek(["workspace"])).toBe(2);
  expect(calls).toBe(1);
});

test("query tags invalidate by prefix in both directions and notify subscribers", async () => {
  const cache = new QueryClient();
  const one = queryTags.workspace("one");
  await cache.fetch(["pane", "one"], async () => "pane one", { tags: [one] });
  await cache.fetch(["pane", "two"], async () => "pane two", {
    tags: [queryTags.workspace("two")],
  });
  await cache.fetch(["change", 7], async () => "change 7", {
    tags: [queryTags.change("one", 7)],
  });
  await cache.fetch(["history"], async () => "history", { tags: [queryTags.depot] });
  const stamp = cache.stamp([one]);
  let notified = 0;
  const unsubscribe = cache.subscribe(one, () => notified++);
  // A change inside workspace one reaches the whole-workspace query, not workspace two.
  cache.invalidate([queryTags.change("one", 3)]);
  expect(cache.peek(["pane", "one"])).toBeUndefined();
  expect(cache.peek(["change", 7])).toBe("change 7");
  expect(cache.peek(["pane", "two"])).toBe("pane two");
  expect(notified).toBe(1);
  expect(stamp.current()).toBe(false);
  // A workspace reaches every change inside it; the depot is separate.
  cache.invalidate([one]);
  expect(cache.peek(["change", 7])).toBeUndefined();
  expect(cache.peek(["history"])).toBe("history");
  unsubscribe();
  cache.invalidate([one]);
  expect(notified).toBe(2);
  expect(cache.stamp([queryTags.depot]).current()).toBe(true);
});

test("a fresh fetch never returns a load that began earlier; earlier waiters get the fresh value", async () => {
  const cache = new QueryClient();
  const old = deferred<string>();
  let oldSignal: AbortSignal | undefined;
  const early = cache.fetch(["pane"], (signal) => {
    oldSignal = signal;
    return old.promise;
  });
  await tick();
  const fresh = cache.fetch(["pane"], async () => "after the write", { fresh: true });
  expect(fresh).not.toBe(early);
  expect(oldSignal?.aborted).toBe(true);
  old.resolve("before the write");
  expect(await fresh).toBe("after the write");
  expect(await early).toBe("after the write");
  expect(cache.peek(["pane"])).toBe("after the write");
});

test("query eviction is least recently used", async () => {
  const cache = new QueryClient(2);
  await cache.fetch(["a"], async () => "a");
  await cache.fetch(["b"], async () => "b");
  expect(cache.peek(["a"])).toBe("a"); // a is now the most recently used
  await cache.fetch(["c"], async () => "c");
  expect(cache.peek(["a"])).toBe("a");
  expect(cache.peek(["b"])).toBeUndefined();
  expect(cache.peek(["c"])).toBe("c");
});

test("warm pane changes are atomic, stale failures are suppressed and only the owner closes", async () => {
  const store = await state();
  const shell = new ShellController(store);
  const stale = deferred<readonly ShellChange[]>();
  let requests = 0,
    firstClosed = 0,
    replacementClosed = 0;
  let abandoned: AbortSignal | undefined;
  await shell.replace(
    source({
      async queue(workspace, signal) {
        if (workspace.client === "one" && ++requests === 2) {
          abandoned = signal;
          return stale.promise;
        }
        return [entry(workspace.client)];
      },
      async close() {
        firstClosed++;
      },
    }),
  );
  expect(shell.getSnapshot()).toMatchObject({ client: "one", diffs: [{ depotFile: "one" }] });
  await shell.switchWorkspace("two");
  const visible: string[][] = [];
  const unsubscribe = shell.subscribe(() => {
    const snapshot = shell.getSnapshot();
    visible.push([
      snapshot.client,
      snapshot.queue[0]?.title ?? "",
      snapshot.diffs[0]?.depotFile ?? "",
    ]);
  });
  const revalidate = shell.switchWorkspace("one");
  expect(visible).toEqual([["one", "one", "one"]]);
  await tick();
  await shell.switchWorkspace("two");
  expect(abandoned?.aborted).toBe(true);
  stale.reject(new Error("obsolete failure"));
  await revalidate;
  expect(shell.getSnapshot()).toMatchObject({ client: "two", status: "ready", error: undefined });
  expect(firstClosed).toBe(0);
  unsubscribe();

  await shell.replace(
    source({
      key: "profile:other-port:me",
      async close() {
        replacementClosed++;
      },
    }),
  );
  expect(shell.getSnapshot().client).toBe("one");
  expect(firstClosed).toBe(1);
  expect(replacementClosed).toBe(0);
  await shell.close();
  await shell.close();
  expect(replacementClosed).toBe(1);
  const restarted = new ShellController(new UiStateStore(store.path));
  await restarted.replace(source());
  expect(restarted.getSnapshot().client).toBe("two");
  await restarted.close();
  let disk = await store.read();
  expect(disk.workspaces.find((item) => item.key === "profile:port:me")?.recent).toEqual([
    "two",
    "one",
  ]);
  for (let i = 0; i < 20; i++) await store.remember("bounded", String(i));
  disk = await store.read();
  expect(disk.workspaces[0]?.recent).toEqual([
    "19",
    "18",
    "17",
    "16",
    "15",
    "14",
    "13",
    "12",
    "11",
    "10",
    "9",
    "8",
  ]);
});

test("operation snapshots show queue, activity/progress, cancellation and an actionable failure", async () => {
  const operations = new Operations();
  const progress = deferred<void>();
  const active = operations.run("transfer", async (signal, update) => {
    update({
      kind: "progress",
      unit: "files",
      done: 3,
      total: 5,
      description: "fixture",
      finished: false,
    });
    await progress.promise;
    signal.throwIfAborted();
  });
  // There is no queued phase: a row is running from the moment it is listed.
  expect(operations.getSnapshot()[0]?.phase).toBe("running");
  await tick();
  expect(operations.getSnapshot()[0]).toMatchObject({
    id: active.id,
    phase: "running",
    progress: { done: 3 },
  });
  operations.cancel(active.id);
  progress.resolve();
  await expect(active.result).rejects.toMatchObject({ name: "AbortError" });
  expect(operations.getSnapshot()[0]?.phase).toBe("cancelled");
  const bad = operations.run("refresh", async () => {
    throw new P4CommandError(
      "clients",
      [],
      [
        {
          severity: 3,
          generic: 36,
          id: 7189,
          text: "Perforce password (P4PASSWD) invalid or unset.",
        },
      ],
    );
  });
  await expect(bad.result).rejects.toThrow("P4PASSWD");
  expect(operations.getSnapshot()[0]).toMatchObject({
    phase: "error",
    error: { code: "not-signed-in", hint: expect.stringContaining("sign in") },
  });
  expect(
    explainError(
      new P4CommandError("files", [], [{ severity: 3, generic: 6, text: "not for this account" }]),
    ).code,
  ).toBe("permission");
  const okay = operations.run("check", async () => 5);
  expect(await okay.result).toBe(5);
  expect(operations.getSnapshot()[0]).toMatchObject({ phase: "finished" });
});

test("an aborted pane load keeps a mutation's invalidation and fields published meanwhile", async () => {
  const shell = new ShellController(await state());
  const held = deferred<readonly ShellChange[]>();
  let calls = 0;
  await shell.replace(
    source({
      async queue(workspace, signal) {
        // The second load (the refresh) is held until the mutation invalidates it.
        if (++calls === 2) {
          signal.addEventListener("abort", () => held.reject(signal.reason as Error), {
            once: true,
          });
          return held.promise;
        }
        return [entry(workspace.client)];
      },
    }),
  );
  expect(shell.getSnapshot()).toMatchObject({ client: "one" });
  const tag = shell.workspaceTag("one");
  const before = shell.query.version(tag);
  const written = shell.activeWorkspaceContext!;
  shell.refresh();
  for (let i = 0; i < 10 && calls < 2; i++) await tick();
  expect(calls).toBe(2);
  shell.setTheme("light");
  await shell.runMutation("Edit fixture", async () => "done").result;
  for (let i = 0; i < 20; i++) await tick();
  expect(shell.getSnapshot()).toMatchObject({
    client: "one",
    theme: "light",
    status: "ready",
  });
  // The refresh invalidated everything once, the write its workspace at start and settle.
  expect(shell.query.version(tag)).toBe(before + 3);
  expect(written.current()).toBe(false);
  await shell.close();
});

test("a reload drops a reviewed pending change that no longer exists (submitted or deleted)", async () => {
  const shell = new ShellController(await state());
  const numbered: ShellChange = { ...entry("three"), source: { kind: "pending", change: 3 } };
  let present = true;
  const asked: unknown[] = [];
  await shell.replace(
    source({
      async queue(workspace) {
        return present ? [entry(workspace.client), numbered] : [entry(workspace.client)];
      },
      async review(_workspace, reviewed) {
        const change = "change" in reviewed ? reviewed.change : undefined;
        asked.push(change);
        // Observed on 2026.1/3141402: `opened -c 3` after change 3 was submitted as 6.
        if (change === 3 && !present) throw new Error("Change 3 unknown.");
        return { source: reviewed, files: [] } as never;
      },
    }),
  );
  await shell.selectChange(1);
  expect(shell.getSnapshot().review?.source).toEqual({ kind: "pending", change: 3 });
  present = false;
  asked.length = 0;
  shell.refresh();
  for (let i = 0; i < 50 && shell.getSnapshot().queue.length !== 1; i++) await tick();
  for (let i = 0; i < 20; i++) await tick();
  expect(asked).toEqual(["default"]);
  expect(shell.getSnapshot()).toMatchObject({ status: "ready", error: undefined });
  expect(shell.getSnapshot().review?.source).toEqual({ kind: "pending", change: "default" });
  await shell.close();
});

test("workspace choices put the previous workspace first and the open one last", () => {
  const workspaces = ["alpha", "beta", "gamma", "delta"].map((client) => ({
    client,
    Root: `/${client}`,
  }));
  const order = (client: string, recent: string[]) =>
    workspaceChoices({ workspaces, client, recent }).map(
      ({ workspace, current }) => `${workspace.client}${current ? "*" : ""}`,
    );
  // recent[0] is the open workspace once it has been switched to.
  expect(order("gamma", ["gamma", "delta", "alpha"])).toEqual(["delta", "alpha", "beta", "gamma*"]);
  expect(order("beta", [])).toEqual(["alpha", "delta", "gamma", "beta*"]);
});

test("the review heading names a change opened from history, not only queue rows", async () => {
  const shell = new ShellController(await state());
  const submitted: ShellChange = {
    title: "Import greet explicitly",
    owner: "alice",
    client: "alice-main",
    local: false,
    source: { kind: "submitted", change: 2 },
  };
  await shell.replace(
    source({
      async history() {
        return [submitted];
      },
      async review(_workspace, reviewed) {
        return { source: reviewed, files: [] } as never;
      },
    }),
  );
  for (let i = 0; i < 50 && shell.getSnapshot().status !== "ready"; i++) await tick();
  expect(shell.getSnapshot().reviewing).toMatchObject({
    label: "Default changelist",
    queued: true,
  });
  await shell.history({ path: "", user: "" }, new AbortController().signal);
  await shell.openReview(submitted.source);
  expect(shell.getSnapshot().reviewing).toEqual({
    label: "Change 2 (submitted)",
    title: "Import greet explicitly",
    owner: "alice",
    client: "alice-main",
    queued: false,
  });
  // Opened without history (a Swarm review), it is still named by number.
  await shell.openReview({ kind: "shelved", change: 9 });
  expect(shell.getSnapshot().reviewing).toMatchObject({ label: "Change 9 (shelved)", title: "" });
  await shell.close();
});

test("replace aborts in-flight workspace and queue loads when its signal aborts", async () => {
  const shell = new ShellController(await state());
  try {
    let workspacesAborted = false;
    let workspacesStarted!: () => void;
    const waitingWorkspaces = new Promise<void>((resolve) => {
      workspacesStarted = resolve;
    });
    const abortWorkspaces = new AbortController();
    const loadingWorkspaces = shell.replace(
      source({
        workspaces(signal) {
          workspacesStarted();
          return new Promise((_resolve, reject) => {
            signal.addEventListener(
              "abort",
              () => {
                workspacesAborted = true;
                reject(signal.reason);
              },
              { once: true },
            );
          });
        },
      }),
      abortWorkspaces.signal,
    );
    await waitingWorkspaces;
    abortWorkspaces.abort();
    await expect(loadingWorkspaces).rejects.toMatchObject({ name: "AbortError" });
    expect(workspacesAborted).toBe(true);
    expect(shell.getSnapshot().error).toBeUndefined();

    let queueAborted = false;
    let queueStarted!: () => void;
    const waitingQueue = new Promise<void>((resolve) => {
      queueStarted = resolve;
    });
    const abortQueue = new AbortController();
    const loadingQueue = shell.replace(
      source({
        key: "profile:port:me:queue",
        queue(_workspace, signal) {
          queueStarted();
          return new Promise((_resolve, reject) => {
            signal.addEventListener(
              "abort",
              () => {
                queueAborted = true;
                reject(signal.reason);
              },
              { once: true },
            );
          });
        },
      }),
      abortQueue.signal,
    );
    await waitingQueue;
    abortQueue.abort();
    await expect(loadingQueue).rejects.toMatchObject({ name: "AbortError" });
    expect(queueAborted).toBe(true);
    expect(shell.getSnapshot().error).toBeUndefined();
    expect(shell.getSnapshot().status).not.toBe("ready");
  } finally {
    await shell.close();
  }
});
