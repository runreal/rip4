import type { CommandInfo, DesktopCommand } from "../shared/api.ts";

const named: Record<string, string> = {
  " ": "space",
  Enter: "return",
  Escape: "escape",
  Tab: "tab",
  Backspace: "backspace",
  ArrowUp: "up",
  ArrowDown: "down",
  ArrowLeft: "left",
  ArrowRight: "right",
  PageUp: "pageup",
  PageDown: "pagedown",
  Home: "home",
  End: "end",
};

/**
 * A key event in the catalogue's form: `j`, `shift+j`, `ctrl+p`, `tab`, `f1`,
 * `?`. Cmd counts as Ctrl so the same bindings work on macOS. Shift is named
 * only for letters and named keys; a symbol already says it (`?`, `+`).
 */
export function eventKey(
  event: Pick<KeyboardEvent, "key" | "ctrlKey" | "metaKey" | "altKey" | "shiftKey">,
): string {
  const { key } = event;
  if (["Shift", "Control", "Meta", "Alt"].includes(key)) return "";
  const base =
    named[key] ??
    (/^F\d{1,2}$/.test(key) ? key.toLowerCase() : key.length === 1 ? key.toLowerCase() : "");
  if (!base) return "";
  const letter = /^[a-z]$/.test(base);
  const parts = [
    ...(event.ctrlKey || event.metaKey ? ["ctrl"] : []),
    ...(event.altKey ? ["alt"] : []),
    ...(event.shiftKey && (letter || base.length > 1) ? ["shift"] : []),
    base,
  ];
  return parts.join("+");
}

/** True for a key that cannot be typed into a field (`ctrl+p`, `f1`), so it works while typing. */
export const unprintable = (key: string) => /^(ctrl|alt)\+/.test(key) || /^f\d{1,2}$/.test(key);

/** The command bound to `key`, among `commands`. */
export function commandFor(
  key: string,
  commands: readonly CommandInfo[],
): DesktopCommand | undefined {
  if (!key) return undefined;
  return commands.find((item) => item.keys.includes(key))?.id;
}

/** A small fuzzy rank for the palette: a substring scores by position, else letters in order. */
export function rank(query: string, text: string): number {
  const search = query.trim().toLowerCase(),
    value = text.toLowerCase();
  if (!search) return 0;
  const at = value.indexOf(search);
  if (at >= 0) return 1000 - at;
  let from = 0,
    score = 0;
  for (const char of search) {
    const next = value.indexOf(char, from);
    if (next < 0) return -1;
    score += 10 - Math.min(9, next - from);
    from = next + 1;
  }
  return Math.max(1, score);
}
