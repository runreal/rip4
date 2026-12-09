import { describe, expect, test } from "vite-plus/test";
import {
  changeKey,
  type ReviewFile,
  type ReviewSource,
  type ShellController,
  type ShellDiff,
  type ShellSnapshot,
} from "@rip4/core";
import { createTestApp } from "tui";
import { parseCommandLine } from "../src/cli.ts";
import { createProtoView } from "../src/view.ts";

function makeStubShell(opts?: {
  queue?: ShellSnapshot["queue"];
  historyRows?: ShellSnapshot["queue"];
  filePath?: string;
  patch?: string;
}) {
  const filePath = opts?.filePath ?? "//depot/src/calc.ts";
  const file: ReviewFile = {
    identity: { path: filePath, key: filePath },
    action: "edit",
    type: "text",
    oldLabel: "#1",
    newLabel: "#2",
  };
  const diff: ShellDiff = {
    depotFile: filePath,
    action: "edit",
    type: "text",
    oldLabel: "#1",
    newLabel: "#2",
    binary: false,
    additions: 4,
    deletions: 4,
    patch:
      opts?.patch ??
      [
        `--- ${filePath}#1`,
        `+++ ${filePath}#2`,
        "@@ -1,4 +1,1 @@ export function top()",
        "-export function movedHelper(x: number) {",
        "-  return x * 2;",
        "-}",
        " export const A = 1;",
        "@@ -10,3 +7,3 @@ export function logic(n: number)",
        "-  return n + 1;",
        "+  return n * 42;",
        "@@ -20,1 +17,4 @@ // end",
        " export const Z = 9;",
        "+export function movedHelper(x: number) {",
        "+  return x * 2;",
        "+}",
      ].join("\n"),
  };

  const queue: ShellSnapshot["queue"] = opts?.queue ?? [
    {
      source: { kind: "submitted", change: 103 },
      title: "Third submitted CL",
      owner: "dev",
      client: "dev-main",
      local: false,
    },
    {
      source: { kind: "submitted", change: 102 },
      title: "Second submitted CL",
      owner: "dev",
      client: "dev-main",
      local: false,
    },
    {
      source: { kind: "submitted", change: 101 },
      title: "First submitted CL",
      owner: "dev",
      client: "dev-main",
      local: false,
    },
  ];

  const historyRows = opts?.historyRows ?? queue;
  const openedReviews: ReviewSource[] = [];
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const fn of listeners) fn();
  };

  let snap: ShellSnapshot = {
    user: "dev",
    transport: "cli",
    warning: undefined,
    client: "dev-main",
    workspaces: [{ client: "dev-main", Root: "/ws/dev-main", Stream: "//depot/main" }],
    recent: [],
    theme: "dark",
    workspaceSummary: undefined,
    syncReport: undefined,
    paneStale: false,
    queue,
    selected: changeKey(queue[0]!),
    diffs: [diff],
    review: { source: queue[0]!.source, files: [file] } as unknown as ShellSnapshot["review"],
    reviewFile: file.identity.key,
    reviewLoading: false,
    reviewed: [],
    reviewCounts: { [file.identity.key]: { additions: 4, deletions: 4 } },
    reviewDiffs: { [file.identity.key]: diff },
    status: "ready",
    error: undefined,
    swarm: undefined,
    watchEnabled: false,
    watchActive: false,
    reviewing: {
      label: "Change 103 (submitted)",
      title: "Third submitted CL",
      owner: "dev",
      client: "dev-main",
      queued: true,
    },
  };

  const shell = {
    operations: {
      getSnapshot: () => [],
      subscribe: () => () => {},
      cancel: () => {},
    },
    getSnapshot: () => snap,
    subscribe: (fn: () => void) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    reviewMarkKey: (k: string) => k,
    selectChange: async (idx: number) => {
      const entry = queue[idx];
      if (!entry) return;
      snap = { ...snap, selected: changeKey(entry) };
      notify();
    },
    selectReviewFile: async () => {},
    openReview: async (source: ReviewSource) => {
      openedReviews.push(source);
      snap = {
        ...snap,
        reviewing: {
          label:
            source.kind === "range"
              ? `Changes @${source.from},@${source.to}`
              : `Change ${"change" in source ? source.change : "?"}`,
          title: "",
          owner: "",
          client: "",
          queued: false,
        },
      };
      notify();
    },
    history: async () => historyRows,
    setWatchEnabled: (enabled: boolean) => {
      snap = { ...snap, watchEnabled: enabled, watchActive: enabled };
      notify();
    },
    refresh: () => {},
    setTheme: () => {},
    toggleReviewed: async () => {},
    stepChange: async () => {},
    stepWorkspace: async () => {},
    switchWorkspace: async () => {},
  } as unknown as ShellController;

  return { shell, openedReviews };
}

describe("Slice 19: CLI --watch, Multi-CL Range Selection, Watch Indicator & Semantic Diff", () => {
  test("CLI parses --watch flag alongside P4 flags", () => {
    const parsed = parseCommandLine(["--watch", "-p", "localhost:1666", "-u", "dev"]);
    expect(parsed.watch).toBe(true);
    expect(parsed.p4).toEqual(["-p", "localhost:1666", "-u", "dev"]);
  });

  test("Watch mode: --watch option shows [WATCH] badge and W toggles it", () => {
    const { shell } = makeStubShell();
    const { view, keys } = createProtoView({ shell, watch: true, onQuit: () => {} });
    const app = createTestApp({ view, keys, columns: 140, rows: 34 });
    expect(app.screen().join("\n")).toContain("[WATCH]");

    app.press("shift+w");
    expect(shell.getSnapshot().watchEnabled).toBe(false);
    expect(app.screen().join("\n")).not.toContain("[WATCH]");

    app.press("shift+w");
    expect(shell.getSnapshot().watchEnabled).toBe(true);
    expect(app.screen().join("\n")).toContain("[WATCH]");
  });

  test("Submitted History dialog: Shift+Down / V+j selects range, Esc clears, Enter opens @from,@to", async () => {
    const { shell, openedReviews } = makeStubShell();
    const { view, keys } = createProtoView({ shell, onQuit: () => {} });
    const app = createTestApp({ view, keys, columns: 140, rows: 34 });

    // Open Submitted History dialog
    app.press("h");
    await new Promise((r) => setTimeout(r, 20));
    app.frame.redraw();
    app.settle();
    expect(app.screen().join("\n")).toContain("Submitted history");

    // Extend range with Shift+Down twice (103 -> 102 -> 101)
    app.press("shift+down");
    app.press("shift+down");
    expect(app.screen().join("\n")).toContain("Range @101,@103 (3 CLs)");

    // Esc clears range without closing the dialog
    app.press("escape");
    const afterEsc = app.screen().join("\n");
    expect(afterEsc).toContain("Submitted history");
    expect(afterEsc).not.toContain("Range @101,@103");

    // Re-select range with V + k (from 101 up to 102) and press Enter
    app.press("shift+v");
    app.press("k");
    expect(app.screen().join("\n")).toContain("Range @101,@102 (2 CLs)");

    app.press("enter");
    expect(openedReviews).toEqual([
      { kind: "range", from: 101, to: 102, scope: { path: "//dev-main/..." } },
    ]);
  });

  test("Changes pane does not enter range selection (Submitted History owns range selection)", () => {
    const { shell, openedReviews } = makeStubShell();
    const { view, keys } = createProtoView({ shell, onQuit: () => {} });
    const app = createTestApp({ view, keys, columns: 140, rows: 34 });

    // Focus Changes pane (2)
    app.press("2");

    app.press("shift+down");
    expect(app.screen().join("\n")).not.toContain("[RANGE");
    app.press("shift+v");
    expect(app.screen().join("\n")).not.toContain("CL RANGE");
    expect(openedReviews).toEqual([]);
  });

  test("B1: Changes filter resets when the queue changes (prepend)", () => {
    const q1: ShellSnapshot["queue"] = [
      {
        source: { kind: "pending", change: 100 },
        title: "alpha first",
        owner: "dev",
        client: "dev-main",
        local: true,
      },
      {
        source: { kind: "pending", change: 101 },
        title: "beta middle",
        owner: "dev",
        client: "dev-main",
        local: true,
      },
      {
        source: { kind: "pending", change: 102 },
        title: "alpha last",
        owner: "dev",
        client: "dev-main",
        local: true,
      },
    ];
    let currentQueue = q1;
    const { shell } = makeStubShell({ queue: q1 });
    const baseGetSnapshot = shell.getSnapshot.bind(shell);
    (shell as unknown as { getSnapshot: () => ShellSnapshot }).getSnapshot = () => ({
      ...baseGetSnapshot(),
      queue: currentQueue,
    });
    const { view, keys } = createProtoView({ shell, onQuit: () => {} });
    const app = createTestApp({ view, keys, columns: 140, rows: 34 });

    app.press("2");
    app.press("/");
    app.type("alpha");
    app.press("enter");
    let screen = app.screen().join("\n");
    expect(screen).toContain("alpha first");
    expect(screen).toContain("alpha last");
    expect(screen).not.toContain("beta middle");

    // Prepend a non-matching row: filter must rebuild rather than showing stale indices
    currentQueue = [
      {
        source: { kind: "pending", change: 103 },
        title: "gamma prepended",
        owner: "dev",
        client: "dev-main",
        local: true,
      },
      ...q1,
    ];
    app.frame.redraw();
    app.settle();
    screen = app.screen().join("\n");
    expect(screen).toContain("alpha first");
    expect(screen).toContain("alpha last");
    expect(screen).not.toContain("gamma prepended");
    expect(screen).not.toContain("beta middle");
  });

  test("B3: visual selection clears and cursor remaps across layout resize (130 cols)", () => {
    const { shell } = makeStubShell();
    const { view, keys } = createProtoView({ shell, onQuit: () => {} });
    const app = createTestApp({ view, keys, columns: 160, rows: 34 });

    app.press("4");
    app.press("j");
    app.press("shift+v");
    expect(app.screen().join("\n")).toContain("VISUAL(1)");

    // Resizing across 130 diff cols switches AUTO·UNIFIED -> AUTO·SPLIT and clears visual selection
    app.resize(210, 34);
    const screen = app.screen().join("\n");
    expect(screen).toContain("[AUTO·SPLIT]");
    expect(screen).not.toContain("VISUAL(");
  });

  test("B6: semantic toggle on oversized file with no patch names oversized reason", () => {
    const { shell } = makeStubShell();
    const baseGetSnapshot = shell.getSnapshot.bind(shell);
    const key = baseGetSnapshot().reviewFile!;
    (shell as unknown as { getSnapshot: () => ShellSnapshot }).getSnapshot = () => {
      const s = baseGetSnapshot();
      const { patch: _unused, ...rest } = s.reviewDiffs[key]!;
      return {
        ...s,
        reviewDiffs: {
          [key]: {
            ...rest,
            summary: "Large file, no inline diff (200,000 lines)",
          },
        },
      };
    };
    const { view, keys } = createProtoView({ shell, onQuit: () => {} });
    const app = createTestApp({ view, keys, columns: 140, rows: 34 });

    app.press("shift+m");
    const screen = app.screen().join("\n");
    expect(screen).toMatch(/oversized/i);
    expect(screen).not.toContain("unsupported language");
  });

  test("B7 & B8: toast clears on next key press; Ctrl+C quits cleanly while Changes filter is open", () => {
    const { shell } = makeStubShell();
    let quitCount = 0;
    const { view, keys } = createProtoView({
      shell,
      onQuit: () => {
        quitCount++;
      },
      onCopy: () => {},
    });
    const app = createTestApp({ view, keys, columns: 140, rows: 34 });

    // Trigger a toast via copy
    app.press("4");
    app.press("y");
    expect(app.screen().join("\n")).toContain("Copied 1 line");

    // Next key clears the toast
    app.press("j");
    expect(app.screen().join("\n")).not.toContain("Copied 1 line");

    // Open Changes filter and press Ctrl+C -> must invoke onQuit()
    app.press("2");
    app.press("/");
    app.type("Third");
    app.press("ctrl+c");
    expect(quitCount).toBe(1);
  });

  test("A1: focus stays on diff/content while diff is loading", () => {
    const { shell } = makeStubShell();
    const baseGetSnapshot = shell.getSnapshot.bind(shell);
    let loading = false;
    (shell as unknown as { getSnapshot: () => ShellSnapshot }).getSnapshot = () => {
      const s = baseGetSnapshot();
      return loading ? { ...s, reviewLoading: true, reviewDiffs: {} } : s;
    };
    const { view, keys } = createProtoView({ shell, onQuit: () => {} });
    const app = createTestApp({ view, keys, columns: 140, rows: 34 });

    app.press("4");
    expect(app.focused()).toBe("diff/content");

    loading = true;
    app.frame.redraw();
    app.settle();
    expect(app.screen().join("\n")).toContain("Loading the diff");
    expect(app.focused()).toBe("diff/content");

    loading = false;
    app.frame.redraw();
    app.settle();
    expect(app.focused()).toBe("diff/content");
  });

  test("Semantic Diff toggle (M) shows symbol groups & badges and falls back on unsupported files", () => {
    const { shell } = makeStubShell();
    const { view, keys } = createProtoView({ shell, onQuit: () => {} });
    const app = createTestApp({ view, keys, columns: 140, rows: 34 });

    // Toggle semantic diff ON
    app.press("shift+m");
    const out = app.screen().join("\n");
    expect(out).toContain("SEMANTIC");
    expect(out).toContain("Semantic (typescript):");
    expect(out).toContain("logic");
    expect(out).toContain("movedHelper");

    // Toggle off
    app.press("shift+m");
    expect(app.screen().join("\n")).not.toContain("SEMANTIC");

    // Unsupported language falls back gracefully to plain diff
    const plain = makeStubShell({
      filePath: "//depot/notes.txt",
      patch: "@@ -1,1 +1,1 @@\n-a\n+b\n",
    });
    const pv = createProtoView({ shell: plain.shell, onQuit: () => {} });
    const app2 = createTestApp({ view: pv.view, keys: pv.keys, columns: 140, rows: 34 });
    app2.press("shift+m");
    expect(app2.screen().join("\n")).toContain("SEM:PLAIN");
  });

  test("B5: y copies raw tabs and unsanitised CR/control characters verbatim in unified and split views", () => {
    const rawPatch = [
      "--- //depot/src/tabbed.ts#1",
      "+++ //depot/src/tabbed.ts#2",
      "@@ -1,2 +1,2 @@",
      "-\tconst oldVal = 1;\r",
      "+\tconst newVal = 2;\x07\r",
      " \treturn newVal;",
    ].join("\n");
    const { shell } = makeStubShell({
      filePath: "//depot/src/tabbed.ts",
      patch: rawPatch,
    });
    const copied: string[] = [];
    const { view, keys } = createProtoView({
      shell,
      onQuit: () => {},
      onCopy: (value) => copied.push(value),
    });
    const app = createTestApp({ view, keys, columns: 140, rows: 34 });

    // Focus diff pane (unified mode at 140 cols)
    app.press("4");
    // Row 0 is hunk header, row 1 is `-`, row 2 is `+`
    app.press("j");
    app.press("j");
    app.press("y");
    expect(copied.at(-1)).toBe("\tconst newVal = 2;\x07\r");

    // Switch to split view (`v`) and copy the paired row (right side preferred)
    app.press("v");
    app.press("y");
    expect(copied.at(-1)).toBe("\tconst newVal = 2;\x07\r");
  });

  test("E1 + B2: filtered Submitted History range open passes workspace path and exact non-contiguous changes", async () => {
    const historyRows: ShellSnapshot["queue"] = [
      {
        source: { kind: "submitted", change: 103 },
        title: "feat: match third",
        owner: "dev",
        client: "dev-main",
        local: false,
      },
      {
        source: { kind: "submitted", change: 102 },
        title: "chore: unrelated middle",
        owner: "other",
        client: "dev-main",
        local: false,
      },
      {
        source: { kind: "submitted", change: 101 },
        title: "feat: match first",
        owner: "dev",
        client: "dev-main",
        local: false,
      },
    ];
    const { shell, openedReviews } = makeStubShell({ historyRows });
    const { view, keys } = createProtoView({ shell, onQuit: () => {} });
    const app = createTestApp({ view, keys, columns: 140, rows: 34 });

    app.press("h");
    await new Promise((r) => setTimeout(r, 20));
    app.frame.redraw();
    app.settle();

    // Filter to only "feat:" rows (103 and 101, excluding 102)
    app.press("/");
    app.type("feat:");
    app.press("enter");
    const filteredScreen = app.screen().join("\n");
    expect(filteredScreen).toContain("feat: match third");
    expect(filteredScreen).toContain("feat: match first");
    expect(filteredScreen).not.toContain("unrelated middle");

    // Select range across the two non-contiguous filtered rows and open
    app.press("shift+down");
    expect(app.screen().join("\n")).toContain("Range @101,@103 (2 CLs)");
    app.press("enter");

    expect(openedReviews).toEqual([
      {
        kind: "range",
        from: 101,
        to: 103,
        scope: { path: "//dev-main/...", changes: [101, 103] },
      },
    ]);
  });
});
