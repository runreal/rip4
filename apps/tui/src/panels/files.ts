import {
  browserPage,
  type BindingOverrides,
  type BrowserView,
  type FileIdentity,
  type FileIntent,
  type FileListing,
  type FilePlan,
  type FileRow,
  type LocalScan,
  type ScanMode,
  type ScanPlan,
  type ShellController,
} from "@rip4/core";
import {
  center,
  Dialog,
  drawBox,
  Input,
  matchesShortcut,
  split,
  text,
  truncate,
  wrap,
  type Frame,
  type Key,
} from "tui";
import { printable } from "../diff-rows.ts";
import { FastList, paintRow } from "../fast-list.ts";
import { createPromptHistory } from "../input-history.ts";
import { matchesCommand } from "../keymap.ts";
import { enableOutsideDismiss, wrapTopLayerKeys } from "../modal-chrome.ts";
import type { Palette } from "../theme.ts";

export interface FilesPanel {
  openBrowser(frame?: Frame): void;
  openScan(mode?: ScanMode, frame?: Frame): void;
  close(): void;
  isOpen(): boolean;
  draw(frame: Frame, palette: Palette): void;
}

export function createFilesPanel(
  shell: ShellController,
  onOpenReview: () => void,
  bindings: BindingOverrides = {},
): FilesPanel {
  let openState = false;
  let mode: "browse" | "scan" = "browse";
  let view: BrowserView = "workspace";
  let trail: (FileIdentity | undefined)[] = [undefined];
  let listing: FileListing | undefined;
  let filter = "";
  let filtering = false;
  const filterHistory = createPromptHistory({
    read: () => filter,
    write: (value) => {
      filter = value;
      pageOffset = 0;
      rowIndex = 0;
    },
  });
  let pageOffset = 0;
  let rowIndex = 0;
  let loading = false;
  let busy = false;
  let status = "";
  let errorText = "";
  let abort: AbortController | undefined;

  // Scan state
  let scanMode: ScanMode = "reconcile";
  let scanResult: LocalScan | undefined;
  let scanSelected = new Set<string>();
  let scanIndex = 0;

  // Confirmations
  let confirmFile: FilePlan | undefined;
  let confirmScan: ScanPlan | undefined;

  function ctx() {
    return shell.fileContext;
  }

  function currentDir(): FileIdentity | undefined {
    return trail[trail.length - 1];
  }

  function currentPage() {
    if (!listing) return { rows: [] as readonly FileRow[], start: 0, total: 0, next: undefined };
    return browserPage(listing, filter, pageOffset);
  }

  function close() {
    abort?.abort();
    abort = undefined;
    openState = false;
    filtering = false;
    confirmFile = undefined;
    confirmScan = undefined;
  }

  function openBrowser(frame?: Frame) {
    if (!ctx()) return;
    openState = true;
    mode = "browse";
    filter = "";
    filtering = false;
    pageOffset = 0;
    rowIndex = 0;
    status = "";
    errorText = "";
    confirmFile = undefined;
    confirmScan = undefined;
    void loadDir(frame);
  }

  function openScan(nextMode: ScanMode = "reconcile", frame?: Frame) {
    if (!ctx()) return;
    openState = true;
    mode = "scan";
    scanMode = nextMode;
    scanResult = undefined;
    scanSelected.clear();
    scanIndex = 0;
    status = "";
    errorText = "";
    confirmFile = undefined;
    confirmScan = undefined;
    void runScan(frame);
  }

  async function loadDir(frame?: Frame) {
    const c = ctx();
    if (!c) return;
    abort?.abort();
    const req = new AbortController();
    abort = req;
    loading = true;
    errorText = "";
    frame?.redraw();
    try {
      const result = await c.service.browse(c.workspace, view, currentDir(), req.signal);
      if (abort !== req) return;
      listing = result;
      pageOffset = 0;
      rowIndex = 0;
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

  async function runScan(frame?: Frame) {
    const c = ctx();
    if (!c) return;
    abort?.abort();
    const req = new AbortController();
    abort = req;
    loading = true;
    errorText = "";
    frame?.redraw();
    try {
      const scope = c.service.rootScope(c.workspace);
      const result = await c.service.scan(c.workspace, scope, scanMode, req.signal);
      if (abort !== req) return;
      scanResult = result;
      scanSelected = new Set(result.rows.map((r) => r.key));
      scanIndex = 0;
      status = `Found ${result.rows.length} local change(s)`;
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

  async function runFileIntent(frame: Frame, intent: FileIntent) {
    const c = ctx();
    const row = currentPage().rows[rowIndex];
    if (!c || !row || row.kind !== "file" || busy) return;
    busy = true;
    errorText = "";
    frame.redraw();
    try {
      const ac = new AbortController();
      const plan = await c.service.planFile(c.workspace, row.identity, intent, ac.signal);
      if (plan.confirm) {
        confirmFile = plan;
      } else {
        const op = shell.executeFiles(plan, false);
        const report = await op.result;
        status = report.output[0] ?? `${intent.kind} applied to ${row.name}`;
        await loadDir(frame);
      }
    } catch (error) {
      errorText = error instanceof Error ? error.message : String(error);
    } finally {
      busy = false;
      frame.redraw();
    }
  }

  async function applyConfirmedFile(frame: Frame) {
    const plan = confirmFile;
    if (!plan || busy) return;
    confirmFile = undefined;
    busy = true;
    errorText = "";
    frame.redraw();
    try {
      const op = shell.executeFiles(plan, true);
      const report = await op.result;
      status = report.output[0] ?? `${plan.intent.kind} completed`;
      await loadDir(frame);
    } catch (error) {
      errorText = error instanceof Error ? error.message : String(error);
    } finally {
      busy = false;
      frame.redraw();
    }
  }

  async function applyConfirmedScan(frame: Frame) {
    const plan = confirmScan;
    if (!plan || busy) return;
    confirmScan = undefined;
    busy = true;
    errorText = "";
    frame.redraw();
    try {
      const op = shell.applyFileScan(plan, true);
      const report = await op.result;
      status = report.output[0] ?? `Applied ${plan.rows.length} file(s)`;
      await runScan(frame);
    } catch (error) {
      errorText = error instanceof Error ? error.message : String(error);
    } finally {
      busy = false;
      frame.redraw();
    }
  }

  function draw(frame: Frame, palette: Palette) {
    if (!openState) return;
    const cols = Math.min(frame.rect.columns - 2, 124);
    const height = Math.min(frame.rect.rows - 2, 34);
    const title =
      mode === "scan"
        ? ` Local Changes (${scanMode}) `
        : ` Files · ${view === "workspace" ? "Workspace" : "Depot"} · ${printable(currentDir()?.path ?? "//")} `;

    Dialog.Root(
      frame,
      {
        id: "files-panel",
        open: true,
        title,
        dismissible: !busy && !confirmFile && !confirmScan && !filtering,
        onOpenChange: (next) => {
          if (!next) close();
        },
      },
      (dialog) =>
        Dialog.Content(
          dialog,
          center(frame.rect, Math.max(44, cols), Math.max(14, height)),
          ({ rect }) => {
            const [bar, main, footer] = split(rect, "rows", [1, -1, 1]);

            // Top bar
            let bx = bar!.x;
            bx = text(
              frame,
              bx,
              bar!.y,
              " Workspace ",
              mode === "browse" && view === "workspace" ? palette.badge : palette.badgeMuted,
              bar,
            );
            bx += 1;
            bx = text(
              frame,
              bx,
              bar!.y,
              " Depot ",
              mode === "browse" && view === "depot" ? palette.badge : palette.badgeMuted,
              bar,
            );
            bx += 1;
            bx = text(
              frame,
              bx,
              bar!.y,
              " Local Scan ",
              mode === "scan" ? palette.badge : palette.badgeMuted,
              bar,
            );
            const msg = loading
              ? "Scanning… (x cancels)"
              : busy
                ? "Working…"
                : errorText
                  ? printable(errorText)
                  : printable(status);
            if (msg) {
              text(frame, bx + 2, bar!.y, msg, errorText ? palette.error : palette.muted, bar);
            }

            if (confirmFile) {
              const p = confirmFile;
              const lines = [
                `Confirm ${p.intent.kind} on:`,
                `  ${printable(p.file.path)}`,
                `  ${printable(p.local)}`,
              ];
              lines.forEach((line, idx) => {
                text(
                  frame,
                  main!.x + 1,
                  main!.y + 1 + idx,
                  line,
                  idx === 0 ? palette.warning : palette.text,
                  main,
                );
              });
              text(
                frame,
                footer!.x,
                footer!.y,
                "y apply · n / Esc cancel",
                palette.warning,
                footer,
              );
              return;
            }

            if (confirmScan) {
              const p = confirmScan;
              const lines = [
                `Confirm ${p.scan.mode} on ${p.rows.length} selected file(s) → CL ${p.change}:`,
                ...p.rows
                  .slice(0, 12)
                  .map((r) => `  ${r.action.padEnd(7)} ${printable(r.file.path)}`),
                ...(p.rows.length > 12 ? [`  … and ${p.rows.length - 12} more`] : []),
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
                    y === main!.y + 2 ? palette.warning : palette.text,
                    main,
                  );
                }
              }
              text(
                frame,
                footer!.x,
                footer!.y,
                "y apply · n / Esc cancel",
                palette.warning,
                footer,
              );
              return;
            }

            if (mode === "scan") {
              const box = drawBox(frame.cells, main!, {
                title: ` Candidates (${scanResult?.rows.length ?? 0}) · ${scanSelected.size} selected `,
                style: frame.styles.style(palette.borderFocused),
              });
              const candidates = scanResult?.rows ?? [];
              if (!candidates.length) {
                text(
                  frame,
                  box.x + 1,
                  box.y,
                  loading ? "Scanning workspace for local changes…" : "No local changes detected.",
                  palette.muted,
                  box,
                );
              } else {
                FastList.Root(
                  frame,
                  {
                    id: "scan-list",
                    label: "Local candidates",
                    count: candidates.length,
                    index: scanIndex,
                    onIndexChange: (next) => {
                      scanIndex = next;
                    },
                    trackStyle: palette.scrollbarTrack,
                    thumbStyle: palette.scrollbarThumb,
                    drawRow: ({ index, rect: r, highlighted, focused }) => {
                      const item = candidates[index]!;
                      const checked = scanSelected.has(item.key);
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
                        checked ? "[x] " : "[ ] ",
                        checked ? palette.primary : palette.muted,
                        r,
                      );
                      x = text(
                        frame,
                        x,
                        r.y,
                        `${item.action.padEnd(8)} `,
                        item.action === "delete"
                          ? palette.error
                          : item.action === "add"
                            ? palette.success
                            : palette.warning,
                        r,
                      );
                      text(
                        frame,
                        x,
                        r.y,
                        truncate(printable(item.file.path), Math.max(1, r.x + r.columns - x)),
                        highlighted && focused ? palette.rowHighlightFocused : palette.text,
                        r,
                      );
                    },
                  },
                  (list) => FastList.Content(list, box),
                );
              }
              text(
                frame,
                footer!.x,
                footer!.y,
                "Space toggle · Ctrl+A all · Enter preview apply · c clean/reconcile · r rescan · x cancel · Esc close",
                palette.muted,
                footer,
              );
              return;
            }

            // Browse mode
            const [filterRect, listRect] = filtering
              ? split(main!, "rows", [1, -1])
              : [undefined, main!];
            if (filtering && filterRect) {
              text(frame, filterRect.x, filterRect.y, "Filter: ", palette.primary, filterRect);
              Input.Root(
                frame,
                {
                  id: "files-filter",
                  label: "Filter files",
                  value: filter,
                  onValueChange: (v) => {
                    filter = v;
                    pageOffset = 0;
                    rowIndex = 0;
                  },
                  onKey: (key) => filterHistory.keys(key),
                  onSubmit: () => {
                    filterHistory.record(filter);
                    filtering = false;
                  },
                },
                (input) =>
                  Input.Field(input, {
                    x: filterRect.x + 8,
                    y: filterRect.y,
                    columns: Math.max(8, filterRect.columns - 8),
                    rows: 1,
                  }),
              );
            }

            const page = currentPage();
            const box = drawBox(frame.cells, listRect!, {
              title: ` Entries (${page.total})${filter ? ` · /${printable(filter)}/` : ""} `,
              style: frame.styles.style(palette.borderFocused),
            });
            if (!page.rows.length) {
              text(
                frame,
                box.x + 1,
                box.y,
                loading ? "Loading directory…" : "Empty directory.",
                palette.muted,
                box,
              );
            } else {
              FastList.Root(
                frame,
                {
                  id: "file-browser",
                  label: "File browser",
                  count: page.rows.length,
                  index: rowIndex,
                  onIndexChange: (next) => {
                    rowIndex = next;
                  },
                  onActivate: (idx) => {
                    const row = page.rows[idx];
                    if (!row) return;
                    if (row.kind === "directory") {
                      trail.push(row.identity);
                      filter = "";
                      void loadDir(frame);
                    } else {
                      const c = ctx();
                      if (!c) return;
                      const ac = new AbortController();
                      void c.service.reviewSource(c.workspace, row, ac.signal).then(
                        (res) => {
                          close();
                          void shell.openReview(res.source, res.focus);
                          onOpenReview();
                        },
                        (err: unknown) => {
                          errorText = err instanceof Error ? err.message : String(err);
                          frame.redraw();
                        },
                      );
                    }
                  },
                  trackStyle: palette.scrollbarTrack,
                  thumbStyle: palette.scrollbarThumb,
                  drawRow: ({ index, rect: r, highlighted, focused }) => {
                    const row = page.rows[index]!;
                    if (highlighted) {
                      paintRow(
                        frame,
                        r,
                        focused ? palette.rowHighlightFocused : palette.rowHighlight,
                      );
                    }
                    const icon = row.kind === "directory" ? "▸ " : "  ";
                    let x = text(
                      frame,
                      r.x,
                      r.y,
                      icon,
                      row.kind === "directory" ? palette.primary : palette.muted,
                      r,
                    );
                    const stateStr = row.state.length ? `  [${row.state.join(", ")}]` : "";
                    const nameWidth = Math.max(8, r.columns - 2 - stateStr.length);
                    x = text(
                      frame,
                      x,
                      r.y,
                      truncate(
                        printable(row.name + (row.kind === "directory" ? "/" : "")),
                        nameWidth,
                      ),
                      highlighted && focused
                        ? palette.rowHighlightFocused
                        : row.kind === "directory"
                          ? palette.primary
                          : palette.text,
                      r,
                    );
                    if (stateStr) {
                      const stateStyle = row.state.includes("opened")
                        ? palette.warning
                        : row.state.includes("out of date")
                          ? palette.error
                          : palette.muted;
                      text(frame, x, r.y, stateStr, stateStyle, r);
                    }
                  },
                },
                (list) => FastList.Content(list, box),
              );
            }

            text(
              frame,
              footer!.x,
              footer!.y,
              truncate(
                "Tab view · Enter open · Backspace up · / filter · e edit · a add · d del · v revert · f scan · r refresh · Esc close",
                footer!.columns,
              ),
              palette.muted,
              footer,
            );
          },
        ),
    );

    enableOutsideDismiss(frame, {
      dismissible: !busy && !confirmFile && !confirmScan && !filtering,
      onClose: close,
    });
    wrapTopLayerKeys(frame, (key: Key, trap) => {
      if (confirmFile) {
        if (matchesShortcut(key, "y")) {
          void applyConfirmedFile(frame);
          return true;
        }
        if (matchesShortcut(key, "n") || key.name === "escape") {
          confirmFile = undefined;
          return true;
        }
        return true;
      }
      if (confirmScan) {
        if (matchesShortcut(key, "y")) {
          void applyConfirmedScan(frame);
          return true;
        }
        if (matchesShortcut(key, "n") || key.name === "escape") {
          confirmScan = undefined;
          return true;
        }
        return true;
      }
      if (filtering) {
        if (key.name === "escape") {
          filtering = false;
          return true;
        }
        return trap(key);
      }
      if (matchesCommand(key, "files.cancel", bindings) && loading) {
        abort?.abort();
        return true;
      }
      if (mode === "scan") {
        if (matchesCommand(key, "files.view", bindings)) {
          mode = "browse";
          void loadDir(frame);
          return true;
        }
        if (matchesCommand(key, "files.toggle", bindings)) {
          const item = scanResult?.rows[scanIndex];
          if (item) {
            if (scanSelected.has(item.key)) scanSelected.delete(item.key);
            else scanSelected.add(item.key);
          }
          return true;
        }
        if (key.name === "char" && key.alone && key.text === "c") {
          scanMode = scanMode === "reconcile" ? "clean" : "reconcile";
          void runScan(frame);
          return true;
        }
        if (matchesCommand(key, "files.refresh", bindings)) {
          void runScan(frame);
          return true;
        }
        if (matchesShortcut(key, "ctrl+a") && scanResult) {
          if (scanSelected.size === scanResult.rows.length) scanSelected.clear();
          else scanSelected = new Set(scanResult.rows.map((r) => r.key));
          return true;
        }
        if (key.name === "enter" && scanResult && scanSelected.size > 0) {
          const c = ctx();
          if (c) {
            try {
              confirmScan = c.service.choose(scanResult, [...scanSelected], "default");
            } catch (err) {
              errorText = err instanceof Error ? err.message : String(err);
            }
          }
          return true;
        }
        return trap(key);
      }

      // Browse keys
      if (matchesCommand(key, "files.view", bindings)) {
        view = view === "workspace" ? "depot" : "workspace";
        trail = [undefined];
        filter = "";
        void loadDir(frame);
        return true;
      }
      if (matchesCommand(key, "files.up", bindings) && trail.length > 1) {
        trail.pop();
        filter = "";
        void loadDir(frame);
        return true;
      }
      if (matchesCommand(key, "files.filter", bindings)) {
        filtering = true;
        return true;
      }
      if (matchesCommand(key, "files.refresh", bindings)) {
        void loadDir(frame);
        return true;
      }
      if (matchesCommand(key, "files.scan", bindings)) {
        openScan("reconcile", frame);
        return true;
      }
      if (matchesCommand(key, "files.clean", bindings)) {
        openScan("clean", frame);
        return true;
      }
      if (matchesCommand(key, "files.previous-page", bindings) && pageOffset > 0) {
        pageOffset = Math.max(0, pageOffset - 500);
        rowIndex = 0;
        return true;
      }
      if (matchesCommand(key, "files.next-page", bindings)) {
        const next = currentPage().next;
        if (next !== undefined) {
          pageOffset = next;
          rowIndex = 0;
        }
        return true;
      }
      if (matchesCommand(key, "files.checkout", bindings)) {
        void runFileIntent(frame, { kind: "edit", change: "default" });
        return true;
      }
      if (matchesCommand(key, "files.add", bindings)) {
        void runFileIntent(frame, { kind: "add", change: "default" });
        return true;
      }
      if (matchesCommand(key, "files.delete", bindings)) {
        void runFileIntent(frame, { kind: "delete", change: "default" });
        return true;
      }
      if (matchesCommand(key, "files.revert", bindings)) {
        void runFileIntent(frame, { kind: "revert" });
        return true;
      }
      if (matchesCommand(key, "files.lock", bindings)) {
        void runFileIntent(frame, { kind: "lock" });
        return true;
      }
      if (matchesCommand(key, "files.unlock", bindings)) {
        void runFileIntent(frame, { kind: "unlock" });
        return true;
      }
      if (matchesCommand(key, "files.review", bindings)) {
        const row = currentPage().rows[rowIndex];
        const c = ctx();
        if (row && row.kind === "file" && c) {
          const ac = new AbortController();
          void c.service.reviewSource(c.workspace, row, ac.signal).then(
            (res) => {
              close();
              void shell.openReview(res.source, res.focus);
              onOpenReview();
            },
            (err: unknown) => {
              errorText = err instanceof Error ? err.message : String(err);
              frame.redraw();
            },
          );
        }
        return true;
      }
      return trap(key);
    });
  }

  return { openBrowser, openScan, close, isOpen: () => openState, draw };
}
