import { describe, expect, test } from "vite-plus/test";
import type { ShellDiff } from "@rip4/core";
import { clearSemanticDiffCache, diffRows, printable, semanticDiffRows } from "../src/diff-rows.ts";

function makeDiff(patch: string, depotFile = "//depot/main/app.ts"): ShellDiff {
  return {
    depotFile,
    action: "edit",
    type: "text",
    patch,
    binary: false,
    additions: 1,
    deletions: 1,
    oldLabel: "#1",
    newLabel: "work",
  };
}

describe("diffRows (B5)", () => {
  test("preserves pairIndex, word emphasis, and split alignment across No newline markers", () => {
    const patch = [
      "@@ -1,2 +1,2 @@",
      " keep",
      "-const value = oldName;",
      "\\ No newline at end of file",
      "+const value = newName;",
      "",
    ].join("\n");

    const layout = diffRows(makeDiff(patch));
    const delIdx = layout.rows.findIndex((r) => r.kind === "delete");
    const addIdx = layout.rows.findIndex((r) => r.kind === "add");
    expect(delIdx).toBeGreaterThan(-1);
    expect(addIdx).toBeGreaterThan(delIdx);
    expect(layout.rows[delIdx]!.pairIndex).toBe(addIdx);
    expect(layout.rows[addIdx]!.pairIndex).toBe(delIdx);

    // Word emphasis works on both sides.
    const delEmp = layout.emphasisFor(delIdx);
    const addEmp = layout.emphasisFor(addIdx);
    expect(delEmp?.length).toBeGreaterThan(0);
    expect(addEmp?.length).toBeGreaterThan(0);

    // Split view aligns the delete and add on the same pair row, followed by the marker note.
    const pairRowIdx = layout.splitRows.findIndex(
      (r) => r.kind === "pair" && r.left?.kind === "delete" && r.right?.kind === "add",
    );
    expect(pairRowIdx).toBeGreaterThan(-1);
    const pairRow = layout.splitRows[pairRowIdx]!;
    expect(pairRow.left?.text).toBe("const value = oldName;");
    expect(pairRow.right?.text).toBe("const value = newName;");
    expect(layout.splitEmphasisFor(pairRowIdx)?.left.length).toBeGreaterThan(0);
    expect(layout.splitEmphasisFor(pairRowIdx)?.right.length).toBeGreaterThan(0);
    expect(layout.splitRows[pairRowIdx + 1]?.kind).toBe("note");
    expect(layout.splitRows[pairRowIdx + 1]?.text).toContain("No newline");
  });

  test("makes CRLF-to-LF-only changes visibly distinct and preserves CR in rawText", () => {
    const patch = "@@ -1,1 +1,1 @@\n-hello\r\n+hello\n";
    const layout = diffRows(makeDiff(patch));

    const delRow = layout.rows.find((r) => r.kind === "delete")!;
    const addRow = layout.rows.find((r) => r.kind === "add")!;
    expect(delRow.text).toBe("hello␍");
    expect(addRow.text).toBe("hello");
    expect(delRow.text).not.toBe(addRow.text);
    expect(delRow.rawText).toBe("hello\r");
    expect(addRow.rawText).toBe("hello");

    // Word emphasis highlights the CR glyph on the deleted line.
    const delIdx = layout.rows.indexOf(delRow);
    expect(layout.emphasisFor(delIdx)?.length).toBeGreaterThan(0);
  });

  test("strips patch-level CRLF delimiters when the hunk header itself is CRLF-delimited", () => {
    const patch = "@@ -1,1 +1,1 @@\r\n-foo\r\n+bar\r\n";
    const layout = diffRows(makeDiff(patch));
    const delRow = layout.rows.find((r) => r.kind === "delete")!;
    const addRow = layout.rows.find((r) => r.kind === "add")!;
    expect(delRow.text).toBe("foo");
    expect(delRow.rawText).toBe("foo");
    expect(addRow.text).toBe("bar");
    expect(addRow.rawText).toBe("bar");
  });

  test("preserves unsanitised rawText (tabs and control chars) separately from display text", () => {
    const patch = "@@ -1,2 +1,2 @@\n \tindent\x07bell\n-\told\x00nul\n+\tnew\x1besc\n";
    const layout = diffRows(makeDiff(patch));

    const ctx = layout.rows.find((r) => r.kind === "context")!;
    const del = layout.rows.find((r) => r.kind === "delete")!;
    const add = layout.rows.find((r) => r.kind === "add")!;

    expect(ctx.text).toBe("    indent\ufffdbell");
    expect(ctx.rawText).toBe("\tindent\x07bell");
    expect(del.text).toBe("    old\ufffdnul");
    expect(del.rawText).toBe("\told\x00nul");
    expect(add.text).toBe("    new\ufffdesc");
    expect(add.rawText).toBe("\tnew\x1besc");

    // SplitSide also carries rawText.
    const splitPair = layout.splitRows.find((r) => r.kind === "pair" && r.left?.kind === "delete")!;
    expect(splitPair.left?.rawText).toBe("\told\x00nul");
    expect(splitPair.right?.rawText).toBe("\tnew\x1besc");
  });

  test("preserves bare empty lines inside a hunk without shifting line numbers", () => {
    const patch = ["@@ -10,4 +10,4 @@", " first", "", "-oldLine12", "+newLine12", " last", ""].join(
      "\n",
    );

    const layout = diffRows(makeDiff(patch));
    const codeRows = layout.rows.filter((r) => r.kind !== "hunk");
    expect(codeRows.map((r) => [r.kind, r.oldLine, r.newLine, r.text])).toEqual([
      ["context", 10, 10, "first"],
      ["context", 11, 11, ""],
      ["delete", 12, undefined, "oldLine12"],
      ["add", undefined, 12, "newLine12"],
      ["context", 13, 13, "last"],
    ]);
  });

  test("printable renders CR as U+240D, tabs as 4 spaces, and other controls as U+FFFD", () => {
    expect(printable("clean ascii")).toBe("clean ascii");
    expect(printable("\tline\r\x01")).toBe("    line␍\ufffd");
  });
});

describe("semanticDiffRows caching (C2)", () => {
  test("memoizes semantic diff results by (filePath, patch) across distinct ShellDiff instances", () => {
    clearSemanticDiffCache();
    const patch = [
      "@@ -1,3 +1,3 @@ function calc(x: number)",
      " export function calc(x: number) {",
      "-\treturn x + 1;",
      "+\treturn x + 2;",
      " }",
      "",
    ].join("\n");

    const diffA = makeDiff(patch, "//depot/main/calc.ts");
    const diffB = makeDiff(patch, "//depot/main/calc.ts");
    expect(diffA).not.toBe(diffB);

    const layoutA = semanticDiffRows(diffA, "src/calc.ts");
    const layoutB = semanticDiffRows(diffB, "src/calc.ts");
    expect(layoutB).toBe(layoutA);
    expect(layoutA.semantic.supported).toBe(true);

    // Raw text is preserved on semantic diff rows too.
    const delRow = layoutA.rows.find((r) => r.kind === "delete")!;
    expect(delRow.text).toBe("    return x + 1;");
    expect(delRow.rawText).toBe("\treturn x + 1;");

    // Different filePath on the same ShellDiff does not collide with the cached language.
    const unsupportedLayout = semanticDiffRows(diffA, "notes.txt");
    expect(unsupportedLayout).not.toBe(layoutA);
    expect(unsupportedLayout.semantic.supported).toBe(false);
  });
});
