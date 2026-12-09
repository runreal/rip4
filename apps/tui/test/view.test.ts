import { setTimeout as delay } from "node:timers/promises";
import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import { waitMs } from "./timing.ts";
import { join } from "node:path";
import { LabServer, seed, type Seeded } from "@rip4/testkit";
import { openTestHost } from "../../../packages/p4-native/test/fixture-host.ts";
import {
  connect,
  ConnectionManager,
  ProfileStore,
  ShellController,
  shellSource,
  UiStateStore,
} from "@rip4/core";
import { createTestApp } from "tui";
import { createProtoView } from "../src/view.ts";

let server: LabServer;
let seeded: Seeded;
beforeAll(async () => {
  server = await LabServer.start();
  seeded = await seed(server);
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
  "the prototype browses workspaces, changes, files and a diff from a lab p4d",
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
    const shell = new ShellController(new UiStateStore(join(server.base, "ui-state-proto.json")));
    let quit = 0;
    const { view, keys } = createProtoView({ shell, onQuit: () => quit++ });
    const app = createTestApp({ view, keys, columns: 140, rows: 32 });
    const stop = shell.subscribe(() => app.frame.redraw());
    try {
      await shell.replace(shellSource(session, { port: p4port }));
      let screen = await until(
        app,
        (text) => text.includes("WIP: shout the greeting"),
        "the queue",
      );
      expect(screen).toContain("dev-main");
      expect(screen).toContain(String(seeded.pending));

      // Focus starts on the workspaces; Tab moves to the changes table.
      app.press("tab");
      expect(app.focused()?.startsWith("changes/")).toBe(true);
      // Move down until the WIP change is highlighted: its files load.
      for (let step = 0; step < 6; step++) {
        if (shell.getSnapshot().selected?.includes(String(seeded.pending))) break;
        app.press("down");
        await delay(20);
      }
      screen = await until(app, (text) => text.includes("src/shout.ts"), "the change's files");
      expect(screen).toContain("src/util.ts");

      // The first file's diff draws with its added line.
      screen = await until(app, (text) => /\+\s*export const/.test(text), "a diff line");

      // Files list: pick util.ts, see its edit as a deletion and an addition.
      app.press("tab");
      expect(app.focused()?.startsWith("files/")).toBe(true);
      for (let step = 0; step < 3 && !shell.getSnapshot().reviewFile?.includes("util.ts"); step++) {
        app.press("down");
        await delay(20);
      }
      screen = await until(
        app,
        (text) => text.includes("HELLO ${name.toUpperCase()}"),
        "util.ts diff",
      );
      expect(screen).toMatch(/-\s*export const greet/);
      if (process.env.PROTO_SCREEN) console.log(screen);

      app.press("tab");
      expect(app.focused()?.startsWith("diff/")).toBe(true);

      app.press("/");
      app.type("toUpperCase");
      app.press("enter");
      const hit = app.find("toUpperCase");
      expect(hit).not.toBeNull();
      expect(app.cell(hit!.x, hit!.y).bold).toBe(true);

      app.resize(55, 14);
      app.press("f5");
      expect(app.screen().join("\n")).toContain("+export const");
      app.press("right");
      expect(app.screen().join("\n")).toContain("HELLO");
      app.press("f3");
      expect(app.screen().join("\n")).toContain("WIP:");
      app.resize(140, 32);

      // Workspaces: Up then Enter switches to dev-feature at once.
      app.press("f2");
      expect(app.focused()?.startsWith("workspaces/")).toBe(true);
      app.press("up");
      app.press("enter");
      for (const deadline = Date.now() + waitMs(5000); Date.now() < deadline;) {
        if (shell.getSnapshot().client === "dev-feature") break;
        await delay(20);
      }
      expect(shell.getSnapshot().client).toBe("dev-feature");
      screen = await until(app, (text) => /● dev-feature/.test(text), "dev-feature marked");

      app.press("ctrl+p");
      app.type("submitted history");
      app.press("enter");
      await until(
        app,
        (text) => text.includes("submitted history") || text.includes("Submitted history"),
        "the history dialog",
      );
      await until(app, () => app.focused().startsWith("submitted-changes/"), "submitted changes");
      app.press("enter");
      await until(app, (text) => text.includes("(submitted)"), "the submitted review");

      // Opening the submitted change can bind back to its originating workspace.
      await shell.switchWorkspace("dev-feature");
      await until(app, (text) => /● dev-feature/.test(text), "the sync workspace");
      app.press("ctrl+s");
      app.press("enter");
      await until(app, (text) => text.includes("y apply"), "the sync preview");
      app.press("enter");
      expect(shell.getSnapshot().syncReport).toBeUndefined();
      expect(app.screen().join("\n")).toContain("y apply");
      app.resize(45, 8);
      app.press("y");
      expect(shell.getSnapshot().syncReport).toBeUndefined();
      app.resize(140, 32);
      app.press("y");
      await until(app, (text) => text.includes("Updated 1 files"), "the sync result");
      expect(shell.getSnapshot().syncReport?.updated).toBe(1);
      app.press("escape");

      app.press("q");
      expect(quit).toBe(1);
    } finally {
      stop();
      await shell.close();
    }
  },
  waitMs(30_000),
);

test("TLS approval requires room to display the complete fingerprint", () => {
  const fingerprint = "71:2F:4C:7E:AB:17:22:78:F0:8D:7C:6D:1F:AA:55:11:92:52:FB:D7";
  const answers: (string | undefined)[] = [];
  const connection = {
    getSnapshot: () => ({
      rows: [],
      current: undefined,
      session: undefined,
      statuses: {},
      connecting: true,
      error: undefined,
      failure: undefined,
      challenge,
    }),
  };
  const challenge = {
    kind: "trust" as const,
    text: `Verify the fingerprint for ssl:127.0.0.1:1666 with your administrator:\n${fingerprint}`,
    answer: (value?: string) => {
      answers.push(value);
    },
  };
  const shell = new ShellController(new UiStateStore(join(server.base, "ui-state-trust.json")));
  const { view, keys } = createProtoView({ shell, connection, onQuit: () => {} });
  const app = createTestApp({ view, keys, columns: 40, rows: 6 });
  expect(app.screen().join("\n")).toContain("Resize terminal");
  app.press("down");
  app.press("enter");
  expect(answers).toEqual([]);
  app.resize(80, 24);
  expect(app.screen().join("\n")).toContain(fingerprint);
  app.press("enter");
  expect(answers).toEqual([undefined]);
  app.press("down");
  app.press("enter");
  expect(answers).toEqual([undefined, "yes"]);
});

test("sign-in masks text and honors editing keys", () => {
  let answer: string | undefined;
  const shell = new ShellController(new UiStateStore(join(server.base, "ui-state-secret.json")));
  const { view, keys } = createProtoView({
    shell,
    onQuit: () => {},
    connection: {
      getSnapshot: () => state,
    },
  });
  const state = {
    rows: [],
    current: undefined,
    session: undefined,
    statuses: {},
    connecting: true,
    error: undefined,
    failure: undefined,
    challenge: {
      kind: "secret" as const,
      text: "Enter password",
      answer: (value?: string) => {
        answer = value;
      },
    },
  };
  const app = createTestApp({ view, keys, columns: 80, rows: 24 });
  app.type("ac");
  app.press("left");
  app.type("b");
  expect(app.screen().join("\n")).toContain("•••");
  expect(app.screen().join("\n")).not.toContain("abc");
  app.press("enter");
  expect(answer).toBe("abc");
});

test("a new profile can connect without Perforce command-line settings", async () => {
  const manager = new ConnectionManager(openTestHost, {
    env: { ...server.env(), P4PORT: "", P4USER: "", P4CLIENT: "" },
    store: new ProfileStore(join(server.base, "prototype-connections.json")),
    shell: new ShellController(new UiStateStore(join(server.base, "ui-state-profiles.json"))),
  });
  const { view, keys } = createProtoView({
    shell: manager.shell,
    profiles: manager,
    onQuit: () => {},
  });
  const app = createTestApp({ view, keys, columns: 100, rows: 24 });
  try {
    await manager.discover();
    app.press("ctrl+n");
    expect(app.screen().join("\n")).toContain("Add connection");
    app.type("Lab");
    app.press("tab");
    app.type(server.p4port);
    app.press("tab");
    app.type("dev");
    app.press("tab");
    app.type("dev-main");
    app.press("enter");
    await until(app, (screen) => screen.includes(`Lab  dev@${server.p4port}`), "the saved profile");
    app.press("enter");
    await until(app, (screen) => screen.includes("WIP: shout"), "the connected queue");
    expect(manager.getSnapshot().session?.connectionSettings.client).toBe("dev-main");
  } finally {
    await manager.close();
  }
});
