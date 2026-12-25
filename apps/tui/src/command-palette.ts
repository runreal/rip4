import { keyLabel, score } from "@rip4/core";
import {
  center,
  Dialog,
  drawMatches,
  Input,
  Listbox,
  matchesShortcut,
  paint,
  ScrollArea,
  scrollIntoView,
  Tabs,
  text,
  truncate,
  widthOf,
  type Frame,
  type Key,
  type ListboxItem,
  type Rect,
  type StyleInput,
} from "tui";
import {
  drawKeyHints,
  drawModalBackdrop,
  drawPill,
  drawRightAligned,
  enableOutsideDismiss,
  onSurface,
} from "./modal-chrome.ts";
import type { Palette } from "./theme.ts";

export type PaletteCategory =
  | "All"
  | "Review"
  | "Perforce"
  | "Workspaces"
  | "View"
  | "AI"
  | "Theme"
  | "App";

export const PALETTE_CATEGORIES: readonly PaletteCategory[] = [
  "All",
  "Review",
  "Perforce",
  "Workspaces",
  "View",
  "AI",
  "Theme",
  "App",
];

const CATEGORY_ICON: Readonly<Record<Exclude<PaletteCategory, "All">, string>> = {
  Review: "◈",
  Perforce: "▸",
  Workspaces: "⇄",
  View: "◇",
  AI: "✦",
  Theme: "◐",
  App: "⚙",
};

export interface PaletteActionItem {
  readonly id: string;
  readonly title: string;
  readonly category: Exclude<PaletteCategory, "All">;
  readonly keys: readonly string[];
  readonly keywords?: string;
  readonly description?: string;
  readonly badge?: string;
  readonly badgeTone?: "primary" | "success" | "warning" | "error" | "muted";
  readonly act: () => void;
}

export interface KeyGuideEntry {
  readonly section: "Navigation" | "Review" | "Perforce" | "Panels & AI" | "App";
  readonly keys: readonly string[];
  readonly title: string;
  readonly active: boolean;
}

export type KeyGuideTab = "all" | "navigation" | "review" | "perforce" | "panels";

const KEY_GUIDE_TABS: readonly { readonly value: KeyGuideTab; readonly label: string }[] = [
  { value: "all", label: "All" },
  { value: "navigation", label: "Navigation" },
  { value: "review", label: "Review" },
  { value: "perforce", label: "Perforce" },
  { value: "panels", label: "Panels & AI" },
];

export interface CommandPaletteState {
  query: string;
  category: PaletteCategory;
  highlightedId: string | undefined;
  scrollOffset: number;
  recentIds: string[];
}

export function createCommandPaletteState(): CommandPaletteState {
  return {
    query: "",
    category: "All",
    highlightedId: undefined,
    scrollOffset: 0,
    recentIds: [],
  };
}

export function resetCommandPaletteState(state: CommandPaletteState): void {
  state.query = "";
  state.category = "All";
  state.highlightedId = undefined;
  state.scrollOffset = 0;
}

export function recordRecentCommand(state: CommandPaletteState, id: string): void {
  const idx = state.recentIds.indexOf(id);
  if (idx >= 0) state.recentIds.splice(idx, 1);
  state.recentIds.unshift(id);
  if (state.recentIds.length > 6) state.recentIds.length = 6;
}

export interface RankedPaletteItem {
  readonly item: PaletteActionItem;
  readonly rank: number;
  readonly isRecent: boolean;
}

export function rankPaletteItems(
  items: readonly PaletteActionItem[],
  state: CommandPaletteState,
): readonly RankedPaletteItem[] {
  const q = state.query.trim();
  const cat = state.category;
  const recentOrder = new Map<string, number>();
  for (let i = 0; i < state.recentIds.length; i++) {
    recentOrder.set(state.recentIds[i]!, i);
  }

  const out: RankedPaletteItem[] = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    if (cat !== "All" && item.category !== cat) continue;
    const recentIdx = recentOrder.get(item.id);
    const isRecent = recentIdx !== undefined;
    if (!q) {
      // Recently run commands float to the top; destructive/exit actions sit at the bottom
      const basePriority = item.id === "quit" ? -1_000 : 1_000 - i;
      const rank = isRecent ? 10_000 - recentIdx * 100 : basePriority;
      out.push({ item, rank, isRecent });
      continue;
    }
    const titleScore = score(q, item.title);
    const catScore = score(q, `${item.category} ${item.title}`);
    const kwScore = item.keywords ? score(q, `${item.title} ${item.keywords}`) : -1;
    const keyText = item.keys.map(keyLabel).join(" ");
    const keyScore = keyText ? score(q, keyText) : -1;
    const best = Math.max(
      titleScore >= 0 ? titleScore + 20 : -1,
      catScore >= 0 ? catScore + 5 : -1,
      kwScore >= 0 ? kwScore : -1,
      keyScore >= 0 ? keyScore - 5 : -1,
    );
    if (best >= 0) {
      out.push({ item, rank: best + (isRecent ? 8 : 0), isRecent });
    }
  }

  out.sort((a, b) => b.rank - a.rank);
  return out;
}

function badgeStyleFor(tone: PaletteActionItem["badgeTone"], palette: Palette): StyleInput {
  switch (tone) {
    case "success":
      return palette.pillSuccess;
    case "warning":
      return palette.pillWarning;
    case "error":
      return palette.pillError;
    case "primary":
      return palette.pillPrimary;
    default:
      return palette.pillMuted;
  }
}

/**
 * Interactive floating Command Palette (`Ctrl+P` / `Ctrl+K`) over a dimmed backdrop scrim.
 *
 * Uses `tui` `Dialog.Root({ keys })` so arrow keys, PageUp/PageDown, Ctrl+N/Ctrl+P,
 * Tab (category cycle), and Enter (immediate execution) all work seamlessly while focus
 * remains in the search `Input` — no extra Tab needed to run a command.
 */
export function drawCommandPaletteDialog(
  frame: Frame,
  options: {
    open: boolean;
    state: CommandPaletteState;
    items: readonly PaletteActionItem[];
    palette: Palette;
    onClose: () => void;
    onExecute: (item: PaletteActionItem) => void;
  },
): void {
  const { open, state, items, palette, onClose, onExecute } = options;
  const ranked = open ? rankPaletteItems(items, state) : [];

  // Keep highlightedId valid across filtering and category changes
  let highlightedIdx = ranked.findIndex((r) => r.item.id === state.highlightedId);
  if (highlightedIdx < 0) {
    highlightedIdx = 0;
    state.highlightedId = ranked[0]?.item.id;
  }

  const dialogW = Math.min(84, Math.max(48, frame.rect.columns - 8));
  const dialogH = Math.min(24, Math.max(12, frame.rect.rows - 4));
  const centered = center(frame.rect, dialogW, dialogH);
  // Subtle optical lift so underlying code/lists stay visible around the modal
  const dialogRect: Rect = {
    x: centered.x,
    y: Math.max(1, centered.y - 2),
    columns: centered.columns,
    rows: centered.rows,
  };

  if (open) {
    drawModalBackdrop(frame, dialogRect, palette);
  }

  const moveHighlight = (delta: number) => {
    if (!ranked.length) return;
    const next = Math.max(0, Math.min(ranked.length - 1, highlightedIdx + delta));
    highlightedIdx = next;
    state.highlightedId = ranked[next]!.item.id;
  };

  const cycleCategory = (step: 1 | -1) => {
    const idx = PALETTE_CATEGORIES.indexOf(state.category);
    const next = (idx + step + PALETTE_CATEGORIES.length) % PALETTE_CATEGORIES.length;
    state.category = PALETTE_CATEGORIES[next]!;
    state.highlightedId = undefined;
    state.scrollOffset = 0;
  };

  const executeHighlighted = () => {
    const picked = ranked[highlightedIdx]?.item ?? ranked[0]?.item;
    if (!picked) return;
    recordRecentCommand(state, picked.id);
    onClose();
    onExecute(picked);
  };

  const availableCategories = new Set<PaletteCategory>(["All"]);
  for (const item of items) availableCategories.add(item.category);

  Dialog.Root(
    frame,
    {
      id: "command-palette",
      label: "Command palette",
      open,
      title: " Command palette ",
      glyphs: palette.glyphs,
      style: { bg: palette.overlay.bg ?? "#181d26" },
      onOpenChange: (nextOpen) => {
        if (!nextOpen) onClose();
      },
      keys: (key: Key) => {
        if (key.name === "escape") {
          onClose();
          return true;
        }
        if (key.name === "down" || matchesShortcut(key, "ctrl+n")) {
          moveHighlight(1);
          return true;
        }
        if (key.name === "up" || matchesShortcut(key, "ctrl+p")) {
          moveHighlight(-1);
          return true;
        }
        if (key.name === "pagedown") {
          moveHighlight(6);
          return true;
        }
        if (key.name === "pageup") {
          moveHighlight(-6);
          return true;
        }
        if (key.name === "tab") {
          cycleCategory(key.shift ? -1 : 1);
          return true;
        }
        if (key.name === "enter" && key.alone && !key.ctrl && !key.alt) {
          executeHighlighted();
          return true;
        }
        // Allow left/right to cycle categories when query is empty
        if (!state.query && (key.name === "right" || key.name === "left")) {
          cycleCategory(key.name === "right" ? 1 : -1);
          return true;
        }
        return false;
      },
    },
    (dialog) =>
      Dialog.Content(dialog, dialogRect, ({ rect }) => {
        paint(frame, rect, palette.overlay);

        // Subtle Esc badge on top border right
        const escBadge = " Esc ";
        if (dialogRect.columns >= 30) {
          text(
            frame,
            dialogRect.x + dialogRect.columns - widthOf(escBadge) - 2,
            dialogRect.y,
            escBadge,
            onSurface(palette.overlay, palette.muted),
            dialogRect,
          );
        }

        const innerX = rect.x + 1;
        const innerW = Math.max(10, rect.columns - 2);
        const overlayMuted = onSurface(palette.overlay, palette.muted);
        const overlayBorder = onSurface(palette.overlay, palette.border);
        const overlaySecondary = onSurface(palette.overlay, palette.secondary);

        // Row 0: Recessed search input well
        const wellRect: Rect = { x: innerX, y: rect.y, columns: innerW, rows: 1 };
        paint(frame, wellRect, palette.inputBg);
        text(
          frame,
          wellRect.x,
          wellRect.y,
          " ❯ ",
          onSurface(palette.inputBg, palette.primary),
          wellRect,
        );

        const countLabel = ` ${ranked.length}/${items.length} `;
        const countW = widthOf(countLabel);
        const fieldRect: Rect = {
          x: wellRect.x + 3,
          y: wellRect.y,
          columns: Math.max(6, wellRect.columns - 3 - countW - 1),
          rows: 1,
        };

        Input.Root(
          frame,
          {
            id: "command-query",
            label: "Find a command",
            autoFocus: true,
            value: state.query,
            placeholder: "Type a command, action, theme, or workspace…",
            onValueChange: (value) => {
              state.query = value;
              state.highlightedId = undefined;
              state.scrollOffset = 0;
            },
            onSubmit: executeHighlighted,
          },
          (input) => {
            Input.Field(input, fieldRect, (field) => {
              const val = field.state.value.get();
              const inputText = onSurface(palette.inputBg, palette.text);
              const inputPlaceholder = onSurface(palette.inputBg, palette.muted);
              const cursorStyle = onSurface(palette.inputBg, palette.primary);
              if (!val) {
                if (field.focused) {
                  text(frame, field.rect.x, field.rect.y, "▎", cursorStyle, field.rect);
                  text(
                    frame,
                    field.rect.x + 1,
                    field.rect.y,
                    truncate(field.props.placeholder ?? "", Math.max(1, field.rect.columns - 1)),
                    inputPlaceholder,
                    field.rect,
                  );
                } else {
                  text(
                    frame,
                    field.rect.x,
                    field.rect.y,
                    truncate(field.props.placeholder ?? "", field.rect.columns),
                    inputPlaceholder,
                    field.rect,
                  );
                }
              } else {
                const shown = truncate(val, Math.max(1, field.rect.columns - 1));
                const endX = text(frame, field.rect.x, field.rect.y, shown, inputText, field.rect);
                if (field.focused && endX < field.rect.x + field.rect.columns) {
                  text(frame, endX, field.rect.y, "▎", cursorStyle, field.rect);
                }
              }
            });
            if (!frame.focused.startsWith("command-query/")) {
              frame.focus("command-query/field");
            }
          },
        );

        drawRightAligned(
          frame,
          wellRect.x + wellRect.columns,
          wellRect.y,
          countLabel,
          onSurface(palette.inputBg, palette.muted),
          wellRect,
        );

        // Row 1: Category filter chips
        let nextY = rect.y + 1;
        const showCats = rect.rows >= 9;
        if (showCats) {
          const catRect: Rect = { x: innerX, y: nextY, columns: innerW, rows: 1 };
          let cx = catRect.x;
          for (const cat of PALETTE_CATEGORIES) {
            if (!availableCategories.has(cat)) continue;
            const active = state.category === cat;
            const chip = active ? ` ${cat} ` : ` ${cat} `;
            const w = widthOf(chip);
            if (cx + w > catRect.x + catRect.columns) break;
            const style = active ? palette.badge : overlayMuted;
            cx = text(frame, cx, catRect.y, chip, style, catRect) + 1;
          }
          nextY++;
        }

        // Divider rule below header
        text(frame, rect.x, nextY, "─".repeat(rect.columns), overlayBorder, rect);
        nextY++;

        // Reserve bottom rows for description bar (when room) + divider + footer hints
        const showDescription = rect.rows >= 10;
        const footerRows = showDescription ? 3 : 2;
        const listRows = Math.max(1, rect.y + rect.rows - footerRows - nextY);
        const listRect: Rect = {
          x: rect.x,
          y: nextY,
          columns: rect.columns,
          rows: listRows,
        };

        if (!ranked.length) {
          text(
            frame,
            listRect.x + 2,
            listRect.y + Math.min(1, listRows - 1),
            state.query.trim()
              ? `No matching commands for "${truncate(state.query.trim(), Math.max(10, listRect.columns - 30))}"`
              : "No matching commands in this category",
            overlayMuted,
            listRect,
          );
        } else {
          state.scrollOffset = scrollIntoView(
            state.scrollOffset,
            highlightedIdx,
            listRows,
            ranked.length,
          );
          const showScroll = ranked.length > listRows && listRect.columns >= 20;
          const rowCols = showScroll ? listRect.columns - 1 : listRect.columns;
          const visibleSlice = ranked.slice(state.scrollOffset, state.scrollOffset + listRows);
          const listItems: ListboxItem[] = visibleSlice.map((r) => ({
            value: r.item.id,
            label: r.item.title,
          }));

          Listbox.Root(
            frame,
            {
              id: "command-results",
              label: "Commands",
              items: listItems,
              value: "",
              highlighted: state.highlightedId ?? "",
              onHighlight: (val) => {
                state.highlightedId = val;
              },
              onValueChange: (val) => {
                const picked = ranked.find((r) => r.item.id === val)?.item;
                if (picked) {
                  recordRecentCommand(state, picked.id);
                  onClose();
                  onExecute(picked);
                }
              },
            },
            (list) => {
              Listbox.Content(list, listRect, (lContent) => {
                for (let i = 0; i < visibleSlice.length; i++) {
                  const entry = visibleSlice[i]!;
                  const action = entry.item;
                  const itemRect: Rect = {
                    x: lContent.rect.x,
                    y: lContent.rect.y + i,
                    columns: rowCols,
                    rows: 1,
                  };
                  Listbox.Item(
                    lContent,
                    itemRect,
                    (item) => {
                      const isHi = action.id === state.highlightedId;
                      const rowSurface = isHi ? palette.overlayHover : palette.overlay;
                      paint(frame, item.rect, rowSurface);

                      // Left accent rail on highlighted row
                      text(
                        frame,
                        item.rect.x,
                        item.rect.y,
                        isHi ? "▎" : " ",
                        onSurface(rowSurface, isHi ? palette.primary : palette.overlay),
                        item.rect,
                      );

                      // Category icon
                      const icon = CATEGORY_ICON[action.category];
                      text(
                        frame,
                        item.rect.x + 2,
                        item.rect.y,
                        icon,
                        onSurface(rowSurface, isHi ? palette.primary : palette.muted),
                        item.rect,
                      );

                      // Right-aligned shortcut keycap + category tag
                      const shortcutRaw = action.keys.length
                        ? action.keys.slice(0, 2).map(keyLabel).join(" / ")
                        : "";
                      const shortcutChip = shortcutRaw ? ` ${shortcutRaw} ` : "";
                      const catLabel =
                        entry.isRecent && !state.query.trim()
                          ? "recent"
                          : action.category.toLowerCase();
                      const rightEdge = item.rect.x + item.rect.columns - 1;
                      let rightCursor = rightEdge;

                      if (shortcutChip) {
                        const scW = widthOf(shortcutChip);
                        rightCursor -= scW;
                        text(
                          frame,
                          rightCursor,
                          item.rect.y,
                          shortcutChip,
                          isHi ? palette.keyCapActive : palette.keyCap,
                          item.rect,
                        );
                        rightCursor -= 1;
                      }

                      if (rightCursor - (item.rect.x + 18) > widthOf(catLabel) + 2) {
                        rightCursor -= widthOf(catLabel);
                        text(
                          frame,
                          rightCursor,
                          item.rect.y,
                          catLabel,
                          onSurface(
                            rowSurface,
                            entry.isRecent && !state.query.trim()
                              ? palette.primary
                              : isHi
                                ? palette.secondary
                                : palette.faint,
                          ),
                          item.rect,
                        );
                        rightCursor -= 2;
                      }

                      // Optional state badge (e.g. ON / OFF / SPLIT / ACTIVE)
                      const badgeText = action.badge ? ` ${action.badge} ` : "";
                      const badgeW = badgeText ? widthOf(badgeText) + 1 : 0;

                      const labelX = item.rect.x + 4;
                      const maxTitleW = Math.max(8, rightCursor - labelX - badgeW);
                      const labelClip: Rect = {
                        x: labelX,
                        y: item.rect.y,
                        columns: maxTitleW,
                        rows: 1,
                      };
                      const titleStyle = onSurface(
                        rowSurface,
                        isHi ? palette.overlayHover : palette.text,
                      );
                      const shownTitle = truncate(action.title, maxTitleW);
                      let afterTitleX: number;
                      if (state.query.trim()) {
                        afterTitleX = drawMatches(
                          frame,
                          labelX,
                          item.rect.y,
                          shownTitle,
                          state.query.trim(),
                          titleStyle,
                          labelClip,
                          palette.match,
                        );
                      } else {
                        afterTitleX = text(
                          frame,
                          labelX,
                          item.rect.y,
                          shownTitle,
                          titleStyle,
                          labelClip,
                        );
                      }

                      if (action.badge && afterTitleX + 1 + widthOf(badgeText) <= rightCursor) {
                        drawPill(
                          frame,
                          afterTitleX + 1,
                          item.rect.y,
                          action.badge,
                          badgeStyleFor(action.badgeTone, palette),
                          item.rect,
                        );
                      }
                    },
                    { value: action.id, label: action.title },
                  );
                }

                // Vertical scrollbar when list exceeds viewport
                if (showScroll) {
                  const sbX = lContent.rect.x + lContent.rect.columns - 1;
                  const thumbSize = Math.max(1, Math.round((listRows * listRows) / ranked.length));
                  const maxOff = Math.max(1, ranked.length - listRows);
                  const thumbTop = Math.min(
                    listRows - thumbSize,
                    Math.round((state.scrollOffset / maxOff) * (listRows - thumbSize)),
                  );
                  const trackStyle = onSurface(palette.overlay, palette.scrollbarTrack);
                  const thumbStyle = onSurface(palette.overlay, palette.scrollbarThumb);
                  for (let r = 0; r < listRows; r++) {
                    const isThumb = r >= thumbTop && r < thumbTop + thumbSize;
                    text(
                      frame,
                      sbX,
                      lContent.rect.y + r,
                      isThumb ? "┃" : "│",
                      isThumb ? thumbStyle : trackStyle,
                      lContent.rect,
                    );
                  }
                }
              });
            },
          );
        }

        // Bottom description preview + rule + keycap hints
        const footerY = rect.y + rect.rows - 1;
        const ruleY = footerY - 1;

        if (showDescription) {
          const descY = ruleY - 1;
          const activeItem = ranked[highlightedIdx]?.item;
          const descText = activeItem?.description
            ? `${CATEGORY_ICON[activeItem.category]} ${activeItem.description}`
            : activeItem
              ? `${CATEGORY_ICON[activeItem.category]} ${activeItem.category} · ${activeItem.title}`
              : "Type to search all rip4 commands, workspaces, themes, and toggles";
          text(frame, innerX, descY, truncate(descText, innerW), overlaySecondary, {
            x: innerX,
            y: descY,
            columns: innerW,
            rows: 1,
          });
        }

        text(frame, rect.x, ruleY, "─".repeat(rect.columns), overlayBorder, rect);
        drawKeyHints(
          frame,
          { x: innerX, y: footerY, columns: innerW, rows: 1 },
          [
            { key: "↑/↓", label: "move" },
            { key: "↵", label: "run" },
            { key: "Tab", label: "category" },
            { key: "Esc", label: "close" },
          ],
          palette,
          palette.overlay,
        );
      }),
  );
  enableOutsideDismiss(frame, { onClose });
}

/**
 * Dedicated Key Guide / Help overlay (`?` / `F1`) organized by section tabs with
 * `ScrollArea` and styled keycaps, distinct from the interactive Command Palette.
 */
export function drawKeyGuideDialog(
  frame: Frame,
  options: {
    open: boolean;
    tab: KeyGuideTab;
    entries: readonly KeyGuideEntry[];
    palette: Palette;
    onTabChange: (tab: KeyGuideTab) => void;
    onOpenPalette: () => void;
    onClose: () => void;
  },
): void {
  const { open, tab, entries, palette, onTabChange, onOpenPalette, onClose } = options;

  const dialogW = Math.min(86, Math.max(50, frame.rect.columns - 6));
  const dialogH = Math.min(26, Math.max(14, frame.rect.rows - 4));
  const dialogRect = center(frame.rect, dialogW, dialogH);

  if (open) {
    drawModalBackdrop(frame, dialogRect, palette);
  }

  const matchesTab = (entry: KeyGuideEntry): boolean => {
    if (tab === "all") return true;
    if (tab === "navigation") return entry.section === "Navigation";
    if (tab === "review") return entry.section === "Review";
    if (tab === "perforce") return entry.section === "Perforce";
    return entry.section === "Panels & AI" || entry.section === "App";
  };

  const filtered = entries.filter(matchesTab);

  // Build formatted rows with section headers when viewing All
  type GuideRow = { kind: "section"; title: string } | { kind: "binding"; entry: KeyGuideEntry };
  const rows: GuideRow[] = [];
  let lastSection = "";
  for (const entry of filtered) {
    if (tab === "all" && entry.section !== lastSection) {
      lastSection = entry.section;
      rows.push({ kind: "section", title: entry.section });
    }
    rows.push({ kind: "binding", entry });
  }

  Dialog.Root(
    frame,
    {
      id: "key-guide",
      label: "Key guide",
      open,
      title: " Key guide ",
      glyphs: palette.glyphs,
      style: { bg: palette.overlay.bg ?? "#181d26" },
      onOpenChange: (nextOpen) => {
        if (!nextOpen) onClose();
      },
      keys: (key: Key) => {
        if (key.name === "escape" || (key.name === "char" && key.alone && key.text === "?")) {
          onClose();
          return true;
        }
        if (
          matchesShortcut(key, "ctrl+p") ||
          (key.name === "char" && key.alone && key.text === "/")
        ) {
          onOpenPalette();
          return true;
        }
        if (key.name === "left" || key.name === "right") {
          const idx = KEY_GUIDE_TABS.findIndex((t) => t.value === tab);
          const step = key.name === "right" ? 1 : -1;
          const next = (idx + step + KEY_GUIDE_TABS.length) % KEY_GUIDE_TABS.length;
          onTabChange(KEY_GUIDE_TABS[next]!.value);
          return true;
        }
        return false;
      },
    },
    (dialog) =>
      Dialog.Content(dialog, dialogRect, ({ rect }) => {
        paint(frame, rect, palette.overlay);

        const innerX = rect.x + 1;
        const innerW = Math.max(12, rect.columns - 2);
        const overlayBorder = onSurface(palette.overlay, palette.border);
        const overlayMuted = onSurface(palette.overlay, palette.muted);
        const overlayText = onSurface(palette.overlay, palette.text);
        const overlayHeading = onSurface(palette.overlay, palette.titleFocused);

        // Row 0: Tabs
        Tabs.Root(
          frame,
          {
            id: "key-guide-tabs",
            label: "Key guide sections",
            items: [...KEY_GUIDE_TABS],
            value: tab,
            style: palette.overlay,
            onValueChange: (val) => onTabChange(val as KeyGuideTab),
          },
          (tabs) => {
            Tabs.List(tabs, { x: innerX, y: rect.y, columns: innerW, rows: 1 });
          },
        );

        // Row 1: Rule
        text(frame, rect.x, rect.y + 1, "─".repeat(rect.columns), overlayBorder, rect);

        // Scrollable bindings viewport
        const footerY = rect.y + rect.rows - 1;
        const ruleY = footerY - 1;
        const bodyY = rect.y + 2;
        const bodyRows = Math.max(1, ruleY - bodyY);
        const bodyRect: Rect = { x: innerX, y: bodyY, columns: innerW, rows: bodyRows };

        ScrollArea.Root(
          frame,
          {
            id: "key-guide-scroll",
            label: "Key bindings",
            autoFocus: true,
            total: rows.length,
            style: palette.overlay,
            glyphs: palette.glyphs,
          },
          (scroll) => {
            ScrollArea.Viewport(scroll, bodyRect, ({ rect: vp, state }) => {
              const start = state.offset.get();
              const keyColW = Math.min(20, Math.max(12, Math.floor(vp.columns * 0.28)));
              for (let i = 0; i < vp.rows; i++) {
                const row = rows[start + i];
                if (!row) break;
                const y = vp.y + i;
                if (row.kind === "section") {
                  text(frame, vp.x, y, row.title.toUpperCase(), overlayHeading, vp);
                } else {
                  const keyStr = row.entry.keys.length
                    ? row.entry.keys.map(keyLabel).join(" / ")
                    : "(palette)";
                  const cap = ` ${truncate(keyStr, Math.max(6, keyColW - 3))} `;
                  text(
                    frame,
                    vp.x,
                    y,
                    cap,
                    row.entry.active ? palette.keyCapActive : palette.keyCap,
                    vp,
                  );
                  const descX = vp.x + keyColW;
                  const descW = Math.max(8, vp.x + vp.columns - descX);
                  text(
                    frame,
                    descX,
                    y,
                    truncate(row.entry.title, descW),
                    row.entry.active ? overlayText : overlayMuted,
                    vp,
                  );
                }
              }
            });
            if (!frame.focused.startsWith("key-guide-scroll/")) {
              frame.focus("key-guide-scroll/viewport");
            }
          },
        );

        text(frame, rect.x, ruleY, "─".repeat(rect.columns), overlayBorder, rect);
        drawKeyHints(
          frame,
          { x: innerX, y: footerY, columns: innerW, rows: 1 },
          [
            { key: "←/→", label: "section" },
            { key: "↑/↓", label: "scroll" },
            { key: "Ctrl+P", label: "command palette" },
            { key: "Esc", label: "close" },
          ],
          palette,
          palette.overlay,
        );
      }),
  );
  enableOutsideDismiss(frame, { onClose });
}
