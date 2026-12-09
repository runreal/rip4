import { afterEach, expect, test } from "vite-plus/test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { ReviewSession } from "@rip4/review";
import { LocalReviewProvider, ReviewNotes, type NotePane } from "../src/index.ts";

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

test("notes page by the caller's size and return complete inline messages", async () => {
  const dir = await mkdtemp(join(tmpdir(), "rip4-notes-"));
  dirs.push(dir);
  const review = {
    source: { kind: "submitted", change: 5 },
    files: [{ identity: { key: "file-a", path: "//depot/a.ts" } }],
  } as unknown as ReviewSession;
  const pane: NotePane = {
    review,
    reviewFile: "file-a",
    diffs: [],
    client: "one",
    reviewLoading: false,
    paneStale: false,
  };
  const notes = new ReviewNotes(new LocalReviewProvider(join(dir, "annotations.json")), {
    pane: () => pane,
    connection: () => JSON.stringify(["server", "me"]),
    selectReviewFile: async () => {},
  });
  for (let i = 0; i < 10; i++)
    await notes.write({
      action: "add",
      kind: "comment",
      scope: "change",
      text: `change note ${i}`,
    });
  const long = "x".repeat(600);
  await notes.write({ action: "add", kind: "comment", scope: "file", text: long });
  const first = await notes.list({ offset: 0, limit: 8 });
  expect(first.rows).toHaveLength(8);
  expect(first.total).toBe(11);
  const rest = await notes.list({ offset: 8, limit: 8 });
  expect(rest.rows).toHaveLength(3);
  expect((await notes.list()).rows).toHaveLength(11);
  // Before, core cut inline notes to their first message's first 240 characters.
  const inline = (await notes.list({ limit: 0 })).inline;
  expect(inline).toHaveLength(1);
  expect(inline[0]!.messages[0]!.text).toBe(long);
  expect((await notes.list({ limit: 0 })).counts).toEqual({ "file-a": 1 });
});
