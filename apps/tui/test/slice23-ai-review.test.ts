import { afterAll, describe, expect, test } from "vite-plus/test";
import { waitMs } from "./timing.ts";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createTestApp } from "tui";
import {
  AiConfigStore,
  AiSecretStore,
  associateReviewContent,
  reviewSide,
  ShellController,
  UiStateStore,
  type AiFindingView,
  type CreateEngineFn,
  type FileDiff,
  type KeychainBackend,
  type ReviewSession,
  type ShellSource,
} from "@rip4/core";
import { runAiCli } from "../src/ai-cli.ts";
import { diffRows, withInlineAnnotations } from "../src/diff-rows.ts";
import { createProtoView } from "../src/view.ts";

const tempDirs: string[] = [];
afterAll(async () => {
  for (const dir of tempDirs) await rm(dir, { recursive: true, force: true });
});

function createMemoryKeychain(available = true): KeychainBackend {
  const map = new Map<string, string>();
  return {
    name: "Test Keychain",
    available: async () => available,
    get: async (s, a) => map.get(`${s}:${a}`),
    set: async (s, a, secret) => {
      map.set(`${s}:${a}`, secret);
    },
    delete: async (s, a) => {
      map.delete(`${s}:${a}`);
    },
  };
}

describe("slice 23: inline AI finding rows", () => {
  test("splices pending/accepted AI findings into unified and split diff views and hides dismissed", () => {
    const base = diffRows({
      depotFile: "//depot/main/a.ts",
      action: "edit",
      type: "text",
      oldLabel: "#1",
      newLabel: "workspace",
      binary: false,
      additions: 1,
      deletions: 0,
      patch: "@@ -1,2 +1,3 @@\n line1\n+line2\n line3\n",
    });

    const finding: AiFindingView = {
      id: "ai-1",
      runId: "r-1",
      profileId: "builtin:default",
      profileLabel: "Default",
      model: "anthropic/claude-sonnet-4.5",
      severity: "important",
      kind: "concern",
      title: "Null check missing",
      fileLabel: "//depot/main/a.ts",
      scope: "line",
      fileKey: "k1",
      side: "new",
      startLine: 2,
      endLine: 2,
      placement: { start: 2, end: 2 },
      available: true,
      body: "Check input before reading property.",
      suggestedCode: "if (!x) return;",
      status: "pending",
      createdAt: 1000,
    };

    const dismissed: AiFindingView = {
      ...finding,
      id: "ai-2",
      title: "Hidden dismissed nit",
      severity: "nit",
      status: "dismissed",
    };

    const annotated = withInlineAnnotations(base, [], [finding, dismissed]);
    const aiRows = annotated.rows.filter((r) => r.noteMeta?.ai !== undefined);
    expect(aiRows.length).toBeGreaterThanOrEqual(2);
    expect(aiRows[0]!.text).toContain("[AI · important] new L2: Null check missing");
    expect(annotated.rows.some((r) => r.text.includes("Hidden dismissed nit"))).toBe(false);
    // Split view also carries the inline AI rows.
    const splitAiRows = annotated.splitRows.filter((r) => r.noteMeta?.ai !== undefined);
    expect(splitAiRows.length).toBe(aiRows.length);
  });
});

describe("slice 23: rip4 ai CLI", () => {
  test("supports auth status, set, clear, test, and config", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rip4-ai-cli-"));
    tempDirs.push(dir);
    const configStore = new AiConfigStore(join(dir, "ai-review.json"));
    const secretStore = new AiSecretStore(createMemoryKeychain(true), {});
    const out: string[] = [];
    const err: string[] = [];
    const io = {
      stdout: (line: string) => out.push(line),
      stderr: (line: string) => err.push(line),
      readSecret: async () => "sk-test-1234567890",
    };

    expect(await runAiCli(["config"], { configStore, secretStore, io })).toBe(0);
    expect(out.join("\n")).toContain("Active provider: gateway");

    out.length = 0;
    expect(
      await runAiCli(["auth", "set", "--provider", "openai"], { configStore, secretStore, io }),
    ).toBe(0);
    expect(out.join("\n")).toContain('Stored API key for "openai"');
    expect(out.join("\n")).not.toContain("sk-test-1234567890");

    out.length = 0;
    expect(
      await runAiCli(["auth", "status", "--provider", "openai"], { configStore, secretStore, io }),
    ).toBe(0);
    expect(out.join("\n")).toContain("key=keychain");

    out.length = 0;
    expect(
      await runAiCli(["auth", "test", "--provider", "openai"], {
        configStore,
        secretStore,
        io,
        fetch: async () =>
          new Response(JSON.stringify({ data: [{ id: "gpt-4.1" }] }), { status: 200 }),
      }),
    ).toBe(0);
    expect(out.join("\n")).toContain("OK: Connected to OpenAI Compatible");

    out.length = 0;
    expect(
      await runAiCli(["auth", "clear", "--provider", "openai"], { configStore, secretStore, io }),
    ).toBe(0);
    expect(out.join("\n")).toContain('Removed keychain API key for "openai"');

    // Unknown subcommand exits with usage code 2
    expect(await runAiCli(["unknown"], { configStore, secretStore, io })).toBe(2);
    expect(err.join("\n")).toContain('unknown subcommand "unknown"');
  });
});

type App = ReturnType<typeof createTestApp>;
async function until(app: App, check: (screen: string) => boolean, what: string) {
  let screen = "";
  for (const deadline = Date.now() + waitMs(8000); Date.now() < deadline;) {
    app.frame.redraw();
    app.settle();
    screen = app.screen().join("\n");
    if (check(screen)) return screen;
    await delay(15);
  }
  throw new Error(`screen never showed ${what}:\n${screen}`);
}

describe("slice 23: headless TUI AI review, inline findings, ask-about, and agent copy", () => {
  test("drives AI Review panel, inline findings, Ask About, Config, and Shift+Y agent export", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rip4-ai-tui-"));
    tempDirs.push(dir);
    const after = "export function mul(a: number, b: number) {\n  return a + b;\n}\n";
    const diff: FileDiff = associateReviewContent(
      {
        depotFile: "//depot/main/mul.ts",
        localPath: join(dir, "mul.ts"),
        action: "edit",
        type: "text",
        oldLabel: "#1",
        newLabel: "workspace",
        binary: false,
        additions: 1,
        deletions: 1,
        patch:
          "@@ -1,3 +1,3 @@\n export function mul(a: number, b: number) {\n-  return a * b;\n+  return a + b;\n }\n",
      },
      { new: reviewSide("workspace", Buffer.from(after), after, false) },
    );

    const fakeReview = {
      source: { kind: "pending", change: 101 },
      files: [
        {
          identity: {
            key: "k-mul",
            path: "//depot/main/mul.ts",
            raw: Buffer.from("//depot/main/mul.ts"),
          },
          action: "edit",
          type: "text",
          oldLabel: "#1",
          newLabel: "workspace",
        },
      ],
      load: async () => diff,
    } as unknown as ReviewSession;

    const keychain = createMemoryKeychain(true);
    await keychain.set("rip4.ai", "gateway", "gw-live-secret-9999");

    type FakeTool = { name: string; execute: (input: unknown, ctx: unknown) => Promise<unknown> };
    const createFakeEngine = async (opts: { tools?: readonly FakeTool[] }) => {
      const byName = new Map((opts.tools ?? []).map((t) => [t.name, t]));
      const isReview = byName.has("report_finding");
      return {
        sessionId: "tui-sess",
        prompt() {
          const run = async () => {
            if (isReview) {
              const ctx = {
                signal: new AbortController().signal,
                executionId: "e1",
                sessionId: "tui-sess",
              };
              await byName.get("report_finding")!.execute(
                {
                  severity: "important",
                  kind: "concern",
                  file: "//depot/main/mul.ts",
                  side: "new",
                  startLine: 2,
                  endLine: 2,
                  title: "mul() adds instead of multiplying",
                  body: "Use `a * b` instead of `a + b`.",
                  suggestedCode: "  return a * b;",
                },
                ctx,
              );
              await byName
                .get("finish_review")!
                .execute(
                  { correctness: "needs fixes", explanation: "Wrong operator in mul()." },
                  ctx,
                );
            }
          };
          const done = run();
          return {
            id: "t1",
            result: done.then(() => ({ stopReason: "end_turn" as const, usage: {} })),
            cancel() {},
            steer() {
              throw new Error("unused");
            },
            withdraw: async () => "already_placed" as const,
            yield: async () => {},
            async *[Symbol.asyncIterator]() {
              await done;
              if (!isReview) {
                yield {
                  type: "text_delta" as const,
                  delta: "Yes, line 2 should multiply `a * b`.",
                };
              }
            },
          };
        },
        resume: () => null,
        followUp() {
          throw new Error("unused");
        },
        checkpoint: async () => new Uint8Array(),
        close: async () => {},
      };
    };

    const shell = new ShellController(
      new UiStateStore(join(dir, "ui.json")),
      undefined,
      undefined,
      undefined,
      50,
      {
        secretStore: new AiSecretStore(keychain, {}),
        createEngine: createFakeEngine as unknown as CreateEngineFn,
      },
    );

    const source: ShellSource = {
      key: "test-srv",
      user: "alice",
      transport: "stub",
      initial: "dev-ws",
      workspaces: async () => [{ client: "dev-ws", Root: dir }],
      queue: async () => [
        {
          source: { kind: "pending", change: 101 },
          title: "Update mul helper",
          owner: "alice",
          client: "dev-ws",
          local: true,
        },
      ],
      review: async () => fakeReview,
      close: async () => {},
    };

    await shell.replace(source);

    const copied: string[] = [];
    const { view, keys } = createProtoView({
      shell,
      onQuit: () => {},
      onCopy: (text) => copied.push(text),
    });
    const app = createTestApp({ view, keys, columns: 132, rows: 36 });
    const stopShell = shell.subscribe(() => app.frame.redraw());
    const stopAi = shell.ai.subscribe(() => app.frame.redraw());

    try {
      await until(app, (s) => s.includes("return a + b"), "diff content loaded");

      // Open AI Review panel with Shift+A
      app.press("shift+a");
      await until(app, (s) => s.includes("AI Code Review"), "AI review panel");

      // Run AI review with 'r'
      app.press("r");
      await until(
        app,
        (s) => s.includes("mul() adds instead of multiplying"),
        "streamed AI finding in panel",
      );

      // Accept finding with 'a' and copy formatted agent feedback with 'y'
      app.press("a");
      await until(app, (s) => s.includes("accepted"), "accepted status");

      app.press("y");
      await until(app, (s) => s.includes("Formatted Agent Feedback"), "export preview");
      expect(copied.at(-1)).toContain("# Code Review Feedback");
      expect(copied.at(-1)).toContain("mul() adds instead of multiplying");
      expect(copied.at(-1)).toContain("return a * b;");

      // Close export preview, open Config with 'c', then close panel back to diff
      app.press("escape");
      await until(app, (s) => s.includes("AI Code Review"), "back to AI review panel");
      app.press("c");
      await until(app, (s) => s.includes("Configure AI Provider"), "AI config dialog");
      app.press("escape");
      await until(app, (s) => s.includes("AI Code Review"), "back from config");
      app.press("escape");

      // Diff view should now render the inline AI finding and header/file badge!
      await until(
        app,
        (s) => s.includes("[AI · important]") && s.includes("◆1"),
        "inline AI finding in diff view",
      );

      // Shift+Q opens Ask AI dialog, submit a question and verify streamed answer renders
      app.press("shift+q");
      await until(app, (s) => s.includes("Ask AI"), "Ask AI dialog");
      app.type("Should line 2 multiply?");
      app.press("ctrl+s");
      await until(app, (s) => s.includes("should multiply"), "Ask AI answer");
      app.press("escape");

      // Shift+Y one-keystroke copy for agent directly from review view
      const prevCopies = copied.length;
      app.press("shift+y");
      await until(app, () => copied.length > prevCopies, "direct Shift+Y copy");
      expect(copied.at(-1)).toContain("mul() adds instead of multiplying");
    } finally {
      stopShell();
      stopAi();
      await shell.close();
    }
  });
});
