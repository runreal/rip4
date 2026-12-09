/** What `rip4` was asked to do, before the P4 flags are read (see `connectionFlags` in core). */
export interface CommandLine {
  /** Watch local workspace files and auto-reload the open pending diff. */
  watch: boolean;
  /** Everything else: the P4 flags. */
  p4: string[];
}

export const USAGE = `Usage: rip4 [--watch] [-p port] [-u user] [-c client] [-C charset] [-H host] [-d directory]
       rip4 ai auth [status|set|clear|test] [--provider <id>] | rip4 ai config
       rip4 doctor | --version | --help

  --watch        watch local workspace files and auto-reload the open pending diff

Set RIP4_TRANSPORT=cli to use the stock p4 CLI explicitly.
Set RIP4_P4 to the absolute stock p4 executable for CLI fallback.`;

/** Separates `rip4` flags from the P4 flags. */
export function parseCommandLine(args: readonly string[]): CommandLine {
  const p4: string[] = [];
  let watch = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--watch") watch = true;
    else if (arg.startsWith("--")) throw new Error(`Unknown option ${arg}\n\n${USAGE}`);
    else p4.push(arg);
  }
  return { watch, p4 };
}
