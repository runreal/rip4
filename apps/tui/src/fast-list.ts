import {
  createDrag,
  definePrimitive,
  fill,
  matchesShortcut,
  scrollIntoView,
  text,
  type Key,
  type PrimitiveContext,
  type Rect,
  type RootProps,
  type StyleInput,
} from "tui";

export interface FastListRowContext {
  readonly index: number;
  readonly rect: Rect;
  readonly highlighted: boolean;
  readonly focused: boolean;
}

export interface FastListProps extends RootProps {
  /** Total number of virtual rows. */
  readonly count: number;
  /** Controlled highlighted row index (0-based). */
  readonly index: number;
  /** Called when keyboard or mouse navigation changes the highlighted index. */
  readonly onIndexChange: (index: number) => void;
  /** Called when Enter is pressed or a row is double-clicked (or single-clicked when `activateOnSingleClick` is true). */
  readonly onActivate?: (index: number) => void;
  /** When true, a single left-click activates the clicked row immediately. Defaults to false (single click selects, double click activates). */
  readonly activateOnSingleClick?: boolean;
  /** Maximum interval in milliseconds between two clicks on the same row to count as a double-click. Defaults to 400. */
  readonly doubleClickMs?: number;
  /** When true, mouse wheel ticks move the highlighted index (firing `onIndexChange`). Defaults to false (wheel scrolls the viewport only). */
  readonly wheelMovesSelection?: boolean;
  /** Optional 1-row header rendered above the scrollable body. */
  readonly header?: (rect: Rect) => void;
  /** Render one visible row. Only called for rows inside the viewport. */
  readonly drawRow: (row: FastListRowContext) => void;
  /** Optional scrollbar styles. */
  readonly trackStyle?: StyleInput;
  readonly thumbStyle?: StyleInput;
}

const DEFAULT_DOUBLE_CLICK_MS = 400;

/** Where the scrollbar was last drawn; `rows` is 0 while the list fits. */
interface ScrollbarTrack {
  x: number;
  y: number;
  rows: number;
  thumbTop: number;
  thumbRows: number;
}

/** The step of a Shift+Up/Down range key: -1, 1, or 0 for any other key. */
export function rangeStep(key: Key): -1 | 0 | 1 {
  if (matchesShortcut(key, "shift+down")) return 1;
  return matchesShortcut(key, "shift+up") ? -1 : 0;
}

/**
 * O(1) virtualized list/table primitive for tens of thousands of rows.
 *
 * Unlike `tui`'s built-in `Table` and `Listbox`, this never allocates per-row
 * arrays or runs O(N) typeahead maps on keystrokes, and it supports vim-style
 * `j`/`k`/`g`/`G`/`Ctrl+d`/`Ctrl+u` navigation alongside arrow/page keys and
 * mouse wheel/click. The scrollbar drags; a press on its track jumps there, and
 * Escape during a drag scrolls back.
 */
export const FastList = definePrimitive({
  name: "fast-list",
  state: (context: PrimitiveContext<FastListProps>) => {
    const track: ScrollbarTrack = { x: 0, y: 0, rows: 0, thumbTop: 0, thumbRows: 0 };
    /** The row of the thumb the pointer holds, and the offset Escape restores. */
    let grab = 0;
    let startOffset = 0;
    const scrollToPointer = (y: number) => {
      const room = track.rows - track.thumbRows;
      if (room <= 0) return;
      const top = Math.max(0, Math.min(room, y - track.y - grab));
      const maxOffset = Math.max(0, context.props().count - track.rows);
      state.offset = Math.round((top / room) * maxOffset);
      state.detachedScroll = true;
    };
    const state = {
      offset: 0,
      viewportRows: 1,
      lastIndex: -1,
      detachedScroll: false,
      lastClickIndex: -1,
      lastClickAt: 0,
      track,
      scrollbar: createDrag({
        cancelOnEscape: true,
        onStart: ({ y }) => {
          startOffset = state.offset;
          state.lastClickIndex = -1;
          const row = y - track.y - track.thumbTop;
          const onThumb = row >= 0 && row < track.thumbRows;
          grab = onThumb ? row : Math.floor(track.thumbRows / 2);
          if (!onThumb) scrollToPointer(y);
        },
        onMove: ({ y }) => scrollToPointer(y),
        onEnd: (_sample, canceled) => {
          if (canceled) state.offset = startOffset;
        },
      }),
    };
    return state;
  },
  api: (context, state) => {
    const clamp = (value: number) => {
      const count = context.props().count;
      if (count <= 0) return 0;
      return Math.max(0, Math.min(count - 1, value));
    };

    const moveTo = (next: number) => {
      const count = context.props().count;
      if (count <= 0) return false;
      const clamped = clamp(next);
      state.detachedScroll = false;
      state.offset = scrollIntoView(state.offset, clamped, state.viewportRows, count);
      state.lastIndex = clamped;
      if (clamped !== context.props().index) {
        context.props().onIndexChange(clamped);
      }
      return true;
    };

    const scrollBy = (delta: number) => {
      const count = context.props().count;
      if (count <= 0) return false;
      const maxOffset = Math.max(0, count - state.viewportRows);
      state.offset = Math.max(0, Math.min(maxOffset, state.offset + delta));
      state.detachedScroll = true;
      state.lastClickIndex = -1;
      state.lastClickAt = 0;
      return true;
    };

    const onKey = (key: Key): boolean => {
      const props = context.props();
      const count = props.count;
      if (count <= 0) return false;
      const current = clamp(props.index);
      const page = Math.max(1, state.viewportRows - 1);
      const half = Math.max(1, Math.floor(state.viewportRows / 2));

      const clearClick = () => {
        state.lastClickIndex = -1;
        state.lastClickAt = 0;
      };

      const unmodified = !key.ctrl && !key.alt && !key.shift;
      if (
        (key.name === "down" && unmodified) ||
        (key.name === "char" && key.alone && unmodified && key.text === "j")
      ) {
        clearClick();
        return moveTo(current + 1);
      }
      if (
        (key.name === "up" && unmodified) ||
        (key.name === "char" && key.alone && unmodified && key.text === "k")
      ) {
        clearClick();
        return moveTo(current - 1);
      }
      if (key.name === "pagedown" || matchesShortcut(key, "ctrl+f")) {
        clearClick();
        return moveTo(current + page);
      }
      if (key.name === "pageup" || matchesShortcut(key, "ctrl+b")) {
        clearClick();
        return moveTo(current - page);
      }
      if (matchesShortcut(key, "ctrl+d")) {
        clearClick();
        return moveTo(current + half);
      }
      if (matchesShortcut(key, "ctrl+u")) {
        clearClick();
        return moveTo(current - half);
      }
      if (
        (key.name === "home" && unmodified) ||
        (key.name === "char" && key.alone && unmodified && key.text === "g")
      ) {
        clearClick();
        return moveTo(0);
      }
      if (
        (key.name === "end" && unmodified) ||
        (key.name === "char" &&
          key.alone &&
          !key.ctrl &&
          !key.alt &&
          (key.text === "G" || (key.shift && key.text === "g")))
      ) {
        clearClick();
        return moveTo(count - 1);
      }
      if (key.name === "enter" && key.alone && unmodified) {
        clearClick();
        props.onActivate?.(current);
        return true;
      }
      return false;
    };

    return {
      moveTo,
      scrollBy,
      onKey,
      offset: () => state.offset,
    };
  },
  slots: (slot, Root) => {
    const Content = slot("content", {
      focusable: true,
      keys: (key, part) => part.api.onKey(key),
      mouse: (key, part) => {
        const m = key.mouse;
        const props = part.props;
        const count = props.count;
        if (!m || count <= 0) return false;
        const headerRows = props.header ? 1 : 0;
        if (m.action === "scroll-up") {
          if (props.wheelMovesSelection) {
            part.api.moveTo(props.index - 3);
          } else {
            part.api.scrollBy(-3);
          }
          return true;
        }
        if (m.action === "scroll-down") {
          if (props.wheelMovesSelection) {
            part.api.moveTo(props.index + 3);
          } else {
            part.api.scrollBy(3);
          }
          return true;
        }
        if (m.action === "press" && m.button === "left") {
          const { track } = part.state;
          if (m.x === track.x && m.y >= track.y && m.y < track.y + track.rows) {
            return part.state.scrollbar.mouse(key, part.frame);
          }
          const rowInBody = m.y - part.rect.y - headerRows;
          if (rowInBody >= 0) {
            const target = part.state.offset + rowInBody;
            if (target >= 0 && target < count) {
              const now = Date.now();
              const windowMs = props.doubleClickMs ?? DEFAULT_DOUBLE_CLICK_MS;
              const isDoubleClick =
                part.state.lastClickIndex === target && now - part.state.lastClickAt <= windowMs;
              part.api.moveTo(target);
              if (props.activateOnSingleClick || isDoubleClick) {
                part.state.lastClickIndex = -1;
                part.state.lastClickAt = 0;
                props.onActivate?.(target);
              } else {
                part.state.lastClickIndex = target;
                part.state.lastClickAt = now;
              }
              return true;
            }
          }
        }
        return false;
      },
      draw: (part) => {
        const { frame, rect, props, state, focused } = part;
        state.track.rows = 0;
        if (rect.rows <= 0 || rect.columns <= 0) return;

        let bodyY = rect.y;
        let bodyRows = rect.rows;
        if (props.header && rect.rows >= 2) {
          props.header({ x: rect.x, y: rect.y, columns: rect.columns, rows: 1 });
          bodyY += 1;
          bodyRows -= 1;
        }

        state.viewportRows = Math.max(1, bodyRows);
        const count = props.count;
        if (count <= 0) {
          state.offset = 0;
          state.lastIndex = -1;
          state.detachedScroll = false;
          return;
        }

        const clampedIndex = Math.max(0, Math.min(count - 1, props.index));
        const maxOffset = Math.max(0, count - bodyRows);
        state.offset = Math.max(0, Math.min(maxOffset, state.offset));
        if (!state.detachedScroll || clampedIndex !== state.lastIndex) {
          state.offset = scrollIntoView(state.offset, clampedIndex, bodyRows, count);
          state.detachedScroll = false;
        }
        state.lastIndex = clampedIndex;

        const showScroll = count > bodyRows && rect.columns >= 6;
        const rowCols = showScroll ? rect.columns - 1 : rect.columns;

        for (let r = 0; r < bodyRows; r++) {
          const idx = state.offset + r;
          if (idx >= count) break;
          props.drawRow({
            index: idx,
            rect: { x: rect.x, y: bodyY + r, columns: rowCols, rows: 1 },
            highlighted: idx === clampedIndex,
            focused,
          });
        }

        if (showScroll) {
          const sbX = rect.x + rect.columns - 1;
          const thumbSize = Math.max(1, Math.round((bodyRows * bodyRows) / count));
          const maxOffset = Math.max(1, count - bodyRows);
          const thumbTop = Math.min(
            bodyRows - thumbSize,
            Math.round((state.offset / maxOffset) * (bodyRows - thumbSize)),
          );
          Object.assign(state.track, {
            x: sbX,
            y: bodyY,
            rows: bodyRows,
            thumbTop,
            thumbRows: thumbSize,
          });
          const track = props.trackStyle ?? frame.theme.muted;
          const thumb = props.thumbStyle ?? frame.theme.primary;
          for (let r = 0; r < bodyRows; r++) {
            const isThumb = r >= thumbTop && r < thumbTop + thumbSize;
            text(frame, sbX, bodyY + r, isThumb ? "┃" : "│", isThumb ? thumb : track, rect);
          }
        }
      },
    });
    return { Root, Content };
  },
});

/** Helper to paint a solid background on a single row rect before drawing text. */
export function paintRow(
  frame: { cells: Parameters<typeof fill>[0]; styles: { style(s: StyleInput): number } },
  rect: Rect,
  style: StyleInput,
) {
  fill(frame.cells, rect, frame.styles.style(style));
}
