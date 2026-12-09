import { createTwoFilesPatch } from "diff";

/** One text diff to compute: plain data, so it can cross to a worker thread. */
export interface PatchJob {
  readonly oldName: string;
  readonly newName: string;
  readonly before: string;
  readonly after: string;
  /** Context lines around each change. */
  readonly context: number;
  readonly ignoreWhitespace: boolean;
  /** jsdiff's own time limit in milliseconds; the thread running it does nothing else. */
  readonly timeout: number;
  /** Reply with the added and deleted line counts only, not the patch. */
  readonly countOnly?: boolean;
}
export interface PatchCounts {
  readonly additions: number;
  readonly deletions: number;
}

/** The worker protocol (`diff-worker.ts`): a job with an id, and its reply. */
export interface PatchMessage extends PatchJob {
  readonly id: number;
}
export interface PatchReply {
  readonly id: number;
  /** Absent with no error (and no counts): jsdiff's time limit ran out. */
  readonly patch?: string;
  readonly counts?: PatchCounts;
  readonly error?: string;
}
/** The id of the reply a worker sends once its module has loaded. */
export const READY = -1;

const sameIgnoringWhitespace = (left: string, right: string) =>
  left.endsWith("\n") === right.endsWith("\n") &&
  left.trim().replace(/[ \t]+/g, "") === right.trim().replace(/[ \t]+/g, "");

/** The unified patch for `job`, or undefined when jsdiff ran out of time. */
export function computePatch(job: PatchJob): string | undefined {
  return createTwoFilesPatch(job.oldName, job.newName, job.before, job.after, "", "", {
    context: job.context,
    timeout: job.timeout,
    ...(job.ignoreWhitespace ? { comparator: sameIgnoringWhitespace } : {}),
  });
}

/** Added and deleted lines of a unified patch (lines inside hunks only). */
export function countPatch(patch: string): PatchCounts {
  let additions = 0,
    deletions = 0,
    inHunk = false;
  for (let at = 0; at < patch.length;) {
    const end = patch.indexOf("\n", at);
    const first = patch[at];
    if (first === "@" && patch[at + 1] === "@") inHunk = true;
    else if (inHunk && first === "+") additions++;
    else if (inHunk && first === "-") deletions++;
    if (end === -1) break;
    at = end + 1;
  }
  return { additions, deletions };
}
