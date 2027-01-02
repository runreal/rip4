#!/usr/bin/env vpx
import { getAsset, isSea } from "node:sea";
import { Worker } from "node:worker_threads";

const compiled = isSea();
const [command] = process.argv.slice(2);

if (command === "host") {
  await import("@rip4/p4-native/host");
} else if (command === "--version" || command === "version" || command === "-V") {
  const { PROG_VERSION } = await import("@rip4/p4");
  console.log(`rip4 ${PROG_VERSION}`);
} else if (command === "--help" || command === "help" || command === "-h") {
  const { USAGE } = await import("./cli.ts");
  console.log(USAGE);
} else if (command === "ai") {
  const { runAiCli } = await import("./ai-cli.ts");
  process.exitCode = await runAiCli(process.argv.slice(3));
} else {
  const [{ startup }, runtime, core, { parseCommandLine }] = await Promise.all([
    import("./startup.ts"),
    import("@rip4/p4-native"),
    import("@rip4/core"),
    import("./cli.ts"),
  ]);
  // Read the command line before anything starts, so a bad flag is a usage error
  // (status 2) rather than an uncaught exception.
  let line: import("./cli.ts").CommandLine | undefined;
  let flags: ReturnType<typeof core.connectionFlags> | undefined;
  if (command !== "doctor") {
    try {
      line = parseCommandLine(process.argv.slice(2));
      flags = core.connectionFlags(line.p4);
    } catch (error) {
      console.error(`rip4: ${(error as Error).message}`);
      process.exitCode = 2;
    }
  }
  if (compiled) {
    const workerSource = getAsset("diff-worker.js", "utf8");
    core.configureDiffWorker(() => new Worker(workerSource, { eval: true }));
  }
  const { native, requirement, cli, transport, warning, executable } = startup(
    runtime,
    process.env,
    { doctor: command === "doctor" },
  );
  if (process.exitCode === 2) {
    // Usage error, reported above.
  } else if (command === "doctor") {
    console.log(`rip4 ${process.platform}-${process.arch}
Native: ${native}
Shim requires: ${requirement ?? "unknown"}
CLI: ${cli}
Transport: ${transport}`);
    // Run one diff, so the line names the thread that really computed it.
    const probe = await core.diffEngine().patch(
      {
        oldName: "a",
        newName: "b",
        before: "a\n",
        after: "b\n",
        context: 0,
        ignoreWhitespace: false,
      },
      "selected",
    );
    console.log(`Diff: ${probe.via === "worker" ? "worker thread" : "inline (no worker started)"}`);
    const aiBackend = await core.getLibfxBackendInfo().catch(() => undefined);
    console.log(`AI (libfx): ${aiBackend?.backend ?? "unavailable"}`);
    if (transport === "unavailable") process.exitCode = 1;
  } else if (transport === "unavailable") {
    console.error(
      `${warning ?? "rip4: no Perforce transport available"}\nRun rip4 doctor for diagnostics.`,
    );
    process.exitCode = 1;
  } else if (line && flags) {
    const [{ CliTransport }, { runApp }, { createProtoView }] = await Promise.all([
      import("@rip4/p4"),
      import("tui"),
      import("./view.ts"),
    ]);
    const open: import("@rip4/core").OpenTransport =
      transport === "cli"
        ? (settings) => new CliTransport({ ...settings, executable: executable ?? "p4" })
        : (settings) => runtime.SidecarTransport.open(settings);
    const manager = new core.ConnectionManager(open, {
      ...(flags.cwd ? { cwd: flags.cwd } : {}),
      explicit: flags.explicit,
    });
    if (line.watch) manager.shell.setWatchEnabled(true);
    const bindings = await core.loadBindings().catch((error: unknown) => {
      manager.report(error);
      return {};
    });
    if (warning) manager.report(new Error(warning));
    let quitting = false;
    let activeApp: ReturnType<typeof runApp> | undefined;
    let pendingExternal:
      | { fn: () => Promise<void>; resolve: () => void; reject: (err: unknown) => void }
      | undefined;
    const runWithTerminal = (fn: () => Promise<void>): Promise<void> =>
      new Promise<void>((resolve, reject) => {
        if (quitting) {
          reject(new Error("Application is closing"));
          return;
        }
        pendingExternal = { fn, resolve, reject };
        activeApp?.stop();
      });
    const { view, keys } = createProtoView({
      shell: manager.shell,
      profiles: manager,
      bindings,
      watch: line.watch,
      runWithTerminal,
      onQuit: () => {
        if (quitting) return;
        quitting = true;
        manager.cancel();
        void manager.close().then(
          () => activeApp?.exit(0),
          (error: unknown) => {
            activeApp?.stop();
            console.error(`rip4: ${error instanceof Error ? error.message : String(error)}`);
            process.exitCode = 1;
          },
        );
      },
    });
    const redraw = () => activeApp?.redraw();
    manager.subscribe(redraw);
    manager.shell.subscribe(redraw);
    manager.shell.ai.subscribe(redraw);
    manager.notices.subscribe(redraw);
    manager.shell.operations.subscribe(redraw);
    manager.start().catch((cause) => manager.report(cause));
    let exitCode = 0;
    while (!quitting) {
      activeApp = runApp({
        view,
        keys,
        mouse: { motion: false },
        onFocusChange: (focused) => void manager.shell.setFocused(focused),
      });
      exitCode = await activeApp.done();
      if (pendingExternal) {
        const task = pendingExternal;
        pendingExternal = undefined;
        try {
          await task.fn();
          task.resolve();
        } catch (err) {
          task.reject(err);
        }
        continue;
      }
      break;
    }
    if (exitCode !== 0 && process.exitCode === undefined) {
      process.exitCode = exitCode;
    }
  }
}
