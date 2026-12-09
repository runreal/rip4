import type { Anchor, NoteEdit, ReviewProvider, ReviewState, ReviewThread } from "@rip4/review";
import {
  SwarmError,
  type SwarmClient,
  type SwarmComment,
  type SwarmCommentContext,
} from "@rip4/swarm";

export interface SwarmReviewThread extends ReviewThread {
  /** The provider could not prove this vendor context belongs on the displayed side/version. */
  readonly outdated?: boolean;
}
export interface SwarmReviewProviderOptions {
  readonly identity?: string;
  readonly resolveAnchor?: (
    review: number,
    context: SwarmCommentContext,
  ) => Anchor | undefined | Promise<Anchor | undefined>;
  readonly publishAnchor?: (
    review: number,
    anchor: Anchor,
  ) => SwarmCommentContext | undefined | Promise<SwarmCommentContext | undefined>;
  readonly votingVersion?: (review: number) => number | undefined;
}
type ProviderClient = Pick<
  SwarmClient,
  | "baseUrl"
  | "user"
  | "listPage"
  | "get"
  | "comments"
  | "addComment"
  | "editComment"
  | "transition"
  | "vote"
>;
const absent = (error: unknown) => error instanceof SwarmError && error.status === 404;
const key = (id: number) => "swarm:" + id;
function reviewId(value: string): number {
  if (!/^[1-9]\d{0,15}$/.test(value) || !Number.isSafeInteger(Number(value)))
    throw new Error("Invalid Swarm review ID");
  return Number(value);
}
interface Group {
  root: SwarmComment;
  messages: SwarmComment[];
  orphan: boolean;
}
function groupComments(comments: readonly SwarmComment[]): Group[] {
  const source = new Map(comments.map((row) => [row.id, row]));
  if (source.size !== comments.length) throw new Error("Duplicate Swarm comment IDs");
  const groups = new Map<number, Group>();
  for (const row of comments) {
    let root = row,
      orphan = false;
    const seen = new Set([root.id]);
    while (root.context.comment !== undefined) {
      const parent = source.get(root.context.comment);
      if (!parent || seen.has(parent.id)) {
        root = row;
        orphan = true;
        break;
      }
      root = parent;
      seen.add(parent.id);
    }
    const group = groups.get(root.id) ?? { root, messages: [], orphan };
    group.messages.push(row);
    groups.set(root.id, group);
  }
  return [...groups.values()].map((group) => ({
    ...group,
    messages: [
      group.root,
      ...group.messages.filter(({ id }) => id !== group.root.id).sort((a, b) => a.id - b.id),
    ],
  }));
}

function matchingScope(anchor: Anchor, context: SwarmCommentContext): boolean {
  if (!context.file || !context.version || context.comment !== undefined) return false;
  const left = context.leftLine ?? null;
  const right = context.rightLine ?? null;
  if (anchor.kind === "file") return left === null && right === null && !context.content?.length;
  if (anchor.kind !== "line" || anchor.start !== anchor.end || !context.content?.length)
    return false;
  return anchor.side === "old"
    ? left === anchor.start && right === null
    : right === anchor.start && left === null;
}

/** Adapter for Slice 13. It has no authority to infer a file/line or a newer version from display text. */
export class SwarmReviewProvider implements ReviewProvider {
  readonly connection: string;
  readonly capabilities = Object.freeze({ votes: true, shared: true, threadState: true });
  constructor(
    private readonly client: ProviderClient,
    private readonly options: SwarmReviewProviderOptions = {},
  ) {
    this.connection = JSON.stringify([
      "swarm",
      client.baseUrl,
      client.user,
      options.identity ?? "",
    ]);
  }

  private check(connection: string, change: string) {
    if (connection !== this.connection)
      throw new Error("Swarm review belongs to another connection");
    return reviewId(change);
  }

  /**
   * Every review ID visible to this account, paged 100 at a time until Swarm's
   * cursor is exhausted. A cursor that does not move is a protocol error.
   */
  async list(connection: string): Promise<readonly string[]> {
    if (connection !== this.connection) return [];
    const ids = new Set<string>();
    let after: number | undefined;
    for (;;) {
      const result = await this.client.listPage({
        max: 100,
        ...(after !== undefined ? { after } : {}),
      });
      for (const review of result.reviews) ids.add(String(review.id));
      const seen = result.reviews.length + result.skipped;
      if (
        !seen ||
        result.lastSeen === null ||
        (result.totalCount !== null && ids.size + result.skipped >= result.totalCount) ||
        seen < 100
      )
        return [...ids];
      if (after !== undefined && result.lastSeen >= after)
        throw new Error("Swarm reviews did not advance their pagination cursor");
      after = result.lastSeen;
    }
  }

  private async groups(id: number) {
    return groupComments((await this.client.comments(id)).comments);
  }

  async threads(connection: string, change: string): Promise<readonly SwarmReviewThread[]> {
    if (connection !== this.connection) return [];
    const id = reviewId(change);
    let groups: Group[];
    try {
      groups = await this.groups(id);
    } catch (error) {
      if (absent(error)) return [];
      throw error;
    }
    const threads: SwarmReviewThread[] = [];
    for (const { root, messages, orphan } of groups) {
      const file = root.context.file;
      const resolved =
        file && !orphan ? await this.options.resolveAnchor?.(id, root.context) : undefined;
      const verified = resolved && matchingScope(resolved, root.context) ? resolved : undefined;
      threads.push({
        id: key(root.id),
        kind: "comment",
        title: root.user,
        anchor: verified ?? { kind: "change" },
        ...(orphan || (file && !verified) ? { outdated: true } : {}),
        messages: messages.map((row) => ({ id: key(row.id), text: row.body })),
        resolved: root.taskState === "addressed" || root.taskState === "verified",
      });
    }
    return threads;
  }

  async write(connection: string, change: string, edit: NoteEdit): Promise<void> {
    const id = this.check(connection, change);
    if (edit.action === "add") {
      const scope = edit.anchor.kind;
      const context =
        scope === "change" ? undefined : await this.options.publishAnchor?.(id, edit.anchor);
      if (scope !== "change" && (!context || !matchingScope(edit.anchor, context)))
        throw new Error("Cannot publish this attachment without a verified Swarm scope");
      await this.client.addComment(id, { body: edit.text, ...(context ? { context } : {}) });
      return;
    }
    // A caller's vendor ID alone is insufficient: prove it belongs to this review/thread.
    const group = (await this.groups(id)).find((item) => key(item.root.id) === edit.id);
    if (!group) throw new Error("Swarm thread not found in this review");
    if (edit.action === "reply") {
      await this.client.addComment(id, { body: edit.text, context: { comment: group.root.id } });
      return;
    }
    if (edit.action === "delete") throw new Error("Swarm comment deletion is not supported");
    if (edit.action === "edit") {
      const target = group.messages.find((item) => key(item.id) === edit.message);
      if (!target || target.user !== this.client.user)
        throw new Error("Only the author can edit this Swarm comment");
      await this.client.editComment(target.id, { body: edit.text });
      return;
    }
    const state = group.root.taskState;
    if ((state === "addressed" || state === "verified") === edit.resolved && state !== "comment")
      return;
    if (edit.resolved ? state !== "open" : state !== "addressed")
      throw new Error("This is not an actionable Swarm task transition");
    await this.client.editComment(group.root.id, {
      taskState: edit.resolved ? "addressed" : "open",
    });
  }

  async state(connection: string, change: string): Promise<ReviewState | undefined> {
    if (connection !== this.connection) return;
    const id = reviewId(change);
    try {
      const { state } = await this.client.get(id);
      if (state === "needsReview" || state === "needsRevision") return "open";
      if (state === "approved" || state === "rejected" || state === "archived") return "closed";
    } catch (error) {
      if (!absent(error)) throw error;
    }
  }

  async setState(connection: string, change: string, state: ReviewState): Promise<void> {
    const id = this.check(connection, change);
    if (state !== "open" && state !== "closed") throw new Error("Unsupported Swarm provider state");
    // Closing a generic provider review is archive, never approve or submit.
    await this.client.transition(id, state === "open" ? "needsReview" : "archived");
  }

  async vote(connection: string, change: string, value: number): Promise<void> {
    const id = this.check(connection, change);
    if (value !== -1 && value !== 0 && value !== 1) throw new Error("Invalid Swarm vote");
    const version = this.options.votingVersion?.(id);
    if (!version || !Number.isSafeInteger(version) || version < 1)
      throw new Error("Choose the exact Swarm version before voting");
    // The server rejects this operation if the selected version is no longer latest.
    await this.client.vote(id, version, value === 1 ? "up" : value === -1 ? "down" : "clear");
  }
}
