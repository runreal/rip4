import { expect, test } from "vite-plus/test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { LabServer, seed } from "@rip4/testkit";
import { CliTransport, P4 } from "@rip4/p4";
import { openTestHost } from "../../p4-native/test/fixture-host.ts";
import {
  associateReviewContent,
  createAnchor,
  locateAnchor,
  reviewSide,
  ReviewSession,
} from "../src/index.ts";

function diff(after: string, raw = "#8", immutable = false) {
  return associateReviewContent(
    {
      depotFile: "//depot/�.txt",
      action: "edit",
      type: "text",
      oldLabel: "#8",
      newLabel: "@=321",
      additions: 0,
      deletions: 0,
      binary: false,
    },
    { new: reviewSide(raw, Buffer.from(after), after, immutable) },
  );
}

test("line ranges remap conservatively and preserve original positions and raw identity", () => {
  const source = diff("first\r\nfocus a\r\nfocus b\r\nlast\r\n", "raw:ff@=1");
  const anchor = createAnchor(
    { kind: "line", file: "raw:ff", start: 2, end: 3, side: "new" },
    source,
  );
  if (anchor.kind !== "line") throw new Error("Expected line anchor");
  const updated = diff("prepended\nfirst\nfocus a\nfocus b\nlast\n", "raw:ff@=1");
  expect(locateAnchor(anchor, updated)).toEqual({ start: 3, end: 4 });
  expect(locateAnchor(anchor, updated)).toEqual({ start: 3, end: 4 });
  expect(anchor.start).toBe(2);
  expect(locateAnchor(anchor, { ...source, summary: "Diff unavailable" })).toBe("unloaded");
  expect(locateAnchor(anchor, diff("first\nfocus altered\nfocus b\nlast\n", "raw:ff@=1"))).toBe(
    "outdated",
  );
  // A copy elsewhere without the context no longer hides the original (R13-1)...
  expect(
    locateAnchor(anchor, diff("first\nfocus a\nfocus b\nlast\nfocus a\nfocus b\n", "raw:ff@=1")),
  ).toEqual({ start: 2, end: 3 });
  // ...but a copy with the same context is ambiguous.
  expect(
    locateAnchor(
      anchor,
      diff("first\nfocus a\nfocus b\nlast\nfirst\nfocus a\nfocus b\nlast\n", "raw:ff@=1"),
    ),
  ).toBe("outdated");
  expect(locateAnchor(anchor, diff("unrelated\nfocus a\nfocus b\nunrelated\n", "raw:ff@=1"))).toBe(
    "outdated",
  );
  expect(locateAnchor(anchor, diff("first\nfocus a\nfocus b\nlast\n", "raw:fe@=1"))).toBe(
    "outdated",
  );
  expect(
    locateAnchor(anchor, diff("prepended\nfirst\nfocus a\nfocus b\nlast", "raw:ff@=1", true)),
  ).toBe("outdated");
  expect(() =>
    createAnchor({ kind: "line", file: "raw:ff", side: "new", start: 9, end: 9 }, source),
  ).toThrow("existing range");
});

test("notes on repeated lines re-anchor by their stored context and refuse ties", () => {
  const original = [
    "function a() {",
    "  if (x) {",
    "    return 1;",
    "  }",
    "}",
    "",
    "function b() {",
    "  if (y) {",
    "    return 2;",
    "  }",
    "}",
    "",
  ];
  const text = (lines: string[]) => lines.join("\n") + "\n";
  const source = diff(text(original));
  const line = (start: number, end = start) => {
    const anchor = createAnchor({ kind: "line", file: "k", side: "new", start, end }, source);
    if (anchor.kind !== "line") throw new Error("Expected line anchor");
    expect(anchor.unique).toBe(false);
    return anchor;
  };
  const braceB = line(11); // `}` closing b
  const innerA = line(4); // `  }` inside a
  const blank = line(6); // blank line between a and b
  const closeB = line(10, 11); // `  }` + `}` of b
  // A line inserted at the top, and an edit elsewhere in the file.
  const moved = text([
    "// header",
    ...original.slice(0, 2),
    "    return 10;",
    ...original.slice(3),
  ]);
  expect(locateAnchor(braceB, diff(moved))).toEqual({ start: 12, end: 12 });
  expect(locateAnchor(blank, diff(moved))).toEqual({ start: 7, end: 7 });
  expect(locateAnchor(closeB, diff(moved))).toEqual({ start: 11, end: 12 });
  // Its own context changed: `  }` of a is no longer provably the same line.
  expect(locateAnchor(innerA, diff(moved))).toBe("outdated");
  // A copy of b's closing lines and context elsewhere makes b's brace ambiguous...
  const copy = ["function c() {", "  if (y) {", "    return 2;", "  }", "}"];
  expect(locateAnchor(braceB, diff(text([...original, ...copy, ""])))).toBe("outdated");
  // ...while one that differs in a single context line leaves the original the best fit.
  expect(locateAnchor(braceB, diff(text([...original, ...copy])))).toEqual({
    start: 11,
    end: 11,
  });
  // Context that changed on one side only is not enough for a text that repeated.
  const edited = text([...original.slice(0, 11), "// trailer", ""]);
  expect(locateAnchor(braceB, diff(edited))).toBe("outdated");
  // The selected text itself is gone.
  expect(locateAnchor(blank, diff(text(original.filter((l) => l !== ""))))).toBe("outdated");
});

for (const native of [false, true]) {
  test(`${native ? "Native" : "CLI"}: stock shelf replacement reattaches exact UTF-16 text and retains old revision`, async () => {
    const lab = await LabServer.start();
    let owner: P4 | undefined;
    try {
      await seed(lab);
      const cwd = lab.workspaceRoot("dev-main"),
        client = "dev-main",
        user = "dev";
      const opt = { cwd, client, user };
      const cfg = { ...opt, port: lab.p4port, env: lab.env() };
      owner = new P4(
        native ? openTestHost(cfg) : new CliTransport({ ...cfg, executable: lab.toolchain.p4 }),
        { strict: true },
      );
      const stock = (args: string[]) => lab.p4(args, opt);
      // On non-Unicode Windows p4d, ANSI CP1252 turns CJK filenames into `?` (illegal on NTFS);
      // UTF-16 file content ("keep 雪") is still exercised identically on every OS.
      const file = join(
        cwd,
        process.platform === "win32" ? "annotation-utf16.txt" : "annotation-雪.txt",
      );
      const put = (lines: string) =>
        writeFile(file, Buffer.concat([Buffer.from([255, 254]), Buffer.from(lines, "utf16le")]));
      const initial = String(await owner.createChange("Initial annotation corpus"));
      await put("first\r\nkeep 雪\r\nbase\r\nlast\r\n");
      await stock(["add", "-t", "utf16", "-c", initial, file]);
      await stock(["submit", "-c", initial]);
      const change = await owner.createChange("Annotation corpus shelf");
      await stock(["edit", "-c", String(change), file]);
      await put("first\r\nkeep 雪\r\noriginal note\r\nlast\r\n");
      await stock(["shelve", "-c", String(change)]);
      const signal = new AbortController().signal;
      const review = () =>
        ReviewSession.open(owner!, { kind: "shelved", change }, { server: lab.p4port }, signal);
      const first = await review();
      const key = first.files[0]!.identity.key;
      const original = await first.load(key, signal);
      expect(original.patch).toContain("keep 雪");
      const stable = createAnchor(
        { kind: "line", file: key, side: "new", start: 2, end: 2 },
        original,
      );
      const altered = createAnchor(
        { kind: "line", file: key, side: "new", start: 3, end: 3 },
        original,
      );
      const old = createAnchor(
        { kind: "line", file: key, side: "old", start: 3, end: 3 },
        original,
      );
      if (stable.kind !== "line" || old.kind !== "line" || altered.kind !== "line")
        throw new Error("Expected lines");
      await put("inserted\r\nfirst\r\nkeep 雪\r\nreplacement\r\nlast\r\n");
      await stock(["shelve", "-f", "-c", String(change)]);
      const current = await (await review()).load(key, signal);
      expect(locateAnchor(stable, current)).toEqual({ start: 3, end: 3 });
      expect(locateAnchor(altered, current)).toBe("outdated");
      expect(locateAnchor(old, current)).toEqual({ start: 3, end: 3 });
      // Remove a target with an identical copy in a different context.
      await put("first\r\nreplacement\r\nlast\r\nelsewhere\r\nkeep 雪\r\nunrelated\r\n");
      await stock(["shelve", "-f", "-c", String(change)]);
      expect(locateAnchor(stable, await (await review()).load(key, signal))).toBe("outdated");
    } finally {
      await owner?.transport.close();
      await lab.stop();
    }
  }, 25_000);
}
