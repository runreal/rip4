// The diff model every review surface reads: a unified patch parsed into hunks
// and lines, change blocks paired for split view and word emphasis, and the
// lookups that place notes, comments and search results on a line. It knows
// nothing about rendering; the terminal and desktop views lay rows out from it.
//
// The split into a parsed model, a row plan and a renderer follows hunk's
// `ui/diff/diffRowModel.ts` and Pierre's DiffModel -> RowSource -> layout
// (MIT and Apache-2.0). The code here is written for
// rip4's patches and copies neither.
import { diffLines, diffWordsWithSpace } from "diff";
import type { LineSide } from "./annotations.ts";
import type { DiffOptions, ReviewSession } from "./session.ts";

export type DiffLineKind = "context" | "add" | "delete" | "marker";
export interface DiffLine {
  readonly kind: DiffLineKind;
  /** The line without its patch sign. A marker is the patch's `\ No newline` text. */
  readonly text: string;
  readonly hunk: number;
  readonly oldLine?: number;
  readonly newLine?: number;
  /** For a deletion or addition in a change block: the line it replaces or is replaced by. */
  readonly pair?: number;
}
export interface DiffHunk {
  readonly header: string;
  readonly oldStart: number;
  readonly newStart: number;
  /** Index of the hunk's first line in `lines`, and one past its last. */
  readonly start: number;
  readonly end: number;
}
export interface ParsedDiff {
  readonly hunks: readonly DiffHunk[];
  readonly lines: readonly DiffLine[];
}

const HEADER = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;
const empty: ParsedDiff = Object.freeze({ hunks: [], lines: [] });

/**
 * Parse one file's unified patch (as `ReviewSession.load` returns it). Within
 * each change block (deletions followed by additions) the i-th deletion is
 * paired with the i-th addition, the convention split views and word
 * emphasis share.
 */
export function parsePatch(patch: string | undefined): ParsedDiff {
  if (!patch) return empty;
  const hunks: DiffHunk[] = [];
  const lines: { -readonly [K in keyof DiffLine]: DiffLine[K] }[] = [];
  let oldLine = 0,
    newLine = 0,
    hunk = -1,
    hunkStart = 0,
    header = "",
    oldStart = 0,
    newStart = 0;
  let deletions: number[] = [],
    additions = 0;
  const closeBlock = () => {
    deletions = [];
    additions = 0;
  };
  const closeHunk = () => {
    if (hunk >= 0) hunks.push({ header, oldStart, newStart, start: hunkStart, end: lines.length });
  };
  for (const raw of patch.split("\n")) {
    const match = HEADER.exec(raw);
    if (match) {
      closeHunk();
      closeBlock();
      hunk++;
      header = raw;
      oldLine = oldStart = Number(match[1]);
      newLine = newStart = Number(match[2]);
      hunkStart = lines.length;
      continue;
    }
    if (hunk < 0) continue;
    const sign = raw[0];
    if (sign === " ") {
      closeBlock();
      lines.push({
        kind: "context",
        text: raw.slice(1),
        hunk,
        oldLine: oldLine++,
        newLine: newLine++,
      });
    } else if (sign === "-") {
      if (additions) closeBlock();
      deletions.push(lines.length);
      lines.push({ kind: "delete", text: raw.slice(1), hunk, oldLine: oldLine++ });
    } else if (sign === "+") {
      const partner = deletions[additions++];
      const at = lines.length;
      lines.push({
        kind: "add",
        text: raw.slice(1),
        hunk,
        newLine: newLine++,
        ...(partner === undefined ? {} : { pair: partner }),
      });
      if (partner !== undefined) lines[partner]!.pair = at;
    } else if (sign === "\\") lines.push({ kind: "marker", text: raw, hunk });
  }
  closeHunk();
  return { hunks, lines };
}

/**
 * Two whole texts compared line by line as one hunk with every line kept, for
 * views that show a complete file rather than a patch (the three-way view of
 * a manual merge). The result pairs and emphasises like a parsed patch.
 */
export function compareTexts(before: string, after: string): ParsedDiff {
  const body: string[] = [];
  let oldCount = 0,
    newCount = 0;
  for (const part of diffLines(before, after)) {
    const lines = part.value.split("\n");
    if (lines.at(-1) === "") lines.pop();
    const sign = part.added ? "+" : part.removed ? "-" : " ";
    for (const line of lines) body.push(sign + line);
    if (!part.added) oldCount += lines.length;
    if (!part.removed) newCount += lines.length;
  }
  if (!body.length) return empty;
  return parsePatch(`@@ -1,${oldCount} +1,${newCount} @@\n${body.join("\n")}`);
}

/**
 * Two whole texts as a unified patch of one hunk with every line kept (the
 * text form of `compareTexts`), for a view that draws patches. Undefined when
 * the comparison ran past `timeout` milliseconds; empty texts give a patch
 * with headers and no hunk.
 */
export function wholeFilePatch(
  before: string,
  after: string,
  name: string,
  timeout = 2000,
): string | undefined {
  const parts = diffLines(before, after, { timeout });
  if (!parts) return undefined;
  const body: string[] = [];
  let oldCount = 0,
    newCount = 0;
  for (const part of parts) {
    const lines = part.value.split("\n");
    if (lines.at(-1) === "") lines.pop();
    const sign = part.added ? "+" : part.removed ? "-" : " ";
    for (const line of lines) body.push(sign + line);
    if (!part.added) oldCount += lines.length;
    if (!part.removed) newCount += lines.length;
  }
  const header = `--- ${name}\n+++ ${name}\n`;
  if (!body.length) return header;
  const start = (count: number) => (count ? 1 : 0);
  return `${header}@@ -${start(oldCount)},${oldCount} +${start(newCount)},${newCount} @@\n${body.join("\n")}\n`;
}

/** Which side and line a diff line stands for: the new side unless it was deleted. */
export function lineTarget(
  line: DiffLine | undefined,
): { side: LineSide; line: number } | undefined {
  if (!line) return undefined;
  if (line.newLine !== undefined) return { side: "new", line: line.newLine };
  if (line.oldLine !== undefined) return { side: "old", line: line.oldLine };
  return undefined;
}

/** The index of the line showing `line` on `side`, or -1 when it is outside the hunks. */
export function lineIndex(diff: ParsedDiff, side: LineSide, line: number): number {
  // Lines are ordered by both old and new numbers, so a binary search finds the hunk.
  const key = side === "old" ? "oldLine" : "newLine";
  let low = 0,
    high = diff.hunks.length - 1,
    found = -1;
  while (low <= high) {
    const mid = (low + high) >>> 1;
    const hunk = diff.hunks[mid]!;
    const start = side === "old" ? hunk.oldStart : hunk.newStart;
    if (start <= line) {
      found = mid;
      low = mid + 1;
    } else high = mid - 1;
  }
  const hunk = diff.hunks[found];
  if (!hunk) return -1;
  for (let i = hunk.start; i < hunk.end; i++) if (diff.lines[i]![key] === line) return i;
  return -1;
}

/**
 * Group items (notes, comments) by the diff line they sit on. `at` gives an
 * item's side and line; an item whose line is outside the hunks is left out
 * and returned in `outside`, so a view can say so.
 */
export function placeOnLines<T>(
  diff: ParsedDiff,
  items: readonly T[],
  at: (item: T) => { side: LineSide; line: number } | undefined,
): { placed: Map<number, T[]>; outside: T[] } {
  const placed = new Map<number, T[]>();
  const outside: T[] = [];
  for (const item of items) {
    const target = at(item);
    if (!target) continue;
    const index = lineIndex(diff, target.side, target.line);
    if (index < 0) outside.push(item);
    else placed.set(index, [...(placed.get(index) ?? []), item]);
  }
  return { placed, outside };
}

export type Range = readonly [start: number, end: number];
const WORD_LIMIT = 400;
/**
 * The changed character ranges of a replaced line pair, for word emphasis.
 * Undefined when the lines share too little for emphasis to help (it would
 * mark everything) or are too long to diff cheaply.
 */
export function wordEmphasis(
  before: string,
  after: string,
): { old: Range[]; new: Range[] } | undefined {
  if (before === after || before.length > WORD_LIMIT || after.length > WORD_LIMIT) return;
  const old: Range[] = [],
    next: Range[] = [];
  let a = 0,
    b = 0,
    common = 0;
  for (const part of diffWordsWithSpace(before, after)) {
    const size = part.value.length;
    if (part.added) {
      next.push([b, b + size]);
      b += size;
    } else if (part.removed) {
      old.push([a, a + size]);
      a += size;
    } else {
      common += size;
      a += size;
      b += size;
    }
  }
  if (common * 3 < Math.max(before.length, after.length)) return;
  return { old, new: next };
}

/** The first line at or after `from` (wrapping) whose text contains `query`, ignoring case. */
export function searchLines(diff: ParsedDiff, query: string, from = 0, wrap = true): number {
  const needle = query.toLowerCase();
  const count = diff.lines.length;
  if (!needle || !count) return -1;
  for (let i = 0; i < (wrap ? count : Math.max(0, count - from)); i++) {
    const at = (from + i) % count;
    const line = diff.lines[at]!;
    if (line.kind !== "marker" && line.text.toLowerCase().includes(needle)) return at;
  }
  return -1;
}

export interface ReviewMatch {
  readonly key: string;
  /** Index into `parsePatch(diff.patch).lines` of the loaded file. */
  readonly line: number;
  readonly text: string;
}
/**
 * Search the displayed diff of every file in the review, starting after line
 * `from.line` of file `from.key` and wrapping round to it. Files load one at a
 * time through the session (with its cache), so a match in the next file is
 * found without loading the rest. Binary, large and summarised files have no
 * lines and are skipped.
 */
export async function findInReview(
  session: ReviewSession,
  query: string,
  from: { key: string | undefined; line: number },
  options: DiffOptions,
  signal: AbortSignal,
  current?: ParsedDiff,
): Promise<ReviewMatch | undefined> {
  const files = session.files;
  if (!query.trim() || !files.length) return;
  const known = files.findIndex((file) => file.identity.key === from.key);
  const start = Math.max(0, known),
    after = known < 0 ? -1 : from.line;
  // Step n (one past the last file) is the starting file again, before the cursor.
  for (let step = 0; step <= files.length; step++) {
    signal.throwIfAborted();
    const key = files[(start + step) % files.length]!.identity.key;
    const diff =
      current && key === from.key
        ? current
        : parsePatch((await session.load(key, signal, options)).patch);
    const index =
      step === 0 ? searchLines(diff, query, after + 1, false) : searchLines(diff, query, 0, false);
    if (index >= 0 && (step < files.length || index <= after))
      return { key, line: index, text: diff.lines[index]!.text };
  }
  return undefined;
}

/**
 * Short labels that tell paths apart: the basename, widened by parent folders
 * only as far as needed to make every label unique.
 */
export function distinctLabels(paths: readonly string[]): string[] {
  const parts = paths.map((path) => path.replace(/^\/\//, "").split("/"));
  const depth = parts.map(() => 1);
  for (let round = 0; round < 64; round++) {
    const labels = parts.map((segments, i) => segments.slice(-depth[i]!).join("/"));
    const seen = new Map<string, number[]>();
    labels.forEach((label, i) => seen.set(label, [...(seen.get(label) ?? []), i]));
    let changed = false;
    for (const group of seen.values()) {
      if (group.length < 2) continue;
      for (const i of group)
        if (depth[i]! < parts[i]!.length) {
          depth[i]!++;
          changed = true;
        }
    }
    if (!changed) return labels;
  }
  return parts.map((segments, i) => segments.slice(-depth[i]!).join("/"));
}
