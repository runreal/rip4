import {
  createResize,
  definePrimitive,
  text,
  type Key,
  type PrimitiveContext,
  type Rect,
  type RootProps,
  type StyleInput,
} from "tui";

export interface SplitDividerProps extends RootProps {
  /** Current rect of the pane on the leading side of the divider. */
  readonly paneRect: Rect;
  /** Outer bounds of the split container. */
  readonly bounds: Rect;
  /** Minimum allowed leading pane columns. */
  readonly minColumns: number;
  /** Maximum allowed leading pane columns. */
  readonly maxColumns: number;
  /** Called live while dragging or stepping via keyboard. */
  readonly onResize: (columns: number) => void;
  /** Called once when a drag or keyboard step commits. */
  readonly onCommit?: (columns: number) => void;
  /** Called when Escape cancels a drag, instead of a final `onResize`. */
  readonly onCancel: () => void;
  /** Optional style while idle (omitted leaves the gap transparent). */
  readonly idleStyle?: StyleInput;
  /** Style when the mouse hovers over the divider. */
  readonly hoverStyle: StyleInput;
  /** Style while actively dragging the divider. */
  readonly activeStyle: StyleInput;
}

/**
 * Interactive 1-column vertical split divider powered by `tui@0.5.0`'s `createResize`
 * and `capturePointer`. Supports mouse dragging (with Escape to cancel and restore)
 * as well as programmatic keyboard stepping via `stepResize`.
 *
 * Non-focusable (`focusable: false`) so Tab order between main panes is unchanged.
 */
export const SplitDivider = definePrimitive({
  name: "split-divider",
  state: (context: PrimitiveContext<SplitDividerProps>) => {
    const resize = createResize({
      edge: "divider-x",
      rect: () => context.props().paneRect,
      bounds: () => context.props().bounds,
      min: () => ({ columns: context.props().minColumns, rows: 1 }),
      max: () => ({ columns: context.props().maxColumns, rows: context.props().bounds.rows }),
      step: () => 2,
      largeStep: () => 8,
      cancelOnEscape: true,
      onChange: (next, details) => {
        if (details.reason === "cancel") {
          context.props().onCancel();
          return;
        }
        context.props().onResize(next.columns);
      },
      onCommit: (next) => {
        context.props().onCommit?.(next.columns);
      },
    });
    return { resize };
  },
  api: (_context, state) => ({
    isResizing: () => state.resize.isResizing(),
    keys: (key: Key) => state.resize.keys(key),
  }),
  slots: (slot, Root) => {
    const Handle = slot("handle", {
      focusable: false,
      mouse: (key, part) => part.state.resize.mouse(key, part.frame),
      draw: (part) => {
        const { frame, rect, props, state } = part;
        if (rect.columns <= 0 || rect.rows <= 0) return;
        const dragging = state.resize.isResizing();
        const hovered =
          frame.pointer.x >= rect.x &&
          frame.pointer.x < rect.x + rect.columns &&
          frame.pointer.y >= rect.y &&
          frame.pointer.y < rect.y + rect.rows;
        if (!dragging && !hovered && !props.idleStyle) return;
        const glyph = dragging ? "┃" : "│";
        const style = dragging ? props.activeStyle : hovered ? props.hoverStyle : props.idleStyle!;
        for (let r = 0; r < rect.rows; r++) {
          text(frame, rect.x, rect.y + r, glyph, style, rect);
        }
      },
    });
    return { Root, Handle };
  },
});

/** Compute the default auto sidebar width for a body rect. */
export function defaultSidebarWidth(totalColumns: number): number {
  return Math.min(58, Math.max(32, Math.floor(totalColumns * 0.42)));
}

/** Clamp a sidebar width cleanly within `[minColumns, maxColumns]` for the given body width. */
export function clampSidebarWidth(
  columns: number,
  totalColumns: number,
): { width: number; min: number; max: number } {
  const min = Math.min(24, Math.max(16, Math.floor(totalColumns * 0.25)));
  const max = Math.max(min, Math.min(84, totalColumns - 36));
  return {
    width: Math.max(min, Math.min(max, Math.round(columns))),
    min,
    max,
  };
}
