import {
  actsOnShelf,
  changeOperation,
  editableChange,
  needsConfirmation,
  ownsChange,
  reviewSourceFor,
  summarizeChange,
  type BindingOverrides,
  type ChangeFileAction,
  type ChangePlan,
  type ChangelistScope,
  type PendingFile,
  type PendingRow,
  type ShellController,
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
  truncate,
  wrap,
  type Frame,
  type Key,
} from "tui";
import { printable } from "../diff-rows.ts";
import { FastList, paintRow } from "../fast-list.ts";
import { matchesCommand } from "../keymap.ts";
import { enableOutsideDismiss, wrapTopLayerKeys } from "../modal-chrome.ts";
import type { Palette } from "../theme.ts";

const SCOPES: readonly ChangelistScope[] = ["workspace", "mine", "shared"];
const SCOPE_LABEL: Record<ChangelistScope, string> = {
  workspace: "Workspace",
  mine: "My Clients",
  shared: "Shared Shelves",
};

export interface ChangelistsPanel {
  open(frame?: Frame): void;
  close(): void;
  isOpen(): boolean;
  draw(frame: Frame, palette: Palette): void;
}

export function createChangelistsPanel(
  shell: ShellController,
  onOpenReview: () => void,
  bindings: BindingOverrides = {},
): ChangelistsPanel {
  let openState = false;
  let scope: ChangelistScope = "workspace";
  let rows: readonly PendingRow[] = [];
  let rowIndex = 0;
  let files: readonly PendingFile[] = [];
  let fileIndex = 0;
  let showShelf = false;
  let selectedKeys = new Set<string>();
  const fileSelection = createSelection({
    mode: () => "multiple",
    values: () => files.map((f) => f.identity.key),
    selected: () => [...selectedKeys],
    has: (value) => selectedKeys.has(value),
    set: (next) => {
      // Always accept, so clearing an already empty selection still forgets the range anchor.
      selectedKeys = new Set(next);
      return true;
    },
    current: () => files[fileIndex]?.identity.key ?? "",
  });
  let loading = false;
  let filesLoading = false;
  let busy = false;
  let status = "";
  let errorText = "";
  let abort: AbortController | undefined;
  let filesAbort: AbortController | undefined;
  let confirmPlan: { plan: ChangePlan; label: string } | undefined;
  let prompt:
    | { kind: "create" | "edit"; change?: number; value: string; title: string }
    | { kind: "move"; value: string; title: string }
    | undefined;

  function ctx() {
    return shell.changelistContext;
  }

  function currentRow(): PendingRow | undefined {
    return rows[rowIndex];
  }

  function cancelRequests() {
    abort?.abort();
    abort = undefined;
    filesAbort?.abort();
    filesAbort = undefined;
  }

  function open(frame?: Frame) {
    if (!ctx()) return;
    openState = true;
    status = "";
    errorText = "";
    confirmPlan = undefined;
    prompt = undefined;
    fileSelection.clear(null);
    void loadRows(frame);
  }

  function close() {
    cancelRequests();
    openState = false;
    confirmPlan = undefined;
    prompt = undefined;
  }

  async function loadRows(frame?: Frame) {
    const c = ctx();
    if (!c) return;
    abort?.abort();
    const req = new AbortController();
    abort = req;
    loading = true;
    errorText = "";
    frame?.redraw();
    try {
      if (scope === "shared") {
        const page = await c.service.shelves(c.workspace, {}, req.signal);
        if (abort !== req) return;
        rows = page.rows;
      } else {
        const loaded = await c.service.list(c.workspace, scope, req.signal);
        if (abort !== req) return;
        rows = loaded;
      }
      rowIndex = Math.min(rowIndex, Math.max(0, rows.length - 1));
      fileSelection.clear(null);
      void loadFiles(frame);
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

  async function loadFiles(frame?: Frame) {
    const c = ctx();
    const row = currentRow();
    filesAbort?.abort();
    if (!c || !row) {
      files = [];
      fileIndex = 0;
      return;
    }
    const req = new AbortController();
    filesAbort = req;
    filesLoading = true;
    frame?.redraw();
    try {
      const shelf = scope === "shared" || (showShelf && row.shelf);
      const loaded = await c.service.files(c.workspace, row, shelf, req.signal);
      if (filesAbort !== req) return;
      files = loaded;
      fileIndex = Math.min(fileIndex, Math.max(0, files.length - 1));
      fileSelection.clear(null);
    } catch (error) {
      if (filesAbort === req && (error as Error)?.name !== "AbortError") {
        errorText = error instanceof Error ? error.message : String(error);
      }
    } finally {
      if (filesAbort === req) {
        filesAbort = undefined;
        filesLoading = false;
        frame?.redraw();
      }
    }
  }

  async function runEdit(
    frame: Frame,
    edit:
      | { kind: "create"; description: string }
      | { kind: "edit"; change: number; description: string }
      | { kind: "delete"; change: number },
  ) {
    if (busy) return;
    busy = true;
    errorText = "";
    frame.redraw();
    try {
      const run = shell.runChangelistChange(`Changelist ${edit.kind}`, edit);
      const report = await run.result;
      status = summarizeChange(report);
      await loadRows(frame);
    } catch (error) {
      errorText = error instanceof Error ? error.message : String(error);
    } finally {
      busy = false;
      frame.redraw();
    }
  }

  async function runFileAction(
    frame: Frame,
    action: ChangeFileAction,
    target: number | "default" = "default",
    all = false,
  ) {
    const c = ctx();
    const row = currentRow();
    if (!c || !row || busy) return;
    errorText = "";
    try {
      const operation = changeOperation(action, row, target);
      const keys = all
        ? []
        : selectedKeys.size > 0
          ? [...selectedKeys]
          : files[fileIndex]
            ? [files[fileIndex]!.identity.key]
            : [];
      if (!all && !keys.length) {
        errorText = "Select one or more files first.";
        frame.redraw();
        return;
      }
      const req = {
        kind: "files" as const,
        operation,
        source: row,
        keys,
        ...(all ? { all: true } : {}),
      };
      if (needsConfirmation(operation)) {
        busy = true;
        frame.redraw();
        const ac = new AbortController();
        const plan = await c.service.plan(c.workspace, req, ac.signal);
        confirmPlan = { plan, label: action };
        busy = false;
        frame.redraw();
        return;
      }
      busy = true;
      frame.redraw();
      const op = shell.runChangelistChange(`Changelist ${action}`, req);
      const report = await op.result;
      status = summarizeChange(report);
      fileSelection.clear(null);
      await loadRows(frame);
    } catch (error) {
      errorText = error instanceof Error ? error.message : String(error);
    } finally {
      busy = false;
      frame.redraw();
    }
  }

  async function applyConfirm(frame: Frame) {
    const pending = confirmPlan;
    if (!pending || busy) return;
    confirmPlan = undefined;
    busy = true;
    errorText = "";
    frame.redraw();
    try {
      const op = shell.runChangelistChange(`Changelist ${pending.label}`, pending.plan, true);
      const report = await op.result;
      status = summarizeChange(report);
      fileSelection.clear(null);
      await loadRows(frame);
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

    Dialog.Root(
      frame,
      {
        id: "changelists-panel",
        open: true,
        title: ` Changelists · ${SCOPE_LABEL[scope]} `,
        dismissible: !busy && !confirmPlan && !prompt,
        onOpenChange: (next) => {
          if (!next) close();
        },
      },
      (dialog) =>
        Dialog.Content(
          dialog,
          center(frame.rect, Math.max(40, cols), Math.max(14, height)),
          ({ rect }) => {
            const [bar, main, footer] = split(rect, "rows", [1, -1, 1]);

            // Scope bar
            let sx = bar!.x;
            for (const s of SCOPES) {
              const active = s === scope;
              sx = text(
                frame,
                sx,
                bar!.y,
                ` ${SCOPE_LABEL[s]} `,
                active ? palette.badge : palette.badgeMuted,
                bar,
              );
              sx += 1;
            }
            const rightInfo = loading
              ? "Loading…"
              : busy
                ? "Running…"
                : errorText
                  ? printable(errorText)
                  : printable(status);
            if (rightInfo) {
              text(
                frame,
                sx + 1,
                bar!.y,
                rightInfo,
                errorText ? palette.error : palette.muted,
                bar,
              );
            }

            if (confirmPlan) {
              const preview = confirmPlan.plan;
              const lines = [
                preview.confirmation ??
                  `Confirm ${confirmPlan.label} on ${preview.files.length} file(s)?`,
                "",
                ...preview.files.slice(0, 12).map((f) => `  • ${printable(f.path)}`),
                ...(preview.files.length > 12 ? [`  … and ${preview.files.length - 12} more`] : []),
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
                "y apply · n / Esc cancel (Enter does not confirm)",
                palette.warning,
                footer,
              );
              return;
            }

            if (prompt) {
              text(frame, main!.x + 1, main!.y + 1, prompt.title, palette.primary, main);
              Input.Root(
                frame,
                {
                  id: "cl-prompt-input",
                  label: prompt.title,
                  value: prompt.value,
                  onValueChange: (v) => {
                    if (prompt) prompt.value = v;
                  },
                  onSubmit: (v) => {
                    const p = prompt;
                    prompt = undefined;
                    if (!p) return;
                    if (p.kind === "create") {
                      void runEdit(frame, {
                        kind: "create",
                        description: v.trim() || "Pending work",
                      });
                    } else if (p.kind === "edit" && p.change !== undefined) {
                      void runEdit(frame, {
                        kind: "edit",
                        change: p.change,
                        description: v.trim(),
                      });
                    } else if (p.kind === "move") {
                      const trimmed = v.trim();
                      const dest =
                        trimmed === "" || trimmed === "default" ? "default" : Number(trimmed);
                      if (dest !== "default" && (!Number.isInteger(dest) || dest <= 0)) {
                        errorText = "Enter 'default' or a positive changelist number.";
                      } else {
                        void runFileAction(frame, "move", dest);
                      }
                    }
                  },
                },
                (input) =>
                  Input.Field(input, {
                    x: main!.x + 1,
                    y: main!.y + 3,
                    columns: Math.max(10, main!.columns - 2),
                    rows: 1,
                  }),
              );
              text(
                frame,
                footer!.x,
                footer!.y,
                "Enter confirm · Esc cancel",
                palette.muted,
                footer,
              );
              return;
            }

            const [left, right] = split(
              main!,
              "columns",
              [Math.floor(main!.columns * 0.44), -1],
              1,
            );

            // Left pane: Changelists
            const leftBox = drawBox(frame.cells, left!, {
              title: loading ? " Changelists " : ` Changelists (${rows.length}) `,
              style: frame.styles.style(
                frame.focused.startsWith("cl-list/") ? palette.borderFocused : palette.border,
              ),
              titleStyle: frame.styles.style(
                frame.focused.startsWith("cl-list/") ? palette.titleFocused : palette.title,
              ),
            });
            if (!rows.length) {
              text(
                frame,
                leftBox.x + 1,
                leftBox.y,
                loading ? "Loading…" : "No changelists in this scope.",
                palette.muted,
                leftBox,
              );
            } else {
              FastList.Root(
                frame,
                {
                  id: "cl-list",
                  label: "Changelists",
                  count: rows.length,
                  index: rowIndex,
                  onIndexChange: (next) => {
                    rowIndex = next;
                    void loadFiles(frame);
                  },
                  onActivate: () => {
                    const fTarget = frame.focusables.find((p) => p.id.startsWith("cl-files/"));
                    if (fTarget) frame.focused = fTarget.id;
                  },
                  trackStyle: palette.scrollbarTrack,
                  thumbStyle: palette.scrollbarThumb,
                  drawRow: ({ index, rect: r, highlighted, focused }) => {
                    const row = rows[index]!;
                    if (highlighted) {
                      paintRow(
                        frame,
                        r,
                        focused ? palette.rowHighlightFocused : palette.rowHighlight,
                      );
                    }
                    const num = String(row.change).padEnd(8);
                    const badge = row.shelf ? "S " : "  ";
                    let x = text(
                      frame,
                      r.x,
                      r.y,
                      num,
                      highlighted && focused ? palette.rowHighlightFocused : palette.pending,
                      r,
                    );
                    x = text(frame, x, r.y, badge, palette.shelved, r);
                    text(
                      frame,
                      x,
                      r.y,
                      truncate(
                        printable(row.description.split("\n")[0] ?? ""),
                        Math.max(1, r.x + r.columns - x),
                      ),
                      highlighted && focused ? palette.rowHighlightFocused : palette.text,
                      r,
                    );
                  },
                },
                (list) => FastList.Content(list, leftBox),
              );
            }

            // Right pane: Files in selected changelist
            const cur = currentRow();
            const showingShelf = scope === "shared" || (showShelf && !!cur?.shelf);
            const rightBox = drawBox(frame.cells, right!, {
              title:
                loading || filesLoading
                  ? ` ${showingShelf ? "Shelved" : "Opened"} Files `
                  : ` ${showingShelf ? "Shelved" : "Opened"} Files (${files.length})${selectedKeys.size ? ` · ${selectedKeys.size} sel` : ""} `,
              style: frame.styles.style(
                frame.focused.startsWith("cl-files/") ? palette.borderFocused : palette.border,
              ),
              titleStyle: frame.styles.style(
                frame.focused.startsWith("cl-files/") ? palette.titleFocused : palette.title,
              ),
            });
            if (!files.length) {
              text(
                frame,
                rightBox.x + 1,
                rightBox.y,
                loading || filesLoading ? "Loading files…" : "No files.",
                palette.muted,
                rightBox,
              );
            } else {
              FastList.Root(
                frame,
                {
                  id: "cl-files",
                  label: "Changelist files",
                  count: files.length,
                  index: fileIndex,
                  onIndexChange: (next) => {
                    fileIndex = next;
                  },
                  trackStyle: palette.scrollbarTrack,
                  thumbStyle: palette.scrollbarThumb,
                  drawRow: ({ index, rect: r, highlighted, focused }) => {
                    const f = files[index]!;
                    const sel = selectedKeys.has(f.identity.key);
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
                      sel ? "● " : "  ",
                      sel ? palette.primary : palette.muted,
                      r,
                    );
                    x = text(
                      frame,
                      x,
                      r.y,
                      `${f.action.padEnd(7)} `,
                      f.action === "delete"
                        ? palette.error
                        : f.action === "add"
                          ? palette.success
                          : palette.warning,
                      r,
                    );
                    const lockMark = f.lock === "ours" ? "[L] " : f.lock === "other" ? "[!L] " : "";
                    if (lockMark) {
                      x = text(
                        frame,
                        x,
                        r.y,
                        lockMark,
                        f.lock === "ours" ? palette.primary : palette.error,
                        r,
                      );
                    }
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
                (list) => FastList.Content(list, rightBox),
              );
            }

            const hint =
              "Tab scope · ←→ pane · n new · e edit · s shelve · v revert · m move · o review · Space select · Esc close";
            text(
              frame,
              footer!.x,
              footer!.y,
              truncate(hint, footer!.columns),
              palette.muted,
              footer,
            );
          },
        ),
    );

    enableOutsideDismiss(frame, {
      dismissible: !busy && !confirmPlan && !prompt,
      onClose: close,
    });
    wrapTopLayerKeys(frame, (key: Key, trap) => {
      if (confirmPlan) {
        if (matchesShortcut(key, "y")) {
          void applyConfirm(frame);
          return true;
        }
        if (matchesShortcut(key, "n") || key.name === "escape") {
          confirmPlan = undefined;
          return true;
        }
        return true;
      }
      if (prompt) {
        if (key.name === "escape") {
          prompt = undefined;
          return true;
        }
        return trap(key);
      }
      if (
        matchesCommand(key, "changelists.scope", bindings) &&
        !frame.focused.startsWith("cl-prompt")
      ) {
        const nextIdx = (SCOPES.indexOf(scope) + 1) % SCOPES.length;
        scope = SCOPES[nextIdx]!;
        rowIndex = 0;
        fileIndex = 0;
        void loadRows(frame);
        return true;
      }
      if (
        key.name === "right" ||
        (key.name === "char" &&
          key.alone &&
          key.text === "l" &&
          frame.focused.startsWith("cl-list/"))
      ) {
        const fTarget = frame.focusables.find((p) => p.id.startsWith("cl-files/"));
        if (fTarget) frame.focused = fTarget.id;
        return true;
      }
      if (
        key.name === "left" ||
        (key.name === "char" &&
          key.alone &&
          key.text === "h" &&
          frame.focused.startsWith("cl-files/"))
      ) {
        const lTarget = frame.focusables.find((p) => p.id.startsWith("cl-list/"));
        if (lTarget) frame.focused = lTarget.id;
        return true;
      }
      if (matchesCommand(key, "changelists.refresh", bindings)) {
        void loadRows(frame);
        return true;
      }
      if (matchesCommand(key, "changelists.shelf", bindings)) {
        showShelf = !showShelf;
        void loadFiles(frame);
        return true;
      }
      if (
        (matchesShortcut(key, "shift+down") || matchesShortcut(key, "shift+up")) &&
        frame.focused.startsWith("cl-files/") &&
        files.length > 0
      ) {
        const delta = matchesShortcut(key, "shift+down") ? 1 : -1;
        const next = Math.max(0, Math.min(files.length - 1, fileIndex + delta));
        const target = files[next];
        // Extend before moving: without an anchor the range starts at the current row.
        if (target) fileSelection.extendTo(target.identity.key, key);
        fileIndex = next;
        return true;
      }
      if (
        matchesCommand(key, "changelists.toggle", bindings) &&
        frame.focused.startsWith("cl-files/")
      ) {
        const f = files[fileIndex];
        if (f) fileSelection.toggle(f.identity.key, key);
        return true;
      }
      if (
        matchesCommand(key, "changelists.select-all", bindings) &&
        frame.focused.startsWith("cl-files/")
      ) {
        fileSelection.toggleAll(key);
        return true;
      }
      if (matchesCommand(key, "changelists.new", bindings)) {
        prompt = { kind: "create", value: "", title: "New changelist description:" };
        return true;
      }
      if (matchesCommand(key, "changelists.edit", bindings)) {
        const row = currentRow();
        const c = ctx();
        if (row && c) {
          try {
            const num = editableChange(row, {
              client: c.workspace.client,
              user: shell.getSnapshot().user,
            });
            prompt = {
              kind: "edit",
              change: num,
              value: row.description.trim(),
              title: `Edit changelist ${num} description:`,
            };
          } catch (err) {
            errorText = err instanceof Error ? err.message : String(err);
          }
        }
        return true;
      }
      if (matchesCommand(key, "changelists.delete", bindings)) {
        const row = currentRow();
        const c = ctx();
        if (row && c) {
          try {
            const num = editableChange(row, {
              client: c.workspace.client,
              user: shell.getSnapshot().user,
            });
            void runEdit(frame, { kind: "delete", change: num });
          } catch (err) {
            errorText = err instanceof Error ? err.message : String(err);
          }
        }
        return true;
      }
      if (matchesCommand(key, "changelists.review", bindings)) {
        const row = currentRow();
        const c = ctx();
        if (row && c) {
          const shelf = scope === "shared" || (showShelf && row.shelf);
          const src = reviewSourceFor(row, { shelf, client: c.workspace.client });
          close();
          void shell.openReview(src);
          onOpenReview();
        }
        return true;
      }
      if (matchesCommand(key, "changelists.shelve", bindings)) {
        void runFileAction(frame, "shelve");
        return true;
      }
      if (matchesCommand(key, "changelists.unshelve", bindings)) {
        void runFileAction(frame, "unshelve");
        return true;
      }
      if (matchesCommand(key, "changelists.delete-shelf", bindings)) {
        void runFileAction(frame, "delete-shelf", "default", selectedKeys.size === 0);
        return true;
      }
      if (matchesCommand(key, "changelists.revert", bindings)) {
        void runFileAction(frame, "revert");
        return true;
      }
      if (matchesCommand(key, "changelists.revert-all", bindings)) {
        void runFileAction(frame, "revert", "default", true);
        return true;
      }
      if (matchesCommand(key, "changelists.revert-unchanged", bindings)) {
        void runFileAction(frame, "revert-unchanged", "default", true);
        return true;
      }
      if (matchesCommand(key, "changelists.move", bindings)) {
        prompt = {
          kind: "move",
          value: "default",
          title: "Move files to changelist (number or 'default'):",
        };
        return true;
      }
      if (
        matchesCommand(key, "changelists.lock", bindings) &&
        frame.focused.startsWith("cl-files/")
      ) {
        void runFileAction(frame, "lock");
        return true;
      }
      if (matchesCommand(key, "changelists.unlock", bindings)) {
        void runFileAction(frame, "unlock");
        return true;
      }
      // Keep `ownsChange` and `actsOnShelf` unused-free by validating if needed
      void ownsChange;
      void actsOnShelf;
      return trap(key);
    });
  }

  return { open, close, isOpen: () => openState, draw };
}
