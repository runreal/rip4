/**
 * One-line summaries of what a confirmed write did, for a notice or a desktop
 * notification. Each takes the typed report its service returns, so a front
 * end never inspects report shapes itself. Server messages are quoted (at
 * most three, each cut to one line); an unknown submit outcome always says
 * that nothing was replayed.
 */
import type { P4Message, SubmitIssue } from "@rip4/p4";
import type { ChangeReport } from "./changelists.ts";
import type { FileReport } from "./files.ts";
import type { ResolveResult, ResolveSyncReport, SubmitOutcome } from "./submission.ts";
import type { SyncReport } from "./workspaces.ts";

const LINE = 190;
const SUMMARY = 1024;
const cut = (text: string) => text.slice(0, SUMMARY);
function quoted(messages: readonly (string | P4Message)[]): string {
  const lines = [
    ...new Set(messages.map((m) => (typeof m === "string" ? m : m.text).slice(0, LINE))),
  ]
    .filter(Boolean)
    .slice(0, 3);
  return lines.length ? ` · ${lines.join(" · ")}` : "";
}

export function summarizeSync(report: SyncReport): string {
  if (report.cancelled)
    return report.reconcileError
      ? cut(`Cancelled; reconciliation incomplete: ${report.reconcileError}`)
      : "Cancelled and reconciled";
  const explain = quoted(report.attention.slice(0, 3).map((row) => row.message));
  if (report.failed > 0) return cut(`Some actions were refused${explain}`);
  return cut(`Updated ${report.updated} files${explain}`);
}

/**
 * The notice after "sync these files, then resolve": how many files the server
 * updated and how many it scheduled for resolve, then its messages. A file that
 * is open is not changed by the sync ("is opened and not being changed"), it
 * only gains a resolve, and an up-to-date file is neither; neither counts as
 * synced.
 */
export function summarizeResolveSync(report: ResolveSyncReport): string {
  const parts = [
    ...(report.synced ? [`Synced ${report.synced} ${report.synced === 1 ? "file" : "files"}`] : []),
    ...(report.resolve
      ? [`${report.resolve} ${report.resolve === 1 ? "file" : "files"} to resolve`]
      : []),
  ];
  return cut(`${parts.join(" · ") || "Nothing to sync"}${quoted(report.output.slice(0, 3))}`);
}

export function summarizeChange(report: ChangeReport): string {
  if (report.created !== undefined) return `Created change ${report.created}`;
  const refused = report.files
    .filter((row) => row.state === "refused")
    .slice(0, 3)
    .flatMap((row) => row.messages.slice(0, 1));
  const explain = quoted([...report.diagnostics.slice(0, 3), ...refused]);
  return cut(report.failed ? `Some actions were refused${explain}` : `Completed${explain}`);
}

export function summarizeFiles(report: FileReport): string {
  const explain = quoted(report.output.slice(0, 3));
  return cut(report.failed ? `Some actions were refused${explain}` : `Completed${explain}`);
}

/**
 * The notice after a submit: its state, the change, and the issue that kept it
 * from completing. A submitted change has no issue to name (its `issue` stays
 * the service's initial "unknown"), and an unclassified issue is named only
 * while the change is still pending.
 */
export function summarizeSubmit(outcome: SubmitOutcome): string {
  const change = outcome.submitted
    ? ` change ${outcome.submitted}`
    : outcome.pending
      ? ` change ${outcome.pending}`
      : "";
  const issue =
    outcome.state === "submitted" || (outcome.issue === "unknown" && outcome.state !== "pending")
      ? ""
      : ` · ${outcome.issue}`;
  return cut(
    `${outcome.state}${change}${issue}${
      outcome.state === "unknown"
        ? " · Verify the server state before retrying. No replay was sent."
        : ""
    }${quoted(outcome.output.slice(0, 3))}`,
  );
}

const SUBMIT_ADVICE: Readonly<Record<SubmitIssue, string>> = {
  "out-of-date": "Sync the reviewed files, preview resolves, then submit the pending change again.",
  "needs-resolve": "Review and resolve conflicts, then submit the pending change again.",
  locked: "Ask the lock owner to unlock the affected file, then refresh.",
  trigger: "Check the verbatim trigger output and correct the pending change before retrying.",
  description: "Enter a nonempty description.",
  nothing: "Review the open files and the unchanged-file policy.",
  unknown: "If the result is unknown, verify it in stock p4 before retrying.",
};

/** What to do next about a submit that did not complete, by the issue it reported. */
export function submitAdvice(issue: SubmitIssue): string {
  return SUBMIT_ADVICE[issue];
}

/**
 * The advice a submit result shows, or undefined when there is nothing to do
 * (submitted, or restored to the original changelist).
 */
export function submitOutcomeAdvice(outcome: SubmitOutcome): string | undefined {
  return outcome.state === "submitted" || outcome.state === "restored"
    ? undefined
    : submitAdvice(outcome.issue);
}

/** The first line of a submit result: what happened to the change. */
export function submitHeadline(outcome: SubmitOutcome): string {
  switch (outcome.state) {
    case "submitted":
      return `Submitted change ${outcome.submitted}`;
    case "pending":
      return `Change ${outcome.pending} is still pending`;
    case "restored":
      return "Nothing was submitted; the selected files are back in their changelist";
    case "unknown":
      return "Submit outcome unknown. Do not retry until you verify it in stock p4.";
  }
}

/**
 * The notice after a resolve: the server's info and messages, one per line,
 * or the counts of resolved records and remaining resolves when it said
 * nothing.
 */
export function summarizeResolve(result: ResolveResult): string {
  const diagnostics = result.output.flatMap((entry) =>
    entry.kind === "info" || entry.kind === "message" ? [entry.text] : [],
  );
  return (
    diagnostics.join("\n") ||
    `${result.completed.length} resolved records; ${result.remaining.entries.length} remaining`
  );
}

/** One row of a result report: a headline or a file, and what happened to it. */
export interface ReportRow {
  readonly label: string;
  readonly detail?: string;
}

/**
 * A finished submit, row by row: the headline, the advice when there is
 * something to do, a cancellation note, then the server's output line by line.
 */
export function submitReportRows(outcome: SubmitOutcome): ReportRow[] {
  const advice = submitOutcomeAdvice(outcome);
  return [
    { label: submitHeadline(outcome), detail: outcome.state },
    ...(advice ? [{ label: advice, detail: "advice" }] : []),
    ...submitDetailRows(outcome),
  ];
}

/**
 * A finished submit's rows below its headline and advice (which a front end
 * that shows those itself leaves out): a cancellation note, then the server's
 * output line by line. Empty when the server said nothing.
 */
export function submitDetailRows(outcome: SubmitOutcome): ReportRow[] {
  return [
    ...(outcome.cancelled
      ? [
          {
            label: "Upload cancellation requested; the result above is from reconciliation.",
            detail: "cancelled",
          },
        ]
      : []),
    ...outcome.output
      .flatMap((line) => line.split("\n"))
      .filter((line) => line.trim())
      .map((line) => ({ label: line, detail: "server" })),
  ];
}

/**
 * A finished resolve, row by row: what resolved and what is left, then the
 * server's info and messages.
 */
export function resolveReportRows(result: ResolveResult): ReportRow[] {
  return [
    {
      label: `${result.completed.length} resolved records · ${result.remaining.entries.length} remaining`,
    },
    ...result.output.flatMap((entry) =>
      entry.kind === "info"
        ? [{ label: entry.text, detail: "info" }]
        : entry.kind === "message"
          ? [{ label: entry.text, detail: severity(entry) }]
          : [],
    ),
  ];
}
const severity = (message: P4Message) =>
  message.severity >= 3 ? "error" : message.severity === 2 ? "warning" : "info";

/**
 * A finished sync, row by row: the headline with counts, what the server
 * reconciled after a failure or cancel, the rows that need attention (clobber
 * refusals and other messages), then the files it reported.
 */
export function syncReportRows(report: SyncReport): ReportRow[] {
  const rows: ReportRow[] = [
    {
      label: `Sync ${report.cancelled ? "cancelled" : "finished"} · ${report.updated} ${report.cancelled ? "reported" : "updated"} · ${report.failed} errors`,
    },
  ];
  if (report.reconciled)
    rows.push({
      label: `Reconciled from server: ${report.reconciled.summary.files} behind head`,
      detail: `${report.reconciled.haveSample} have and ${report.reconciled.openedSample} opened (sample)`,
    });
  if (report.reconcileError)
    rows.push({ label: "Could not reconcile", detail: report.reconcileError });
  for (const item of report.attention)
    rows.push(
      item.path
        ? { label: item.path, detail: `${item.reason ?? "attention"}: ${item.message.text}` }
        : { label: item.message.text, detail: severity(item.message) },
    );
  for (const item of report.rows)
    if (item.kind === "file")
      rows.push({ label: `${item.file.depotFile}#${item.file.rev}`, detail: item.file.action });
  return rows;
}

/** A finished changelist operation: the headline, server diagnostics, then each file's state and messages. */
export function changeReportRows(report: ChangeReport): ReportRow[] {
  if (report.created !== undefined) return [{ label: `Created change ${report.created}` }];
  return [
    {
      label: `${report.failed ? "Perforce refused some changes" : "Operation results"} · ${report.files.length} files`,
    },
    ...report.diagnostics.map((item) => ({ label: item.text, detail: severity(item) })),
    ...report.files.map((item) => ({
      label: item.identity.path,
      detail: [item.state, ...item.messages.map((message) => message.text)].join(" · "),
    })),
  ];
}

/** A finished file operation or scan apply: the headline, each reported file, then the server's messages. */
export function fileReportRows(report: FileReport): ReportRow[] {
  return [
    {
      label: `${report.failed ? "Perforce refused all or part of the operation" : "Applied the reviewed operation"} · ${report.rows.length} reported files`,
    },
    ...report.rows.map((row) => ({ label: row.file.path, detail: row.action })),
    ...report.output.map((text) => ({ label: text, detail: "message" })),
  ];
}
