// Trust for a server whose certificate chains to a trusted CA but names another
// host than P4PORT: P4API adds a part to the unknown-key error, and `trust -i`
// reports it as a failure although it saves the fingerprint.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vite-plus/test";
import {
  CliTransport,
  P4,
  P4CommandError,
  installTrust,
  trustIssue,
  type ConnectionSettings,
} from "@rip4/p4";
import { LabServer } from "@rip4/testkit";
import { openTestHost } from "../../p4-native/test/fixture-host.ts";
import { connect } from "../src/index.ts";

const fixture = (name: string) => join(import.meta.dirname, "fixtures", name);
const WRONG = "00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33";
const MISMATCH = /^Certificate's subject \(other\.example\.test\) doesn't match P4PORT \(/m;

let lab: LabServer;
let trustFiles = 0;
beforeAll(async () => {
  lab = await LabServer.start({
    ssl: {
      key: readFileSync(fixture("other-host-key.pem"), "utf8"),
      certificate: readFileSync(fixture("other-host-cert.pem"), "utf8"),
    },
  });
  // P4ENVIRO sets the client's CA file, so no system trust store is involved.
  writeFileSync(lab.env().P4ENVIRO!, `ssl.client.ca.path=${fixture("other-host-ca.pem")}\n`);
}, 30000);
afterAll(() => lab?.stop());

/** Each check gets its own trust file; tests connect anew after each change to it. */
function newSettings(): ConnectionSettings & { env: Record<string, string> } {
  const env = { ...lab.env(), P4TRUST: join(lab.base, `trust-${++trustFiles}`) };
  return { port: lab.p4port, user: "dev", cwd: lab.base, env };
}

describe.each([
  { name: "session host", native: true, open: (s: ConnectionSettings) => openTestHost(s) },
  {
    name: "stock CLI",
    native: false,
    open: (s: ConnectionSettings) => new CliTransport({ ...s, executable: lab.toolchain.p4 }),
  },
])("a CA-signed certificate for another host ($name)", ({ native, open }) => {
  async function using<T>(settings: ConnectionSettings, body: (p4: P4) => Promise<T>): Promise<T> {
    const p4 = new P4(open(settings));
    try {
      return await body(p4);
    } finally {
      await p4.close();
    }
  }
  const failure = (settings: ConnectionSettings, body: (p4: P4) => Promise<unknown>) =>
    using(settings, (p4) =>
      body(p4).then(
        () => undefined,
        (error: unknown) => error,
      ),
    );
  const probe = (p4: P4) => p4.run("info", ["-s"]);
  async function serverFingerprint(): Promise<string> {
    const issue = trustIssue(await failure(newSettings(), probe));
    expect(issue?.kind).toBe("unknown");
    return issue!.fingerprint;
  }

  test("is an unknown key with its fingerprint", async () => {
    const error = (await failure(newSettings(), probe)) as P4CommandError;
    expect(error).toBeInstanceOf(P4CommandError);
    // Without this the lab CA was not used and the test would prove nothing.
    expect(error.messages).toHaveLength(1);
    expect(error.messages[0]!.text).toMatch(MISMATCH);
    if (native) expect(error.messages[0]).toMatchObject({ id: 3150, ids: [3150, 3120] });
    expect(trustIssue(error)).toEqual({
      kind: "unknown",
      fingerprint: expect.stringMatching(/^(?:[A-F0-9]{2}:){19}[A-F0-9]{2}$/),
    });
  });

  test("the right pin is saved and a new connection works", async () => {
    const fingerprint = await serverFingerprint();
    const settings = newSettings();
    await using(settings, (p4) => installTrust(p4, fingerprint));
    expect(await failure(settings, probe)).toBeUndefined();
  });

  test("a wrong pin is saved as given and a new connection reports a changed key", async () => {
    const fingerprint = await serverFingerprint();
    const settings = newSettings();
    await using(settings, (p4) => installTrust(p4, WRONG));
    const saved = readFileSync(settings.env.P4TRUST!, "utf8");
    expect(saved).toContain(WRONG);
    expect(saved).not.toContain(fingerprint);
    expect(trustIssue(await failure(settings, probe))).toEqual({ kind: "changed", fingerprint });
    // Replacing a pin that does not match the server is still reported.
    const replaced = await failure(settings, (p4) => installTrust(p4, fingerprint));
    expect(trustIssue(replaced)).toEqual({ kind: "changed", fingerprint });
  });

  test("a pin that could not be saved rejects", async () => {
    const fingerprint = await serverFingerprint();
    const settings = newSettings();
    writeFileSync(join(lab.base, "not-a-directory"), "");
    settings.env.P4TRUST = join(lab.base, "not-a-directory", "trust");
    const error = (await failure(settings, (p4) =>
      installTrust(p4, fingerprint),
    )) as P4CommandError;
    expect(error).toBeInstanceOf(P4CommandError);
    // Both the notice and the reason are kept.
    expect(error.messages.map((message) => message.generic)).toEqual([38, 33]);
    expect(existsSync(settings.env.P4TRUST)).toBe(false);
  });

  test("connecting asks once for trust, then connects", async () => {
    const settings = newSettings();
    const asked: string[] = [];
    const session = await connect(
      open,
      settings,
      {
        trust: ({ fingerprint }) => asked.push(fingerprint) > 0,
        prompt: () => {
          throw new Error("unexpected password prompt");
        },
      },
      { authenticate: false },
    );
    await session.close();
    expect(asked).toHaveLength(1);
    expect(readFileSync(settings.env.P4TRUST!, "utf8")).toContain(asked[0]);
  });
});
