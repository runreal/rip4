import { useEffect } from "react";
import "../tools.css";
import type { ToolCall } from "../bridge.ts";
import { ChangesTab } from "./changes.tsx";
import { FilesTab } from "./files.tsx";
import { HistoryTab } from "./history.tsx";
import { MergeView } from "../merge.tsx";
import { PlanDialog, ResultReport, ReviewReturn } from "./plan-dialog.tsx";
import { TABS, useTools } from "./shared.tsx";
import { SubmitFlow, SubmitViews } from "./submit.tsx";
import { WorkspaceTab } from "./workspace.tsx";

/** The desktop tool panel: tabs over one shared state, and the plan confirmation. */
export function ToolPanel({
  call,
  onError,
  revision,
  show,
}: {
  call: ToolCall;
  onError(error: Error): void;
  revision: number;
  /** A tab to switch to, from a command; `serial` changes on each request. */
  show?: { tab: string; serial: number } | undefined;
}) {
  const t = useTools(call, onError, revision);
  const { tab, setTab, notice, busy, pending, applying, reviewVisible } = t;
  // A manual resolve waits in its three-way view while its apply runs; the plan
  // stays held until the apply returns, whatever refreshes meanwhile.
  const manual = applying && !!pending && /manual resolve/i.test(pending.title);
  useEffect(() => {
    if (show && TABS.includes(show.tab)) setTab(show.tab);
  }, [show?.serial]); // each request once; later renders keep the user's tab
  return (
    <SubmitFlow t={t} revision={revision} call={call} onError={onError}>
      <section className="tool-panel" aria-label="Workspace tools">
        <nav className="tool-tabs" aria-label="Tool tabs">
          {TABS.map((name) => (
            <button key={name} aria-pressed={tab === name} onClick={() => setTab(name)}>
              {name}
            </button>
          ))}
        </nav>
        {notice && <p role="status">{notice}</p>}
        <ResultReport t={t} />
        {pending && reviewVisible && <ReviewReturn t={t} />}
        <fieldset disabled={busy || Boolean(pending)} className="tool-body">
          <legend className="sr-only">{tab} tools</legend>
          <SubmitViews t={t} />
          {tab === "Workspace" && <WorkspaceTab t={t} />}
          {tab === "Changes" && <ChangesTab t={t} />}
          {tab === "Files" && <FilesTab t={t} />}
          {tab === "History" && <HistoryTab t={t} />}
        </fieldset>
        {pending && !reviewVisible && <PlanDialog t={t} plan={pending} />}
        {/* A manual resolve shows its three-way view over the plan dialog before the tool runs. */}
        <MergeView call={call} active={manual} onError={onError} />
      </section>
    </SubmitFlow>
  );
}
