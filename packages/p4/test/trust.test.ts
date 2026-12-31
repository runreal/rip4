// What a live server does not produce on demand: an unconfirmed save, a name
// lookup that hangs, and a list that arrives in parts. The live cases are in
// packages/core/test/certificate-host.test.ts and server-identity.test.ts.
import { expect, test, vi } from "vite-plus/test";

const dns = vi.hoisted(() => ({ lookup: vi.fn() }));
vi.mock("node:dns/promises", () => dns);

import { installTrust, trustedFingerprint } from "../src/auth.ts";
import { P4 } from "../src/client.ts";
import type { Output, Transport } from "../src/transport.ts";

const A = Array(20).fill("AA").join(":");
const B = Array(20).fill("BB").join(":");

function printing(...parts: string[]): P4 {
  const transport: Transport = {
    kind: "test",
    persistent: true,
    with: () => transport,
    close: async () => {},
    async *run(): AsyncGenerator<Output> {
      for (const part of parts) yield { kind: "text", data: new TextEncoder().encode(part) };
    },
  };
  return new P4(transport);
}

test("a save that Perforce does not confirm rejects, also without an error", async () => {
  await expect(installTrust(printing("Trust already established.\n"), A)).rejects.toThrow(
    "did not confirm",
  );
  await expect(installTrust(printing(), A)).rejects.toThrow("did not confirm");
  await installTrust(printing("Added trust for P4PORT 'ssl:h:1' (127.0.0.1:1)\n"), A);
});

test("a cancel ends a name lookup that does not answer", async () => {
  dns.lookup.mockReturnValue(new Promise(() => {}));
  const controller = new AbortController();
  const result = trustedFingerprint(
    printing(`127.0.0.1:1666 ${A}\n`),
    "ssl:slow.example.test:1666",
    controller.signal,
  );
  await vi.waitFor(() => expect(dns.lookup).toHaveBeenCalled());
  controller.abort(new Error("cancelled by the test"));
  await expect(result).rejects.toThrow("cancelled by the test");
});

test("a list is read across the parts it arrives in, and its first entry wins", async () => {
  const list = printing(`10.0.0.1:1666 ${A.slice(0, 20)}`, `${A.slice(20)}\n10.0.0.1:1666 ${B}\n`);
  expect(await trustedFingerprint(list, "ssl:10.0.0.1:1666")).toBe(A);
});
