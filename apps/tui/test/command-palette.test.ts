import { describe, expect, test } from "vite-plus/test";
import type { ShellController, ShellSnapshot, Theme } from "@rip4/core";
import { createTestApp } from "tui";
import { paletteFor } from "../src/theme.ts";
import { createProtoView } from "../src/view.ts";

function makeStubShell(initialTheme: Theme = "dark") {
  const listeners = new Set<() => void>();
  const switchedTo: string[] = [];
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
    theme: initialTheme,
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
        {
          identity: { key: "//depot/main/src/shader.ts", path: "//depot/main/src/shader.ts" },
          action: "add",
          oldLabel: "(none)",
          newLabel: "work",
          rev: 1,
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
          "@@ -1,3 +1,4 @@",
          " export function render() {",
          "-  return drawLegacy();",
          "+  return drawFrameGraph();",
          "+}",
        ].join("\n"),
        binary: false,
        truncated: false,
      },
    },
    reviewCounts: {
      "//depot/main/src/renderer.ts": { additions: 2, deletions: 1 },
      "//depot/main/src/shader.ts": { additions: 40, deletions: 0 },
    },
    reviewed: ["default://depot/main/src/renderer.ts"],
    reviewLoading: false,
    paneStale: false,
    watchEnabled: false,
    watchActive: false,
  } as unknown as ShellSnapshot;

  const shell = {
    operations,
    getSnapshot: () => snap,
    subscribe: (fn: () => void) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    setTheme: (theme: Theme) => {
      snap = { ...snap, theme };
      for (const fn of listeners) fn();
    },
    setWatchEnabled: (enabled: boolean) => {
      snap = { ...snap, watchEnabled: enabled, watchActive: enabled };
      for (const fn of listeners) fn();
    },
    refresh: () => {},
    reviewMarkKey: (fileKey: string) => `default:${fileKey}`,
    selectChange: async () => {},
    selectReviewFile: async () => {},
    toggleReviewed: async () => {},
    switchWorkspace: async (client: string) => {
      switchedTo.push(client);
      snap = { ...snap, client };
      for (const fn of listeners) fn();
    },
    stepChange: async () => {},
    loadDiff: async () => {},
  } as unknown as ShellController;

  return { shell, getSnap: () => snap, switchedTo };
}

describe("Command Palette, Key Guide, and tui@0.4.0 upgrades", () => {
  test("Command Palette opens via Ctrl+P and Ctrl+K over a dimmed scrim and executes directly on Enter", () => {
    const { shell } = makeStubShell("dark");
    const proto = createProtoView({ shell, onQuit: () => {} });
    const app = createTestApp({
      columns: 120,
      rows: 32,
      mouse: true,
      view: proto.view,
      keys: proto.keys,
    });

    // Focus Diff pane first so we can verify focus restore on Escape
    app.press("4");
    expect(app.focused()).toBe("diff/content");

    // Capture a background cell color before modal opens
    const beforeBg = app.cell(2, 3).bg;

    // Open Command Palette via Ctrl+K alias
    app.press("ctrl+k");
    let screen = app.screen().join("\n");
    expect(screen).toContain("Command palette");
    expect(screen).toContain("All");
    expect(screen).toContain("Review");
    expect(screen).toContain("Theme");

    // Backdrop scrim dims cells behind the modal
    const scrimBg = app.cell(2, 3).bg;
    expect(scrimBg).not.toBe(beforeBg);

    // Esc closes and restores focus to Diff pane
    app.press("escape");
    expect(app.screen().join("\n")).not.toContain("Command palette");
    expect(app.focused()).toBe("diff/content");

    // Open via Ctrl+P, filter for file tree, execute immediately with Enter
    app.press("ctrl+p");
    app.type("depot file tree");
    screen = app.screen().join("\n");
    expect(screen).toContain("Toggle depot file tree");
    expect(screen).toContain("OFF");
    app.press("enter");

    // Tree mode is now enabled in the Files pane
    screen = app.screen().join("\n");
    expect(screen).not.toContain("Command palette");
    expect(screen).toContain("[TREE]");

    // Reopen Command Palette: recent command floats to top with 'recent' tag and ON badge
    app.press("ctrl+p");
    screen = app.screen().join("\n");
    expect(screen).toContain("Toggle depot file tree");
    expect(screen).toContain("ON");
    expect(screen).toContain("recent");

    // Pressing Enter with empty query runs the top recent command (toggling TREE back off)
    app.press("enter");
    expect(app.screen().join("\n")).not.toContain("[TREE]");
  });

  test("Command Palette supports Tab category cycling, arrow navigation while typing, direct theme & workspace switch, and mouse mode toggle", () => {
    const { shell, getSnap, switchedTo } = makeStubShell("dark");
    const proto = createProtoView({ shell, onQuit: () => {} });
    const app = createTestApp({
      columns: 120,
      rows: 32,
      mouse: true,
      view: proto.view,
      keys: proto.keys,
    });

    // Direct theme switch via fuzzy search + Enter
    app.press("ctrl+p");
    app.type("Theme: RUNREAL");
    app.press("enter");
    expect(getSnap().theme).toBe("runreal");

    // Direct workspace switch via fuzzy search + Enter
    app.press("ctrl+p");
    app.type("dev-feature");
    expect(app.screen().join("\n")).toContain("Switch workspace: dev-feature");
    app.press("enter");
    expect(switchedTo).toEqual(["dev-feature"]);

    // Runtime mouse capture toggle (tui@0.4.0 frame.mouse)
    expect(app.frame.mouse).toBe(true);
    app.press("ctrl+p");
    app.type("native terminal text selection");
    expect(app.screen().join("\n")).toContain("CLICKS");
    app.press("enter");
    expect(app.frame.mouse).toBe(false);
    expect(app.screen().join("\n")).toContain("SELECT");

    // Arrow navigation + Tab category cycling keep input focused
    app.press("ctrl+p");
    app.press("tab");
    app.press("down");
    expect(app.focused()).toBe("command-query/field");
    app.press("escape");
  });

  test("Command Palette executes a command when clicked with the mouse", () => {
    const { shell, getSnap } = makeStubShell("dark");
    const proto = createProtoView({ shell, onQuit: () => {} });
    const app = createTestApp({
      columns: 120,
      rows: 32,
      mouse: true,
      view: proto.view,
      keys: proto.keys,
    });

    app.press("ctrl+p");
    app.type("light");
    const hit = app.find("Theme: Light");
    expect(hit).not.toBeNull();
    app.click(hit!.x, hit!.y);
    expect(getSnap().theme).toBe("light");
    expect(app.screen().join("\n")).not.toContain("Command palette");
  });

  test("Key Guide (?) is distinct from Command Palette, tabs through sections, and jumps to Command Palette via Ctrl+P or /", () => {
    const { shell } = makeStubShell("runreal");
    const proto = createProtoView({ shell, onQuit: () => {} });
    const app = createTestApp({
      columns: 120,
      rows: 32,
      view: proto.view,
      keys: proto.keys,
    });

    app.press("?");
    let screen = app.screen().join("\n");
    expect(screen).toContain("Key guide");
    expect(screen).toContain("Navigation");
    expect(screen).toContain("Review");
    expect(screen).toContain("Perforce");
    expect(screen).toContain("Panels & AI");

    // Switch section tab with Right arrow
    app.press("right");
    screen = app.screen().join("\n");
    expect(screen).toContain("Move focus between panes");

    // Jump straight into interactive Command Palette via '/'
    app.input("/");
    screen = app.screen().join("\n");
    expect(screen).toContain("Command palette");
    expect(screen).not.toContain("Key guide");

    app.press("escape");
    expect(app.screen().join("\n")).not.toContain("Command palette");
  });

  test("Palettes expose full tui@0.4.0 theme tokens, 3-tier surfaces, and upgraded Insights KPIs & Theme Studio diff preview", () => {
    for (const mode of ["dark", "light", "runreal", "runreal-light"] as const) {
      const p = paletteFor(mode);
      expect(p.overlay.bg).toBeTruthy();
      expect(p.inputBg.bg).toBeTruthy();
      expect(p.tui.surface).toBeTruthy();
      expect(p.tui.focusBorder).toBeTruthy();
      expect(p.glyphs.border).toBe(p.boxBorder);
    }

    const { shell, getSnap } = makeStubShell("runreal");
    const proto = createProtoView({ shell, onQuit: () => {} });
    const app = createTestApp({
      columns: 120,
      rows: 34,
      view: proto.view,
      keys: proto.keys,
    });

    // Insights shows KPI cards at wide terminal sizes
    app.press("shift+i");
    let screen = app.screen().join("\n");
    expect(screen).toContain("REVIEWED");
    expect(screen).toContain("LINES ADDED");
    expect(screen).toContain("LINES REMOVED");
    app.press("escape");

    // Theme Studio shows live diff tint preview and 't' flips polarity directly
    app.press("ctrl+t");
    screen = app.screen().join("\n");
    expect(screen).toContain("Theme Studio");
    expect(screen).toContain("paletteFor");
    app.press("t");
    expect(getSnap().theme).toBe("runreal-light");
  });
});
