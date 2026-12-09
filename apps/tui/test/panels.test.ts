import { setTimeout as delay } from "node:timers/promises";
import { join } from "node:path";
import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import { waitMs } from "./timing.ts";
import { LabServer, seed } from "@rip4/testkit";
import { openTestHost } from "../../../packages/p4-native/test/fixture-host.ts";
import { connect, ShellController, shellSource, UiStateStore } from "@rip4/core";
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
  for (const deadline = Date.now() + waitMs(5000); Date.now() < deadline;) {
    app.frame.redraw();
    app.settle();
    screen = app.screen().join("\n");
    if (check(screen)) return screen;
    await delay(10);
  }
  throw new Error(`screen never showed ${what}:\n${screen}`);
}

test(
  "full P4 client panels: changelists, files, submit, switcher, notes, split diff, theme",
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
    const shell = new ShellController(new UiStateStore(join(server.base, "ui-state-panels.json")));
    const { view, keys } = createProtoView({ shell, onQuit: () => {} });
    const app = createTestApp({ view, keys, columns: 140, rows: 36 });
    const stop = shell.subscribe(() => app.frame.redraw());
    try {
      await shell.replace(shellSource(session, { port: p4port }));
      await until(app, (s) => s.includes("WIP: shout the greeting"), "initial queue");

      // Toggle theme dark <-> light
      expect(shell.getSnapshot().theme).toBe("dark");
      app.press("t");
      expect(shell.getSnapshot().theme).toBe("light");
      app.press("t");
      expect(shell.getSnapshot().theme).toBe("dark");

      // Toggle split diff and zoom
      app.press("v");
      expect(app.screen().join("\n")).toContain("[SPLIT]");
      app.press("z");
      expect(app.screen().join("\n")).toContain("ZOOM");
      app.press("z");
      app.press("v");

      // Changelists manager (p): load pending CLs, switch scope, create a new CL
      app.press("p");
      await until(app, (s) => s.includes("Changelists · Workspace"), "changelists panel");
      app.press("tab");
      await until(app, (s) => s.includes("Changelists · My Clients"), "my clients scope");
      app.press("tab");
      app.press("tab"); // back to Workspace
      app.press("n");
      await until(app, (s) => s.includes("New changelist description:"), "new CL prompt");
      app.type("TUI created changelist");
      app.press("enter");
      await until(
        app,
        (s) => s.includes("Created change") && s.includes("TUI created changelist"),
        "created CL in list",
      );
      app.press("escape");

      // Files browser (f) & local scan (Shift+F)
      app.press("f");
      await until(app, (s) => s.includes("Files · Workspace"), "files panel");
      app.press("tab");
      await until(app, (s) => s.includes("Files · Depot"), "depot view");
      app.press("escape");

      app.press("shift+f");
      await until(app, (s) => s.includes("Local Changes (reconcile)"), "local scan panel");
      app.press("escape");

      // Fuzzy workspace switcher (w)
      app.press("w");
      await until(app, (s) => s.includes("Switch workspace"), "workspace switcher");
      app.type("feature");
      app.press("enter");
      await until(app, (s) => /● dev-feature/.test(s), "switched to dev-feature");

      // Switch back to dev-main with w + Enter (MRU order!)
      app.press("w");
      await until(app, (s) => s.includes("Switch workspace"), "workspace switcher MRU");
      app.press("enter");
      await until(
        app,
        (s) => /● dev-main/.test(s) && s.includes("# Sample"),
        "switched back to dev-main",
      );

      // Review notes (b): add a note and export markdown
      app.press("b");
      await until(app, (s) => s.includes("Review Notes"), "notes panel");
      app.press("a");
      await until(app, (s) => s.includes("New note [comment]"), "note composer");
      app.press("tab");
      app.type("Looks clean and fast!");
      app.press("ctrl+s");
      await until(app, (s) => s.includes("Looks clean and fast!"), "saved note");
      app.press("m");
      await until(app, (s) => s.includes("Esc back to notes"), "markdown export");
      app.press("escape");
      app.press("escape");

      // Submit panel (Shift+S)
      app.press("shift+s");
      await until(app, (s) => s.includes("Submit · Change"), "submit panel");
      app.press("escape");

      // Resolve panel (Shift+R)
      app.press("shift+r");
      await until(app, (s) => s.includes("Resolve · Change"), "resolve panel");
      app.press("escape");
    } finally {
      stop();
      await shell.close();
    }
  },
  waitMs(30_000),
);
