import type { ToolAction } from "../shared/api.ts";

/**
 * Tool requests that only read what a view lists. When one is superseded (main
 * answers `plan-stale`: the workspace moved on while it ran, for example after
 * the user's own write refreshed it), the view reloads for the new state, so
 * the failure is dropped rather than shown as an error. Previews, writes and
 * requests that open something are not here: their failures are the user's.
 */
const READS: ReadonlySet<ToolAction> = new Set<ToolAction>([
  "workspace-info",
  "streams",
  "changes",
  "opened",
  "browse",
  "candidates",
  "resolve",
  "history",
  "preview",
  "report",
  "change-info",
  "submit-files",
]);

/** True for main's typed "the workspace changed" refusal (core's `plan-stale`). */
export const isStale = (error: unknown) =>
  typeof error === "object" &&
  error !== null &&
  (error as { code?: unknown }).code === "plan-stale";

/** A failed read that a reload of its view replaces: drop it, do not show it. */
export const superseded = (action: ToolAction, error: unknown) =>
  READS.has(action) && isStale(error);

/**
 * Latest wins: each request takes a ticket, and only the newest ticket's reply
 * is shown, so an older reply that lands late (typing in a filter) never
 * replaces a newer one.
 */
export function tickets() {
  let last = 0;
  return { take: () => ++last, newest: (ticket: number) => ticket === last };
}
