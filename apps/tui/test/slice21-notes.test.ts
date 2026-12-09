import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterAll, beforeAll, describe, expect, test } from "vite-plus/test";
import { waitMs } from "./timing.ts";
import { LabServer, seed } from "@rip4/testkit";
import { openTestHost } from "../../../packages/p4-native/test/fixture-host.ts";
import { connect, ShellController, shellSource, UiStateStore, type NoteView } from "@rip4/core";
import { createTestApp } from "tui";
import { diffRows, parseNoteScopeInput, withInlineNotes } from "../src/diff-rows.ts";
import { createProtoView } from "../src/view.ts";

let server: LabServer;
beforeAll(async () => {
  server = await LabServer.start();
  await seed(server);
}, waitMs(30_000));
afterAll(async () => {
  await server?.stop();
});

type App = ReturnType<typeof createTestApp>;
async function until(app: App, check: (screen: string) => boolean, what: string) {
  let screen = "";
  for (const deadline = Date.now() + waitMs(8000); Date.now() < deadline;) {
    app.frame.redraw();
    app.settle();
    screen = app.screen().join("\n");
    if (check(screen)) return screen;
    await delay(15);
  }
  throw new Error(`screen never showed ${what}:\n${screen}`);
}

describe("Slice 21c: review annotations parity (line anchors, inline threads, badges, edit & jump)", () => {
  test("parseNoteScopeInput parses change, file, single line, and ranges", () => {
    expect(parseNoteScopeInput("change")).toEqual({ scope: "change" });
    expect(parseNoteScopeInput("file")).toEqual({ scope: "file" });
    expect(parseNoteScopeInput("new 12")).toEqual({
      scope: "line",
      side: "new",
      start: 12,
      end: 12,
    });
    expect(parseNoteScopeInput("old 8-4")).toEqual({
      scope: "line",
      side: "old",
      start: 4,
      end: 8,
    });
    expect(() => parseNoteScopeInput("line 5")).toThrow();
    expect(() => parseNoteScopeInput("new 0")).toThrow();
  });

  test("withInlineNotes is zero-cost when empty and splices anchored threads into unified & split layouts", () => {
    const base = diffRows({
      depotFile: "//depot/src/a.ts",
      action: "edit",
      type: "text",
      oldLabel: "#1",
      newLabel: "(workspace)",
      binary: false,
      additions: 1,
      deletions: 1,
      patch: "@@ -1,2 +1,2 @@\n const a = 1;\n-const b = 2;\n+const b = 3;\n",
    });
    expect(withInlineNotes(base, [])).toBe(base);

    const notes: NoteView[] = [
      {
        id: "t1",
        kind: "concern",
        title: "//depot/src/a.ts",
        scope: "line",
        selected: true,
        available: true,
        side: "new",
        placement: { start: 2, end: 2 },
        resolved: false,
        messageCount: 2,
        messages: [
          { id: "m1", text: "Check overflow here" },
          { id: "m2", text: "Good catch, will guard" },
        ],
      },
      {
        id: "t2",
        kind: "comment",
        title: "//depot/src/a.ts",
        scope: "file",
        selected: true,
        available: true,
        resolved: false,
        messageCount: 1,
        messages: [{ id: "m3", text: "Overall file note" }],
      },
    ];

    const noted = withInlineNotes(base, notes);
    expect(noted.rows[0]!.kind).toBe("note");
    expect(noted.rows[0]!.text).toContain("Overall file note");
    const addIdx = noted.rows.findIndex((r) => r.kind === "add" && r.newLine === 2);
    expect(addIdx).toBeGreaterThan(0);
    expect(noted.rows[addIdx + 1]!.kind).toBe("note");
    expect(noted.rows[addIdx + 1]!.text).toContain("Check overflow here");
    expect(noted.rows[addIdx + 2]!.text).toContain("Good catch, will guard");

    const splitAddIdx = noted.splitRows.findIndex((r) => r.right?.line === 2);
    expect(splitAddIdx).toBeGreaterThan(0);
    expect(noted.splitRows[splitAddIdx + 1]!.kind).toBe("note");
    expect(noted.splitRows[splitAddIdx + 1]!.text).toContain("Check overflow here");
  });

  test("notes panel adds line-anchored suggestion, edits it, jumps to line, and shows inline thread & file badge against real p4d", async () => {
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
    const shell = new ShellController(new UiStateStore(join(server.base, "ui-state-notes21.json")));
    const { view, keys } = createProtoView({ shell, onQuit: () => {} });
    const app = createTestApp({ view, keys, columns: 140, rows: 36 });
    const stop = shell.subscribe(() => app.frame.redraw());
    try {
      await shell.replace(shellSource(session, { port: p4port }));
      await until(app, (s) => s.includes("WIP: shout the greeting") && s.includes("@@"), "diff");

      // Open Notes panel (b), press a to compose a line-anchored note
      app.press("b");
      await until(app, (s) => s.includes("Review Notes (0)"), "notes panel open");
      app.press("a");
      await until(app, (s) => s.includes("New note [comment]"), "add note composer");

      // Cycle kind to suggestion with Ctrl+K
      app.press("ctrl+k");
      await until(app, (s) => s.includes("New note [suggestion]"), "suggestion kind");

      // Set explicit line scope "new 3" and type multiline text in Textarea
      app.press("ctrl+e");
      app.press("ctrl+u");
      app.type("new 3");
      app.press("tab");
      app.type("First line of note");
      app.press("ctrl+s");
      await until(
        app,
        (s) => s.includes("Review Notes (1)") && s.includes("[suggestion]") && s.includes("L3"),
        "saved line-anchored note",
      );

      // Edit the note message with e
      app.press("e");
      await until(app, (s) => s.includes("Edit note message"), "edit composer");
      app.type(" — updated");
      app.press("ctrl+s");
      await until(app, (s) => s.includes("First line of note — updated"), "edited note");

      // Jump to the anchored line with Enter -> closes notes, renders inline note & file [1] badge
      app.press("enter");
      await until(
        app,
        (s) =>
          !s.includes("Review Notes (1)") &&
          s.includes("[suggestion]") &&
          s.includes("First line of note — updated") &&
          s.includes("[1]"),
        "inline note and file badge rendered in main diff view",
      );
    } finally {
      stop();
      await shell.close();
      await session.close();
    }
  });
});
