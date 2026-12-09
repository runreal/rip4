import { command, keyLabel, keysFor, loadBindings, type BindingOverrides } from "@rip4/core";
import { DESKTOP_COMMANDS, type CommandList } from "../shared/api.ts";

/** Key overrides from `keys.json`, read in main; a bad file falls back to the defaults and says why. */
export interface KeyBindings {
  overrides: BindingOverrides;
  error: string;
}

/**
 * Reads `keys.json` (beside `connections.json`, or `path`) with core's
 * `loadBindings`. The reason it was not used goes to the window, so it never
 * names a local path: a read failure is reported by its kind only.
 */
export async function loadKeys(path?: string): Promise<KeyBindings> {
  try {
    return { overrides: await loadBindings(path), error: "" };
  } catch (error) {
    const reason =
      error instanceof SyntaxError
        ? "it is not valid JSON"
        : (error as NodeJS.ErrnoException).code
          ? `it could not be read (${(error as NodeJS.ErrnoException).code})`
          : (error as Error).message.slice(0, 200);
    return { overrides: {}, error: `keys.json was not used: ${reason}. The default keys apply.` };
  }
}

/** The desktop's commands with the catalogue's titles, groups and keys after overrides. */
export function commandList({ overrides, error }: KeyBindings): CommandList {
  return {
    commands: DESKTOP_COMMANDS.map((id) => {
      const entry = command(id);
      const keys = [...keysFor(id, overrides)];
      return { id, title: entry.title, group: entry.group, keys, labels: keys.map(keyLabel) };
    }),
    error,
  };
}
