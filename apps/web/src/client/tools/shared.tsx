import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  PAGE,
  type ChangeScope,
  type ImagePair,
  type PlanSummary,
  type ResolveChoice,
  type Row,
  type RowPage,
  type ToolAction,
  type ToolInput,
  type ToolOutput,
  type UnchangedChoice,
} from "../../shared/api.ts";
import type { ToolCall } from "../bridge.ts";
import { isStale, superseded, tickets } from "../requests.ts";

/** Tool requests that answer with a page of rows. */
type ListAction =
  | "streams"
  | "changes"
  | "opened"
  | "browse"
  | "candidates"
  | "resolve"
  | "history";
export type Query = {
  [A in ListAction]: { action: A; data: Omit<ToolInput<A>, "offset"> };
}[ListAction];
/** A page with what some lists add: whether more shelves exist, the listed folder's own handle. */
type ListPage = RowPage & { more?: boolean; max?: number; here?: string };
type Listing = { query: Query; reply: ListPage; offset: number };
/** The per-file result of an applied plan, paged like any list. */
type Result = { id: string; reply: ToolOutput<"report">; offset: number };
/** Handles the renderer sends in one list field at most (`boundedTool`). */
export const SELECTION_LIMIT = 96;
export const empty: Row[] = [];
export const dragType = "application/x-rip4-opened";
export const TABS = ["Workspace", "Changes", "Files", "History"];

export function Page({
  reply,
  offset,
  load,
  children,
}: {
  reply?: RowPage | undefined;
  offset: number;
  load(offset: number): void;
  children(row: Row): ReactNode;
}) {
  const rows = reply?.rows ?? empty;
  const total = reply?.total ?? rows.length;
  return (
    <>
      <ul className="tool-rows">
        {rows.map((row) => (
          <li key={row.id}>{children(row)}</li>
        ))}
      </ul>
      {(offset > 0 || offset + rows.length < total) && (
        <nav className="tool-pagination" aria-label="Results pagination">
          <button disabled={!offset} onClick={() => load(Math.max(0, offset - PAGE))}>
            Previous page
          </button>
          <span>
            {offset + 1}–{offset + rows.length} of {total}
          </span>
          <button disabled={offset + rows.length >= total} onClick={() => load(offset + PAGE)}>
            Next page
          </button>
        </nav>
      )}
    </>
  );
}

export function Pick({
  rows,
  value,
  set,
  label,
}: {
  rows: Row[];
  value: string;
  set(id: string): void;
  label: string;
}) {
  return (
    <label>
      {label}
      <select value={value} onChange={(e) => set(e.target.value)}>
        <option value="">Choose…</option>
        {rows.map((row) => (
          <option value={row.id} key={row.id}>
            {row.label}
          </option>
        ))}
      </select>
    </label>
  );
}
export function RowText({ row }: { row: Row }) {
  return (
    <>
      <span>{row.label}</span>
      {row.detail && <small>{row.detail}</small>}
    </>
  );
}

type PlanAction =
  | "workspace-plan"
  | "sync-plan"
  | "change-plan"
  | "file-plan"
  | "scan-plan"
  | "submit-plan"
  | "resolve-plan"
  | "sync-resolve-plan";

/**
 * The tool panel's state and request helpers, shared by every tab and the plan
 * dialog. Tabs render from it; only this hook talks to the tool channel.
 */
export function useTools(call: ToolCall, onError: (error: Error) => void, revision: number) {
  const [tab, setTab] = useState("Workspace");
  const [display, setDisplay] = useState<Listing>();
  const [aux, setAux] = useState<Listing>();
  const [pending, setPending] = useState<PlanSummary>();
  const [preview, setPreview] = useState<RowPage>();
  const [previewOffset, setPreviewOffset] = useState(0);
  const [reviewed, setReviewed] = useState(false);
  const [reviewOpened, setReviewOpened] = useState(false);
  const [reviewVisible, setReviewVisible] = useState(false);
  const [stream, setStream] = useState<Row>();
  const [selected, select] = useState("");
  const [checked, setChecked] = useState<string[]>([]);
  const [target, setTarget] = useState("");
  const [before, setBefore] = useState("");
  const [after, setAfter] = useState("");
  const [scope, setScope] = useState<ChangeScope>("workspace");
  const [view, setView] = useState<ToolInput<"browse">["view"]>("workspace");
  const [mode, setMode] = useState<ToolInput<"sync-plan">["mode"]>("normal");
  const [shelf, setShelf] = useState(false);
  const [root, setRoot] = useState<Row>();
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [notice, setNotice] = useState("");
  const [image, setImage] = useState<{ image: ImagePair; limits: string }>();
  const [busyCount, setBusy] = useState(0);
  const busy = busyCount > 0;
  const [rename, setRename] = useState("");
  const [fileType, setFileType] = useState("");
  const [resolveMode, setResolveMode] = useState<ResolveChoice>("safe");
  const [submitOption, setSubmitOption] = useState<UnchangedChoice>("submit");
  const [reopen, setReopen] = useState(false);
  const [form, setForm] = useState<"create" | "edit">("edit");
  const [folders, setFolders] = useState<Row[]>([]);
  const [result, setResult] = useState<Result>();
  const [header, setHeader] = useState("");
  const [altRoots, setAltRoots] = useState<Row[]>([]);
  const [revisionText, setRevisionText] = useState("");
  const [shelfFilter, setShelfFilter] = useState("");
  const [shelfQuery, setShelfQuery] = useState<{ filter: string; max: number }>({
    filter: "",
    max: 0,
  });
  const [picks, setPicks] = useState<string[]>([]);
  const [allFiles, setAllFiles] = useState(false);
  const [nameFilter, setNameFilter] = useState("");
  const [moveSource, setMoveSource] = useState<Row>();
  const [allCandidates, setAllCandidates] = useState(false);
  const [changeType, setChangeType] = useState("");
  /** A plan being applied: it stays on screen through its own write's refresh. */
  const [applying, setApplying] = useState(false);
  const applyingRef = useRef(false);
  const generation = useRef(0);
  /** Only the newest list request for the main view is shown (typing in a filter). */
  const shown = useRef(tickets());
  const callRef = useRef(call);
  const errorRef = useRef(onError);
  callRef.current = call;
  errorRef.current = onError;

  const run = <A extends ToolAction>(
    action: A,
    data: ToolInput<A>,
    done?: (result: ToolOutput<A>) => void,
    blocking = true,
  ) => {
    const token = generation.current;
    if (blocking) setBusy((n) => n + 1);
    void callRef
      .current(action, data)
      .then((result) => {
        if (token !== generation.current) return;
        if ("notice" in result && typeof result.notice === "string") setNotice(result.notice);
        done?.(result);
      })
      .catch((error: unknown) => {
        if (token !== generation.current) return;
        // Superseded by a refresh (often of the user's own write): the view reloads.
        if (superseded(action, error)) return;
        if (action === "scan" && isStale(error)) {
          setNotice("The workspace changed during the scan. Scan again.");
          return;
        }
        errorRef.current(error instanceof Error ? error : new Error(String(error)));
      })
      .finally(() => {
        // A count, so a request started from another's reply keeps the panel busy.
        if (blocking) setBusy((n) => n - 1);
      });
  };
  /**
   * A page of rows for the main view or the subordinate one. `blocking: false`
   * keeps the panel's controls usable (a filter typed into must keep its focus).
   */
  const load = (query: Query, offset = 0, subordinate = false, blocking = true) => {
    const ticket = subordinate ? 0 : shown.current.take();
    run(
      query.action,
      { ...query.data, offset } as ToolInput<ListAction>,
      (reply) => {
        if (subordinate) setAux({ query, reply, offset });
        else if (shown.current.newest(ticket)) setDisplay({ query, reply, offset });
      },
      blocking,
    );
  };
  const loadWorkspace = () =>
    run("workspace-info", {}, (reply) => {
      setDraft({ ...reply.fields });
      setAltRoots(reply.altRoots ?? []);
      setHeader(reply.header ?? "");
    });
  /** The changes list as the scope and the applied shelf filter ask for it. */
  const changesQuery = (): Query => ({
    action: "changes",
    data: {
      scope,
      ...(scope === "shared" && shelfQuery.filter ? { filter: shelfQuery.filter } : {}),
      ...(scope === "shared" && shelfQuery.max ? { max: shelfQuery.max } : {}),
    },
  });
  const resetSelection = () => {
    select("");
    setChecked([]);
    setTarget("");
    setBefore("");
    setAfter("");
    setAux(undefined);
    setFolders([]);
    setImage(undefined);
    setPicks([]);
    setAllFiles(false);
    setAllCandidates(false);
    setMoveSource(undefined);
  };
  useEffect(() => {
    generation.current++;
    setDisplay(undefined);
    resetSelection();
    // A plan being applied stays: its own write's refresh moves the revision on.
    if (!applyingRef.current) {
      setPending(undefined);
      setPreview(undefined);
    }
    setRoot(undefined);
    setStream(undefined);
    setForm("edit");
    setNotice("");
    setNameFilter("");
    if (tab === "Workspace") loadWorkspace();
    else
      load(
        tab === "Changes"
          ? changesQuery()
          : tab === "Files"
            ? { action: "browse", data: { view } }
            : { action: "history", data: {} },
      );
    return () => {
      generation.current++;
    };
  }, [tab, revision, scope, view, shelfQuery]);
  const prepare = <A extends PlanAction>(action: A, data: ToolInput<A>) => {
    setReviewed(false);
    setReviewOpened(false);
    setReviewVisible(false);
    run(action, data, (reply) => {
      const { plan } = reply as ToolOutput<PlanAction>;
      setPending(plan);
      setPreview(undefined);
      setPreviewOffset(0);
      if (plan.count) run("preview", { id: plan.id, offset: 0 }, setPreview, false);
    });
  };
  // Not tied to the tab's generation: the write it reports moves the tab on.
  const report = (id: string, offset = 0) =>
    callRef.current("report", { id, offset }).then(
      (reply): Result => ({ id, reply, offset }),
      (error: unknown) => {
        errorRef.current(error instanceof Error ? error : new Error(String(error)));
        return undefined;
      },
    );
  const showResult = (id: string, offset = 0) =>
    void report(id, offset).then((shown) => shown && setResult(shown));
  const apply = () => {
    if (!pending || applyingRef.current) return;
    setResult(undefined);
    const token = generation.current;
    setBusy((n) => n + 1);
    applyingRef.current = true;
    setApplying(true);
    const done = () => {
      applyingRef.current = false;
      setApplying(false);
    };
    // The write's own refresh can move the tab on before the reply lands; the
    // plan stays on screen until then, the per-file result is shown either way,
    // and the reload is only for the same view.
    void callRef
      .current("apply", { id: pending.id })
      .then(async (reply) => {
        // The result arrives with the plan's end, so what follows a plan (the
        // submit result view) never sees the plan gone without its result.
        const shown = reply.report ? await report(reply.report) : undefined;
        done();
        setPending(undefined);
        if (shown) setResult(shown);
        if (token !== generation.current) return;
        setNotice(reply.notice);
        resetSelection();
        if (display) load(display.query, display.offset);
        else if (tab === "Workspace") loadWorkspace();
      })
      // A failed write is always reported, whatever the tab shows by then.
      .catch((error: unknown) => {
        done();
        errorRef.current(error instanceof Error ? error : new Error(String(error)));
      })
      .finally(() => setBusy((n) => n - 1));
  };
  const page = (reply: typeof display, subordinate: boolean, child: (row: Row) => ReactNode) =>
    reply ? (
      <Page
        reply={reply.reply}
        offset={reply.offset}
        load={(offset) => load(reply.query, offset, subordinate)}
      >
        {child}
      </Page>
    ) : null;
  const toggle = (id: string) =>
    setChecked((cur) =>
      cur.includes(id)
        ? cur.filter((item) => item !== id)
        : cur.length < SELECTION_LIMIT
          ? [...cur, id]
          : cur,
    );
  const togglePick = (id: string) =>
    setPicks((cur) =>
      cur.includes(id)
        ? cur.filter((item) => item !== id)
        : cur.length < SELECTION_LIMIT
          ? [...cur, id]
          : cur,
    );

  return {
    tab,
    setTab,
    display,
    aux,
    setAux,
    pending,
    setPending,
    applying,
    preview,
    setPreview,
    previewOffset,
    setPreviewOffset,
    reviewed,
    setReviewed,
    reviewOpened,
    setReviewOpened,
    reviewVisible,
    setReviewVisible,
    stream,
    setStream,
    selected,
    select,
    checked,
    setChecked,
    target,
    setTarget,
    before,
    setBefore,
    after,
    setAfter,
    scope,
    setScope,
    view,
    setView,
    mode,
    setMode,
    shelf,
    setShelf,
    root,
    setRoot,
    draft,
    setDraft,
    notice,
    setNotice,
    image,
    setImage,
    busy,
    rename,
    setRename,
    fileType,
    setFileType,
    resolveMode,
    setResolveMode,
    submitOption,
    setSubmitOption,
    reopen,
    setReopen,
    form,
    setForm,
    folders,
    setFolders,
    result,
    setResult,
    showResult,
    header,
    altRoots,
    setAltRoots,
    revisionText,
    setRevisionText,
    shelfFilter,
    setShelfFilter,
    shelfQuery,
    setShelfQuery,
    changesQuery,
    picks,
    setPicks,
    togglePick,
    allFiles,
    setAllFiles,
    nameFilter,
    setNameFilter,
    moveSource,
    setMoveSource,
    allCandidates,
    setAllCandidates,
    changeType,
    setChangeType,
    run,
    load,
    loadWorkspace,
    prepare,
    apply,
    page,
    toggle,
  };
}
export type Tools = ReturnType<typeof useTools>;
