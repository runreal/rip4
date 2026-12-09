import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtemp, rm } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, test } from "vite-plus/test";
import { frameBudget } from "./timing.ts";
import {
  changeKey,
  ShellController,
  UiStateStore,
  type ReviewFile,
  type ShellDiff,
  type ShellSnapshot,
  type Workspace,
} from "@rip4/core";
import { createTestApp } from "tui";
import { createProtoView } from "../src/view.ts";

// Deterministic PRNG for reproducible extreme P4 datasets.
function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const OWNERS = [
  "alice",
  "bob",
  "charlie",
  "diana",
  "evan",
  "fiona",
  "grace",
  "hector",
  "ivy",
  "jun",
  "karen",
  "liam",
  "maya",
  "noah",
  "olivia",
];

const AREAS = [
  "engine/renderer",
  "engine/physics",
  "engine/audio",
  "shader-pipeline",
  "tools/asset-baker",
  "editor/viewport",
  "net/replication",
  "gameplay/combat",
  "ui/hud",
  "core/memory",
  "build/ci",
  "platform/metal",
];

const VERBS = [
  "Fix race condition in",
  "Optimize hot loop in",
  "Refactor memory layout for",
  "Add streaming support to",
  "Reduce allocations in",
  "WIP: prototype new",
  "Revert regression in",
  "Update shaders and LUTs for",
];

function buildLargePatch(hunkCount: number, linesPerHunk: number): string {
  const parts: string[] = [
    "--- //depot/main/engine/renderer/frame_graph.cpp#42",
    "+++ /ws/dev-main/engine/renderer/frame_graph.cpp",
  ];
  let oldLine = 1;
  let newLine = 1;
  for (let h = 0; h < hunkCount; h++) {
    const bodyOld = linesPerHunk;
    const bodyNew = linesPerHunk;
    parts.push(
      `@@ -${oldLine},${bodyOld} +${newLine},${bodyNew} @@ void FrameGraph::compilePass_${h}(PassContext& ctx)`,
    );
    for (let l = 0; l < linesPerHunk; l++) {
      if (l % 10 === 2) {
        parts.push(
          `-    const auto handle = ctx.allocateTransientBuffer(desc.sizeBytes, MemoryHeap::Default, "pass_${h}_buf_${l}");`,
        );
        parts.push(
          `+    const auto handle = ctx.allocateAliasedBuffer(desc.sizeBytes, MemoryHeap::FastLocal, "pass_${h}_buf_${l}_v2");`,
        );
      } else if (l % 25 === 0) {
        parts.push(
          `     // Long diagnostic line ${h}:${l} — ${"x".repeat(140)} [needle_token_${h}]`,
        );
      } else {
        parts.push(
          `     ctx.bindResource(${l}, state.descriptors[${(h + l) % 64}]); // line ${oldLine + l}`,
        );
      }
    }
    oldLine += bodyOld + 12;
    newLine += bodyNew + 12;
  }
  return parts.join("\n") + "\n";
}

function buildExtremeSnapshot(opts: {
  clCount: number;
  fileCount: number;
  hunkCount: number;
  linesPerHunk: number;
}): { snapshot: ShellSnapshot; selectCalls: number[] } {
  const rand = mulberry32(20261206);
  const workspaces: Workspace[] = [
    { client: "dev-main", Root: "/ws/dev-main", Stream: "//game/main" },
    { client: "dev-feature-render", Root: "/ws/dev-feature-render", Stream: "//game/dev-render" },
    { client: "dev-release-2.4", Root: "/ws/dev-release-2.4", Stream: "//game/rel-2.4" },
    {
      client: "build-linux-x64",
      Root: "/mnt/build/linux",
      Host: "ci-runner-04",
      remote: "different host",
    },
  ];

  const queue: ShellSnapshot["queue"][number][] = [];
  for (let i = 0; i < opts.clCount; i++) {
    const change = 900_000 - i;
    const owner = OWNERS[Math.floor(rand() * OWNERS.length)]!;
    const area = AREAS[Math.floor(rand() * AREAS.length)]!;
    const verb = VERBS[Math.floor(rand() * VERBS.length)]!;
    const kind = i < 40 ? "pending" : i < 200 ? "shelved" : "submitted";
    const suffix = i % 97 === 0 ? " 🚀 日本語テスト" : "";
    queue.push({
      source:
        kind === "pending"
          ? { kind: "pending", change }
          : kind === "shelved"
            ? { kind: "shelved", change }
            : { kind: "submitted", change },
      owner,
      client: "dev-main",
      local: true,
      title: `${verb} ${area} (#${i})${suffix}`,
    });
  }

  const files: ReviewFile[] = [];
  const reviewCounts: Record<string, { additions: number; deletions: number }> = {};
  for (let i = 0; i < opts.fileCount; i++) {
    const area = AREAS[i % AREAS.length]!;
    const path = `//depot/main/${area}/module_${String(i).padStart(4, "0")}.cpp`;
    const key = path;
    files.push({
      identity: { key, path },
      action: i % 11 === 0 ? "add" : i % 17 === 0 ? "delete" : "edit",
      type: "text",
      oldLabel: `#${(i % 40) + 1}`,
      newLabel: "(workspace)",
    });
    reviewCounts[key] = { additions: (i * 7) % 120, deletions: (i * 3) % 60 };
  }

  const largePatch = buildLargePatch(opts.hunkCount, opts.linesPerHunk);
  const firstKey = files[0]!.identity.key;
  const firstDiff = {
    action: "edit",
    type: "text",
    oldLabel: "#42",
    newLabel: "(workspace)",
    patch: largePatch,
    summary: undefined,
    binary: false,
    truncated: false,
  } as unknown as ShellDiff;

  const selectCalls: number[] = [];
  const snapshot: ShellSnapshot = {
    user: "alice",
    transport: "p4api-sidecar",
    warning: undefined,
    client: "dev-main",
    workspaces,
    recent: ["dev-feature-render", "dev-release-2.4"],
    theme: "dark",
    workspaceSummary: { files: 14, bytes: 2_450_000, measuredAt: Date.now() },
    syncReport: undefined,
    paneStale: false,
    queue,
    selected: changeKey(queue[0]!),
    diffs: [firstDiff],
    review: {
      source: queue[0]!.source,
      files,
    } as unknown as ShellSnapshot["review"],
    reviewFile: firstKey,
    reviewLoading: false,
    reviewed: [files[1]?.identity.key ?? ""],
    reviewCounts,
    reviewDiffs: { [firstKey]: firstDiff },
    status: "ready",
    error: undefined,
    swarm: undefined,
    watchEnabled: false,
    watchActive: false,
    reviewing: {
      label: `Change ${queue[0]!.source.change}`,
      title: queue[0]!.title,
      owner: queue[0]!.owner,
      client: "dev-main",
      queued: true,
    },
  };

  return { snapshot, selectCalls };
}

function percentile(values: number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] ?? 0;
}

describe("extreme scale P4 TUI performance", () => {
  let tmpDir: string;
  beforeAll(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "rip4-tui-scale-"));
  });
  afterAll(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  test("scrubs 20,000 changelists, 2,000 files, and a 50,000-line diff at >60fps", () => {
    const { snapshot, selectCalls } = buildExtremeSnapshot({
      clCount: 20_000,
      fileCount: 2_000,
      hunkCount: 500,
      linesPerHunk: 90, // ~50,000 diff rows total
    });

    const realShell = new ShellController(new UiStateStore(join(tmpDir, "ui.json")));
    let currentSnap = snapshot;
    const mockShell = Object.assign(Object.create(realShell), {
      getSnapshot: () => currentSnap,
      reviewMarkKey: (k: string) => k,
      selectChange: async (idx: number) => {
        selectCalls.push(idx);
        const entry = currentSnap.queue[idx];
        if (entry) {
          currentSnap = { ...currentSnap, selected: changeKey(entry) };
        }
      },
      selectReviewFile: async (key: string) => {
        currentSnap = { ...currentSnap, reviewFile: key };
      },
      toggleReviewed: async (key: string) => {
        const set = new Set(currentSnap.reviewed);
        if (set.has(key)) set.delete(key);
        else set.add(key);
        currentSnap = { ...currentSnap, reviewed: [...set] };
      },
      setTheme: (theme: "dark" | "light") => {
        currentSnap = { ...currentSnap, theme };
      },
      operations: realShell.operations,
    }) as ShellController;

    const { view, keys } = createProtoView({ shell: mockShell, onQuit: () => {} });

    const t0 = performance.now();
    const app = createTestApp({ view, keys, columns: 160, rows: 42 });
    const firstFrameMs = performance.now() - t0;

    const screen0 = app.screen().join("\n");
    expect(screen0).toContain("Changes (20,000)");
    expect(screen0).toContain("Files (2000)");
    expect(screen0).toContain("allocateAliasedBuffer");

    // 1. Focus Changes and rapidly scrub 20,000 CLs with j/k/pagedown/ctrl+d/G/g
    app.press("f3");
    expect(app.focused().startsWith("changes/")).toBe(true);

    const clFrameTimes: number[] = [];
    const clKeys = [
      ...Array<string>(40).fill("j"),
      ...Array<string>(15).fill("pagedown"),
      ...Array<string>(15).fill("ctrl+d"),
      "G",
      ...Array<string>(20).fill("k"),
      ...Array<string>(10).fill("pageup"),
      "g",
    ];
    for (const k of clKeys) {
      const start = performance.now();
      app.press(k);
      clFrameTimes.push(performance.now() - start);
    }
    const clP95 = percentile(clFrameTimes, 0.95);
    expect(selectCalls.length).toBeGreaterThan(50);

    // 2. Live fuzzy-filter 20,000 CLs with "/"
    const filterTimes: number[] = [];
    app.press("/");
    for (const ch of "shader-pipeline") {
      const start = performance.now();
      app.type(ch);
      filterTimes.push(performance.now() - start);
    }
    // Let incremental filter converge across a few frames if needed
    for (let i = 0; i < 10; i++) app.frame.redraw();
    app.settle();
    const filteredScreen = app.screen().join("\n");
    expect(filteredScreen).toContain("shader-pipeline");
    app.press("enter");
    app.press("escape"); // clear filter

    // 3. Focus Files (2,000 files) and scrub rapidly in both Flat and Collapsible Tree modes
    app.press("f4");
    expect(app.focused().startsWith("files/")).toBe(true);
    const fileTimes: number[] = [];
    for (let i = 0; i < 40; i++) {
      const start = performance.now();
      app.press(i % 2 === 0 ? "pagedown" : "j");
      fileTimes.push(performance.now() - start);
    }

    // Switch to collapsible depot tree (2,000 files) and scrub + fold/unfold
    app.press("T");
    expect(app.screen().join("\n")).toContain("[TREE]");
    const treeTimes: number[] = [];
    for (let i = 0; i < 40; i++) {
      const start = performance.now();
      app.press(i % 4 === 0 ? "pagedown" : "j");
      treeTimes.push(performance.now() - start);
    }
    const treeP95 = percentile(treeTimes, 0.95);
    app.press("T"); // return to flat list
    app.press("g"); // back to file 0 (the 50k-line diff)

    // 4. Focus Diff (50,000 lines, 500 hunks) and scrub + hunk jump + split toggle + search
    app.press("f5");
    expect(app.focused().startsWith("diff/")).toBe(true);

    const diffTimes: number[] = [];
    const diffKeys = [
      ...Array<string>(30).fill("j"),
      ...Array<string>(20).fill("n"), // 20 hunk jumps across 500 hunks
      ...Array<string>(10).fill("N"), // 10 reverse hunk jumps
      ...Array<string>(10).fill("ctrl+d"),
      "G",
      "g",
    ];
    for (const k of diffKeys) {
      const start = performance.now();
      app.press(k);
      diffTimes.push(performance.now() - start);
    }
    const diffP95 = percentile(diffTimes, 0.95);

    // Toggle split diff on the 50,000-line diff
    const splitStart = performance.now();
    app.press("v");
    const splitToggleMs = performance.now() - splitStart;
    expect(app.screen().join("\n")).toContain("[SPLIT]");

    const splitScrollTimes: number[] = [];
    for (let i = 0; i < 20; i++) {
      const start = performance.now();
      app.press(i % 2 === 0 ? "n" : "ctrl+d");
      splitScrollTimes.push(performance.now() - start);
    }
    const splitP95 = percentile(splitScrollTimes, 0.95);

    // Search across 50,000 diff lines
    app.press("/");
    app.type("needle_token_250");
    const searchStart = performance.now();
    app.press("enter");
    const searchMs = performance.now() - searchStart;
    expect(app.screen().join("\n")).toContain("Match 1/4");

    // Log metrics for visibility in test output
    console.log(
      `[extreme-scale] firstFrame=${firstFrameMs.toFixed(1)}ms | 20k-CL p95=${clP95.toFixed(2)}ms | filter p95=${percentile(filterTimes, 0.95).toFixed(2)}ms | 2k-files p95=${percentile(fileTimes, 0.95).toFixed(2)}ms | 2k-tree p95=${treeP95.toFixed(2)}ms | 50k-diff(hl) p95=${diffP95.toFixed(2)}ms | splitToggle=${splitToggleMs.toFixed(1)}ms | splitScroll(hl) p95=${splitP95.toFixed(2)}ms | 50k-search=${searchMs.toFixed(1)}ms`,
    );

    // Performance budgets: every interactive frame within 16ms (60fps) locally (timing.ts for CI)
    expect(clP95).toBeLessThan(frameBudget(16));
    expect(treeP95).toBeLessThan(frameBudget(16));
    expect(diffP95).toBeLessThan(frameBudget(16));
    expect(splitP95).toBeLessThan(frameBudget(16));
    expect(searchMs).toBeLessThan(200);
  });

  test("cycles through 60 changelists with distinct 8,000-line diffs and full screen updates", () => {
    const CL_POOL = 60;
    const { snapshot: baseSnap } = buildExtremeSnapshot({
      clCount: 20_000,
      fileCount: 50,
      hunkCount: 1,
      linesPerHunk: 10,
    });

    // Pre-generate 60 distinct changelist reviews, each with 50 unique files and a unique ~8,000-line diff
    const clReviews = new Map<
      number,
      {
        files: ReviewFile[];
        counts: Record<string, { additions: number; deletions: number }>;
        diff: ShellDiff;
        firstKey: string;
      }
    >();
    for (let c = 0; c < CL_POOL; c++) {
      const area = AREAS[c % AREAS.length]!;
      const files: ReviewFile[] = [];
      const counts: Record<string, { additions: number; deletions: number }> = {};
      for (let f = 0; f < 50; f++) {
        const path = `//depot/main/${area}/cl${c}_file_${String(f).padStart(2, "0")}.cpp`;
        files.push({
          identity: { key: path, path },
          action: f % 7 === 0 ? "add" : f % 13 === 0 ? "delete" : "edit",
          type: "text",
          oldLabel: `#${((c + f) % 30) + 1}`,
          newLabel: "(workspace)",
        });
        counts[path] = { additions: 40 + ((c + f) % 80), deletions: 20 + ((c * 3 + f) % 50) };
      }
      const patch = buildLargePatch(80, 90); // ~8,000 lines per CL!
      const firstKey = files[0]!.identity.key;
      const diff = {
        action: "edit",
        type: "text",
        oldLabel: files[0]!.oldLabel,
        newLabel: "(workspace)",
        patch,
        summary: undefined,
        binary: false,
        truncated: false,
      } as unknown as ShellDiff;
      clReviews.set(c, { files, counts, diff, firstKey });
    }

    const realShell = new ShellController(new UiStateStore(join(tmpDir, "ui-cycle.json")));
    const applyCl = (prev: ShellSnapshot, idx: number): ShellSnapshot => {
      const entry = prev.queue[idx]!;
      const bundle = clReviews.get(idx % CL_POOL)!;
      return {
        ...prev,
        selected: changeKey(entry),
        review: { source: entry.source, files: bundle.files } as unknown as ShellSnapshot["review"],
        reviewFile: bundle.firstKey,
        reviewCounts: bundle.counts,
        reviewDiffs: { [bundle.firstKey]: bundle.diff },
        reviewing: {
          label: `Change ${entry.source.change}`,
          title: entry.title,
          owner: entry.owner,
          client: entry.client,
          queued: true,
        },
      };
    };

    let currentSnap = applyCl(baseSnap, 0);
    const mockShell = Object.assign(Object.create(realShell), {
      getSnapshot: () => currentSnap,
      reviewMarkKey: (k: string) => k,
      selectChange: async (idx: number) => {
        currentSnap = applyCl(currentSnap, idx);
      },
      selectReviewFile: async (key: string) => {
        currentSnap = { ...currentSnap, reviewFile: key };
      },
      setTheme: (theme: "dark" | "light") => {
        currentSnap = { ...currentSnap, theme };
      },
      operations: realShell.operations,
    }) as ShellController;

    const { view, keys } = createProtoView({ shell: mockShell, onQuit: () => {} });
    const app = createTestApp({ view, keys, columns: 160, rows: 42 });
    app.press("f3");

    // Pass 1: Cold cycle through 59 brand-new 8,000-line diffs (Unified)
    const coldUnified: number[] = [];
    for (let i = 1; i < CL_POOL; i++) {
      const t = performance.now();
      app.press("j");
      app.frame.redraw();
      app.settle();
      coldUnified.push(performance.now() - t);
    }
    expect(app.screen().join("\n")).toContain("cl59_file_00.cpp");

    // Pass 2: Hot cycle back up through the same 59 CLs (Unified, WeakMap cached)
    const hotUnified: number[] = [];
    for (let i = CL_POOL - 2; i >= 0; i--) {
      const t = performance.now();
      app.press("k");
      app.frame.redraw();
      app.settle();
      hotUnified.push(performance.now() - t);
    }
    expect(app.screen().join("\n")).toContain("cl0_file_00.cpp");

    // Pass 3: Cold Split-Diff cycle through 59 distinct 8,000-line diffs
    app.press("v");
    expect(app.screen().join("\n")).toContain("[SPLIT]");
    const coldSplit: number[] = [];
    for (let i = 1; i < CL_POOL; i++) {
      const t = performance.now();
      app.press("j");
      app.frame.redraw();
      app.settle();
      coldSplit.push(performance.now() - t);
    }

    // Pass 4: Hot Split-Diff cycle back up
    const hotSplit: number[] = [];
    for (let i = CL_POOL - 2; i >= 0; i--) {
      const t = performance.now();
      app.press("k");
      app.frame.redraw();
      app.settle();
      hotSplit.push(performance.now() - t);
    }

    console.log(
      `[cl-cycle 60x8k-diff] coldUnified p50=${percentile(coldUnified, 0.5).toFixed(2)}ms p95=${percentile(coldUnified, 0.95).toFixed(2)}ms | hotUnified p95=${percentile(hotUnified, 0.95).toFixed(2)}ms | coldSplit p50=${percentile(coldSplit, 0.5).toFixed(2)}ms p95=${percentile(coldSplit, 0.95).toFixed(2)}ms | hotSplit p95=${percentile(hotSplit, 0.95).toFixed(2)}ms`,
    );

    // Shared CI runners have higher frame-time jitter than local dev hardware (timing.ts).
    expect(percentile(coldUnified, 0.95)).toBeLessThan(frameBudget(16));
    expect(percentile(hotUnified, 0.95)).toBeLessThan(frameBudget(5));
    expect(percentile(coldSplit, 0.95)).toBeLessThan(frameBudget(16));
    expect(percentile(hotSplit, 0.95)).toBeLessThan(frameBudget(5));
  });

  test("Slice 19: semantic diff gracefully falls back on 50,000-line diff with <16ms p95 frame time", () => {
    const { snapshot } = buildExtremeSnapshot({
      clCount: 100,
      fileCount: 50,
      hunkCount: 1000,
      linesPerHunk: 50,
    });
    const realShell = new ShellController(new UiStateStore(join(tmpDir, "s19-ui.json")));
    const mockShell = Object.assign(Object.create(realShell), {
      getSnapshot: () => snapshot,
      subscribe: () => () => {},
      reviewMarkKey: (k: string) => k,
      selectChange: async () => {},
      selectReviewFile: async () => {},
      setTheme: () => {},
      setWatchEnabled: () => {},
      operations: realShell.operations,
    }) as ShellController;

    const { view, keys } = createProtoView({ shell: mockShell, onQuit: () => {} });
    const app = createTestApp({ view, keys, columns: 160, rows: 42 });
    app.press("f5");

    const toggleStart = performance.now();
    app.press("shift+m");
    app.frame.redraw();
    app.settle();
    const toggleMs = performance.now() - toggleStart;
    expect(app.screen().join("\n")).toContain("SEM:PLAIN");
    expect(toggleMs).toBeLessThan(frameBudget(25));

    const scrubTimes: number[] = [];
    for (let i = 0; i < 40; i++) {
      const t = performance.now();
      app.press("n");
      app.frame.redraw();
      app.settle();
      scrubTimes.push(performance.now() - t);
    }
    expect(percentile(scrubTimes, 0.95)).toBeLessThan(frameBudget(16));
  });
});
