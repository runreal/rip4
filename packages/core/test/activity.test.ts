import { expect, test } from "vite-plus/test";
import {
  displayLocalPath,
  progressText,
  submitDetailRows,
  submitReportRows,
  summarizeResolveSync,
  summarizeSubmit,
  withoutLocalPaths,
} from "../src/index.ts";

const root = "/home/someone/ws/dev-main";

test("activity shows a local path relative to the workspace root, never absolute", () => {
  expect(displayLocalPath(`${root}/services/billing/client.ts`, root)).toBe(
    "services/billing/client.ts",
  );
  expect(displayLocalPath(`${root}/services/billing/client.ts`, root + "/")).toBe(
    "services/billing/client.ts",
  );
  // Outside the root (or with no root), only the last part.
  expect(displayLocalPath("/home/someone/other/notes.md", root)).toBe("…/notes.md");
  expect(displayLocalPath(`${root}-copy/a.ts`, root)).toBe("…/a.ts");
  expect(displayLocalPath("/home/someone/x.ts")).toBe("…/x.ts");
  expect(displayLocalPath("C:\\Users\\someone\\ws\\a\\b.ts", "c:\\Users\\someone\\ws")).toBe(
    "a/b.ts",
  );
  // Depot paths and relative names are not local paths.
  expect(displayLocalPath("//depot/services/billing/client.ts", root)).toBe(
    "//depot/services/billing/client.ts",
  );
  expect(displayLocalPath("client.ts", root)).toBe("client.ts");
});

test("progress and notices lose absolute local paths, keep depot paths", () => {
  expect(
    progressText(
      {
        kind: "progress",
        unit: "bytes",
        done: 512,
        total: 2048,
        description: `${root}/services/billing/client.ts`,
        finished: false,
      },
      root,
    ),
  ).toBe("services/billing/client.ts");
  expect(
    progressText({
      kind: "progress",
      unit: "files",
      done: 2,
      description: "/elsewhere/deep/file.bin",
      finished: true,
    }),
  ).toBe("…/file.bin");
  expect(
    withoutLocalPaths(`//depot/a.ts - opened for add (${root}/a.ts) and '/tmp/x/y.txt' kept`, root),
  ).toBe("//depot/a.ts - opened for add (a.ts) and '…/y.txt' kept");
});

test("a submitted change names no issue; a pending one does", () => {
  // The service's issue starts as "unknown" and stays so on success.
  expect(
    summarizeSubmit({
      state: "submitted",
      submitted: 12,
      issue: "unknown",
      output: [],
      cancelled: false,
    }),
  ).toBe("submitted change 12");
  expect(
    summarizeSubmit({
      state: "pending",
      pending: 10,
      issue: "out-of-date",
      output: [],
      cancelled: false,
    }),
  ).toBe("pending change 10 · out-of-date");
  expect(
    summarizeSubmit({ state: "restored", issue: "unknown", output: [], cancelled: false }),
  ).toBe("restored");
});

test("a submit's detail rows leave out the headline and advice the result view shows", () => {
  const outcome = {
    state: "pending" as const,
    pending: 9,
    issue: "out-of-date" as const,
    output: ["//d/c.txt - must resolve #2\nOut of date files must be resolved or reverted."],
    cancelled: false,
  };
  expect(submitDetailRows(outcome)).toEqual([
    { label: "//d/c.txt - must resolve #2", detail: "server" },
    { label: "Out of date files must be resolved or reverted.", detail: "server" },
  ]);
  expect(submitReportRows(outcome).slice(2)).toEqual(submitDetailRows(outcome));
  // Nothing from the server: no detail rows at all (no empty page).
  expect(
    submitDetailRows({
      state: "submitted",
      submitted: 3,
      issue: "unknown",
      output: [],
      cancelled: false,
    }),
  ).toEqual([]);
});

test("sync for resolve counts what the server updated, not the files it was asked for", () => {
  // Observed on 2026.1/3141402: an open file behind head and an up-to-date one.
  expect(
    summarizeResolveSync({
      synced: 0,
      resolve: 1,
      output: [
        "//depot/b/backoff.ts#2 - is opened and not being changed",
        "//depot/b/backoff.ts - must resolve #2 before submitting",
        "//depot/b/client.ts - file(s) up-to-date.",
      ],
    }),
  ).toBe(
    "1 file to resolve · //depot/b/backoff.ts#2 - is opened and not being changed · //depot/b/backoff.ts - must resolve #2 before submitting · //depot/b/client.ts - file(s) up-to-date.",
  );
  expect(summarizeResolveSync({ synced: 2, resolve: 0, output: [] })).toBe("Synced 2 files");
  expect(summarizeResolveSync({ synced: 1, resolve: 2, output: [] })).toBe(
    "Synced 1 file · 2 files to resolve",
  );
  expect(summarizeResolveSync({ synced: 0, resolve: 0, output: ["x - file(s) up-to-date."] })).toBe(
    "Nothing to sync · x - file(s) up-to-date.",
  );
});
