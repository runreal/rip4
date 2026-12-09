import { spawnSync } from "node:child_process";
import { isAbsolute } from "node:path";

type Run = (
  command: string,
  args: string[],
) => { status: number | null; stdout?: string | null; stderr?: string | null; error?: Error };

const run: Run = (command, args) =>
  spawnSync(command, args, {
    timeout: 3000,
    encoding: "utf8",
    maxBuffer: 32768,
    windowsHide: true,
  });

export type TransportChoice =
  | { kind: "native"; command: string[] }
  | { kind: "cli"; executable: string; reason: string }
  | { kind: "none"; reason: string };

/**
 * Pick the web server's transport the way the terminal UI does
 * (apps/tui/src/startup.ts): the session host (`rip4 host`) when its probe
 * answers, otherwise stock `p4` when one is configured and answers `-V`. A
 * compiled build never searches PATH: `RIP4_P4` must be an absolute path there.
 */
export function chooseTransport(options: {
  hostCommand: readonly string[];
  compiled: boolean;
  env: NodeJS.ProcessEnv;
  run?: Run;
}): TransportChoice {
  const exec = options.run ?? run;
  const [host, ...args] = options.hostCommand;
  const probe = exec(host!, [...args, "--probe"]);
  if (probe.status === 0 && /^libp4x ABI \d+\s*$/.test(probe.stdout ?? ""))
    return { kind: "native", command: [...options.hostCommand] };
  const reason = `the session host did not start (${
    probe.stderr?.trim() || probe.error?.message || `exit ${probe.status}`
  })`;
  const configured = options.env.RIP4_P4;
  const candidate = configured ?? (options.compiled ? undefined : "p4");
  if (!candidate)
    return { kind: "none", reason: `${reason}; set RIP4_P4 to an absolute stock p4 path` };
  if (options.compiled && !isAbsolute(candidate))
    return { kind: "none", reason: `${reason}; RIP4_P4 must be an absolute path` };
  const check = exec(candidate, ["-V"]);
  if (check.status === 0 && /^Rev\. P4\//m.test(check.stdout ?? ""))
    return { kind: "cli", executable: candidate, reason };
  return {
    kind: "none",
    reason: `${reason}; stock p4 at ${candidate} did not answer (${
      check.error?.message ?? "not a working stock p4"
    })`,
  };
}
