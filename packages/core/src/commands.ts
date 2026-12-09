import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { profilesPath } from "./profiles.ts";

/**
 * The one command catalogue. Every action in the terminal UI is an entry here:
 * the key layers, the command palette, the help overlay, the hint lines in each
 * panel and `keys.json` rebinding all read it; the desktop reads the same
 * titles and bindings for its palette and help. Modal structure (arrows and page
 * keys in a list, Enter to open the highlighted row, Tab between form fields,
 * Esc to go back, `y`/`n` on a confirmation) is not a command, following hunk's
 * `core/run/commandCatalog.ts` split (MIT): those keys are the widget, not
 * shortcuts a user rebinds.
 *
 * `group` says which view owns the handler. A view registers handlers for its
 * group with `useCommands`; the handler's `enabled` is the when-condition.
 * `hint` is the short label used on a panel's hint line.
 */
export interface CommandEntry {
  readonly id: string;
  readonly group: CommandGroup;
  readonly title: string;
  readonly keys: readonly string[];
  readonly hint?: string;
}
export type CommandGroup =
  | "chrome"
  | "global"
  | "review"
  | "changelists"
  | "files"
  | "submit"
  | "resolve"
  | "workspaces"
  | "notes"
  | "ai"
  | "swarm"
  | "connections";

const entry = (
  group: CommandGroup,
  id: string,
  title: string,
  keys: readonly string[],
  hint?: string,
): CommandEntry => ({ id, group, title, keys, ...(hint ? { hint } : {}) });

export const catalogue = [
  // Available everywhere a dialog is not open, including inside panels.
  entry("chrome", "palette", "Command palette", ["ctrl+p"], "palette"),
  entry("chrome", "help", "Help and key bindings", ["?", "f1"], "help"),

  // The main frame.
  entry("global", "files", "Browse depot and workspace files", ["f"]),
  entry("global", "scan-local", "Find local changes", ["shift+f"]),
  entry("global", "submit", "Review and submit changelist", ["shift+s"]),
  entry("global", "resolve", "Preview changelist resolves", ["shift+r"]),
  entry("global", "history", "Browse submitted history", ["h"]),
  entry("global", "versions", "Compare revisions of selected file", ["="]),
  entry("global", "swarm-configure", "Configure Swarm", []),
  entry("global", "swarm-reviews", "Open Swarm reviews", ["g"], "Swarm"),
  entry("global", "ai-configure", "Configure AI code review & API keys", []),
  // j/k and the arrows move the diff cursor while a review is open; the change list uses J/K.
  entry("global", "next-change", "Next changelist", ["shift+j"]),
  entry("global", "previous-change", "Previous changelist", ["shift+k"]),
  entry("global", "changelists", "Manage changelists", ["p"], "Changelists"),
  entry("global", "manage", "Manage workspaces", ["m"]),
  entry("global", "create-workspace", "Create workspace", ["a"]),
  entry("global", "edit-workspace", "Edit workspace", ["e"]),
  entry("global", "sync-workspace", "Preview workspace sync", ["s"]),
  entry("global", "delete-workspace", "Delete workspace", ["d"]),
  entry("global", "list-streams", "List streams", ["l"]),
  entry("global", "next-workspace", "Next workspace", ["tab"]),
  entry("global", "workspace", "Switch workspace", ["w"], "Workspaces"),
  entry("global", "theme", "Toggle light/dark theme", ["t"]),
  entry("global", "theme-picker", "Choose theme (RUNREAL, dark, light)", ["ctrl+t"]),
  entry("global", "insights", "Workspace insights & telemetry", ["shift+i"]),
  entry("global", "toggle-watch", "Toggle watch mode (auto-reload pending diff)", ["shift+w"]),
  entry("global", "refresh", "Refresh workspace", ["r"]),
  entry("global", "cancel", "Cancel active operation", ["x"]),
  entry("global", "connections", "Connections", ["c"], "Connections"),
  entry("global", "quit", "Quit", ["q"]),

  // The review pane (main frame and the submit panel's final review).
  entry("review", "line-down", "Move diff cursor down", ["j", "down"]),
  entry("review", "line-up", "Move diff cursor up", ["k", "up"]),
  entry("review", "page-down", "Page down in diff", ["pagedown", "ctrl+f"]),
  entry("review", "page-up", "Page up in diff", ["pageup", "ctrl+b"]),
  entry("review", "half-page-down", "Half page down in diff", ["ctrl+d"]),
  entry("review", "half-page-up", "Half page up in diff", ["ctrl+u"]),
  entry("review", "diff-top", "Go to top of diff", ["home"]),
  entry("review", "diff-bottom", "Go to bottom of diff", ["end", "shift+g"]),
  entry("review", "next-file", "Next review file", ["]"]),
  entry("review", "previous-file", "Previous review file", ["["]),
  entry("review", "next-hunk", "Next diff hunk", ["n"]),
  entry("review", "previous-hunk", "Previous diff hunk", ["shift+n"]),
  entry("review", "find-diff", "Search review diffs", ["/"]),
  entry("review", "find-next", "Next diff search match", ["f6"]),
  entry("review", "split-diff", "Cycle diff layout (auto/split/unified)", ["v"]),
  entry("review", "toggle-file-tree", "Toggle depot file tree", ["shift+t"]),
  entry("review", "hide-reviewed", "Toggle hide reviewed files", ["shift+h"]),
  entry("review", "continuous-diff", "Toggle continuous multi-file diff", ["shift+c"]),
  entry("review", "semantic-diff", "Toggle semantic/structural diff view", ["shift+m"]),
  entry("review", "visual-select", "Toggle visual line selection", ["shift+v"]),
  entry("review", "copy-selection", "Copy selection, CL#, or depot path", ["y"]),
  entry("review", "expand-diff", "Expand diff context (then whole file)", ["+"]),
  entry("review", "whitespace", "Toggle ignore whitespace", ["i"]),
  entry("review", "reviewed", "Toggle file reviewed", ["space"]),
  entry("review", "notes", "Open local review notes", ["b"]),
  entry("review", "ai-panel", "Open AI code review panel", ["shift+a"]),
  entry("review", "ai-ask", "Ask AI about selection or line", ["shift+q"]),
  entry("review", "ai-copy-for-agent", "Copy review feedback for coding agent", ["shift+y"]),
  entry("review", "editor", "Open workspace line in editor", ["o"]),

  entry("changelists", "changelists.toggle", "Select or clear row", ["space"], "select"),
  entry(
    "changelists",
    "changelists.select-all",
    "Select or clear every row",
    ["ctrl+a"],
    "select all",
  ),
  entry("changelists", "changelists.scope", "Change changelist scope", ["tab"], "scope"),
  entry("changelists", "changelists.refresh", "Refresh changelists", ["r"], "refresh"),
  entry("changelists", "changelists.filter", "Filter other users’ shelves", ["/"], "filter"),
  entry("changelists", "changelists.more", "Load more shelves", ["]"], "more"),
  entry("changelists", "changelists.new", "New changelist", ["n"], "new"),
  entry("changelists", "changelists.edit", "Edit changelist description", ["e"], "edit"),
  entry("changelists", "changelists.delete", "Delete empty changelist", ["d"], "delete empty"),
  entry("changelists", "changelists.review", "Review changelist", ["o"], "review"),
  entry("changelists", "changelists.submit", "Submit changelist", ["shift+s"], "submit"),
  entry("changelists", "changelists.resolve", "Preview resolves", ["shift+r"], "resolve"),
  entry("changelists", "changelists.shelve", "Shelve files", ["s"], "shelve"),
  entry("changelists", "changelists.unshelve", "Unshelve files", ["u"], "unshelve"),
  entry("changelists", "changelists.shelf", "Show opened or shelved files", ["b"], "open/shelf"),
  entry(
    "changelists",
    "changelists.delete-shelf",
    "Delete shelved files",
    ["shift+d"],
    "delete shelf",
  ),
  entry("changelists", "changelists.revert", "Revert files", ["v"], "revert"),
  entry("changelists", "changelists.revert-all", "Revert all files", ["shift+v"], "revert all"),
  entry(
    "changelists",
    "changelists.revert-unchanged",
    "Revert unchanged files",
    ["a"],
    "unchanged",
  ),
  entry("changelists", "changelists.move", "Move files to changelist", ["m"], "move"),
  entry("changelists", "changelists.type", "Change file type", ["t"], "type"),
  entry("changelists", "changelists.lock", "Lock files", ["l"], "lock"),
  entry("changelists", "changelists.unlock", "Unlock files", ["shift+l"], "unlock"),
  entry("changelists", "changelists.cancel", "Cancel the running write", ["x"], "cancel"),

  entry("files", "files.view", "Switch workspace/depot view", ["tab"], "view"),
  entry("files", "files.up", "Go up one folder", ["backspace"], "up"),
  entry("files", "files.previous-page", "Previous page", ["["], "page back"),
  entry("files", "files.next-page", "Next page", ["]"], "page on"),
  entry("files", "files.filter", "Filter names", ["/"], "filter"),
  entry("files", "files.refresh", "Refresh folder", ["r"], "refresh"),
  entry("files", "files.scan", "Find local changes", ["f"], "scan"),
  entry("files", "files.clean", "Preview clean", ["shift+c"], "clean"),
  entry("files", "files.change", "Choose target changelist", ["c"], "change"),
  entry("files", "files.type", "Override file type", ["t"], "type"),
  entry("files", "files.checkout", "Check out file", ["e"], "checkout"),
  entry("files", "files.add", "Add file", ["a"], "add"),
  entry("files", "files.delete", "Delete file", ["d"], "delete"),
  entry("files", "files.move", "Move file", ["m"], "move"),
  entry("files", "files.revert", "Revert file", ["v"], "revert"),
  entry("files", "files.lock", "Lock file", ["l"], "lock"),
  entry("files", "files.unlock", "Unlock file", ["u"], "unlock"),
  entry("files", "files.sync", "Preview sync of selection", ["s"], "sync"),
  entry("files", "files.history", "File history", ["h"], "history"),
  entry("files", "files.review", "Review file", ["o"], "review"),
  entry("files", "files.toggle", "Select or clear candidate", ["space"], "toggle"),
  entry("files", "files.pick", "Choose revision to compare", ["space"], "choose revision"),
  entry("files", "files.cancel", "Cancel the running operation", ["x"], "cancel"),

  entry("submit", "submit.toggle", "Select or clear file", ["space"], "toggles"),
  entry("submit", "submit.description", "Edit submit description", ["e"], "edits description"),
  entry("submit", "submit.unchanged", "Cycle unchanged-file policy", ["o"], "unchanged"),
  entry("submit", "submit.reopen", "Toggle reopen after submit", ["r"], "reopen"),
  entry("submit", "submit.send", "Submit the reviewed change", ["y"], "submits"),
  entry("submit", "submit.retry", "Review again for retry", ["r"], "reviews for retry"),
  entry("submit", "submit.preview-resolve", "Preview resolves", ["v"], "previews resolve"),
  entry(
    "submit",
    "submit.sync-resolve",
    "Sync these files, then preview resolves",
    ["s"],
    "syncs these files then previews resolves",
  ),
  entry("submit", "submit.cancel", "Cancel the upload", ["x"], "cancels upload"),

  entry("resolve", "resolve.toggle", "Select or clear resolve", ["space"], "selects"),
  entry("resolve", "resolve.safe", "Resolve safely", ["a"], "safe"),
  entry("resolve", "resolve.merge", "Resolve with merge", ["m"], "merge"),
  entry("resolve", "resolve.yours", "Accept yours", ["y"], "accept yours"),
  entry("resolve", "resolve.theirs", "Accept theirs", ["t"], "accept theirs"),
  entry("resolve", "resolve.manual", "Three-way or manual merge", ["e"], "three-way/manual"),
  entry("resolve", "resolve.refresh", "Refresh resolves", ["r"], "refresh"),
  entry("resolve", "resolve.result", "Back to the submit result", ["b"], "result"),

  entry("workspaces", "workspaces.new", "Create workspace", ["a"]),
  entry("workspaces", "workspaces.edit", "Edit workspace", ["e"]),
  entry("workspaces", "workspaces.sync", "Preview sync", ["s"]),
  entry("workspaces", "workspaces.delete", "Delete workspace", ["d"]),
  entry("workspaces", "workspaces.streams", "List streams", ["l"]),
  entry("workspaces", "workspaces.cancel", "Cancel workspace operation", ["x"], "cancel"),

  entry("notes", "notes.add", "Add note", ["a"], "Add"),
  entry("notes", "notes.reply", "Reply to note", ["r"], "Reply"),
  entry("notes", "notes.edit", "Edit note message", ["e"], "Edit"),
  entry("notes", "notes.delete", "Delete note message", ["d"], "Delete"),
  entry("notes", "notes.resolve", "Resolve or reopen note", ["x"], "Resolve/reopen"),
  entry("notes", "notes.markdown", "Export notes as Markdown", ["m"], "Markdown"),
  entry("notes", "notes.text", "Export notes as plain text", ["p"], "Plain text"),
  entry("notes", "notes.kind", "Change note kind", ["ctrl+k"], "changes kind"),

  entry("ai", "ai.run", "Run AI review on changelist", ["r"], "Run CL"),
  entry("ai", "ai.run-file", "Run AI review on current file", ["f"], "Run file"),
  entry("ai", "ai.ask", "Ask AI a question", ["q"], "Ask"),
  entry("ai", "ai.accept", "Accept AI finding", ["a"], "Accept"),
  entry("ai", "ai.dismiss", "Dismiss AI finding", ["d"], "Dismiss"),
  entry("ai", "ai.promote", "Promote finding or Q&A to local note", ["p"], "Promote"),
  entry("ai", "ai.copy", "Copy review feedback for coding agent", ["y"], "Copy agent"),
  entry("ai", "ai.copy-one", "Copy selected finding for coding agent", ["shift+y"], "Copy item"),
  entry("ai", "ai.profile", "Cycle review profile", ["m"], "Profile"),
  entry("ai", "ai.configure", "Configure AI provider & API key", ["c"], "Config"),
  entry("ai", "ai.clear", "Clear AI findings for this review", ["shift+d"], "Clear"),
  entry("ai", "ai.cancel", "Cancel active AI run", ["x"], "Cancel"),

  entry("swarm", "swarm.suggest", "Find Swarm address suggestion", ["ctrl+u"], "Find suggestion"),
  entry("swarm", "swarm.clear", "Clear field", ["ctrl+l"], "Clear"),
  entry("swarm", "swarm.disable", "Disable Swarm", ["ctrl+d"], "Disable Swarm"),
  entry("swarm", "swarm.scope", "Change review scope", ["tab"], "Scope"),
  entry("swarm", "swarm.state", "Change review state filter", ["ctrl+f"], "State"),
  entry("swarm", "swarm.refresh", "Refresh reviews", ["r"], "Refresh"),
  entry("swarm", "swarm.create", "Request review", ["a"], "Request review"),
  entry("swarm", "swarm.previous-version", "Previous review version", ["["], "Version back"),
  entry("swarm", "swarm.next-version", "Next review version", ["]"], "Version on"),
  entry("swarm", "swarm.file", "Next review file", ["f"], "File"),
  entry("swarm", "swarm.diff", "Show review diff", ["d"], "Diff"),
  entry("swarm", "swarm.comment", "Comment on review", ["c"], "Comment"),
  entry("swarm", "swarm.reply", "Reply to comment", ["r"], "Reply"),
  entry("swarm", "swarm.resolve", "Resolve or reopen comment", ["x"], "Resolve/reopen"),
  entry("swarm", "swarm.vote-up", "Vote up", ["+"], "Vote up"),
  entry("swarm", "swarm.vote-down", "Vote down", ["-"], "Vote down"),
  entry("swarm", "swarm.vote-clear", "Clear vote", ["0"], "Clear vote"),
  entry("swarm", "swarm.approve", "Approve review", ["a"], "Approve"),
  entry("swarm", "swarm.reject", "Reject review", ["j"], "Reject"),
  entry("swarm", "swarm.needs-revision", "Request revisions", ["n"], "Request revisions"),
  entry("swarm", "swarm.needs-review", "Return to needs review", ["v"], "Needs review"),
  entry("swarm", "swarm.publish", "Publish a local note", ["p"], "Publish note"),
  entry("swarm", "swarm.web", "Show review web address", ["w"], "Web"),
  entry("swarm", "swarm.reload", "Refresh review", ["ctrl+r"], "Refresh"),

  entry("connections", "connections.add", "Add connection", ["a"], "Add"),
  entry("connections", "connections.edit", "Edit connection", ["e"], "Edit"),
  entry("connections", "connections.remove", "Remove connection", ["d"], "Remove"),
  entry("connections", "connections.sign-out", "Sign out", ["o"], "Sign out"),
  entry("connections", "connections.mfa", "Multi-factor sign-in", ["m"], "MFA"),
  entry("connections", "connections.quit", "Quit", ["q"], "Quit"),
] as const satisfies readonly CommandEntry[];

export type CommandId = (typeof catalogue)[number]["id"];
export type BindingOverrides = Partial<Record<CommandId, readonly string[]>>;
const byId = new Map<string, CommandEntry>(catalogue.map((item) => [item.id, item]));
export const command = (id: CommandId): CommandEntry => byId.get(id)!;
export const keysFor = (id: CommandId, overrides: BindingOverrides): readonly string[] =>
  overrides[id] ?? command(id).keys;

export interface ShortcutKeyInput {
  readonly name: string;
  readonly text?: string;
  readonly base?: string;
  readonly ctrl?: boolean;
  readonly alt?: boolean;
  readonly shift?: boolean;
}

export interface ParsedShortcut {
  readonly key: string;
  readonly ctrl: boolean;
  readonly alt: boolean;
  readonly shift: boolean;
}

/**
 * Parse a command shortcut string such as `"ctrl+p"`, `"shift+v"`, `"+"`,
 * `"ctrl++"`, or `"?"` without breaking when `"+"` is the key itself.
 */
export function parseShortcut(shortcut: string): ParsedShortcut {
  let rest = shortcut.toLowerCase();
  let ctrl = false;
  let alt = false;
  let shift = false;
  while (true) {
    if (rest.startsWith("ctrl+") && rest.length > 5) {
      ctrl = true;
      rest = rest.slice(5);
    } else if (rest.startsWith("alt+") && rest.length > 4) {
      alt = true;
      rest = rest.slice(4);
    } else if (rest.startsWith("shift+") && rest.length > 6) {
      shift = true;
      rest = rest.slice(6);
    } else {
      break;
    }
  }
  return { key: rest, ctrl, alt, shift };
}

/**
 * Match a terminal key event against a command shortcut string from `catalogue`.
 * Handles raw terminal input for punctuation (including `"+"`), shifted letters
 * (`shift+v` matching `{ name: "char", text: "V", shift: false }`), `"space"`
 * matching `{ name: "char", text: " " }`, and `"return"` / `"enter"`.
 */
export function matchesCommandShortcut(input: ShortcutKeyInput, shortcut: string): boolean {
  const parsed = parseShortcut(shortcut);
  const ctrl = !!input.ctrl;
  const alt = !!input.alt;
  const shift = !!input.shift;
  if (ctrl !== parsed.ctrl || alt !== parsed.alt) return false;

  const key = parsed.key;
  if (key === "space") {
    if (shift !== parsed.shift) return false;
    return (
      input.name === "space" ||
      (input.name === "char" && (input.text === " " || input.base === "space"))
    );
  }
  if (key === "return" || key === "enter") {
    if (shift !== parsed.shift) return false;
    return input.name === "enter" || input.name === "return";
  }

  const isLowerAsciiLetter = key.length === 1 && key >= "a" && key <= "z";
  if (isLowerAsciiLetter) {
    if (parsed.shift) {
      if (input.name !== "char") return false;
      if (shift) {
        return input.text?.toLowerCase() === key || input.base?.toLowerCase() === key;
      }
      // Raw terminals send uppercase text without setting `shift: true`.
      return !ctrl && !alt && input.text === key.toUpperCase();
    }
    if (shift) return false;
    if (input.name !== "char") return false;
    if (ctrl || alt) {
      return input.text?.toLowerCase() === key || input.base?.toLowerCase() === key;
    }
    return input.text === key;
  }

  // Single-character punctuation or digit (e.g. "+", "?", "=", "[", "]", "/", "-", "0").
  if (key.length === 1) {
    if (parsed.shift && !shift) return false;
    // Terminals may or may not report `shift: true` for shifted punctuation like "+" or "?".
    return input.name === "char" && input.text === key;
  }

  if (shift !== parsed.shift) return false;
  return input.name.toLowerCase() === key;
}

/** `shift+v` as `V`, `ctrl+s` as `Ctrl+S`, `return` as `Enter`, `+` as `+`. */
export function keyLabel(key: string): string {
  const named: Record<string, string> = {
    return: "Enter",
    enter: "Enter",
    escape: "Esc",
    space: "Space",
    tab: "Tab",
    backspace: "Backspace",
    up: "↑",
    down: "↓",
    pageup: "PgUp",
    pagedown: "PgDn",
    home: "Home",
    end: "End",
  };
  const parsed = parseShortcut(key);
  if (
    parsed.shift &&
    !parsed.ctrl &&
    !parsed.alt &&
    parsed.key.length === 1 &&
    parsed.key >= "a" &&
    parsed.key <= "z"
  ) {
    return parsed.key.toUpperCase();
  }
  const mods: string[] = [];
  if (parsed.ctrl) mods.push("Ctrl");
  if (parsed.alt) mods.push("Alt");
  if (parsed.shift) mods.push("Shift");
  const base =
    named[parsed.key] ??
    (parsed.key.length > 1
      ? parsed.key[0]!.toUpperCase() + parsed.key.slice(1)
      : mods.length > 0
        ? parsed.key.toUpperCase()
        : parsed.key);
  return [...mods, base].join("+");
}

export async function loadBindings(
  path = join(dirname(profilesPath()), "keys.json"),
): Promise<BindingOverrides> {
  try {
    const data: unknown = JSON.parse(await readFile(path, "utf8"));
    if (!data || typeof data !== "object" || Array.isArray(data))
      throw new Error("keys.json must be an object");
    const overrides: BindingOverrides = {};
    for (const [id, keys] of Object.entries(data)) {
      if (
        !byId.has(id) ||
        !Array.isArray(keys) ||
        !keys.length ||
        keys.some((key: unknown) => typeof key !== "string" || !key.trim())
      )
        throw new Error(`Invalid keyboard binding for ${id}`);
      overrides[id as CommandId] = keys;
    }
    return overrides;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
}

export function score(query: string, value: string): number {
  const search = query.toLowerCase().trim(),
    text = value.toLowerCase();
  if (!search) return 0;
  const exact = text.indexOf(search);
  if (exact >= 0) return 1000 - exact;
  let at = 0,
    rank = 0;
  for (const char of search) {
    const next = text.indexOf(char, at);
    if (next < 0) return -1;
    rank += 10 - (next - at);
    at = next + 1;
  }
  return Math.max(1, rank);
}
