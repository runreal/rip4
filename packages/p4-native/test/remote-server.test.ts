// Read-only checks against a long-lived seeded p4d that the tests did not start:
// the Docker lab (docker/README.md). Skipped unless RIP4_REMOTE_P4PORT is set, and
// it refuses any server without the seed record `vp run lab:seed` leaves, so it
// cannot be pointed at a real server by accident. Both transports run in strict
// mode, so this also catches schema drift between a spawned p4d and a networked one.
import { afterAll, beforeAll, describe, expect, test } from "vite-plus/test";
import { CliTransport, P4, type Transport } from "@rip4/p4";
import { RemoteServer, SEED_KEY, type Seeded } from "@rip4/testkit";
import { openTestHost } from "./fixture-host.ts";

const port = process.env.RIP4_REMOTE_P4PORT;
const scratch = process.env.RIP4_REMOTE_DIR ?? ".lab/remote";

const transports: [string, (server: RemoteServer) => Transport | Promise<Transport>][] = [
  [
    "stock p4 CLI (-G)",
    (server) => new CliTransport({ ...settings(server), executable: server.toolchain.p4 }),
  ],
  ["P4API session host", (server) => openTestHost(settings(server))],
];

function settings(server: RemoteServer) {
  return {
    port: server.p4port,
    user: "dev",
    client: "dev-main",
    cwd: server.base,
    env: server.env({ client: "dev-main" }),
  };
}

for (const [name, open] of transports) {
  describe.skipIf(!port)(`remote seeded p4d: ${name}`, () => {
    let server: RemoteServer;
    let seeded: Seeded;
    let p4: P4;

    beforeAll(async () => {
      server = await RemoteServer.open({ port: port!, base: scratch });
      await server.waitReady();
      const record = await server.seeded();
      if (!record) throw new Error(`${port} has no ${SEED_KEY} key; run vp run lab:seed first`);
      seeded = record;
      p4 = new P4(await open(server), { strict: true });
    }, 60_000);

    afterAll(async () => {
      await p4?.close();
    });

    test("info reports the pinned server build", async () => {
      const info = await p4.info();
      expect(info.serverVersion).toContain(`/${server.toolchain.release}`);
      expect(info.userName).toBe("dev");
      expect(info.clientName).toBe("dev-main");
    });

    test("clients lists the seeded workspaces by owner", async () => {
      const dev = (await p4.clients({ user: "dev" })).map((client) => client.client);
      const alice = (await p4.clients({ user: "alice" })).map((client) => client.client);
      expect(dev.toSorted()).toEqual(seeded.clients.dev.toSorted());
      expect(alice).toEqual(seeded.clients.alice);
    });

    test("submitted and pending changes match the seed record", async () => {
      const submitted = await p4.changes({ status: "submitted" });
      expect(submitted.map((change) => change.change)).toEqual(seeded.submitted.toReversed());
      const pending = (await p4.changes({ status: "pending" })).map((change) => change.change);
      expect(pending.toSorted()).toEqual(
        [seeded.pending, seeded.shelved, seeded.alicePending].toSorted(),
      );
    });

    test("the shelved change holds the binary file", async () => {
      const described = await p4.describe(seeded.shelved, { shelved: true });
      expect(described.files.map((file) => file.depotFile)).toEqual(["//depot/assets/logo.bin"]);
    });

    test("depot files and content are readable", async () => {
      const files = await p4.files(["//depot/..."]);
      expect(files.map((file) => file.depotFile).toSorted()).toEqual([
        "//depot/README.md",
        "//depot/assets/logo.bin",
        "//depot/src/app.ts",
        "//depot/src/util.ts",
      ]);
      const [readme] = await p4.print(["//depot/README.md#1"]);
      expect(new TextDecoder().decode(readme!.content)).toBe("# Sample\n\nA synthetic project.\n");
    });
  });
}
