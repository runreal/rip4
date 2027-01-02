import {
  changeKey,
  command,
  createClipboardFeedbackSink,
  keysFor,
  launchEditor,
  matchesCommandShortcut,
  resolveEditor,
  setAsideText,
  submitTargetForEntry,
  submittedChangeRange,
  toggleThemePolarity,
  type AiFindingView,
  type BindingOverrides,
  type CommandId,
  type ConnectionChallenge,
  type ConnectionManager,
  type ConnectionState,
  type DiffOptions,
  type HistoryFilter,
  type NoteList,
  type NoteScope,
  type ProfileInput,
  type RangeScope,
  type ShellController,
  type ShellSnapshot,
  type SubmitTarget,
  type Theme as CoreTheme,
} from "@rip4/core";
import {
  center,
  createFilter,
  Dialog,
  drawBox,
  drawMatches,
  drawMeter,
  fill,
  Form,
  Input,
  Listbox,
  matchesShortcut,
  paint,
  split,
  text,
  truncate,
  widthOf,
  wrap,
  type FormField,
  type Frame,
  type Key,
  type Rect,
} from "tui";
import { copyToClipboard } from "./clipboard.ts";
import {
  createCommandPaletteState,
  drawCommandPaletteDialog,
  drawKeyGuideDialog,
  resetCommandPaletteState,
  type KeyGuideEntry,
  type KeyGuideTab,
  type PaletteActionItem,
  type PaletteCategory,
} from "./command-palette.ts";
import {
  continuousDiffRows,
  diffRows,
  nextHunkIndex,
  printable,
  semanticDiffRows,
  withInlineAnnotations,
  type ContinuousDiffLayout,
  type DiffLayout,
  type SemanticDiffLayout,
} from "./diff-rows.ts";
import { drawFileHeaderBar, drawSplitDiffRow, drawUnifiedDiffRow } from "./diff-view.ts";
import { FastList, paintRow } from "./fast-list.ts";
import { buildFileTree, filterVisibleFiles, type FileTreeModel } from "./file-tree.ts";
import { createPromptHistory } from "./input-history.ts";
import { matchesCommand } from "./keymap.ts";
import {
  applyBackdropScrim,
  drawKeyHints,
  drawModalBackdrop,
  drawPill,
  drawRightAligned,
  enableOutsideDismiss,
  onSurface,
  wrapTopLayerKeys,
  type KeyHintItem,
} from "./modal-chrome.ts";
import { clampSidebarWidth, defaultSidebarWidth, SplitDivider } from "./pane-resize.ts";
import { detectSyntaxLang } from "./syntax.ts";
import { createAiReviewPanel, type AskLaunchContext } from "./panels/ai-review.ts";
import { createChangelistsPanel } from "./panels/changelists.ts";
import { createFilesPanel } from "./panels/files.ts";
import { createNotesAndRevisionsPanel } from "./panels/notes.ts";
import { createSubmitPanel } from "./panels/submit.ts";
import { createWorkspacesPanel } from "./panels/workspaces.ts";
import { createSyncView } from "./sync.ts";
import { paletteFor, THEME_OPTIONS, type Palette } from "./theme.ts";
import {
  drawBrandSplash,
  drawChurnBar,
  drawInsightsDialog,
  drawThemePickerDialog,
  type InsightsTab,
} from "./visuals.ts";

/** What the view reads the connection from: `ConnectionManager` in the app, a stub in tests. */
export interface ConnectionView {
  getSnapshot(): ConnectionState;
}

export interface ProtoOptions {
  shell: ShellController;
  connection?: ConnectionView;
  profiles?: ConnectionManager;
  bindings?: BindingOverrides;
  /** Called on q or Ctrl+C; the app closes the connection and exits. */
  onQuit(): void;
  /** Start with workspace watch mode enabled (`--watch`). */
  watch?: boolean;
  /** Optional clipboard sink override (defaults to OSC 52 + system fallback). */
  onCopy?: (text: string) => void;
  /** Optional hook that suspends the terminal UI while a terminal external tool runs. */
  runWithTerminal?: (fn: () => Promise<void>) => Promise<void>;
  /** Optional editor launcher override (used in tests; defaults to `@rip4/core` `launchEditor`). */
  onOpenEditor?: (path: string, line: number, cwd?: string) => Promise<void>;
  /** Optional merge executable override for manual 3-way resolves (used in tests). */
  mergeExecutable?: string;
}

interface QueueIndexCache {
  readonly searchLines: readonly string[];
  readonly keyToIndex: ReadonlyMap<string, number>;
}

/**
 * Primary rip4 Terminal UI:
 * - High-speed keyboard-driven 4-pane P4 workspace & diff review interface
 * - O(1) virtualized lists with time-budgeted incremental filtering across 10k+ CLs
 * - Unified & Split diff views with lazy word-level emphasis and O(log H) hunk jump
 * - Full P4 client panels: Changelists, Files & Local Scan, Submit & Resolve,
 *   Workspaces & Sync, Submitted History, Revision Compare, Review Notes, Connections
 */
export function createProtoView(options: ProtoOptions) {
  const { shell, profiles, connection = profiles } = options;
  if (options.watch) shell.setWatchEnabled(true);
  const sync = createSyncView(shell);
  const focusDiff = () => {
    compactPane = 4;
  };
  const bindings = options.bindings ?? {};
  const changelistsPanel = createChangelistsPanel(shell, focusDiff, bindings);
  const filesPanel = createFilesPanel(shell, focusDiff, bindings);
  const submitPanel = createSubmitPanel(shell, {
    ...(options.runWithTerminal ? { runWithTerminal: options.runWithTerminal } : {}),
    ...(options.mergeExecutable ? { mergeExecutable: options.mergeExecutable } : {}),
    bindings,
  });
  const workspacesPanel = createWorkspacesPanel(shell, () => sync.open(), bindings);
  let notesVersion = 0;
  let notesData: NoteList | undefined;
  let lastNotesSig = "";
  let lastAiSyncSig = "";
  let cachedNotedLayout:
    | {
        base: DiffLayout;
        notes: NoteList["inline"] | undefined;
        ai: readonly AiFindingView[] | undefined;
        layout: DiffLayout;
      }
    | undefined;
  let pendingJump: { side?: "old" | "new"; line: number } | undefined;
  /** User-resized left sidebar width (undefined = automatic proportional width). */
  let sidebarWidthOverride: number | undefined;
  let sidebarWidthTouched = false;
  /** Width state before the drag in progress, restored when Escape cancels it. */
  let sidebarDragOrigin: { override: number | undefined; touched: boolean } | undefined;
  let lastBodyColumns = 120;

  function effectiveSidebarWidth(
    totalColumns: number,
    snapshot: ShellSnapshot,
  ): {
    width: number;
    min: number;
    max: number;
    custom: boolean;
  } {
    const preferred = sidebarWidthTouched ? sidebarWidthOverride : snapshot.sidebarColumns;
    if (preferred !== undefined) {
      const clamped = clampSidebarWidth(preferred, totalColumns);
      return { ...clamped, custom: true };
    }
    const clamped = clampSidebarWidth(defaultSidebarWidth(totalColumns), totalColumns);
    return { ...clamped, custom: false };
  }

  function applySidebarWidth(next: number | undefined, commit: boolean): void {
    if (commit) sidebarDragOrigin = undefined;
    else sidebarDragOrigin ??= { override: sidebarWidthOverride, touched: sidebarWidthTouched };
    sidebarWidthTouched = true;
    if (next === undefined) {
      sidebarWidthOverride = undefined;
      if (commit) shell.setSidebarColumns?.(undefined);
      return;
    }
    const clamped = clampSidebarWidth(next, lastBodyColumns).width;
    sidebarWidthOverride = clamped;
    if (commit) shell.setSidebarColumns?.(clamped);
  }

  const notesPanel = createNotesAndRevisionsPanel(
    shell,
    {
      onOpenReview: focusDiff,
      onNotesChanged: () => {
        notesVersion++;
        lastNotesSig = "";
      },
      onJumpToNote: ({ side, placement }) => {
        if (placement && typeof placement === "object") {
          pendingJump = { ...(side ? { side } : {}), line: placement.start };
        }
      },
      onCopy: (textToCopy, label) => doCopy(textToCopy, label),
    },
    bindings,
  );

  const aiPanel = createAiReviewPanel(
    shell,
    {
      onOpenReview: focusDiff,
      onNotesChanged: () => {
        notesVersion++;
        lastNotesSig = "";
      },
      onJumpToFinding: ({ side, placement }) => {
        if (placement && typeof placement === "object") {
          pendingJump = { ...(side ? { side } : {}), line: placement.start };
        }
      },
      onCopy: (textToCopy, label) => doCopy(textToCopy, label),
    },
    bindings,
  );

  if (shell.ai?.sinks) {
    shell.ai.sinks.register(
      createClipboardFeedbackSink((textToCopy) => {
        if (options.onCopy) options.onCopy(textToCopy);
        else copyToClipboard(textToCopy);
      }),
    );
  }

  const queueCache = new WeakMap<ShellSnapshot["queue"], QueueIndexCache>();
  const reviewedSetCache = new WeakMap<readonly string[], ReadonlySet<string>>();
  const fileIndexCache = new WeakMap<
    NonNullable<ShellSnapshot["review"]>["files"],
    ReadonlyMap<string, number>
  >();
  const getReviewedSet = (reviewed: readonly string[]): ReadonlySet<string> => {
    let set = reviewedSetCache.get(reviewed);
    if (!set) {
      set = new Set(reviewed);
      reviewedSetCache.set(reviewed, set);
    }
    return set;
  };
  let countedReview: ShellSnapshot["review"];
  let countedMarks: ShellSnapshot["reviewed"] | undefined;
  let reviewedFileCount = 0;
  function currentReviewedCount({ review, reviewed }: ShellSnapshot): number {
    if (!review || !reviewed.length) return 0;
    if (review === countedReview && reviewed === countedMarks) return reviewedFileCount;
    const marks = getReviewedSet(reviewed);
    let count = 0;
    for (const file of review.files) {
      if (marks.has(shell.reviewMarkKey(file.identity.key))) count++;
    }
    countedReview = review;
    countedMarks = reviewed;
    reviewedFileCount = count;
    return count;
  }
  const getFileIndex = (
    files: NonNullable<ShellSnapshot["review"]>["files"],
  ): ReadonlyMap<string, number> => {
    let map = fileIndexCache.get(files);
    if (!map) {
      const built = new Map<string, number>();
      for (let i = 0; i < files.length; i++) built.set(files[i]!.identity.key, i);
      map = built;
      fileIndexCache.set(files, map);
    }
    return map;
  };
  let changeFilter = createFilter();
  let lastChangeFilterQueue: ShellSnapshot["queue"] | undefined;
  let changeFilterQuery = "";
  let filteringChanges = false;
  let changeFilteredIndex = 0;

  let connectionsOpen = false;
  let profileHighlight: string | undefined;
  let confirmRemoveProfile: string | undefined;
  let compactPane = 2;
  let diffZoom = false;

  const profileFields = {
    name: "Name",
    port: "Server (host:port or ssl:host:port)",
    user: "User",
    client: "Workspace (optional)",
    charset: "Charset (optional)",
  } as const;
  let editor: { id?: string; values: ProfileInput; saving: boolean; error?: string } | undefined;

  let lastWorkspace = "";
  let workspaceHighlightIndex = 0;
  let offsetChange: string | undefined;
  const paneNames = ["Workspaces", "Changes", "Files", "Diff"];
  const paneKeys = ["f2", "f3", "f4", "f5"];

  /** Cursor row in the diff, by file key, tagged with the layout space it belongs to. */
  interface DiffCursorState {
    index: number;
    split: boolean;
    semantic: boolean;
    line?: number;
    oldLine?: number;
  }
  const diffCursors = new Map<string, DiffCursorState>();
  type DiffLayoutMode = "auto" | "split" | "unified";
  const AUTO_SPLIT_THRESHOLD = 130;
  let diffMode: DiffLayoutMode = "auto";
  let lastDiffInsideCols = 80;
  let continuousDiff = false;
  let semanticDiff = false;
  let continuousCursor = 0;
  let lastContinuousSplit = false;
  let lastContinuousShowSig = "";
  let continuousAnchorKey: string | undefined;
  let continuousAnchorOffset = 0;
  let visualAnchor: number | undefined;

  let fileTreeMode = false;
  let hideReviewed = false;
  const collapsedDirs = new Set<string>();
  let collapsedVersion = 0;
  let fileTreeCursor = 0;
  let lastTreeReviewFile: string | undefined;

  let themePickerOpen = false;
  let themePickerHighlight: CoreTheme = shell.getSnapshot().theme;
  let insightsOpen = false;
  let insightsTab: InsightsTab = "overview";
  const frameDeltas: number[] = [];

  let cachedFileTree:
    | {
        files: readonly NonNullable<ShellSnapshot["review"]>["files"][number][];
        hideReviewed: boolean;
        reviewed: ReadonlySet<string>;
        collapsedVersion: number;
        model: FileTreeModel;
      }
    | undefined;
  let cachedFlatFiles:
    | {
        files: readonly NonNullable<ShellSnapshot["review"]>["files"][number][];
        hideReviewed: boolean;
        reviewed: ReadonlySet<string>;
        visible: readonly NonNullable<ShellSnapshot["review"]>["files"][number][];
      }
    | undefined;
  let cachedContinuous:
    | {
        visibleFiles: readonly NonNullable<ShellSnapshot["review"]>["files"][number][];
        reviewDiffs: ShellSnapshot["reviewDiffs"];
        reviewCounts: ShellSnapshot["reviewCounts"];
        reviewed: ReadonlySet<string>;
        layout: ContinuousDiffLayout;
        sectionIndexByKey: ReadonlyMap<string, number>;
      }
    | undefined;

  function unifiedToSplitIndex(layout: DiffLayout, uIdx: number): number {
    const splitRows = layout.splitRows;
    if (!splitRows.length) return 0;
    const clamped = Math.max(0, Math.min(uIdx, layout.rows.length - 1));
    const uRow = layout.rows[clamped];
    if (uRow?.kind === "hunk") {
      const hIdx = layout.hunkIndices.indexOf(clamped);
      if (hIdx >= 0 && hIdx < layout.splitHunkIndices.length) {
        return layout.splitHunkIndices[hIdx]!;
      }
    }
    for (let i = 0; i < splitRows.length; i++) {
      const s = splitRows[i]!;
      if (s.left?.unifiedIndex === clamped || s.right?.unifiedIndex === clamped) return i;
      const u = s.left?.unifiedIndex ?? s.right?.unifiedIndex;
      if (u !== undefined && u > clamped) return Math.max(0, i - 1);
    }
    return splitRows.length - 1;
  }

  function splitToUnifiedIndex(layout: DiffLayout, sIdx: number): number {
    const splitRows = layout.splitRows;
    if (!layout.rows.length || !splitRows.length) return 0;
    const clamped = Math.max(0, Math.min(sIdx, splitRows.length - 1));
    const sRow = splitRows[clamped]!;
    const direct = sRow.right?.unifiedIndex ?? sRow.left?.unifiedIndex;
    if (direct !== undefined) return direct;
    if (sRow.kind === "hunk") {
      const hIdx = layout.splitHunkIndices.indexOf(clamped);
      if (hIdx >= 0 && hIdx < layout.hunkIndices.length) {
        return layout.hunkIndices[hIdx]!;
      }
    }
    for (let i = clamped + 1; i < splitRows.length; i++) {
      const next = splitRows[i]!.left?.unifiedIndex ?? splitRows[i]!.right?.unifiedIndex;
      if (next !== undefined) return Math.max(0, next - (i - clamped));
    }
    return layout.rows.length - 1;
  }

  function makeCursorState(
    layout: DiffLayout,
    index: number,
    split: boolean,
    semantic: boolean,
  ): DiffCursorState {
    const uIdx = split ? splitToUnifiedIndex(layout, index) : index;
    const uRow = layout.rows[uIdx];
    return {
      index,
      split,
      semantic,
      ...(uRow?.newLine !== undefined ? { line: uRow.newLine } : {}),
      ...(uRow?.oldLine !== undefined ? { oldLine: uRow.oldLine } : {}),
    };
  }

  function resolveDiffCursor(
    key: string,
    layout: DiffLayout,
    useSplit: boolean,
    useSemantic: boolean,
  ): number {
    const totalRows = useSplit ? layout.splitRows.length : layout.rows.length;
    if (totalRows <= 0) return 0;
    const prev = diffCursors.get(key);
    if (!prev) return 0;
    let next = prev.index;
    if (prev.semantic !== useSemantic) {
      visualAnchor = undefined;
      let matchedU = 0;
      if (prev.line !== undefined || prev.oldLine !== undefined) {
        for (let i = 0; i < layout.rows.length; i++) {
          const r = layout.rows[i]!;
          if (
            (prev.line !== undefined && r.newLine === prev.line) ||
            (prev.oldLine !== undefined && r.oldLine === prev.oldLine)
          ) {
            matchedU = i;
            break;
          }
        }
      }
      next = useSplit ? unifiedToSplitIndex(layout, matchedU) : matchedU;
    } else if (prev.split !== useSplit) {
      visualAnchor = undefined;
      next = useSplit
        ? unifiedToSplitIndex(layout, prev.index)
        : splitToUnifiedIndex(layout, prev.index);
    }
    return Math.max(0, Math.min(next, totalRows - 1));
  }

  const isSplitActive = (insideCols = lastDiffInsideCols) =>
    diffMode === "auto"
      ? insideCols >= AUTO_SPLIT_THRESHOLD
      : diffMode === "split"
        ? insideCols >= 60
        : false;

  const cycleDiffMode = () => {
    const wide = lastDiffInsideCols >= AUTO_SPLIT_THRESHOLD;
    if (diffMode === "auto") diffMode = wide ? "unified" : "split";
    else if (diffMode === "split") diffMode = wide ? "auto" : "unified";
    else diffMode = wide ? "split" : "auto";
    visualAnchor = undefined;
  };

  const getVisibleFiles = (
    files: readonly NonNullable<ShellSnapshot["review"]>["files"][number][],
    reviewed: ReadonlySet<string>,
  ) => {
    if (
      cachedFlatFiles &&
      cachedFlatFiles.files === files &&
      cachedFlatFiles.hideReviewed === hideReviewed &&
      cachedFlatFiles.reviewed === reviewed
    ) {
      return cachedFlatFiles.visible;
    }
    const visible = filterVisibleFiles(files, hideReviewed, reviewed, (k) =>
      shell.reviewMarkKey(k),
    );
    cachedFlatFiles = { files, hideReviewed, reviewed, visible };
    return visible;
  };

  const getFileTree = (
    files: readonly NonNullable<ShellSnapshot["review"]>["files"][number][],
    reviewed: ReadonlySet<string>,
  ): FileTreeModel => {
    if (
      cachedFileTree &&
      cachedFileTree.files === files &&
      cachedFileTree.hideReviewed === hideReviewed &&
      cachedFileTree.reviewed === reviewed &&
      cachedFileTree.collapsedVersion === collapsedVersion
    ) {
      return cachedFileTree.model;
    }
    const model = buildFileTree({
      files,
      hideReviewed,
      reviewed,
      reviewMarkKey: (k) => shell.reviewMarkKey(k),
      collapsedDirs,
    });
    cachedFileTree = { files, hideReviewed, reviewed, collapsedVersion, model };
    return model;
  };

  const getContinuousLayout = (snapshot: ShellSnapshot): ContinuousDiffLayout => {
    const files = snapshot.review?.files ?? [];
    const reviewed = getReviewedSet(snapshot.reviewed);
    const visibleFiles = getVisibleFiles(files, reviewed);
    if (
      cachedContinuous &&
      cachedContinuous.visibleFiles === visibleFiles &&
      cachedContinuous.reviewDiffs === snapshot.reviewDiffs &&
      cachedContinuous.reviewCounts === snapshot.reviewCounts &&
      cachedContinuous.reviewed === reviewed
    ) {
      return cachedContinuous.layout;
    }
    const layout = continuousDiffRows({
      files: visibleFiles,
      reviewDiffs: snapshot.reviewDiffs,
      reviewCounts: snapshot.reviewCounts,
      reviewed,
      reviewMarkKey: (k) => shell.reviewMarkKey(k),
    });
    const sectionIndexByKey = new Map<string, number>();
    for (let i = 0; i < layout.sections.length; i++) {
      sectionIndexByKey.set(layout.sections[i]!.file.identity.key, i);
    }
    cachedContinuous = {
      visibleFiles,
      reviewDiffs: snapshot.reviewDiffs,
      reviewCounts: snapshot.reviewCounts,
      reviewed,
      layout,
      sectionIndexByKey,
    };
    return layout;
  };

  const syncContinuousActiveFile = (
    cLayout: ContinuousDiffLayout,
    cursorIdx: number,
    useSplit: boolean,
  ) => {
    const sec = useSplit ? cLayout.sectionForSplitRow(cursorIdx) : cLayout.sectionForRow(cursorIdx);
    if (!sec) return;
    continuousAnchorKey = sec.file.identity.key;
    continuousAnchorOffset = Math.max(
      0,
      cursorIdx - (useSplit ? sec.splitStart : sec.unifiedStart),
    );
    if (sec.file.identity.key !== shell.getSnapshot().reviewFile) {
      run(shell.selectReviewFile(sec.file.identity.key));
    }
  };

  const doCopy = (value: string, label: string) => {
    if (options.onCopy) options.onCopy(value);
    else copyToClipboard(value);
    setToast(label, false);
  };

  let contextLines: number | "file" = 3;
  let ignoreWhitespace = false;
  const diffOptions = (): DiffOptions => ({
    context: contextLines,
    whitespace: ignoreWhitespace ? "ignore" : "exact",
  });

  let commandMenu: "palette" | "help" | undefined;
  const paletteState = createCommandPaletteState();
  let keyGuideTab: KeyGuideTab = "all";
  let mouseCapture = true;
  let query = "";
  let searching = false;
  const diffSearchHistory = createPromptHistory({
    read: () => query,
    write: (value) => {
      query = value;
    },
  });
  const changeFilterHistory = createPromptHistory({
    read: () => changeFilterQuery,
    write: (value) => {
      changeFilterQuery = value;
      changeFilteredIndex = 0;
    },
  });
  const historyFilterHistory = createPromptHistory({
    read: () => history?.filter ?? "",
    write: (value) => {
      if (!history) return;
      history.filter = value;
      history.index = 0;
      history.rangeAnchor = undefined;
    },
  });

  let history:
    | {
        abort: AbortController;
        filters: HistoryFilter;
        rows?: Awaited<ReturnType<ShellController["history"]>>;
        index: number;
        rangeAnchor?: number | undefined;
        filter: string;
        filtering: boolean;
        error?: string;
      }
    | undefined;

  let needle = "";
  let searchMatches: number[] = [];
  let searchMatchIdx = -1;
  let diffForMatch: DiffLayout | undefined;
  let searchMiss = false;
  let horizontal = 0;
  let lastFile: string | undefined;
  let diffColumns = 80;
  let toastMessage = "";
  let toastError = false;
  let toastTimer: ReturnType<typeof setTimeout> | undefined;
  let lastFrame: Frame | undefined;

  const clearToast = () => {
    if (toastTimer) {
      clearTimeout(toastTimer);
      toastTimer = undefined;
    }
    toastMessage = "";
    toastError = false;
  };

  const setToast = (message: string, isError = false) => {
    if (toastTimer) clearTimeout(toastTimer);
    toastMessage = message;
    toastError = isError;
    toastTimer = setTimeout(
      () => {
        toastTimer = undefined;
        toastMessage = "";
        toastError = false;
        lastFrame?.redraw();
      },
      isError ? 6000 : 4000,
    );
    toastTimer.unref?.();
  };

  let secret = "";
  let challenge: ConnectionChallenge | undefined;
  let trustChoice = "refuse";

  const run = (action: Promise<unknown>) =>
    void action.catch((error) => {
      setToast(error instanceof Error ? error.message : String(error), true);
      profiles?.report(error);
    });

  const browsing = (state: ConnectionState | undefined) =>
    connectionsOpen || (state && (!state.session || state.session.status === "signed-out"));

  /** The Connections page was opened over a live session, so there is a main view to go back to. */
  const canLeaveConnections = () => {
    const status = connection?.getSnapshot()?.session?.status;
    return connectionsOpen && !!status && status !== "signed-out";
  };

  function getQueueIndex(queue: ShellSnapshot["queue"]): QueueIndexCache {
    let cached = queueCache.get(queue);
    if (!cached) {
      const searchLines: string[] = [];
      const keyToIndex = new Map<string, number>();
      for (let i = 0; i < queue.length; i++) {
        const entry = queue[i]!;
        const k = changeKey(entry);
        keyToIndex.set(k, i);
        const kind = entry.source.kind === "shelved" ? "shelf" : entry.source.kind;
        searchLines.push(`${entry.source.change} ${kind} ${entry.owner} ${entry.title}`);
      }
      cached = { searchLines, keyToIndex };
      queueCache.set(queue, cached);
    }
    return cached;
  }

  function anyModalOpen() {
    return !!(
      challenge ||
      editor ||
      confirmRemoveProfile ||
      commandMenu ||
      themePickerOpen ||
      insightsOpen ||
      searching ||
      history ||
      changelistsPanel.isOpen() ||
      filesPanel.isOpen() ||
      submitPanel.isOpen() ||
      workspacesPanel.isOpen() ||
      notesPanel.isOpen() ||
      aiPanel.isOpen()
    );
  }

  function view(frame: Frame) {
    lastFrame = frame;
    if (frame.delta > 0) {
      frameDeltas.push(frame.delta);
      if (frameDeltas.length > 60) frameDeltas.shift();
    }
    const snapshot = shell.getSnapshot();
    const state = connection?.getSnapshot();
    const palette = paletteFor(snapshot.theme);
    frame.theme = palette.tui;

    // Fill canvas background cleanly for crisp true-color dark/light themes
    fill(frame.cells, frame.rect, frame.styles.style(palette.bg));
    frame.mouse = mouseCapture;

    if (state?.challenge !== challenge) {
      challenge = state?.challenge;
      secret = "";
      trustChoice = "refuse";
    }

    const notices = profiles?.notices.getSnapshot() ?? [];
    const notice = notices[0];
    const [header, body, footer] = split(frame.rect, "rows", [notice ? 2 : 1, -1, 1]);
    drawHeader(frame, header!, snapshot, state, palette);

    if (notice) {
      text(
        frame,
        header!.x,
        header!.y + 1,
        printable(`${setAsideText(notice)} · Ctrl+L dismiss`),
        palette.warning,
        header,
      );
    }

    if (snapshot.client !== lastWorkspace) {
      lastWorkspace = snapshot.client;
      const wsIdx = snapshot.workspaces.findIndex((w) => w.client === snapshot.client);
      workspaceHighlightIndex = wsIdx >= 0 ? wsIdx : 0;
      changeFilterQuery = "";
      filteringChanges = false;
      lastChangeFilterQueue = undefined;
      changeFilter = createFilter();
      notesData = undefined;
      lastNotesSig = "";
    }

    // Refresh cached local review notes (inline threads + Files pane badges) when review/file settles
    if (
      snapshot.review &&
      !snapshot.paneStale &&
      !snapshot.reviewLoading &&
      shell.notes &&
      typeof shell.notes.list === "function"
    ) {
      const sig = `${snapshot.selected ?? ""}|${snapshot.reviewFile ?? ""}|${notesVersion}`;
      if (sig !== lastNotesSig) {
        lastNotesSig = sig;
        void shell.notes.list().then(
          (next) => {
            if (lastNotesSig === sig) {
              notesData = next;
              lastFrame?.redraw();
            }
          },
          () => {
            // Ignore transient PlanStaleError when review moves while notes load
          },
        );
      }
    } else if (!snapshot.review && notesData) {
      notesData = undefined;
      lastNotesSig = "";
    }

    if (shell.ai && typeof shell.ai.syncReview === "function") {
      const aiSig = `${snapshot.selected ?? ""}|${snapshot.reviewFile ?? ""}|${snapshot.reviewLoading ? "1" : "0"}|${snapshot.paneStale ? "1" : "0"}`;
      if (aiSig !== lastAiSyncSig) {
        lastAiSyncSig = aiSig;
        void shell.ai.syncReview().then(
          () => lastFrame?.redraw(),
          () => {},
        );
      }
    }

    const review = snapshot.reviewing?.label ?? snapshot.selected;
    if (review !== offsetChange) {
      offsetChange = review;
      diffCursors.clear();
      collapsedDirs.clear();
      collapsedVersion++;
      fileTreeCursor = 0;
      continuousCursor = 0;
      lastContinuousShowSig = "";
      continuousAnchorKey = undefined;
      continuousAnchorOffset = 0;
      visualAnchor = undefined;
      horizontal = 0;
      searchMatches = [];
      searchMatchIdx = -1;
      diffForMatch = undefined;
      searchMiss = false;
    }

    if (snapshot.reviewFile !== lastFile) {
      lastFile = snapshot.reviewFile;
      if (!continuousDiff) {
        searchMatches = [];
        searchMatchIdx = -1;
        diffForMatch = undefined;
        searchMiss = false;
        visualAnchor = undefined;
        horizontal = 0;
      }
    }

    const managing = !!(profiles && state && browsing(state));
    if (managing || !snapshot.client) {
      filteringChanges = false;
    }
    const compact = frame.rect.columns < 72 || frame.rect.rows < 17;

    if (managing && state.connecting && !state.session)
      drawWaiting(frame, body!, snapshot, state, palette);
    else if (managing) drawConnections(frame, body!, state, palette);
    else if (snapshot.client || snapshot.workspaces.length)
      drawMain(frame, body!, snapshot, compact, palette);
    else drawWaiting(frame, body!, snapshot, state, palette);

    drawFooter(frame, footer!, snapshot, managing, compact, palette);

    // Modal stack (highest priority first)
    if (challenge) {
      applyBackdropScrim(frame, palette);
      drawChallenge(frame, challenge, palette);
    } else if (editor) {
      applyBackdropScrim(frame, palette);
      drawProfileEditor(frame, editor, palette);
    } else if (confirmRemoveProfile) {
      applyBackdropScrim(frame, palette);
      drawConfirmRemoveProfile(frame, confirmRemoveProfile, palette);
    } else if (themePickerOpen) {
      drawThemePickerDialog(frame, {
        current: snapshot.theme,
        highlighted: themePickerHighlight,
        onHighlight: (next) => {
          themePickerHighlight = next;
        },
        onSelect: (next) => {
          shell.setTheme(next);
          themePickerOpen = false;
          setToast(`Theme: ${paletteFor(next).name}`, false);
        },
        onClose: () => {
          themePickerOpen = false;
        },
        palette,
      });
    } else if (insightsOpen) {
      drawInsightsDialog(frame, {
        snapshot,
        reviewedCount: currentReviewedCount(snapshot),
        tab: insightsTab,
        onTabChange: (next) => {
          insightsTab = next;
        },
        frameDeltas,
        onClose: () => {
          insightsOpen = false;
        },
        palette,
      });
    } else if (commandMenu === "palette") drawPaletteOverlay(frame, palette);
    else if (commandMenu === "help") drawKeyGuideOverlay(frame, palette);
    else if (searching) drawSearch(frame, palette);
    else if (history) drawHistory(frame, history, palette);
    else if (changelistsPanel.isOpen()) {
      applyBackdropScrim(frame, palette);
      changelistsPanel.draw(frame, palette);
    } else if (filesPanel.isOpen()) {
      applyBackdropScrim(frame, palette);
      filesPanel.draw(frame, palette);
    } else if (submitPanel.isOpen()) {
      applyBackdropScrim(frame, palette);
      submitPanel.draw(frame, palette);
    } else if (workspacesPanel.isOpen()) {
      applyBackdropScrim(frame, palette);
      workspacesPanel.draw(frame, palette);
    } else if (notesPanel.isOpen()) {
      applyBackdropScrim(frame, palette);
      notesPanel.draw(frame, palette);
    } else if (aiPanel.isOpen()) {
      applyBackdropScrim(frame, palette);
      aiPanel.draw(frame, palette);
    } else sync.draw(frame);

    // Ensure Ctrl+C always triggers graceful shutdown even inside dialogs
    wrapTopLayerKeys(frame, (key, trap) => {
      if (!matchesShortcut(key, "ctrl+c")) return trap(key);
      options.onQuit();
      return true;
    });
  }

  function paneBoxOptions(
    frame: Frame,
    id: string,
    title: string,
    palette: Palette,
    surface: import("tui").StyleInput = palette.bg,
  ) {
    const active = !anyModalOpen() && frame.focused.startsWith(`${id}/`);
    return {
      border: palette.boxBorder,
      title,
      style: frame.styles.style(
        onSurface(surface, active ? palette.borderFocused : palette.border),
      ),
      titleStyle: frame.styles.style(
        onSurface(surface, active ? palette.titleFocused : palette.title),
      ),
    };
  }

  /** Middle-truncate long Perforce depot paths so the distinguishing filename stays visible. */
  function truncateMiddlePath(path: string, maxWidth: number): string {
    if (maxWidth <= 4 || widthOf(path) <= maxWidth) return path;
    const slash = path.lastIndexOf("/");
    if (slash <= 2) return truncate(path, maxWidth);
    const filename = path.slice(slash + 1);
    const parentSlash = path.lastIndexOf("/", slash - 1);
    const tail =
      parentSlash > 2 && widthOf(path.slice(parentSlash)) + 4 <= maxWidth
        ? path.slice(parentSlash)
        : `/${filename}`;
    const prefix = path.startsWith("//") ? "//…" : "…";
    const roomForTail = maxWidth - widthOf(prefix);
    if (roomForTail <= 1) return truncate(path, maxWidth);
    return prefix + truncate(tail, roomForTail);
  }

  function drawHeader(
    frame: Frame,
    rect: Rect,
    snapshot: ShellSnapshot,
    state: ConnectionState | undefined,
    palette: Palette,
  ) {
    const barRect: Rect = { x: rect.x, y: rect.y, columns: rect.columns, rows: 1 };
    paintRow(frame, barRect, palette.headerBg);
    const hdr = (s: import("tui").StyleInput) => onSurface(palette.headerBg, s);

    let x: number;
    if (palette.brand === "runreal") {
      x = text(frame, barRect.x, barRect.y, " ▛▄ ", hdr(palette.brandMark), barRect);
      x = text(frame, x, barRect.y, "RUNREAL ", hdr(palette.titleFocused), barRect);
      x = text(frame, x, barRect.y, "/ rip4 ", hdr(palette.muted), barRect);
    } else {
      x = text(frame, barRect.x, barRect.y, " rip4 ", palette.badge, barRect);
    }
    const port = state?.session?.connectionSettings.port;
    const who = [
      snapshot.user && port ? `${snapshot.user}@${port}` : snapshot.user || port,
      snapshot.client,
      snapshot.transport,
    ]
      .filter(Boolean)
      .join(" · ");
    if (who) {
      x = text(frame, x + 1, barRect.y, printable(who), hdr(palette.text), barRect);
    }

    if (snapshot.watchEnabled) {
      x = text(
        frame,
        x + 1,
        barRect.y,
        " [WATCH] ",
        snapshot.watchActive ? palette.watchBadge : palette.pillMuted,
        barRect,
      );
    }

    const aiSnap = shell.ai?.getSnapshot();
    if (aiSnap?.running || aiSnap?.asking) {
      x = drawPill(
        frame,
        x + 1,
        barRect.y,
        aiSnap.asking ? "✦ AI ASK" : "✦ AI REVIEW",
        palette.pillWarning,
        barRect,
      );
    } else if (aiSnap && aiSnap.findings.some((f) => f.status !== "dismissed")) {
      const openAi = aiSnap.findings.filter((f) => f.status !== "dismissed").length;
      x = drawPill(frame, x + 1, barRect.y, `◆${openAi} AI`, palette.pillPrimary, barRect);
    }

    // Active background operation meter
    const activeOp = shell.operations
      .getSnapshot()
      .find((op) => op.phase === "running" || op.phase === "cancelling");
    if (activeOp) {
      const opLabel = `  ⟳ ${activeOp.label}`;
      x = text(frame, x, barRect.y, printable(opLabel), hdr(palette.primary), barRect);
      if (activeOp.progress && activeOp.progress.total && x + 14 < barRect.x + barRect.columns) {
        const ratio = Math.min(1, activeOp.progress.done / Math.max(1, activeOp.progress.total));
        drawMeter(frame, { x: x + 1, y: barRect.y, columns: 10, rows: 1 }, ratio, {
          style: hdr(palette.primary),
          track: hdr(palette.faint),
        });
        x += 12;
      }
    } else if (snapshot.workspaceSummary && snapshot.workspaceSummary.files > 0) {
      x = drawPill(
        frame,
        x + 1,
        barRect.y,
        `↓${snapshot.workspaceSummary.files} out-of-date`,
        palette.pillWarning,
        barRect,
      );
    }

    const error = snapshot.error?.message ?? state?.error;
    const status = error
      ? `  ${error}`
      : snapshot.status === "loading" || snapshot.reviewLoading
        ? "  loading…"
        : snapshot.paneStale
          ? "  stale"
          : toastMessage
            ? `  ${toastMessage}`
            : "";

    if (status) {
      x = text(
        frame,
        x,
        barRect.y,
        printable(status),
        hdr(error || toastError ? palette.error : palette.muted),
        barRect,
      );
    }

    // Right-aligned Command Palette badge + live review progress & churn telemetry
    let rightEdge = barRect.x + barRect.columns;
    const cmdBadge = " Ctrl+P Cmds ";
    if (rightEdge - widthOf(cmdBadge) - 1 > x + 4 && barRect.columns >= 76) {
      rightEdge -= widthOf(cmdBadge);
      text(frame, rightEdge, barRect.y, cmdBadge, palette.keyCap, barRect);
      rightEdge -= 1;
    }

    const reviewFiles = snapshot.review?.files;
    if (reviewFiles && reviewFiles.length > 0) {
      const reviewedCount = currentReviewedCount(snapshot);
      const totalFiles = reviewFiles.length;
      const label = ` ${reviewedCount}/${totalFiles} `;
      let adds = 0;
      let dels = 0;
      for (const f of reviewFiles) {
        const c = snapshot.reviewCounts[f.identity.key];
        if (c) {
          adds += c.additions;
          dels += c.deletions;
        }
      }
      const churnCols = adds + dels > 0 ? 6 : 0;
      const meterCols = 8;
      const telemetryWidth = label.length + meterCols + (churnCols > 0 ? churnCols + 2 : 0) + 1;
      const rightStart = rightEdge - telemetryWidth;
      if (rightStart > x + 2) {
        let rx = rightStart;
        if (churnCols > 0) {
          drawChurnBar(
            frame,
            { x: rx, y: barRect.y, columns: churnCols, rows: 1 },
            adds,
            dels,
            palette,
            palette.headerBg,
          );
          rx += churnCols + 1;
        }
        drawMeter(
          frame,
          { x: rx, y: barRect.y, columns: meterCols, rows: 1 },
          Math.min(1, reviewedCount / totalFiles),
          {
            style: hdr(reviewedCount >= totalFiles ? palette.success : palette.primary),
            track: hdr(palette.faint),
          },
        );
        rx += meterCols;
        text(
          frame,
          rx,
          barRect.y,
          label,
          hdr(reviewedCount >= totalFiles ? palette.success : palette.muted),
          barRect,
        );
      }
    }
  }

  function drawWaiting(
    frame: Frame,
    rect: Rect,
    snapshot: ShellSnapshot,
    state: ConnectionState | undefined,
    palette: Palette,
  ) {
    const lines: [string, import("tui").StyleInput][] = [];
    if (state?.error) lines.push([printable(state.error), palette.error]);
    if (state?.failure?.hint) lines.push([printable(state.failure.hint), palette.muted]);
    if (!lines.length) {
      lines.push([
        state?.connecting || !state
          ? "Connecting…"
          : "No connection. Set P4PORT, P4USER and P4CLIENT, or pass -p/-u/-c.",
        palette.muted,
      ]);
    }
    if (snapshot.error) lines.push([printable(snapshot.error.message), palette.error]);
    drawBrandSplash(frame, rect, lines, palette);
  }

  function drawConnections(frame: Frame, rect: Rect, state: ConnectionState, palette: Palette) {
    const inside = drawBox(
      frame.cells,
      rect,
      paneBoxOptions(frame, "connections", " Connections ", palette),
    );
    const message = state.connecting
      ? "Connecting…  Esc cancels"
      : [state.error, state.failure?.hint].filter(Boolean).join("  ") ||
        (state.rows.length
          ? ""
          : "No saved or discovered connections. Press Ctrl+N or a to add one.");
    const rows = wrap(printable(message), inside.columns).slice(0, Math.max(0, inside.rows - 1));
    rows.forEach((line, index) =>
      text(
        frame,
        inside.x,
        inside.y + index,
        line,
        state.error ? palette.error : palette.muted,
        inside,
      ),
    );
    if (state.connecting || !state.rows.length) return;
    const list = { ...inside, y: inside.y + rows.length, rows: inside.rows - rows.length };
    Listbox.Root(
      frame,
      {
        id: "connections",
        label: "Connections",
        items: state.rows.map((row) => ({
          value: row.id,
          label: printable(`${row.name}  ${row.user}@${row.port}  ${state.statuses[row.id] ?? ""}`),
        })),
        highlighted: profileHighlight ?? state.current ?? state.rows[0]!.id,
        onHighlight: (id) => {
          profileHighlight = id;
        },
        activation: "manual",
        // Letters are this page's shortcuts; matching names would take them first.
        typeahead: false,
        onValueChange: (id) =>
          run(
            profiles!.open(id).then((session) => {
              if (session && session.status !== "signed-out") {
                connectionsOpen = false;
                frame.redraw();
              }
            }),
          ),
      },
      (root) => Listbox.Content(root, list),
    );
  }

  function drawMain(
    frame: Frame,
    rect: Rect,
    snapshot: ShellSnapshot,
    compact: boolean,
    palette: Palette,
  ) {
    if (compact) {
      const drawers = [drawWorkspaces, drawChanges, drawFiles, drawDiff] as const;
      drawers[compactPane - 1]!(frame, rect, snapshot, palette);
      return;
    }
    if (diffZoom) {
      drawDiff(frame, rect, snapshot, palette);
      return;
    }
    lastBodyColumns = rect.columns;
    const {
      width: leftWidth,
      min: minLeft,
      max: maxLeft,
    } = effectiveSidebarWidth(rect.columns, snapshot);
    const gap = rect.columns >= 84 ? 1 : 0;
    const [left, right] = split(rect, "columns", [leftWidth, -1], gap);
    const workspaceRows = Math.min(
      snapshot.workspaces.length + 2,
      Math.max(4, Math.floor(left!.rows / 5)),
    );
    const [spaces, changes, files] = split(left!, "rows", [workspaceRows, -1, -1]);
    drawWorkspaces(frame, spaces!, snapshot, palette);
    drawChanges(frame, changes!, snapshot, palette);
    drawFiles(frame, files!, snapshot, palette);
    if (gap === 1 && left) {
      const dividerRect: Rect = {
        x: left.x + left.columns,
        y: rect.y,
        columns: 1,
        rows: rect.rows,
      };
      SplitDivider.Root(
        frame,
        {
          id: "main-sidebar-divider",
          label: "Sidebar resize divider",
          paneRect: left,
          bounds: rect,
          minColumns: minLeft,
          maxColumns: maxLeft,
          onResize: (cols) => applySidebarWidth(cols, false),
          onCommit: (cols) => {
            applySidebarWidth(cols, true);
            setToast(`Sidebar width: ${cols} cols`, false);
          },
          onCancel: () => {
            if (!sidebarDragOrigin) return;
            sidebarWidthOverride = sidebarDragOrigin.override;
            sidebarWidthTouched = sidebarDragOrigin.touched;
            sidebarDragOrigin = undefined;
          },
          hoverStyle: onSurface(palette.bg, palette.borderFocused),
          activeStyle: onSurface(palette.bg, palette.primary),
        },
        (divider) => SplitDivider.Handle(divider, dividerRect),
      );
    }
    drawDiff(frame, right!, snapshot, palette);
  }

  function drawWorkspaces(frame: Frame, rect: Rect, snapshot: ShellSnapshot, palette: Palette) {
    paint(frame, rect, palette.surface);
    const inside = drawBox(
      frame.cells,
      rect,
      paneBoxOptions(
        frame,
        "workspaces",
        ` Workspaces (${snapshot.workspaces.length}) `,
        palette,
        palette.surface,
      ),
    );
    if (!snapshot.workspaces.length) {
      text(
        frame,
        inside.x + 1,
        inside.y,
        "No workspaces.",
        onSurface(palette.surface, palette.muted),
        inside,
      );
      return;
    }
    workspaceHighlightIndex = Math.max(
      0,
      Math.min(workspaceHighlightIndex, snapshot.workspaces.length - 1),
    );
    FastList.Root(
      frame,
      {
        id: "workspaces",
        label: "Workspaces",
        count: snapshot.workspaces.length,
        index: workspaceHighlightIndex,
        onIndexChange: (next) => {
          if (toastMessage) clearToast();
          workspaceHighlightIndex = next;
        },
        onActivate: (idx) => {
          const ws = snapshot.workspaces[idx];
          if (ws) run(shell.switchWorkspace(ws.client));
        },
        trackStyle: onSurface(palette.surface, palette.scrollbarTrack),
        thumbStyle: onSurface(palette.surface, palette.scrollbarThumb),
        drawRow: ({ index, rect: r, highlighted, focused }) => {
          const ws = snapshot.workspaces[index]!;
          const isCurrent = ws.client === snapshot.client;
          const rowSurface = highlighted
            ? focused
              ? palette.rowHighlightFocused
              : palette.rowHighlight
            : palette.surface;
          if (highlighted) {
            paintRow(frame, r, rowSurface);
          }
          let x = text(
            frame,
            r.x,
            r.y,
            isCurrent ? "● " : "  ",
            onSurface(rowSurface, isCurrent ? palette.success : palette.muted),
            r,
          );
          x = text(
            frame,
            x,
            r.y,
            printable(ws.client),
            highlighted && focused
              ? palette.rowHighlightFocused
              : onSurface(rowSurface, isCurrent ? palette.rowSelected : palette.text),
            r,
          );
          if (ws.Stream) {
            x = text(
              frame,
              x,
              r.y,
              `  ${printable(ws.Stream)}`,
              onSurface(rowSurface, palette.muted),
              r,
            );
          }
          if (ws.remote) {
            text(frame, x, r.y, "  (remote)", onSurface(rowSurface, palette.warning), r);
          }
        },
      },
      (list) => FastList.Content(list, inside),
    );
  }

  function drawChanges(frame: Frame, rect: Rect, snapshot: ShellSnapshot, palette: Palette) {
    const queue = snapshot.queue;
    if (queue !== lastChangeFilterQueue) {
      lastChangeFilterQueue = queue;
      changeFilter = createFilter();
    }
    const indexCache = getQueueIndex(queue);
    changeFilter.update(indexCache.searchLines, changeFilterQuery, 4);
    const total = queue.length;
    const shown = changeFilterQuery ? changeFilter.count : total;

    const title = changeFilterQuery
      ? ` Changes (${shown.toLocaleString()} of ${total.toLocaleString()}) · /${printable(changeFilterQuery)}/ `
      : ` Changes (${total.toLocaleString()}) `;
    paint(frame, rect, palette.surface);
    const inside = drawBox(
      frame.cells,
      rect,
      paneBoxOptions(frame, "changes", title, palette, palette.surface),
    );

    const [filterBar, listArea] = filteringChanges
      ? split(inside, "rows", [1, -1])
      : [undefined, inside];

    if (filteringChanges && filterBar) {
      paint(frame, filterBar, palette.inputBg);
      text(
        frame,
        filterBar.x,
        filterBar.y,
        "❯ ",
        onSurface(palette.inputBg, palette.primary),
        filterBar,
      );
      Input.Root(
        frame,
        {
          id: "changes-filter",
          label: "Filter changes",
          placeholder: "Filter CL#, owner, description…",
          value: changeFilterQuery,
          onValueChange: (v) => {
            changeFilterQuery = v;
            changeFilteredIndex = 0;
          },
          onKey: (key) => changeFilterHistory.keys(key),
          onSubmit: () => {
            changeFilterHistory.record(changeFilterQuery);
            filteringChanges = false;
            const target = frame.focusables.find((p) => p.id.startsWith("changes/"));
            if (target) frame.focused = target.id;
            if (shown > 0) {
              const orig = changeFilterQuery
                ? changeFilter.at(changeFilteredIndex)
                : changeFilteredIndex;
              if (orig >= 0 && orig < total) run(shell.selectChange(orig));
            }
          },
        },
        (input) => {
          Input.Field(input, {
            x: filterBar.x + 2,
            y: filterBar.y,
            columns: Math.max(6, filterBar.columns - 2),
            rows: 1,
          });
          if (!frame.focused.startsWith("changes-filter/")) {
            frame.focused = "changes-filter/field";
          }
        },
      );
    }

    if (!total) {
      text(
        frame,
        listArea!.x + 1,
        listArea!.y,
        snapshot.status === "loading" ? "Loading…" : "No changes.",
        palette.muted,
        listArea,
      );
      return;
    }

    if (shown === 0) {
      text(
        frame,
        listArea!.x + 1,
        listArea!.y,
        `No changes matching "${printable(changeFilterQuery)}" (Esc clears)`,
        palette.muted,
        listArea,
      );
      return;
    }

    // Sync highlight index with snapshot.selected when not actively filtering
    let activeIdx = changeFilteredIndex;
    if (!changeFilterQuery && snapshot.selected) {
      const idx = indexCache.keyToIndex.get(snapshot.selected);
      if (idx !== undefined) {
        activeIdx = idx;
        changeFilteredIndex = idx;
      }
    }
    activeIdx = Math.max(0, Math.min(activeIdx, shown - 1));

    const selectRow = (filteredIdx: number) => {
      if (toastMessage) clearToast();
      changeFilteredIndex = filteredIdx;
      const origIndex = changeFilterQuery ? changeFilter.at(filteredIdx) : filteredIdx;
      const entry = queue[origIndex];
      if (!entry) return;
      const key = changeKey(entry);
      if (key !== shell.getSnapshot().selected) {
        run(shell.selectChange(origIndex));
      }
    };

    const activateRow = (idx: number) => {
      selectRow(idx);
      const fTarget = frame.focusables.find((p) => p.id.startsWith("files/"));
      if (fTarget) frame.focused = fTarget.id;
    };

    FastList.Root(
      frame,
      {
        id: "changes",
        label: "Changes",
        count: shown,
        index: activeIdx,
        onIndexChange: selectRow,
        onActivate: activateRow,
        trackStyle: onSurface(palette.surface, palette.scrollbarTrack),
        thumbStyle: onSurface(palette.surface, palette.scrollbarThumb),
        header: (hRect) => {
          const line = ` ${"Change".padEnd(7)}  ${"Owner".padEnd(8)} Description`;
          text(
            frame,
            hRect.x,
            hRect.y,
            truncate(line, hRect.columns),
            onSurface(palette.surface, palette.muted),
            hRect,
          );
        },
        drawRow: ({ index, rect: r, highlighted, focused }) => {
          const orig = changeFilterQuery ? changeFilter.at(index) : index;
          const entry = queue[orig]!;
          const rowSurface = highlighted
            ? focused
              ? palette.rowHighlightFocused
              : palette.rowHighlight
            : palette.surface;
          if (highlighted) {
            paintRow(frame, r, rowSurface);
          }
          const numStr = String(entry.source.change).padEnd(7);
          const kind = entry.source.kind;
          const badge = kind === "shelved" ? "S" : kind === "submitted" ? "✓" : "●";
          const badgeStyle = onSurface(
            rowSurface,
            kind === "shelved"
              ? palette.shelved
              : kind === "submitted"
                ? palette.submitted
                : palette.pending,
          );
          const baseText =
            highlighted && focused
              ? palette.rowHighlightFocused
              : onSurface(rowSurface, palette.text);
          const subText =
            highlighted && focused
              ? palette.rowHighlightFocused
              : onSurface(rowSurface, palette.secondary);

          let x = text(
            frame,
            r.x,
            r.y,
            highlighted ? "▸" : " ",
            onSurface(rowSurface, highlighted ? palette.primary : palette.muted),
            r,
          );
          x = text(
            frame,
            x,
            r.y,
            numStr,
            highlighted && focused
              ? palette.rowHighlightFocused
              : onSurface(rowSurface, palette.primary),
            r,
          );
          x = text(frame, x, r.y, `${badge} `, badgeStyle, r);
          x = text(frame, x, r.y, `${truncate(printable(entry.owner), 8).padEnd(8)} `, subText, r);
          const desc = truncate(printable(entry.title), Math.max(1, r.x + r.columns - x));
          if (changeFilterQuery) {
            drawMatches(frame, x, r.y, desc, changeFilterQuery, baseText, r, palette.match);
          } else {
            text(frame, x, r.y, desc, baseText, r);
          }
        },
      },
      (list) => FastList.Content(list, listArea!),
    );
  }

  function drawFiles(frame: Frame, rect: Rect, snapshot: ShellSnapshot, palette: Palette) {
    const files = snapshot.review?.files ?? [];
    const marks = getReviewedSet(snapshot.reviewed);
    const visibleFiles = getVisibleFiles(files, marks);
    const countLabel = hideReviewed
      ? `${visibleFiles.length}/${files.length}`
      : String(files.length);
    const modeBadges = [fileTreeMode ? "TREE" : "", hideReviewed ? "UNREVIEWED" : ""]
      .filter(Boolean)
      .join(" · ");
    const badgeStr = modeBadges ? ` [${modeBadges}]` : "";
    const title = ` Files (${countLabel})${badgeStr}${snapshot.reviewing ? ` · ${printable(snapshot.reviewing.label)}` : ""} `;

    paint(frame, rect, palette.surface);
    const inside = drawBox(
      frame.cells,
      rect,
      paneBoxOptions(frame, "files", title, palette, palette.surface),
    );
    if (!files.length) {
      text(
        frame,
        inside.x + 1,
        inside.y,
        snapshot.reviewLoading ? "Loading…" : snapshot.review ? "No files." : "Pick a change.",
        onSurface(palette.surface, palette.muted),
        inside,
      );
      return;
    }

    if (!visibleFiles.length) {
      text(
        frame,
        inside.x + 1,
        inside.y,
        "All files reviewed (H shows all).",
        onSurface(palette.surface, palette.muted),
        inside,
      );
      return;
    }

    if (fileTreeMode) {
      const model = getFileTree(files, marks);
      if (snapshot.reviewFile && snapshot.reviewFile !== lastTreeReviewFile) {
        lastTreeReviewFile = snapshot.reviewFile;
        const mapped = model.fileKeyToRowIndex.get(snapshot.reviewFile);
        if (mapped !== undefined) fileTreeCursor = mapped;
      }
      fileTreeCursor = Math.max(0, Math.min(fileTreeCursor, Math.max(0, model.rows.length - 1)));

      FastList.Root(
        frame,
        {
          id: "files",
          label: "Files",
          count: model.rows.length,
          index: fileTreeCursor,
          onIndexChange: (next) => {
            if (toastMessage) clearToast();
            fileTreeCursor = next;
            const row = model.rows[next];
            if (row?.kind === "file" && row.file.identity.key !== shell.getSnapshot().reviewFile) {
              lastTreeReviewFile = row.file.identity.key;
              run(shell.selectReviewFile(row.file.identity.key));
            }
          },
          onActivate: (idx) => {
            const row = model.rows[idx];
            if (!row) return;
            if (row.kind === "dir") {
              if (collapsedDirs.has(row.dirPath)) collapsedDirs.delete(row.dirPath);
              else collapsedDirs.add(row.dirPath);
              collapsedVersion++;
              return;
            }
            const dTarget = frame.focusables.find((p) => p.id.startsWith("diff/"));
            if (dTarget) frame.focused = dTarget.id;
          },
          trackStyle: onSurface(palette.surface, palette.scrollbarTrack),
          thumbStyle: onSurface(palette.surface, palette.scrollbarThumb),
          drawRow: ({ index, rect: r, highlighted, focused }) => {
            const row = model.rows[index]!;
            const rowSurface = highlighted
              ? focused
                ? palette.rowHighlightFocused
                : palette.rowHighlight
              : palette.surface;
            if (highlighted) {
              paintRow(frame, r, rowSurface);
            }
            const onRow = (s: import("tui").StyleInput) => onSurface(rowSurface, s);
            const indent = "  ".repeat(Math.min(row.depth, 6));
            if (row.kind === "dir") {
              const caret = row.collapsed ? "▸ " : "▾ ";
              let x = text(
                frame,
                r.x,
                r.y,
                `${highlighted ? "▸" : " "}${indent}${caret}`,
                highlighted && focused ? palette.rowHighlightFocused : onRow(palette.muted),
                r,
              );
              const countStr =
                row.reviewedCount > 0
                  ? ` (${row.reviewedCount}/${row.fileCount})`
                  : ` (${row.fileCount})`;
              const dirWidth = Math.max(4, r.x + r.columns - x - countStr.length);
              x = text(
                frame,
                x,
                r.y,
                truncate(`${printable(row.label)}/`, dirWidth),
                highlighted && focused ? palette.rowHighlightFocused : onRow(palette.dirName),
                r,
              );
              if (x + countStr.length <= r.x + r.columns) {
                const allReviewed = row.reviewedCount === row.fileCount && row.fileCount > 0;
                text(
                  frame,
                  x,
                  r.y,
                  countStr,
                  onRow(allReviewed ? palette.reviewed : palette.muted),
                  r,
                );
              }
              return;
            }

            const file = row.file;
            const reviewed = marks.has(shell.reviewMarkKey(file.identity.key));
            const counts = snapshot.reviewCounts[file.identity.key];
            let x = text(
              frame,
              r.x,
              r.y,
              `${highlighted ? "▸" : reviewed ? "✓" : " "}${indent}`,
              onRow(highlighted ? palette.primary : reviewed ? palette.reviewed : palette.muted),
              r,
            );
            if (highlighted && reviewed) {
              x = text(frame, x, r.y, "✓ ", onRow(palette.reviewed), r);
            } else {
              x = text(frame, x, r.y, "  ", onRow(palette.muted), r);
            }
            const actionStyle = onRow(
              file.action === "delete"
                ? palette.error
                : file.action === "add"
                  ? palette.success
                  : palette.warning,
            );
            const actionShort = file.action.slice(0, 1).toUpperCase();
            x = text(frame, x, r.y, `${actionShort} `, actionStyle, r);

            const tallyAdd = counts ? `+${counts.additions}` : "";
            const tallyDel = counts ? ` -${counts.deletions}` : "";
            const noteCount = notesData?.counts[file.identity.key] ?? 0;
            const aiCount = shell.ai?.getSnapshot().counts[file.identity.key] ?? 0;
            const noteBadge = noteCount > 0 ? ` [${noteCount}]` : "";
            const aiBadge = aiCount > 0 ? ` ◆${aiCount}` : "";
            const tallyLen =
              (counts ? tallyAdd.length + tallyDel.length + 2 : 0) +
              noteBadge.length +
              aiBadge.length;
            const nameWidth = Math.max(6, r.x + r.columns - x - tallyLen);
            x = text(
              frame,
              x,
              r.y,
              truncate(printable(row.label), nameWidth),
              highlighted && focused ? palette.rowHighlightFocused : onRow(palette.text),
              r,
            );
            if (counts && x + tallyLen <= r.x + r.columns) {
              x = text(frame, x + 2, r.y, tallyAdd, onRow(palette.success), r);
              x = text(frame, x, r.y, tallyDel, onRow(palette.error), r);
            }
            if (noteBadge && x + noteBadge.length <= r.x + r.columns) {
              x = text(frame, x, r.y, noteBadge, onRow(palette.warning), r);
            }
            if (aiBadge && x + aiBadge.length <= r.x + r.columns) {
              text(frame, x, r.y, aiBadge, onRow(palette.primary), r);
            }
          },
        },
        (list) => FastList.Content(list, inside),
      );
      return;
    }

    const currentIdx = snapshot.reviewFile
      ? (getFileIndex(visibleFiles).get(snapshot.reviewFile) ?? 0)
      : 0;

    FastList.Root(
      frame,
      {
        id: "files",
        label: "Files",
        count: visibleFiles.length,
        index: currentIdx,
        onIndexChange: (next) => {
          if (toastMessage) clearToast();
          const target = visibleFiles[next];
          if (target && target.identity.key !== shell.getSnapshot().reviewFile) {
            run(shell.selectReviewFile(target.identity.key));
          }
        },
        onActivate: () => {
          const dTarget = frame.focusables.find((p) => p.id.startsWith("diff/"));
          if (dTarget) frame.focused = dTarget.id;
        },
        trackStyle: onSurface(palette.surface, palette.scrollbarTrack),
        thumbStyle: onSurface(palette.surface, palette.scrollbarThumb),
        drawRow: ({ index, rect: r, highlighted, focused }) => {
          const file = visibleFiles[index]!;
          const reviewed = marks.has(shell.reviewMarkKey(file.identity.key));
          const counts = snapshot.reviewCounts[file.identity.key];
          const rowSurface = highlighted
            ? focused
              ? palette.rowHighlightFocused
              : palette.rowHighlight
            : palette.surface;
          if (highlighted) {
            paintRow(frame, r, rowSurface);
          }
          const onRow = (s: import("tui").StyleInput) => onSurface(rowSurface, s);
          let x = text(
            frame,
            r.x,
            r.y,
            highlighted ? "▸" : reviewed ? "✓" : " ",
            onRow(highlighted ? palette.primary : reviewed ? palette.reviewed : palette.muted),
            r,
          );
          if (highlighted && reviewed) {
            x = text(frame, x, r.y, "✓", onRow(palette.reviewed), r);
          } else {
            x = text(frame, x, r.y, " ", onRow(palette.muted), r);
          }
          const actionStyle = onRow(
            file.action === "delete"
              ? palette.error
              : file.action === "add"
                ? palette.success
                : palette.warning,
          );
          x = text(frame, x, r.y, `${file.action.padEnd(7)}`, actionStyle, r);

          const tallyAdd = counts ? `+${counts.additions}` : "";
          const tallyDel = counts ? ` -${counts.deletions}` : "";
          const noteCount = notesData?.counts[file.identity.key] ?? 0;
          const aiCount = shell.ai?.getSnapshot().counts[file.identity.key] ?? 0;
          const noteBadge = noteCount > 0 ? ` [${noteCount}]` : "";
          const aiBadge = aiCount > 0 ? ` ◆${aiCount}` : "";
          const tallyLen =
            (counts ? tallyAdd.length + tallyDel.length + 2 : 0) +
            noteBadge.length +
            aiBadge.length;
          const pathWidth = Math.max(6, r.x + r.columns - x - tallyLen);
          x = text(
            frame,
            x,
            r.y,
            truncateMiddlePath(printable(file.identity.path), pathWidth),
            highlighted && focused ? palette.rowHighlightFocused : onRow(palette.text),
            r,
          );
          if (counts && x + tallyLen <= r.x + r.columns) {
            x = text(frame, x + 2, r.y, tallyAdd, onRow(palette.success), r);
            x = text(frame, x, r.y, tallyDel, onRow(palette.error), r);
          }
          if (noteBadge && x + noteBadge.length <= r.x + r.columns) {
            x = text(frame, x, r.y, noteBadge, onRow(palette.warning), r);
          }
          if (aiBadge && x + aiBadge.length <= r.x + r.columns) {
            text(frame, x, r.y, aiBadge, onRow(palette.primary), r);
          }
        },
      },
      (list) => FastList.Content(list, inside),
    );
  }

  function drawDiff(frame: Frame, rect: Rect, snapshot: ShellSnapshot, palette: Palette) {
    const innerCols = Math.max(1, rect.columns - 2);
    lastDiffInsideCols = innerCols;
    const useSplit = isSplitActive(innerCols);
    const modeTag =
      diffMode === "auto"
        ? useSplit
          ? "AUTO·SPLIT"
          : "AUTO·UNIFIED"
        : useSplit
          ? "SPLIT"
          : "UNIFIED";
    const wsTag = ignoreWhitespace ? " -w" : "";
    const zoomTag = diffZoom ? " ZOOM" : "";
    const streamTag = continuousDiff ? " STREAM" : "";

    if (continuousDiff) {
      const prevContinuousLayout = cachedContinuous?.layout;
      const cLayout = getContinuousLayout(snapshot);
      if (useSplit !== lastContinuousSplit) {
        continuousCursor = useSplit
          ? unifiedToSplitIndex(cLayout, continuousCursor)
          : splitToUnifiedIndex(cLayout, continuousCursor);
        lastContinuousSplit = useSplit;
        visualAnchor = undefined;
      } else if (prevContinuousLayout && prevContinuousLayout !== cLayout && continuousAnchorKey) {
        // Keep cursor anchored to the same section when earlier sections finish loading.
        const secIdx = cachedContinuous?.sectionIndexByKey.get(continuousAnchorKey);
        if (secIdx !== undefined) {
          const sec = cLayout.sections[secIdx]!;
          const start = useSplit ? sec.splitStart : sec.unifiedStart;
          const end = useSplit ? sec.splitEnd : sec.unifiedEnd;
          continuousCursor = Math.min(end, start + continuousAnchorOffset);
        }
      }
      const totalRows = useSplit ? cLayout.splitRows.length : cLayout.rows.length;
      continuousCursor = Math.max(0, Math.min(continuousCursor, Math.max(0, totalRows - 1)));
      const vLo = visualAnchor !== undefined ? Math.min(visualAnchor, continuousCursor) : -1;
      const vHi = visualAnchor !== undefined ? Math.max(visualAnchor, continuousCursor) : -1;
      const visualTag = visualAnchor !== undefined ? ` VISUAL(${vHi - vLo + 1})` : "";
      const statsTag = ` +${cLayout.additions} -${cLayout.deletions}`;
      const title = ` Continuous Diff (${cLayout.sections.length} files)${statsTag} [${modeTag}${wsTag}${zoomTag}${streamTag}${visualTag}] `;
      const inside = drawBox(frame.cells, rect, paneBoxOptions(frame, "diff", title, palette));

      if (!totalRows) {
        FastList.Root(
          frame,
          {
            id: "diff",
            label: "Diff",
            count: 0,
            index: 0,
            onIndexChange: () => {},
            drawRow: () => {},
          },
          (list) => FastList.Content(list, inside),
        );
        text(
          frame,
          inside.x + 1,
          inside.y,
          "No files to display in continuous diff.",
          palette.muted,
          inside,
        );
        return;
      }

      diffColumns = useSplit
        ? Math.max(1, Math.floor((inside.columns - 2) / 2) - cLayout.numberWidth - 3)
        : Math.max(1, inside.columns - 2 * cLayout.numberWidth - 5);

      const needleLower = needle ? needle.toLowerCase() : undefined;
      const activeMatchRow =
        searchMatchIdx >= 0 && cLayout === diffForMatch ? searchMatches[searchMatchIdx] : undefined;
      const activeSection = useSplit
        ? cLayout.sectionForSplitRow(continuousCursor)
        : cLayout.sectionForRow(continuousCursor);

      if (activeSection) {
        continuousAnchorKey = activeSection.file.identity.key;
        continuousAnchorOffset = Math.max(
          0,
          continuousCursor - (useSplit ? activeSection.splitStart : activeSection.unifiedStart),
        );
        const activeSecIdx =
          cachedContinuous?.sectionIndexByKey.get(activeSection.file.identity.key) ?? 0;
        const sig = `${offsetChange ?? ""}:${activeSecIdx}:${cLayout.sections.length}:${hideReviewed ? 1 : 0}`;
        if (sig !== lastContinuousShowSig) {
          lastContinuousShowSig = sig;
          const windowKeys: string[] = [activeSection.file.identity.key];
          const maxForward = Math.min(cLayout.sections.length - 1, activeSecIdx + 18);
          for (let i = activeSecIdx + 1; i <= maxForward; i++) {
            windowKeys.push(cLayout.sections[i]!.file.identity.key);
          }
          const minBack = Math.max(0, activeSecIdx - 5);
          for (let i = activeSecIdx - 1; i >= minBack; i--) {
            windowKeys.push(cLayout.sections[i]!.file.identity.key);
          }
          shell.showReviewFiles?.(windowKeys);
        }
      }

      FastList.Root(
        frame,
        {
          id: "diff",
          label: "Diff",
          count: totalRows,
          index: continuousCursor,
          onIndexChange: (next) => {
            if (toastMessage) clearToast();
            continuousCursor = next;
            syncContinuousActiveFile(cLayout, next, useSplit);
          },
          onActivate: (idx) => {
            const sec = useSplit ? cLayout.sectionForSplitRow(idx) : cLayout.sectionForRow(idx);
            if (sec && !sec.meta.loaded) {
              run(shell.selectReviewFile(sec.file.identity.key));
            }
          },
          ...(activeSection
            ? {
                header: (hRect: Rect) =>
                  drawFileHeaderBar(frame, hRect, activeSection.meta, palette, false, true),
              }
            : {}),
          trackStyle: palette.scrollbarTrack,
          thumbStyle: palette.scrollbarThumb,
          drawRow: ({ index, rect: r, highlighted }) => {
            const isVisual = visualAnchor !== undefined && index >= vLo && index <= vHi;
            if (useSplit) {
              const sRow = cLayout.splitRows[index]!;
              const sec = cLayout.sectionForSplitRow(index);
              const isMatch =
                activeMatchRow !== undefined &&
                (sRow.left?.unifiedIndex === activeMatchRow ||
                  sRow.right?.unifiedIndex === activeMatchRow);
              drawSplitDiffRow({
                frame,
                rect: r,
                layout: cLayout,
                rowIndex: index,
                row: sRow,
                horizontal,
                isCursor: highlighted,
                isVisualSelected: isVisual,
                isSearchMatch: isMatch,
                needleLower,
                syntaxLang: sec?.lang ?? "plain",
                palette,
              });
            } else {
              const uRow = cLayout.rows[index]!;
              const sec = cLayout.sectionForRow(index);
              drawUnifiedDiffRow({
                frame,
                rect: r,
                layout: cLayout,
                rowIndex: index,
                row: uRow,
                horizontal,
                isCursor: highlighted,
                isVisualSelected: isVisual,
                isSearchMatch: index === activeMatchRow,
                needleLower,
                syntaxLang: sec?.lang ?? "plain",
                palette,
              });
            }
          },
        },
        (list) => FastList.Content(list, inside),
      );
      return;
    }

    const key = snapshot.reviewFile;
    const diff = key ? snapshot.reviewDiffs[key] : undefined;
    const files = snapshot.review?.files;
    const fileIdx = key && files ? getFileIndex(files).get(key) : undefined;
    const file = fileIdx !== undefined && files ? files[fileIdx] : undefined;
    const semLayout: SemanticDiffLayout | undefined =
      diff && semanticDiff
        ? semanticDiffRows(diff, file?.identity.path ?? diff.depotFile)
        : undefined;
    const baseLayout: DiffLayout | undefined = semLayout ?? (diff ? diffRows(diff) : undefined);
    const inlineNotes = notesData?.inline;
    const inlineAi = shell.ai?.getSnapshot().inlineFindings;
    const hasInline = Boolean(inlineNotes?.length || inlineAi?.length);
    const layout: DiffLayout | undefined =
      baseLayout && hasInline
        ? cachedNotedLayout &&
          cachedNotedLayout.base === baseLayout &&
          cachedNotedLayout.notes === inlineNotes &&
          cachedNotedLayout.ai === inlineAi
          ? cachedNotedLayout.layout
          : (cachedNotedLayout = {
              base: baseLayout,
              notes: inlineNotes,
              ai: inlineAi,
              layout: withInlineAnnotations(baseLayout, inlineNotes ?? [], inlineAi ?? []),
            }).layout
        : baseLayout;
    const syntaxLang = detectSyntaxLang(file?.identity.path);

    if (pendingJump && layout && key) {
      const target = pendingJump;
      pendingJump = undefined;
      let targetIdx = -1;
      if (useSplit) {
        targetIdx = layout.splitRows.findIndex((r) =>
          target.side === "old" ? r.left?.line === target.line : r.right?.line === target.line,
        );
      } else {
        targetIdx = layout.rows.findIndex((r) =>
          target.side === "old" ? r.oldLine === target.line : r.newLine === target.line,
        );
      }
      if (targetIdx >= 0) {
        diffCursors.set(key, makeCursorState(layout, targetIdx, useSplit, semanticDiff));
      }
    }

    const totalRows = layout ? (useSplit ? layout.splitRows.length : layout.rows.length) : 0;
    const cursor = layout && key ? resolveDiffCursor(key, layout, useSplit, semanticDiff) : 0;
    const vLo = visualAnchor !== undefined ? Math.min(visualAnchor, cursor) : -1;
    const vHi = visualAnchor !== undefined ? Math.max(visualAnchor, cursor) : -1;
    const visualTag = visualAnchor !== undefined ? ` VISUAL(${vHi - vLo + 1})` : "";
    const semTag = semanticDiff ? (semLayout?.semantic.supported ? " SEMANTIC" : " SEM:PLAIN") : "";
    const statsTag = layout ? ` +${layout.additions} -${layout.deletions}` : "";
    const rightMeta = file
      ? ` ${printable(file.oldLabel.trim())} → ${printable(file.newLabel.trim())}${statsTag} [${modeTag}${wsTag}${zoomTag}${semTag}${visualTag}] `
      : "";
    const title = file
      ? ` ${truncateMiddlePath(printable(file.identity.path), Math.max(8, rect.columns - rightMeta.length - 4))}${rightMeta}`
      : ` Diff [${modeTag}${semTag}] `;

    const inside = drawBox(frame.cells, rect, paneBoxOptions(frame, "diff", title, palette));

    if (!diff || !layout) {
      FastList.Root(
        frame,
        {
          id: "diff",
          label: "Diff",
          count: 0,
          index: 0,
          onIndexChange: () => {},
          drawRow: () => {},
        },
        (list) => FastList.Content(list, inside),
      );
      const note = key
        ? snapshot.reviewLoading
          ? "Loading the diff…"
          : (snapshot.error?.message ?? "No diff available.")
        : "Select a changelist and file to inspect its diff.";
      text(frame, inside.x + 1, inside.y, printable(note), palette.muted, inside);
      return;
    }

    diffCursors.set(key!, makeCursorState(layout, cursor, useSplit, semanticDiff));
    diffColumns = useSplit
      ? Math.max(1, Math.floor((inside.columns - 2) / 2) - layout.numberWidth - 3)
      : Math.max(1, inside.columns - 2 * layout.numberWidth - 5);

    const activeMatchRow =
      searchMatchIdx >= 0 && layout === diffForMatch ? searchMatches[searchMatchIdx] : undefined;
    const needleLower = needle ? needle.toLowerCase() : undefined;

    FastList.Root(
      frame,
      {
        id: "diff",
        label: "Diff",
        count: totalRows,
        index: cursor,
        onIndexChange: (next) => {
          if (toastMessage) clearToast();
          diffCursors.set(key!, makeCursorState(layout, next, useSplit, semanticDiff));
        },
        trackStyle: palette.scrollbarTrack,
        thumbStyle: palette.scrollbarThumb,
        drawRow: ({ index, rect: r, highlighted }) => {
          const isVisual = visualAnchor !== undefined && index >= vLo && index <= vHi;
          if (useSplit) {
            const sRow = layout.splitRows[index]!;
            const isMatch =
              activeMatchRow !== undefined &&
              (sRow.left?.unifiedIndex === activeMatchRow ||
                sRow.right?.unifiedIndex === activeMatchRow);
            drawSplitDiffRow({
              frame,
              rect: r,
              layout,
              rowIndex: index,
              row: sRow,
              horizontal,
              isCursor: highlighted,
              isVisualSelected: isVisual,
              isSearchMatch: isMatch,
              needleLower,
              syntaxLang,
              palette,
            });
          } else {
            const uRow = layout.rows[index]!;
            drawUnifiedDiffRow({
              frame,
              rect: r,
              layout,
              rowIndex: index,
              row: uRow,
              horizontal,
              isCursor: highlighted,
              isVisualSelected: isVisual,
              isSearchMatch: index === activeMatchRow,
              needleLower,
              syntaxLang,
              palette,
            });
          }
        },
      },
      (list) => FastList.Content(list, inside),
    );
  }

  function drawFooter(
    frame: Frame,
    rect: Rect,
    snapshot: ShellSnapshot,
    managing: boolean,
    compact: boolean,
    palette: Palette,
  ) {
    paintRow(frame, rect, palette.footerBg);
    const searchInfo = searchMiss
      ? `No match in this file for "${printable(needle)}"`
      : needle && searchMatches.length > 0
        ? `Match ${searchMatchIdx + 1}/${searchMatches.length} for "${printable(needle)}" (F6 next)`
        : "";

    const visualInfo =
      visualAnchor !== undefined && frame.focused.startsWith("diff/")
        ? "VISUAL · j/k/n/N extend · y copy selection · Esc clear"
        : "";

    const themePill = ` ${palette.name} `;
    const mousePill = !mouseCapture ? " SELECT " : "";
    const showPill = rect.columns >= 36;
    const rightReserve = showPill
      ? widthOf(themePill) + (mousePill ? widthOf(mousePill) + 1 : 0) + 1
      : 0;
    const hintBudget = Math.max(1, rect.columns - 2 - rightReserve);

    const specialBanner = snapshot.warning
      ? printable(snapshot.warning)
      : managing
        ? ""
        : visualInfo ||
          searchInfo ||
          (filteringChanges ? "Type to filter CLs · Enter select · Esc clear filter" : "");

    if (specialBanner) {
      const style = snapshot.warning
        ? onSurface(palette.footerBg, palette.warning)
        : visualInfo
          ? onSurface(palette.footerBg, palette.primary)
          : onSurface(palette.footerBg, palette.muted);
      text(frame, rect.x + 1, rect.y, truncate(specialBanner, hintBudget), style, rect);
    } else if (compact && !managing) {
      const compactLine = `${paneNames[compactPane - 1]} · F2-F5 panes · Ctrl+P cmds · ? help`;
      text(
        frame,
        rect.x + 1,
        rect.y,
        truncate(compactLine, hintBudget),
        onSurface(palette.footerBg, palette.muted),
        rect,
      );
    } else {
      const hints: readonly KeyHintItem[] = managing
        ? [
            { key: "↵", label: "connect" },
            ...(canLeaveConnections() ? [{ key: "Esc", label: "back" }] : []),
            { key: "a", label: "add" },
            { key: "e", label: "edit" },
            { key: "d", label: "remove" },
            { key: "m", label: "MFA" },
            { key: "Ctrl+P", label: "commands" },
          ]
        : frame.focused.startsWith("diff/")
          ? [
              { key: "n/N", label: "hunks" },
              { key: "v", label: "split" },
              { key: "V", label: "select" },
              { key: "y", label: "copy" },
              { key: "z", label: "zoom" },
              { key: "C", label: "stream" },
              { key: "Ctrl+P", label: "commands" },
              { key: "?", label: "help" },
            ]
          : frame.focused.startsWith("files/")
            ? [
                { key: "T", label: "tree" },
                { key: "H", label: "unreviewed" },
                { key: "Space", label: "reviewed" },
                { key: "y", label: "copy path" },
                { key: "C", label: "stream" },
                { key: "Ctrl+P", label: "commands" },
                { key: "?", label: "help" },
              ]
            : frame.focused.startsWith("changes/")
              ? [
                  { key: "/", label: "filter" },
                  { key: "h", label: "history" },
                  { key: "p", label: "CLs" },
                  { key: "f", label: "files" },
                  { key: "W", label: "watch" },
                  { key: "Ctrl+P", label: "commands" },
                  { key: "?", label: "help" },
                ]
              : [
                  { key: "Tab", label: "focus" },
                  { key: "1-4", label: "panes" },
                  { key: "w", label: "workspaces" },
                  { key: "p", label: "CLs" },
                  { key: "f", label: "files" },
                  { key: "Ctrl+P", label: "commands" },
                  { key: "?", label: "help" },
                ];
      drawKeyHints(
        frame,
        { x: rect.x + 1, y: rect.y, columns: hintBudget, rows: 1 },
        hints,
        palette,
        palette.footerBg,
      );
    }

    if (showPill) {
      let rx = rect.x + rect.columns;
      rx = drawRightAligned(
        frame,
        rx,
        rect.y,
        themePill,
        palette.brand === "runreal" ? palette.badge : palette.badgeMuted,
        rect,
      );
      if (mousePill && rx - widthOf(mousePill) - 1 > rect.x + 12) {
        drawRightAligned(frame, rx - 1, rect.y, mousePill, palette.pillWarning, rect);
      }
    }
  }

  function drawConfirmRemoveProfile(frame: Frame, id: string, palette: Palette) {
    const row = connection?.getSnapshot().rows.find((r) => r.id === id);
    Dialog.Root(
      frame,
      {
        id: "confirm-remove-profile",
        open: true,
        title: " Remove connection ",
        onOpenChange: (open) => {
          if (!open) confirmRemoveProfile = undefined;
        },
      },
      (dialog) =>
        Dialog.Content(
          dialog,
          center(frame.rect, Math.min(64, frame.rect.columns - 2), 7),
          ({ rect }) => {
            text(
              frame,
              rect.x + 1,
              rect.y + 1,
              `Remove saved connection "${printable(row?.name ?? id)}"?`,
              palette.warning,
              rect,
            );
            text(frame, rect.x + 1, rect.y + 3, "y remove · n / Esc cancel", palette.muted, rect);
          },
        ),
    );
    wrapTopLayerKeys(frame, (key) => {
      if (matchesShortcut(key, "y")) {
        const target = confirmRemoveProfile!;
        confirmRemoveProfile = undefined;
        run(profiles!.remove(target));
        return true;
      }
      if (matchesShortcut(key, "n") || key.name === "escape") {
        confirmRemoveProfile = undefined;
        return true;
      }
      return true;
    });
  }

  function drawProfileEditor(frame: Frame, draft: NonNullable<typeof editor>, palette: Palette) {
    const columns = Math.min(frame.rect.columns, 68);
    const profileFormFields: readonly FormField[] = [
      { name: "name", label: profileFields.name, required: true, placeholder: "e.g. Studio Main" },
      {
        name: "port",
        label: profileFields.port,
        required: true,
        placeholder: "ssl:perforce.example.com:1666",
      },
      { name: "user", label: profileFields.user, required: true, placeholder: "username" },
      { name: "client", label: profileFields.client, placeholder: "leave blank to pick later" },
      { name: "charset", label: profileFields.charset, placeholder: "utf8" },
    ];
    Dialog.Root(
      frame,
      {
        id: "profile-editor",
        open: true,
        title: draft.id ? " Edit connection " : " Add connection ",
        dismissible: !draft.saving,
        onOpenChange: (open) => {
          if (!open) editor = undefined;
        },
      },
      (root) =>
        Dialog.Content(
          root,
          center(frame.rect, columns, Math.min(20, frame.rect.rows)),
          ({ rect }) => {
            if (rect.rows < 13 || rect.columns < 20) {
              text(frame, rect.x, rect.y, "Resize terminal or press Esc", palette.error, rect);
              return;
            }
            const formHeight = Math.max(10, rect.rows - (draft.error ? 3 : 2));
            Form.Root(
              frame,
              {
                id: "profile-form",
                label: "Connection profile",
                disabled: draft.saving,
                fields: profileFormFields,
                values: {
                  name: draft.values.name ?? "",
                  port: draft.values.port ?? "",
                  user: draft.values.user ?? "",
                  client: draft.values.client ?? "",
                  charset: draft.values.charset ?? "",
                },
                onValuesChange: (values) => {
                  if (draft.saving) return;
                  draft.values = {
                    name: values.name ?? "",
                    port: values.port ?? "",
                    user: values.user ?? "",
                    ...(values.client ? { client: values.client } : {}),
                    ...(values.charset ? { charset: values.charset } : {}),
                  };
                },
                onSubmit: () => {
                  if (draft.saving) return;
                  draft.saving = true;
                  delete draft.error;
                  void profiles!
                    .save(draft.values, draft.id)
                    .then(
                      (saved) => {
                        profileHighlight = saved.id;
                        editor = undefined;
                      },
                      (error: unknown) => {
                        draft.error = error instanceof Error ? error.message : String(error);
                        draft.saving = false;
                      },
                    )
                    .finally(() => frame.redraw());
                },
                onCancel: () => {
                  if (!draft.saving) editor = undefined;
                },
              },
              (form) =>
                Form.Content(form, {
                  x: rect.x + 1,
                  y: rect.y,
                  columns: rect.columns - 2,
                  rows: formHeight,
                }),
            );
            const footerY = rect.y + rect.rows - (draft.error ? 2 : 1);
            text(
              frame,
              rect.x + 1,
              footerY,
              draft.saving ? "Saving…" : "Tab next field · Enter save · Esc cancel",
              palette.muted,
              rect,
            );
            if (draft.error)
              text(
                frame,
                rect.x + 1,
                rect.y + rect.rows - 1,
                truncate(printable(draft.error), Math.max(1, rect.columns - 2)),
                palette.error,
                rect,
              );
          },
        ),
    );
  }

  function drawChallenge(frame: Frame, current: ConnectionChallenge, palette: Palette) {
    const columns = Math.max(1, Math.min(frame.rect.columns, 72));
    const prompt = current.text.split("\n").map(printable).join("\n").trim();
    const lines = wrap(prompt, Math.max(1, columns - 4));
    const height = Math.min(frame.rect.rows, lines.length + 6);
    const fits = columns >= 12 && height >= lines.length + 5;
    Dialog.Root(
      frame,
      {
        id: "challenge",
        open: true,
        title: current.kind === "trust" ? " Trust this server? " : " Sign in ",
        dismissible: true,
        onOpenChange: (open) => {
          if (!open) current.answer();
        },
      },
      (root) =>
        Dialog.Content(root, center(frame.rect, columns, height), (content) => {
          const inside = {
            ...content.rect,
            x: content.rect.x + 1,
            columns: content.rect.columns - 2,
          };
          if (!fits) {
            text(frame, inside.x, inside.y, "Resize terminal or press Esc", palette.error, inside);
            return;
          }
          lines.forEach((line, row) =>
            text(frame, inside.x, inside.y + row, line, palette.text, inside),
          );
          const field = {
            ...inside,
            y: inside.y + lines.length + 1,
            rows: inside.rows - lines.length - 1,
          };
          if (current.kind === "trust") {
            Listbox.Root(
              frame,
              {
                id: "trust",
                label: "Trust",
                items: [
                  { value: "refuse", label: "Refuse" },
                  { value: "yes", label: "Trust the fingerprint" },
                ],
                highlighted: trustChoice,
                onHighlight: (value) => {
                  trustChoice = value;
                },
                onValueChange: (value) => current.answer(value === "yes" ? "yes" : undefined),
              },
              (list) => Listbox.Content(list, field),
            );
            return;
          }
          const masked = current.kind === "secret";
          Input.Root(
            frame,
            {
              id: "secret",
              label: masked ? "Password" : "Answer",
              ...(masked ? { agent: "secret" as const } : {}),
              value: secret,
              onValueChange: (value) => {
                secret = value;
              },
              onSubmit: (value) => current.answer(value),
            },
            (input) =>
              masked
                ? Input.Field(input, { ...field, rows: 1 }, (maskedField) => {
                    const { x, y, columns } = maskedField.rect;
                    const column = widthOf(secret.slice(0, maskedField.state.cursor));
                    const offset = Math.max(0, column - columns + 1);
                    maskedField.state.offset = offset;
                    const dots = "•".repeat(
                      Math.max(0, Math.min(columns, widthOf(secret) - offset)),
                    );
                    text(frame, x, y, dots, palette.text, maskedField.rect);
                    if (maskedField.focused) frame.cursor = { x: x + column - offset, y };
                  })
                : Input.Field(input, { ...field, rows: 1 }),
          );
          text(frame, inside.x, field.y + 1, "enter answers · esc cancels", palette.muted, inside);
        }),
    );
  }

  function findNext() {
    if (!needle) return;
    const snap = shell.getSnapshot();
    const useSplit = isSplitActive();
    if (continuousDiff) {
      const cLayout = getContinuousLayout(snap);
      if (cLayout !== diffForMatch) {
        diffForMatch = cLayout;
        const lower = needle.toLowerCase();
        searchMatches = [];
        for (let i = 0; i < cLayout.rows.length; i++) {
          if (cLayout.rows[i]!.text.toLowerCase().includes(lower)) searchMatches.push(i);
        }
        searchMatchIdx = -1;
      }
      if (!searchMatches.length) {
        searchMiss = true;
        searchMatchIdx = -1;
        return;
      }
      searchMiss = false;
      searchMatchIdx = (searchMatchIdx + 1) % searchMatches.length;
      const targetRow = searchMatches[searchMatchIdx]!;
      continuousCursor = useSplit ? unifiedToSplitIndex(cLayout, targetRow) : targetRow;
      lastContinuousSplit = useSplit;
      syncContinuousActiveFile(cLayout, continuousCursor, useSplit);
      horizontal = 0;
      return;
    }

    const diff = lastFile ? snap.reviewDiffs[lastFile] : undefined;
    if (!diff || !lastFile) return;
    const layout = semanticDiff ? semanticDiffRows(diff, diff.depotFile) : diffRows(diff);
    if (layout !== diffForMatch) {
      diffForMatch = layout;
      const lower = needle.toLowerCase();
      searchMatches = [];
      for (let i = 0; i < layout.rows.length; i++) {
        if (layout.rows[i]!.text.toLowerCase().includes(lower)) searchMatches.push(i);
      }
      searchMatchIdx = -1;
    }
    if (!searchMatches.length) {
      searchMiss = true;
      searchMatchIdx = -1;
      return;
    }
    searchMiss = false;
    searchMatchIdx = (searchMatchIdx + 1) % searchMatches.length;
    const targetRow = searchMatches[searchMatchIdx]!;
    const targetIdx = useSplit ? unifiedToSplitIndex(layout, targetRow) : targetRow;
    diffCursors.set(lastFile, makeCursorState(layout, targetIdx, useSplit, semanticDiff));
    horizontal = 0;
  }

  function drawSearch(frame: Frame, palette: Palette) {
    const dialogRect = center(frame.rect, Math.min(68, Math.max(36, frame.rect.columns - 6)), 6);
    drawModalBackdrop(frame, dialogRect, palette);
    Dialog.Root(
      frame,
      {
        id: "find-diff",
        label: "Find in the current file",
        open: true,
        title: " Find in the current file ",
        glyphs: palette.glyphs,
        style: { bg: palette.overlay.bg ?? "#181d26" },
        onOpenChange: (open) => {
          searching = open;
        },
      },
      (dialog) =>
        Dialog.Content(dialog, dialogRect, ({ rect }) => {
          paint(frame, rect, palette.overlay);
          const innerX = rect.x + 1;
          const innerW = Math.max(10, rect.columns - 2);
          const wellRect: Rect = { x: innerX, y: rect.y, columns: innerW, rows: 1 };
          paint(frame, wellRect, palette.inputBg);
          text(
            frame,
            wellRect.x,
            wellRect.y,
            " / ",
            onSurface(palette.inputBg, palette.primary),
            wellRect,
          );
          Input.Root(
            frame,
            {
              id: "diff-query",
              label: "Search text",
              autoFocus: true,
              value: query,
              placeholder: "Type text to find in diff…",
              onValueChange: (value) => {
                query = value;
              },
              onKey: (key) => diffSearchHistory.keys(key),
              onSubmit: (value) => {
                diffSearchHistory.record(value);
                needle = value.trim();
                diffForMatch = undefined;
                searchMatches = [];
                searchMatchIdx = -1;
                searchMiss = false;
                searching = false;
                findNext();
              },
            },
            (input) =>
              Input.Field(input, {
                x: wellRect.x + 3,
                y: wellRect.y,
                columns: Math.max(6, wellRect.columns - 3),
                rows: 1,
              }),
          );
          if (rect.rows >= 3) {
            text(
              frame,
              rect.x,
              rect.y + rect.rows - 2,
              "─".repeat(rect.columns),
              onSurface(palette.overlay, palette.border),
              rect,
            );
            drawKeyHints(
              frame,
              { x: innerX, y: rect.y + rect.rows - 1, columns: innerW, rows: 1 },
              [
                { key: "↵", label: "find" },
                { key: "↑/↓", label: "history" },
                { key: "F6", label: "next match" },
                { key: "Esc", label: "close" },
              ],
              palette,
              palette.overlay,
            );
          }
        }),
    );
    enableOutsideDismiss(frame, {
      onClose: () => {
        searching = false;
      },
    });
  }

  function openHistory(frame: Frame, filters: HistoryFilter = {}) {
    const request: NonNullable<typeof history> = {
      abort: new AbortController(),
      filters,
      index: 0,
      filter: "",
      filtering: false,
    };
    history = request;
    void shell
      .history(filters, request.abort.signal)
      .then(
        (rows) => {
          request.rows = rows;
          request.rangeAnchor = undefined;
          request.index = 0;
        },
        (error: unknown) => {
          request.error = error instanceof Error ? error.message : String(error);
        },
      )
      .finally(() => frame.redraw());
  }

  function historyRangeScope(
    request: NonNullable<typeof history>,
    selectedRows: readonly NonNullable<NonNullable<typeof history>["rows"]>[number][],
    client: string | undefined,
  ): RangeScope | undefined {
    const folder = request.filters.folder;
    const path = folder
      ? undefined
      : request.filters.path || (client ? `//${client}/...` : undefined);
    const user = request.filters.user;
    const filtered = request.filter.trim().length > 0;
    const changes = filtered
      ? [
          ...new Set(
            selectedRows.flatMap((row) =>
              row.source.kind === "submitted" ? [row.source.change] : [],
            ),
          ),
        ].sort((a, b) => a - b)
      : undefined;
    if (!folder && !path && !user && !changes?.length) return undefined;
    return {
      ...(folder ? { folder } : {}),
      ...(path ? { path } : {}),
      ...(user ? { user } : {}),
      ...(changes?.length ? { changes } : {}),
    };
  }

  function drawHistory(frame: Frame, request: NonNullable<typeof history>, palette: Palette) {
    const allRows = request.rows;
    const filterNeedle = request.filter.trim().toLowerCase();
    const rows =
      allRows && filterNeedle
        ? allRows.filter(
            (entry) =>
              String(entry.source.change).includes(filterNeedle) ||
              entry.owner.toLowerCase().includes(filterNeedle) ||
              entry.title.toLowerCase().includes(filterNeedle),
          )
        : allRows;
    const hasRange = request.rangeAnchor !== undefined;
    const rLo = hasRange && rows?.length ? Math.min(request.rangeAnchor!, request.index) : -1;
    const rHi = hasRange && rows?.length ? Math.max(request.rangeAnchor!, request.index) : -1;
    const titleRange = hasRange && rows?.length ? ` · RANGE ${rHi - rLo + 1} CLs` : "";

    const dialogRect = center(
      frame.rect,
      Math.min(100, frame.rect.columns - 2),
      Math.min(24, frame.rect.rows - 2),
    );
    drawModalBackdrop(frame, dialogRect, palette);
    Dialog.Root(
      frame,
      {
        id: "submitted-history",
        label: "Submitted history",
        open: true,
        title: ` Submitted history · current workspace${titleRange} `,
        glyphs: palette.glyphs,
        style: { bg: palette.overlay.bg ?? "#181d26" },
        dismissible: !request.filtering && !hasRange && !filterNeedle,
        onOpenChange: (open) => {
          if (!open) {
            request.abort.abort();
            history = undefined;
          }
        },
      },
      (dialog) =>
        Dialog.Content(dialog, dialogRect, ({ rect }) => {
          const showFilterBar = request.filtering || filterNeedle.length > 0;
          let bodyRect = rect;
          if (showFilterBar) {
            const [filterRect, rest] = split(rect, "rows", [1, -1]);
            bodyRect = rest!;
            if (request.filtering) {
              Input.Root(
                frame,
                {
                  id: "submitted-history-filter",
                  label: "Filter history",
                  value: request.filter,
                  onValueChange: (value) => {
                    request.filter = value;
                    request.index = 0;
                    request.rangeAnchor = undefined;
                  },
                  onKey: (key) => historyFilterHistory.keys(key),
                  onSubmit: () => {
                    historyFilterHistory.record(request.filter);
                    request.filtering = false;
                    const target = frame.focusables.find((p) =>
                      p.id.startsWith("submitted-changes/"),
                    );
                    if (target) frame.focused = target.id;
                  },
                },
                (input) => Input.Field(input, filterRect!),
              );
              if (!frame.focused.startsWith("submitted-history-filter/")) {
                frame.focused = "submitted-history-filter/field";
              }
            } else {
              text(
                frame,
                filterRect!.x,
                filterRect!.y,
                truncate(
                  `Filter: ${printable(request.filter)} (${rows?.length ?? 0}/${allRows?.length ?? 0}) · Esc clear`,
                  Math.max(1, filterRect!.columns),
                ),
                palette.primary,
                filterRect,
              );
            }
          }
          if (!rows?.length) {
            text(
              frame,
              bodyRect.x,
              bodyRect.y,
              printable(
                request.error ??
                  (allRows
                    ? filterNeedle
                      ? `No submitted changes match "${request.filter}".`
                      : "No submitted changes in this workspace."
                    : "Loading submitted history…"),
              ),
              request.error ? palette.error : palette.muted,
              bodyRect,
            );
            return;
          }
          request.index = Math.max(0, Math.min(request.index, rows.length - 1));
          if (request.rangeAnchor !== undefined) {
            request.rangeAnchor = Math.max(0, Math.min(request.rangeAnchor, rows.length - 1));
          }
          const [listRect, foot] = split(bodyRect, "rows", [-1, 1]);
          const openSelection = (idx: number) => {
            if (request.rangeAnchor !== undefined && request.rangeAnchor !== idx) {
              const lo = Math.min(request.rangeAnchor, idx);
              const hi = Math.max(request.rangeAnchor, idx);
              const selectedRows = rows.slice(lo, hi + 1);
              const range = submittedChangeRange(selectedRows);
              if (range.eligible) {
                const scope = historyRangeScope(request, selectedRows, shell.getSnapshot().client);
                history = undefined;
                compactPane = 4;
                run(shell.openReview(scope ? { ...range.source, scope } : range.source));
                return;
              }
            }
            const entry = rows[idx];
            if (!entry) return;
            history = undefined;
            compactPane = 4;
            run(shell.openReview(entry.source));
          };

          FastList.Root(
            frame,
            {
              id: "submitted-changes",
              label: "Submitted changes",
              count: rows.length,
              index: request.index,
              onIndexChange: (next) => {
                request.index = next;
              },
              onActivate: openSelection,
              trackStyle: palette.scrollbarTrack,
              thumbStyle: palette.scrollbarThumb,
              drawRow: ({ index, rect: r, highlighted, focused }) => {
                const entry = rows[index]!;
                const inRange = request.rangeAnchor !== undefined && index >= rLo && index <= rHi;
                if (inRange) {
                  paintRow(
                    frame,
                    r,
                    highlighted && focused ? palette.rowHighlightFocused : palette.visualRow,
                  );
                } else if (highlighted) {
                  paintRow(frame, r, focused ? palette.rowHighlightFocused : palette.rowHighlight);
                }
                const baseText =
                  highlighted && focused ? palette.rowHighlightFocused : palette.text;
                const subText =
                  highlighted && focused ? palette.rowHighlightFocused : palette.secondary;
                let x = text(
                  frame,
                  r.x,
                  r.y,
                  highlighted ? "▸" : inRange ? "▌" : " ",
                  inRange ? palette.visualGutter : highlighted ? palette.primary : palette.muted,
                  r,
                );
                x = text(
                  frame,
                  x,
                  r.y,
                  String(entry.source.change).padEnd(8),
                  highlighted && focused ? palette.rowHighlightFocused : palette.primary,
                  r,
                );
                x = text(
                  frame,
                  x,
                  r.y,
                  `${truncate(printable(entry.owner), 10).padEnd(10)} `,
                  subText,
                  r,
                );
                text(
                  frame,
                  x,
                  r.y,
                  truncate(printable(entry.title), Math.max(1, r.x + r.columns - x)),
                  baseText,
                  r,
                );
              },
            },
            (list) => FastList.Content(list, listRect!),
          );

          let footText =
            "↑↓/j/k move · / filter · Shift+↑↓ or V range · Enter open review · Esc close";
          if (request.rangeAnchor !== undefined && request.rangeAnchor !== request.index) {
            const lo = Math.min(request.rangeAnchor, request.index);
            const hi = Math.max(request.rangeAnchor, request.index);
            const range = submittedChangeRange(rows.slice(lo, hi + 1));
            if (range.eligible) {
              footText = `Range @${range.from},@${range.to} (${range.count} CLs) · Enter open combined diff · Esc clear`;
            }
          }
          text(
            frame,
            foot!.x,
            foot!.y,
            truncate(footText, Math.max(1, foot!.columns)),
            request.rangeAnchor !== undefined ? palette.primary : palette.muted,
            foot,
          );
        }),
    );

    enableOutsideDismiss(frame, {
      dismissible: !request.filtering && !hasRange && !filterNeedle,
      onClose: () => {
        request.abort.abort();
        history = undefined;
      },
    });
    wrapTopLayerKeys(frame, (key, trap) => {
      if (request.filtering) {
        if (key.name === "escape") {
          request.filtering = false;
          request.filter = "";
          request.index = 0;
          request.rangeAnchor = undefined;
          const target = frame.focusables.find((p) => p.id.startsWith("submitted-changes/"));
          if (target) frame.focused = target.id;
          return true;
        }
        return trap(key);
      }
      if (matchesCommandShortcut(key, "/")) {
        request.filtering = true;
        frame.focused = "submitted-history-filter/field";
        return true;
      }
      if (rows?.length) {
        if (matchesShortcut(key, "shift+up") || matchesShortcut(key, "shift+down")) {
          const delta = matchesShortcut(key, "shift+down") ? 1 : -1;
          if (request.rangeAnchor === undefined) request.rangeAnchor = request.index;
          request.index = Math.max(0, Math.min(rows.length - 1, request.index + delta));
          return true;
        }
        if (matchesCommandShortcut(key, "shift+v")) {
          request.rangeAnchor = request.rangeAnchor === undefined ? request.index : undefined;
          return true;
        }
      }
      if (key.name === "escape") {
        if (request.rangeAnchor !== undefined) {
          request.rangeAnchor = undefined;
          return true;
        }
        if (request.filter) {
          request.filter = "";
          request.index = 0;
          return true;
        }
      }
      return trap(key);
    });
  }

  function selectedPendingChange(): SubmitTarget | undefined {
    const snapshot = shell.getSnapshot();
    const idx = snapshot.selected
      ? getQueueIndex(snapshot.queue).keyToIndex.get(snapshot.selected)
      : undefined;
    return submitTargetForEntry(idx !== undefined ? snapshot.queue[idx] : undefined);
  }

  function activeReviewFileKey(snapshot: ShellSnapshot): string | undefined {
    if (continuousDiff && snapshot.review?.files.length) {
      const cLayout = getContinuousLayout(snapshot);
      const sec = isSplitActive()
        ? cLayout.sectionForSplitRow(continuousCursor)
        : cLayout.sectionForRow(continuousCursor);
      if (sec) return sec.file.identity.key;
    }
    return snapshot.reviewFile;
  }

  function activeNoteScope(snapshot: ShellSnapshot, key: string): string {
    const diff = snapshot.reviewDiffs[key];
    if (!diff) return "file";
    const useSplit = isSplitActive();
    const baseLayout = semanticDiff ? semanticDiffRows(diff, diff.depotFile) : diffRows(diff);
    const inlineAi = shell.ai?.getSnapshot().inlineFindings ?? [];
    const layout =
      notesData?.inline?.length || inlineAi.length
        ? withInlineAnnotations(baseLayout, notesData?.inline ?? [], inlineAi)
        : baseLayout;
    const cursor = resolveDiffCursor(key, layout, useSplit, semanticDiff);
    const lo = visualAnchor !== undefined ? Math.min(visualAnchor, cursor) : cursor;
    const hi = visualAnchor !== undefined ? Math.max(visualAnchor, cursor) : cursor;
    const linesOf = (side: "old" | "new") => {
      const found: number[] = [];
      for (let i = lo; i <= hi; i++) {
        const num = useSplit
          ? side === "old"
            ? layout.splitRows[i]?.left?.line
            : layout.splitRows[i]?.right?.line
          : side === "old"
            ? layout.rows[i]?.oldLine
            : layout.rows[i]?.newLine;
        if (num !== undefined) found.push(num);
      }
      return found;
    };
    const newLines = linesOf("new");
    if (newLines.length) {
      const a = newLines[0]!;
      const b = newLines[newLines.length - 1]!;
      return a === b ? `new ${a}` : `new ${a}-${b}`;
    }
    const oldLines = linesOf("old");
    if (oldLines.length) {
      const a = oldLines[0]!;
      const b = oldLines[oldLines.length - 1]!;
      return a === b ? `old ${a}` : `old ${a}-${b}`;
    }
    return "file";
  }

  function activeAskContext(snapshot: ShellSnapshot, key: string | undefined): AskLaunchContext {
    if (!key) {
      return {
        scope: { kind: "change" },
        scopeLabel: snapshot.reviewing?.label ?? "Changelist",
      };
    }
    const diff = snapshot.reviewDiffs[key];
    const file = snapshot.review?.files.find((f) => f.identity.key === key);
    const filePath = file?.identity.path ?? diff?.depotFile ?? key;
    if (!diff) {
      return { scope: { kind: "file", file: key }, scopeLabel: filePath };
    }
    const useSplit = isSplitActive();
    const baseLayout = semanticDiff ? semanticDiffRows(diff, diff.depotFile) : diffRows(diff);
    const inlineAi = shell.ai?.getSnapshot().inlineFindings ?? [];
    const layout =
      notesData?.inline?.length || inlineAi.length
        ? withInlineAnnotations(baseLayout, notesData?.inline ?? [], inlineAi)
        : baseLayout;
    const cursor = resolveDiffCursor(key, layout, useSplit, semanticDiff);
    const lo = visualAnchor !== undefined ? Math.min(visualAnchor, cursor) : cursor;
    const hi = visualAnchor !== undefined ? Math.max(visualAnchor, cursor) : cursor;

    // If cursor is on an inline AI finding row, anchor Ask About to that finding!
    const cursorRow = useSplit ? layout.splitRows[cursor] : layout.rows[cursor];
    const cursorFindingId = cursorRow?.noteMeta?.ai?.id;

    const codeLines: string[] = [];
    const newLines: number[] = [];
    const oldLines: number[] = [];
    for (let i = lo; i <= hi; i++) {
      if (useSplit) {
        const sr = layout.splitRows[i];
        if (sr?.right?.line !== undefined) {
          newLines.push(sr.right.line);
          codeLines.push(`${sr.right.line}: ${sr.right.rawText ?? sr.right.text}`);
        } else if (sr?.left?.line !== undefined) {
          oldLines.push(sr.left.line);
          codeLines.push(`${sr.left.line}: ${sr.left.rawText ?? sr.left.text}`);
        }
      } else {
        const ur = layout.rows[i];
        if (ur?.newLine !== undefined) {
          newLines.push(ur.newLine);
          codeLines.push(`${ur.newLine}: ${ur.rawText ?? ur.text}`);
        } else if (ur?.oldLine !== undefined) {
          oldLines.push(ur.oldLine);
          codeLines.push(`${ur.oldLine}: ${ur.rawText ?? ur.text}`);
        }
      }
    }
    const selectedCode = codeLines.length ? codeLines.slice(0, 60).join("\n") : undefined;
    let scope: NoteScope = { kind: "file", file: key };
    let scopeLabel = filePath;
    if (newLines.length) {
      const start = newLines[0]!;
      const end = newLines[newLines.length - 1]!;
      scope = { kind: "line", file: key, side: "new", start, end };
      scopeLabel = `${filePath} (new L${start}${end !== start ? `-${end}` : ""})`;
    } else if (oldLines.length) {
      const start = oldLines[0]!;
      const end = oldLines[oldLines.length - 1]!;
      scope = { kind: "line", file: key, side: "old", start, end };
      scopeLabel = `${filePath} (old L${start}${end !== start ? `-${end}` : ""})`;
    }
    return {
      scope,
      scopeLabel,
      ...(selectedCode ? { selectedCode } : {}),
      ...(cursorFindingId ? { findingId: cursorFindingId } : {}),
    };
  }

  function activeDiffLine(snapshot: ShellSnapshot, key: string): number {
    const useSplit = isSplitActive();
    if (continuousDiff && snapshot.review?.files.length) {
      const cLayout = getContinuousLayout(snapshot);
      if (useSplit) {
        const sRow = cLayout.splitRows[continuousCursor];
        return sRow?.right?.line ?? sRow?.left?.line ?? 1;
      }
      const uRow = cLayout.rows[continuousCursor];
      return uRow?.newLine ?? uRow?.oldLine ?? 1;
    }
    const diff = snapshot.reviewDiffs[key];
    if (!diff) return 1;
    const layout = semanticDiff ? semanticDiffRows(diff, diff.depotFile) : diffRows(diff);
    const cursor = resolveDiffCursor(key, layout, useSplit, semanticDiff);
    if (useSplit) {
      const sRow = layout.splitRows[cursor];
      return sRow?.right?.line ?? sRow?.left?.line ?? 1;
    }
    const uRow = layout.rows[cursor];
    return uRow?.newLine ?? uRow?.oldLine ?? 1;
  }

  function openActiveInEditor(snapshot: ShellSnapshot, frame: Frame) {
    const key = activeReviewFileKey(snapshot);
    const diff = key ? snapshot.reviewDiffs[key] : undefined;
    const localPath = diff?.localPath;
    if (!key || !localPath) {
      setToast("File is not mapped in the local workspace.", true);
      return;
    }
    const line = activeDiffLine(snapshot, key);
    const workspace = snapshot.workspaces.find((w) => w.client === snapshot.client);
    const cwd = workspace?.Root;
    const openTask = options.onOpenEditor
      ? options.onOpenEditor(localPath, line, cwd)
      : resolveEditor(cwd ? { cwd } : {}).then((tool) => {
          if (tool.terminal && options.runWithTerminal) {
            return options.runWithTerminal(() =>
              launchEditor(localPath, line, { ...(cwd ? { cwd } : {}), gui: false }),
            );
          }
          return launchEditor(localPath, line, {
            ...(cwd ? { cwd } : {}),
            gui: !tool.terminal,
          });
        });
    void openTask
      .then(
        () => {
          setToast(`Opened ${printable(localPath)}:${line}`, false);
        },
        (err: unknown) => {
          setToast(err instanceof Error ? err.message : String(err), true);
        },
      )
      .finally(() => frame.redraw());
  }

  function commands(frame: Frame): { id: CommandId; keys: readonly string[]; act(): void }[] {
    const snapshot = shell.getSnapshot();
    const state = connection?.getSnapshot();
    const actions: ReturnType<typeof commands> = [];
    const add = (id: CommandId, keys: readonly string[], act: () => void) => {
      actions.push({ id, keys: options.bindings?.[id] ?? keys, act });
    };
    add("quit", ["ctrl+c", "q"], options.onQuit);
    if (profiles && state?.session?.status && state.session.status !== "signed-out") {
      add("connections", ["ctrl+g", "c"], () => {
        connectionsOpen = !connectionsOpen;
      });
    }
    add("theme", ["t"], () => {
      const next = toggleThemePolarity(snapshot.theme);
      shell.setTheme(next);
    });
    add("theme-picker", ["ctrl+t"], () => {
      themePickerHighlight = snapshot.theme;
      themePickerOpen = true;
    });
    if (browsing(state) || !snapshot.client) return actions;

    add("refresh", ["r"], () => {
      clearToast();
      shell.refresh();
    });
    add("insights", ["shift+i"], () => {
      insightsOpen = true;
    });
    add("toggle-watch", ["shift+w"], () => {
      const next = !snapshot.watchEnabled;
      shell.setWatchEnabled(next);
      setToast(next ? "Watch mode ON (pending diffs auto-reload)" : "Watch mode OFF", false);
    });
    add("cancel", ["x"], () => {
      const active = shell.operations
        .getSnapshot()
        .find((op) => op.phase === "running" && op.cancellable !== false);
      if (active) shell.operations.cancel(active.id);
      if (shell.ai?.getSnapshot().running || shell.ai?.getSnapshot().asking) {
        shell.ai.cancel();
      }
    });
    add("workspace", ["w"], () => workspacesPanel.openSwitcher());
    add("manage", ["m"], () => workspacesPanel.openManager());
    if (shell.workspaceService) {
      add("create-workspace", ["a"], () => workspacesPanel.openCreate());
      add("edit-workspace", ["e"], () => workspacesPanel.openEditor(snapshot.client, frame));
      add("delete-workspace", ["d"], () => workspacesPanel.openDelete(snapshot.client));
    }
    add("list-streams", ["l"], () => workspacesPanel.openStreams(frame));
    add("history", ["h"], () => openHistory(frame));

    const workspace = snapshot.workspaces.find((item) => item.client === snapshot.client);
    if (workspace && !workspace.remote && shell.workspaceService) {
      add("sync-workspace", ["ctrl+s", "s"], sync.open);
    }
    if (shell.changelistContext) {
      add("changelists", ["p"], () => changelistsPanel.open(frame));
    }
    if (shell.fileContext) {
      add("files", ["f"], () => filesPanel.openBrowser(frame));
      add("scan-local", ["shift+f"], () => filesPanel.openScan("reconcile", frame));
    }
    if (shell.submissionContext) {
      const pending = selectedPendingChange();
      if (pending) {
        add("submit", ["shift+s"], () =>
          submitPanel.openSubmit(pending.change, pending.shelf, frame),
        );
        add("resolve", ["shift+r"], () => submitPanel.openResolve(pending.change, frame));
      }
    }

    add("next-change", ["shift+j"], () => run(shell.stepChange(1)));
    add("previous-change", ["shift+k"], () => run(shell.stepChange(-1)));

    const activeFileKey = activeReviewFileKey(snapshot);
    if (shell.ai) {
      add("ai-configure", [], () => aiPanel.openConfig(frame));
    }
    if (snapshot.review && shell.ai) {
      add("ai-panel", ["shift+a"], () => aiPanel.openReview(frame));
      add("ai-ask", ["shift+q"], () =>
        aiPanel.openAsk(activeAskContext(snapshot, activeFileKey), frame),
      );
      add("ai-copy-for-agent", ["shift+y"], () => {
        void shell.ai.exportForAgent().then(
          ({ markdown, payload }) => {
            doCopy(
              markdown,
              `Copied review for agent (${payload.findings.length} AI, ${payload.notes.length} notes)`,
            );
          },
          (err: unknown) => {
            setToast(err instanceof Error ? err.message : String(err), true);
            lastFrame?.redraw();
          },
        );
      });
    }
    if (activeFileKey) {
      add("reviewed", ["ctrl+y"], () => run(shell.toggleReviewed(activeFileKey)));
      add("notes", ["b"], () =>
        notesPanel.openNotes(frame, activeNoteScope(snapshot, activeFileKey)),
      );
      const files = snapshot.review?.files;
      const curIdx = files ? getFileIndex(files).get(activeFileKey) : undefined;
      const curFile = curIdx !== undefined && files ? files[curIdx] : undefined;
      if (curFile) {
        add("versions", ["="], () => notesPanel.openRevisions(curFile, frame));
      }
      add("editor", ["o"], () => openActiveInEditor(snapshot, frame));
    }

    add("split-diff", ["v"], () => {
      cycleDiffMode();
    });
    add("toggle-file-tree", ["shift+t"], () => {
      fileTreeMode = !fileTreeMode;
      lastTreeReviewFile = undefined;
    });
    add("hide-reviewed", ["shift+h"], () => {
      hideReviewed = !hideReviewed;
      lastTreeReviewFile = undefined;
      setToast(hideReviewed ? "Hiding reviewed files" : "Showing all files", false);
    });
    add("continuous-diff", ["shift+c"], () => {
      continuousDiff = !continuousDiff;
      visualAnchor = undefined;
      searchMatches = [];
      searchMatchIdx = -1;
      diffForMatch = undefined;
      searchMiss = false;
      lastContinuousShowSig = "";
      if (continuousDiff) {
        const useSplit = isSplitActive();
        lastContinuousSplit = useSplit;
        const cLayout = getContinuousLayout(snapshot);
        const secIdx = snapshot.reviewFile
          ? cachedContinuous?.sectionIndexByKey.get(snapshot.reviewFile)
          : undefined;
        const sec = secIdx !== undefined ? cLayout.sections[secIdx] : cLayout.sections[0];
        if (sec) {
          continuousCursor = useSplit ? sec.splitStart : sec.unifiedStart;
          continuousAnchorKey = sec.file.identity.key;
          continuousAnchorOffset = 0;
        }
      } else {
        continuousAnchorKey = undefined;
        continuousAnchorOffset = 0;
        shell.showReviewFiles?.([]);
      }
      setToast(continuousDiff ? "Continuous multi-file diff ON" : "Single-file diff mode", false);
    });
    add("semantic-diff", ["shift+m"], () => {
      semanticDiff = !semanticDiff;
      visualAnchor = undefined;
      if (semanticDiff && snapshot.reviewFile) {
        const diff = snapshot.reviewDiffs[snapshot.reviewFile];
        if (diff) {
          if (!diff.patch) {
            const isOversized = Boolean(
              diff.summary && /large|oversized|too large|limit/i.test(diff.summary),
            );
            setToast(
              diff.binary
                ? "Semantic diff: binary file (no patch)"
                : isOversized
                  ? "Semantic diff: oversized file (no inline patch)"
                  : "Semantic diff: no inline patch available",
              false,
            );
            return;
          }
          const files = snapshot.review?.files;
          const idx = files ? getFileIndex(files).get(snapshot.reviewFile) : undefined;
          const filePath = idx !== undefined && files ? files[idx]!.identity.path : diff.depotFile;
          const sem = semanticDiffRows(diff, filePath).semantic;
          if (!sem.supported) {
            setToast(
              sem.fallbackReason === "oversized-file"
                ? "Semantic diff: oversized file (using plain diff)"
                : sem.fallbackReason === "empty-diff"
                  ? "Semantic diff: empty diff (no changes)"
                  : "Semantic diff: unsupported language (using plain diff)",
              false,
            );
            return;
          }
        }
      }
      setToast(semanticDiff ? "Semantic/structural diff ON" : "Standard diff view", false);
    });
    add("visual-select", ["shift+v"], () => {
      if (!frame.focused.startsWith("diff/")) return;
      if (visualAnchor !== undefined) {
        visualAnchor = undefined;
      } else {
        const cur = continuousDiff
          ? continuousCursor
          : (diffCursors.get(lastFile ?? "")?.index ?? 0);
        visualAnchor = cur;
      }
    });
    add("copy-selection", ["y"], () => {
      copyFocusedContext(frame);
    });
    const hasSearchableDiff =
      (snapshot.reviewFile && snapshot.reviewDiffs[snapshot.reviewFile]) ||
      (continuousDiff && (snapshot.review?.files.length ?? 0) > 0);
    if (snapshot.reviewFile && snapshot.reviewDiffs[snapshot.reviewFile]) {
      add("expand-diff", ["+"], () => {
        contextLines = contextLines === 3 ? 15 : contextLines === 15 ? "file" : 3;
        run(shell.selectReviewFile(snapshot.reviewFile!, diffOptions()));
      });
      add("whitespace", ["i"], () => {
        ignoreWhitespace = !ignoreWhitespace;
        run(shell.selectReviewFile(snapshot.reviewFile!, diffOptions()));
      });
    }
    if (hasSearchableDiff) {
      add("find-diff", ["/"], () => {
        if (frame.focused.startsWith("changes/")) {
          filteringChanges = true;
          return;
        }
        compactPane = 4;
        query = needle;
        searching = true;
      });
      if (needle) add("find-next", ["f6"], findNext);
    } else if (frame.focused.startsWith("changes/")) {
      add("find-diff", ["/"], () => {
        filteringChanges = true;
      });
    }
    return actions;
  }

  function commandCategoryFor(id: CommandId): Exclude<PaletteCategory, "All"> {
    switch (id) {
      case "theme":
      case "theme-picker":
        return "Theme";
      case "workspace":
      case "manage":
      case "create-workspace":
      case "edit-workspace":
      case "sync-workspace":
      case "delete-workspace":
      case "list-streams":
      case "next-workspace":
        return "Workspaces";
      case "ai-panel":
      case "ai-ask":
      case "ai-configure":
      case "ai-copy-for-agent":
        return "AI";
      case "split-diff":
      case "toggle-file-tree":
      case "hide-reviewed":
      case "continuous-diff":
      case "semantic-diff":
      case "expand-diff":
      case "whitespace":
      case "toggle-watch":
      case "insights":
        return "View";
      case "changelists":
      case "files":
      case "scan-local":
      case "submit":
      case "resolve":
      case "history":
      case "versions":
      case "refresh":
      case "cancel":
      case "connections":
        return "Perforce";
      case "quit":
        return "App";
      default:
        return "Review";
    }
  }

  function commandMetadataFor(
    id: CommandId,
    snapshot: ShellSnapshot,
  ): {
    keywords?: string;
    description?: string;
    badge?: string;
    badgeTone?: PaletteActionItem["badgeTone"];
  } {
    switch (id) {
      case "split-diff": {
        const mode = isSplitActive() ? "SPLIT" : "UNIFIED";
        return {
          keywords: "layout side by side unified auto diff",
          description: `Cycle diff layout (currently ${diffMode.toUpperCase()} → ${mode})`,
          badge: diffMode === "auto" ? `AUTO·${mode}` : mode,
          badgeTone: "primary",
        };
      }
      case "toggle-file-tree":
        return {
          keywords: "folder directory hierarchy tree flat files",
          description: "Toggle collapsible depot directory tree in Files pane",
          badge: fileTreeMode ? "ON" : "OFF",
          badgeTone: fileTreeMode ? "success" : "muted",
        };
      case "hide-reviewed":
        return {
          keywords: "filter unreviewed remaining files check",
          description: "Hide already-reviewed files from the review list",
          badge: hideReviewed ? "ON" : "OFF",
          badgeTone: hideReviewed ? "success" : "muted",
        };
      case "continuous-diff":
        return {
          keywords: "stream multi file all files scroll diff",
          description: "Stream all files in the changelist into one scrollable diff",
          badge: continuousDiff ? "ON" : "OFF",
          badgeTone: continuousDiff ? "success" : "muted",
        };
      case "semantic-diff":
        return {
          keywords: "structural ast symbols functions diff",
          description: "Group hunks by functions, classes, and structural declarations",
          badge: semanticDiff ? "ON" : "OFF",
          badgeTone: semanticDiff ? "success" : "muted",
        };
      case "toggle-watch":
        return {
          keywords: "auto reload save live poll watch",
          description: "Automatically reload pending diffs when local files change",
          badge: snapshot.watchEnabled ? "ON" : "OFF",
          badgeTone: snapshot.watchEnabled ? "success" : "muted",
        };
      case "whitespace":
        return {
          keywords: "ignore spaces indentation tabs -w diff",
          description: "Ignore whitespace-only changes in the current diff",
          badge: ignoreWhitespace ? "IGNORED" : "EXACT",
          badgeTone: ignoreWhitespace ? "warning" : "muted",
        };
      case "expand-diff":
        return {
          keywords: "context lines full file expand diff",
          description: "Expand surrounding context lines (3 → 15 → whole file)",
          badge: contextLines === "file" ? "FULL" : `${contextLines}L`,
          badgeTone: contextLines === 3 ? "muted" : "primary",
        };
      case "theme-picker":
        return {
          keywords: "color palette dark light runreal studio appearance",
          description: "Open Theme Studio with live surface and diff previews",
          badge: paletteFor(snapshot.theme).name,
          badgeTone: "primary",
        };
      case "theme":
        return {
          keywords: "dark light polarity appearance color",
          description: "Flip between dark and light polarity in the active theme family",
          badge: paletteFor(snapshot.theme).light ? "LIGHT" : "DARK",
          badgeTone: "muted",
        };
      case "insights":
        return {
          keywords: "telemetry stats churn chart metrics fps",
          description: "View review KPIs, per-file churn chart, and render telemetry",
        };
      case "submit":
        return {
          keywords: "commit push checkin p4 submit changelist",
          description: "Run final checklist, diff review, and submit pending changelist",
        };
      case "resolve":
        return {
          keywords: "merge conflict integrate p4 resolve",
          description: "Preview and resolve pending integrations or conflicts",
        };
      case "sync-workspace":
        return {
          keywords: "get latest pull p4 sync update workspace",
          description: "Preview and apply a Perforce workspace sync",
        };
      case "changelists":
        return {
          keywords: "pending shelve unshelve revert cl p4 changes",
          description: "Create, edit, shelve, unshelve, move, or revert changelists",
        };
      case "files":
        return {
          keywords: "depot workspace browser checkout add delete",
          description: "Browse depot & workspace files and run Perforce file actions",
        };
      case "scan-local":
        return {
          keywords: "reconcile status offline edits modified untracked",
          description: "Scan local workspace for offline edits, adds, and deletes",
        };
      case "history":
        return {
          keywords: "submitted log commits range diff p4 changes",
          description: "Browse submitted changelists and compare @from,@to ranges",
        };
      case "notes":
        return {
          keywords: "annotations comments review feedback export markdown",
          description: "Add, reply to, or export line-anchored local review notes",
        };
      case "ai-panel":
        return {
          keywords: "libfx llm findings code review assistant",
          description: "Run AI code review, triage findings, and export for agents",
        };
      case "ai-ask":
        return {
          keywords: "question explain chat llm code",
          description: "Ask a read-only question about the active file or selection",
        };
      default:
        return {};
    }
  }

  function buildPaletteItems(frame: Frame): PaletteActionItem[] {
    const snapshot = shell.getSnapshot();
    const state = connection?.getSnapshot();
    const items: PaletteActionItem[] = [];
    const seen = new Set<string>();

    // 1. All currently active contextual commands from the catalogue
    for (const action of commands(frame)) {
      seen.add(action.id);
      const entry = command(action.id);
      const meta = commandMetadataFor(action.id, snapshot);
      items.push({
        id: action.id,
        title: entry.title,
        category: commandCategoryFor(action.id),
        keys: action.keys,
        ...(meta.keywords ? { keywords: meta.keywords } : {}),
        ...(meta.description ? { description: meta.description } : {}),
        ...(meta.badge ? { badge: meta.badge } : {}),
        ...(meta.badgeTone ? { badgeTone: meta.badgeTone } : {}),
        act: action.act,
      });
    }

    // 2. Direct workbench actions (navigation, zoom, mouse mode, themes, quick workspace switch)
    if (!browsing(state) && snapshot.client) {
      const jumpPane = (paneIdx: number) => {
        diffZoom = false;
        compactPane = paneIdx + 1;
        if (frame.rect.columns >= 72 && frame.rect.rows >= 17) {
          const id = paneNames[paneIdx]!.toLowerCase();
          const target = frame.focusables.find((part) => part.id.startsWith(`${id}/`));
          if (target) frame.focus(target.id);
        }
      };

      items.push(
        {
          id: "nav:diff-zoom",
          title: diffZoom ? "Restore 4-pane workbench layout" : "Zoom Diff pane to full width",
          category: "View",
          keys: ["z"],
          keywords: "maximize fullscreen focus diff zoom",
          description:
            "Expand the Diff pane across the full terminal width (auto-splits >=130 cols)",
          badge: diffZoom ? "ZOOMED" : "4-PANE",
          badgeTone: diffZoom ? "primary" : "muted",
          act: () => {
            diffZoom = !diffZoom;
          },
        },
        {
          id: "nav:pane-workspaces",
          title: "Focus Workspaces pane",
          category: "Workspaces",
          keys: ["1", "f2"],
          keywords: "jump pane sidebar clients",
          description: "Move keyboard focus to the Workspaces pane",
          act: () => jumpPane(0),
        },
        {
          id: "nav:pane-changes",
          title: "Focus Changes pane",
          category: "Review",
          keys: ["2", "f3"],
          keywords: "jump pane queue changelists",
          description: "Move keyboard focus to the Changes queue pane",
          act: () => jumpPane(1),
        },
        {
          id: "nav:pane-files",
          title: "Focus Files pane",
          category: "Review",
          keys: ["3", "f4"],
          keywords: "jump pane review files",
          description: "Move keyboard focus to the Files pane",
          act: () => jumpPane(2),
        },
        {
          id: "nav:pane-diff",
          title: "Focus Diff pane",
          category: "Review",
          keys: ["4", "f5"],
          keywords: "jump pane code diff viewer",
          description: "Move keyboard focus to the Diff viewer pane",
          act: () => jumpPane(3),
        },
      );

      // Quick workspace switching directly from the palette
      for (const ws of snapshot.workspaces.slice(0, 12)) {
        const isCur = ws.client === snapshot.client;
        items.push({
          id: `ws:${ws.client}`,
          title: `Switch workspace: ${printable(ws.client)}`,
          category: "Workspaces",
          keys: [],
          keywords: `client stream ${ws.Stream ?? ""} ${ws.Root ?? ""}`,
          description: ws.Stream
            ? `Switch to ${printable(ws.client)} (${printable(ws.Stream)})`
            : `Switch to Perforce workspace ${printable(ws.client)}`,
          ...(isCur ? { badge: "CURRENT", badgeTone: "success" as const } : {}),
          act: () => {
            if (!isCur) {
              run(shell.switchWorkspace(ws.client));
              setToast(`Switched workspace → ${printable(ws.client)}`, false);
            }
          },
        });
      }
    }

    // Direct Theme switching commands
    for (const opt of THEME_OPTIONS) {
      const active = snapshot.theme === opt.value;
      items.push({
        id: `theme:${opt.value}`,
        title: `Theme: ${opt.label}`,
        category: "Theme",
        keys: [],
        keywords: `color appearance palette ${opt.palette.description}`,
        description: opt.palette.description,
        ...(active ? { badge: "ACTIVE", badgeTone: "success" as const } : {}),
        act: () => {
          shell.setTheme(opt.value);
          setToast(`Theme: ${opt.palette.name}`, false);
        },
      });
    }

    // Sidebar pane resize commands (createResize + capturePointer)
    const curSidebar = effectiveSidebarWidth(lastBodyColumns, snapshot);
    items.push(
      {
        id: "layout:widen-sidebar",
        title: "Widen sidebar pane (+4 cols)",
        category: "View",
        keys: ["alt+right"],
        keywords: "resize split divider sidebar width layout drag",
        description: "Widen the left sidebar pane (or drag the divider between sidebar and diff)",
        badge: `${curSidebar.width}c`,
        act: () => {
          const next = clampSidebarWidth(curSidebar.width + 4, lastBodyColumns).width;
          applySidebarWidth(next, true);
          setToast(`Sidebar width: ${next} cols`, false);
        },
      },
      {
        id: "layout:narrow-sidebar",
        title: "Narrow sidebar pane (-4 cols)",
        category: "View",
        keys: ["alt+left"],
        keywords: "resize split divider sidebar width layout drag",
        description: "Narrow the left sidebar pane to give more room to the diff view",
        badge: `${curSidebar.width}c`,
        act: () => {
          const next = clampSidebarWidth(curSidebar.width - 4, lastBodyColumns).width;
          applySidebarWidth(next, true);
          setToast(`Sidebar width: ${next} cols`, false);
        },
      },
      {
        id: "layout:reset-sidebar",
        title: "Reset sidebar width to automatic",
        category: "View",
        keys: ["alt+0"],
        keywords: "resize split divider sidebar width reset default",
        description: "Restore automatic proportional sidebar width",
        ...(curSidebar.custom ? { badge: "CUSTOM", badgeTone: "primary" as const } : {}),
        act: () => {
          applySidebarWidth(undefined, true);
          setToast("Sidebar width: auto", false);
        },
      },
    );

    // Runtime mouse mode toggle (tui frame.mouse)
    items.push({
      id: "app:toggle-mouse",
      title: mouseCapture
        ? "Switch to native terminal text selection (mouse off)"
        : "Enable TUI mouse clicks & wheel scrolling",
      category: "App",
      keys: [],
      keywords: "mouse select copy drag wheel scroll native terminal",
      description:
        "Toggle mouse capture: clicks/wheel/drag-resize vs native terminal drag-to-select",
      badge: mouseCapture ? "CLICKS" : "NATIVE",
      badgeTone: mouseCapture ? "primary" : "warning",
      act: () => {
        mouseCapture = !mouseCapture;
        frame.mouse = mouseCapture;
        setToast(
          mouseCapture ? "Mouse clicks & wheel ON" : "Native terminal text selection ON",
          false,
        );
      },
    });

    // Jump to Key Guide
    if (!seen.has("help")) {
      items.push({
        id: "help",
        title: command("help").title,
        category: "App",
        keys: keysFor("help", bindings),
        keywords: "shortcuts bindings cheatsheet keys manual",
        description: "Open the categorized Key Guide with all active shortcuts",
        act: () => {
          keyGuideTab = "all";
          commandMenu = "help";
        },
      });
    }

    return items;
  }

  function buildKeyGuideEntries(frame: Frame): KeyGuideEntry[] {
    const activeIds = new Set<string>(commands(frame).map((a) => a.id));
    const entries: KeyGuideEntry[] = [
      {
        section: "Navigation",
        keys: ["tab", "shift+tab"],
        title: "Move focus between panes",
        active: true,
      },
      {
        section: "Navigation",
        keys: ["1", "2", "3", "4"],
        title: "Jump directly to Workspaces / Changes / Files / Diff",
        active: true,
      },
      {
        section: "Navigation",
        keys: ["alt+left", "alt+right", "alt+0"],
        title: "Resize or reset sidebar pane width (or drag divider)",
        active: true,
      },
      { section: "Navigation", keys: ["z"], title: "Zoom Diff pane full-width", active: true },
      {
        section: "Navigation",
        keys: ["j", "k"],
        title: "Move cursor down / up in active list or diff",
        active: true,
      },
      {
        section: "Navigation",
        keys: ["[", "]"],
        title: "Previous / next review file",
        active: true,
      },
      {
        section: "Navigation",
        keys: ["n", "shift+n"],
        title: "Next / previous diff hunk",
        active: true,
      },
      {
        section: "Navigation",
        keys: ["ctrl+d", "ctrl+u"],
        title: "Half-page down / up",
        active: true,
      },
      {
        section: "Navigation",
        keys: ["g", "shift+g"],
        title: "Jump to top / bottom",
        active: true,
      },
    ];

    const addCat = (section: KeyGuideEntry["section"], ids: readonly CommandId[]) => {
      for (const id of ids) {
        const c = command(id);
        entries.push({
          section,
          keys: keysFor(id, bindings),
          title: c.title,
          active: activeIds.has(id) || id === "palette" || id === "help" || id === "reviewed",
        });
      }
    };

    addCat("Review", [
      "split-diff",
      "toggle-file-tree",
      "hide-reviewed",
      "continuous-diff",
      "semantic-diff",
      "visual-select",
      "copy-selection",
      "reviewed",
      "find-diff",
      "find-next",
      "expand-diff",
      "whitespace",
      "editor",
      "versions",
    ]);
    addCat("Perforce", [
      "changelists",
      "files",
      "scan-local",
      "submit",
      "resolve",
      "sync-workspace",
      "workspace",
      "manage",
      "create-workspace",
      "edit-workspace",
      "delete-workspace",
      "list-streams",
      "history",
      "next-change",
      "previous-change",
      "toggle-watch",
      "refresh",
      "cancel",
      "connections",
    ]);
    addCat("Panels & AI", [
      "notes",
      "ai-panel",
      "ai-ask",
      "ai-copy-for-agent",
      "ai-configure",
      "insights",
    ]);
    addCat("App", ["palette", "help", "theme-picker", "theme", "quit"]);

    return entries;
  }

  function drawPaletteOverlay(frame: Frame, palette: Palette) {
    drawCommandPaletteDialog(frame, {
      open: true,
      state: paletteState,
      items: buildPaletteItems(frame),
      palette,
      onClose: () => {
        commandMenu = undefined;
      },
      onExecute: (item) => {
        item.act();
      },
    });
  }

  function drawKeyGuideOverlay(frame: Frame, palette: Palette) {
    drawKeyGuideDialog(frame, {
      open: true,
      tab: keyGuideTab,
      entries: buildKeyGuideEntries(frame),
      palette,
      onTabChange: (next) => {
        keyGuideTab = next;
      },
      onOpenPalette: () => {
        resetCommandPaletteState(paletteState);
        commandMenu = "palette";
      },
      onClose: () => {
        commandMenu = undefined;
      },
    });
  }

  function copyFocusedContext(frame: Frame) {
    const snapshot = shell.getSnapshot();
    if (frame.focused.startsWith("changes/")) {
      const queue = snapshot.queue;
      const orig = changeFilterQuery ? changeFilter.at(changeFilteredIndex) : changeFilteredIndex;
      const entry = queue[orig];
      if (entry) {
        const cl = String(entry.source.change);
        doCopy(cl, `Copied CL ${cl}`);
      }
      return;
    }

    if (frame.focused.startsWith("files/")) {
      const files = snapshot.review?.files ?? [];
      const marks = getReviewedSet(snapshot.reviewed);
      if (fileTreeMode) {
        const model = getFileTree(files, marks);
        const row = model.rows[fileTreeCursor];
        if (row) {
          const path = row.kind === "dir" ? row.dirPath : row.file.identity.path;
          doCopy(path, `Copied ${path}`);
        }
        return;
      }
      const targetKey = snapshot.reviewFile;
      const idx = targetKey ? getFileIndex(files).get(targetKey) : undefined;
      const file = idx !== undefined ? files[idx] : undefined;
      if (file) {
        doCopy(file.identity.path, `Copied ${file.identity.path}`);
      }
      return;
    }

    if (frame.focused.startsWith("diff/")) {
      const useSplit = isSplitActive();
      const diff = lastFile ? snapshot.reviewDiffs[lastFile] : undefined;
      const layout: DiffLayout | undefined = continuousDiff
        ? getContinuousLayout(snapshot)
        : diff
          ? semanticDiff
            ? semanticDiffRows(diff, diff.depotFile)
            : diffRows(diff)
          : undefined;
      if (!layout) return;
      const total = useSplit ? layout.splitRows.length : layout.rows.length;
      if (total <= 0) return;
      const cur = Math.max(
        0,
        Math.min(
          continuousDiff ? continuousCursor : (diffCursors.get(lastFile ?? "")?.index ?? 0),
          total - 1,
        ),
      );
      const lo = visualAnchor !== undefined ? Math.max(0, Math.min(visualAnchor, cur)) : cur;
      const hi =
        visualAnchor !== undefined ? Math.min(total - 1, Math.max(visualAnchor, cur)) : cur;
      const out: string[] = [];
      for (let i = lo; i <= hi; i++) {
        if (useSplit) {
          const sRow = layout.splitRows[i]!;
          if (sRow.kind === "pair") {
            out.push(
              sRow.right?.rawText ??
                sRow.right?.text ??
                sRow.left?.rawText ??
                sRow.left?.text ??
                "",
            );
          } else {
            out.push(sRow.text ?? "");
          }
        } else {
          const row = layout.rows[i]!;
          out.push(row.rawText ?? row.text);
        }
      }
      visualAnchor = undefined;
      const count = out.length;
      doCopy(out.join("\n"), count === 1 ? "Copied 1 line" : `Copied ${count} lines`);
    }
  }

  function keys(key: Key, frame: Frame) {
    if (toastMessage) clearToast();

    if (matchesShortcut(key, "ctrl+c")) {
      options.onQuit();
      return true;
    }

    if (profiles?.notices.getSnapshot().length && matchesShortcut(key, "ctrl+l")) {
      profiles.notices.acknowledge();
      return true;
    }

    const state = connection?.getSnapshot();
    const managing = !!(profiles && state && browsing(state));

    // Inline Changes filter Escape handling (only while main view is active)
    if (filteringChanges && !managing) {
      if (key.name === "escape") {
        filteringChanges = false;
        changeFilterQuery = "";
        const target = frame.focusables.find((p) => p.id.startsWith("changes/"));
        if (target) frame.focused = target.id;
        return true;
      }
      return false;
    }

    if (!anyModalOpen() && !managing && !diffZoom && !searching) {
      if (matchesShortcut(key, "alt+right") || matchesShortcut(key, "alt+shift+right")) {
        const delta = key.shift ? 8 : 4;
        const cur = effectiveSidebarWidth(lastBodyColumns, shell.getSnapshot());
        const next = clampSidebarWidth(cur.width + delta, lastBodyColumns).width;
        applySidebarWidth(next, true);
        setToast(`Sidebar width: ${next} cols`, false);
        return true;
      }
      if (matchesShortcut(key, "alt+left") || matchesShortcut(key, "alt+shift+left")) {
        const delta = key.shift ? 8 : 4;
        const cur = effectiveSidebarWidth(lastBodyColumns, shell.getSnapshot());
        const next = clampSidebarWidth(cur.width - delta, lastBodyColumns).width;
        applySidebarWidth(next, true);
        setToast(`Sidebar width: ${next} cols`, false);
        return true;
      }
      if (matchesShortcut(key, "alt+0")) {
        applySidebarWidth(undefined, true);
        setToast("Sidebar width: auto", false);
        return true;
      }
    }

    // Clear active visual line selection in Diff with Escape
    if (
      !anyModalOpen() &&
      visualAnchor !== undefined &&
      key.name === "escape" &&
      frame.focused.startsWith("diff/")
    ) {
      visualAnchor = undefined;
      return true;
    }

    // Clear active changes filter with Escape when focused on Changes
    if (
      !anyModalOpen() &&
      changeFilterQuery &&
      key.name === "escape" &&
      frame.focused.startsWith("changes/")
    ) {
      changeFilterQuery = "";
      return true;
    }

    if (profiles && state && !state.connecting && browsing(state)) {
      const row = state.rows.find(
        (item) => item.id === (profileHighlight ?? state.current ?? state.rows[0]?.id),
      );
      if (matchesShortcut(key, "ctrl+n") || matchesCommand(key, "connections.add", bindings)) {
        editor = { values: { name: "", port: "", user: "" }, saving: false };
        return true;
      }
      if (
        (matchesShortcut(key, "ctrl+e") || matchesCommand(key, "connections.edit", bindings)) &&
        row &&
        !row.discovered
      ) {
        editor = { id: row.id, values: { ...row }, saving: false };
        return true;
      }
      if (matchesCommand(key, "connections.remove", bindings) && row && !row.discovered) {
        confirmRemoveProfile = row.id;
        return true;
      }
      if (matchesCommand(key, "connections.sign-out", bindings) && state.current) {
        run(profiles.logout());
        return true;
      }
      if (matchesCommand(key, "connections.mfa", bindings) && state.current) {
        run(
          profiles.mfa().then((ok) => {
            if (ok) {
              connectionsOpen = false;
              frame.redraw();
            }
          }),
        );
        return true;
      }
    }

    if (profiles && state?.connecting && key.name === "escape") {
      profiles.cancel();
      return true;
    }

    if (canLeaveConnections() && !anyModalOpen() && key.name === "escape") {
      connectionsOpen = false;
      return true;
    }

    const isPalette =
      matchesCommand(key, "palette", bindings) ||
      (!bindings.palette && matchesShortcut(key, "ctrl+k"));
    const isHelp = !isPalette && matchesCommand(key, "help", bindings);
    if (isPalette || isHelp) {
      query = "";
      if (isPalette) {
        resetCommandPaletteState(paletteState);
        commandMenu = "palette";
      } else {
        keyGuideTab = "all";
        commandMenu = "help";
      }
      return true;
    }

    // Zoom toggle for Diff pane
    if (!browsing(state) && key.name === "char" && key.alone && key.text === "z") {
      diffZoom = !diffZoom;
      return true;
    }

    // Reviewed mark shortcut (Space by default, or user keys.json override) in Files or Diff
    if (
      !browsing(state) &&
      matchesCommand(key, "reviewed", bindings) &&
      (frame.focused.startsWith("files/") || frame.focused.startsWith("diff/"))
    ) {
      const snap = shell.getSnapshot();
      const files = snap.review?.files ?? [];
      const marks = getReviewedSet(snap.reviewed);
      let targetKey = frame.focused.startsWith("diff/")
        ? activeReviewFileKey(snap)
        : snap.reviewFile;
      if (fileTreeMode && frame.focused.startsWith("files/")) {
        const model = getFileTree(files, marks);
        const row = model.rows[fileTreeCursor];
        if (row?.kind === "file") targetKey = row.file.identity.key;
        else if (row?.kind === "dir") return true;
      }
      if (targetKey) {
        const wasReviewed = marks.has(shell.reviewMarkKey(targetKey));
        run(shell.toggleReviewed(targetKey));
        if (hideReviewed && !wasReviewed) {
          // Advance to next remaining unreviewed file so the diff pane stays in sync
          const visible = getVisibleFiles(files, marks);
          const idx = getFileIndex(visible).get(targetKey) ?? -1;
          const nextFile = visible[idx + 1] ?? visible[idx - 1];
          if (nextFile && nextFile.identity.key !== targetKey) {
            run(shell.selectReviewFile(nextFile.identity.key));
          }
        }
        return true;
      }
    }

    // Collapsible depot file tree ←/→ navigation in Files pane
    if (
      !browsing(state) &&
      !anyModalOpen() &&
      fileTreeMode &&
      frame.focused.startsWith("files/") &&
      (key.name === "left" || key.name === "right")
    ) {
      const snap = shell.getSnapshot();
      const files = snap.review?.files ?? [];
      const marks = getReviewedSet(snap.reviewed);
      const model = getFileTree(files, marks);
      const row = model.rows[fileTreeCursor];
      if (!row) return false;
      if (key.name === "right") {
        if (row.kind === "dir") {
          if (row.collapsed) {
            collapsedDirs.delete(row.dirPath);
            collapsedVersion++;
          } else if (fileTreeCursor + 1 < model.rows.length) {
            fileTreeCursor++;
            const nextRow = model.rows[fileTreeCursor];
            if (nextRow?.kind === "file" && nextRow.file.identity.key !== snap.reviewFile) {
              lastTreeReviewFile = nextRow.file.identity.key;
              run(shell.selectReviewFile(nextRow.file.identity.key));
            }
          }
          return true;
        }
        return false;
      }
      // key.name === "left"
      if (row.kind === "dir" && !row.collapsed) {
        collapsedDirs.add(row.dirPath);
        collapsedVersion++;
        return true;
      }
      if (row.parentIndex >= 0) {
        fileTreeCursor = row.parentIndex;
        return true;
      }
      return false;
    }

    const action = commands(frame).find(({ keys: ks }) =>
      ks.some((shortcut) => matchesCommandShortcut(key, shortcut)),
    );
    if (action) {
      action.act();
      return true;
    }

    // F2-F5 or 1-4 jump directly to pane
    let pane = paneKeys.findIndex((shortcut) => matchesShortcut(key, shortcut));
    if (
      pane < 0 &&
      !browsing(state) &&
      key.name === "char" &&
      key.alone &&
      key.text >= "1" &&
      key.text <= "4"
    ) {
      pane = Number(key.text) - 1;
    }
    if (!browsing(state) && pane >= 0) {
      diffZoom = false;
      compactPane = pane + 1;
      if (frame.rect.columns >= 72 && frame.rect.rows >= 17) {
        const id = paneNames[pane]!.toLowerCase();
        const target = frame.focusables.find((part) => part.id.startsWith(`${id}/`));
        if (target) frame.focused = target.id;
      }
      return true;
    }

    // [ and ] (or keys.json overrides) step through review files from any pane
    const nextFileKey = !browsing(state) && matchesCommand(key, "next-file", bindings);
    const prevFileKey =
      !browsing(state) && !nextFileKey && matchesCommand(key, "previous-file", bindings);
    if (nextFileKey || prevFileKey) {
      const step = nextFileKey ? 1 : -1;
      const snapshot = shell.getSnapshot();
      if (continuousDiff && frame.focused.startsWith("diff/")) {
        const cLayout = getContinuousLayout(snapshot);
        const useSplit = isSplitActive();
        const headers = useSplit ? cLayout.splitFileHeaderIndices : cLayout.fileHeaderIndices;
        const target = nextHunkIndex(headers, continuousCursor, step);
        if (target !== undefined) {
          continuousCursor = target;
          syncContinuousActiveFile(cLayout, target, useSplit);
        }
        return true;
      }
      const files = getVisibleFiles(
        snapshot.review?.files ?? [],
        getReviewedSet(snapshot.reviewed),
      );
      const at = snapshot.reviewFile ? (getFileIndex(files).get(snapshot.reviewFile) ?? -1) : -1;
      const target = files[at + step];
      if (target) {
        run(shell.selectReviewFile(target.identity.key));
      }
      return true;
    }

    // Diff-specific horizontal pan & O(log H) hunk jumping
    if (frame.focused.startsWith("diff/")) {
      const snapshot = shell.getSnapshot();
      const diff = lastFile ? snapshot.reviewDiffs[lastFile] : undefined;
      const layout: DiffLayout | undefined = continuousDiff
        ? getContinuousLayout(snapshot)
        : diff
          ? semanticDiff
            ? semanticDiffRows(diff, diff.depotFile)
            : diffRows(diff)
          : undefined;
      if (layout) {
        if (key.name === "left" || key.name === "right") {
          const limit =
            key.name === "right" ? Math.max(0, layout.textWidth - diffColumns) : horizontal;
          horizontal = Math.max(0, Math.min(limit, horizontal + (key.name === "right" ? 8 : -8)));
          return true;
        }
        const isNextHunk = matchesCommand(key, "next-hunk", bindings);
        const isPrevHunk = !isNextHunk && matchesCommand(key, "previous-hunk", bindings);
        if (isNextHunk || isPrevHunk) {
          const useSplit = isSplitActive();
          const hunks = useSplit ? layout.splitHunkIndices : layout.hunkIndices;
          const cur = continuousDiff
            ? continuousCursor
            : (diffCursors.get(lastFile ?? "")?.index ?? 0);
          const target = nextHunkIndex(hunks, cur, isNextHunk ? 1 : -1);
          if (target !== undefined) {
            if (continuousDiff) {
              continuousCursor = target;
              syncContinuousActiveFile(layout as ContinuousDiffLayout, target, useSplit);
            } else if (lastFile) {
              diffCursors.set(lastFile, makeCursorState(layout, target, useSplit, semanticDiff));
            }
          }
          return true;
        }
      }
    }

    return false;
  }

  return { view, keys };
}
