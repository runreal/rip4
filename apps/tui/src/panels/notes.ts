import {
  revisionReview,
  type BindingOverrides,
  type NoteKind,
  type NoteList,
  type NoteWrite,
  type Placement,
  type ReviewFile,
  type ShellController,
} from "@rip4/core";

type FileRevision = Awaited<ReturnType<ShellController["versions"]>>[number];
import {
  center,
  Dialog,
  drawBox,
  Input,
  matchesShortcut,
  split,
  text,
  Textarea,
  truncate,
  wrap,
  type Frame,
  type Key,
} from "tui";
import { parseNoteScopeInput, printable } from "../diff-rows.ts";
import { FastList, paintRow } from "../fast-list.ts";
import { matchesCommand } from "../keymap.ts";
import type { Palette } from "../theme.ts";

const NOTE_KINDS: readonly NoteKind[] = ["comment", "suggestion", "concern"];

export interface NoteJumpTarget {
  readonly side?: "old" | "new";
  readonly placement?: Placement;
}

export interface NotesPanelCallbacks {
  readonly onOpenReview: () => void;
  readonly onJumpToNote?: (target: NoteJumpTarget) => void;
  readonly onNotesChanged?: () => void;
  readonly onCopy?: (text: string, label: string) => void;
}

export interface NotesAndRevisionsPanel {
  openNotes(frame?: Frame, defaultScope?: string): void;
  openRevisions(file: ReviewFile, frame?: Frame): void;
  close(): void;
  isOpen(): boolean;
  draw(frame: Frame, palette: Palette): void;
}

type ComposerState =
  | { kind: "add"; scope: string; noteKind: NoteKind; value: string }
  | { kind: "reply"; threadId: string; value: string }
  | { kind: "edit"; threadId: string; messageId: string; value: string };

export function createNotesAndRevisionsPanel(
  shell: ShellController,
  callbacks: NotesPanelCallbacks | (() => void),
  bindings: BindingOverrides = {},
): NotesAndRevisionsPanel {
  const cb: NotesPanelCallbacks =
    typeof callbacks === "function" ? { onOpenReview: callbacks } : callbacks;

  let mode: "notes" | "revisions" | undefined;

  // Notes state
  let list: NoteList | undefined;
  let noteIndex = 0;
  let defaultAddScope = "file";
  let composer: ComposerState | undefined;
  let confirmDelete: { threadId: string; messageId: string } | undefined;
  let exported: string | undefined;

  // Revisions state
  let revFile: ReviewFile | undefined;
  let revisions: readonly FileRevision[] = [];
  let revIndex = 0;
  let pickedFirst: FileRevision | undefined;
  let revAbort: AbortController | undefined;

  let loading = false;
  let errorText = "";
  let status = "";

  function close() {
    revAbort?.abort();
    revAbort = undefined;
    mode = undefined;
    composer = undefined;
    confirmDelete = undefined;
    exported = undefined;
  }

  function openNotes(frame?: Frame, initialScope?: string) {
    mode = "notes";
    noteIndex = 0;
    defaultAddScope = initialScope ?? (shell.getSnapshot().reviewFile ? "file" : "change");
    composer = undefined;
    confirmDelete = undefined;
    exported = undefined;
    errorText = "";
    status = "";
    void loadNotes(frame);
  }

  async function loadNotes(frame?: Frame) {
    loading = true;
    errorText = "";
    frame?.redraw();
    try {
      list = await shell.notes.list();
      noteIndex = Math.min(noteIndex, Math.max(0, list.rows.length - 1));
    } catch (err) {
      errorText = err instanceof Error ? err.message : String(err);
    } finally {
      loading = false;
      frame?.redraw();
    }
  }

  function openRevisions(file: ReviewFile, frame?: Frame) {
    revAbort?.abort();
    const ac = new AbortController();
    revAbort = ac;
    mode = "revisions";
    revFile = file;
    revisions = [];
    revIndex = 0;
    pickedFirst = undefined;
    loading = true;
    errorText = "";
    status = "";
    frame?.redraw();
    void shell
      .versions(file, ac.signal)
      .then(
        (rows) => {
          if (revAbort === ac) revisions = rows;
        },
        (err: unknown) => {
          if (revAbort === ac && (err as Error)?.name !== "AbortError") {
            errorText = err instanceof Error ? err.message : String(err);
          }
        },
      )
      .finally(() => {
        if (revAbort === ac) {
          revAbort = undefined;
          loading = false;
          frame?.redraw();
        }
      });
  }

  function submitComposer(frame: Frame) {
    const c = composer;
    if (!c) return;
    const body = c.value.trim();
    if (!body) {
      errorText = "Enter note text before saving.";
      frame.redraw();
      return;
    }
    let writeEdit: NoteWrite;
    try {
      if (c.kind === "add") {
        const parsed = parseNoteScopeInput(c.scope);
        writeEdit =
          parsed.scope === "line"
            ? {
                action: "add",
                scope: "line",
                side: parsed.side,
                start: parsed.start,
                end: parsed.end,
                kind: c.noteKind,
                text: body,
              }
            : {
                action: "add",
                scope: parsed.scope,
                kind: c.noteKind,
                text: body,
              };
      } else if (c.kind === "reply") {
        writeEdit = { action: "reply", id: c.threadId, text: body };
      } else {
        writeEdit = { action: "edit", id: c.threadId, message: c.messageId, text: body };
      }
    } catch (err) {
      errorText = err instanceof Error ? err.message : String(err);
      frame.redraw();
      return;
    }

    composer = undefined;
    errorText = "";
    void shell.notes
      .write(writeEdit)
      .then(
        () => {
          status =
            c.kind === "add"
              ? "Note added."
              : c.kind === "reply"
                ? "Reply added."
                : "Note updated.";
          cb.onNotesChanged?.();
          return loadNotes(frame);
        },
        (err: unknown) => {
          errorText = err instanceof Error ? err.message : String(err);
        },
      )
      .finally(() => frame.redraw());
  }

  function jumpToThread(frame: Frame, threadId: string) {
    errorText = "";
    void shell.notes
      .jump(threadId)
      .then(
        (target) => {
          close();
          cb.onOpenReview();
          cb.onJumpToNote?.(target);
        },
        (err: unknown) => {
          errorText = err instanceof Error ? err.message : String(err);
        },
      )
      .finally(() => frame.redraw());
  }

  function draw(frame: Frame, palette: Palette) {
    if (!mode) return;

    if (mode === "revisions") {
      Dialog.Root(
        frame,
        {
          id: "revisions-panel",
          open: true,
          title: ` Revisions · ${printable(revFile?.identity.path ?? "")} `,
          onOpenChange: (open) => {
            if (!open) close();
          },
        },
        (dialog) =>
          Dialog.Content(
            dialog,
            center(
              frame.rect,
              Math.min(100, frame.rect.columns - 2),
              Math.min(24, frame.rect.rows - 2),
            ),
            ({ rect }) => {
              const [top, main, foot] = split(rect, "rows", [1, -1, 1]);
              text(
                frame,
                top!.x,
                top!.y,
                errorText ||
                  (pickedFirst
                    ? `Base selected: #${pickedFirst.revision} — press Enter on a second revision to compare`
                    : "Press Space to pick base revision, or Enter to compare against previous"),
                errorText ? palette.error : palette.muted,
                top,
              );
              const box = drawBox(frame.cells, main!, {
                title: ` Filelog (${revisions.length}) `,
                style: frame.styles.style(palette.borderFocused),
              });
              if (loading || !revisions.length) {
                text(
                  frame,
                  box.x + 1,
                  box.y,
                  loading ? "Loading revision history…" : "No revisions found.",
                  palette.muted,
                  box,
                );
              } else {
                FastList.Root(
                  frame,
                  {
                    id: "revisions-list",
                    label: "Revisions",
                    count: revisions.length,
                    index: revIndex,
                    onIndexChange: (n) => {
                      revIndex = n;
                    },
                    onActivate: (i) => {
                      const second = revisions[i];
                      if (!second || !revFile) return;
                      const first = pickedFirst ?? revisions[i + 1];
                      if (!first) {
                        errorText = "No earlier revision to compare against.";
                        return;
                      }
                      const before = Math.min(first.revision, second.revision);
                      const after = Math.max(first.revision, second.revision);
                      if (before === after) {
                        errorText = "Pick two different revisions.";
                        return;
                      }
                      const source = revisionReview(revFile.identity, before, after);
                      close();
                      cb.onOpenReview();
                      void shell.openReview(source);
                    },
                    trackStyle: palette.scrollbarTrack,
                    thumbStyle: palette.scrollbarThumb,
                    drawRow: ({ index: i, rect: r, highlighted, focused }) => {
                      const rev = revisions[i]!;
                      const isPicked = pickedFirst?.revision === rev.revision;
                      if (highlighted)
                        paintRow(
                          frame,
                          r,
                          focused ? palette.rowHighlightFocused : palette.rowHighlight,
                        );
                      let x = text(
                        frame,
                        r.x,
                        r.y,
                        isPicked ? "★ " : "  ",
                        isPicked ? palette.warning : palette.muted,
                        r,
                      );
                      x = text(
                        frame,
                        x,
                        r.y,
                        `#${String(rev.revision).padEnd(4)} `,
                        palette.primary,
                        r,
                      );
                      x = text(
                        frame,
                        x,
                        r.y,
                        `CL ${String(rev.change).padEnd(7)} `,
                        palette.muted,
                        r,
                      );
                      x = text(frame, x, r.y, `${rev.action.padEnd(8)} `, palette.warning, r);
                      x = text(
                        frame,
                        x,
                        r.y,
                        `${printable(rev.author).padEnd(10)} `,
                        palette.muted,
                        r,
                      );
                      text(
                        frame,
                        x,
                        r.y,
                        truncate(printable(rev.description), Math.max(1, r.x + r.columns - x)),
                        highlighted && focused ? palette.rowHighlightFocused : palette.text,
                        r,
                      );
                    },
                  },
                  (l) => FastList.Content(l, box),
                );
              }
              text(
                frame,
                foot!.x,
                foot!.y,
                "Space pick base · Enter compare · j/k move · Esc close",
                palette.muted,
                foot,
              );
            },
          ),
      );

      const trap = frame.traps.pop();
      if (trap) {
        frame.traps.push((key: Key) => {
          if (key.name === "char" && key.alone && key.text === " ") {
            const cur = revisions[revIndex];
            if (cur) pickedFirst = pickedFirst?.revision === cur.revision ? undefined : cur;
            return true;
          }
          return trap(key);
        });
      }
      return;
    }

    // Notes mode
    const rows = list?.rows ?? [];
    Dialog.Root(
      frame,
      {
        id: "notes-panel",
        open: true,
        title: ` Review Notes (${rows.length}) `,
        dismissible: !composer && !confirmDelete && exported === undefined,
        onOpenChange: (open) => {
          if (!open) close();
        },
      },
      (dialog) =>
        Dialog.Content(
          dialog,
          center(
            frame.rect,
            Math.min(104, frame.rect.columns - 2),
            Math.min(26, frame.rect.rows - 2),
          ),
          ({ rect }) => {
            const [top, main, foot] = split(rect, "rows", [1, -1, 1]);
            text(
              frame,
              top!.x,
              top!.y,
              printable(errorText || status || "Local review notes"),
              errorText ? palette.error : palette.muted,
              top,
            );

            if (exported !== undefined) {
              const lines = exported.split("\n");
              let y = main!.y;
              for (const line of lines) {
                if (y >= main!.y + main!.rows) break;
                text(
                  frame,
                  main!.x,
                  y++,
                  truncate(printable(line), main!.columns),
                  palette.text,
                  main,
                );
              }
              text(
                frame,
                foot!.x,
                foot!.y,
                "y copy export · Esc back to notes",
                palette.muted,
                foot,
              );
              return;
            }

            if (confirmDelete) {
              text(
                frame,
                main!.x + 1,
                main!.y + 1,
                "Delete this note message?",
                palette.warning,
                main,
              );
              text(frame, foot!.x, foot!.y, "y delete · n / Esc cancel", palette.warning, foot);
              return;
            }

            if (composer) {
              let y = main!.y + 1;
              if (composer.kind === "add") {
                const kindBadge = `[${composer.noteKind}]`;
                text(
                  frame,
                  main!.x + 1,
                  y++,
                  `New note ${kindBadge} (Ctrl+K cycles kind) · Scope (change, file, old N[-M], new N[-M]):`,
                  palette.primary,
                  main,
                );
                Input.Root(
                  frame,
                  {
                    id: "note-scope",
                    label: "Note scope",
                    value: composer.scope,
                    onValueChange: (v) => {
                      if (composer?.kind === "add") composer.scope = v;
                    },
                    onSubmit: () => submitComposer(frame),
                  },
                  (input) =>
                    Input.Field(input, {
                      x: main!.x + 1,
                      y: y++,
                      columns: Math.max(10, main!.columns - 2),
                      rows: 1,
                    }),
                );
                y++;
                text(
                  frame,
                  main!.x + 1,
                  y++,
                  "Note text (Enter newline · Ctrl+S save):",
                  palette.muted,
                  main,
                );
              } else {
                text(
                  frame,
                  main!.x + 1,
                  y++,
                  composer.kind === "reply"
                    ? "Reply to thread (Enter newline · Ctrl+S save):"
                    : "Edit note message (Enter newline · Ctrl+S save):",
                  palette.primary,
                  main,
                );
                y++;
              }

              const areaRows = Math.max(3, main!.y + main!.rows - y - 1);
              Textarea.Root(
                frame,
                {
                  id: "note-compose",
                  label: "Note text",
                  value: composer.value,
                  submitShortcut: "mod+enter",
                  onValueChange: (v) => {
                    if (composer) composer.value = v;
                  },
                  onSubmit: () => submitComposer(frame),
                },
                (area) =>
                  Textarea.Field(area, {
                    x: main!.x + 1,
                    y,
                    columns: Math.max(10, main!.columns - 2),
                    rows: areaRows,
                  }),
              );
              text(
                frame,
                foot!.x,
                foot!.y,
                composer.kind === "add"
                  ? "Tab scope/text · Ctrl+K kind · Ctrl+S save · Esc cancel"
                  : "Ctrl+S save · Esc cancel",
                palette.muted,
                foot,
              );
              return;
            }

            const [left, right] = split(
              main!,
              "columns",
              [Math.floor(main!.columns * 0.45), -1],
              1,
            );
            const leftBox = drawBox(frame.cells, left!, {
              title: " Threads ",
              style: frame.styles.style(palette.borderFocused),
            });
            if (!rows.length) {
              text(
                frame,
                leftBox.x + 1,
                leftBox.y,
                loading ? "Loading notes…" : "No notes yet. Press a to add one.",
                palette.muted,
                leftBox,
              );
            } else {
              FastList.Root(
                frame,
                {
                  id: "notes-list",
                  label: "Notes",
                  count: rows.length,
                  index: noteIndex,
                  onIndexChange: (n) => {
                    noteIndex = n;
                  },
                  onActivate: (i) => {
                    const target = rows[i];
                    if (target && target.available) jumpToThread(frame, target.id);
                  },
                  trackStyle: palette.scrollbarTrack,
                  thumbStyle: palette.scrollbarThumb,
                  drawRow: ({ index: i, rect: r, highlighted, focused }) => {
                    const note = rows[i]!;
                    if (highlighted)
                      paintRow(
                        frame,
                        r,
                        focused ? palette.rowHighlightFocused : palette.rowHighlight,
                      );
                    const mark = note.resolved ? "✓ " : "● ";
                    const x = text(
                      frame,
                      r.x,
                      r.y,
                      mark,
                      note.resolved ? palette.success : palette.warning,
                      r,
                    );
                    const loc =
                      note.scope === "line" && note.placement && typeof note.placement === "object"
                        ? ` L${note.placement.start}${note.placement.end !== note.placement.start ? `-${note.placement.end}` : ""}`
                        : note.placement === "outdated"
                          ? " (outdated)"
                          : "";
                    text(
                      frame,
                      x,
                      r.y,
                      truncate(
                        printable(`[${note.kind}] ${note.title}${loc} (${note.messageCount})`),
                        Math.max(1, r.x + r.columns - x),
                      ),
                      highlighted && focused ? palette.rowHighlightFocused : palette.text,
                      r,
                    );
                  },
                },
                (l) => FastList.Content(l, leftBox),
              );
            }

            const rightBox = drawBox(frame.cells, right!, {
              title: " Messages ",
              style: frame.styles.style(palette.border),
            });
            const current = rows[noteIndex];
            if (current) {
              let y = rightBox.y;
              for (const [mIdx, msg] of current.messages.entries()) {
                if (y >= rightBox.y + rightBox.rows) break;
                text(
                  frame,
                  rightBox.x,
                  y++,
                  truncate(`#${mIdx + 1} · ${current.kind}`, rightBox.columns),
                  palette.primary,
                  rightBox,
                );
                for (const rawLine of msg.text.split("\n")) {
                  for (const line of wrap(printable(rawLine), Math.max(1, rightBox.columns))) {
                    if (y >= rightBox.y + rightBox.rows) break;
                    text(frame, rightBox.x, y++, line, palette.text, rightBox);
                  }
                }
                y++;
              }
            } else {
              text(frame, rightBox.x + 1, rightBox.y, "Select a thread.", palette.muted, rightBox);
            }

            text(
              frame,
              foot!.x,
              foot!.y,
              "Enter jump · a add · r reply · e edit · x resolve · d delete · m md · p txt · Esc close",
              palette.muted,
              foot,
            );
          },
        ),
    );

    const trap = frame.traps.pop();
    if (trap) {
      frame.traps.push((key: Key) => {
        if (exported !== undefined) {
          if (matchesShortcut(key, "y")) {
            cb.onCopy?.(exported, "Copied exported notes");
            status = "Copied exported notes to clipboard.";
            exported = undefined;
            return true;
          }
          if (key.name === "escape") {
            exported = undefined;
            return true;
          }
          return true;
        }
        if (confirmDelete) {
          if (matchesShortcut(key, "y")) {
            const target = confirmDelete;
            confirmDelete = undefined;
            void shell.notes
              .write({ action: "delete", id: target.threadId, message: target.messageId })
              .then(
                () => {
                  cb.onNotesChanged?.();
                  return loadNotes(frame);
                },
                (err: unknown) => {
                  errorText = err instanceof Error ? err.message : String(err);
                },
              )
              .finally(() => frame.redraw());
            return true;
          }
          if (matchesShortcut(key, "n") || key.name === "escape") {
            confirmDelete = undefined;
            return true;
          }
          return true;
        }
        if (composer) {
          if (key.name === "escape") {
            composer = undefined;
            return true;
          }
          if (matchesShortcut(key, "ctrl+s")) {
            submitComposer(frame);
            return true;
          }
          if (composer.kind === "add" && matchesCommand(key, "notes.kind", bindings)) {
            const next = (NOTE_KINDS.indexOf(composer.noteKind) + 1) % NOTE_KINDS.length;
            composer.noteKind = NOTE_KINDS[next]!;
            return true;
          }
          return trap(key);
        }
        const cur = rows[noteIndex];
        if (matchesCommand(key, "notes.add", bindings)) {
          composer = { kind: "add", scope: defaultAddScope, noteKind: "comment", value: "" };
          return true;
        }
        if (cur && matchesCommand(key, "notes.reply", bindings)) {
          composer = { kind: "reply", threadId: cur.id, value: "" };
          return true;
        }
        if (cur && cur.messages[0] && matchesCommand(key, "notes.edit", bindings)) {
          const msg = cur.messages[cur.messages.length - 1]!;
          composer = { kind: "edit", threadId: cur.id, messageId: msg.id, value: msg.text };
          return true;
        }
        if (cur && matchesCommand(key, "notes.resolve", bindings)) {
          void shell.notes
            .write({ action: "resolve", id: cur.id, resolved: !cur.resolved })
            .then(() => {
              cb.onNotesChanged?.();
              return loadNotes(frame);
            })
            .finally(() => frame.redraw());
          return true;
        }
        if (cur && cur.messages[0] && matchesCommand(key, "notes.delete", bindings)) {
          confirmDelete = { threadId: cur.id, messageId: cur.messages[0].id };
          return true;
        }
        const exportMd = matchesCommand(key, "notes.markdown", bindings);
        const exportTxt = !exportMd && matchesCommand(key, "notes.text", bindings);
        if (exportMd || exportTxt) {
          void shell.notes
            .export(exportMd ? "markdown" : "text")
            .then(
              (out) => {
                exported = out;
              },
              (err: unknown) => {
                errorText = err instanceof Error ? err.message : String(err);
              },
            )
            .finally(() => frame.redraw());
          return true;
        }
        return trap(key);
      });
    }
  }

  return {
    openNotes,
    openRevisions,
    close,
    isOpen: () => mode !== undefined,
    draw,
  };
}
