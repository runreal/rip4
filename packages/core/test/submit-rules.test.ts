import { expect, test } from "vite-plus/test";
import {
  changeKey,
  mergeSidePatches,
  mergeSides,
  resolveReportRows,
  requireReviewForSubmit,
  resolveKeysFor,
  reviewReadyForSubmit,
  selectedSubmitTarget,
  submitAdvice,
  submitHeadline,
  submitNextSteps,
  submitOutcomeAdvice,
  submitReportRows,
  submitRequestFor,
  submitTargetForEntry,
  submittedChangeRange,
  summarizeResolve,
  toggleSubmitFile,
  type MergePreview,
  type ResolvePlan,
  type ResolveResult,
  type SubmitFile,
  type SubmitIssue,
  type SubmitOutcome,
} from "../src/index.ts";

const file = (key: string, mate?: string): SubmitFile => ({
  identity: { path: key, key },
  action: mate ? "move/add" : "edit",
  type: "text",
  rev: 1,
  ...(mate ? { mate } : {}),
});
const files = [file("//d/a"), file("//d/new", "//d/old"), file("//d/old", "//d/new")];
const all = new Set(files.map((item) => item.identity.key));
const options = { unchanged: "revert", reopen: true } as const;

test("a submit request names keys only for a subset and a description only when not blank", () => {
  expect(
    submitRequestFor({ change: 7, shelf: false, files, checked: all, description: " \n", options }),
  ).toEqual({ change: 7, shelf: false, options });
  expect(
    submitRequestFor({
      change: "default",
      shelf: false,
      files,
      checked: new Set(["//d/old", "//d/new"]),
      description: "Fix\n",
      options,
    }),
  ).toEqual({
    change: "default",
    shelf: false,
    options,
    keys: ["//d/old", "//d/new"],
    description: "Fix\n",
  });
});

test("a shelf submits whole, with its own description and no client options", () => {
  expect(
    submitRequestFor({
      change: 9,
      shelf: true,
      files,
      checked: new Set(["//d/a"]),
      description: "ignored",
      options,
    }),
  ).toEqual({ change: 9, shelf: true, options: { unchanged: "submit", reopen: false } });
});

test("toggling one half of a moved pair checks or clears both halves", () => {
  const cleared = toggleSubmitFile(files, all, "//d/new");
  expect([...cleared].sort()).toEqual(["//d/a"]);
  expect([...toggleSubmitFile(files, cleared, "//d/old")].sort()).toEqual([
    "//d/a",
    "//d/new",
    "//d/old",
  ]);
  expect([...toggleSubmitFile(files, all, "//d/a")].sort()).toEqual(["//d/new", "//d/old"]);
  expect(toggleSubmitFile(files, all, "//d/missing")).toBe(all);
  // The input set is never changed.
  expect(all.size).toBe(3);
});

test("a submit needs a loaded, current, nonempty final review", () => {
  const review = { files: [{}] } as never;
  expect(reviewReadyForSubmit({ review, paneStale: false })).toBe(true);
  expect(reviewReadyForSubmit({ review, paneStale: true })).toBe(false);
  expect(reviewReadyForSubmit({ review: undefined, paneStale: false })).toBe(false);
  expect(reviewReadyForSubmit({ review: { files: [] } as never, paneStale: false })).toBe(false);
  expect(() => requireReviewForSubmit({ review: undefined, paneStale: false })).toThrow(
    "Reload the final review before submitting",
  );
  expect(() => requireReviewForSubmit({ review, paneStale: false })).not.toThrow();
});

test("a resolve acts on the chosen files, or on every pending resolve when none are chosen", () => {
  const plan = {
    entries: [{ file: { key: "a" } }, { file: { key: "b" } }, { file: { key: "a" } }],
  } as unknown as ResolvePlan;
  expect(resolveKeysFor(plan, new Set())).toEqual(["a", "b"]);
  expect(resolveKeysFor(plan, new Set(["b"]))).toEqual(["b"]);
  expect(resolveKeysFor(undefined, new Set())).toEqual([]);
});

test("submit outcomes have a headline per state and advice per issue", () => {
  const outcome = (
    state: SubmitOutcome["state"],
    issue: SubmitIssue = "unknown",
  ): SubmitOutcome => ({
    state,
    submitted: 12,
    pending: 11,
    issue,
    output: [],
    cancelled: false,
  });
  expect(submitHeadline(outcome("submitted"))).toBe("Submitted change 12");
  expect(submitHeadline(outcome("pending"))).toBe("Change 11 is still pending");
  expect(submitHeadline(outcome("restored"))).toContain("Nothing was submitted");
  expect(submitHeadline(outcome("unknown"))).toContain("Do not retry");
  const issues: SubmitIssue[] = [
    "out-of-date",
    "needs-resolve",
    "locked",
    "trigger",
    "description",
    "nothing",
    "unknown",
  ];
  for (const issue of issues) expect(submitAdvice(issue).length).toBeGreaterThan(0);
  expect(submitAdvice("out-of-date")).toContain("Sync the reviewed files");
  expect(submitOutcomeAdvice(outcome("pending", "locked"))).toBe(submitAdvice("locked"));
  expect(submitOutcomeAdvice(outcome("unknown"))).toBe(submitAdvice("unknown"));
  expect(submitOutcomeAdvice(outcome("submitted"))).toBeUndefined();
  expect(submitOutcomeAdvice(outcome("restored"))).toBeUndefined();
});

test("a resolve summary quotes the server, or counts what resolved and what is left", () => {
  const result = (output: ResolveResult["output"]): ResolveResult =>
    ({
      output,
      completed: [{}, {}],
      remaining: { entries: [{}] },
    }) as unknown as ResolveResult;
  expect(summarizeResolve(result([]))).toBe("2 resolved records; 1 remaining");
  expect(
    summarizeResolve(
      result([
        { kind: "info", level: 0, text: "a - merging" },
        { kind: "stat", record: {} },
        { kind: "message", severity: 3, generic: 1, text: "b - refused" },
      ]),
    ),
  ).toBe("a - merging\nb - refused");
});

test("the three-way view compares base with each side, then yours with the result", () => {
  const view: MergePreview = { base: "b", yours: "y", theirs: "t", result: "r" };
  expect(mergeSides.map((side) => [side.label, view[side.from], view[side.to]])).toEqual([
    ["yours", "b", "y"],
    ["theirs", "b", "t"],
    ["result", "y", "r"],
  ]);
});

test("a pending submit offers retry and resolves; only an out-of-date one offers sync first", () => {
  const outcome = (
    state: SubmitOutcome["state"],
    issue: SubmitIssue,
    pending: number | null = 11,
  ): SubmitOutcome => ({
    state,
    ...(pending !== null ? { pending } : {}),
    issue,
    output: [],
    cancelled: false,
  });
  expect(submitNextSteps(outcome("pending", "out-of-date"))).toEqual({
    retry: true,
    resolve: true,
    sync: true,
  });
  expect(submitNextSteps(outcome("pending", "locked"))).toEqual({
    retry: true,
    resolve: true,
    sync: false,
  });
  for (const state of ["submitted", "restored", "unknown"] as const)
    expect(submitNextSteps(outcome(state, "out-of-date"))).toEqual({
      retry: false,
      resolve: false,
      sync: false,
    });
  expect(submitNextSteps(outcome("pending", "out-of-date", null)).retry).toBe(false);
});

test("submit and resolve reports: headline, advice, then the server's lines", () => {
  const rows = submitReportRows({
    state: "pending",
    pending: 11,
    issue: "out-of-date",
    output: [
      "//d/a - must resolve\n//d/b - must resolve",
      "",
      "Out of date files must be resolved",
    ],
    cancelled: true,
  });
  expect(rows.map((row) => [row.label, row.detail])).toEqual([
    ["Change 11 is still pending", "pending"],
    [submitAdvice("out-of-date"), "advice"],
    [expect.stringContaining("cancellation requested"), "cancelled"],
    ["//d/a - must resolve", "server"],
    ["//d/b - must resolve", "server"],
    ["Out of date files must be resolved", "server"],
  ]);
  expect(
    submitReportRows({
      state: "submitted",
      submitted: 12,
      issue: "unknown",
      output: [],
      cancelled: false,
    }),
  ).toEqual([{ label: "Submitted change 12", detail: "submitted" }]);
  const resolved = resolveReportRows({
    output: [
      { kind: "info", level: 0, text: "a - merging" },
      { kind: "stat", record: {} },
      { kind: "message", severity: 3, generic: 1, text: "b - refused" },
    ],
    completed: [{}, {}],
    remaining: { entries: [{}] },
  } as unknown as ResolveResult);
  expect(resolved).toEqual([
    { label: "2 resolved records · 1 remaining" },
    { label: "a - merging", detail: "info" },
    { label: "b - refused", detail: "error" },
  ]);
});

test("merge sides are whole-file patches, bounded by a limit", () => {
  const view: MergePreview = {
    base: "a\nb\nc\n",
    yours: "ours\nb\nc\n",
    theirs: "a\nb\ntheirs\n",
    result: "ours\nb\ntheirs\n",
  };
  const sides = mergeSidePatches(view, "//d/f.txt", 4096);
  expect(sides.map((side) => side.label)).toEqual(["yours", "theirs", "result"]);
  expect(sides[0]!.patch).toBe(
    "--- //d/f.txt\n+++ //d/f.txt\n@@ -1,3 +1,3 @@\n-a\n+ours\n b\n c\n",
  );
  expect(sides[2]!.patch).toContain(" ours\n b\n-c\n+theirs\n");
  // Every line is kept: the patch has as many lines as the longer text, plus changes.
  const added = mergeSidePatches({ ...view, base: "" }, "f", 4096)[0]!.patch!;
  expect(added).toBe("--- f\n+++ f\n@@ -0,0 +1,3 @@\n+ours\n+b\n+c\n");
  expect(mergeSidePatches({ ...view, base: "", yours: "" }, "f", 4096)[0]!.patch).toBe(
    "--- f\n+++ f\n",
  );
  const large = mergeSidePatches({ ...view, theirs: "x\n".repeat(5000) }, "f", 4096);
  expect(large[1]).toMatchObject({
    label: "theirs",
    summary: expect.stringContaining("Too large"),
  });
  expect(large[1]!.patch).toBeUndefined();
  expect(large[0]!.patch).toBeDefined();
});

test("submittedChangeRange validates eligibility and derives ordered from/to bounds", () => {
  expect(submittedChangeRange([])).toEqual({ eligible: false, reason: "too-few" });
  expect(submittedChangeRange([{ source: { kind: "submitted", change: 10 } }])).toEqual({
    eligible: false,
    reason: "too-few",
  });
  expect(
    submittedChangeRange([
      { source: { kind: "submitted", change: 10 } },
      { source: { kind: "submitted", change: 10 } },
    ]),
  ).toEqual({ eligible: false, reason: "too-few" });
  expect(
    submittedChangeRange([
      { source: { kind: "submitted", change: 10 } },
      { source: { kind: "pending", change: 11 } },
    ]),
  ).toEqual({ eligible: false, reason: "not-submitted" });
  expect(
    submittedChangeRange([
      { source: { kind: "shelved", change: 10 } },
      { source: { kind: "shelved", change: 12 } },
    ]),
  ).toEqual({ eligible: false, reason: "not-submitted" });

  expect(
    submittedChangeRange([
      { source: { kind: "submitted", change: 30 } },
      { source: { kind: "submitted", change: 10 } },
      { source: { kind: "submitted", change: 20 } },
    ]),
  ).toEqual({
    eligible: true,
    from: 10,
    to: 30,
    count: 3,
    source: { kind: "range", from: 10, to: 30 },
  });
});

test("submitTargetForEntry and selectedSubmitTarget map queue entries to submit/resolve targets", () => {
  expect(submitTargetForEntry(undefined)).toEqual({ change: "default", shelf: false });
  expect(submitTargetForEntry({ source: { kind: "pending", change: "default" } })).toEqual({
    change: "default",
    shelf: false,
  });
  expect(submitTargetForEntry({ source: { kind: "pending", change: 42 } })).toEqual({
    change: 42,
    shelf: false,
  });
  expect(submitTargetForEntry({ source: { kind: "shelved", change: 42 } })).toEqual({
    change: 42,
    shelf: true,
  });
  expect(submitTargetForEntry({ source: { kind: "submitted", change: 42 } })).toBeUndefined();

  const pendingEntry = {
    source: { kind: "pending" as const, change: 7 },
    title: "Work",
    owner: "dev",
    client: "ws",
    local: true,
  };
  const shelvedEntry = {
    source: { kind: "shelved" as const, change: 9 },
    title: "Shelf",
    owner: "dev",
    client: "ws",
    local: true,
  };
  const queue = [pendingEntry, shelvedEntry];
  expect(selectedSubmitTarget({ queue, selected: changeKey(pendingEntry) })).toEqual({
    change: 7,
    shelf: false,
  });
  expect(selectedSubmitTarget({ queue, selected: changeKey(shelvedEntry) })).toEqual({
    change: 9,
    shelf: true,
  });
  expect(selectedSubmitTarget({ queue, selected: undefined })).toEqual({
    change: "default",
    shelf: false,
  });
});
