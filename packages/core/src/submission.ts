import { PlanStaleError } from "./errors.ts";
import { PlanBook, planScope, type Plan } from "./plan.ts";
import { constants } from "node:fs";
import { mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import {
  assertNoOpenStreamSpec,
  changeFiles,
  classifySubmit,
  deleteChange,
  describeWithIdentity,
  editChange,
  fileArgument,
  fileIdentity,
  openedWithIdentity,
  previewResolves,
  resolved,
  resolveEvents,
  submitEvents,
  where,
  type ChangeNumber,
  type FileIdentity,
  type MergeDecision,
  type MergeFiles,
  type Output,
  type P4,
  type P4Message,
  type Progress,
  type ResolveCandidate,
  type ResolveMode,
  type SubmitIssue,
  type SubmitOptions,
} from "@rip4/p4";
import { wholeFilePatch } from "@rip4/review";
import { workspaceCwd } from "./workspaces.ts";
import { resolveMergeTool } from "./launcher.ts";

const NO_MERGE_TOOL = "Set P4MERGE to your merge tool (P4CONFIG, p4 set or environment)";
import type { Workspace } from "./shell.ts";

export interface SubmitRequest {
  readonly change: ChangeNumber;
  readonly shelf?: boolean;
  readonly keys?: readonly string[];
  readonly description?: string;
  readonly options: SubmitOptions;
}
export interface SubmitFile {
  readonly identity: FileIdentity;
  readonly action: string;
  readonly type: string;
  readonly rev: number | "none";
  readonly mate?: string;
  readonly digest?: string;
}
export interface SubmitPreview {
  readonly workspace: Readonly<Workspace>;
  readonly root: string;
  readonly request: SubmitRequest;
  readonly description: string;
  readonly files: readonly SubmitFile[];
  readonly staged: boolean;
  readonly jobs: readonly string[];
}
/** Redeemed once by `submit`; the fingerprint covers the root, change spec, staging and files. */
export type SubmitPlan = Plan<SubmitPreview, "submit">;
export interface SubmitOutcome {
  /**
   * `restored`: nothing was submitted, and a staged submit put the files back
   * in their original change and deleted the staging change.
   */
  readonly state: "submitted" | "pending" | "restored" | "unknown";
  readonly submitted?: number;
  readonly pending?: number;
  readonly issue: SubmitIssue;
  readonly output: readonly string[];
  readonly cancelled: boolean;
}
/** What "sync these files, then resolve" did (`summarizeResolveSync`). */
export interface ResolveSyncReport {
  /** Files the server updated in the workspace. */
  readonly synced: number;
  /** Open files the sync scheduled for resolve (their content is not changed). */
  readonly resolve: number;
  /** The server's info and warning lines, in order. */
  readonly output: readonly string[];
}
/** An open file a sync left for resolve, by its depot path. */
const RESOLVE_SCHEDULED =
  /^(?:\.\.\. )?(\/\/[^#\s]+)(?:#\d+)? - (?:is opened and not being changed|must resolve #\d+)/;
export interface ResolveEntry {
  readonly file: FileIdentity;
  readonly candidate: ResolveCandidate;
}
export interface ResolvePreview {
  readonly workspace: Readonly<Workspace>;
  readonly root: string;
  readonly change: ChangeNumber;
  readonly entries: readonly ResolveEntry[];
  readonly unmapped: number;
}
/** Redeemed once by `resolve`; the fingerprint covers the root and every pending resolve. */
export type ResolvePlan = Plan<ResolvePreview, "resolve">;
export interface MergePreview {
  readonly base: string;
  readonly yours: string;
  readonly theirs: string;
  readonly result: string;
}
/**
 * The sides of a three-way view of a manual merge, in the order a view cycles
 * them. Each is a whole-file comparison between two texts of a
 * `MergePreview`, so the reader sees the complete file with the changes
 * marked, not one bare side.
 */
export const mergeSides = [
  { label: "yours", from: "base", to: "yours", title: "base → yours (your edits)" },
  { label: "theirs", from: "base", to: "theirs", title: "base → theirs (their edits)" },
  {
    label: "result",
    from: "yours",
    to: "result",
    title: "yours → result (what the merge changes)",
  },
] as const satisfies readonly MergeSide[];
export interface MergeSide {
  readonly label: string;
  readonly from: keyof MergePreview;
  readonly to: keyof MergePreview;
  readonly title: string;
}
/** One side of the three-way view as a whole-file unified patch, or why it is not shown. */
export interface MergeSidePatch extends MergeSide {
  readonly patch?: string;
  readonly summary?: string;
}
/**
 * Each side of `mergeSides` as a unified patch with every line kept, for a
 * view that draws patches (the desktop). A side whose patch would exceed
 * `limit` code units, or whose comparison runs out of time, has no patch and
 * a summary saying why; the merge can still continue to the tool.
 */
export function mergeSidePatches(
  view: MergePreview,
  path: string,
  limit: number,
): MergeSidePatch[] {
  return mergeSides.map((side) => {
    const before = view[side.from],
      after = view[side.to];
    const large = { ...side, summary: "Too large to show in the window." };
    if (Math.max(before.length, after.length) > limit) return large;
    const patch = wholeFilePatch(before, after, path);
    if (patch === undefined) return { ...side, summary: "Too many changes to compare in time." };
    if (patch.length > limit) return large;
    return { ...side, patch };
  });
}
/** What `SubmissionService.resolve` reports: the server's output, what resolved and what is left. */
export interface ResolveResult {
  readonly output: readonly Output[];
  readonly remaining: ResolvePlan;
  readonly completed: Awaited<ReturnType<typeof resolved>>;
}
export interface ManualMerge {
  /** One executable (no arguments) that overrides P4MERGE. */
  readonly executable?: string;
  inspect?(view: MergePreview, signal: AbortSignal): Promise<boolean>;
  confirm(view: MergePreview, signal: AbortSignal): Promise<boolean>;
  runTool?<T>(task: () => Promise<T>): Promise<T>;
}

const usableText = (value: string) => !!value.trim() && !value.includes("\0");
const normalize = (files: readonly SubmitFile[]) =>
  JSON.stringify(
    files
      .map((file) => [file.identity.key, file.action, file.type, file.rev, file.mate, file.digest])
      .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
  );
const MAX_MERGE = 2 * 1024 * 1024;
async function mergeBytes(path: string) {
  const fd = await open(
    path,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
  );
  try {
    const stat = await fd.stat();
    if (!stat.isFile() || stat.size > MAX_MERGE)
      throw new Error("Manual merge exceeds 2 MiB per file");
    const result = new Uint8Array(stat.size + 1);
    let index = 0;
    while (index < result.length) {
      const { bytesRead } = await fd.read(result, index, result.length - index, index);
      if (!bytesRead) break;
      index += bytesRead;
    }
    if (index > stat.size) throw new Error("Merge file changed while reading");
    return result.slice(0, index);
  } finally {
    await fd.close();
  }
}

export class SubmissionService {
  private readonly plans = new PlanBook();
  constructor(
    private readonly p4: P4,
    private readonly user: string,
  ) {}
  get canManualMerge() {
    return this.p4.transport.kind === "p4api-sidecar";
  }
  private async bind(ws: Workspace, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const p4 = this.p4.with({ client: ws.client, cwd: await workspaceCwd(ws.Root) });
    return signal ? p4.withSignal(signal) : p4;
  }
  private root(p4: P4, workspace: Workspace) {
    return p4.info().then((info) => info.clientRoot ?? workspace.Root);
  }

  async description(ws: Workspace, change: number, signal: AbortSignal) {
    const p4 = await this.bind(ws, signal);
    return (await p4.changeSpec(change)).Description.trimEnd();
  }

  async inventory(
    ws: Workspace,
    change: ChangeNumber,
    shelf: boolean,
    signal: AbortSignal,
  ): Promise<readonly SubmitFile[]> {
    const p4 = await this.bind(ws, signal);
    if (shelf) {
      if (change === "default") throw new Error("Default changelist has no shelf");
      const value = await describeWithIdentity(p4, change, true);
      if (
        value.user !== this.user ||
        value.client !== ws.client ||
        value.status !== "pending" ||
        !value.shelved
      )
        throw new Error("Choose your shelf in the active workspace");
      return value.files.map(({ action, type, rev, digest }, i) => ({
        identity: value.identities[i]!,
        action,
        type,
        rev,
        ...(digest ? { digest } : {}),
      }));
    }
    return (await openedWithIdentity(p4, { change })).map((item) => ({
      identity: item.identity,
      action: item.action,
      type: item.type,
      rev: item.rev,
      ...(item.movedIdentity ? { mate: item.movedIdentity.key } : {}),
    }));
  }

  async plan(ws: Workspace, request: SubmitRequest, signal: AbortSignal): Promise<SubmitPlan> {
    const { fingerprint, body } = await this.survey(ws, request, signal);
    return this.plans.issue("submit", planScope(ws), fingerprint, body);
  }
  private async survey(ws: Workspace, request: SubmitRequest, signal: AbortSignal) {
    const p4 = await this.bind(ws, signal),
      change = request.change;
    const spec = await p4.changeSpec(change === "default" ? undefined : change);
    if (
      spec.Client !== ws.client ||
      spec.User !== this.user ||
      (change === "default"
        ? spec.Change !== "new"
        : spec.Status !== "pending" || spec.Change !== String(change))
    )
      throw new Error("Only a pending changelist in the active workspace may be submitted");
    if (request.shelf) {
      if (
        request.keys ||
        request.description !== undefined ||
        request.options.reopen ||
        request.options.unchanged !== "submit"
      )
        throw new Error(
          "Shelved submits use the complete shelf and its saved description, without client options",
        );
      if (change === "default" || (await openedWithIdentity(p4, { all: true, change })).length)
        throw new Error(
          "Revert or move all open files out of the changelist before submitting its shelf",
        );
    } else await assertNoOpenStreamSpec(p4, change);
    const all = await this.inventory(ws, change, !!request.shelf, signal);
    const chosen = request.keys === undefined ? undefined : new Set(request.keys);
    const files = all.filter((file) => !chosen || chosen.has(file.identity.key));
    if (!files.length || (chosen && files.length !== chosen.size))
      throw new Error("No files to submit, or the selected files changed");
    if (
      files.some(
        (file) => file.mate && !files.some((candidate) => candidate.identity.key === file.mate),
      )
    )
      throw new Error("Select both files of a Perforce move");
    const description = request.description ?? spec.Description;
    if (!usableText(description) || description.trim() === "<enter description here>")
      throw new Error("A submit description is required");
    if (!["submit", "revert", "leave"].includes(request.options.unchanged))
      throw new Error("Invalid submit option");
    const root = await this.root(p4, ws);
    const staged = !request.shelf && (change === "default" || files.length !== all.length);
    const frozen = Object.freeze(files.map((file) => Object.freeze(file)));
    const body: SubmitPreview = {
      workspace: Object.freeze({ ...ws }),
      root,
      description,
      request: Object.freeze({
        ...request,
        options: Object.freeze({ ...request.options }),
        ...(request.keys ? { keys: Object.freeze([...request.keys]) } : {}),
      }),
      files: frozen,
      staged,
      jobs: Object.freeze(spec.Jobs.map((job) => job.Jobs)),
    };
    const fingerprint = JSON.stringify([
      root,
      JSON.stringify({ ...spec, shelveAccess: undefined }),
      staged,
      normalize(frozen),
    ]);
    return { fingerprint, body };
  }

  async submit(
    ws: Workspace,
    plan: SubmitPlan,
    signal: AbortSignal,
    progress: (value: Progress) => void = () => {},
    cancellable: (active: boolean) => void = () => {},
  ): Promise<SubmitOutcome> {
    // Cancellable until the submit is dispatched, except while the staging
    // change is created (a cancel there could leave a change rip4 cannot name).
    // A cancel after staging puts the selection back (`restored`). Once the
    // submit is sent, only its byte upload may be cancelled (see below).
    cancellable(true);
    await this.plans.redeem(
      plan,
      {
        kind: "submit",
        scope: planScope(ws),
        stale: "Connection or workspace changed. Review again.",
        drift: "Changelist or file selection changed. Review again.",
      },
      async () => ({
        fingerprint: (await this.survey(ws, plan.request, signal)).fingerprint,
        value: undefined,
      }),
    );
    const p4 = await this.bind(ws, signal);
    let known = plan.request.change === "default" ? undefined : plan.request.change,
      observed: number | undefined;
    const output: string[] = [];
    const textDecoder = new TextDecoder();
    let verbatim = "";
    const flushText = () => {
      verbatim += textDecoder.decode();
      if (verbatim) output.push(verbatim);
      verbatim = "";
    };
    let issue: SubmitIssue = "unknown",
      dispatched = false,
      staging: number | undefined;
    // Info lines ("<file> - must resolve before submitting") are shown but do
    // not classify; the failure message that follows them does.
    const tag = (message: P4Message) => {
      output.push(message.text);
      if (message.severity < 2) return;
      const found = classifySubmit(message);
      if (found !== "unknown") issue = found;
    };
    const restored = async (staged: number): Promise<SubmitOutcome> => {
      const result = await this.restore(ws, plan, staged);
      output.push(...result.lines);
      return result.done
        ? { state: "restored", issue, output, cancelled: signal.aborted }
        : { state: "pending", pending: staged, issue, output, cancelled: signal.aborted };
    };
    try {
      if (plan.staged) {
        cancellable(false);
        known = staging = await p4.createChange(plan.description, { excludeJobs: true });
        cancellable(true);
        output.push(`Moved selected files into staging changelist ${known} for submit.`);
        const refused: string[] = [];
        for (let start = 0; start < plan.files.length; start += 64) {
          const batch = plan.files.slice(start, start + 64).map((file) => file.identity);
          for await (const event of changeFiles(p4, { kind: "move", target: known }, batch)) {
            if (event.kind === "diagnostic") {
              tag(event.message);
              if (event.failed) refused.push(event.message.text);
            }
          }
        }
        if (refused.length) throw new Error("Not all files were moved; no submit was attempted");
      } else if (!plan.request.shelf && known && plan.request.description !== undefined) {
        await editChange(p4, known, plan.description);
      }
      if (known === undefined) throw new Error("No numbered changelist available");
      const command = {
        kind: plan.request.shelf ? ("shelf" as const) : ("numbered" as const),
        change: known,
      };
      if (!plan.request.shelf) {
        const files = await this.inventory(ws, known, false, signal);
        if (normalize(files) !== normalize(plan.files))
          throw new Error("Staged inventory does not match review; no submit was attempted");
      }
      cancellable(false);
      signal.throwIfAborted();
      dispatched = true;
      for await (const event of submitEvents(p4, command, plan.request.options)) {
        if (event.kind === "text") {
          verbatim += textDecoder.decode(event.data, { stream: true });
          continue;
        }
        flushText();
        if (event.kind === "progress") {
          if (event.unit === "bytes") {
            cancellable(
              !event.finished && event.done > 0 && (!event.total || event.done < event.total),
            );
            progress(event);
          }
        } else if (event.kind === "submitted") {
          observed = event.change;
          cancellable(false);
        } else if (event.kind === "diagnostic") {
          cancellable(false);
          tag(event.message);
        } else if (event.kind === "info") tag({ severity: 1, generic: 0, text: event.text });
        else if (event.kind === "tagged" && (event.raw.job || event.raw.Job))
          output.push(Object.values(event.raw).join(" "));
      }
    } catch (error) {
      flushText();
      output.push((error as Error).message);
    } finally {
      flushText();
      cancellable(false);
    }
    if (observed !== undefined)
      return { state: "submitted", submitted: observed, issue, output, cancelled: signal.aborted };
    if (!dispatched && known === undefined)
      return { state: "unknown", issue, output, cancelled: signal.aborted };
    // Submit was never sent: put a staged selection back where it came from.
    if (!dispatched && staging !== undefined) return restored(staging);
    // Never replay from the reconciliation path. Read both the exact change and
    // the vendor's original-number lookup, which handles renumbered commits.
    const recovery = new AbortController();
    const timer = setTimeout(() => recovery.abort(), 3000);
    try {
      const check = await this.bind(ws, recovery.signal);
      let pending = false;
      if (known !== undefined) {
        for (const args of [
          ["-s", String(known)],
          ["-s", "-O", String(known)],
        ]) {
          try {
            const { records } = await check.run("describe", args);
            const record = records[0];
            if (!record || record.user !== this.user || record.client !== ws.client) continue;
            if (
              record.status === "submitted" &&
              (Number(record.change) === known ||
                Number(record.oldChange) === known ||
                args.includes("-O"))
            ) {
              const actual = Object.keys(record)
                .filter((key) => /^depotFile\d+$/.test(key))
                .map((key) => fileIdentity(record, key).key);
              const expected = new Set(plan.files.map((file) => file.identity.key));
              if (
                actual.length &&
                actual.every((key) => expected.has(key)) &&
                (plan.request.options.unchanged !== "submit" || actual.length === expected.size)
              )
                return {
                  state: "submitted",
                  submitted: +record.change!,
                  issue,
                  output,
                  cancelled: signal.aborted,
                };
            } else if (record.status === "pending" && Number(record.change) === known)
              pending = true;
          } catch {
            /* an unknown change or unsupported -O is not evidence */
          }
        }
        if (pending) {
          const form = await check.changeSpec(known);
          if (form.Status === "pending" && form.Client === ws.client && form.User === this.user) {
            const remaining = await openedWithIdentity(check, { change: known });
            // A cancelled upload of a staged selection is undone like a refused
            // move. A refusal by the server keeps the numbered change, as stock does.
            if (remaining.length && signal.aborted && staging === known) return restored(staging);
            if (remaining.length || plan.request.shelf || !dispatched)
              return { state: "pending", pending: known, issue, output, cancelled: signal.aborted };
          }
        }
      }
      return {
        state: "unknown",
        ...(known !== undefined ? { pending: known } : {}),
        issue,
        output,
        cancelled: signal.aborted,
      };
    } catch (error) {
      return {
        state: "unknown",
        ...(known !== undefined ? { pending: known } : {}),
        issue,
        output: [...output, `Could not reconcile: ${(error as Error).message}`],
        cancelled: signal.aborted,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Move every file in the staging change back to the change it was reviewed
   * in and delete the staging change. Runs on its own bounded signal, so it
   * also works after the caller's signal fired. Reports what remains when it
   * cannot finish.
   */
  private async restore(
    ws: Workspace,
    plan: SubmitPlan,
    staging: number,
  ): Promise<{ done: boolean; lines: string[] }> {
    const original = plan.request.change;
    const where = original === "default" ? "the default changelist" : `changelist ${original}`;
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), 30_000);
    const lines: string[] = [];
    let left: readonly FileIdentity[] | undefined, p4: P4 | undefined;
    const holding = async (bound: P4) =>
      (await openedWithIdentity(bound, { change: staging })).map((f) => f.identity);
    try {
      p4 = await this.bind(ws, abort.signal);
      const form = await p4.changeSpec(staging);
      if (form.Status !== "pending" || form.Client !== ws.client || form.User !== this.user)
        throw new Error(
          `staging changelist ${staging} is no longer this workspace's pending change`,
        );
      const inside = await holding(p4);
      for (let start = 0; start < inside.length; start += 64) {
        const batch = inside.slice(start, start + 64);
        for await (const event of changeFiles(p4, { kind: "move", target: original }, batch))
          if (event.kind === "diagnostic") lines.push(event.message.text);
      }
      left = await holding(p4);
      if (left.length) throw new Error(`${left.length} files could not be moved back`);
      await deleteChange(p4, staging);
      lines.push(
        `Nothing was submitted. Moved ${inside.length} files back to ${where} and deleted staging changelist ${staging}.`,
      );
      return { done: true, lines };
    } catch (error) {
      if (left === undefined && p4) left = await holding(p4).catch(() => undefined);
      lines.push(
        `Could not restore the selection: ${(error as Error).message}.`,
        left === undefined
          ? `Staging changelist ${staging} may still hold files reviewed in ${where}; check it in stock p4.`
          : left.length
            ? `Staging changelist ${staging} still holds ${left.length} files reviewed in ${where}: ${left.map((f) => f.path).join(", ")}`
            : `Staging changelist ${staging} is empty but was not deleted.`,
      );
      return { done: false, lines };
    } finally {
      clearTimeout(timer);
    }
  }

  async syncForResolve(ws: Workspace, plan: SubmitPlan, signal: AbortSignal) {
    // A failed submit's plan (already used) still names its files; only its scope is checked.
    if (plan.request.shelf || !this.plans.issued(plan, "submit", planScope(ws)))
      throw new PlanStaleError("Refresh the pending change first");
    const p4 = await this.bind(ws, signal);
    if ((await this.root(p4, ws)) !== plan.root) throw new PlanStaleError("Workspace root changed");
    const output: string[] = [];
    let synced = 0;
    const resolve = new Set<string>();
    for (let i = 0; i < plan.files.length; i += 64) {
      const reply = await p4.run(
        "sync",
        plan.files.slice(i, i + 64).map((file) => fileArgument(file.identity)),
      );
      // Observed on 2026.1/3141402: a file the server updates is a tagged record;
      // an open file behind head is not changed, only scheduled for resolve, and
      // reported in info as "<file>#2 - is opened and not being changed" (stock
      // p4 adds "<file> - must resolve #2 before submitting"); an up-to-date file
      // is a warning.
      synced += reply.records.filter((record) => record.depotFile).length;
      for (const line of reply.info) {
        const file = RESOLVE_SCHEDULED.exec(line)?.[1];
        if (file) resolve.add(file);
      }
      output.push(...reply.info, ...reply.warnings.map((item) => item.text));
    }
    return { synced, resolve: resolve.size, output } satisfies ResolveSyncReport;
  }

  async resolvePlan(
    ws: Workspace,
    change: ChangeNumber,
    signal: AbortSignal,
  ): Promise<ResolvePlan> {
    const { fingerprint, body } = await this.surveyResolves(ws, change, signal);
    return this.plans.issue("resolve", planScope(ws), fingerprint, body);
  }
  private async surveyResolves(ws: Workspace, change: ChangeNumber, signal: AbortSignal) {
    const p4 = await this.bind(ws, signal);
    const files = await this.inventory(ws, change, false, signal);
    const mapping = new Map<string, FileIdentity>();
    for (let i = 0; i < files.length; i += 64) {
      for (const value of await where(
        p4,
        files.slice(i, i + 64).map((file) => fileArgument(file.identity)),
      )) {
        if (!value.excluded && value.path && value.depotFile)
          mapping.set(fileIdentity(value.raw, "path").key, fileIdentity(value.raw));
      }
    }
    const previews = await previewResolves(p4, change);
    const entries = previews.flatMap((candidate) => {
      const file = mapping.get(candidate.local.key);
      return file ? [Object.freeze({ file, candidate: Object.freeze(candidate) })] : [];
    });
    const body: ResolvePreview = {
      workspace: Object.freeze({ ...ws }),
      root: await this.root(p4, ws),
      change,
      entries: Object.freeze(entries),
      unmapped: previews.length - entries.length,
    };
    const fingerprint = JSON.stringify([
      body.root,
      body.unmapped,
      JSON.stringify(
        entries
          .map(({ file, candidate }) => [
            file.key,
            candidate.local.key,
            candidate.from.key,
            candidate.base?.key,
            candidate.baseRev,
            candidate.fromRev,
            candidate.endRev,
            candidate.type,
            candidate.contentType,
            candidate.shelf,
          ])
          .sort(),
      ),
    ]);
    return { fingerprint, body };
  }

  async resolve(
    ws: Workspace,
    plan: ResolvePlan,
    mode: ResolveMode,
    keys: readonly string[],
    confirmed: boolean,
    signal: AbortSignal,
    manual?: ManualMerge,
  ) {
    const expected = {
      kind: "resolve",
      scope: planScope(ws),
      stale: "Workspace changed. Preview again.",
      drift: "Pending resolves changed. Preview again.",
    };
    this.plans.check(plan, expected.kind, expected.scope, expected.stale);
    if ((mode === "yours" || mode === "theirs") && !confirmed)
      throw new Error("Confirm which version will be discarded");
    // Before the plan is used, so a missing merge tool leaves it redeemable.
    if (
      mode === "manual" &&
      manual &&
      !manual.executable &&
      !(await resolveMergeTool({ cwd: ws.Root }))
    )
      throw new Error(NO_MERGE_TOOL);
    const current = await this.plans.redeem(plan, expected, async () => {
      const { fingerprint, body } = await this.surveyResolves(ws, plan.change, signal);
      return { fingerprint, value: body };
    });
    if (current.unmapped)
      throw new Error(
        "Some resolves cannot be mapped to verified workspace files. Use stock p4 for this change.",
      );
    const unique = new Set(keys);
    const selected = current.entries.filter(({ file }) => unique.has(file.key));
    if (!unique.size || new Set(selected.map(({ file }) => file.key)).size !== unique.size)
      throw new Error("Select pending resolve files");
    if (
      selected.some(
        ({ candidate }) =>
          candidate.type !== "content" ||
          (mode === "manual" && candidate.contentType !== "3waytext"),
      )
    )
      throw new Error(
        "This selection contains an unsupported resolve; use stock p4 for action or non-text manual resolves",
      );
    if (mode === "manual" && (!manual || unique.size !== 1 || selected.length !== 1))
      throw new Error("Choose exactly one three-way text resolve");
    const p4 = await this.bind(ws, signal);
    const files = [...new Map(selected.map(({ file }) => [file.key, file])).values()];
    const output: Output[] = [];
    for (let i = 0; i < files.length; i += 64) {
      for await (const event of resolveEvents(
        p4,
        plan.change,
        mode,
        files.slice(i, i + 64),
        manual
          ? {
              onMerge: (files, mergeSignal) =>
                this.manual(files, AbortSignal.any([signal, mergeSignal]), manual, ws.Root),
            }
          : undefined,
      ))
        output.push(event);
    }
    const remaining = await this.resolvePlan(ws, plan.change, signal);
    return { output, remaining, completed: await resolved(p4, files) };
  }

  private async manual(
    files: MergeFiles,
    requestSignal: AbortSignal,
    manual: ManualMerge,
    cwd: string,
  ): Promise<MergeDecision> {
    // Bound the entire SDK prompt lifetime, including inspection and acceptance.
    const signal = AbortSignal.any([requestSignal, AbortSignal.timeout(10 * 60 * 1000)]);
    const tool = manual.executable
      ? { executable: manual.executable, args: [] }
      : await resolveMergeTool({ cwd });
    if (!tool) throw new Error(NO_MERGE_TOOL);
    const { base, yours, theirs, result } = files;
    const scratch = await mkdtemp(join(tmpdir(), "rip4-merge-"));
    const paths = ["base", "yours", "theirs", "result"].map((name) => join(scratch, name));
    try {
      const inputs = await Promise.all([base, yours, theirs, result].map(mergeBytes));
      await Promise.all(
        paths.map((path, i) => writeFile(path, inputs[i]!, { flag: "wx", mode: 0o600 })),
      );
      const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
      const preview = {
        base: decode(inputs[0]!),
        yours: decode(inputs[1]!),
        theirs: decode(inputs[2]!),
        result: decode(inputs[3]!),
      };
      if (manual.inspect && !(await manual.inspect(preview, signal))) return "skip";
      const invoke = async () => {
        signal.throwIfAborted();
        const child = spawn(
          tool.executable,
          [...tool.args, paths[0]!, paths[2]!, paths[1]!, paths[3]!],
          {
            shell: false,
            stdio: manual.runTool ? "inherit" : "ignore",
            signal,
            killSignal: "SIGKILL",
          },
        );
        await new Promise<void>((resolve, reject) => {
          let failure: Error | undefined;
          child.once("error", (error) => {
            failure = error;
          });
          child.once("close", (code) => {
            if (failure) reject(failure);
            else if (code === 0) resolve();
            else reject(new Error(`Merge tool exited with status ${code}`));
          });
        });
      };
      if (manual.runTool) await manual.runTool(invoke);
      else await invoke();
      const edited = await mergeBytes(paths[3]!);

      if (
        !(await manual.confirm(
          {
            base: decode(inputs[0]!),
            yours: decode(inputs[1]!),
            theirs: decode(inputs[2]!),
            result: decode(edited),
          },
          signal,
        ))
      )
        return "skip";
      signal.throwIfAborted();
      // Only the SDK's result file is modified; accepting is still a vendor callback.
      const handle = await open(result, constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0));
      try {
        if (!(await handle.stat()).isFile()) throw new Error("Unsafe SDK merge result");
        await handle.truncate(0);
        await handle.writeFile(edited);
      } finally {
        await handle.close();
      }
      return "accept";
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  }
}
