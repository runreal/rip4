import {
  clusterAt,
  clusterEnd,
  clusterWidth,
  text,
  truncate,
  type Color,
  type Frame,
  type Rect,
  type StyleInput,
} from "tui";
import type { DiffRange } from "@rip4/core";
import { paintRow } from "./fast-list.ts";
import type {
  DiffLayout,
  DiffRow,
  FileHeaderMeta,
  SemanticHeaderMeta,
  SplitDiffRow,
  SplitSide,
} from "./diff-rows.ts";
import { tokenizeLine, type SyntaxLang, type SyntaxToken } from "./syntax.ts";
import type { Palette } from "./theme.ts";

function withFg(base: StyleInput, fg: Color | undefined, extra?: Partial<StyleInput>): StyleInput {
  return { ...base, ...(fg !== undefined ? { fg } : {}), ...extra };
}

function withBg(base: StyleInput, bg: Color | undefined, extra?: Partial<StyleInput>): StyleInput {
  return { ...base, ...(bg !== undefined ? { bg } : {}), ...extra };
}

/**
 * Advance from `start` by at most `availCols` display columns in O(availCols)
 * time, independent of total line length. Returns the UTF-16 end index that
 * fits within `availCols` and whether more content overflows to the right.
 */
function sliceViewport(
  line: string,
  start: number,
  availCols: number,
): { readonly end: number; readonly overflows: boolean } {
  const len = line.length;
  let idx = start;
  let cols = 0;
  while (idx < len) {
    const ch = line.charCodeAt(idx);
    let nextIdx: number;
    let w: number;
    if (ch >= 0x20 && ch < 0x7f && (idx + 1 >= len || line.charCodeAt(idx + 1) < 0x300)) {
      nextIdx = idx + 1;
      w = 1;
    } else {
      const cluster = clusterAt(line, idx);
      nextIdx = clusterEnd(cluster);
      w = clusterWidth(cluster);
    }
    if (cols + w > availCols) {
      return { end: idx, overflows: true };
    }
    cols += w;
    idx = nextIdx;
  }
  return { end: idx, overflows: false };
}

/**
 * Slice a line starting at `horizontal` display columns and draw with layered styling:
 *   Layer 0: baseStyle (normal / addLine / delLine / cursor / visual selection background)
 *   Layer 1: lazy syntax foreground tokens (preserving Layer 0 background tint)
 *   Layer 2: inline word-level emphasis (`addWord` / `delWord`)
 *   Layer 3: active search match highlight (`palette.match`)
 *
 * Strictly O(horizontal + viewport columns) regardless of total line length:
 * clips to the visible horizontal slice before measuring, lowercasing, or drawing.
 */
function drawStyledCode(
  frame: Frame,
  x: number,
  y: number,
  rect: Rect,
  line: string,
  horizontal: number,
  baseStyle: StyleInput,
  wordStyle: StyleInput | undefined,
  ranges: readonly DiffRange[] | undefined,
  syntaxTokens: readonly SyntaxToken[] | undefined,
  needleLower: string | undefined,
  palette: Palette,
) {
  const limit = rect.x + rect.columns;
  if (x >= limit) return;

  // Skip `horizontal` display cells safely along grapheme clusters (with ASCII fast path).
  const lineLen = line.length;
  let start = 0;
  let skipped = 0;
  while (start < lineLen && skipped < horizontal) {
    const ch = line.charCodeAt(start);
    if (ch >= 0x20 && ch < 0x7f && (start + 1 >= lineLen || line.charCodeAt(start + 1) < 0x300)) {
      start++;
      skipped++;
    } else {
      const cluster = clusterAt(line, start);
      start = clusterEnd(cluster);
      skipped += clusterWidth(cluster);
    }
  }
  const drawX = x + Math.max(0, skipped - horizontal);
  if (drawX >= limit || start >= lineLen) return;

  const availCols = Math.max(0, limit - drawX);
  if (availCols <= 0) return;

  const { end: viewEnd, overflows } = sliceViewport(line, start, availCols);
  const overflowsRight = availCols > 1 && overflows;
  const drawRect: Rect = overflowsRight
    ? { x: rect.x, y: rect.y, columns: Math.max(1, rect.columns - 1), rows: rect.rows }
    : rect;

  const hasSyntax = !!(syntaxTokens && syntaxTokens.length > 0);
  const hasWord = !!(ranges && ranges.length > 0 && wordStyle);

  // Fast path: plain text with no syntax tokens, word emphasis, or search needle.
  if (!hasSyntax && !hasWord && !needleLower) {
    text(frame, drawX, y, line.slice(start, viewEnd), baseStyle, drawRect);
    if (overflowsRight) text(frame, limit - 1, y, "›", { ...baseStyle, bold: true }, rect);
    return;
  }

  let matches: [number, number][] | undefined;
  if (needleLower) {
    const pad = Math.max(0, needleLower.length - 1);
    const searchStart = Math.max(0, start - pad);
    const searchEnd = Math.min(lineLen, viewEnd + pad);
    const lowerWindow = line.slice(searchStart, searchEnd).toLowerCase();
    let pos = lowerWindow.indexOf(needleLower);
    while (pos >= 0) {
      const absStart = searchStart + pos;
      const absEnd = absStart + needleLower.length;
      if (absEnd > start && absStart < viewEnd) {
        (matches ??= []).push([absStart, absEnd]);
      }
      pos = lowerWindow.indexOf(needleLower, pos + needleLower.length);
    }
  }

  if (!hasSyntax && !hasWord && !matches?.length) {
    text(frame, drawX, y, line.slice(start, viewEnd), baseStyle, drawRect);
    if (overflowsRight) text(frame, limit - 1, y, "›", { ...baseStyle, bold: true }, rect);
    return;
  }

  let ti = 0;
  let ei = 0;
  let mi = 0;
  const tLen = hasSyntax ? syntaxTokens!.length : 0;
  const eLen = hasWord ? ranges!.length : 0;
  const mLen = matches ? matches.length : 0;

  let cx = drawX;
  let cursor = start;
  const len = viewEnd;
  const drawLimit = drawRect.x + drawRect.columns;

  while (cursor < len && cx < drawLimit) {
    while (ti < tLen && syntaxTokens![ti]![1] <= cursor) ti++;
    while (ei < eLen && ranges![ei]![1] <= cursor) ei++;
    while (mi < mLen && matches![mi]![1] <= cursor) mi++;

    const tok = ti < tLen ? syntaxTokens![ti] : undefined;
    const emp = ei < eLen ? ranges![ei] : undefined;
    const mat = mi < mLen ? matches![mi] : undefined;

    const inMatch = !!(mat && mat[0] <= cursor);
    const inWord = !!(emp && emp[0] <= cursor);
    const inSyntax = !!(tok && tok[0] <= cursor);

    let next = len;
    let style: StyleInput = baseStyle;

    if (inMatch) {
      style = palette.match;
      next = Math.min(next, mat![1]);
    } else if (inWord) {
      style = wordStyle!;
      next = Math.min(next, emp![1]);
      if (mat && mat[0] < next) next = mat[0];
    } else if (inSyntax) {
      style = { ...baseStyle, fg: palette.syntax[tok![2]] };
      next = Math.min(next, tok![1]);
      if (emp && emp[0] < next) next = emp[0];
      if (mat && mat[0] < next) next = mat[0];
    } else {
      if (tok && tok[0] < next) next = tok[0];
      if (emp && emp[0] < next) next = emp[0];
      if (mat && mat[0] < next) next = mat[0];
    }

    if (next <= cursor) {
      next = cursor + 1;
    }
    cx = text(frame, cx, y, line.slice(cursor, next), style, drawRect);
    cursor = next;
  }

  if (overflowsRight) {
    text(frame, limit - 1, y, "›", { ...baseStyle, bold: true }, rect);
  }
}

/** Render a file header row (used for both inline continuous-stream headers and the sticky header bar). */
export function drawFileHeaderBar(
  frame: Frame,
  rect: Rect,
  meta: FileHeaderMeta,
  palette: Palette,
  highlighted: boolean,
  sticky = false,
) {
  const bgStyle = highlighted ? palette.fileHeaderFocused : palette.fileHeader;
  paintRow(frame, rect, bgStyle);

  const badge = sticky ? "▾ " : highlighted ? "▸ " : "  ";
  let x = text(frame, rect.x, rect.y, badge, withFg(bgStyle, palette.primary.fg), rect);

  if (meta.reviewed) {
    x = text(frame, x, rect.y, "✓ ", withFg(bgStyle, palette.reviewed.fg), rect);
  }

  const actionFg =
    meta.action === "delete"
      ? palette.error.fg
      : meta.action === "add"
        ? palette.success.fg
        : palette.warning.fg;
  x = text(frame, x, rect.y, `${meta.action.toUpperCase()} `, withFg(bgStyle, actionFg), rect);

  const tallyAdd = `+${meta.additions}`;
  const tallyDel = ` -${meta.deletions}`;
  const revRange = ` ${meta.oldLabel.trim()} → ${meta.newLabel.trim()}`;
  const rightMeta = `${revRange}  ${tallyAdd}${tallyDel}`;
  const pathBudget = Math.max(8, rect.x + rect.columns - x - rightMeta.length - 1);

  x = text(frame, x, rect.y, truncate(meta.path, pathBudget), bgStyle, rect);

  if (x + rightMeta.length <= rect.x + rect.columns) {
    x = text(frame, x, rect.y, revRange, withFg(bgStyle, palette.muted.fg, { bold: false }), rect);
    x = text(frame, x + 2, rect.y, tallyAdd, withFg(bgStyle, palette.success.fg), rect);
    text(frame, x, rect.y, tallyDel, withFg(bgStyle, palette.error.fg), rect);
  }
}

/** Render a semantic symbol group header row (e.g. `◆ fn calc [MOVED ← L12] +4 -0`). */
export function drawSemanticHeaderBar(
  frame: Frame,
  rect: Rect,
  meta: SemanticHeaderMeta,
  palette: Palette,
  highlighted: boolean,
) {
  const baseBg = highlighted
    ? palette.rowHighlightFocused
    : meta.structuralOnly
      ? palette.semanticStructural
      : palette.semanticHeader;
  paintRow(frame, rect, baseBg);
  let x = text(
    frame,
    rect.x,
    rect.y,
    highlighted ? "▸ ◆ " : "  ◆ ",
    withFg(baseBg, palette.primary.fg),
    rect,
  );
  const tallyAdd = `+${meta.additions}`;
  const tallyDel = ` -${meta.deletions}`;
  const badgeStr = ` [${meta.badge}] `;
  const rightLen = badgeStr.length + tallyAdd.length + tallyDel.length + 1;
  const symBudget = Math.max(6, rect.x + rect.columns - x - rightLen);
  x = text(frame, x, rect.y, truncate(meta.symbolName, symBudget), baseBg, rect);
  const badgeFg = meta.structuralOnly ? palette.primary.fg : palette.warning.fg;
  x = text(frame, x, rect.y, badgeStr, withFg(baseBg, badgeFg), rect);
  if (x + tallyAdd.length + tallyDel.length <= rect.x + rect.columns) {
    x = text(frame, x, rect.y, tallyAdd, withFg(baseBg, palette.success.fg), rect);
    text(frame, x, rect.y, tallyDel, withFg(baseBg, palette.error.fg), rect);
  }
}

export interface DrawUnifiedRowOptions {
  readonly frame: Frame;
  readonly rect: Rect;
  readonly layout: DiffLayout;
  readonly rowIndex: number;
  readonly row: DiffRow;
  readonly horizontal: number;
  readonly isCursor: boolean;
  readonly isVisualSelected?: boolean;
  readonly isSearchMatch: boolean;
  readonly needleLower: string | undefined;
  readonly syntaxLang?: SyntaxLang;
  readonly palette: Palette;
}

function styleForNoteMeta(meta: DiffRow["noteMeta"], palette: Palette): StyleInput {
  if (!meta) return palette.muted;
  if (meta.resolved) return palette.muted;
  if (meta.reply) return meta.ai ? palette.secondary : palette.text;
  if (meta.ai) {
    if (meta.ai.status === "accepted") return palette.success;
    if (meta.ai.severity === "important") return palette.error;
    if (meta.ai.severity === "nit") return palette.warning;
    return palette.muted;
  }
  return meta.kind === "concern"
    ? palette.warning
    : meta.kind === "suggestion"
      ? palette.success
      : palette.primary;
}

export function drawUnifiedDiffRow(opts: DrawUnifiedRowOptions) {
  const {
    frame,
    rect,
    layout,
    rowIndex,
    row,
    horizontal,
    isCursor,
    isVisualSelected = false,
    isSearchMatch,
    needleLower,
    syntaxLang = "plain",
    palette,
  } = opts;
  const width = layout.numberWidth;

  if (row.kind === "file-header" && row.fileMeta) {
    drawFileHeaderBar(frame, rect, row.fileMeta, palette, isCursor || isVisualSelected);
    return;
  }

  if (row.kind === "semantic-header" && row.semanticMeta) {
    drawSemanticHeaderBar(frame, rect, row.semanticMeta, palette, isCursor || isVisualSelected);
    return;
  }

  if (row.kind === "hunk") {
    paintRow(
      frame,
      rect,
      isVisualSelected ? palette.visualRow : isCursor ? palette.rowHighlightFocused : palette.hunk,
    );
    text(
      frame,
      rect.x,
      rect.y,
      row.text,
      isCursor || isVisualSelected
        ? withBg(
            palette.hunk,
            (isVisualSelected ? palette.visualRow : palette.rowHighlightFocused).bg,
            { bold: true },
          )
        : palette.hunk,
      rect,
    );
    return;
  }

  if (row.kind === "note" || row.kind === "marker") {
    if (isVisualSelected) paintRow(frame, rect, palette.visualRow);
    else if (isCursor) paintRow(frame, rect, palette.cursorRow);
    const noteStyle = styleForNoteMeta(row.noteMeta, palette);
    text(frame, rect.x + 1, rect.y, row.text, noteStyle, rect);
    return;
  }

  const rawBaseStyle =
    row.kind === "add"
      ? palette.addLine
      : row.kind === "delete"
        ? palette.delLine
        : isCursor
          ? { ...palette.text, ...palette.cursorRow }
          : palette.text;

  const baseStyle: StyleInput = isVisualSelected
    ? withBg(rawBaseStyle, palette.visualRow.bg)
    : rawBaseStyle;

  const signStyle: StyleInput = isVisualSelected
    ? withBg(
        row.kind === "add"
          ? palette.addSign
          : row.kind === "delete"
            ? palette.delSign
            : palette.gutter,
        palette.visualRow.bg,
      )
    : row.kind === "add"
      ? palette.addSign
      : row.kind === "delete"
        ? palette.delSign
        : palette.gutter;

  const wordStyle =
    row.kind === "add" ? palette.addWord : row.kind === "delete" ? palette.delWord : undefined;

  if (row.kind === "add" || row.kind === "delete" || isCursor || isVisualSelected) {
    paintRow(frame, rect, baseStyle);
  }

  const fmt = (value: number | undefined) =>
    (value === undefined ? "" : String(value)).padStart(width);
  const gutterMark = isCursor ? "▸" : isVisualSelected ? "▌" : " ";
  const gutterStyle = isVisualSelected
    ? palette.visualGutter
    : isCursor
      ? palette.gutterCursor
      : palette.gutter;

  let x = text(
    frame,
    rect.x,
    rect.y,
    `${gutterMark}${fmt(row.oldLine)} ${fmt(row.newLine)} `,
    gutterStyle,
    rect,
  );
  const sign = row.kind === "add" ? "+" : row.kind === "delete" ? "-" : " ";
  x = text(frame, x, rect.y, sign, signStyle, rect);

  const emphasis =
    row.kind === "add" || row.kind === "delete" ? layout.emphasisFor(rowIndex) : undefined;
  const syntaxTokens = syntaxLang !== "plain" ? tokenizeLine(row.text, syntaxLang) : undefined;

  drawStyledCode(
    frame,
    x,
    rect.y,
    rect,
    row.text,
    horizontal,
    isSearchMatch ? { ...baseStyle, bold: true } : baseStyle,
    wordStyle,
    emphasis,
    syntaxTokens,
    isSearchMatch ? needleLower : undefined,
    palette,
  );
}

export interface DrawSplitRowOptions {
  readonly frame: Frame;
  readonly rect: Rect;
  readonly layout: DiffLayout;
  readonly rowIndex: number;
  readonly row: SplitDiffRow;
  readonly horizontal: number;
  readonly isCursor: boolean;
  readonly isVisualSelected?: boolean;
  readonly isSearchMatch: boolean;
  readonly needleLower: string | undefined;
  readonly syntaxLang?: SyntaxLang;
  readonly palette: Palette;
}

function drawSplitHalf(
  frame: Frame,
  halfRect: Rect,
  side: SplitSide | undefined,
  width: number,
  horizontal: number,
  isCursor: boolean,
  isVisualSelected: boolean,
  isSearchMatch: boolean,
  emphasis: readonly DiffRange[] | undefined,
  needleLower: string | undefined,
  syntaxLang: SyntaxLang,
  palette: Palette,
) {
  if (!side) {
    paintRow(
      frame,
      halfRect,
      isVisualSelected ? palette.visualRow : isCursor ? palette.cursorRow : palette.surface,
    );
    return;
  }
  const rawBaseStyle =
    side.kind === "add"
      ? palette.addLine
      : side.kind === "delete"
        ? palette.delLine
        : isCursor
          ? { ...palette.text, ...palette.cursorRow }
          : palette.text;
  const baseStyle: StyleInput = isVisualSelected
    ? withBg(rawBaseStyle, palette.visualRow.bg)
    : rawBaseStyle;
  const signStyle: StyleInput = isVisualSelected
    ? withBg(
        side.kind === "add"
          ? palette.addSign
          : side.kind === "delete"
            ? palette.delSign
            : palette.gutter,
        palette.visualRow.bg,
      )
    : side.kind === "add"
      ? palette.addSign
      : side.kind === "delete"
        ? palette.delSign
        : palette.gutter;
  const wordStyle =
    side.kind === "add" ? palette.addWord : side.kind === "delete" ? palette.delWord : undefined;

  if (side.kind === "add" || side.kind === "delete" || isCursor || isVisualSelected) {
    paintRow(frame, halfRect, baseStyle);
  }
  const lineStr = (side.line === undefined ? "" : String(side.line)).padStart(width);
  let x = text(
    frame,
    halfRect.x,
    halfRect.y,
    `${lineStr} `,
    isVisualSelected ? palette.visualGutter : isCursor ? palette.gutterCursor : palette.gutter,
    halfRect,
  );
  const sign = side.kind === "add" ? "+" : side.kind === "delete" ? "-" : " ";
  x = text(frame, x, halfRect.y, `${sign}`, signStyle, halfRect);
  const syntaxTokens = syntaxLang !== "plain" ? tokenizeLine(side.text, syntaxLang) : undefined;
  drawStyledCode(
    frame,
    x,
    halfRect.y,
    halfRect,
    side.text,
    horizontal,
    isSearchMatch ? { ...baseStyle, bold: true } : baseStyle,
    wordStyle,
    emphasis,
    syntaxTokens,
    isSearchMatch ? needleLower : undefined,
    palette,
  );
}

export function drawSplitDiffRow(opts: DrawSplitRowOptions) {
  const {
    frame,
    rect,
    layout,
    rowIndex,
    row,
    horizontal,
    isCursor,
    isVisualSelected = false,
    isSearchMatch,
    needleLower,
    syntaxLang = "plain",
    palette,
  } = opts;

  if (row.kind === "file-header" && row.fileMeta) {
    drawFileHeaderBar(frame, rect, row.fileMeta, palette, isCursor || isVisualSelected);
    return;
  }

  if (row.kind === "semantic-header" && row.semanticMeta) {
    drawSemanticHeaderBar(frame, rect, row.semanticMeta, palette, isCursor || isVisualSelected);
    return;
  }

  if (row.kind === "hunk") {
    paintRow(
      frame,
      rect,
      isVisualSelected ? palette.visualRow : isCursor ? palette.rowHighlightFocused : palette.hunk,
    );
    text(
      frame,
      rect.x,
      rect.y,
      row.text ?? "",
      isVisualSelected ? withBg(palette.hunk, palette.visualRow.bg, { bold: true }) : palette.hunk,
      rect,
    );
    return;
  }
  if (row.kind === "note") {
    if (isVisualSelected) paintRow(frame, rect, palette.visualRow);
    else if (isCursor) paintRow(frame, rect, palette.cursorRow);
    const noteStyle = styleForNoteMeta(row.noteMeta, palette);
    text(frame, rect.x + 1, rect.y, row.text ?? "", noteStyle, rect);
    return;
  }

  const halfWidth = Math.max(1, Math.floor((rect.columns - 1) / 2));
  const leftRect: Rect = { x: rect.x, y: rect.y, columns: halfWidth, rows: 1 };
  const sepX = rect.x + halfWidth;
  const rightRect: Rect = {
    x: sepX + 1,
    y: rect.y,
    columns: Math.max(0, rect.columns - halfWidth - 1),
    rows: 1,
  };

  const emp = layout.splitEmphasisFor(rowIndex);
  drawSplitHalf(
    frame,
    leftRect,
    row.left,
    layout.numberWidth,
    horizontal,
    isCursor,
    isVisualSelected,
    isSearchMatch,
    emp?.left,
    needleLower,
    syntaxLang,
    palette,
  );
  text(frame, sepX, rect.y, "│", palette.border, rect);
  if (rightRect.columns > 0) {
    drawSplitHalf(
      frame,
      rightRect,
      row.right,
      layout.numberWidth,
      horizontal,
      isCursor,
      isVisualSelected,
      isSearchMatch,
      emp?.right,
      needleLower,
      syntaxLang,
      palette,
    );
  }
}
