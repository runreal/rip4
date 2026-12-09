import { describe as suite, expect, test } from "vite-plus/test";
import { describe, type Consent } from "../src/server/platform.ts";

suite("consent wording", () => {
  test("every kind names its accepting action", () => {
    const all: Consent[] = [
      { kind: "remove", name: "prod" },
      { kind: "local-root", port: "ssl:p4:1666", client: "ws", root: "/w" },
      { kind: "trust", port: "ssl:p4:1666", fingerprint: "AA:BB" },
      { kind: "write", title: "Sync", notice: "n", rows: [{ label: "a" }], count: 1 },
      { kind: "merge", result: "r" },
      { kind: "swarm", message: "m", detail: "d", accept: "Publish" },
    ];
    for (const consent of all) {
      const text = describe(consent);
      expect(text.title.length).toBeGreaterThan(0);
      expect(text.accept.length).toBeGreaterThan(0);
    }
  });

  test("inputs are bounded", () => {
    const long = "x".repeat(10_000);
    expect(describe({ kind: "remove", name: long }).message.length).toBeLessThan(200);
    expect(describe({ kind: "trust", port: long, fingerprint: long }).detail.length).toBeLessThan(
      600,
    );
    expect(describe({ kind: "merge", result: long }).detail.length).toBe(1100);
    expect(
      describe({ kind: "write", title: "t", notice: long, rows: [], count: 0 }).detail.length,
    ).toBeLessThan(1700);
  });

  test("a write lists rows and counts what is left out", () => {
    const text = describe({
      kind: "write",
      title: "Revert",
      notice: "Revert 3 files",
      rows: [{ label: "//a", detail: "edit" }, { label: "//b" }],
      count: 3,
    });
    expect(text.detail).toContain("//a · edit\n//b");
    expect(text.detail).toContain("…and 1 more of 3");
  });
});
