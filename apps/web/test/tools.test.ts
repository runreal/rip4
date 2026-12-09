import { setTimeout as sleep } from "node:timers/promises";
import { expect, test } from "vite-plus/test";
import { Operations, type ShellController } from "@rip4/core";
import { DesktopTools, type NativeTools } from "../src/server/tools/index.ts";

function fixture() {
  let revision = 0,
    writes = 0,
    now = 0;
  const source = {
    manage: {
      template: async (name: string) => ({
        name,
        root: "/fixture/owned",
        options: "",
        lineEnd: "unix",
        view: [`//depot/... //${name}/...`],
        altRoots: [],
      }),
      details: (_name: string, signal: AbortSignal) => hang(signal),
      preview: async (client: string, _options: unknown, signal: AbortSignal) => {
        await delay(30, signal);
        return { files: 1, bytes: 1, target: `//${client}/...`, revision: 7, sample: [] };
      },
    },
    files: {
      requireDesktopRoot: async () => {},
      rootScope: (ws: { client: string }) => ({
        kind: "recursive",
        directory: { path: `//${ws.client}`, key: `//${ws.client}` },
      }),
      browse: async (ws: { client: string }, view: string) => ({
        view,
        workspace: ws.client,
        directory: undefined,
        rows: [
          {
            key: "f",
            name: "a.txt",
            kind: "file",
            identity: { path: "//old/a.txt", key: "f" },
            state: [],
          },
          {
            key: "d",
            name: "lib",
            kind: "directory",
            identity: { path: "//old/lib", key: "d" },
            state: [],
          },
        ],
      }),
      desktopPath: async () => "/fixture/owned/a.txt",
      planned: [] as unknown[],
      async planFile(_ws: unknown, file: { path: string }, intent: { destination?: string }) {
        this.planned.push(intent);
        return {
          file,
          confirm: true,
          destination: { file: { path: `//old/${intent.destination}` } },
        };
      },
    },
    user: "dev",
    changelists: {
      list: async () =>
        [7, 8].map((change) => ({
          change,
          description: `Change ${change}`,
          client: "old",
          user: "dev",
          shelf: false,
          count: 1,
        })),
      plan: async (_ws: unknown, request: { source: { change: number } }) => ({
        plan: { id: String(request.source.change) },
        request,
        files: [{ path: `//old/${request.source.change}.txt`, key: String(request.source.change) }],
        confirmation: undefined,
      }),
    },
  };
  const batches: unknown[] = [];
  const operations = new Operations();
  /** Shell writes and the review snapshot a test supplies (submit, resolve). */
  const hooks: Record<string, (...args: any[]) => any> = {};
  const shell = {
    executeSubmit: (...args: unknown[]) => hooks.executeSubmit!(...args),
    openReview: async (...args: unknown[]) => hooks.openReview!(...args),
    getSnapshot: () => hooks.getSnapshot?.() ?? {},
    syncForResolve: (...args: unknown[]) => hooks.syncForResolve!(...args),
    resolveFiles: (...args: unknown[]) => hooks.resolveFiles!(...args),
    get activeWorkspaceContext() {
      const rev = revision;
      return {
        source,
        revision: rev,
        workspace: { client: "old", Root: "/fixture/old" },
        current: () => revision === rev,
      };
    },
    get activeConnectionContext() {
      return this.activeWorkspaceContext;
    },
    operations,
    runWorkspaceChange() {
      writes++;
      return { result: Promise.resolve() };
    },
    runChangelistChange(_label: string, request: unknown, confirmed: boolean) {
      writes++;
      batches.push({ request, confirmed });
      return {
        result: Promise.resolve({
          files: [
            { identity: { path: "//old/7.txt" }, state: "applied", messages: [] },
            {
              identity: { path: "//old/8.txt" },
              state: "refused",
              messages: [{ severity: 3, generic: 0, text: "locked by alice" }],
            },
          ],
          diagnostics: [],
          failed: true,
        }),
      };
    },
  } as unknown as ShellController;
  const native: NativeTools = {
    authorize: async () => "/fixture/owned",
    chooseFolder: async () => "/fixture/owned",
    confirm: async () => true,
    integrate: async () => {},
    manual: { confirm: async () => false },
    finished: () => {},
  };
  const instance = (deadline?: number) => new DesktopTools(shell, native, () => now, deadline);
  const create = async (t: DesktopTools) => {
    const folder = (await t.call("workspace-folder", {})).folder!.id;
    return (
      await t.call("workspace-plan", {
        action: "create",
        name: "fixture",
        root: folder,
        view: "//depot/... //fixture/...",
        description: "test",
      })
    ).plan;
  };
  return {
    instance,
    create,
    native,
    change: () => {
      revision++;
    },
    age: () => {
      now += 120_001;
    },
    writes: () => writes,
    batches,
    operations,
    source,
    hooks,
    shell: shell as unknown as Record<string, unknown>,
  };
}
const hang = (signal: AbortSignal) =>
  new Promise<never>((_, reject) =>
    signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
  );
const delay = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => (clearTimeout(timer), reject(signal.reason)), {
      once: true,
    });
  });
test("renderer cannot supply root paths, raw plans, or another window's capability", async () => {
  const f = fixture(),
    first = f.instance(),
    second = f.instance();
  await expect(
    first.call("workspace-plan", { action: "create", name: "fixture", root: "/tmp/unapproved" }),
  ).rejects.toThrow();
  const plan = await f.create(first);
  await expect(second.call("apply", { id: plan.id })).rejects.toThrow(/expired/);
  await expect(
    first.call("apply", { id: plan.id, notice: "renderer-supplied approval" }),
  ).rejects.toThrow(/Unexpected/);
  const preview = await first.call("preview", { id: plan.id, offset: 0 });
  expect(preview.rows?.map(({ label }) => label)).toEqual(["fixture", "//depot/... //fixture/..."]);
  expect(f.writes()).toBe(0);
  await expect(first.call("apply", { id: plan.id })).resolves.toEqual({
    notice: "Workspace created",
  });
  await expect(first.call("apply", { id: plan.id })).rejects.toThrow(/expired/);
  expect(f.writes()).toBe(1);
});
test("expired plans and late native approval cannot reach a mutation", async () => {
  const f = fixture(),
    tool = f.instance(),
    expired = await f.create(tool);
  f.age();
  await expect(tool.call("apply", { id: expired.id })).rejects.toThrow(/expired/);
  const pending = await f.create(tool),
    arrived = Promise.withResolvers(),
    consent = Promise.withResolvers<boolean>();
  f.native.confirm = async () => {
    arrived.resolve();
    return consent.promise;
  };
  const apply = tool.call("apply", { id: pending.id });
  await arrived.promise;
  f.change();
  consent.resolve(true);
  await expect(apply).rejects.toThrow(/Workspace changed/);
  expect(f.writes()).toBe(0);
});

test("only quick reads have a deadline; dialogs and long previews wait", async () => {
  const f = fixture(),
    tool = f.instance(5);
  // A quick read past its deadline fails.
  await expect(tool.call("workspace-info", {})).rejects.toThrow(/timed out|timeout/i);
  // A native dialog open longer than the deadline still decides the outcome.
  let confirmSignal: AbortSignal | undefined;
  f.native.confirm = async (_t, _n, _r, signal) => {
    confirmSignal = signal;
    await delay(30, signal);
    return true;
  };
  const plan = await f.create(tool);
  await expect(tool.call("apply", { id: plan.id })).resolves.toEqual({
    notice: "Workspace created",
  });
  expect(confirmSignal?.aborted).toBe(false);
  // A long preview runs as a visible, cancellable operation with no deadline,
  // after an approval dialog that also outlives the deadline.
  f.native.authorize = async (_w, signal) => {
    await delay(30, signal);
    return "/fixture/owned";
  };
  const preview = await tool.call("sync-plan", { mode: "normal" });
  expect(preview.plan?.title).toBe("Sync preview");
  expect(f.operations.getSnapshot()[0]).toMatchObject({ label: "Sync preview", phase: "finished" });
  const reached = Promise.withResolvers<void>();
  f.source.manage.preview = (_client, _options, signal) => (reached.resolve(), hang(signal));
  const cancelled = tool.call("sync-plan", { mode: "normal" });
  await reached.promise;
  await sleep(20);
  const running = f.operations.getSnapshot()[0]!;
  expect(running).toMatchObject({ label: "Sync preview", phase: "running" });
  f.operations.cancel(running.id);
  await expect(cancelled).rejects.toBeDefined();
});

test("the native confirmation lists up to 20 rows and the full count", async () => {
  const f = fixture(),
    tool = f.instance();
  let shown: { rows: number; count: number } | undefined;
  f.native.confirm = async (_t, _n, rows, _s, count) => {
    shown = { rows: rows.length, count };
    return false;
  };
  const folder = (await tool.call("workspace-folder", {})).folder!.id;
  const view = Array.from({ length: 30 }, (_, i) => `//depot/${i}/... //fixture/${i}/...`);
  const plan = (
    await tool.call("workspace-plan", {
      action: "create",
      name: "fixture",
      root: folder,
      view: view.join("\n"),
    })
  ).plan;
  await expect(tool.call("apply", { id: plan.id })).resolves.toEqual({ notice: "Cancelled" });
  expect(shown).toEqual({ rows: 20, count: 31 });
});

test("alternate roots come only from folder handles; a typed path is refused", async () => {
  const f = fixture(),
    tool = f.instance();
  const folder = (await tool.call("workspace-folder", {})).folder!.id;
  const create = { action: "create", name: "fixture", root: folder } as const;
  await expect(
    tool.call("workspace-plan", { ...create, altRoots: ["/tmp/typed-alt-root"] }),
  ).rejects.toThrow(/handle/);
  await expect(
    tool.call("workspace-plan", {
      ...create,
      altRoots: [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()],
    }),
  ).rejects.toThrow(/Too many/);
  // A stream handle is not a folder.
  f.source.manage.listStreams = async () => [{ path: "//streams/main", type: "mainline" }];
  const streams = await tool.call("streams", {});
  expect(streams.rows[0]).toMatchObject({ label: "//streams/main", detail: "mainline" });
  await expect(
    tool.call("workspace-plan", { ...create, altRoots: [streams.rows[0]!.id] }),
  ).rejects.toThrow(/expired|different view/);
  const { plan } = await tool.call("workspace-plan", {
    ...create,
    altRoots: [folder],
    options: "allwrite noclobber",
    lineEnd: "win",
  });
  const rows = await tool.call("preview", { id: plan.id });
  expect(rows.rows.map((row) => [row.label, row.detail])).toEqual(
    expect.arrayContaining([
      ["/fixture/owned", "AltRoot"],
      ["allwrite noclobber", "Options"],
      ["win", "LineEnd"],
    ]),
  );
  await expect(
    tool.call("workspace-plan", { ...create, options: "allwrite\nHost: elsewhere" }),
  ).rejects.toThrow(/Invalid options/);
  await expect(
    tool.call("workspace-plan", { ...create, template: "a", stream: streams.rows[0]!.id }),
  ).rejects.toThrow(/either a template/);
  expect(f.writes()).toBe(0);
});

test("a plan for several changelists applies once and reports each file", async () => {
  const f = fixture(),
    tool = f.instance();
  const list = await tool.call("changes", { scope: "workspace" });
  const ids = list.rows.map((row) => row.id);
  await expect(
    tool.call("change-plan", { action: "lock", changes: ids, change: ids[0]! }),
  ).rejects.toThrow(/not both/);
  const { plan } = await tool.call("change-plan", { action: "lock", changes: ids });
  expect(plan).toMatchObject({ title: "lock · 2 changelists", count: 2 });
  const applied = await tool.call("apply", { id: plan.id });
  expect(applied.notice).toMatch(/Some actions were refused · locked by alice/);
  await expect(tool.call("apply", { id: plan.id })).rejects.toThrow(/expired/);
  expect(f.batches).toHaveLength(1);
  const batch = f.batches[0] as { request: { plan: { id: string } }[]; confirmed: boolean };
  expect(batch.confirmed).toBe(true);
  expect(batch.request.map((item) => item.plan.id)).toEqual(["7", "8"]);
  const report = await tool.call("report", { id: applied.report! });
  expect(report.rows.map((row) => [row.label, row.detail])).toEqual([
    ["Perforce refused some changes · 2 files", undefined],
    ["//old/7.txt", "applied"],
    ["//old/8.txt", "refused · locked by alice"],
  ]);
  // Without ticked files, one changelist applies as a whole.
  const whole = await tool.call("change-plan", { action: "unlock", change: ids[0]! });
  expect(whole.plan).toMatchObject({ title: "unlock · 7", count: 1 });
});

test("a read the workspace moved past is superseded (plan-stale); a failed write keeps its error", async () => {
  const f = fixture(),
    tool = f.instance();
  // A listing whose reply lands after a write's refresh moved the workspace on.
  const browse = f.source.files.browse;
  let release!: () => void;
  f.source.files.browse = async (...args: Parameters<typeof browse>) => {
    await new Promise<void>((resolve) => (release = resolve));
    return browse(...args);
  };
  const late = tool.call("browse", { view: "workspace" });
  await sleep(5);
  f.change();
  release();
  await expect(late).rejects.toMatchObject({ code: "plan-stale", message: "Workspace changed" });
  f.source.files.browse = browse;
  // A folder handle from before a refresh is stale, not wrong; one of another kind is wrong.
  const top = await tool.call("browse", { view: "workspace" });
  const lib = top.rows.find((row) => row.label === "lib")!.id;
  f.change();
  await expect(tool.call("browse", { view: "workspace", folder: lib })).rejects.toMatchObject({
    code: "plan-stale",
  });
  const fresh = await tool.call("browse", { view: "workspace" });
  const changes = await tool.call("changes", { scope: "workspace" });
  await expect(
    tool.call("browse", { view: "workspace", folder: changes.rows[0]!.id }),
  ).rejects.not.toMatchObject({ code: "plan-stale" });
  expect(fresh.rows.map((row) => row.label)).toEqual(["a.txt", "lib"]);

  // A write's own refresh moves the workspace on; its failure is still its own.
  f.shell.runChangelistChange = () => {
    f.change();
    return { result: Promise.reject(new Error("locked by alice")) };
  };
  const { plan } = await tool.call("change-plan", { action: "lock", change: changes.rows[0]!.id });
  await expect(tool.call("apply", { id: plan.id })).rejects.toThrow("locked by alice");
});

test("a move destination is a browsed workspace folder handle, never a typed path", async () => {
  const f = fixture(),
    tool = f.instance();
  const listing = await tool.call("browse", { view: "workspace" });
  const [file, folder] = listing.rows;
  expect(listing.here).toBeDefined();
  const move = { action: "move", file: file!.id, name: "b.txt" } as const;
  await expect(tool.call("file-plan", { ...move, folder: "lib/sub" })).rejects.toThrow(/handle/);
  await expect(tool.call("file-plan", { ...move, folder: file!.id })).rejects.toThrow(
    /destination folder/,
  );
  const depot = await tool.call("browse", { view: "depot" });
  await expect(tool.call("file-plan", { ...move, folder: depot.rows[1]!.id })).rejects.toThrow(
    /destination folder/,
  );
  await expect(
    tool.call("file-plan", { ...move, folder: folder!.id, name: "../escape.txt" }),
  ).rejects.toThrow(/plain destination/);
  await expect(
    tool.call("file-plan", { ...move, folder: folder!.id, type: "not a type" }),
  ).rejects.toThrow(/Perforce file type/);
  await tool.call("file-plan", { ...move, folder: folder!.id });
  await tool.call("file-plan", { ...move, folder: listing.here! });
  expect(f.source.files.planned).toEqual([
    { kind: "move", change: "default", destination: "lib/b.txt" },
    { kind: "move", change: "default", destination: "b.txt" },
  ]);
  // The name filter is core's: case-insensitive, over the whole listing.
  const filtered = await tool.call("browse", { view: "workspace", filter: "LI" });
  expect(filtered.rows.map((row) => row.label)).toEqual(["lib"]);
});

/** A submission service over three files, two of them a moved pair. */
function submissions(f: ReturnType<typeof fixture>) {
  const file = (key: string, action: string, mate?: string) => ({
    identity: { path: `//old/${key}.txt`, key },
    action,
    type: "text",
    rev: 1,
    ...(mate ? { mate } : {}),
  });
  const files = [file("a", "move/add", "b"), file("b", "move/delete", "a"), file("c", "edit")];
  const service = {
    canManualMerge: true,
    inventories: [] as unknown[],
    requests: [] as { keys?: string[]; description?: string }[],
    inventory: async (_ws: unknown, change: unknown) => (service.inventories.push(change), files),
    description: async () => "Saved description",
    plan: async (_ws: unknown, request: { keys?: string[]; description?: string }) => {
      service.requests.push(request);
      const chosen = request.keys
        ? files.filter((f) => request.keys!.includes(f.identity.key))
        : files;
      return {
        plan: { id: crypto.randomUUID() },
        request,
        files: chosen,
        description: request.description ?? "Saved description",
        staged: !!request.keys,
        jobs: ["job000001"],
      };
    },
    resolvePlan: async (_ws: unknown, change: unknown) => ({
      change,
      unmapped: 0,
      entries: ["a", "c"].map((key) => ({
        file: { path: `//old/${key}.txt`, key },
        candidate: {
          from: { path: `//depot/${key}.txt`, key },
          endRev: "2",
          type: "content",
          contentType: "3waytext",
        },
      })),
    }),
  };
  (f.source as Record<string, unknown>).submissions = service;
  let review: object | undefined;
  f.hooks.openReview = async () => {
    review = { files: [{}] };
  };
  f.hooks.getSnapshot = () => ({ review, status: "ready" });
  return service;
}

test("a submit sends the held selection; a retry needs a fresh plan and a fresh review", async () => {
  const f = fixture(),
    tool = f.instance(),
    service = submissions(f);
  const outcomes = [
    {
      state: "pending",
      pending: 9,
      issue: "out-of-date",
      output: ["//old/c.txt - must resolve #2", "Out of date files must be resolved or reverted."],
      cancelled: false,
    },
    { state: "submitted", submitted: 10, issue: "unknown", output: [], cancelled: false },
  ];
  const sent: unknown[] = [];
  f.hooks.executeSubmit = (plan: unknown) => (
    sent.push(plan),
    { result: Promise.resolve(outcomes.shift()) }
  );
  const synced: unknown[] = [];
  f.hooks.syncForResolve = (plan: unknown) => (
    synced.push(plan),
    {
      result: Promise.resolve({
        synced: 1,
        resolve: 2,
        output: ["//old/c.txt#2 - updating", "//old/d.txt#2 - is opened and not being changed"],
      }),
    }
  );
  const change = (await tool.call("changes", { scope: "workspace" })).rows[0]!.id;
  const first = await tool.call("submit-inventory", { change });
  expect(first).toMatchObject({ total: 3, selected: 3, description: "Saved description" });
  expect(first.checked).toHaveLength(3);
  // Toggling one half of the move toggles its mate (core's toggleSubmitFile).
  const pair = await tool.call("submit-files", {
    inventory: first.inventory,
    toggle: first.rows[0]!.id,
  });
  expect(pair.selected).toBe(1);
  expect(pair.checked).toEqual([first.rows[2]!.id]);
  expect(
    (await tool.call("submit-files", { inventory: first.inventory, toggle: first.rows[1]!.id }))
      .selected,
  ).toBe(3);
  await expect(
    tool.call("submit-plan", { inventory: first.inventory, files: [first.rows[0]!.id] }),
  ).rejects.toThrow(/own selection/);
  const { plan } = await tool.call("submit-plan", {
    inventory: first.inventory,
    description: "Ship it",
  });
  expect(service.requests.at(-1)).toEqual({
    change: 7,
    shelf: false,
    options: { unchanged: "submit", reopen: false },
    description: "Ship it",
  });
  expect(plan.notice).toContain("Jobs: job000001");
  await expect(tool.call("apply", { id: plan.id })).rejects.toThrow(/final submit review/);
  await tool.call("submit-review", { id: plan.id });
  const applied = await tool.call("apply", { id: plan.id });
  expect(applied.notice).toMatch(/^pending change 9 · out-of-date/);
  const report = await tool.call("report", { id: applied.report! });
  expect(report.submit).toMatchObject({
    state: "pending",
    issue: "out-of-date",
    headline: "Change 9 is still pending",
    advice: expect.stringContaining("Sync the reviewed files"),
    retry: true,
    resolve: true,
    sync: true,
  });
  // The result view shows headline and advice itself; the report holds the server's lines.
  expect(report.rows.map((row) => row.label)).toEqual([
    "//old/c.txt - must resolve #2",
    "Out of date files must be resolved or reverted.",
  ]);
  expect(report.total).toBe(2);
  const target = report.submit!.target!;
  // The used plan never replays, and the write's refresh retires row handles; the target stays.
  await expect(tool.call("apply", { id: plan.id })).rejects.toThrow(/expired/);
  f.change();
  await expect(tool.call("submit-inventory", { change })).rejects.toThrow(/expired/);
  await expect(tool.call("submit-inventory", { target, shelf: false })).rejects.toThrow(/own/);
  const retry = await tool.call("submit-inventory", { target });
  expect(service.inventories.at(-1)).toBe(9);
  const again = await tool.call("submit-plan", { inventory: retry.inventory });
  expect(again.plan.id).not.toBe(plan.id);
  // The review opened for the first plan does not count for the retry.
  await expect(tool.call("apply", { id: again.plan.id })).rejects.toThrow(/final submit review/);
  await tool.call("submit-review", { id: again.plan.id });
  // A submitted change names no issue, and its result has a view though the server said nothing.
  const submitted = await tool.call("apply", { id: again.plan.id });
  expect(submitted.notice).toBe("submitted change 10");
  expect(await tool.call("report", { id: submitted.report! })).toMatchObject({
    submit: { state: "submitted", headline: "Submitted change 10" },
    rows: [],
    total: 0,
  });
  expect(sent).toHaveLength(2);
  // Sync then resolve is its own plan over the refused submit's files.
  const sync = await tool.call("sync-resolve-plan", { target });
  expect(sync.plan).toMatchObject({ title: "Sync files needing resolve", count: 3 });
  expect(synced).toHaveLength(0);
  // The notice counts what the server did (core's summarizeResolveSync), not the files asked for.
  expect((await tool.call("apply", { id: sync.plan.id })).notice).toMatch(
    /^Synced 1 file · 2 files to resolve · \/\/old\/c\.txt#2 - updating/,
  );
  expect(synced).toEqual([sent[0]]);
});

test("merge sides are bounded and chunked; the window can cancel a merge but never accept one", async () => {
  const f = fixture(),
    tool = f.instance(),
    service = submissions(f);
  const confirmed: unknown[] = [];
  f.native.manual = { confirm: async (view) => (confirmed.push(view), true) };
  const view = {
    base: "a\n",
    yours: Array.from({ length: 6000 }, (_, i) => `line ${i}`).join("\n") + "\n",
    theirs: "x".repeat(600 * 1024),
    result: "a\nb\n",
  };
  const inspected: boolean[] = [];
  f.hooks.resolveFiles = (
    plan: { entries: unknown[] },
    _mode: string,
    keys: string[],
    _confirmed: boolean,
    manual: {
      inspect(v: unknown, s: AbortSignal): Promise<boolean>;
      confirm(v: unknown, s: AbortSignal): Promise<boolean>;
    },
  ) => ({
    result: (async () => {
      const signal = new AbortController().signal;
      const go = await manual.inspect(view, signal);
      inspected.push(go);
      if (go) await manual.confirm(view, signal);
      return { output: [], completed: go ? keys : [], remaining: { ...plan, entries: [] } };
    })(),
  });
  const change = (await tool.call("changes", { scope: "workspace" })).rows[0]!.id;
  const list = await tool.call("resolve", { change });
  expect(list).toMatchObject({ total: 2, unmapped: 0, manual: true, change: "7" });
  expect(list.rows[0]).toMatchObject({
    label: "//old/a.txt",
    detail: "← //depot/a.txt#2 · content/3waytext",
  });
  // With nothing ticked, a resolve acts on every pending resolve (core's resolveKeysFor).
  const all = await tool.call("resolve-plan", { mode: "safe", files: [], preview: list.preview });
  expect(all.plan.count).toBe(2);
  await expect(tool.call("resolve-plan", { mode: "safe", files: [] })).rejects.toThrow(
    /one resolve preview/,
  );

  const merge = async () => {
    const { plan } = await tool.call("resolve-plan", { mode: "manual", files: [list.rows[0]!.id] });
    const applying = tool.call("apply", { id: plan.id });
    let shown: Awaited<ReturnType<typeof tool.call<"merge">>>["merge"];
    for (let i = 0; i < 100 && !shown; i++) {
      await sleep(5);
      shown = (await tool.call("merge", {})).merge;
    }
    return { applying, shown: shown! };
  };
  const { applying, shown } = await merge();
  expect(shown.path).toBe("//old/a.txt");
  expect(shown.sides.map((side) => side.label)).toEqual(["yours", "theirs", "result"]);
  const [yours, theirs] = shown.sides;
  // A side within the patch limit is sent in 32,768-unit chunks; a larger one is not sent.
  expect(yours!.length).toBeGreaterThan(32_768);
  expect(theirs).toMatchObject({ length: 0, summary: expect.stringContaining("Too large") });
  const chunks: string[] = [];
  for (let index = 0; index * 32_768 < yours!.length; index++) {
    const { text } = await tool.call("merge-chunk", { id: shown.id, side: 0, index });
    expect(text.length).toBeLessThanOrEqual(32_768);
    chunks.push(text);
  }
  expect(chunks.length).toBeGreaterThan(1);
  expect(
    chunks
      .join("")
      .startsWith("--- //old/a.txt\n+++ //old/a.txt\n@@ -1,1 +1,6000 @@\n-a\n+line 0\n"),
  ).toBe(true);
  expect(chunks.join("")).toHaveLength(yours!.length);
  await expect(
    tool.call("merge-chunk", { id: shown.id, side: 0, index: chunks.length }),
  ).rejects.toThrow(/Invalid merge chunk/);
  await expect(tool.call("merge-chunk", { id: shown.id, side: 1, index: 0 })).rejects.toThrow(
    /Invalid merge chunk/,
  );
  await expect(tool.call("merge-chunk", { id: shown.id, side: 3, index: 0 })).rejects.toThrow();
  // There is no answer that accepts: that is the native dialog's alone.
  await expect(tool.call("merge-answer", { id: shown.id, answer: "accept" })).rejects.toThrow(
    /Unsupported/,
  );
  expect(confirmed).toHaveLength(0);
  await tool.call("merge-answer", { id: shown.id, answer: "continue" });
  expect((await applying).notice).toMatch(/^Resolve finished/);
  expect(inspected).toEqual([true]);
  expect(confirmed).toEqual([view]);
  expect((await tool.call("merge", {})).merge).toBeUndefined();
  await expect(tool.call("merge-answer", { id: shown.id, answer: "cancel" })).rejects.toThrow(
    /no longer waiting/,
  );

  // Cancel in the window: the merge tool never runs and nothing is accepted.
  const second = await merge();
  await tool.call("merge-answer", { id: second.shown.id, answer: "cancel" });
  await second.applying;
  expect(inspected).toEqual([true, false]);
  expect(confirmed).toHaveLength(1);

  service.canManualMerge = false;
  // After a resolve the list is what remains (here nothing).
  const stock = await tool.call("resolve", { change });
  expect(stock).toMatchObject({ manual: false, total: 0 });
  await expect(
    tool.call("resolve-plan", { mode: "manual", files: [list.rows[0]!.id] }),
  ).rejects.toThrow(/bundled Perforce host/);
});

test("a private CA is a handle from a native dialog; its path never reaches the window", async () => {
  const { mkdtemp, rm, writeFile } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const { SwarmRequests } = await import("../src/server/swarm.ts");
  const root = await mkdtemp(join(tmpdir(), "rip4-secret-ca-"));
  try {
    const pem = join(root, "private-ca.pem");
    await writeFile(pem, "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n");
    const configured: unknown[] = [];
    let fail = false;
    let source = {};
    const shell = {
      get activeConnectionContext() {
        return { source };
      },
      requireSwarm: () => ({
        approvedUrl: (url: string) => url,
        configure: async (url: string, options: { caFile?: string }) => {
          configured.push([url, options]);
          if (fail) throw new Error(`unable to use ${options.caFile} for this server`);
        },
      }),
    } as unknown as ShellController;
    let chosen: string | undefined = pem;
    const approvals: string[] = [];
    const swarm = new SwarmRequests(shell, {
      approve: async (_message, detail) => (approvals.push(detail), true),
      chooseCa: async () => chosen,
      openExternal: async () => {},
      alive: () => true,
    });
    const replies: unknown[] = [];
    const call = async (op: string, data: Record<string, unknown>) => {
      try {
        const reply = await swarm.call(op, data);
        replies.push(reply);
        return reply;
      } catch (error) {
        replies.push((error as Error).message);
        throw error;
      }
    };
    const { ca } = await call("choose-ca", {});
    expect(ca).toMatch(/^[a-f0-9-]{36}$/);
    await expect(call("configure", { url: "https://swarm.test/", ca: pem })).rejects.toThrow(
      /handle/,
    );
    await call("configure", { url: "https://swarm.test/", ca });
    expect(configured).toEqual([["https://swarm.test/", { caFile: pem }]]);
    // The native approval may name the file; the window never does.
    expect(approvals[0]).toContain(pem);
    fail = true;
    await expect(call("configure", { url: "https://swarm.test/", ca })).rejects.toThrow(
      "unable to use The chosen certificate file for this server",
    );
    fail = false;
    await writeFile(pem, "not a certificate");
    await expect(call("choose-ca", {})).rejects.toThrow(/not a readable PEM/);
    chosen = join(root, "missing.pem");
    await expect(call("choose-ca", {})).rejects.toThrow(/not a readable PEM/);
    chosen = undefined;
    expect(await call("choose-ca", {})).toEqual({});
    // A handle chosen for one connection is not good for another.
    source = {};
    await expect(call("configure", { url: "https://swarm.test/", ca })).rejects.toThrow(
      /Choose the certificate file again/,
    );
    await expect(call("configure", { url: "https://swarm.test/", caFile: pem })).rejects.toThrow(
      /Invalid Swarm configuration/,
    );
    expect(JSON.stringify(replies)).not.toContain(root);
    expect(replies.length).toBeGreaterThan(8);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
