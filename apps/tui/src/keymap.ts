import { keysFor, matchesCommandShortcut, type BindingOverrides, type CommandId } from "@rip4/core";
import type { Key } from "tui";

/**
 * Match a `tui` key event against a catalogue command, honoring user overrides
 * from `keys.json`.
 */
export function matchesCommand(key: Key, id: CommandId, bindings: BindingOverrides = {}): boolean {
  return keysFor(id, bindings).some((shortcut) => matchesCommandShortcut(key, shortcut));
}
