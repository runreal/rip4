import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vite-plus/test";
import {
  UiStateStore,
  type ConnectionManager,
  type ShellController,
  type ShellSnapshot,
  type Theme,
} from "@rip4/core";
import { createTestApp, type Key } from "tui";
import { createPromptHistory } from "../src/input-history.ts";
import { createChangelistsPanel } from "../src/panels/changelists.ts";
import { createSubmitPanel } from "../src/panels/submit.ts";
import { createProtoView } from "../src/view.ts";

/** SGR mouse report for a 0-based terminal cell. */
function sgrMouse(code: number, x: number, y: number, end: "M" | "m" = "M"): string {
  return `\x1b[<${code};${x + 1};${y + 1}${end}`;
}

function makeStubShell(options: { initialSidebarColumns?: number } = {}) {
  const listeners = new Set<() => void>();
  const committedSidebar: (number | undefined)[] = [];
  const syncPreviewCalls: unknown[] = [];
  const operations = {
    getSnapshot: () => [],
    subscribe: () => () => {},
    cancel: () => {},
  };

  let snap: ShellSnapshot = {
    status: "ready",
    client: "dev-main",
    user: "alice",
    transport: "native",
    theme: "runreal" as Theme,
    ...(options.initialSidebarColumns !== undefined
      ? { sidebarColumns: options.initialSidebarColumns }
      : {}),
    workspaces: [
      { client: "dev-main", Root: "/ws/dev-main", Stream: "//game/main" },
      { client: "dev-feature", Root: "/ws/dev-feature", Stream: "//game/feature" },
    ],
    queue: [
      {
        source: { kind: "pending", change: "default" },
        owner: "alice",
        title: "Refactor renderer frame graph",
        client: "dev-main",
        local: true,
      },
      {
        source: { kind: "pending", change: 101 },
        owner: "alice",
        title: "Fix lighting shadow cascades",
        client: "dev-main",
        local: true,
      },
    ],
    selected: "pending:default",
    review: {
      source: { kind: "pending", change: "default" },
      files: [
        {
          identity: { key: "//depot/main/src/renderer.ts", path: "//depot/main/src/renderer.ts" },
          action: "edit",
          oldLabel: "#4",
          newLabel: "work",
          rev: 4,
          type: "text",
        },
      ],
      truncated: false,
    } as unknown as ShellSnapshot["review"],
    reviewFile: "//depot/main/src/renderer.ts",
    reviewDiffs: {
      "//depot/main/src/renderer.ts": {
        depotFile: "//depot/main/src/renderer.ts",
        action: "edit",
        type: "text",
        oldLabel: "#4",
        newLabel: "work",
        patch: [
          "--- //depot/main/src/renderer.ts#4",
          "+++ /ws/dev-main/src/renderer.ts",
          "@@ -1,4 +1,5 @@",
          " export function render() {",
          "-  return drawLegacy();",
          "+  return drawFrameGraph();",
          "+  // shadow cascade pass",
          " }",
        ].join("\n"),
        binary: false,
        truncated: false,
      },
    },
    reviewCounts: {
      "//depot/main/src/renderer.ts": { additions: 2, deletions: 1 },
    },
    reviewed: [],
    reviewLoading: false,
    paneStale: false,
    watchEnabled: false,
    watchActive: false,
  } as unknown as ShellSnapshot;

  const aiConfigSnapshot = {
    running: false,
    asking: false,
    findings: [],
    inlineFindings: [],
    counts: {},
    asks: [],
    profiles: [{ id: "balanced", name: "Balanced", description: "Balanced" }],
    streamText: "",
    config: {
      activeProviderId: "gateway",
      activeProfileId: "balanced",
      providers: [
        {
          id: "gateway",
          name: "AI Gateway",
          kind: "gateway",
          model: "anthropic/claude-sonnet-4.5",
          envVar: "AI_GATEWAY_API_KEY",
          effort: "medium",
          allowWorkspaceRead: false,
          includeProjectRules: true,
          exportMode: "undismissed",
        },
      ],
    },
    providerStatus: {
      configured: false,
      source: "none",
      envVar: "AI_GATEWAY_API_KEY",
      keychainAvailable: true,
      keychainBackend: "macOS Keychain",
    },
  };

  const shell = {
    operations,
    workspaceService: {
      preview: async (_client: string, parsed: unknown) => {
        syncPreviewCalls.push(parsed);
        return {
          client: "dev-main",
          root: "/ws/dev-main",
          target: "//dev-main/...",
          mode: "normal",
          files: 0,
          bytes: 0,
          sample: [],
        };
      },
    },
    ai: {
      getSnapshot: () => aiConfigSnapshot,
      subscribe: () => () => {},
      syncReview: async () => {},
      syncReviewContext: () => {},
      loadConfig: async () => {},
      cancel: () => {},
      saveConfig: async () => {},
      setApiKey: async () => {},
      clearApiKey: async () => {},
      testConnection: async () => ({ ok: true, message: "ok" }),
    },
    getSnapshot: () => snap,
    subscribe: (fn: () => void) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    setTheme: (theme: Theme) => {
      snap = { ...snap, theme };
      for (const fn of listeners) fn();
    },
    setSidebarColumns: (columns: number | undefined) => {
      committedSidebar.push(columns);
      snap = { ...snap, sidebarColumns: columns };
      for (const fn of listeners) fn();
    },
    setWatchEnabled: () => {},
    refresh: () => {},
    reviewMarkKey: (fileKey: string) => `default:${fileKey}`,
    selectChange: async () => {},
    selectReviewFile: async () => {},
    toggleReviewed: async () => {},
    switchWorkspace: async () => {},
    stepChange: async () => {},
    loadDiff: async () => {},
    showReviewFiles: () => {},
    reviewDiffOptions: () => ({ context: 3, ignoreWhitespace: false }),
    setReviewDiffOptions: () => {},
    history: async () => [],
  } as unknown as ShellController;

  return { shell, committedSidebar, syncPreviewCalls };
}

describe("tui 0.5 feature adoption", () => {
  test("SplitDivider resizes sidebar via pointer drag, Escape cancels drag, and Alt+Arrow/Alt+0 resize via keyboard", () => {
    const { shell, committedSidebar } = makeStubShell();
    const { view, keys } = createProtoView({ shell, onQuit: () => {} });
    const app = createTestApp({ view, keys, columns: 120, rows: 32, mouse: true });

    // Initial auto width at 120 cols = floor(120 * 0.42) = 50 -> divider sits at x = 50
    const initialX = 50;
    app.input(sgrMouse(0, initialX, 10, "M"));
    app.input(sgrMouse(32, initialX + 10, 10, "M"));
    app.input(sgrMouse(0, initialX + 10, 10, "m"));

    expect(committedSidebar.at(-1)).toBe(60);

    // Dragging and pressing Escape cancels and restores 60 without committing a new width
    const commitsBeforeCancel = committedSidebar.length;
    app.input(sgrMouse(0, 60, 10, "M"));
    app.input(sgrMouse(32, 72, 10, "M"));
    app.press("escape");
    app.input(sgrMouse(0, 72, 10, "m"));
    expect(committedSidebar.length).toBe(commitsBeforeCancel);

    // Keyboard resize: Alt+Right widens by 4, Alt+Left narrows by 4, Alt+0 resets to auto
    app.press("alt+right");
    expect(committedSidebar.at(-1)).toBe(64);
    app.press("alt+left");
    expect(committedSidebar.at(-1)).toBe(60);
    app.press("alt+0");
    expect(committedSidebar.at(-1)).toBeUndefined();
  });

  test("Escape during a drag from automatic width restores automatic sizing", () => {
    const { shell, committedSidebar } = makeStubShell();
    const { view, keys } = createProtoView({ shell, onQuit: () => {} });
    const app = createTestApp({ view, keys, columns: 120, rows: 32, mouse: true });

    app.input(sgrMouse(0, 50, 10, "M"));
    app.input(sgrMouse(32, 62, 10, "M"));
    app.press("escape");
    app.input(sgrMouse(0, 62, 10, "m"));
    expect(committedSidebar).toEqual([]);

    // Automatic width at 160 columns is 58; a width pinned by the cancelled drag would stay 50.
    app.resize(160, 32);
    app.press("alt+right");
    expect(committedSidebar.at(-1)).toBe(62);
  });

  test("prompt history leaves multi-line drafts alone and restarts after an edit", () => {
    let value = "";
    const history = createPromptHistory({
      read: () => value,
      write: (next) => {
        value = next;
      },
    });
    const up = { name: "up", alone: true } as Key;
    const down = { name: "down", alone: true } as Key;
    history.record("first");
    history.record("second\nline");

    value = "draft\nmore";
    expect(history.keys(up)).toBe(false);
    expect(value).toBe("draft\nmore");

    // A recalled multi-line entry still walks on
    value = "draft";
    history.keys(up);
    expect(value).toBe("second\nline");
    history.keys(up);
    expect(value).toBe("first");
    history.keys(down);
    history.keys(down);
    expect(value).toBe("draft");

    // Cancelled mid-recall and reopened empty: starts from the newest entry with a fresh draft
    history.keys(up);
    history.keys(up);
    value = "";
    history.keys(up);
    expect(value).toBe("second\nline");
    history.keys(down);
    expect(value).toBe("");
  });

  test("UiStateStore persists and validates sidebarColumns across reloads", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rip4-uistate-sidebar-"));
    try {
      const store = new UiStateStore(join(dir, "ui-state.json"));
      expect((await store.read()).sidebarColumns).toBeUndefined();

      await store.sidebarColumns(62);
      await store.flush();

      const reloaded = new UiStateStore(join(dir, "ui-state.json"));
      expect((await reloaded.read()).sidebarColumns).toBe(62);

      // Narrowest width the divider allows on a small terminal
      await reloaded.sidebarColumns(18);
      await reloaded.flush();
      expect((await new UiStateStore(join(dir, "ui-state.json")).read()).sidebarColumns).toBe(18);

      await reloaded.sidebarColumns(undefined);
      await reloaded.flush();
      expect((await reloaded.read()).sidebarColumns).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Sync dialog uses Form validation for revision and mode before previewing", () => {
    const { shell, syncPreviewCalls } = makeStubShell();
    const { view, keys } = createProtoView({ shell, onQuit: () => {} });
    const app = createTestApp({ view, keys, columns: 100, rows: 30 });

    app.press("s");
    expect(app.screen().join("\n")).toContain("Sync workspace");

    // Tab to revision field and enter non-numeric value
    app.press("tab");
    app.type("abc");
    app.press("enter");

    const screen = app.screen().join("\n");
    expect(screen).toContain("Enter a positive changelist number");
    expect(syncPreviewCalls.length).toBe(0);

    // Clear invalid revision, move to mode field and enter invalid mode
    app.press("backspace");
    app.press("backspace");
    app.press("backspace");
    app.press("tab");
    app.press("ctrl+u");
    app.type("bogus");
    app.press("enter");

    expect(app.screen().join("\n")).toContain("Use normal, force, or metadata");
    expect(syncPreviewCalls.length).toBe(0);

    // Modes are case-sensitive in parseSyncForm, so the form must agree
    app.press("ctrl+u");
    app.type("Force");
    app.press("enter");
    expect(app.screen().join("\n")).toContain("Use normal, force, or metadata");
    expect(syncPreviewCalls.length).toBe(0);

    app.press("ctrl+u");
    app.type("force");
    app.press("enter");
    expect(syncPreviewCalls).toEqual([{ mode: "force" }]);
  });

  test("AI provider config marks API key as agent secret and shows inline validation", () => {
    const { shell } = makeStubShell();
    const { view, keys } = createProtoView({ shell, onQuit: () => {} });
    const app = createTestApp({ view, keys, columns: 120, rows: 32 });

    // Open AI review (Shift+A) -> Configure (c)
    app.press("shift+a");
    app.press("c");
    expect(app.screen().join("\n")).toContain("Configure AI Provider");

    // Verify API key field is registered as a secret privatePart and flagged secret in agent entries
    const apiKeyAgent = app.frame.agents.find((a) => a.ref === "ai-cfg/apikey");
    expect(apiKeyAgent).toBeDefined();
    expect(apiKeyAgent?.secret).toBe(true);
    expect(app.frame.privateParts.some((p) => p.privacy === "secret")).toBe(true);

    // Clearing the required Model ID shows inline error message via Input.Message
    app.press("ctrl+u");
    expect(app.screen().join("\n")).toContain("Model ID is required");
  });

  test("createInputHistory recalls previous diff searches and restores in-progress draft", () => {
    const { shell } = makeStubShell();
    const { view, keys } = createProtoView({ shell, onQuit: () => {} });
    const app = createTestApp({ view, keys, columns: 120, rows: 30 });

    // Focus diff pane (4) and submit two searches
    app.press("4");
    app.press("/");
    app.type("drawFrameGraph");
    app.press("enter");

    app.press("/");
    app.press("ctrl+u");
    app.type("shadow");
    app.press("enter");

    // Open search again, type a partial draft, walk back through history, then forward to draft
    app.press("/");
    app.press("ctrl+u");
    app.type("partial");

    app.press("up");
    expect(app.screen().join("\n")).toContain("shadow");

    app.press("up");
    expect(app.screen().join("\n")).toContain("drawFrameGraph");

    app.press("down");
    expect(app.screen().join("\n")).toContain("shadow");

    app.press("down");
    expect(app.screen().join("\n")).toContain("partial");
  });

  test("enableOutsideDismiss closes modals on outside click but keeps them open on inside click", () => {
    const { shell } = makeStubShell();
    const { view, keys } = createProtoView({ shell, onQuit: () => {} });
    const app = createTestApp({ view, keys, columns: 120, rows: 32, mouse: true });

    // Open Command Palette
    app.press("ctrl+p");
    expect(app.screen().join("\n")).toContain("Command palette");

    // Click inside the modal (on its title bar) -> stays open
    const titlePos = app.find("Command palette");
    expect(titlePos).not.toBeNull();
    app.click(titlePos!.x, titlePos!.y);
    expect(app.screen().join("\n")).toContain("Command palette");

    // Click top-left backdrop outside modal -> dismisses cleanly
    app.click(0, 0);
    expect(app.screen().join("\n")).not.toContain("Command palette");

    // Same for Key Guide (?)
    app.press("?");
    expect(app.screen().join("\n")).toContain("Key guide");
    app.click(0, 0);
    expect(app.screen().join("\n")).not.toContain("Key guide");
  });

  test("Changelists panel supports Shift+Down range selection and toggleAll via createSelection", async () => {
    const pendingFiles = [
      {
        identity: { key: "//depot/a.ts", path: "//depot/a.ts" },
        action: "edit",
        rev: 1,
        type: "text",
      },
      {
        identity: { key: "//depot/b.ts", path: "//depot/b.ts" },
        action: "edit",
        rev: 1,
        type: "text",
      },
      {
        identity: { key: "//depot/c.ts", path: "//depot/c.ts" },
        action: "edit",
        rev: 1,
        type: "text",
      },
    ];
    const stubShell = {
      getSnapshot: () => ({
        status: "ready",
        client: "dev-main",
        user: "alice",
        theme: "runreal",
        workspaces: [{ client: "dev-main", Root: "/ws/dev-main" }],
        queue: [],
      }),
      changelistContext: {
        workspace: { client: "dev-main", Root: "/ws/dev-main" },
        service: {
          list: async () => [
            {
              change: 42,
              owner: "alice",
              client: "dev-main",
              description: "Multi-file CL",
              status: "pending",
              shelved: false,
            },
          ],
          files: async () => pendingFiles,
          shelvedFiles: async () => [],
        },
      },
      runChangelistChange: () => ({ result: new Promise(() => {}) }),
    } as unknown as ShellController;

    const panel = createChangelistsPanel(stubShell, () => {});
    const { paletteFor } = await import("../src/theme.ts");
    const palette = paletteFor("runreal");

    const app = createTestApp({
      view: (frame) => {
        if (panel.isOpen()) panel.draw(frame, palette);
      },
      columns: 120,
      rows: 28,
      mouse: true,
    });

    panel.open(app.frame);
    await new Promise((r) => setTimeout(r, 20));
    app.frame.redraw();
    app.settle();

    // Move focus to Opened Files pane (right arrow)
    app.press("right");
    expect(app.screen().join("\n")).toContain("Opened Files (3)");

    // Select first file with Space, then extend range across all 3 files with Shift+Down x2
    app.press("space");
    expect(app.screen().join("\n")).toContain("1 sel");
    app.press("shift+down");
    expect(app.screen().join("\n")).toContain("2 sel");
    app.press("shift+down");
    expect(app.screen().join("\n")).toContain("3 sel");

    // Toggle all ('ctrl+a') clears all 3 selections, pressing 'ctrl+a' again selects all 3
    app.press("ctrl+a");
    expect(app.screen().join("\n")).not.toContain("3 sel");
    app.press("ctrl+a");
    expect(app.screen().join("\n")).toContain("3 sel");

    // Without an anchor, Shift+Up selects the current row and the one above it
    app.press("ctrl+a");
    app.press("shift+up");
    expect(app.screen().join("\n")).toContain("2 sel");

    // A refresh clears the selection and its anchor: only b and a are selected, not c
    app.press("r");
    await new Promise((r) => setTimeout(r, 20));
    app.frame.redraw();
    app.settle();
    expect(app.screen().join("\n")).not.toContain(" sel ");
    app.press("shift+up");
    expect(app.screen().join("\n")).toContain("2 sel");

    // An outside click must not close the panel while a write is in flight
    app.press("s");
    expect(app.screen().join("\n")).toContain("Running…");
    app.click(0, 0);
    expect(panel.isOpen()).toBe(true);
  });
});

describe("connections page", () => {
  function openApp() {
    const { shell } = makeStubShell();
    const row = { name: "Current settings", port: "p4:1666", user: "alice", discovered: false };
    const state = {
      rows: [
        { ...row, id: "p1" },
        { ...row, id: "p2", name: "Art depot" },
      ],
      statuses: {},
      current: "p1",
      connecting: false,
      session: { status: "logged-in", connectionSettings: { port: "p4:1666", user: "alice" } },
    };
    const profiles = {
      getSnapshot: () => state,
      subscribe: () => () => {},
      notices: { getSnapshot: () => [], subscribe: () => () => {}, acknowledge: () => {} },
      cancel: () => {},
    } as unknown as ConnectionManager;
    const { view, keys } = createProtoView({ shell, profiles, onQuit: () => {} });
    const app = createTestApp({ view, keys, columns: 140, rows: 32 });
    return { app, state, screen: () => app.screen().join("\n") };
  }

  test("Escape and c both go back, even when a connection's name starts with c", () => {
    const { app, screen } = openApp();
    for (const key of ["escape", "c"]) {
      app.press("c");
      expect(screen()).toContain("Art depot");
      expect(screen()).toContain("Esc back");
      app.press(key);
      expect(screen()).not.toContain("Art depot");
    }
    // `a` adds a connection instead of jumping to "Art depot"
    app.press("c");
    app.press("a");
    expect(screen()).toContain("Add connection");
    // Escape closes only the form
    app.press("escape");
    expect(screen()).not.toContain("Add connection");
    expect(screen()).toContain("Art depot");
  });

  test("without a session there is nothing to go back to", () => {
    const { app, state, screen } = openApp();
    app.press("c");
    state.session.status = "signed-out";
    app.frame.redraw();
    app.settle();
    expect(screen()).not.toContain("Esc back");
    app.press("escape");
    expect(screen()).toContain("Art depot");
  });

  test("its key hints replace the diff search message, which returns afterwards", () => {
    const { app, screen } = openApp();
    app.press("4");
    app.press("/");
    app.type("shadow");
    app.press("enter");
    expect(screen()).toContain('Match 1/1 for "shadow"');
    app.press("c");
    expect(screen()).not.toContain("Match 1/1");
    expect(screen()).toContain("m MFA");
    app.press("escape");
    expect(screen()).toContain("Match 1/1");
  });
});

describe("submit panel on tui 0.5", () => {
  async function openSubmitPanel(columns = 120) {
    const entries = ["a", "b", "c"].map((name) => ({
      file: { key: `text://depot/${name}.ts`, path: `//depot/${name}.ts` },
      candidate: { fromRev: 1, endRev: 2 },
    }));
    const stubShell = {
      getSnapshot: () => ({ status: "ready", client: "dev-main", workspaces: [], queue: [] }),
      submissionContext: {
        workspace: { client: "dev-main", Root: "/ws/dev-main" },
        service: { resolvePlan: async () => ({ change: 42, entries }), canManualMerge: true },
      },
    } as unknown as ShellController;
    const panel = createSubmitPanel(stubShell);
    const { paletteFor } = await import("../src/theme.ts");
    const palette = paletteFor("runreal");
    const app = createTestApp({
      view: (frame) => {
        if (panel.isOpen()) panel.draw(frame, palette);
      },
      columns,
      rows: 28,
      mouse: true,
    });
    panel.openResolve(42, app.frame);
    await new Promise((r) => setTimeout(r, 20));
    app.frame.redraw();
    app.settle();
    return { panel, app, checked: () => app.screen().filter((row) => row.includes("[x]")).length };
  }

  test("Shift+Up/Down picks a range of files to resolve", async () => {
    const { app, checked } = await openSubmitPanel();
    expect(app.screen().join("\n")).toContain("Pending Resolves (3)");
    app.press("shift+down");
    expect(checked()).toBe(2);
    app.press("shift+down");
    expect(checked()).toBe(3);
    app.press("shift+up");
    expect(checked()).toBe(2);
    app.press("space");
    expect(checked()).toBe(1);
  });

  test("the resolve hints fit, dropping the least important first", async () => {
    const wide = (await openSubmitPanel(140)).app.screen().join("\n");
    expect(wide).toContain("Shift+↑↓ range");
    expect(wide).toContain("r refresh · Esc close");

    const narrow = (await openSubmitPanel(80)).app.screen().join("\n");
    expect(narrow).toContain("t theirs · e 3-way · Esc close");
    expect(narrow).not.toContain("r refresh");
  });

  test("the resolve confirmation lists depot paths, not internal keys", async () => {
    const { app } = await openSubmitPanel();
    app.press("y");
    const screen = app.screen().join("\n");
    expect(screen).toContain("• //depot/a.ts");
    expect(screen).not.toContain("text://");
  });

  test("a click outside closes it, a click inside does not", async () => {
    const { panel, app } = await openSubmitPanel();
    app.click(60, 14);
    expect(panel.isOpen()).toBe(true);
    app.click(0, 0);
    expect(panel.isOpen()).toBe(false);
  });
});
