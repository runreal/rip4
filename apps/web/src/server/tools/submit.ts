import { randomUUID } from "node:crypto";
import {
  mergeSidePatches,
  planScope,
  resolveKeysFor,
  resolveReportRows,
  submitHeadline,
  submitNextSteps,
  submitDetailRows,
  submitOutcomeAdvice,
  submitRequestFor,
  summarizeResolve,
  summarizeResolveSync,
  summarizeSubmit,
  toggleSubmitFile,
  type ChangeNumber,
  type ManualMerge,
  type MergePreview,
  type MergeSidePatch,
  type ResolvePlan,
  type SubmitOutcome,
  type SubmitPlan,
  type SubmitRequest,
} from "@rip4/core";
import { CHUNK, PATCH_LIMIT, type SubmitFiles, type SubmitResult } from "../../shared/api.ts";
import {
  clip,
  detail,
  type Context,
  type Handlers,
  type Inventory,
  type Outcome,
  type ToolKit,
} from "./base.ts";

/** Targets a window keeps, newest last. */
const TARGETS = 16;
/** A changelist named across refreshes; `held` is set for a submit left pending. */
type Target = {
  change: ChangeNumber;
  shelf: boolean;
  scope: string;
  held?: { plan: SubmitPlan; outcome: SubmitOutcome };
};
/** A manual merge waiting in its three-way view for continue or cancel. */
type Waiting = { id: string; path: string; sides: MergeSidePatch[]; answer(go: boolean): void };
type Actions =
  | "submit-plan"
  | "submit-review"
  | "resolve"
  | "resolve-plan"
  | "submit-inventory"
  | "submit-files"
  | "sync-resolve-plan"
  | "merge"
  | "merge-chunk"
  | "merge-answer";

/**
 * Submit from a held inventory, its required review and result; resolve
 * previews and plans; and the three-way view a manual merge shows before its
 * tool runs. Every write is a held plan applied by id after native consent.
 */
export function submitHandlers(t: ToolKit): Pick<Handlers, Actions> {
  /**
   * Changelists by an id of their own, and the submit left pending on each.
   * Like reports they outlive `invalidate` (a write's refresh retires every
   * handle) and grant nothing alone: each next step is a fresh preview of the
   * current workspace, checked against the scope the target was made in.
   */
  const targets = new Map<string, Target>();
  let waiting: Waiting | undefined;

  const target = (id: string, ctx: Context) => {
    const found = targets.get(id);
    if (!found || t.lifetime.signal.aborted)
      throw new Error("That changelist is no longer available; choose it again");
    if (found.scope !== planScope(ctx.workspace))
      throw new Error("That changelist belongs to another workspace");
    return found;
  };
  const name = (ctx: Context, change: ChangeNumber, shelf: boolean, held?: Target["held"]) => {
    const scope = planScope(ctx.workspace);
    if (!held)
      for (const [id, item] of targets)
        if (!item.held && item.scope === scope && item.change === change && item.shelf === shelf)
          return id;
    if (targets.size >= TARGETS) targets.delete(targets.keys().next().value!);
    const id = randomUUID();
    targets.set(id, { change, shelf, scope, ...(held ? { held } : {}) });
    return id;
  };
  const page = (id: string, inv: Inventory, offset = 0): SubmitFiles => {
    const rows = t.list(inv.files, offset, (file) => {
      const mate = file.mate && inv.files.find((item) => item.identity.key === file.mate);
      return {
        id: t.issue(`${inv.change}:${inv.shelf}:${file.identity.key}`, {
          kind: "submit-file",
          key: file.identity.key,
          inventory: inv,
        }),
        label: clip(file.identity.path),
        detail: clip(
          `${file.action} · ${file.type}${mate ? ` · moves with ${mate.identity.path}` : ""}`,
        ),
      };
    });
    const keys = new Map(
      rows.rows.map((row, i) => [row.id, inv.files[rows.offset + i]!.identity.key]),
    );
    return {
      ...rows,
      inventory: id,
      target: inv.target,
      checked: rows.rows.filter((row) => inv.checked.has(keys.get(row.id)!)).map((row) => row.id),
      selected: inv.checked.size,
      change: String(inv.change),
      shelf: inv.shelf,
      description: clip(inv.description, 4096),
    };
  };
  /** Shown in the window before the merge tool runs; only continue or cancel come back. */
  const hold = (path: string, view: MergePreview, signal: AbortSignal) =>
    new Promise<boolean>((resolve) => {
      waiting?.answer(false);
      const stop = AbortSignal.any([signal, t.lifetime.signal]);
      if (stop.aborted) return resolve(false);
      const id = randomUUID();
      const finish = (go: boolean) => {
        stop.removeEventListener("abort", abort);
        if (waiting?.id === id) waiting = undefined;
        resolve(go);
      };
      const abort = () => finish(false);
      stop.addEventListener("abort", abort, { once: true });
      waiting = { id, path, sides: mergeSidePatches(view, path, PATCH_LIMIT), answer: finish };
    });
  const merging = (id: string) => {
    if (!waiting || waiting.id !== id) throw new Error("That merge is no longer waiting");
    return waiting;
  };

  return {
    "submit-inventory": async (input, run) => {
      const { ctx, ws, source, signal } = run;
      let change: ChangeNumber, shelf: boolean;
      if (input.target) {
        ({ change, shelf } = target(input.target, ctx));
      } else {
        change = t.get(input.change!, "change").row.change;
        shelf = input.shelf ?? false;
      }
      const service = source.submissions!;
      const files = await t.work("Submit files", signal, (s) =>
        service.inventory(ws, change, shelf, s),
      );
      const description =
        shelf || change === "default"
          ? ""
          : await service.description(ws, change, run.quick).catch(() => "");
      t.guard(ctx, signal);
      const inventory: Inventory = {
        change,
        shelf,
        files,
        checked: new Set(files.map((file) => file.identity.key)),
        description,
        target: name(ctx, change, shelf),
      };
      return page(t.issue(`${change}:${shelf}`, { kind: "inventory", inventory }), inventory);
    },

    "submit-files": async (input) => {
      const { inventory } = t.get(input.inventory, "inventory");
      if (input.toggle !== undefined) {
        const file = t.get(input.toggle, "submit-file");
        if (file.inventory !== inventory) throw new Error("File belongs to another submit");
        if (inventory.shelf) throw new Error("A shelf submits whole");
        inventory.checked = toggleSubmitFile(inventory.files, inventory.checked, file.key);
      } else if (input.all !== undefined) {
        if (inventory.shelf) throw new Error("A shelf submits whole");
        inventory.checked = new Set(
          input.all ? inventory.files.map((file) => file.identity.key) : [],
        );
      }
      return page(input.inventory, inventory, input.offset);
    },

    "submit-plan": async (input, run) => {
      const { ctx, ws, source, signal } = run;
      const options = { unchanged: input.unchanged ?? "submit", reopen: input.reopen ?? false };
      let request: SubmitRequest;
      if (input.inventory) {
        if (input.files || input.shelf !== undefined)
          throw new Error("A submit inventory carries its own selection");
        const { inventory: inv } = t.get(input.inventory, "inventory");
        request = submitRequestFor({
          change: inv.change,
          shelf: inv.shelf,
          files: inv.files,
          checked: inv.checked,
          description: input.description ?? "",
          options,
        });
      } else {
        const { row } = t.get(input.change!, "change"),
          shelf = input.shelf ?? false;
        const picked = t.chosen(row, input.files);
        if (picked.shelf !== undefined && picked.shelf !== shelf)
          throw new Error("File belongs to another changelist");
        request = {
          change: row.change,
          shelf,
          options,
          ...(input.description !== undefined ? { description: input.description } : {}),
          ...(picked.keys.length ? { keys: picked.keys } : {}),
        };
      }
      const shelf = request.shelf ?? false,
        change = request.change;
      if (!shelf) await t.local(run);
      const plan = await t.work("Submit preview", signal, (s) =>
        source.submissions!.plan(ws, request, s),
      );
      const staged = plan.staged
        ? ` These ${plan.files.length} selected files move into a new numbered change before submit.`
        : "";
      const jobs = plan.jobs.length
        ? ` ${plan.staged ? "Jobs stay on the original change" : "Jobs"}: ${plan.jobs.join(", ")}.`
        : "";
      const { unchanged, reopen } = plan.request.options;
      return t.make(
        ctx,
        "Submit changelist",
        `Target ${change}${shelf ? " (shelf)" : ""} · unchanged files: ${unchanged}${reopen ? " · reopen" : ""}.${staged}${jobs} ${plan.description}`,
        plan.files.map((file) => detail(file.identity.path, file.action)),
        async (): Promise<Outcome> => {
          const outcome = await t.shell.executeSubmit(plan).result;
          // A submitted change (often renumbered) or a restored staging submit leaves
          // nothing pending under the change's name: retire it, so a reload of the
          // submit view does not read it again ("Change N unknown"). A refused
          // submit's target keeps its plan for the steps its result offers.
          if (outcome.state === "submitted" || outcome.state === "restored")
            for (const [id, item] of targets)
              if (!item.held && item.scope === planScope(ctx.workspace) && item.change === change)
                targets.delete(id);
          const steps = submitNextSteps(outcome);
          // The change left pending, which may be a new staging change, by a durable target.
          const id = steps.retry
            ? name(ctx, outcome.pending!, shelf, { plan, outcome })
            : undefined;
          const advice = submitOutcomeAdvice(outcome);
          const submit: SubmitResult = {
            state: outcome.state,
            headline: submitHeadline(outcome),
            ...(advice ? { advice } : {}),
            issue: outcome.issue,
            ...(id ? { target: id } : {}),
            ...steps,
          };
          // The result view shows the headline and advice; the report holds what follows them.
          return { notice: summarizeSubmit(outcome), report: submitDetailRows(outcome), submit };
        },
        async () =>
          t.shell.openReview(
            shelf && change !== "default"
              ? { kind: "shelved", change }
              : { kind: "pending", change },
            plan.files.map((file) => file.identity.key),
          ),
      );
    },

    "submit-review": async (input, { ctx, signal }) => {
      const held = t.held(input.id);
      if (!held.plan.review) throw new Error("This plan does not have a submit review");
      await held.plan.review();
      t.guard(ctx, signal);
      const view = t.shell.getSnapshot();
      if (!view.review || view.status === "error")
        throw new Error("The submit review could not be opened");
      held.reviewed = view.review;
      return { notice: "Review the selected patch before applying the submit plan." };
    },

    "sync-resolve-plan": async (input, run) => {
      const { ctx } = run;
      const { held } = target(input.target, ctx);
      if (!held || !submitNextSteps(held.outcome).sync)
        throw new Error("Only an out-of-date submit syncs its files first");
      await t.local(run);
      const { files } = held.plan;
      return t.make(
        ctx,
        "Sync files needing resolve",
        `Sync the ${files.length} reviewed files of change ${held.outcome.pending} to head, then preview their resolves.`,
        files.map((file) => detail(file.identity.path, "sync")),
        async () => {
          const report = await t.shell.syncForResolve(held.plan).result;
          return {
            // What the server did, counted by core: an open file only gains a resolve.
            notice: clip(summarizeResolveSync(report)),
            report: [
              { label: `Sync of the reviewed files of change ${held.outcome.pending}` },
              ...report.output.map((line) => detail(line, "server")),
            ],
          };
        },
      );
    },

    resolve: async (input, run) => {
      const { ctx, ws, source, signal } = run;
      await t.local(run);
      const change = input.target
        ? target(input.target, ctx).change
        : t.get(input.change!, "change").row.change;
      const service = source.submissions!;
      const plan = await t.memo(ctx, `resolve:${change}`, () =>
        t.work("Resolve preview", signal, (s) => service.resolvePlan(ws, change, s)),
      );
      const rows = t.list(plan.entries, input.offset, ({ file, candidate }) => ({
        id: t.issue(`${change}:${file.key}`, { kind: "resolve", key: file.key, plan }),
        label: clip(file.path),
        detail: clip(
          `← ${candidate.from.path}#${candidate.endRev} · ${candidate.type}${candidate.contentType ? `/${candidate.contentType}` : ""}`,
        ),
      }));
      return {
        ...rows,
        preview: t.issue(`resolve-list:${change}`, { kind: "resolve-list", plan }),
        target: name(ctx, change, false),
        change: String(change),
        unmapped: plan.unmapped,
        manual: service.canManualMerge,
      };
    },

    "resolve-plan": async (input, { ctx, source }) => {
      const chosen = input.files.map((id) => t.get(id, "resolve"));
      const listed = input.preview ? t.get(input.preview, "resolve-list").plan : undefined;
      const plan: ResolvePlan | undefined = chosen[0]?.plan ?? listed;
      if (
        !plan ||
        chosen.some((row) => row.plan !== plan) ||
        (listed !== undefined && listed !== plan)
      )
        throw new Error("Select files from one resolve preview");
      const { mode } = input;
      // "All when none selected" is core's rule.
      const keys = resolveKeysFor(plan, new Set(chosen.map((row) => row.key)));
      if (!keys.length) throw new Error("No pending resolves");
      if (mode === "manual" && !source.submissions!.canManualMerge)
        throw new Error("A manual merge needs the bundled Perforce host");
      const entries = plan.entries.filter((entry) => keys.includes(entry.file.key));
      const manual: ManualMerge | undefined =
        mode === "manual"
          ? {
              ...t.native.manual,
              inspect: (view, signal) => hold(entries[0]?.file.path ?? "", view, signal),
            }
          : undefined;
      return t.make(
        ctx,
        `${mode} resolve`,
        mode === "yours"
          ? "Discard incoming content for these files."
          : mode === "theirs"
            ? "Discard local content for these files."
            : mode === "manual"
              ? "Show the three-way view, run your merge tool, then accept its result in a native dialog."
              : "Run this resolve mode for the listed files.",
        entries.map((entry) => detail(entry.file.path, mode)),
        async (): Promise<Outcome> => {
          const done = await t.shell.resolveFiles(plan, mode, keys, true, manual).result;
          t.remember(`resolve:${plan.change}`, done.remaining);
          return {
            notice: clip(`Resolve finished · ${summarizeResolve(done)}`),
            report: resolveReportRows(done),
          };
        },
      );
    },

    merge: async () =>
      waiting
        ? {
            merge: {
              id: waiting.id,
              path: clip(waiting.path, 4096),
              sides: waiting.sides.map((side) => ({
                label: side.label,
                title: side.title,
                length: side.patch?.length ?? 0,
                ...(side.summary ? { summary: side.summary } : {}),
              })),
            },
          }
        : {},

    "merge-chunk": async (input) => {
      const text = merging(input.id).sides[input.side]?.patch;
      if (!text || input.index * CHUNK >= text.length) throw new Error("Invalid merge chunk");
      return { text: text.slice(input.index * CHUNK, (input.index + 1) * CHUNK) };
    },

    // Continue runs the merge tool; accepting its result stays the native dialog's.
    "merge-answer": async (input) => {
      merging(input.id).answer(input.answer === "continue");
      return {};
    },
  };
}
