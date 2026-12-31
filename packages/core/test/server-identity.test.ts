import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import { lookup } from "node:dns/promises";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CliTransport, P4, trustedFingerprint, type ConnectionSettings } from "@rip4/p4";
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

for (const name of ["native", "stock"] as const) {
  test(`a host name in P4PORT reads its trusted fingerprint back over ${name}`, async () => {
    const env = { ...secure.env(), P4TRUST: join(secure.base, `trust-host-${name}`) };
    rmSync(env.P4TRUST, { force: true });
    const port = `ssl:localhost:${secure.port}`;
    const settings = { ...(await settingsFor(secure)), port, env };
    const open = transports(secure)[name];
    const asked: string[] = [];
    const keys: string[] = [];
    // The first connection installs trust; the second only reads the trust file.
    for (let i = 0; i < 2; i++) {
      const session = await connect(
        open,
        settings,
        { ...prompts, trust: ({ fingerprint }) => asked.push(fingerprint) > 0 },
        { authenticate: false },
      );
      try {
        expect(session.fingerprint).toBe(asked[0]);
        keys.push(shellSource(session, { port }).serverKey!);
      } finally {
        await session.close();
      }
    }
    expect(asked).toHaveLength(1);
    expect(keys[1]).toBe(keys[0]);
  }, 20000);

  test(`a trust entry is found by the addresses of a name over ${name}`, async () => {
    const A = Array(20).fill("AA").join(":");
    const B = Array(20).fill("BB").join(":");
    const env = { ...secure.env(), P4TRUST: join(secure.base, `trust-list-${name}`) };
    const settings = { ...(await settingsFor(secure)), env };
    const p4 = new P4(transports(secure)[name](settings));
    const trust = (entries: Record<string, string>) =>
      writeFileSync(
        env.P4TRUST,
        Object.entries(entries)
          .map(([key, fingerprint]) => `${key}=**++**:${fingerprint}\n`)
          .join(""),
      );
    try {
      trust({ "127.0.0.1:1666": A });
      for (const port of ["ssl:127.0.0.1:1666", "ssl:localhost:1666", "ssl4:LOCALHOST:1666"])
        expect(await trustedFingerprint(p4, port), port).toBe(A);
      // Without a host, Perforce connects to the loopback address.
      for (const port of ["ssl:1666", "ssl::1666"])
        expect(await trustedFingerprint(p4, port), port).toBe(A);
      for (const port of [
        "ssl:localhost:1667",
        "ssl:127.0.0.2:1666",
        "ssl6:localhost:1666",
        "ssl:no-such-host.invalid:1666",
        "localhost:1666",
      ])
        expect(await trustedFingerprint(p4, port), port).toBeUndefined();

      trust({ "127.0.0.1:1666": A, "[::1]:1666": B });
      for (const port of ["ssl6:[::1]:1666", "ssl6:[0:0:0:0:0:0:0:1]:1666"])
        expect(await trustedFingerprint(p4, port), port).toBe(B);
      expect(await trustedFingerprint(p4, "ssl4:localhost:1666")).toBe(A);
      // Some systems give localhost no IPv6 address.
      const both = (await lookup("localhost", { all: true })).some(({ family }) => family === 6);
      expect(await trustedFingerprint(p4, "ssl:localhost:1666")).toBe(both ? undefined : A);
    } finally {
      await p4.close();
    }
  }, 20000);
}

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
