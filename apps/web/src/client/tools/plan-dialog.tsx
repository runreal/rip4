import type { PlanSummary } from "../../shared/api.ts";
import { Dialog, Toolbar } from "../ui.tsx";
import { Page, RowText, type Tools } from "./shared.tsx";

/** Shown while the final submit review is on screen in place of the confirmation. */
export function ReviewReturn({ t }: { t: Tools }) {
  return (
    <Toolbar>
      <button onClick={() => t.setReviewVisible(false)}>Return to submit confirmation</button>
      <button
        onClick={() => {
          t.setPending(undefined);
          t.setReviewVisible(false);
        }}
      >
        Cancel preview
      </button>
    </Toolbar>
  );
}

/** The in-window preview of a held plan; applying it asks main for native confirmation. */
export function PlanDialog({ t, plan: pending }: { t: Tools; plan: PlanSummary }) {
  const { busy, preview, previewOffset, reviewed, reviewOpened, run, setPending } = t;
  return (
    <Dialog
      wide
      label="Confirm command preview"
      onClose={busy ? undefined : () => setPending(undefined)}
    >
      <h2>{pending.title}</h2>
      <p className="tool-notice">{pending.notice}</p>
      <p>
        {pending.count} {pending.count === 1 ? "item" : "items"} in this preview
      </p>
      <Page
        reply={preview}
        offset={previewOffset}
        load={(offset) =>
          run("preview", { id: pending.id, offset }, (result) => {
            t.setPreview(result);
            t.setPreviewOffset(offset);
          })
        }
      >
        {(row) => <RowText row={row} />}
      </Page>
      {/submit/i.test(pending.title) && (
        <Toolbar>
          <button
            disabled={busy}
            onClick={() =>
              run("submit-review", { id: pending.id }, () => {
                t.setReviewOpened(true);
                t.setReviewVisible(true);
              })
            }
          >
            Open final review
          </button>
          <label>
            <input
              type="checkbox"
              checked={reviewed}
              disabled={!reviewOpened}
              onChange={(e) => t.setReviewed(e.target.checked)}
            />{" "}
            Review complete
          </label>
        </Toolbar>
      )}
      <Toolbar>
        <button
          disabled={
            busy ||
            Boolean(pending.count && !preview) ||
            (/submit/i.test(pending.title) && !reviewed)
          }
          onClick={t.apply}
        >
          Apply preview
        </button>
        <button disabled={busy} autoFocus onClick={() => setPending(undefined)}>
          Cancel preview
        </button>
      </Toolbar>
    </Dialog>
  );
}

/** The per-file result of the last applied plan: refusals, diagnostics and each file's state. */
export function ResultReport({ t }: { t: Tools }) {
  const { result, showResult, setResult } = t;
  // A submit's result has its own view (tools/submit.tsx).
  if (!result || result.reply.submit) return null;
  return (
    <section className="tool-result" aria-label="Operation result">
      <h3>{result.reply.title}</h3>
      <p>{result.reply.notice}</p>
      <Page
        reply={result.reply}
        offset={result.offset}
        load={(offset) => showResult(result.id, offset)}
      >
        {(row) => <RowText row={row} />}
      </Page>
      <button onClick={() => setResult(undefined)}>Close result</button>
    </section>
  );
}
