/**
 * Rules of the submit and resolve forms that every front end shares: which
 * request a reviewed selection becomes, how moved pairs are selected together,
 * when the final review is fresh enough to submit, and which files a resolve
 * acts on when none are chosen. Pure: no I/O. `SubmissionService.plan` and
 * `resolve` re-check everything against the server.
 */
import type { ChangeNumber, SubmitOptions } from "@rip4/p4";
import type { ChangeEntry, ReviewSource } from "@rip4/review";
import { changeKey, type ShellSnapshot } from "./shell.ts";
import type { ResolvePlan, SubmitFile, SubmitOutcome, SubmitRequest } from "./submission.ts";

/** A shelf submits complete and takes no client options: these are the ones it sends. */
const SHELF_OPTIONS: SubmitOptions = Object.freeze({ unchanged: "submit", reopen: false });

/**
 * The request for a reviewed submit form.
 *
 * - A shelf (`shelf: true`) submits every shelved file with its own
 *   description and no client options.
 * - Otherwise the request names the checked keys only when they are a subset
 *   of the inventory (all checked submits the whole change), and carries the
 *   description only when it is not blank (blank keeps the change's own).
 */
export function submitRequestFor(form: {
  readonly change: ChangeNumber;
  readonly shelf: boolean;
  readonly files: readonly SubmitFile[];
  readonly checked: ReadonlySet<string>;
  readonly description: string;
  readonly options: SubmitOptions;
}): SubmitRequest {
  const { change, shelf, files, checked, description } = form;
  return {
    change,
    shelf,
    options: shelf ? SHELF_OPTIONS : form.options,
    ...(!shelf && checked.size !== files.length ? { keys: [...checked] } : {}),
    ...(!shelf && description.trim() ? { description } : {}),
  };
}

/**
 * Checks or clears the file `key` names, with its moved-pair mate, so the two
 * halves of a move are submitted together. An unknown key changes nothing.
 */
export function toggleSubmitFile(
  files: readonly SubmitFile[],
  checked: ReadonlySet<string>,
  key: string,
): ReadonlySet<string> {
  const file = files.find((item) => item.identity.key === key);
  if (!file) return checked;
  const next = new Set(checked);
  const on = checked.has(file.identity.key);
  for (const item of [file.identity.key, ...(file.mate ? [file.mate] : [])])
    if (on) next.delete(item);
    else next.add(item);
  return next;
}

/** True when the final review is loaded, current and not empty, so a submit may be sent. */
export function reviewReadyForSubmit(
  snapshot: Pick<ShellSnapshot, "review" | "paneStale">,
): boolean {
  return !!snapshot.review && !snapshot.paneStale && snapshot.review.files.length > 0;
}

/** Refuses a submit whose final review is not ready (see `reviewReadyForSubmit`). */
export function requireReviewForSubmit(snapshot: Pick<ShellSnapshot, "review" | "paneStale">) {
  if (!reviewReadyForSubmit(snapshot)) throw new Error("Reload the final review before submitting");
}

/**
 * What a submit result offers next. A change left pending can be submitted
 * again or have its resolves previewed; an out-of-date refusal can first sync
 * the reviewed files. Each step is a new preview, never a replay.
 */
export function submitNextSteps(outcome: SubmitOutcome): {
  readonly retry: boolean;
  readonly resolve: boolean;
  readonly sync: boolean;
} {
  const pending = outcome.state === "pending" && outcome.pending !== undefined;
  return { retry: pending, resolve: pending, sync: pending && outcome.issue === "out-of-date" };
}

/** The files a resolve acts on: the chosen ones, or every pending resolve when none are chosen. */
export function resolveKeysFor(
  plan: ResolvePlan | undefined,
  chosen: ReadonlySet<string>,
): string[] {
  return [...(chosen.size ? chosen : new Set(plan?.entries.map(({ file }) => file.key) ?? []))];
}

export interface ChangeRangeSelection {
  readonly eligible: true;
  readonly from: number;
  readonly to: number;
  readonly count: number;
  readonly source: Extract<ReviewSource, { kind: "range" }>;
}

export interface IneligibleChangeRange {
  readonly eligible: false;
  readonly reason: "too-few" | "not-submitted";
}

export type ChangeRangeResult = ChangeRangeSelection | IneligibleChangeRange;

/**
 * Decide whether selected change rows are eligible for a submitted-changelist
 * range review and derive ordered `from`/`to` bounds.
 *
 * Requires at least two distinct submitted changelist numbers and rejects any
 * selection containing pending or shelved rows.
 */
export function submittedChangeRange(
  entries: readonly Pick<ChangeEntry, "source">[],
): ChangeRangeResult {
  if (entries.length < 2) return { eligible: false, reason: "too-few" };
  const changes = new Set<number>();
  for (const entry of entries) {
    if (entry.source.kind !== "submitted") {
      return { eligible: false, reason: "not-submitted" };
    }
    changes.add(entry.source.change);
  }
  if (changes.size < 2) return { eligible: false, reason: "too-few" };
  let from = Infinity;
  let to = -Infinity;
  for (const change of changes) {
    if (change < from) from = change;
    if (change > to) to = change;
  }
  return {
    eligible: true,
    from,
    to,
    count: changes.size,
    source: { kind: "range", from, to },
  };
}

export interface SubmitTarget {
  readonly change: ChangeNumber;
  readonly shelf: boolean;
}

/**
 * Map a queue entry (or no selection) to the submit/resolve changelist target.
 *
 * - `undefined` defaults to `{ change: "default", shelf: false }`.
 * - A pending entry maps to `{ change, shelf: false }`.
 * - A shelved entry maps to `{ change, shelf: true }`.
 * - A submitted entry is not submittable and returns `undefined`.
 */
export function submitTargetForEntry(
  entry: Pick<ChangeEntry, "source"> | undefined,
): SubmitTarget | undefined {
  if (!entry) return { change: "default", shelf: false };
  if (entry.source.kind === "submitted") return undefined;
  return {
    change: entry.source.change,
    shelf: entry.source.kind === "shelved",
  };
}

/** Resolve the submit/resolve target for the currently selected queue entry in a shell snapshot. */
export function selectedSubmitTarget(
  snapshot: Pick<ShellSnapshot, "queue" | "selected">,
): SubmitTarget | undefined {
  const entry = snapshot.queue.find((item) => changeKey(item) === snapshot.selected);
  return submitTargetForEntry(entry);
}
