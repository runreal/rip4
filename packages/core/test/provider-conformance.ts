import { expect } from "vite-plus/test";
import {
  associateReviewContent,
  createAnchor,
  locateAnchor,
  reviewSide,
  type Anchor,
  type FileDiff,
  type ReviewProvider,
} from "@rip4/review";

interface ProviderFixture {
  /** A remote fixture may already have a review; local notes create one on first write. */
  connection: string;
  otherConnection: string;
  change: string;
  missingChange: string;
  listed: boolean;
  deleteMessages: boolean;
  /** Swarm only supports thread-state transitions on a separately created task. */
  prepareTask?: () => Promise<string>;
  /**
   * File and line anchors the provider can attach a thread to. Each must read
   * back unchanged; with `diff`, a line anchor must also land where it was made.
   */
  anchors: readonly Anchor[];
  diff?: FileDiff;
}

const corpus = associateReviewContent(
  {
    depotFile: "//depot/conformance.ts",
    action: "edit",
    type: "text",
    oldLabel: "#1",
    newLabel: "#2",
    additions: 1,
    deletions: 1,
    binary: false,
  },
  {
    old: reviewSide("#1", Buffer.from("a\n}\nb\n"), "a\n}\nb\n", true),
    new: reviewSide("#2", Buffer.from("a\n}\nc\n}\n"), "a\n}\nc\n}\n"),
  },
);
const local: ProviderFixture = {
  connection: "a",
  otherConnection: "b",
  change: "123",
  missingChange: "124",
  listed: false,
  deleteMessages: true,
  diff: corpus,
  anchors: [
    createAnchor({ kind: "file", file: "conformance-key" }),
    createAnchor({ kind: "line", file: "conformance-key", side: "new", start: 3, end: 4 }, corpus),
    createAnchor({ kind: "line", file: "conformance-key", side: "old", start: 2, end: 2 }, corpus),
  ],
};

/** The same scoped assertions for the local and pinned remote ReviewProvider. */
export async function providerConformance(
  open: () => ReviewProvider,
  expected: ReviewProvider["capabilities"],
  fixture: ProviderFixture = local,
) {
  const { connection, otherConnection, change, missingChange, listed, deleteMessages } = fixture;
  const first = open();
  expect(first.capabilities).toEqual(expected);
  expect(await first.list(connection)).toEqual(listed ? [change] : []);
  expect(await first.threads(connection, change)).toEqual([]);
  await first.write(connection, change, {
    action: "add",
    kind: "concern",
    anchor: { kind: "change" },
    title: "Change",
    text: "First note",
  });
  const reopened = open();
  expect(await reopened.state(connection, change)).toBe("open");
  await reopened.setState(connection, change, "closed");
  expect(await first.state(connection, change)).toBe("closed");
  await first.setState(connection, change, "open");
  expect(await reopened.list(connection)).toEqual([change]);
  expect(await reopened.list(otherConnection)).toEqual([]);
  const saved = (await reopened.threads(connection, change))[0]!;
  expect(saved.messages[0]?.text).toBe("First note");
  expect(await reopened.threads(connection, missingChange)).toEqual([]);
  await reopened.write(connection, change, { action: "reply", id: saved.id, text: "Reply" });
  await first.write(connection, change, {
    action: "edit",
    id: saved.id,
    message: saved.messages[0]!.id,
    text: "Edited",
  });
  const edited = (await open().threads(connection, change)).find(
    (thread) => thread.id === saved.id,
  )!;
  expect(edited.messages.map((msg) => msg.text)).toEqual(["Edited", "Reply"]);
  if (expected.threadState) {
    const task = (await fixture.prepareTask?.()) ?? edited.id;
    await reopened.write(connection, change, { action: "resolve", id: task, resolved: true });
    expect(
      (await first.threads(connection, change)).find((thread) => thread.id === task)?.resolved,
    ).toBe(true);
    await first.write(connection, change, { action: "resolve", id: task, resolved: false });
    expect(
      (await reopened.threads(connection, change)).find((thread) => thread.id === task)?.resolved,
    ).toBe(false);
  }
  if (!expected.votes) await expect(first.vote(connection, change, 1)).rejects.toThrow();
  const removeReply = reopened.write(connection, change, {
    action: "delete",
    id: edited.id,
    message: edited.messages[1]!.id,
  });
  if (!deleteMessages) {
    await expect(removeReply).rejects.toThrow();
    expect(
      (await first.threads(connection, change)).find((thread) => thread.id === edited.id)?.messages,
    ).toHaveLength(2);
  } else {
    await removeReply;
    expect((await reopened.threads(connection, change))[0]?.messages).toHaveLength(1);
    await reopened.write(connection, change, {
      action: "delete",
      id: edited.id,
      message: edited.messages[0]!.id,
    });
    expect(await first.threads(connection, change)).toEqual([]);
  }

  // Anchor round trip: what one instance attaches, another reads back exactly.
  expect(fixture.anchors.some((anchor) => anchor.kind === "line")).toBe(true);
  for (const [i, anchor] of fixture.anchors.entries()) {
    const text = `Anchored ${anchor.kind} ${i}`;
    await first.write(connection, change, {
      action: "add",
      kind: "comment",
      anchor,
      title: "Anchored",
      text,
    });
    const thread = (await open().threads(connection, change)).find(
      (item) => item.messages[0]?.text === text,
    );
    expect(thread?.anchor).toEqual(anchor);
    if (fixture.diff && anchor.kind === "line" && thread?.anchor.kind === "line")
      expect(locateAnchor(thread.anchor, fixture.diff)).toEqual({
        start: anchor.start,
        end: anchor.end,
      });
    if (deleteMessages)
      await reopened.write(connection, change, {
        action: "delete",
        id: thread!.id,
        message: thread!.messages[0]!.id,
      });
  }
  if (deleteMessages) expect(await first.threads(connection, change)).toEqual([]);
}
