import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import {
  changeKey,
  ShellController,
  UiStateStore,
  type ReviewFile,
  type ShellDiff,
  type ShellSnapshot,
  type Theme as CoreTheme,
  type Workspace,
} from "@rip4/core";
import { createTestApp } from "tui";
import { cssColor, escapeHtml, renderScreenInnerHtml } from "./lib/screen.ts";
import { chromium } from "playwright";
import { paletteFor } from "../../apps/tui/src/theme.ts";
import { createProtoView } from "../../apps/tui/src/view.ts";

const execFileAsync = promisify(execFile);
const OUT_DIR = process.env.RIP4_VIDEO_DIR ?? join(process.cwd(), ".lab/videos");
const KEYFRAME_DIR = join(OUT_DIR, "keyframes");

function buildDemoSnapshot(initialTheme: CoreTheme = "dark"): ShellSnapshot {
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
  const secondPatch =
    [
      "--- //depot/main/shader-pipeline/lighting.hlsl#19",
      "+++ /ws/dev-main/shader-pipeline/lighting.hlsl",
      "@@ -42,8 +42,10 @@ float4 evaluateClusteredLight(SurfaceData s, uint clusterIdx)",
      "     float3 radiance = float3(0.0, 0.0, 0.0);",
      "-    uint lightCount = gClusterGrid[clusterIdx].count;",
      "+    // Fetch compacted cluster light range",
      "+    const uint lightCount = min(gClusterGrid[clusterIdx].count, 64u);",
      "     for (uint i = 0; i < lightCount; ++i) {",
      "-        radiance += shadePointLight(s, gLights[i]);",
      "+        radiance += shadePointLightFast(s, gLights[i], s.roughness);",
      "     }",
      "     return float4(radiance, 1.0);",
    ].join("\n") + "\n";
  const thirdPatch =
    [
      "--- /dev/null",
      "+++ /ws/dev-main/engine/renderer/alias_pool.h",
      "@@ -0,0 +1,8 @@",
      "+#pragma once",
      "+#include <cstddef>",
      "+",
      "+class AliasPool {",
      "+public:",
      "+    size_t heapAlignment() const noexcept { return 65536u; }",
      "+    void resetFrame(uint64_t frameIndex);",
      "+};",
    ].join("\n") + "\n";

  const firstKey = files[0]!.identity.key;
  const secondKey = files[1]!.identity.key;
  const thirdKey = files[2]!.identity.key;
  const firstDiff = {
    depotFile: firstKey,
    action: "edit",
    type: "text",
    oldLabel: "#42",
    newLabel: "(workspace)",
    patch,
    summary: undefined,
    binary: false,
    truncated: false,
  } as unknown as ShellDiff;
  const secondDiff = {
    depotFile: secondKey,
    action: "edit",
    type: "text",
    oldLabel: "#19",
    newLabel: "(workspace)",
    patch: secondPatch,
    summary: undefined,
    binary: false,
    truncated: false,
  } as unknown as ShellDiff;
  const thirdDiff = {
    depotFile: thirdKey,
    action: "add",
    type: "text",
    oldLabel: "(none)",
    newLabel: "(workspace)",
    patch: thirdPatch,
    summary: undefined,
    binary: false,
    truncated: false,
  } as unknown as ShellDiff;
  return {
    user: "alice",
    transport: "p4api-sidecar",
    warning: undefined,
    client: "dev-main",
    workspaces,
    recent: ["dev-feature-render", "dev-release-2.4"],
    theme: initialTheme,
    workspaceSummary: { files: 14, bytes: 2_450_000, measuredAt: Date.now() },
    syncReport: undefined,
    paneStale: false,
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
    reviewDiffs: {
      [firstKey]: firstDiff,
      [secondKey]: secondDiff,
      [thirdKey]: thirdDiff,
    },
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
    watchEnabled: false,
    watchActive: false,
  } as unknown as ShellSnapshot;
}

async function recordScenario(options: {
  name: string;
  windowTitle: string;
  initialTheme: CoreTheme;
  drive: (ctx: {
    app: ReturnType<typeof createTestApp>;
    pushFrame: (label: string, holdMs?: number, keyframeName?: string) => Promise<void>;
    typeSmooth: (text: string, prefix: string, stepMs?: number) => Promise<void>;
  }) => Promise<void>;
}) {
  const tmpDir = await mkdtemp(join(tmpdir(), `rip4-vid-${options.name}-`));
  const cols = 152;
  const rows = 38;
  const width = 1240;
  const height = 720;
  const outMp4 = join(OUT_DIR, `${options.name}.mp4`);

  const realShell = new ShellController(new UiStateStore(join(tmpDir, "ui.json")));
  let snap = buildDemoSnapshot(options.initialTheme);
  const mockShell = Object.assign(Object.create(realShell), {
    getSnapshot: () => snap,
    reviewMarkKey: (k: string) => k,
    selectChange: async (idx: number) => {
      const entry = snap.queue[idx];
      if (entry) {
        snap = {
          ...snap,
          selected: changeKey(entry),
          reviewing: {
            label: `Change ${entry.source.change}`,
            title: entry.title,
            owner: entry.owner,
            client: entry.client,
            queued: true,
          },
        };
      }
    },
    selectReviewFile: async (key: string) => {
      snap = { ...snap, reviewFile: key };
    },
    toggleReviewed: async (key: string) => {
      const set = new Set(snap.reviewed);
      if (set.has(key)) set.delete(key);
      else set.add(key);
      snap = { ...snap, reviewed: [...set] };
    },
    switchWorkspace: async (client: string) => {
      snap = { ...snap, client };
    },
    setWatchEnabled: (enabled: boolean) => {
      snap = { ...snap, watchEnabled: enabled, watchActive: enabled };
    },
    setTheme: (theme: CoreTheme) => {
      snap = { ...snap, theme };
    },
    operations: realShell.operations,
  }) as ShellController;

  const { view, keys } = createProtoView({
    shell: mockShell,
    onQuit: () => {},
    onCopy: () => {},
  });
  const app = createTestApp({ view, keys, columns: cols, rows, mouse: true });

  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({
    viewport: { width, height },
    deviceScaleFactor: 2,
    recordVideo: { dir: tmpDir, size: { width, height } },
  });
  const page = await context.newPage();

  await page.setContent(`<!doctype html>
<html>
<head><meta charset="utf-8"><style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body { background: #0a0a0a; color: #ededed; overflow: hidden; width: 100%; height: 100%; }
  .win { padding: 14px 18px; font-family: "SF Mono", "JetBrains Mono", Menlo, monospace; font-size: 13px; line-height: 1.32; font-variant-ligatures: none; }
  .bar { display: flex; align-items: center; gap: 7px; margin-bottom: 10px; font-family: -apple-system, BlinkMacSystemFont, sans-serif; font-size: 12px; color: #888; }
  .dot { width: 11px; height: 11px; border-radius: 50%; display: inline-block; }
  .badge { margin-left: auto; background: #1e293b; color: #60a5fa; padding: 2px 10px; border-radius: 4px; font-family: "SF Mono", monospace; font-size: 11px; font-weight: 600; }
  .r { white-space: pre; height: 17.16px; }
</style></head>
<body>
  <div class="win">
    <div class="bar">
      <span class="dot" style="background:#ff5f56"></span>
      <span class="dot" style="background:#ffbd2e"></span>
      <span class="dot" style="background:#27c93f"></span>
      <span style="margin-left:8px" id="title">${escapeHtml(options.windowTitle)}</span>
      <span class="badge" id="keycap">Ready</span>
    </div>
    <div id="screen"></div>
  </div>
</body>
</html>`);

  const pushFrame = async (label: string, holdMs = 450, keyframeName?: string) => {
    app.frame.redraw();
    app.settle();
    const p = paletteFor(snap.theme);
    const bg = cssColor(p.bg.bg, "#0a0a0a");
    const fg = cssColor(p.bg.fg, "#ededed");
    const badgeBg = p.brand === "runreal" ? "#2b1216" : p.light ? "#dbeafe" : "#1e293b";
    const badgeFg = p.brand === "runreal" ? "#ff6b7a" : p.light ? "#1d4ed8" : "#60a5fa";
    const html = renderScreenInnerHtml(app, cols, rows, bg, fg);
    await page.evaluate(
      ({ html: h, bg: b, fg: f, label: l, badgeBg: bb, badgeFg: bf }) => {
        document.documentElement.style.background = b;
        document.body.style.background = b;
        document.body.style.color = f;
        const cap = document.getElementById("keycap");
        if (cap) {
          cap.textContent = l;
          cap.style.background = bb;
          cap.style.color = bf;
        }
        const scr = document.getElementById("screen");
        if (scr) scr.innerHTML = h;
      },
      { html, bg, fg, label, badgeBg, badgeFg },
    );
    if (keyframeName) {
      await page.screenshot({ path: join(KEYFRAME_DIR, `${keyframeName}.png`) });
    }
    await delay(holdMs);
  };

  const typeSmooth = async (str: string, prefix: string, stepMs = 80) => {
    let typed = "";
    for (const ch of str) {
      app.type(ch);
      typed += ch;
      await pushFrame(`${prefix}: ${typed}`, stepMs);
    }
  };

  try {
    await options.drive({ app, pushFrame, typeSmooth });
    const video = page.video();
    await context.close();
    await browser.close();

    const webmPath = await video?.path();
    if (!webmPath) throw new Error("Playwright did not produce a video file");

    await execFileAsync(process.env.FFMPEG ?? "ffmpeg", [
      "-y",
      "-i",
      webmPath,
      "-c:v",
      "libx264",
      "-preset",
      "fast",
      "-crf",
      "18",
      "-pix_fmt",
      "yuv420p",
      "-movflags",
      "+faststart",
      outMp4,
    ]);
    console.log(`Recorded video: ${outMp4}`);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
}

async function main() {
  await mkdir(OUT_DIR, { recursive: true });
  await mkdir(KEYFRAME_DIR, { recursive: true });

  // Video 1: Command Palette, MRU, Categories, Direct Actions & Categorized Key Guide
  await recordScenario({
    name: "rip4-command-palette",
    windowTitle: "rip4 · tui@0.4.0 — Interactive Command Palette & Key Guide",
    initialTheme: "dark",
    drive: async ({ app, pushFrame, typeSmooth }) => {
      app.press("4"); // Focus Diff pane
      await pushFrame("3-Tier Obsidian Surfaces · Keycap Footer", 900, "01-main-workbench");

      // Open Command Palette over dimmed backdrop scrim + drop shadow
      app.press("ctrl+p");
      await pushFrame(
        "Ctrl+P · Floating Command Palette (Scrim + Shadow)",
        900,
        "02-command-palette",
      );

      // Browse category chips with Tab
      app.press("tab");
      await pushFrame("Tab · Category Filter: Review", 450);
      app.press("tab");
      await pushFrame("Tab · Category Filter: Perforce", 450);
      app.press("tab");
      await pushFrame("Tab · Category Filter: Workspaces", 450);
      app.press("shift+tab");
      app.press("shift+tab");
      app.press("shift+tab");

      // Fuzzy search + live badge + direct Enter execution (no Tab needed!)
      await typeSmooth("file tree", "Search", 85);
      await pushFrame("Fuzzy Match + Live [OFF] Badge · Press Enter", 700, "03-palette-search");
      app.press("enter");
      await pushFrame("Executed → Depot File Tree [TREE] Enabled", 800);

      // Reopen Command Palette: MRU recent command floats to top with [ON] badge!
      app.press("ctrl+p");
      await pushFrame("Ctrl+P · Recent Command Floats to Top ([ON] · recent)", 850);

      // Fuzzy search for Zoom Diff -> side-by-side AUTO·SPLIT
      await typeSmooth("zoom", "Search", 85);
      await pushFrame("Search: zoom · Full-Width Diff Layout", 550);
      app.press("enter");
      await pushFrame("Zoomed Diff → AUTO·SPLIT Side-by-Side", 950);

      // Direct Workspace switch from Command Palette
      app.press("ctrl+p");
      await typeSmooth("dev-feature", "Workspace", 70);
      await pushFrame("Direct Workspace Switch in Palette", 650);
      app.press("enter");
      await pushFrame("Switched Workspace → dev-feature-render", 800);

      // Restore 4-pane view & toggle tui@0.4.0 runtime mouse capture mode
      app.press("z");
      app.press("ctrl+p");
      await typeSmooth("native terminal", "Mouse", 65);
      await pushFrame("tui@0.4.0 Runtime Mouse Mode Toggle [CLICKS]", 700);
      app.press("enter");
      await pushFrame("Native Terminal Text Selection Active [SELECT]", 750);
      app.press("ctrl+p");
      app.press("enter"); // MRU runs top item immediately to re-enable clicks!
      await pushFrame("Ctrl+P → Enter · MRU Restores Mouse Clicks", 600);

      // Open distinct categorized Key Guide (?)
      app.press("?");
      await pushFrame("? · Categorized Key Guide (Tabs + ScrollArea)", 850, "04-key-guide");
      app.press("right");
      await pushFrame("→ · Navigation Shortcuts", 600);
      app.press("right");
      await pushFrame("→ · Review Shortcuts", 600);
      app.press("right");
      await pushFrame("→ · Perforce Shortcuts", 600);
      app.input("/");
      await pushFrame("/ · Jump Directly from Key Guide → Command Palette", 700);
      app.press("escape");
      await pushFrame("Esc · Automatic Focus Restore", 700);
    },
  });

  // Video 2: Theme Studio, Workspace Insights (KPIs + Half-Block Canvas + Shader) & Workspace Switcher
  await recordScenario({
    name: "rip4-visual-upgrade",
    windowTitle: "rip4 · tui@0.4.0 — Theme Studio, Insights & Surfaces",
    initialTheme: "dark",
    drive: async ({ app, pushFrame, typeSmooth }) => {
      app.press("4");
      await pushFrame("DARK Theme · Raised Sidebar Surfaces", 800);

      // Theme Studio (Ctrl+T) with live diff preview & swatches
      app.press("ctrl+t");
      await pushFrame("Ctrl+T · Theme Studio (Live Diff + Swatches)", 850);
      app.press("home"); // RUNREAL
      await pushFrame(
        "Preview · RUNREAL Industrial Carbon (#090909)",
        850,
        "05-theme-studio-runreal",
      );
      app.press("down"); // RUNREAL Light
      await pushFrame("Preview · RUNREAL Light Studio Daylight", 700);
      app.press("up"); // RUNREAL
      app.press("enter");
      await pushFrame("Applied · RUNREAL Theme Lockup & Signal Red Focus", 900);

      // Workspace Insights (Shift+I) with sculptural KPI cards + half-block churn chart + telemetry shader
      app.press("shift+i");
      await pushFrame(
        "Shift+I · Insights Overview (Sculptural KPI Cards)",
        1000,
        "06-insights-kpi",
      );
      app.press("right");
      await pushFrame("→ · Diff Churn (Half-Block Pixel Bar Chart)", 1000, "07-insights-churn");
      app.press("right");
      app.advance(250);
      await pushFrame(
        "→ · Telemetry (Chart + Truecolor Ambient Shader)",
        950,
        "08-insights-telemetry",
      );
      app.press("escape");
      await pushFrame("Esc · Return to RUNREAL Workbench", 550);

      // Workspace Switcher (w) over dimmed scrim
      app.press("w");
      await pushFrame("w · Fuzzy Workspace Switcher (Scrim + Shadow)", 700);
      await typeSmooth("render", "Filter", 85);
      await pushFrame("Fuzzy Match: dev-feature-render", 700);
      app.press("escape");

      // Continuous Diff Stream + Visual Selection + Polarity Toggle
      app.press("C");
      await pushFrame("C · Continuous Multi-File Diff Stream", 750);
      app.press("]");
      await pushFrame("] · Sticky File Header (lighting.hlsl)", 750);
      app.press("V");
      app.press("j");
      app.press("j");
      await pushFrame("V · Visual Line Selection", 650);
      app.press("y");
      await pushFrame("y · Quick Copy Selection", 650);
      app.press("C");

      // Toggle polarity to RUNREAL Light
      app.press("t");
      await pushFrame(
        "t · RUNREAL Light Theme (Daylight 3-Tier Surfaces)",
        950,
        "09-runreal-light",
      );
      app.press("t");
      await pushFrame("rip4 · Ready on tui@0.4.0", 700);
    },
  });
}

await main();
