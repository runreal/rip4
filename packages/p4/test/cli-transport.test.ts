import { expect, test } from "vite-plus/test";
import { CLI_SPAWN } from "../src/cli-transport.ts";
import { CliTransport } from "../src/index.ts";
import { transportConformance } from "./conformance.ts";

transportConformance(
  "stock p4 CLI (-G)",
  (server, settings) => new CliTransport({ ...settings, executable: server.toolchain.p4 }),
);

// Windows-only effect (no console window per p4 run), not observable on POSIX.
test("stock p4 is spawned hidden on Windows", () => {
  expect(CLI_SPAWN.windowsHide).toBe(true);
});
