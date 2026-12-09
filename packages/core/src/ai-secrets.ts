import { execFile, spawn } from "node:child_process";
import type { AiProviderConfig } from "@rip4/ai";

export type SecretSource = "keychain" | "env" | "none";

export interface ResolvedSecret {
  readonly key: string | undefined;
  readonly source: SecretSource;
  readonly envVar?: string;
  readonly backend?: string;
}

export interface SecretStatus {
  readonly configured: boolean;
  readonly source: SecretSource;
  readonly envVar?: string;
  readonly keychainAvailable: boolean;
  readonly keychainBackend: string;
  readonly maskedPreview?: string;
}

export interface KeychainBackend {
  readonly name: string;
  available(): Promise<boolean>;
  get(service: string, account: string): Promise<string | undefined>;
  set(service: string, account: string, secret: string): Promise<void>;
  delete(service: string, account: string): Promise<void>;
}

const KEYCHAIN_SERVICE = "rip4.ai";
const CMD_TIMEOUT_MS = 5000;

function runExecFile(
  executable: string,
  args: readonly string[],
  timeout = CMD_TIMEOUT_MS,
): Promise<{ status: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(
      executable,
      [...args],
      { encoding: "utf8", timeout, windowsHide: true },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({ status: 0, stdout: stdout ?? "", stderr: stderr ?? "" });
          return;
        }
        const code = typeof error.code === "number" ? error.code : 1;
        resolve({ status: code, stdout: stdout ?? "", stderr: stderr ?? error.message });
      },
    );
  });
}

function runWithStdin(
  executable: string,
  args: readonly string[],
  stdinText: string,
  timeout = CMD_TIMEOUT_MS,
): Promise<{ status: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result: { status: number; stdout: string; stderr: string }) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    let child;
    try {
      child = spawn(executable, [...args], {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (error) {
      finish({
        status: 1,
        stdout: "",
        stderr: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill();
      finish({ status: 1, stdout, stderr: "Keychain helper timed out" });
    }, timeout);
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      finish({ status: 1, stdout, stderr: error.message });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      finish({ status: code ?? 1, stdout, stderr });
    });
    child.stdin?.on("error", () => {});
    child.stdin?.end(stdinText);
  });
}

function validateKey(value: string): string {
  const trimmed = value.trim();
  // oxlint-disable-next-line no-control-regex -- API keys must not contain control characters or newlines
  if (!trimmed || trimmed.length > 4096 || /[\x00-\x1f\x7f]/.test(trimmed)) {
    throw new Error("API key must be a non-empty single-line string without control characters");
  }
  return trimmed;
}

function validateAccount(account: string): string {
  const trimmed = account.trim();
  if (!/^[a-zA-Z0-9._-]{1,64}$/.test(trimmed)) {
    throw new Error("Provider id must contain only letters, digits, '.', '_', or '-'");
  }
  return trimmed;
}

/** Mask an API key for display so the secret itself is never printed. */
export function maskApiKey(key: string | undefined): string | undefined {
  if (!key) return undefined;
  const trimmed = key.trim();
  if (!trimmed) return undefined;
  if (trimmed.length <= 8) return "••••••••";
  return `${trimmed.slice(0, 3)}••••${trimmed.slice(-4)}`;
}

/**
 * macOS Keychain backend via `/usr/bin/security`.
 * Uses `security -i` (interactive stdin) on writes so the secret never appears
 * in process command-line arguments (`ps`).
 */
function createMacKeychainBackend(): KeychainBackend {
  const bin = "/usr/bin/security";
  const quoteArg = (val: string) => `"${val.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
  return {
    name: "macOS Keychain",
    async available() {
      const res = await runExecFile(bin, ["help"]);
      return res.status === 0 || res.stderr.includes("security");
    },
    async get(service, account) {
      const res = await runExecFile(bin, [
        "find-generic-password",
        "-s",
        service,
        "-a",
        account,
        "-w",
      ]);
      if (res.status !== 0) return undefined;
      const val = res.stdout.trim();
      return val || undefined;
    },
    async set(service, account, secret) {
      const cmd = `add-generic-password -U -s ${quoteArg(service)} -a ${quoteArg(account)} -w ${quoteArg(secret)}\n`;
      const res = await runWithStdin(bin, ["-i"], cmd);
      if (res.status !== 0) {
        throw new Error(
          `Failed to store API key in macOS Keychain: ${res.stderr.trim() || "unknown error"}`,
        );
      }
    },
    async delete(service, account) {
      await runExecFile(bin, ["delete-generic-password", "-s", service, "-a", account]);
    },
  };
}

/** Linux Secret Service backend via `secret-tool` (libsecret). */
function createLinuxSecretToolBackend(): KeychainBackend {
  const bin = "secret-tool";
  return {
    name: "Linux Secret Service (secret-tool)",
    async available() {
      const res = await runExecFile("which", [bin]);
      return res.status === 0 && res.stdout.trim().length > 0;
    },
    async get(service, account) {
      const res = await runExecFile(bin, ["lookup", "service", service, "provider", account]);
      if (res.status !== 0) return undefined;
      const val = res.stdout.trim();
      return val || undefined;
    },
    async set(service, account, secret) {
      const res = await runWithStdin(
        bin,
        ["store", `--label=rip4 AI (${account})`, "service", service, "provider", account],
        secret,
      );
      if (res.status !== 0) {
        throw new Error(
          `Failed to store API key in Secret Service: ${res.stderr.trim() || "secret-tool failed"}`,
        );
      }
    },
    async delete(service, account) {
      await runExecFile(bin, ["clear", "service", service, "provider", account]);
    },
  };
}

/**
 * Windows DPAPI / Credential Manager backend via PowerShell
 * `ProtectedData` + Credential Manager registry/store (current-user scope).
 */
function createWindowsKeychainBackend(): KeychainBackend {
  const ps = "powershell.exe";
  const target = (service: string, account: string) => `${service}:${account}`;
  const psBase = (script: string) => ["-NoProfile", "-NonInteractive", "-Command", script] as const;
  return {
    name: "Windows Credential Store (DPAPI)",
    async available() {
      const res = await runExecFile(ps, psBase("$PSVersionTable.PSVersion.Major"));
      return res.status === 0;
    },
    async get(service, account) {
      const name = target(service, account).replace(/[^a-zA-Z0-9._:-]/g, "_");
      const script = [
        "$ErrorActionPreference='Stop';",
        "Add-Type -AssemblyName System.Security;",
        `$p=Join-Path $env:LOCALAPPDATA 'rip4\\secrets\\${name}.dpapi';`,
        "if (-not (Test-Path $p)) { exit 1 }",
        "$b=[Convert]::FromBase64String((Get-Content -Raw $p).Trim());",
        "$u=[System.Security.Cryptography.ProtectedData]::Unprotect($b,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser);",
        "[Console]::Out.Write([Text.Encoding]::UTF8.GetString($u))",
      ].join(" ");
      const res = await runExecFile(ps, psBase(script));
      if (res.status !== 0) return undefined;
      const val = res.stdout.trim();
      return val || undefined;
    },
    async set(service, account, secret) {
      const name = target(service, account).replace(/[^a-zA-Z0-9._:-]/g, "_");
      const script = [
        "$ErrorActionPreference='Stop';",
        "Add-Type -AssemblyName System.Security;",
        "$s=[Console]::In.ReadToEnd().Trim();",
        "$dir=Join-Path $env:LOCALAPPDATA 'rip4\\secrets';",
        "New-Item -ItemType Directory -Force -Path $dir | Out-Null;",
        "$b=[System.Security.Cryptography.ProtectedData]::Protect([Text.Encoding]::UTF8.GetBytes($s),$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser);",
        `[IO.File]::WriteAllText((Join-Path $dir '${name}.dpapi'), [Convert]::ToBase64String($b))`,
      ].join(" ");
      const res = await runWithStdin(ps, psBase(script), secret);
      if (res.status !== 0) {
        throw new Error(
          `Failed to store API key with Windows DPAPI: ${res.stderr.trim() || "PowerShell error"}`,
        );
      }
    },
    async delete(service, account) {
      const name = target(service, account).replace(/[^a-zA-Z0-9._:-]/g, "_");
      const script = `$p=Join-Path $env:LOCALAPPDATA 'rip4\\secrets\\${name}.dpapi'; if (Test-Path $p) { Remove-Item -Force $p }`;
      await runExecFile(ps, psBase(script));
    },
  };
}

function createUnavailableBackend(): KeychainBackend {
  return {
    name: "Unavailable",
    available: async () => false,
    get: async () => undefined,
    set: async () => {
      throw new Error("No OS keychain backend is available on this platform");
    },
    delete: async () => {},
  };
}

export function defaultKeychainBackend(
  platform: NodeJS.Platform = process.platform,
): KeychainBackend {
  if (platform === "darwin") return createMacKeychainBackend();
  if (platform === "linux") return createLinuxSecretToolBackend();
  if (platform === "win32") return createWindowsKeychainBackend();
  return createUnavailableBackend();
}

export function envVarsForProvider(provider: Pick<AiProviderConfig, "kind" | "envVar">): string[] {
  const vars: string[] = [];
  if (provider.envVar?.trim()) vars.push(provider.envVar.trim());
  const defaultVar = provider.kind === "gateway" ? "AI_GATEWAY_API_KEY" : "OPENAI_API_KEY";
  if (!vars.includes(defaultVar)) vars.push(defaultVar);
  if (!vars.includes("RIP4_AI_API_KEY")) vars.push("RIP4_AI_API_KEY");
  return vars;
}

/**
 * Resolves and manages AI provider API keys securely.
 * Precedence: OS Keychain first, then environment variable fallback.
 * Never writes plaintext keys to disk.
 */
export class AiSecretStore {
  private cachedAvailable: boolean | undefined;

  constructor(
    private readonly backend: KeychainBackend = defaultKeychainBackend(),
    private readonly env: Readonly<Record<string, string | undefined>> = process.env,
    private readonly service = KEYCHAIN_SERVICE,
  ) {}

  get backendName(): string {
    return this.backend.name;
  }

  async keychainAvailable(): Promise<boolean> {
    if (this.cachedAvailable === undefined) {
      try {
        this.cachedAvailable = await this.backend.available();
      } catch {
        this.cachedAvailable = false;
      }
    }
    return this.cachedAvailable;
  }

  async resolve(
    provider: Pick<AiProviderConfig, "id" | "kind" | "envVar">,
  ): Promise<ResolvedSecret> {
    const account = validateAccount(provider.id);
    if (await this.keychainAvailable()) {
      try {
        const stored = await this.backend.get(this.service, account);
        if (stored?.trim()) {
          return { key: stored.trim(), source: "keychain", backend: this.backend.name };
        }
      } catch {
        // Fall through to environment variable fallback if keychain read fails.
      }
    }
    for (const envName of envVarsForProvider(provider)) {
      const value = this.env[envName]?.trim();
      if (value) {
        return { key: value, source: "env", envVar: envName };
      }
    }
    return { key: undefined, source: "none" };
  }

  async setKey(providerId: string, rawKey: string): Promise<void> {
    const account = validateAccount(providerId);
    const key = validateKey(rawKey);
    if (!(await this.keychainAvailable())) {
      throw new Error(
        `OS keychain (${this.backend.name}) is unavailable. Set an environment variable (e.g. AI_GATEWAY_API_KEY or OPENAI_API_KEY) instead — rip4 never stores plaintext API keys on disk.`,
      );
    }
    await this.backend.set(this.service, account, key);
  }

  async clearKey(providerId: string): Promise<void> {
    const account = validateAccount(providerId);
    if (!(await this.keychainAvailable())) return;
    await this.backend.delete(this.service, account);
  }

  async status(
    provider: Pick<AiProviderConfig, "id" | "kind" | "envVar" | "requiresApiKey">,
  ): Promise<SecretStatus> {
    const keychainAvailable = await this.keychainAvailable();
    const resolved = await this.resolve(provider);
    const configured = resolved.key !== undefined || provider.requiresApiKey === false;
    const maskedPreview = maskApiKey(resolved.key);
    return {
      configured,
      source: resolved.source,
      ...(resolved.envVar ? { envVar: resolved.envVar } : {}),
      keychainAvailable,
      keychainBackend: this.backend.name,
      ...(maskedPreview ? { maskedPreview } : {}),
    };
  }
}
