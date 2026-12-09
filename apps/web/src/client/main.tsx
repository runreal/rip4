import { useCallback, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { WorkerPoolContextProvider } from "@pierre/diffs/react";
import Worker from "@pierre/diffs/worker/worker.js?worker";
import {
  MAIN_COMMANDS,
  type CommandList,
  type DesktopCommand,
  type MainCommand,
  type State,
  type NoteReply,
  type NoteRequest,
} from "../shared/api.ts";
import "./ui.tsx";
import "./style.css";
import { DesktopNotes, type NoteJump, type NoteLine } from "./notes.tsx";

import { SwarmPanel } from "./swarm.tsx";
import { ToolPanel } from "./tools/index.tsx";

import { api, DesktopError, describeError, tool } from "./bridge.ts";
import { Challenge, Connections } from "./connections.tsx";
import { commandFor, eventKey, unprintable } from "./keys.ts";
import { Help, Palette } from "./palette.tsx";
import { SectionList } from "./list.tsx";
import { REVIEW_COMMANDS, ReviewArea, type ReviewControl } from "./review.tsx";
import { ServerRequests } from "./server-requests.tsx";
import { RowButton } from "./ui.tsx";

const swarmCall = (action: string, data: Record<string, unknown> = {}) =>
  api.call("swarm", action, data);
const workerOptions = {
  poolSize: 1,
  workerFactory() {
    const worker = new Worker();
    document.documentElement.dataset.workerState = "created";
    worker.addEventListener("error", (event) => {
      document.documentElement.dataset.workerState = "error";
      console.error("Diff worker:", event.message);
    });
    worker.addEventListener(
      "message",
      ({ data }: MessageEvent<{ type?: string; requestType?: string }>) => {
        document.documentElement.dataset.workerState = `${data.type}:${data.requestType}`;
        if (data.type === "success" && data.requestType === "diff")
          document.documentElement.dataset.highlighted = "worker";
      },
    );
    return worker;
  },
};
/** Another tab on the same server; it shares the server's connections and settings. */
const newTab = () => window.open(location.origin + "/", "_blank", "noopener");
/** Stops `rip4 --web`, after confirming when Perforce work cannot be cancelled. */
async function quit() {
  const { running } = await api.call("quit", false);
  if (
    running.length &&
    confirm(
      `Perforce work is still running and cannot be cancelled safely:\n${running.slice(0, 8).join("\n")}\n\nQuitting now leaves its outcome unknown. Quit anyway?`,
    )
  )
    await api.call("quit", true);
}
const highlighterOptions = { preferredHighlighter: "shiki-js" as const };
const mainCommands = new Set<string>(MAIN_COMMANDS);
/** The tool tab each catalogue command opens. */
const toolTabs: Partial<Record<DesktopCommand, string>> = {
  manage: "Workspace",
  changelists: "Changes",
  submit: "Changes",
  resolve: "Changes",
  files: "Files",
  "scan-local": "Files",
  history: "History",
};
/** Commands that need a signed-in workspace; the rest work on the connections view too. */
const anywhere = new Set<DesktopCommand>(["palette", "help", "theme", "connections"]);
type Problem = { message: string; hint?: string | undefined; code?: string | undefined };
const problem = (err: unknown): Problem => ({
  ...describeError(err),
  ...(err instanceof DesktopError && err.code !== "unknown" ? { code: err.code } : {}),
});
function useSnapshot() {
  const [state, setState] = useState<State>();
  useEffect(() => {
    let active = true,
      running = false,
      queued = false;
    async function load() {
      if (running) {
        queued = true;
        return;
      }
      running = true;
      do {
        queued = false;
        const next = await api.call("state");
        if (active) setState(next);
      } while (active && queued);
      running = false;
    }
    const off = api.subscribe(() => void load());
    void load();
    return () => {
      active = false;
      off();
    };
  }, []);
  return state;
}
function App() {
  const state = useSnapshot();
  const [error, setError] = useState<Problem>(),
    [layout, setLayout] = useState<"unified" | "split">("unified");
  // The connections view can be shown over an open session without closing it.
  const [view, setView] = useState<"workbench" | "connections">("workbench");
  const [overlay, setOverlay] = useState<"palette" | "help">();
  const [commands, setCommands] = useState<CommandList>({ commands: [], error: "" });
  const [show, setShow] = useState<{ tab: string; serial: number }>();
  const showSerial = useRef(0);
  const [workspaceOpen, setWorkspaceOpen] = useState(true);
  const [toolsOpen, setToolsOpen] = useState(false);
  const [swarmOpen, setSwarmOpen] = useState(false);
  const [notesOpen, setNotesOpen] = useState(false);
  const [noteOffset, setNoteOffset] = useState(0);
  const [noteResult, setNoteResult] = useState<{ handle: string; result: NoteReply }>();
  /** The selected diff lines for a note, and the review file they belong to. */
  const [noteLine, setNoteLine] = useState<NoteLine & { file: string }>();
  const reviewControl = useRef<ReviewControl | undefined>(undefined);
  const [noteJump, setNoteJump] = useState<{ value: NoteJump; serial: number }>();
  const jumpSerial = useRef(0);
  const notesId = state?.notes;
  const live = useRef(notesId);
  const liveOffset = useRef(noteOffset);
  live.current = notesId;
  liveOffset.current = noteOffset;
  const refreshNotes = async (handle: string, offset: number) => {
    const result = await api.call("notes", handle, { action: "list", offset });
    if (live.current === handle && liveOffset.current === offset) {
      setNoteResult((old) =>
        old?.handle === handle && JSON.stringify(old.result) === JSON.stringify(result)
          ? old
          : { handle, result },
      );
      if (offset && (result.total ?? 0) <= offset) setNoteOffset(Math.max(0, offset - 8));
    }
  };
  useEffect(() => {
    if (!notesId) return;
    const update = () => void refreshNotes(notesId, noteOffset).catch(() => {});
    update();
    const timer = setInterval(update, 3000);
    return () => clearInterval(timer);
  }, [notesId, noteOffset]);
  useEffect(() => {
    setNoteLine((old) => (old && old.file === state?.selectedFile ? old : undefined));
  }, [state?.selectedFile]);
  const notes = noteResult?.handle === notesId ? noteResult?.result : undefined;
  const notesCall = async (request: NoteRequest) => {
    if (!notesId) throw new Error("Open a review first");
    const reply = await api.call("notes", notesId, request);
    if (request.action !== "jump" && request.action !== "copy" && live.current === notesId)
      await refreshNotes(notesId, noteOffset);
    return reply;
  };
  function action(f: () => Promise<unknown>) {
    setError(undefined);
    void f().catch((err: unknown) => setError(problem(err)));
  }
  useEffect(() => {
    void api
      .call("commands")
      .then(setCommands)
      .catch((err: unknown) => setError(problem(err)));
  }, []);
  const connected = !!state?.connected;
  // A connection that opens (or opens again after signing in) shows its workspace.
  useEffect(() => {
    if (connected) setView("workbench");
  }, [connected]);
  const theme = state?.theme;
  useEffect(() => {
    if (theme) document.documentElement.dataset.theme = theme;
  }, [theme]);
  const workbench = connected && view === "workbench";
  const available = useCallback(
    (id: DesktopCommand) =>
      anywhere.has(id) ||
      (connected &&
        (id !== "swarm-reviews" || !!state?.swarm) &&
        (id !== "notes" || !!notesId) &&
        // The review's commands act on the open review's stream.
        (!REVIEW_COMMANDS.has(id) ||
          (workbench && !!state?.review && (id !== "editor" || !state.review.revisions))) &&
        (id === "connections" ||
          id === "refresh" ||
          id === "cancel" ||
          workbench ||
          !!toolTabs[id])),
    [connected, workbench, state?.swarm, notesId, state?.review],
  );
  /** Run a catalogue command by id: the window's own, or one of `MAIN_COMMANDS` in main. */
  const run = (id: DesktopCommand) => {
    if (!available(id)) return;
    if (id === "theme") {
      // The page knows what it shows; the server stores the choice for every tab.
      const dark =
        state?.theme === "dark" ||
        (state?.theme !== "light" && matchMedia("(prefers-color-scheme: dark)").matches);
      action(() => api.call("theme", dark ? "light" : "dark"));
      return;
    }
    if (mainCommands.has(id)) {
      action(() => api.call("command", id as MainCommand));
      return;
    }
    if (REVIEW_COMMANDS.has(id)) {
      reviewControl.current?.run(id);
      return;
    }
    const tab = toolTabs[id];
    if (tab) {
      setView("workbench");
      setToolsOpen(true);
      setShow({ tab, serial: ++showSerial.current });
      return;
    }
    if (id === "palette" || id === "help") setOverlay(id);
    else if (id === "connections") setView("connections");
    else if (id === "workspace") setWorkspaceOpen((open) => !open);
    else if (id === "split-diff") setLayout((old) => (old === "unified" ? "split" : "unified"));
    else if (id === "notes") setNotesOpen((open) => !open);
    else if (id === "swarm-reviews") setSwarmOpen((open) => !open);
  };
  const runRef = useRef(run);
  runRef.current = run;
  useEffect(() => {
    function keys(event: KeyboardEvent) {
      if (state?.prompt) return;
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "n") {
        event.preventDefault();
        newTab();
        return;
      }
      // A dialog (palette, help, a plan or a prompt) owns the keyboard while it is open.
      if (overlay || document.querySelector("[role=dialog]")) return;
      const key = eventKey(event);
      const typing =
        event.target instanceof HTMLElement &&
        !!event.target.closest("input,textarea,select,[contenteditable]");
      if (typing && !unprintable(key)) return;
      // Space and Enter keep pressing the focused control (a button, a checkbox, the tree).
      if (
        (key === "space" || key === "return") &&
        event.target instanceof HTMLElement &&
        event.target.closest(
          "button,a,summary,[role=button],[role=checkbox],[role=option],file-tree-container",
        )
      )
        return;
      // Tab keeps moving focus between controls; it is a shortcut only from the page itself.
      if (key === "tab" && document.activeElement && document.activeElement !== document.body)
        return;
      const id = commandFor(key, commands.commands);
      if (!id || !available(id)) return;
      event.preventDefault();
      runRef.current(id);
    }
    document.addEventListener("keydown", keys);
    return () => document.removeEventListener("keydown", keys);
  }, [state?.prompt, overlay, commands, available]);
  if (!state) return <main className="empty">Loading rip4…</main>;
  const shownError: Problem | undefined = state.error
    ? {
        message: state.error,
        ...(state.errorHint ? { hint: state.errorHint } : {}),
        ...(state.errorCode && state.errorCode !== "unknown" ? { code: state.errorCode } : {}),
      }
    : error;
  return (
    <>
      <header className="top">
        <div className="brand">
          <div className="mark">R4</div>
          <strong>rip4</strong>
          <span className="tag">WEB PREVIEW</span>
        </div>
        <div className="controls">
          {state.session !== "none" && (
            <span className="identity" aria-label="Signed in as">
              {state.user}
              {state.transport && <small> · {state.transport}</small>}
            </span>
          )}
          {workbench && (
            <>
              <span aria-label="Active workspace">{state.workspace}</span>
              {state.stale && (
                <span className="stale" role="status">
                  Stale, refreshing
                </span>
              )}
              {state.swarm && (
                <button aria-expanded={swarmOpen} onClick={() => setSwarmOpen((open) => !open)}>
                  {state.swarm.enabled ? "P4 Code Review" : "Review settings"}
                </button>
              )}
              <button onClick={() => action(() => api.call("refresh"))}>Refresh</button>
              <button aria-expanded={toolsOpen} onClick={() => setToolsOpen((open) => !open)}>
                Workspace tools
              </button>
            </>
          )}
          <button onClick={newTab}>New tab</button>
          <button
            aria-label="Toggle theme"
            title={`Theme: ${state.theme}`}
            onClick={() => run("theme")}
          >
            {state.theme === "system" ? "Theme: system" : `Theme: ${state.theme}`}
          </button>
          <button onClick={() => run("palette")}>Commands</button>
          <button onClick={() => run("help")}>Help</button>
          <button onClick={() => action(quit)}>Quit</button>
          {workbench && (
            <button
              onClick={() => {
                setSwarmOpen(false);
                setView("connections");
              }}
            >
              Connections
            </button>
          )}
        </div>
      </header>
      {shownError && (
        <div className="error" role="alert">
          {shownError.message}
          {shownError.code && <code className="error-code"> {shownError.code}</code>}
          {shownError.hint && <small> {shownError.hint}</small>}
        </div>
      )}
      {state.notices.length > 0 && (
        <div className="notice storage-notice" role="status" aria-label="Settings set aside">
          {state.notices.map((text) => (
            <p key={text}>{text}</p>
          ))}
          <div className="controls">
            <button onClick={() => action(() => api.call("storage", "details"))}>
              Show file locations
            </button>
            <button onClick={() => action(() => api.call("storage", "dismiss"))}>Dismiss</button>
          </div>
        </div>
      )}
      {state.warning && <div className="notice">{state.warning}</div>}
      {swarmOpen && workbench && state.swarm && (
        <SwarmPanel
          enabled={state.swarm.enabled}
          suggestion={state.swarm.suggestion}
          status={state.swarm.status}
          warning={state.swarm.warning}
          feed={state.swarm.feed}
          url={state.swarm.url}
          privateCa={state.swarm.privateCa}
          diffLine={
            state.diff && noteLine
              ? { file: state.diff.name, side: noteLine.side, line: noteLine.start }
              : undefined
          }
          call={swarmCall}
        />
      )}
      {workbench ? (
        <div
          className={`workbench ${workspaceOpen ? "" : "compact"} ${toolsOpen ? "with-tools" : ""}`}
        >
          {workspaceOpen && (
            <aside>
              <SectionList
                section="workspaces"
                title="Workspaces"
                state={state}
                render={(row) => (
                  <RowButton
                    label={row.label}
                    detail={row.detail}
                    current={!!row.current}
                    onClick={() => action(() => api.call("workspace", row.id))}
                  />
                )}
              />
              <SectionList
                section="changes"
                title="Changes"
                state={state}
                render={(row) => (
                  <RowButton
                    label={row.label}
                    detail={row.detail}
                    current={!!row.current}
                    onClick={() => action(() => api.call("change", row.id))}
                  />
                )}
              />
            </aside>
          )}
          <section className="review">
            <div className="section-title review-header">
              <h2>
                Review {state.diff ? <small>{state.diff.name}</small> : null}
                {state.heading && (
                  <small className="review-heading" aria-label="Reviewing">
                    {state.heading}
                  </small>
                )}
              </h2>
              {state.stale && <small className="stale">Stale, refreshing</small>}
              <button disabled={!notesId} onClick={() => setNotesOpen((open) => !open)}>
                {notesOpen ? "Hide notes" : "Review notes"}
              </button>
              <button onClick={() => setLayout(layout === "unified" ? "split" : "unified")}>
                {layout === "unified" ? "Split view" : "Unified view"}
              </button>
            </div>
            <ReviewArea
              state={state}
              layout={layout}
              notes={notes}
              select={(line, file) => {
                setNoteLine({ ...line, file });
                setNotesOpen(true);
              }}
              jump={noteJump}
              control={reviewControl}
              onError={(err) => setError(problem(err))}
            />
            {notesOpen && notesId && (
              <DesktopNotes
                rows={notes?.rows ?? []}
                total={notes?.total ?? 0}
                offset={noteOffset}
                page={setNoteOffset}
                request={notesCall}
                selected={noteLine}
                hasFile={!!state.selectedFile}
                jump={(value) => {
                  setNotesOpen(false);
                  setNoteJump({ value, serial: ++jumpSerial.current });
                }}
              />
            )}
          </section>
          {toolsOpen && (
            <ToolPanel
              call={tool}
              onError={(err) => setError(problem(err))}
              revision={state.toolRevision}
              show={show}
            />
          )}
        </div>
      ) : (
        <Connections
          state={state}
          action={action}
          back={connected ? () => setView("workbench") : undefined}
        />
      )}
      <footer aria-label="Activity">
        <strong>Activity</strong>
        {state.toolNotice && (
          <span role="status" title={state.toolNotice}>
            <span className="activity-text">{state.toolNotice}</span>
          </span>
        )}{" "}
        {state.busy && (
          <span>
            {state.session === "none" ? "Connecting…" : "Signing in…"}
            {state.session === "none" && !state.prompt && (
              <button onClick={() => action(() => api.call("disconnect"))}>Cancel</button>
            )}
          </span>
        )}
        {state.activities.slice(0, 5).map((op) => (
          <span key={op.id} title={`${op.label}: ${op.progress || op.phase}`}>
            <span className="activity-text">
              {op.label}: {op.progress || op.phase}
            </span>
            {op.cancellable && (
              <button onClick={() => action(() => api.call("cancel", op.id))}>Cancel</button>
            )}
          </span>
        ))}
      </footer>
      {state.prompt && <Challenge key={state.prompt.id} prompt={state.prompt} action={action} />}
      {overlay === "palette" && (
        <Palette
          list={commands}
          available={available}
          run={run}
          close={() => setOverlay(undefined)}
        />
      )}
      {overlay === "help" && <Help list={commands} close={() => setOverlay(undefined)} />}
    </>
  );
}
createRoot(document.getElementById("root")!).render(
  <WorkerPoolContextProvider poolOptions={workerOptions} highlighterOptions={highlighterOptions}>
    <App />
    <ServerRequests />
  </WorkerPoolContextProvider>,
);
