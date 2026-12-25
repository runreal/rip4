import type { ShellSnapshot, Theme as CoreTheme } from "@rip4/core";
import {
  center,
  createCanvas,
  Dialog,
  drawBox,
  drawCanvas,
  drawMeter,
  drawShader,
  drawSparkline,
  fill,
  Listbox,
  paint,
  rgb,
  setCell,
  split,
  Tabs,
  text,
  truncate,
  type Color,
  type Frame,
  type Key,
  type Rect,
  type StyleInput,
} from "tui";
import {
  drawKeyHints,
  drawModalBackdrop,
  drawPill,
  drawRightAligned,
  drawSurfaceBox,
  enableOutsideDismiss,
  onSurface,
} from "./modal-chrome.ts";
import { paletteFor, THEME_OPTIONS, type Palette } from "./theme.ts";

export type InsightsTab = "overview" | "churn" | "perf";

const INSIGHTS_TABS = [
  { value: "overview", label: "Overview" },
  { value: "churn", label: "Diff Churn" },
  { value: "perf", label: "Telemetry" },
] as const;

const brandCanvas = createCanvas();
const churnCanvas = createCanvas();
const perfCanvas = createCanvas();

const LOWER_BLOCK = 0x2584;
const UPPER_BLOCK = 0x2580;
const FULL_BLOCK = 0x2588;

function hexToFloatRgb(hex: number): [number, number, number] {
  return [((hex >> 16) & 0xff) / 255, ((hex >> 8) & 0xff) / 255, (hex & 0xff) / 255];
}

/**
 * Seam-free half-block pixel canvas renderer over an explicit card surface color.
 * Uses LOWER (▄) with fg=bottom, bg=top so monospace fonts render zero top-edge seams.
 */
function drawBlocksOnSurface(
  frame: Frame,
  rect: Rect,
  canvas: ReturnType<typeof createCanvas>,
  surfaceHex: number,
): void {
  const pixels = canvas.pixels();
  const width = canvas.width;
  const cols = Math.min(rect.columns, width);
  const rows = Math.min(rect.rows, canvas.height >> 1);
  const styles = frame.styles;

  for (let r = 0; r < rows; r++) {
    const y = rect.y + r;
    const topOffset = r * 2 * width;
    const botOffset = topOffset + width;
    for (let c = 0; c < cols; c++) {
      const top = pixels[topOffset + c] ?? -1;
      const bot = pixels[botOffset + c] ?? -1;
      if (top === -1 && bot === -1) continue;
      const x = rect.x + c;
      if (top === -1) {
        setCell(frame.cells, x, y, LOWER_BLOCK, styles.colors(bot, surfaceHex));
      } else if (bot === -1) {
        setCell(frame.cells, x, y, UPPER_BLOCK, styles.colors(top, surfaceHex));
      } else if (top === bot) {
        setCell(frame.cells, x, y, FULL_BLOCK, styles.colors(top, top));
      } else {
        setCell(frame.cells, x, y, LOWER_BLOCK, styles.colors(bot, top));
      }
    }
  }
}

/** Crisp 3-row sculptural block numerals for KPI cards (inspired by telemetry.ts). */
const BIG_DIGITS: Readonly<Record<string, readonly [string, string, string]>> = {
  "0": ["█▀▀█", "█  █", "█▄▄█"],
  "1": ["▄█ ", " █ ", "▄█▄"],
  "2": ["▀▀▀█", "█▀▀▀", "█▄▄▄"],
  "3": ["▀▀▀█", " ▀▀█", "▄▄▄█"],
  "4": ["█  █", "▀▀▀█", "   █"],
  "5": ["█▀▀▀", "▀▀▀█", "▄▄▄█"],
  "6": ["█▀▀▀", "█▀▀█", "█▄▄█"],
  "7": ["▀▀▀█", "   █", "   █"],
  "8": ["█▀▀█", "█▀▀█", "█▄▄█"],
  "9": ["█▀▀█", "▀▀▀█", "▄▄▄█"],
  "%": ["▀▄▀", " ▄ ", "▀ ▀"],
  "+": ["   ", "▄█▄", " ▀ "],
  "-": ["   ", "▀▀▀", "   "],
  " ": ["  ", "  ", "  "],
};

function drawBigNumber(
  frame: Frame,
  x: number,
  y: number,
  value: string,
  fg: Color,
  bg: Color,
  clip: Rect,
): number {
  const style = frame.styles.style({ fg, bg });
  let cx = x;
  for (let i = 0; i < value.length; i++) {
    const ch = value[i] ?? " ";
    const glyph = BIG_DIGITS[ch];
    if (!glyph) {
      text(frame, cx, y + 2, ch, style, clip);
      cx += 1;
      continue;
    }
    if (cx + glyph[0].length > clip.x + clip.columns) break;
    text(frame, cx, y, glyph[0], style, clip);
    text(frame, cx, y + 1, glyph[1], style, clip);
    text(frame, cx, y + 2, glyph[2], style, clip);
    cx += glyph[0].length + 1;
  }
  return cx;
}

/**
 * Draws the geometric RUNREAL BrandMark onto a half-block pixel Canvas:
 * - Upper-left beveled L-block: (199,43)->(442,43)->(442,206)->(199,206)->(199,369)->(37,369)->(37,206)->(199,43)
 * - Lower-right square block: (442,206)->(604,206)->(604,369)->(442,369)
 */
export function paintRunrealMarkCanvas(
  canvas: ReturnType<typeof createCanvas>,
  columns: number,
  rows: number,
  brandHex: number,
  bgHex: number,
): void {
  canvas.resize(columns, rows);
  const w = canvas.width;
  const h = canvas.height;
  canvas.rect(0, 0, w, h, bgHex);
  if (w < 6 || h < 4) return;

  // Aspect ratio of mark is ~567 x 326 (~1.74 : 1)
  const scale = Math.min((w - 2) / 567, (h - 2) / 326);
  const markW = 567 * scale;
  const markH = 326 * scale;
  const ox = Math.floor((w - markW) / 2);
  const oy = Math.floor((h - markH) / 2);

  for (let py = 0; py < h; py++) {
    const sy = 43 + (py - oy) / scale;
    if (sy < 43 || sy > 369) continue;
    for (let px = 0; px < w; px++) {
      const sx = 37 + (px - ox) / scale;
      if (sx < 37 || sx > 604) continue;

      const inUpperBar = sy >= 43 && sy <= 206 && sx >= 199 && sx <= 442;
      const inBevel = sy >= 43 && sy <= 206 && sx >= 37 && sx < 199 && sx - 37 + (sy - 43) >= 162;
      const inLeftLeg = sy > 206 && sy <= 369 && sx >= 37 && sx <= 199;
      const inRightSquare = sy >= 206 && sy <= 369 && sx >= 442 && sx <= 604;

      if (inUpperBar || inBevel || inLeftLeg || inRightSquare) {
        canvas.set(px, py, brandHex);
      }
    }
  }
}

/**
 * Ambient shader strip themed to the active palette (used on splash/connecting screen
 * and inside the Telemetry tab). Uses tui's `drawShader` half-block renderer.
 */
export function drawAmbientShader(frame: Frame, rect: Rect, palette: Palette): void {
  if (rect.columns < 4 || rect.rows < 1) return;
  const [br, bg, bb] = hexToFloatRgb(palette.rgb.bg);
  const [ar, ag, ab] = hexToFloatRgb(palette.rgb.brand);
  const [sr, sg, sb] = hexToFloatRgb(palette.rgb.surface);
  const t = (frame.time || 0) / 1000;
  const width = Math.max(1, rect.columns);
  const height = Math.max(1, rect.rows * 2);

  drawShader(frame, rect, (x, y) => {
    const nx = x / width;
    const ny = y / height;
    const wave1 = Math.sin(nx * 10 - t * 2.2 + ny * 3);
    const wave2 = Math.cos(nx * 6 + t * 1.4 - ny * 4);
    const pulse = 0.5 + 0.5 * Math.sin((wave1 + wave2) * 1.4);
    const edgeFade = Math.sin(nx * Math.PI) * Math.sin(ny * Math.PI);
    const intensity = Math.max(0, Math.min(1, pulse * edgeFade * 0.85));
    const mixR = br + (sr - br) * 0.35 + (ar - br) * intensity;
    const mixG = bg + (sg - bg) * 0.35 + (ag - bg) * intensity;
    const mixB = bb + (sb - bb) * 0.35 + (ab - bb) * intensity;
    return rgb(mixR, mixG, mixB);
  });
}

/**
 * Branded waiting / connecting splash view featuring the pixel-canvas RUNREAL mark,
 * ambient shader strip, and crisp status typography.
 */
export function drawBrandSplash(
  frame: Frame,
  rect: Rect,
  lines: readonly [string, StyleInput][],
  palette: Palette,
): void {
  if (rect.rows < 12 || rect.columns < 40) {
    const at = center(rect, Math.min(rect.columns, 72), Math.max(1, lines.length));
    lines.forEach(([line, style], row) =>
      text(frame, at.x, at.y + row, line, onSurface(palette.bg, style), at),
    );
    return;
  }

  const cardWidth = Math.min(70, rect.columns - 4);
  const cardHeight = Math.min(rect.rows - 2, 11 + Math.min(lines.length, 4));
  const card = center(rect, cardWidth, cardHeight);
  fill(frame.cells, card, frame.styles.style(palette.surface));
  const inside = drawBox(frame.cells, card, {
    border: palette.boxBorder,
    title: palette.brand === "runreal" ? " RUNREAL // rip4 " : " rip4 ",
    style: frame.styles.style(onSurface(palette.surface, palette.borderFocused)),
    titleStyle: frame.styles.style(onSurface(palette.surface, palette.brandMark)),
  });

  const [banner, statusArea] = split(inside, "rows", [6, -1]);
  if (banner && banner.rows >= 4) {
    const [markRect, waveRect] = split(banner, "columns", [16, -1], 1);
    if (markRect) {
      paintRunrealMarkCanvas(
        brandCanvas,
        markRect.columns,
        markRect.rows,
        palette.rgb.brand,
        palette.rgb.surface,
      );
      drawCanvas(frame, markRect, brandCanvas);
    }
    if (waveRect && waveRect.columns >= 8) {
      const [waveTop, captionRow] = split(waveRect, "rows", [-1, 2]);
      if (waveTop) drawAmbientShader(frame, waveTop, palette);
      if (captionRow) {
        text(
          frame,
          captionRow.x,
          captionRow.y,
          palette.brand === "runreal"
            ? "RUNREAL / PERFORCE WORKBENCH"
            : "RIP4 / PERFORCE WORKBENCH",
          onSurface(palette.surface, palette.titleFocused),
          captionRow,
        );
        text(
          frame,
          captionRow.x,
          captionRow.y + 1,
          `Theme: ${palette.name} · Ctrl+T themes · Ctrl+P cmds`,
          onSurface(palette.surface, palette.muted),
          captionRow,
        );
      }
    }
  }

  if (statusArea) {
    const rule = "─".repeat(Math.max(0, statusArea.columns));
    text(
      frame,
      statusArea.x,
      statusArea.y,
      rule,
      onSurface(palette.surface, palette.border),
      statusArea,
    );
    lines.forEach(([line, style], idx) => {
      if (idx + 1 < statusArea.rows) {
        text(
          frame,
          statusArea.x + 1,
          statusArea.y + 1 + idx,
          line,
          onSurface(palette.surface, style),
          statusArea,
        );
      }
    });
  }
}

/**
 * Proportional green/red diff churn bar drawn in a 1-row rect (e.g. `■■■■■■────`).
 */
export function drawChurnBar(
  frame: Frame,
  rect: Rect,
  additions: number,
  deletions: number,
  palette: Palette,
  surface: StyleInput = palette.surface,
): void {
  if (rect.columns <= 0 || rect.rows <= 0) return;
  const total = additions + deletions;
  const trackStyle = frame.styles.style(onSurface(surface, palette.faint));
  if (total <= 0) {
    for (let i = 0; i < rect.columns; i++) {
      setCell(frame.cells, rect.x + i, rect.y, 0x2500, trackStyle);
    }
    return;
  }
  const addCells =
    additions > 0 && deletions > 0
      ? Math.max(1, Math.min(rect.columns - 1, Math.round((additions / total) * rect.columns)))
      : additions > 0
        ? rect.columns
        : 0;
  const addStyle = frame.styles.style(onSurface(surface, palette.success));
  const delStyle = frame.styles.style(onSurface(surface, palette.error));
  for (let i = 0; i < rect.columns; i++) {
    setCell(frame.cells, rect.x + i, rect.y, 0x25a0, i < addCells ? addStyle : delStyle);
  }
}

/**
 * Renders the interactive Theme Studio modal (`Ctrl+T`) over a dimmed backdrop scrim
 * with live 3-tier surface swatches, diff tint preview, and RUNREAL brand mark.
 */
export function drawThemePickerDialog(
  frame: Frame,
  options: {
    current: CoreTheme;
    highlighted: CoreTheme;
    onHighlight: (theme: CoreTheme) => void;
    onSelect: (theme: CoreTheme) => void;
    onClose: () => void;
    palette: Palette;
  },
): void {
  const { current, highlighted, onHighlight, onSelect, onClose, palette } = options;
  const previewPalette = paletteFor(highlighted);

  const dialogRect = center(
    frame.rect,
    Math.min(78, Math.max(44, frame.rect.columns - 4)),
    Math.min(18, Math.max(12, frame.rect.rows - 4)),
  );
  drawModalBackdrop(frame, dialogRect, palette);

  Dialog.Root(
    frame,
    {
      id: "theme-picker",
      label: "Theme Studio",
      open: true,
      title: " Theme Studio ",
      glyphs: palette.glyphs,
      style: { bg: palette.overlay.bg ?? "#181d26" },
      onOpenChange: (open) => {
        if (!open) onClose();
      },
      keys: (key: Key) => {
        if (key.name === "char" && key.alone && key.text === "t") {
          const next: CoreTheme =
            highlighted === "runreal"
              ? "runreal-light"
              : highlighted === "runreal-light"
                ? "runreal"
                : highlighted === "dark"
                  ? "light"
                  : "dark";
          onHighlight(next);
          onSelect(next);
          return true;
        }
        return false;
      },
    },
    (dialog) =>
      Dialog.Content(dialog, dialogRect, ({ rect }) => {
        paint(frame, rect, palette.overlay);
        const overlayBorder = onSurface(palette.overlay, palette.border);
        const overlayMuted = onSurface(palette.overlay, palette.muted);
        const [body, ruleRow, foot] = split(rect, "rows", [-1, 1, 1]);
        const [listArea, previewArea] = split(
          {
            x: body!.x + 1,
            y: body!.y,
            columns: Math.max(20, body!.columns - 2),
            rows: body!.rows,
          },
          "columns",
          [24, -1],
          2,
        );

        if (listArea) {
          text(frame, listArea.x, listArea.y, "PALETTES", overlayMuted, listArea);
          const items = THEME_OPTIONS.map((opt) => ({
            value: opt.value,
            label: opt.label,
          }));
          Listbox.Root(
            frame,
            {
              id: "theme-picker-list",
              label: "Themes",
              autoFocus: true,
              items,
              value: current,
              highlighted,
              onHighlight: (value) => onHighlight(value as CoreTheme),
              onValueChange: (value) => onSelect(value as CoreTheme),
              activation: "manual",
            },
            (list) => {
              Listbox.Content(
                list,
                {
                  x: listArea.x,
                  y: listArea.y + 1,
                  columns: listArea.columns,
                  rows: Math.max(1, listArea.rows - 1),
                },
                (lContent) => {
                  for (let i = 0; i < THEME_OPTIONS.length && i < lContent.rect.rows; i++) {
                    const opt = THEME_OPTIONS[i]!;
                    const rowRect: Rect = {
                      x: lContent.rect.x,
                      y: lContent.rect.y + i,
                      columns: lContent.rect.columns,
                      rows: 1,
                    };
                    Listbox.Item(
                      lContent,
                      rowRect,
                      (item) => {
                        const isHi = opt.value === highlighted;
                        const isCur = opt.value === current;
                        const rowSurface = isHi ? palette.overlayHover : palette.overlay;
                        paint(frame, item.rect, rowSurface);
                        text(
                          frame,
                          item.rect.x,
                          item.rect.y,
                          isHi ? "▎" : " ",
                          onSurface(rowSurface, isHi ? palette.primary : palette.overlay),
                          item.rect,
                        );
                        text(
                          frame,
                          item.rect.x + 2,
                          item.rect.y,
                          "■",
                          onSurface(rowSurface, opt.palette.primary),
                          item.rect,
                        );
                        text(
                          frame,
                          item.rect.x + 4,
                          item.rect.y,
                          truncate(opt.label, Math.max(6, item.rect.columns - 7)),
                          onSurface(rowSurface, isHi ? palette.overlayHover : palette.text),
                          item.rect,
                        );
                        if (isCur) {
                          drawRightAligned(
                            frame,
                            item.rect.x + item.rect.columns - 1,
                            item.rect.y,
                            "●",
                            onSurface(rowSurface, palette.success),
                            item.rect,
                          );
                        }
                      },
                      { value: opt.value, label: opt.label },
                    );
                  }
                },
              );
              if (!frame.focused.startsWith("theme-picker-list/")) {
                frame.focus("theme-picker-list/content");
              }
            },
          );
        }

        if (previewArea && previewArea.columns >= 18) {
          fill(frame.cells, previewArea, frame.styles.style(previewPalette.bg));
          const inner = drawBox(frame.cells, previewArea, {
            border: previewPalette.boxBorder,
            title: ` ${previewPalette.name} `,
            style: frame.styles.style(onSurface(previewPalette.bg, previewPalette.borderFocused)),
            titleStyle: frame.styles.style(onSurface(previewPalette.bg, previewPalette.brandMark)),
          });

          let y = inner.y;
          if (inner.rows >= 6) {
            const markRect: Rect = {
              x: inner.x,
              y,
              columns: Math.min(12, inner.columns),
              rows: 3,
            };
            paintRunrealMarkCanvas(
              brandCanvas,
              markRect.columns,
              markRect.rows,
              previewPalette.rgb.brand,
              previewPalette.rgb.bg,
            );
            drawCanvas(frame, markRect, brandCanvas);

            const infoX = markRect.x + markRect.columns + 1;
            const infoRect: Rect = {
              x: infoX,
              y,
              columns: Math.max(0, inner.x + inner.columns - infoX),
              rows: 3,
            };
            if (infoRect.columns >= 8) {
              text(
                frame,
                infoRect.x,
                infoRect.y,
                previewPalette.brand === "runreal" ? "RUNREAL / rip4" : "rip4 Workbench",
                onSurface(previewPalette.bg, previewPalette.text),
                infoRect,
              );
              text(
                frame,
                infoRect.x,
                infoRect.y + 1,
                `Corners: ${previewPalette.boxBorder} · 3-tier surfaces`,
                onSurface(previewPalette.bg, previewPalette.muted),
                infoRect,
              );
              text(
                frame,
                infoRect.x,
                infoRect.y + 2,
                "● Active Focus",
                onSurface(previewPalette.bg, previewPalette.primary),
                infoRect,
              );
            }
            y += 4;
          }

          if (y < inner.y + inner.rows) {
            text(
              frame,
              inner.x,
              y,
              truncate(previewPalette.description, inner.columns),
              onSurface(previewPalette.bg, previewPalette.muted),
              inner,
            );
            y++;
          }

          // Live diff line preview using the previewed palette's exact tints
          if (y + 2 < inner.y + inner.rows) {
            y++;
            const delRect: Rect = { x: inner.x, y, columns: inner.columns, rows: 1 };
            paint(frame, delRect, previewPalette.delLine);
            text(frame, delRect.x, delRect.y, " - ", previewPalette.delSign, delRect);
            text(
              frame,
              delRect.x + 3,
              delRect.y,
              truncate("const oldTheme = defaultBox()", Math.max(1, delRect.columns - 3)),
              previewPalette.delLine,
              delRect,
            );
            y++;
            const addRect: Rect = { x: inner.x, y, columns: inner.columns, rows: 1 };
            paint(frame, addRect, previewPalette.addLine);
            text(frame, addRect.x, addRect.y, " + ", previewPalette.addSign, addRect);
            text(
              frame,
              addRect.x + 3,
              addRect.y,
              truncate(
                `const theme = paletteFor("${previewPalette.mode}")`,
                Math.max(1, addRect.columns - 3),
              ),
              previewPalette.addLine,
              addRect,
            );
          }

          // Live semantic & surface token swatches
          if (y + 2 < inner.y + inner.rows) {
            const swatches: readonly [string, StyleInput][] = [
              [" BRAND ", previewPalette.badge],
              [" OK ", previewPalette.pillSuccess],
              [" WARN ", previewPalette.pillWarning],
              [" ERR ", previewPalette.pillError],
            ];
            let sx = inner.x;
            for (const [label, style] of swatches) {
              if (sx + label.length > inner.x + inner.columns) break;
              sx = text(frame, sx, y + 2, label, style, inner) + 1;
            }
          }
        }

        if (ruleRow) {
          text(frame, ruleRow.x, ruleRow.y, "─".repeat(ruleRow.columns), overlayBorder, ruleRow);
        }
        if (foot) {
          drawKeyHints(
            frame,
            { x: foot.x + 1, y: foot.y, columns: Math.max(1, foot.columns - 2), rows: 1 },
            [
              { key: "↑/↓", label: "preview" },
              { key: "↵", label: "apply" },
              { key: "t", label: "light/dark" },
              { key: "Esc", label: "close" },
            ],
            palette,
            palette.overlay,
          );
        }
      }),
  );
  enableOutsideDismiss(frame, { onClose });
}

/**
 * Interactive Workspace Insights & Telemetry modal (`Shift+I`) over a dimmed scrim
 * using `Tabs`, sculptural KPI cards, `drawMeter`, `drawSparkline`, seam-free
 * half-block `createCanvas`, `createChart`, and `drawShader`.
 */
export function drawInsightsDialog(
  frame: Frame,
  options: {
    snapshot: ShellSnapshot;
    reviewedCount: number;
    tab: InsightsTab;
    onTabChange: (tab: InsightsTab) => void;
    frameDeltas: readonly number[];
    onClose: () => void;
    palette: Palette;
  },
): void {
  const { snapshot, tab, onTabChange, frameDeltas, onClose, palette } = options;

  const dialogRect = center(
    frame.rect,
    Math.min(92, Math.max(50, frame.rect.columns - 4)),
    Math.min(26, Math.max(16, frame.rect.rows - 4)),
  );
  drawModalBackdrop(frame, dialogRect, palette);

  Dialog.Root(
    frame,
    {
      id: "workspace-insights",
      label: "Workspace Insights",
      open: true,
      title: ` Workspace Insights · ${snapshot.client || "rip4"} `,
      glyphs: palette.glyphs,
      style: { bg: palette.overlay.bg ?? "#181d26" },
      onOpenChange: (open) => {
        if (!open) onClose();
      },
    },
    (dialog) =>
      Dialog.Content(dialog, dialogRect, ({ rect }) => {
        paint(frame, rect, palette.overlay);
        const overlayBorder = onSurface(palette.overlay, palette.border);
        const [tabBar, body, ruleRow, foot] = split(rect, "rows", [2, -1, 1, 1]);

        if (tabBar) {
          Tabs.Root(
            frame,
            {
              id: "insights-tabs",
              label: "Insights views",
              autoFocus: true,
              items: [...INSIGHTS_TABS],
              value: tab,
              style: palette.overlay,
              onValueChange: (value) => onTabChange(value as InsightsTab),
            },
            (tabs) => {
              Tabs.List(tabs, {
                x: tabBar.x + 1,
                y: tabBar.y,
                columns: Math.max(10, tabBar.columns - 2),
                rows: 1,
              });
              if (!frame.focused.startsWith("insights-tabs/")) {
                frame.focus("insights-tabs/list");
              }
            },
          );
          text(
            frame,
            tabBar.x,
            tabBar.y + 1,
            "─".repeat(Math.max(0, tabBar.columns)),
            overlayBorder,
            tabBar,
          );
        }

        if (body) {
          const paddedBody: Rect = {
            x: body.x + 1,
            y: body.y,
            columns: Math.max(12, body.columns - 2),
            rows: body.rows,
          };
          if (tab === "overview")
            drawInsightsOverview(frame, paddedBody, snapshot, options.reviewedCount, palette);
          else if (tab === "churn") drawInsightsChurn(frame, paddedBody, snapshot, palette);
          else drawInsightsPerf(frame, paddedBody, frameDeltas, palette);
        }

        if (ruleRow) {
          text(frame, ruleRow.x, ruleRow.y, "─".repeat(ruleRow.columns), overlayBorder, ruleRow);
        }
        if (foot) {
          drawKeyHints(
            frame,
            { x: foot.x + 1, y: foot.y, columns: Math.max(1, foot.columns - 2), rows: 1 },
            [
              { key: "←/→", label: "switch tab" },
              { key: "Esc", label: "close" },
            ],
            palette,
            palette.overlay,
          );
        }
      }),
  );
  enableOutsideDismiss(frame, { onClose });
}

function drawInsightsOverview(
  frame: Frame,
  rect: Rect,
  snapshot: ShellSnapshot,
  reviewedCount: number,
  palette: Palette,
): void {
  const files = snapshot.review?.files ?? [];
  const totalFiles = files.length;
  const ratio = totalFiles > 0 ? Math.min(1, reviewedCount / totalFiles) : 0;

  let adds = 0;
  let dels = 0;
  let nAdd = 0;
  let nEdit = 0;
  let nDel = 0;
  let nOther = 0;
  for (const f of files) {
    const c = snapshot.reviewCounts[f.identity.key];
    if (c) {
      adds += c.additions;
      dels += c.deletions;
    }
    if (f.action === "add") nAdd++;
    else if (f.action === "edit") nEdit++;
    else if (f.action === "delete") nDel++;
    else nOther++;
  }

  let y = rect.y;
  const overlayTitle = onSurface(palette.overlay, palette.titleFocused);
  const overlayMuted = onSurface(palette.overlay, palette.muted);
  const overlayText = onSurface(palette.overlay, palette.text);

  // Sculptural KPI strip when there's enough vertical & horizontal room
  if (rect.rows >= 17 && rect.columns >= 64) {
    const kpiRect: Rect = { x: rect.x, y, columns: rect.columns, rows: 6 };
    const [k1, k2, k3] = split(kpiRect, "columns", [-1, -1, -1], 1);
    const drawKpi = (box: Rect, label: string, big: string, accentFg: Color, sub: string) => {
      const inner = drawSurfaceBox(frame, box, palette, { surface: palette.surface });
      text(
        frame,
        inner.x + 1,
        inner.y,
        truncate(label, inner.columns - 1),
        onSurface(palette.surface, palette.muted),
        inner,
      );
      drawRightAligned(
        frame,
        inner.x + inner.columns - 1,
        inner.y,
        truncate(sub, Math.max(4, inner.columns - label.length - 3)),
        onSurface(palette.surface, palette.muted),
        inner,
      );
      drawBigNumber(
        frame,
        inner.x + 1,
        inner.y + 1,
        big,
        accentFg,
        palette.surface.bg ?? "#111318",
        inner,
      );
    };
    drawKpi(
      k1!,
      "REVIEWED",
      `${Math.round(ratio * 100)}%`,
      ratio >= 1 && totalFiles > 0
        ? (palette.success.fg ?? "#3ecf8e")
        : (palette.primary.fg ?? "#52a8ff"),
      `${reviewedCount}/${totalFiles}`,
    );
    drawKpi(k2!, "LINES ADDED", `+${adds}`, palette.success.fg ?? "#3ecf8e", `${totalFiles} files`);
    drawKpi(
      k3!,
      "LINES REMOVED",
      `-${dels}`,
      palette.error.fg ?? "#ff6166",
      `${snapshot.queue.length} CLs`,
    );
    y += 7;
  }

  text(frame, rect.x, y, "REVIEW COMPLETION", overlayTitle, rect);
  const pct = `${Math.round(ratio * 100)}% (${reviewedCount}/${totalFiles} files)`;
  drawRightAligned(
    frame,
    rect.x + rect.columns,
    y,
    pct,
    onSurface(palette.overlay, ratio >= 1 && totalFiles > 0 ? palette.success : palette.muted),
    rect,
  );
  y++;
  if (y < rect.y + rect.rows) {
    drawMeter(frame, { x: rect.x, y, columns: rect.columns, rows: 1 }, ratio, {
      style: onSurface(
        palette.overlay,
        ratio >= 1 && totalFiles > 0 ? palette.success : palette.primary,
      ),
      track: onSurface(palette.overlay, palette.faint),
    });
    y += 2;
  }

  if (y + 1 < rect.y + rect.rows) {
    text(frame, rect.x, y, "DIFF CHURN BALANCE", overlayTitle, rect);
    const churnLabel = `+${adds}  -${dels}`;
    drawRightAligned(frame, rect.x + rect.columns, y, churnLabel, overlayText, rect);
    y++;
    drawChurnBar(
      frame,
      { x: rect.x, y, columns: rect.columns, rows: 1 },
      adds,
      dels,
      palette,
      palette.overlay,
    );
    y += 2;
  }

  if (y + 1 < rect.y + rect.rows) {
    text(frame, rect.x, y, "FILE ACTIONS", overlayTitle, rect);
    y++;
    let x = rect.x;
    x = drawPill(frame, x, y, `+Add ${nAdd}`, palette.pillSuccess, rect) + 1;
    x = drawPill(frame, x, y, `~Edit ${nEdit}`, palette.pillWarning, rect) + 1;
    x = drawPill(frame, x, y, `-Del ${nDel}`, palette.pillError, rect) + 1;
    if (nOther > 0) drawPill(frame, x, y, `*Other ${nOther}`, palette.pillMuted, rect);
    y += 2;
  }

  if (y + 1 < rect.y + rect.rows) {
    const queue = snapshot.queue;
    const pendingCount = queue.filter((e) => e.source.kind === "pending").length;
    const shelvedCount = queue.filter((e) => e.source.kind === "shelved").length;
    text(
      frame,
      rect.x,
      y,
      `QUEUE ACTIVITY (${queue.length} CLs · ${pendingCount} pending · ${shelvedCount} shelved)`,
      overlayTitle,
      rect,
    );
    y++;
    const series = queue.slice(0, Math.max(8, rect.columns)).map((entry, idx) => {
      const descLen = entry.title.length;
      const base = entry.source.kind === "shelved" ? 3 : 2;
      return Math.max(1, base + (descLen % 7) + (idx === 0 ? 2 : 0));
    });
    if (series.length > 0) {
      drawSparkline(frame, { x: rect.x, y, columns: rect.columns, rows: 1 }, series, {
        style: onSurface(palette.overlay, palette.chartPrimary),
      });
    } else {
      text(frame, rect.x, y, "No changelists in queue.", overlayMuted, rect);
    }
  }
}

function drawInsightsChurn(
  frame: Frame,
  rect: Rect,
  snapshot: ShellSnapshot,
  palette: Palette,
): void {
  const overlayMuted = onSurface(palette.overlay, palette.muted);
  const overlayTitle = onSurface(palette.overlay, palette.titleFocused);
  const overlayText = onSurface(palette.overlay, palette.text);

  const files = snapshot.review?.files ?? [];
  const entries = files
    .map((f) => {
      const c = snapshot.reviewCounts[f.identity.key];
      const add = c?.additions ?? 0;
      const del = c?.deletions ?? 0;
      const path = f.identity.path || f.identity.key;
      const name = path.split("/").pop() ?? path;
      return { name, add, del, total: add + del };
    })
    .sort((a, b) => b.total - a.total);

  if (!entries.length) {
    text(
      frame,
      rect.x,
      rect.y,
      "Open a changelist review to inspect per-file churn.",
      overlayMuted,
      rect,
    );
    return;
  }

  const [chartArea, listArea] = split(
    rect,
    "rows",
    [Math.min(8, Math.max(4, Math.floor(rect.rows / 2))), -1],
    1,
  );
  const maxChurn = Math.max(1, ...entries.map((e) => e.total));

  if (chartArea && chartArea.rows >= 3 && chartArea.columns >= 12) {
    const [hdr, plot] = split(chartArea, "rows", [1, -1]);
    if (hdr) {
      text(
        frame,
        hdr.x,
        hdr.y,
        `TOP FILES CHURN DISTRIBUTION (max ${maxChurn} lines)`,
        overlayTitle,
        hdr,
      );
    }
    if (plot && plot.rows >= 2) {
      paint(frame, plot, palette.surface);
      churnCanvas.resize(plot.columns, plot.rows);
      churnCanvas.clear();
      const count = Math.min(entries.length, Math.max(1, Math.floor(plot.columns / 3)));
      const barW = Math.max(1, Math.floor((plot.columns - count) / count));
      for (let i = 0; i < count; i++) {
        const item = entries[i]!;
        const totalH = Math.max(1, Math.round((item.total / maxChurn) * (churnCanvas.height - 1)));
        const addH = item.total > 0 ? Math.round((item.add / item.total) * totalH) : 0;
        const delH = totalH - addH;
        const x0 = i * (barW + 1);
        const yBottom = churnCanvas.height;
        if (delH > 0) {
          churnCanvas.rect(x0, yBottom - delH, barW, delH, palette.rgb.error);
        }
        if (addH > 0) {
          churnCanvas.rect(x0, yBottom - delH - addH, barW, addH, palette.rgb.success);
        }
      }
      drawBlocksOnSurface(frame, plot, churnCanvas, palette.rgb.surface);
    }
  }

  if (listArea) {
    const maxRows = listArea.rows;
    for (let i = 0; i < Math.min(entries.length, maxRows); i++) {
      const e = entries[i]!;
      const y = listArea.y + i;
      const barWidth = Math.min(18, Math.max(6, Math.floor(listArea.columns * 0.25)));
      const stats = `+${e.add} -${e.del}`;
      const nameWidth = Math.max(8, listArea.columns - barWidth - stats.length - 4);
      let x = text(
        frame,
        listArea.x,
        y,
        truncate(e.name, nameWidth).padEnd(nameWidth),
        overlayText,
        listArea,
      );
      x = text(frame, x + 1, y, `+${e.add}`, onSurface(palette.overlay, palette.success), listArea);
      x = text(frame, x + 1, y, `-${e.del}`, onSurface(palette.overlay, palette.error), listArea);
      const barX = listArea.x + listArea.columns - barWidth;
      if (barX > x + 1) {
        drawChurnBar(
          frame,
          { x: barX, y, columns: barWidth, rows: 1 },
          e.add,
          e.del,
          palette,
          palette.overlay,
        );
      }
    }
  }
}

function drawInsightsPerf(
  frame: Frame,
  rect: Rect,
  frameDeltas: readonly number[],
  palette: Palette,
): void {
  const overlayTitle = onSurface(palette.overlay, palette.titleFocused);
  const overlayMuted = onSurface(palette.overlay, palette.muted);
  const [top, middle, bottom] = split(rect, "rows", [3, -1, 4], 1);

  if (top) {
    const fps = frame.fps || 60;
    const avgMs =
      frameDeltas.length > 0 ? frameDeltas.reduce((acc, v) => acc + v, 0) / frameDeltas.length : 0;
    text(
      frame,
      top.x,
      top.y,
      `RENDER TELEMETRY · ${fps} fps · avg ${avgMs.toFixed(1)}ms · Theme: ${palette.name}`,
      overlayTitle,
      top,
    );
    drawMeter(
      frame,
      { x: top.x, y: top.y + 1, columns: top.columns, rows: 1 },
      Math.min(1, fps / 60),
      {
        style: onSurface(palette.overlay, palette.primary),
        track: onSurface(palette.overlay, palette.faint),
      },
    );
    if (frameDeltas.length > 0) {
      drawSparkline(
        frame,
        { x: top.x, y: top.y + 2, columns: top.columns, rows: 1 },
        [...frameDeltas],
        {
          max: 50,
          style: onSurface(palette.overlay, palette.chartPrimary),
        },
      );
    }
  }

  if (middle && middle.rows >= 3 && middle.columns >= 12) {
    const samples =
      frameDeltas.length >= 2
        ? [...frameDeltas]
        : [3.2, 4.1, 3.8, 5.4, 4.2, 3.6, 4.9, 3.5, 4.0, 3.3, 4.6, 3.9];
    const maxVal = Math.max(20, ...samples);
    const gutter = 5;
    const axisStyle = onSurface(palette.overlay, palette.muted);
    text(frame, middle.x, middle.y, `${Math.round(maxVal)}ms`.padStart(4), axisStyle, middle);
    text(frame, middle.x, middle.y + middle.rows - 1, " 0ms", axisStyle, middle);
    for (let r = 0; r < middle.rows; r++) {
      setCell(
        frame.cells,
        middle.x + 4,
        middle.y + r,
        r === 0 || r === middle.rows - 1 ? 0x2524 : 0x2502,
        frame.styles.style(axisStyle),
      );
    }
    const plot: Rect = {
      x: middle.x + gutter,
      y: middle.y,
      columns: Math.max(4, middle.columns - gutter),
      rows: middle.rows,
    };
    paint(frame, plot, palette.surface);
    perfCanvas.resize(plot.columns, plot.rows);
    perfCanvas.clear();
    const pw = perfCanvas.width;
    const ph = perfCanvas.height;
    // Draw 16.6ms 60fps reference budget line
    const budgetY = Math.max(0, Math.min(ph - 1, Math.round((1 - 16.6 / maxVal) * (ph - 1))));
    for (let px = 0; px < pw; px += 2) {
      perfCanvas.set(px, budgetY, palette.rgb.border);
    }
    // Draw smooth filled area + crisp crest for frame deltas
    for (let px = 0; px < pw; px++) {
      const t = pw > 1 ? (px / (pw - 1)) * (samples.length - 1) : 0;
      const i0 = Math.floor(t);
      const i1 = Math.min(samples.length - 1, i0 + 1);
      const frac = t - i0;
      const v = samples[i0]! + (samples[i1]! - samples[i0]!) * frac;
      const topY = Math.max(0, Math.min(ph - 1, Math.round((1 - v / maxVal) * (ph - 1))));
      for (let py = topY + 1; py < ph; py++) {
        perfCanvas.set(px, py, palette.rgb.border);
      }
      perfCanvas.set(px, topY, palette.rgb.brand);
    }
    drawBlocksOnSurface(frame, plot, perfCanvas, palette.rgb.surface);
  }

  if (bottom && bottom.rows >= 2) {
    const [lbl, shaderRect] = split(bottom, "rows", [1, -1]);
    if (lbl) {
      text(frame, lbl.x, lbl.y, "TRUE-COLOR SHADER SURFACE", overlayMuted, lbl);
    }
    if (shaderRect) {
      drawAmbientShader(frame, shaderRect, palette);
    }
  }
}
