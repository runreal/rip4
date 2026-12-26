import {
  parseSyncForm,
  summarizeSync,
  syncImpact,
  type ShellController,
  type SyncForm,
  type SyncPlan,
} from "@rip4/core";
import {
  center,
  Dialog,
  Form,
  matchesShortcut,
  ScrollArea,
  text,
  wrap,
  type FormField,
  type Frame,
} from "tui";
import { printable } from "./diff-rows.ts";
import { enableOutsideDismiss, wrapTopLayerKeys } from "./modal-chrome.ts";

const SYNC_MODES = new Set(["normal", "force", "metadata"]);

const SYNC_FIELDS: readonly FormField[] = [
  {
    name: "folder",
    label: "Folder (empty for whole workspace)",
    placeholder: "//depot/path/... or local folder",
  },
  {
    name: "revision",
    label: "Submitted changelist (empty for head)",
    placeholder: "e.g. 1234",
    validate: (value) => {
      const trimmed = value.trim();
      if (!trimmed) return null;
      return /^\d+$/.test(trimmed) && Number(trimmed) > 0
        ? null
        : "Enter a positive changelist number";
    },
  },
  {
    name: "mode",
    label: "Mode (normal, force, metadata)",
    placeholder: "normal",
    validate: (value) => {
      const trimmed = value.trim();
      if (!trimmed || SYNC_MODES.has(trimmed)) return null;
      return "Use normal, force, or metadata";
    },
  },
];

export function createSyncView(shell: ShellController) {
  let form: SyncForm | undefined;
  let plan: SyncPlan | undefined;
  let preview: AbortController | undefined;
  let operation: number | undefined;
  let message = "";

  function open() {
    const snapshot = shell.getSnapshot();
    const workspace = snapshot.workspaces.find((item) => item.client === snapshot.client);
    if (!workspace || workspace.remote || !shell.workspaceService) return;
    form = { mode: "normal" };
    message = "";
  }

  function close() {
    preview?.abort();
    preview = undefined;
    plan = undefined;
    form = undefined;
  }

  function showError(error: unknown) {
    message = error instanceof Error ? error.message : String(error);
  }

  async function load(frame: Frame) {
    if (preview || !form) return;
    const service = shell.workspaceService;
    if (!service) return;
    const request = new AbortController();
    preview = request;
    message = "";
    try {
      const loaded = await service.preview(
        shell.getSnapshot().client,
        parseSyncForm(form),
        request.signal,
      );
      if (preview === request) plan = loaded;
    } catch (error) {
      if (preview === request) showError(error);
    } finally {
      if (preview === request) preview = undefined;
      frame.redraw();
    }
  }

  async function apply(frame: Frame) {
    const confirmed = plan;
    if (!confirmed) return;
    plan = undefined;
    try {
      const sync = shell.executeSync(confirmed, true);
      operation = sync.id;
      message = summarizeSync(await sync.result);
    } catch (error) {
      showError(error);
    } finally {
      operation = undefined;
      frame.redraw();
    }
  }

  function draw(frame: Frame) {
    if (!form) return;
    let canConfirm = false;
    Dialog.Root(
      frame,
      {
        id: "workspace-sync",
        open: true,
        title: " Sync workspace ",
        dismissible: operation === undefined,
        onOpenChange: (value) => {
          if (!value) close();
        },
      },
      (dialog) =>
        Dialog.Content(
          dialog,
          center(frame.rect, Math.min(80, frame.rect.columns), Math.min(23, frame.rect.rows)),
          ({ rect }) => {
            if (rect.rows < 10 || rect.columns < 24) {
              text(frame, rect.x, rect.y, "Resize terminal", frame.theme.muted, rect);
              return;
            }
            if (plan) {
              const columns = Math.max(1, rect.columns - 1);
              const summary = [
                `${plan.client} · ${plan.target} · ${plan.files} files · ${plan.bytes} bytes`,
                plan.root,
                syncImpact(plan.mode),
              ].flatMap((line) => wrap(printable(line), rect.columns));
              if (summary.length + 2 > rect.rows) {
                text(
                  frame,
                  rect.x,
                  rect.y,
                  "Resize terminal to review the sync target",
                  frame.theme.muted,
                  rect,
                );
                return;
              }
              canConfirm = true;
              summary.forEach((line, index) => text(frame, rect.x, rect.y + index, line, 0, rect));
              const lines = plan.sample.flatMap((event) =>
                wrap(
                  printable(
                    event.kind === "file"
                      ? `${event.file.action} ${event.file.depotFile}#${event.file.rev}`
                      : event.message.text,
                  ),
                  columns,
                ),
              );
              ScrollArea.Root(
                frame,
                { id: "sync-preview", label: "Sync preview", lines },
                (scroll) =>
                  ScrollArea.Viewport(scroll, {
                    ...rect,
                    y: rect.y + summary.length,
                    rows: rect.rows - summary.length - 1,
                  }),
              );
              text(
                frame,
                rect.x,
                rect.y + rect.rows - 1,
                "y apply · n/Esc cancel",
                frame.theme.primary,
                rect,
              );
              return;
            }
            if (preview || operation !== undefined) {
              const active = shell.operations.getSnapshot().find((item) => item.id === operation);
              const progress = active?.progress;
              const label = preview
                ? "Previewing sync… Esc cancels"
                : `${active?.phase === "cancelling" ? "Cancelling" : "Syncing"}${progress ? ` · ${progress.done}/${progress.total ?? "?"} ${progress.unit}` : "…"} · x cancels`;
              text(frame, rect.x, rect.y, label, frame.theme.muted, rect);
              return;
            }
            const formRows = Math.min(12, Math.max(6, rect.rows - 2));
            Form.Root(
              frame,
              {
                id: "sync-form",
                label: "Sync options",
                fields: SYNC_FIELDS,
                values: {
                  folder: form?.folder ?? "",
                  revision: form?.revision ?? "",
                  mode: form?.mode ?? "normal",
                },
                onValuesChange: (values) => {
                  form = {
                    folder: values.folder ?? "",
                    revision: values.revision ?? "",
                    mode: values.mode ?? "",
                  };
                },
                onSubmit: () => void load(frame),
                onCancel: () => close(),
              },
              (root) =>
                Form.Content(root, {
                  x: rect.x,
                  y: rect.y,
                  columns: rect.columns,
                  rows: formRows,
                }),
            );
            const msgY = rect.y + Math.min(rect.rows - 2, 10);
            if (message && msgY < rect.y + rect.rows - 1) {
              wrap(printable(message), rect.columns)
                .slice(0, Math.max(1, rect.y + rect.rows - 1 - msgY))
                .forEach((line, index) => {
                  text(frame, rect.x, msgY + index, line, frame.theme.muted, rect);
                });
            }
            text(
              frame,
              rect.x,
              rect.y + rect.rows - 1,
              "Tab next field · Enter preview · Esc close",
              frame.theme.muted,
              rect,
            );
          },
        ),
    );
    enableOutsideDismiss(frame, {
      dismissible: operation === undefined && !plan,
      onClose: close,
    });
    wrapTopLayerKeys(frame, (key, trap) => {
      if (plan && matchesShortcut(key, "n")) {
        close();
        return true;
      }
      if (plan && matchesShortcut(key, "y")) {
        if (canConfirm) void apply(frame);
        return true;
      }
      if (operation !== undefined && matchesShortcut(key, "x")) {
        shell.operations.cancel(operation);
        return true;
      }
      return trap(key);
    });
  }

  return { open, draw };
}
