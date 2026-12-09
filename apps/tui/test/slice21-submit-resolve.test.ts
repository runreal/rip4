import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterAll, beforeAll, describe, expect, test } from "vite-plus/test";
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
  for (const deadline = Date.now() + waitMs(10_000); Date.now() < deadline;) {
    app.frame.redraw();
    app.settle();
    screen = app.screen().join("\n");
    if (check(screen)) return screen;
    await delay(15);
  }
  throw new Error(`screen never showed ${what}:\n${screen}`);
}

describe("Slice 21b: submit final diff review, sync-resolve recovery, and manual 3-way merge", () => {
  test(
    "submit shows final diff review, recovers from out-of-date via sync-resolve, and completes 3-way manual merge against real p4d",
    async () => {
      const p4port = `127.0.0.1:${server.port}`;

      // Create a second workspace to introduce a conflicting edit on //depot/src/util.ts
      const otherRoot = join(server.base, "ws-conflict-other");
      await mkdir(otherRoot, { recursive: true });
      await server.p4(["client", "-i"], {
        client: "dev-conflict",
        stdin: `Client: dev-conflict\nOwner: dev\nRoot: ${otherRoot}\nView:\n\t//depot/... //dev-conflict/...\n`,
      });
      await server.p4(["sync"], { client: "dev-conflict", cwd: otherRoot });
      await server.p4(["edit", "//depot/src/util.ts"], { client: "dev-conflict", cwd: otherRoot });
      await writeFile(
        join(otherRoot, "src/util.ts"),
        "export const greet = (name: string) => `Howdy ${name}`;\n",
      );
      await server.p4(["submit", "-d", "Incoming conflicting edit from another workspace"], {
        client: "dev-conflict",
        cwd: otherRoot,
      });

      // Write a deterministic cross-platform merge tool run via P4MERGE (Node
      // rejects spawning .cmd/.bat with shell: false on Windows; process.execPath
      // works identically on macOS, Linux, and Windows).
      const mergeScript = join(server.base, "merge-tool.mjs");
      await writeFile(
        mergeScript,
        'import { writeFileSync } from "node:fs";\nwriteFileSync(process.argv.at(-1), "export const greet = (name: string) => `MERGED ${name}`;\\n");\n',
      );
      const savedEnv = {
        P4CONFIG: process.env.P4CONFIG,
        P4ENVIRO: process.env.P4ENVIRO,
        P4MERGE: process.env.P4MERGE,
      };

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
        new UiStateStore(join(server.base, "ui-state-submit21.json")),
      );
      let terminalToolCalls = 0;
      const { view, keys } = createProtoView({
        shell,
        onQuit: () => {},
        runWithTerminal: async (fn) => {
          terminalToolCalls++;
          await fn();
        },
      });
      const app = createTestApp({ view, keys, columns: 140, rows: 36 });
      const stop = shell.subscribe(() => app.frame.redraw());
      try {
        process.env.P4CONFIG = ".no-such-p4config";
        process.env.P4ENVIRO = join(server.base, "no-p4enviro");
        process.env.P4MERGE = `"${process.execPath}" "${mergeScript}"`;
        await shell.replace(shellSource(session, { port: p4port }));
        await until(app, (s) => s.includes("WIP: shout the greeting"), "initial pending CL");

        // Select the numbered pending CL ("WIP: shout the greeting") that edits //depot/src/app.ts
        const wipIndex = shell
          .getSnapshot()
          .queue.findIndex((entry) => entry.title?.includes("WIP: shout the greeting"));
        expect(wipIndex).toBeGreaterThanOrEqual(0);
        await shell.selectChange(wipIndex);
        await until(app, (s) => s.includes("//depot/src/util.ts"), "WIP CL selected");

        // Open Submit panel on the pending CL (which edits //depot/src/util.ts)
        app.press("shift+s");
        await until(
          app,
          (s) => s.includes("Submit · Change") && s.includes("Files (2/2 selected)"),
          "submit checklist",
        );

        // Press Enter to enter the final diff review step
        app.press("enter");
        await until(
          app,
          (s) =>
            s.includes("Final review") &&
            s.includes("Staged Files") &&
            s.includes("@@") &&
            s.includes("y submit now"),
          "final diff review",
        );

        // Enter must NOT submit from the final review
        app.press("enter");
        app.settle();
        expect(app.screen().join("\n")).toContain("Final review");

        // Press y to submit -> server refuses because //depot/src/util.ts is out of date
        app.press("y");
        await until(
          app,
          (s) => s.includes("out-of-date") && s.includes("s sync & resolve"),
          "out-of-date submit refusal with sync & resolve option",
        );

        // Press s to sync files needing resolve and transition into Resolve panel
        app.press("s");
        await until(
          app,
          (s) =>
            s.includes("Pending Resolves (1)") &&
            s.includes("//depot/src/util.ts") &&
            s.includes("e 3-way/manual"),
          "resolve panel after syncForResolve",
        );

        // Press e to start three-way conflict preview + manual merge
        app.press("e");
        await until(
          app,
          (s) =>
            s.includes("Three-way conflict") &&
            s.includes("1:yours") &&
            s.includes("2:theirs") &&
            s.includes("y launch merge tool"),
          "three-way inspect screen",
        );

        // Switch to theirs side with 2
        app.press("2");
        await until(app, (s) => s.includes("Howdy"), "theirs side diff");

        // Press y to invoke the merge tool -> shows post-merge result confirmation
        app.press("y");
        await until(
          app,
          (s) =>
            s.includes("Accept merge result?") &&
            s.includes("MERGED") &&
            s.includes("y accept merged result"),
          "post-merge confirm screen",
        );
        expect(terminalToolCalls).toBe(1);

        // Press y to accept merged result -> no pending resolves remain
        app.press("y");
        await until(app, (s) => s.includes("No files require resolve."), "resolved cleanly");

        // Press b to return to submit outcome, r to retry submit, Enter for final review, y to submit
        app.press("b");
        await until(app, (s) => s.includes("r retry"), "back to submit result");
        app.press("r");
        await until(
          app,
          (s) => s.includes("Files (2/2 selected)") && !s.includes("Loading…"),
          "retry submit checklist",
        );
        app.press("enter");
        await until(app, (s) => s.includes("Final review"), "final diff");
        app.press("y");
        await until(app, (s) => s.includes("✓ Submitted as changelist"), "submitted after merge");
      } finally {
        for (const [key, value] of Object.entries(savedEnv)) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
        stop();
        await shell.close();
        await session.close();
      }
    },
    waitMs(25_000),
  );
});
