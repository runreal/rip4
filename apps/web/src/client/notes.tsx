import { useEffect, useState, type FormEvent } from "react";
import type { NoteKind, NoteView, NoteReply, NoteRequest } from "../shared/api.ts";
export type NoteLine = { side: "old" | "new"; start: number; end: number };
export type NoteJump = NonNullable<NoteReply["jump"]>;
type Draft =
  | { action: "add" }
  | { action: "reply"; id: string }
  | { action: "edit"; id: string; message: string };
export function DesktopNotes({
  rows,
  total,
  offset,
  page,
  request,
  selected,
  hasFile,
  jump,
}: {
  rows: NoteView[];
  total: number;
  offset: number;
  page: (next: number) => void;
  request: (request: NoteRequest) => Promise<NoteReply>;
  selected: NoteLine | undefined;
  hasFile: boolean;
  jump: (value: NoteJump) => void;
}) {
  const [draft, setDraft] = useState<Draft>();
  const [text, setText] = useState("");
  const [kind, setKind] = useState<NoteKind>("comment");
  const [scope, setScope] = useState<"change" | "file" | "line">("change");
  const [side, setSide] = useState<"old" | "new">("new");
  const [start, setStart] = useState("1"),
    [end, setEnd] = useState("1");
  const [deleting, setDeleting] = useState<string>();
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const run = async (action: NoteRequest) => {
    if (busy) return false;
    setBusy(true);
    setNotice("");
    try {
      const result = await request(action);
      if (result.jump) {
        if (result.jump.placement === "outdated") setNotice("That line is outdated");
        jump(result.jump);
      }
      if (action.action === "copy") setNotice("Copied notes to clipboard");
      return true;
    } catch (error) {
      setNotice((error as Error).message);
      return false;
    } finally {
      setBusy(false);
    }
  };
  function compose(next: Draft, value = "") {
    setText(value);
    setDraft(next);
    if (next.action !== "add") return;
    setKind("comment");
    setScope(selected ? "line" : hasFile ? "file" : "change");
    if (selected) {
      setSide(selected.side);
      setStart(String(selected.start));
      setEnd(String(selected.end));
    }
  }
  useEffect(() => {
    if (!selected) return;
    setSide(selected.side);
    setStart(String(selected.start));
    setEnd(String(selected.end));
    setScope("line");
  }, [selected]);
  async function save(event: FormEvent) {
    event.preventDefault();
    if (!draft) return;
    const request: NoteRequest =
      draft.action !== "add"
        ? { ...draft, text }
        : scope === "line"
          ? { action: "add", kind, scope, side, start: Number(start), end: Number(end), text }
          : { action: "add", kind, scope, text };
    if (await run(request)) setDraft(undefined);
  }
  return (
    <aside aria-label="Local review notes" className="annotation-panel">
      <header>
        <strong>Local review notes ({total})</strong>
        <button onClick={() => compose({ action: "add" })}>Add note</button>
        <button onClick={() => void run({ action: "copy", format: "markdown" })}>
          Copy Markdown
        </button>
        <button onClick={() => void run({ action: "copy", format: "text" })}>
          Copy plain text
        </button>
      </header>
      {notice && <p role="status">{notice}</p>}
      {draft && (
        <form onSubmit={(event) => void save(event)}>
          {draft.action === "add" && (
            <>
              <label>
                Kind
                <select value={kind} onChange={(event) => setKind(event.target.value as NoteKind)}>
                  <option value="comment">Comment</option>
                  <option value="suggestion">Suggestion</option>
                  <option value="concern">Concern</option>
                </select>
              </label>
              <label>
                Scope
                <select
                  value={scope}
                  onChange={(event) => setScope(event.target.value as typeof scope)}
                >
                  <option value="change">Change</option>
                  <option value="file" disabled={!hasFile}>
                    File
                  </option>
                  <option value="line" disabled={!hasFile}>
                    Line range
                  </option>
                </select>
              </label>
              {scope === "line" && (
                <>
                  <label>
                    Side
                    <select
                      value={side}
                      onChange={(event) => setSide(event.target.value as typeof side)}
                    >
                      <option value="old">Old</option>
                      <option value="new">New</option>
                    </select>
                  </label>
                  <label>
                    Start
                    <input
                      type="number"
                      min={1}
                      max={16000}
                      required
                      value={start}
                      onChange={(event) => setStart(event.target.value)}
                    />
                  </label>
                  <label>
                    End
                    <input
                      type="number"
                      min={1}
                      max={16000}
                      required
                      value={end}
                      onChange={(event) => setEnd(event.target.value)}
                    />
                  </label>
                </>
              )}
            </>
          )}
          <label>
            Note text
            <textarea
              required
              maxLength={2048}
              value={text}
              onChange={(event) => setText(event.target.value)}
            />
          </label>
          <button type="submit" disabled={busy}>
            Save note
          </button>
          <button type="button" onClick={() => setDraft(undefined)}>
            Cancel
          </button>
        </form>
      )}
      {rows.map((row) => (
        <article key={row.id} aria-label={`${row.kind} at ${row.title}`}>
          <strong>
            {row.kind}: {row.title}{" "}
            {typeof row.placement === "object"
              ? `${row.side} ${row.placement.start}–${row.placement.end}`
              : ""}
          </strong>
          {row.resolved && <small>Resolved</small>}
          {row.placement === "outdated" && <small>Outdated</small>}
          {row.available && (
            <button onClick={() => void run({ action: "jump", id: row.id })}>Jump to note</button>
          )}
          <button
            onClick={() => void run({ action: "resolve", id: row.id, resolved: !row.resolved })}
          >
            {row.resolved ? "Reopen" : "Resolve"}
          </button>
          <button onClick={() => compose({ action: "reply", id: row.id })}>Reply</button>
          {row.messages.map((message, index) => (
            <div key={message.id}>
              <p>
                {index ? "Reply: " : ""}
                {message.text}
              </p>
              <button
                onClick={() =>
                  compose({ action: "edit", id: row.id, message: message.id }, message.text)
                }
              >
                Edit
              </button>
              {deleting === message.id ? (
                <>
                  <span>{index === 0 ? "Delete thread and replies?" : "Delete reply?"}</span>
                  <button
                    onClick={() =>
                      void run({ action: "delete", id: row.id, message: message.id }).then(
                        (ok) => ok && setDeleting(undefined),
                      )
                    }
                  >
                    Confirm delete
                  </button>
                  <button onClick={() => setDeleting(undefined)}>Keep</button>
                </>
              ) : (
                <button onClick={() => setDeleting(message.id)}>Delete</button>
              )}
            </div>
          ))}
        </article>
      ))}
      <button disabled={!offset} onClick={() => page(offset - 8)}>
        Previous notes
      </button>
      <button disabled={offset + 8 >= total} onClick={() => page(offset + 8)}>
        Next notes
      </button>
    </aside>
  );
}
