import { randomUUID } from "node:crypto";
import {
  createFxEngine,
  getBackendInfo,
  listModels,
  type FxBackendChoice,
  type FxCustomProviderModel,
  type FxEffort,
  type FxEngine,
  type FxEngineEvent,
  type FxEngineOptions,
  type FxFetch,
  type FxHostTool,
  type FxNodeBackendOptions,
  type FxUsage,
} from "libfx/node";
import type { AiFinding, AiReviewRun, AiReviewSummary, AiTokenUsage } from "@rip4/review";
import {
  composeAskInstructions,
  composeReviewInstructions,
  type ReviewProfile,
} from "./profiles.ts";
import {
  createCodeReviewTools,
  createReadOnlyReviewTools,
  type ReviewToolFileEntry,
} from "./tools.ts";
import { loadWorkspaceProjectRules } from "./workspace-read.ts";
import type { FileDiff } from "@rip4/review";

export type AiProviderKind = "gateway" | "openai-compatible";

export interface AiProviderConfig {
  readonly id: string;
  readonly name: string;
  readonly kind: AiProviderKind;
  readonly model: string;
  readonly effort?: FxEffort;
  readonly fast?: boolean;
  /** OpenAI-compatible API prefix (requests go to `{baseUrl}/chat/completions`). */
  readonly baseUrl?: string;
  /** Environment variable fallback name when OS keychain has no key (e.g. AI_GATEWAY_API_KEY). */
  readonly envVar?: string;
  /** Set false for local OpenAI-compatible servers such as Ollama that accept requests without an API key. */
  readonly requiresApiKey?: boolean;
  readonly contextWindow?: number;
  readonly maxOutputTokens?: number;
  readonly outputLimitField?: "max_tokens" | "max_completion_tokens";
}

export type CreateEngineFn = (options: FxEngineOptions & FxNodeBackendOptions) => Promise<FxEngine>;

export type AiReviewProgressEvent =
  | { readonly type: "status"; readonly message: string }
  | { readonly type: "tool_start"; readonly name: string; readonly step: number }
  | {
      readonly type: "tool_end";
      readonly name: string;
      readonly isError: boolean;
      readonly step: number;
    }
  | { readonly type: "text_delta"; readonly delta: string }
  | { readonly type: "finding"; readonly finding: AiFinding }
  | { readonly type: "summary"; readonly summary: AiReviewSummary };

export interface RunCodeReviewOptions {
  readonly provider: AiProviderConfig;
  readonly apiKey?: string;
  readonly profile: ReviewProfile;
  readonly scope: "change" | "file";
  readonly targetFile?: string;
  readonly changeLabel: string;
  readonly changeTitle?: string;
  readonly workspaceRoot?: string;
  readonly allowWorkspaceRead: boolean;
  readonly includeProjectRules: boolean;
  readonly extraInstructions?: string;
  readonly maxTurns: number;
  readonly maxFilesPerRun: number;
  readonly files: readonly ReviewToolFileEntry[];
  readonly loadDiff: (fileKey: string, signal: AbortSignal) => Promise<FileDiff>;
  readonly signal?: AbortSignal;
  readonly onEvent?: (event: AiReviewProgressEvent) => void;
  readonly backend?: FxBackendChoice;
  readonly wasm?: FxNodeBackendOptions["wasm"];
  readonly fetch?: FxFetch;
  /** Injectable engine factory for deterministic unit tests. */
  readonly createEngine?: CreateEngineFn;
}

export interface RunCodeReviewResult {
  readonly run: AiReviewRun;
  readonly findings: readonly AiFinding[];
  readonly summary: AiReviewSummary;
  readonly finalText: string;
}

export interface RunAskAboutOptions {
  readonly provider: AiProviderConfig;
  readonly apiKey?: string;
  readonly question: string;
  readonly changeLabel: string;
  readonly changeTitle?: string;
  readonly selectedContext: string;
  readonly workspaceRoot?: string;
  readonly allowWorkspaceRead: boolean;
  readonly includeProjectRules: boolean;
  readonly maxTurns: number;
  readonly maxFilesPerRun: number;
  readonly files: readonly ReviewToolFileEntry[];
  readonly loadDiff: (fileKey: string, signal: AbortSignal) => Promise<FileDiff>;
  readonly signal?: AbortSignal;
  readonly onEvent?: (event: AiReviewProgressEvent) => void;
  readonly backend?: FxBackendChoice;
  readonly wasm?: FxNodeBackendOptions["wasm"];
  readonly fetch?: FxFetch;
  readonly createEngine?: CreateEngineFn;
}

export interface RunAskAboutResult {
  readonly answer: string;
  readonly usage?: AiTokenUsage;
  readonly model: string;
}

const RESERVED_PROVIDER_NAMES = new Set(["gateway", "google", "codex", "grok"]);

function sanitizeCustomProviderName(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/[^a-zA-Z0-9_-]+/g, "-")
    .replace(/^[^a-zA-Z]+/, "");
  const name = (cleaned || "custom-openai").slice(0, 64);
  return RESERVED_PROVIDER_NAMES.has(name.toLowerCase()) ? `custom-${name}` : name;
}

function toTokenUsage(usage: FxUsage | undefined): AiTokenUsage | undefined {
  if (!usage) return undefined;
  const cachedTokens =
    usage.cacheReadTokens !== undefined || usage.cacheWriteTokens !== undefined
      ? (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0)
      : undefined;
  if (
    usage.inputTokens === undefined &&
    usage.outputTokens === undefined &&
    cachedTokens === undefined
  ) {
    return undefined;
  }
  return {
    ...(usage.inputTokens !== undefined ? { inputTokens: usage.inputTokens } : {}),
    ...(usage.outputTokens !== undefined ? { outputTokens: usage.outputTokens } : {}),
    ...(cachedTokens !== undefined ? { cachedTokens } : {}),
  };
}

function modelChoice(
  provider: AiProviderConfig,
): string | { id: string; effort?: FxEffort; fast?: boolean } {
  const hasEffort = provider.effort && provider.effort !== "default";
  if (hasEffort || provider.fast) {
    return {
      id: provider.model,
      ...(hasEffort ? { effort: provider.effort } : {}),
      ...(provider.fast ? { fast: true } : {}),
    };
  }
  return provider.model;
}

/**
 * Translate rip4's provider config + secret key into `libfx`'s `createFxEngine`
 * options. Credentials are handed via JS callbacks / options and never logged
 * or persisted by libfx.
 */
export function buildLibfxEngineOptions(options: {
  provider: AiProviderConfig;
  apiKey?: string;
  instructions: string;
  tools: readonly FxHostTool[];
  backend?: FxBackendChoice;
  wasm?: FxNodeBackendOptions["wasm"];
  fetch?: FxFetch;
  onEngineEvent?: (event: FxEngineEvent) => void;
}): FxEngineOptions & FxNodeBackendOptions {
  const { provider, apiKey, instructions, tools, backend, wasm, fetch, onEngineEvent } = options;
  const common = {
    instructions,
    tools,
    ...(backend ? { backend } : {}),
    ...(wasm ? { wasm } : {}),
    ...(fetch ? { fetch } : {}),
    ...(onEngineEvent ? { onEvent: onEngineEvent } : {}),
  };

  if (provider.kind === "gateway") {
    if (!apiKey) {
      throw new Error(
        `No API key configured for provider "${provider.name}". Run \`rip4 ai auth set --provider ${provider.id}\` or set ${provider.envVar ?? "AI_GATEWAY_API_KEY"}.`,
      );
    }
    const model = modelChoice(provider);
    return typeof model === "string"
      ? { ...common, provider: "gateway", apiKey, model }
      : { ...common, provider: "gateway", apiKey, model };
  }

  // OpenAI-compatible custom endpoint
  const baseUrl = provider.baseUrl?.trim();
  if (!baseUrl) {
    throw new Error(
      `Provider "${provider.name}" requires a baseUrl (e.g. https://api.openai.com/v1).`,
    );
  }
  if (!provider.model?.trim()) {
    throw new Error(`Provider "${provider.name}" requires a model id.`);
  }
  const requiresKey = provider.requiresApiKey !== false;
  if (requiresKey && !apiKey) {
    throw new Error(
      `No API key configured for provider "${provider.name}". Run \`rip4 ai auth set --provider ${provider.id}\` or set ${provider.envVar ?? "OPENAI_API_KEY"}.`,
    );
  }
  const modelDefaults: FxCustomProviderModel = {
    contextWindow: provider.contextWindow ?? 128_000,
    ...(provider.maxOutputTokens ? { maxOutputTokens: provider.maxOutputTokens } : {}),
    supportsToolUse: true,
    ...(provider.outputLimitField ? { outputLimitField: provider.outputLimitField } : {}),
  };
  const customProvider = {
    name: sanitizeCustomProviderName(provider.id || provider.name),
    baseUrl,
    modelDefaults,
  };
  const model = modelChoice(provider);
  const credentials = apiKey ? () => ({ apiKey }) : undefined;
  return typeof model === "string"
    ? { ...common, provider: customProvider, model, ...(credentials ? { credentials } : {}) }
    : { ...common, provider: customProvider, model, ...(credentials ? { credentials } : {}) };
}

function buildReviewUserPrompt(options: {
  changeLabel: string;
  changeTitle?: string;
  scope: "change" | "file";
  targetFile?: string;
  fileCount: number;
}): string {
  const lines = [
    `Review target: ${options.changeLabel}`,
    ...(options.changeTitle ? [`Changelist description: ${options.changeTitle}`] : []),
    `Changed files in review: ${options.fileCount}`,
  ];
  if (options.scope === "file" && options.targetFile) {
    lines.push(
      "",
      `Focus this review specifically on: ${options.targetFile}`,
      "Inspect its diff with `get_file_diff`, check surrounding code if helpful, call `report_finding` for each issue, and conclude with `finish_review`.",
    );
  } else {
    lines.push(
      "",
      "Start with `list_changed_files`, inspect the relevant diffs with `get_file_diff`, read surrounding context as needed, call `report_finding` for each issue, and conclude with `finish_review`.",
    );
  }
  return lines.join("\n");
}

function fallbackSummary(findings: readonly AiFinding[], finalText: string): AiReviewSummary {
  const counts = {
    important: findings.filter((f) => f.severity === "important").length,
    nit: findings.filter((f) => f.severity === "nit").length,
    preExisting: findings.filter((f) => f.severity === "pre_existing").length,
  };
  return {
    correctness: counts.important > 0 ? "needs attention" : "looks good",
    explanation:
      finalText.trim().slice(0, 1024) ||
      (findings.length === 0
        ? "No issues reported."
        : `Completed review with ${findings.length} finding(s).`),
    counts,
  };
}

async function openEngineWithCapabilityFallback(
  factory: CreateEngineFn,
  options: Parameters<typeof buildLibfxEngineOptions>[0],
  onStatus?: (message: string) => void,
): Promise<FxEngine> {
  try {
    return await factory(buildLibfxEngineOptions(options));
  } catch (error) {
    const code = (error as { code?: unknown })?.code;
    if (
      (code === "LIBFX_MODEL_UNSUPPORTED_EFFORT" || code === "LIBFX_MODEL_UNSUPPORTED_FAST") &&
      (options.provider.effort || options.provider.fast)
    ) {
      const { effort: _e, fast: _f, ...plainProvider } = options.provider;
      onStatus?.(
        `Model ${options.provider.model} does not support ${code === "LIBFX_MODEL_UNSUPPORTED_EFFORT" ? "reasoning effort" : "fast mode"}; retrying with model defaults…`,
      );
      return factory(buildLibfxEngineOptions({ ...options, provider: plainProvider }));
    }
    throw error;
  }
}

/**
 * Execute a read-only agentic code review using `libfx`, streaming progress and
 * anchored findings via `onEvent`.
 */
export async function runCodeReview(options: RunCodeReviewOptions): Promise<RunCodeReviewResult> {
  const runId = randomUUID();
  const startedAt = Date.now();
  const signal = options.signal;
  signal?.throwIfAborted();

  let projectRules: string | undefined;
  if (options.includeProjectRules && options.allowWorkspaceRead && options.workspaceRoot) {
    projectRules = await loadWorkspaceProjectRules(options.workspaceRoot, signal);
  }

  const instructions = composeReviewInstructions({
    profile: options.profile,
    allowWorkspaceRead: options.allowWorkspaceRead,
    ...(projectRules ? { projectRules } : {}),
    ...(options.extraInstructions ? { extraInstructions: options.extraInstructions } : {}),
  });

  const { tools, findings, getSummary } = createCodeReviewTools({
    runId,
    profileId: options.profile.id,
    profileLabel: options.profile.label,
    model: options.provider.model,
    changeLabel: options.changeLabel,
    ...(options.changeTitle ? { changeTitle: options.changeTitle } : {}),
    ...(options.workspaceRoot ? { workspaceRoot: options.workspaceRoot } : {}),
    allowWorkspaceRead: options.allowWorkspaceRead,
    maxFilesPerRun: options.maxFilesPerRun,
    files: options.files,
    loadDiff: options.loadDiff,
    onFinding: (finding) => options.onEvent?.({ type: "finding", finding }),
    onSummary: (summary) => options.onEvent?.({ type: "summary", summary }),
  });

  let lastTransportFailure: string | undefined;
  const onEngineEvent = (ev: FxEngineEvent) => {
    if (ev.type === "transport.response" && ev.status >= 400) {
      lastTransportFailure = `HTTP ${ev.status} for model "${options.provider.model}"`;
    } else if (ev.type === "transport.error") {
      lastTransportFailure = ev.error;
    }
  };

  options.onEvent?.({ type: "status", message: `Starting ${options.profile.label} review…` });
  const factory = options.createEngine ?? createFxEngine;
  const engine = await openEngineWithCapabilityFallback(
    factory,
    {
      provider: options.provider,
      ...(options.apiKey ? { apiKey: options.apiKey } : {}),
      instructions,
      tools,
      ...(options.backend ? { backend: options.backend } : {}),
      ...(options.wasm ? { wasm: options.wasm } : {}),
      ...(options.fetch ? { fetch: options.fetch } : {}),
      onEngineEvent,
    },
    (message) => options.onEvent?.({ type: "status", message }),
  );

  let finalText = "";
  let step = 0;
  let usage: AiTokenUsage | undefined;
  let status: AiReviewRun["status"] = "done";
  let errorText: string | undefined;

  try {
    const promptText = buildReviewUserPrompt({
      changeLabel: options.changeLabel,
      ...(options.changeTitle ? { changeTitle: options.changeTitle } : {}),
      scope: options.scope,
      ...(options.targetFile ? { targetFile: options.targetFile } : {}),
      fileCount: options.files.length,
    });
    const turn = engine.prompt(promptText, ...(signal ? [{ signal }] : []));
    const maxToolSteps = Math.max(4, options.maxTurns * 4);

    for await (const event of turn) {
      if (event.type === "text_delta") {
        finalText += event.delta;
        options.onEvent?.({ type: "text_delta", delta: event.delta });
      } else if (event.type === "tool_start") {
        step++;
        options.onEvent?.({ type: "tool_start", name: event.name, step });
        if (step > maxToolSteps) {
          turn.cancel();
          break;
        }
      } else if (event.type === "tool_end") {
        options.onEvent?.({
          type: "tool_end",
          name: event.name,
          isError: event.isError,
          step,
        });
      }
    }

    const result = await turn.result;
    usage = toTokenUsage(result.usage);
    if (result.stopReason === "cancelled" && signal?.aborted) {
      status = "cancelled";
    } else if (
      result.stopReason === "refused" ||
      (lastTransportFailure && !getSummary() && findings.length === 0)
    ) {
      const detail = lastTransportFailure ?? (finalText.trim() || "request refused by provider");
      throw new Error(
        `AI provider request failed (${detail}). Run \`rip4 ai auth test\` or switch models in AI settings.`,
      );
    }
  } catch (error) {
    if (signal?.aborted) {
      status = "cancelled";
    } else {
      status = "error";
      errorText = error instanceof Error ? error.message : String(error);
      throw error;
    }
  } finally {
    await engine.close().catch(() => {});
  }

  const summary = getSummary() ?? fallbackSummary(findings, finalText);
  const run: AiReviewRun = {
    id: runId,
    providerId: options.provider.id,
    model: options.provider.model,
    profileId: options.profile.id,
    profileLabel: options.profile.label,
    scope: options.scope,
    ...(options.targetFile ? { targetFile: options.targetFile } : {}),
    status,
    startedAt,
    endedAt: Date.now(),
    summary,
    ...(errorText ? { error: errorText } : {}),
    ...(usage ? { usage } : {}),
  };

  return { run, findings, summary, finalText };
}

/**
 * Run a read-only "Ask about…" Q&A turn anchored to a selected line range,
 * hunk, file, or AI finding.
 */
export async function runAskAbout(options: RunAskAboutOptions): Promise<RunAskAboutResult> {
  const signal = options.signal;
  signal?.throwIfAborted();

  let projectRules: string | undefined;
  if (options.includeProjectRules && options.allowWorkspaceRead && options.workspaceRoot) {
    projectRules = await loadWorkspaceProjectRules(options.workspaceRoot, signal);
  }

  const instructions = composeAskInstructions({
    allowWorkspaceRead: options.allowWorkspaceRead,
    ...(projectRules ? { projectRules } : {}),
  });

  const { tools } = createReadOnlyReviewTools({
    runId: randomUUID(),
    profileId: "ask",
    profileLabel: "Ask",
    model: options.provider.model,
    changeLabel: options.changeLabel,
    ...(options.changeTitle ? { changeTitle: options.changeTitle } : {}),
    ...(options.workspaceRoot ? { workspaceRoot: options.workspaceRoot } : {}),
    allowWorkspaceRead: options.allowWorkspaceRead,
    maxFilesPerRun: options.maxFilesPerRun,
    files: options.files,
    loadDiff: options.loadDiff,
  });

  let lastTransportFailure: string | undefined;
  const onEngineEvent = (ev: FxEngineEvent) => {
    if (ev.type === "transport.response" && ev.status >= 400) {
      lastTransportFailure = `HTTP ${ev.status} for model "${options.provider.model}"`;
    } else if (ev.type === "transport.error") {
      lastTransportFailure = ev.error;
    }
  };

  const factory = options.createEngine ?? createFxEngine;
  const engine = await openEngineWithCapabilityFallback(
    factory,
    {
      provider: options.provider,
      ...(options.apiKey ? { apiKey: options.apiKey } : {}),
      instructions,
      tools,
      ...(options.backend ? { backend: options.backend } : {}),
      ...(options.wasm ? { wasm: options.wasm } : {}),
      ...(options.fetch ? { fetch: options.fetch } : {}),
      onEngineEvent,
    },
    (message) => options.onEvent?.({ type: "status", message }),
  );

  let answer = "";
  let step = 0;
  let usage: AiTokenUsage | undefined;

  try {
    const promptText = [
      `Review: ${options.changeLabel}`,
      ...(options.changeTitle ? [`Description: ${options.changeTitle}`] : []),
      "",
      "Selected review context:",
      options.selectedContext,
      "",
      `Question: ${options.question.trim()}`,
    ].join("\n");

    const turn = engine.prompt(promptText, ...(signal ? [{ signal }] : []));
    const maxToolSteps = Math.max(4, options.maxTurns * 3);

    for await (const event of turn) {
      if (event.type === "text_delta") {
        answer += event.delta;
        options.onEvent?.({ type: "text_delta", delta: event.delta });
      } else if (event.type === "tool_start") {
        step++;
        options.onEvent?.({ type: "tool_start", name: event.name, step });
        if (step > maxToolSteps) {
          turn.cancel();
          break;
        }
      } else if (event.type === "tool_end") {
        options.onEvent?.({ type: "tool_end", name: event.name, isError: event.isError, step });
      }
    }

    const result = await turn.result;
    usage = toTokenUsage(result.usage);
    if (result.stopReason === "refused" || (lastTransportFailure && !answer.trim())) {
      const detail = lastTransportFailure ?? (answer.trim() || "request refused by provider");
      throw new Error(
        `AI provider request failed (${detail}). Run \`rip4 ai auth test\` or switch models in AI settings.`,
      );
    }
  } finally {
    await engine.close().catch(() => {});
  }

  return {
    answer: answer.trim(),
    ...(usage ? { usage } : {}),
    model: options.provider.model,
  };
}

export interface ProviderCheckResult {
  readonly ok: boolean;
  readonly message: string;
  readonly models?: readonly string[];
}

/**
 * Verify provider configuration and API key connectivity without running a
 * full code review.
 */
export async function verifyProviderConnection(
  provider: AiProviderConfig,
  apiKey: string | undefined,
  options: { fetch?: FxFetch; signal?: AbortSignal } = {},
): Promise<ProviderCheckResult> {
  if (provider.kind === "gateway") {
    if (!apiKey) {
      return { ok: false, message: "No API key found for AI Gateway." };
    }
    try {
      const models = await listModels({
        apiKey,
        ...(options.fetch ? { fetch: options.fetch } : {}),
      });
      const inCatalog = models.includes(provider.model);
      return {
        ok: true,
        message: inCatalog
          ? `Connected to AI Gateway (${models.length} models available; "${provider.model}" verified).`
          : `Connected to AI Gateway (${models.length} models available), but configured model "${provider.model}" is not in this key's catalog. Run \`rip4 ai models\` to pick one.`,
        models,
      };
    } catch (error) {
      return {
        ok: false,
        message: error instanceof Error ? error.message : String(error),
      };
    }
  }

  const baseUrl = provider.baseUrl?.trim().replace(/\/+$/, "");
  if (!baseUrl) {
    return { ok: false, message: "Provider baseUrl is required." };
  }
  if (provider.requiresApiKey !== false && !apiKey) {
    return { ok: false, message: `No API key found for ${provider.name}.` };
  }

  const fetcher: FxFetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
  try {
    const headers: Record<string, string> = { Accept: "application/json" };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
    const response = await fetcher(`${baseUrl}/models`, {
      method: "GET",
      headers,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    if (!response.ok) {
      return {
        ok: false,
        message: `Endpoint returned HTTP ${response.status} ${response.statusText}`.trim(),
      };
    }
    let models: string[] | undefined;
    try {
      const json = (await response.json()) as { data?: Array<{ id?: string }> };
      if (Array.isArray(json?.data)) {
        models = json.data
          .map((m) => (typeof m?.id === "string" ? m.id : ""))
          .filter(Boolean)
          .slice(0, 50);
      }
    } catch {
      // Non-JSON /models body is still HTTP 200.
    }
    return {
      ok: true,
      message: models?.length
        ? `Connected to ${provider.name} (${models.length} models listed).`
        : `Connected to ${provider.name}.`,
      ...(models ? { models } : {}),
    };
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

export async function discoverGatewayModels(
  apiKey: string,
  fetch?: FxFetch,
): Promise<readonly string[]> {
  return listModels({ apiKey, ...(fetch ? { fetch } : {}) });
}

export async function getLibfxBackendInfo(backend: FxBackendChoice = "auto") {
  return getBackendInfo({ surface: "agent", backend });
}
