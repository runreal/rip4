import { spawnSync } from "node:child_process";
import { isAbsolute } from "node:path";

/** What `libraryRequirement` in @rip4/p4-native reports (structural: no import here). */
export interface LibraryRequirement {
  requires?: string;
  system?: string;
  satisfied?: boolean;
  error?: string;
}

/** One doctor line, for example "macOS 12.0 or later (this system: macOS 27.2.1)". */
export function describeRequirement(requirement: LibraryRequirement): string {
  if (requirement.error) return `unknown (${requirement.error})`;
  if (!requirement.requires) return "no recorded OS version requirement";
  const system = requirement.system ? ` (this system: ${requirement.system})` : "";
  return `${requirement.requires} or later${system}${requirement.satisfied === false ? "; this system is too old for the shim" : ""}`;
}

export interface Startup {
  native: string;
  /** The shim's OS requirement against this system; read for doctor and on probe failure. */
  requirement?: string;
  executable?: string;
  cli: string;
  transport: "native" | "cli" | "unavailable";
  warning?: string;
}

export function startup(
  runtime: {
    compiled: boolean;
    defaultLibraryPath(): string;
    hostCommand(): string[];
    libraryRequirement?(path: string): LibraryRequirement;
  },
  env = process.env,
  options: { doctor?: boolean } = {},
): Startup {
  const [host, ...args] = runtime.hostCommand();
  const probe = spawnSync(host!, [...args, "--probe"], {
    encoding: "utf8",
    timeout: 3000,
    maxBuffer: 32768,
    env,
    windowsHide: true,
  });
  const abi = /^libp4x ABI (\d+)\s*$/.exec(probe.stdout ?? "");
  const ok = probe.status === 0 && abi !== null;
  const loadFailure = probe.status === 3 && probe.stderr?.startsWith("rip4 native load: ");
  const probed = ok
    ? `libp4x ABI ${abi[1]} at ${runtime.defaultLibraryPath()}`
    : probe.stderr?.trim() ||
      probe.error?.message ||
      `host probe failed (${probe.signal ?? probe.status})`;
  const shim =
    (options.doctor || !ok) && runtime.libraryRequirement
      ? runtime.libraryRequirement(runtime.defaultLibraryPath())
      : undefined;
  const requirement = shim && describeRequirement(shim);
  // A failed load on a system older than the shim's requirement is explained by it.
  const native =
    !ok && shim?.satisfied === false
      ? `${probed} (libp4x needs ${shim.requires}; this system has ${shim.system})`
      : probed;

  // Compiled bundles do not discover or ship a stock executable implicitly.
  const configured = env.RIP4_P4;
  const candidate = configured ?? (!runtime.compiled ? "p4" : undefined);
  const explicit = env.RIP4_TRANSPORT === "cli";
  const tryCli = explicit || loadFailure;
  let executable: string | undefined;
  let cli = candidate ? "not probed" : "not configured (set RIP4_P4 to the absolute stock p4 path)";
  if (candidate && tryCli) {
    if (runtime.compiled && !isAbsolute(candidate)) {
      cli = "RIP4_P4 must be an absolute path in compiled builds";
    } else {
      const check = spawnSync(candidate, ["-V"], {
        encoding: "utf8",
        env,
        timeout: 3000,
        maxBuffer: 32768,
        windowsHide: true,
      });
      if (check.status === 0 && /^Rev\. P4\//m.test(check.stdout ?? "")) {
        cli = `stock p4 available at ${candidate}`;
        executable = candidate;
      } else {
        cli = `stock p4 unavailable at ${candidate}: ${check.error?.message ?? "not a working stock p4"}`;
      }
    }
  }
  const base = { native, cli, ...(requirement && { requirement }) };
  if (!explicit && ok) return { ...base, transport: "native" };
  if (!tryCli) {
    return {
      ...base,
      transport: "unavailable",
      warning: `Native startup probe failed: ${native}.`,
    };
  }
  const warning = explicit
    ? "CLI transport explicitly requested"
    : `Native transport unavailable: ${native}`;
  return executable
    ? {
        ...base,
        executable,
        transport: "cli",
        warning: `${warning}; using stock p4 (${executable}).`,
      }
    : { ...base, transport: "unavailable", warning: `${warning}; ${cli}.` };
}
