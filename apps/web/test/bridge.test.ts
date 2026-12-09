import { expect, test } from "vite-plus/test";
import {
  answer,
  args,
  charset,
  handle,
  integer,
  mainCommand,
  networkEndpoint,
  profile,
  section,
  storageAction,
} from "../src/server/validate.ts";
import { boundedEnvelope } from "../src/shared/envelope.ts";

test("desktop endpoints cannot start a program or name a local resource", () => {
  for (const bad of [
    "rsh:/bin/true",
    "RSH:host:1666",
    "ssl:rsh:host:1666",
    "file:///tmp/anything",
    "perforce:0",
    "tcp:host:99999",
    "::1:1666",
    "http:host:1666",
    "localhost:1666\ncmd",
    "-localhost:1666",
  ])
    expect(() => networkEndpoint(bad)).toThrow();
  for (const good of [
    "hostname:1666",
    "ssl:[::1]:1666",
    "tcp:127.0.0.1:1666",
    "ssl4:hostname:1666",
    "ssl46:hostname:1666",
    "SSL64:[::1]:1666",
    "tcp6:[::1]:1666",
  ])
    expect(networkEndpoint(good)).toBe(good);
  expect(() => profile({ name: "Fixture", user: "me", port: "host:1666", cwd: "/tmp" })).toThrow();
});
test("IPC schema denies unrestricted payloads, URLs, paging and chunk sizes", () => {
  expect(() => boundedEnvelope("answer", ["id", "x".repeat(4097)])).toThrow();
  expect(() => boundedEnvelope("save", [{ name: "x".repeat(257) }])).toThrow();
  expect(() => boundedEnvelope("state", [[], "extra"])).toThrow();
  expect(() => answer("x\0")).toThrow();
  expect(() => args(["unexpected"], 0)).toThrow();
  expect(() => section("procs")).toThrow();
  expect(() => integer(-1)).toThrow();
  expect(() => integer(16, 15)).toThrow();
  expect(() => handle("file:///private")).toThrow();
});

test("a connection's charset is a bounded charset name in preload and in main", () => {
  const fields = { name: "Fixture", user: "me", port: "host:1666" };
  expect(profile({ ...fields, charset: "utf16le-bom" }).charset).toBe("utf16le-bom");
  expect(profile({ ...fields, client: "ws", charset: "iso8859-1" })).toEqual({
    ...fields,
    client: "ws",
    charset: "iso8859-1",
  });
  for (const bad of ["", "utf8;rm -rf /", "-utf8", "x".repeat(33), "utf 8", 8, "utf8\n"])
    expect(() => charset(bad)).toThrow();
  expect(() => profile({ ...fields, charset: "../../etc" })).toThrow();
  // Five fields fit the envelope; a sixth or a long charset does not.
  expect(() =>
    boundedEnvelope("save", [{ ...fields, client: "ws", charset: "utf8" }]),
  ).not.toThrow();
  expect(() => boundedEnvelope("save", [{ ...fields, charset: "x".repeat(257) }])).toThrow();
  expect(() =>
    boundedEnvelope("save", [{ ...fields, client: "ws", charset: "utf8", cwd: "/tmp" }]),
  ).toThrow();
  expect(() =>
    boundedEnvelope("edit", ["x".repeat(36), { ...fields, charset: "utf8" }]),
  ).not.toThrow();
});

test("only a known command id reaches main; nothing else runs", () => {
  for (const id of [
    "refresh",
    "next-workspace",
    "next-change",
    "previous-change",
    "cancel",
    "theme",
  ]) {
    expect(mainCommand(id)).toBe(id);
    expect(() => boundedEnvelope("command", [id])).not.toThrow();
  }
  // Window-only commands, unknown ids and anything shaped like a command line are refused.
  for (const bad of ["palette", "quit", "sync-workspace", "p4 sync", "refresh ", "", 1, null]) {
    expect(() => mainCommand(bad)).toThrow(/Unknown command/);
    expect(() => boundedEnvelope("command", [bad])).toThrow();
  }
  expect(() => boundedEnvelope("command", ["refresh", "extra"])).toThrow();
  expect(() => boundedEnvelope("storage", ["delete"])).toThrow();
  expect(storageAction("details")).toBe("details");
  expect(() => storageAction("open")).toThrow();
});
