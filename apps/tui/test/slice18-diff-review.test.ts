import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtemp, rm } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, test } from "vite-plus/test";
import {
  changeKey,
  ShellController,
  UiStateStore,
  type ReviewFile,
  type ShellDiff,
  type ShellSnapshot,
} from "@rip4/core";
import { createTestApp } from "tui";
import { copyToClipboard, encodeOsc52 } from "../src/clipboard.ts";
import { continuousDiffRows } from "../src/diff-rows.ts";
import { buildFileTree, filterVisibleFiles } from "../src/file-tree.ts";
import { clearSyntaxCache, detectSyntaxLang, tokenizeLine } from "../src/syntax.ts";
import { paletteFor } from "../src/theme.ts";
import { createProtoView } from "../src/view.ts";

function makeFile(path: string, action: "edit" | "add" | "delete" = "edit"): ReviewFile {
  return {
    identity: { key: path, path },
    action,
    type: "text",
    oldLabel: "#1",
    newLabel: "(workspace)",
  } as ReviewFile;
}

function makeDiff(path: string, patch: string): ShellDiff {
  return {
    identity: { key: path, path },
    action: "edit",
    type: "text",
    oldLabel: "#1",
    newLabel: "(workspace)",
    patch,
    summary: undefined,
    binary: false,
    truncated: false,
  } as unknown as ShellDiff;
}

describe("Slice 18: syntax highlighting", () => {
  test("detects languages from extensions, revisions, and special basenames", () => {
    expect(detectSyntaxLang("//depot/main/engine/frame_graph.cpp#42")).toBe("cpp");
    expect(detectSyntaxLang("//depot/main/shaders/lighting.hlsl")).toBe("cpp");
    expect(detectSyntaxLang("//depot/main/apps/tui/src/view.ts")).toBe("ts");
    expect(detectSyntaxLang("//depot/main/tools/baker.py")).toBe("py");
    expect(detectSyntaxLang("//depot/main/Cargo.toml")).toBe("yaml");
    expect(detectSyntaxLang("//depot/main/package.json")).toBe("json");
    expect(detectSyntaxLang("//depot/main/BUILD")).toBe("py");
    expect(detectSyntaxLang("//depot/main/README.txt")).toBe("plain");
  });

  test("tokenizes C++, TypeScript, Python, and JSON lines with caching", () => {
    clearSyntaxCache();
    const cppLine =
      '    const auto handle = ctx.allocateBuffer(64, MemoryHeap::FastLocal, "buf"); // ok';
    const cppTokens = tokenizeLine(cppLine, "cpp");
    const kinds = cppTokens.map(([a, b, k]) => [cppLine.slice(a, b), k]);
    expect(kinds).toContainEqual(["const", "keyword"]);
    expect(kinds).toContainEqual(["auto", "keyword"]);
    expect(kinds).toContainEqual(["allocateBuffer", "function"]);
    expect(kinds).toContainEqual(["64", "number"]);
    expect(kinds).toContainEqual(["MemoryHeap", "type"]);
    expect(kinds).toContainEqual(['"buf"', "string"]);
    expect(kinds).toContainEqual(["// ok", "comment"]);
    // Cached identity
    expect(tokenizeLine(cppLine, "cpp")).toBe(cppTokens);

    const jsonLine = '  "timeoutMs": 5000,';
    const jsonTokens = tokenizeLine(jsonLine, "json").map(([a, b, k]) => [jsonLine.slice(a, b), k]);
    expect(jsonTokens).toEqual([
      ['"timeoutMs"', "type"],
      ["5000", "number"],
    ]);

    // Lines longer than 1024 chars are skipped for O(1) safety
    expect(tokenizeLine("const x = " + "a".repeat(1200), "ts")).toEqual([]);
  });
});

describe("Slice 18: collapsible depot file tree & hide reviewed", () => {
  const files: ReviewFile[] = [
    makeFile("//depot/main/engine/renderer/frame_graph.cpp"),
    makeFile("//depot/main/engine/renderer/alias_pool.h", "add"),
    makeFile("//depot/main/shader-pipeline/lighting.hlsl"),
    makeFile("//depot/main/engine/physics/solver.cpp"),
  ];

  test("compacts single-child depot prefixes and supports collapse/expand", () => {
    const collapsed = new Set<string>();
    const reviewed = new Set<string>(["//depot/main/shader-pipeline/lighting.hlsl"]);
    const model = buildFileTree({
      files,
      hideReviewed: false,
      reviewed,
      reviewMarkKey: (k) => k,
      collapsedDirs: collapsed,
    });

    // Root `//depot/main` should be compacted into one top-level folder
    expect(model.rows[0]).toMatchObject({
      kind: "dir",
      label: "//depot/main",
      depth: 0,
      fileCount: 4,
      reviewedCount: 1,
      collapsed: false,
    });
    expect(model.fileKeyToRowIndex.has("//depot/main/engine/renderer/frame_graph.cpp")).toBe(true);

    // Collapsing `//depot/main` hides all descendants
    collapsed.add("//depot/main");
    const folded = buildFileTree({
      files,
      hideReviewed: false,
      reviewed,
      reviewMarkKey: (k) => k,
      collapsedDirs: collapsed,
    });
    expect(folded.rows.length).toBe(1);
    expect(folded.rows[0]).toMatchObject({ kind: "dir", collapsed: true });
  });

  test("filters reviewed files in both flat and tree modes", () => {
    const reviewed = new Set<string>([
      "//depot/main/shader-pipeline/lighting.hlsl",
      "//depot/main/engine/physics/solver.cpp",
    ]);
    const visible = filterVisibleFiles(files, true, reviewed, (k) => k);
    expect(visible.map((f) => f.identity.path)).toEqual([
      "//depot/main/engine/renderer/frame_graph.cpp",
      "//depot/main/engine/renderer/alias_pool.h",
    ]);

    const tree = buildFileTree({
      files,
      hideReviewed: true,
      reviewed,
      reviewMarkKey: (k) => k,
      collapsedDirs: new Set(),
    });
    expect(tree.visibleFileCount).toBe(2);
    expect(tree.totalFileCount).toBe(4);
    expect(tree.rows[0]).toMatchObject({
      kind: "dir",
      label: "//depot/main/engine/renderer",
      fileCount: 2,
    });
  });
});

describe("Slice 18: clipboard helper", () => {
  test("encodes OSC 52 and invokes writer without system fallback when disabled", () => {
    let emitted = "";
    const ok = copyToClipboard("hello world", {
      writeOsc52: (seq) => {
        emitted = seq;
      },
      useSystemFallback: false,
    });
    expect(ok).toBe(true);
    expect(emitted).toBe(encodeOsc52("hello world"));
    expect(emitted).toBe(`\x1b]52;c;${Buffer.from("hello world").toString("base64")}\x07`);
  });
});

describe("Slice 18: interactive TUI view integration", () => {
  let tmpDir: string;
  beforeAll(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "rip4-slice18-"));
  });
  afterAll(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  function createHarness(columns = 160, rows = 36) {
    const fileA = makeFile("//depot/main/engine/renderer/frame_graph.cpp");
    const fileB = makeFile("//depot/main/shader-pipeline/lighting.hlsl");
    const fileC = makeFile("//depot/main/engine/renderer/alias_pool.h", "add");

    const patchA = [
      "--- //depot/main/engine/renderer/frame_graph.cpp#1",
      "+++ /ws/frame_graph.cpp",
      "@@ -10,4 +10,5 @@ void compile()",
      "     for (auto& pass : passes_) {",
      '-        const auto h = ctx.allocateOld(64, "old");',
      '+        const auto h = ctx.allocateNew(128, "new");',
      "+        metrics_.count += 1;",
      "     }",
      "@@ -40,2 +41,3 @@ bool ok()",
      "     return true;",
      "+    // done",
    ].join("\n");

    const patchB = [
      "--- //depot/main/shader-pipeline/lighting.hlsl#1",
      "+++ /ws/lighting.hlsl",
      "@@ -1,2 +1,3 @@ float4 main()",
      " float4 color = float4(1.0, 0.5, 0.25, 1.0);",
      "+return color;",
    ].join("\n");

    const queue = [
      {
        source: { kind: "pending" as const, change: 812345 },
        owner: "alice",
        client: "dev-main",
        local: true,
        title: "Optimize frame graph allocations",
      },
    ];

    let snap: ShellSnapshot = {
      user: "alice",
      transport: "p4api-sidecar",
      warning: undefined,
      client: "dev-main",
      workspaces: [{ client: "dev-main", Root: "/ws/dev-main", Stream: "//game/main" }],
      recent: [],
      theme: "dark",
      workspaceSummary: undefined,
      syncReport: undefined,
      paneStale: false,
      queue,
      selected: changeKey(queue[0]!),
      diffs: [makeDiff(fileA.identity.key, patchA)],
      review: {
        source: queue[0]!.source,
        files: [fileA, fileB, fileC],
      } as unknown as ShellSnapshot["review"],
      reviewFile: fileA.identity.key,
      reviewLoading: false,
      reviewed: [fileB.identity.key],
      reviewCounts: {
        [fileA.identity.key]: { additions: 3, deletions: 1 },
        [fileB.identity.key]: { additions: 1, deletions: 0 },
        [fileC.identity.key]: { additions: 5, deletions: 0 },
      },
      reviewDiffs: {
        [fileA.identity.key]: makeDiff(fileA.identity.key, patchA),
        [fileB.identity.key]: makeDiff(fileB.identity.key, patchB),
      },
      status: "ready",
      error: undefined,
      swarm: undefined,
      watchEnabled: false,
      watchActive: false,
      reviewing: {
        label: "Change 812345",
        title: queue[0]!.title,
        owner: "alice",
        client: "dev-main",
        queued: true,
      },
    };

    const copied: string[] = [];
    const realShell = new ShellController(
      new UiStateStore(join(tmpDir, `ui-${Math.random()}.json`)),
    );
    const mockShell = Object.assign(Object.create(realShell), {
      getSnapshot: () => snap,
      reviewMarkKey: (k: string) => k,
      selectChange: async () => {},
      selectReviewFile: async (key: string) => {
        snap = { ...snap, reviewFile: key };
      },
      toggleReviewed: async (key: string) => {
        const set = new Set(snap.reviewed);
        if (set.has(key)) set.delete(key);
        else set.add(key);
        snap = { ...snap, reviewed: [...set] };
      },
      setTheme: (theme: "dark" | "light") => {
        snap = { ...snap, theme };
      },
      operations: realShell.operations,
    }) as ShellController;

    const { view, keys } = createProtoView({
      shell: mockShell,
      onQuit: () => {},
      onCopy: (txt) => copied.push(txt),
    });
    const app = createTestApp({ view, keys, columns, rows });
    return { app, copied, getSnap: () => snap };
  }

  test("renders syntax-highlighted tokens beneath add/delete/word tints", () => {
    const { app } = createHarness(160, 36);
    const darkSyntax = paletteFor("dark").syntax;
    const hitConst = app.find("const");
    expect(hitConst).not.toBeNull();
    // Keyword foreground comes from dark syntax palette while preserving delLine/addLine background
    expect(app.cell(hitConst!.x, hitConst!.y).fg).toBe(darkSyntax.keyword);
    const hitComment = app.find("// done");
    expect(hitComment).not.toBeNull();
    expect(app.cell(hitComment!.x, hitComment!.y).fg).toBe(darkSyntax.comment);
  });

  test("auto split/unified switches at >=130 diff columns and cycles with v", () => {
    // At 160 cols total, diff pane inside is 100 cols (<130) -> AUTO·UNIFIED
    const { app } = createHarness(160, 36);
    expect(app.screen().join("\n")).toContain("[AUTO·UNIFIED]");

    // Resize to 200 cols -> leftWidth=58, diff pane inside=140 (>=130) -> AUTO·SPLIT
    app.resize(200, 36);
    expect(app.screen().join("\n")).toContain("[AUTO·SPLIT]");

    // Pressing v overrides AUTO·SPLIT -> UNIFIED -> SPLIT -> AUTO·SPLIT
    app.press("v");
    expect(app.screen().join("\n")).toContain("[UNIFIED]");
    app.press("v");
    expect(app.screen().join("\n")).toContain("[SPLIT]");
    app.press("v");
    expect(app.screen().join("\n")).toContain("[AUTO·SPLIT]");
  });

  test("collapsible depot file tree (T, Enter, ←, →) and Hide Reviewed (H, Space)", () => {
    const { app } = createHarness(160, 36);
    app.press("f4"); // Focus Files
    app.press("T"); // Enable Tree mode
    let screen = app.screen().join("\n");
    expect(screen).toContain("[TREE]");
    expect(screen).toContain("//depot/main/");

    // Jump to top folder (`//depot/main/`) and collapse with ←
    app.press("g");
    app.press("left");
    screen = app.screen().join("\n");
    expect(screen).toContain("▸ //depot/main/");
    expect(screen).not.toContain("alias_pool.h");

    // Expand with →
    app.press("right");
    screen = app.screen().join("\n");
    expect(screen).toContain("▾ //depot/main/");
    expect(screen).toContain("alias_pool.h");

    // Toggle Hide Reviewed (H) — lighting.hlsl is already reviewed, so count drops from 3 to 2/3
    app.press("H");
    screen = app.screen().join("\n");
    expect(screen).toContain("Files (2/3)");
    expect(screen).toContain("UNREVIEWED");
    expect(screen).not.toContain("lighting.hlsl");

    // Switch back to flat mode and press Space to mark frame_graph.cpp reviewed -> shrinks to 1/3
    app.press("T");
    app.press(" ");
    screen = app.screen().join("\n");
    expect(screen).toContain("Files (1/3)");
  });

  test("visual line-range selection (V, j/k/n, Esc) and quick copy (y) across panes", () => {
    const { app, copied } = createHarness(160, 36);

    // 1. Copy CL number from Changes pane
    app.press("f3");
    app.press("y");
    expect(copied.at(-1)).toBe("812345");

    // 2. Copy depot path from Files pane
    app.press("f4");
    app.press("y");
    expect(copied.at(-1)).toBe("//depot/main/engine/renderer/frame_graph.cpp");

    // 3. Visual line-range selection + copy in Diff pane
    app.press("f5");
    app.press("j"); // line 1 (`for (auto& pass : passes_) {`)
    app.press("V"); // start visual selection
    expect(app.screen().join("\n")).toContain("VISUAL(1)");
    app.press("j");
    app.press("j");
    expect(app.screen().join("\n")).toContain("VISUAL(3)");

    // Esc clears selection
    app.press("escape");
    expect(app.screen().join("\n")).not.toContain("VISUAL(");

    // Re-select 2 lines and yank with y
    app.press("V");
    app.press("k");
    app.press("y");
    expect(copied.at(-1)).toContain("allocateOld");
    expect(copied.at(-1)).toContain("allocateNew");
    expect(app.screen().join("\n")).toContain("Copied 2 lines");
  });

  test("multi-file continuous diff stream (C) with sticky file headers and cross-file navigation", () => {
    const { app } = createHarness(160, 36);
    app.press("f5");
    app.press("C");
    let screen = app.screen().join("\n");
    expect(screen).toContain("[AUTO·UNIFIED STREAM]");
    expect(screen).toContain("Continuous Diff (3 files)");
    // Both frame_graph.cpp and lighting.hlsl diffs appear in the same stream
    expect(screen).toContain("allocateNew");
    expect(screen).toContain("lighting.hlsl");
    expect(screen).toContain("float4 color");

    // ] jumps to next file header in continuous mode
    app.press("]");
    screen = app.screen().join("\n");
    expect(screen).toContain("▾ ✓ EDIT //depot/main/shader-pipeline/lighting.hlsl");

    // Continuous diff layout unit check
    const fileA = makeFile("//depot/a.ts");
    const fileB = makeFile("//depot/b.ts");
    const c = continuousDiffRows({
      files: [fileA, fileB],
      reviewDiffs: {
        [fileA.identity.key]: makeDiff(
          fileA.identity.key,
          "@@ -1,1 +1,1 @@\n-const a = 1;\n+const a = 2;\n",
        ),
      },
      reviewCounts: {},
      reviewed: new Set(),
      reviewMarkKey: (k) => k,
    });
    expect(c.fileHeaderIndices).toEqual([0, 4]);
    expect(c.sectionForRow(2)?.file.identity.key).toBe("//depot/a.ts");
    expect(c.sectionForRow(4)?.file.identity.key).toBe("//depot/b.ts");
  });
});
