// The FFI transport is exercised through the session host: a test runner can hold
// descriptors above FD_SETSIZE, where P4API's select() fails ("select: socket:
// Invalid argument"). That failure is the reason the host process exists.
import { expect, test } from "vite-plus/test";
import { transportConformance } from "@rip4/p4/conformance";
import { HOST_SPAWN, hostEnvironment } from "../src/sidecar-transport.ts";
import { openTestHost } from "./fixture-host.ts";

transportConformance("P4API session host (ffi-rs in a child process)", (_server, settings) =>
  openTestHost(settings),
);

// Windows-only effect (no console window per host), not observable on POSIX.
test("the session host is spawned hidden on Windows", () => {
  expect(HOST_SPAWN.windowsHide).toBe(true);
});

test("a cleaned host environment still names the library and Electron's Node mode", () => {
  const env = { HOME: "/home/x" };
  const ambient = process.env.RIP4_LIBP4X_PATH;
  delete process.env.RIP4_LIBP4X_PATH;
  expect(hostEnvironment(env, undefined, false)).toEqual(env);
  expect(hostEnvironment(env, "/app/libp4x.so", false)).toEqual({
    ...env,
    RIP4_LIBP4X_PATH: "/app/libp4x.so",
  });
  expect(hostEnvironment(env, undefined, true)).toEqual({ ...env, ELECTRON_RUN_AS_NODE: "1" });
  expect(hostEnvironment(undefined, undefined, false)).toEqual(process.env);
  try {
    process.env.RIP4_LIBP4X_PATH = "/ambient.so";
    const named = { ...env, RIP4_LIBP4X_PATH: "/named.so" };
    expect(hostEnvironment(named, undefined, false)).toEqual(named);
    expect(hostEnvironment(env, undefined, false).RIP4_LIBP4X_PATH).toBe("/ambient.so");
  } finally {
    if (ambient === undefined) delete process.env.RIP4_LIBP4X_PATH;
    else process.env.RIP4_LIBP4X_PATH = ambient;
  }
});
