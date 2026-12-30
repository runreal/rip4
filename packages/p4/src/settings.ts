import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { hostname, homedir, userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { ConnectionSettings } from "./transport.ts";

type Source = "explicit" | "config" | "env" | "enviro" | "registry" | "default";
type Env = Readonly<Record<string, string | undefined>>;
export interface WindowsRegistryValues {
  readonly user?: Readonly<Record<string, string>>;
  readonly system?: Readonly<Record<string, string>>;
}
export type ConnectionField = "port" | "user" | "client" | "charset" | "host";
const variables = {
  port: "P4PORT",
  user: "P4USER",
  client: "P4CLIENT",
  charset: "P4CHARSET",
  host: "P4HOST",
} satisfies Record<ConnectionField, string>;
export interface ResolvedSettings {
  settings: ConnectionSettings;
  origins: Partial<Record<ConnectionField, Source>>;
  /** The nearest P4CONFIG file. */
  configFile?: string;
  /** Every P4CONFIG file read, nearest first; a nearer file's entry wins. */
  configFiles?: readonly string[];
  enviroFile: string;
}

async function lookup(path: string): Promise<Map<string, string> | undefined> {
  try {
    const data = await readFile(path, "utf8");
    const result = new Map<string, string>();
    for (const line of data.split(/\r?\n/)) {
      if (/^\s*#/.test(line)) continue;
      const match = /^\s*([A-Za-z0-9_.:-]+)\s*=(.*)$/.exec(line);
      if (match) result.set(match[1]!, match[2]!.trim());
    }
    return result;
  } catch (error) {
    if (
      (error as NodeJS.ErrnoException).code === "ENOENT" ||
      (error as NodeJS.ErrnoException).code === "ENOTDIR"
    )
      return undefined;
    throw error;
  }
}

/**
 * Parse `reg.exe query <key>` stdout lines into a variable map.
 * Each value line has the shape: `    NAME    REG_SZ|REG_EXPAND_SZ    VALUE`.
 */
export function parseRegQueryOutput(output: string): Map<string, string> {
  const result = new Map<string, string>();
  for (const line of output.split(/\r?\n/)) {
    const match = /^\s+([A-Za-z0-9_.:-]+)\s+REG_(?:EXPAND_)?SZ\s+(.*)$/.exec(line);
    if (match) result.set(match[1]!, match[2]!.trim());
  }
  return result;
}

function queryWindowsRegistryKey(key: string): Promise<Map<string, string>> {
  return new Promise((done) => {
    execFile(
      "reg.exe",
      ["query", key],
      { encoding: "utf8", windowsHide: true, timeout: 3000 },
      (error, stdout) => {
        if (error || !stdout) done(new Map());
        else done(parseRegQueryOutput(stdout));
      },
    );
  });
}

async function loadRegistry(
  override?: WindowsRegistryValues,
): Promise<{ user: Map<string, string>; system: Map<string, string> }> {
  if (override) {
    return {
      user: new Map(Object.entries(override.user ?? {})),
      system: new Map(Object.entries(override.system ?? {})),
    };
  }
  if (process.platform !== "win32") return { user: new Map(), system: new Map() };
  const [user, system] = await Promise.all([
    queryWindowsRegistryKey("HKCU\\Software\\Perforce\\Environment"),
    queryWindowsRegistryKey("HKLM\\Software\\Perforce\\Environment"),
  ]);
  return { user, system };
}

/**
 * The places stock p4 reads a variable from, in its order: P4CONFIG files,
 * then the environment, then P4ENVIRO (`p4 set`), then Windows registry
 * (HKCU then HKLM on Windows).
 */
async function sources(cwd: string, env: Env, registryOverride?: WindowsRegistryValues) {
  const home = (process.platform === "win32" ? env.USERPROFILE : env.HOME) || homedir();
  const enviroFile = resolve(cwd, env.P4ENVIRO || join(home, ".p4enviro"));
  const [enviro, registry] = await Promise.all([
    lookup(enviroFile),
    loadRegistry(registryOverride),
  ]);
  const configName =
    env.P4CONFIG ||
    enviro?.get("P4CONFIG") ||
    registry.user.get("P4CONFIG") ||
    registry.system.get("P4CONFIG");
  // Stock p4 2026.1 (`p4 set`) reads every P4CONFIG file from the working
  // directory up to the root and merges them, the nearer file winning each
  // entry. An entry that is present but empty still wins: p4 then uses its
  // built-in default, not the environment or a farther file.
  let config: Map<string, string> | undefined;
  const configFiles: string[] = [];
  if (configName)
    for (let dir = cwd; ; dir = dirname(dir)) {
      const candidate = resolve(dir, configName);
      const found = await lookup(candidate);
      if (found) {
        configFiles.push(candidate);
        config ??= new Map();
        for (const [key, value] of found) if (!config.has(key)) config.set(key, value);
      }
      if (dirname(dir) === dir) break;
    }
  /** The chosen value, `null` when a config file sets the entry empty, or undefined. */
  function select(key: string): [string, Source] | null | undefined {
    if (config?.get(key) === "") return null;
    const values = [
      [config?.get(key), "config"],
      [env[key], "env"],
      [enviro?.get(key), "enviro"],
      [registry.user.get(key), "registry"],
      [registry.system.get(key), "registry"],
    ] as const;
    for (const [value, from] of values) if (value) return [value, from];
  }
  return { home, enviroFile, configName, configFiles, select };
}

/**
 * One P4 variable that is not a connection field, such as P4MERGE or
 * P4EDITOR, resolved as stock `p4 set` shows it from `cwd`. Observed with
 * p4 2026.1/3141402: a P4CONFIG entry wins over the environment, which wins
 * over P4ENVIRO and Windows registry; the value is returned as written, arguments included.
 */
export async function resolveVariable(
  name: string,
  {
    cwd = process.cwd(),
    env = process.env,
    registry,
  }: { cwd?: string; env?: Env; registry?: WindowsRegistryValues } = {},
): Promise<string | undefined> {
  return (await sources(resolve(cwd), env, registry)).select(name)?.[0];
}

/** The charset that P4 finds itself when none is given, as `resolveSettings` does. */
export async function inheritedCharset({
  port,
  cwd = process.cwd(),
  env = process.env,
}: Pick<ConnectionSettings, "port" | "cwd"> & { env?: Env }): Promise<string | undefined> {
  const { select } = await sources(resolve(cwd), env);
  const found = select("P4CHARSET");
  if (found === null) return undefined;
  const server = port || select("P4PORT")?.[0] || "perforce:1666";
  return (found ?? select(`P4_${server}_CHARSET`))?.[0];
}

export async function resolveSettings({
  explicit = {},
  cwd = process.cwd(),
  env = process.env,
  registry,
}: {
  explicit?: Partial<Pick<ConnectionSettings, ConnectionField>>;
  cwd?: string;
  env?: Env;
  registry?: WindowsRegistryValues;
} = {}): Promise<ResolvedSettings> {
  cwd = resolve(cwd);
  const { home, enviroFile, configName, configFiles, select } = await sources(cwd, env, registry);
  const origins: ResolvedSettings["origins"] = {};
  const settings: ConnectionSettings = { cwd };
  const defaults = {
    port: "perforce:1666",
    user: env.USER || env.USERNAME || userInfo().username,
    client: hostname().split(".")[0] || hostname(),
    host: hostname(),
  };
  for (const [field, key] of Object.entries(variables) as [ConnectionField, string][]) {
    const fallback = () =>
      field === "charset" ? undefined : ([defaults[field], "default"] as const);
    const found = explicit[field] ? ([explicit[field], "explicit"] as const) : select(key);
    const chosen =
      found === null
        ? fallback()
        : (found ??
          (field === "charset" ? select(`P4_${settings.port}_CHARSET`) : undefined) ??
          fallback());
    if (chosen) {
      settings[field] = chosen[0];
      origins[field] = chosen[1];
    }
  }
  const windows = process.platform === "win32";
  const clean: Record<string, string> = {};
  // Do not forward arbitrary application secrets to the session host or p4.
  for (const key of [
    "PATH",
    "Path",
    "HOME",
    "USERPROFILE",
    "SystemRoot",
    "WINDIR",
    "TMP",
    "TEMP",
    "TMPDIR",
    "LANG",
    "LC_ALL",
    "USERNAME",
    "USER",
  ]) {
    if (env[key]) clean[key] = env[key]!;
  }
  clean.P4ENVIRO = enviroFile;
  // Resolve settings ourselves, but preserve stock cwd lookup for other
  // non-connection variables (e.g. P4IGNORE) used by the CLI.
  if (configName) clean.P4CONFIG = configName;
  if (env.P4IGNORE) clean.P4IGNORE = env.P4IGNORE;
  clean.P4TICKETS = resolve(
    cwd,
    select("P4TICKETS")?.[0] ?? join(home, windows ? "p4tickets.txt" : ".p4tickets"),
  );
  clean.P4TRUST = resolve(
    cwd,
    select("P4TRUST")?.[0] ?? join(home, windows ? "p4trust.txt" : ".p4trust"),
  );
  settings.env = clean;
  return {
    settings,
    origins,
    ...(configFiles.length ? { configFile: configFiles[0]!, configFiles } : {}),
    enviroFile,
  };
}

export function connectionFlags(args: readonly string[]): {
  cwd?: string;
  explicit: Partial<Pick<ConnectionSettings, ConnectionField>>;
} {
  const names = {
    "-p": "port",
    "-u": "user",
    "-c": "client",
    "-C": "charset",
    "-H": "host",
    "-d": "cwd",
  } as const;
  const explicit: Partial<Pick<ConnectionSettings, ConnectionField>> = {};
  let cwd: string | undefined;
  for (let i = 0; i < args.length; i += 2) {
    const flag = args[i]!;
    if (!Object.hasOwn(names, flag) || !args[i + 1] || args[i + 1]!.startsWith("-"))
      throw new Error(
        "Usage: rip4 [-p server] [-u user] [-c workspace] [-C charset] [-H host] [-d directory]",
      );
    const name = names[flag as keyof typeof names];
    if (name === "cwd") cwd = resolve(args[i + 1]!);
    else explicit[name] = args[i + 1]!;
  }
  return { explicit, ...(cwd ? { cwd } : {}) };
}
