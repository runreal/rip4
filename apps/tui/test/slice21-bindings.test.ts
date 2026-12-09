import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterAll, beforeAll, describe, expect, test } from "vite-plus/test";
import { waitMs } from "./timing.ts";
import { LabServer, seed } from "@rip4/testkit";
import { openTestHost } from "../../../packages/p4-native/test/fixture-host.ts";
import {
  connect,
  ShellController,
  shellSource,
  UiStateStore,
  type BindingOverrides,
} from "@rip4/core";
import { createTestApp } from "tui";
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

describe("Slice 21d: command catalogue & keys.json overrides across chrome, main view, and panels", () => {
  test("custom keys.json overrides rebind palette, changelists panel actions, workspace edit, and notes panel actions", async () => {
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
    const bindings: BindingOverrides = {
      palette: ["ctrl+k"],
      "changelists.new": ["shift+n"],
      "workspaces.new": ["shift+a"],
      "notes.add": ["shift+a"],
    };
    const shell = new ShellController(
      new UiStateStore(join(server.base, "ui-state-bindings.json")),
    );
    const { view, keys } = createProtoView({ shell, bindings, onQuit: () => {} });
    const app = createTestApp({ view, keys, columns: 140, rows: 36 });
    const stop = shell.subscribe(() => app.frame.redraw());
    try {
      await shell.replace(shellSource(session, { port: p4port }));
      await until(app, (s) => s.includes("WIP: shout the greeting"), "initial queue");

      // Rebound palette opens on Ctrl+K (and no longer opens on Ctrl+P)
      app.press("ctrl+p");
      app.settle();
      expect(app.screen().join("\n")).not.toContain("Command palette");
      app.press("ctrl+k");
      await until(app, (s) => s.includes("Command palette"), "rebound palette");
      app.press("escape");

      // Rebound changelists.new works inside the Changelists panel
      app.press("p");
      await until(app, (s) => s.includes("Changelists · Workspace"), "changelists panel");
      app.press("n"); // old default should not open prompt
      app.settle();
      expect(app.screen().join("\n")).not.toContain("New changelist description:");
      app.press("shift+n");
      await until(app, (s) => s.includes("New changelist description:"), "rebound changelists.new");
      app.press("escape");
      app.press("escape");

      // Rebound workspaces.new works inside the Workspaces manager
      app.press("m");
      await until(app, (s) => s.includes("Client Workspaces"), "workspace manager");
      app.press("shift+a");
      await until(app, (s) => s.includes("Create workspace"), "rebound workspaces.new");
      app.press("escape");
      app.press("escape");

      // Rebound notes.add works inside the Notes panel
      app.press("b");
      await until(app, (s) => s.includes("Review Notes"), "notes panel");
      app.press("shift+a");
      await until(app, (s) => s.includes("New note [comment]"), "rebound notes.add");
      app.press("escape");
      app.press("escape");
    } finally {
      stop();
      await shell.close();
      await session.close();
    }
  });
});
