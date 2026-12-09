import type { ChangeScope, ToolInput } from "../../shared/api.ts";
import { Toolbar } from "../ui.tsx";
import { dragType, empty, Pick, RowText, type Tools } from "./shared.tsx";
import { SubmitSection } from "./submit.tsx";

/** The terminal UI's shelf page: "more" asks the server for this many further shelves. */
const SHELF_STEP = 100;
type FileOperation = Exclude<ToolInput<"change-plan">["action"], "create" | "edit" | "delete">;
const operations: readonly FileOperation[] = [
  "move",
  "shelve",
  "unshelve",
  "delete-shelf",
  "revert",
  "revert-unchanged",
  "lock",
  "unlock",
];

/**
 * Pending changelists and other users' shelves, their opened or shelved files,
 * and changelist plans. An operation applies to the ticked files of the
 * selected changelist, to the whole selected changelist when no file is
 * ticked, or to every ticked changelist as a whole in one plan.
 */
export function ChangesTab({ t }: { t: Tools }) {
  const { aux, display, draft, setDraft, scope, shelf, selected, checked, target } = t;
  const { load, page, prepare, toggle, run, picks, allFiles, shelfQuery } = t;
  const shelved = scope === "shared" || shelf;
  const openChange = (id: string, onShelf = shelved) => {
    t.select(id);
    t.setChecked([]);
    t.setAllFiles(false);
    t.setAux(undefined);
    // Prefill the description with the saved one, then list the files.
    run("change-info", { change: id }, (reply) =>
      setDraft((old) => ({ ...old, changeDescription: reply.description })),
    );
    load({ action: "opened", data: { change: id, shelf: onShelf } }, 0, true);
  };
  /** Which changelists and files a file operation names. */
  const scopeOf = (): Omit<ToolInput<"change-plan">, "action"> =>
    picks.length
      ? { changes: picks }
      : {
          ...(selected ? { change: selected } : {}),
          ...(allFiles ? { all: true } : checked.length ? { files: checked } : {}),
        };
  const planChange = (
    action: ToolInput<"change-plan">["action"],
    extras: Omit<ToolInput<"change-plan">, "action"> = {},
  ) =>
    prepare("change-plan", {
      action,
      ...(action === "create"
        ? {}
        : action === "edit"
          ? selected
            ? { change: selected }
            : {}
          : action === "delete"
            ? picks.length
              ? { changes: picks }
              : selected
                ? { change: selected }
                : {}
            : scopeOf()),
      ...extras,
    });
  const total = aux?.query.action === "opened" ? aux.reply.total : 0;
  const any = Boolean(selected || picks.length);
  return (
    <>
      <label>
        Changelists
        <select
          value={scope}
          onChange={(e) => {
            t.setPicks([]);
            t.setScope(e.target.value as ChangeScope);
          }}
        >
          <option value="workspace">Current workspace</option>
          <option value="mine">My pending</option>
          <option value="shared">Shared shelves</option>
        </select>
      </label>
      {scope === "shared" && (
        <Toolbar>
          <label>
            Shelf filter (user and/or //depot/path)
            <input
              value={t.shelfFilter}
              maxLength={1024}
              onChange={(e) => t.setShelfFilter(e.target.value)}
            />
          </label>
          <button onClick={() => t.setShelfQuery({ filter: t.shelfFilter.trim(), max: 0 })}>
            Apply shelf filter
          </button>
          <button
            disabled={!display?.reply.more}
            onClick={() =>
              t.setShelfQuery({
                filter: shelfQuery.filter,
                max: (display?.reply.max ?? SHELF_STEP) + SHELF_STEP,
              })
            }
          >
            More shelves
          </button>
          {shelfQuery.filter && <output>Filtered: {shelfQuery.filter}</output>}
        </Toolbar>
      )}
      <label>
        <input
          type="checkbox"
          checked={shelved}
          disabled={scope === "shared"}
          onChange={(e) => {
            t.setShelf(e.target.checked);
            if (selected) openChange(selected, e.target.checked);
          }}
        />{" "}
        Show shelved files
      </label>
      {page(display, false, (row) => (
        <span className="tool-pick">
          <input
            type="checkbox"
            aria-label={`Include changelist ${row.label}`}
            checked={picks.includes(row.id)}
            onChange={() => t.togglePick(row.id)}
          />
          <button
            aria-pressed={selected === row.id}
            onClick={() => openChange(row.id)}
            onDragOver={(e) => {
              if (e.dataTransfer.types.includes(dragType)) e.preventDefault();
            }}
            onDrop={(e) => {
              e.preventDefault();
              const file = e.dataTransfer.getData(dragType);
              if (selected && row.id !== selected && aux?.reply.rows?.some((f) => f.id === file))
                prepare("change-plan", {
                  action: "move",
                  change: selected,
                  target: row.id,
                  files: [file],
                });
            }}
          >
            <RowText row={row} />
          </button>
        </span>
      ))}
      {picks.length > 0 && (
        <Toolbar>
          <output>{picks.length} changelists included; operations apply to each as a whole</output>
          <button onClick={() => t.setPicks([])}>Clear included changelists</button>
        </Toolbar>
      )}
      {aux?.query.action === "opened" && (
        <>
          <label>
            <input
              type="checkbox"
              checked={allFiles}
              disabled={!total}
              onChange={(e) => {
                t.setAllFiles(e.target.checked);
                t.setChecked([]);
              }}
            />{" "}
            Select all {total} files
          </label>
          {page(aux, true, (row) => (
            <label
              draggable
              onDragStart={(e) => {
                e.dataTransfer.effectAllowed = "move";
                e.dataTransfer.setData(dragType, row.id);
              }}
            >
              <input
                type="checkbox"
                checked={allFiles || checked.includes(row.id)}
                disabled={allFiles}
                onChange={() => toggle(row.id)}
              />
              <RowText row={row} />
            </label>
          ))}
        </>
      )}
      <label>
        Changelist description
        <textarea
          value={draft.changeDescription ?? ""}
          maxLength={4096}
          onChange={(e) => setDraft({ ...draft, changeDescription: e.target.value })}
        />
      </label>
      <Toolbar>
        <button
          disabled={!draft.changeDescription?.trim()}
          onClick={() => planChange("create", { description: draft.changeDescription ?? "" })}
        >
          Preview new changelist
        </button>
        <button
          disabled={!selected || !draft.changeDescription?.trim()}
          onClick={() => planChange("edit", { description: draft.changeDescription ?? "" })}
        >
          Preview description edit
        </button>
        <button disabled={!any} onClick={() => planChange("delete")}>
          Preview changelist deletion
        </button>
        <button
          disabled={!selected}
          onClick={() => run("change-review", { change: selected, shelf: shelved })}
        >
          Review changelist
        </button>
      </Toolbar>
      <Pick
        rows={display?.reply.rows ?? empty}
        value={target}
        set={t.setTarget}
        label="Target changelist"
      />
      <Toolbar>
        {operations.map((op) => (
          <button
            key={op}
            disabled={!any || (op === "move" && !target)}
            onClick={() =>
              planChange(op, (op === "move" || op === "unshelve") && target ? { target } : {})
            }
          >
            Preview {op.replace(/-/g, " ")}
          </button>
        ))}
      </Toolbar>
      <Toolbar>
        <label>
          New file type
          <input
            maxLength={96}
            value={t.changeType}
            placeholder="text, binary+l, …"
            onChange={(e) => t.setChangeType(e.target.value)}
          />
        </label>
        <button
          disabled={!any || !t.changeType.trim()}
          onClick={() => planChange("type", { type: t.changeType.trim() })}
        >
          Preview type change
        </button>
      </Toolbar>
      <button
        disabled={!selected || shelved}
        onClick={() => prepare("change-plan", { action: "revert", change: selected, all: true })}
      >
        Preview revert all files
      </button>
      <SubmitSection t={t} />
    </>
  );
}
