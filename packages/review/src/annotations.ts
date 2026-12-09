import { createHash } from "node:crypto";
import type { FileDiff } from "./index.ts";

export type NoteKind = "comment" | "suggestion" | "concern";
export type LineSide = "old" | "new";
export type NoteScope =
  | { kind: "change" }
  | { kind: "file"; file: string }
  | { kind: "line"; file: string; side: LineSide; start: number; end: number };
export type Anchor =
  | Exclude<NoteScope, { kind: "line" }>
  | (Extract<NoteScope, { kind: "line" }> & {
      revision: string;
      fingerprint: string;
      text: readonly string[];
      unique: boolean;
      before: readonly string[];
      after: readonly string[];
    });
export type Placement = { start: number; end: number } | "outdated" | "unloaded";
export interface NoteMessage {
  id: string;
  text: string;
}
export interface ReviewThread {
  id: string;
  kind: NoteKind;
  anchor: Anchor;
  title: string;
  messages: readonly NoteMessage[];
  resolved: boolean;
}
export type NoteEdit =
  | { action: "add"; kind: NoteKind; anchor: Anchor; title: string; text: string }
  | { action: "reply"; id: string; text: string }
  | { action: "edit"; id: string; message: string; text: string }
  | { action: "delete"; id: string; message: string }
  | { action: "resolve"; id: string; resolved: boolean };

export type ReviewState = "open" | "closed";
export interface ReviewProvider {
  readonly capabilities: { votes: boolean; shared: boolean; threadState: boolean };
  list(connection: string): Promise<readonly string[]>;
  threads(connection: string, change: string): Promise<readonly ReviewThread[]>;
  write(connection: string, change: string, edit: NoteEdit): Promise<void>;
  state(connection: string, change: string): Promise<ReviewState | undefined>;
  setState(connection: string, change: string, state: ReviewState): Promise<void>;
  vote(connection: string, change: string, value: number): Promise<void>;
}

type SideContent = {
  immutable: boolean;
  revision: string;
  fingerprint: () => string;
  lines: () => readonly string[];
};
export type AnchorContent = Partial<Record<LineSide, SideContent>>;
const content = new WeakMap<FileDiff, AnchorContent>();
export function reviewSide(
  revision: string,
  bytes: Uint8Array,
  value: string,
  immutable = false,
): SideContent {
  let hash: string | undefined;
  let cachedLines: string[] | undefined;
  return {
    revision,
    immutable,
    fingerprint: () => (hash ??= createHash("sha256").update(bytes).digest("hex")),
    lines: () => (cachedLines ??= splitLines(value)),
  };
}
export function associateReviewContent(diff: FileDiff, sides: AnchorContent) {
  content.set(diff, sides);
  return diff;
}
const splitLines = (value: string) =>
  value === ""
    ? []
    : value
        .replace(/\r\n/g, "\n")
        .split("\n")
        .slice(0, value.endsWith("\n") ? -1 : undefined);
const context = 2;
export function createAnchor(scope: NoteScope, diff?: FileDiff): Anchor {
  if (scope.kind !== "line") return scope;
  const source = diff && content.get(diff)?.[scope.side];
  if (!source) throw new Error("That side has no annotated text");
  const lines = source.lines();
  const { start, end } = scope;
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start < 1 ||
    end < start ||
    end > lines.length ||
    end - start >= 32
  )
    throw new Error("Select an existing range of 1–32 lines");
  const excerpt = lines.slice(Math.max(0, start - 1 - context), end + context);
  if (excerpt.join("\n").length > 4096)
    throw new Error("Selected lines and context exceed the annotation limit");
  const selected = lines.slice(start - 1, end);
  const unique = !lines.some((_, i) => i !== start - 1 && matches(lines, i, selected));
  return {
    ...scope,
    unique,
    revision: source.revision,
    fingerprint: source.fingerprint(),
    text: lines.slice(start - 1, end),
    before: lines.slice(Math.max(0, start - 1 - context), start - 1),
    after: lines.slice(end, end + context),
  };
}
const matches = (lines: readonly string[], offset: number, expected: readonly string[]) =>
  offset >= 0 &&
  offset + expected.length <= lines.length &&
  expected.every((line, i) => lines[offset + i] === line);
export function locateAnchor(
  anchor: Extract<Anchor, { kind: "line" }>,
  diff?: FileDiff,
): Placement {
  if (!diff) return "unloaded";
  const sides = content.get(diff);
  if (!sides) return "unloaded";
  const source = sides[anchor.side];
  if (!source || source.revision !== anchor.revision) return "outdated";
  const placement = (offset: number) => ({ start: offset + 1, end: offset + anchor.text.length });
  if (source.fingerprint() === anchor.fingerprint) return placement(anchor.start - 1);
  if (source.immutable) return "outdated";
  const lines = source.lines();
  // Every occurrence of the text is a candidate, scored by how many of the
  // stored context lines still adjoin it. A text that matches nowhere next to
  // its context may have existed before beside unrelated code, so a candidate
  // needs at least one adjoining unchanged line; a text that repeated when the
  // note was made (a `}` or a blank line) needs all of its stored context. The
  // best candidate must beat every other one: a tie is ambiguous, not a guess.
  const needed = anchor.unique ? 1 : anchor.before.length + anchor.after.length;
  let best = -1,
    tied = false,
    candidate = 0;
  for (let i = 0; i < lines.length; i++) {
    if (!matches(lines, i, anchor.text)) continue;
    const score = contextScore(lines, i, anchor);
    if (score > best) {
      best = score;
      candidate = i;
      tied = false;
    } else if (score === best) tied = true;
  }
  return best >= Math.max(1, needed) && !tied ? placement(candidate) : "outdated";
}
/** Stored context lines that still adjoin `offset`, nearest first, each side stopping at a change. */
function contextScore(
  lines: readonly string[],
  offset: number,
  anchor: Extract<Anchor, { kind: "line" }>,
) {
  let score = 0;
  for (let i = 1; i <= anchor.before.length; i++, score++)
    if (lines[offset - i] !== anchor.before[anchor.before.length - i]) break;
  const end = offset + anchor.text.length;
  for (let i = 0; i < anchor.after.length; i++, score++)
    if (lines[end + i] !== anchor.after[i]) break;
  return score;
}

/** Swarm expects the exact line and up to four unchanged preceding lines. */
export function sharedLineContext(diff: FileDiff, side: LineSide, line: number) {
  const lines = content.get(diff)?.[side]?.lines();
  if (!lines || line < 1 || line > lines.length) throw new Error("Review line is unavailable");
  const selected = lines.slice(Math.max(0, line - 5), line);
  if (selected.join("\n").length > 4096)
    throw new Error("Selected Swarm context exceeds the limit");
  return selected;
}

/** Read the full line list associated with one side of a loaded diff, when available. */
export function reviewSideLines(diff: FileDiff, side: LineSide): readonly string[] | undefined {
  return content.get(diff)?.[side]?.lines();
}
