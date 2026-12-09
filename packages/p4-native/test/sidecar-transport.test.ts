// The in-process FFI transport is exercised through the session host: the
// bun test runner itself holds descriptors above FD_SETSIZE, where P4API's
// select() fails ("select: socket: Invalid argument"). That failure is the
// reason the host process exists.
import { expect, test } from "vite-plus/test";
import { transportConformance } from "@rip4/p4/conformance";
import { HOST_SPAWN } from "../src/sidecar-transport.ts";
import { openTestHost } from "./fixture-host.ts";

transportConformance("P4API session host (node:ffi in a child process)", (_server, settings) =>
  openTestHost(settings),
);

// Windows-only effect (no console window per host), not observable on POSIX.
test("the session host is spawned hidden on Windows", () => {
  expect(HOST_SPAWN.windowsHide).toBe(true);
});
