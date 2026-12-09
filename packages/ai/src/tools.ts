import { randomUUID } from "node:crypto";
import { relative, resolve } from "node:path";
import type { FxHostTool } from "libfx/node";
import {
  createAnchor,
  reviewSideLines,
  type AiFinding,
  type AiFindingSeverity,
  type AiReviewSummary,
  type Anchor,
  type FileDiff,
  type LineSide,
  type NoteKind,
} from "@rip4/review";
import { readWorkspaceFileSafely, searchWorkspaceSafely } from "./workspace-read.ts";

export interface ReviewToolFileEntry {
  readonly key: string;
  readonly depotPath: string;
  readonly localPath?: string;
  readonly action: string;
  readonly type: string;
  readonly oldLabel: string;
  readonly newLabel: string;
  readonly additions?: number;
  readonly deletions?: number;
}

export interface ReviewToolContext {
  readonly runId: string;
  readonly profileId: string;
  readonly profileLabel: string;
  readonly model: string;
  readonly changeLabel: string;
  readonly changeTitle?: string;
  readonly workspaceRoot?: string;
  readonly allowWorkspaceRead: boolean;
  readonly maxFilesPerRun: number;
  readonly files: readonly ReviewToolFileEntry[];
  readonly loadDiff: (fileKey: string, signal: AbortSignal) => Promise<FileDiff>;
  readonly onFinding?: (finding: AiFinding) => void;
  readonly onSummary?: (summary: AiReviewSummary) => void;
}

const MAX_DIFF_CHARS = 48_000;
const MAX_READ_LINES = 200;

function matchFileEntry(
  files: readonly ReviewToolFileEntry[],
  query: string,
  workspaceRoot?: string,
): ReviewToolFileEntry | undefined {
  const trimmed = query.trim();
  if (!trimmed) return undefined;
  // Exact match by depot path, local path, or key.
  for (const f of files) {
    if (f.depotPath === trimmed || f.localPath === trimmed || f.key === trimmed) return f;
  }
  // Relative path against workspace root.
  if (workspaceRoot) {
    const resolved = resolve(workspaceRoot, trimmed);
    for (const f of files) {
      if (f.localPath && resolve(f.localPath) === resolved) return f;
    }
  }
  // Suffix match when unambiguous.
  const suffix = trimmed.replace(/^\.?\//, "");
  const suffixMatches = files.filter(
    (f) =>
      f.depotPath.endsWith(`/${suffix}`) ||
      (f.localPath ? f.localPath.endsWith(`/${suffix}`) : false),
  );
  if (suffixMatches.length === 1) return suffixMatches[0];
  return undefined;
}

function normalizeSeverity(value: unknown): AiFindingSeverity {
  if (value === "important" || value === "nit" || value === "pre_existing") return value;
  return "important";
}

function normalizeKind(value: unknown, severity: AiFindingSeverity): NoteKind {
  if (value === "concern" || value === "suggestion" || value === "comment") return value;
  return severity === "important" ? "concern" : "suggestion";
}

function formatNumberedLines(lines: readonly string[], startLine: number, endLine: number): string {
  const clampedStart = Math.max(1, startLine);
  const clampedEnd = Math.min(lines.length, Math.max(clampedStart, endLine));
  const out: string[] = [];
  for (let i = clampedStart; i <= clampedEnd; i++) {
    out.push(`${i}: ${lines[i - 1] ?? ""}`);
  }
  return out.join("\n");
}

function sanitizeOptionalCode(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = value.replace(/\r\n/g, "\n");
  return cleaned.trim().length > 0 ? cleaned.slice(0, 8192) : undefined;
}

/**
 * Create the strictly read-only inspection tools shared by both automated
 * code review and inline "Ask about…" Q&A.
 */
export function createReadOnlyReviewTools(ctx: ReviewToolContext): {
  tools: FxHostTool[];
  loadedDiffs: Map<string, FileDiff>;
} {
  const loadedDiffs = new Map<string, FileDiff>();
  const getDiff = async (fileKey: string, signal: AbortSignal): Promise<FileDiff> => {
    const cached = loadedDiffs.get(fileKey);
    if (cached) return cached;
    const loaded = await ctx.loadDiff(fileKey, signal);
    loadedDiffs.set(fileKey, loaded);
    return loaded;
  };

  const tools: FxHostTool[] = [
    {
      name: "list_changed_files",
      description:
        "List the changed files in the Perforce review, including depot paths, local workspace paths (when mapped), actions, and +/- line counts.",
      inputSchema: {
        type: "object",
        properties: {
          offset: { type: "integer", description: "0-based offset into the file manifest." },
          limit: { type: "integer", description: "Max files to return (default 100, max 200)." },
        },
        additionalProperties: false,
      },
      idempotent: true,
      writes: false,
      execute(input: { offset?: number; limit?: number }) {
        const offset = Math.max(0, Number.isInteger(input?.offset) ? input.offset! : 0);
        const limit = Math.min(
          200,
          Math.max(
            1,
            Number.isInteger(input?.limit) ? input.limit! : Math.min(100, ctx.maxFilesPerRun),
          ),
        );
        const slice = ctx.files.slice(offset, offset + limit).map((f) => ({
          depotPath: f.depotPath,
          ...(f.localPath
            ? {
                localPath: ctx.workspaceRoot
                  ? relative(ctx.workspaceRoot, f.localPath) || f.localPath
                  : f.localPath,
              }
            : {}),
          action: f.action,
          type: f.type,
          oldLabel: f.oldLabel,
          newLabel: f.newLabel,
          ...(f.additions !== undefined ? { additions: f.additions } : {}),
          ...(f.deletions !== undefined ? { deletions: f.deletions } : {}),
        }));
        return {
          change: ctx.changeLabel,
          ...(ctx.changeTitle ? { description: ctx.changeTitle } : {}),
          totalFiles: ctx.files.length,
          offset,
          returned: slice.length,
          files: slice,
        };
      },
    },
    {
      name: "get_file_diff",
      description:
        "Load the unified diff patch for a changed file in the review. Returns unified diff hunks with line numbers.",
      inputSchema: {
        type: "object",
        properties: {
          file: {
            type: "string",
            description: "The depotPath or localPath of the changed file from list_changed_files.",
          },
          offsetChars: {
            type: "integer",
            description: "Optional character offset for paging through very large patches.",
          },
        },
        required: ["file"],
        additionalProperties: false,
      },
      idempotent: true,
      writes: false,
      async execute(input: { file: string; offsetChars?: number }, toolCtx) {
        const entry = matchFileEntry(ctx.files, String(input?.file ?? ""), ctx.workspaceRoot);
        if (!entry) {
          return `File not found in review manifest: ${String(input?.file ?? "")}`;
        }
        const diff = await getDiff(entry.key, toolCtx.signal);
        if (diff.binary) {
          return `File ${entry.depotPath} is binary (${diff.type}); no text diff available.`;
        }
        if (!diff.patch) {
          return diff.summary
            ? `No text patch for ${entry.depotPath}: ${diff.summary}`
            : `No text changes in ${entry.depotPath}.`;
        }
        const offset = Math.max(0, Number.isInteger(input?.offsetChars) ? input.offsetChars! : 0);
        const slice = diff.patch.slice(offset, offset + MAX_DIFF_CHARS);
        const remaining = Math.max(0, diff.patch.length - (offset + slice.length));
        const header = [
          `File: ${entry.depotPath}`,
          ...(diff.localPath ? [`Local: ${diff.localPath}`] : []),
          `Action: ${diff.action} (${diff.oldLabel} -> ${diff.newLabel}, +${diff.additions}/-${diff.deletions})`,
          ...(remaining > 0
            ? [
                `[Truncated: showing chars ${offset}..${offset + slice.length} of ${diff.patch.length}; call again with offsetChars=${offset + slice.length} to read more]`,
              ]
            : []),
        ].join("\n");
        return `${header}\n\n${slice}`;
      },
    },
    {
      name: "read_file_lines",
      description:
        "Read a bounded range of lines (max 200 lines) from a reviewed file's old or new side, or (when workspace reads are enabled) from any file inside the active workspace root for surrounding context.",
      inputSchema: {
        type: "object",
        properties: {
          file: {
            type: "string",
            description: "Depot path of a reviewed file, or a path relative to the workspace root.",
          },
          side: {
            type: "string",
            enum: ["new", "old"],
            description: 'Which side to read for a reviewed file (default "new").',
          },
          startLine: { type: "integer", description: "1-based start line number (default 1)." },
          endLine: {
            type: "integer",
            description: "1-based inclusive end line number (max 200 lines from startLine).",
          },
        },
        required: ["file"],
        additionalProperties: false,
      },
      idempotent: true,
      writes: false,
      async execute(
        input: { file: string; side?: LineSide; startLine?: number; endLine?: number },
        toolCtx,
      ) {
        const start = Math.max(1, Number.isInteger(input?.startLine) ? input.startLine! : 1);
        const requestedEnd = Number.isInteger(input?.endLine)
          ? input.endLine!
          : start + MAX_READ_LINES - 1;
        const end = Math.min(start + MAX_READ_LINES - 1, Math.max(start, requestedEnd));
        const side: LineSide = input?.side === "old" ? "old" : "new";

        const entry = matchFileEntry(ctx.files, String(input?.file ?? ""), ctx.workspaceRoot);
        if (entry) {
          const diff = await getDiff(entry.key, toolCtx.signal);
          const lines = reviewSideLines(diff, side);
          if (lines) {
            if (start > lines.length) {
              return `${entry.depotPath} (${side}) has only ${lines.length} lines.`;
            }
            return `${entry.depotPath} (${side}, lines ${start}-${Math.min(end, lines.length)} of ${lines.length}):\n${formatNumberedLines(lines, start, end)}`;
          }
        }

        if (!ctx.allowWorkspaceRead || !ctx.workspaceRoot) {
          return `Cannot read ${String(input?.file ?? "")}: file side is not loaded and workspace reading is disabled.`;
        }
        const target = entry?.localPath ?? String(input?.file ?? "");
        const read = await readWorkspaceFileSafely(ctx.workspaceRoot, target, {
          signal: toolCtx.signal,
        });
        const lines = read.content.replace(/\r\n/g, "\n").split("\n");
        if (start > lines.length) {
          return `${read.relativePath} has only ${lines.length} lines.`;
        }
        return `${read.relativePath} (workspace, lines ${start}-${Math.min(end, lines.length)} of ${lines.length}${read.truncated ? ", file truncated" : ""}):\n${formatNumberedLines(lines, start, end)}`;
      },
    },
  ];

  if (ctx.allowWorkspaceRead && ctx.workspaceRoot) {
    const root = ctx.workspaceRoot;
    tools.push({
      name: "search_workspace",
      description:
        "Search for a literal text string across files inside the active workspace root (read-only, max 40 matches) to verify callers, symbols, and definitions.",
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string", description: "Literal text to search for." },
          subpath: {
            type: "string",
            description: "Optional subfolder relative to the workspace root to narrow the search.",
          },
          caseSensitive: { type: "boolean", description: "Case-sensitive match (default false)." },
        },
        required: ["query"],
        additionalProperties: false,
      },
      idempotent: true,
      writes: false,
      async execute(input: { query: string; subpath?: string; caseSensitive?: boolean }, toolCtx) {
        const query = String(input?.query ?? "").trim();
        if (!query) return "Provide a non-empty search query.";
        const result = await searchWorkspaceSafely(root, query, {
          ...(input?.subpath ? { subpath: input.subpath } : {}),
          ...(input?.caseSensitive !== undefined ? { caseSensitive: input.caseSensitive } : {}),
          signal: toolCtx.signal,
        });
        return result;
      },
    });
  }

  return { tools, loadedDiffs };
}

/**
 * Create the complete read-only review toolset including `report_finding` and
 * `finish_review` for streaming structured findings during a review run.
 */
export function createCodeReviewTools(ctx: ReviewToolContext): {
  tools: FxHostTool[];
  findings: AiFinding[];
  getSummary: () => AiReviewSummary | undefined;
} {
  const { tools, loadedDiffs } = createReadOnlyReviewTools(ctx);
  const findings: AiFinding[] = [];
  let summary: AiReviewSummary | undefined;

  const ensureDiff = async (
    fileKey: string,
    signal: AbortSignal,
  ): Promise<FileDiff | undefined> => {
    const cached = loadedDiffs.get(fileKey);
    if (cached) return cached;
    try {
      const loaded = await ctx.loadDiff(fileKey, signal);
      loadedDiffs.set(fileKey, loaded);
      return loaded;
    } catch {
      return undefined;
    }
  };

  tools.push(
    {
      name: "report_finding",
      description:
        "Record one anchored code review finding so it appears inline in rip4 immediately.",
      inputSchema: {
        type: "object",
        properties: {
          severity: {
            type: "string",
            enum: ["important", "nit", "pre_existing"],
            description: "Severity of the finding.",
          },
          kind: {
            type: "string",
            enum: ["concern", "suggestion", "comment"],
            description: "Annotation kind matching rip4 review notes.",
          },
          file: {
            type: ["string", "null"],
            description:
              "Depot path or local path from list_changed_files. Null for a change-wide finding.",
          },
          side: {
            type: ["string", "null"],
            enum: ["new", "old", null],
            description: 'Diff side ("new" or "old") when line-scoped.',
          },
          startLine: {
            type: ["integer", "null"],
            description: "1-based start line number. Null for file-wide or change-wide findings.",
          },
          endLine: {
            type: ["integer", "null"],
            description: "1-based inclusive end line number (defaults to startLine).",
          },
          title: {
            type: "string",
            description: "Concise one-line headline summarizing the issue.",
          },
          body: {
            type: "string",
            description: "Clear explanation of the problem and how to fix it.",
          },
          reasoning: {
            type: ["string", "null"],
            description: "Brief verification trace explaining why this is a real issue.",
          },
          suggestedCode: {
            type: ["string", "null"],
            description:
              "Optional replacement code block for the anchored line range (only when unambiguous).",
          },
          confidence: {
            type: ["number", "null"],
            description: "Confidence between 0 and 1.",
          },
        },
        required: ["severity", "kind", "title", "body"],
        additionalProperties: false,
      },
      idempotent: false,
      writes: true,
      async execute(
        input: {
          severity?: unknown;
          kind?: unknown;
          file?: string | null;
          side?: LineSide | null;
          startLine?: number | null;
          endLine?: number | null;
          title?: string;
          body?: string;
          reasoning?: string | null;
          suggestedCode?: string | null;
          confidence?: number | null;
        },
        toolCtx,
      ) {
        if (findings.length >= 64) {
          return "Maximum of 64 findings per review reached; summarize remaining points in finish_review.";
        }
        const severity = normalizeSeverity(input?.severity);
        const kind = normalizeKind(input?.kind, severity);
        const title = String(input?.title ?? "")
          .trim()
          .slice(0, 200);
        const body = String(input?.body ?? "")
          .trim()
          .slice(0, 4096);
        if (!title && !body) return "Finding rejected: title or body is required.";

        const entry =
          typeof input?.file === "string" && input.file.trim()
            ? matchFileEntry(ctx.files, input.file, ctx.workspaceRoot)
            : undefined;

        let anchor: Anchor = { kind: "change" };
        let fileLabel = "Change";
        let originalCode: string | undefined;

        if (entry) {
          fileLabel = entry.depotPath;
          const start =
            typeof input?.startLine === "number" && Number.isSafeInteger(input.startLine)
              ? input.startLine
              : undefined;
          const rawEnd =
            typeof input?.endLine === "number" && Number.isSafeInteger(input.endLine)
              ? input.endLine
              : start;
          if (start !== undefined && rawEnd !== undefined && start >= 1 && rawEnd >= start) {
            const side: LineSide = input?.side === "old" ? "old" : "new";
            const diff = await ensureDiff(entry.key, toolCtx.signal);
            const clampedEnd = Math.min(rawEnd, start + 31);
            try {
              anchor = createAnchor(
                { kind: "line", file: entry.key, side, start, end: clampedEnd },
                diff,
              );
              const lines = diff ? reviewSideLines(diff, side) : undefined;
              if (lines) {
                originalCode = lines.slice(start - 1, clampedEnd).join("\n");
              }
            } catch {
              // If the model picked a line number outside the loaded side, fall back cleanly to file scope.
              anchor = { kind: "file", file: entry.key };
            }
          } else {
            anchor = { kind: "file", file: entry.key };
          }
        }

        const reasoning =
          typeof input?.reasoning === "string" && input.reasoning.trim()
            ? input.reasoning.trim().slice(0, 2048)
            : undefined;
        const suggestedCode = sanitizeOptionalCode(input?.suggestedCode);
        const confidence =
          typeof input?.confidence === "number" &&
          Number.isFinite(input.confidence) &&
          input.confidence >= 0 &&
          input.confidence <= 1
            ? input.confidence
            : undefined;

        const finding: AiFinding = {
          id: randomUUID(),
          runId: ctx.runId,
          profileId: ctx.profileId,
          profileLabel: ctx.profileLabel,
          model: ctx.model,
          severity,
          kind,
          anchor,
          title: title || body.split("\n")[0]!.slice(0, 120),
          fileLabel,
          body: body || title,
          ...(reasoning ? { reasoning } : {}),
          ...(originalCode ? { originalCode } : {}),
          ...(suggestedCode ? { suggestedCode } : {}),
          ...(confidence !== undefined ? { confidence } : {}),
          status: "pending",
          createdAt: Date.now(),
        };
        findings.push(finding);
        ctx.onFinding?.(finding);
        return { recorded: true, id: finding.id, scope: anchor.kind, count: findings.length };
      },
    },
    {
      name: "finish_review",
      description:
        "Complete the code review with a concise overall summary and verdict after reporting all findings.",
      inputSchema: {
        type: "object",
        properties: {
          correctness: {
            type: "string",
            description:
              'Short verdict such as "looks good", "minor issues", or "needs fixes before submit".',
          },
          explanation: {
            type: "string",
            description: "Concise overall summary of the review.",
          },
          confidence: {
            type: ["number", "null"],
            description: "Overall confidence between 0 and 1.",
          },
        },
        required: ["explanation"],
        additionalProperties: false,
      },
      idempotent: false,
      writes: true,
      execute(input: { correctness?: string; explanation?: string; confidence?: number | null }) {
        const counts = {
          important: findings.filter((f) => f.severity === "important").length,
          nit: findings.filter((f) => f.severity === "nit").length,
          preExisting: findings.filter((f) => f.severity === "pre_existing").length,
        };
        const confidence =
          typeof input?.confidence === "number" &&
          Number.isFinite(input.confidence) &&
          input.confidence >= 0 &&
          input.confidence <= 1
            ? input.confidence
            : undefined;
        summary = {
          ...(input?.correctness?.trim()
            ? { correctness: input.correctness.trim().slice(0, 120) }
            : {}),
          explanation: String(input?.explanation ?? "")
            .trim()
            .slice(0, 4096),
          ...(confidence !== undefined ? { confidence } : {}),
          counts,
        };
        ctx.onSummary?.(summary);
        return { completed: true, counts };
      },
    },
  );

  return {
    tools,
    findings,
    getSummary: () => summary,
  };
}
