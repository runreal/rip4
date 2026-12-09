import {
  browserPage,
  FILE_TYPE_REFUSED,
  fileReportRows,
  folderDestination,
  folderIntentScan,
  IMAGE_PREVIEW_LIMITS,
  isFileType,
  loadReviewRaster,
  scanCandidates,
  siblingDestination,
  summarizeFiles,
  type FileReport,
  type FileRow,
  type LocalScan,
} from "@rip4/core";
import { PAGE } from "../../shared/api.ts";
import { clip, detail, type Handlers, type Outcome, type ToolKit } from "./base.ts";

const outcome = (report: FileReport): Outcome => ({
  notice: summarizeFiles(report),
  report: fileReportRows(report),
});

/** Depot and workspace trees, file plans, reconcile/clean scans, OS integration and images. */
export function fileHandlers(
  t: ToolKit,
): Pick<
  Handlers,
  | "browse"
  | "file-plan"
  | "scan"
  | "candidates"
  | "scan-plan"
  | "file-integration"
  | "image"
  | "file-review"
> {
  /** The action a folder add/edit/delete scan is shown filtered to, per scan. */
  const only = new WeakMap<LocalScan, "add" | "edit" | "delete">();
  return {
    browse: async (input, run) => {
      const { ctx, ws, source, quick } = run;
      if (input.view === "workspace") await t.local(run);
      const folder = input.folder === undefined ? undefined : t.get(input.folder, "file");
      if (folder && (folder.row.kind !== "directory" || folder.view !== input.view))
        throw new Error("Choose a directory in this tree");
      const listing = await t.memo(ctx, `browse:${input.view}:${folder?.row.key ?? ""}`, () =>
        source.files!.browse(ws, input.view, folder?.row.identity, quick),
      );
      const page = browserPage(listing, input.filter ?? "", input.offset ?? 0, PAGE);
      // The listed workspace folder itself, so a move can name it as its destination.
      let here = input.view === "workspace" ? input.folder : undefined;
      if (input.view === "workspace" && !folder) {
        const directory = source.files!.rootScope(ws);
        if (directory.kind === "recursive") {
          const row: FileRow = {
            key: directory.directory.key,
            name: ws.client,
            kind: "directory",
            identity: directory.directory,
            state: [],
          };
          here = t.issue(`workspace:${row.key}`, { kind: "file", row, view: "workspace" });
        }
      }
      return {
        rows: page.rows.map((row) => ({
          id: t.issue(`${input.view}:${row.key}`, { kind: "file", row, view: input.view }),
          label: clip(row.name),
          detail: clip([row.kind, ...row.state].join(" · ")),
        })),
        offset: page.start,
        total: page.total,
        ...(here ? { here } : {}),
      };
    },

    "file-plan": async (input, run) => {
      const { ctx, ws, source, quick } = run;
      const files = source.files!;
      const { row, view } = t.get(input.file, "file");
      if (row.disabled || row.kind !== "file") throw new Error("Select a supported file");
      const fileType = input.type?.trim() ?? "";
      if (fileType && !isFileType(fileType)) throw new Error(FILE_TYPE_REFUSED);
      const into = input.folder === undefined ? undefined : t.get(input.folder, "file");
      if (into && (into.view !== "workspace" || into.row.kind !== "directory"))
        throw new Error("Choose a destination folder in the workspace tree");
      const root = await t.local(run);
      const change = t.target(input.target);
      const type = fileType ? { type: fileType } : {};
      let intent: Parameters<typeof files.planFile>[2];
      if (input.action === "move") {
        if (view !== "workspace") throw new Error("Move from the mapped workspace tree");
        // The destination is a browsed folder handle (or the file's own folder)
        // and a plain base name; the renderer never names a path.
        const destination = into
          ? folderDestination(ws.client, into.row.identity, input.name ?? "")
          : siblingDestination(
              root,
              await files.desktopPath(ws, row.identity, quick, root),
              input.name ?? "",
            );
        intent = { kind: "move", change, destination, ...type };
      } else if (input.action === "add" || input.action === "edit" || input.action === "delete")
        intent = { kind: input.action, change, ...type };
      else intent = { kind: input.action };
      const plan = await files.planFile(ws, row.identity, intent, quick);
      return t.make(
        ctx,
        `File ${input.action}`,
        plan.confirm
          ? "This operation changes or removes local workspace files. Review the exact paths."
          : "Apply to this file only.",
        [
          detail(plan.file.path, input.action),
          ...(plan.destination ? [detail(plan.destination.file.path, "Destination")] : []),
        ],
        async () => outcome(await t.shell.executeFiles(plan, true).result),
      );
    },

    scan: async (input, run) => {
      const { ctx, ws, source, signal } = run;
      const files = source.files!;
      await t.local(run);
      const folder = input.folder === undefined ? undefined : t.get(input.folder, "file");
      if (folder && (folder.view !== "workspace" || folder.row.kind !== "directory"))
        throw new Error("Choose an active workspace folder");
      // Add, edit or delete on a folder: a reconcile of it, shown filtered to that action.
      const intent =
        input.only === undefined
          ? undefined
          : input.mode !== "reconcile" || !folder
            ? (() => {
                throw new Error("Choose a workspace folder to add, edit or delete");
              })()
            : folderIntentScan(
                { kind: input.only, change: "default" },
                folder.row.identity,
                folder.view,
              );
      const scope = intent
        ? intent.scope
        : folder
          ? { kind: "recursive" as const, directory: folder.row.identity }
          : files.rootScope(ws);
      const scan = await t.shell.operations.run(`Scan ${input.mode}`, (s, progress) =>
        files.scan(ws, scope, input.mode, AbortSignal.any([s, signal]), progress),
      ).result;
      t.guard(ctx, signal);
      if (intent) only.set(scan, intent.only);
      t.remember("scan", scan);
      const listed = scanCandidates(scan, intent?.only).length;
      return {
        total: listed,
        notice: clip(
          scan.diagnostics.join(" · ") ||
            `${listed} ${intent ? `${intent.only} ` : ""}candidates; ${scan.skipped} skipped.`,
        ),
      };
    },

    candidates: async (input) => {
      const scan = t.scan();
      return t.list(scanCandidates(scan, only.get(scan)), input.offset, (row) => ({
        id: t.issue(`${row.signature}:${row.key}`, { kind: "candidate", key: row.key, scan }),
        label: clip(row.file.path),
        detail: clip(row.action),
      }));
    },

    "scan-plan": async (input, { ctx, source }) => {
      const scan = t.scan();
      if (input.all && input.files.length)
        throw new Error("Choose all candidates or some, not both");
      const keys = input.all
        ? scanCandidates(scan, only.get(scan)).map((row) => row.key)
        : input.files.map((id) => {
            const item = t.get(id, "candidate");
            if (item.scan !== scan) throw new Error("Candidate belongs to an older scan");
            return item.key;
          });
      const plan = source.files!.choose(scan, keys, t.target(input.target));
      return t.make(
        ctx,
        scan.mode === "clean" ? "Clean workspace files" : "Reconcile workspace files",
        scan.mode === "clean"
          ? "Clean will overwrite or remove these local files."
          : "Only the checked candidates are opened in the selected changelist.",
        plan.rows.map((row) => detail(row.file.path, row.action)),
        async () => outcome(await t.shell.applyFileScan(plan, true).result),
      );
    },

    "file-integration": async (input, run) => {
      const { ctx, ws, source, signal, quick } = run;
      const { row } = t.get(input.file, "file");
      if (row.kind !== "file" || row.disabled) throw new Error("Choose a supported regular file");
      const root = await t.local(run);
      const path = await source.files!.desktopPath(ws, row.identity, quick, root);
      t.guard(ctx, signal);
      await t.native.integrate(input.action === "editor" ? "edit" : input.action, path);
      return {};
    },

    "file-review": async (input, { ctx, ws, source, signal, quick }) => {
      const { row } = t.get(input.file, "file");
      if (row.kind !== "file" || row.disabled) throw new Error("Choose a supported regular file");
      const { source: review, focus } = await source.files!.reviewSource(
        ws,
        { identity: row.identity, ...(row.change !== undefined ? { change: row.change } : {}) },
        quick,
      );
      t.guard(ctx, signal);
      await t.shell.openReview(review, focus);
      return {};
    },

    image: async (input, { ctx, ws, source, signal, quick }) => {
      const { row } = t.get(input.file, "file");
      if (row.kind !== "file") throw new Error("Choose a PNG or BMP file");
      const { source: review } = await source.files!.reviewSource(
        ws,
        { identity: row.identity },
        quick,
      );
      await t.shell.openReview(review);
      const state = t.shell.getSnapshot();
      const key = state.reviewFile ?? state.review?.files[0]?.identity.key;
      if (!state.review || !key) throw new Error("Open a PNG or BMP review first");
      const result = await loadReviewRaster(state.review, key, quick);
      t.guard(ctx, signal);
      return {
        image: {
          ...(result.before ? { before: `data:image/png;base64,${result.before.base64}` } : {}),
          ...(result.after ? { after: `data:image/png;base64,${result.after.base64}` } : {}),
        },
        limits: IMAGE_PREVIEW_LIMITS,
      };
    },
  };
}
