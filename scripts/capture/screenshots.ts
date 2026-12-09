import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import {
  changeKey,
  connect,
  ShellController,
  shellSource,
  UiStateStore,
  type ReviewFile,
  type ShellDiff,
  type ShellSnapshot,
  type Workspace,
} from "@rip4/core";
import { LabServer, seed } from "@rip4/testkit";
import { createTestApp } from "tui";
import { escapeHtml, screenRows } from "./lib/screen.ts";
import { createProtoView } from "../../apps/tui/src/view.ts";
import { openTestHost } from "../../packages/p4-native/test/fixture-host.ts";

const execFileAsync = promisify(execFile);
const CHROME =
  process.env.CHROME_PATH ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const OUT_DIR = process.env.RIP4_SHOT_DIR ?? join(process.cwd(), ".lab/screenshots");

function renderHtml(
  app: ReturnType<typeof createTestApp>,
  cols: number,
  rows: number,
  title: string,
  defaultBg: string,
  defaultFg: string,
): string {
  const lines = screenRows(app, cols, rows, defaultBg, defaultFg);

  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body { background: ${defaultBg}; color: ${defaultFg}; overflow: hidden; }
  .win {
    display: inline-block;
    background: ${defaultBg};
    padding: 14px 18px 16px 18px;
    font-family: "SF Mono", "JetBrains Mono", Menlo, Monaco, monospace;
    font-size: 13px;
    line-height: 1.32;
    font-variant-ligatures: none;
  }
  .bar {
    display: flex;
    align-items: center;
    gap: 7px;
    margin-bottom: 10px;
    font-family: -apple-system, BlinkMacSystemFont, sans-serif;
    font-size: 12px;
    color: #888;
  }
  .dot { width: 11px; height: 11px; border-radius: 50%; display: inline-block; }
  .r { white-space: pre; height: 17.16px; }
</style>
</head>
<body>
  <div class="win">
    <div class="bar">
      <span class="dot" style="background:#ff5f56"></span>
      <span class="dot" style="background:#ffbd2e"></span>
      <span class="dot" style="background:#27c93f"></span>
      <span style="margin-left:8px">${escapeHtml(title)}</span>
    </div>
    <div class="screen">${lines.join("\n")}</div>
  </div>
</body>
</html>`;
}

async function capturePng(
  app: ReturnType<typeof createTestApp>,
  cols: number,
  rows: number,
  filename: string,
  title: string,
  theme: "dark" | "light" = "dark",
) {
  const defaultBg = theme === "light" ? "#fafafa" : "#0a0a0a";
  const defaultFg = theme === "light" ? "#171717" : "#ededed";
  const html = renderHtml(app, cols, rows, title, defaultBg, defaultFg);
  const htmlPath = join(OUT_DIR, filename.replace(/\.png$/, ".html"));
  const pngPath = join(OUT_DIR, filename);
  await writeFile(htmlPath, html, "utf8");
  const width = Math.round(cols * 7.85 + 40);
  const height = Math.round(rows * 17.2 + 56);
  await execFileAsync(CHROME, [
    "--headless=new",
    "--disable-gpu",
    "--hide-scrollbars",
    "--force-device-scale-factor=2",
    `--window-size=${width},${height}`,
    `--screenshot=${pngPath}`,
    `file://${htmlPath}`,
  ]);
  await rm(htmlPath, { force: true });
  console.log(`Captured ${pngPath} (${width}x${height} @2x)`);
}

function buildDemoSnapshot(): ShellSnapshot {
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
  const owners = ["alice", "bob", "charlie", "diana", "evan", "fiona", "grace", "jun"];
  const areas = [
    "engine/renderer",
    "shader-pipeline",
    "engine/physics",
    "tools/asset-baker",
    "net/replication",
    "core/memory",
  ];
  const verbs = [
    "Optimize transient heap in",
    "Fix race condition in",
    "Add streaming LODs to",
    "Refactor descriptor table for",
    "WIP: prototype async compute in",
  ];
  const queue: ShellSnapshot["queue"][number][] = [];
  for (let i = 0; i < 20_000; i++) {
    const kind = i < 12 ? "pending" : i < 45 ? "shelved" : "submitted";
    const change = 900_000 - i;
    queue.push({
      source:
        kind === "pending"
          ? { kind: "pending", change }
          : kind === "shelved"
            ? { kind: "shelved", change }
            : { kind: "submitted", change },
      owner: owners[i % owners.length]!,
      client: "dev-main",
      local: true,
      title: `${verbs[i % verbs.length]} ${areas[i % areas.length]} (#${i})`,
    });
  }
  const files: ReviewFile[] = [
    {
      identity: {
        key: "//depot/main/engine/renderer/frame_graph.cpp",
        path: "//depot/main/engine/renderer/frame_graph.cpp",
      },
      action: "edit",
      type: "text",
      oldLabel: "#42",
      newLabel: "(workspace)",
    },
    {
      identity: {
        key: "//depot/main/shader-pipeline/lighting.hlsl",
        path: "//depot/main/shader-pipeline/lighting.hlsl",
      },
      action: "edit",
      type: "text",
      oldLabel: "#19",
      newLabel: "(workspace)",
    },
    {
      identity: {
        key: "//depot/main/engine/renderer/alias_pool.h",
        path: "//depot/main/engine/renderer/alias_pool.h",
      },
      action: "add",
      type: "text",
      oldLabel: "(none)",
      newLabel: "(workspace)",
    },
    {
      identity: {
        key: "//depot/main/engine/renderer/legacy_heap.cpp",
        path: "//depot/main/engine/renderer/legacy_heap.cpp",
      },
      action: "delete",
      type: "text",
      oldLabel: "#7",
      newLabel: "(deleted)",
    },
  ];
  const patch =
    [
      "--- //depot/main/engine/renderer/frame_graph.cpp#42",
      "+++ /ws/dev-main/engine/renderer/frame_graph.cpp",
      "@@ -118,14 +118,18 @@ void FrameGraph::compilePasses(RenderContext& ctx)",
      "     for (auto& pass : passes_) {",
      "         if (!pass.enabled) continue;",
      "-        const auto handle = ctx.allocateTransientBuffer(pass.sizeBytes, MemoryHeap::Default);",
      "-        pass.bindOutput(0, handle, ResourceState::UnorderedAccess);",
      "+        const auto handle = ctx.allocateAliasedBuffer(pass.sizeBytes, MemoryHeap::FastLocal, pass.lifetime);",
      "+        pass.bindOutput(0, handle, ResourceState::AsyncComputeWrite);",
      "+        metrics_.aliasedBytes += pass.sizeBytes;",
      "         scheduleBarriers(ctx, pass);",
      "     }",
      "@@ -240,9 +244,11 @@ bool FrameGraph::validateMemoryBudget(size_t limitBytes) const",
      "-    const size_t peak = computeNaivePeakBytes(passes_);",
      "-    if (peak > limitBytes) {",
      '-        logWarning("FrameGraph memory exceeded: %zu", peak);',
      "+    const size_t peak = computeAliasedPeakBytes(passes_, pool_.heapAlignment());",
      "+    if (peak > limitBytes) {",
      '+        logError("FrameGraph aliased peak exceeded: %zu / %zu", peak, limitBytes);',
      "+        dumpLifetimeGraph();",
      "         return false;",
      "     }",
      "     return true;",
    ].join("\n") + "\n";
  const firstKey = files[0]!.identity.key;
  const changed = (sign: string) =>
    patch.split("\n").filter((line) => line.startsWith(sign) && !line.startsWith(sign.repeat(3)))
      .length;
  const firstDiff: ShellDiff = {
    depotFile: files[0]!.identity.path,
    action: "edit",
    type: "text",
    oldLabel: "#42",
    newLabel: "(workspace)",
    patch,
    binary: false,
    additions: changed("+"),
    deletions: changed("-"),
  };
  return {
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
    watchEnabled: false,
    watchActive: false,
    queue,
    selected: changeKey(queue[0]!),
    diffs: [firstDiff],
    review: { source: queue[0]!.source, files } as unknown as ShellSnapshot["review"],
    reviewFile: firstKey,
    reviewLoading: false,
    reviewed: [files[1]!.identity.key],
    reviewCounts: {
      [files[0]!.identity.key]: { additions: 7, deletions: 5 },
      [files[1]!.identity.key]: { additions: 24, deletions: 8 },
      [files[2]!.identity.key]: { additions: 142, deletions: 0 },
      [files[3]!.identity.key]: { additions: 0, deletions: 89 },
    },
    reviewDiffs: { [firstKey]: firstDiff },
    status: "ready",
    error: undefined,
    swarm: undefined,
    reviewing: {
      label: "Change 900000",
      title: queue[0]!.title,
      owner: "alice",
      client: "dev-main",
      queued: true,
    },
  };
}

async function main() {
  await mkdir(OUT_DIR, { recursive: true });
  const tmpDir = await mkdtemp(join(tmpdir(), "rip4-shots-"));
  const cols = 152;
  const rows = 38;

  try {
    // Part 1: Extreme 20,000-CL demo shots (Dark, Split Diff, Live Filter, Light, Switcher)
    const realShell = new ShellController(new UiStateStore(join(tmpDir, "ui-demo.json")));
    let snap = buildDemoSnapshot();
    const mockShell = Object.assign(Object.create(realShell), {
      getSnapshot: () => snap,
      reviewMarkKey: (k: string) => k,
      selectChange: async (idx: number) => {
        const entry = snap.queue[idx];
        if (entry) snap = { ...snap, selected: changeKey(entry) };
      },
      selectReviewFile: async (key: string) => {
        snap = { ...snap, reviewFile: key };
      },
      setTheme: (theme: "dark" | "light") => {
        snap = { ...snap, theme };
      },
      operations: realShell.operations,
    }) as ShellController;

    const { view, keys } = createProtoView({ shell: mockShell, onQuit: () => {} });
    const app = createTestApp({ view, keys, columns: cols, rows });
    app.press("f5"); // focus Diff
    app.press("j");
    app.press("j");
    app.press("j");
    app.press("j");
    await capturePng(
      app,
      cols,
      rows,
      "01-main-dark-20k.png",
      "rip4 — Main 4-Pane View (20,000 CLs · Dark Theme)",
      "dark",
    );

    // Split diff + collapsible depot tree + visual selection
    app.press("f4");
    app.press("T"); // Collapsible depot file tree
    app.press("f5");
    app.press("v");
    app.press("V");
    app.press("j");
    app.press("j");
    await capturePng(
      app,
      cols,
      rows,
      "02-split-diff-dark.png",
      "rip4 — Split Diff with Syntax Highlighting, Tree & Visual Selection",
      "dark",
    );
    app.press("escape");
    app.press("v");
    app.press("f4");
    app.press("T");

    // Live fuzzy filter on 20,000 CLs
    app.press("f3");
    app.press("/");
    app.type("shader-pipeline");
    for (let i = 0; i < 8; i++) app.frame.redraw();
    app.settle();
    await capturePng(
      app,
      cols,
      rows,
      "03-live-filter-20k.png",
      "rip4 — Live Incremental Filter across 20,000 CLs",
      "dark",
    );
    app.press("escape");

    // Fuzzy Workspace Switcher
    app.press("w");
    app.type("render");
    app.frame.redraw();
    app.settle();
    await capturePng(
      app,
      cols,
      rows,
      "04-workspace-switcher.png",
      "rip4 — Fuzzy Workspace Switcher (w)",
      "dark",
    );
    app.press("escape");

    // Light theme
    app.press("t");
    app.press("f5");
    await capturePng(app, cols, rows, "05-main-light-theme.png", "rip4 — Light Theme (t)", "light");
    app.press("t");

    // Part 2: Live LabServer shots (Changelists Manager & File Browser)
    const server = await LabServer.start();
    try {
      await seed(server);
      const p4port = `127.0.0.1:${server.port}`;
      const session = await connect(
        openTestHost,
        {
          port: p4port,
          user: "dev",
          client: "dev-main",
          cwd: server.workspaceRoot("dev-main"),
          env: server.env(),
        },
        {
          trust: () => false,
          prompt: () => {
            throw new Error("unexpected prompt");
          },
        },
      );
      const liveShell = new ShellController(new UiStateStore(join(tmpDir, "ui-live.json")));
      const live = createProtoView({ shell: liveShell, onQuit: () => {} });
      const liveApp = createTestApp({ view: live.view, keys: live.keys, columns: cols, rows });
      const stop = liveShell.subscribe(() => liveApp.frame.redraw());
      try {
        await liveShell.replace(shellSource(session, { port: p4port }));
        const waitFor = async (pred: (s: string) => boolean) => {
          for (let i = 0; i < 200; i++) {
            liveApp.frame.redraw();
            liveApp.settle();
            if (pred(liveApp.screen().join("\n"))) return;
            await delay(15);
          }
        };
        await waitFor((s) => s.includes("WIP: shout the greeting"));

        // Changelists Manager
        liveApp.press("p");
        await waitFor(
          (s) =>
            s.includes("Changelists · Workspace") &&
            !s.includes("Loading") &&
            s.includes("WIP: shout"),
        );
        await capturePng(
          liveApp,
          cols,
          rows,
          "06-changelists-panel.png",
          "rip4 — Changelists Manager (p)",
          "dark",
        );
        liveApp.press("escape");

        // File Browser
        liveApp.press("f");
        await waitFor((s) => s.includes("Files · Workspace") && s.includes("src/"));
        await capturePng(
          liveApp,
          cols,
          rows,
          "07-files-browser.png",
          "rip4 — Depot & Workspace File Browser (f)",
          "dark",
        );
        liveApp.press("escape");
      } finally {
        stop();
        await liveShell.close();
      }
    } finally {
      await server.stop();
    }
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
}

await main();
