import {
  mergeSidePatches,
  requireReviewForSubmit,
  resolveKeysFor,
  reviewReadyForSubmit,
  submitNextSteps,
  submitRequestFor,
  toggleSubmitFile,
  type BindingOverrides,
  type ChangeNumber,
  type ManualMerge,
  type MergePreview,
  type MergeSidePatch,
  type ResolveMode,
  type ResolvePlan,
  type ReviewSource,
  type ShellController,
  type SubmitFile,
  type SubmitOutcome,
  type SubmitPlan,
  type UnchangedPolicy,
} from "@rip4/core";
import {
  center,
  createSelection,
  Dialog,
  drawBox,
  Input,
  matchesShortcut,
  split,
  text,
  widthOf,
  truncate,
  wrap,
  type Frame,
  type Key,
} from "tui";
import { diffRows, printable } from "../diff-rows.ts";
import { drawUnifiedDiffRow } from "../diff-view.ts";
import { FastList, paintRow, rangeStep } from "../fast-list.ts";
import { matchesCommand } from "../keymap.ts";
import { enableOutsideDismiss, wrapTopLayerKeys } from "../modal-chrome.ts";
import { detectSyntaxLang } from "../syntax.ts";
import type { Palette } from "../theme.ts";

const UNCHANGED_POLICIES: readonly UnchangedPolicy[] = ["submit", "revert", "leave"];

export interface SubmitPanelOptions {
  /** Suspends the terminal UI while an external merge tool runs. */
  runWithTerminal?: (fn: () => Promise<void>) => Promise<void>;
  /** Optional merge executable override (used in tests). */
  mergeExecutable?: string;
  /** Optional `keys.json` binding overrides. */
  bindings?: BindingOverrides;
}

export interface SubmitPanel {
  openSubmit(change: ChangeNumber, shelf: boolean, frame?: Frame): void;
  openResolve(change: ChangeNumber, frame?: Frame): void;
  close(): void;
  isOpen(): boolean;
  draw(frame: Frame, palette: Palette): void;
}

interface ManualMergePrompt {
  readonly phase: "inspect" | "confirm";
  readonly path: string;
  readonly patches: readonly MergeSidePatch[];
  side: number;
  cursor: number;
  readonly settle: (accepted: boolean) => void;
}

export function createSubmitPanel(
  shell: ShellController,
  options: SubmitPanelOptions = {},
): SubmitPanel {
  let openState = false;
  let mode: "submit" | "resolve" = "submit";
  let change: ChangeNumber = "default";
  let shelf = false;

  // Submit state
  let files: readonly SubmitFile[] = [];
  let checked = new Set<string>();
  let description = "";
  let editingDesc = false;
  let unchanged: UnchangedPolicy = "submit";
  let reopen = false;
  let fileIndex = 0;
  let submitPlan: SubmitPlan | undefined;
  let lastPlan: SubmitPlan | undefined;
  let submitReviewIndex = 0;
  let submitDiffCursor = 0;
  let outcome: SubmitOutcome | undefined;
  let lastOutcome: SubmitOutcome | undefined;

  // Resolve state
  let resolvePlan: ResolvePlan | undefined;
  let resolveChosen = new Set<string>();
  let resolveIndex = 0;
  const resolveSelection = createSelection({
    mode: () => "multiple",
    values: () => (resolvePlan?.entries ?? []).map((entry) => entry.file.key),
    selected: () => [...resolveChosen],
    has: (value) => resolveChosen.has(value),
    set: (next) => {
      resolveChosen = new Set(next);
      return true;
    },
    current: () => resolvePlan?.entries[resolveIndex]?.file.key ?? "",
  });
  let confirmResolve: { mode: ResolveMode; keys: readonly string[] } | undefined;
  let manualPrompt: ManualMergePrompt | undefined;

  let loading = false;
  let busy = false;
  let status = "";
  let errorText = "";
  let abort: AbortController | undefined;

  function ctx() {
    return shell.submissionContext;
  }

  function close() {
    abort?.abort();
    abort = undefined;
    if (manualPrompt) {
      const settle = manualPrompt.settle;
      manualPrompt = undefined;
      settle(false);
    }
    openState = false;
    editingDesc = false;
    submitPlan = undefined;
    confirmResolve = undefined;
  }

  function openSubmit(nextChange: ChangeNumber, nextShelf: boolean, frame?: Frame) {
    if (!ctx()) return;
    openState = true;
    mode = "submit";
    change = nextChange;
    shelf = nextShelf;
    files = [];
    checked.clear();
    description = "";
    editingDesc = false;
    submitPlan = undefined;
    lastPlan = undefined;
    submitReviewIndex = 0;
    submitDiffCursor = 0;
    outcome = undefined;
    lastOutcome = undefined;
    status = "";
    errorText = "";
    fileIndex = 0;
    void loadSubmit(frame);
  }

  function openResolve(nextChange: ChangeNumber, frame?: Frame) {
    if (!ctx()) return;
    openState = true;
    mode = "resolve";
    change = nextChange;
    resolvePlan = undefined;
    resolveSelection.clear(null);
    resolveIndex = 0;
    confirmResolve = undefined;
    status = "";
    errorText = "";
    void loadResolve(frame);
  }

  async function loadSubmit(frame?: Frame) {
    const c = ctx();
    if (!c) return;
    abort?.abort();
    const req = new AbortController();
    abort = req;
    loading = true;
    errorText = "";
    frame?.redraw();
    try {
      const [inv, desc] = await Promise.all([
        c.service.inventory(c.workspace, change, shelf, req.signal),
        change === "default"
          ? Promise.resolve("")
          : c.service.description(c.workspace, change, req.signal).catch(() => ""),
      ]);
      if (abort !== req) return;
      files = inv;
      checked = new Set(inv.map((f) => f.identity.key));
      description = desc.trim();
      fileIndex = 0;
    } catch (error) {
      if (abort === req && (error as Error)?.name !== "AbortError") {
        errorText = error instanceof Error ? error.message : String(error);
      }
    } finally {
      if (abort === req) {
        abort = undefined;
        loading = false;
        frame?.redraw();
      }
    }
  }

  async function prepareSubmitPlan(frame: Frame) {
    const c = ctx();
    if (!c || busy || loading) return;
    if (!shelf && !checked.size) {
      errorText = "Select at least one file to submit.";
      frame.redraw();
      return;
    }
    if (!shelf && !description.trim()) {
      errorText = "Enter a submit description first (press e).";
      frame.redraw();
      return;
    }
    busy = true;
    errorText = "";
    frame.redraw();
    try {
      const ac = new AbortController();
      const request = submitRequestFor({
        change,
        shelf,
        files,
        checked,
        description,
        options: { unchanged, reopen },
      });
      const plan = await c.service.plan(c.workspace, request, ac.signal);
      const reviewSource: ReviewSource = shelf
        ? { kind: "shelved", change: change as number }
        : { kind: "pending", change };
      await shell.openReview(
        reviewSource,
        plan.files.map((f) => f.identity.key),
      );
      submitPlan = plan;
      submitReviewIndex = 0;
      submitDiffCursor = 0;
    } catch (error) {
      errorText = error instanceof Error ? error.message : String(error);
    } finally {
      busy = false;
      frame.redraw();
    }
  }

  async function executeSubmit(frame: Frame) {
    const plan = submitPlan;
    if (!plan || busy) return;
    try {
      requireReviewForSubmit(shell.getSnapshot());
    } catch (error) {
      errorText = error instanceof Error ? error.message : String(error);
      frame.redraw();
      return;
    }
    submitPlan = undefined;
    lastPlan = plan;
    busy = true;
    errorText = "";
    frame.redraw();
    try {
      const op = shell.executeSubmit(plan);
      outcome = await op.result;
      lastOutcome = outcome;
      status =
        outcome.state === "submitted"
          ? `Submitted change ${outcome.submitted ?? ""}`
          : `Submit left pending (${outcome.issue})`;
    } catch (error) {
      errorText = error instanceof Error ? error.message : String(error);
    } finally {
      busy = false;
      frame.redraw();
    }
  }

  async function syncAndResolve(frame: Frame) {
    const plan = lastPlan;
    if (!plan || busy) return;
    busy = true;
    errorText = "";
    frame.redraw();
    try {
      const report = await shell.syncForResolve(plan).result;
      status = `Synced ${report.synced} file(s); ${report.resolve} scheduled for resolve`;
      busy = false;
      openResolve(outcome?.pending ?? change, frame);
    } catch (error) {
      errorText = error instanceof Error ? error.message : String(error);
      busy = false;
      frame.redraw();
    }
  }

  async function loadResolve(frame?: Frame) {
    const c = ctx();
    if (!c) return;
    abort?.abort();
    const req = new AbortController();
    abort = req;
    loading = true;
    errorText = "";
    frame?.redraw();
    try {
      const plan = await c.service.resolvePlan(c.workspace, change, req.signal);
      if (abort !== req) return;
      resolvePlan = plan;
      resolveSelection.clear(null);
      resolveIndex = 0;
    } catch (error) {
      if (abort === req && (error as Error)?.name !== "AbortError") {
        errorText = error instanceof Error ? error.message : String(error);
      }
    } finally {
      if (abort === req) {
        abort = undefined;
        loading = false;
        frame?.redraw();
      }
    }
  }

  async function runResolve(frame: Frame, rMode: ResolveMode, confirmed: boolean) {
    const plan = resolvePlan;
    if (!plan || busy) return;
    const keys = resolveKeysFor(plan, resolveChosen);
    if (!keys.length) {
      errorText = "No files to resolve.";
      frame.redraw();
      return;
    }
    if ((rMode === "yours" || rMode === "theirs") && !confirmed) {
      confirmResolve = { mode: rMode, keys };
      frame.redraw();
      return;
    }
    confirmResolve = undefined;
    busy = true;
    errorText = "";
    frame.redraw();
    try {
      const op = shell.resolveFiles(plan, rMode, keys, confirmed);
      await op.result;
      status = `Resolved ${keys.length} file(s) with ${rMode}`;
      await loadResolve(frame);
    } catch (error) {
      errorText = error instanceof Error ? error.message : String(error);
    } finally {
      busy = false;
      frame.redraw();
    }
  }

  function askManualStep(
    phase: "inspect" | "confirm",
    path: string,
    preview: MergePreview,
    signal: AbortSignal,
    frame: Frame,
  ): Promise<boolean> {
    if (signal.aborted) return Promise.resolve(false);
    const patches = mergeSidePatches(preview, path, 512 * 1024);
    return new Promise<boolean>((resolve) => {
      let done = false;
      const finish = (accepted: boolean) => {
        if (done) return;
        done = true;
        signal.removeEventListener("abort", onAbort);
        if (manualPrompt?.settle === finish) manualPrompt = undefined;
        resolve(accepted);
        frame.redraw();
      };
      const onAbort = () => finish(false);
      signal.addEventListener("abort", onAbort, { once: true });
      manualPrompt = {
        phase,
        path,
        patches,
        side: phase === "confirm" ? 2 : 0,
        cursor: 0,
        settle: finish,
      };
      frame.redraw();
    });
  }

  async function runManualResolve(frame: Frame) {
    const c = ctx();
    const plan = resolvePlan;
    if (!c || !plan || busy) return;
    if (!c.service.canManualMerge) {
      errorText = "Three-way manual resolve requires the native P4API session host.";
      frame.redraw();
      return;
    }
    const entries = plan.entries;
    let targetKey: string | undefined;
    if (resolveChosen.size === 1) {
      targetKey = [...resolveChosen][0];
    } else if (resolveChosen.size === 0) {
      targetKey = entries[resolveIndex]?.file.key;
    } else {
      errorText = "Select exactly one file for three-way manual resolve.";
      frame.redraw();
      return;
    }
    const target = entries.find((entry) => entry.file.key === targetKey);
    if (!target) {
      errorText = "No pending resolve selected.";
      frame.redraw();
      return;
    }
    busy = true;
    errorText = "";
    frame.redraw();
    const manual: ManualMerge = {
      ...(options.mergeExecutable ? { executable: options.mergeExecutable } : {}),
      inspect: (preview, signal) =>
        askManualStep("inspect", target.file.path, preview, signal, frame),
      confirm: (preview, signal) =>
        askManualStep("confirm", target.file.path, preview, signal, frame),
      ...(options.runWithTerminal
        ? {
            runTool: async <T>(task: () => Promise<T>): Promise<T> => {
              let out!: T;
              await options.runWithTerminal!(async () => {
                out = await task();
              });
              return out;
            },
          }
        : {}),
    };
    try {
      const op = shell.resolveFiles(plan, "manual", [target.file.key], false, manual);
      const result = await op.result;
      status = result.completed.length
        ? `Manually resolved ${printable(target.file.path)}`
        : `Skipped manual resolve for ${printable(target.file.path)}`;
      await loadResolve(frame);
    } catch (error) {
      errorText = error instanceof Error ? error.message : String(error);
    } finally {
      busy = false;
      frame.redraw();
    }
  }

  /** Joins key hints, leaving out the `optional` ones in order until the rest fit. */
  function fitHints(hints: readonly string[], optional: readonly string[], columns: number) {
    let shown = hints.filter(Boolean);
    for (const hint of optional) {
      if (widthOf(shown.join(" · ")) <= columns) break;
      shown = shown.filter((item) => item !== hint);
    }
    return shown.join(" · ");
  }

  function draw(frame: Frame, palette: Palette) {
    if (!openState) return;
    const cols = Math.min(frame.rect.columns - 2, 110);
    const height = Math.min(frame.rect.rows - 2, 32);
    const title =
      mode === "resolve"
        ? ` Resolve · Change ${change} `
        : ` Submit · Change ${change}${shelf ? " (shelf)" : ""} `;

    Dialog.Root(
      frame,
      {
        id: "submit-panel",
        open: true,
        title,
        dismissible: !busy && !submitPlan && !confirmResolve && !manualPrompt && !editingDesc,
        onOpenChange: (next) => {
          if (!next) close();
        },
      },
      (dialog) =>
        Dialog.Content(
          dialog,
          center(frame.rect, Math.max(44, cols), Math.max(14, height)),
          ({ rect }) => {
            const [top, main, footer] = split(rect, "rows", [1, -1, 1]);

            const topMsg = loading
              ? "Loading…"
              : busy
                ? "Running…"
                : errorText
                  ? printable(errorText)
                  : printable(status);
            text(
              frame,
              top!.x,
              top!.y,
              topMsg ||
                (mode === "submit"
                  ? `Unchanged: ${unchanged} · Reopen: ${reopen ? "yes" : "no"}`
                  : `Pending resolves for CL ${change}`),
              errorText ? palette.error : palette.muted,
              top,
            );

            // Three-way manual merge inspect/confirm screen
            if (manualPrompt) {
              const activeSide = manualPrompt.patches[manualPrompt.side] ?? manualPrompt.patches[0];
              const [tabRow, diffArea] = split(main!, "rows", [1, -1]);
              let tx = tabRow!.x;
              manualPrompt.patches.forEach((side, idx) => {
                const active = idx === manualPrompt!.side;
                const badge = ` ${idx + 1}:${side.label} `;
                tx = text(
                  frame,
                  tx,
                  tabRow!.y,
                  badge,
                  active ? palette.badge : palette.badgeMuted,
                  tabRow,
                );
                tx += 1;
              });
              text(
                frame,
                tx + 1,
                tabRow!.y,
                truncate(
                  printable(activeSide?.title ?? manualPrompt.path),
                  Math.max(1, tabRow!.x + tabRow!.columns - tx - 1),
                ),
                palette.muted,
                tabRow,
              );

              const box = drawBox(frame.cells, diffArea!, {
                title:
                  manualPrompt.phase === "inspect"
                    ? ` Three-way conflict · ${printable(manualPrompt.path)} `
                    : ` Accept merge result? · ${printable(manualPrompt.path)} `,
                style: frame.styles.style(palette.borderFocused),
              });
              if (activeSide?.patch) {
                const layout = diffRows({
                  depotFile: manualPrompt.path,
                  action: "edit",
                  type: "text",
                  oldLabel: activeSide.from,
                  newLabel: activeSide.to,
                  patch: activeSide.patch,
                  binary: false,
                  additions: 0,
                  deletions: 0,
                });
                const lang = detectSyntaxLang(manualPrompt.path);
                manualPrompt.cursor = Math.max(
                  0,
                  Math.min(manualPrompt.cursor, Math.max(0, layout.rows.length - 1)),
                );
                FastList.Root(
                  frame,
                  {
                    id: "manual-merge-diff",
                    label: "Merge diff",
                    count: layout.rows.length,
                    index: manualPrompt.cursor,
                    onIndexChange: (next) => {
                      if (manualPrompt) manualPrompt.cursor = next;
                    },
                    trackStyle: palette.scrollbarTrack,
                    thumbStyle: palette.scrollbarThumb,
                    drawRow: ({ index, rect: r, highlighted }) => {
                      const row = layout.rows[index]!;
                      drawUnifiedDiffRow({
                        frame,
                        rect: r,
                        layout,
                        rowIndex: index,
                        row,
                        horizontal: 0,
                        isCursor: highlighted,
                        isVisualSelected: false,
                        isSearchMatch: false,
                        needleLower: undefined,
                        syntaxLang: lang,
                        palette,
                      });
                    },
                  },
                  (list) => FastList.Content(list, box),
                );
              } else {
                text(
                  frame,
                  box.x + 1,
                  box.y,
                  printable(activeSide?.summary ?? "No text differences on this side."),
                  palette.muted,
                  box,
                );
              }
              text(
                frame,
                footer!.x,
                footer!.y,
                manualPrompt.phase === "inspect"
                  ? "1-3/[/] side · j/k scroll · y launch merge tool · n / Esc skip"
                  : "1-3/[/] side · j/k scroll · y accept merged result · n / Esc skip",
                palette.warning,
                footer,
              );
              return;
            }

            // Resolve confirmation
            if (confirmResolve) {
              const warn =
                confirmResolve.mode === "yours"
                  ? "Accept YOURS discards incoming depot changes on:"
                  : "Accept THEIRS discards your local workspace edits on:";
              text(frame, main!.x + 1, main!.y + 1, warn, palette.warning, main);
              const paths = new Map(
                resolvePlan?.entries.map(({ file }) => [file.key, file.path] as const),
              );
              confirmResolve.keys.slice(0, 12).forEach((k, idx) => {
                text(
                  frame,
                  main!.x + 2,
                  main!.y + 3 + idx,
                  `• ${printable(paths.get(k) ?? k)}`,
                  palette.text,
                  main,
                );
              });
              text(
                frame,
                footer!.x,
                footer!.y,
                "y confirm · n / Esc cancel",
                palette.warning,
                footer,
              );
              return;
            }

            // Submit final diff review & confirmation
            if (submitPlan) {
              const snap = shell.getSnapshot();
              const reviewReady = reviewReadyForSubmit(snap);
              const plannedFiles = submitPlan.files;
              submitReviewIndex = Math.max(
                0,
                Math.min(submitReviewIndex, Math.max(0, plannedFiles.length - 1)),
              );
              const selectedFile = plannedFiles[submitReviewIndex];
              const selectedKey = selectedFile?.identity.key;
              const selectedDiff = selectedKey ? snap.reviewDiffs[selectedKey] : undefined;

              const [summaryRow, splitArea] = split(main!, "rows", [2, -1]);
              text(
                frame,
                summaryRow!.x,
                summaryRow!.y,
                truncate(
                  `Final review (${plannedFiles.length} file${plannedFiles.length === 1 ? "" : "s"} · ${submitPlan.workspace.client}): ${printable(submitPlan.description.split("\n")[0] ?? "")}`,
                  summaryRow!.columns,
                ),
                palette.primary,
                summaryRow,
              );
              text(
                frame,
                summaryRow!.x,
                summaryRow!.y + 1,
                reviewReady
                  ? "Inspect diffs below (Tab switches files/diff), then press y to submit."
                  : "Loading final review diffs…",
                reviewReady ? palette.muted : palette.warning,
                summaryRow,
              );

              const leftCols = Math.max(24, Math.min(40, Math.floor(splitArea!.columns * 0.34)));
              const [leftPane, rightPane] = split(splitArea!, "columns", [leftCols, -1], 1);
              const filesBox = drawBox(frame.cells, leftPane!, {
                title: ` Staged Files (${plannedFiles.length}) `,
                style: frame.styles.style(
                  frame.focused.startsWith("submit-review-files/")
                    ? palette.borderFocused
                    : palette.border,
                ),
              });
              FastList.Root(
                frame,
                {
                  id: "submit-review-files",
                  label: "Final review files",
                  count: plannedFiles.length,
                  index: submitReviewIndex,
                  onIndexChange: (next) => {
                    submitReviewIndex = next;
                    submitDiffCursor = 0;
                    const target = plannedFiles[next];
                    if (target) void shell.selectReviewFile(target.identity.key);
                  },
                  trackStyle: palette.scrollbarTrack,
                  thumbStyle: palette.scrollbarThumb,
                  drawRow: ({ index, rect: r, highlighted, focused }) => {
                    const f = plannedFiles[index]!;
                    if (highlighted) {
                      paintRow(
                        frame,
                        r,
                        focused ? palette.rowHighlightFocused : palette.rowHighlight,
                      );
                    }
                    let x = text(frame, r.x, r.y, `${f.action.padEnd(6)} `, palette.warning, r);
                    text(
                      frame,
                      x,
                      r.y,
                      truncate(printable(f.identity.path), Math.max(1, r.x + r.columns - x)),
                      highlighted && focused ? palette.rowHighlightFocused : palette.text,
                      r,
                    );
                  },
                },
                (list) => FastList.Content(list, filesBox),
              );

              const diffBox = drawBox(frame.cells, rightPane!, {
                title: selectedFile
                  ? ` Diff · ${printable(selectedFile.identity.path)} `
                  : " Diff ",
                style: frame.styles.style(
                  frame.focused.startsWith("submit-review-diff/")
                    ? palette.borderFocused
                    : palette.border,
                ),
              });
              if (selectedDiff) {
                const layout = diffRows(selectedDiff);
                const lang = detectSyntaxLang(selectedFile?.identity.path);
                submitDiffCursor = Math.max(
                  0,
                  Math.min(submitDiffCursor, Math.max(0, layout.rows.length - 1)),
                );
                FastList.Root(
                  frame,
                  {
                    id: "submit-review-diff",
                    label: "Final review diff",
                    count: layout.rows.length,
                    index: submitDiffCursor,
                    onIndexChange: (next) => {
                      submitDiffCursor = next;
                    },
                    trackStyle: palette.scrollbarTrack,
                    thumbStyle: palette.scrollbarThumb,
                    drawRow: ({ index, rect: r, highlighted }) => {
                      const row = layout.rows[index]!;
                      drawUnifiedDiffRow({
                        frame,
                        rect: r,
                        layout,
                        rowIndex: index,
                        row,
                        horizontal: 0,
                        isCursor: highlighted,
                        isVisualSelected: false,
                        isSearchMatch: false,
                        needleLower: undefined,
                        syntaxLang: lang,
                        palette,
                      });
                    },
                  },
                  (list) => FastList.Content(list, diffBox),
                );
              } else {
                text(
                  frame,
                  diffBox.x + 1,
                  diffBox.y,
                  snap.reviewLoading ? "Loading diff…" : "No diff preview available.",
                  palette.muted,
                  diffBox,
                );
              }

              text(
                frame,
                footer!.x,
                footer!.y,
                "[/] file · Tab pane · j/k scroll · y submit now · n / Esc back (Enter does not submit)",
                palette.warning,
                footer,
              );
              return;
            }

            // Submit outcome
            if (mode === "submit" && outcome) {
              const steps = submitNextSteps(outcome);
              const lines = [
                outcome.state === "submitted"
                  ? `✓ Submitted as changelist ${outcome.submitted ?? ""}`
                  : `Submit did not complete (${outcome.state}: ${outcome.issue})`,
                "",
                ...outcome.output.slice(0, 16).map(printable),
              ];
              let y = main!.y + 1;
              for (const line of lines) {
                for (const w of wrap(line, Math.max(1, main!.columns - 2))) {
                  if (y >= main!.y + main!.rows) break;
                  text(
                    frame,
                    main!.x + 1,
                    y++,
                    w,
                    y === main!.y + 2
                      ? outcome.state === "submitted"
                        ? palette.success
                        : palette.error
                      : palette.text,
                    main,
                  );
                }
              }
              const nextHint = [
                steps.sync && lastPlan ? "s sync & resolve" : "",
                steps.resolve ? "v preview resolves" : "",
                steps.retry ? "r retry" : "",
                "Esc close",
              ]
                .filter(Boolean)
                .join(" · ");
              text(frame, footer!.x, footer!.y, nextHint, palette.muted, footer);
              return;
            }

            if (mode === "resolve") {
              const entries = resolvePlan?.entries ?? [];
              const box = drawBox(frame.cells, main!, {
                title: ` Pending Resolves (${entries.length}) · ${resolveChosen.size || entries.length} target `,
                style: frame.styles.style(palette.borderFocused),
              });
              if (!entries.length) {
                text(
                  frame,
                  box.x + 1,
                  box.y,
                  loading ? "Checking resolves…" : "No files require resolve.",
                  palette.muted,
                  box,
                );
              } else {
                FastList.Root(
                  frame,
                  {
                    id: "resolve-list",
                    label: "Pending resolves",
                    count: entries.length,
                    index: resolveIndex,
                    onIndexChange: (next) => {
                      resolveIndex = next;
                    },
                    trackStyle: palette.scrollbarTrack,
                    thumbStyle: palette.scrollbarThumb,
                    drawRow: ({ index, rect: r, highlighted, focused }) => {
                      const entry = entries[index]!;
                      const sel = resolveChosen.has(entry.file.key);
                      if (highlighted) {
                        paintRow(
                          frame,
                          r,
                          focused ? palette.rowHighlightFocused : palette.rowHighlight,
                        );
                      }
                      let x = text(
                        frame,
                        r.x,
                        r.y,
                        sel ? "[x] " : "[ ] ",
                        sel ? palette.primary : palette.muted,
                        r,
                      );
                      text(
                        frame,
                        x,
                        r.y,
                        truncate(
                          `${printable(entry.file.path)}  (${entry.candidate.fromRev}→${entry.candidate.endRev})`,
                          Math.max(1, r.x + r.columns - x),
                        ),
                        highlighted && focused ? palette.rowHighlightFocused : palette.text,
                        r,
                      );
                    },
                  },
                  (list) => FastList.Content(list, box),
                );
              }
              const resolveHint = fitHints(
                [
                  "Space toggle",
                  "Shift+↑↓ range",
                  "a safe",
                  "m merge",
                  "y yours",
                  "t theirs",
                  ctx()?.service.canManualMerge ? "e 3-way" : "",
                  lastOutcome ? "b result" : "",
                  "r refresh",
                  "Esc close",
                ],
                ["r refresh", "Shift+↑↓ range", "Space toggle"],
                footer!.columns,
              );
              text(frame, footer!.x, footer!.y, resolveHint, palette.muted, footer);
              return;
            }

            // Submit checklist
            const [descArea, listArea] = split(main!, "rows", [3, -1]);
            const descBox = drawBox(frame.cells, descArea!, {
              title: " Description (e to edit) ",
              style: frame.styles.style(editingDesc ? palette.borderFocused : palette.border),
            });
            if (editingDesc) {
              Input.Root(
                frame,
                {
                  id: "submit-desc",
                  label: "Submit description",
                  value: description,
                  onValueChange: (v) => {
                    description = v;
                  },
                  onSubmit: () => {
                    editingDesc = false;
                  },
                },
                (input) => Input.Field(input, descBox),
              );
            } else {
              text(
                frame,
                descBox.x,
                descBox.y,
                printable(description || "(empty — press e to enter a description)"),
                description ? palette.text : palette.muted,
                descBox,
              );
            }

            const filesBox = drawBox(frame.cells, listArea!, {
              title: ` Files (${checked.size}/${files.length} selected) `,
              style: frame.styles.style(!editingDesc ? palette.borderFocused : palette.border),
            });
            if (!files.length) {
              text(
                frame,
                filesBox.x + 1,
                filesBox.y,
                loading ? "Loading files…" : "No files to submit.",
                palette.muted,
                filesBox,
              );
            } else {
              FastList.Root(
                frame,
                {
                  id: "submit-files",
                  label: "Submit files",
                  count: files.length,
                  index: fileIndex,
                  onIndexChange: (next) => {
                    fileIndex = next;
                  },
                  onActivate: () => {
                    void prepareSubmitPlan(frame);
                  },
                  trackStyle: palette.scrollbarTrack,
                  thumbStyle: palette.scrollbarThumb,
                  drawRow: ({ index, rect: r, highlighted, focused }) => {
                    const f = files[index]!;
                    const on = shelf || checked.has(f.identity.key);
                    if (highlighted) {
                      paintRow(
                        frame,
                        r,
                        focused ? palette.rowHighlightFocused : palette.rowHighlight,
                      );
                    }
                    let x = text(
                      frame,
                      r.x,
                      r.y,
                      on ? "[x] " : "[ ] ",
                      on ? palette.primary : palette.muted,
                      r,
                    );
                    x = text(frame, x, r.y, `${f.action.padEnd(7)} `, palette.warning, r);
                    text(
                      frame,
                      x,
                      r.y,
                      truncate(printable(f.identity.path), Math.max(1, r.x + r.columns - x)),
                      highlighted && focused ? palette.rowHighlightFocused : palette.text,
                      r,
                    );
                  },
                },
                (list) => FastList.Content(list, filesBox),
              );
            }

            text(
              frame,
              footer!.x,
              footer!.y,
              "Space toggle · e edit desc · o unchanged · r reopen · Enter preview submit · v resolve · Esc close",
              palette.muted,
              footer,
            );
          },
        ),
    );

    enableOutsideDismiss(frame, {
      dismissible: !busy && !submitPlan && !confirmResolve && !manualPrompt && !editingDesc,
      onClose: close,
    });
    wrapTopLayerKeys(frame, (key: Key, trap) => {
      if (manualPrompt) {
        if (matchesShortcut(key, "y")) {
          manualPrompt.settle(true);
          return true;
        }
        if (matchesShortcut(key, "n") || key.name === "escape") {
          manualPrompt.settle(false);
          return true;
        }
        if (key.name === "char" && key.alone && (key.text === "[" || key.text === "]")) {
          const len = manualPrompt.patches.length;
          manualPrompt.side = (manualPrompt.side + (key.text === "]" ? 1 : len - 1)) % len;
          manualPrompt.cursor = 0;
          return true;
        }
        if (key.name === "char" && key.alone && key.text >= "1" && key.text <= "3") {
          const idx = Number(key.text) - 1;
          if (idx < manualPrompt.patches.length) {
            manualPrompt.side = idx;
            manualPrompt.cursor = 0;
          }
          return true;
        }
        return trap(key);
      }
      if (confirmResolve) {
        if (matchesShortcut(key, "y")) {
          void runResolve(frame, confirmResolve.mode, true);
          return true;
        }
        if (matchesShortcut(key, "n") || key.name === "escape") {
          confirmResolve = undefined;
          return true;
        }
        return true;
      }
      if (submitPlan) {
        if (matchesShortcut(key, "y")) {
          void executeSubmit(frame);
          return true;
        }
        if (matchesShortcut(key, "n") || key.name === "escape") {
          submitPlan = undefined;
          return true;
        }
        if (key.name === "char" && key.alone && (key.text === "[" || key.text === "]")) {
          const next = Math.max(
            0,
            Math.min(submitPlan.files.length - 1, submitReviewIndex + (key.text === "]" ? 1 : -1)),
          );
          submitReviewIndex = next;
          submitDiffCursor = 0;
          const target = submitPlan.files[next];
          if (target) void shell.selectReviewFile(target.identity.key);
          return true;
        }
        if (key.name === "enter") return true;
        return trap(key);
      }
      if (editingDesc) {
        if (key.name === "escape") {
          editingDesc = false;
          return true;
        }
        return trap(key);
      }
      if (mode === "submit" && outcome) {
        const steps = submitNextSteps(outcome);
        const bindings = options.bindings;
        if (matchesCommand(key, "submit.sync-resolve", bindings) && steps.sync && lastPlan) {
          void syncAndResolve(frame);
          return true;
        }
        if (matchesCommand(key, "submit.preview-resolve", bindings)) {
          openResolve(outcome.pending ?? change, frame);
          return true;
        }
        if (matchesCommand(key, "submit.retry", bindings)) {
          outcome = undefined;
          void loadSubmit(frame);
          return true;
        }
        return trap(key);
      }
      if (mode === "resolve") {
        const bindings = options.bindings;
        if (matchesCommand(key, "resolve.toggle", bindings)) {
          const entry = resolvePlan?.entries[resolveIndex];
          if (entry) resolveSelection.toggle(entry.file.key, key);
          return true;
        }
        const delta = rangeStep(key);
        const entries = resolvePlan?.entries ?? [];
        if (delta && entries.length > 0) {
          const next = Math.max(0, Math.min(entries.length - 1, resolveIndex + delta));
          // Extend before moving: without an anchor the range starts at the current row.
          resolveSelection.extendTo(entries[next]!.file.key, key);
          resolveIndex = next;
          return true;
        }
        if (matchesCommand(key, "resolve.safe", bindings)) {
          void runResolve(frame, "safe", false);
          return true;
        }
        if (matchesCommand(key, "resolve.merge", bindings)) {
          void runResolve(frame, "merge", false);
          return true;
        }
        if (matchesCommand(key, "resolve.yours", bindings)) {
          void runResolve(frame, "yours", false);
          return true;
        }
        if (matchesCommand(key, "resolve.theirs", bindings)) {
          void runResolve(frame, "theirs", false);
          return true;
        }
        if (matchesCommand(key, "resolve.manual", bindings)) {
          void runManualResolve(frame);
          return true;
        }
        if (matchesCommand(key, "resolve.result", bindings) && lastOutcome) {
          mode = "submit";
          outcome = lastOutcome;
          return true;
        }
        if (matchesCommand(key, "resolve.refresh", bindings)) {
          void loadResolve(frame);
          return true;
        }
        return trap(key);
      }
      // Submit checklist keys
      if (key.name === "enter" && key.alone) {
        void prepareSubmitPlan(frame);
        return true;
      }
      const bindings = options.bindings;
      if (!shelf && matchesCommand(key, "submit.toggle", bindings)) {
        const f = files[fileIndex];
        if (f) checked = new Set(toggleSubmitFile(files, checked, f.identity.key));
        return true;
      }
      if (!shelf && matchesCommand(key, "submit.description", bindings)) {
        editingDesc = true;
        return true;
      }
      if (!shelf && matchesCommand(key, "submit.unchanged", bindings)) {
        const next = (UNCHANGED_POLICIES.indexOf(unchanged) + 1) % UNCHANGED_POLICIES.length;
        unchanged = UNCHANGED_POLICIES[next]!;
        return true;
      }
      if (!shelf && matchesCommand(key, "submit.reopen", bindings)) {
        reopen = !reopen;
        return true;
      }
      if (matchesCommand(key, "submit.preview-resolve", bindings)) {
        openResolve(change, frame);
        return true;
      }
      return trap(key);
    });
  }

  return { openSubmit, openResolve, close, isOpen: () => openState, draw };
}
