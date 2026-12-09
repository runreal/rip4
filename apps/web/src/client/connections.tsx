import { useState, type FormEvent } from "react";
import type { ProfileFields, Row, State } from "../shared/api.ts";
import { api } from "./bridge.ts";
import { SectionList } from "./list.tsx";
import { Dialog } from "./ui.tsx";

/** The connection form: a new connection (`id` undefined) or a saved one being edited. */
interface Editor {
  id?: string;
  values: ProfileFields;
}
const blank: ProfileFields = { name: "", port: "", user: "", client: "", charset: "" };
const statusText: Record<string, string> = {
  "logged-in": "Signed in",
  expiring: "Signed in, ticket expiring",
  "signed-out": "Signed out",
  "not connected": "Not connected",
  "not checked": "Not checked",
  unreachable: "Unreachable",
  "connection failed": "Connection failed",
};

/**
 * Saved connections and the one found in the environment or P4CONFIG, each
 * with its status; add, edit and remove (removal is confirmed natively), sign
 * out, sign in again and multi-factor sign-in on the open one. Main validates
 * every field and endpoint; this view only collects them.
 */
export function Connections({
  state,
  action,
  back,
}: {
  state: State;
  action(f: () => Promise<unknown>): void;
  /** Return to the open workspace, keeping the session; undefined when none is signed in. */
  back?: (() => void) | undefined;
}) {
  const [editor, setEditor] = useState<Editor>();
  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!editor) return;
    const data = new FormData(event.currentTarget);
    const text = (name: string) => String(data.get(name) ?? "").trim();
    const fields: ProfileFields = {
      name: text("name"),
      port: text("port"),
      user: text("user"),
      ...(text("client") ? { client: text("client") } : {}),
      ...(text("charset") ? { charset: text("charset") } : {}),
    };
    const id = editor.id;
    action(async () => {
      await (id ? api.call("edit", id, fields) : api.call("save", fields));
      setEditor(undefined);
    });
  }
  const edit = (row: Row) =>
    action(async () => setEditor({ id: row.id, values: await api.call("profile", row.id) }));
  const busy = state.busy;
  return (
    <div className="connections">
      <div className="hero">
        <span className="eyebrow">PERFORCE WORKBENCH</span>
        <h1>Connections</h1>
        <p>Open a saved connection to browse workspaces and review changes.</p>
        {back && <button onClick={back}>Back to workspace</button>}
      </div>
      <SectionList
        section="profiles"
        state={state}
        title="Saved connections"
        render={(row) => (
          <ConnectionRow row={row} state={state} action={action} edit={() => edit(row)} />
        )}
      />
      {editor ? (
        <form
          key={editor.id ?? "new"}
          onSubmit={save}
          aria-label={editor.id ? "Edit connection" : "New connection"}
        >
          <label>
            Name
            <input required maxLength={128} name="name" defaultValue={editor.values.name} />
          </label>
          <label>
            Server
            <input
              required
              maxLength={256}
              name="port"
              placeholder="ssl:hostname:1666"
              defaultValue={editor.values.port}
            />
          </label>
          <label>
            User
            <input required maxLength={128} name="user" defaultValue={editor.values.user} />
          </label>
          <label>
            Workspace (optional)
            <input maxLength={128} name="client" defaultValue={editor.values.client ?? ""} />
          </label>
          <label>
            Charset (optional)
            <input
              maxLength={32}
              name="charset"
              placeholder="utf8"
              pattern="[A-Za-z0-9][A-Za-z0-9_.\-]*"
              defaultValue={editor.values.charset ?? ""}
            />
          </label>
          <div className="controls">
            <button type="submit">{editor.id ? "Save changes" : "Save connection"}</button>
            <button type="button" onClick={() => setEditor(undefined)}>
              Cancel
            </button>
          </div>
        </form>
      ) : (
        <button disabled={busy} onClick={() => setEditor({ values: blank })}>
          Add connection
        </button>
      )}
    </div>
  );
}

function ConnectionRow({
  row,
  state,
  action,
  edit,
}: {
  row: Row;
  state: State;
  action(f: () => Promise<unknown>): void;
  edit(): void;
}) {
  const busy = state.busy;
  const status = statusText[row.status ?? ""] ?? row.status ?? "";
  const open = row.current && state.session !== "none";
  return (
    <div className="connection" aria-current={row.current}>
      <button
        className="row"
        disabled={busy}
        title={row.detail ? `${row.label}\n${row.detail}` : row.label}
        onClick={() => action(() => api.call("connect", row.id))}
      >
        <strong>{row.label}</strong>
        {row.detail && <small>{row.detail}</small>}
      </button>
      <div className="connection-actions" role="toolbar" aria-label={`${row.label} actions`}>
        <span className={`status status-${row.status ?? "none"}`}>{status}</span>
        {open && state.session === "signed-out" && (
          <button disabled={busy} onClick={() => action(() => api.call("signIn", false))}>
            Sign in
          </button>
        )}
        {open && (
          <button disabled={busy} onClick={() => action(() => api.call("signIn", true))}>
            Multi-factor sign-in
          </button>
        )}
        {open && state.session === "signed-in" && (
          <button disabled={busy} onClick={() => action(() => api.call("logout"))}>
            Sign out
          </button>
        )}
        {open && (
          <button disabled={busy} onClick={() => action(() => api.call("disconnect"))}>
            Disconnect
          </button>
        )}
        {!row.discovered && (
          <>
            <button disabled={busy} aria-label={`Edit ${row.label}`} onClick={edit}>
              Edit
            </button>
            <button
              disabled={busy}
              aria-label={`Remove ${row.label}`}
              onClick={() => action(() => api.call("remove", row.id))}
            >
              Remove
            </button>
          </>
        )}
      </div>
    </div>
  );
}

export function Challenge({
  prompt,
  action,
}: {
  prompt: NonNullable<State["prompt"]>;
  action(f: () => Promise<unknown>): void;
}) {
  const [value, setValue] = useState("");
  // Server prompts (password, OTP) only; a TLS fingerprint is approved in a native dialog.
  return (
    <Dialog
      as="form"
      label="Perforce authentication"
      onSubmit={(event) => {
        event.preventDefault();
        action(() => api.call("answer", prompt.id, value));
        setValue("");
      }}
    >
      <h2>Perforce authentication</h2>
      <p className="prompt">{prompt.text}</p>
      <label>
        Answer
        <input
          autoFocus
          aria-label="Answer"
          type={prompt.kind === "secret" ? "password" : "text"}
          autoComplete="off"
          value={value}
          maxLength={4096}
          onChange={(event) => setValue(event.target.value)}
        />
      </label>
      <div className="controls">
        <button type="submit">Continue</button>
        <button type="button" onClick={() => action(() => api.call("cancel", prompt.id))}>
          Cancel
        </button>
      </div>
    </Dialog>
  );
}
