import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vite-plus/test";
import {
  UiStateStore,
  toggleThemePolarity,
  type ShellController,
  type ShellSnapshot,
  type Theme,
} from "@rip4/core";
import { createTestApp } from "tui";
import { paletteFor } from "../src/theme.ts";
import { createProtoView } from "../src/view.ts";

function makeStubShell(initialTheme: Theme = "dark", withReview = true) {
  const listeners = new Set<() => void>();
  const operations = {
    getSnapshot: () => [],
    subscribe: () => () => {},
    cancel: () => {},
  };
  let snap: ShellSnapshot = {
    status: "ready",
    client: withReview ? "dev-ws" : "",
    user: "alice",
    transport: "native",
    theme: initialTheme,
    workspaces: withReview ? [{ client: "dev-ws", Root: "/tmp/ws", Stream: "//depot/main" }] : [],
    queue: withReview
      ? [
          {
            source: { kind: "pending", change: "default" },
            owner: "alice",
            title: "Refactor shader pipeline",
            client: "dev-ws",
            local: true,
          },
          {
            source: { kind: "shelved", change: 4201 },
            owner: "alice",
            title: "Add RUNREAL theme tokens",
            client: "dev-ws",
            local: true,
          },
        ]
      : [],
    selected: withReview ? "pending:default" : undefined,
    review: withReview
      ? ({
          source: { kind: "pending", change: "default" },
          files: [
            {
              identity: { key: "//depot/main/src/theme.ts", path: "//depot/main/src/theme.ts" },
              action: "edit",
              oldLabel: "#3",
              newLabel: "work",
              rev: 3,
              type: "text",
            },
            {
              identity: { key: "//depot/main/src/visuals.ts", path: "//depot/main/src/visuals.ts" },
              action: "add",
              oldLabel: "(none)",
              newLabel: "work",
              rev: 1,
              type: "text",
            },
          ],
          truncated: false,
        } as unknown as ShellSnapshot["review"])
      : undefined,
    reviewFile: withReview ? "//depot/main/src/theme.ts" : undefined,
    reviewDiffs: {},
    reviewCounts: withReview
      ? {
          "//depot/main/src/theme.ts": { additions: 42, deletions: 12 },
          "//depot/main/src/visuals.ts": { additions: 180, deletions: 0 },
        }
      : {},
    reviewed: withReview
      ? ["default://depot/main/src/theme.ts", "another-review://depot/main/src/theme.ts"]
      : [],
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
    setWatchEnabled: () => {},
    refresh: () => {},
    reviewMarkKey: (fileKey: string) => `default:${fileKey}`,
    selectChange: async () => {},
    selectReviewFile: async () => {},
    toggleReviewed: async () => {},
    switchWorkspace: async () => {},
    stepChange: async () => {},
    loadDiff: async () => {},
  } as unknown as ShellController;

  return { shell, getSnap: () => snap };
}

describe("RUNREAL theme and wow-factor TUI visuals", () => {
  test("RUNREAL palettes use expected brand tokens and square corners", () => {
    const rrDark = paletteFor("runreal");
    expect(rrDark.brand).toBe("runreal");
    expect(rrDark.boxBorder).toBe("single");
    expect(rrDark.bg.bg).toBe("#090909");
    expect(rrDark.bg.fg).toBe("#e6e6e6");
    expect(rrDark.primary.fg).toBe("#e51a2f");
    expect(rrDark.borderFocused.fg).toBe("#e51a2f");
    expect(rrDark.success.fg).toBe("#2ecc71");
    expect(rrDark.warning.fg).toBe("#f5b031");

    const rrLight = paletteFor("runreal-light");
    expect(rrLight.brand).toBe("runreal");
    expect(rrLight.boxBorder).toBe("single");
    expect(rrLight.bg.bg).toBe("#fafafa");
    expect(rrLight.bg.fg).toBe("#141414");
    expect(rrLight.primary.fg).toBe("#c11426");
    expect(rrLight.success.fg).toBe("#00704a");

    expect(toggleThemePolarity("dark")).toBe("light");
    expect(toggleThemePolarity("light")).toBe("dark");
    expect(toggleThemePolarity("runreal")).toBe("runreal-light");
    expect(toggleThemePolarity("runreal-light")).toBe("runreal");
  });

  test("UiStateStore persists runreal and runreal-light themes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rip4-theme-store-"));
    try {
      const file = join(dir, "ui-state.json");
      const store = new UiStateStore(file);
      await store.theme("runreal");
      await store.flush();

      const reloaded = await new UiStateStore(file).read();
      expect(reloaded.theme).toBe("runreal");
      expect(reloaded.themeChosen).toBe(true);

      await store.theme("runreal-light");
      await store.flush();
      const reloadedLight = await new UiStateStore(file).read();
      expect(reloadedLight.theme).toBe("runreal-light");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("Theme Studio (Ctrl+T) switches to RUNREAL and renders RUNREAL lockup & pill", () => {
    const { shell, getSnap } = makeStubShell("dark", true);
    const proto = createProtoView({ shell, onQuit: () => {} });
    const app = createTestApp({
      columns: 110,
      rows: 28,
      view: proto.view,
      keys: proto.keys,
    });

    // Open Theme Studio via Ctrl+T
    app.press("ctrl+t");
    let screen = app.screen().join("\n");
    expect(screen).toContain("Theme Studio");
    expect(screen).toContain("RUNREAL");

    // Highlight RUNREAL (first item in list) and apply with Enter
    app.press("home");
    app.press("enter");
    expect(getSnap().theme).toBe("runreal");

    screen = app.screen().join("\n");
    expect(screen).toContain("RUNREAL / rip4");
    expect(screen).toContain("RUNREAL");
    // Header telemetry shows 1/2 reviewed
    expect(screen).toContain("1/2");

    // Toggle polarity within RUNREAL family via 't'
    app.press("t");
    expect(getSnap().theme).toBe("runreal-light");
    expect(app.screen().join("\n")).toContain("RUNREAL LIGHT");
  });

  test("Branded waiting splash renders RUNREAL card and falls back on small terminals", () => {
    const { shell } = makeStubShell("runreal", false);
    const proto = createProtoView({ shell, onQuit: () => {} });

    const large = createTestApp({
      columns: 90,
      rows: 24,
      view: proto.view,
      keys: proto.keys,
    });
    const largeScreen = large.screen().join("\n");
    expect(largeScreen).toContain("RUNREAL // rip4");
    expect(largeScreen).toContain("RUNREAL / PERFORCE WORKBENCH");

    const small = createTestApp({
      columns: 34,
      rows: 10,
      view: proto.view,
      keys: proto.keys,
    });
    const smallScreen = small.screen().join("\n");
    expect(smallScreen).toContain("Connecting");
  });

  test("Workspace Insights modal (Shift+I) renders Overview, Diff Churn, and Telemetry tabs", () => {
    const { shell } = makeStubShell("runreal", true);
    const proto = createProtoView({ shell, onQuit: () => {} });
    const app = createTestApp({
      columns: 110,
      rows: 30,
      view: proto.view,
      keys: proto.keys,
    });

    app.press("shift+i");
    let screen = app.screen().join("\n");
    expect(screen).toContain("Workspace Insights");
    expect(screen).toContain("REVIEW COMPLETION");
    expect(screen).toContain("50% (1/2 files)");
    expect(screen).toContain("DIFF CHURN BALANCE");
    expect(screen).toContain("QUEUE ACTIVITY");

    // Switch to Diff Churn tab
    app.press("right");
    screen = app.screen().join("\n");
    expect(screen).toContain("TOP FILES CHURN DISTRIBUTION");
    expect(screen).toContain("visuals.ts");

    // Switch to Telemetry tab
    app.press("right");
    screen = app.screen().join("\n");
    expect(screen).toContain("RENDER TELEMETRY");
    expect(screen).toContain("TRUE-COLOR SHADER SURFACE");

    // Close modal with Escape
    app.press("escape");
    expect(app.screen().join("\n")).not.toContain("Workspace Insights");
  });
});
