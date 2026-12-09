import { afterAll, describe, expect, test } from "vite-plus/test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  associateReviewContent,
  reviewSide,
  type FileDiff,
  type ReviewSession,
} from "@rip4/review";
import {
  AiConfigStore,
  AiFindingsStore,
  AiSecretStore,
  createClipboardFeedbackSink,
  LocalReviewProvider,
  maskApiKey,
  ReviewAgentController,
  ReviewNotes,
  type CreateEngineFn,
  type KeychainBackend,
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

function createMemoryKeychain(available = true): KeychainBackend & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    name: "Memory Keychain",
    map,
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

describe("AiSecretStore", () => {
  test("prefers OS keychain over env var, falls back to env var, and fails closed without keychain", async () => {
    const keychain = createMemoryKeychain(true);
    const store = new AiSecretStore(keychain, { AI_GATEWAY_API_KEY: "env-gateway-secret" });
    const provider = { id: "gateway", kind: "gateway" as const, envVar: "AI_GATEWAY_API_KEY" };

    // Env fallback before keychain entry exists.
    expect(await store.resolve(provider)).toEqual({
      key: "env-gateway-secret",
      source: "env",
      envVar: "AI_GATEWAY_API_KEY",
    });

    // Keychain takes precedence once stored.
    await store.setKey("gateway", "kc-super-secret-1234");
    expect(await store.resolve(provider)).toEqual({
      key: "kc-super-secret-1234",
      source: "keychain",
      backend: "Memory Keychain",
    });
    const status = await store.status(provider);
    expect(status.configured).toBe(true);
    expect(status.source).toBe("keychain");
    expect(status.maskedPreview).toBe(maskApiKey("kc-super-secret-1234"));
    expect(status.maskedPreview).not.toContain("super-secret");

    await store.clearKey("gateway");
    expect((await store.resolve(provider)).source).toBe("env");

    // Fail closed when keychain is unavailable (never writes plaintext files).
    const noKc = new AiSecretStore(createMemoryKeychain(false), {});
    await expect(noKc.setKey("gateway", "secret")).rejects.toThrow(/never stores plaintext/i);
  });
});

describe("AiConfigStore", () => {
  test("persists non-secret config, defaults workspace read ON, and rejects apiKey in JSON", async () => {
    const dir = await makeTempDir("rip4-ai-cfg-");
    const cfgPath = join(dir, "ai-review.json");
    const store = new AiConfigStore(cfgPath);

    const defaults = await store.read();
    expect(defaults.allowWorkspaceRead).toBe(true);
    expect(defaults.providers.map((p) => p.kind)).toEqual(["gateway", "openai-compatible"]);

    await store.saveProvider({
      id: "openrouter",
      name: "OpenRouter",
      kind: "openai-compatible",
      baseUrl: "https://openrouter.ai/api/v1",
      model: "qwen/qwen3-coder",
      envVar: "OPENROUTER_API_KEY",
    });
    const reloaded = await new AiConfigStore(cfgPath).read();
    expect(reloaded.activeProviderId).toBe("openrouter");
    expect(reloaded.providers.some((p) => p.id === "openrouter")).toBe(true);

    // Reject plaintext apiKey field if someone manually writes it into config.
    await writeFile(
      cfgPath,
      JSON.stringify({
        version: 1,
        activeProviderId: "gateway",
        providers: [{ id: "gateway", kind: "gateway", model: "x", apiKey: "leaked" }],
      }),
    );
    const quarantinedStore = new AiConfigStore(cfgPath);
    const recovered = await quarantinedStore.read();
    expect(quarantinedStore.quarantined.length).toBe(1);
    expect(recovered.activeProviderId).toBe("gateway");
  });
});

describe("ReviewAgentController", () => {
  test("runs review, triages findings, promotes to manual notes, asks Q&A, exports, and persists", async () => {
    const dir = await makeTempDir("rip4-ai-ctrl-");
    const after = "const x = 1;\nconst y = x + 2;\n";
    const diff: FileDiff = associateReviewContent(
      {
        depotFile: "//depot/main/app.ts",
        localPath: join(dir, "app.ts"),
        action: "edit",
        type: "text",
        oldLabel: "#1",
        newLabel: "workspace",
        binary: false,
        additions: 1,
        deletions: 0,
        patch: "@@ -1 +1,2 @@\n const x = 1;\n+const y = x + 2;\n",
      },
      { new: reviewSide("workspace", Buffer.from(after), after, false) },
    );

    const fakeReview = {
      source: { kind: "pending", change: 77 },
      files: [
        {
          identity: {
            key: "k-app",
            path: "//depot/main/app.ts",
            raw: Buffer.from("//depot/main/app.ts"),
          },
          action: "edit",
          type: "text",
          oldLabel: "#1",
          newLabel: "workspace",
        },
      ],
      load: async () => diff,
    } as unknown as ReviewSession;

    const noteProvider = new LocalReviewProvider(join(dir, "annotations.json"));
    const pane = {
      review: fakeReview,
      reviewFile: "k-app",
      diffs: [diff],
      reviewDiffs: { "k-app": diff },
      reviewCounts: { "k-app": { additions: 1, deletions: 0 } },
      client: "dev-ws",
      workspaceRoot: dir,
      changeLabel: "Change 77 (pending)",
      changeTitle: "Add y",
      reviewLoading: false,
      paneStale: false,
    };
    const notes = new ReviewNotes(noteProvider, {
      pane: () => pane,
      connection: () => "srv:user",
      selectReviewFile: async () => {},
    });

    const keychain = createMemoryKeychain(true);
    await keychain.set("rip4.ai", "gateway", "gw-secret-key");

    let mode: "review" | "ask" = "review";
    type FakeTool = { name: string; execute: (input: unknown, ctx: unknown) => Promise<unknown> };
    const createFakeEngine = async (opts: { tools?: readonly FakeTool[] }) => {
      const byName = new Map((opts.tools ?? []).map((t) => [t.name, t]));
      return {
        sessionId: "s1",
        prompt() {
          const run = async () => {
            if (mode === "review") {
              const ctx = {
                signal: new AbortController().signal,
                executionId: "e1",
                sessionId: "s1",
              };
              await byName.get("report_finding")!.execute(
                {
                  severity: "important",
                  kind: "concern",
                  file: "//depot/main/app.ts",
                  side: "new",
                  startLine: 2,
                  endLine: 2,
                  title: "Unused variable y",
                  body: "`y` is computed but never returned.",
                  suggestedCode: "export const y = x + 2;",
                },
                ctx,
              );
              await byName
                .get("finish_review")!
                .execute({ correctness: "minor issues", explanation: "One unused variable." }, ctx);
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
              if (mode === "ask") {
                yield {
                  type: "text_delta" as const,
                  delta: "`y` is currently unused; export or return it.",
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

    const controller = new ReviewAgentController(
      {
        pane: () => pane,
        connection: () => "srv:user",
        selectReviewFile: async () => {},
        readNotes: () => notes.threads(),
        addNote: (edit) => notes.write(edit),
      },
      join(dir, "ai-findings.json"),
      {
        configStore: new AiConfigStore(join(dir, "ai-review.json")),
        findingsStore: new AiFindingsStore(join(dir, "ai-findings.json")),
        secretStore: new AiSecretStore(keychain, {}),
        createEngine: createFakeEngine as unknown as CreateEngineFn,
      },
    );

    await controller.syncReview();
    await controller.startReview({ scope: "change" });

    let snap = controller.getSnapshot();
    expect(snap.findings).toHaveLength(1);
    expect(snap.inlineFindings).toHaveLength(1);
    expect(snap.counts["k-app"]).toBe(1);

    // Promote finding into manual LocalReviewProvider notes
    const findingId = snap.findings[0]!.id;
    await controller.promoteFindingToNote(findingId);
    snap = controller.getSnapshot();
    expect(snap.findings[0]!.status).toBe("accepted");
    expect(snap.findings[0]!.promotedNoteId).toBeDefined();
    expect((await notes.threads()).length).toBe(1);

    // Ask About Q&A
    mode = "ask";
    const ask = await controller.askAbout({
      question: "What should I do with y?",
      scope: { kind: "line", file: "k-app", side: "new", start: 2, end: 2 },
    });
    expect(ask.answer).toContain("export or return");
    await controller.toggleAskExport(ask.id);

    // Deliver via clipboard FeedbackSink seam
    let copied = "";
    controller.sinks.register(
      createClipboardFeedbackSink((md) => {
        copied = md;
      }),
    );
    const delivery = await controller.deliverToSink("clipboard");
    expect(delivery.ok).toBe(true);
    expect(copied).toContain("Change 77 (pending)");
    expect(copied).toContain("Unused variable y");
    expect(copied).toContain("What should I do with y?");

    // Dismissing removes finding from inline badge count
    await controller.setFindingStatus(findingId, "dismissed");
    expect(controller.getSnapshot().counts["k-app"] ?? 0).toBe(0);
  });
});
