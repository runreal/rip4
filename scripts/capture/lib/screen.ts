// Shared by the in-process recorders: draws a headless tui test app's cells as HTML rows.
import type { Color, createTestApp, TestCell } from "tui";

/** The 16 ANSI colours as the dark theme draws them. */
export const ANSI16 = [
  "#0a0a0a",
  "#ff6166",
  "#3ecf8e",
  "#f5a623",
  "#3291ff",
  "#c084fc",
  "#56b6c2",
  "#ededed",
  "#555555",
  "#ff8085",
  "#5eead4",
  "#fbbf24",
  "#60a5fa",
  "#d8b4fe",
  "#67e8f9",
  "#ffffff",
];

export function cssColor(c: Color | undefined, fallback: string): string {
  if (c === "default" || c === undefined || c === null) return fallback;
  if (typeof c === "string") return c;
  if (typeof c === "number") {
    if (c >= 0 && c < 16) return ANSI16[c]!;
    return `#${c.toString(16).padStart(6, "0")}`;
  }
  return fallback;
}

export function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** One `<div class="r">` per terminal row, with a span per run of equally styled cells. */
export function screenRows(
  app: ReturnType<typeof createTestApp>,
  cols: number,
  rows: number,
  defaultBg: string,
  defaultFg: string,
): string[] {
  const lines: string[] = [];
  for (let y = 0; y < rows; y++) {
    let rowHtml = "";
    let spanStyle = "";
    let spanText = "";
    const flush = () => {
      if (!spanText) return;
      rowHtml += spanStyle
        ? `<span style="${spanStyle}">${escapeHtml(spanText)}</span>`
        : escapeHtml(spanText);
      spanText = "";
    };
    for (let x = 0; x < cols; x++) {
      const cell: TestCell = app.cell(x, y);
      if (cell.text === "") continue; // right half of a wide character
      let fg = cssColor(cell.fg, defaultFg);
      let bg = cssColor(cell.bg, defaultBg);
      if (cell.inverse) [fg, bg] = [bg, fg];
      const parts: string[] = [`color:${fg}`];
      if (bg !== defaultBg) parts.push(`background:${bg}`);
      if (cell.bold) parts.push("font-weight:700");
      if (cell.dim) parts.push("opacity:0.65");
      if (cell.italic) parts.push("font-style:italic");
      if (cell.underline) parts.push("text-decoration:underline");
      const style = parts.join(";");
      if (style !== spanStyle) {
        flush();
        spanStyle = style;
      }
      spanText += cell.text;
    }
    flush();
    lines.push(`<div class="r">${rowHtml}</div>`);
  }
  return lines;
}

export function renderScreenInnerHtml(
  app: ReturnType<typeof createTestApp>,
  cols: number,
  rows: number,
  defaultBg: string,
  defaultFg: string,
): string {
  return screenRows(app, cols, rows, defaultBg, defaultFg).join("");
}
