import {
  AiConfigStore,
  AiSecretStore,
  activeProviderOf,
  aiConfigPath,
  verifyProviderConnection,
  type AiProviderConfig,
} from "@rip4/core";

export interface AiCliIo {
  readonly stdout: (line: string) => void;
  readonly stderr: (line: string) => void;
  readonly readSecret: (prompt: string) => Promise<string>;
}

export interface AiCliOptions {
  readonly configStore?: AiConfigStore;
  readonly secretStore?: AiSecretStore;
  readonly io?: AiCliIo;
  readonly fetch?: typeof globalThis.fetch;
}

export const AI_CLI_USAGE = `Usage: rip4 ai auth [status|set|clear|test] [--provider <id>]
       rip4 ai models [--provider <id>] [--filter <text>]
       rip4 ai config [set-model <model> [--provider <id>]]

Commands:
  rip4 ai auth status [--provider <id>]        Show API key status (OS keychain & env fallback)
  rip4 ai auth set [--provider <id>]           Store API key securely in the OS keychain (reads stdin if piped)
  rip4 ai auth clear [--provider <id>]         Remove API key from the OS keychain
  rip4 ai auth test [--provider <id>]          Verify provider connectivity, key, and model catalog
  rip4 ai models [--provider <id>] [filter]    List models available from the configured provider
  rip4 ai config                               Show non-secret AI review configuration
  rip4 ai config set-model <model>             Set the model for the active (or --provider) provider

Keys are stored in the OS keychain (never plaintext on disk) with fallback to
environment variables (AI_GATEWAY_API_KEY, OPENAI_API_KEY, or RIP4_AI_API_KEY).`;

function readSecretFromTerminal(prompt: string): Promise<string> {
  return new Promise((resolve, reject) => {
    if (!process.stdin.isTTY) {
      let data = "";
      process.stdin.setEncoding("utf8");
      process.stdin.on("data", (chunk: string) => {
        data += chunk;
      });
      process.stdin.on("end", () => resolve(data.split(/\r?\n/)[0] ?? ""));
      process.stdin.on("error", reject);
      return;
    }

    process.stderr.write(prompt);
    const stdin = process.stdin;
    const wasRaw = stdin.isRaw;
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding("utf8");
    let value = "";
    const cleanup = () => {
      stdin.off("data", onData);
      if (!wasRaw) stdin.setRawMode(false);
      stdin.pause();
    };
    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === "\r" || ch === "\n") {
          cleanup();
          process.stderr.write("\n");
          resolve(value);
          return;
        }
        if (ch === "\x03") {
          cleanup();
          process.stderr.write("\n");
          reject(new Error("Cancelled"));
          return;
        }
        if (ch === "\x7f" || ch === "\b") {
          value = value.slice(0, -1);
          continue;
        }
        if (ch >= " ") {
          value += ch;
        }
      }
    };
    stdin.on("data", onData);
  });
}

function defaultIo(): AiCliIo {
  return {
    stdout: (line) => console.log(line),
    stderr: (line) => console.error(line),
    readSecret: readSecretFromTerminal,
  };
}

function parseProviderFlag(args: readonly string[]): { providerId?: string; rest: string[] } {
  const rest: string[] = [];
  let providerId: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--provider" || arg === "-p") {
      const val = args[++i];
      if (!val || val.startsWith("-")) {
        throw new Error(`Missing value for ${arg}\n\n${AI_CLI_USAGE}`);
      }
      providerId = val;
    } else if (arg.startsWith("--provider=")) {
      providerId = arg.slice("--provider=".length);
    } else {
      rest.push(arg);
    }
  }
  return { ...(providerId ? { providerId } : {}), rest };
}

function findProvider(
  providers: readonly AiProviderConfig[],
  activeId: string,
  requested?: string,
): AiProviderConfig {
  if (requested) {
    const hit = providers.find((p) => p.id === requested);
    if (!hit) {
      const ids = providers.map((p) => p.id).join(", ");
      throw new Error(`Unknown AI provider "${requested}". Configured providers: ${ids}`);
    }
    return hit;
  }
  return activeProviderOf(
    {
      activeProviderId: activeId,
      activeProfileId: "builtin:default",
      providers,
      allowWorkspaceRead: true,
      includeProjectRules: true,
      maxTurns: 12,
      maxFilesPerRun: 40,
      exportMode: "undismissed",
    },
    activeId,
  );
}

/**
 * Execute `rip4 ai ...` subcommands. Returns the process exit code (0 = ok,
 * 1 = failure, 2 = usage error).
 */
export async function runAiCli(
  args: readonly string[],
  options: AiCliOptions = {},
): Promise<number> {
  const io = options.io ?? defaultIo();
  const configStore = options.configStore ?? new AiConfigStore(aiConfigPath());
  const secretStore = options.secretStore ?? new AiSecretStore();

  const [section, ...tail] = args;
  if (!section || section === "--help" || section === "-h" || section === "help") {
    io.stdout(AI_CLI_USAGE);
    return 0;
  }

  if (section === "config") {
    let parsedCfg: { providerId?: string; rest: string[] };
    try {
      parsedCfg = parseProviderFlag(tail);
    } catch (error) {
      io.stderr(`rip4 ai config: ${(error as Error).message}`);
      return 2;
    }
    const config = await configStore.read();
    if (parsedCfg.rest[0] === "set-model") {
      const nextModel = parsedCfg.rest[1]?.trim();
      if (!nextModel) {
        io.stderr(`rip4 ai config: missing model id\n\n${AI_CLI_USAGE}`);
        return 2;
      }
      const target = findProvider(config.providers, config.activeProviderId, parsedCfg.providerId);
      await configStore.saveProvider({ ...target, model: nextModel }, true);
      io.stdout(`Set provider "${target.id}" model to ${nextModel}.`);
      return 0;
    }
    const active = activeProviderOf(config);
    io.stdout(`Config file: ${configStore.path}`);
    io.stdout(`Active provider: ${active.id} (${active.name}, ${active.kind})`);
    io.stdout(`Model: ${active.model}${active.effort ? ` (effort: ${active.effort})` : ""}`);
    if (active.baseUrl) io.stdout(`Base URL: ${active.baseUrl}`);
    io.stdout(`Profile: ${config.activeProfileId}`);
    io.stdout(`Workspace read: ${config.allowWorkspaceRead ? "enabled" : "disabled"}`);
    io.stdout(
      `Project rules (REVIEW.md/AGENTS.md): ${config.includeProjectRules ? "enabled" : "disabled"}`,
    );
    io.stdout(`Export mode: ${config.exportMode}`);
    io.stdout(`Max turns: ${config.maxTurns} · Max files/run: ${config.maxFilesPerRun}`);
    return 0;
  }

  if (section === "models") {
    let parsedModels: { providerId?: string; rest: string[] };
    try {
      parsedModels = parseProviderFlag(tail);
    } catch (error) {
      io.stderr(`rip4 ai models: ${(error as Error).message}`);
      return 2;
    }
    const config = await configStore.read();
    let target: AiProviderConfig;
    try {
      target = findProvider(config.providers, config.activeProviderId, parsedModels.providerId);
    } catch (error) {
      io.stderr(`rip4 ai models: ${(error as Error).message}`);
      return 1;
    }
    const resolved = await secretStore.resolve(target);
    const result = await verifyProviderConnection(
      target,
      resolved.key,
      options.fetch ? { fetch: options.fetch } : {},
    );
    if (!result.ok) {
      io.stderr(`FAILED: ${result.message}`);
      return 1;
    }
    const filterArg =
      parsedModels.rest[0] === "--filter" ? parsedModels.rest[1] : parsedModels.rest[0];
    const needle = filterArg?.trim().toLowerCase();
    const list = (result.models ?? []).filter((m) => !needle || m.toLowerCase().includes(needle));
    for (const m of list) io.stdout(m);
    if (!list.length) io.stdout("(no matching models)");
    return 0;
  }

  if (section !== "auth") {
    io.stderr(`rip4 ai: unknown subcommand "${section}"\n\n${AI_CLI_USAGE}`);
    return 2;
  }

  let parsed: { providerId?: string; rest: string[] };
  try {
    parsed = parseProviderFlag(tail);
  } catch (error) {
    io.stderr(`rip4 ai auth: ${(error as Error).message}`);
    return 2;
  }
  const action = parsed.rest[0] ?? "status";
  if (action === "--help" || action === "-h" || action === "help") {
    io.stdout(AI_CLI_USAGE);
    return 0;
  }

  const config = await configStore.read();
  let target: AiProviderConfig;
  try {
    target = findProvider(config.providers, config.activeProviderId, parsed.providerId);
  } catch (error) {
    io.stderr(`rip4 ai auth: ${(error as Error).message}`);
    return 1;
  }

  if (action === "status") {
    const list = parsed.providerId ? [target] : config.providers;
    const keychainOk = await secretStore.keychainAvailable();
    io.stdout(`Keychain: ${secretStore.backendName} (${keychainOk ? "available" : "unavailable"})`);
    for (const provider of list) {
      const status = await secretStore.status(provider);
      const marker = provider.id === config.activeProviderId ? "*" : " ";
      const sourceLabel =
        status.source === "keychain"
          ? `keychain (${status.maskedPreview ?? "set"})`
          : status.source === "env"
            ? `env ${status.envVar} (${status.maskedPreview ?? "set"})`
            : provider.requiresApiKey === false
              ? "no key required"
              : "not configured";
      io.stdout(
        `${marker} ${provider.id} [${provider.kind}] model=${provider.model} · key=${sourceLabel}`,
      );
    }
    return 0;
  }

  if (action === "set") {
    try {
      const value = await io.readSecret(`Enter API key for ${target.name} (${target.id}): `);
      if (!value.trim()) {
        io.stderr("rip4 ai auth: no API key entered.");
        return 1;
      }
      await secretStore.setKey(target.id, value);
      const status = await secretStore.status(target);
      io.stdout(
        `Stored API key for "${target.id}" in ${status.keychainBackend} (${status.maskedPreview ?? "saved"}).`,
      );
      return 0;
    } catch (error) {
      io.stderr(`rip4 ai auth: ${error instanceof Error ? error.message : String(error)}`);
      return 1;
    }
  }

  if (action === "clear") {
    try {
      await secretStore.clearKey(target.id);
      io.stdout(`Removed keychain API key for "${target.id}".`);
      return 0;
    } catch (error) {
      io.stderr(`rip4 ai auth: ${error instanceof Error ? error.message : String(error)}`);
      return 1;
    }
  }

  if (action === "test") {
    const resolved = await secretStore.resolve(target);
    const result = await verifyProviderConnection(
      target,
      resolved.key,
      options.fetch ? { fetch: options.fetch } : {},
    );
    if (result.ok) {
      io.stdout(`OK: ${result.message}`);
      return 0;
    }
    io.stderr(`FAILED: ${result.message}`);
    return 1;
  }

  io.stderr(`rip4 ai auth: unknown action "${action}"\n\n${AI_CLI_USAGE}`);
  return 2;
}
