// The review model shared by every front end (TUI now, desktop later).
// It knows Perforce changelists; it knows nothing about rendering.
//
// A Perforce review differs from a git one in ways this model keeps explicit:
// a change is pending, shelved or submitted; the "old" side of an open file is
// the workspace's have revision, not a parent commit; and the "new" side of a
// pending change only exists on the machine that owns the workspace.
import { ReviewSession } from "./session.ts";
export * from "./session.ts";
import type { Change, P4 } from "@rip4/p4";

export type ChangeSource =
  /** Files open in the bound workspace, in one changelist. New side: local files. */
  | { kind: "pending"; change: number | "default" }
  /** Shelved files of a pending change. Reviewable from any workspace. */
  | { kind: "shelved"; change: number }
  | { kind: "submitted"; change: number };

export interface FileDiff {
  depotFile: string;
  action: string;
  type: string;
  /** Revision labels for display, e.g. `#1` and `workspace`. */
  oldLabel: string;
  newLabel: string;
  /** Unified patch for one file; absent for binary files. */
  patch?: string;
  summary?: string;
  localPath?: string;
  binary: boolean;
  additions: number;
  deletions: number;
}

export async function changeDiffs(p4: P4, source: ChangeSource): Promise<FileDiff[]> {
  const signal = new AbortController().signal;
  const session = await ReviewSession.open(p4, source, { server: "standalone" }, signal);
  const files: FileDiff[] = [];
  for (const file of session.files) files.push(await session.load(file.identity.key, signal));
  return files;
}

export interface ChangeEntry {
  source: ChangeSource;
  title: string;
  owner: string;
  client: string;
  /** True when the new side lives in the bound workspace. */
  local: boolean;
}

/** The change list a reviewer starts from: own work first, then others' shelves. */
export async function reviewQueue(
  p4: P4,
  identity: { user: string; client: string },
): Promise<ChangeEntry[]> {
  const title = (change: Change) => change.desc.split("\n")[0] ?? "";
  const pending = await p4.changes({ status: "pending" });
  const entries: ChangeEntry[] = [];
  if ((await p4.opened({ change: "default" })).length > 0) {
    entries.push({
      source: { kind: "pending", change: "default" },
      title: "default changelist",
      owner: identity.user,
      client: identity.client,
      local: true,
    });
  }
  for (const change of pending) {
    const mine = change.user === identity.user && change.client === identity.client;
    if (mine) {
      entries.push({
        source: change.shelved
          ? { kind: "shelved", change: change.change }
          : { kind: "pending", change: change.change },
        title: title(change),
        owner: change.user,
        client: change.client,
        local: !change.shelved,
      });
    } else if (change.shelved) {
      entries.push({
        source: { kind: "shelved", change: change.change },
        title: title(change),
        owner: change.user,
        client: change.client,
        local: false,
      });
    }
  }
  return entries;
}

export * from "./annotations.ts";
export * from "./ai-review.ts";
export * from "./diff-engine.ts";
export type { PatchJob } from "./patch.ts";
export * from "./diff-model.ts";
export * from "./semantic.ts";
