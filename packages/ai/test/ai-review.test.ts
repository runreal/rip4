import { afterAll, describe, expect, test } from "vite-plus/test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FxEngine, FxEngineTurn, FxHostTool, FxTurnEvent } from "libfx/node";
import { associateReviewContent, reviewSide, type FileDiff } from "@rip4/review";
import {
  BUILTIN_REVIEW_PROFILES,
  buildLibfxEngineOptions,
  composeReviewInstructions,
  loadCustomReviewProfiles,
  loadWorkspaceProjectRules,
  readWorkspaceFileSafely,
  runAskAbout,
  runCodeReview,
  searchWorkspaceSafely,
  verifyProviderConnection,
  type AiProviderConfig,
  type CreateEngineFn,
} from "../src/index.ts";

const tempDirs: string[] = [];
afterAll(async () => {
  for (const dir of tempDirs) await rm(dir, { recursive: true, force: true });
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

describe("workspace read security jail", () => {
  test("reads regular files inside root and blocks traversal, symlinks, and binaries", async () => {
    const root = await makeTempDir("rip4-ai-ws-");
    const outside = await makeTempDir("rip4-ai-out-");
    await mkdir(join(root, "src"), { recursive: true });
    await writeFile(join(root, "src/app.ts"), "export const answer = 42;\n");
    await writeFile(join(root, "REVIEW.md"), "Always check error paths.\n");
    await writeFile(join(root, "bin.dat"), Buffer.from([0, 1, 2, 3]));
    await writeFile(join(outside, "secret.txt"), "top-secret");
    await symlink(join(outside, "secret.txt"), join(root, "src/escape.txt"));

    const ok = await readWorkspaceFileSafely(root, "src/app.ts");
    expect(ok.relativePath).toBe("src/app.ts");
    expect(ok.content).toContain("answer = 42");

    await expect(readWorkspaceFileSafely(root, "../secret.txt")).rejects.toThrow(/escapes/i);
    await expect(readWorkspaceFileSafely(root, "src/escape.txt")).rejects.toThrow(/symlink/i);
    await expect(readWorkspaceFileSafely(root, "bin.dat")).rejects.toThrow(/binary/i);

    const search = await searchWorkspaceSafely(root, "answer");
    expect(search.matches).toEqual([
      { path: "src/app.ts", line: 1, text: "export const answer = 42;" },
    ]);

    const rules = await loadWorkspaceProjectRules(root);
    expect(rules).toContain("REVIEW.md");
    expect(rules).toContain("Always check error paths.");
  });
});

describe("review profiles", () => {
  test("loads custom markdown profiles with frontmatter and appends reporting contract", async () => {
    const dir = await makeTempDir("rip4-ai-profiles-");
    await writeFile(
      join(dir, "perf-check.md"),
      "---\nname: Hot Path Audit\ndescription: Check allocations\n---\nInspect loops carefully.\n",
    );
    const custom = await loadCustomReviewProfiles(dir);
    expect(custom).toHaveLength(1);
    expect(custom[0]).toMatchObject({
      id: "user:perf-check",
      label: "Hot Path Audit",
      description: "Check allocations",
      source: "user",
    });

    const instructions = composeReviewInstructions({
      profile: custom[0]!,
      allowWorkspaceRead: true,
      projectRules: "No console.log in prod.",
    });
    expect(instructions).toContain("Inspect loops carefully.");
    expect(instructions).toContain("No console.log in prod.");
    expect(instructions).toContain("report_finding");
    expect(instructions).toContain("finish_review");
  });
});

describe("libfx option mapping & provider verification", () => {
  test("maps AI Gateway and OpenAI-compatible providers cleanly", () => {
    const gw: AiProviderConfig = {
      id: "gateway",
      name: "AI Gateway",
      kind: "gateway",
      model: "anthropic/claude-sonnet-4.5",
      effort: "high",
    };
    const gwOpts = buildLibfxEngineOptions({
      provider: gw,
      apiKey: "gw-test-key",
      instructions: "Review carefully",
      tools: [],
    });
    expect(gwOpts.provider).toBe("gateway");
    expect(gwOpts.apiKey).toBe("gw-test-key");
    expect(gwOpts.model).toEqual({ id: "anthropic/claude-sonnet-4.5", effort: "high" });

    const oa: AiProviderConfig = {
      id: "openai",
      name: "OpenAI",
      kind: "openai-compatible",
      baseUrl: "https://api.openai.com/v1",
      model: "gpt-4.1",
    };
    const oaOpts = buildLibfxEngineOptions({
      provider: oa,
      apiKey: "sk-test",
      instructions: "Review carefully",
      tools: [],
    });
    expect(typeof oaOpts.provider).toBe("object");
    expect((oaOpts.provider as { baseUrl: string }).baseUrl).toBe("https://api.openai.com/v1");
  });

  test("verifyProviderConnection checks OpenAI-compatible /models endpoint", async () => {
    const provider: AiProviderConfig = {
      id: "local",
      name: "Local Router",
      kind: "openai-compatible",
      baseUrl: "http://localhost:11434/v1",
      model: "qwen3-coder",
      requiresApiKey: false,
    };
    const res = await verifyProviderConnection(provider, undefined, {
      fetch: async (url) => {
        expect(url).toBe("http://localhost:11434/v1/models");
        return new Response(JSON.stringify({ data: [{ id: "qwen3-coder" }] }), { status: 200 });
      },
    });
    expect(res.ok).toBe(true);
    expect(res.models).toEqual(["qwen3-coder"]);
  });
});

describe("runCodeReview and runAskAbout with read-only tools", () => {
  test("streams tool calls, anchors findings, and produces summary", async () => {
    const ws = await makeTempDir("rip4-ai-run-");
    const filePath = join(ws, "calc.ts");
    const after = "export function add(a: number, b: number) {\n  return a - b;\n}\n";
    await writeFile(filePath, after);

    const diff: FileDiff = associateReviewContent(
      {
        depotFile: "//depot/main/calc.ts",
        localPath: filePath,
        action: "edit",
        type: "text",
        oldLabel: "#1",
        newLabel: "workspace",
        binary: false,
        additions: 1,
        deletions: 1,
        patch:
          "@@ -1,3 +1,3 @@\n export function add(a: number, b: number) {\n-  return a + b;\n+  return a - b;\n }\n",
      },
      { new: reviewSide("workspace", Buffer.from(after), after, false) },
    );

    const fakeCreateEngine: CreateEngineFn = async (opts) => {
      const tools = (opts.tools as readonly FxHostTool[]) ?? [];
      const byName = new Map(tools.map((t) => [t.name, t]));
      // Verify strictly read-only toolset: no shell or write tools.
      expect([...byName.keys()].sort()).toEqual([
        "finish_review",
        "get_file_diff",
        "list_changed_files",
        "read_file_lines",
        "report_finding",
        "search_workspace",
      ]);

      const engine: FxEngine = {
        sessionId: "test-session",
        prompt(_input, promptOpts) {
          const signal = promptOpts?.signal ?? new AbortController().signal;
          const events: FxTurnEvent[] = [];
          const run = async (): Promise<void> => {
            const ctx = { signal, executionId: "e1", sessionId: "test-session" };
            events.push({ type: "tool_start", id: "1", name: "list_changed_files" });
            const listed = await byName.get("list_changed_files")!.execute({}, ctx);
            expect((listed as { totalFiles: number }).totalFiles).toBe(1);
            events.push({ type: "tool_end", id: "1", name: "list_changed_files", isError: false });

            events.push({ type: "tool_start", id: "2", name: "get_file_diff" });
            const patchOut = await byName
              .get("get_file_diff")!
              .execute({ file: "//depot/main/calc.ts" }, ctx);
            expect(String(patchOut)).toContain("return a - b");
            events.push({ type: "tool_end", id: "2", name: "get_file_diff", isError: false });

            events.push({ type: "tool_start", id: "3", name: "report_finding" });
            await byName.get("report_finding")!.execute(
              {
                severity: "important",
                kind: "concern",
                file: "//depot/main/calc.ts",
                side: "new",
                startLine: 2,
                endLine: 2,
                title: "add() subtracts instead of adding",
                body: "Line 2 returns `a - b` instead of `a + b`.",
                reasoning: "Function name and prior revision both add.",
                suggestedCode: "  return a + b;",
                confidence: 0.99,
              },
              ctx,
            );
            events.push({ type: "tool_end", id: "3", name: "report_finding", isError: false });

            events.push({ type: "tool_start", id: "4", name: "finish_review" });
            await byName.get("finish_review")!.execute(
              {
                correctness: "needs fixes before submit",
                explanation: "Found an arithmetic sign inversion in add().",
                confidence: 0.99,
              },
              ctx,
            );
            events.push({ type: "tool_end", id: "4", name: "finish_review", isError: false });
          };

          const done = run();
          const turn: FxEngineTurn = {
            id: "turn-1",
            result: done.then(() => ({
              stopReason: "end_turn",
              usage: { inputTokens: 120, outputTokens: 60 },
            })),
            cancel() {},
            steer() {
              throw new Error("not used");
            },
            async withdraw() {
              return "already_placed";
            },
            async *[Symbol.asyncIterator]() {
              await done;
              for (const ev of events) yield ev;
            },
          };
          return turn;
        },
        resume: () => null,
        followUp() {
          throw new Error("not used");
        },
        checkpoint: async () => new Uint8Array(),
        close: async () => {},
      };
      return engine;
    };

    const seenFindingIds: string[] = [];
    const result = await runCodeReview({
      provider: {
        id: "gateway",
        name: "AI Gateway",
        kind: "gateway",
        model: "anthropic/claude-sonnet-4.5",
      },
      apiKey: "test-key",
      profile: BUILTIN_REVIEW_PROFILES[0]!,
      scope: "change",
      changeLabel: "Change 10 (pending)",
      workspaceRoot: ws,
      allowWorkspaceRead: true,
      includeProjectRules: true,
      maxTurns: 8,
      maxFilesPerRun: 20,
      files: [
        {
          key: "k-calc",
          depotPath: "//depot/main/calc.ts",
          localPath: filePath,
          action: "edit",
          type: "text",
          oldLabel: "#1",
          newLabel: "workspace",
        },
      ],
      loadDiff: async () => diff,
      onEvent: (ev) => {
        if (ev.type === "finding") seenFindingIds.push(ev.finding.id);
      },
      createEngine: fakeCreateEngine,
    });

    expect(seenFindingIds).toHaveLength(1);
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]).toMatchObject({
      severity: "important",
      kind: "concern",
      title: "add() subtracts instead of adding",
      originalCode: "  return a - b;",
      suggestedCode: "  return a + b;",
      anchor: { kind: "line", file: "k-calc", side: "new", start: 2, end: 2 },
    });
    expect(result.summary.counts).toEqual({ important: 1, nit: 0, preExisting: 0 });
    expect(result.run.usage).toEqual({ inputTokens: 120, outputTokens: 60 });
  });

  test("runAskAbout streams a read-only answer with no write tools", async () => {
    const fakeCreateEngine: CreateEngineFn = async (opts) => {
      const tools = (opts.tools as readonly FxHostTool[]) ?? [];
      expect(tools.some((t) => t.name === "report_finding")).toBe(false);
      return {
        sessionId: "ask-1",
        prompt() {
          return {
            id: "turn-ask",
            result: Promise.resolve({
              stopReason: "end_turn",
              usage: { inputTokens: 50, outputTokens: 20 },
            }),
            cancel() {},
            steer() {
              throw new Error("not used");
            },
            withdraw: async () => "already_placed",
            async *[Symbol.asyncIterator]() {
              yield { type: "text_delta", delta: "Line 2 subtracts " };
              yield { type: "text_delta", delta: "instead of adding." };
            },
          };
        },
        resume: () => null,
        followUp() {
          throw new Error("not used");
        },
        checkpoint: async () => new Uint8Array(),
        close: async () => {},
      };
    };

    const chunks: string[] = [];
    const res = await runAskAbout({
      provider: {
        id: "openai",
        name: "OpenAI",
        kind: "openai-compatible",
        baseUrl: "https://api.openai.com/v1",
        model: "gpt-4.1",
      },
      apiKey: "sk-test",
      question: "Why is this wrong?",
      changeLabel: "Change 10 (pending)",
      selectedContext: "File: //depot/main/calc.ts (new L2)",
      allowWorkspaceRead: false,
      includeProjectRules: false,
      maxTurns: 4,
      maxFilesPerRun: 10,
      files: [],
      loadDiff: async () => {
        throw new Error("unused");
      },
      onEvent: (ev) => {
        if (ev.type === "text_delta") chunks.push(ev.delta);
      },
      createEngine: fakeCreateEngine,
    });
    expect(chunks.join("")).toBe("Line 2 subtracts instead of adding.");
    expect(res.answer).toBe("Line 2 subtracts instead of adding.");
  });
});
