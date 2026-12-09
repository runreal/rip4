import { readdir, readFile, stat } from "node:fs/promises";
import { basename, extname, join } from "node:path";

export type ReviewProfileSource = "builtin" | "user";

export interface ReviewProfile {
  readonly id: string;
  readonly label: string;
  readonly description: string;
  readonly instructions: string;
  readonly source: ReviewProfileSource;
  readonly sourcePath?: string;
}

export const BUILTIN_DEFAULT_PROFILE_ID = "builtin:default";

export const BUILTIN_REVIEW_PROFILES: readonly ReviewProfile[] = Object.freeze([
  {
    id: BUILTIN_DEFAULT_PROFILE_ID,
    label: "Default",
    description: "Bugs, regressions, edge cases, and concrete security issues",
    source: "builtin",
    instructions: `You are a focused, high-signal code reviewer inspecting a Perforce changelist.
Your job is to find real bugs, regressions, broken edge cases, race conditions, resource leaks, and concrete security issues in the changed code.

Review guidelines:
- Inspect the changed files using your read-only tools before reporting findings.
- Read surrounding code and call sites when needed to verify whether an issue is real.
- Prioritize demonstrable defects over style nits, formatting preferences, or hypothetical concerns.
- Keep each finding concise, concrete, and actionable so a developer or their primary coding agent can verify and fix it directly.
- Include a short suggested code replacement only when the fix is unambiguous and localized.`,
  },
  {
    id: "builtin:bugs-only",
    label: "Bugs Only",
    description: "Strict correctness, logic bugs, and regressions only (no nits)",
    source: "builtin",
    instructions: `You are a strict bug-hunting code reviewer inspecting a Perforce changelist.
Report ONLY demonstrable correctness bugs, crashes, data corruption, logic errors, broken error handling, or regressions introduced by this change.
Do not report style nits, refactoring suggestions, naming opinions, or speculative issues.`,
  },
  {
    id: "builtin:security",
    label: "Security",
    description: "Trust boundaries, injection, auth, secrets, and unsafe I/O",
    source: "builtin",
    instructions: `You are a security-focused code reviewer inspecting a Perforce changelist.
Focus on concrete vulnerabilities with realistic exploit paths: injection (command, SQL, path traversal, symlink escape), authentication/authorization bypasses, credential or secret leakage, unsafe deserialization, TOCTOU races, and broken cryptographic or TLS checks.
Verify trust boundaries by reading surrounding callers and helpers before reporting.`,
  },
  {
    id: "builtin:performance",
    label: "Performance",
    description: "Hot-path allocations, quadratic loops, blocking I/O, and leaks",
    source: "builtin",
    instructions: `You are a performance-focused code reviewer inspecting a Perforce changelist.
Look for algorithmic regressions (O(n^2) on unbounded inputs), unnecessary synchronous/blocking I/O, unbounded caches or memory leaks, redundant Perforce/network round trips, and excessive work in hot rendering or streaming paths.
Only flag issues with meaningful real-world impact.`,
  },
]);

/**
 * Deterministic reporting contract appended to every review profile (including
 * custom user profiles) so findings always stream via `report_finding` and
 * conclude with `finish_review`.
 */
export const REPORTING_CONTRACT = `## Reporting Contract

You are a read-only reviewer integrated into rip4. You do NOT edit files or run shell commands.
Use the provided tools to inspect the diff and surrounding context, then report findings cleanly:

1. Call \`list_changed_files\` first (unless reviewing a single specified file), then call \`get_file_diff\` on the relevant files.
2. Call \`read_file_lines\` or \`search_workspace\` (when available) whenever you need surrounding code, types, or callers to be sure a finding is accurate.
3. For each distinct issue, call \`report_finding\` immediately:
   - One finding per issue; do not bundle unrelated issues together.
   - Use exact file paths matching the manifest (\`depotPath\` or \`localPath\`).
   - For line-scoped findings, provide \`side\` ("new" for added/context lines in the updated code, "old" for deleted lines), \`startLine\`, and \`endLine\` matching the exact line numbers from \`get_file_diff\` / \`read_file_lines\`.
   - Use \`severity\`: "important" (must fix / real bug or security risk), "nit" (minor improvement), or "pre_existing" (existing defect noticed nearby).
   - Use \`kind\`: "concern" (bug/risk), "suggestion" (concrete improvement), or "comment" (observation/question).
   - Provide concise \`title\`, clear \`body\`, brief \`reasoning\`, and optional \`suggestedCode\` when a localized drop-in fix helps.
4. When done inspecting, ALWAYS call \`finish_review\` with a concise overall explanation and verdict (even if you found zero issues).`;

const MAX_PROFILE_BYTES = 32 * 1024;

function parseFrontmatter(raw: string): {
  label?: string;
  description?: string;
  body: string;
} {
  const normalized = raw.replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n")) return { body: normalized.trim() };
  const end = normalized.indexOf("\n---\n", 4);
  if (end < 0) return { body: normalized.trim() };
  const header = normalized.slice(4, end);
  const body = normalized.slice(end + 5).trim();
  let label: string | undefined;
  let description: string | undefined;
  for (const line of header.split("\n")) {
    const match = /^([a-zA-Z0-9_-]+)\s*:\s*(.+)$/.exec(line.trim());
    if (!match) continue;
    const key = match[1]!.toLowerCase();
    const val = match[2]!.trim().replace(/^["']|["']$/g, "");
    if ((key === "name" || key === "label" || key === "title") && val) label = val;
    if (key === "description" && val) description = val;
  }
  return { ...(label ? { label } : {}), ...(description ? { description } : {}), body };
}

/**
 * Load user-defined review profiles from a directory of `.md` files (e.g.
 * `~/.config/rip4/review-profiles/`). Missing directories return an empty list.
 */
export async function loadCustomReviewProfiles(dir: string): Promise<ReviewProfile[]> {
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return [];
    throw error;
  }
  const profiles: ReviewProfile[] = [];
  for (const entry of entries.sort()) {
    if (extname(entry).toLowerCase() !== ".md") continue;
    const full = join(dir, entry);
    try {
      const info = await stat(full);
      if (!info.isFile() || info.size === 0 || info.size > MAX_PROFILE_BYTES) continue;
      const raw = await readFile(full, "utf8");
      const parsed = parseFrontmatter(raw);
      if (!parsed.body) continue;
      const slug = basename(entry, extname(entry))
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, "-");
      if (!slug) continue;
      profiles.push({
        id: `user:${slug}`,
        label: parsed.label ?? basename(entry, extname(entry)),
        description: parsed.description ?? `Custom profile (${entry})`,
        instructions: parsed.body,
        source: "user",
        sourcePath: full,
      });
    } catch {
      // Skip unreadable custom profile files rather than failing review startup.
    }
  }
  return profiles;
}

export function resolveReviewProfile(
  profileId: string | undefined,
  customProfiles: readonly ReviewProfile[] = [],
): ReviewProfile {
  const all = [...BUILTIN_REVIEW_PROFILES, ...customProfiles];
  if (profileId) {
    const hit = all.find((p) => p.id === profileId);
    if (hit) return hit;
  }
  return BUILTIN_REVIEW_PROFILES[0]!;
}

export function composeReviewInstructions(options: {
  profile: ReviewProfile;
  projectRules?: string;
  allowWorkspaceRead: boolean;
  extraInstructions?: string;
}): string {
  const parts: string[] = [options.profile.instructions.trim()];
  if (options.extraInstructions?.trim()) {
    parts.push(`## Additional Reviewer Instructions\n\n${options.extraInstructions.trim()}`);
  }
  if (options.projectRules?.trim()) {
    parts.push(
      `## Project Review Rules\n\nFollow these repository guidelines where relevant:\n\n${options.projectRules.trim()}`,
    );
  }
  if (!options.allowWorkspaceRead) {
    parts.push(
      "Workspace file reading is disabled for this review; rely on the diff hunks and file sides provided by the diff tools.",
    );
  }
  parts.push(REPORTING_CONTRACT);
  return parts.join("\n\n");
}

export function composeAskInstructions(options: {
  projectRules?: string;
  allowWorkspaceRead: boolean;
}): string {
  const parts: string[] = [
    `You are a read-only code review assistant embedded in rip4.
Answer the user's question about the selected code, diff hunk, file, or finding directly and concisely.
- You cannot edit files, run shell commands, or mutate Perforce state.
- Use your read-only tools (\`get_file_diff\`, \`read_file_lines\`, and when enabled \`search_workspace\`) if you need additional context to answer accurately.
- Ground your answer in exact file paths, symbol names, and line numbers.
- If the user asks how to fix an issue, provide a clear explanation and a focused code snippet they can pass to their coding agent.`,
  ];
  if (options.projectRules?.trim()) {
    parts.push(`## Project Context\n\n${options.projectRules.trim()}`);
  }
  if (!options.allowWorkspaceRead) {
    parts.push("Workspace file reading is disabled; rely only on the provided diff context.");
  }
  return parts.join("\n\n");
}
