import { expect, test } from "vite-plus/test";
import { SwarmError, type SwarmComment, type SwarmReview } from "@rip4/swarm";
import type { Anchor } from "@rip4/review";
import { SwarmReviewProvider } from "../src/swarm-provider.ts";

function fake() {
  let review: SwarmReview = {
    id: 4,
    author: "author",
    description: "Fixture",
    changes: [3, 5],
    state: "needsReview",
    participants: {},
    versions: [{ change: 4, pending: true }],
  };
  const comments: SwarmComment[] = [
    {
      id: 1,
      user: "reviewer",
      body: "Verified",
      taskState: "open",
      context: {
        file: "//depot/fixture.ts",
        version: 1,
        leftLine: null,
        rightLine: 2,
        content: ["one", "two"],
      },
    },
    {
      id: 2,
      user: "reviewer",
      body: "Earlier",
      taskState: "comment",
      context: {
        file: "//depot/other.ts",
        version: 1,
        leftLine: 3,
        rightLine: null,
        content: ["older"],
      },
    },
    {
      id: 3,
      user: "other",
      body: "Original reply",
      taskState: "comment",
      context: { comment: 1, version: 1 },
    },
    {
      id: 4,
      user: "other",
      body: "Missing parent",
      taskState: "comment",
      context: { comment: 99 },
    },
  ];
  const votes: [number, number, string][] = [];
  const transitions: [number, string][] = [];
  const appended: { id: number; context: SwarmComment["context"] }[] = [];
  const backend: ConstructorParameters<typeof SwarmReviewProvider>[0] = {
    baseUrl: "https://review.invalid/swarm",
    user: "reviewer",
    async listPage() {
      return { reviews: [review], lastSeen: 4, totalCount: 1, skipped: 0 };
    },
    async get(id) {
      if (id !== review.id) throw new SwarmError("http", "not found", 404);
      return review;
    },
    async comments(id) {
      if (id !== review.id) throw new SwarmError("http", "not found", 404);
      return { comments: [...comments], skipped: 0 };
    },
    async addComment(id, input) {
      expect(id).toBe(review.id);
      const next = {
        id: comments.length + 1,
        user: "reviewer",
        taskState: input.taskState ?? "comment",
        context: input.context ?? {},
        body: input.body,
      };
      comments.push(next);
      appended.push({ id, context: next.context });
      return next;
    },
    async editComment(id, input) {
      const index = comments.findIndex((item) => item.id === id);
      const existing = comments[index]!;
      expect(existing.user).toBe("reviewer");
      const next = {
        ...existing,
        body: input.body ?? existing.body,
        taskState: input.taskState ?? existing.taskState,
      };
      comments[index] = next;
      return next;
    },
    async transition(id, state) {
      transitions.push([id, state]);
      review = { ...review, state };
      return { state, stateLabel: state };
    },
    async vote(id, version, value) {
      votes.push([id, version, value]);
      return { value: value === "up" ? 1 : value === "down" ? -1 : 0, version, isStale: false };
    },
  };
  return { backend, comments, votes, transitions, appended };
}
const anchor: Anchor = {
  kind: "line",
  file: "file-key",
  side: "new",
  start: 2,
  end: 2,
  revision: "@=4",
  fingerprint: "fixture",
  text: ["two"],
  unique: true,
  before: ["one"],
  after: [],
};

test("Swarm review provider namespaces identities, verifies roots and never guesses an inline anchor", async () => {
  const { backend } = fake();
  const provider = new SwarmReviewProvider(backend, {
    identity: "server",
    resolveAnchor: (_id, context) => (context.file === "//depot/fixture.ts" ? anchor : undefined),
  });
  const other = new SwarmReviewProvider(backend, { identity: "other-server" });
  expect(provider.connection).not.toBe(other.connection);
  expect(await provider.list(provider.connection)).toEqual(["4"]);
  expect(await provider.list(other.connection)).toEqual([]);
  expect(await provider.threads(provider.connection, "5")).toEqual([]);
  expect(await provider.state(provider.connection, "5")).toBeUndefined();
  const [verified, outdated, orphan] = await provider.threads(provider.connection, "4");
  expect(verified).toMatchObject({
    anchor,
    messages: [
      { id: "swarm:1", text: "Verified" },
      { id: "swarm:3", text: "Original reply" },
    ],
    resolved: false,
  });
  expect(outdated).toMatchObject({ anchor: { kind: "change" }, outdated: true });
  expect(orphan).toMatchObject({ anchor: { kind: "change" }, outdated: true });
  await expect(
    provider.write(other.connection, "4", { action: "reply", id: "swarm:1", text: "Refuse" }),
  ).rejects.toThrow("another connection");
});

test("Swarm provider edits exact authored messages and tasks and sends only explicit votes and archiving", async () => {
  const { backend, comments, votes, appended, transitions } = fake();
  const provider = new SwarmReviewProvider(backend, {
    votingVersion: () => 1,
    publishAnchor: (review, selection) => {
      expect(review).toBe(4);
      expect(selection).toEqual(anchor);
      return comments[0]!.context;
    },
  });
  const conn = provider.connection;
  await provider.write(conn, "4", {
    action: "add",
    kind: "concern",
    anchor,
    title: "Line",
    text: "Publish",
  });
  expect(appended[0]?.context).toEqual(comments[0]!.context);
  const unverified = new SwarmReviewProvider(backend);
  await expect(
    unverified.write(unverified.connection, "4", {
      action: "add",
      kind: "comment",
      anchor,
      title: "Unverified",
      text: "Reject",
    }),
  ).rejects.toThrow("verified Swarm scope");
  await provider.write(conn, "4", { action: "reply", id: "swarm:1", text: "Reply" });
  expect(appended[1]?.context).toEqual({ comment: 1 });
  await expect(
    provider.write(conn, "4", {
      action: "edit",
      id: "swarm:1",
      message: "swarm:2",
      text: "Cross thread",
    }),
  ).rejects.toThrow();
  await expect(
    provider.write(conn, "4", {
      action: "edit",
      id: "swarm:1",
      message: "swarm:3",
      text: "Another author",
    }),
  ).rejects.toThrow();
  await provider.write(conn, "4", {
    action: "edit",
    id: "swarm:1",
    message: "swarm:1",
    text: "Edited",
  });
  await provider.write(conn, "4", { action: "resolve", id: "swarm:1", resolved: true });
  expect((await provider.threads(conn, "4"))[0]).toMatchObject({
    resolved: true,
    messages: [{ text: "Edited" }, { text: "Original reply" }, { text: "Reply" }],
  });
  await provider.write(conn, "4", { action: "resolve", id: "swarm:1", resolved: false });
  expect(comments[0]?.taskState).toBe("open");
  await expect(
    provider.write(conn, "4", { action: "resolve", id: "swarm:2", resolved: true }),
  ).rejects.toThrow("actionable Swarm task");
  await expect(
    provider.write(conn, "4", { action: "delete", id: "swarm:1", message: "swarm:1" }),
  ).rejects.toThrow("not supported");
  await expect(unverified.vote(unverified.connection, "4", 1)).rejects.toThrow(
    "exact Swarm version",
  );
  await provider.vote(conn, "4", 1);
  await provider.vote(conn, "4", 0);
  expect(votes).toEqual([
    [4, 1, "up"],
    [4, 1, "clear"],
  ]);
  await provider.setState(conn, "4", "closed");
  expect(await provider.state(conn, "4")).toBe("closed");
  await provider.setState(conn, "4", "open");
  expect(await provider.state(conn, "4")).toBe("open");
  expect(transitions).toEqual([
    [4, "archived"],
    [4, "needsReview"],
  ]);
});

test("Swarm provider lists every review past the old 2,000 review limit", async () => {
  const total = 2_450;
  let pages = 0;
  const reviewRow = (id: number): SwarmReview => ({
    id,
    author: "author",
    changes: [],
    description: "",
    state: "needsReview",
    participants: {},
    versions: [],
  });
  const provider = new SwarmReviewProvider({
    baseUrl: "https://review.invalid/swarm",
    user: "reviewer",
    // Swarm pages newest first: `after` is the lowest ID already seen.
    async listPage(filter) {
      pages++;
      const below = filter?.after ?? total + 1;
      const ids = Array.from({ length: Math.min(100, below - 1) }, (_, i) => below - 1 - i);
      return {
        reviews: ids.map(reviewRow),
        lastSeen: ids.at(-1) ?? null,
        totalCount: total,
        skipped: 0,
      };
    },
    get: () => Promise.reject(new Error("unused")),
    comments: () => Promise.reject(new Error("unused")),
    addComment: () => Promise.reject(new Error("unused")),
    editComment: () => Promise.reject(new Error("unused")),
    transition: () => Promise.reject(new Error("unused")),
    vote: () => Promise.reject(new Error("unused")),
  });
  const ids = await provider.list(provider.connection);
  expect(ids).toHaveLength(total);
  expect(new Set(ids).size).toBe(total);
  expect(pages).toBe(25);
});
