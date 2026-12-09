import { dirname, join } from "node:path";
import { BUILTIN_DEFAULT_PROFILE_ID, type AiProviderConfig, type AiProviderKind } from "@rip4/ai";
import { JsonStore, type StoredDocument } from "./json-store.ts";
import { profilesPath } from "./profiles.ts";

export type AiExportMode = "accepted" | "undismissed";

export interface AiReviewConfig {
  readonly activeProviderId: string;
  readonly activeProfileId: string;
  readonly providers: readonly AiProviderConfig[];
  readonly allowWorkspaceRead: boolean;
  readonly includeProjectRules: boolean;
  readonly maxTurns: number;
  readonly maxFilesPerRun: number;
  readonly exportMode: AiExportMode;
  readonly extraInstructions?: string;
}

export const DEFAULT_AI_PROVIDERS: readonly AiProviderConfig[] = Object.freeze([
  {
    id: "gateway",
    name: "Vercel AI Gateway",
    kind: "gateway",
    model: "openai/gpt-4.1",
    envVar: "AI_GATEWAY_API_KEY",
    requiresApiKey: true,
  },
  {
    id: "openai",
    name: "OpenAI Compatible",
    kind: "openai-compatible",
    baseUrl: "https://api.openai.com/v1",
    model: "gpt-4.1",
    envVar: "OPENAI_API_KEY",
    requiresApiKey: true,
    contextWindow: 128_000,
  },
]);

export function defaultAiReviewConfig(): AiReviewConfig {
  return {
    activeProviderId: DEFAULT_AI_PROVIDERS[0]!.id,
    activeProfileId: BUILTIN_DEFAULT_PROFILE_ID,
    providers: DEFAULT_AI_PROVIDERS.map((p) => ({ ...p })),
    allowWorkspaceRead: true,
    includeProjectRules: true,
    maxTurns: 12,
    maxFilesPerRun: 40,
    exportMode: "undismissed",
  };
}

export function aiConfigPath(env = process.env): string {
  return join(dirname(profilesPath(env)), "ai-review.json");
}

export function aiProfilesDir(env = process.env): string {
  return join(dirname(profilesPath(env)), "review-profiles");
}

const isNonEmptyString = (v: unknown): v is string =>
  // oxlint-disable-next-line no-control-regex -- reject control chars in config strings
  typeof v === "string" && v.trim().length > 0 && !/[\x00-\x1f\x7f]/.test(v);

function validateBaseUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid provider baseUrl: ${raw}`);
  }
  const isLocal =
    parsed.hostname === "localhost" ||
    parsed.hostname === "127.0.0.1" ||
    parsed.hostname === "::1" ||
    parsed.hostname === "[::1]";
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLocal)) {
    throw new Error("OpenAI-compatible baseUrl must use HTTPS (or HTTP on localhost)");
  }
  return trimmed;
}

export function validateProviderConfig(input: unknown): AiProviderConfig {
  if (!input || typeof input !== "object") {
    throw new Error("Invalid AI provider configuration");
  }
  const raw = input as Record<string, unknown>;
  if ("apiKey" in raw && raw.apiKey !== undefined) {
    throw new Error(
      "API keys must not be stored in ai-review.json; use the OS keychain (`rip4 ai auth set`) or environment variables",
    );
  }
  const id = isNonEmptyString(raw.id) ? raw.id.trim() : "";
  if (!/^[a-zA-Z0-9._-]{1,64}$/.test(id)) {
    throw new Error("Provider id must be 1–64 letters, digits, '.', '_', or '-'");
  }
  const name = isNonEmptyString(raw.name) ? raw.name.trim() : id;
  const kind: AiProviderKind =
    raw.kind === "gateway" || raw.kind === "openai-compatible"
      ? raw.kind
      : (() => {
          throw new Error(`Unsupported AI provider kind: ${String(raw.kind)}`);
        })();
  const model = isNonEmptyString(raw.model) ? raw.model.trim() : "";
  if (!model) throw new Error(`Provider "${id}" requires a model id`);

  const baseUrl =
    kind === "openai-compatible"
      ? validateBaseUrl(isNonEmptyString(raw.baseUrl) ? raw.baseUrl : "")
      : undefined;
  const envVar = isNonEmptyString(raw.envVar) ? raw.envVar.trim() : undefined;
  if (envVar && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(envVar)) {
    throw new Error(`Invalid environment variable name: ${envVar}`);
  }
  const effort = isNonEmptyString(raw.effort) ? raw.effort.trim() : undefined;
  const fast = typeof raw.fast === "boolean" ? raw.fast : undefined;
  const requiresApiKey = typeof raw.requiresApiKey === "boolean" ? raw.requiresApiKey : true;
  const contextWindow =
    typeof raw.contextWindow === "number" &&
    Number.isSafeInteger(raw.contextWindow) &&
    raw.contextWindow >= 1024
      ? raw.contextWindow
      : undefined;
  const maxOutputTokens =
    typeof raw.maxOutputTokens === "number" &&
    Number.isSafeInteger(raw.maxOutputTokens) &&
    raw.maxOutputTokens >= 128
      ? raw.maxOutputTokens
      : undefined;
  const outputLimitField =
    raw.outputLimitField === "max_tokens" || raw.outputLimitField === "max_completion_tokens"
      ? raw.outputLimitField
      : undefined;

  return {
    id,
    name,
    kind,
    model,
    ...(effort ? { effort } : {}),
    ...(fast !== undefined ? { fast } : {}),
    ...(baseUrl ? { baseUrl } : {}),
    ...(envVar ? { envVar } : {}),
    requiresApiKey,
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
    ...(outputLimitField ? { outputLimitField } : {}),
  };
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

function parseConfig(data: Record<string, unknown>): AiReviewConfig {
  const defaults = defaultAiReviewConfig();
  const rawProviders = Array.isArray(data.providers)
    ? data.providers.map(validateProviderConfig)
    : [...defaults.providers];
  const providers = rawProviders.length > 0 ? rawProviders : [...defaults.providers];
  const seen = new Set<string>();
  const uniqueProviders = providers.filter((p) => {
    if (seen.has(p.id)) return false;
    seen.add(p.id);
    return true;
  });
  const activeProviderId =
    typeof data.activeProviderId === "string" &&
    uniqueProviders.some((p) => p.id === data.activeProviderId)
      ? data.activeProviderId
      : uniqueProviders[0]!.id;
  const activeProfileId = isNonEmptyString(data.activeProfileId)
    ? data.activeProfileId.trim()
    : defaults.activeProfileId;
  const allowWorkspaceRead =
    typeof data.allowWorkspaceRead === "boolean"
      ? data.allowWorkspaceRead
      : defaults.allowWorkspaceRead;
  const includeProjectRules =
    typeof data.includeProjectRules === "boolean"
      ? data.includeProjectRules
      : defaults.includeProjectRules;
  const maxTurns = clampInt(data.maxTurns, defaults.maxTurns, 1, 40);
  const maxFilesPerRun = clampInt(data.maxFilesPerRun, defaults.maxFilesPerRun, 1, 200);
  const exportMode: AiExportMode =
    data.exportMode === "accepted" || data.exportMode === "undismissed"
      ? data.exportMode
      : defaults.exportMode;
  const extraInstructions =
    typeof data.extraInstructions === "string" && data.extraInstructions.trim()
      ? data.extraInstructions.trim().slice(0, 8192)
      : undefined;

  return {
    activeProviderId,
    activeProfileId,
    providers: uniqueProviders,
    allowWorkspaceRead,
    includeProjectRules,
    maxTurns,
    maxFilesPerRun,
    exportMode,
    ...(extraInstructions ? { extraInstructions } : {}),
  };
}

/**
 * Persistent, non-secret configuration store for agentic code review
 * (`~/.config/rip4/ai-review.json`). Never stores API keys.
 */
export class AiConfigStore {
  private readonly store: JsonStore<AiReviewConfig>;

  constructor(readonly path = aiConfigPath()) {
    this.store = new JsonStore<AiReviewConfig>({
      path,
      version: 1,
      label: "AI review configuration",
      parse: parseConfig,
      empty: defaultAiReviewConfig,
      otherVersion: "refuse",
      maxBytes: 256 * 1024,
    });
  }

  get quarantined(): readonly string[] {
    return this.store.quarantined;
  }

  get storage(): StoredDocument {
    return this.store;
  }

  read(): Promise<AiReviewConfig> {
    return this.store.read();
  }

  async update(
    patch: Partial<Omit<AiReviewConfig, "providers">> & { providers?: readonly AiProviderConfig[] },
  ): Promise<AiReviewConfig> {
    return this.store.update((current) => {
      const merged = parseConfig({ ...current, ...patch } as unknown as Record<string, unknown>);
      Object.assign(current, merged);
      if (!merged.extraInstructions) {
        delete (current as { extraInstructions?: string }).extraInstructions;
      }
      return { ...merged };
    });
  }

  async saveProvider(input: AiProviderConfig, makeActive = true): Promise<AiReviewConfig> {
    const valid = validateProviderConfig(input);
    return this.store.update((current) => {
      const next = [...current.providers];
      const idx = next.findIndex((p) => p.id === valid.id);
      if (idx < 0) next.push(valid);
      else next[idx] = valid;
      const merged = parseConfig({
        ...current,
        providers: next,
        ...(makeActive ? { activeProviderId: valid.id } : {}),
      } as unknown as Record<string, unknown>);
      Object.assign(current, merged);
      return { ...merged };
    });
  }

  async removeProvider(id: string): Promise<AiReviewConfig> {
    return this.store.update((current) => {
      const remaining = current.providers.filter((p) => p.id !== id);
      if (!remaining.length) {
        throw new Error("At least one AI provider must remain configured");
      }
      const merged = parseConfig({
        ...current,
        providers: remaining,
        activeProviderId:
          current.activeProviderId === id ? remaining[0]!.id : current.activeProviderId,
      } as unknown as Record<string, unknown>);
      Object.assign(current, merged);
      return { ...merged };
    });
  }
}

export function activeProviderOf(config: AiReviewConfig, id?: string): AiProviderConfig {
  const target = id ?? config.activeProviderId;
  return config.providers.find((p) => p.id === target) ?? config.providers[0]!;
}
