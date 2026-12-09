import { useEffect, useState } from "react";
import type { Row, ToolOutput } from "../../shared/api.ts";
import type { ToolCall } from "../bridge.ts";
import { Dialog } from "../ui.tsx";
import { empty, Page, Pick, RowText, type Tools } from "./shared.tsx";

/**
 * Submitted history: the workspace's, or a search by depot path, user and
 * change range (core's `parseHistorySearch` reads the form in main). Each row
 * opens its review.
 */
export function HistoryTab({ t }: { t: Tools }) {
  const { display, run, load, page } = t;
  const [form, setForm] = useState({ path: "", user: "", from: "", to: "" });
  const field = (key: keyof typeof form) => ({
    value: form[key],
    onChange: (event: React.ChangeEvent<HTMLInputElement>) =>
      setForm((old) => ({ ...old, [key]: event.target.value.replace(/[\r\n]/g, "") })),
  });
  const filters = Object.fromEntries(
    Object.entries(form)
      .map(([key, value]) => [key, value.trim()])
      .filter(([, value]) => value),
  ) as Partial<typeof form>;
  return (
    <>
      <form
        className="tool-form history-search"
        aria-label="Search submitted history"
        onSubmit={(event) => {
          event.preventDefault();
          load({ action: "history", data: filters });
        }}
      >
        <label>
          Depot path
          <input
            {...field("path")}
            placeholder="//depot/src/... (blank: this workspace)"
            maxLength={1024}
          />
        </label>
        <label>
          User
          <input {...field("user")} placeholder="Any user" maxLength={128} />
        </label>
        <label>
          From change
          <input {...field("from")} inputMode="numeric" placeholder="1" maxLength={16} />
        </label>
        <label>
          To change
          <input {...field("to")} inputMode="numeric" placeholder="now" maxLength={16} />
        </label>
        <button type="submit">Search history</button>
        <button
          type="button"
          onClick={() => {
            setForm({ path: "", user: "", from: "", to: "" });
            load({ action: "history", data: {} });
          }}
        >
          Workspace history
        </button>
      </form>
      {page(display, false, (row) => (
        <button onClick={() => run("history-open", { id: row.id })}>
          <RowText row={row} />
        </button>
      ))}
    </>
  );
}

/** The selected file's revisions (Files tab): compare two, or open one. */
export function FileHistory({ t }: { t: Tools }) {
  const { aux, before, after, run, page } = t;
  if (aux?.query.action !== "history") return null;
  return (
    <>
      <Pick
        rows={aux.reply.rows ?? empty}
        value={before}
        set={t.setBefore}
        label="Compare from revision"
      />
      <Pick
        rows={aux.reply.rows ?? empty}
        value={after}
        set={t.setAfter}
        label="Compare to revision"
      />
      <button
        disabled={!before || !after}
        onClick={() => run("history-compare", { before, after })}
      >
        Compare revisions
      </button>
      {page(aux, true, (row) => (
        <button onClick={() => run("history-open", { id: row.id })}>
          <RowText row={row} />
        </button>
      ))}
    </>
  );
}

/**
 * Compare two depot revisions of the selected review file (`=`): main lists
 * the revisions as handles, and the comparison opens as a new review.
 */
export function VersionsDialog({
  call,
  close,
  onError,
}: {
  call: ToolCall;
  close(): void;
  onError(error: unknown): void;
}) {
  const [page, setPage] = useState<{ reply: ToolOutput<"review-versions">; offset: number }>();
  const [before, setBefore] = useState("");
  const [after, setAfter] = useState("");
  const [busy, setBusy] = useState(false);
  const load = (offset: number) =>
    void call("review-versions", { offset }).then((reply) => {
      setPage({ reply, offset: reply.offset });
      // The newest revision against the one before it, as the terminal UI starts.
      const rows: Row[] = reply.rows;
      if (!offset && rows.length) {
        setAfter((old) => old || rows[0]!.id);
        setBefore((old) => old || (rows[1] ?? rows[0])!.id);
      }
    }, onError);
  useEffect(() => load(0), []);
  const rows = page?.reply.rows ?? empty;
  return (
    <Dialog label="Compare depot revisions" onClose={close}>
      <h2>Compare depot revisions</h2>
      <p className="muted">{page?.reply.path ?? "Loading revisions…"}</p>
      <Pick rows={rows} value={before} set={setBefore} label="Old revision" />
      <Pick rows={rows} value={after} set={setAfter} label="New revision" />
      {page && (
        <Page reply={page.reply} offset={page.offset} load={load}>
          {(row) => <RowText row={row} />}
        </Page>
      )}
      <div className="controls">
        <button
          disabled={!before || !after || before === after || busy}
          onClick={() => {
            setBusy(true);
            void call("history-compare", { before, after })
              .then(close, onError)
              .finally(() => setBusy(false));
          }}
        >
          Compare revisions
        </button>
        <button onClick={close}>Cancel</button>
      </div>
    </Dialog>
  );
}
