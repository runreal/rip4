import { setTimeout as delay } from "node:timers/promises";
import { expect, test } from "vite-plus/test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BusyError } from "../src/errors.ts";
import { normalizeWorkspaceEndpoint, WorkspaceMutationCoordinator } from "../src/mutations.ts";
import { ShellController, type ShellSource } from "../src/shell.ts";
import { UiStateStore } from "../src/ui-state.ts";

const endpoint = normalizeWorkspaceEndpoint("ssl:SERVER.Example.:01666");

test("write namespaces normalize endpoint spellings; observer failures do not stop fanout", () => {
  expect(endpoint).toBe("server.example:1666");
  expect(normalizeWorkspaceEndpoint("tcp:[0:0:0:0:0:0:0:1]:1666")).toBe("[::1]:1666");
  for (const prefix of ["ssl46", "SSL64", "tcp46", "tcp64", "ssl6"])
    expect(normalizeWorkspaceEndpoint(`${prefix}:server.example:1666`)).toBe(endpoint);
  expect(normalizeWorkspaceEndpoint("rsh:server.example:1666")).not.toBe(endpoint);
  const shared = new WorkspaceMutationCoordinator();
  const owner = {};
  let events = 0;
  shared.subscribe(endpoint, () => {
    throw new Error("broken observer");
  });
  const unsubscribe = shared.subscribe(endpoint, (notice) => {
    events++;
    expect(notice.workspace).toBe("one");
    expect(notice.owner).toBe(owner);
  });
  const release = shared.reserve(endpoint, "one", owner);
  expect(() => shared.reserve(endpoint, "one", {})).toThrow("acknowledge cancellation");
  shared.reserve("other.example:1666", "one", {})();
  release();
  release();
  expect(events).toBe(1);
  unsubscribe();
  shared.reserve(endpoint, "one", owner)();
  expect(events).toBe(1);
});

test("peer writes are excluded until cancel and disconnect acknowledge, then refresh stale reads once", async () => {
  const dir = await mkdtemp(join(tmpdir(), "rip4-mutation-"));
  const shared = new WorkspaceMutationCoordinator();
  const first = new ShellController(new UiStateStore(join(dir, "first.json")), undefined, shared);
  const peer = new ShellController(new UiStateStore(join(dir, "peer.json")), undefined, shared);
  const entered = Promise.withResolvers<AbortSignal>();
  const acknowledged = Promise.withResolvers<void>();
  let commands = 0,
    closed = false,
    title = "before";
  function source(key: string, client: string, onClose = () => {}): ShellSource {
    return {
      key,
      mutationServer: endpoint,
      workspaceCaseInsensitive: true,
      user: key,
      transport: "fixture",
      initial: client,
      async workspaces() {
        return [client, "other"].map((client) => ({ client, Root: "/" + client }));
      },
      async queue(workspace) {
        return [
          {
            title,
            owner: key,
            client: workspace.client,
            local: true,
            source: { kind: "pending", change: "default" },
          },
        ];
      },
      async close() {
        onClose();
      },
    };
  }
  try {
    await first.replace(
      source("profile a", "One", () => {
        closed = true;
      }),
    );
    await peer.replace(source("profile b", "one"));
    const pending = first.runMutation("Held transfer", async (signal) => {
      commands++;
      entered.resolve(signal);
      await acknowledged.promise; // Fake host acknowledges only when released.
      signal.throwIfAborted();
    });
    const caught = pending.result.catch((error: Error) => error);
    const signal = await entered.promise;
    expect(() => peer.runMutation("Conflicting transfer", async () => {})).toThrow(
      "acknowledge cancellation",
    );
    await peer.runMutation("Unrelated workspace", async () => {}, undefined, { workspace: "other" })
      .result;
    // The other operation may refresh an active pane; take the plan only once it settles.
    const bound = peer.activeWorkspaceContext!;
    expect(bound.current()).toBe(true);

    first.operations.cancel(pending.id);
    const disconnected = first.replace();
    expect(signal.aborted).toBe(true);
    expect(closed).toBe(false);
    expect(() => peer.runMutation("Still conflicting", async () => {})).toThrow(
      "acknowledge cancellation",
    );

    title = "after observed transfer";
    const refreshed = Promise.withResolvers<void>();
    const unsubscribe = peer.subscribe(() => {
      if (peer.getSnapshot().queue[0]?.title === title) refreshed.resolve();
    });
    acknowledged.resolve();
    expect(await caught).toMatchObject({ name: "AbortError" });
    await disconnected;
    await refreshed.promise;
    unsubscribe();
    expect(closed).toBe(true);
    expect(bound.current()).toBe(false);
    expect(peer.query.version(peer.workspaceTag("one"))).toBeGreaterThanOrEqual(1);
    await peer.runMutation("New explicit operation", async () => {}).result;
    expect(commands).toBe(1);
  } finally {
    acknowledged.resolve();
    await Promise.all([first.close(), peer.close()]);
    await rm(dir, { recursive: true, force: true });
  }
});

test("disconnect awaits a non-cancellable mutation instead of aborting it, and tells the UI", async () => {
  const dir = await mkdtemp(join(tmpdir(), "rip4-mutation-"));
  const shell = new ShellController(new UiStateStore(join(dir, "ui.json")));
  const commit = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<AbortSignal>();
  let closed = false;
  try {
    await shell.replace({
      key: "fixture",
      user: "me",
      transport: "fixture",
      initial: "one",
      async workspaces() {
        return [{ client: "one", Root: "/one" }];
      },
      async queue() {
        return [];
      },
      async close() {
        closed = true;
      },
    });
    // A submit starts non-cancellable (dynamicCancel) and stays so in its commit window.
    const submit = shell.runMutation(
      "Submit change",
      async (signal) => {
        entered.resolve(signal);
        await commit.promise;
        return "submitted";
      },
      undefined,
      { dynamicCancel: true, returnOnAbort: true },
    );
    const signal = await entered.promise;
    const disconnected = shell.replace();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(signal.aborted).toBe(false);
    expect(closed).toBe(false);
    expect(shell.operations.getSnapshot()[0]).toMatchObject({
      label: "Submit change",
      phase: "running",
      cancellable: false,
      stopRequested: true,
    });
    commit.resolve();
    expect(await submit.result).toBe("submitted");
    await disconnected;
    expect(signal.aborted).toBe(false);
    expect(closed).toBe(true);
    expect(shell.operations.getSnapshot()[0]).toMatchObject({ phase: "finished" });
  } finally {
    commit.resolve();
    await shell.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("the workspace lease is released when the work settles; the reload is cancellable", async () => {
  const dir = await mkdtemp(join(tmpdir(), "rip4-mutation-"));
  const shared = new WorkspaceMutationCoordinator();
  const first = new ShellController(new UiStateStore(join(dir, "first.json")), undefined, shared);
  const peer = new ShellController(new UiStateStore(join(dir, "peer.json")), undefined, shared);
  let reloading = Promise.withResolvers<AbortSignal>();
  let held = false;
  const fixture = (key: string, hold: boolean): ShellSource => ({
    key,
    mutationServer: endpoint,
    user: key,
    transport: "fixture",
    initial: "one",
    async workspaces(signal) {
      if (hold && held) {
        reloading.resolve(signal);
        await new Promise((_, reject) =>
          signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
        );
      }
      return [{ client: "one", Root: "/one" }];
    },
    async queue() {
      return [];
    },
    async close() {},
  });
  try {
    await first.replace(fixture("a", true));
    await peer.replace(fixture("b", false));
    held = true;
    const write = first.runMutation("Edit", async () => "edited");
    const signal = await reloading.promise;
    // The post-mutation reload is still running, but the write has settled and released
    // its lease: a peer can write the same workspace now.
    await peer.runMutation("Peer edit", async () => {}).result;
    // The peer's write supersedes the reload with a fresh refresh.
    expect(signal.aborted).toBe(true);
    expect(await write.result).toBe("edited");

    // Disconnecting cancels a held reload instead of waiting for it.
    reloading = Promise.withResolvers<AbortSignal>();
    const again = first.runMutation("Edit again", async () => "again");
    const next = await reloading.promise;
    const disconnected = first.replace();
    expect(next.aborted).toBe(true);
    expect(await again.result).toBe("again");
    await disconnected;
  } finally {
    held = false;
    await Promise.all([first.close(), peer.close()]);
    await rm(dir, { recursive: true, force: true });
  }
});

test("one write gate: other workspaces run together, the same one is refused, peers see only written tags", async () => {
  const dir = await mkdtemp(join(tmpdir(), "rip4-mutation-"));
  const shared = new WorkspaceMutationCoordinator();
  const first = new ShellController(new UiStateStore(join(dir, "first.json")), undefined, shared);
  const peer = new ShellController(new UiStateStore(join(dir, "peer.json")), undefined, shared);
  let peerQueues = 0;
  const fixture = (key: string, onQueue = () => {}): ShellSource => ({
    key,
    mutationServer: endpoint,
    user: key,
    transport: "fixture",
    initial: "one",
    async workspaces() {
      return [
        { client: "one", Root: "/one" },
        { client: "two", Root: "/two" },
      ];
    },
    async queue() {
      onQueue();
      return [];
    },
    async close() {},
  });
  try {
    await first.replace(fixture("a"));
    await peer.replace(fixture("b", () => peerQueues++));
    // The peer shows workspace one.
    const context = peer.activeWorkspaceContext!;
    const loads = peerQueues;
    const held = Promise.withResolvers<void>();
    const one = first.runMutation("Hold one", () => held.promise, undefined, {
      workspace: "one",
      tags: [first.workspaceTag("one")],
    });
    // Before, a second write anywhere in this controller failed while one was running.
    expect(
      await first.runMutation("Write two", async () => "two", undefined, {
        workspace: "two",
        tags: [first.workspaceTag("two")],
      }).result,
    ).toBe("two");
    expect(() =>
      first.runMutation("Write one again", async () => {}, undefined, { workspace: "one" }),
    ).toThrow(BusyError);
    // The write to two reached the peer but did not touch its pane or its context.
    await delay(5);
    expect(peerQueues).toBe(loads);
    expect(context.current()).toBe(true);
    held.resolve();
    await one.result;
    expect(context.current()).toBe(false);
    for (let i = 0; i < 20 && peerQueues === loads; i++) await delay(1);
    expect(peerQueues).toBeGreaterThan(loads);
  } finally {
    await Promise.all([first.close(), peer.close()]);
    await rm(dir, { recursive: true, force: true });
  }
});
