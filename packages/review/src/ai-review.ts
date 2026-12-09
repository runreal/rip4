import type { Anchor, LineSide, NoteKind, Placement, ReviewThread } from "./annotations.ts";

export type AiFindingSeverity = "important" | "nit" | "pre_existing";
export type AiFindingStatus = "pending" | "accepted" | "dismissed";

export interface AiFinding {
  readonly id: string;
  readonly runId: string;
  readonly profileId: string;
  readonly profileLabel: string;
  readonly model: string;
  readonly severity: AiFindingSeverity;
  readonly kind: NoteKind;
  readonly anchor: Anchor;
  readonly title: string;
  readonly fileLabel: string;
  readonly body: string;
  readonly reasoning?: string;
  readonly originalCode?: string;
  readonly suggestedCode?: string;
  readonly confidence?: number;
  readonly status: AiFindingStatus;
  readonly promotedNoteId?: string;
  readonly createdAt: number;
}

export interface AiFindingView {
  readonly id: string;
  readonly runId: string;
  readonly profileId: string;
  readonly profileLabel: string;
  readonly model: string;
  readonly severity: AiFindingSeverity;
  readonly kind: NoteKind;
  readonly title: string;
  readonly fileLabel: string;
  readonly scope: Anchor["kind"];
  readonly fileKey?: string;
  readonly side?: LineSide;
  readonly startLine?: number;
  readonly endLine?: number;
  readonly placement?: Placement;
  readonly available: boolean;
  readonly body: string;
  readonly reasoning?: string;
  readonly originalCode?: string;
  readonly suggestedCode?: string;
  readonly confidence?: number;
  readonly status: AiFindingStatus;
  readonly promotedNoteId?: string;
  readonly createdAt: number;
}

export interface AiAskEntry {
  readonly id: string;
  readonly question: string;
  readonly answer: string;
  readonly model: string;
  readonly anchor: Anchor;
  readonly fileLabel: string;
  readonly createdAt: number;
  readonly includeInExport?: boolean;
  readonly promotedNoteId?: string;
}

export interface AiReviewSummary {
  readonly correctness?: string;
  readonly explanation: string;
  readonly confidence?: number;
  readonly counts: {
    readonly important: number;
    readonly nit: number;
    readonly preExisting: number;
  };
}

export interface AiTokenUsage {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cachedTokens?: number;
}

export interface AiReviewRun {
  readonly id: string;
  readonly providerId: string;
  readonly model: string;
  readonly profileId: string;
  readonly profileLabel: string;
  readonly scope: "change" | "file";
  readonly targetFile?: string;
  readonly status: "running" | "done" | "cancelled" | "error";
  readonly startedAt: number;
  readonly endedAt?: number;
  readonly summary?: AiReviewSummary;
  readonly error?: string;
  readonly usage?: AiTokenUsage;
}

export interface FeedbackFileMapping {
  readonly fileKey: string;
  readonly depotPath: string;
  readonly localPath?: string;
}

export interface ReviewFeedbackContext {
  readonly changeLabel: string;
  readonly changeNumber?: number | "default";
  readonly sourceKind: "pending" | "shelved" | "submitted" | "revisions" | "range";
  readonly changeTitle?: string;
  readonly client?: string;
  readonly workspaceRoot?: string;
  readonly server?: string;
  readonly files: readonly FeedbackFileMapping[];
}

export type FeedbackTargetHint = "generic" | "claude-code" | "codex" | "acp";

/**
 * JSON-serializable review feedback contract shared by v1 clipboard export
 * and v2 direct coding-agent sinks (Claude Code, Codex, ACP).
 */
export interface ReviewFeedbackPayload {
  readonly schemaVersion: 1;
  readonly context: ReviewFeedbackContext;
  readonly summary?: AiReviewSummary;
  readonly findings: readonly AiFinding[];
  readonly notes: readonly ReviewThread[];
  readonly asks?: readonly AiAskEntry[];
  readonly outdatedIds?: readonly string[];
  readonly targetHint?: FeedbackTargetHint;
}

export const OUTDATED_FEEDBACK_LABEL = "[Outdated — the code changed after this comment]";

/**
 * Return a CommonMark backtick fence longer than any consecutive backtick run
 * in `code`, preventing embedded triple backticks from closing the block early.
 */
export function codeFenceFor(code: string): string {
  let longest = 0;
  let current = 0;
  for (let i = 0; i < code.length; i++) {
    if (code.charCodeAt(i) === 96) {
      current++;
      if (current > longest) longest = current;
    } else {
      current = 0;
    }
  }
  return "`".repeat(Math.max(3, longest + 1));
}

function fencedBlock(code: string): string {
  const normalized = code.replace(/\r\n/g, "\n").replace(/\n$/, "");
  const fence = codeFenceFor(normalized);
  return `${fence}\n${normalized}\n${fence}\n`;
}

function sanitizeControl(value: string): string {
  // oxlint-disable-next-line no-control-regex -- strip terminal control characters from exported text
  return value.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "");
}

function formatLineHeading(anchor: Anchor): string {
  if (anchor.kind === "change") return "Change-wide";
  if (anchor.kind === "file") return "File Comment";
  const range =
    anchor.start === anchor.end ? `Line ${anchor.start}` : `Lines ${anchor.start}-${anchor.end}`;
  return `${range} (${anchor.side})`;
}

function severityLabel(severity: AiFindingSeverity): string {
  if (severity === "pre_existing") return "pre-existing";
  return severity;
}

type FileItem =
  | { readonly source: "ai"; readonly finding: AiFinding }
  | { readonly source: "note"; readonly thread: ReviewThread };

function sortAnchorKey(item: FileItem): [number, number] {
  const anchor = item.source === "ai" ? item.finding.anchor : item.thread.anchor;
  if (anchor.kind === "file") return [0, 0];
  if (anchor.kind === "line") return [1, anchor.start];
  return [0, 0];
}

function formatFindingBody(finding: AiFinding, outdated: boolean): string {
  const lines: string[] = [];
  if (outdated) lines.push(OUTDATED_FEEDBACK_LABEL);
  const title = sanitizeControl(finding.title).trim();
  const body = sanitizeControl(finding.body).trim();
  const prefix = `**[AI · ${severityLabel(finding.severity)} · ${finding.kind}]**`;
  if (title) {
    lines.push(`${prefix} ${title}`);
    if (body && body !== title) lines.push("", body);
  } else if (body) {
    lines.push(`${prefix} ${body}`);
  } else {
    lines.push(prefix);
  }
  if (finding.reasoning?.trim()) {
    lines.push("", `**Reasoning:** ${sanitizeControl(finding.reasoning).trim()}`);
  }
  if (finding.originalCode) {
    lines.push("", "**Replaces:**", fencedBlock(sanitizeControl(finding.originalCode)).trimEnd());
  }
  if (finding.suggestedCode) {
    lines.push(
      "",
      "**Suggested code:**",
      fencedBlock(sanitizeControl(finding.suggestedCode)).trimEnd(),
    );
  }
  return lines.join("\n");
}

function formatNoteBody(thread: ReviewThread, outdated: boolean): string {
  const lines: string[] = [];
  if (outdated) lines.push(OUTDATED_FEEDBACK_LABEL);
  const status = thread.resolved ? " (resolved)" : "";
  const [first, ...replies] = thread.messages;
  const firstText = sanitizeControl(first?.text ?? "").trim();
  lines.push(`**[${thread.kind}${status}]** ${firstText}`);
  for (const reply of replies) {
    lines.push("", `> Reply: ${sanitizeControl(reply.text).trim()}`);
  }
  return lines.join("\n");
}

function formatContextHeader(context: ReviewFeedbackContext): string {
  const meta: string[] = [`- **Review:** ${sanitizeControl(context.changeLabel)}`];
  if (context.changeTitle?.trim()) {
    meta.push(`- **Description:** ${sanitizeControl(context.changeTitle).trim()}`);
  }
  if (context.client) {
    meta.push(`- **Workspace:** \`${sanitizeControl(context.client)}\``);
  }
  if (context.workspaceRoot) {
    meta.push(`- **Workspace root:** \`${sanitizeControl(context.workspaceRoot)}\``);
  }
  meta.push(
    "",
    "_Verify each anchored line range and `Replaces:` block against the current file before making edits._",
  );
  return meta.join("\n");
}

/**
 * Render a `ReviewFeedbackPayload` into structured, agent-ready Markdown
 * suitable for pasting into Claude Code, Codex, ACP agents, or other coding
 * assistants (v1 clipboard export & v2 agent delivery).
 */
export function formatAgentFeedback(payload: ReviewFeedbackPayload): string {
  const outdated = new Set(payload.outdatedIds ?? []);
  const filesByKey = new Map<string, FeedbackFileMapping>();
  for (const f of payload.context.files) filesByKey.set(f.fileKey, f);

  const globalFindings = payload.findings.filter((f) => f.anchor.kind === "change");
  const globalNotes = payload.notes.filter((n) => n.anchor.kind === "change");
  const fileFindings = payload.findings.filter((f) => f.anchor.kind !== "change");
  const fileNotes = payload.notes.filter((n) => n.anchor.kind !== "change");
  const asks = (payload.asks ?? []).filter((a) => a.includeInExport !== false);

  const sections: string[] = ["# Code Review Feedback", formatContextHeader(payload.context)];

  if (!payload.findings.length && !payload.notes.length && !asks.length && !payload.summary) {
    sections.push("No review feedback selected.");
    return `${sections.join("\n\n")}\n`;
  }

  if (payload.summary) {
    const summaryLines: string[] = ["## Review Summary"];
    if (payload.summary.correctness) {
      summaryLines.push(`- **Verdict:** ${sanitizeControl(payload.summary.correctness)}`);
    }
    const { important, nit, preExisting } = payload.summary.counts;
    summaryLines.push(
      `- **Findings:** ${important} important, ${nit} nit, ${preExisting} pre-existing`,
    );
    if (payload.summary.explanation.trim()) {
      summaryLines.push("", sanitizeControl(payload.summary.explanation).trim());
    }
    sections.push(summaryLines.join("\n"));
  }

  if (globalFindings.length || globalNotes.length) {
    const blocks: string[] = ["## Global Comments"];
    for (const f of globalFindings) blocks.push(formatFindingBody(f, outdated.has(f.id)));
    for (const n of globalNotes) blocks.push(formatNoteBody(n, outdated.has(n.id)));
    sections.push(blocks.join("\n\n"));
  }

  const grouped = new Map<string, { label: string; depotPath?: string; items: FileItem[] }>();
  const ensureGroup = (fileKey: string, fallbackLabel: string) => {
    let group = grouped.get(fileKey);
    if (!group) {
      const mapping = filesByKey.get(fileKey);
      const label = mapping?.localPath ?? mapping?.depotPath ?? fallbackLabel;
      const depotPath =
        mapping?.localPath && mapping.depotPath !== mapping.localPath
          ? mapping.depotPath
          : undefined;
      group = { label, ...(depotPath ? { depotPath } : {}), items: [] };
      grouped.set(fileKey, group);
    }
    return group;
  };

  for (const finding of fileFindings) {
    if (finding.anchor.kind === "change") continue;
    ensureGroup(finding.anchor.file, finding.fileLabel).items.push({ source: "ai", finding });
  }
  for (const thread of fileNotes) {
    if (thread.anchor.kind === "change") continue;
    ensureGroup(thread.anchor.file, thread.title).items.push({ source: "note", thread });
  }

  for (const group of grouped.values()) {
    group.items.sort((a, b) => {
      const [sa, la] = sortAnchorKey(a);
      const [sb, lb] = sortAnchorKey(b);
      return sa - sb || la - lb;
    });
    const parts: string[] = [`## \`${sanitizeControl(group.label)}\``];
    if (group.depotPath) {
      parts.push(`_Depot path: \`${sanitizeControl(group.depotPath)}\`_`);
    }
    for (const item of group.items) {
      const anchor = item.source === "ai" ? item.finding.anchor : item.thread.anchor;
      const heading = `### ${formatLineHeading(anchor)}`;
      const body =
        item.source === "ai"
          ? formatFindingBody(item.finding, outdated.has(item.finding.id))
          : formatNoteBody(item.thread, outdated.has(item.thread.id));
      parts.push(`${heading}\n\n${body}`);
    }
    sections.push(parts.join("\n\n"));
  }

  if (asks.length) {
    const blocks: string[] = ["## Review Q&A"];
    for (const entry of asks) {
      const mapping =
        entry.anchor.kind !== "change" ? filesByKey.get(entry.anchor.file) : undefined;
      const loc =
        entry.anchor.kind === "change"
          ? "Change-wide"
          : `${mapping?.localPath ?? mapping?.depotPath ?? entry.fileLabel} · ${formatLineHeading(entry.anchor)}`;
      blocks.push(
        `### ${sanitizeControl(loc)}\n\n**Q:** ${sanitizeControl(entry.question).trim()}\n\n**A:** ${sanitizeControl(entry.answer).trim()}`,
      );
    }
    sections.push(blocks.join("\n\n"));
  }

  return `${sections.join("\n\n")}\n`;
}

/** Convenience wrapper to export a single AI finding for pasting to a coding agent. */
export function formatSingleFindingForAgent(
  finding: AiFinding,
  context: ReviewFeedbackContext,
  outdated = false,
): string {
  return formatAgentFeedback({
    schemaVersion: 1,
    context,
    findings: [finding],
    notes: [],
    ...(outdated ? { outdatedIds: [finding.id] } : {}),
  });
}
