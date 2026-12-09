import { expect, test } from "vite-plus/test";
import { once } from "node:events";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { LabServer, seed } from "@rip4/testkit";
import { CliTransport, P4, type Transport } from "@rip4/p4";
import { ReviewSession, RevisionCache } from "@rip4/review";
import { ShellController, UiStateStore, ReviewMarks, launchEditor } from "../src/index.ts";

test("review navigation aborts a blocked file and does not publish its result", async () => {
  const lab = await LabServer.start();
  const shell = new ShellController(new UiStateStore(join(lab.base, "ui-state.json")));
  let reached!: () => void, release!: () => void;
  const inFlight = new Promise<void>((resolve) => {
    reached = resolve;
  });
  const continuePrint = new Promise<void>((resolve) => {
    release = resolve;
  });
  try {
    const seeded = await seed(lab);
    const workspace = { client: "dev-main", Root: lab.workspaceRoot("dev-main") };
    const cli = new CliTransport({
      port: lab.p4port,
      user: "dev",
      client: workspace.client,
      cwd: workspace.Root,
      env: lab.env(),
      executable: lab.toolchain.p4,
    });
    let stopped = false;
    const wrap = (base: Transport): Transport => ({
      kind: base.kind,
      persistent: base.persistent,
      with: (settings) => wrap(base.with(settings)),
      close: () => base.close(),
      async *run(command, args, options) {
        if (command === "print" && String(args[1]).includes("util.ts")) {
          reached();
          const signal = options!.signal!;
          await Promise.race([continuePrint, once(signal, "abort")]);
          stopped = signal.aborted;
          signal.throwIfAborted();
        }
        yield* base.run(command, args, options);
      },
    });
    const p4 = new P4(wrap(cli));
    await shell.replace({
      key: "lab",
      initial: workspace.client,
      user: "dev",
      transport: cli.kind,
      workspaces: async () => [workspace],
      queue: async () => [
        {
          source: { kind: "pending", change: seeded.pending },
          owner: "dev",
          client: workspace.client,
          title: "fixture",
          local: true,
        },
      ],
      review: (_, source, signal) =>
        ReviewSession.open(
          p4,
          source,
          { server: lab.p4port, root: workspace.Root, cache: new RevisionCache() },
          signal,
        ),
      close: () => p4.close(),
    });
    await inFlight;
    const list = shell.getSnapshot().review!.files;
    expect(shell.getSnapshot().diffs).toHaveLength(0);
    const next = list.find((file) => file.identity.path.endsWith("/shout.ts"))!;
    await shell.selectReviewFile(next.identity.key);
    release();
    expect(stopped).toBe(true);
    expect(shell.getSnapshot().diffs.map((file) => file.depotFile)).toEqual([next.identity.path]);
    expect(shell.getSnapshot().error).toBeUndefined();
  } finally {
    release?.();
    await shell.close();
    await lab.stop();
  }
}, 10_000);

test("review marks persist by exact source and editor uses separate argv without shell interpretation", async () => {
  const fixture = await LabServer.start();
  try {
    const path = join(fixture.base, "config", "reviewed.json");
    const fileKey1 = JSON.stringify(["server", 123, "bytes:ff"]);
    const fileKey2 = JSON.stringify(["server", 123, "bytes:fe"]);
    const store = new ReviewMarks(path);
    await store.toggle(fileKey1);
    await store.toggle(fileKey2);
    expect(await new ReviewMarks(path).read()).toEqual([fileKey2, fileKey1]);
    expect(await store.toggle(fileKey1)).toEqual([fileKey2]);
    if (process.platform === "win32") return; // POSIX fixture executable; production spawn is platform-neutral.
    // A known terminal editor name gets +line; the quoted directory keeps its space.
    await mkdir(join(fixture.base, "bin dir"));
    const editor = join(fixture.base, "bin dir", "vim");
    const result = join(fixture.base, "argv.txt");
    await mkdir(join(fixture.base, "workspace"));
    const filename = join(fixture.base, "workspace", "name with $(command);.txt");
    await writeFile(editor, `#!/bin/sh\nprintf '%s\\n' "$@" > '${result}'\n`, { mode: 0o700 });
    await launchEditor(filename, 17, {
      cwd: join(fixture.base, "workspace"),
      env: { ...fixture.env(), P4EDITOR: undefined, VISUAL: `"${editor}" -R` },
    });
    expect(await readFile(result, "utf8")).toBe(`-R\n+17\n${filename}\n`);
  } finally {
    await fixture.stop();
  }
});
