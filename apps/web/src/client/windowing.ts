/** Row height the windowing assumes; `--row-height` in tokens.css is the same. */
export const ROW_HEIGHT = 48;
/** Rows drawn above and below the visible window, so a fast scroll does not show gaps. */
const OVERSCAN = 6;
/** Lists at most this long are drawn whole; longer ones are windowed. */
export const WHOLE_LIST = 60;

/** The first row to draw and the row after the last, for a scroll position. */
export function windowFor(scrollTop: number, height: number, count: number) {
  if (count <= WHOLE_LIST) return { start: 0, end: count };
  const start = Math.min(count, Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - OVERSCAN));
  const end = Math.min(count, Math.ceil((scrollTop + height) / ROW_HEIGHT) + OVERSCAN);
  return { start, end: Math.max(start, end) };
}
