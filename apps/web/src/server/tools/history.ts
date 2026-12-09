import { parseHistorySearch, revisionAgainstPrevious, revisionReview } from "@rip4/core";
import { clip, type Handlers, type ToolKit } from "./base.ts";

/** File and folder history, the history search, and the reviews a history row opens. */
export function historyHandlers(
  t: ToolKit,
): Pick<Handlers, "history" | "history-compare" | "history-open" | "review-versions"> {
  return {
    history: async (input, { ctx, ws, source, signal, quick }) => {
      const file = input.file === undefined ? undefined : t.get(input.file, "file");
      if (file?.row.kind === "file") {
        if (input.path || input.user || input.from || input.to)
          throw new Error("A file's revisions take no history filter");
        const result = await t.memo(ctx, `history:${input.file}`, () =>
          source.files!.history(ws, file.row.identity, quick),
        );
        return t.list(result.revisions, input.offset, (row) => ({
          id: t.issue(`revision:${result.file.key}:${row.revision}`, {
            kind: "history",
            file: result.file,
            revision: row.revision,
            ...revisionAgainstPrevious(result.file, row),
          }),
          label: clip(`#${row.revision} · change ${row.change}`),
          detail: clip(row.description || row.action),
        }));
      }
      // Core reads the typed form: a depot-syntax path, one user, an ordered change range.
      const typed = parseHistorySearch({
        ...(input.path !== undefined ? { path: input.path } : {}),
        ...(input.user !== undefined ? { user: input.user } : {}),
        ...(input.from !== undefined ? { from: input.from } : {}),
        ...(input.to !== undefined ? { to: input.to } : {}),
      });
      if (file && typed.path) throw new Error("Search a browsed folder or a typed path, not both");
      const filters = file ? { ...typed, folder: file.row.identity } : typed;
      const listing = await t.memo(
        ctx,
        `history:${input.file ?? "workspace"}:${JSON.stringify(typed)}`,
        () => t.work("History", signal, (s) => t.shell.history(filters, s)),
      );
      return t.list(listing, input.offset, (row) => ({
        id: t.issue(`history:${row.source.change}`, { kind: "history", source: row.source }),
        label: clip(`${row.source.change} · ${row.title}`),
        detail: clip(row.owner),
      }));
    },

    "history-compare": async (input) => {
      const before = t.get(input.before, "history"),
        after = t.get(input.after, "history");
      if (
        !before.file ||
        !after.file ||
        before.file.key !== after.file.key ||
        !before.revision ||
        !after.revision
      )
        throw new Error("Choose two depot revisions of the same file");
      await t.shell.openReview(revisionReview(before.file, before.revision, after.revision));
      return {};
    },

    "history-open": async (input) => {
      const { source, focus } = t.get(input.id, "history");
      await t.shell.openReview(source, focus);
      return {};
    },

    // The selected review file's depot revisions, to compare two of them (`=`).
    "review-versions": async (input, { quick }) => {
      const s = t.shell.getSnapshot();
      const file = s.review?.files.find((item) => item.identity.key === s.reviewFile);
      if (!file) throw new Error("Select a review file first");
      const revisions = await t.shell.versions(file, quick);
      if (t.shell.getSnapshot().review !== s.review) throw new Error("Review changed");
      return {
        path: clip(file.identity.path),
        ...t.list(revisions, input.offset, (row) => ({
          id: t.issue(`revision:${file.identity.key}:${row.revision}`, {
            kind: "history",
            file: file.identity,
            revision: row.revision,
            ...revisionAgainstPrevious(file.identity, row),
          }),
          label: clip(`#${row.revision} · change ${row.change} · ${row.author}`),
          detail: clip(`${row.action} · ${row.description.split("\n")[0] ?? ""}`),
        })),
      };
    },
  };
}
