import { describe, expect, test } from "vite-plus/test";
import {
  associateReviewContent,
  codeFenceFor,
  createAnchor,
  formatAgentFeedback,
  formatSingleFindingForAgent,
  OUTDATED_FEEDBACK_LABEL,
  reviewSide,
  type AiFinding,
  type FileDiff,
  type ReviewFeedbackContext,
  type ReviewThread,
} from "../src/index.ts";

function makeDiff(): FileDiff {
  const after = "const a = 1;\nconst b = foo();\nreturn a + b;\n";
  const diff: FileDiff = {
    depotFile: "//depot/main/src/calc.ts",
    localPath: "/ws/main/src/calc.ts",
    action: "edit",
    type: "text",
    oldLabel: "#1",
    newLabel: "workspace",
    binary: false,
    additions: 1,
    deletions: 0,
    patch: "@@ -1,2 +1,3 @@\n const a = 1;\n+const b = foo();\n return a + b;\n",
  };
  return associateReviewContent(diff, {
    new: reviewSide("workspace", Buffer.from(after), after, false),
  });
}

describe("agentic review feedback formatting", () => {
  test("codeFenceFor picks a fence longer than embedded backtick runs", () => {
    expect(codeFenceFor("const x = 1;")).toBe("```");
    expect(codeFenceFor("example:\n```ts\nx\n```")).toBe("````");
    expect(codeFenceFor("````\nfoo\n````")).toBe("`````");
  });

  test("formatAgentFeedback combines Perforce context, AI findings, manual notes, outdated labels, and Q&A", () => {
    const diff = makeDiff();
    const lineAnchor = createAnchor(
      { kind: "line", file: "k1", side: "new", start: 2, end: 2 },
      diff,
    );
    const context: ReviewFeedbackContext = {
      changeLabel: "Change 42 (pending)",
      changeNumber: 42,
      sourceKind: "pending",
      changeTitle: "Compute b safely",
      client: "dev-ws",
      workspaceRoot: "/ws/main",
      files: [
        {
          fileKey: "k1",
          depotPath: "//depot/main/src/calc.ts",
          localPath: "/ws/main/src/calc.ts",
        },
      ],
    };

    const finding: AiFinding = {
      id: "f-1",
      runId: "run-1",
      profileId: "builtin:default",
      profileLabel: "Default",
      model: "anthropic/claude-sonnet-4.5",
      severity: "important",
      kind: "concern",
      anchor: lineAnchor,
      title: "foo() may return undefined",
      fileLabel: "//depot/main/src/calc.ts",
      body: "Guard the result before adding to `a`.",
      reasoning: "foo() returns number | undefined when cache misses.",
      originalCode: "const b = foo();",
      suggestedCode: "const b = foo() ?? 0;\n// ```note```",
      status: "accepted",
      createdAt: 1000,
    };

    const globalFinding: AiFinding = {
      id: "f-global",
      runId: "run-1",
      profileId: "builtin:default",
      profileLabel: "Default",
      model: "anthropic/claude-sonnet-4.5",
      anchor: { kind: "change" },
      severity: "nit",
      kind: "comment",
      title: "Add unit test for missing cache",
      fileLabel: "Change",
      body: "Cover the fallback branch in calc.test.ts.",
      status: "accepted",
      createdAt: 1000,
    };

    const note: ReviewThread = {
      id: "n-1",
      kind: "suggestion",
      anchor: { kind: "file", file: "k1" },
      title: "//depot/main/src/calc.ts",
      resolved: false,
      messages: [
        { id: "m1", text: "Keep this helper pure." },
        { id: "m2", text: "Agreed, avoid mutating shared state." },
      ],
    };

    const md = formatAgentFeedback({
      schemaVersion: 1,
      context,
      summary: {
        correctness: "needs fixes before submit",
        explanation: "One nullability bug in calc.ts.",
        counts: { important: 1, nit: 1, preExisting: 0 },
      },
      findings: [finding, globalFinding],
      notes: [note],
      asks: [
        {
          id: "ask-1",
          question: "Can foo() throw?",
          answer: "No, it returns undefined on miss.",
          model: "anthropic/claude-sonnet-4.5",
          anchor: lineAnchor,
          fileLabel: "//depot/main/src/calc.ts",
          createdAt: 2000,
          includeInExport: true,
        },
      ],
      outdatedIds: ["f-1"],
    });

    expect(md).toContain("# Code Review Feedback");
    expect(md).toContain("**Review:** Change 42 (pending)");
    expect(md).toContain("**Workspace root:** `/ws/main`");
    expect(md).toContain("## Review Summary");
    expect(md).toContain("## Global Comments");
    expect(md).toContain("## `/ws/main/src/calc.ts`");
    expect(md).toContain("_Depot path: `//depot/main/src/calc.ts`_");
    // File comment appears before line comment.
    expect(md.indexOf("### File Comment")).toBeLessThan(md.indexOf("### Line 2 (new)"));
    expect(md).toContain(OUTDATED_FEEDBACK_LABEL);
    expect(md).toContain("**[AI · important · concern]** foo() may return undefined");
    expect(md).toContain("**Replaces:**");
    // Embedded triple backticks inside suggestedCode trigger a 4-backtick fence.
    expect(md).toContain("````\nconst b = foo() ?? 0;\n// ```note```\n````");
    expect(md).toContain("> Reply: Agreed, avoid mutating shared state.");
    expect(md).toContain("## Review Q&A");
    expect(md).toContain("**Q:** Can foo() throw?");

    const single = formatSingleFindingForAgent(finding, context, false);
    expect(single).toContain("foo() may return undefined");
    expect(single).not.toContain(OUTDATED_FEEDBACK_LABEL);
    expect(single).not.toContain("Keep this helper pure.");
  });
});
