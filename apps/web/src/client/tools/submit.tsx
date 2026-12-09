import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import type {
  ResolveChoice,
  ResolvePage,
  SubmitFiles,
  ToolAction,
  ToolInput,
  ToolOutput,
  UnchangedChoice,
} from "../../shared/api.ts";
import type { ToolCall } from "../bridge.ts";
import { Toolbar } from "../ui.tsx";
import { isStale, superseded } from "../requests.ts";
import { Page, RowText, SELECTION_LIMIT, type Tools } from "./shared.tsx";

/** The title main gives the "sync these files, then preview resolves" plan. */
const SYNC_TITLE = "Sync files needing resolve";
type Report = { id: string; reply: ToolOutput<"report">; offset: number };
type View = "submit" | "resolve" | "result" | undefined;

/**
 * The submit, resolve and submit-result views and what moves between them.
 * Main holds the inventory, its selection and the pending change (by a
 * `target` that survives a write's refresh); every step here is a request
 * for a fresh preview, and every write goes through the plan dialog.
 */
function useSubmitFlow(
  t: Tools,
  revision: number,
  call: ToolCall,
  onError: (error: Error) => void,
) {
  const [view, showView] = useState<View>();
  /** The view as last set, for effects that run in the same commit as the change. */
  const viewRef = useRef<View>(undefined);
  const setView = (next: View) => {
    viewRef.current = next;
    showView(next);
  };
  const [loading, setLoading] = useState(0);
  /**
   * The flow's own reads, not tied to the tab's generation: a write's refresh
   * must not drop the resolves it leads to. Only the latest reply is shown.
   */
  const latest = useRef(0);
  const callRef = useRef(call);
  callRef.current = call;
  const request = <A extends ToolAction>(
    action: A,
    data: ToolInput<A>,
    done: (reply: ToolOutput<A>) => void,
    /** A reload after a refresh: superseded, it is dropped (the next refresh reloads again). */
    reload = false,
  ) => {
    const serial = ++latest.current;
    setLoading((n) => n + 1);
    void callRef
      .current(action, data)
      .then(
        (reply) => {
          if (serial === latest.current) done(reply);
        },
        (error: unknown) => {
          if (serial !== latest.current || (reload && isStale(error)) || superseded(action, error))
            return;
          onError(error instanceof Error ? error : new Error(String(error)));
        },
      )
      .finally(() => setLoading((n) => n - 1));
  };
  const [files, setFiles] = useState<SubmitFiles>();
  const [description, setDescription] = useState("");
  const [resolves, setResolves] = useState<ResolvePage>();
  const [ticked, setTicked] = useState<string[]>([]);
  const [last, setLast] = useState<Report>();
  /** Open the resolves of this target once its sync plan has reported. */
  const afterSync = useRef<string | undefined>(undefined);

  const openSubmit = (
    input: { change: string; shelf: boolean } | { target: string },
    keep = false,
  ) =>
    request(
      "submit-inventory",
      input,
      (reply) => {
        setFiles(reply);
        // A reload after a refresh keeps what the user typed, and the view shown by then.
        if (keep) return;
        setDescription(reply.description);
        setView("submit");
      },
      keep,
    );
  const submitPage = (data: { toggle?: string; all?: boolean; offset?: number }) => {
    if (files)
      request(
        "submit-files",
        { inventory: files.inventory, offset: data.offset ?? files.offset, ...data },
        setFiles,
      );
  };
  const openResolve = (
    input: { change: string } | { target: string },
    offset = 0,
    reload = false,
  ) =>
    request(
      "resolve",
      { ...input, offset },
      (reply) => {
        setResolves(reply);
        if (!reload) setView("resolve");
      },
      reload,
    );
  const reloadResolve = (offset = resolves?.offset ?? 0, reload = false) => {
    if (resolves) openResolve({ target: resolves.target }, offset, reload);
  };

  // A submit's report is its result view; a sync-for-resolve's report leads to the resolves.
  useEffect(() => {
    const result = t.result;
    if (!result) return;
    if (result.reply.submit) {
      setLast(result);
      setView("result");
    } else if (result.reply.title === SYNC_TITLE && afterSync.current) {
      const target = afterSync.current;
      afterSync.current = undefined;
      setTicked([]);
      openResolve({ target });
    }
  }, [t.result]);
  // A write's refresh retires row handles: reload the open view by its target,
  // once the plan that caused it is no longer pending. The view is read from the
  // ref: a submit's result arrives with its plan's end, and the result effect
  // above has just moved on to it, so the submitted change is not read again.
  const seen = useRef(revision);
  useEffect(() => {
    if (t.pending || seen.current === revision) return;
    seen.current = revision;
    const shown = viewRef.current;
    if (shown === "submit" && files) openSubmit({ target: files.target }, true);
    else if (shown === "resolve" && resolves) {
      setTicked([]);
      reloadResolve(resolves.offset, true);
    }
  }, [revision, t.pending]);

  return {
    view,
    setView,
    loading: loading > 0,
    files,
    submitPage,
    description,
    setDescription,
    resolves,
    ticked,
    setTicked,
    last,
    openSubmit,
    openResolve,
    reloadResolve,
    afterSync,
    close() {
      setView(undefined);
      afterSync.current = undefined;
    },
  };
}
type Flow = ReturnType<typeof useSubmitFlow>;
const FlowContext = createContext<Flow | undefined>(undefined);

/** Holds the submit flow for the whole tool panel, whichever tab is shown. */
export function SubmitFlow({
  t,
  revision,
  call,
  onError,
  children,
}: {
  t: Tools;
  revision: number;
  call: ToolCall;
  onError(error: Error): void;
  children: ReactNode;
}) {
  const flow = useSubmitFlow(t, revision, call, onError);
  return <FlowContext.Provider value={flow}>{children}</FlowContext.Provider>;
}
const useFlow = () => useContext(FlowContext)!;

/** In the Changes tab: submit or resolve the selected changelist. */
export function SubmitSection({ t }: { t: Tools }) {
  const flow = useFlow();
  const { selected, shelf, scope } = t;
  return (
    <Toolbar>
      <button
        disabled={!selected || scope === "shared"}
        onClick={() => {
          // The submit view lists the inventory; the opened-file list steps aside.
          t.setAux(undefined);
          flow.openSubmit({ change: selected, shelf });
        }}
      >
        Submit changelist
      </button>
      <button
        disabled={!selected || scope === "shared"}
        onClick={() => {
          t.setChecked([]);
          t.setAux(undefined);
          flow.setTicked([]);
          flow.openResolve({ change: selected });
        }}
      >
        List unresolved files
      </button>
    </Toolbar>
  );
}

/** The submit, resolve or result view, above the tab it was opened from. */
export function SubmitViews({ t }: { t: Tools }) {
  const flow = useFlow();
  const shown =
    flow.view === "submit" && flow.files ? (
      <SubmitView t={t} flow={flow} />
    ) : flow.view === "resolve" && flow.resolves ? (
      <ResolveView t={t} flow={flow} />
    ) : flow.view === "result" && flow.last ? (
      <ResultView t={t} flow={flow} />
    ) : null;
  return shown ? (
    <fieldset className="tool-body" disabled={flow.loading} aria-busy={flow.loading}>
      {shown}
    </fieldset>
  ) : null;
}

function SubmitView({ t, flow }: { t: Tools; flow: Flow }) {
  const files = flow.files!;
  const { submitOption, reopen } = t;
  return (
    <section className="tool-submit" aria-label="Submit changelist">
      <h3>
        Submit {files.change === "default" ? "the default changelist" : `change ${files.change}`}
        {files.shelf ? " (shelf)" : ""}
      </h3>
      <p role="status">
        {files.selected} of {files.total} files selected
      </p>
      {files.shelf ? (
        <p>The complete shelf is submitted with its saved description and no client options.</p>
      ) : (
        <Toolbar>
          <button onClick={() => flow.submitPage({ all: true })}>Select all files</button>
          <button onClick={() => flow.submitPage({ all: false })}>Clear selection</button>
        </Toolbar>
      )}
      <Page reply={files} offset={files.offset} load={(offset) => flow.submitPage({ offset })}>
        {(row) => (
          <label>
            <input
              type="checkbox"
              checked={files.checked.includes(row.id)}
              disabled={files.shelf}
              onChange={() => flow.submitPage({ toggle: row.id })}
            />
            <RowText row={row} />
          </label>
        )}
      </Page>
      {!files.shelf && (
        <>
          <label>
            Submit description
            <textarea
              value={flow.description}
              maxLength={4096}
              onChange={(e) => flow.setDescription(e.target.value)}
            />
          </label>
          <label>
            Submit policy
            <select
              value={submitOption}
              onChange={(e) => t.setSubmitOption(e.target.value as UnchangedChoice)}
            >
              <option value="submit">Submit unchanged</option>
              <option value="revert">Revert unchanged</option>
              <option value="leave">Leave unchanged open</option>
            </select>
          </label>
          <label>
            <input
              type="checkbox"
              checked={reopen}
              onChange={(e) => t.setReopen(e.target.checked)}
            />{" "}
            Reopen after submit
          </label>
        </>
      )}
      <Toolbar>
        <button
          disabled={!files.selected}
          onClick={() =>
            t.prepare("submit-plan", {
              inventory: files.inventory,
              ...(files.shelf
                ? {}
                : { description: flow.description, unchanged: submitOption, reopen }),
            })
          }
        >
          Preview submit
        </button>
        <button onClick={flow.close}>Close submit</button>
      </Toolbar>
    </section>
  );
}

function ResultView({ t, flow }: { t: Tools; flow: Flow }) {
  const last = flow.last!;
  const submit = last.reply.submit!;
  const target = submit.target;
  return (
    <section className="tool-submit" aria-label="Submit result" data-state={submit.state}>
      <h3>{submit.headline}</h3>
      {submit.advice && <p className="tool-notice">{submit.advice}</p>}
      <Page
        // The headline and advice are shown above; the report holds what follows them.
        reply={last.reply}
        offset={last.offset}
        load={(offset) => t.showResult(last.id, offset)}
      >
        {(row) => <RowText row={row} />}
      </Page>
      <Toolbar>
        {target && submit.retry && (
          <button onClick={() => flow.openSubmit({ target })}>Retry submit</button>
        )}
        {target && submit.resolve && (
          <button
            onClick={() => {
              flow.setTicked([]);
              flow.openResolve({ target });
            }}
          >
            Preview resolves
          </button>
        )}
        {target && submit.sync && (
          <button
            onClick={() => {
              flow.afterSync.current = target;
              t.prepare("sync-resolve-plan", { target });
            }}
          >
            Sync these files, then preview resolves
          </button>
        )}
        <button onClick={flow.close}>Close result</button>
      </Toolbar>
    </section>
  );
}

function ResolveView({ t, flow }: { t: Tools; flow: Flow }) {
  const page = flow.resolves!;
  const { ticked, setTicked } = flow;
  const { resolveMode } = t;
  const toggle = (id: string) =>
    setTicked(
      ticked.includes(id)
        ? ticked.filter((item) => item !== id)
        : ticked.length < SELECTION_LIMIT
          ? [...ticked, id]
          : ticked,
    );
  const mode: ResolveChoice = resolveMode === "manual" && !page.manual ? "safe" : resolveMode;
  return (
    <section className="tool-submit" aria-label="Resolve files">
      <h3>
        Resolve {page.change === "default" ? "the default changelist" : `change ${page.change}`}
      </h3>
      {page.unmapped > 0 && (
        <p role="status">
          {page.unmapped} resolve records cannot be mapped to verified workspace files. Use stock p4
          for this change.
        </p>
      )}
      <p role="status">
        {page.total} pending resolves ·{" "}
        {ticked.length ? `${ticked.length} selected` : "all when none selected"}
      </p>
      <Page reply={page} offset={page.offset} load={(offset) => flow.reloadResolve(offset)}>
        {(row) => (
          <label>
            <input
              type="checkbox"
              checked={ticked.includes(row.id)}
              onChange={() => toggle(row.id)}
            />
            <RowText row={row} />
          </label>
        )}
      </Page>
      <label>
        Resolve mode
        <select value={mode} onChange={(e) => t.setResolveMode(e.target.value as ResolveChoice)}>
          <option value="safe">Safe automatic</option>
          <option value="merge">Automatic merge</option>
          <option value="yours">Accept yours</option>
          <option value="theirs">Accept theirs</option>
          {page.manual && <option value="manual">External merge tool</option>}
        </select>
      </label>
      <Toolbar>
        <button
          disabled={!page.total}
          onClick={() => t.prepare("resolve-plan", { mode, files: ticked, preview: page.preview })}
        >
          Preview resolve
        </button>
        <button onClick={() => flow.reloadResolve()}>Refresh resolves</button>
        {flow.last && <button onClick={() => flow.setView("result")}>Back to submit result</button>}
        <button onClick={flow.close}>Close resolve</button>
      </Toolbar>
    </section>
  );
}
