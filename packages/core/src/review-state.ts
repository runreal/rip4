import { dirname, join } from "node:path";
import { JsonStore, type StoredDocument } from "./json-store.ts";
import type { DiffOptions } from "@rip4/review";
import { profilesPath } from "./profiles.ts";
import type { HistoryFilter, ReviewHeading, ShellChange } from "./shell.ts";

const MARKS = 10_000;

/** Files marked reviewed, newest first. Stored as `{ version: 1, reviewed: [...] }`. */
export class ReviewMarks {
  private readonly store: JsonStore<string[]>;
  constructor(readonly path = join(dirname(profilesPath()), "reviewed.json")) {
    this.store = new JsonStore<string[]>({
      path,
      version: 1,
      label: "Review marks",
      parse: (data) => {
        if (
          !Array.isArray(data.reviewed) ||
          !data.reviewed.every((value) => typeof value === "string")
        )
          throw new Error("Review marks must be a list of keys");
        return (data.reviewed as string[]).slice(0, MARKS);
      },
      empty: () => [],
      serialize: (reviewed) => ({ reviewed }),
      otherVersion: "quarantine",
      maxBytes: 8 * 1024 * 1024,
    });
  }
  get quarantined(): readonly string[] {
    return this.store.quarantined;
  }
  /** The stored document, for notices about files set aside. */
  get storage(): StoredDocument {
    return this.store;
  }
  read(): Promise<readonly string[]> {
    return this.store.read();
  }
  toggle(key: string): Promise<readonly string[]> {
    return this.store.transform((items) =>
      (items.includes(key) ? items.filter((item) => item !== key) : [key, ...items]).slice(
        0,
        MARKS,
      ),
    );
  }
  flush() {
    return this.store.flush();
  }
}

/** Lines of context around each hunk, or the whole file. */
export type ReviewContext = Exclude<DiffOptions["context"], undefined>;
/** The next step of "expand context": 3, 6, 12, 24 lines, then the whole file, then back to 3. */
export const nextContext = (context: ReviewContext): ReviewContext =>
  context === "file" ? 3 : context >= 24 ? "file" : context * 2;

/** A history search as typed: each field optional, blank meaning "any". */
export interface HistorySearchText {
  readonly path?: string;
  readonly user?: string;
  readonly from?: string;
  readonly to?: string;
}
/**
 * Reads a submitted-history search form: a path in Perforce syntax only
 * (`//depot/...` or `//workspace/...`, never a local path, no `@` or `#`
 * revision, at most 1024 units), one user name, and an ordered range of
 * positive change numbers. Blank fields are left out, so an empty form
 * searches the current workspace (see `ShellController.history`).
 */
export function parseHistorySearch(text: HistorySearchText): HistoryFilter {
  const path = text.path?.trim() ?? "";
  const user = text.user?.trim() ?? "";
  if (path && (!path.startsWith("//") || path.length > 1024 || /[\0\r\n@#]/.test(path)))
    throw new Error("Enter a depot path such as //depot/src/... (no local path or revision)");
  if (user && (user.length > 128 || /[\s@#*%\0]/.test(user) || user.includes("...")))
    throw new Error("Enter one Perforce user name");
  const change = (value: string | undefined, label: string) => {
    const typed = value?.trim() ?? "";
    if (!typed) return undefined;
    const parsed = Number(typed);
    if (!/^\d{1,10}$/.test(typed) || !Number.isSafeInteger(parsed) || parsed < 1)
      throw new Error(`${label} must be a positive change number`);
    return parsed;
  };
  const from = change(text.from, "From change"),
    to = change(text.to, "To change");
  if (from !== undefined && to !== undefined && from > to)
    throw new Error("From change must not be after To change");
  return {
    ...(path ? { path } : {}),
    ...(user ? { user } : {}),
    ...(from !== undefined ? { from } : {}),
    ...(to !== undefined ? { to } : {}),
  };
}

/**
 * The text naming what the review pane shows (R03-32): the review's label,
 * owner and title (the title left out when it repeats the label), or the
 * selected change's owner when nothing is being reviewed.
 */
export function reviewHeadingText(
  reviewing: ReviewHeading | undefined,
  selected: Pick<ShellChange, "owner" | "client"> | undefined,
): string | undefined {
  if (!reviewing) return selected ? `${selected.owner}@${selected.client}` : undefined;
  const owner = reviewing.owner && `${reviewing.owner}@${reviewing.client}`;
  const title =
    reviewing.title.toLowerCase() === reviewing.label.toLowerCase() ? "" : reviewing.title;
  return [reviewing.label, owner, title].filter(Boolean).join(" · ");
}
