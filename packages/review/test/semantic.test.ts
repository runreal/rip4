import { describe, expect, test } from "vite-plus/test";
import { timeBudget } from "@rip4/testkit";
import { analyzeSemanticDiff, extractSymbolName } from "../src/index.ts";

describe("analyzeSemanticDiff — D1: true identifier renames vs logic edits", () => {
  test("does not classify call-site substitutions like allow -> deny as renamed", () => {
    const patch = [
      "--- //depot/src/auth.ts#1",
      "+++ //depot/src/auth.ts#2",
      "@@ -10,3 +10,3 @@ export function checkAccess(user: User) {",
      " export function checkAccess(user: User) {",
      "-  return allow(user);",
      "+  return deny(user);",
      " }",
    ].join("\n");

    const res = analyzeSemanticDiff(patch, "//depot/src/auth.ts");
    expect(res.supported).toBe(true);
    expect(res.summary.renamed).toBe(0);
    expect(res.summary.logicEdits).toBe(1);
    expect(res.groups[0]!.changeKind).toBe("logic-edit");
    expect(res.groups[0]!.structuralOnly).toBe(false);
  });

  test("does not classify keyword, boolean, null, numeric, or string literal changes as renamed", () => {
    const cases: { name: string; del: string; add: string }[] = [
      { name: "boolean literal", del: "  const enabled = true;", add: "  const enabled = false;" },
      { name: "null to undefined", del: "  const val = null;", add: "  const val = undefined;" },
      { name: "hex numeric literal", del: "  const mask = 0x10;", add: "  const mask = 0x20;" },
      {
        name: "binary numeric literal",
        del: "  const bits = 0b101;",
        add: "  const bits = 0b110;",
      },
      {
        name: "string literal",
        del: '  const status = "deleted";',
        add: '  const status = "kept";',
      },
      {
        name: "call RHS in const decl",
        del: "  const res = allow(user);",
        add: "  const res = deny(user);",
      },
      {
        name: "conditional variable swap",
        del: "  if (isAdmin) return 1;",
        add: "  if (isGuest) return 1;",
      },
      {
        name: "non-bijective shadowing",
        del: "  const a = b;\n  return a;",
        add: "  const b = b;\n  return b;",
      },
    ];

    for (const tc of cases) {
      const delLines = tc.del.split("\n").map((l) => `-${l}`);
      const addLines = tc.add.split("\n").map((l) => `+${l}`);
      const patch = [
        "--- //depot/src/logic.ts#1",
        "+++ //depot/src/logic.ts#2",
        `@@ -1,${delLines.length + 1} +1,${addLines.length + 1} @@ export function fn() {`,
        ...delLines,
        ...addLines,
        " }",
      ].join("\n");

      const res = analyzeSemanticDiff(patch, "//depot/src/logic.ts");
      expect(res.summary.renamed, tc.name).toBe(0);
      expect(res.summary.logicEdits, tc.name).toBe(1);
      expect(res.groups[0]!.structuralOnly, tc.name).toBe(false);
    }
  });

  test("classifies genuine variable, function, and parameter renames as renamed", () => {
    const patch = [
      "--- //depot/src/rename.ts#1",
      "+++ //depot/src/rename.ts#2",
      "@@ -1,4 +1,4 @@ export function compute(items: number[]) {",
      " export function compute(items: number[]) {",
      "-  const totalVal = items.length;",
      "-  return totalVal;",
      "+  const itemCount = items.length;",
      "+  return itemCount;",
      " }",
      "@@ -10,3 +10,3 @@ export function oldHelper(x: number) {",
      "-export function oldHelper(x: number) {",
      "+export function newHelper(x: number) {",
      "   return x + 1;",
      " }",
      "@@ -20,3 +20,3 @@ export function greet(user: string) {",
      "-export function greet(user: string) {",
      "-  return format(user);",
      "+export function greet(person: string) {",
      "+  return format(person);",
      " }",
    ].join("\n");

    const res = analyzeSemanticDiff(patch, "//depot/src/rename.ts");
    expect(res.supported).toBe(true);
    expect(res.summary.renamed).toBe(3);
    expect(res.summary.logicEdits).toBe(0);
  });

  test("rejects partial rename where old identifier still appears in added lines", () => {
    const patch = [
      "--- //depot/src/partial.ts#1",
      "+++ //depot/src/partial.ts#2",
      "@@ -1,4 +1,4 @@ export function f() {",
      "-  const oldVal = 1;",
      "-  return oldVal + oldVal;",
      "+  const newVal = 1;",
      "+  return newVal + oldVal;",
      " }",
    ].join("\n");

    const res = analyzeSemanticDiff(patch, "//depot/src/partial.ts");
    expect(res.summary.renamed).toBe(0);
    expect(res.summary.logicEdits).toBe(1);
  });
});

describe("analyzeSemanticDiff — D2: significant whitespace is not reformatted", () => {
  test("treats Python indentation changes as logic edits, not reformatted", () => {
    const patch = [
      "--- //depot/src/flow.py#1",
      "+++ //depot/src/flow.py#2",
      "@@ -1,4 +1,4 @@ def run(cond):",
      " def run(cond):",
      "     if cond:",
      "         do_a()",
      "-    do_b()",
      "+        do_b()",
    ].join("\n");

    const res = analyzeSemanticDiff(patch, "//depot/src/flow.py");
    expect(res.supported).toBe(true);
    expect(res.language).toBe("python");
    expect(res.summary.reformatted).toBe(0);
    expect(res.summary.logicEdits).toBe(1);
    expect(res.groups[0]!.structuralOnly).toBe(false);
  });

  test("still classifies intra-line Python whitespace changes with identical indentation as reformatted", () => {
    const patch = [
      "--- //depot/src/fmt.py#1",
      "+++ //depot/src/fmt.py#2",
      "@@ -1,2 +1,2 @@ def run():",
      " def run():",
      "-    items = [ 1 , 2 , 3 ]",
      "+    items = [1, 2, 3]",
    ].join("\n");

    const res = analyzeSemanticDiff(patch, "//depot/src/fmt.py");
    expect(res.summary.reformatted).toBe(1);
    expect(res.summary.logicEdits).toBe(0);
  });

  test("preserves whitespace inside string literals", () => {
    const patch = [
      "--- //depot/src/str.ts#1",
      "+++ //depot/src/str.ts#2",
      "@@ -1,3 +1,3 @@ export function msg() {",
      '-  const a = "hello   world";',
      '-  const b = "x, y";',
      '+  const a = "hello world";',
      '+  const b = "x,y";',
      " }",
    ].join("\n");

    const res = analyzeSemanticDiff(patch, "//depot/src/str.ts");
    expect(res.summary.reformatted).toBe(0);
    expect(res.summary.logicEdits).toBe(1);
  });

  test("preserves statement-breaking newlines like return\\nx vs return x and line comments", () => {
    const cases: { name: string; del: string[]; add: string[] }[] = [
      { name: "return ASI", del: ["  return", "  x;"], add: ["  return x;"] },
      { name: "throw ASI", del: ["  throw", "  err;"], add: ["  throw err;"] },
      { name: "postfix ++ ASI", del: ["  a++", "  b;"], add: ["  a", "  ++b;"] },
      {
        name: "line comment swallowing code",
        del: ["  // note", "  doWork();"],
        add: ["  // note doWork();"],
      },
    ];

    for (const tc of cases) {
      const patch = [
        "--- //depot/src/asi.ts#1",
        "+++ //depot/src/asi.ts#2",
        `@@ -1,${tc.del.length + 1} +1,${tc.add.length + 1} @@ export function f() {`,
        ...tc.del.map((l) => `-${l}`),
        ...tc.add.map((l) => `+${l}`),
        " }",
      ].join("\n");

      const res = analyzeSemanticDiff(patch, "//depot/src/asi.ts");
      expect(res.summary.reformatted, tc.name).toBe(0);
      expect(res.summary.logicEdits, tc.name).toBe(1);
    }
  });

  test("still classifies harmless multi-line wrapping in TypeScript as reformatted", () => {
    const patch = [
      "--- //depot/src/wrap.ts#1",
      "+++ //depot/src/wrap.ts#2",
      "@@ -1,2 +1,6 @@ export function call() {",
      "-  invoke(alpha, beta, gamma);",
      "+  invoke(",
      "+    alpha,",
      "+    beta,",
      "+    gamma",
      "+  );",
      " }",
    ].join("\n");

    const res = analyzeSemanticDiff(patch, "//depot/src/wrap.ts");
    expect(res.summary.reformatted).toBe(1);
    expect(res.summary.logicEdits).toBe(0);
  });
});

describe("analyzeSemanticDiff — D3: sub-quadratic performance below size cap", () => {
  test("analyzes a 6,000-line patch with 1,000 delete and 1,000 add blocks well within time budget", () => {
    // Construct 1,000 pure-delete hunks + 1,000 pure-add hunks (6,000 diff lines, ~130 KB),
    // all below the 8,000-line / 512 KiB cap so full semantic analysis runs (no fallback).
    const lines: string[] = ["--- //depot/src/large.ts#1", "+++ //depot/src/large.ts#2"];
    let oldLine = 1;
    let newLine = 1;
    for (let i = 0; i < 1000; i++) {
      lines.push(`@@ -${oldLine},3 +${newLine},1 @@ // del ${i}`);
      lines.push(`-function removed_${i}(val_${i}: number) {`);
      lines.push(`-  return val_${i} * ${i + 1};`);
      lines.push(" const sep = 0;");
      oldLine += 3;
      newLine += 1;
    }
    for (let i = 0; i < 1000; i++) {
      lines.push(`@@ -${oldLine},1 +${newLine},3 @@ // add ${i}`);
      lines.push(" const sep = 0;");
      lines.push(`+function added_${i}(arg_${i}: string) {`);
      lines.push(`+  return arg_${i}.slice(${i + 1});`);
      oldLine += 1;
      newLine += 3;
    }
    const patch = lines.join("\n");
    expect(patch.length).toBeLessThan(512 * 1024);

    const start = performance.now();
    const res = analyzeSemanticDiff(patch, "//depot/src/large.ts");
    const elapsedMs = performance.now() - start;

    expect(res.supported).toBe(true);
    expect(res.parsed.lines.length).toBe(6000);
    expect(res.summary.deleted).toBe(1000);
    expect(res.summary.added).toBe(1000);
    // Previously took ~2,100 ms; should now finish well under 250 ms, and under 500 ms on CI.
    expect(elapsedMs).toBeLessThan(timeBudget(250, 2));
  });

  test("handles 1,000 exact moved blocks below size cap quickly", () => {
    const lines: string[] = ["--- //depot/src/moves.ts#1", "+++ //depot/src/moves.ts#2"];
    let oldLine = 1;
    let newLine = 1;
    for (let i = 0; i < 1000; i++) {
      lines.push(`@@ -${oldLine},3 +${newLine},1 @@`);
      lines.push(`-function moved_${i}(x: number) {`);
      lines.push(`-  return x + ${i};`);
      lines.push(" const sep = 0;");
      oldLine += 3;
      newLine += 1;
    }
    for (let i = 0; i < 1000; i++) {
      lines.push(`@@ -${oldLine},1 +${newLine},3 @@`);
      lines.push(" const sep = 0;");
      lines.push(`+function moved_${i}(x: number) {`);
      lines.push(`+  return x + ${i};`);
      oldLine += 1;
      newLine += 3;
    }
    const patch = lines.join("\n");

    const start = performance.now();
    const res = analyzeSemanticDiff(patch, "//depot/src/moves.ts");
    const elapsedMs = performance.now() - start;

    expect(res.supported).toBe(true);
    expect(res.summary.moved).toBe(1000);
    expect(elapsedMs).toBeLessThan(timeBudget(250, 2));
  });
});

describe("analyzeSemanticDiff — D4: symbol extraction and scoped grouping", () => {
  test("extractSymbolName rejects return/throw/await/new call expressions", () => {
    expect(extractSymbolName("  return foo(x);")).toBeUndefined();
    expect(extractSymbolName("  throw new Error(msg);")).toBeUndefined();
    expect(extractSymbolName("  await fetch(url);")).toBeUndefined();
    expect(extractSymbolName("  new Widget(1);")).toBeUndefined();
    expect(extractSymbolName("  else handle(x);")).toBeUndefined();

    // Real declarations still extract properly
    expect(extractSymbolName("export function handleRequest(req: Request) {")).toBe(
      "handleRequest",
    );
    expect(extractSymbolName("int Widget::render(const Frame& f) {")).toBe("Widget::render");
    expect(extractSymbolName("func (s *Server) Serve(ctx Context) {")).toBe("Server.Serve");
  });

  test("prefers hunk header over statements and local helpers inside function body", () => {
    const patch = [
      "--- //depot/src/handler.ts#1",
      "+++ //depot/src/handler.ts#2",
      "@@ -10,5 +10,5 @@ export function handleRequest(req: Request) {",
      "   if (!req.ok) {",
      "-    return fallback(req);",
      "+    throw new Error('bad request');",
      "   }",
      "@@ -30,4 +30,4 @@ export function handleRequest(req: Request) {",
      "-  const mapItem = (x: number) => x + 1;",
      "+  const mapItem = (x: number) => x * 2;",
      "   return items.map(mapItem);",
    ].join("\n");

    const res = analyzeSemanticDiff(patch, "//depot/src/handler.ts");
    expect(res.supported).toBe(true);
    expect(res.groups).toHaveLength(1);
    expect(res.groups[0]!.symbolName).toBe("handleRequest");
    expect(res.groups[0]!.hunkIndices).toEqual([0, 1]);
  });

  test("does not merge same-named methods in different classes", () => {
    const patch = [
      "--- //depot/src/views.ts#1",
      "+++ //depot/src/views.ts#2",
      "@@ -10,5 +10,5 @@ class Alpha {",
      "   render() {",
      "-    return 1;",
      "+    return 2;",
      "   }",
      "@@ -50,5 +50,5 @@ class Beta {",
      "   render() {",
      "-    return 3;",
      "+    return 4;",
      "   }",
    ].join("\n");

    const res = analyzeSemanticDiff(patch, "//depot/src/views.ts");
    expect(res.supported).toBe(true);
    expect(res.groups).toHaveLength(2);
    expect(res.groups[0]!.symbolName).toBe("Alpha.render");
    expect(res.groups[1]!.symbolName).toBe("Beta.render");
    expect(res.groups[0]!.hunkIndices).toEqual([0]);
    expect(res.groups[1]!.hunkIndices).toEqual([1]);
  });

  test("does not merge same-named methods when class headers are absent from patch", () => {
    const patch = [
      "--- //depot/src/views.ts#1",
      "+++ //depot/src/views.ts#2",
      "@@ -10,4 +10,4 @@",
      "   render() {",
      "-    return 1;",
      "+    return 2;",
      "   }",
      "@@ -50,4 +50,4 @@",
      "   render() {",
      "-    return 3;",
      "+    return 4;",
      "   }",
    ].join("\n");

    const res = analyzeSemanticDiff(patch, "//depot/src/views.ts");
    expect(res.supported).toBe(true);
    expect(res.groups).toHaveLength(2);
    expect(res.groups[0]!.hunkIndices).toEqual([0]);
    expect(res.groups[1]!.hunkIndices).toEqual([1]);
  });
});

describe("analyzeSemanticDiff — D5: no-newline-at-EOF markers do not split blocks", () => {
  test("classifies trailing-newline-only addition as reformatted, not added + deleted", () => {
    const patch = [
      "--- //depot/src/eof.ts#1",
      "+++ //depot/src/eof.ts#2",
      "@@ -1,2 +1,2 @@",
      " const a = 1;",
      "-const b = 2;",
      "\\ No newline at end of file",
      "+const b = 2;",
    ].join("\n");

    const res = analyzeSemanticDiff(patch, "//depot/src/eof.ts");
    expect(res.supported).toBe(true);
    expect(res.summary.reformatted).toBe(1);
    expect(res.summary.added).toBe(0);
    expect(res.summary.deleted).toBe(0);
    expect(res.summary.logicEdits).toBe(0);
  });

  test("keeps edit on final line without trailing newline as a single logic-edit block", () => {
    const patch = [
      "--- //depot/src/eof.ts#1",
      "+++ //depot/src/eof.ts#2",
      "@@ -1,2 +1,2 @@",
      " const a = 1;",
      "-const b = 2;",
      "\\ No newline at end of file",
      "+const b = 3;",
      "\\ No newline at end of file",
    ].join("\n");

    const res = analyzeSemanticDiff(patch, "//depot/src/eof.ts");
    expect(res.supported).toBe(true);
    expect(res.summary.logicEdits).toBe(1);
    expect(res.summary.added).toBe(0);
    expect(res.summary.deleted).toBe(0);
  });
});

describe("analyzeSemanticDiff — D6: exact move matches take priority over fuzzy matches", () => {
  test("an earlier fuzzy-matching delete block does not steal an add block from a later exact match", () => {
    const patch = [
      "--- //depot/src/order.ts#1",
      "+++ //depot/src/order.ts#2",
      "@@ -1,6 +1,2 @@ // first delete: nearly identical to addBlock (fuzzy match)",
      "-function helper(a: number, b: number) {",
      "-  const sum = a + b;",
      "-  const doubled = sum * 2;",
      "-  return doubled + 999;",
      "-}",
      " export const SEP1 = 1;",
      "@@ -20,6 +16,2 @@ // second delete: exact match to addBlock",
      "-function helper(a: number, b: number) {",
      "-  const sum = a + b;",
      "-  const doubled = sum * 2;",
      "-  return doubled + 1;",
      "-}",
      " export const SEP2 = 2;",
      "@@ -50,2 +42,6 @@ // single add block matching the second delete exactly",
      " export const END = 3;",
      "+function helper(a: number, b: number) {",
      "+  const sum = a + b;",
      "+  const doubled = sum * 2;",
      "+  return doubled + 1;",
      "+}",
    ].join("\n");

    const res = analyzeSemanticDiff(patch, "//depot/src/order.ts");
    expect(res.supported).toBe(true);
    expect(res.summary.moved).toBe(1);
    expect(res.summary.movedEdited).toBe(0);
    expect(res.summary.deleted).toBe(1);
    expect(res.summary.added).toBe(0);
  });
});
