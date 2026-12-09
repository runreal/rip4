import { realpathSync } from "node:fs";
import { SidecarTransport, type SidecarOptions } from "../src/index.ts";

// A packaging acceptance run uses exactly the released host binary while all
// P4 commands still get the isolated settings from their respective LabServer.
export function openTestHost(settings: SidecarOptions) {
  const exe = process.env.RIP4_TEST_HOST;
  return SidecarTransport.open({
    ...settings,
    ...(exe && !settings.hostCommand ? { hostCommand: [realpathSync(exe), "host"] } : {}),
  });
}
