import {
  parseNewWorkspace,
  workspaceChoices,
  type BindingOverrides,
  type ShellController,
  type StreamSummary,
  type WorkspaceDraft,
  type WorkspaceEdit,
  type WorkspaceSpec,
} from "@rip4/core";
import {
  center,
  createFilter,
  Dialog,
  drawBox,
  drawMatches,
  Form,
  Input,
  matchesShortcut,
  paint,
  split,
  text,
  Textarea,
  truncate,
  wrap,
  type FormField,
  type Frame,
  type Key,
} from "tui";
import { printable } from "../diff-rows.ts";
import { FastList, paintRow } from "../fast-list.ts";
import { matchesCommand } from "../keymap.ts";
import {
  drawDropShadow,
  drawKeyHints,
  enableOutsideDismiss,
  onSurface,
  wrapTopLayerKeys,
} from "../modal-chrome.ts";
import type { Palette } from "../theme.ts";

export interface WorkspacesPanel {
  openSwitcher(): void;
  openManager(): void;
  openCreate(): void;
  openEditor(client?: string, frame?: Frame): void;
  openDelete(client?: string): void;
  openStreams(frame?: Frame): void;
  close(): void;
  isOpen(): boolean;
  draw(frame: Frame, palette: Palette): void;
}

export function createWorkspacesPanel(
  shell: ShellController,
  onSync: () => void,
  bindings: BindingOverrides = {},
): WorkspacesPanel {
  let mode: "switcher" | "manager" | "streams" | "create" | "edit" | undefined;
  let query = "";
  const filter = createFilter();
  let index = 0;
  let streams: readonly StreamSummary[] = [];
  let streamsLoading = false;
  let busy = false;
  let confirmDelete: string | undefined;
  let createForm = { name: "", root: "", stream: "", template: "" };
  let editSpec: WorkspaceSpec | undefined;
  let editLoading = false;
  let editForm = { root: "", description: "", options: "", lineEnd: "", stream: "", view: "" };
  let pendingEdit: WorkspaceEdit | undefined;
  let editAbort: AbortController | undefined;
  let errorText = "";
  let status = "";

  function openSwitcher() {
    mode = "switcher";
    query = "";
    index = 0;
    errorText = "";
  }

  function openManager() {
    mode = "manager";
    index = 0;
    confirmDelete = undefined;
    pendingEdit = undefined;
    errorText = "";
    status = "";
  }

  function openCreate() {
    createForm = { name: "", root: "", stream: "", template: "" };
    confirmDelete = undefined;
    pendingEdit = undefined;
    errorText = "";
    status = "";
    mode = "create";
  }

  function openDelete(client?: string) {
    const target = client ?? shell.getSnapshot().client;
    if (!target) return;
    mode = "manager";
    pendingEdit = undefined;
    errorText = "";
    status = "";
    confirmDelete = target;
  }

  function openEditor(client?: string, frame?: Frame) {
    const target = client ?? shell.getSnapshot().client;
    const svc = shell.workspaceService;
    if (!target || !svc) {
      errorText = "Workspace service unavailable.";
      return;
    }
    editAbort?.abort();
    const ac = new AbortController();
    editAbort = ac;
    mode = "edit";
    editSpec = undefined;
    pendingEdit = undefined;
    editLoading = true;
    errorText = "";
    status = "";
    frame?.redraw();
    void svc
      .details(target, ac.signal)
      .then(
        (spec) => {
          if (editAbort !== ac) return;
          editSpec = spec;
          editForm = {
            root: spec.root,
            description: spec.fields.Description?.trim() ?? "",
            options: spec.options,
            lineEnd: spec.lineEnd,
            stream: spec.stream ?? "",
            view: spec.view.join("\n"),
          };
        },
        (err: unknown) => {
          if (editAbort === ac && (err as Error)?.name !== "AbortError") {
            errorText = err instanceof Error ? err.message : String(err);
          }
        },
      )
      .finally(() => {
        if (editAbort === ac) {
          editAbort = undefined;
          editLoading = false;
          frame?.redraw();
        }
      });
  }

  function openStreams(frame?: Frame) {
    mode = "streams";
    index = 0;
    errorText = "";
    streamsLoading = true;
    frame?.redraw();
    const svc = shell.workspaceService;
    if (!svc) {
      streamsLoading = false;
      errorText = "Workspace service unavailable.";
      return;
    }
    void svc
      .listStreams()
      .then(
        (list) => {
          streams = list;
        },
        (err: unknown) => {
          errorText = err instanceof Error ? err.message : String(err);
        },
      )
      .finally(() => {
        streamsLoading = false;
        frame?.redraw();
      });
  }

  function close() {
    editAbort?.abort();
    editAbort = undefined;
    mode = undefined;
    confirmDelete = undefined;
    pendingEdit = undefined;
    editSpec = undefined;
  }

  function draw(frame: Frame, palette: Palette) {
    if (!mode) return;
    const snapshot = shell.getSnapshot();

    if (mode === "switcher") {
      const choices = workspaceChoices(snapshot);
      const searchLines = choices.map(
        (c) => `${c.workspace.client} ${c.workspace.Stream ?? ""} ${c.workspace.Root}`,
      );
      filter.update(searchLines, query, 4);
      const count = filter.count;
      index = Math.max(0, Math.min(index, Math.max(0, count - 1)));

      const pick = () => {
        if (count <= 0) return;
        const chosen = choices[filter.at(index)];
        if (!chosen) return;
        close();
        if (chosen.workspace.client !== snapshot.client) {
          void shell.switchWorkspace(chosen.workspace.client);
        }
      };

      const switcherRect = center(
        frame.rect,
        Math.min(78, frame.rect.columns - 2),
        Math.min(18, Math.max(9, choices.length + 7), frame.rect.rows - 2),
      );
      drawDropShadow(frame, switcherRect, palette);

      Dialog.Root(
        frame,
        {
          id: "ws-switcher",
          label: "Switch workspace",
          open: true,
          title: ` Switch workspace (${count}/${choices.length}) `,
          glyphs: palette.glyphs,
          style: { bg: palette.overlay.bg ?? "#181d26" },
          onOpenChange: (open) => {
            if (!open) close();
          },
          keys: (key: Key) => {
            if (key.name === "down" || matchesShortcut(key, "ctrl+n")) {
              if (count > 0) index = (index + 1) % count;
              return true;
            }
            if (key.name === "up" || matchesShortcut(key, "ctrl+p")) {
              if (count > 0) index = (index - 1 + count) % count;
              return true;
            }
            return false;
          },
        },
        (dialog) =>
          Dialog.Content(dialog, switcherRect, ({ rect }) => {
            paint(frame, rect, palette.overlay);
            const innerX = rect.x + 1;
            const innerW = Math.max(12, rect.columns - 2);
            const [top, divTop, listRect, divBot, foot] = split(
              { x: innerX, y: rect.y, columns: innerW, rows: rect.rows },
              "rows",
              [1, 1, -1, 1, 1],
            );
            paint(frame, top!, palette.inputBg);
            text(frame, top!.x, top!.y, " ❯ ", onSurface(palette.inputBg, palette.primary), top);
            Input.Root(
              frame,
              {
                id: "ws-filter-input",
                label: "Filter workspaces",
                autoFocus: true,
                placeholder: "Type to fuzzy-filter workspaces…",
                value: query,
                onValueChange: (v) => {
                  query = v;
                  index = 0;
                },
                onSubmit: pick,
              },
              (input) =>
                Input.Field(input, {
                  x: top!.x + 3,
                  y: top!.y,
                  columns: Math.max(8, top!.columns - 3),
                  rows: 1,
                }),
            );
            text(
              frame,
              rect.x,
              divTop!.y,
              "─".repeat(rect.columns),
              onSurface(palette.overlay, palette.border),
              rect,
            );

            if (count === 0) {
              text(
                frame,
                listRect!.x + 1,
                listRect!.y + 1,
                "No matching workspaces.",
                onSurface(palette.overlay, palette.muted),
                listRect,
              );
            } else {
              for (let r = 0; r < listRect!.rows && r < count; r++) {
                const rowIdx = r;
                const orig = filter.at(rowIdx);
                const item = choices[orig]!;
                const rRect = {
                  x: listRect!.x,
                  y: listRect!.y + r,
                  columns: listRect!.columns,
                  rows: 1,
                };
                const hi = rowIdx === index;
                const rowSurface = hi ? palette.overlayHover : palette.overlay;
                paint(frame, rRect, rowSurface);
                text(
                  frame,
                  rRect.x,
                  rRect.y,
                  hi ? "▎" : " ",
                  onSurface(rowSurface, hi ? palette.primary : palette.overlay),
                  rRect,
                );
                const mark = item.current ? "● " : "  ";
                const x = text(
                  frame,
                  rRect.x + 2,
                  rRect.y,
                  mark,
                  onSurface(rowSurface, item.current ? palette.success : palette.muted),
                  rRect,
                );
                const label = `${printable(item.workspace.client)}${item.workspace.Stream ? `  ${printable(item.workspace.Stream)}` : ""}${item.workspace.remote ? "  (remote)" : ""}`;
                drawMatches(
                  frame,
                  x,
                  rRect.y,
                  truncate(label, Math.max(1, rRect.x + rRect.columns - x)),
                  query,
                  hi ? palette.overlayHover : onSurface(rowSurface, palette.text),
                  rRect,
                  palette.match,
                );
              }
            }
            text(
              frame,
              rect.x,
              divBot!.y,
              "─".repeat(rect.columns),
              onSurface(palette.overlay, palette.border),
              rect,
            );
            drawKeyHints(
              frame,
              foot!,
              [
                { key: "↑/↓", label: "select" },
                { key: "↵", label: "switch" },
                { key: "Esc", label: "close" },
              ],
              palette,
              palette.overlay,
            );
          }),
      );
      enableOutsideDismiss(frame, { onClose: close });
      return;
    }

    if (mode === "streams") {
      Dialog.Root(
        frame,
        {
          id: "ws-streams",
          open: true,
          title: ` Streams (${streams.length}) `,
          onOpenChange: (open) => {
            if (!open) close();
          },
        },
        (dialog) =>
          Dialog.Content(
            dialog,
            center(
              frame.rect,
              Math.min(92, frame.rect.columns - 2),
              Math.min(22, frame.rect.rows - 2),
            ),
            ({ rect }) => {
              const [body, foot] = split(rect, "rows", [-1, 1]);
              if (streamsLoading || !streams.length) {
                text(
                  frame,
                  body!.x + 1,
                  body!.y + 1,
                  errorText || (streamsLoading ? "Loading streams…" : "No streams found."),
                  errorText ? palette.error : palette.muted,
                  body,
                );
              } else {
                FastList.Root(
                  frame,
                  {
                    id: "streams-list",
                    label: "Streams",
                    count: streams.length,
                    index,
                    onIndexChange: (n) => {
                      index = n;
                    },
                    trackStyle: palette.scrollbarTrack,
                    thumbStyle: palette.scrollbarThumb,
                    drawRow: ({ index: i, rect: r, highlighted, focused }) => {
                      const s = streams[i]!;
                      if (highlighted)
                        paintRow(
                          frame,
                          r,
                          focused ? palette.rowHighlightFocused : palette.rowHighlight,
                        );
                      const x = text(
                        frame,
                        r.x,
                        r.y,
                        `${(s.type ?? "").padEnd(12)} `,
                        palette.primary,
                        r,
                      );
                      text(
                        frame,
                        x,
                        r.y,
                        truncate(
                          printable(`${s.path}  ${s.name ?? ""}`),
                          Math.max(1, r.x + r.columns - x),
                        ),
                        highlighted && focused ? palette.rowHighlightFocused : palette.text,
                        r,
                      );
                    },
                  },
                  (list) => FastList.Content(list, body!),
                );
              }
              text(frame, foot!.x, foot!.y, "j/k move · Esc close", palette.muted, foot);
            },
          ),
      );
      enableOutsideDismiss(frame, { onClose: close });
      return;
    }

    if (mode === "create") {
      const formFields: readonly FormField[] = [
        { name: "name", label: "Workspace name", required: true, placeholder: "dev-main" },
        {
          name: "root",
          label: "Local root directory",
          required: true,
          placeholder: "/path/to/workspace",
        },
        { name: "stream", label: "Stream (optional)", placeholder: "//depot/main" },
        {
          name: "template",
          label: "Template workspace (optional)",
          placeholder: "existing-client",
        },
      ];

      const submitCreate = () => {
        const svc = shell.workspaceService;
        if (!svc || busy) return;
        busy = true;
        errorText = "";
        try {
          const name = createForm.name.trim();
          const root = createForm.root.trim();
          if (!name || !root) throw new Error("Workspace name and local root are required");
          const parsed = parseNewWorkspace(createForm);
          const draft = {
            name,
            root,
            options: "noallwrite noclobber nocompress unlocked nomodtime normdir",
            lineEnd: "local",
            ...(parsed.stream ? { stream: parsed.stream } : {}),
            view: parsed.stream ? [] : [`//depot/... //${name}/...`],
          };
          void svc
            .create(draft, parsed.template)
            .then(
              () => {
                status = `Created workspace ${name}`;
                mode = "manager";
                shell.refresh();
              },
              (err: unknown) => {
                errorText = err instanceof Error ? err.message : String(err);
              },
            )
            .finally(() => {
              busy = false;
              frame.redraw();
            });
        } catch (err) {
          errorText = err instanceof Error ? err.message : String(err);
          busy = false;
        }
      };

      Dialog.Root(
        frame,
        {
          id: "ws-create",
          open: true,
          title: " Create workspace ",
          dismissible: !busy,
          onOpenChange: (open) => {
            if (!open) mode = "manager";
          },
        },
        (dialog) =>
          Dialog.Content(
            dialog,
            center(
              frame.rect,
              Math.min(72, frame.rect.columns - 2),
              Math.min(17, frame.rect.rows - 2),
            ),
            ({ rect }) => {
              const formRows = Math.max(8, rect.rows - (errorText ? 3 : 2));
              Form.Root(
                frame,
                {
                  id: "ws-create-form",
                  label: "Create workspace",
                  disabled: busy,
                  fields: formFields,
                  values: {
                    name: createForm.name,
                    root: createForm.root,
                    stream: createForm.stream,
                    template: createForm.template,
                  },
                  onValuesChange: (values) => {
                    createForm.name = values.name ?? "";
                    createForm.root = values.root ?? "";
                    createForm.stream = values.stream ?? "";
                    createForm.template = values.template ?? "";
                  },
                  onSubmit: submitCreate,
                  onCancel: () => {
                    if (!busy) mode = "manager";
                  },
                },
                (form) =>
                  Form.Content(form, {
                    x: rect.x,
                    y: rect.y,
                    columns: rect.columns,
                    rows: formRows,
                  }),
              );
              if (errorText)
                text(
                  frame,
                  rect.x,
                  rect.y + rect.rows - 2,
                  truncate(printable(errorText), rect.columns),
                  palette.error,
                  rect,
                );
              text(
                frame,
                rect.x,
                rect.y + rect.rows - 1,
                busy ? "Creating…" : "Tab next field · Enter create · Esc back",
                palette.muted,
                rect,
              );
            },
          ),
      );
      return;
    }

    if (mode === "edit") {
      const applyEdit = (edit: WorkspaceEdit, confirmed: boolean) => {
        const svc = shell.workspaceService;
        if (!svc || busy) return;
        busy = true;
        errorText = "";
        void svc
          .update(edit, confirmed)
          .then(
            () => {
              status = `Updated workspace ${edit.original.name}`;
              pendingEdit = undefined;
              editSpec = undefined;
              mode = "manager";
              shell.refresh();
            },
            (err: unknown) => {
              errorText = err instanceof Error ? err.message : String(err);
            },
          )
          .finally(() => {
            busy = false;
            frame.redraw();
          });
      };

      const prepareEdit = () => {
        const svc = shell.workspaceService;
        if (!svc || !editSpec || busy) return;
        errorText = "";
        try {
          const stream = editForm.stream.trim();
          const view = editForm.view
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter(Boolean);
          const draft: WorkspaceDraft = {
            name: editSpec.name,
            root: editForm.root.trim(),
            description: editForm.description,
            options: editForm.options.trim(),
            lineEnd: editForm.lineEnd.trim(),
            ...(stream ? { stream } : {}),
            view: stream ? [] : view,
          };
          const plan = svc.reviewEdit(editSpec, draft);
          if (plan.impact) {
            pendingEdit = plan;
          } else {
            applyEdit(plan, false);
          }
        } catch (err) {
          errorText = err instanceof Error ? err.message : String(err);
        }
      };

      Dialog.Root(
        frame,
        {
          id: "ws-edit",
          open: true,
          title: editSpec ? ` Edit workspace: ${printable(editSpec.name)} ` : " Edit workspace ",
          dismissible: !busy && !pendingEdit,
          onOpenChange: (open) => {
            if (!open) {
              pendingEdit = undefined;
              editSpec = undefined;
              mode = "manager";
            }
          },
        },
        (dialog) =>
          Dialog.Content(
            dialog,
            center(
              frame.rect,
              Math.min(86, frame.rect.columns - 2),
              Math.min(24, frame.rect.rows - 2),
            ),
            ({ rect }) => {
              if (editLoading || !editSpec) {
                text(
                  frame,
                  rect.x + 1,
                  rect.y + 1,
                  errorText || "Loading workspace specification…",
                  errorText ? palette.error : palette.muted,
                  rect,
                );
                text(frame, rect.x, rect.y + rect.rows - 1, "Esc back", palette.muted, rect);
                return;
              }

              if (pendingEdit) {
                const [body, foot] = split(rect, "rows", [-1, 1]);
                let y = body!.y;
                text(
                  frame,
                  body!.x,
                  y++,
                  `Confirm workspace edit for "${printable(pendingEdit.original.name)}"`,
                  palette.warning,
                  body,
                );
                if (pendingEdit.impact) {
                  for (const line of wrap(
                    printable(pendingEdit.impact),
                    Math.max(10, body!.columns),
                  )) {
                    if (y >= body!.y + body!.rows - 1) break;
                    text(frame, body!.x, y++, line, palette.text, body);
                  }
                }
                y++;
                if (pendingEdit.removedMappings.length && y < body!.y + body!.rows) {
                  text(frame, body!.x, y++, "Removed mappings:", palette.error, body);
                  for (const line of pendingEdit.removedMappings.slice(0, 4)) {
                    if (y >= body!.y + body!.rows) break;
                    text(
                      frame,
                      body!.x + 2,
                      y++,
                      truncate(`- ${printable(line)}`, Math.max(1, body!.columns - 2)),
                      palette.error,
                      body,
                    );
                  }
                }
                if (pendingEdit.addedMappings.length && y < body!.y + body!.rows) {
                  text(frame, body!.x, y++, "Added mappings:", palette.success, body);
                  for (const line of pendingEdit.addedMappings.slice(0, 4)) {
                    if (y >= body!.y + body!.rows) break;
                    text(
                      frame,
                      body!.x + 2,
                      y++,
                      truncate(`+ ${printable(line)}`, Math.max(1, body!.columns - 2)),
                      palette.success,
                      body,
                    );
                  }
                }
                if (errorText && y < body!.y + body!.rows) {
                  text(frame, body!.x, y, printable(errorText), palette.error, body);
                }
                text(
                  frame,
                  foot!.x,
                  foot!.y,
                  busy ? "Saving…" : "y apply edit · n / Esc back to form",
                  palette.warning,
                  foot,
                );
                return;
              }

              const singleFields = [
                ["root", "Root"],
                ["description", "Description"],
                ["options", "Options"],
                ["lineEnd", "LineEnd"],
                ["stream", "Stream (blank for classic view)"],
              ] as const;

              let y = rect.y;
              for (const [key, label] of singleFields) {
                if (y + 2 >= rect.y + rect.rows - 3) break;
                text(frame, rect.x, y, label, palette.muted, rect);
                Input.Root(
                  frame,
                  {
                    id: `ws-edit-${key}`,
                    label,
                    disabled: busy,
                    required: key === "root",
                    value: editForm[key],
                    onValueChange: (v) => {
                      if (!busy) editForm[key] = v;
                    },
                    onSubmit: prepareEdit,
                    onKey: (k) => {
                      if (matchesShortcut(k, "ctrl+s")) {
                        prepareEdit();
                        return true;
                      }
                      return false;
                    },
                  },
                  (input) =>
                    Input.Field(input, { x: rect.x, y: y + 1, columns: rect.columns, rows: 1 }),
                );
                y += 2;
              }

              const footerRows = errorText ? 2 : 1;
              const viewRows = Math.max(2, rect.y + rect.rows - footerRows - y - 1);
              text(
                frame,
                rect.x,
                y,
                "View mappings (one per line · Ctrl+S review/save)",
                palette.muted,
                rect,
              );
              Textarea.Root(
                frame,
                {
                  id: "ws-edit-view",
                  label: "View mappings",
                  disabled: busy,
                  value: editForm.view,
                  submitShortcut: "mod+enter",
                  onValueChange: (v) => {
                    if (!busy) editForm.view = v;
                  },
                  onSubmit: prepareEdit,
                  onKey: (k) => {
                    if (matchesShortcut(k, "ctrl+s")) {
                      prepareEdit();
                      return true;
                    }
                    return false;
                  },
                },
                (area) =>
                  Textarea.Field(area, {
                    x: rect.x,
                    y: y + 1,
                    columns: rect.columns,
                    rows: viewRows,
                  }),
              );

              if (errorText) {
                text(
                  frame,
                  rect.x,
                  rect.y + rect.rows - 2,
                  truncate(printable(errorText), rect.columns),
                  palette.error,
                  rect,
                );
              }
              text(
                frame,
                rect.x,
                rect.y + rect.rows - 1,
                busy ? "Saving…" : "Tab next field · Ctrl+S review/save · Esc back",
                palette.muted,
                rect,
              );
            },
          ),
      );

      wrapTopLayerKeys(frame, (key: Key, trap) => {
        if (pendingEdit) {
          if (matchesShortcut(key, "y")) {
            applyEdit(pendingEdit, true);
            return true;
          }
          if (matchesShortcut(key, "n") || key.name === "escape") {
            pendingEdit = undefined;
            return true;
          }
          return true;
        }
        if (matchesShortcut(key, "ctrl+s")) {
          prepareEdit();
          return true;
        }
        return trap(key);
      });
      return;
    }

    // Manager mode
    const list = snapshot.workspaces;
    index = Math.max(0, Math.min(index, Math.max(0, list.length - 1)));
    Dialog.Root(
      frame,
      {
        id: "ws-manager",
        open: true,
        title: ` Workspaces (${list.length}) `,
        dismissible: !busy && !confirmDelete,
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
              printable(errorText || status || `Active workspace: ${snapshot.client}`),
              errorText ? palette.error : palette.muted,
              top,
            );
            if (confirmDelete) {
              text(
                frame,
                main!.x + 1,
                main!.y + 1,
                `Delete workspace "${printable(confirmDelete)}" from server? (Local files are kept.)`,
                palette.warning,
                main,
              );
              text(frame, foot!.x, foot!.y, "y delete · n / Esc cancel", palette.warning, foot);
              return;
            }
            const box = drawBox(frame.cells, main!, {
              title: " Client Workspaces ",
              style: frame.styles.style(palette.borderFocused),
            });
            FastList.Root(
              frame,
              {
                id: "ws-mgr-list",
                label: "Workspaces",
                count: list.length,
                index,
                onIndexChange: (n) => {
                  index = n;
                },
                onActivate: (i) => {
                  const ws = list[i];
                  if (ws) {
                    close();
                    void shell.switchWorkspace(ws.client);
                  }
                },
                trackStyle: palette.scrollbarTrack,
                thumbStyle: palette.scrollbarThumb,
                drawRow: ({ index: i, rect: r, highlighted, focused }) => {
                  const ws = list[i]!;
                  if (highlighted)
                    paintRow(
                      frame,
                      r,
                      focused ? palette.rowHighlightFocused : palette.rowHighlight,
                    );
                  const active = ws.client === snapshot.client;
                  let x = text(
                    frame,
                    r.x,
                    r.y,
                    active ? "● " : "  ",
                    active ? palette.success : palette.muted,
                    r,
                  );
                  x = text(
                    frame,
                    x,
                    r.y,
                    `${printable(ws.client).padEnd(22)} `,
                    highlighted && focused ? palette.rowHighlightFocused : palette.text,
                    r,
                  );
                  text(
                    frame,
                    x,
                    r.y,
                    truncate(
                      printable(`${ws.Stream ?? ""}  ${ws.Root}${ws.remote ? " (remote)" : ""}`),
                      Math.max(1, r.x + r.columns - x),
                    ),
                    palette.muted,
                    r,
                  );
                },
              },
              (l) => FastList.Content(l, box),
            );
            text(
              frame,
              foot!.x,
              foot!.y,
              "Enter switch · a create · e edit · s sync · d delete · l streams · Esc close",
              palette.muted,
              foot,
            );
          },
        ),
    );

    enableOutsideDismiss(frame, {
      dismissible: !busy && !confirmDelete,
      onClose: close,
    });
    wrapTopLayerKeys(frame, (key: Key, trap) => {
      if (confirmDelete) {
        if (matchesShortcut(key, "y")) {
          const target = confirmDelete;
          confirmDelete = undefined;
          const svc = shell.workspaceService;
          if (svc) {
            busy = true;
            void svc
              .remove(target)
              .then(
                () => {
                  status = `Deleted workspace ${target}`;
                  shell.refresh();
                },
                (err: unknown) => {
                  errorText = err instanceof Error ? err.message : String(err);
                },
              )
              .finally(() => {
                busy = false;
                frame.redraw();
              });
          }
          return true;
        }
        if (matchesShortcut(key, "n") || key.name === "escape") {
          confirmDelete = undefined;
          return true;
        }
        return true;
      }
      if (matchesCommand(key, "workspaces.new", bindings)) {
        openCreate();
        return true;
      }
      if (matchesCommand(key, "workspaces.edit", bindings)) {
        const ws = list[index];
        if (ws) openEditor(ws.client, frame);
        return true;
      }
      if (matchesCommand(key, "workspaces.sync", bindings)) {
        close();
        onSync();
        return true;
      }
      if (matchesCommand(key, "workspaces.streams", bindings)) {
        openStreams(frame);
        return true;
      }
      if (matchesCommand(key, "workspaces.delete", bindings)) {
        const ws = list[index];
        if (ws) confirmDelete = ws.client;
        return true;
      }
      return trap(key);
    });
  }

  return {
    openSwitcher,
    openManager,
    openCreate,
    openEditor,
    openDelete,
    openStreams,
    close,
    isOpen: () => mode !== undefined,
    draw,
  };
}
