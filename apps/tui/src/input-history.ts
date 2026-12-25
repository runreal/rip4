import { createInputHistory, type Key } from "tui";

export interface PromptHistory {
  /** Pass to `Input.Root({ onKey })` or `Textarea.Root({ onKey })`. */
  readonly keys: (key: Key) => boolean;
  /** Record a submitted value (ignores blanks and consecutive duplicates) and reset cursor. */
  readonly record: (value: string) => void;
  /** Reset recall position and saved draft. */
  readonly reset: () => void;
  /** Current stored entries, oldest first. */
  readonly entries: () => readonly string[];
}

export interface PromptHistoryOptions {
  /** Current text in the input. */
  readonly read: () => string;
  /** Replace the text in the input when navigating history. */
  readonly write: (value: string) => void;
  /** Maximum number of retained entries. Defaults to 50. */
  readonly maxEntries?: number;
}

/**
 * Stateful shell-style Up/Down history recall backed by `tui@0.5.0`'s `createInputHistory`.
 * Preserves the user's in-progress draft when walking backward and restores it on walking
 * past the newest entry.
 */
export function createPromptHistory(options: PromptHistoryOptions): PromptHistory {
  const max = Math.max(1, options.maxEntries ?? 50);
  const items: string[] = [];
  /** Text last written by recall; anything else in the input is the user's own draft. */
  let recalled: string | undefined;
  const history = createInputHistory({
    entries: () => items,
    read: options.read,
    write: (value) => {
      options.write(value);
      recalled = value;
      return true;
    },
    // Up/Down move the caret inside a multi-line draft; only recalled text keeps walking.
    atEdge: () => {
      const current = options.read();
      return current === recalled || !current.includes("\n");
    },
  });

  return {
    keys: (key) => {
      // Edited, cancelled or reopened since the last recall: start over from the current text.
      if (options.read() !== recalled) history.reset();
      return history.keys(key);
    },
    record: (value) => {
      const trimmed = value.trim();
      if (trimmed && items[items.length - 1] !== trimmed) {
        items.push(trimmed);
        if (items.length > max) items.shift();
      }
      history.reset();
    },
    reset: () => history.reset(),
    entries: () => items,
  };
}
