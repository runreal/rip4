import { expect, test } from "vite-plus/test";
import { randomUUID } from "node:crypto";
import type { FileDiff, ShellController, ShellSnapshot } from "@rip4/core";
import { CHUNK } from "../src/shared/api.ts";
import { ReviewState, type ReviewCall } from "../src/server/review.ts";
import { toolRequest } from "../src/server/tool-input.ts";

// The review's requests in main against a scripted core: which file a handle
// names, which patch it may read, and what the renderer may send at all.

const file = (key: string, path = `//depot/${key}.ts`) => ({
  identity: { key, path },
  action: "edit",
  type: "text",
  oldLabel: "#1",
  newLabel: "workspace",
});
const diff = (key: string, patch: string): FileDiff => ({
  depotFile: `//depot/${key}.ts`,
  action: "edit",
  type: "text",
  oldLabel: "#1",
  newLabel: "workspace",
  patch,
  binary: false,
  additions: 1,
  deletions: 1,
});
type Review = NonNullable<ShellSnapshot["review"]>;
function review(keys: string[], kind = "pending", local = (key: string) => `/ws/${key}.ts`) {
  return {
    files: keys.map((key) => file(key)),
    source: kind === "revisions" ? { kind } : { kind, change: 7 },
    localPath: async (key: string, _signal: AbortSignal, validate: boolean) =>
      validate ? local(key) : undefined,
  } as unknown as Review;
}
function snapshot(over: Partial<ShellSnapshot>): ShellSnapshot {
  return {
    review: undefined,
    reviewFile: undefined,
    reviewLoading: false,
    diffs: [],
    reviewDiffs: {},
    reviewCounts: {},
    reviewed: [],
    ...over,
  } as unknown as ShellSnapshot;
}
/** A shell whose snapshot the test sets, recording what main asked of core. */
function fakeShell(initial: ShellSnapshot) {
  const calls: unknown[][] = [];
  let snap = initial;
  let options: { context?: number | "file"; whitespace?: "exact" | "ignore" } = {};
  const shell = {
    getSnapshot: () => snap,
    get reviewOptions() {
      return options;
    },
    reviewMarkKey: (key: string) => `mark:${key}`,
    showReviewFiles: (keys: string[], counts: string[]) => calls.push(["show", keys, counts]),
    toggleReviewed: async (key: string) => {
      calls.push(["mark", key]);
      const mark = `mark:${key}`;
      snap = {
        ...snap,
        reviewed: snap.reviewed.includes(mark)
          ? snap.reviewed.filter((item) => item !== mark)
          : [mark, ...snap.reviewed],
      };
    },
    selectReviewFile: async (key: string, prefs?: typeof options) => {
      calls.push(["select", key, prefs]);
      if (prefs) options = prefs;
      snap = { ...snap, reviewFile: key };
    },
    searchReview: async (query: string, from: unknown) => {
      calls.push(["search", query, from]);
      return { key: "b", line: 1, text: "  +found it " };
    },
  };
  return {
    shell: shell as unknown as ShellController,
    calls,
    set(next: ShellSnapshot) {
      snap = next;
    },
  };
}
function setup(s: ShellSnapshot, editor?: (path: string, line: number) => Promise<void>) {
  const fake = fakeShell(s);
  const state = new ReviewState(
    fake.shell,
    () => {},
    () => false,
    editor,
  );
  const run = (call: ReviewCall) => {
    const now = fake.shell.getSnapshot();
    const { files } = state.sync(now);
    return state.tool(call, now, files);
  };
  const rows = () => {
    const now = fake.shell.getSnapshot();
    const { files } = state.sync(now);
    return state.fileRows(now, files).map((make) => make());
  };
  return { ...fake, state, run, rows };
}
const call = (action: string, input: Record<string, unknown>) =>
  toolRequest(action, input) as ReviewCall;

const patchA = "--- a\n+++ a\n@@ -1 +1 @@\n-old a\n+new a\n";
const patchB = "--- b\n+++ b\n@@ -1 +1 @@\n-old b\n+found it\n";

test("a patch is read by its file's handle, and the handles expire with the review", async () => {
  const first = review(["a", "b"]);
  const t = setup(
    snapshot({ review: first, reviewFile: "a", diffs: [diff("a", patchA)], reviewDiffs: {} }),
  );
  const [a, b] = t.rows();
  expect(a!.review).toMatchObject({ labels: "#1 → workspace", reviewed: false });
  expect(a!.review!.patch).toEqual({ id: expect.any(String), length: patchA.length });
  expect(b!.review!.patch).toBeUndefined();
  const reply = await t.run(call("review-patch", { file: a!.id, index: 0 }));
  expect(reply).toEqual({ diff: a!.review!.patch!.id, length: patchA.length, text: patchA });
  await expect(t.run(call("review-patch", { file: a!.id, index: 1 }))).rejects.toThrow(/outside/);

  // Another review, even of the same files: every handle of the first is refused.
  t.set(snapshot({ review: review(["a", "b"]), reviewFile: "a", diffs: [diff("a", patchA)] }));
  await expect(t.run(call("review-patch", { file: a!.id, index: 0 }))).rejects.toThrow(/expired/);
  const [again] = t.rows();
  expect(again!.id).not.toBe(a!.id);
  expect(again!.review!.patch!.id).not.toBe(a!.review!.patch!.id);
});

test("a file that is not loaded is refused, never another file's patch", async () => {
  const r = review(["a", "b", "c"]);
  // b is selected but still loading; the diff on screen is still a's.
  const t = setup(
    snapshot({
      review: r,
      reviewFile: "b",
      reviewLoading: true,
      diffs: [diff("a", patchA)],
      reviewDiffs: { c: diff("c", "--- c\n+++ c\n") },
    }),
  );
  const [a, b, c] = t.rows();
  for (const row of [a!, b!])
    await expect(t.run(call("review-patch", { file: row.id, index: 0 }))).rejects.toThrow(
      /not loaded/,
    );
  expect((await t.run(call("review-patch", { file: c!.id, index: 0 }))) as object).toMatchObject({
    text: "--- c\n+++ c\n",
  });
  // A patch over the desktop limit is a summary, not a handle.
  t.set(
    snapshot({
      review: r,
      reviewFile: "a",
      diffs: [diff("a", "x".repeat(512 * 1024 + 1))],
    }),
  );
  const [big] = t.rows();
  expect(big!.review!.patch).toBeUndefined();
  expect(big!.review!.summary).toMatch(/preview limit/);
  await expect(t.run(call("review-patch", { file: big!.id, index: 0 }))).rejects.toThrow(
    /not loaded/,
  );
  expect(CHUNK).toBe(32_768);
});

test("visible files are at most 64 handles, each a file of this review", async () => {
  const keys = Array.from({ length: 70 }, (_, i) => `f${i}`);
  const t = setup(snapshot({ review: review(keys) }));
  const ids = t.rows().map((row) => row.id);
  expect(() => call("review-visible", { files: ids.slice(0, 65) })).toThrow(/Too many/);
  expect(() => call("review-visible", { files: [], counts: ids.slice(0, 65) })).toThrow(/Too many/);
  expect(() => call("review-visible", { files: ["../a.ts"] })).toThrow(/handle/);
  await t.run(call("review-visible", { files: ids.slice(0, 64), counts: ids.slice(64) }));
  expect(t.calls.at(-1)).toEqual(["show", keys.slice(0, 64), keys.slice(64)]);
  await expect(t.run(call("review-visible", { files: [randomUUID()] }))).rejects.toThrow(/expired/);
});

test("search input is one bounded line; a match names a handle and the line as shown", async () => {
  for (const input of [
    { query: "x".repeat(257) },
    { query: "two\nlines" },
    { query: "   " },
    { query: 3 },
    { query: "x", index: 10_000_001 },
    { query: "x", index: -1 },
    { query: "x", path: "//depot/a.ts" },
  ])
    expect(() => call("review-search", input)).toThrow();
  const t = setup(
    snapshot({
      review: review(["a", "b"]),
      reviewFile: "a",
      diffs: [diff("a", patchA)],
      reviewDiffs: { b: diff("b", patchB) },
    }),
  );
  const [a, b] = t.rows();
  const reply = await t.run(call("review-search", { query: "found", file: a!.id }));
  expect(reply).toEqual({
    match: { file: b!.id, path: "//depot/b.ts", side: "new", line: 1, index: 1, text: "+found it" },
  });
  expect(t.calls).toContainEqual(["search", "found", { key: "a", line: -1 }]);
  // The match's file is selected, so it loads in the stream.
  expect(t.calls).toContainEqual(["select", "b", undefined]);
  await t.run(call("review-search", { query: "found", file: b!.id, index: 1 }));
  expect(t.calls).toContainEqual(["search", "found", { key: "b", line: 1 }]);
});

test("the editor request carries a handle and a line; main resolves the path", async () => {
  expect(() => call("review-editor", { file: randomUUID(), path: "/etc/passwd" })).toThrow(
    /Unexpected/,
  );
  expect(() => call("review-editor", { file: "/ws/a.ts" })).toThrow(/handle/);
  expect(() => call("review-editor", { file: randomUUID(), line: "12" })).toThrow();
  const opened: [string, number][] = [];
  const t = setup(snapshot({ review: review(["a"]), reviewFile: "a" }), async (path, line) => {
    opened.push([path, line]);
  });
  const [a] = t.rows();
  await t.run(call("review-editor", { file: a!.id, line: 12 }));
  await t.run(call("review-editor", { file: a!.id }));
  expect(opened).toEqual([
    ["/ws/a.ts", 12],
    ["/ws/a.ts", 1],
  ]);
  // A file whose mapping fails the checks, or a review of depot revisions, opens nothing.
  const unsafe = setup(
    snapshot({ review: review(["a"], "pending", () => undefined as unknown as string) }),
    async () => {
      throw new Error("must not open");
    },
  );
  await expect(unsafe.run(call("review-editor", { file: unsafe.rows()[0]!.id }))).rejects.toThrow(
    /unsafe/,
  );
  const revisions = setup(snapshot({ review: review(["a"], "revisions") }));
  await expect(
    revisions.run(call("review-editor", { file: revisions.rows()[0]!.id })),
  ).rejects.toThrow(/mapped workspace file/);
});

test("marks toggle through core and options step context through nextContext", async () => {
  const t = setup(snapshot({ review: review(["a"]), reviewFile: "a" }));
  const [a] = t.rows();
  expect(await t.run(call("review-mark", { file: a!.id }))).toEqual({ reviewed: true });
  expect(t.rows()[0]!.review!.reviewed).toBe(true);
  expect(await t.run(call("review-mark", { file: a!.id }))).toEqual({ reviewed: false });
  const steps = [];
  for (let i = 0; i < 5; i++) steps.push(await t.run(call("review-options", { expand: true })));
  expect(steps.map((step) => (step as { context: unknown }).context)).toEqual([
    6,
    12,
    24,
    "file",
    3,
  ]);
  expect(await t.run(call("review-options", { ignore: true }))).toEqual({
    context: 3,
    ignore: true,
  });
  expect(t.calls.at(-1)).toEqual(["select", "a", { context: 3, whitespace: "ignore" }]);
  expect(() => call("review-options", { context: 99 })).toThrow(/Unexpected/);
});
