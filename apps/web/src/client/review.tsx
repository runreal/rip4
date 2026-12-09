import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { CodeView, FileDiff, Virtualizer, type CodeViewHandle } from "@pierre/diffs/react";
import {
  getFiletypeFromFileName,
  getSingularPatch,
  parseDiffFromFile,
  setLanguageOverride,
  type CodeViewDiffItem,
  type CodeViewLineSelection,
  type DiffLineAnnotation,
  type FileDiffMetadata,
  type SelectedLineRange,
} from "@pierre/diffs";
import { FileTree, useFileTree, useFileTreeSelection } from "@pierre/trees/react";
import {
  CHUNK,
  type DesktopCommand,
  type NoteReply,
  type NoteView,
  type Row,
  type State,
} from "../shared/api.ts";
import { api, tool } from "./bridge.ts";
import { useSection } from "./list.tsx";
import type { NoteJump, NoteLine } from "./notes.tsx";
import { VersionsDialog } from "./tools/history.tsx";
import "./review.css";

/** The catalogue's review commands, run by the review stream (`ReviewControl`). */
export const REVIEW_COMMANDS = new Set<DesktopCommand>([
  "next-file",
  "previous-file",
  "next-hunk",
  "previous-hunk",
  "find-diff",
  "find-next",
  "expand-diff",
  "whitespace",
  "reviewed",
  "editor",
  "versions",
]);
export interface ReviewControl {
  run(id: DesktopCommand): void;
}
/** File handles one `review-visible` request names (core's `showReviewFiles` takes 64). */
const VISIBLE_LIMIT = 64;
/** Loaded patches the window keeps; the farthest from view go first. */
const CACHE_LIMIT = 96;
/** Patches fetched at once. */
const FETCHES = 4;
type Inline =
  | { source: "local"; note: NoteView }
  | { source: "swarm"; note: NonNullable<State["swarmInline"]>[number] };
type Item = CodeViewDiffItem<Inline>;
type Loaded = { diff: string; meta: FileDiffMetadata; ms: number };
/** Where to bring the stream: a file, or a line of it once it has loaded. */
type Target = { id: string; line?: number; side?: "old" | "new"; hunk?: "first" | "last" };
type Viewer = NonNullable<ReturnType<CodeViewHandle<Inline, undefined>["getInstance"]>>;

const pathOf = (row: Row) => row.label.replace(/^\/+/, "");
function counts(row: Row) {
  const r = row.review;
  return r?.additions !== undefined ? `+${r.additions} −${r.deletions ?? 0}` : "";
}

function FilePicker({
  rows,
  notes,
  choose,
}: {
  rows: Row[];
  notes: Record<string, number> | undefined;
  choose(id: string): void;
}) {
  const byPath = useMemo(() => {
    const mapping = new Map<string, string>();
    for (const row of rows) {
      const label = pathOf(row);
      const path = mapping.has(label) ? `${label} (${mapping.size})` : label;
      mapping.set(path, row.id);
    }
    return mapping;
  }, [rows]);
  // The tree's decorations read the latest rows and note counts without rebuilding it.
  const live = useRef({ notes, rows: new Map<string, Row>() });
  live.current = { notes, rows: new Map(rows.map((row) => [row.id, row])) };
  const { model } = useFileTree({
    paths: [...byPath.keys()],
    initialExpansion: "open",
    unsafeCSS: '[data-item-section="decoration"]:has(> span) { min-width: 2.3rem; }',
    renderRowDecoration: ({ item }) => {
      const id = byPath.get(item.path);
      if (!id) return null;
      const row = live.current.rows.get(id);
      const count = live.current.notes?.[id];
      const parts = [
        row?.review?.reviewed ? "✓" : "",
        row ? counts(row) : "",
        count ? `✎ ${count}` : "",
      ];
      const text = parts.filter(Boolean).join(" ");
      if (!text) return null;
      return {
        text,
        title: count
          ? `${count} open notes`
          : row?.review?.reviewed
            ? "Reviewed"
            : "Lines added and removed",
      };
    },
  });
  // The pinned tree exposes a redraw through its labels surface.
  const signature = rows.map((row) => `${row.review?.reviewed ? 1 : 0}${counts(row)}`).join(",");
  useEffect(() => {
    model.setLabels(undefined);
  }, [model, notes, signature]);
  const selection = useFileTreeSelection(model);
  const id = byPath.get(selection[0] ?? "");
  useEffect(() => {
    if (id) choose(id);
  }, [id]); // selection only; rerenders do not replay selection
  return <FileTree model={model} className="file-tree" style={{ height: "320px" }} />;
}

/** Every file of the open review in one tree; the tree draws only the rows in view. */
function ChangedFiles({
  rows,
  total,
  count,
  notes,
  choose,
}: {
  rows: Row[];
  total: number;
  count: number;
  notes: Record<string, number> | undefined;
  choose(id: string): void;
}) {
  // A new file set builds a new tree; the same set keeps the tree and its expansion.
  const key = useMemo(() => rows.map((row) => row.id).join(","), [rows]);
  const reviewed = rows.filter((row) => row.review?.reviewed).length;
  return (
    <section className="list" aria-label="Changed files">
      <div className="section-title">
        <h2>Changed files</h2>
        <small>{count}</small>
        {reviewed > 0 && <small aria-label="Reviewed files">✓ {reviewed}</small>}
      </div>
      <FilePicker key={key} rows={rows} notes={notes} choose={choose} />
      {total > rows.length && (
        <small className="list-more">
          Showing {rows.length} of {total} files in the tree.
        </small>
      )}
    </section>
  );
}

/** A loaded file's patch as Pierre's metadata, or undefined when it cannot be rendered. */
function parse(text: string, name: string): FileDiffMetadata | undefined {
  try {
    return setLanguageOverride(getSingularPatch(text), getFiletypeFromFileName(name));
  } catch {
    return undefined;
  }
}
/** The first changed line of a hunk, as a scroll target. */
function hunkLine(meta: FileDiffMetadata, index: number) {
  const hunk = meta.hunks[index];
  if (!hunk) return undefined;
  return hunk.additionCount > 0
    ? { side: "new" as const, line: hunk.additionStart }
    : { side: "old" as const, line: hunk.deletionStart };
}
const side = (value: "old" | "new") => (value === "old" ? "deletions" : "additions");

/**
 * The open review: the file tree (marks, counts, notes) and one continuous,
 * virtualised stream of every file's diff (`CodeView`). Only the files in and
 * near view load (`review-visible`, core's `showReviewFiles`); a loaded file's
 * patch arrives in chunks by its file handle (`review-patch`). The file at the
 * top of the stream becomes the selected file, which notes, marks, the editor,
 * context and versions act on; selecting a file elsewhere (the tree, search, a
 * note, `]`/`[`) brings the stream to it.
 */
export function ReviewArea({
  state,
  layout,
  notes,
  select,
  jump,
  control,
  onError,
}: {
  state: State;
  layout: "unified" | "split";
  notes: NoteReply | undefined;
  select: (line: NoteLine, file: string) => void;
  jump: { value: NoteJump; serial: number } | undefined;
  control: RefObject<ReviewControl | undefined>;
  onError: (error: unknown) => void;
}) {
  const { rows, total } = useSection("files", state.version);
  const choose = (id: string) =>
    void api.call("file", id).catch((error: unknown) => onError(error));
  return (
    <div className="review-body">
      <ChangedFiles
        rows={rows}
        total={total}
        count={state.counts.files}
        notes={notes?.counts}
        choose={choose}
      />
      <div className="diff">
        {state.review ? (
          <ReviewStream
            key={state.review.id}
            state={state}
            review={state.review}
            rows={rows}
            layout={layout}
            notes={notes}
            select={select}
            jump={jump}
            control={control}
            onError={onError}
          />
        ) : (
          <Preview
            diff={state.diff}
            layout={layout}
            inline={notes?.inline}
            swarmInline={state.swarmInline}
            select={(line) => state.selectedFile && select(line, state.selectedFile)}
            jump={jump}
          />
        )}
      </div>
    </div>
  );
}

function ReviewStream({
  state,
  review,
  rows,
  layout,
  notes,
  select,
  jump,
  control,
  onError,
}: {
  state: State;
  review: NonNullable<State["review"]>;
  rows: Row[];
  layout: "unified" | "split";
  notes: NoteReply | undefined;
  select: (line: NoteLine, file: string) => void;
  jump: { value: NoteJump; serial: number } | undefined;
  control: RefObject<ReviewControl | undefined>;
  onError: (error: unknown) => void;
}) {
  const view = useRef<CodeViewHandle<Inline, undefined> | null>(null);
  const [loaded, setLoaded] = useState<ReadonlyMap<string, Loaded>>(() => new Map());
  const fetching = useRef(new Set<string>());
  const [visible, setVisible] = useState<readonly string[]>([]);
  const [selection, setSelection] = useState<CodeViewLineSelection | null>(null);
  const [notice, setNotice] = useState("");
  const [searching, setSearching] = useState(false);
  const [query, setQuery] = useState("");
  const [versions, setVersions] = useState(false);
  const [target, setTarget] = useState<Target>();
  const searchBox = useRef<HTMLInputElement>(null);
  const match = useRef<{ query: string; file: string; index: number }>(undefined);
  /** The file at the top of the stream, and the hunk `n`/`N` last moved to. */
  const current = useRef<string | undefined>(undefined);
  const cursor = useRef<{ id: string; hunk: number } | undefined>(undefined);
  /** A selection the stream made itself (by scrolling), which it does not follow. */
  const followed = useRef<string | undefined>(undefined);
  const byId = useMemo(() => new Map(rows.map((row, index) => [row.id, { row, index }])), [rows]);
  const rowsRef = useRef(byId);
  rowsRef.current = byId;
  const fail = useCallback((error: unknown) => onError(error), [onError]);
  const [, setPulse] = useState(0);
  /** Patch handles that could not be fetched; the row's next handle is tried instead. */
  const failed = useRef(new Set<string>());

  // Fetch the patches of the files in view (and the selected one), in chunks, a few at a time.
  const wanted = useMemo(
    () => [...new Set([...(state.selectedFile ? [state.selectedFile] : []), ...visible])],
    [state.selectedFile, visible],
  );
  const wantedRef = useRef(wanted);
  wantedRef.current = wanted;
  useEffect(() => {
    for (const id of wanted) {
      const row = byId.get(id)?.row;
      const patch = row?.review?.patch;
      if (
        !row ||
        !patch ||
        loaded.get(id)?.diff === patch.id ||
        failed.current.has(patch.id) ||
        fetching.current.has(id)
      )
        continue;
      if (fetching.current.size >= FETCHES) break;
      fetching.current.add(id);
      void (async () => {
        const start = performance.now();
        const chunks: string[] = [];
        let diff = "";
        for (let index = 0; index * CHUNK < patch.length; index++) {
          const reply = await tool("review-patch", { file: id, index });
          // A diff replaced between chunks (other options) is fetched again.
          if (diff && reply.diff !== diff) return;
          diff = reply.diff;
          chunks.push(reply.text);
          if (index * CHUNK + reply.text.length >= reply.length) break;
        }
        const meta = parse(chunks.join(""), row.label);
        if (!meta) return;
        const ms = performance.now() - start;
        setLoaded((old) => {
          const next = new Map(old);
          next.delete(id);
          next.set(id, { diff, meta, ms });
          for (const key of next.keys()) {
            if (next.size <= CACHE_LIMIT) break;
            if (!wantedRef.current.includes(key)) next.delete(key);
          }
          return next;
        });
      })()
        .catch(() => {
          // Not loaded (any more): the row's next patch handle is tried instead.
          failed.current.add(patch.id);
        })
        .finally(() => {
          fetching.current.delete(id);
          setPulse((n) => n + 1);
        });
    }
  });

  // Items: a loaded file's diff, or a collapsed header until it loads.
  const placeholders = useRef(new Map<string, FileDiffMetadata>());
  const itemCache = useRef(new Map<string, { sig: string; item: Item }>());
  const items = useMemo(() => {
    const next = new Map<string, { sig: string; item: Item }>();
    const list = rows.map((row): Item => {
      const id = row.id;
      const local = notes?.byFile?.[id] ?? [];
      const swarm = (state.swarmInline ?? []).filter((c) => c.file === row.label);
      const annotations: DiffLineAnnotation<Inline>[] = [];
      for (const note of local) {
        if (note.scope === "file")
          annotations.push({
            side: "additions",
            lineNumber: 0,
            metadata: { source: "local", note },
          });
        else if (typeof note.placement === "object")
          annotations.push({
            side: side(note.side ?? "new"),
            lineNumber: note.placement.start,
            metadata: { source: "local", note },
          });
      }
      for (const note of swarm)
        if (note.line && note.side)
          annotations.push({
            side: side(note.side),
            lineNumber: note.line,
            metadata: { source: "swarm", note },
          });
      const content = loaded.get(id);
      const sig = JSON.stringify([
        content?.diff ?? "",
        row.label,
        row.review?.reviewed,
        counts(row),
        row.review?.summary,
        annotations.map((a) => [a.side, a.lineNumber, a.metadata]),
      ]);
      const kept = itemCache.current.get(id);
      if (kept?.sig === sig) {
        next.set(id, kept);
        return kept.item;
      }
      let meta = content?.meta;
      if (!meta) {
        meta = placeholders.current.get(id);
        if (!meta) {
          meta = parseDiffFromFile(
            { name: pathOf(row), contents: "" },
            { name: pathOf(row), contents: "" },
          );
          placeholders.current.set(id, meta);
        }
      }
      const item: Item = {
        id,
        type: "diff",
        fileDiff: meta,
        annotations,
        collapsed: !content,
        version: (kept?.item.version ?? 0) + 1,
      };
      next.set(id, { sig, item });
      return item;
    });
    itemCache.current = next;
    return list;
  }, [rows, loaded, notes?.byFile, state.swarmInline]);

  /** Which files are in view: they load, and the one at the top is the selected file. */
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const sent = useRef("");
  const measure = useCallback((viewer: Viewer | undefined) => {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      if (!viewer) return;
      const known = rowsRef.current;
      const shown = viewer
        .getRenderedItems()
        .map((item) => item.id)
        .filter((id) => known.has(id))
        .sort((a, b) => known.get(a)!.index - known.get(b)!.index)
        .slice(0, VISIBLE_LIMIT);
      setVisible((old) => (old.join() === shown.join() ? old : shown));
      // The tree's neighbourhood of the stream only needs counts.
      const first = shown.length ? known.get(shown[0]!)!.index : 0;
      const list = [...known.values()].sort((a, b) => a.index - b.index);
      const counted = list
        .slice(first, first + VISIBLE_LIMIT * 2)
        .map((entry) => entry.row.id)
        .filter((id) => !shown.includes(id))
        .slice(0, VISIBLE_LIMIT);
      const key = `${shown.join()}|${counted.join()}`;
      if (key !== sent.current) {
        sent.current = key;
        void tool("review-visible", { files: shown, counts: counted }).catch(() => {});
      }
      // The file at the top of the view.
      const top = viewer.getContainerElement()?.scrollTop ?? 0;
      let at: string | undefined;
      for (const id of shown) {
        const offset = viewer.getTopForItem(id);
        if (offset !== undefined && offset <= top + 2) at = id;
      }
      at ??= shown[0];
      if (at && at !== current.current) {
        current.current = at;
        setPulse((n) => n + 1);
        if (at !== stateRef.current.selectedFile) {
          followed.current = at;
          void api.call("file", at).catch(() => {});
        }
      }
    }, 90);
  }, []);
  const stateRef = useRef(state);
  stateRef.current = state;
  useEffect(() => () => clearTimeout(timer.current), []);
  useEffect(() => {
    measure(view.current?.getInstance());
  }, [items, measure]);

  // A file selected elsewhere (the tree, a note, search) brings the stream to it.
  const selected = state.selectedFile;
  useEffect(() => {
    if (!selected) return;
    if (followed.current === selected) {
      followed.current = undefined;
      return;
    }
    if (current.current === selected) return;
    setTarget((old) => (old?.id === selected ? old : { id: selected }));
  }, [selected]);
  // Bring the stream to the target: the file now, the line once the file has loaded.
  const aimed = useRef<Target | undefined>(undefined);
  useEffect(() => {
    if (!target || !view.current) return;
    const content = loaded.get(target.id);
    const line =
      target.line !== undefined && target.side
        ? { line: target.line, side: target.side }
        : target.hunk && content
          ? hunkLine(content.meta, target.hunk === "first" ? 0 : content.meta.hunks.length - 1)
          : undefined;
    const wantsLine = target.line !== undefined || target.hunk !== undefined;
    current.current = target.id;
    if (wantsLine && !content) {
      if (aimed.current !== target) {
        aimed.current = target;
        view.current.scrollTo({ type: "item", id: target.id, align: "start" });
      }
      return;
    }
    if (line) {
      view.current.scrollTo({
        type: "line",
        id: target.id,
        lineNumber: line.line,
        side: side(line.side),
        align: target.hunk ? "start" : "center",
      });
      if (target.hunk && content)
        cursor.current = {
          id: target.id,
          hunk: target.hunk === "first" ? 0 : content.meta.hunks.length - 1,
        };
    } else view.current.scrollTo({ type: "item", id: target.id, align: "start" });
    aimed.current = undefined;
    setTarget(undefined);
  }, [target, loaded]);

  // A note jump: the note's file is selected in main; its line shows once loaded.
  const applied = useRef(0);
  useEffect(() => {
    if (!jump || jump.serial === applied.current) return;
    applied.current = jump.serial;
    const value = jump.value;
    if (value.placement === "outdated") return setNotice("This note is outdated");
    if (!value.file) return;
    if (typeof value.placement === "object" && value.side)
      setTarget({ id: value.file, line: value.placement.start, side: value.side });
    else setTarget({ id: value.file });
  }, [jump]);

  /** The file commands act on: the one at the top of the stream, else the selected one. */
  const here = () => current.current ?? state.selectedFile ?? rows[0]?.id;
  const ordered = rows.map((row) => row.id);
  const actions = {
    file(delta: number) {
      const at = ordered.indexOf(here() ?? "");
      const id = ordered[Math.max(0, Math.min(ordered.length - 1, at + delta))];
      if (!id) return;
      followed.current = id;
      cursor.current = { id, hunk: -1 };
      setTarget({ id, hunk: "first" });
      void api.call("file", id).catch(fail);
    },
    hunk(delta: 1 | -1) {
      const from = here();
      if (!from) return;
      let at = ordered.indexOf(from);
      let hunk =
        cursor.current?.id === from
          ? cursor.current.hunk
          : delta > 0
            ? -1
            : Number.MAX_SAFE_INTEGER;
      // Within the file, then on to the next (or previous) file that has hunks.
      for (let steps = 0; steps <= ordered.length && at >= 0 && at < ordered.length; steps++) {
        const id = ordered[at]!;
        const content = loaded.get(id);
        if (!content) {
          if (id !== from) {
            followed.current = id;
            setTarget({ id, hunk: delta > 0 ? "first" : "last" });
            void api.call("file", id).catch(fail);
            return;
          }
        } else {
          const count = content.meta.hunks.length;
          const next = Math.min(hunk, count) + delta;
          if (next >= 0 && next < count) {
            cursor.current = { id, hunk: next };
            const line = hunkLine(content.meta, next)!;
            if (id !== state.selectedFile) {
              followed.current = id;
              void api.call("file", id).catch(fail);
            }
            current.current = id;
            view.current?.scrollTo({
              type: "line",
              id,
              lineNumber: line.line,
              side: side(line.side),
              align: "start",
            });
            setPulse((n) => n + 1);
            return;
          }
        }
        at += delta;
        hunk = delta > 0 ? -1 : Number.MAX_SAFE_INTEGER;
      }
      setNotice(delta > 0 ? "No later hunk" : "No earlier hunk");
    },
    search(fresh: boolean) {
      const text = (fresh ? query : (match.current?.query ?? query)).trim();
      if (!text) {
        setSearching(true);
        return;
      }
      const from =
        !fresh && match.current?.query === text
          ? { file: match.current.file, index: match.current.index }
          : here()
            ? { file: here()! }
            : {};
      setNotice(`Searching for ${text}…`);
      void tool("review-search", { query: text, ...from }).then(
        ({ match: found }) => {
          if (!found) {
            match.current = undefined;
            setNotice(`No diff lines match ${text}`);
            return;
          }
          match.current = { query: text, file: found.file, index: found.index };
          setNotice(`Match in ${found.path} line ${found.line}: ${found.text}`);
          followed.current = found.file;
          setTarget({ id: found.file, line: found.line, side: found.side });
        },
        (error: unknown) => {
          setNotice("");
          fail(error);
        },
      );
    },
    options(input: { expand?: boolean; ignore?: boolean }) {
      void tool("review-options", input).then(
        ({ context, ignore }) =>
          setNotice(
            `Context ${context === "file" ? "whole file" : context} · ${ignore ? "ignoring" : "showing"} whitespace changes`,
          ),
        fail,
      );
    },
    mark() {
      const id = here();
      if (id)
        void tool("review-mark", { file: id }).then(
          ({ reviewed }) =>
            setNotice(
              `${byId.get(id)?.row.label ?? "File"} ${reviewed ? "marked" : "no longer marked"} reviewed`,
            ),
          fail,
        );
    },
    editor() {
      const id = here();
      if (!id) return;
      // The selected new-side line, else the file's first changed line, else line 1.
      const range = selection?.id === id ? selection.range : undefined;
      const first = loaded.get(id) && hunkLine(loaded.get(id)!.meta, 0);
      const line =
        range && range.side === "additions"
          ? Math.min(range.start, range.end)
          : first?.side === "new"
            ? first.line
            : 1;
      void tool("review-editor", { file: id, line }).then(
        () => setNotice(`Opened ${byId.get(id)?.row.label ?? "the file"} at line ${line}`),
        fail,
      );
    },
    async versions() {
      const id = here();
      if (!id) return;
      if (id !== state.selectedFile) await api.call("file", id).catch(fail);
      setVersions(true);
    },
  };
  const latest = useRef(actions);
  latest.current = actions;
  useEffect(() => {
    control.current = {
      run(id) {
        const a = latest.current;
        if (id === "next-file") a.file(1);
        else if (id === "previous-file") a.file(-1);
        else if (id === "next-hunk") a.hunk(1);
        else if (id === "previous-hunk") a.hunk(-1);
        else if (id === "find-diff") {
          setSearching(true);
          requestAnimationFrame(() => searchBox.current?.select());
        } else if (id === "find-next") a.search(false);
        else if (id === "expand-diff") a.options({ expand: true });
        else if (id === "whitespace") a.options({ ignore: !stateRef.current.review?.ignore });
        else if (id === "reviewed") a.mark();
        else if (id === "editor") a.editor();
        else if (id === "versions") void a.versions();
      },
    };
    return () => {
      control.current = undefined;
    };
  }, [control]);

  const choose = (next: CodeViewLineSelection | null) => {
    setSelection(next);
    const range: SelectedLineRange | undefined = next?.range;
    if (!next || !range?.side || (range.endSide && range.endSide !== range.side)) return;
    const line: NoteLine = {
      side: range.side === "deletions" ? "old" : "new",
      start: Math.min(range.start, range.end),
      end: Math.max(range.start, range.end),
    };
    // Notes act on the selected file: select it first, then hand over the line.
    current.current = next.id;
    if (next.id !== state.selectedFile) {
      followed.current = next.id;
      void api.call("file", next.id).then(() => select(line, next.id), fail);
    } else select(line, next.id);
  };

  const top = byId.get(here() ?? "")?.row;
  const firstMs = loaded.get(state.selectedFile ?? "")?.ms ?? [...loaded.values()][0]?.ms;
  if (!rows.length) return <div className="empty">This review has no files.</div>;
  return (
    <div
      data-testid="real-diff"
      data-ipc-ms={firstMs?.toFixed(3) ?? ""}
      data-current-file={top?.label ?? ""}
      data-current-hunk={cursor.current?.id === here() ? String(cursor.current?.hunk ?? "") : ""}
      data-current-hunks={loaded.get(here() ?? "")?.meta.hunks.length ?? ""}
      data-loaded={loaded.size}
      className="patch-view review-stream"
    >
      <div className="review-bar" role="toolbar" aria-label="Review">
        <span className="review-look">
          {rows.length} files · {layout} · context{" "}
          {review.context === "file" ? "whole file" : review.context} ·{" "}
          {review.ignore ? "ignore whitespace" : "exact whitespace"}
        </span>
        {top && (
          <span className="review-path" aria-label="Current file">
            {top.label} {top.review?.labels}
            {top.review?.movedFrom && <small> · Moved from {top.review.movedFrom}</small>}
          </span>
        )}
        <span className="review-actions">
          <button onClick={() => actions.mark()} disabled={!top}>
            {top?.review?.reviewed ? "Mark not reviewed" : "Mark reviewed"}
          </button>
          <button onClick={() => actions.options({ expand: true })}>More context</button>
          <button
            aria-pressed={review.ignore}
            onClick={() => actions.options({ ignore: !review.ignore })}
          >
            Ignore whitespace
          </button>
          <button onClick={() => actions.editor()} disabled={!top || review.revisions}>
            Open line in editor
          </button>
          <button onClick={() => void actions.versions()} disabled={!top}>
            Compare revisions
          </button>
          <button aria-expanded={searching} onClick={() => setSearching((open) => !open)}>
            Search diffs
          </button>
        </span>
        {searching && (
          <form
            className="review-search"
            role="search"
            onSubmit={(event) => {
              event.preventDefault();
              actions.search(match.current?.query !== query.trim());
            }}
          >
            <input
              ref={searchBox}
              autoFocus
              type="search"
              aria-label="Search review diffs"
              placeholder="Text to find (Enter, then F3 for the next match)"
              maxLength={256}
              value={query}
              onChange={(event) => setQuery(event.target.value.replace(/[\r\n]/g, ""))}
              onKeyDown={(event) => {
                if (event.key === "Escape") setSearching(false);
              }}
            />
            <button type="submit">Find</button>
            <button type="button" onClick={() => actions.search(false)}>
              Find next
            </button>
          </form>
        )}
        {notice && (
          <small className="review-notice" role="status">
            {notice}
          </small>
        )}
      </div>
      <CodeView<Inline, undefined>
        ref={view}
        className="patch-scroll"
        items={items}
        selectedLines={selection}
        onSelectedLinesChange={choose}
        onScroll={(_top, viewer) => measure(viewer)}
        options={{
          diffStyle: layout,
          preferredHighlighter: "shiki-js",
          lineDiffType: "word",
          enableLineSelection: true,
          stickyHeaders: true,
        }}
        renderHeaderMetadata={(item) => {
          const row = byId.get(item.id)?.row;
          if (!row) return null;
          return (
            <span className="review-file-meta" data-file={row.label}>
              {row.review?.reviewed && <span aria-label="Reviewed">✓ reviewed</span>}
              <span>{row.review?.labels}</span>
              {counts(row) && <span>{counts(row)}</span>}
              {row.review?.movedFrom && <span>moved from {row.review.movedFrom}</span>}
              {row.review?.summary && <span>{row.review.summary}</span>}
              {item.collapsed && !row.review?.summary && <span>Loading…</span>}
            </span>
          );
        }}
        renderAnnotation={(...[annotation]) =>
          annotation.metadata?.source === "swarm" ? (
            <div className="annotation-inline" data-testid="inline-swarm-note">
              {annotation.metadata.note.user}: {annotation.metadata.note.body}
            </div>
          ) : annotation.metadata ? (
            <div className="annotation-inline" data-testid="inline-note">
              {annotation.metadata.note.resolved ? "Resolved · " : ""}
              {annotation.metadata.note.kind}: {annotation.metadata.note.messages[0]?.text}
            </div>
          ) : null
        }
      />
      {versions && (
        <VersionsDialog
          call={tool}
          close={() => setVersions(false)}
          onError={(error) => {
            setVersions(false);
            fail(error);
          }}
        />
      )}
    </div>
  );
}

/** One diff (no review session): the selected diff fetched by chunks. */
export function Preview({
  diff,
  layout,
  inline,
  swarmInline,
  select,
  jump,
}: {
  diff: State["diff"];
  layout: "unified" | "split";
  inline: NoteView[] | undefined;
  swarmInline: State["swarmInline"];
  select: (line: NoteLine) => void;
  jump: { value: NoteJump; serial: number } | undefined;
}) {
  const id = diff?.id,
    length = diff?.length;
  const [loaded, setLoaded] = useState<{ id: string; text: string; ms: number }>();
  useEffect(() => {
    let current = true;
    if (id && length)
      void (async () => {
        const start = performance.now();
        const chunks: string[] = [];
        for (let index = 0; index * CHUNK < length && current; index++)
          chunks.push(await api.call("chunk", id, index));
        if (current) setLoaded({ id, text: chunks.join(""), ms: performance.now() - start });
      })().catch(() => {
        if (current) setLoaded(undefined);
      });
    return () => {
      current = false;
    };
  }, [id, length]);
  const metadata = useMemo(() => {
    if (!diff || !loaded || loaded.id !== diff.id) return undefined;
    return parse(loaded.text, diff.name);
  }, [loaded, diff?.id, diff?.name]);
  const annotations = useMemo((): DiffLineAnnotation<Inline>[] => {
    const items: DiffLineAnnotation<Inline>[] = [];
    for (const note of inline ?? []) {
      if (note.scope === "file")
        items.push({ side: "additions", lineNumber: 0, metadata: { source: "local", note } });
      else if (typeof note.placement === "object")
        items.push({
          side: side(note.side ?? "new"),
          lineNumber: note.placement.start,
          metadata: { source: "local", note },
        });
    }
    for (const note of swarmInline ?? [])
      if (note.line && note.side)
        items.push({
          side: side(note.side),
          lineNumber: note.line,
          metadata: { source: "swarm", note },
        });
    return items;
  }, [inline, swarmInline]);
  const selectedRange = (range: SelectedLineRange | null) => {
    if (!range || !range.side || (range.endSide && range.endSide !== range.side)) return;
    select({
      side: range.side === "deletions" ? "old" : "new",
      start: Math.min(range.start, range.end),
      end: Math.max(range.start, range.end),
    });
  };
  const applied = useRef(0);
  const target = jump?.value.placement;
  function postRender(node: HTMLElement, instance: unknown) {
    if (
      !jump ||
      diff?.id !== jump.value.diffId ||
      jump.serial === applied.current ||
      typeof target !== "object"
    )
      return;
    const preview = instance as {
      getLinePosition?: (line: number, side: string) => { top: number } | undefined;
    };
    const at = preview.getLinePosition?.(target.start, side(jump.value.side ?? "new"));
    const host = node.closest(".patch-scroll");
    if (at && host instanceof HTMLElement) {
      applied.current = jump.serial;
      host.scrollTop = Math.max(0, at.top - host.clientHeight / 4);
    }
  }
  if (!diff) return <div className="empty">Select a changelist to review its files.</div>;
  if (!diff.length)
    return <div className="empty">{diff.summary || "No text changes to display."}</div>;
  if (!loaded || loaded.id !== id) return <div className="empty">Loading preview…</div>;
  if (!metadata) return <div className="empty">Preview could not be rendered.</div>;
  return (
    <div data-testid="real-diff" data-ipc-ms={loaded.ms.toFixed(3)} className="patch-view">
      <Virtualizer key={id} className="patch-scroll">
        <FileDiff
          fileDiff={metadata}
          options={{
            diffStyle: layout,
            preferredHighlighter: "shiki-js",
            lineDiffType: "word",
            enableLineSelection: true,
            onLineSelected: selectedRange,
            onPostRender: postRender,
          }}
          lineAnnotations={annotations}
          renderAnnotation={({ metadata }) =>
            metadata?.source === "swarm" ? (
              <div className="annotation-inline" data-testid="inline-swarm-note">
                {metadata.note.user}: {metadata.note.body}
              </div>
            ) : metadata ? (
              <div className="annotation-inline" data-testid="inline-note">
                {metadata.note.resolved ? "Resolved · " : ""}
                {metadata.note.kind}: {metadata.note.messages[0]?.text}
              </div>
            ) : null
          }
        />
      </Virtualizer>
    </div>
  );
}
