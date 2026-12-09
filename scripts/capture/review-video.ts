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
  type Workspace,
} from "@rip4/core";
import { createTestApp } from "tui";
import { renderScreenInnerHtml } from "./lib/screen.ts";
import { chromium } from "playwright";
import { createProtoView } from "../../apps/tui/src/view.ts";

const execFileAsync = promisify(execFile);
const OUT_DIR = process.env.RIP4_VIDEO_DIR ?? join(process.cwd(), ".lab/videos");
const OUT_MP4 = join(OUT_DIR, process.env.RIP4_VIDEO_NAME ?? "rip4-review.mp4");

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
  };
}

async function main() {
  await mkdir(OUT_DIR, { recursive: true });
  const tmpDir = await mkdtemp(join(tmpdir(), "rip4-pw-video-"));
  const cols = 152;
  const rows = 38;
  const width = 1240;
  const height = 720;

  const realShell = new ShellController(new UiStateStore(join(tmpDir, "ui.json")));
  let snap = buildDemoSnapshot();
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
    setTheme: (theme: "dark" | "light") => {
      snap = { ...snap, theme };
    },
    operations: realShell.operations,
  }) as ShellController;

  const { view, keys } = createProtoView({
    shell: mockShell,
    onQuit: () => {},
    onCopy: () => {},
  });
  const app = createTestApp({ view, keys, columns: cols, rows });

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
  .bar { display: flex; align-items: center; gap: 7px; margin-bottom: 10px; font-family: -apple-system, sans-serif; font-size: 12px; color: #888; }
  .dot { width: 11px; height: 11px; border-radius: 50%; display: inline-block; }
  .badge { margin-left: auto; background: #1e293b; color: #60a5fa; padding: 2px 8px; border-radius: 4px; font-family: "SF Mono", monospace; font-size: 11px; }
  .r { white-space: pre; height: 17.16px; }
</style></head>
<body>
  <div class="win">
    <div class="bar">
      <span class="dot" style="background:#ff5f56"></span>
      <span class="dot" style="background:#ffbd2e"></span>
      <span class="dot" style="background:#27c93f"></span>
      <span style="margin-left:8px" id="title">rip4 — Perforce TUI (20,000 CLs)</span>
      <span class="badge" id="keycap">Ready</span>
    </div>
    <div id="screen"></div>
  </div>
</body>
</html>`);

  const pushFrame = async (label: string, holdMs = 300) => {
    app.frame.redraw();
    app.settle();
    const light = snap.theme === "light";
    const bg = light ? "#fafafa" : "#0a0a0a";
    const fg = light ? "#171717" : "#ededed";
    const html = renderScreenInnerHtml(app, cols, rows, bg, fg);
    await page.evaluate(
      ({ html: h, bg: b, fg: f, label: l }) => {
        document.documentElement.style.background = b;
        document.body.style.background = b;
        document.body.style.color = f;
        const cap = document.getElementById("keycap");
        if (cap) cap.textContent = l;
        const scr = document.getElementById("screen");
        if (scr) scr.innerHTML = h;
      },
      { html, bg, fg, label },
    );
    await delay(holdMs);
  };

  try {
    await pushFrame("Main 4-Pane View · Syntax-Highlighted Diff", 1000);

    // 1. Collapsible depot file tree + Hide Reviewed
    app.press("f4");
    await pushFrame("F4 · Focus Files", 350);
    app.press("T");
    await pushFrame("T · Collapsible Depot File Tree", 800);
    app.press("g");
    app.press("j"); // engine/renderer/
    await pushFrame("j · Highlight engine/renderer/", 350);
    app.press("left");
    await pushFrame("← · Collapse Folder", 650);
    app.press("right");
    await pushFrame("→ · Expand Folder", 600);
    app.press("H");
    await pushFrame("H · Hide Reviewed Files (3/4)", 850);
    app.press("j"); // alias_pool.h
    app.press("j"); // frame_graph.cpp
    await pushFrame("Space · Mark Reviewed (Shrinks Live)", 350);
    app.press(" ");
    await pushFrame("Files Shrinks to 2/4 Unreviewed", 800);
    app.press("H");
    await pushFrame("H · Show All Files", 450);

    // 2. Diff: Auto Split/Unified (Zoom), Visual Selection & Quick Copy
    app.press("f5");
    await pushFrame("F5 · Focus Diff (Syntax Highlighted)", 450);
    app.press("j");
    app.press("j");
    app.press("j");
    await pushFrame("j · Move to Changed Line", 350);
    app.press("V");
    await pushFrame("V · Start Visual Line Selection", 450);
    app.press("j");
    await pushFrame("j · Extend Selection (2 lines)", 250);
    app.press("j");
    await pushFrame("j · Extend Selection (3 lines)", 550);
    app.press("y");
    await pushFrame("y · Quick Copy (OSC 52 + pbcopy)", 800);

    // Auto Split via Zoom (>=130 cols) and manual v override
    app.press("z");
    await pushFrame("z · Zoom Diff → AUTO·SPLIT (>=130 cols)", 1000);
    app.press("v");
    await pushFrame("v · Override to UNIFIED", 650);
    app.press("v");
    await pushFrame("v · Override to SPLIT", 650);
    app.press("v");
    app.press("z");
    await pushFrame("z · Unzoom → AUTO·UNIFIED", 450);

    // 3. Multi-File Continuous Diff Stream
    app.press("C");
    await pushFrame("C · Multi-File Continuous Diff Stream", 850);
    app.press("]");
    await pushFrame("] · Next File (Sticky Header: lighting.hlsl)", 850);
    for (let i = 0; i < 4; i++) {
      app.press("j");
      await pushFrame("j · Scroll HLSL Diff", 150);
    }
    app.press("]");
    await pushFrame("] · Next File (Sticky Header: alias_pool.h)", 850);
    app.press("C");
    await pushFrame("C · Single-File Diff Mode", 450);

    // 4. Light Theme toggle (syntax colors + file tree)
    app.press("t");
    await pushFrame("t · Light Theme (Syntax + Tree)", 1100);
    app.press("t");
    await pushFrame("t · Dark Theme", 550);

    // 5. Live incremental fuzzy filter on 20,000 CLs
    app.press("f3");
    app.press("/");
    await pushFrame("/ · Live Fuzzy Filter (20,000 CLs)", 250);
    let typed = "";
    for (const ch of "shader-pipeline") {
      app.type(ch);
      typed += ch;
      for (let k = 0; k < 3; k++) app.frame.redraw();
      await pushFrame(`Filter: ${typed}`, 60);
    }
    await pushFrame("3,334 of 20,000 matches", 800);
    app.press("escape");
    await pushFrame("rip4 — Diff review", 500);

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
      "19",
      "-pix_fmt",
      "yuv420p",
      "-movflags",
      "+faststart",
      OUT_MP4,
    ]);
    console.log(`Recorded Playwright video: ${OUT_MP4}`);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
}

await main();
