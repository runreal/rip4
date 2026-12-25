import {
  createDismiss,
  drawBox,
  paint,
  text,
  widthOf,
  type Border,
  type Frame,
  type Key,
  type Rect,
  type StyleInput,
  type Styles,
} from "tui";
import type { Palette } from "./theme.ts";

/**
 * Merges `over` on top of `under` while returning a clean `StyleInput` that
 * satisfies `exactOptionalPropertyTypes: true`.
 */
export function onSurface(under: StyleInput, over: StyleInput): StyleInput {
  return { ...under, ...over };
}

const RGB_BIT = 0x1000000;

function blendHex(rgb24: number, target: number, amount: number): `#${string}` {
  const k = Math.max(0, Math.min(1, amount));
  const r1 = (rgb24 >> 16) & 0xff;
  const g1 = (rgb24 >> 8) & 0xff;
  const b1 = rgb24 & 0xff;
  const r2 = (target >> 16) & 0xff;
  const g2 = (target >> 8) & 0xff;
  const b2 = target & 0xff;
  const r = Math.round(r1 + (r2 - r1) * k);
  const g = Math.round(g1 + (g2 - g1) * k);
  const b = Math.round(b1 + (b2 - b1) * k);
  return `#${((r << 16) | (g << 8) | b).toString(16).padStart(6, "0")}`;
}

/**
 * Cache dimmed style IDs per Styles instance and scrim key so backdrop dimming
 * across full screens costs O(cells) integer lookups with zero per-frame allocations.
 */
const scrimCaches = new WeakMap<Styles, Map<string, Map<number, number>>>();

function cacheFor(styles: Styles, key: string): Map<number, number> {
  let byKey = scrimCaches.get(styles);
  if (!byKey) {
    byKey = new Map();
    scrimCaches.set(styles, byKey);
  }
  let map = byKey.get(key);
  if (!map) {
    map = new Map();
    byKey.set(key, map);
  }
  return map;
}

/**
 * Dims every cell currently drawn on the screen toward `palette.rgb.scrimTarget`,
 * leaving underlying panes legible behind floating dialogs (Command Palette, Key Guide,
 * Theme Studio, Insights, and action panels).
 */
export function applyBackdropScrim(
  frame: Frame,
  palette: Palette,
  fgDim = palette.light ? 0.35 : 0.48,
  bgDim = palette.light ? 0.38 : 0.52,
): void {
  const { cells, styles } = frame;
  const target = palette.rgb.scrimTarget;
  const defaultFg = palette.rgb.text;
  const defaultBg = palette.rgb.bg;
  const cache = cacheFor(styles, `${target}:${fgDim}:${bgDim}`);
  const cellStyles = cells.styles;
  const total = cells.columns * cells.rows;

  for (let i = 0; i < total; i++) {
    const id = cellStyles[i] ?? 0;
    let dimmed = cache.get(id);
    if (dimmed === undefined) {
      const rawFg = styles.foregrounds[id] ?? -1;
      const rawBg = styles.backgrounds[id] ?? -1;
      const fgRgb = rawFg >= 0 && (rawFg & RGB_BIT) !== 0 ? rawFg & 0xffffff : defaultFg;
      const bgRgb = rawBg >= 0 && (rawBg & RGB_BIT) !== 0 ? rawBg & 0xffffff : defaultBg;
      dimmed = styles.style({
        fg: blendHex(fgRgb, target, fgDim),
        bg: blendHex(bgRgb, target, bgDim),
      });
      cache.set(id, dimmed);
    }
    cellStyles[i] = dimmed;
  }
}

/**
 * Draws a crisp 2-column right and 1-row bottom drop shadow underneath a floating
 * modal rect, giving true depth above the dimmed backdrop scrim.
 */
export function drawDropShadow(frame: Frame, rect: Rect, palette: Palette): void {
  const shadowStyle = frame.styles.style(palette.shadow);
  const { cells } = frame;
  const cols = cells.columns;
  const rows = cells.rows;

  for (let y = rect.y + 1; y <= rect.y + rect.rows; y++) {
    if (y < 0 || y >= rows) continue;
    for (let dx = 0; dx < 2; dx++) {
      const x = rect.x + rect.columns + dx;
      if (x >= 0 && x < cols) {
        cells.styles[y * cols + x] = shadowStyle;
      }
    }
  }
  const bottomY = rect.y + rect.rows;
  if (bottomY >= 0 && bottomY < rows) {
    for (let x = rect.x + 2; x < rect.x + rect.columns; x++) {
      if (x >= 0 && x < cols) {
        cells.styles[bottomY * cols + x] = shadowStyle;
      }
    }
  }
}

/**
 * Convenience helper to prepare the dimmed backdrop + drop shadow before drawing
 * any floating `Dialog`.
 */
export function drawModalBackdrop(frame: Frame, rect: Rect, palette: Palette): void {
  applyBackdropScrim(frame, palette);
  drawDropShadow(frame, rect, palette);
}

/**
 * Draws a raised surface card with an explicit background fill and border,
 * returning the interior rect.
 */
export function drawSurfaceBox(
  frame: Frame,
  rect: Rect,
  palette: Palette,
  options: {
    title?: string;
    focused?: boolean;
    surface?: StyleInput;
    border?: Border;
  } = {},
): Rect {
  const surface = options.surface ?? palette.surface;
  paint(frame, rect, surface);
  const borderStyle = onSurface(surface, options.focused ? palette.borderFocused : palette.border);
  const titleStyle = onSurface(surface, options.focused ? palette.titleFocused : palette.title);
  return drawBox(frame.cells, rect, {
    border: options.border ?? palette.boxBorder,
    ...(options.title ? { title: options.title } : {}),
    style: frame.styles.style(borderStyle),
    titleStyle: frame.styles.style(titleStyle),
  });
}

export interface KeyHintItem {
  readonly key: string;
  readonly label: string;
}

/**
 * Draws a row of structured keycap + muted description hints inside `rect`,
 * stopping cleanly before overflowing the right edge.
 */
export function drawKeyHints(
  frame: Frame,
  rect: Rect,
  hints: readonly KeyHintItem[],
  palette: Palette,
  surface: StyleInput = palette.footerBg,
  keyStyleOverride?: StyleInput,
): number {
  if (rect.columns <= 0 || rect.rows <= 0) return rect.x;
  const limit = rect.x + rect.columns;
  const keyStyle = keyStyleOverride ?? palette.keyCap;
  const labelStyle = onSurface(surface, palette.muted);
  let x = rect.x;

  for (let i = 0; i < hints.length; i++) {
    const item = hints[i]!;
    const cap = item.key;
    const label = ` ${item.label}`;
    const needed = widthOf(cap) + widthOf(label) + (i > 0 ? 2 : 0);
    if (x + needed > limit) break;
    if (i > 0) x += 2;
    x = text(frame, x, rect.y, cap, keyStyle, rect);
    x = text(frame, x, rect.y, label, labelStyle, rect);
  }
  return x;
}

/**
 * Draws a compact padded status pill and returns the next column.
 */
export function drawPill(
  frame: Frame,
  x: number,
  y: number,
  label: string,
  style: StyleInput,
  clip: Rect,
): number {
  const padded = ` ${label} `;
  if (x + widthOf(padded) > clip.x + clip.columns) return x;
  return text(frame, x, y, padded, style, clip);
}

/**
 * Right-aligns a string within `clip` ending at `rightEdge`, returning the left x drawn.
 */
export function drawRightAligned(
  frame: Frame,
  rightEdge: number,
  y: number,
  value: string,
  style: StyleInput,
  clip: Rect,
): number {
  const w = widthOf(value);
  const x = Math.max(clip.x, rightEdge - w);
  text(frame, x, y, value, style, clip);
  return x;
}

/**
 * Wraps the topmost layer's fallback `keys` handler (runs after the focused part
 * inside the modal leaves a key unhandled).
 */
export function wrapTopLayerKeys(
  frame: Frame,
  handler: (key: Key, fallback: (key: Key) => boolean) => boolean,
): void {
  const top = frame.layers[frame.layers.length - 1];
  if (!top) return;
  const previous = top.keys;
  const fallback = (key: Key): boolean => (previous ? previous(key) : false);
  top.keys = (key: Key) => handler(key, fallback);
}

/**
 * Enables clicking outside the topmost floating modal to dismiss it via `tui@0.5.0`'s
 * `createDismiss` + `frame.layers` outside-press hook. Respects `dismissible` so
 * confirmation states and in-flight writes cannot be accidentally dismissed.
 */
export function enableOutsideDismiss(
  frame: Frame,
  options: {
    readonly dismissible?: boolean;
    readonly onClose: () => void;
  },
): void {
  const top = frame.layers[frame.layers.length - 1];
  if (!top) return;
  const dismiss = createDismiss({
    open: () => true,
    dismissible: () => options.dismissible !== false,
    closeOnOutsidePress: () => options.dismissible !== false,
    close: () => {
      options.onClose();
      return true;
    },
  });
  top.onOutsidePress = (key) => dismiss.outside(key);
  top.onOutsidePressOwner = top.owner;
}
