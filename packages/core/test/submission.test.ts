import { expect, test } from "vite-plus/test";
import { randomFillSync } from "node:crypto";
import { createServer, connect, type Socket } from "node:net";
import { mkdir, readFile, writeFile, open } from "node:fs/promises";
import { join } from "node:path";
import { LabServer, seed } from "@rip4/testkit";
import {
  CliTransport,
  P4,
  P4CommandError,
  classifySubmit,
  collect,
  resolveEvents,
  submitEvents,
  openedWithIdentity,
  type CommandArg,
  type P4Message,
  type SubmitIssue,
  type SubmitEvent,
  type Transport,
} from "@rip4/p4";
import { openTestHost } from "../../p4-native/test/fixture-host.ts";
import { SubmissionService } from "../src/index.ts";

const options = { unchanged: "submit" as const, reopen: false };
const args = (n: number) => ["-c", String(n)];
async function fixture(server: LabServer, native: boolean) {
  const seeds = await seed(server);
  const dev = { user: "dev", client: "dev-main", cwd: server.workspaceRoot("dev-main") };
  const alice = { user: "alice", client: "alice-main", cwd: server.workspaceRoot("alice-main") };
  const settings = { ...dev, port: server.p4port, env: server.env() };
  const transport = native
    ? openTestHost(settings)
    : new CliTransport({ ...settings, executable: server.toolchain.p4 });
  const p4 = new P4(transport, { strict: true }),
    workspace = { client: dev.client, Root: dev.cwd };
  return {
    p4,
    workspace,
    dev,
    alice,
    settings,
    seeds,
    service: new SubmissionService(p4, "dev"),
    stock: (words: string[], cwd = dev) => server.p4(words, cwd),
  };
}

/** Runs `hook` around each command; the server still does all the work. */
type Hook = (command: string, args: readonly CommandArg[], when: "before" | "after") => unknown;
const hooked = (base: Transport, hook: Hook): Transport => ({
  kind: base.kind,
  persistent: base.persistent,
  close: () => base.close(),
  with: (scope) => hooked(base.with(scope), hook),
  async *run(command, args, options) {
    await hook(command, args, "before");
    yield* base.run(command, args, options);
    await hook(command, args, "after");
  },
});
const stagingOf = (output: readonly string[]) =>
  Number(/staging changelist (\d+) for submit/.exec(output.join("\n"))?.[1]);
const failures = (events: readonly SubmitEvent[]) =>
  events.flatMap((event) =>
    event.kind === "diagnostic" && event.message.severity >= 3 ? [event.message] : [],
  );

for (const native of [false, true]) {
  test(`${native ? "native" : "CLI"}: a staged submit is undone when a move is refused, when cancelled, and reports what remains`, async () => {
    const server = await LabServer.start();
    let p4: P4 | undefined;
    try {
      const f = await fixture(server, native);
      p4 = f.p4;
      const { workspace, stock, dev } = f;
      const names = ["s1.txt", "s2.txt", "s3.txt"];
      for (const name of names) await writeFile(join(dev.cwd, name), `${name}\n`);
      const submittedBefore = (await stock(["changes", "-s", "submitted"])).stdout;
      const pendingOf = async (change: string) =>
        (await p4!.opened({ change: change === "default" ? "default" : Number(change) }))
          .map((file) => file.depotFile)
          .sort();
      const exists = async (change: number) =>
        (await stock(["changes", "-s", "pending", "-c", dev.client])).stdout.includes(
          `Change ${change} `,
        );
      let hook: Hook = () => {};
      const transport = hooked(p4.transport, (...args) => hook(...args));
      const service = new SubmissionService(new P4(transport, { strict: true }), "dev");

      // 1. A move the server refuses: s2 is reverted between review and staging.
      await stock(["add", "s1.txt", "s2.txt"]);
      const keys = (
        await service.inventory(workspace, "default", false, new AbortController().signal)
      )
        .filter((file) => /s[12]\.txt$/.test(file.identity.path))
        .map((file) => file.identity.key);
      const refusedPlan = await service.plan(
        workspace,
        { change: "default", description: "Refused move", keys, options },
        new AbortController().signal,
      );
      expect(refusedPlan.staged).toBe(true);
      let reverted = false;
      hook = async (command, _args, when) => {
        if (command === "reopen" && when === "before" && !reverted) {
          reverted = true;
          await stock(["revert", "s2.txt"]);
        }
      };
      const refused = await service.submit(workspace, refusedPlan, new AbortController().signal);
      expect(reverted).toBe(true);
      expect(refused.state).toBe("restored");
      const firstStaging = stagingOf(refused.output);
      expect(firstStaging).toBeGreaterThan(0);
      expect(await exists(firstStaging)).toBe(false);
      expect(await pendingOf("default")).toContain("//depot/s1.txt");
      expect(refused.output.join("\n")).toContain("Moved 1 files back to the default changelist");

      // 2. The signal fires after staging, before submit is sent.
      const original = await p4.createChange("Cancelled subset");
      await stock(["add", "-c", String(original), "s2.txt", "s3.txt"]);
      await stock(["reopen", "-c", String(original), "s1.txt"]);
      const subset = (
        await service.inventory(workspace, original, false, new AbortController().signal)
      )
        .filter((file) => !file.identity.path.endsWith("s3.txt"))
        .map((file) => file.identity.key);
      const abort = new AbortController();
      const cancelledPlan = await service.plan(
        workspace,
        { change: original, keys: subset, options },
        abort.signal,
      );
      hook = (command, _args, when) => {
        if (command === "reopen" && when === "after") abort.abort();
      };
      const cancelled = await service.submit(workspace, cancelledPlan, abort.signal);
      expect(cancelled).toMatchObject({ state: "restored", cancelled: true });
      expect(await exists(stagingOf(cancelled.output))).toBe(false);
      expect(await pendingOf(String(original))).toEqual([
        "//depot/s1.txt",
        "//depot/s2.txt",
        "//depot/s3.txt",
      ]);

      // 3. The original change is gone when the selection is put back: the
      // server refuses, and the outcome names what stays in staging.
      const lost = new AbortController();
      const lostPlan = await service.plan(
        workspace,
        { change: original, keys: subset, options },
        lost.signal,
      );
      hook = async (command, _args, when) => {
        if (command === "reopen" && when === "after" && !lost.signal.aborted) {
          await stock(["reopen", "-c", "default", "s3.txt"]);
          await stock(["change", "-d", String(original)]);
          lost.abort();
        }
      };
      const stuck = await service.submit(workspace, lostPlan, lost.signal);
      const staging = stagingOf(stuck.output);
      expect(stuck).toMatchObject({ state: "pending", pending: staging, cancelled: true });
      expect(stuck.output.join("\n")).toContain(
        `Staging changelist ${staging} still holds 2 files reviewed in changelist ${original}: //depot/s1.txt, //depot/s2.txt`,
      );
      expect(await pendingOf(String(staging))).toEqual(["//depot/s1.txt", "//depot/s2.txt"]);
      expect((await stock(["changes", "-s", "submitted"])).stdout).toBe(submittedBefore);
    } finally {
      await p4?.close();
      await server.stop();
    }
  }, 30_000);

  test(`${native ? "native" : "CLI"}: a submit is cancellable until it is dispatched, except while staging is created`, async () => {
    // R03-13: the operation row starts non-cancellable (dynamicCancel); the
    // service reports when a cancel is safe. Observed commands on 2026.1/3141402.
    const server = await LabServer.start();
    let p4: P4 | undefined;
    try {
      const f = await fixture(server, native);
      p4 = f.p4;
      const { workspace, stock, dev } = f;
      for (const name of ["c1.txt", "c2.txt"]) await writeFile(join(dev.cwd, name), `${name}\n`);
      await stock(["add", "c1.txt", "c2.txt"]);
      let cancellable = false;
      const seen: [string, boolean][] = [];
      const transport = hooked(p4.transport, (command, words, when) => {
        if (when === "before") seen.push([[command, ...words].join(" "), cancellable]);
      });
      const service = new SubmissionService(new P4(transport, { strict: true }), "dev");
      const signal = new AbortController().signal;
      const keys = (await service.inventory(workspace, "default", false, signal))
        .filter((file) => file.identity.path.endsWith("c1.txt"))
        .map((file) => file.identity.key);
      const plan = await service.plan(
        workspace,
        { change: "default", description: "Cancellable staging", keys, options },
        signal,
      );
      expect(plan.staged).toBe(true);
      seen.length = 0;
      const outcome = await service.submit(workspace, plan, signal, undefined, (value) => {
        cancellable = value;
      });
      expect(outcome.state).toBe("submitted");
      // Observed: the survey (change -o, opened, info), then the staging
      // change (change -o, change -i), the moves (reopen), the inventory
      // (opened) and the submit.
      const create = seen.findIndex(([command]) => command === "change -i"),
        submit = seen.findIndex(([command]) => command.startsWith("submit"));
      expect(create).toBeGreaterThan(1);
      expect(submit).toBeGreaterThan(create);
      expect(seen.slice(0, create - 1).every(([, value]) => value)).toBe(true);
      expect(seen.slice(create - 1, create + 1)).toEqual([
        ["change -o", false],
        ["change -i", false],
      ]);
      expect(seen.slice(create + 1, submit).every(([, value]) => value)).toBe(true);
      expect(seen.slice(create + 1, submit).some(([command]) => command.startsWith("reopen"))).toBe(
        true,
      );
      expect(seen[submit]![1]).toBe(false);
      expect(cancellable).toBe(false);
    } finally {
      await p4?.close();
      await server.stop();
    }
  }, 30_000);

  test(`${native ? "native" : "CLI"}: every refusal category is classified${native ? " by message id" : " by server text"}`, async () => {
    const server = await LabServer.start();
    let p4: P4 | undefined;
    try {
      const f = await fixture(server, native);
      p4 = f.p4;
      const { workspace, service, stock, dev, alice } = f;
      const signal = new AbortController().signal;
      const classified = async (target: Parameters<typeof submitEvents>[1]) =>
        failures(await collect(submitEvents(p4!, target)));
      const expectIssue = (messages: readonly P4Message[], issue: SubmitIssue) => {
        expect(messages).toHaveLength(1);
        const message = messages[0]!;
        expect(classifySubmit(message)).toBe(issue);
        if (native) expect(message.id).toBeGreaterThan(0);
        else expect(message.id).toBeUndefined();
      };
      const base = await p4.createChange("Category baseline");
      for (const name of ["late.txt", "held.txt"]) {
        await writeFile(join(dev.cwd, name), "a\nb\n");
        await stock(["add", "-c", String(base), name]);
      }
      await p4.submit(base);

      // Nothing to submit, numbered (7214) and default (7218).
      expectIssue(
        await classified({ kind: "numbered", change: await p4.createChange("Empty") }),
        "nothing",
      );
      await stock(["revert", "//..."]);
      expectIssue(await classified({ kind: "default", description: "Empty default" }), "nothing");

      // Out of date (7213), then merges pending after a sync (7212, R07-5).
      const late = await p4.createChange("Late edit");
      await stock(["edit", "-c", String(late), "late.txt"]);
      await stock(["sync", "//depot/late.txt"], alice);
      await stock(["edit", "late.txt"], alice);
      await writeFile(join(alice.cwd, "late.txt"), "a\ntheirs\n");
      await stock(["submit", "-d", "Alice first"], alice);
      const latePlan = await service.plan(workspace, { change: late, options }, signal);
      expect(await service.submit(workspace, latePlan, signal)).toMatchObject({
        state: "pending",
        issue: "out-of-date",
      });
      await stock(["sync", "//depot/late.txt"]);
      expect(
        await service.submit(
          workspace,
          await service.plan(workspace, { change: late, options }, signal),
          signal,
        ),
      ).toMatchObject({ state: "pending", pending: late, issue: "needs-resolve" });
      expectIssue(await classified({ kind: "numbered", change: late }), "needs-resolve");

      // Locked by another user (7211, with 7214 in the same error).
      const held = await p4.createChange("Held file");
      await stock(["edit", "-c", String(held), "held.txt"]);
      await stock(["sync", "//depot/held.txt"], alice);
      await stock(["edit", "held.txt"], alice);
      await stock(["lock", "held.txt"], alice);
      expect(
        await service.submit(
          workspace,
          await service.plan(workspace, { change: held, options }, signal),
          signal,
        ),
      ).toMatchObject({ state: "pending", pending: held, issue: "locked" });

      // Description missing, from the change form (6206).
      try {
        await p4.createChange("<enter description here>");
        throw new Error("the server accepted a placeholder description");
      } catch (error) {
        expect(error).toBeInstanceOf(P4CommandError);
        expectIssue((error as P4CommandError).messages, "description");
      }

      // Trigger rejected (7215 and 7216).
      if (process.platform === "win32") return;
      const hook = join(server.base, "category-trigger.sh");
      await writeFile(hook, "#!/bin/sh\necho category policy\nexit 1\n", { mode: 0o700 });
      await server.p4(["triggers", "-i"], {
        stdin: `Triggers:\n\tcategory change-submit //depot/held.txt "${hook}"\n`,
      });
      await stock(["revert", "held.txt"], alice);
      const denied = failures(await collect(submitEvents(p4, { kind: "numbered", change: held })));
      expectIssue(denied, "trigger");
      expect(denied[0]!.text).toContain("category policy");
      if (native) expect(denied[0]!.ids).toEqual([7215, 7216]);
    } finally {
      await p4?.close();
      await server.stop();
    }
  }, 30_000);

  test(`${native ? "native" : "CLI"}: numbered submit, default subset, shelf, options and verbatim trigger refusal`, async () => {
    const server = await LabServer.start();
    let p4: P4 | undefined;
    try {
      const f = await fixture(server, native);
      p4 = f.p4;
      const { workspace, service, stock, dev } = f;
      const signal = new AbortController().signal;
      const base = await p4.createChange("Submit fixture baseline");
      const names = ["edit.txt", "unchanged.txt", "drop.txt", "other.txt", "payload.bin"];
      for (const name of names) {
        await writeFile(
          join(dev.cwd, name),
          name.endsWith(".bin") ? Uint8Array.of(1, 2, 3) : "old value\n",
        );
        await stock(["add", ...args(base), name]);
      }
      await p4.submit(base);
      const number = await p4.createChange("Submit corpus");
      await server.p4(["job", "-i"], {
        ...dev,
        stdin: "Job: job07\n\nStatus: open\n\nUser: dev\n\nDescription:\n\tJob fixture\n",
      });
      await stock(["fix", "-c", String(number), "job07"]);
      await stock(["edit", ...args(number), "edit.txt", "payload.bin", "unchanged.txt"]);
      await stock(["delete", ...args(number), "drop.txt"]);
      await writeFile(join(dev.cwd, "edit.txt"), "new text\n");
      await writeFile(join(dev.cwd, "payload.bin"), Uint8Array.of(9, 8, 7, 0));
      await writeFile(join(dev.cwd, "add.txt"), "added\n");
      await stock(["add", ...args(number), "add.txt"]);
      const originalOptions = (await stock(["client", "-o"])).stdout.match(
        /^SubmitOptions:.*$/m,
      )?.[0];
      const plan = await service.plan(
        workspace,
        { change: number, options: { unchanged: "revert", reopen: false } },
        signal,
      );
      expect(plan.files).toHaveLength(5);
      expect(plan.jobs).toEqual(["job07"]);
      await stock(["edit", ...args(number), "other.txt"]);
      await expect(service.submit(workspace, plan, signal)).rejects.toThrow("changed");
      expect((await stock(["opened", ...args(number)])).stdout).toContain("//depot/other.txt");
      await stock(["revert", ...args(number), "other.txt"]);

      const done = await service.submit(workspace, plan, signal);
      expect(done.state).toBe("submitted");
      const described = await p4.describe(done.submitted!);
      expect((await stock(["fixes", "-j", "job07"])).stdout).toContain(
        `job07 fixed by change ${done.submitted}`,
      );
      expect(
        described.files.map((item) => [item.depotFile.split("/").at(-1), item.action]).sort(),
      ).toEqual([
        ["add.txt", "add"],
        ["drop.txt", "delete"],
        ["edit.txt", "edit"],
        ["payload.bin", "edit"],
      ]);
      expect((await stock(["client", "-o"])).stdout.match(/^SubmitOptions:.*$/m)?.[0]).toBe(
        originalOptions,
      );
      expect(
        (await openedWithIdentity(p4, { change: "default" })).some((item) =>
          item.depotFile.endsWith("unchanged.txt"),
        ),
      ).toBe(false);
      const all = await service.inventory(workspace, "default", false, signal);
      const readme = all.find((file) => file.identity.path.endsWith("README.md"))!;
      await stock(["edit", "other.txt"]);
      const subset = await service.plan(
        workspace,
        {
          change: "default",
          description: "Subset with reopen",
          keys: [readme.identity.key],
          options: { ...options, reopen: true },
        },
        signal,
      );
      expect(subset.staged).toBe(true);
      const subsetDone = await service.submit(workspace, subset, signal);
      expect(subsetDone.state).toBe("submitted");
      expect(
        (await p4.describe(subsetDone.submitted!)).files.map((item) => item.depotFile),
      ).toEqual([readme.identity.path]);
      expect((await p4.opened({ change: "default" })).map((file) => file.depotFile)).toEqual(
        expect.arrayContaining([readme.identity.path, "//depot/other.txt"]),
      );

      const leave = await p4.createChange("Leave unchanged fixture");
      await stock(["reopen", ...args(leave), "other.txt"]);
      await stock(["edit", ...args(leave), "edit.txt"]);
      await writeFile(join(dev.cwd, "edit.txt"), "changed again\n");
      const left = await service.submit(
        workspace,
        await service.plan(
          workspace,
          { change: leave, options: { unchanged: "leave", reopen: false } },
          signal,
        ),
        signal,
      );
      expect(left.state).toBe("submitted");
      expect((await p4.describe(left.submitted!)).files.map((item) => item.depotFile)).toEqual([
        "//depot/edit.txt",
      ]);
      expect(
        (await p4.opened({ change: "default" })).some(
          (item) => item.depotFile === "//depot/other.txt",
        ),
      ).toBe(true);

      // Library users can also use the stock default-with-files form directly.
      const direct = (await openedWithIdentity(p4, { change: "default" })).find((item) =>
        item.depotFile.endsWith("README.md"),
      )!;
      const phase = await collect(
        submitEvents(p4, {
          kind: "default",
          description: "Stock default file form",
          files: [direct.identity],
        }),
      );
      const submitted = phase.find((event) => event.kind === "submitted");
      expect(submitted?.kind).toBe("submitted");
      expect(phase.some((event) => event.kind === "locked")).toBe(true);
      expect((await p4.describe(submitted!.change)).files.map((item) => item.depotFile)).toEqual([
        direct.depotFile,
      ]);
      expect(
        (await p4.opened({ change: "default" })).some(
          (item) => item.depotFile === "//depot/other.txt",
        ),
      ).toBe(true);

      const shelf = await service.plan(
        workspace,
        { change: f.seeds.shelved, shelf: true, options },
        signal,
      );
      expect(shelf.staged).toBe(false);
      const submittedShelf = await service.submit(workspace, shelf, signal);
      expect(submittedShelf.state).toBe("submitted");
      expect((await p4.describe(submittedShelf.submitted!)).files[0]?.depotFile).toBe(
        "//depot/assets/logo.bin",
      );

      const rejected = await p4.createChange("Reject fixture");
      const other = (await openedWithIdentity(p4, { change: "default" })).find(
        (item) => item.depotFile === "//depot/other.txt",
      )!;
      await stock(["reopen", ...args(rejected), other.depotFile]);
      await writeFile(join(dev.cwd, "other.txt"), "new content\n");
      if (process.platform === "win32") return; // POSIX trigger fixture; no hosted Windows run in this slice.
      const hook = join(server.base, "reject-07.sh");
      await writeFile(
        hook,
        "#!/bin/sh\nprintf 'slice 07 policy rejected: keep EXACT spacing  A  B\\n'\nexit 1\n",
        { mode: 0o700 },
      );
      await server.p4(["triggers", "-i"], {
        stdin: `Triggers:\n\tdeny07 change-submit //depot/other.txt "${hook}"\n`,
      });
      const denied = await service.submit(
        workspace,
        await service.plan(workspace, { change: rejected, options }, signal),
        signal,
      );
      expect(denied).toMatchObject({ state: "pending", pending: rejected, issue: "trigger" });
      expect(denied.output.join("\n")).toContain(
        "slice 07 policy rejected: keep EXACT spacing  A  B",
      );
      expect((await p4.opened({ change: rejected }))[0]?.depotFile).toBe(other.depotFile);
    } finally {
      await p4?.close();
      await server.stop();
    }
  }, 30_000);

  test(`${native ? "native" : "CLI"}: out-of-date, safe preview, safe skip, auto merge and retry`, async () => {
    const server = await LabServer.start();
    let p4: P4 | undefined;
    try {
      const f = await fixture(server, native);
      p4 = f.p4;
      const { workspace, service, stock, dev, alice } = f;
      const signal = new AbortController().signal;
      const path = "//depot/resolve.txt";
      const base = await p4.createChange("Resolve fixture");
      await writeFile(join(dev.cwd, "resolve.txt"), "a\nb\nc\n");
      await stock(["add", ...args(base), path]);
      await p4.submit(base);
      const pending = await p4.createChange("Dev edits first line");
      await stock(["edit", ...args(pending), path]);
      await writeFile(join(dev.cwd, "resolve.txt"), "ours\nb\nc\n");
      await stock(["sync", path], alice);
      await stock(["edit", path], alice);
      await writeFile(join(alice.cwd, "resolve.txt"), "a\nb\ntheirs\n");
      await stock(["submit", "-d", "Alice edits the last line"], alice);
      const plan = await service.plan(workspace, { change: pending, options }, signal);
      const first = await service.submit(workspace, plan, signal);
      expect(first).toMatchObject({ state: "pending", pending, issue: "out-of-date" });
      // The open file is not changed by the sync; it only gains a resolve.
      const synced = await service.syncForResolve(workspace, plan, signal);
      expect(synced).toMatchObject({ synced: 0, resolve: 1 });
      expect(synced.output).toEqual([`${path}#2 - is opened and not being changed`]);
      const preview = await service.resolvePlan(workspace, pending, signal);
      expect(preview.entries[0]?.candidate).toMatchObject({
        type: "content",
        baseRev: "1",
        endRev: "2",
      });
      const keys = preview.entries.map(({ file }) => file.key);
      await expect(
        service.resolve(workspace, preview, "theirs", keys, false, signal),
      ).rejects.toThrow("Confirm");
      const safe = await service.resolve(workspace, preview, "safe", keys, false, signal);
      expect(safe.remaining.entries).toHaveLength(1);
      expect(await readFile(join(dev.cwd, "resolve.txt"), "utf8")).toBe("ours\nb\nc\n");
      const merged = await service.resolve(workspace, safe.remaining, "merge", keys, false, signal);
      expect(merged.remaining.entries).toHaveLength(0);
      expect(merged.completed[0]?.how).toBe("merge from");
      expect(await readFile(join(dev.cwd, "resolve.txt"), "utf8")).toBe("ours\nb\ntheirs\n");
      const second = await service.submit(
        workspace,
        await service.plan(workspace, { change: pending, options }, signal),
        signal,
      );
      expect(second.state).toBe("submitted");
      expect(second.submitted).not.toBe(pending);
      expect((await stock(["describe", "-s", String(second.submitted)])).stdout).toContain(
        path + "#3",
      );
      // A confirmed accept operation must change only that exact file using stock semantics.
      for (const mode of ["yours", "theirs"] as const) {
        const change = await p4.createChange(`Check accepted ${mode}`);
        await stock(["edit", ...args(change), path]);
        await writeFile(join(dev.cwd, "resolve.txt"), `our ${mode} content\n`);
        await stock(["sync", path], alice);
        await stock(["edit", path], alice);
        await writeFile(join(alice.cwd, "resolve.txt"), `their ${mode} content\n`);
        await stock(["submit", "-d", `Alice for ${mode}`], alice);
        await stock(["sync", path]);
        const plan = await service.resolvePlan(workspace, change, signal);
        const accepted = await service.resolve(
          workspace,
          plan,
          mode,
          plan.entries.map((item) => item.file.key),
          true,
          signal,
        );
        expect(accepted.remaining.entries).toHaveLength(0);
        expect(await readFile(join(dev.cwd, "resolve.txt"), "utf8")).toBe(
          mode === "yours" ? "our yours content\n" : "their theirs content\n",
        );
        await stock(["revert", ...args(change), path]);
      }
    } finally {
      await p4?.close();
      await server.stop();
    }
  }, 30_000);
}

test("native action resolves are skipped with a message naming the file", async () => {
  const server = await LabServer.start();
  let p4: P4 | undefined;
  try {
    const f = await fixture(server, true);
    p4 = f.p4;
    const { service, workspace, stock, dev, alice } = f;
    await stock(["revert", "//..."]);
    for (const name of ["moving.txt", "retyped.txt"]) await writeFile(join(dev.cwd, name), "a\n");
    await stock(["add", "moving.txt", "retyped.txt"]);
    await stock(["submit", "-d", "Action resolve base"]);
    await stock(["edit", "moving.txt", "retyped.txt"]);
    await stock(["sync", "//depot/..."], alice);
    await stock(["edit", "moving.txt", "retyped.txt"], alice);
    await stock(["move", "moving.txt", "moved.txt"], alice);
    await stock(["reopen", "-t", "binary", "retyped.txt"], alice);
    await stock(["submit", "-d", "Alice moves and retypes"], alice);
    await stock(["sync"]);
    const files = (await openedWithIdentity(p4, { change: "default" })).map(
      (item) => item.identity,
    );
    const signal = new AbortController().signal;
    const plan = await service.resolvePlan(workspace, "default", signal);
    expect(plan.entries.map(({ candidate }) => candidate.type).sort()).toEqual([
      "content",
      "filetype",
      "move",
    ]);
    // Core refuses before the shim is reached.
    await expect(
      service.resolve(workspace, plan, "merge", [plan.entries[0]!.file.key], false, signal),
    ).rejects.toThrow("use stock p4 for action");
    // A library caller that sends a resolve without -a gets the reason from the shim.
    const events = await collect(
      resolveEvents(p4, "default", "manual", files, { onMerge: async () => "skip" as const }),
    );
    const warnings = events.flatMap((event) =>
      event.kind === "message" && event.severity === 2 ? [event.text] : [],
    );
    expect(warnings).toEqual([
      expect.stringMatching(
        /^rip4: .*moving\.txt needs an action resolve \(Filename resolve\); use stock p4 to resolve it\.$/,
      ),
      expect.stringMatching(
        /^rip4: .*retyped\.txt needs an action resolve \(Filetype resolve\); use stock p4 to resolve it\.$/,
      ),
    ]);
    expect((await service.resolvePlan(workspace, "default", signal)).entries).toHaveLength(3);
  } finally {
    await p4?.close();
    await server.stop();
  }
}, 20_000);

test("native manual resolve hands off three bounded SDK files and only writes after acceptance", async () => {
  const server = await LabServer.start();
  let p4: P4 | undefined;
  try {
    const f = await fixture(server, true);
    p4 = f.p4;
    const { service, workspace, stock, dev, alice } = f;
    const signal = new AbortController().signal;
    const path = "//depot/manual.txt",
      file = join(dev.cwd, "manual.txt");
    const base = await p4.createChange("base");
    await writeFile(file, "base\n");
    await stock(["add", ...args(base), path]);
    await p4.submit(base);
    const pending = await p4.createChange("dev manual");
    await stock(["edit", ...args(pending), path]);
    await writeFile(file, "yours\n");
    await stock(["sync", path], alice);
    await stock(["edit", path], alice);
    await writeFile(join(alice.cwd, "manual.txt"), "theirs\n");
    await stock(["submit", "-d", "alice edit"], alice);
    await stock(["sync", path]);
    const preview = await service.resolvePlan(workspace, pending, signal);
    const keys = preview.entries.map((entry) => entry.file.key);
    expect(keys).toHaveLength(1);
    const win = process.platform === "win32";
    const executable = join(server.base, "test merge tool");
    const nodeMergeScript = join(server.base, "test merge tool.mjs");
    if (win) {
      await writeFile(
        nodeMergeScript,
        'import { writeFileSync } from "node:fs";\nconst args = process.argv.slice(2);\nconst out = args.at(-1);\nconst extra = args.length > 4 ? ` ${args[0]}` : "";\nwriteFileSync(out, `merged by configured tool${extra}\\n`);\n',
      );
    } else {
      await writeFile(executable, "#!/bin/sh\nprintf 'merged by configured tool\\n' > \"$4\"\n", {
        mode: 0o700,
      });
    }
    // No merge tool configured: refused before the plan is used, so it still works.
    const before = {
      P4CONFIG: process.env.P4CONFIG,
      P4ENVIRO: process.env.P4ENVIRO,
      P4MERGE: process.env.P4MERGE,
    };
    process.env.P4CONFIG = ".no-such-config";
    process.env.P4ENVIRO = join(server.base, "no-enviro");
    delete process.env.P4MERGE;
    try {
      await expect(
        service.resolve(workspace, preview, "manual", keys, false, signal, {
          inspect: async () => true,
          confirm: async () => true,
        }),
      ).rejects.toThrow("Set P4MERGE");
    } finally {
      for (const [key, value] of Object.entries(before))
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
    }
    let inspected = false;
    const savedSkip = { P4MERGE: process.env.P4MERGE };
    if (win) process.env.P4MERGE = `"${process.execPath}" "${nodeMergeScript}"`;
    let skipped;
    try {
      skipped = await service.resolve(workspace, preview, "manual", keys, false, signal, {
        ...(win ? {} : { executable }),
        async inspect(view) {
          inspected = true;
          expect(view).toMatchObject({ base: "base\n", yours: "yours\n", theirs: "theirs\n" });
          return true;
        },
        async confirm(view) {
          expect(view.result).toBe("merged by configured tool\n");
          return false;
        },
      });
    } finally {
      if (savedSkip.P4MERGE === undefined) delete process.env.P4MERGE;
      else process.env.P4MERGE = savedSkip.P4MERGE;
    }
    expect(inspected).toBe(true);
    expect(skipped.remaining.entries).toHaveLength(1);
    expect(await readFile(file, "utf8")).toBe("yours\n");
    // Without an override, P4MERGE comes from the workspace's P4CONFIG, with
    // its arguments, as stock `p4 set` resolves it there.
    const configured = join(server.base, "merge dir", win ? "merge.mjs" : "merge");
    await mkdir(join(server.base, "merge dir"));
    if (win) {
      await writeFile(
        configured,
        'import { writeFileSync } from "node:fs";\nconst args = process.argv.slice(2);\nwriteFileSync(args.at(-1), `merged by configured tool ${args[0]}\\n`);\n',
      );
      await writeFile(
        join(dev.cwd, ".p4merge-config"),
        `P4MERGE="${process.execPath}" "${configured}" --from-config\n`,
      );
    } else {
      await writeFile(
        configured,
        '#!/bin/sh\nprintf \'merged by configured tool %s\\n\' "$1" > "$5"\n',
        { mode: 0o700 },
      );
      await writeFile(join(dev.cwd, ".p4merge-config"), `P4MERGE='${configured}' --from-config\n`);
    }
    const saved = { P4CONFIG: process.env.P4CONFIG, P4ENVIRO: process.env.P4ENVIRO };
    process.env.P4CONFIG = ".p4merge-config";
    process.env.P4ENVIRO = join(server.base, "no-enviro");
    let applied;
    try {
      applied = await service.resolve(workspace, skipped.remaining, "manual", keys, false, signal, {
        async confirm(view) {
          expect(view.result).toContain("configured tool");
          return true;
        },
      });
    } finally {
      for (const [key, value] of Object.entries(saved))
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
    }
    expect(applied.remaining.entries).toHaveLength(0);
    expect(await readFile(file, "utf8")).toBe("merged by configured tool --from-config\n");
  } finally {
    await p4?.close();
    await server.stop();
  }
}, 20_000);

for (const staged of [false, true])
  test(`native paced upload can be cancelled without a partial submit${staged ? " and a staged selection is put back" : ""}`, async () => {
    const server = await LabServer.start();
    let p4: P4 | undefined;
    const sockets = new Set<Socket>();
    let paced = false;
    const relay = createServer((incoming) => {
      const upstream = connect(server.port, "127.0.0.1");
      for (const socket of [incoming, upstream]) {
        sockets.add(socket);
        socket.on("error", () => {});
        socket.once("close", () => {
          sockets.delete(socket);
          incoming.destroy();
          upstream.destroy();
        });
      }
      upstream.pipe(incoming);
      incoming.on("data", (chunk) => {
        incoming.pause();
        const send = () => {
          if (!upstream.destroyed) upstream.write(chunk, () => incoming.resume());
        };
        if (paced) setTimeout(send, 6);
        else send();
      });
    });
    try {
      const f = await fixture(server, false);
      await f.p4.close();
      const { workspace, stock, dev, settings } = f;
      await new Promise<void>((resolve) => relay.listen(0, "127.0.0.1", resolve));
      const address = relay.address();
      if (!address || typeof address === "string") throw new Error("No upload relay address");
      p4 = new P4(openTestHost({ ...settings, port: `127.0.0.1:${address.port}` }));
      const path = "//depot/upload07.bin",
        local = join(dev.cwd, "upload07.bin");
      const output = await open(local, "w");
      try {
        const bytes = new Uint8Array(512 * 1024);
        for (let i = 0; i < 160; i++) {
          randomFillSync(bytes);
          await output.write(bytes);
        }
      } finally {
        await output.close();
      }
      const change = await p4.createChange("Upload cancellation fixture");
      await stock(["add", "-t", "binary+F", ...args(change), path]);
      if (staged) {
        await writeFile(join(dev.cwd, "keep07.txt"), "stays behind\n");
        await stock(["add", ...args(change), "keep07.txt"]);
      }
      const service = new SubmissionService(p4, "dev"),
        abort = new AbortController();
      const keys = (await service.inventory(workspace, change, false, abort.signal))
        .filter((file) => file.identity.path === path)
        .map((file) => file.identity.key);
      const plan = await service.plan(
        workspace,
        { change, options, ...(staged ? { keys } : {}) },
        abort.signal,
      );
      expect(plan.staged).toBe(staged);
      let observed = false,
        cancellable = false;
      paced = true;
      // The submit is also cancellable before it is dispatched (R03-13); cancel
      // in the upload: on byte progress, which comes only from the submit.
      const result = await service.submit(
        workspace,
        plan,
        abort.signal,
        (progress) => {
          if (progress.unit === "bytes" && cancellable && !observed) {
            observed = true;
            abort.abort();
          }
        },
        (value) => {
          cancellable = value;
        },
      );
      expect(observed).toBe(true);
      if (staged) {
        expect(result).toMatchObject({ state: "restored", cancelled: true });
        const staging = Number(/staging changelist (\d+)/.exec(result.output.join("\n"))?.[1]);
        expect((await stock(["changes", "-s", "pending"])).stdout).not.toContain(
          `Change ${staging} `,
        );
      } else expect(result).toMatchObject({ state: "pending", cancelled: true, pending: change });
      expect((await stock(["opened", ...args(change)])).stdout).toContain(path);
      expect((await server.p4(["files", path], { ...dev, check: false })).stdout).not.toContain(
        path + "#",
      );
    } finally {
      await p4?.close();
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => relay.close(() => resolve()));
      await server.stop();
    }
  }, 35_000);

test("native host loss after commit reconciles a renumbered submit without replay", async () => {
  if (process.platform === "win32") return;
  const server = await LabServer.start();
  let owner: P4 | undefined;
  try {
    const f = await fixture(server, true);
    owner = f.p4;
    const { workspace, stock, dev, settings } = f;
    const native = openTestHost(settings);
    await owner.close();
    owner = new P4(native);
    const changelist = await owner.createChange("Host loss original");
    await writeFile(join(dev.cwd, "lost-submit.txt"), "submitted only once\n");
    await stock(["add", ...args(changelist), "lost-submit.txt"]);
    await writeFile(join(dev.cwd, "make-gap.txt"), "later submitted number\n");
    const gap = await owner.createChange("Submit higher change first");
    await stock(["add", ...args(gap), "make-gap.txt"]);
    await owner.submit(gap);
    let submits = 0,
      killed = false;
    const wrap = (base: Transport): Transport => ({
      kind: base.kind,
      persistent: base.persistent,
      close: () => base.close(),
      with: (scope) => wrap(base.with(scope)),
      async *run(command, args, options) {
        if (command === "submit") submits++;
        for await (const event of base.run(command, args, options)) {
          if (command === "submit" && event.kind === "stat" && event.record.submittedChange) {
            const pid = native.hostPid!;
            process.kill(pid, "SIGKILL");
            killed = true;
            throw new Error(
              "Test lost the host after server commit, before consuming the commit tag",
            );
          }
          yield event;
        }
      },
    });
    const service = new SubmissionService(new P4(wrap(native)), "dev");
    const signal = new AbortController().signal;
    const result = await service.submit(
      workspace,
      await service.plan(workspace, { change: changelist, options }, signal),
      signal,
    );
    expect(killed).toBe(true);
    expect(submits).toBe(1);
    expect(result.state).toBe("submitted");
    expect(result.submitted).toBeGreaterThan(gap);
    expect((await stock(["filelog", "//depot/lost-submit.txt"])).stdout).not.toContain("#2");
  } finally {
    await owner?.close();
    await server.stop();
  }
}, 30_000);
