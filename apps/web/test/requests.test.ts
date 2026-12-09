import { expect, test } from "vite-plus/test";
import { superseded, tickets } from "../src/client/requests.ts";

// The window's rules for replies that land after the workspace moved on.

test("a superseded read is dropped; a superseded preview or write is shown", () => {
  const stale = { name: "DesktopError", message: "Workspace changed", code: "plan-stale" };
  // A list the view reloads anyway after the refresh (a write's own, often).
  for (const action of ["browse", "changes", "opened", "history", "workspace-info"] as const)
    expect(superseded(action, stale)).toBe(true);
  // The user asked for these; a stale preview says to preview again.
  for (const action of ["apply", "file-plan", "submit-plan", "scan", "submit-inventory"] as const)
    expect(superseded(action, stale)).toBe(false);
  // Any other failure of a read is still an error.
  expect(superseded("browse", { message: "Workspace access not approved", code: "unknown" })).toBe(
    false,
  );
  expect(superseded("browse", new Error("Workspace changed"))).toBe(false);
});

test("only the newest list request is shown, so a filter never loses its last letters", () => {
  const shown = tickets();
  const s = shown.take(),
    se = shown.take(),
    ser = shown.take();
  // The replies land out of order: "ser" first, then the older ones.
  expect(shown.newest(ser)).toBe(true);
  expect(shown.newest(s)).toBe(false);
  expect(shown.newest(se)).toBe(false);
});
