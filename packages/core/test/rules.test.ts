import { expect, test } from "vite-plus/test";
import { join } from "node:path";
import {
  age,
  browserPage,
  changeOperation,
  changeReportRows,
  fileReportRows,
  syncReportRows,
  folderDestination,
  parseNewWorkspace,
  ChangelistRuleError,
  FILE_TYPE_REFUSED,
  revisionAgainstPrevious,
  sameChange,
  siblingDestination,
  summarizeChange,
  summarizeSubmit,
  summarizeSync,
  syncImpact,
  type PendingRow,
} from "../src/index.ts";

const file = { path: "//depot/a.txt", key: "//depot/a.txt" } as never;
const row: PendingRow = {
  change: 7,
  description: "x",
  client: "dev-main",
  user: "dev",
  shelf: true,
};

test("a history row opens that revision against the previous one; #1 opens its add", () => {
  expect(revisionAgainstPrevious(file, { revision: 1, change: 3 })).toEqual({
    source: { kind: "submitted", change: 3 },
    focus: ["//depot/a.txt"],
  });
  expect(revisionAgainstPrevious(file, { revision: 4, change: 9 })).toEqual({
    source: { kind: "revisions", file, before: 3, after: 4 },
  });
  expect(() => revisionAgainstPrevious(file, { revision: 0, change: 3 })).toThrow();
});

test("a rename stays in the file's folder and takes a plain name only", () => {
  const root = join("/w", "root");
  expect(siblingDestination(root, join(root, "src", "a.ts"), "b.ts")).toBe("src/b.ts");
  expect(siblingDestination(root, join(root, "a.ts"), "b.ts")).toBe("b.ts");
  for (const bad of ["", ".", "..", "x/y", "a@1", "a#2", "a%3", "a*", "c:d"])
    expect(() => siblingDestination(root, join(root, "a.ts"), bad)).toThrow(/plain/);
  expect(() => siblingDestination(root, join("/elsewhere", "a.ts"), "b")).toThrow(/outside/);
});

test("changelist actions name one file operation", () => {
  expect(changeOperation("move", row, 9)).toEqual({ kind: "move", target: 9 });
  expect(changeOperation("revert-unchanged", row)).toEqual({
    kind: "revert",
    change: 7,
    unchanged: true,
  });
  expect(changeOperation("unshelve", row)).toEqual({
    kind: "unshelve",
    change: 7,
    target: "default",
  });
  expect(() => changeOperation("shelve", { ...row, change: "default" })).toThrow(
    ChangelistRuleError,
  );
  expect(sameChange(row, { ...row })).toBe(true);
  expect(sameChange(row, { ...row, client: "dev-feature" })).toBe(false);
});

test("a changelist file type change takes a checked Perforce file type", () => {
  expect(changeOperation("type", row, "default", " binary+l ")).toEqual({
    kind: "type",
    type: "binary+l",
  });
  expect(changeOperation("type", { ...row, change: "default" }, "default", "text")).toEqual({
    kind: "type",
    type: "text",
  });
  for (const bad of ["", "  ", "text+", "+x", "bin ary", "text+l+w", "a/b"])
    expect(() => changeOperation("type", row, "default", bad)).toThrow(FILE_TYPE_REFUSED);
  expect(() => changeOperation("type", row)).toThrow(ChangelistRuleError);
});

test("outcome summaries read the typed reports", () => {
  expect(syncImpact("metadata")).toMatch(/-k/);
  expect(summarizeSync({ updated: 2, failed: 0, cancelled: false, attention: [], rows: [] })).toBe(
    "Updated 2 files",
  );
  expect(
    summarizeSync({
      updated: 0,
      failed: 0,
      cancelled: true,
      attention: [],
      rows: [],
      reconcileError: "x",
    }),
  ).toBe("Cancelled; reconciliation incomplete: x");
  expect(summarizeChange({ created: 12, files: [], diagnostics: [], failed: false })).toBe(
    "Created change 12",
  );
  const refused = { severity: 3, generic: 1, text: "can't edit exclusive file" };
  expect(
    summarizeChange({
      files: [{ identity: file, state: "refused", messages: [refused] }],
      diagnostics: [],
      failed: true,
    }),
  ).toBe("Some actions were refused · can't edit exclusive file");
  expect(
    summarizeSubmit({ state: "unknown", issue: "unknown", output: [], cancelled: false }),
  ).toMatch(/No replay was sent/);
});

test("an estimate's age reads in the largest whole unit", () => {
  expect(age(0, 9_999)).toBe("just now");
  expect(age(0, 42_000)).toBe("42s ago");
  expect(age(0, 3 * 60_000 + 5_000)).toBe("3m ago");
  expect(age(0, 2 * 3_600_000)).toBe("2h ago");
  expect(age(10_000, 0)).toBe("just now");
});

test("a new workspace starts from a template or a stream, not both", () => {
  expect(parseNewWorkspace({ template: " dev-main ", stream: "" })).toEqual({
    template: "dev-main",
  });
  expect(parseNewWorkspace({ stream: "//streams/main" })).toEqual({ stream: "//streams/main" });
  expect(parseNewWorkspace({})).toEqual({});
  expect(() => parseNewWorkspace({ template: "a", stream: "//s/m" })).toThrow(/either/);
  expect(() => parseNewWorkspace({ template: "two words" })).toThrow(/workspace name/);
});

test("a browser page filters names and takes the front end's page size", () => {
  const rows = Array.from({ length: 150 }, (_, i) => ({
    key: String(i),
    name: i % 2 ? `odd-${i}.txt` : `Even-${i}.md`,
  }));
  const listing = { view: "workspace", workspace: "w", directory: undefined, rows } as never;
  const even = browserPage(listing, " even ", 64, 64);
  expect(even).toMatchObject({ start: 64, total: 75, next: undefined });
  expect(even.rows).toHaveLength(11);
  expect(browserPage(listing, "", 9_999, 64)).toMatchObject({ start: 128, total: 150 });
  expect(browserPage(listing, "", 0).rows).toHaveLength(150);
});

test("a move into a browsed folder names a workspace-relative destination", () => {
  const dir = (path: string, bytes?: string) => ({ path, key: path, ...(bytes ? { bytes } : {}) });
  expect(folderDestination("ws", dir("//ws"), "a.txt")).toBe("a.txt");
  expect(folderDestination("ws", dir("//ws/src/lib%40v2"), "a.txt")).toBe("src/lib@v2/a.txt");
  expect(() => folderDestination("ws", dir("//other/src"), "a.txt")).toThrow(/active workspace/);
  expect(() => folderDestination("ws", dir("//wsx/src"), "a.txt")).toThrow(/active workspace/);
  expect(() => folderDestination("ws", dir("//ws/src", "ff"), "a.txt")).toThrow(/active/);
  for (const name of ["", "..", "a/b", "x@1", "*.txt", "c:\\d"])
    expect(() => folderDestination("ws", dir("//ws/src"), name)).toThrow(/plain destination/);
});

test("result reports list each file with what happened to it", () => {
  const notice = (text: string, severity: number, path?: string) => ({
    kind: "notice" as const,
    message: { severity, generic: 0, text },
    ...(path ? { path, reason: "clobber" as const } : {}),
  });
  const synced = {
    kind: "file" as const,
    file: { depotFile: "//depot/a.txt", rev: 3, action: "updated" },
  } as never;
  expect(
    syncReportRows({
      updated: 1,
      failed: 1,
      cancelled: false,
      attention: [notice("Can't clobber writable file", 3, "/ws/b.txt"), notice("note", 1)],
      rows: [synced],
      reconciled: { summary: { files: 2, bytes: 9 }, haveSample: 1, openedSample: 0 },
    }),
  ).toEqual([
    { label: "Sync finished · 1 updated · 1 errors" },
    { label: "Reconciled from server: 2 behind head", detail: "1 have and 0 opened (sample)" },
    { label: "/ws/b.txt", detail: "clobber: Can't clobber writable file" },
    { label: "note", detail: "info" },
    { label: "//depot/a.txt#3", detail: "updated" },
  ]);
  const refused = { severity: 3, generic: 0, text: "locked by alice" };
  expect(
    changeReportRows({
      files: [
        { identity: file, state: "refused", messages: [refused] },
        { identity: { path: "//depot/b.txt", key: "b" } as never, state: "applied", messages: [] },
      ],
      diagnostics: [{ severity: 2, generic: 0, text: "one warning" }],
      failed: true,
    }),
  ).toEqual([
    { label: "Perforce refused some changes · 2 files" },
    { label: "one warning", detail: "warning" },
    { label: "//depot/a.txt", detail: "refused · locked by alice" },
    { label: "//depot/b.txt", detail: "applied" },
  ]);
  expect(changeReportRows({ created: 9, files: [], diagnostics: [], failed: false })).toEqual([
    { label: "Created change 9" },
  ]);
  expect(
    fileReportRows({
      rows: [{ file, action: "add", raw: {} }] as never,
      output: ["can't add existing file"],
      failed: true,
    }),
  ).toEqual([
    { label: "Perforce refused all or part of the operation · 1 reported files" },
    { label: "//depot/a.txt", detail: "add" },
    { label: "can't add existing file", detail: "message" },
  ]);
});
