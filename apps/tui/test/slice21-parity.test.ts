import { setTimeout as delay } from "node:timers/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vite-plus/test";
import { waitMs } from "./timing.ts";
import { LabServer, seed } from "@rip4/testkit";
import { openTestHost } from "../../../packages/p4-native/test/fixture-host.ts";
import {
  connect,
  ShellController,
  shellSource,
  UiStateStore,
  type ConnectionManager,
  type ConnectionState,
} from "@rip4/core";
import { createTestApp } from "tui";
import { systemClipboardCommands } from "../src/clipboard.ts";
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

describe("Slice 21a: workspace editor, external editor launch, MFA, and clipboard fallbacks", () => {
  test("systemClipboardCommands resolves platform and Wayland/X11 priorities", () => {
    expect(systemClipboardCommands("darwin", {})).toEqual([{ executable: "pbcopy", args: [] }]);
    expect(systemClipboardCommands("win32", {})).toEqual([{ executable: "clip", args: [] }]);
    expect(systemClipboardCommands("linux", {}).map((c) => c.executable)).toEqual([
      "xclip",
      "xsel",
      "wl-copy",
    ]);
    expect(
      systemClipboardCommands("linux", { WAYLAND_DISPLAY: "wayland-0" }).map((c) => c.executable),
    ).toEqual(["wl-copy", "xclip", "xsel"]);
  });

  test("workspace editor edits description and view with impact confirmation against real p4d", async () => {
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
    const shell = new ShellController(new UiStateStore(join(server.base, "ui-state-ws-edit.json")));
    const { view, keys } = createProtoView({ shell, onQuit: () => {} });
    const app = createTestApp({ view, keys, columns: 140, rows: 36 });
    const stop = shell.subscribe(() => app.frame.redraw());
    try {
      await shell.replace(shellSource(session, { port: p4port }));
      await until(app, (s) => s.includes("WIP: shout the greeting"), "initial queue");

      // Press e to open the workspace editor for the active workspace
      app.press("e");
      await until(
        app,
        (s) => s.includes("Edit workspace: dev-main") && s.includes("View mappings"),
        "workspace edit form loaded",
      );

      // Tab through Root -> Description -> Options -> LineEnd -> Stream -> View mappings
      app.press("tab"); // Description
      app.type(" edited");
      app.press("tab"); // Options
      app.press("tab"); // LineEnd
      app.press("tab"); // Stream
      app.press("tab"); // View mappings
      app.press("enter"); // newline in Textarea
      app.type("-//depot/ignore/... //dev-main/ignore/...");

      // Ctrl+S previews impact when mappings change
      app.press("ctrl+s");
      await until(
        app,
        (s) =>
          s.includes("Confirm workspace edit") &&
          s.includes("Added mappings:") &&
          s.includes("y apply edit"),
        "mapping impact confirmation",
      );

      // Enter must NOT confirm a destructive/mapping preview
      app.press("enter");
      app.settle();
      expect(app.screen().join("\n")).toContain("Confirm workspace edit");

      // y applies the edit
      app.press("y");
      await until(app, (s) => s.includes("Updated workspace dev-main"), "workspace updated");

      const updated = await shell.workspaceService!.details("dev-main");
      expect(updated.fields.Description).toContain("edited");
      expect(updated.view.some((line) => line.includes("-//depot/ignore/..."))).toBe(true);
    } finally {
      stop();
      await shell.close();
      await session.close();
    }
  });

  test("pressing o in review opens the mapped local workspace file at the diff cursor line", async () => {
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
    const opened: { path: string; line: number; cwd?: string }[] = [];
    const shell = new ShellController(new UiStateStore(join(server.base, "ui-state-editor.json")));
    const { view, keys } = createProtoView({
      shell,
      onQuit: () => {},
      onOpenEditor: async (path, line, cwd) => {
        opened.push({ path, line, ...(cwd ? { cwd } : {}) });
      },
    });
    const app = createTestApp({ view, keys, columns: 140, rows: 36 });
    const stop = shell.subscribe(() => app.frame.redraw());
    try {
      await shell.replace(shellSource(session, { port: p4port }));
      await until(app, (s) => s.includes("WIP: shout the greeting") && s.includes("@@"), "diff");

      app.press("o");
      await until(app, (s) => s.includes("Opened "), "editor opened toast");
      expect(opened).toHaveLength(1);
      expect(opened[0]!.path).toContain(server.workspaceRoot("dev-main"));
      expect(opened[0]!.line).toBeGreaterThanOrEqual(1);
    } finally {
      stop();
      await shell.close();
      await session.close();
    }
  });

  test("pressing m in connections triggers ConnectionManager.mfa()", async () => {
    const shell = new ShellController(new UiStateStore(join(server.base, "ui-state-mfa.json")));
    let mfaCalls = 0;
    const state: ConnectionState = {
      rows: [
        {
          id: "p1",
          name: "Corp",
          port: "ssl:p4.example:1666",
          user: "alice",
          discovered: false,
        },
      ],
      statuses: { p1: "signed out" },
      current: "p1",
      connecting: false,
      session: {
        status: "signed-out",
        connectionSettings: { port: "ssl:p4.example:1666", user: "alice" },
      },
    } as unknown as ConnectionState;
    const profiles = {
      getSnapshot: () => state,
      subscribe: () => () => {},
      notices: { getSnapshot: () => [], subscribe: () => () => {}, acknowledge: () => {} },
      mfa: async () => {
        mfaCalls++;
        return true;
      },
      logout: async () => {},
      open: async () => undefined,
      save: async () => state.rows[0]!,
      remove: async () => {},
      cancel: () => {},
    } as unknown as ConnectionManager;
    const { view, keys } = createProtoView({ shell, profiles, onQuit: () => {} });
    const app = createTestApp({ view, keys, columns: 140, rows: 36 });
    app.settle();
    expect(app.screen().join("\n")).toContain("m MFA");
    app.press("m");
    await delay(20);
    expect(mfaCalls).toBe(1);
    await shell.close();
  });
});
