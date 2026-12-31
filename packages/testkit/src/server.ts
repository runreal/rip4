// A disposable, loopback-only reference p4d for tests, spikes and benchmarks.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, connect } from "node:net";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { locateToolchain, REPO_ROOT, type Toolchain } from "./toolchain.ts";

// Same profile the lab uses for its reference server ("loopback-legacy-security"):
// 2026.1 defaults to security=4 with no auto-created users, which would need a
// bootstrap login before any command. These overrides do NOT exercise real
// authentication; auth has its own spike work.
const REFERENCE_CONFIG = [
  "security=0",
  "dm.user.noautocreate=0",
  "dm.user.setinitialpasswd=1",
  "run.users.authorize=0",
  "dm.user.autoprotections=0",
];

export const LAB_PASSWORD = "Fixture-only-Passphrase-2034!";

export interface P4Result {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface P4Options {
  user?: string;
  client?: string;
  cwd?: string;
  stdin?: string | Uint8Array;
  check?: boolean;
}

/** Runs a stock p4 executable with exactly the given environment. */
export async function runP4(
  executable: string,
  env: Record<string, string>,
  cwd: string,
  args: string[],
  options: Pick<P4Options, "stdin" | "check"> = {},
): Promise<P4Result> {
  const proc = spawn(executable, args, {
    cwd,
    env,
    stdio: [options.stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  const outChunks: Buffer[] = [];
  const errChunks: Buffer[] = [];
  proc.stdout!.on("data", (chunk: Buffer) => outChunks.push(chunk));
  proc.stderr!.on("data", (chunk: Buffer) => errChunks.push(chunk));
  if (options.stdin !== undefined) {
    proc.stdin!.end(typeof options.stdin === "string" ? options.stdin : Buffer.from(options.stdin));
  }
  const exitCode = await new Promise<number>((resolve, reject) => {
    proc.once("error", reject);
    proc.once("close", (code, signal) => resolve(code ?? (signal ? 1 : 0)));
  });
  const stdout = Buffer.concat(outChunks).toString("utf8");
  const stderr = Buffer.concat(errChunks).toString("utf8");
  if ((options.check ?? true) && exitCode !== 0) {
    throw new Error(`p4 ${args.join(" ")} exited ${exitCode}: ${stderr || stdout}`);
  }
  return { stdout, stderr, exitCode };
}

async function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      probe.close(() =>
        typeof address === "object" && address
          ? resolvePort(address.port)
          : reject(new Error("no port")),
      );
    });
  });
}

async function waitForPort(port: number, child: ChildProcess, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null)
      throw new Error(`p4d exited with ${child.exitCode} before listening`);
    const open = await new Promise<boolean>((done) => {
      const socket = connect(port, "127.0.0.1");
      socket.once("connect", () => (socket.destroy(), done(true)));
      socket.once("error", () => done(false));
    });
    if (open) return;
    await delay(30);
  }
  throw new Error(`p4d did not listen on ${port} within ${timeoutMs} ms`);
}

export function isolatedEnv(home: string): Record<string, string> {
  const env: Record<string, string> = { PATH: process.env.PATH ?? "", HOME: home };
  if (process.platform === "win32") {
    env.USERPROFILE = home;
    if (process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
  }
  return env;
}

const caseFlag = (insensitive: boolean) => (insensitive ? "-C1" : "-C0");

export class LabServer {
  private constructor(
    readonly toolchain: Toolchain,
    /** Scratch directory holding the server root and all workspaces. */
    readonly base: string,
    readonly port: number,
    readonly unicode: boolean,
    private child: ChildProcess,
    readonly ssl: boolean,
    private readonly secure: boolean,
    private readonly keep: boolean,
    /** Started with `-C1`: names and paths compare case-insensitively. */
    readonly caseInsensitive: boolean,
  ) {}

  get p4port(): string {
    return `${this.ssl ? "ssl:" : ""}127.0.0.1:${this.port}`;
  }

  static async start(
    options: {
      keep?: boolean;
      verify?: boolean;
      unicode?: boolean;
      /** Serve TLS with a self-signed certificate made by p4d, or with this PEM pair. */
      ssl?: boolean | { key: string; certificate: string };
      secure?: boolean;
      /** Start p4d with `-C1` instead of `-C0` (fixed for the life of the root). */
      caseInsensitive?: boolean;
      /**
       * The directory the server's own directory is made in; `.lab/` in the
       * repository by default. A walkthrough recorded for others uses a neutral
       * one, so no path on screen names the account it ran under.
       */
      parent?: string;
    } = {},
  ): Promise<LabServer> {
    const toolchain = await locateToolchain({ verify: options.verify ?? true });
    const labDir = options.parent ?? join(REPO_ROOT, ".lab");
    mkdirSync(labDir, { recursive: true });
    const base = mkdtempSync(join(labDir, "server-"));
    const root = join(base, "root");
    mkdirSync(root);
    const unicode = options.unicode ?? false;
    const caseInsensitive = options.caseInsensitive ?? false;
    if (unicode) {
      const upgrade = spawnSync(toolchain.p4d, ["-r", root, caseFlag(caseInsensitive), "-xi"], {
        cwd: base,
        env: isolatedEnv(base),
        encoding: "utf8",
        windowsHide: true,
      });
      if (upgrade.status !== 0) {
        rmSync(base, { recursive: true, force: true });
        throw new Error(`p4d -xi failed: ${upgrade.stderr || upgrade.stdout}`);
      }
    }
    const ssl = Boolean(options.ssl ?? options.secure ?? false);
    let server: LabServer | undefined;
    try {
      if (typeof options.ssl === "object") {
        // p4d refuses a directory or files that others can read.
        const dir = join(base, "ssl");
        mkdirSync(dir, { mode: 0o700 });
        writeFileSync(join(dir, "privatekey.txt"), options.ssl.key, { mode: 0o600 });
        writeFileSync(join(dir, "certificate.txt"), options.ssl.certificate, { mode: 0o600 });
      } else if (ssl) LabServer.generateKey(toolchain, base);
      // freePort() releases the port before p4d binds it, so a server started in parallel can
      // take it first; p4d then exits before listening. Try again on a fresh port.
      let port = 0;
      let child: ChildProcess | undefined;
      for (let attempt = 1; !child; attempt++) {
        port = await freePort();
        try {
          child = await LabServer.launch(toolchain, base, port, ssl, false, caseInsensitive);
        } catch (error) {
          const lostPort = error instanceof Error && error.message.includes("before listening");
          if (!lostPort || attempt === 5) throw error;
        }
      }
      server = new LabServer(
        toolchain,
        base,
        port,
        unicode,
        child,
        ssl,
        options.secure ?? false,
        options.keep ?? false,
        caseInsensitive,
      );
      if (options.secure) {
        // Bootstrap only this disposable endpoint; restart without the lowered
        // flags so every test command runs under 2026.1's secure defaults.
        if (ssl) await server.p4(["trust", "-y"]);
        await server.p4(["user", "-i"], {
          stdin: "User: dev\nEmail: dev@example.test\nFullName: Fixture User\n",
        });
        await server.p4(["protect", "-i"], { stdin: "Protections:\n\tsuper user dev * //...\n" });
        await server.p4(["passwd"], { stdin: `${LAB_PASSWORD}\n${LAB_PASSWORD}\n` });
        if (ssl) rmSync(join(base, "p4trust"), { force: true });
        await server.restart();
      }
      return server;
    } catch (error) {
      await server?.stop();
      if (!options.keep) rmSync(base, { recursive: true, force: true });
      throw error;
    }
  }

  private static generateKey(toolchain: Toolchain, base: string) {
    const dir = join(base, "ssl");
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { mode: 0o700 });
    const result = spawnSync(toolchain.p4d, ["-Gc"], {
      cwd: base,
      env: { ...isolatedEnv(base), P4SSLDIR: dir },
      encoding: "utf8",
      windowsHide: true,
    });
    if (result.status !== 0) throw new Error(`p4d -Gc: ${result.stderr}`);
  }

  async restart({ rotateKey = false }: { rotateKey?: boolean } = {}) {
    await this.stopProcess();
    if (rotateKey) {
      if (!this.ssl) throw new Error("Cannot rotate a cleartext fixture");
      LabServer.generateKey(this.toolchain, this.base);
    }
    this.child = await LabServer.launch(
      this.toolchain,
      this.base,
      this.port,
      this.ssl,
      this.secure,
      this.caseInsensitive,
    );
  }

  private static async launch(
    toolchain: Toolchain,
    base: string,
    port: number,
    ssl: boolean,
    secure: boolean,
    caseInsensitive: boolean,
  ) {
    const root = join(base, "root");
    const argv = [
      "-r",
      root,
      "-p",
      `${ssl ? "ssl:" : ""}127.0.0.1:${port}`,
      "-L",
      join(base, "p4d.log"),
      caseFlag(caseInsensitive),
    ];
    if (!secure) for (const setting of REFERENCE_CONFIG) argv.push("-v", setting);
    const child = spawn(toolchain.p4d, argv, {
      stdio: "ignore",
      cwd: base,
      env: { ...isolatedEnv(base), ...(ssl ? { P4SSLDIR: join(base, "ssl") } : {}) },
    });
    const ready = waitForPort(port, child, 10_000);
    const started = new Promise<void>((_resolve, reject) => child.once("error", reject));
    try {
      await Promise.race([ready, started]);
    } catch (error) {
      child.kill();
      throw error;
    }
    return child;
  }

  /**
   * Environment that isolates a p4 invocation from the developer's own
   * P4CONFIG/P4ENVIRO/tickets so tests can never touch a real server.
   */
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
    if (this.unicode) env.P4CHARSET = "utf8";
    if (overrides.client) env.P4CLIENT = overrides.client;
    return env;
  }

  workspaceRoot(client: string): string {
    return join(this.base, "ws", client);
  }

  /** Runs the pinned stock p4 CLI. Used for seeding and as the test oracle. */
  p4(args: string[], options: P4Options = {}): Promise<P4Result> {
    return runP4(this.toolchain.p4, this.env(options), options.cwd ?? this.base, args, options);
  }

  private async stopProcess(): Promise<void> {
    if (this.child.exitCode === null) {
      this.child.kill("SIGTERM");
      await new Promise((done) => this.child.once("exit", done));
    }
  }

  async stop(): Promise<void> {
    await this.stopProcess();
    if (!this.keep) rmSync(this.base, { recursive: true, force: true });
  }
}
