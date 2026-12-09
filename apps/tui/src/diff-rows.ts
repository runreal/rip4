import { widthOf } from "tui";
import {
  analyzeSemanticDiff,
  wordEmphasis,
  type AiFindingSeverity,
  type AiFindingStatus,
  type AiFindingView,
  type DiffLineKind,
  type DiffRange,
  type NoteKind,
  type NoteView,
  type ReviewFile,
  type SemanticChangeKind,
  type SemanticDiffResult,
  type ShellDiff,
} from "@rip4/core";
import { detectSyntaxLang, type SyntaxLang } from "./syntax.ts";

export interface SemanticHeaderMeta {
  readonly symbolName: string;
  readonly badge: string;
  readonly changeKind: SemanticChangeKind;
  readonly structuralOnly: boolean;
  readonly additions: number;
  readonly deletions: number;
}

export interface NoteRowMeta {
  readonly kind: NoteKind;
  readonly resolved: boolean;
  readonly reply?: boolean;
  readonly ai?: {
    readonly id: string;
    readonly severity: AiFindingSeverity;
    readonly status: AiFindingStatus;
    readonly profileLabel: string;
  };
}

/** One row of the unified diff pane: a hunk header, file header, semantic group header, or a patch line. */
export interface DiffRow {
  readonly kind: DiffLineKind | "hunk" | "note" | "file-header" | "semantic-header";
  readonly text: string;
  /** Unsanitised original line text (tabs, CR, and control characters intact) for clipboard copy. */
  readonly rawText?: string;
  readonly oldLine?: number;
  readonly newLine?: number;
  /** For replaced add/delete lines, the index of the paired line in `rows` for lazy word emphasis. */
  readonly pairIndex?: number;
  /** File metadata when `kind === "file-header"`. */
  readonly fileMeta?: FileHeaderMeta;
  /** Semantic group metadata when `kind === "semantic-header"`. */
  readonly semanticMeta?: SemanticHeaderMeta;
  /** Optional semantic annotation badge on changed lines. */
  readonly semanticTag?: string;
  /** Inline review note metadata when `kind === "note"` represents an anchored review thread. */
  readonly noteMeta?: NoteRowMeta;
}

export interface FileHeaderMeta {
  readonly key: string;
  readonly path: string;
  readonly action: string;
  readonly oldLabel: string;
  readonly newLabel: string;
  readonly additions: number;
  readonly deletions: number;
  readonly reviewed: boolean;
  readonly loaded: boolean;
}

/** One side of a split-diff row. */
export interface SplitSide {
  readonly kind: DiffLineKind;
  readonly text: string;
  /** Unsanitised original line text (tabs, CR, and control characters intact) for clipboard copy. */
  readonly rawText?: string;
  readonly line?: number | undefined;
  readonly unifiedIndex: number;
}

/** One row of the side-by-side split diff pane. */
export interface SplitDiffRow {
  readonly kind: "hunk" | "note" | "pair" | "file-header" | "semantic-header";
  readonly text?: string;
  readonly left?: SplitSide;
  readonly right?: SplitSide;
  readonly fileMeta?: FileHeaderMeta;
  readonly semanticMeta?: SemanticHeaderMeta;
  readonly noteMeta?: NoteRowMeta;
}

export interface ContinuousFileSection {
  readonly file: ReviewFile;
  readonly lang: SyntaxLang;
  readonly meta: FileHeaderMeta;
  readonly unifiedStart: number;
  readonly unifiedEnd: number;
  readonly splitStart: number;
  readonly splitEnd: number;
  readonly layout: DiffLayout | undefined;
}

export interface ContinuousDiffLayout extends DiffLayout {
  readonly sections: readonly ContinuousFileSection[];
  readonly fileHeaderIndices: readonly number[];
  readonly splitFileHeaderIndices: readonly number[];
  sectionForRow(rowIndex: number): ContinuousFileSection | undefined;
  sectionForSplitRow(splitIndex: number): ContinuousFileSection | undefined;
}

export interface DiffLayout {
  readonly rows: readonly DiffRow[];
  readonly splitRows: readonly SplitDiffRow[];
  readonly hunkIndices: readonly number[];
  readonly splitHunkIndices: readonly number[];
  readonly numberWidth: number;
  readonly textWidth: number;
  readonly additions: number;
  readonly deletions: number;
  /** Lazily computed inline word-emphasis ranges for a unified row index. */
  emphasisFor(rowIndex: number): readonly DiffRange[] | undefined;
  /** Lazily computed inline word-emphasis ranges for a split row (left + right). */
  splitEmphasisFor(
    splitIndex: number,
  ): { readonly left: readonly DiffRange[]; readonly right: readonly DiffRange[] } | undefined;
}

const cache = new WeakMap<ShellDiff, DiffLayout>();

// oxlint-disable-next-line no-control-regex -- C0 controls except tab and CR, DEL and C1: never drawn raw
const CONTROL = /[\u0000-\u0008\u000a-\u000c\u000e-\u001f\u007f-\u009f]/g;
// oxlint-disable-next-line no-control-regex -- fast test before allocating replacement strings
const NEEDS_SANITIZE = /[\t\r\u0000-\u0008\u000a-\u000c\u000e-\u001f\u007f-\u009f]/;

/**
 * Fast-path sanitizer: returns the original string with zero allocation for
 * clean ASCII/UTF-8 lines (99%+ of source code).
 * Renders tabs as 4 spaces, CR (`\r`) as `␍` (so CRLF/LF differences remain
 * visible), and other control characters as `U+FFFD`.
 */
export function printable(line: string): string {
  if (!NEEDS_SANITIZE.test(line)) return line;
  return line.replace(/\t/g, "    ").replace(/\r/g, "␍").replace(CONTROL, "\ufffd");
}

const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

function buildSplitRows(
  rows: readonly DiffRow[],
  includeSemanticHeaders: boolean,
): { rows: SplitDiffRow[]; hunks: number[] } {
  const out: SplitDiffRow[] = [];
  const hunks: number[] = [];
  let idx = 0;
  const total = rows.length;
  while (idx < total) {
    const row = rows[idx]!;
    if (includeSemanticHeaders && row.kind === "semantic-header") {
      hunks.push(out.length);
      out.push({
        kind: "semantic-header",
        text: row.text,
        ...(row.semanticMeta ? { semanticMeta: row.semanticMeta } : {}),
      });
      idx++;
      continue;
    }
    if (row.kind === "hunk" || row.kind === "note" || row.kind === "marker") {
      if (!includeSemanticHeaders && row.kind === "hunk") hunks.push(out.length);
      out.push({ kind: row.kind === "hunk" ? "hunk" : "note", text: row.text });
      idx++;
      continue;
    }
    if (row.kind === "context") {
      const rawText = row.rawText ?? row.text;
      out.push({
        kind: "pair",
        left: { kind: "context", text: row.text, rawText, line: row.oldLine, unifiedIndex: idx },
        right: { kind: "context", text: row.text, rawText, line: row.newLine, unifiedIndex: idx },
      });
      idx++;
      continue;
    }
    if (row.kind === "delete") {
      const delRows: { row: DiffRow; unifiedIndex: number }[] = [];
      while (idx < total && rows[idx]!.kind === "delete") {
        delRows.push({ row: rows[idx]!, unifiedIndex: idx });
        idx++;
      }
      const delMarker = idx < total && rows[idx]!.kind === "marker" ? rows[idx++] : undefined;
      const addRows: { row: DiffRow; unifiedIndex: number }[] = [];
      while (idx < total && rows[idx]!.kind === "add") {
        addRows.push({ row: rows[idx]!, unifiedIndex: idx });
        idx++;
      }
      const addMarker = idx < total && rows[idx]!.kind === "marker" ? rows[idx++] : undefined;
      const max = delRows.length > addRows.length ? delRows.length : addRows.length;
      for (let p = 0; p < max; p++) {
        const dEntry = p < delRows.length ? delRows[p] : undefined;
        const aEntry = p < addRows.length ? addRows[p] : undefined;
        out.push({
          kind: "pair",
          ...(dEntry
            ? {
                left: {
                  kind: "delete" as const,
                  text: dEntry.row.text,
                  rawText: dEntry.row.rawText ?? dEntry.row.text,
                  line: dEntry.row.oldLine,
                  unifiedIndex: dEntry.unifiedIndex,
                },
              }
            : {}),
          ...(aEntry
            ? {
                right: {
                  kind: "add" as const,
                  text: aEntry.row.text,
                  rawText: aEntry.row.rawText ?? aEntry.row.text,
                  line: aEntry.row.newLine,
                  unifiedIndex: aEntry.unifiedIndex,
                },
              }
            : {}),
        });
      }
      if (delMarker) {
        out.push({ kind: "note", text: delMarker.text });
      }
      if (addMarker && (!delMarker || addMarker.text !== delMarker.text)) {
        out.push({ kind: "note", text: addMarker.text });
      }
      continue;
    }
    if (row.kind === "add") {
      out.push({
        kind: "pair",
        right: {
          kind: "add",
          text: row.text,
          rawText: row.rawText ?? row.text,
          line: row.newLine,
          unifiedIndex: idx,
        },
      });
      idx++;
      continue;
    }
    idx++;
  }
  return { rows: out, hunks };
}

/**
 * Single-pass streaming parser for unified diffs:
 * - Zero `.split("\n")` giant intermediate array
 * - Inline delete/add run pairing for lazy word emphasis (across `\ No newline` markers)
 * - Fast-path `printable()` avoids per-line string allocations on clean code
 * - Preserves unsanitised `rawText` and CR/CRLF differences
 * - Preserves bare empty context lines inside hunks without shifting line numbers
 * - Lazy split layout & lazy `textWidth`
 */
export function diffRows(diff: ShellDiff): DiffLayout {
  const known = cache.get(diff);
  if (known) return known;

  const rows: DiffRow[] = [];
  const hunkIndices: number[] = [];
  let lastLine = 0;
  let additions = 0;
  let deletions = 0;

  const patch = diff.patch;
  if (!patch) {
    rows.push({ kind: "note", text: printable(diff.summary ?? "No text differences to show.") });
  } else {
    let oldLine = 0;
    let newLine = 0;
    let oldRemaining = 0;
    let newRemaining = 0;
    let inHunk = false;
    let patchCrlf = false;
    const delIndices: number[] = [];
    const addIndices: number[] = [];

    const flushPairs = () => {
      if (delIndices.length > 0 && addIndices.length > 0) {
        const pairs = Math.min(delIndices.length, addIndices.length);
        for (let p = 0; p < pairs; p++) {
          const dIdx = delIndices[p]!;
          const aIdx = addIndices[p]!;
          (rows[dIdx] as { pairIndex?: number }).pairIndex = aIdx;
          (rows[aIdx] as { pairIndex?: number }).pairIndex = dIdx;
        }
      }
      delIndices.length = 0;
      addIndices.length = 0;
    };

    const len = patch.length;
    let pos = 0;
    while (pos < len) {
      let nl = patch.indexOf("\n", pos);
      if (nl < 0) nl = len;
      let rawLine = patch.slice(pos, nl);
      pos = nl + 1;

      // "@@" hunk header (64 = '@')
      if (rawLine.length >= 2 && rawLine.charCodeAt(0) === 64 && rawLine.charCodeAt(1) === 64) {
        const hasTrailingCr = rawLine.charCodeAt(rawLine.length - 1) === 13;
        const headerLine = hasTrailingCr ? rawLine.slice(0, -1) : rawLine;
        const m = HUNK_RE.exec(headerLine);
        if (m) {
          flushPairs();
          patchCrlf = hasTrailingCr;
          oldLine = Number(m[1]);
          oldRemaining = m[2] !== undefined ? Number(m[2]) : 1;
          newLine = Number(m[3]);
          newRemaining = m[4] !== undefined ? Number(m[4]) : 1;
          inHunk = true;
          hunkIndices.push(rows.length);
          rows.push({ kind: "hunk", text: printable(headerLine), rawText: headerLine });
          continue;
        }
      }

      if (!inHunk) continue;

      if (patchCrlf && rawLine.length > 0 && rawLine.charCodeAt(rawLine.length - 1) === 13) {
        rawLine = rawLine.slice(0, -1);
      }

      // Bare empty line inside a hunk (some diff producers omit the leading space on blank context lines).
      if (rawLine.length === 0) {
        flushPairs();
        if (oldRemaining > 0 && newRemaining > 0) {
          const curOld = oldLine++;
          const curNew = newLine++;
          oldRemaining--;
          newRemaining--;
          if (curOld > lastLine) lastLine = curOld;
          if (curNew > lastLine) lastLine = curNew;
          rows.push({
            kind: "context",
            text: "",
            rawText: "",
            oldLine: curOld,
            newLine: curNew,
          });
        }
        continue;
      }

      const ch = rawLine.charCodeAt(0);

      if (ch === 43) {
        // '+' add
        const raw = rawLine.slice(1);
        const curNew = newLine++;
        newRemaining--;
        if (curNew > lastLine) lastLine = curNew;
        additions++;
        addIndices.push(rows.length);
        rows.push({ kind: "add", text: printable(raw), rawText: raw, newLine: curNew });
      } else if (ch === 45) {
        // '-' delete
        if (addIndices.length > 0) flushPairs();
        const raw = rawLine.slice(1);
        const curOld = oldLine++;
        oldRemaining--;
        if (curOld > lastLine) lastLine = curOld;
        deletions++;
        delIndices.push(rows.length);
        rows.push({ kind: "delete", text: printable(raw), rawText: raw, oldLine: curOld });
      } else if (ch === 32) {
        // ' ' context
        flushPairs();
        const raw = rawLine.slice(1);
        const curOld = oldLine++;
        const curNew = newLine++;
        oldRemaining--;
        newRemaining--;
        if (curOld > lastLine) lastLine = curOld;
        if (curNew > lastLine) lastLine = curNew;
        rows.push({
          kind: "context",
          text: printable(raw),
          rawText: raw,
          oldLine: curOld,
          newLine: curNew,
        });
      } else if (ch === 92) {
        // '\' No newline at end of file marker — keep delete/add pairing intact across it
        const markerLine =
          rawLine.charCodeAt(rawLine.length - 1) === 13 ? rawLine.slice(0, -1) : rawLine;
        rows.push({ kind: "marker", text: printable(markerLine), rawText: markerLine });
      } else {
        // Header or trailing line outside hunk
        flushPairs();
      }
    }
    flushPairs();

    if (!rows.length) {
      rows.push({ kind: "note", text: printable(diff.summary ?? "The file is unchanged.") });
    }
  }

  let textWidth: number | undefined;
  let splitBuilt: { rows: SplitDiffRow[]; hunks: number[] } | undefined;
  const emphasisCache = new Map<number, readonly DiffRange[] | null>();
  const splitEmphasisCache = new Map<
    number,
    { readonly left: readonly DiffRange[]; readonly right: readonly DiffRange[] } | null
  >();

  function buildSplit(): { rows: SplitDiffRow[]; hunks: number[] } {
    return (splitBuilt ??= buildSplitRows(rows, false));
  }

  const layout: DiffLayout = {
    rows,
    hunkIndices,
    get splitRows() {
      return buildSplit().rows;
    },
    get splitHunkIndices() {
      return buildSplit().hunks;
    },
    numberWidth: Math.max(3, String(lastLine).length),
    additions,
    deletions,
    get textWidth() {
      return (textWidth ??= rows.reduce(
        (max, row) =>
          row.kind === "hunk" || row.kind === "note" || row.kind === "marker"
            ? max
            : Math.max(max, widthOf(row.text)),
        0,
      ));
    },
    emphasisFor(rowIndex: number) {
      if (emphasisCache.has(rowIndex)) return emphasisCache.get(rowIndex) ?? undefined;
      const row = rows[rowIndex];
      if (!row || row.pairIndex === undefined) {
        emphasisCache.set(rowIndex, null);
        return undefined;
      }
      const pair = rows[row.pairIndex];
      if (!pair) {
        emphasisCache.set(rowIndex, null);
        return undefined;
      }
      const oldText = row.kind === "delete" ? row.text : pair.text;
      const newText = row.kind === "add" ? row.text : pair.text;
      if (oldText.length + newText.length > 1024) {
        emphasisCache.set(rowIndex, null);
        emphasisCache.set(row.pairIndex, null);
        return undefined;
      }
      const emp = wordEmphasis(oldText, newText);
      const delIdx = row.kind === "delete" ? rowIndex : row.pairIndex;
      const addIdx = row.kind === "add" ? rowIndex : row.pairIndex;
      emphasisCache.set(delIdx, emp?.old.length ? emp.old : null);
      emphasisCache.set(addIdx, emp?.new.length ? emp.new : null);
      return emphasisCache.get(rowIndex) ?? undefined;
    },
    splitEmphasisFor(splitIndex: number) {
      if (splitEmphasisCache.has(splitIndex))
        return splitEmphasisCache.get(splitIndex) ?? undefined;
      const sRow = buildSplit().rows[splitIndex];
      if (
        !sRow ||
        sRow.kind !== "pair" ||
        !sRow.left ||
        !sRow.right ||
        sRow.left.kind !== "delete" ||
        sRow.right.kind !== "add"
      ) {
        splitEmphasisCache.set(splitIndex, null);
        return undefined;
      }
      if (sRow.left.text.length + sRow.right.text.length > 1024) {
        splitEmphasisCache.set(splitIndex, null);
        return undefined;
      }
      const emp = wordEmphasis(sRow.left.text, sRow.right.text);
      const value =
        emp && (emp.old.length || emp.new.length) ? { left: emp.old, right: emp.new } : null;
      splitEmphasisCache.set(splitIndex, value);
      return value ?? undefined;
    },
  };
  cache.set(diff, layout);
  return layout;
}

export interface SemanticDiffLayout extends DiffLayout {
  readonly semantic: SemanticDiffResult;
}

const MAX_SEMANTIC_CACHE_ENTRIES = 64;
const semanticRefCache = new WeakMap<ShellDiff, Map<string, SemanticDiffLayout>>();
const semanticContentCache = new Map<string, SemanticDiffLayout>();

/** Clear the content-keyed semantic diff cache (useful in tests/benchmarks). */
export function clearSemanticDiffCache(): void {
  semanticContentCache.clear();
}

function cacheSemanticLayout(
  diff: ShellDiff,
  resolvedPath: string,
  contentKey: string,
  layout: SemanticDiffLayout,
): void {
  let byPath = semanticRefCache.get(diff);
  if (!byPath) {
    byPath = new Map();
    semanticRefCache.set(diff, byPath);
  }
  byPath.set(resolvedPath, layout);

  if (semanticContentCache.has(contentKey)) {
    semanticContentCache.delete(contentKey);
  } else if (semanticContentCache.size >= MAX_SEMANTIC_CACHE_ENTRIES) {
    const oldest = semanticContentCache.keys().next().value;
    if (oldest !== undefined) semanticContentCache.delete(oldest);
  }
  semanticContentCache.set(contentKey, layout);
}

/**
 * Build a structural/symbol-aware diff layout backed by `@rip4/review`'s
 * `analyzeSemanticDiff`. Memoized by both `ShellDiff` object identity and
 * `(filePath, patch)` content so repeated draws and reloads with unchanged
 * content never re-run semantic analysis. Falls back with zero extra row
 * allocations to standard `diffRows(diff)` for unsupported languages or
 * oversized files.
 */
export function semanticDiffRows(diff: ShellDiff, filePath?: string): SemanticDiffLayout {
  const resolvedPath = filePath ?? diff.depotFile ?? "";
  const refKnown = semanticRefCache.get(diff)?.get(resolvedPath);
  if (refKnown) return refKnown;

  const contentKey = `${resolvedPath}\0${diff.patch ?? ""}\0${diff.patch ? "" : (diff.summary ?? "")}`;
  const contentKnown = semanticContentCache.get(contentKey);
  if (contentKnown) {
    cacheSemanticLayout(diff, resolvedPath, contentKey, contentKnown);
    return contentKnown;
  }

  const semantic = analyzeSemanticDiff(diff.patch, resolvedPath);
  if (!semantic.supported) {
    const plain = diffRows(diff);
    const fallback: SemanticDiffLayout = Object.create(plain, {
      semantic: { value: semantic, enumerable: true },
    });
    cacheSemanticLayout(diff, resolvedPath, contentKey, fallback);
    return fallback;
  }

  const rows: DiffRow[] = [];
  const hunkIndices: number[] = [];
  let lastLine = 0;
  let additions = 0;
  let deletions = 0;

  const s = semantic.summary;
  const summaryParts = [
    s.logicEdits > 0 ? `${s.logicEdits} logic` : "",
    s.added > 0 ? `${s.added} added` : "",
    s.deleted > 0 ? `${s.deleted} deleted` : "",
    s.moved > 0 ? `${s.moved} moved` : "",
    s.movedEdited > 0 ? `${s.movedEdited} moved+edited` : "",
    s.renamed > 0 ? `${s.renamed} renamed` : "",
    s.reformatted > 0 ? `${s.reformatted} reformatted` : "",
  ].filter(Boolean);
  rows.push({
    kind: "note",
    text: `Semantic (${semantic.language}): ${summaryParts.length ? summaryParts.join(" · ") : "no changes"}`,
  });

  const parsed = semantic.parsed;
  for (const group of semantic.groups) {
    hunkIndices.push(rows.length);
    rows.push({
      kind: "semantic-header",
      text: `${group.symbolName} [${group.badge}]`,
      semanticMeta: {
        symbolName: group.symbolName,
        badge: group.badge,
        changeKind: group.changeKind,
        structuralOnly: group.structuralOnly,
        additions: group.additions,
        deletions: group.deletions,
      },
    });
    for (const hi of group.hunkIndices) {
      const hunk = parsed.hunks[hi]!;
      rows.push({ kind: "hunk", text: printable(hunk.header), rawText: hunk.header });
      const baseIndex = rows.length;
      const lineToRow = new Map<number, number>();
      for (let li = hunk.start; li < hunk.end; li++) {
        const line = parsed.lines[li]!;
        if (line.oldLine && line.oldLine > lastLine) lastLine = line.oldLine;
        if (line.newLine && line.newLine > lastLine) lastLine = line.newLine;
        if (line.kind === "add") additions++;
        else if (line.kind === "delete") deletions++;
        const ann = semantic.lineAnnotations.get(li);
        lineToRow.set(li, rows.length);
        rows.push({
          kind: line.kind,
          text: printable(line.text),
          rawText: line.text,
          ...(line.oldLine !== undefined ? { oldLine: line.oldLine } : {}),
          ...(line.newLine !== undefined ? { newLine: line.newLine } : {}),
          ...(ann ? { semanticTag: ann.label } : {}),
        });
      }
      for (let li = hunk.start; li < hunk.end; li++) {
        const pair = parsed.lines[li]!.pair;
        if (pair !== undefined) {
          const rA = lineToRow.get(li);
          const rB = lineToRow.get(pair);
          if (rA !== undefined && rB !== undefined && rA >= baseIndex && rB >= baseIndex) {
            (rows[rA] as { pairIndex?: number }).pairIndex = rB;
          }
        }
      }
    }
  }

  let textWidth: number | undefined;
  let splitBuilt: { rows: SplitDiffRow[]; hunks: number[] } | undefined;
  const emphasisCache = new Map<number, readonly DiffRange[] | null>();
  const splitEmphasisCache = new Map<
    number,
    { readonly left: readonly DiffRange[]; readonly right: readonly DiffRange[] } | null
  >();

  function buildSplit(): { rows: SplitDiffRow[]; hunks: number[] } {
    return (splitBuilt ??= buildSplitRows(rows, true));
  }

  const layout: SemanticDiffLayout = {
    semantic,
    rows,
    hunkIndices,
    get splitRows() {
      return buildSplit().rows;
    },
    get splitHunkIndices() {
      return buildSplit().hunks;
    },
    numberWidth: Math.max(3, String(lastLine).length),
    additions,
    deletions,
    get textWidth() {
      return (textWidth ??= rows.reduce(
        (max, row) =>
          row.kind === "hunk" ||
          row.kind === "note" ||
          row.kind === "marker" ||
          row.kind === "semantic-header"
            ? max
            : Math.max(max, widthOf(row.text)),
        0,
      ));
    },
    emphasisFor(rowIndex: number) {
      if (emphasisCache.has(rowIndex)) return emphasisCache.get(rowIndex) ?? undefined;
      const row = rows[rowIndex];
      if (!row || row.pairIndex === undefined) {
        emphasisCache.set(rowIndex, null);
        return undefined;
      }
      const pair = rows[row.pairIndex];
      if (!pair) {
        emphasisCache.set(rowIndex, null);
        return undefined;
      }
      const oldText = row.kind === "delete" ? row.text : pair.text;
      const newText = row.kind === "add" ? row.text : pair.text;
      if (oldText.length + newText.length > 1024) {
        emphasisCache.set(rowIndex, null);
        emphasisCache.set(row.pairIndex, null);
        return undefined;
      }
      const emp = wordEmphasis(oldText, newText);
      const delIdx = row.kind === "delete" ? rowIndex : row.pairIndex;
      const addIdx = row.kind === "add" ? rowIndex : row.pairIndex;
      emphasisCache.set(delIdx, emp?.old.length ? emp.old : null);
      emphasisCache.set(addIdx, emp?.new.length ? emp.new : null);
      return emphasisCache.get(rowIndex) ?? undefined;
    },
    splitEmphasisFor(splitIndex: number) {
      if (splitEmphasisCache.has(splitIndex))
        return splitEmphasisCache.get(splitIndex) ?? undefined;
      const sRow = buildSplit().rows[splitIndex];
      if (
        !sRow ||
        sRow.kind !== "pair" ||
        !sRow.left ||
        !sRow.right ||
        sRow.left.kind !== "delete" ||
        sRow.right.kind !== "add"
      ) {
        splitEmphasisCache.set(splitIndex, null);
        return undefined;
      }
      if (sRow.left.text.length + sRow.right.text.length > 1024) {
        splitEmphasisCache.set(splitIndex, null);
        return undefined;
      }
      const emp = wordEmphasis(sRow.left.text, sRow.right.text);
      const value =
        emp && (emp.old.length || emp.new.length) ? { left: emp.old, right: emp.new } : null;
      splitEmphasisCache.set(splitIndex, value);
      return value ?? undefined;
    },
  };
  cacheSemanticLayout(diff, resolvedPath, contentKey, layout);
  return layout;
}

/** O(log H) binary search for the next or previous hunk index relative to `current`. */
export function nextHunkIndex(
  hunks: readonly number[],
  current: number,
  direction: 1 | -1,
): number | undefined {
  if (!hunks.length) return undefined;
  let lo = 0;
  let hi = hunks.length - 1;
  if (direction === 1) {
    let ans = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (hunks[mid]! > current) {
        ans = hunks[mid]!;
        hi = mid - 1;
      } else {
        lo = mid + 1;
      }
    }
    return ans >= 0 ? ans : hunks[0];
  } else {
    let ans = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (hunks[mid]! < current) {
        ans = hunks[mid]!;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return ans >= 0 ? ans : hunks[hunks.length - 1];
  }
}

function findSectionByStart(
  sections: readonly ContinuousFileSection[],
  index: number,
  useSplit: boolean,
): ContinuousFileSection | undefined {
  if (!sections.length) return undefined;
  let lo = 0;
  let hi = sections.length - 1;
  let best = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const start = useSplit ? sections[mid]!.splitStart : sections[mid]!.unifiedStart;
    if (start <= index) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return sections[best];
}

/**
 * Build a multi-file continuous diff stream across all visible files in a CL.
 * Delegates row parsing and word-emphasis lazily to each file's cached `DiffLayout`.
 */
export function continuousDiffRows(opts: {
  readonly files: readonly ReviewFile[];
  readonly reviewDiffs: Readonly<Record<string, ShellDiff>>;
  readonly reviewCounts: Readonly<Record<string, { additions: number; deletions: number }>>;
  readonly reviewed: ReadonlySet<string>;
  readonly reviewMarkKey: (key: string) => string;
}): ContinuousDiffLayout {
  const { files, reviewDiffs, reviewCounts, reviewed, reviewMarkKey } = opts;
  const rows: DiffRow[] = [];
  const hunkIndices: number[] = [];
  const fileHeaderIndices: number[] = [];
  const sections: {
    file: ReviewFile;
    lang: SyntaxLang;
    meta: FileHeaderMeta;
    unifiedStart: number;
    unifiedEnd: number;
    splitStart: number;
    splitEnd: number;
    layout: DiffLayout | undefined;
  }[] = [];

  let numberWidth = 3;
  let additions = 0;
  let deletions = 0;

  for (const file of files) {
    const key = file.identity.key;
    const diff = reviewDiffs[key];
    const layout = diff ? diffRows(diff) : undefined;
    const counts = reviewCounts[key];
    const fileAdds = layout ? layout.additions : (counts?.additions ?? 0);
    const fileDels = layout ? layout.deletions : (counts?.deletions ?? 0);
    additions += fileAdds;
    deletions += fileDels;
    if (layout && layout.numberWidth > numberWidth) {
      numberWidth = layout.numberWidth;
    }

    const meta: FileHeaderMeta = {
      key,
      path: file.identity.path,
      action: file.action,
      oldLabel: file.oldLabel,
      newLabel: file.newLabel,
      additions: fileAdds,
      deletions: fileDels,
      reviewed: reviewed.has(reviewMarkKey(key)),
      loaded: !!layout,
    };

    const unifiedStart = rows.length;
    fileHeaderIndices.push(unifiedStart);
    rows.push({ kind: "file-header", text: file.identity.path, fileMeta: meta });

    if (layout) {
      const base = rows.length;
      for (const h of layout.hunkIndices) hunkIndices.push(base + h);
      for (const r of layout.rows) rows.push(r);
    } else {
      rows.push({ kind: "note", text: "Diff not loaded yet — press Enter to load this file." });
    }

    sections.push({
      file,
      lang: detectSyntaxLang(file.identity.path),
      meta,
      unifiedStart,
      unifiedEnd: rows.length - 1,
      splitStart: 0,
      splitEnd: 0,
      layout,
    });
  }

  let splitBuilt: { rows: SplitDiffRow[]; hunks: number[]; headers: number[] } | undefined;
  let textWidth: number | undefined;

  function buildSplit() {
    if (splitBuilt) return splitBuilt;
    const out: SplitDiffRow[] = [];
    const hunks: number[] = [];
    const headers: number[] = [];
    for (const sec of sections) {
      sec.splitStart = out.length;
      headers.push(sec.splitStart);
      out.push({ kind: "file-header", text: sec.meta.path, fileMeta: sec.meta });
      if (sec.layout) {
        const base = out.length;
        for (const h of sec.layout.splitHunkIndices) hunks.push(base + h);
        for (const r of sec.layout.splitRows) out.push(r);
      } else {
        out.push({ kind: "note", text: "Diff not loaded yet — press Enter to load this file." });
      }
      sec.splitEnd = out.length - 1;
    }
    splitBuilt = { rows: out, hunks, headers };
    return splitBuilt;
  }

  return {
    rows,
    hunkIndices,
    sections,
    fileHeaderIndices,
    get splitRows() {
      return buildSplit().rows;
    },
    get splitHunkIndices() {
      return buildSplit().hunks;
    },
    get splitFileHeaderIndices() {
      return buildSplit().headers;
    },
    numberWidth,
    additions,
    deletions,
    get textWidth() {
      return (textWidth ??= sections.reduce(
        (max, sec) => (sec.layout ? Math.max(max, sec.layout.textWidth) : max),
        0,
      ));
    },
    emphasisFor(rowIndex: number) {
      const sec = findSectionByStart(sections, rowIndex, false);
      if (!sec?.layout) return undefined;
      const local = rowIndex - (sec.unifiedStart + 1);
      if (local < 0) return undefined;
      return sec.layout.emphasisFor(local);
    },
    splitEmphasisFor(splitIndex: number) {
      buildSplit();
      const sec = findSectionByStart(sections, splitIndex, true);
      if (!sec?.layout) return undefined;
      const local = splitIndex - (sec.splitStart + 1);
      if (local < 0) return undefined;
      return sec.layout.splitEmphasisFor(local);
    },
    sectionForRow(rowIndex: number) {
      return findSectionByStart(sections, rowIndex, false);
    },
    sectionForSplitRow(splitIndex: number) {
      buildSplit();
      return findSectionByStart(sections, splitIndex, true);
    },
  };
}

export type ParsedNoteScope =
  | { readonly scope: "change" }
  | { readonly scope: "file" }
  | {
      readonly scope: "line";
      readonly side: "old" | "new";
      readonly start: number;
      readonly end: number;
    };

/**
 * Parse a user-typed note scope: `"change"`, `"file"`, `"old 4"`, `"old 4-6"`,
 * `"new 10"`, or `"new 10-12"`. Throws a concise validation message on invalid input.
 */
export function parseNoteScopeInput(raw: string): ParsedNoteScope {
  const value = raw.trim().toLowerCase();
  if (value === "change") return { scope: "change" };
  if (value === "file") return { scope: "file" };
  const match = /^(old|new)\s+(\d+)(?:\s*[-–]\s*(\d+))?$/.exec(value);
  if (!match) {
    throw new Error('Scope must be "change", "file", "old N[-M]", or "new N[-M]"');
  }
  const side = match[1] as "old" | "new";
  const a = Number(match[2]);
  const b = match[3] ? Number(match[3]) : a;
  if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b) || a < 1 || b < 1) {
    throw new Error("Line numbers must be positive integers");
  }
  return { scope: "line", side, start: Math.min(a, b), end: Math.max(a, b) };
}

function formatNoteRows(note: NoteView): { text: string; meta: NoteRowMeta }[] {
  const icon = note.resolved
    ? "✓"
    : note.kind === "concern"
      ? "⚠"
      : note.kind === "suggestion"
        ? "✦"
        : "💬";
  const status = note.resolved ? " (resolved)" : "";
  const loc =
    note.scope === "file"
      ? "file"
      : note.placement === "outdated"
        ? `${note.side ?? "new"} (outdated)`
        : note.placement && typeof note.placement === "object"
          ? `${note.side ?? "new"} L${note.placement.start}${note.placement.end !== note.placement.start ? `-${note.placement.end}` : ""}`
          : (note.side ?? "line");
  const out: { text: string; meta: NoteRowMeta }[] = [];
  const first = note.messages[0];
  const firstLines = (first?.text ?? "").split("\n");
  out.push({
    text: `${icon} [${note.kind}] ${loc}${status}: ${printable(firstLines[0] ?? "")}`,
    meta: { kind: note.kind, resolved: note.resolved },
  });
  for (let i = 1; i < firstLines.length; i++) {
    out.push({
      text: `    ${printable(firstLines[i]!)}`,
      meta: { kind: note.kind, resolved: note.resolved, reply: true },
    });
  }
  for (let m = 1; m < note.messages.length; m++) {
    const replyLines = note.messages[m]!.text.split("\n");
    out.push({
      text: `  ↳ ${printable(replyLines[0] ?? "")}`,
      meta: { kind: note.kind, resolved: note.resolved, reply: true },
    });
    for (let i = 1; i < replyLines.length; i++) {
      out.push({
        text: `    ${printable(replyLines[i]!)}`,
        meta: { kind: note.kind, resolved: note.resolved, reply: true },
      });
    }
  }
  return out;
}

function formatAiFindingRows(finding: AiFindingView): { text: string; meta: NoteRowMeta }[] {
  const sevLabel = finding.severity === "pre_existing" ? "pre-existing" : finding.severity;
  const icon =
    finding.status === "accepted"
      ? "✓"
      : finding.status === "dismissed"
        ? "×"
        : finding.severity === "important"
          ? "◆"
          : finding.severity === "nit"
            ? "◇"
            : "◌";
  const statusSuffix =
    finding.status === "accepted"
      ? " (accepted)"
      : finding.status === "dismissed"
        ? " (dismissed)"
        : "";
  const loc =
    finding.scope === "file"
      ? "file"
      : finding.placement === "outdated"
        ? `${finding.side ?? "new"} (outdated)`
        : finding.placement && typeof finding.placement === "object"
          ? `${finding.side ?? "new"} L${finding.placement.start}${finding.placement.end !== finding.placement.start ? `-${finding.placement.end}` : ""}`
          : (finding.side ?? "line");
  const aiMeta: NonNullable<NoteRowMeta["ai"]> = {
    id: finding.id,
    severity: finding.severity,
    status: finding.status,
    profileLabel: finding.profileLabel,
  };
  const out: { text: string; meta: NoteRowMeta }[] = [
    {
      text: `${icon} [AI · ${sevLabel}] ${loc}${statusSuffix}: ${printable(finding.title)}`,
      meta: { kind: finding.kind, resolved: finding.status === "dismissed", ai: aiMeta },
    },
  ];
  const bodyLines = finding.body.trim().split("\n").filter(Boolean);
  const showBody = bodyLines.length > 0 && finding.body.trim() !== finding.title.trim();
  if (showBody) {
    const maxBodyLines = 3;
    for (let i = 0; i < Math.min(bodyLines.length, maxBodyLines); i++) {
      const suffix = i === maxBodyLines - 1 && bodyLines.length > maxBodyLines ? " …" : "";
      out.push({
        text: `    ${printable(bodyLines[i]!)}${suffix}`,
        meta: {
          kind: finding.kind,
          resolved: finding.status === "dismissed",
          reply: true,
          ai: aiMeta,
        },
      });
    }
  }
  if (finding.suggestedCode) {
    out.push({
      text: "    ↳ [Suggested fix available — Shift+A to inspect / Shift+Y to copy for agent]",
      meta: {
        kind: finding.kind,
        resolved: finding.status === "dismissed",
        reply: true,
        ai: aiMeta,
      },
    });
  }
  return out;
}

type InlineAnnotationItem =
  | { readonly kind: "note"; readonly note: NoteView }
  | { readonly kind: "ai"; readonly finding: AiFindingView };

/**
 * Splice inline review notes onto a `DiffLayout` for both unified and split views.
 * Zero-cost fast path: returns `layout` untouched when `notes` is empty.
 */
export function withInlineNotes(layout: DiffLayout, notes: readonly NoteView[]): DiffLayout {
  return withInlineAnnotations(layout, notes, []);
}

/**
 * Splice both manual review notes and undismissed AI findings onto a `DiffLayout`
 * for unified and split views. Zero-cost fast path when both lists are empty.
 */
export function withInlineAnnotations(
  layout: DiffLayout,
  notes: readonly NoteView[],
  aiFindings: readonly AiFindingView[],
  options: { readonly includeDismissed?: boolean } = {},
): DiffLayout {
  const visibleAi = options.includeDismissed
    ? aiFindings
    : aiFindings.filter((f) => f.status !== "dismissed");
  if (!notes.length && !visibleAi.length) return layout;

  const topItems: InlineAnnotationItem[] = [];
  const byUnifiedAnchor = new Map<number, InlineAnnotationItem[]>();
  const bySplitAnchor = new Map<number, InlineAnnotationItem[]>();

  const findUnifiedAnchor = (side: "old" | "new", start: number, end: number): number => {
    let fallback = -1;
    for (let i = 0; i < layout.rows.length; i++) {
      const r = layout.rows[i]!;
      const line = side === "old" ? r.oldLine : r.newLine;
      if (line === end) return i;
      if (line === start) fallback = i;
    }
    return fallback;
  };

  const findSplitAnchor = (side: "old" | "new", start: number, end: number): number => {
    let fallback = -1;
    for (let i = 0; i < layout.splitRows.length; i++) {
      const r = layout.splitRows[i]!;
      const cell = side === "old" ? r.left : r.right;
      if (cell?.line === end) return i;
      if (cell?.line === start) fallback = i;
    }
    return fallback;
  };

  const placeItem = (
    item: InlineAnnotationItem,
    scope: "change" | "file" | "line",
    side: "old" | "new" | undefined,
    placement: NoteView["placement"],
  ) => {
    if (scope !== "line" || !placement || typeof placement !== "object") {
      topItems.push(item);
      return;
    }
    const s = side ?? "new";
    const uIdx = findUnifiedAnchor(s, placement.start, placement.end);
    if (uIdx < 0) {
      topItems.push(item);
    } else {
      (
        byUnifiedAnchor.get(uIdx) ?? (byUnifiedAnchor.set(uIdx, []), byUnifiedAnchor.get(uIdx)!)
      ).push(item);
      const sIdx = findSplitAnchor(s, placement.start, placement.end);
      if (sIdx >= 0) {
        (bySplitAnchor.get(sIdx) ?? (bySplitAnchor.set(sIdx, []), bySplitAnchor.get(sIdx)!)).push(
          item,
        );
      }
    }
  };

  for (const note of notes) {
    placeItem({ kind: "note", note }, note.scope, note.side, note.placement);
  }
  for (const finding of visibleAi) {
    placeItem({ kind: "ai", finding }, finding.scope, finding.side, finding.placement);
  }

  const formatItem = (item: InlineAnnotationItem) =>
    item.kind === "note" ? formatNoteRows(item.note) : formatAiFindingRows(item.finding);

  const rows: DiffRow[] = [];
  const unifiedOrigIndex: number[] = [];
  const hunkIndices: number[] = [];
  let textWidth = layout.textWidth;

  const pushItemUnified = (item: InlineAnnotationItem) => {
    for (const line of formatItem(item)) {
      textWidth = Math.max(textWidth, widthOf(line.text));
      rows.push({ kind: "note", text: line.text, noteMeta: line.meta });
      unifiedOrigIndex.push(-1);
    }
  };

  for (const item of topItems) pushItemUnified(item);
  for (let i = 0; i < layout.rows.length; i++) {
    const r = layout.rows[i]!;
    if (r.kind === "hunk") hunkIndices.push(rows.length);
    rows.push(r);
    unifiedOrigIndex.push(i);
    const anchored = byUnifiedAnchor.get(i);
    if (anchored) {
      for (const item of anchored) pushItemUnified(item);
    }
  }

  let splitBuilt = false;
  let splitRows: SplitDiffRow[] = [];
  let splitOrigIndex: number[] = [];
  let splitHunkIndices: number[] = [];

  const ensureSplit = () => {
    if (splitBuilt) return;
    splitBuilt = true;
    const out: SplitDiffRow[] = [];
    const orig: number[] = [];
    const hunks: number[] = [];
    const pushItemSplit = (item: InlineAnnotationItem) => {
      for (const line of formatItem(item)) {
        out.push({ kind: "note", text: line.text, noteMeta: line.meta });
        orig.push(-1);
      }
    };
    for (const item of topItems) pushItemSplit(item);
    for (let i = 0; i < layout.splitRows.length; i++) {
      const r = layout.splitRows[i]!;
      if (r.kind === "hunk") hunks.push(out.length);
      out.push(r);
      orig.push(i);
      const anchored = bySplitAnchor.get(i);
      if (anchored) {
        for (const item of anchored) pushItemSplit(item);
      }
    }
    splitRows = out;
    splitOrigIndex = orig;
    splitHunkIndices = hunks;
  };

  return {
    rows,
    get splitRows() {
      ensureSplit();
      return splitRows;
    },
    hunkIndices,
    get splitHunkIndices() {
      ensureSplit();
      return splitHunkIndices;
    },
    numberWidth: layout.numberWidth,
    textWidth,
    additions: layout.additions,
    deletions: layout.deletions,
    emphasisFor(rowIndex: number) {
      const orig = unifiedOrigIndex[rowIndex];
      return orig !== undefined && orig >= 0 ? layout.emphasisFor(orig) : undefined;
    },
    splitEmphasisFor(splitIndex: number) {
      ensureSplit();
      const orig = splitOrigIndex[splitIndex];
      return orig !== undefined && orig >= 0 ? layout.splitEmphasisFor(orig) : undefined;
    },
  };
}
