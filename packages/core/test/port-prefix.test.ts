import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import { readFileSync, rmSync } from "node:fs";
import { CliTransport, type ConnectionSettings } from "@rip4/p4";
import { LabServer } from "@rip4/testkit";
import { openTestHost } from "../../p4-native/test/fixture-host.ts";
import { connect, resolveSettings } from "../src/index.ts";

let lab: LabServer;
let base: ConnectionSettings;
beforeAll(async () => {
  lab = await LabServer.start({ ssl: true });
  base = (await resolveSettings({ cwd: lab.base, env: lab.env() })).settings;
}, 30000);
afterAll(() => lab?.stop());

const transports = {
  native: (options: ConnectionSettings) => openTestHost(options),
  stock: (options: ConnectionSettings) =>
    new CliTransport({ ...options, executable: lab.toolchain.p4 }),
};

// Stock p4 2026.1 accepts every one of these as TLS on an IPv4 loopback address
// (ssl6 needs an IPv6 address, so it is covered by the parser test only).
for (const prefix of ["ssl", "ssl4", "ssl46", "ssl64", "SSL", "Ssl4"])
  for (const [name, open] of Object.entries(transports))
    test(`first-contact trust completes for ${prefix}: over ${name}`, async () => {
      const trustFile = base.env!.P4TRUST!;
      rmSync(trustFile, { force: true });
      const port = `${prefix}:127.0.0.1:${lab.port}`;
      const asked: string[] = [];
      const session = await connect(
        open,
        { ...base, port },
        {
          trust: (details) => {
            asked.push(details.port);
            return true;
          },
          prompt: () => {
            throw new Error("no password on a low-security fixture");
          },
        },
        { authenticate: false },
      );
      try {
        expect(asked).toEqual([port]);
        // P4TRUST is keyed by the address without the prefix.
        expect(readFileSync(trustFile, "utf8").startsWith(`127.0.0.1:${lab.port}=`)).toBe(true);
        expect(session.info.serverAddress).toBeTruthy();
      } finally {
        await session.close();
      }
    });
