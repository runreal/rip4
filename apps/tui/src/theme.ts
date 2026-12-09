import {
  defaultTheme,
  type Border,
  type Color,
  type Glyphs,
  type Spacing,
  type StyleInput,
  type Theme,
} from "tui";
import type { Theme as CoreTheme } from "@rip4/core";
import type { SyntaxTokenKind } from "./syntax.ts";

export type SyntaxPalette = Readonly<Record<SyntaxTokenKind, Color>>;

export interface PaletteRgb {
  readonly bg: number;
  readonly surface: number;
  readonly overlay: number;
  readonly scrimTarget: number;
  readonly border: number;
  readonly brand: number;
  readonly accent: number;
  readonly text: number;
  readonly muted: number;
  readonly success: number;
  readonly warning: number;
  readonly error: number;
}

export interface Palette {
  readonly mode: CoreTheme;
  readonly name: string;
  readonly description: string;
  readonly brand: "default" | "runreal";
  readonly light: boolean;
  readonly boxBorder: Border;
  readonly tui: Theme;
  readonly glyphs: Partial<Glyphs>;
  readonly spacing: Partial<Spacing>;
  readonly rgb: PaletteRgb;
  readonly brandMark: StyleInput;
  readonly chartPrimary: StyleInput;
  readonly chartSecondary: StyleInput;
  /** Tier 1: Base canvas background. */
  readonly bg: StyleInput;
  /** Tier 2: Raised panels, sidebars, cards. */
  readonly surface: StyleInput;
  /** Tier 3: Floating dialogs, command palette, popovers. */
  readonly overlay: StyleInput;
  /** Highlighted row inside a floating overlay dialog. */
  readonly overlayHover: StyleInput;
  /** Recessed input well inside search bars and modals. */
  readonly inputBg: StyleInput;
  /** Drop shadow style rendered behind floating dialogs. */
  readonly shadow: StyleInput;
  readonly headerBg: StyleInput;
  readonly footerBg: StyleInput;
  readonly badge: StyleInput;
  readonly badgeMuted: StyleInput;
  readonly badgeAccent: StyleInput;
  readonly pillPrimary: StyleInput;
  readonly pillSuccess: StyleInput;
  readonly pillWarning: StyleInput;
  readonly pillError: StyleInput;
  readonly pillMuted: StyleInput;
  readonly text: StyleInput;
  readonly secondary: StyleInput;
  readonly muted: StyleInput;
  readonly faint: StyleInput;
  readonly primary: StyleInput;
  readonly border: StyleInput;
  readonly borderFocused: StyleInput;
  readonly title: StyleInput;
  readonly titleFocused: StyleInput;
  readonly rowHighlight: StyleInput;
  readonly rowHighlightFocused: StyleInput;
  readonly rowSelected: StyleInput;
  readonly addLine: StyleInput;
  readonly addSign: StyleInput;
  readonly addWord: StyleInput;
  readonly delLine: StyleInput;
  readonly delSign: StyleInput;
  readonly delWord: StyleInput;
  readonly hunk: StyleInput;
  readonly gutter: StyleInput;
  readonly gutterCursor: StyleInput;
  readonly cursorRow: StyleInput;
  readonly visualRow: StyleInput;
  readonly visualGutter: StyleInput;
  readonly fileHeader: StyleInput;
  readonly fileHeaderFocused: StyleInput;
  readonly semanticHeader: StyleInput;
  readonly semanticStructural: StyleInput;
  readonly watchBadge: StyleInput;
  readonly dirName: StyleInput;
  readonly syntax: SyntaxPalette;
  readonly match: StyleInput;
  readonly error: StyleInput;
  readonly warning: StyleInput;
  readonly success: StyleInput;
  readonly shelved: StyleInput;
  readonly pending: StyleInput;
  readonly submitted: StyleInput;
  readonly reviewed: StyleInput;
  readonly scrollbarTrack: StyleInput;
  readonly scrollbarThumb: StyleInput;
  readonly keyCap: StyleInput;
  readonly keyCapActive: StyleInput;
}

const SHARED_SPACING: Partial<Spacing> = {
  gap: 1,
  padding: 1,
  indent: 2,
  columnGap: 1,
};

function makeGlyphs(border: Border): Partial<Glyphs> {
  return {
    border,
    selected: "▸",
    check: "✓",
    expanded: "▾",
    collapsed: "▸",
    scrollThumb: "┃",
    scrollTrack: "│",
  };
}

const DARK: Palette = {
  mode: "dark",
  name: "DARK",
  description: "High-contrast obsidian with cobalt focus",
  brand: "default",
  light: false,
  boxBorder: "rounded",
  glyphs: makeGlyphs("rounded"),
  spacing: SHARED_SPACING,
  tui: {
    ...defaultTheme,
    primary: { fg: "#52a8ff", bg: "#181d26", bold: true },
    success: { fg: "#3ecf8e", bg: "#181d26", bold: true },
    destructive: { fg: "#ff6166", bg: "#181d26", bold: true },
    warning: { fg: "#f5a623", bg: "#181d26", bold: true },
    info: { fg: "#60a5fa", bg: "#181d26" },
    muted: { fg: "#8b949e", bg: "#181d26" },
    disabled: { fg: "#525866", bg: "#181d26" },
    hover: { fg: "#ededed", bg: "#202736" },
    active: { fg: "#52a8ff", bg: "#181d26", bold: true, underline: true },
    highlight: { fg: "#ffffff", bg: "#1e3a5f", bold: true },
    selected: { fg: "#60a5fa", bg: "#181d26", bold: true },
    selection: { fg: "#ededed", bg: "#1e293b" },
    code: { fg: "#93c5fd", bg: "#131720" },
    link: { fg: "#52a8ff", bg: "#181d26", underline: true },
    heading: { fg: "#f3f4f6", bg: "#181d26", bold: true },
    border: { fg: "#465875", bg: "#181d26" },
    focusBorder: { fg: "#52a8ff", bg: "#181d26", bold: true },
    match: { fg: "#0a0a0a", bg: "#f5a623", bold: true },
    surface: { fg: "#ededed", bg: "#181d26" },
  },
  rgb: {
    bg: 0x0a0a0a,
    surface: 0x111318,
    overlay: 0x181d26,
    scrimTarget: 0x040507,
    border: 0x2b313c,
    brand: 0x3291ff,
    accent: 0x60a5fa,
    text: 0xededed,
    muted: 0x787878,
    success: 0x3ecf8e,
    warning: 0xf5a623,
    error: 0xff6166,
  },
  brandMark: { fg: "#3291ff", bold: true },
  chartPrimary: { fg: "#52a8ff" },
  chartSecondary: { fg: "#3ecf8e" },
  bg: { bg: "#0a0a0a", fg: "#ededed" },
  surface: { bg: "#111318", fg: "#ededed" },
  overlay: { bg: "#181d26", fg: "#ededed" },
  overlayHover: { bg: "#223047", fg: "#ffffff", bold: true },
  inputBg: { bg: "#0f1218", fg: "#ededed" },
  shadow: { bg: "#050608", fg: "#1c212b" },
  headerBg: { bg: "#111318", fg: "#ededed" },
  footerBg: { bg: "#0e1015", fg: "#8b949e" },
  badge: { fg: "#0a0a0a", bg: "#3291ff", bold: true },
  badgeMuted: { fg: "#d4d4d4", bg: "#20242c" },
  badgeAccent: { fg: "#ffffff", bg: "#1d4ed8", bold: true },
  pillPrimary: { fg: "#60a5fa", bg: "#132238", bold: true },
  pillSuccess: { fg: "#3ecf8e", bg: "#0e261c", bold: true },
  pillWarning: { fg: "#f5a623", bg: "#291f0e", bold: true },
  pillError: { fg: "#ff6166", bg: "#2e1216", bold: true },
  pillMuted: { fg: "#9ca3af", bg: "#1c2028" },
  text: { fg: "#ededed" },
  secondary: { fg: "#a1a1aa" },
  muted: { fg: "#7e8591" },
  faint: { fg: "#464c58" },
  primary: { fg: "#52a8ff", bold: true },
  border: { fg: "#2b313c" },
  borderFocused: { fg: "#52a8ff" },
  title: { fg: "#b4bcc8", bold: true },
  titleFocused: { fg: "#60a5fa", bold: true },
  rowHighlight: { fg: "#ededed", bg: "#1a2230" },
  rowHighlightFocused: { fg: "#ffffff", bg: "#1e3a5f", bold: true },
  rowSelected: { fg: "#60a5fa", bold: true },
  addLine: { fg: "#86efac", bg: "#0c2216" },
  addSign: { fg: "#3ecf8e", bg: "#0c2216", bold: true },
  addWord: { fg: "#dcfce7", bg: "#165230", bold: true },
  delLine: { fg: "#fca5a5", bg: "#281114" },
  delSign: { fg: "#ff6166", bg: "#281114", bold: true },
  delWord: { fg: "#fee2e2", bg: "#631e24", bold: true },
  hunk: { fg: "#56b6c2", bg: "#121d24" },
  gutter: { fg: "#787878" },
  gutterCursor: { fg: "#52a8ff", bold: true },
  cursorRow: { bg: "#171c26" },
  visualRow: { bg: "#1d3557" },
  visualGutter: { fg: "#60a5fa", bg: "#1d3557", bold: true },
  fileHeader: { fg: "#e2e8f0", bg: "#1a2230", bold: true },
  fileHeaderFocused: { fg: "#ffffff", bg: "#1e3a5f", bold: true },
  semanticHeader: { fg: "#e9d5ff", bg: "#1f1633", bold: true },
  semanticStructural: { fg: "#93c5fd", bg: "#132030", bold: true },
  watchBadge: { fg: "#0a0a0a", bg: "#3ecf8e", bold: true },
  dirName: { fg: "#7dd3fc", bold: true },
  syntax: {
    keyword: "#c084fc",
    type: "#38bdf8",
    string: "#fbbf24",
    number: "#fb923c",
    comment: "#737373",
    function: "#60a5fa",
    preprocessor: "#f472b6",
  },
  match: { fg: "#000000", bg: "#f5a623", bold: true },
  error: { fg: "#ff6166", bold: true },
  warning: { fg: "#f5a623" },
  success: { fg: "#3ecf8e", bold: true },
  shelved: { fg: "#f5a623", bold: true },
  pending: { fg: "#52a8ff", bold: true },
  submitted: { fg: "#3ecf8e" },
  reviewed: { fg: "#3ecf8e", bold: true },
  scrollbarTrack: { fg: "#232833" },
  scrollbarThumb: { fg: "#5b6475" },
  keyCap: { fg: "#d4dae4", bg: "#222834", bold: true },
  keyCapActive: { fg: "#60a5fa", bg: "#142640", bold: true },
};

const LIGHT: Palette = {
  mode: "light",
  name: "LIGHT",
  description: "Crisp daylight paper with electric blue focus",
  brand: "default",
  light: true,
  boxBorder: "rounded",
  glyphs: makeGlyphs("rounded"),
  spacing: SHARED_SPACING,
  tui: {
    ...defaultTheme,
    primary: { fg: "#0070f3", bg: "#ffffff", bold: true },
    success: { fg: "#15803d", bg: "#ffffff", bold: true },
    destructive: { fg: "#dc2626", bg: "#ffffff", bold: true },
    warning: { fg: "#b45309", bg: "#ffffff", bold: true },
    info: { fg: "#0369a1", bg: "#ffffff" },
    muted: { fg: "#64748b", bg: "#ffffff" },
    disabled: { fg: "#94a3b8", bg: "#ffffff" },
    hover: { fg: "#0f172a", bg: "#f1f5f9" },
    active: { fg: "#0070f3", bg: "#ffffff", bold: true, underline: true },
    highlight: { fg: "#0f172a", bg: "#dbeafe", bold: true },
    selected: { fg: "#0070f3", bg: "#ffffff", bold: true },
    selection: { fg: "#0f172a", bg: "#e2e8f0" },
    code: { fg: "#1e3a8a", bg: "#f1f5f9" },
    link: { fg: "#0070f3", bg: "#ffffff", underline: true },
    heading: { fg: "#0f172a", bg: "#ffffff", bold: true },
    border: { fg: "#cbd5e1", bg: "#ffffff" },
    focusBorder: { fg: "#0070f3", bg: "#ffffff", bold: true },
    match: { fg: "#000000", bg: "#fde047", bold: true },
    surface: { fg: "#171717", bg: "#ffffff" },
  },
  rgb: {
    bg: 0xf4f5f7,
    surface: 0xffffff,
    overlay: 0xffffff,
    scrimTarget: 0xd5dbe5,
    border: 0xcbd5e1,
    brand: 0x0070f3,
    accent: 0x1d4ed8,
    text: 0x171717,
    muted: 0x64748b,
    success: 0x15803d,
    warning: 0xb45309,
    error: 0xdc2626,
  },
  brandMark: { fg: "#0070f3", bold: true },
  chartPrimary: { fg: "#0070f3" },
  chartSecondary: { fg: "#15803d" },
  bg: { bg: "#f4f5f7", fg: "#171717" },
  surface: { bg: "#ffffff", fg: "#171717" },
  overlay: { bg: "#ffffff", fg: "#0f172a" },
  overlayHover: { bg: "#dbeafe", fg: "#0f172a", bold: true },
  inputBg: { bg: "#f1f5f9", fg: "#0f172a" },
  shadow: { bg: "#cbd5e1", fg: "#94a3b8" },
  headerBg: { bg: "#e5e7eb", fg: "#111827" },
  footerBg: { bg: "#ebedf0", fg: "#525252" },
  badge: { fg: "#ffffff", bg: "#0070f3", bold: true },
  badgeMuted: { fg: "#374151", bg: "#e2e8f0" },
  badgeAccent: { fg: "#ffffff", bg: "#0070f3", bold: true },
  pillPrimary: { fg: "#1d4ed8", bg: "#dbeafe", bold: true },
  pillSuccess: { fg: "#15803d", bg: "#dcfce7", bold: true },
  pillWarning: { fg: "#b45309", bg: "#fef3c7", bold: true },
  pillError: { fg: "#dc2626", bg: "#fee2e2", bold: true },
  pillMuted: { fg: "#475569", bg: "#e2e8f0" },
  text: { fg: "#171717" },
  secondary: { fg: "#475569" },
  muted: { fg: "#64748b" },
  faint: { fg: "#94a3b8" },
  primary: { fg: "#0070f3", bold: true },
  border: { fg: "#cbd5e1" },
  borderFocused: { fg: "#0070f3" },
  title: { fg: "#334155", bold: true },
  titleFocused: { fg: "#0070f3", bold: true },
  rowHighlight: { fg: "#0f172a", bg: "#e2e8f0" },
  rowHighlightFocused: { fg: "#0f172a", bg: "#bfdbfe", bold: true },
  rowSelected: { fg: "#0070f3", bold: true },
  addLine: { fg: "#14532d", bg: "#ecfdf5" },
  addSign: { fg: "#15803d", bg: "#ecfdf5", bold: true },
  addWord: { fg: "#052e16", bg: "#bbf7d0", bold: true },
  delLine: { fg: "#7f1d1d", bg: "#fef2f2" },
  delSign: { fg: "#dc2626", bg: "#fef2f2", bold: true },
  delWord: { fg: "#450a0a", bg: "#fecaca", bold: true },
  hunk: { fg: "#0e7490", bg: "#ecfeff" },
  gutter: { fg: "#64748b" },
  gutterCursor: { fg: "#0070f3", bold: true },
  cursorRow: { bg: "#eff6ff" },
  visualRow: { bg: "#bfdbfe" },
  visualGutter: { fg: "#1d4ed8", bg: "#bfdbfe", bold: true },
  fileHeader: { fg: "#0f172a", bg: "#e2e8f0", bold: true },
  fileHeaderFocused: { fg: "#0f172a", bg: "#bfdbfe", bold: true },
  semanticHeader: { fg: "#4c1d95", bg: "#ede9fe", bold: true },
  semanticStructural: { fg: "#1e40af", bg: "#dbeafe", bold: true },
  watchBadge: { fg: "#ffffff", bg: "#15803d", bold: true },
  dirName: { fg: "#0369a1", bold: true },
  syntax: {
    keyword: "#7c3aed",
    type: "#0369a1",
    string: "#b45309",
    number: "#c2410c",
    comment: "#64748b",
    function: "#1d4ed8",
    preprocessor: "#be185d",
  },
  match: { fg: "#000000", bg: "#fde047", bold: true },
  error: { fg: "#dc2626", bold: true },
  warning: { fg: "#b45309" },
  success: { fg: "#15803d", bold: true },
  shelved: { fg: "#b45309", bold: true },
  pending: { fg: "#0070f3", bold: true },
  submitted: { fg: "#15803d" },
  reviewed: { fg: "#15803d", bold: true },
  scrollbarTrack: { fg: "#e2e8f0" },
  scrollbarThumb: { fg: "#94a3b8" },
  keyCap: { fg: "#1e293b", bg: "#e2e8f0", bold: true },
  keyCapActive: { fg: "#1d4ed8", bg: "#dbeafe", bold: true },
};

/**
 * RUNREAL Dark palette.
 * Ground #090909, surface #101012, overlay #17171a, border #26262a, text #e6e6e6,
 * signature brand/signal red #e51a2f for focus/mark/selection/charts,
 * green #2ecc71 for confirmations/success (>90deg hue separation), amber #f5b031 for warnings.
 * Square industrial corners (`boxBorder: "single"`, matching `--radius: 0`).
 */
const RUNREAL_DARK: Palette = {
  mode: "runreal",
  name: "RUNREAL",
  description: "RUNREAL industrial carbon (#090909) with signal red (#E51A2F)",
  brand: "runreal",
  light: false,
  boxBorder: "single",
  glyphs: makeGlyphs("single"),
  spacing: SHARED_SPACING,
  tui: {
    ...defaultTheme,
    primary: { fg: "#e51a2f", bg: "#17171a", bold: true },
    success: { fg: "#2ecc71", bg: "#17171a", bold: true },
    destructive: { fg: "#ff4d5a", bg: "#17171a", bold: true },
    warning: { fg: "#f5b031", bg: "#17171a", bold: true },
    info: { fg: "#a5b4fc", bg: "#17171a" },
    muted: { fg: "#9a9a9a", bg: "#17171a" },
    disabled: { fg: "#59595e", bg: "#17171a" },
    hover: { fg: "#ffffff", bg: "#222227" },
    active: { fg: "#e51a2f", bg: "#17171a", bold: true, underline: true },
    highlight: { fg: "#ffffff", bg: "#2b1216", bold: true },
    selected: { fg: "#e51a2f", bg: "#17171a", bold: true },
    selection: { fg: "#e6e6e6", bg: "#241316" },
    code: { fg: "#e6e6e6", bg: "#121215" },
    link: { fg: "#ff6b7a", bg: "#17171a", underline: true },
    heading: { fg: "#f5f5f5", bg: "#17171a", bold: true },
    border: { fg: "#6e222c", bg: "#17171a" },
    focusBorder: { fg: "#e51a2f", bg: "#17171a", bold: true },
    match: { fg: "#090909", bg: "#f5b031", bold: true },
    surface: { fg: "#e6e6e6", bg: "#17171a" },
  },
  rgb: {
    bg: 0x090909,
    surface: 0x101012,
    overlay: 0x17171a,
    scrimTarget: 0x030304,
    border: 0x26262a,
    brand: 0xe51a2f,
    accent: 0xe51a2f,
    text: 0xe6e6e6,
    muted: 0x9a9a9a,
    success: 0x2ecc71,
    warning: 0xf5b031,
    error: 0xe51a2f,
  },
  brandMark: { fg: "#e51a2f", bold: true },
  chartPrimary: { fg: "#e51a2f" },
  chartSecondary: { fg: "#888888" },
  bg: { bg: "#090909", fg: "#e6e6e6" },
  surface: { bg: "#101012", fg: "#e6e6e6" },
  overlay: { bg: "#17171a", fg: "#e6e6e6" },
  overlayHover: { bg: "#2b1216", fg: "#ffffff", bold: true },
  inputBg: { bg: "#0e0e10", fg: "#e6e6e6" },
  shadow: { bg: "#040405", fg: "#1a1a1f" },
  headerBg: { bg: "#101012", fg: "#e6e6e6" },
  footerBg: { bg: "#0d0d0f", fg: "#9a9a9a" },
  badge: { fg: "#ffffff", bg: "#e51a2f", bold: true },
  badgeMuted: { fg: "#e6e6e6", bg: "#1c1c20" },
  badgeAccent: { fg: "#090909", bg: "#e6e6e6", bold: true },
  pillPrimary: { fg: "#ff6b7a", bg: "#2b1216", bold: true },
  pillSuccess: { fg: "#2ecc71", bg: "#0e2418", bold: true },
  pillWarning: { fg: "#f5b031", bg: "#261d0e", bold: true },
  pillError: { fg: "#ff4d5a", bg: "#2d1115", bold: true },
  pillMuted: { fg: "#a3a3a8", bg: "#1d1d21" },
  text: { fg: "#e6e6e6" },
  secondary: { fg: "#b5b5b5" },
  muted: { fg: "#9a9a9a" },
  faint: { fg: "#636368" },
  primary: { fg: "#e51a2f", bold: true },
  border: { fg: "#26262a" },
  borderFocused: { fg: "#e51a2f" },
  title: { fg: "#9a9a9a", bold: true },
  titleFocused: { fg: "#e6e6e6", bold: true },
  rowHighlight: { fg: "#e6e6e6", bg: "#1a1a1e" },
  rowHighlightFocused: { fg: "#ffffff", bg: "#2b1216", bold: true },
  rowSelected: { fg: "#e51a2f", bold: true },
  addLine: { fg: "#9be7b9", bg: "#0c1f14" },
  addSign: { fg: "#2ecc71", bg: "#0c1f14", bold: true },
  addWord: { fg: "#dcffe8", bg: "#15492a", bold: true },
  delLine: { fg: "#f9a8b0", bg: "#240e12" },
  delSign: { fg: "#e51a2f", bg: "#240e12", bold: true },
  delWord: { fg: "#ffe4e7", bg: "#5c141d", bold: true },
  hunk: { fg: "#d4d4d4", bg: "#17171a" },
  gutter: { fg: "#6b6b6b" },
  gutterCursor: { fg: "#e51a2f", bold: true },
  cursorRow: { bg: "#17171a" },
  visualRow: { bg: "#3a1218" },
  visualGutter: { fg: "#ffffff", bg: "#e51a2f", bold: true },
  fileHeader: { fg: "#e6e6e6", bg: "#17171a", bold: true },
  fileHeaderFocused: { fg: "#ffffff", bg: "#2b1216", bold: true },
  semanticHeader: { fg: "#f5b031", bg: "#1e1910", bold: true },
  semanticStructural: { fg: "#e6e6e6", bg: "#19191d", bold: true },
  watchBadge: { fg: "#090909", bg: "#2ecc71", bold: true },
  dirName: { fg: "#e6e6e6", bold: true },
  syntax: {
    keyword: "#ff6b7a",
    type: "#e6e6e6",
    string: "#f5b031",
    number: "#7dd3fc",
    comment: "#6b6b6b",
    function: "#a5f3c4",
    preprocessor: "#e51a2f",
  },
  match: { fg: "#090909", bg: "#f5b031", bold: true },
  error: { fg: "#ff4d5a", bold: true },
  warning: { fg: "#f5b031" },
  success: { fg: "#2ecc71", bold: true },
  shelved: { fg: "#f5b031", bold: true },
  pending: { fg: "#e51a2f", bold: true },
  submitted: { fg: "#2ecc71" },
  reviewed: { fg: "#2ecc71", bold: true },
  scrollbarTrack: { fg: "#202025" },
  scrollbarThumb: { fg: "#e51a2f" },
  keyCap: { fg: "#e6e6e6", bg: "#222227", bold: true },
  keyCapActive: { fg: "#ff6b7a", bg: "#3a141b", bold: true },
};

/**
 * RUNREAL Light palette.
 * Ground #fafafa, card #ffffff, border #e0e0e0, text #141414, muted #5c5c5c,
 * signal red #c11426, success #00704a, warning #8c5300. Square corners (`single`).
 */
const RUNREAL_LIGHT: Palette = {
  mode: "runreal-light",
  name: "RUNREAL LIGHT",
  description: "RUNREAL studio daylight (#FAFAFA) with crimson accent (#C11426)",
  brand: "runreal",
  light: true,
  boxBorder: "single",
  glyphs: makeGlyphs("single"),
  spacing: SHARED_SPACING,
  tui: {
    ...defaultTheme,
    primary: { fg: "#c11426", bg: "#ffffff", bold: true },
    success: { fg: "#00704a", bg: "#ffffff", bold: true },
    destructive: { fg: "#c11426", bg: "#ffffff", bold: true },
    warning: { fg: "#8c5300", bg: "#ffffff", bold: true },
    info: { fg: "#334155", bg: "#ffffff" },
    muted: { fg: "#5c5c5c", bg: "#ffffff" },
    disabled: { fg: "#9ca3af", bg: "#ffffff" },
    hover: { fg: "#141414", bg: "#f3f3f3" },
    active: { fg: "#c11426", bg: "#ffffff", bold: true, underline: true },
    highlight: { fg: "#141414", bg: "#f9dde0", bold: true },
    selected: { fg: "#c11426", bg: "#ffffff", bold: true },
    selection: { fg: "#141414", bg: "#f3e2e4" },
    code: { fg: "#141414", bg: "#f2f2f2" },
    link: { fg: "#c11426", bg: "#ffffff", underline: true },
    heading: { fg: "#141414", bg: "#ffffff", bold: true },
    border: { fg: "#d4d4d4", bg: "#ffffff" },
    focusBorder: { fg: "#c11426", bg: "#ffffff", bold: true },
    match: { fg: "#141414", bg: "#fde047", bold: true },
    surface: { fg: "#141414", bg: "#ffffff" },
  },
  rgb: {
    bg: 0xfafafa,
    surface: 0xffffff,
    overlay: 0xffffff,
    scrimTarget: 0xd8d8dc,
    border: 0xdcdcdc,
    brand: 0xc11426,
    accent: 0xe51a2f,
    text: 0x141414,
    muted: 0x5c5c5c,
    success: 0x00704a,
    warning: 0x8c5300,
    error: 0xc11426,
  },
  brandMark: { fg: "#c11426", bold: true },
  chartPrimary: { fg: "#e51a2f" },
  chartSecondary: { fg: "#444444" },
  bg: { bg: "#fafafa", fg: "#141414" },
  surface: { bg: "#ffffff", fg: "#141414" },
  overlay: { bg: "#ffffff", fg: "#141414" },
  overlayHover: { bg: "#f9dde0", fg: "#141414", bold: true },
  inputBg: { bg: "#f2f2f2", fg: "#141414" },
  shadow: { bg: "#d4d4d4", fg: "#a3a3a3" },
  headerBg: { bg: "#ececec", fg: "#141414" },
  footerBg: { bg: "#efefef", fg: "#5c5c5c" },
  badge: { fg: "#ffffff", bg: "#c11426", bold: true },
  badgeMuted: { fg: "#141414", bg: "#e5e5e5" },
  badgeAccent: { fg: "#fafafa", bg: "#141414", bold: true },
  pillPrimary: { fg: "#c11426", bg: "#fbe6e8", bold: true },
  pillSuccess: { fg: "#00704a", bg: "#e3f5ec", bold: true },
  pillWarning: { fg: "#8c5300", bg: "#fcf0dc", bold: true },
  pillError: { fg: "#c11426", bg: "#fbe6e8", bold: true },
  pillMuted: { fg: "#525252", bg: "#e8e8e8" },
  text: { fg: "#141414" },
  secondary: { fg: "#3d3d3d" },
  muted: { fg: "#5c5c5c" },
  faint: { fg: "#8a8a8a" },
  primary: { fg: "#c11426", bold: true },
  border: { fg: "#dcdcdc" },
  borderFocused: { fg: "#c11426" },
  title: { fg: "#5c5c5c", bold: true },
  titleFocused: { fg: "#141414", bold: true },
  rowHighlight: { fg: "#141414", bg: "#ececec" },
  rowHighlightFocused: { fg: "#141414", bg: "#f9dde0", bold: true },
  rowSelected: { fg: "#c11426", bold: true },
  addLine: { fg: "#004d33", bg: "#eaf7f1" },
  addSign: { fg: "#00704a", bg: "#eaf7f1", bold: true },
  addWord: { fg: "#003824", bg: "#bce8d3", bold: true },
  delLine: { fg: "#7a0c18", bg: "#fdf0f1" },
  delSign: { fg: "#c11426", bg: "#fdf0f1", bold: true },
  delWord: { fg: "#4d050c", bg: "#f7c7cc", bold: true },
  hunk: { fg: "#141414", bg: "#efefef" },
  gutter: { fg: "#8a8a8a" },
  gutterCursor: { fg: "#c11426", bold: true },
  cursorRow: { bg: "#f2f2f2" },
  visualRow: { bg: "#f9dde0" },
  visualGutter: { fg: "#ffffff", bg: "#c11426", bold: true },
  fileHeader: { fg: "#141414", bg: "#ececec", bold: true },
  fileHeaderFocused: { fg: "#141414", bg: "#f9dde0", bold: true },
  semanticHeader: { fg: "#8c5300", bg: "#fef6e6", bold: true },
  semanticStructural: { fg: "#141414", bg: "#efefef", bold: true },
  watchBadge: { fg: "#ffffff", bg: "#00704a", bold: true },
  dirName: { fg: "#141414", bold: true },
  syntax: {
    keyword: "#c11426",
    type: "#141414",
    string: "#8c5300",
    number: "#00704a",
    comment: "#8a8a8a",
    function: "#333333",
    preprocessor: "#c11426",
  },
  match: { fg: "#141414", bg: "#fde047", bold: true },
  error: { fg: "#c11426", bold: true },
  warning: { fg: "#8c5300" },
  success: { fg: "#00704a", bold: true },
  shelved: { fg: "#8c5300", bold: true },
  pending: { fg: "#c11426", bold: true },
  submitted: { fg: "#00704a" },
  reviewed: { fg: "#00704a", bold: true },
  scrollbarTrack: { fg: "#e0e0e0" },
  scrollbarThumb: { fg: "#c11426" },
  keyCap: { fg: "#141414", bg: "#e5e5e5", bold: true },
  keyCapActive: { fg: "#c11426", bg: "#fbe6e8", bold: true },
};

const PALETTES: Readonly<Record<CoreTheme, Palette>> = {
  dark: DARK,
  light: LIGHT,
  runreal: RUNREAL_DARK,
  "runreal-light": RUNREAL_LIGHT,
};

export const THEME_OPTIONS: readonly {
  readonly value: CoreTheme;
  readonly label: string;
  readonly palette: Palette;
}[] = [
  { value: "runreal", label: "RUNREAL", palette: RUNREAL_DARK },
  { value: "runreal-light", label: "RUNREAL Light", palette: RUNREAL_LIGHT },
  { value: "dark", label: "Dark", palette: DARK },
  { value: "light", label: "Light", palette: LIGHT },
];

export function paletteFor(mode: CoreTheme): Palette {
  return PALETTES[mode] ?? DARK;
}
