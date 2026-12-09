import { spawn } from "node:child_process";
import { expect, test } from "vite-plus/test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CliTransport, P4, type ConnectionSettings } from "@rip4/p4";
import { LabServer, seed } from "@rip4/testkit";
import { openTestHost } from "../../p4-native/test/fixture-host.ts";
import {
  LocalReviewProvider,
  ShellController,
  UiStateStore,
  changeIsPending,
  connect,
  exportReviewNotes,
  resolveSettings,
  shellSource,
} from "../src/index.ts";
import { providerConformance } from "./provider-conformance.ts";

test("local annotations pass reusable provider conformance across independent instances", async () => {
  const temp = await mkdtemp(join(tmpdir(), "rip4-annotation-"));
  try {
    const path = join(temp, "annotations.json");
    await providerConformance(() => new LocalReviewProvider(path), {
      votes: false,
      shared: false,
      threadState: true,
    });
    const threads = new LocalReviewProvider(path);
    await threads.write("a", "1", {
      action: "add",
      kind: "suggestion",
      anchor: { kind: "file", file: "raw" },
      title: "//depot/[path]",
      text: "[not a link](https://invalid.example)\n# not a heading",
    });
    const rows = await threads.threads("a", "1");
    expect(exportReviewNotes(rows, "text")).toContain("//depot/[path] · suggestion");
    const md = exportReviewNotes(rows, "markdown");
    expect(md).toContain("\\[not a link\\]\\(");
    expect(md).toContain("\n\\# not a heading");
    await writeFile(path, '{"version":42,"reviews":[]}');
    await expect(
      threads.write("a", "1", {
        action: "add",
        kind: "comment",
        anchor: { kind: "change" },
        title: "",
        text: "do not replace",
      }),
    ).rejects.toThrow("version");
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

for (const native of [false, true])
  test(`${native ? "Native" : "CLI"}: notes on deleted and submitted changes are pruned, others kept`, async () => {
    const lab = await LabServer.start();
    const temp = await mkdtemp(join(tmpdir(), "rip4-annotation-prune-"));
    let p4: P4 | undefined;
    try {
      await seed(lab);
      const opt = { cwd: lab.workspaceRoot("dev-main"), client: "dev-main", user: "dev" };
      const cfg = { ...opt, port: lab.p4port, env: lab.env() };
      p4 = new P4(
        native ? openTestHost(cfg) : new CliTransport({ ...cfg, executable: lab.toolchain.p4 }),
        { strict: true },
      );
      const kept = await p4.createChange("kept");
      const deleted = await p4.createChange("deleted");
      const submitted = await p4.createChange("submitted and renumbered");
      await p4.createChange("later change forces a renumber");
      const file = join(opt.cwd, "prune.txt");
      await writeFile(file, "prune\n");
      await lab.p4(["add", "-c", String(submitted), file], opt);
      const output = (await lab.p4(["submit", "-c", String(submitted)], opt)).stdout;
      const renumbered = Number(/Change \d+ renamed change (\d+)/.exec(output)?.[1]);
      expect(renumbered).toBeGreaterThan(submitted);
      await lab.p4(["change", "-d", String(deleted)], opt);
      // Observed on p4d 2026.1/3141402: a missing change is EV_EMPTY, not an exception for callers.
      expect(await changeIsPending(p4, deleted)).toBe(false);
      expect(await changeIsPending(p4, submitted)).toBe(false);
      expect(await changeIsPending(p4, renumbered)).toBe(false);
      expect(await changeIsPending(p4, kept)).toBe(true);

      const path = join(temp, "annotations.json");
      const provider = new LocalReviewProvider(path);
      const keys = {
        kept: JSON.stringify(["pending", kept, "dev-main"]),
        shelf: JSON.stringify(["shelved", kept, null]),
        deleted: JSON.stringify(["shelved", deleted, null]),
        submitted: JSON.stringify(["pending", submitted, "dev-main"]),
        history: JSON.stringify(["submitted", renumbered, null]),
        revisions: JSON.stringify(["revisions", "k", 1, 2]),
        default: JSON.stringify(["pending", "default", "dev-main"]),
      };
      const note = (text: string) =>
        ({ action: "add", kind: "comment", anchor: { kind: "change" }, title: "", text }) as const;
      for (const key of Object.values(keys)) await provider.write("a", key, note(key));
      await provider.write("b", keys.deleted, note("other server"));

      // A failed check keeps every note.
      await expect(
        provider.prune("a", async () => {
          throw new Error("offline");
        }),
      ).rejects.toThrow("offline");
      expect(await provider.list("a")).toHaveLength(7);

      const removed = await provider.prune("a", (change) => changeIsPending(p4!, change));
      expect(removed.toSorted()).toEqual([keys.deleted, keys.submitted].toSorted());
      expect((await new LocalReviewProvider(path).list("a")).toSorted()).toEqual(
        [keys.kept, keys.shelf, keys.history, keys.revisions, keys.default].toSorted(),
      );
      expect(await provider.list("b")).toEqual([keys.deleted]);
      expect(await provider.prune("a", (change) => changeIsPending(p4!, change))).toEqual([]);
    } finally {
      await p4?.transport.close();
      await lab.stop();
      await rm(temp, { recursive: true, force: true });
    }
  }, 30_000);

test("the shell prunes the connection's notes on changes that are gone once it connects", async () => {
  const lab = await LabServer.start();
  try {
    await seed(lab);
    const { settings } = await resolveSettings({ cwd: lab.base, env: lab.env() });
    const open = (options: ConnectionSettings) =>
      new CliTransport({ ...options, executable: lab.toolchain.p4 });
    const session = await connect(
      open,
      settings,
      { trust: () => true, prompt: () => "" },
      {
        authenticate: false,
      },
    );
    const source = shellSource(session, { port: settings.port! });
    const opt = { client: "dev-main", cwd: lab.workspaceRoot("dev-main") };
    const gone = await session.p4.with(opt).createChange("gone");
    await lab.p4(["change", "-d", String(gone)], opt);
    const store = new UiStateStore(join(lab.base, "state", "ui-state.json"));
    const notes = new LocalReviewProvider(join(lab.base, "state", "annotations.json"));
    const connection = JSON.stringify([source.serverKey, source.user]);
    const key = JSON.stringify(["shelved", gone, null]);
    await notes.write(connection, key, {
      action: "add",
      kind: "comment",
      anchor: { kind: "change" },
      title: "",
      text: "on a deleted change",
    });
    const shell = new ShellController(store, undefined, undefined, notes);
    try {
      await shell.replace(source);
      expect(await shell.pruned).toEqual([key]);
      expect(await notes.list(connection)).toEqual([]);
    } finally {
      await shell.close();
    }
  } finally {
    await lab.stop();
  }
}, 30_000);

test("independent processes serialize atomically and never lose comments", async () => {
  const temp = await mkdtemp(join(tmpdir(), "rip4-annotation-proc-"));
  try {
    const path = join(temp, "annotations.json");
    const module = new URL("../src/annotations.ts", import.meta.url).href;
    const script = `const {LocalReviewProvider} = await import(${JSON.stringify(module)});
      const provider = new LocalReviewProvider(process.argv[1]);
      for (let i=0; i<8; i++) await provider.write("a", "1", {
        action:"add", kind:"comment", anchor:{kind:"change"}, title:"Change", text:process.argv[2]+i
      });`;
    const processes = ["TUI", "Desktop", "Window2"].map((label) =>
      spawn(
        process.execPath,
        ["--input-type=module", "--import=vite-plus/register", "-e", script, path, label],
        { stdio: ["ignore", "ignore", "pipe"] },
      ),
    );
    const results = await Promise.all(
      processes.map(
        (proc) =>
          new Promise<[number | null, string]>((resolve) => {
            const err: Buffer[] = [];
            proc.stderr.on("data", (chunk: Buffer) => err.push(chunk));
            proc.once("close", (code) => resolve([code, Buffer.concat(err).toString("utf8")]));
          }),
      ),
    );
    expect(results).toEqual([
      [0, ""],
      [0, ""],
      [0, ""],
    ]);
    const result = await new LocalReviewProvider(path).threads("a", "1");
    expect(result).toHaveLength(24);
    expect(new Set(result.map((note) => note.messages[0]?.text)).size).toBe(24);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});
