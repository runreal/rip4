import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  CliTransport,
  P4,
  P4ConnectionError,
  type ConnectionSettings,
  type Transport,
} from "@rip4/p4";
import { LabServer, seed } from "@rip4/testkit";
import { openTestHost } from "../../p4-native/test/fixture-host.ts";
import {
  BusyError,
  PlanStaleError,
  SignedOutError,
  WorkspaceMutationCoordinator,
  connectionFailureStatus,
  errorCode,
  explainError,
  resolveSettings,
} from "../src/index.ts";

let lab: LabServer;
let base: ConnectionSettings;
beforeAll(async () => {
  lab = await LabServer.start();
  await seed(lab);
  base = (await resolveSettings({ cwd: lab.base, env: lab.env() })).settings;
}, 30000);
afterAll(() => lab?.stop());

const sh = (user: string, client: string, args: string[], stdin?: string) =>
  lab.p4(args, {
    user,
    client,
    cwd: lab.workspaceRoot(client),
    ...(stdin === undefined ? {} : { stdin }),
  });
const put = (client: string, file: string, text: string) => {
  const full = join(lab.workspaceRoot(client), file);
  mkdirSync(dirname(full), { recursive: true });
  try {
    chmodSync(full, 0o644);
  } catch {
    /* new file */
  }
  writeFileSync(full, text);
};
const transports: Record<string, (s: ConnectionSettings) => Transport> = {
  native: (s) => openTestHost(s),
  stock: (s) => new CliTransport({ ...s, executable: lab.toolchain.p4 }),
};
const failure = (promise: Promise<unknown>) =>
  promise.then(
    () => {
      throw new Error("expected a server refusal");
    },
    (error: unknown) => error,
  );

for (const [name, open] of Object.entries(transports))
  test(`server refusals are classified by generic code over ${name}`, async () => {
    const file = `classify/${name}.txt`;
    put("dev-main", file, "base\n");
    await sh("dev", "dev-main", ["add", file]);
    await sh("dev", "dev-main", ["submit", "-d", "base", file]);
    await sh("dev", "dev-feature", ["sync", "-q", file]);
    await sh("dev", "dev-feature", ["edit", file]);
    await sh("alice", "alice-main", ["sync", "-q", file]);
    await sh("alice", "alice-main", ["edit", file]);
    put("alice-main", file, "alice\n");
    await sh("alice", "alice-main", ["submit", "-d", "alice", file]);
    put("dev-feature", file, "dev\n");
    const dev = new P4(
      open({ ...base, user: "dev", client: "dev-feature", cwd: lab.workspaceRoot("dev-feature") }),
    );
    const alice = new P4(
      open({ ...base, user: "alice", client: "alice-main", cwd: lab.workspaceRoot("alice-main") }),
    );
    try {
      const stale = await failure(dev.run("submit", ["-d", "dev change", file]));
      expect(explainError(stale)).toMatchObject({ code: "out-of-date" });
      const pending = /submit -c (\d+)/.exec((stale as Error).message)![1]!;
      await sh("dev", "dev-feature", ["sync", "-q", file]);
      // Same message id (7210) and generic (EV_NOTYET) as out of date; observed on 2026.1.
      const merges = await failure(dev.run("submit", ["-c", pending]));
      expect(explainError(merges)).toMatchObject({ code: "needs-resolve" });
      await sh("dev", "dev-feature", ["revert", "-c", pending, file]);

      await sh(
        "dev",
        "dev-main",
        ["protect", "-i"],
        "Protections:\n\twrite user * * //...\n\tsuper user dev * //...\n",
      );
      expect(errorCode(await failure(alice.run("protect", ["-o"])))).toBe("permission");
      expect(errorCode(await failure(dev.run("changes", ["//nope/..."])))).toBe("refused");
    } finally {
      await Promise.all([dev.close(), alice.close()]);
    }
  }, 30000);

test("core's own typed errors carry their code", () => {
  const coordinator = new WorkspaceMutationCoordinator();
  coordinator.reserve("server", "one", {});
  let busy: unknown;
  try {
    coordinator.reserve("server", "one", {});
  } catch (error) {
    busy = error;
  }
  expect(busy).toBeInstanceOf(BusyError);
  expect(explainError(busy)).toMatchObject({ code: "busy", hint: expect.stringContaining("Wait") });
  expect(errorCode(new PlanStaleError("Preview again."))).toBe("plan-stale");
  expect(errorCode(new SignedOutError())).toBe("not-signed-in");
  for (const during of ["connect", "command"] as const)
    expect(errorCode(new P4ConnectionError(during, "no connection"))).toBe("network");
  expect(connectionFailureStatus(new P4ConnectionError("connect", "none"))).toBe("unreachable");
  expect(connectionFailureStatus(new Error("no thread"))).toBe("connection failed");
  expect(errorCode(new Error("rip4 session host exited (SIGKILL)"))).toBe("network");
  expect(errorCode(new Error("Enter a depot path"))).toBe("unknown");
});
