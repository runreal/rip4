import { expect, test } from "vite-plus/test";
import { parsePort } from "../src/index.ts";

// Expectations follow stock p4 2026.1 behaviour recorded in src/port.ts.
test("every tcp and ssl family prefix is recognised, case-insensitively", () => {
  for (const family of ["", "4", "6", "46", "64"] as const) {
    for (const [protocol, tls] of [
      ["ssl", true],
      ["tcp", false],
    ] as const) {
      for (const spelling of [protocol, protocol.toUpperCase()]) {
        expect(parsePort(`${spelling}${family}:host.example:1666`)).toEqual({
          protocol,
          tls,
          family,
          prefixed: true,
          address: "host.example:1666",
        });
      }
    }
  }
  expect(parsePort("ssl64:[::1]:1666").address).toBe("[::1]:1666");
});

test("values without an exact prefix are plain TCP addresses", () => {
  for (const port of ["host:1666", "1666", "tls:host:1666", "ssl7:host:1666", " ssl:host:1666"])
    expect(parsePort(port)).toEqual({
      protocol: "tcp",
      tls: false,
      family: "",
      prefixed: false,
      address: port,
    });
  // Only one prefix is stripped; stock p4 fails to resolve the remainder.
  expect(parsePort("ssl46:tcp:host:1666")).toMatchObject({ tls: true, address: "tcp:host:1666" });
});

test("rsh is a command, not a network address", () => {
  expect(parsePort("rsh:/bin/true")).toMatchObject({
    protocol: "rsh",
    tls: false,
    address: "/bin/true",
  });
});
