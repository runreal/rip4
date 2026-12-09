import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterAll, beforeAll, describe, expect, test } from "vite-plus/test";
import { waitMs } from "./timing.ts";
import { LabServer, seed, type Seeded } from "@rip4/testkit";
import { openTestHost } from "../../../packages/p4-native/test/fixture-host.ts";
import { connect, ShellController, shellSource, UiStateStore } from "@rip4/core";
import { createTestApp } from "tui";
import { createProtoView } from "../src/view.ts";

let server: LabServer;
let seeded: Seeded;

beforeAll(async () => {
  server = await LabServer.start();
  seeded = await seed(server);

  // Add several files to the pending changelist so we can test multi-file navigation,
  // continuous diff loading (A3), diff cache retention (A5), and list scrolling (F1).
  const root = server.workspaceRoot("dev-main");
  const extraFiles: string[] = [];
  for (let i = 1; i <= 8; i++) {
    const rel = `src/mod_${String(i).padStart(2, "0")}.ts`;
    const lines = [
      `export const MOD_ID = ${i};`,
      ...Array.from({ length: 20 }, (_, n) => `export const line_${n} = ${n};`),
      `export function modFn_${i}(x: number) {`,
      `  return x + ${i};`,
      `}`,
      "",
    ];
    writeFileSync(join(root, rel), lines.join("\n"));
    extraFiles.push(rel);
  }
  await server.p4(["add", "-c", String(seeded.pending), ...extraFiles], {
    cwd: root,
    client: "dev-main",
    user: "dev",
  });

  // Also submit one more changelist so Submitted History has >= 2 submitted CLs for range selection.
  const histFile = join(root, "src/history_extra.ts");
  writeFileSync(histFile, "export const historyExtra = 1;\n");
  await server.p4(["add", "src/history_extra.ts"], { cwd: root, client: "dev-main", user: "dev" });
  await server.p4(
    ["submit", "-d", "Second submitted change for range test", "src/history_extra.ts"],
    {
      cwd: root,
      client: "dev-main",
      user: "dev",
    },
  );
}, waitMs(30_000));

afterAll(async () => {
  await server?.stop();
});

type App = ReturnType<typeof createTestApp>;

async function until(
  app: App,
  check: (screen: string) => boolean,
  what: string,
  timeoutMs = waitMs(8000),
) {
  let screen = "";
  for (const deadline = Date.now() + timeoutMs; Date.now() < deadline;) {
    app.frame.redraw();
    app.settle();
    screen = app.screen().join("\n");
    if (check(screen)) return screen;
    await delay(15);
  }
  throw new Error(`screen never showed ${what}:\n${screen}`);
}

describe("G3: LabServer-backed TUI scenario integration (A1, A2, A3, A4, A5, F1)", () => {
  test(
    "real ShellController + LabServer covers focus retention, raw punctuation input, continuous stream, cache retention, and history ranges",
    async () => {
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
      const shell = new ShellController(
        new UiStateStore(join(server.base, "ui-state-scenario.json")),
      );
      const { view, keys } = createProtoView({ shell, onQuit: () => {} });
      const app = createTestApp({ view, keys, columns: 150, rows: 34 });
      const stop = shell.subscribe(() => app.frame.redraw());

      const loaded = () => {
        const s = shell.getSnapshot();
        return !s.reviewLoading && !!s.reviewFile && !!s.reviewDiffs[s.reviewFile];
      };

      try {
        await shell.replace(shellSource(session, { port: p4port }));
        await until(app, (text) => text.includes("WIP: shout the greeting"), "the queue");

        // Select the WIP pending changelist (which now has 10 files)
        app.press("2");
        for (let step = 0; step < 6; step++) {
          if (shell.getSnapshot().selected?.includes(String(seeded.pending))) break;
          app.press("down");
          await delay(20);
        }
        await until(
          app,
          () => loaded() && (shell.getSnapshot().review?.files.length ?? 0) >= 10,
          "pending changelist loaded",
        );

        // A4: Changes pane does not enter range selection
        app.press("2");
        app.press("shift+v");
        app.press("j");
        expect(app.screen().join("\n")).not.toContain("[RANGE");
        expect(app.screen().join("\n")).not.toContain("CL RANGE");
        // Return to the WIP changelist
        for (let step = 0; step < 6; step++) {
          if (shell.getSnapshot().selected?.includes(String(seeded.pending))) break;
          app.press("up");
          await delay(20);
        }
        await until(
          app,
          () => loaded() && (shell.getSnapshot().review?.files.length ?? 0) >= 10,
          "WIP changelist re-selected",
        );

        // F1: Scrolling down in Files list keeps the highlighted file visible on screen
        app.press("3");
        for (let i = 0; i < 8; i++) app.press("down");
        await until(app, () => loaded(), "scrolled file loaded");
        const activeAfterScroll = shell.getSnapshot().reviewFile!;
        const activeBasename = activeAfterScroll.split("/").at(-1)!;
        expect(app.screen().join("\n")).toContain(activeBasename);

        // Go back to top file
        app.press("g");
        await until(app, () => loaded(), "top file loaded");

        // A1 + A5 + A2 (raw input): Focus diff pane, step files with raw `]` / `[`,
        // verify focus stays on `diff/content` AND previously loaded diffs stay cached!
        app.press("4");
        expect(app.focused()).toBe("diff/content");
        const firstFile = shell.getSnapshot().reviewFile!;
        expect(shell.getSnapshot().reviewDiffs[firstFile]).toBeDefined();

        // Raw terminal byte `]` steps to next file
        app.input("]");
        await until(
          app,
          () => loaded() && shell.getSnapshot().reviewFile !== firstFile,
          "next file via raw ]",
        );
        const secondFile = shell.getSnapshot().reviewFile!;
        expect(secondFile).not.toBe(firstFile);
        expect(app.focused()).toBe("diff/content");
        // A5: firstFile's diff and count were NOT wiped by moving to secondFile
        expect(shell.getSnapshot().reviewDiffs[firstFile]).toBeDefined();
        expect(shell.getSnapshot().reviewCounts[firstFile]).toBeDefined();

        // Raw terminal byte `[` returns to firstFile immediately from cache
        app.input("[");
        await until(
          app,
          () => loaded() && shell.getSnapshot().reviewFile === firstFile,
          "previous file via raw [",
        );
        expect(app.focused()).toBe("diff/content");

        // A2: Raw terminal byte `+` expands diff context and A1 keeps focus on diff/content
        // Pick util.ts (which is an edited file with context lines)
        const utilFile = shell
          .getSnapshot()
          .review!.files.find((f) => f.identity.key.endsWith("src/util.ts"))!;
        await shell.selectReviewFile(utilFile.identity.key);
        await until(
          app,
          () => loaded() && shell.getSnapshot().reviewFile === utilFile.identity.key,
          "util.ts loaded",
        );
        app.press("4");
        expect(app.focused()).toBe("diff/content");
        const beforeExpand = shell.getSnapshot().reviewDiffs[utilFile.identity.key];
        app.input("+");
        await until(
          app,
          () => loaded() && shell.getSnapshot().reviewDiffs[utilFile.identity.key] !== beforeExpand,
          "expanded diff via raw +",
        );
        expect(app.focused()).toBe("diff/content");

        // A2: Raw terminal byte `?` opens help and Esc closes it
        app.input("?");
        await until(app, (screen) => screen.includes("Key guide"), "help dialog via raw ?");
        app.press("escape");
        await until(app, (screen) => !screen.includes("Key guide"), "help dialog closed");

        // A2: Raw terminal byte `=` opens revisions panel and Esc closes it
        app.input("=");
        await until(app, (screen) => screen.includes("Revisions"), "revisions panel via raw =");
        app.press("escape");
        await until(app, (screen) => !screen.includes("Revisions"), "revisions panel closed");

        // A3: Continuous diff (`C`) loads nearby files via showReviewFiles, updates reviewFile
        // as cursor moves across sections, and supports `/` search + match highlight.
        app.press("4");
        app.press("C");
        await until(
          app,
          (screen) =>
            screen.includes("Continuous Diff") &&
            Object.keys(shell.getSnapshot().reviewDiffs).length >= 5,
          "continuous diff loads nearby files",
          waitMs(10_000),
        );
        expect(app.screen().join("\n")).not.toContain("Diff not loaded yet");

        // Move to another section via raw `]` and verify reviewFile tracks the active section
        const beforeSectionKey = shell.getSnapshot().reviewFile;
        app.input("]");
        await until(
          app,
          () => shell.getSnapshot().reviewFile !== beforeSectionKey,
          "continuous ] updates reviewFile",
        );
        const movedSectionKey = shell.getSnapshot().reviewFile!;

        // Space marks the active section's file reviewed
        app.press(" ");
        await until(
          app,
          () => shell.getSnapshot().reviewed.includes(shell.reviewMarkKey(movedSectionKey)),
          "Space toggles reviewed on active continuous section",
        );

        // `/` search in continuous mode finds a match and highlights it. Search covers the
        // loaded diffs, so wait for the file it targets (the 6th; the wait above needs 5).
        await until(
          app,
          () =>
            Object.keys(shell.getSnapshot().reviewDiffs).some((key) => key.endsWith("/mod_05.ts")),
          "continuous diff loads mod_05.ts",
          waitMs(10_000),
        );
        app.input("/");
        await until(app, (screen) => screen.includes("Find in the current file"), "search modal");
        app.type("modFn_5");
        app.press("enter");
        await until(
          app,
          (screen) => screen.includes("Match 1/") && screen.includes("modFn_5"),
          "continuous search jumps to match",
        );

        // Turn continuous mode off
        app.press("C");
        await until(app, (screen) => !screen.includes("Continuous Diff"), "continuous off");

        // A4: Submitted History (`h`) selects a multi-CL range and opens a real `@from,@to` review
        app.press("h");
        await until(
          app,
          (screen) => screen.includes("Submitted history") && screen.includes("Second submitted"),
          "submitted history loaded",
        );
        app.press("shift+down");
        expect(app.screen().join("\n")).toMatch(/Range @\d+,@\d+ \(2 CLs\)/);
        app.press("enter");
        await until(
          app,
          () => shell.getSnapshot().review?.source.kind === "range" && loaded(),
          "real @from,@to range review loaded",
        );
        expect(shell.getSnapshot().review?.source.kind).toBe("range");
      } finally {
        stop();
        await shell.close();
      }
    },
    waitMs(30_000),
  );
});
