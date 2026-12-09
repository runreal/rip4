/**
 * Perforce rules for pending work that every front end shares: which
 * operations need a confirmed preview, what applies to opened files and what
 * to shelved copies, who may change a changelist, and how a typed destination
 * is read. Every surface asks these functions, so the terminal UI and the
 * desktop app cannot disagree about what an action means. Following hunk's
 * `core/review/intents.ts` split (MIT): a request is validated and lowered
 * into a complete request here, or refused with a message, before any write.
 *
 * Pure: no I/O. The server remains the authority; `ChangelistService.plan`
 * re-checks ownership and destinations against it.
 */
import { isFileType, type ChangeNumber, type FileMutation } from "@rip4/p4";
import type { ReviewSource } from "@rip4/review";
import type { ChangeFilesRequest, PendingRow } from "./changelists.ts";

/** A refusal from these rules. The message is user copy. */
export class ChangelistRuleError extends Error {
  override name = "ChangelistRuleError";
}

/** The user and workspace the active connection acts as. */
export interface ChangelistActor {
  readonly client: string;
  readonly user: string;
}

/**
 * True when the operation loses work there is no undo for: a revert of
 * possibly modified files, or deleting shelved copies. Those run only from a
 * plan the user confirmed; the rest may plan and execute in one call.
 */
export function needsConfirmation(operation: FileMutation): boolean {
  return operation.kind === "delete-shelf" || (operation.kind === "revert" && !operation.unchanged);
}

/** Operations that act on the shelved copies of a change rather than its opened files. */
export function actsOnShelf(operation: FileMutation): boolean {
  return operation.kind === "unshelve" || operation.kind === "delete-shelf";
}

/** True when the actor's own workspace holds this pending change. */
export function ownsChange(row: PendingRow, actor: ChangelistActor): boolean {
  return row.client === actor.client && row.user === actor.user;
}

/** The change number of a numbered changelist; the default changelist has none. */
export function numberedChange(row: PendingRow): number {
  if (row.change === "default") throw new ChangelistRuleError("Choose a numbered changelist");
  return row.change;
}

/** The number of a change the actor may edit or delete; throws otherwise. */
export function editableChange(row: PendingRow, actor: ChangelistActor): number {
  const change = numberedChange(row);
  if (!ownsChange(row, actor))
    throw new ChangelistRuleError("Switch to the owning workspace first");
  return change;
}

/** File operations a changelist offers on its files or shelf. */
export type ChangeFileAction =
  | "move"
  | "shelve"
  | "unshelve"
  | "delete-shelf"
  | "revert"
  | "revert-unchanged"
  | "lock"
  | "unlock"
  | "type";

/** Refusal for a file type that is not a Perforce base type with optional modifiers. */
export const FILE_TYPE_REFUSED = "Enter a Perforce file type such as text or binary+l";

/**
 * The file operation an action names for one changelist. Move and unshelve
 * take a destination (`default` when none is chosen); shelving and the shelf
 * operations need a numbered change. A type change takes `fileType` (trimmed),
 * which must be a Perforce file type such as `text` or `binary+l`.
 */
export function changeOperation(
  action: ChangeFileAction,
  row: PendingRow,
  target: ChangeNumber = "default",
  fileType = "",
): FileMutation {
  switch (action) {
    case "type": {
      const type = fileType.trim();
      if (!isFileType(type)) throw new ChangelistRuleError(FILE_TYPE_REFUSED);
      return { kind: "type", type };
    }
    case "move":
      return { kind: "move", target };
    case "revert":
    case "revert-unchanged":
      return { kind: "revert", change: row.change, unchanged: action === "revert-unchanged" };
    case "lock":
    case "unlock":
      return { kind: action, change: row.change };
    case "unshelve":
      return { kind: "unshelve", change: numberedChange(row), target };
    case "shelve":
    case "delete-shelf":
      return { kind: action, change: numberedChange(row) };
  }
}

/** True when `a` and `b` name the same pending change of the same user and workspace. */
export function sameChange(a: PendingRow, b: PendingRow): boolean {
  return a.change === b.change && a.client === b.client && a.user === b.user;
}

/**
 * Reads a shelf filter: an optional user name, then an optional depot path
 * starting with `//` (which may contain spaces). Empty text clears the filter.
 */
export function parseShelfFilter(text: string): { user?: string; path?: string } {
  const at = text.indexOf("//");
  const user = (at < 0 ? text : text.slice(0, at)).trim();
  const path = at < 0 ? "" : text.slice(at).trim();
  if (/\s/.test(user)) throw new ChangelistRuleError("Enter one user name, then a depot path");
  return { ...(user ? { user } : {}), ...(path ? { path } : {}) };
}

/** Reads a typed destination: `default` or a positive change number. */
export function parseChangeTarget(text: string): ChangeNumber {
  const value = text.trim();
  if (value === "default") return "default";
  const change = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(change) || change < 1)
    throw new ChangelistRuleError("Enter a pending changelist number in this workspace or default");
  return change;
}

/**
 * The file request for one changelist.
 *
 * - `shelf` says the user is looking at the change's shelved copies: only
 *   unshelve and delete-shelf apply there.
 * - Unshelve and delete-shelf chosen while looking at opened files act on the
 *   whole shelf, since the opened files are not what they change.
 * - `whole` applies to every file in the change; otherwise `keys` names the
 *   exact files (identity keys) and must not be empty.
 */
export function fileRequest(
  row: PendingRow,
  operation: FileMutation,
  selection: { shelf: boolean; keys: readonly string[]; whole: boolean },
): ChangeFilesRequest {
  const shelfSide = actsOnShelf(operation);
  if (selection.shelf && !shelfSide) throw new ChangelistRuleError("Switch to open files first");
  if (shelfSide && (row.change === "default" || !row.shelf))
    throw new ChangelistRuleError("This changelist has no shelved files");
  if ("change" in operation && operation.change !== row.change)
    throw new ChangelistRuleError("The operation does not match the selected changelist");
  const all = selection.whole || (shelfSide && !selection.shelf);
  if (!all && !selection.keys.length) throw new ChangelistRuleError("Select files first");
  return { kind: "files", operation, source: row, keys: all ? [] : [...selection.keys], all };
}

/**
 * What a review of this changelist shows. Shelved copies are reviewable from
 * anywhere; opened files only from the workspace that holds them.
 */
export function reviewSourceFor(
  row: PendingRow,
  { shelf, client }: { shelf: boolean; client: string },
): ReviewSource {
  if ((shelf || row.client !== client) && row.shelf && row.change !== "default")
    return { kind: "shelved", change: row.change };
  if (row.client === client) return { kind: "pending", change: row.change };
  throw new ChangelistRuleError("Switch to the owning workspace to review unshelved files");
}
