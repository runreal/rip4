import { Toolbar } from "../ui.tsx";
import { RowText, type Tools } from "./shared.tsx";

/** Perforce allows two alternate roots in a workspace form. */
const ALT_ROOTS = 2;

/** Workspace form (create from a template, edit, delete), streams and sync. */
export function WorkspaceTab({ t }: { t: Tools }) {
  const { aux, draft, setDraft, form, root, stream, mode, run, load, page, prepare } = t;
  const { header, altRoots, setAltRoots, revisionText } = t;
  const workspacePlan = (action: "create" | "edit" | "delete") =>
    prepare("workspace-plan", {
      action,
      ...(draft.name ? { name: draft.name } : {}),
      ...(root ? { root: root.id } : {}),
      ...(action !== "delete"
        ? {
            view: draft.view ?? "",
            description: draft.description ?? "",
            ...(stream ? { stream: stream.id } : {}),
            ...(draft.options !== undefined ? { options: draft.options } : {}),
            ...(draft.lineEnd !== undefined ? { lineEnd: draft.lineEnd } : {}),
            ...(action === "create" && draft.template?.trim()
              ? { template: draft.template.trim() }
              : {}),
            ...(action === "edit" || altRoots.length
              ? { altRoots: altRoots.map((row) => row.id) }
              : {}),
          }
        : {}),
    });
  return (
    <>
      {header && <p className="tool-header">{header}</p>}
      <Toolbar>
        <button
          onClick={() => {
            t.setForm("create");
            setDraft({});
            setAltRoots([]);
            t.setRoot(undefined);
            t.setStream(undefined);
          }}
        >
          New workspace
        </button>
        <button
          onClick={() => {
            t.setForm("edit");
            t.setRoot(undefined);
            t.setStream(undefined);
            t.loadWorkspace();
          }}
        >
          Edit current workspace
        </button>
      </Toolbar>
      <label>
        Workspace name
        <input
          value={draft.name ?? ""}
          maxLength={128}
          onChange={(e) => setDraft({ ...draft, name: e.target.value })}
          readOnly={form === "edit"}
        />
      </label>
      {form === "create" && (
        <Toolbar>
          <label>
            Template workspace (optional)
            <input
              value={draft.template ?? ""}
              maxLength={128}
              onChange={(e) => setDraft({ ...draft, template: e.target.value })}
            />
          </label>
          <button
            disabled={!draft.name?.trim() || !draft.template?.trim()}
            onClick={() =>
              run(
                "workspace-template",
                { name: draft.name!.trim(), template: draft.template!.trim() },
                (reply) => {
                  setDraft({ ...reply.fields, name: draft.name!, template: draft.template! });
                  t.setStream(undefined);
                  t.setNotice(`Form loaded from template ${draft.template!.trim()}`);
                },
              )
            }
          >
            Load template
          </button>
        </Toolbar>
      )}
      <Toolbar>
        <button onClick={() => run("workspace-folder", {}, (r) => t.setRoot(r.folder))}>
          Choose workspace folder
        </button>
        <output>{root?.label ?? draft.root}</output>
      </Toolbar>
      <label>
        Description
        <textarea
          value={draft.description ?? ""}
          maxLength={4096}
          onChange={(e) => setDraft({ ...draft, description: e.target.value })}
        />
      </label>
      <label>
        View mappings
        <textarea
          rows={4}
          value={draft.view ?? ""}
          maxLength={32768}
          onChange={(e) => setDraft({ ...draft, view: e.target.value })}
        />
      </label>
      <Toolbar>
        <label>
          Options
          <input
            value={draft.options ?? ""}
            maxLength={256}
            placeholder="noallwrite noclobber nocompress unlocked nomodtime normdir"
            onChange={(e) => setDraft({ ...draft, options: e.target.value })}
          />
        </label>
        <label>
          LineEnd
          <select
            value={draft.lineEnd ?? ""}
            onChange={(e) => setDraft({ ...draft, lineEnd: e.target.value })}
          >
            {draft.lineEnd === undefined && <option value="">Server default</option>}
            {["local", "unix", "mac", "win", "share"].map((value) => (
              <option key={value} value={value}>
                {value}
              </option>
            ))}
          </select>
        </label>
      </Toolbar>
      <fieldset className="tool-group">
        <legend>Alternate roots</legend>
        <ul className="tool-rows">
          {altRoots.map((row) => (
            <li key={row.id}>
              <span>{row.label}</span>
              <button
                aria-label={`Remove alternate root ${row.label}`}
                onClick={() => setAltRoots(altRoots.filter((item) => item.id !== row.id))}
              >
                Remove
              </button>
            </li>
          ))}
        </ul>
        <button
          disabled={altRoots.length >= ALT_ROOTS}
          onClick={() =>
            run("workspace-folder", {}, (r) => {
              const picked = r.folder;
              if (picked && !altRoots.some((row) => row.label === picked.label))
                setAltRoots([...altRoots, picked]);
            })
          }
        >
          Add alternate root
        </button>
      </fieldset>
      <Toolbar>
        <button onClick={() => load({ action: "streams", data: {} }, 0, true)}>
          Browse streams
        </button>
        {stream && <output>Stream: {stream.label}</output>}
      </Toolbar>
      {aux?.query.action === "streams" &&
        page(aux, true, (row) => (
          <button
            aria-pressed={stream?.id === row.id}
            onClick={() => {
              t.setStream(row);
              t.setNotice(`Stream: ${row.label}`);
            }}
          >
            <RowText row={row} />
          </button>
        ))}
      <Toolbar>
        <button disabled={!draft.name} onClick={() => workspacePlan(form)}>
          {form === "create" ? "Preview workspace creation" : "Preview workspace edit"}
        </button>
        {form === "edit" && (
          <button disabled={!draft.name} onClick={() => workspacePlan("delete")}>
            Preview workspace deletion
          </button>
        )}
      </Toolbar>
      <Toolbar>
        <label>
          Sync mode
          <select value={mode} onChange={(e) => t.setMode(e.target.value as typeof mode)}>
            <option value="normal">Normal</option>
            <option value="force">Force overwrite</option>
            <option value="metadata">Metadata only</option>
          </select>
        </label>
        <label>
          Sync to changelist (blank for head)
          <input
            inputMode="numeric"
            maxLength={12}
            value={revisionText}
            onChange={(e) => t.setRevisionText(e.target.value)}
          />
        </label>
      </Toolbar>
      <button
        onClick={() =>
          prepare("sync-plan", {
            mode,
            ...(revisionText.trim() ? { revision: revisionText.trim() } : {}),
          })
        }
      >
        Preview sync
      </button>
    </>
  );
}
