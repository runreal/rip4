// A long-lived p4d that this process did not start: the Docker lab's seeded server
// (docker/README.md). Commands run with the pinned stock p4 under the same
// isolation as LabServer, so a developer's own P4CONFIG, tickets and trust never
// apply. Only for servers made for testing; the seed writes to the depot.
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isolatedEnv, runP4, type P4Options, type P4Result } from "./server.ts";
import type { Seeded } from "./seed.ts";
import { locateToolchain, type Toolchain } from "./toolchain.ts";

/** Server key that records what `seed` created, so a second seed is a no-op. */
export const SEED_KEY = "rip4.seed";

export class RemoteServer {
  private constructor(
    readonly toolchain: Toolchain,
    readonly p4port: string,
    /** Local scratch directory for workspace roots, tickets and trust. */
    readonly base: string,
  ) {}

  static async open(options: { port: string; base: string }): Promise<RemoteServer> {
    const toolchain = await locateToolchain({ verify: false });
    const base = resolve(options.base);
    mkdirSync(base, { recursive: true });
    return new RemoteServer(toolchain, options.port, base);
  }

  env(overrides: { user?: string; client?: string } = {}): Record<string, string> {
    const env: Record<string, string> = {
      ...isolatedEnv(this.base),
      P4PORT: this.p4port,
      P4USER: overrides.user ?? "dev",
      P4CONFIG: ".p4config.rip4-lab",
      P4ENVIRO: join(this.base, "p4enviro"),
      P4TICKETS: join(this.base, "p4tickets"),
      P4TRUST: join(this.base, "p4trust"),
      P4EDITOR: "false",
    };
    if (overrides.client) env.P4CLIENT = overrides.client;
    return env;
  }

  workspaceRoot(client: string): string {
    return join(this.base, "ws", client);
  }

  p4(args: string[], options: P4Options = {}): Promise<P4Result> {
    return runP4(this.toolchain.p4, this.env(options), options.cwd ?? this.base, args, options);
  }

  /** Waits until the server answers `p4 info`. */
  async waitReady(timeoutMs = 30_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    let last = "";
    while (Date.now() < deadline) {
      const result = await this.p4(["-ztag", "info"], { check: false });
      if (result.exitCode === 0) return;
      last = result.stderr || result.stdout;
      await delay(250);
    }
    throw new Error(`${this.p4port} did not answer p4 info within ${timeoutMs} ms: ${last}`);
  }

  /** What an earlier `seed` recorded on this server, if it was seeded. */
  async seeded(): Promise<Seeded | undefined> {
    const { stdout } = await this.p4(["key", SEED_KEY]);
    const value = stdout.trim();
    return value === "" || value === "0" ? undefined : (JSON.parse(value) as Seeded);
  }

  /** True when the depot has any change, seeded by us or not. */
  async hasChanges(): Promise<boolean> {
    const { stdout } = await this.p4(["changes", "-m1"]);
    return stdout.trim() !== "";
  }

  async recordSeed(seeded: Seeded): Promise<void> {
    await this.p4(["key", SEED_KEY, JSON.stringify(seeded)]);
  }
}
