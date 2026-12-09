import { expect, test } from "vite-plus/test";
import { createTwoFilesPatch } from "diff";
import {
  compareTexts,
  distinctLabels,
  lineIndex,
  lineTarget,
  parsePatch,
  placeOnLines,
  searchLines,
  wordEmphasis,
} from "../src/index.ts";

const patch = (before: string, after: string, context = 1) =>
  createTwoFilesPatch("a", "b", before, after, "", "", { context });

test("a patch parses into hunks and numbered lines, with change blocks paired in order", () => {
  const diff = parsePatch(
    patch(
      "one\ntwo\nthree\nfour\nfive\nsix\nseven\n",
      "one\nTWO\nthree\nfour\nfive\nSIX\nextra\nseven\n",
    ),
  );
  expect(diff.hunks.map((hunk) => [hunk.oldStart, hunk.newStart])).toEqual([
    [1, 1],
    [5, 5],
  ]);
  const text = diff.lines.map(
    (line) => `${line.kind[0]}${line.oldLine ?? "-"}/${line.newLine ?? "-"} ${line.text}`,
  );
  expect(text).toEqual([
    "c1/1 one",
    "d2/- two",
    "a-/2 TWO",
    "c3/3 three",
    "c5/5 five",
    "d6/- six",
    "a-/6 SIX",
    "a-/7 extra",
    "c7/8 seven",
  ]);
  // two <-> TWO and six <-> SIX are pairs; "extra" has no partner.
  expect(diff.lines[1]!.pair).toBe(2);
  expect(diff.lines[2]!.pair).toBe(1);
  expect(diff.lines[7]!.pair).toBeUndefined();
  expect(lineTarget(diff.lines[1])).toEqual({ side: "old", line: 2 });
  expect(lineTarget(diff.lines[2])).toEqual({ side: "new", line: 2 });
  expect(lineIndex(diff, "new", 7)).toBe(7);
  expect(lineIndex(diff, "old", 6)).toBe(5);
  expect(lineIndex(diff, "new", 4)).toBe(-1);
  const { placed, outside } = placeOnLines(
    diff,
    [
      { id: "a", side: "new" as const, line: 6 },
      { id: "b", side: "old" as const, line: 4 },
    ],
    (item) => item,
  );
  expect([...placed.entries()].map(([at, items]) => [at, items.map((item) => item.id)])).toEqual([
    [6, ["a"]],
  ]);
  expect(outside.map((item) => item.id)).toEqual(["b"]);
  expect(searchLines(diff, "six", 0)).toBe(5);
  expect(searchLines(diff, "ONE", 1)).toBe(0);
  expect(searchLines(diff, "ONE", 1, false)).toBe(-1);
});

test("a missing final newline is a marker line, and an empty patch has no lines", () => {
  const diff = parsePatch(patch("a\nb", "a\nc"));
  expect(diff.lines.filter((line) => line.kind === "marker").map((line) => line.text)).toEqual([
    "\\ No newline at end of file",
    "\\ No newline at end of file",
  ]);
  expect(parsePatch(undefined).lines).toEqual([]);
  expect(parsePatch(patch("same\n", "same\n")).hunks).toEqual([]);
});

test("word emphasis marks only the changed words, and gives up on unrelated lines", () => {
  const ranges = wordEmphasis("return value + 1;", "return value + 2;")!;
  const old = "return value + 1;",
    next = "return value + 2;";
  expect(ranges.old.map(([a, b]) => old.slice(a, b))).toEqual(["1"]);
  expect(ranges.new.map(([a, b]) => next.slice(a, b))).toEqual(["2"]);
  expect(wordEmphasis("completely different", "nothing alike here at all")).toBeUndefined();
  expect(wordEmphasis("x".repeat(500), "y".repeat(500))).toBeUndefined();
});

test("labels widen by folders only as far as they must to be distinct", () => {
  expect(
    distinctLabels([
      "//depot/main/src/a/util.h",
      "//depot/main/src/b/util.h",
      "//depot/main/src/engine.cpp",
      "//depot/rel/src/a/util.h",
    ]),
  ).toEqual(["main/src/a/util.h", "b/util.h", "engine.cpp", "rel/src/a/util.h"]);
});

test("two whole texts compare as one hunk that keeps every line", () => {
  const diff = compareTexts("a\nb\nc\nd\n", "a\nB\nc\nd\ne\n");
  expect(diff.hunks).toHaveLength(1);
  expect(diff.lines.map((line) => [line.kind, line.text, line.oldLine, line.newLine])).toEqual([
    ["context", "a", 1, 1],
    ["delete", "b", 2, undefined],
    ["add", "B", undefined, 2],
    ["context", "c", 3, 3],
    ["context", "d", 4, 4],
    ["add", "e", undefined, 5],
  ]);
  expect(diff.lines[1]!.pair).toBe(2);
  expect(compareTexts("same\n", "same\n").lines.map((line) => line.kind)).toEqual(["context"]);
  expect(compareTexts("", "").lines).toEqual([]);
});
