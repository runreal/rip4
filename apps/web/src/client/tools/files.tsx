import { useState } from "react";
import type { ImagePair, Row, ToolInput } from "../../shared/api.ts";
import { Toolbar } from "../ui.tsx";
import { FileHistory } from "./history.tsx";
import { empty, Pick, RowText, type Tools } from "./shared.tsx";

function Raster({ image, limits }: { image: ImagePair; limits: string }) {
  const [swipe, setSwipe] = useState(false);
  const [ratio, setRatio] = useState(50);
  const safe = (uri: string | undefined) =>
    uri && /^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/.test(uri) ? uri : undefined;
  const before = safe(image.before),
    after = safe(image.after);
  if (!before && !after) return <p>No supported image preview. {limits}</p>;
  return (
    <section aria-label="Image comparison">
      <small>{limits}</small>
      {before && after && (
        <label>
          <input type="checkbox" checked={swipe} onChange={(e) => setSwipe(e.target.checked)} />{" "}
          Swipe comparison
        </label>
      )}
      <div className={swipe ? "tool-rasters swipe" : "tool-rasters"}>
        {before && <img src={before} alt="Before" />}
        {after && (
          <img
            src={after}
            alt="After"
            style={swipe ? { clipPath: `inset(0 ${100 - ratio}% 0 0)` } : undefined}
          />
        )}
      </div>
      {swipe && (
        <label>
          Image divider
          <input
            type="range"
            min="0"
            max="100"
            value={ratio}
            onChange={(e) => setRatio(Number(e.target.value))}
          />
        </label>
      )}
    </section>
  );
}

const isFolder = (row: Row | undefined) => Boolean(row?.detail?.startsWith("directory"));

/**
 * Workspace and depot trees, file plans, OS integration, images and
 * reconcile/clean scans. Add, edit and delete on a folder scan it and list the
 * matching files to tick; a move names a browsed folder, never a typed path.
 */
export function FilesTab({ t }: { t: Tools }) {
  const { aux, display, view, folders, setFolders, selected, checked, target } = t;
  const { image, rename, fileType, run, load, page, prepare, toggle } = t;
  const { nameFilter, moveSource, allCandidates } = t;
  const chosen = display?.reply.rows?.find((row) => row.id === selected);
  const here = display?.reply.here;
  const scan = (mode: "reconcile" | "clean", only?: "add" | "edit" | "delete", folder?: string) => {
    t.setChecked([]);
    t.setAllCandidates(false);
    run("scan", { mode, ...(folder ? { folder } : {}), ...(only ? { only } : {}) }, () =>
      load({ action: "candidates", data: {} }, 0, true),
    );
  };
  const planFile = (action: ToolInput<"file-plan">["action"]) => {
    if (isFolder(chosen) && (action === "add" || action === "edit" || action === "delete"))
      return scan("reconcile", action, selected);
    prepare("file-plan", {
      action,
      file: selected,
      ...(target ? { target } : {}),
      ...(action === "move" ? { name: rename } : {}),
      ...(fileType ? { type: fileType } : {}),
    });
  };
  /**
   * List a folder. Filtering does not block the panel: a blocked panel disables
   * its fields, which would take the focus from the filter being typed into (and
   * hand the next key to the window's shortcuts).
   */
  const browse = (folder?: Row, filter = "", filtering = false) => {
    t.select("");
    t.setAux(undefined);
    t.setImage(undefined);
    t.setNameFilter(filter);
    load(
      {
        action: "browse",
        data: { view, ...(folder ? { folder: folder.id } : {}), ...(filter ? { filter } : {}) },
      },
      0,
      false,
      !filtering,
    );
  };
  const chooseFile = (row: Row) => {
    t.select(row.id);
    t.setImage(undefined);
    t.setAux(undefined);
  };
  return (
    <>
      <label>
        File view
        <select value={view} onChange={(e) => t.setView(e.target.value as typeof view)}>
          <option value="workspace">Workspace</option>
          <option value="depot">Depot</option>
        </select>
      </label>
      <Toolbar>
        <button
          disabled={!folders.length}
          onClick={() => {
            const next = folders.slice(0, -1);
            setFolders(next);
            browse(next.at(-1));
          }}
        >
          Parent folder
        </button>
        <button
          onClick={() => {
            setFolders([]);
            browse();
          }}
        >
          Root folder
        </button>
        <label>
          Filter names
          <input
            maxLength={256}
            value={nameFilter}
            onChange={(e) => browse(folders.at(-1), e.target.value, true)}
          />
        </label>
      </Toolbar>
      {page(display, false, (row) => (
        <button aria-pressed={selected === row.id} onClick={() => chooseFile(row)}>
          <RowText row={row} />
        </button>
      ))}
      <Toolbar>
        <button
          disabled={!selected}
          onClick={() => {
            const folder = display?.reply.rows?.find((row) => row.id === selected);
            if (folder) {
              setFolders([...folders, folder]);
              browse(folder);
            }
          }}
        >
          Open selected folder
        </button>
        {(["editor", "reveal"] as const).map((action) => (
          <button
            key={action}
            disabled={!selected}
            onClick={() => run("file-integration", { action, file: selected })}
          >
            {action === "editor" ? "Open in editor" : "Reveal in file manager"}
          </button>
        ))}
        <button disabled={!selected} onClick={() => run("image", { file: selected }, t.setImage)}>
          Compare images
        </button>
        <button
          disabled={!selected}
          onClick={() => load({ action: "history", data: { file: selected } }, 0, true)}
        >
          File history
        </button>
        <button
          disabled={!selected || isFolder(chosen)}
          onClick={() => run("file-review", { file: selected })}
        >
          Review file
        </button>
      </Toolbar>
      {image && <Raster image={image.image} limits={image.limits} />}
      <button onClick={() => load({ action: "changes", data: { scope: "workspace" } }, 0, true)}>
        List target changelists
      </button>
      <Pick
        rows={aux?.query.action === "changes" ? (aux.reply.rows ?? empty) : empty}
        value={target}
        set={t.setTarget}
        label="File action target"
      />
      <label>
        New basename
        <input maxLength={255} value={rename} onChange={(e) => t.setRename(e.target.value)} />
      </label>
      <label>
        File type (optional)
        <input maxLength={64} value={fileType} onChange={(e) => t.setFileType(e.target.value)} />
      </label>
      <Toolbar>
        {(["add", "edit", "delete", "move", "revert", "lock", "unlock"] as const).map((op) => (
          <button
            key={op}
            disabled={
              !selected ||
              (op === "move" && !rename) ||
              (isFolder(chosen) && !["add", "edit", "delete"].includes(op))
            }
            onClick={() => planFile(op)}
          >
            {isFolder(chosen) && ["add", "edit", "delete"].includes(op)
              ? `Scan folder for ${op}`
              : `Preview file ${op}`}
          </button>
        ))}
        <button
          disabled={!selected}
          onClick={() => prepare("sync-plan", { mode: "normal", file: selected })}
        >
          Preview selected file sync
        </button>
      </Toolbar>
      <fieldset className="tool-group">
        <legend>Move to another folder</legend>
        <Toolbar>
          <button
            disabled={!selected || isFolder(chosen) || view !== "workspace"}
            onClick={() => {
              t.setMoveSource(chosen);
              if (chosen && !rename) t.setRename(chosen.label);
            }}
          >
            Use as move source
          </button>
          {moveSource && <output>Moving {moveSource.label}</output>}
          <button
            disabled={!moveSource || !here || !rename}
            onClick={() =>
              prepare("file-plan", {
                action: "move",
                file: moveSource!.id,
                folder: here!,
                name: rename,
                ...(target ? { target } : {}),
                ...(fileType ? { type: fileType } : {}),
              })
            }
          >
            Preview move into this folder
          </button>
          <button disabled={!moveSource} onClick={() => t.setMoveSource(undefined)}>
            Clear move source
          </button>
        </Toolbar>
      </fieldset>
      <Toolbar>
        {(["reconcile", "clean"] as const).map((kind) => (
          <button key={kind} onClick={() => scan(kind, undefined, folders.at(-1)?.id)}>
            Scan for {kind}
          </button>
        ))}
      </Toolbar>
      {aux?.query.action === "candidates" && (
        <>
          <label>
            <input
              type="checkbox"
              checked={allCandidates}
              disabled={!aux.reply.total}
              onChange={(e) => {
                t.setAllCandidates(e.target.checked);
                t.setChecked([]);
              }}
            />{" "}
            Select all {aux.reply.total} candidates
          </label>
          {page(aux, true, (row) => (
            <label>
              <input
                type="checkbox"
                checked={allCandidates || checked.includes(row.id)}
                disabled={allCandidates}
                onChange={() => toggle(row.id)}
              />
              <RowText row={row} />
            </label>
          ))}
          <button
            disabled={!checked.length && !allCandidates}
            onClick={() =>
              prepare("scan-plan", {
                files: allCandidates ? [] : checked,
                ...(allCandidates ? { all: true } : {}),
                ...(target ? { target } : {}),
              })
            }
          >
            Preview selected scan changes
          </button>
        </>
      )}
      <FileHistory t={t} />
    </>
  );
}
