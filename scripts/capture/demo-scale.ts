#!/usr/bin/env vpx
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  changeKey,
  ShellController,
  UiStateStore,
  type ReviewFile,
  type ShellDiff,
  type ShellSnapshot,
  type Workspace,
} from "@rip4/core";
import { runApp } from "tui";
import { createProtoView } from "../../apps/tui/src/view.ts";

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

const tmpDir = mkdtempSync(join(tmpdir(), "rip4-demo-"));
const realShell = new ShellController(new UiStateStore(join(tmpDir, "ui.json")));
let snap = buildDemoSnapshot();
let redraw = () => {};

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
      redraw();
    }
  },
  selectReviewFile: async (key: string) => {
    snap = { ...snap, reviewFile: key };
    redraw();
  },
  toggleReviewed: async (key: string) => {
    const set = new Set(snap.reviewed);
    if (set.has(key)) set.delete(key);
    else set.add(key);
    snap = { ...snap, reviewed: [...set] };
    redraw();
  },
  switchWorkspace: async (client: string) => {
    snap = { ...snap, client };
    redraw();
  },
  setTheme: (theme: "dark" | "light") => {
    snap = { ...snap, theme };
    redraw();
  },
  operations: realShell.operations,
}) as ShellController;

const { view, keys } = createProtoView({
  shell: mockShell,
  onQuit: () => {
    rmSync(tmpDir, { recursive: true, force: true });
    app.exit(0);
  },
});

const app = runApp({ view, keys, mouse: true });
redraw = () => app.redraw();
