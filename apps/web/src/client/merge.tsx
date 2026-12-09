import { useEffect, useMemo, useRef, useState } from "react";
import { FileDiff, Virtualizer } from "@pierre/diffs/react";
import { getFiletypeFromFileName, getSingularPatch, setLanguageOverride } from "@pierre/diffs";
import { CHUNK, type MergeView as Merge } from "../shared/api.ts";
import type { ToolCall } from "./bridge.ts";
import { Dialog, Toolbar } from "./ui.tsx";

/** How often the window asks main whether a manual merge is waiting for its view. */
const POLL = 250;

/**
 * The three-way view of a manual merge, shown before the merge tool runs:
 * base → yours, base → theirs and yours → result, each a whole-file patch
 * that main sends in chunks. The window can continue to the tool or cancel;
 * accepting the tool's result is a native dialog in main.
 */
export function MergeView({
  call,
  active,
  onError,
}: {
  call: ToolCall;
  /** A manual resolve is being applied, so a merge may come to wait here. */
  active: boolean;
  onError(error: Error): void;
}) {
  const [merge, setMerge] = useState<Merge>();
  const [side, setSide] = useState(0);
  const [text, setText] = useState<{ key: string; value: string }>();
  const [answering, setAnswering] = useState(false);
  const callRef = useRef(call);
  callRef.current = call;
  useEffect(() => {
    if (!active) {
      setMerge(undefined);
      return;
    }
    let live = true;
    const ask = () =>
      void callRef.current("merge", {}).then(
        (reply) => {
          if (!live) return;
          setMerge((old) => (old?.id === reply.merge?.id ? old : reply.merge));
        },
        () => {},
      );
    ask();
    const timer = setInterval(ask, POLL);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [active]);
  useEffect(() => {
    setSide(0);
    setAnswering(false);
  }, [merge?.id]);
  const shown = merge?.sides[side];
  const key = merge ? `${merge.id}:${side}` : "";
  useEffect(() => {
    if (!merge || !shown?.length) return;
    let live = true;
    void (async () => {
      const chunks: string[] = [];
      for (let index = 0; index * CHUNK < shown.length && live; index++)
        chunks.push((await callRef.current("merge-chunk", { id: merge.id, side, index })).text);
      if (live) setText({ key, value: chunks.join("") });
    })().catch(() => {
      if (live) setText({ key, value: "" });
    });
    return () => {
      live = false;
    };
  }, [key]);
  const metadata = useMemo(() => {
    if (!merge || text?.key !== key || !text.value) return undefined;
    try {
      return setLanguageOverride(
        getSingularPatch(text.value),
        getFiletypeFromFileName(merge.path.split("/").at(-1) ?? merge.path),
      );
    } catch {
      return undefined;
    }
  }, [text, key]);
  if (!merge || !shown) return null;
  const answer = (value: "continue" | "cancel") => {
    setAnswering(true);
    void callRef.current("merge-answer", { id: merge.id, answer: value }).then(
      () => setMerge(undefined),
      (error: unknown) => {
        setAnswering(false);
        onError(error instanceof Error ? error : new Error(String(error)));
      },
    );
  };
  return (
    <Dialog
      wide
      label="Three-way merge view"
      onClose={answering ? undefined : () => answer("cancel")}
    >
      <h2>Three-way view of {merge.path}</h2>
      <p>
        Read each side, then continue to your merge tool. You accept or cancel its result in the
        next dialog.
      </p>
      <nav className="tool-tabs" aria-label="Merge sides">
        {merge.sides.map((item, index) => (
          <button key={item.label} aria-pressed={index === side} onClick={() => setSide(index)}>
            {item.title}
          </button>
        ))}
      </nav>
      <div className="merge-side" data-testid="merge-side" data-side={shown.label}>
        {!shown.length ? (
          <div className="empty">{shown.summary || "No text changes on this side."}</div>
        ) : text?.key === key && !text.value.includes("\n@@") ? (
          <div className="empty">No text changes on this side.</div>
        ) : !metadata ? (
          <div className="empty">
            {text?.key === key ? "Side could not be rendered." : "Loading side…"}
          </div>
        ) : (
          <Virtualizer key={key} className="patch-scroll">
            <FileDiff
              fileDiff={metadata}
              options={{
                diffStyle: "unified",
                preferredHighlighter: "shiki-js",
                lineDiffType: "word",
              }}
            />
          </Virtualizer>
        )}
      </div>
      <Toolbar>
        <button disabled={answering} onClick={() => answer("continue")}>
          Continue to merge tool
        </button>
        <button disabled={answering} autoFocus onClick={() => answer("cancel")}>
          Cancel merge
        </button>
      </Toolbar>
    </Dialog>
  );
}
