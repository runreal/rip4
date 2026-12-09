import {
  changeOperation,
  changeReportRows,
  editableChange,
  fileRequest,
  parseShelfFilter,
  reviewSourceFor,
  SHELF_PAGE,
  summarizeChange,
  type ChangePlan,
  type ChangeReport,
  type PendingRow,
} from "@rip4/core";
import { PAGE } from "../../shared/api.ts";
import { clip, detail, type Handlers, type Outcome, type ToolKit } from "./base.ts";

/** The notice, and the per-file report when Perforce said something about files. */
const outcome = (report: ChangeReport): Outcome => ({
  notice: summarizeChange(report),
  report: report.files.length || report.diagnostics.length ? changeReportRows(report) : [],
});

/** Pending changelists and shelves, their opened and shelved files, changelist plans and reviews. */
export function changeHandlers(
  t: ToolKit,
): Pick<Handlers, "changes" | "opened" | "change-plan" | "change-info" | "change-review"> {
  const changeRow = (row: PendingRow) => ({
    id: t.issue(`${row.user}:${row.client}:${row.change}`, { kind: "change", row }),
    label: clip(`${row.change} · ${row.description.split("\n")[0]}`),
    detail: clip(
      `${row.user}@${row.client}${row.shelf ? " · shelved" : ""} · ${row.count ?? "?"} files`,
    ),
  });
  /** The changelists a request names: several (`changes`) or one (`change`). */
  const chosenRows = (input: { change?: string; changes?: string[]; files?: string[] }) => {
    if (input.changes?.length) {
      if (input.change !== undefined || input.files?.length)
        throw new Error("Choose several changelists or files of one, not both");
      return input.changes.map((id) => t.get(id, "change").row);
    }
    if (input.change === undefined) throw new Error("Choose a changelist");
    return [t.get(input.change, "change").row];
  };
  return {
    changes: async (input, { ctx, ws, source, quick }) => {
      if (input.scope === "shared") {
        const filter = parseShelfFilter(input.filter ?? "");
        const max = input.max ?? SHELF_PAGE;
        const page = await t.memo(ctx, `shelves:${JSON.stringify([filter, max])}`, () =>
          source.changelists!.shelves(ws, { ...filter, max }, quick),
        );
        return { ...t.list(page.rows, input.offset, changeRow), more: page.more, max: page.max };
      }
      const rows = await t.memo(ctx, `changes:${input.scope}`, () =>
        source.changelists!.list(ws, input.scope, quick),
      );
      return t.list(rows, input.offset, changeRow);
    },

    "change-info": async (input, { ctx, ws, source, signal, quick }) => {
      const { row } = t.get(input.change, "change");
      // The default changelist has no saved description to edit.
      if (row.change === "default") return { description: "" };
      if (row.client !== ws.client || row.user !== source.user)
        return { description: clip(row.description, 4096) };
      // The saved description in full, not the list's form of it.
      const description = await source.submissions!.description(ws, row.change, quick);
      t.guard(ctx, signal);
      return { description: clip(description.trimEnd(), 4096) };
    },

    "change-review": async (input, { ws }) => {
      const { row } = t.get(input.change, "change");
      await t.shell.openReview(
        reviewSourceFor(row, { shelf: input.shelf ?? false, client: ws.client }),
      );
      return {};
    },

    opened: async (input, { ctx, ws, source, quick }) => {
      const changes = source.changelists!;
      const { row } = t.get(input.change, "change"),
        shelf = input.shelf ?? false;
      const rows = await t.memo(ctx, `opened:${input.change}:${shelf}`, () =>
        changes.files(ws, row, shelf, quick, { enrich: false }),
      );
      const offset = input.offset ?? 0,
        start = Math.min(offset, Math.max(0, Math.ceil(rows.length / PAGE) - 1) * PAGE);
      const enriched = await t.memo(ctx, `detail:${input.change}:${shelf}:${start}`, () =>
        shelf
          ? Promise.resolve(rows.slice(start, start + PAGE))
          : changes.fileDetails(ws, row, rows.slice(start, start + PAGE), quick),
      );
      return {
        total: rows.length,
        offset: start,
        rows: enriched.map((file) => ({
          id: t.issue(`${input.change}:${shelf}:${file.identity.key}`, {
            kind: "opened",
            row: file,
            change: row,
            shelf,
          }),
          label: clip(file.identity.path),
          detail: clip(
            [file.action, file.type, file.lock, ...file.others].filter(Boolean).join(" · "),
          ),
        })),
      };
    },

    "change-plan": async (input, run) => {
      const { ctx, ws, source, signal, quick } = run;
      const { action } = input;
      if (action === "create") {
        if (!input.description) throw new Error("Invalid description");
        const description = input.description;
        return t.make(
          ctx,
          "Create changelist",
          "Create an empty pending changelist.",
          [detail(ws.client, description)],
          async () =>
            outcome(
              await t.shell.runChangelistChange("Create changelist", {
                kind: "create",
                description,
              }).result,
            ),
        );
      }
      const rows = chosenRows(input);
      const actor = { client: ws.client, user: source.user };
      if (action === "edit") {
        if (rows.length > 1) throw new Error("Edit one changelist at a time");
        if (input.description === undefined) throw new Error("Invalid description");
        const change = editableChange(rows[0]!, actor);
        const description = input.description;
        return t.make(
          ctx,
          "Edit changelist",
          "Replace the saved description.",
          [detail(String(change), description)],
          async () =>
            outcome(
              await t.shell.runChangelistChange("edit changelist", {
                kind: "edit",
                change,
                description,
              }).result,
            ),
        );
      }
      if (action === "delete") {
        const changes = rows.map((row) => editableChange(row, actor));
        const descriptions = await Promise.all(
          changes.map((change) => source.submissions!.description(ws, change, quick)),
        );
        const requests = changes.map((change) => ({ kind: "delete" as const, change }));
        return t.make(
          ctx,
          rows.length > 1 ? `Delete ${rows.length} changelists` : "Delete changelist",
          "Only an empty changelist with no shelf can be deleted.",
          changes.map((change, i) => detail(String(change), descriptions[i]!)),
          async () =>
            outcome(
              await t.shell.runChangelistChange(
                "delete changelist",
                requests.length === 1 ? requests[0]! : requests,
              ).result,
            ),
        );
      }
      // A file operation: the ticked files of one changelist, or each chosen
      // changelist as a whole when no file is ticked (as the terminal UI's list).
      const target = t.target(input.target);
      const picked =
        rows.length === 1 ? t.chosen(rows[0]!, input.files) : { keys: [], shelf: undefined };
      const whole = (input.all ?? false) || !picked.keys.length;
      const requests = rows.map((row) =>
        fileRequest(row, changeOperation(action, row, target, input.type ?? ""), {
          shelf: picked.shelf ?? false,
          keys: picked.keys,
          whole,
        }),
      );
      const operation = requests[0]!.operation;
      if (
        operation.kind === "unshelve" ||
        operation.kind === "revert" ||
        operation.kind === "shelve"
      )
        await t.local(run);
      const plans: ChangePlan[] = await t.work(`Preview ${action}`, signal, async (s) => {
        const made: ChangePlan[] = [];
        for (const request of requests) made.push(await source.changelists!.plan(ws, request, s));
        return made;
      });
      const confirmations = [...new Set(plans.flatMap((plan) => plan.confirmation ?? []))];
      return t.make(
        ctx,
        rows.length > 1
          ? `${action} · ${rows.length} changelists`
          : `${action} · ${rows[0]!.change}`,
        confirmations.join(" ") ||
          ("target" in operation
            ? `Target changelist: ${operation.target}`
            : operation.kind === "type"
              ? `New file type: ${operation.type}`
              : whole
                ? "Apply to every listed file of the changelist."
                : "Apply only to listed files."),
        plans.flatMap((plan) =>
          plan.files.map((file) =>
            detail(
              file.path,
              rows.length > 1 ? `${action} · ${plan.request.source.change}` : action,
            ),
          ),
        ),
        async () =>
          outcome(
            await t.shell.runChangelistChange(action, plans.length === 1 ? plans[0]! : plans, true)
              .result,
          ),
      );
    },
  };
}
