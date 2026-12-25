import {
  activeProviderOf,
  type AiProviderConfig,
  type AiProviderKind,
  type BindingOverrides,
  type NoteScope,
  type Placement,
  type ShellController,
} from "@rip4/core";
import {
  center,
  createMarkdown,
  Dialog,
  drawBox,
  drawLines,
  Input,
  matchesShortcut,
  paint,
  ScrollArea,
  split,
  text,
  Textarea,
  truncate,
  wrap,
  type Frame,
  type Key,
} from "tui";
import { printable } from "../diff-rows.ts";
import { FastList, paintRow } from "../fast-list.ts";
import { createPromptHistory } from "../input-history.ts";
import { matchesCommand } from "../keymap.ts";
import { enableOutsideDismiss, onSurface, wrapTopLayerKeys } from "../modal-chrome.ts";
import type { Palette } from "../theme.ts";

export interface AiJumpTarget {
  readonly side?: "old" | "new";
  readonly placement?: Placement;
}

export interface AskLaunchContext {
  readonly scope: NoteScope;
  readonly scopeLabel: string;
  readonly selectedCode?: string;
  readonly findingId?: string;
}

export interface AiReviewPanelCallbacks {
  readonly onOpenReview: () => void;
  readonly onJumpToFinding?: (target: AiJumpTarget) => void;
  readonly onNotesChanged?: () => void;
  readonly onCopy?: (text: string, label: string) => void;
}

export interface AiReviewPanel {
  openReview(frame?: Frame): void;
  openAsk(ctx: AskLaunchContext, frame?: Frame): void;
  openConfig(frame?: Frame): void;
  close(): void;
  isOpen(): boolean;
  draw(frame: Frame, palette: Palette): void;
}

type PanelMode = "review" | "ask" | "config" | "export";

interface ConfigDraft {
  id: string;
  name: string;
  kind: AiProviderKind;
  model: string;
  effort: string;
  baseUrl: string;
  envVar: string;
  apiKey: string;
  allowWorkspaceRead: boolean;
  includeProjectRules: boolean;
  exportMode: "undismissed" | "accepted";
}

const EFFORT_LEVELS = ["default", "low", "medium", "high", "xhigh"] as const;

export function createAiReviewPanel(
  shell: ShellController,
  callbacks: AiReviewPanelCallbacks,
  bindings: BindingOverrides = {},
): AiReviewPanel {
  let mode: PanelMode | undefined;
  let tab: "findings" | "asks" = "findings";
  let findingIndex = 0;
  let askIndex = 0;
  let confirmClear = false;
  let exportPreview = "";
  let statusLine = "";
  let errorLine = "";

  // Ask About state
  let askContext: AskLaunchContext | undefined;
  let askInput = "";
  const askHistory = createPromptHistory({
    read: () => askInput,
    write: (value) => {
      askInput = value;
    },
  });

  // Config editor state
  let configDraft: ConfigDraft | undefined;
  let configTesting = false;

  function close() {
    mode = undefined;
    confirmClear = false;
    exportPreview = "";
    errorLine = "";
    statusLine = "";
  }

  function buildDraftFromConfig(providerId?: string): ConfigDraft {
    const snap = shell.ai.getSnapshot();
    const provider = activeProviderOf(snap.config, providerId);
    return {
      id: provider.id,
      name: provider.name,
      kind: provider.kind,
      model: provider.model,
      effort: provider.effort ?? "default",
      baseUrl: provider.baseUrl ?? "https://api.openai.com/v1",
      envVar:
        provider.envVar ?? (provider.kind === "gateway" ? "AI_GATEWAY_API_KEY" : "OPENAI_API_KEY"),
      apiKey: "",
      allowWorkspaceRead: snap.config.allowWorkspaceRead,
      includeProjectRules: snap.config.includeProjectRules,
      exportMode: snap.config.exportMode,
    };
  }

  function openReview(frame?: Frame) {
    mode = "review";
    confirmClear = false;
    exportPreview = "";
    errorLine = "";
    statusLine = "";
    void shell.ai.syncReview().finally(() => frame?.redraw());
  }

  function openAsk(ctx: AskLaunchContext, frame?: Frame) {
    mode = "ask";
    askContext = ctx;
    askInput = "";
    errorLine = "";
    statusLine = "";
    void shell.ai.syncReview().finally(() => frame?.redraw());
  }

  function openConfig(frame?: Frame) {
    mode = "config";
    errorLine = "";
    statusLine = "";
    void shell.ai.loadConfig().then(
      () => {
        configDraft = buildDraftFromConfig();
        frame?.redraw();
      },
      (err: unknown) => {
        errorLine = err instanceof Error ? err.message : String(err);
        configDraft = buildDraftFromConfig();
        frame?.redraw();
      },
    );
  }

  function submitAsk(frame: Frame) {
    const q = askInput.trim();
    if (!q || !askContext) {
      errorLine = "Enter a question before submitting.";
      frame.redraw();
      return;
    }
    const ctx = askContext;
    askHistory.record(q);
    askInput = "";
    errorLine = "";
    statusLine = "Asking AI reviewer…";
    frame.redraw();
    void shell.ai
      .askAbout({
        question: q,
        scope: ctx.scope,
        ...(ctx.selectedCode ? { selectedCode: ctx.selectedCode } : {}),
        ...(ctx.findingId ? { findingId: ctx.findingId } : {}),
      })
      .then(
        () => {
          statusLine = "Answer saved.";
          askIndex = Math.max(0, shell.ai.getSnapshot().asks.length - 1);
          tab = "asks";
        },
        (err: unknown) => {
          errorLine = err instanceof Error ? err.message : String(err);
        },
      )
      .finally(() => frame.redraw());
  }

  async function saveConfigDraft(frame: Frame) {
    const d = configDraft;
    if (!d) return;
    errorLine = "";
    statusLine = "Saving configuration…";
    frame.redraw();
    try {
      const provider: AiProviderConfig = {
        id: d.id.trim() || (d.kind === "gateway" ? "gateway" : "openai"),
        name: d.name.trim() || (d.kind === "gateway" ? "Vercel AI Gateway" : "OpenAI Compatible"),
        kind: d.kind,
        model: d.model.trim(),
        ...(d.effort && d.effort !== "default" ? { effort: d.effort } : {}),
        ...(d.kind === "openai-compatible" ? { baseUrl: d.baseUrl.trim() } : {}),
        ...(d.envVar.trim() ? { envVar: d.envVar.trim() } : {}),
        requiresApiKey: d.kind === "gateway" || !d.baseUrl.trim().startsWith("http://localhost"),
      };
      await shell.ai.saveProvider(provider, true);
      await shell.ai.updateConfig({
        allowWorkspaceRead: d.allowWorkspaceRead,
        includeProjectRules: d.includeProjectRules,
        exportMode: d.exportMode,
      });
      if (d.apiKey.trim()) {
        const keyStatus = await shell.ai.setApiKey(provider.id, d.apiKey.trim());
        d.apiKey = "";
        statusLine = `Saved settings & API key in ${keyStatus.keychainBackend} (${keyStatus.maskedPreview ?? "set"}).`;
      } else {
        statusLine = `Saved settings for ${provider.name} (${provider.model}).`;
      }
    } catch (err) {
      errorLine = err instanceof Error ? err.message : String(err);
      statusLine = "";
    }
    frame.redraw();
  }

  function runCopyAll(frame: Frame) {
    errorLine = "";
    void shell.ai.exportForAgent().then(
      ({ markdown, payload }) => {
        exportPreview = markdown;
        const fCount = payload.findings.length;
        const nCount = payload.notes.length;
        const label = `Copied review for agent (${fCount} AI, ${nCount} notes)`;
        callbacks.onCopy?.(markdown, label);
        statusLine = label;
        mode = "export";
        frame.redraw();
      },
      (err: unknown) => {
        errorLine = err instanceof Error ? err.message : String(err);
        frame.redraw();
      },
    );
  }

  function drawExportPreview(frame: Frame, palette: Palette) {
    Dialog.Root(
      frame,
      {
        id: "ai-export-preview",
        open: true,
        title: " Formatted Agent Feedback (Copied) ",
        dismissible: false,
        onOpenChange: (open) => {
          if (!open) mode = "review";
        },
      },
      (dialog) =>
        Dialog.Content(
          dialog,
          center(
            frame.rect,
            Math.min(104, Math.max(46, frame.rect.columns - 4)),
            Math.min(34, Math.max(14, frame.rect.rows - 4)),
          ),
          ({ rect }) => {
            const [bodyRect, hintRect] = split(rect, "rows", [-1, 1]);
            const wrapped = wrap(exportPreview, Math.max(10, bodyRect!.columns));
            for (let i = 0; i < Math.min(wrapped.length, bodyRect!.rows); i++) {
              text(
                frame,
                bodyRect!.x,
                bodyRect!.y + i,
                printable(wrapped[i]!),
                palette.text,
                bodyRect,
              );
            }
            text(
              frame,
              hintRect!.x,
              hintRect!.y,
              truncate("y Copy again · Esc Back to AI review", hintRect!.columns),
              palette.muted,
              hintRect,
            );
          },
        ),
    );
    wrapTopLayerKeys(frame, (key: Key) => {
      if (matchesShortcut(key, "escape")) {
        mode = "review";
        return true;
      }
      if (key.text === "y") {
        callbacks.onCopy?.(exportPreview, "Copied agent feedback");
        statusLine = "Copied agent feedback to clipboard.";
        return true;
      }
      return true;
    });
  }

  function drawAskView(frame: Frame, palette: Palette) {
    const snap = shell.ai.getSnapshot();
    const ctx = askContext;
    const latestAsk = snap.asks[snap.asks.length - 1];
    Dialog.Root(
      frame,
      {
        id: "ai-ask-dialog",
        open: true,
        title: ` Ask AI · ${printable(ctx?.scopeLabel ?? "Review")} `,
        dismissible: false,
        onOpenChange: (open) => {
          if (!open) {
            if (snap.asking) shell.ai.cancel();
            mode = undefined;
          }
        },
      },
      (dialog) =>
        Dialog.Content(
          dialog,
          center(
            frame.rect,
            Math.min(98, Math.max(50, frame.rect.columns - 4)),
            Math.min(30, Math.max(16, frame.rect.rows - 4)),
          ),
          ({ rect }) => {
            const [topRect, inputRect, answerRect, hintRect] = split(rect, "rows", [2, 5, -1, 1]);
            const active = activeProviderOf(snap.config);
            text(
              frame,
              topRect!.x,
              topRect!.y,
              truncate(
                `Model: ${active.model} · Context: ${printable(ctx?.scopeLabel ?? "review")}`,
                topRect!.columns,
              ),
              palette.muted,
              topRect,
            );
            if (errorLine) {
              text(
                frame,
                topRect!.x,
                topRect!.y + 1,
                truncate(printable(errorLine), topRect!.columns),
                palette.error,
                topRect,
              );
            } else {
              text(
                frame,
                topRect!.x,
                topRect!.y + 1,
                truncate(
                  snap.asking ? snap.statusMessage || "Thinking…" : statusLine || "Read-only Q&A",
                  topRect!.columns,
                ),
                snap.asking ? palette.warning : palette.secondary,
                topRect,
              );
            }

            const inputBox = drawBox(frame.cells, inputRect!, {
              border: palette.boxBorder,
              title: " Question (Ctrl+S submit) ",
              style: frame.styles.style(palette.borderFocused),
              titleStyle: frame.styles.style(palette.titleFocused),
            });
            Textarea.Root(
              frame,
              {
                id: "ai-ask/question",
                label: "Ask AI question",
                value: askInput,
                submitShortcut: "mod+enter",
                onValueChange: (next) => {
                  askInput = next;
                },
                onKey: (key) => askHistory.keys(key),
                onSubmit: () => submitAsk(frame),
              },
              (area) => Textarea.Field(area, inputBox),
            );

            const ansBox = drawBox(frame.cells, answerRect!, {
              border: palette.boxBorder,
              title: snap.asking ? " Streaming Answer… " : " Latest Answer ",
              style: frame.styles.style(palette.border),
              titleStyle: frame.styles.style(palette.title),
            });
            paint(frame, ansBox, palette.surface);
            const bodyText = snap.asking
              ? snap.streamText || "Waiting for model response…"
              : latestAsk
                ? `**Q:** ${latestAsk.question}\n\n${latestAsk.answer}`
                : ctx?.selectedCode
                  ? `Selected snippet:\n\`\`\`\n${ctx.selectedCode}\n\`\`\``
                  : "Type your question above and press `Ctrl+S`.";
            const md = createMarkdown(frame.styles, {
              ...palette.tui,
              code: onSurface(palette.surface, palette.tui.code),
              heading: onSurface(palette.surface, palette.titleFocused),
              muted: onSurface(palette.surface, palette.muted),
              link: onSurface(palette.surface, palette.primary),
            });
            const mdLines = md.lines(printable(bodyText), Math.max(10, ansBox.columns - 1));
            ScrollArea.Root(
              frame,
              {
                id: "ai-ask/answer",
                label: "AI Answer",
                total: mdLines.length,
                stickToEnd: snap.asking,
                focusable: false,
                glyphs: palette.glyphs,
                style: palette.surface,
              },
              (scroll) => {
                ScrollArea.Viewport(scroll, ansBox, ({ rect: vp, state }) => {
                  drawLines(frame, vp, mdLines, state.offset.get());
                });
              },
            );

            text(
              frame,
              hintRect!.x,
              hintRect!.y,
              truncate(
                snap.asking
                  ? "x Cancel · Esc Close"
                  : "Ctrl+S Ask · Ctrl+P Promote answer to note · Ctrl+A AI panel · Esc Close",
                hintRect!.columns,
              ),
              palette.muted,
              hintRect,
            );
          },
        ),
    );
    wrapTopLayerKeys(frame, (key: Key) => {
      if (matchesShortcut(key, "escape")) {
        if (snap.asking) shell.ai.cancel();
        mode = undefined;
        return true;
      }
      if (matchesShortcut(key, "ctrl+s")) {
        submitAsk(frame);
        return true;
      }
      if (snap.asking && key.text === "x") {
        shell.ai.cancel();
        return true;
      }
      if (matchesShortcut(key, "ctrl+a")) {
        mode = "review";
        return true;
      }
      if (matchesShortcut(key, "ctrl+p") && latestAsk && !snap.asking) {
        void shell.ai.promoteAskToNote(latestAsk.id).then(
          () => {
            statusLine = "Promoted Q&A to local review note.";
            callbacks.onNotesChanged?.();
            frame.redraw();
          },
          (err: unknown) => {
            errorLine = err instanceof Error ? err.message : String(err);
            frame.redraw();
          },
        );
        return true;
      }
      return false;
    });
  }

  function drawConfigView(frame: Frame, palette: Palette) {
    const snap = shell.ai.getSnapshot();
    const draft = (configDraft ??= buildDraftFromConfig());
    Dialog.Root(
      frame,
      {
        id: "ai-config-dialog",
        open: true,
        title: " Configure AI Provider & Secure API Key ",
        dismissible: false,
        onOpenChange: (open) => {
          if (!open) mode = "review";
        },
      },
      (dialog) =>
        Dialog.Content(
          dialog,
          center(
            frame.rect,
            Math.min(92, Math.max(54, frame.rect.columns - 4)),
            Math.min(26, Math.max(18, frame.rect.rows - 4)),
          ),
          ({ rect }) => {
            const [metaRect, formRect, footerRect] = split(rect, "rows", [3, -1, 2]);
            const ks = snap.providerStatus;
            const keySummary =
              ks.source === "keychain"
                ? `OS Keychain (${ks.maskedPreview ?? "set"})`
                : ks.source === "env"
                  ? `Env ${ks.envVar} (${ks.maskedPreview ?? "set"})`
                  : "Not configured";
            text(
              frame,
              metaRect!.x,
              metaRect!.y,
              truncate(
                `Provider: ${draft.id} [${draft.kind}] · Key: ${keySummary} · Keychain: ${ks.keychainAvailable ? ks.keychainBackend : "unavailable (env fallback)"}`,
                metaRect!.columns,
              ),
              ks.configured ? palette.success : palette.warning,
              metaRect,
            );
            text(
              frame,
              metaRect!.x,
              metaRect!.y + 1,
              truncate(
                `Effort: ${draft.effort} · Workspace read: ${draft.allowWorkspaceRead ? "ON" : "OFF"} · Rules: ${draft.includeProjectRules ? "ON" : "OFF"} · Export: ${draft.exportMode}`,
                metaRect!.columns,
              ),
              palette.secondary,
              metaRect,
            );
            if (errorLine) {
              text(
                frame,
                metaRect!.x,
                metaRect!.y + 2,
                truncate(printable(errorLine), metaRect!.columns),
                palette.error,
                metaRect,
              );
            } else if (statusLine) {
              text(
                frame,
                metaRect!.x,
                metaRect!.y + 2,
                truncate(printable(statusLine), metaRect!.columns),
                palette.success,
                metaRect,
              );
            }

            const fields: Array<{
              id: string;
              label: string;
              value: string;
              onChange: (v: string) => void;
              mask?: boolean;
              required?: boolean;
              error?: string;
              description?: string;
              placeholder?: string;
            }> = [
              {
                id: "ai-cfg/model",
                label: "Model ID",
                value: draft.model,
                required: true,
                ...(draft.model.trim() === "" ? { error: "Model ID is required" } : {}),
                onChange: (v) => {
                  draft.model = v;
                },
                placeholder: draft.kind === "gateway" ? "anthropic/claude-sonnet-4.5" : "gpt-4.1",
              },
              ...(draft.kind === "openai-compatible"
                ? [
                    {
                      id: "ai-cfg/baseurl",
                      label: "Base URL",
                      value: draft.baseUrl,
                      required: true,
                      ...(draft.baseUrl.trim() !== "" && !/^https?:\/\//i.test(draft.baseUrl.trim())
                        ? { error: "URL must start with http:// or https://" }
                        : {}),
                      onChange: (v: string) => {
                        draft.baseUrl = v;
                      },
                      placeholder: "https://api.openai.com/v1",
                    },
                  ]
                : []),
              {
                id: "ai-cfg/envvar",
                label: "Env Var Fallback",
                value: draft.envVar,
                onChange: (v) => {
                  draft.envVar = v;
                },
                placeholder: draft.kind === "gateway" ? "AI_GATEWAY_API_KEY" : "OPENAI_API_KEY",
              },
              {
                id: "ai-cfg/apikey",
                label: "New API Key (stored in OS Keychain)",
                value: draft.apiKey,
                onChange: (v) => {
                  draft.apiKey = v;
                },
                mask: true,
                description: "Redacted in agent snapshots · stored securely in OS Keychain",
                placeholder: "Leave blank to keep existing key",
              },
            ];

            let y = formRect!.y;
            const bottom = formRect!.y + formRect!.rows;
            for (const f of fields) {
              if (y + 1 >= bottom) break;
              const labelX = text(
                frame,
                formRect!.x,
                y,
                `${f.label}:`,
                f.error ? palette.error : palette.muted,
                formRect,
              );
              if (f.required) text(frame, labelX, y, " *", palette.error, formRect);
              y++;
              const inputSlot = { x: formRect!.x, y: y++, columns: formRect!.columns, rows: 1 };
              const showMsg = (f.error !== undefined || f.description !== undefined) && y < bottom;
              const msgSlot = { x: formRect!.x, y, columns: formRect!.columns, rows: 1 };
              if (showMsg) y++;
              Input.Root(
                frame,
                {
                  id: f.id,
                  label: f.label,
                  disabled: configTesting,
                  ...(f.mask ? { agent: "secret" as const } : {}),
                  ...(f.required ? { required: true } : {}),
                  ...(f.error !== undefined ? { error: f.error } : {}),
                  ...(f.description !== undefined ? { description: f.description } : {}),
                  value: f.mask ? "•".repeat(f.value.length) : f.value,
                  placeholder: f.placeholder ?? "",
                  onValueChange: (next) => {
                    if (!f.mask) {
                      f.onChange(next);
                      return;
                    }
                    if (next.length < f.value.length) {
                      f.onChange(f.value.slice(0, next.length));
                    } else if (next.length > f.value.length) {
                      f.onChange(f.value + next.slice(f.value.length));
                    }
                  },
                  onSubmit: () => {
                    void saveConfigDraft(frame);
                  },
                  onKey: (k) => {
                    if (matchesShortcut(k, "ctrl+s")) {
                      void saveConfigDraft(frame);
                      return true;
                    }
                    return false;
                  },
                },
                (input) => {
                  Input.Field(input, inputSlot);
                  if (showMsg) Input.Message(input, msgSlot);
                },
              );
            }

            text(
              frame,
              footerRect!.x,
              footerRect!.y,
              truncate(
                "Ctrl+S Save · Ctrl+P Switch provider · Ctrl+T Test · Ctrl+W Workspace read · Ctrl+E Export mode",
                footerRect!.columns,
              ),
              palette.muted,
              footerRect,
            );
            text(
              frame,
              footerRect!.x,
              footerRect!.y + 1,
              truncate(
                "Ctrl+L Clear keychain key · Ctrl+R Effort level · Tab Next field · Esc Back",
                footerRect!.columns,
              ),
              palette.muted,
              footerRect,
            );
          },
        ),
    );
    wrapTopLayerKeys(frame, (key: Key) => {
      if (matchesShortcut(key, "escape")) {
        mode = "review";
        return true;
      }
      if (matchesShortcut(key, "ctrl+s")) {
        void saveConfigDraft(frame);
        return true;
      }
      if (matchesShortcut(key, "ctrl+p")) {
        const providers = snap.config.providers;
        const idx = providers.findIndex((p) => p.id === draft.id);
        const next = providers[(idx + 1) % providers.length]!;
        configDraft = buildDraftFromConfig(next.id);
        statusLine = `Switched draft to ${next.name} (${next.kind}). Press Ctrl+S to save.`;
        return true;
      }
      if (matchesShortcut(key, "ctrl+w")) {
        draft.allowWorkspaceRead = !draft.allowWorkspaceRead;
        statusLine = `Workspace read ${draft.allowWorkspaceRead ? "enabled" : "disabled"}. Press Ctrl+S to save.`;
        return true;
      }
      if (matchesShortcut(key, "ctrl+e")) {
        draft.exportMode = draft.exportMode === "undismissed" ? "accepted" : "undismissed";
        statusLine = `Export mode: ${draft.exportMode}. Press Ctrl+S to save.`;
        return true;
      }
      if (matchesShortcut(key, "ctrl+r")) {
        const curIdx = EFFORT_LEVELS.indexOf(draft.effort as (typeof EFFORT_LEVELS)[number]);
        draft.effort = EFFORT_LEVELS[(curIdx + 1) % EFFORT_LEVELS.length]!;
        statusLine = `Reasoning effort: ${draft.effort}. Press Ctrl+S to save.`;
        return true;
      }
      if (matchesShortcut(key, "ctrl+l")) {
        void shell.ai.clearApiKey(draft.id).then(
          () => {
            draft.apiKey = "";
            statusLine = `Cleared keychain key for "${draft.id}".`;
            frame.redraw();
          },
          (err: unknown) => {
            errorLine = err instanceof Error ? err.message : String(err);
            frame.redraw();
          },
        );
        return true;
      }
      if (matchesShortcut(key, "ctrl+t") && !configTesting) {
        configTesting = true;
        statusLine = "Testing provider connection…";
        errorLine = "";
        frame.redraw();
        void shell.ai
          .testConnection(draft.id)
          .then((res) => {
            if (res.ok) statusLine = res.message;
            else errorLine = res.message;
          })
          .catch((err: unknown) => {
            errorLine = err instanceof Error ? err.message : String(err);
          })
          .finally(() => {
            configTesting = false;
            frame.redraw();
          });
        return true;
      }
      return false;
    });
  }

  function draw(frame: Frame, palette: Palette) {
    if (!mode) return;
    if (mode === "export") {
      drawExportPreview(frame, palette);
      return;
    }
    if (mode === "ask") {
      drawAskView(frame, palette);
      return;
    }
    if (mode === "config") {
      drawConfigView(frame, palette);
      return;
    }

    const snap = shell.ai.getSnapshot();
    const active = activeProviderOf(snap.config);
    const activeProfile =
      snap.profiles.find((p) => p.id === snap.config.activeProfileId) ?? snap.profiles[0]!;
    const findings = snap.findings;
    const asks = snap.asks;
    findingIndex = Math.min(findingIndex, Math.max(0, findings.length - 1));
    askIndex = Math.min(askIndex, Math.max(0, asks.length - 1));

    Dialog.Root(
      frame,
      {
        id: "ai-review-panel",
        open: true,
        title: ` AI Code Review · ${active.model} · Profile: ${activeProfile.label} `,
        dismissible: !confirmClear,
        onOpenChange: (open) => {
          if (!open) close();
        },
      },
      (dialog) =>
        Dialog.Content(
          dialog,
          center(
            frame.rect,
            Math.min(112, Math.max(58, frame.rect.columns - 4)),
            Math.min(34, Math.max(18, frame.rect.rows - 4)),
          ),
          ({ rect }) => {
            const [headerRect, mainRect, footerRect] = split(rect, "rows", [3, -1, 2]);
            const keyTag = snap.providerStatus.configured
              ? snap.providerStatus.source === "keychain"
                ? "key:keychain"
                : snap.providerStatus.source === "env"
                  ? `key:${snap.providerStatus.envVar}`
                  : "no-key"
              : "KEY MISSING (press c)";
            text(
              frame,
              headerRect!.x,
              headerRect!.y,
              truncate(
                `Provider: ${active.name} · ${keyTag} · Workspace read: ${snap.config.allowWorkspaceRead ? "on" : "off"} · Export: ${snap.config.exportMode}`,
                headerRect!.columns,
              ),
              snap.providerStatus.configured ? palette.secondary : palette.warning,
              headerRect,
            );
            const tabsText = `[Tab] ${tab === "findings" ? "▸ Findings" : "  Findings"} (${findings.length})   ${tab === "asks" ? "▸ Q&A" : "  Q&A"} (${asks.length})`;
            text(frame, headerRect!.x, headerRect!.y + 1, tabsText, palette.primary, headerRect);

            const banner = errorLine || snap.error || statusLine || snap.statusMessage;
            if (banner) {
              text(
                frame,
                headerRect!.x,
                headerRect!.y + 2,
                truncate(printable(banner), headerRect!.columns),
                errorLine || snap.error
                  ? palette.error
                  : snap.running
                    ? palette.warning
                    : palette.success,
                headerRect,
              );
            } else if (snap.lastRun?.summary) {
              const s = snap.lastRun.summary;
              text(
                frame,
                headerRect!.x,
                headerRect!.y + 2,
                truncate(
                  `Summary: ${s.correctness ? `[${s.correctness}] ` : ""}${printable(s.explanation)}`,
                  headerRect!.columns,
                ),
                palette.text,
                headerRect,
              );
            }

            const [listRect, detailRect] = split(
              mainRect!,
              mainRect!.columns >= 84 ? "columns" : "rows",
              mainRect!.columns >= 84 ? [Math.floor(mainRect!.columns * 0.48), -1] : [-1, -1],
            );

            const listBox = drawBox(frame.cells, listRect!, {
              border: palette.boxBorder,
              title:
                tab === "findings" ? ` Findings (${findings.length}) ` : ` Q&A (${asks.length}) `,
              style: frame.styles.style(palette.border),
              titleStyle: frame.styles.style(palette.title),
            });
            const detailBox = drawBox(frame.cells, detailRect!, {
              border: palette.boxBorder,
              title: " Details ",
              style: frame.styles.style(palette.border),
              titleStyle: frame.styles.style(palette.title),
            });

            if (tab === "findings") {
              if (!findings.length) {
                const msg = snap.running
                  ? snap.statusMessage || "Running AI review…"
                  : "No AI findings yet. Press r to review this changelist, f for current file, or c to configure.";
                const wrapped = wrap(msg, Math.max(10, listBox.columns));
                for (let i = 0; i < Math.min(wrapped.length, listBox.rows); i++) {
                  text(frame, listBox.x, listBox.y + i, wrapped[i]!, palette.muted, listBox);
                }
              } else {
                FastList.Root(
                  frame,
                  {
                    id: "ai-review/findings",
                    label: "Findings",
                    count: findings.length,
                    index: findingIndex,
                    onIndexChange: (next) => {
                      findingIndex = next;
                    },
                    onActivate: () => {
                      const chosen = findings[findingIndex];
                      if (!chosen || chosen.scope === "change") return;
                      void shell.ai.jumpToFinding(chosen.id).then(
                        (target) => {
                          close();
                          callbacks.onOpenReview();
                          callbacks.onJumpToFinding?.(target);
                        },
                        (err: unknown) => {
                          errorLine = err instanceof Error ? err.message : String(err);
                          frame.redraw();
                        },
                      );
                    },
                    trackStyle: palette.scrollbarTrack,
                    thumbStyle: palette.scrollbarThumb,
                    drawRow: ({ index, rect: r, highlighted, focused }) => {
                      const item = findings[index]!;
                      if (highlighted) {
                        paintRow(
                          frame,
                          r,
                          focused ? palette.rowHighlightFocused : palette.rowHighlight,
                        );
                      }
                      const mark =
                        item.status === "accepted"
                          ? "✓"
                          : item.status === "dismissed"
                            ? "×"
                            : item.severity === "important"
                              ? "◆"
                              : "◇";
                      const style =
                        item.status === "dismissed"
                          ? palette.muted
                          : item.status === "accepted"
                            ? palette.success
                            : item.severity === "important"
                              ? palette.error
                              : palette.warning;
                      const loc =
                        item.scope === "line" && item.startLine
                          ? `:${item.startLine}`
                          : item.scope === "file"
                            ? " (file)"
                            : " (CL)";
                      const fileShort = item.fileLabel.split("/").pop() ?? item.fileLabel;
                      text(
                        frame,
                        r.x,
                        r.y,
                        truncate(`${mark} ${fileShort}${loc} ${printable(item.title)}`, r.columns),
                        highlighted ? palette.rowHighlightFocused : style,
                        r,
                      );
                    },
                  },
                  (list) => FastList.Content(list, listBox),
                );
              }

              const selected = findings[findingIndex];
              const detailLines: string[] = [];
              if (selected) {
                detailLines.push(
                  `[${selected.severity} · ${selected.kind} · ${selected.status}]`,
                  `${selected.fileLabel}${selected.scope === "line" && selected.startLine ? ` (${selected.side ?? "new"} L${selected.startLine}${selected.endLine && selected.endLine !== selected.startLine ? `-${selected.endLine}` : ""})` : ""}`,
                  "",
                  selected.title,
                  ...(selected.body && selected.body !== selected.title ? ["", selected.body] : []),
                  ...(selected.reasoning ? ["", `Reasoning: ${selected.reasoning}`] : []),
                  ...(selected.suggestedCode
                    ? ["", "Suggested code:", selected.suggestedCode]
                    : []),
                  ...(selected.promotedNoteId ? ["", "(Promoted to local notes)"] : []),
                );
              } else if (snap.lastRun?.summary) {
                detailLines.push(
                  snap.lastRun.summary.correctness
                    ? `Verdict: ${snap.lastRun.summary.correctness}`
                    : "",
                  snap.lastRun.summary.explanation,
                );
              } else if (snap.streamText) {
                detailLines.push(snap.streamText);
              }
              const wrappedDetail = wrap(
                detailLines
                  .filter((l, i, arr) => l !== "" || (i > 0 && arr[i - 1] !== ""))
                  .join("\n"),
                Math.max(10, detailBox.columns),
              );
              for (let i = 0; i < Math.min(wrappedDetail.length, detailBox.rows); i++) {
                text(
                  frame,
                  detailBox.x,
                  detailBox.y + i,
                  printable(wrappedDetail[i]!),
                  palette.text,
                  detailBox,
                );
              }
            } else {
              if (!asks.length) {
                text(
                  frame,
                  listBox.x,
                  listBox.y,
                  truncate("No Q&A yet. Press q to ask about this review.", listBox.columns),
                  palette.muted,
                  listBox,
                );
              } else {
                FastList.Root(
                  frame,
                  {
                    id: "ai-review/asks",
                    label: "Q&A",
                    count: asks.length,
                    index: askIndex,
                    onIndexChange: (next) => {
                      askIndex = next;
                    },
                    trackStyle: palette.scrollbarTrack,
                    thumbStyle: palette.scrollbarThumb,
                    drawRow: ({ index, rect: r, highlighted, focused }) => {
                      const item = asks[index]!;
                      if (highlighted) {
                        paintRow(
                          frame,
                          r,
                          focused ? palette.rowHighlightFocused : palette.rowHighlight,
                        );
                      }
                      const exportTag = item.includeInExport ? "[export] " : "";
                      text(
                        frame,
                        r.x,
                        r.y,
                        truncate(`${exportTag}${printable(item.question)}`, r.columns),
                        highlighted ? palette.rowHighlightFocused : palette.text,
                        r,
                      );
                    },
                  },
                  (list) => FastList.Content(list, listBox),
                );
              }

              const selectedAsk = asks[askIndex];
              if (selectedAsk) {
                const body = [
                  `Context: ${selectedAsk.fileLabel}`,
                  `Export with review: ${selectedAsk.includeInExport ? "yes (a to toggle)" : "no (a to include)"}`,
                  "",
                  `Q: ${selectedAsk.question}`,
                  "",
                  `A: ${selectedAsk.answer}`,
                ].join("\n");
                const wrappedDetail = wrap(body, Math.max(10, detailBox.columns));
                for (let i = 0; i < Math.min(wrappedDetail.length, detailBox.rows); i++) {
                  text(
                    frame,
                    detailBox.x,
                    detailBox.y + i,
                    printable(wrappedDetail[i]!),
                    palette.text,
                    detailBox,
                  );
                }
              }
            }

            if (confirmClear) {
              text(
                frame,
                footerRect!.x,
                footerRect!.y,
                "Clear all AI findings and Q&A for this review? Press y to confirm, n or Esc to cancel.",
                palette.warning,
                footerRect,
              );
            } else {
              text(
                frame,
                footerRect!.x,
                footerRect!.y,
                truncate(
                  "r Run CL · f Run file · q Ask · Enter Jump · a Accept · d Dismiss · p Promote note · y Copy agent · Y Copy item",
                  footerRect!.columns,
                ),
                palette.muted,
                footerRect,
              );
              text(
                frame,
                footerRect!.x,
                footerRect!.y + 1,
                truncate(
                  "m Cycle profile · c Configure & API key · Shift+D Clear · x Cancel run · Tab Findings/Q&A · Esc Close",
                  footerRect!.columns,
                ),
                palette.muted,
                footerRect,
              );
            }
          },
        ),
    );

    enableOutsideDismiss(frame, {
      dismissible: !confirmClear,
      onClose: close,
    });
    wrapTopLayerKeys(frame, (key: Key) => {
      if (confirmClear) {
        if (key.text === "y") {
          confirmClear = false;
          void shell.ai.clearFindings().finally(() => frame.redraw());
          return true;
        }
        if (key.text === "n" || matchesShortcut(key, "escape")) {
          confirmClear = false;
          return true;
        }
        return true;
      }
      if (matchesShortcut(key, "escape")) {
        close();
        return true;
      }
      if (matchesShortcut(key, "tab")) {
        tab = tab === "findings" ? "asks" : "findings";
        return true;
      }
      if (matchesCommand(key, "ai.cancel", bindings) && (snap.running || snap.asking)) {
        shell.ai.cancel();
        return true;
      }
      if (matchesCommand(key, "ai.run", bindings)) {
        errorLine = "";
        statusLine = "";
        void shell.ai.startReview({ scope: "change" }).catch((err: unknown) => {
          errorLine = err instanceof Error ? err.message : String(err);
          frame.redraw();
        });
        return true;
      }
      if (matchesCommand(key, "ai.run-file", bindings)) {
        errorLine = "";
        statusLine = "";
        void shell.ai.startReview({ scope: "file" }).catch((err: unknown) => {
          errorLine = err instanceof Error ? err.message : String(err);
          frame.redraw();
        });
        return true;
      }
      if (matchesCommand(key, "ai.ask", bindings)) {
        const selFinding = tab === "findings" ? findings[findingIndex] : undefined;
        const paneSnap = shell.getSnapshot();
        const scope: NoteScope =
          selFinding?.scope === "line" &&
          selFinding.fileKey &&
          selFinding.side &&
          selFinding.startLine
            ? {
                kind: "line",
                file: selFinding.fileKey,
                side: selFinding.side,
                start: selFinding.startLine,
                end: selFinding.endLine ?? selFinding.startLine,
              }
            : paneSnap.reviewFile
              ? { kind: "file", file: paneSnap.reviewFile }
              : { kind: "change" };
        openAsk(
          {
            scope,
            scopeLabel: selFinding
              ? `${selFinding.fileLabel} · ${selFinding.title}`
              : paneSnap.reviewFile
                ? (paneSnap.review?.files.find((f) => f.identity.key === paneSnap.reviewFile)
                    ?.identity.path ?? "file")
                : "Changelist",
            ...(selFinding ? { findingId: selFinding.id } : {}),
          },
          frame,
        );
        return true;
      }
      if (matchesCommand(key, "ai.accept", bindings)) {
        if (tab === "findings" && findings[findingIndex]) {
          const cur = findings[findingIndex]!;
          const nextStatus = cur.status === "accepted" ? "pending" : "accepted";
          void shell.ai.setFindingStatus(cur.id, nextStatus).finally(() => frame.redraw());
        } else if (tab === "asks" && asks[askIndex]) {
          void shell.ai.toggleAskExport(asks[askIndex]!.id).finally(() => frame.redraw());
        }
        return true;
      }
      if (
        matchesCommand(key, "ai.dismiss", bindings) &&
        tab === "findings" &&
        findings[findingIndex]
      ) {
        const cur = findings[findingIndex]!;
        const nextStatus = cur.status === "dismissed" ? "pending" : "dismissed";
        void shell.ai.setFindingStatus(cur.id, nextStatus).finally(() => frame.redraw());
        return true;
      }
      if (matchesCommand(key, "ai.promote", bindings)) {
        errorLine = "";
        if (tab === "findings" && findings[findingIndex]) {
          void shell.ai.promoteFindingToNote(findings[findingIndex]!.id).then(
            () => {
              statusLine = "Promoted finding to local notes.";
              callbacks.onNotesChanged?.();
              frame.redraw();
            },
            (err: unknown) => {
              errorLine = err instanceof Error ? err.message : String(err);
              frame.redraw();
            },
          );
        } else if (tab === "asks" && asks[askIndex]) {
          void shell.ai.promoteAskToNote(asks[askIndex]!.id).then(
            () => {
              statusLine = "Promoted Q&A to local notes.";
              callbacks.onNotesChanged?.();
              frame.redraw();
            },
            (err: unknown) => {
              errorLine = err instanceof Error ? err.message : String(err);
              frame.redraw();
            },
          );
        }
        return true;
      }
      if (matchesCommand(key, "ai.copy", bindings)) {
        runCopyAll(frame);
        return true;
      }
      if (
        matchesCommand(key, "ai.copy-one", bindings) &&
        tab === "findings" &&
        findings[findingIndex]
      ) {
        try {
          const md = shell.ai.exportSingleFinding(findings[findingIndex]!.id);
          exportPreview = md;
          callbacks.onCopy?.(md, "Copied finding for agent");
          statusLine = "Copied finding for agent.";
          mode = "export";
        } catch (err) {
          errorLine = err instanceof Error ? err.message : String(err);
        }
        return true;
      }
      if (matchesCommand(key, "ai.profile", bindings)) {
        const idx = snap.profiles.findIndex((p) => p.id === snap.config.activeProfileId);
        const next = snap.profiles[(idx + 1) % snap.profiles.length]!;
        void shell.ai.updateConfig({ activeProfileId: next.id }).then(
          () => {
            statusLine = `Review profile: ${next.label}`;
            frame.redraw();
          },
          (err: unknown) => {
            errorLine = err instanceof Error ? err.message : String(err);
            frame.redraw();
          },
        );
        return true;
      }
      if (matchesCommand(key, "ai.configure", bindings)) {
        openConfig(frame);
        return true;
      }
      if (matchesCommand(key, "ai.clear", bindings)) {
        confirmClear = true;
        return true;
      }
      return false;
    });
  }

  return {
    openReview,
    openAsk,
    openConfig,
    close,
    isOpen: () => mode !== undefined,
    draw,
  };
}
