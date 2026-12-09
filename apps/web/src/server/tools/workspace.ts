import {
  age,
  draftFrom,
  parseNewWorkspace,
  parseSyncForm,
  summarizeSync,
  syncImpact,
  syncReportRows,
  type WorkspaceDraft,
} from "@rip4/core";
import type { WorkspaceFields } from "../../shared/api.ts";
import { clip, detail, type Detail, type Handlers, type ToolKit } from "./base.ts";

const blank: WorkspaceFields = { name: "", root: "", view: "", description: "", stream: "" };
const formFields = (draft: WorkspaceDraft): WorkspaceFields => ({
  name: draft.name,
  root: clip(draft.root, 4096),
  view: clip(draft.view.join("\n"), 32768),
  description: clip(draft.description, 4096),
  stream: draft.stream ?? "",
  options: clip(draft.options, 256),
  lineEnd: clip(draft.lineEnd, 32),
});
/** Rows for the form fields a draft changes against its basis (Options, LineEnd, AltRoots). */
function formRows(basis: WorkspaceDraft, draft: WorkspaceDraft): Detail[] {
  return [
    ...(draft.options !== basis.options ? [detail(draft.options, "Options")] : []),
    ...(draft.lineEnd !== basis.lineEnd ? [detail(draft.lineEnd, "LineEnd")] : []),
    ...(JSON.stringify(draft.altRoots ?? []) !== JSON.stringify(basis.altRoots ?? [])
      ? (draft.altRoots?.length ? draft.altRoots : ["(none)"]).map((x) => detail(x, "AltRoot"))
      : []),
  ];
}

/** Workspace form, templates, folder picker, streams, create/edit/delete and sync. */
export function workspaceHandlers(
  t: ToolKit,
): Pick<
  Handlers,
  | "workspace-info"
  | "workspace-template"
  | "workspace-folder"
  | "streams"
  | "workspace-plan"
  | "sync-plan"
> {
  return {
    "workspace-info": async (_input, { ctx, ws, source, signal, quick }) => {
      if (!ws.client) return { fields: blank };
      const spec = await source.manage!.details(ws.client, quick);
      t.guard(ctx, signal);
      const snapshot = t.shell.getSnapshot();
      const measured = snapshot.client === ws.client ? snapshot.workspaceSummary : undefined;
      const remote = snapshot.workspaces.find((row) => row.client === ws.client)?.remote;
      const header = [
        measured
          ? `Behind head: ${measured.files} files, ${measured.bytes} bytes (measured ${age(measured.measuredAt, Date.now())}; refresh to re-measure)`
          : "Behind head: not measured yet",
        `Root: ${spec.root}`,
        spec.stream ? `Stream ${spec.stream}` : `Classic view (${spec.view.length} mappings)`,
        ...(remote ? [`Remote workspace: ${remote}. Sync and file changes are refused.`] : []),
      ].join(" · ");
      return {
        fields: formFields(draftFrom(spec)),
        altRoots: spec.altRoots.map((path) => ({
          id: t.issue(path, { kind: "altroot", path }),
          label: clip(path, 4096),
        })),
        header: clip(header, 8192),
      };
    },

    "workspace-template": async (input, { ctx, source, signal, quick }) => {
      const { template } = parseNewWorkspace({ template: input.template });
      const draft = await source.manage!.template(input.name, template, quick);
      t.guard(ctx, signal);
      // The root is the template's; the new workspace's comes from the folder picker.
      return { fields: { ...formFields(draft), root: "" } };
    },

    "workspace-folder": async (_input, { ctx, signal }) => {
      const path = await t.native.chooseFolder();
      t.guard(ctx, signal);
      return path
        ? { folder: { id: t.issue(path, { kind: "folder", path }), label: clip(path, 4096) } }
        : {};
    },

    streams: async (input, { ctx, source, quick }) => {
      const rows = await t.memo(ctx, "streams", () => source.manage!.listStreams(quick));
      return t.list(rows, input.offset, (row) => ({
        id: t.issue(row.path, { kind: "stream", name: row.path }),
        label: clip(row.path),
        detail: clip(row.type),
      }));
    },

    "workspace-plan": async (input, { ctx, ws, source, quick }) => {
      const manage = source.manage!;
      if (input.action !== "create" && !ws.client) throw new Error("No active workspace");
      if (input.action === "delete")
        return t.make(
          ctx,
          "Delete workspace",
          "Existing local files remain; Perforce will refuse if there are opened files.",
          [detail(ws.client, ws.Root)],
          async () => {
            await t.shell.runWorkspaceChange(
              "Delete workspace",
              (s, abort) => s.remove(ws.client, abort),
              undefined,
              ws.client,
            ).result;
            return "Workspace deleted";
          },
        );
      if (input.action === "create" && !input.name) throw new Error("Invalid name");
      const name = input.action === "create" ? input.name! : ws.client;
      const spec = input.action === "edit" ? await manage.details(ws.client, quick) : undefined;
      const chosen = input.stream !== undefined ? t.get(input.stream, "stream").name : undefined;
      const basis = spec ? {} : parseNewWorkspace({ template: input.template, stream: chosen });
      const seed = spec ? draftFrom(spec) : await manage.template(name, basis.template, quick);
      const root = input.root !== undefined ? t.get(input.root, "folder").path : spec?.root;
      if (!root) throw new Error("Choose a local folder in the system picker");
      const view = input.view?.split(/\r?\n/).filter(Boolean) ?? seed.view;
      const stream = chosen ?? seed.stream;
      // AltRoots come only from folder handles: the native picker, or (in an edit)
      // the form's own current entries. A typed path never reaches the draft.
      const altRoots = input.altRoots?.map((id) => {
        const ref = t.folder(id, spec ? ["folder", "altroot"] : ["folder"]);
        if (ref.kind === "altroot" && !spec?.altRoots.includes(ref.path))
          throw new Error("The workspace form changed. Reload it.");
        return ref.path;
      });
      const draft: WorkspaceDraft = {
        ...seed,
        name,
        root,
        view,
        ...(input.description !== undefined ? { description: input.description } : {}),
        ...(input.options !== undefined ? { options: input.options.trim() } : {}),
        ...(input.lineEnd !== undefined ? { lineEnd: input.lineEnd.trim() } : {}),
        ...(altRoots ? { altRoots } : {}),
        ...(stream ? { stream } : {}),
      };
      if (spec) {
        const edit = manage.reviewEdit(spec, draft);
        return t.make(
          ctx,
          "Edit workspace",
          edit.impact ?? "Update this exact workspace form.",
          [
            detail(name, root),
            ...formRows(seed, draft),
            ...edit.removedMappings.map((x) => detail(x, "Mapping removed")),
            ...edit.addedMappings.map((x) => detail(x, "Mapping added")),
          ],
          async () => {
            await t.shell.runWorkspaceChange(
              "Edit workspace",
              (s, sig) => s.update(edit, true, sig),
              undefined,
              ws.client,
            ).result;
            return "Workspace updated";
          },
        );
      }
      return t.make(
        ctx,
        "Create workspace",
        basis.template
          ? `Create the workspace from template ${basis.template} with the listed map and root.`
          : "Create the workspace with the listed map and root.",
        [
          detail(name, root),
          ...(basis.template ? [detail(basis.template, "Template")] : []),
          ...formRows(seed, draft),
          ...view.map((x) => detail(x, "Mapping")),
          ...(stream ? [detail(stream, "Stream")] : []),
        ],
        async () => {
          await t.shell.runWorkspaceChange(
            "Create workspace",
            (s, sig) => s.create(draft, basis.template, sig),
            name,
            name,
          ).result;
          return "Workspace created";
        },
      );
    },

    "sync-plan": async (input, run) => {
      const { ctx, ws, source, signal, quick } = run;
      const form = parseSyncForm({ revision: input.revision, mode: input.mode });
      await t.local(run);
      const scope =
        input.file === undefined
          ? undefined
          : await source.files!.syncScope(ws, t.get(input.file, "file").row, quick);
      const plan = await t.work("Sync preview", signal, (s) =>
        source.manage!.preview(
          ws.client,
          {
            mode: form.mode,
            ...(form.change !== undefined ? { change: form.change } : {}),
            ...(scope ? { fileScope: scope } : {}),
          },
          s,
        ),
      );
      return t.make(
        ctx,
        "Sync preview",
        `${syncImpact(form.mode)} ${plan.files} files, ${plan.bytes} bytes. Sample rows below.`,
        [
          detail(plan.target, `Exact scope at change ${plan.revision}`),
          ...plan.sample.flatMap((row) =>
            row.kind === "file"
              ? [detail(row.file.depotFile, `Sample · ${row.file.action} #${row.file.rev}`)]
              : [],
          ),
        ],
        async () => {
          const report = await t.shell.executeSync(plan, true).result;
          return { notice: summarizeSync(report), report: syncReportRows(report) };
        },
      );
    },
  };
}
