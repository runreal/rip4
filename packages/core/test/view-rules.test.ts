import { expect, test } from "vite-plus/test";
import {
  FOLDER_INTENT_REFUSED,
  folderIntentScan,
  nextContext,
  parseSyncForm,
  reviewHeadingText,
  scanCandidates,
  type FileIdentity,
  type LocalScan,
  type ReviewHeading,
} from "../src/index.ts";

test("expanding context goes 3, 6, 12, 24, whole file, then back to 3", () => {
  const seen: unknown[] = [];
  let context: Parameters<typeof nextContext>[0] = 3;
  for (let i = 0; i < 6; i++) {
    seen.push(context);
    context = nextContext(context);
  }
  expect(seen).toEqual([3, 6, 12, 24, "file", 3]);
  expect(nextContext(40)).toBe("file");
});

test("the review heading names the review, its owner and a title that is not the label", () => {
  const heading: ReviewHeading = {
    label: "Change 7 (submitted)",
    title: "Fix the parser",
    owner: "dev",
    client: "dev-main",
    queued: false,
  };
  expect(reviewHeadingText(heading, undefined)).toBe(
    "Change 7 (submitted) · dev@dev-main · Fix the parser",
  );
  expect(
    reviewHeadingText({ ...heading, title: "change 7 (SUBMITTED)", owner: "" }, undefined),
  ).toBe("Change 7 (submitted)");
  expect(reviewHeadingText(undefined, { owner: "ann", client: "ann-ws" })).toBe("ann@ann-ws");
  expect(reviewHeadingText(undefined, undefined)).toBeUndefined();
});

test("add, edit or delete on a workspace folder is a reconcile of it filtered to that action", () => {
  const directory: FileIdentity = { path: "//d/src", key: "//d/src" };
  for (const kind of ["add", "edit", "delete"] as const)
    expect(folderIntentScan({ kind, change: "default" }, directory)).toEqual({
      mode: "reconcile",
      scope: { kind: "recursive", directory },
      only: kind,
    });
  expect(() => folderIntentScan({ kind: "add", change: "default" }, directory, "depot")).toThrow(
    FOLDER_INTENT_REFUSED,
  );
  for (const intent of [
    { kind: "revert" },
    { kind: "lock" },
    { kind: "move", change: "default", destination: "x" },
  ] as const)
    expect(() => folderIntentScan(intent, directory)).toThrow(FOLDER_INTENT_REFUSED);

  const rows = [{ action: "add" }, { action: "edit" }, { action: "add" }];
  const scan = { rows } as unknown as LocalScan;
  expect(scanCandidates(scan, "add")).toEqual([rows[0], rows[2]] as never);
  expect(scanCandidates(scan)).toEqual(rows as never);
  expect(scanCandidates(undefined, "add")).toEqual([]);
});

test("the sync form reads a folder, a changelist and a mode, refusing anything else", () => {
  expect(parseSyncForm({})).toEqual({ mode: "normal" });
  expect(parseSyncForm({ folder: "  ", revision: "", mode: " " })).toEqual({ mode: "normal" });
  expect(parseSyncForm({ folder: " src/... ", revision: " 42 ", mode: "force" })).toEqual({
    folder: "src/...",
    change: 42,
    mode: "force",
  });
  expect(parseSyncForm({ mode: "metadata" }).mode).toBe("metadata");
  for (const revision of ["-1", "4.2", "@42", "head", "#3"])
    expect(() => parseSyncForm({ revision })).toThrow(
      "Enter a positive submitted changelist number",
    );
  for (const mode of ["Force", "-f", "quick"])
    expect(() => parseSyncForm({ mode })).toThrow("Mode must be normal, force or metadata");
});
