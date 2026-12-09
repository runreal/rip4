import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import { join } from "node:path";
import { CliTransport, P4, type ConnectionSettings } from "@rip4/p4";
import { LabServer, seed, type Seeded } from "@rip4/testkit";
import { ReviewSession, RevisionCache } from "@rip4/review";
import { openTestHost } from "../../p4-native/test/fixture-host.ts";
import {
  ShellController,
  UiStateStore,
  connect,
  resolveSettings,
  serverIdentity,
  shellSource,
  type ShellSource,
} from "../src/index.ts";

let plain: LabServer, secure: LabServer, seeded: Seeded;
beforeAll(async () => {
  [plain, secure] = await Promise.all([LabServer.start(), LabServer.start({ ssl: true })]);
  seeded = await seed(plain);
}, 30000);
afterAll(async () => {
  await Promise.all([plain?.stop(), secure?.stop()]);
});

const prompts = {
  trust: () => true,
  prompt: () => {
    throw new Error("no password on a low-security fixture");
  },
};
const settingsFor = async (lab: LabServer): Promise<ConnectionSettings> =>
  (await resolveSettings({ cwd: lab.base, env: lab.env() })).settings;
const transports = (lab: LabServer) => ({
  native: (options: ConnectionSettings) => openTestHost(options),
  stock: (options: ConnectionSettings) =>
    new CliTransport({ ...options, executable: lab.toolchain.p4 }),
});

for (const name of ["native", "stock"] as const)
  test(`server identity uses the trusted fingerprint, then the server ID, over ${name}`, async () => {
    const base = await settingsFor(secure);
    const open = transports(secure)[name];
    const port = base.port!;
    // First contact installs trust; a reconnect reads the same fingerprint back with `trust -l`.
    await secure.p4(["trust", "-d"], { check: false });
    const first = await connect(open, base, prompts, { authenticate: false });
    const second = await connect(open, base, prompts, { authenticate: false });
    try {
      const listed = (await secure.p4(["trust", "-l"])).stdout.trim().split(/\s+/)[1];
      expect(first.fingerprint).toBe(listed!);
      expect(second.fingerprint).toBe(listed!);
      expect(serverIdentity({ info: second.info, port, fingerprint: second.fingerprint })).toBe(
        JSON.stringify(["tls", `127.0.0.1:${secure.port}`, listed]),
      );
      expect(shellSource(second, { port }).serverKey).toBe(
        serverIdentity({ info: second.info, port, fingerprint: listed }),
      );
    } finally {
      await Promise.all([first.close(), second.close()]);
    }

    const cleartext = await settingsFor(plain);
    const tcp = await connect(transports(plain)[name], cleartext, prompts, {
      authenticate: false,
    });
    try {
      expect(tcp.fingerprint).toBeUndefined();
      expect(shellSource(tcp, { port: cleartext.port! }).serverKey).toBe(
        JSON.stringify(["tcp", `127.0.0.1:${plain.port}`]),
      );
    } finally {
      await tcp.close();
    }
  }, 20000);

test("a configured server ID wins over every address (observed as the ServerID field)", async () => {
  const lab = await LabServer.start();
  try {
    await lab.p4(["serverid", "rip4-lab-id"]);
    const base = await settingsFor(lab);
    const session = await connect(transports(lab).stock, base, prompts, { authenticate: false });
    try {
      expect(session.info.ServerID).toBe("rip4-lab-id");
      const source = shellSource(session, { port: base.port! });
      expect(source.serverKey).toBe(JSON.stringify(["id", "rip4-lab-id"]));
      expect(source.mutationServer).toBe(JSON.stringify(["id", "rip4-lab-id"]));
    } finally {
      await session.close();
    }
  } finally {
    await lab.stop();
  }
}, 20000);

test("local notes of two servers that report the same address stay apart", async () => {
  const shell = new ShellController(new UiStateStore(join(plain.base, "notes", "ui-state.json")));
  const workspace = { client: "dev-main", Root: plain.workspaceRoot("dev-main") };
  const cli = new CliTransport({
    port: plain.p4port,
    user: "dev",
    client: workspace.client,
    cwd: workspace.Root,
    env: plain.env(),
    executable: plain.toolchain.p4,
  });
  // Two servers behind tunnels both report `localhost:1666`; only their identity differs.
  const source = (serverKey: string): ShellSource => {
    const p4 = new P4(cli);
    return {
      key: serverKey,
      mutationServer: "localhost:1666",
      serverKey,
      initial: workspace.client,
      user: "dev",
      transport: cli.kind,
      workspaces: async () => [workspace],
      queue: async () => [
        {
          source: { kind: "shelved", change: seeded.shelved },
          owner: "dev",
          client: workspace.client,
          title: "fixture",
          local: false,
        },
      ],
      review: (_, selection, signal) =>
        ReviewSession.open(
          p4,
          selection,
          { server: plain.p4port, root: workspace.Root, cache: new RevisionCache() },
          signal,
        ),
      close: () => p4.close(),
    };
  };
  const settled = async () => {
    for (let i = 0; i < 200 && !shell.getSnapshot().review; i++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    expect(shell.getSnapshot().review).toBeDefined();
  };
  try {
    await shell.replace(source(JSON.stringify(["tls", "localhost:1666", "AA"])));
    await settled();
    await shell.notes.write({
      action: "add",
      kind: "comment",
      scope: "change",
      text: "first server only",
    });
    expect((await shell.notes.list()).total).toBe(1);
    await shell.replace(source(JSON.stringify(["tls", "localhost:1666", "BB"])));
    await settled();
    expect((await shell.notes.list()).total).toBe(0);
  } finally {
    await shell.close();
  }
}, 20000);
