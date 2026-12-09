/* Opt-in official Swarm fixture. No external service or inherited Perforce configuration. */
import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { join, resolve } from "node:path";
import { createServer as createTlsServer } from "node:tls";
import { caFetch } from "@rip4/swarm";
import pin from "../../../toolchain.json" with { type: "json" };
import { locateToolchain, REPO_ROOT } from "./toolchain.ts";

import { SWARM_LAB_BUILD, SWARM_LAB_IMAGES } from "./swarm-images.ts";
export { SWARM_LAB_BUILD, SWARM_LAB_IMAGES } from "./swarm-images.ts";
interface Account {
  user: string;
  password: string;
  ticket: string;
}
export interface SwarmLabOptions {
  linuxTools?: string;
}
const wait = (milliseconds: number) => new Promise<void>((done) => setTimeout(done, milliseconds));

function stockFailure(label: string, message: string) {
  if (!label.startsWith("stock p4 ") || /^(stock p4 )(login|passwd)$/.test(label)) return "";
  const reasons: [RegExp, string][] = [
    [/password|login is required|ticket|session has expired/i, "authentication or ticket"],
    [/trigger|extension|submit.*reject/i, "server trigger or extension"],
    [/permission|protect|not authorized|access denied/i, "permission"],
    [/connect|socket|broken pipe|timed out|tcp receive/i, "connection"],
    [/no files|not opened|nothing.*submit/i, "empty or no opened files"],
    [/out of date|needs resolve|must resolve/i, "file revision or resolve"],
    [
      /bad form|error in .* specification|missing required|^error detected at line/m,
      "invalid form",
    ],
    [/not under client|not in client view|not on client/i, "workspace mapping"],
  ];
  return reasons.find(([pattern]) => pattern.test(message))?.[1] ?? "unclassified stock error";
}
async function run(
  command: string,
  argv: string[],
  label: string,
  options?: { env?: Record<string, string>; cwd?: string; input?: string; timeout?: number },
) {
  return new Promise<string>((resolveRun, reject) => {
    const child = execFile(
      command,
      argv,
      {
        env: options?.env,
        cwd: options?.cwd,
        timeout: options?.timeout ?? 30_000,
        maxBuffer: 256 * 1024,
      },
      (error, output, stderr) => {
        if (error) {
          const code = error.code ?? error.signal ?? "unknown";
          const category = stockFailure(label, output + "\n" + stderr);
          reject(
            new Error(`Fixture ${label} failed (exit ${code}${category ? `; ${category}` : ""})`),
          );
        } else resolveRun(output.trim());
      },
    );
    child.stdin?.on("error", () => {});
    child.stdin?.end(options?.input);
  });
}
const docker = (args: string[], label: string, timeout?: number) =>
  run("docker", args, label, timeout ? { timeout } : {});
async function pinCheck(path: string, expected: string) {
  const hash = createHash("sha256");
  for await (const bytes of createReadStream(path)) hash.update(bytes);
  if (hash.digest("hex") !== expected)
    throw new Error("Linux Swarm fixture P4D does not match the workspace pin");
}
async function poll<T>(label: string, callback: () => Promise<T | undefined>, timeout = 120_000) {
  const deadline = Date.now() + timeout;
  do {
    try {
      const found = await callback();
      if (found !== undefined) return found;
    } catch {
      /* readiness endpoint may be unavailable until setup finishes */
    }
    await wait(500);
  } while (Date.now() < deadline);
  throw new Error(`Fixture timed out waiting for ${label}`);
}
async function loopback(
  container: string,
  address: "127.0.0.1" | "helix-swarm",
  targetPort: number,
  tls?: { key: Buffer; cert: Buffer },
  onSocket?: () => void,
) {
  // Drive a bounded relay through a container's existing internal network namespace.
  // Docker intentionally suppresses published ports for a solely internal network.
  const sockets = new Set<Socket>();
  let target = container;
  const accept = (socket: Socket) => {
    if (sockets.size >= 64) {
      socket.destroy();
      return;
    }
    sockets.add(socket);
    socket.setTimeout(30_000, () => socket.destroy());
    const bridge = spawn(
      "docker",
      [
        "exec",
        "-i",
        target,
        "/bin/bash",
        "-c",
        `exec 3<>"/dev/tcp/$1/$2"; exec 4<&0; cat <&4 >&3 & writer=$!; trap 'kill "$writer" 2>/dev/null || true' EXIT; cat <&3`,
        "relay",
        address,
        String(targetPort),
      ],
      { stdio: ["pipe", "pipe", "ignore"] },
    );
    bridge.stdin.on("error", () => socket.destroy());
    bridge.on("error", () => socket.destroy());
    bridge.on("exit", (code) => {
      if (code !== 0) socket.destroy();
    });
    socket.on("error", () => socket.destroy());
    socket.on("close", () => {
      sockets.delete(socket);
      bridge.kill();
    });
    socket.pipe(bridge.stdin);
    bridge.stdout.pipe(socket);
  };
  const server = tls
    ? createTlsServer({ ...tls, handshakeTimeout: 5000 }, accept)
    : createServer(accept);
  server.maxConnections = 64;
  if (onSocket) server.on("connection", onSocket);
  await new Promise<void>((done, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", done);
  });
  const bound = server.address();
  if (!bound || typeof bound === "string")
    throw new Error("Fixture could not bind a loopback port");
  return {
    port: bound.port,
    retarget(next: string) {
      target = next;
    },
    close: () =>
      new Promise<void>((done, reject) => {
        for (const socket of sockets) socket.destroy();
        server.close((error) => (error ? reject(error) : done()));
      }),
  };
}
function credentials(user: string) {
  return { user, password: `Fixture-Only-${randomUUID()}!`, ticket: "" };
}
function form(user: string) {
  return `User: ${user}\nEmail: ${user}@example.invalid\nFullName: Swarm Fixture ${user}\n`;
}

export class SwarmLab {
  readonly accounts = {
    admin: credentials("labadmin"),
    author: credentials("author"),
    reviewer: credentials("reviewer"),
  };
  readonly fixture = {
    change: 0,
    review: 0,
    depotFile: "//depot/review.txt",
    client: "swarm-author",
  };
  readonly prefix = `rip4-s14-kit-${randomUUID().slice(0, 12)}`;
  readonly #owned = new Set<string>();
  readonly #relays: Awaited<ReturnType<typeof loopback>>[] = [];
  #networkStarted = false;
  #stop?: Promise<void>;
  #p4port = "";
  #url = "";
  #caFile = "";
  #swarmConnections = 0;
  get swarmConnections() {
    return this.#swarmConnections;
  }
  get p4port() {
    return this.#p4port;
  }
  get url() {
    return this.#url;
  }
  get caFile() {
    return this.#caFile;
  }
  #fetch: typeof fetch = fetch;
  private constructor(
    readonly base: string,
    readonly p4Path: string,
  ) {}

  static async start(options: SwarmLabOptions = {}) {
    const host = await locateToolchain({ verify: true });
    const contextEndpoint = await docker(
      ["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"],
      "local Docker context",
    );
    const endpoint =
      !process.env.DOCKER_CONTEXT && process.env.DOCKER_HOST
        ? process.env.DOCKER_HOST
        : contextEndpoint;
    if (
      !endpoint.startsWith("unix://") &&
      !(process.platform === "win32" && endpoint.startsWith("npipe://"))
    )
      throw new Error(
        "Swarm fixture requires a local Docker daemon; remote contexts are not allowed",
      );
    const daemon = await docker(
      ["version", "--format", "{{.Server.Arch}}"],
      "Docker server availability",
    );
    const flavor =
      daemon === "arm64" ? "linux-arm64" : daemon === "amd64" ? "linux-x64" : undefined;
    if (!flavor) throw new Error("Swarm fixture requires an arm64 or amd64 Docker server");
    const tools = resolve(
      options.linuxTools ??
        process.env.RIP4_SWARM_LINUX_TOOLS ??
        join(REPO_ROOT, ".lab/tools", flavor),
    );
    const p4d = await realpath(join(tools, pin.platforms[flavor].artifacts.p4d.path));
    await pinCheck(p4d, pin.platforms[flavor].artifacts.p4d.sha256);
    for (const image of Object.values(SWARM_LAB_IMAGES))
      await docker(["image", "inspect", image], "local image pin availability");
    const output = join(REPO_ROOT, ".lab");
    await mkdir(output, { recursive: true });
    const lab = new SwarmLab(await mkdtemp(join(output, "swarm-kit-")), host.p4);
    try {
      await lab.setup(p4d, `linux/${daemon}`);
      return lab;
    } catch (error) {
      try {
        await lab.stop();
      } catch {
        throw new AggregateError([error], "Swarm fixture setup and cleanup failed");
      }
      throw error;
    }
  }

  env(user = this.accounts.author.user): Record<string, string> {
    return {
      HOME: this.base,
      USERPROFILE: this.base,
      P4PORT: this.p4port,
      P4USER: user,
      P4CHARSET: "utf8",
      P4CONFIG: `.p4config.${this.prefix}`,
      P4EDITOR: "false",
      P4ENVIRO: join(this.base, "p4enviro"),
      P4TICKETS: join(this.base, "tickets"),
      P4TRUST: join(this.base, "trust"),
      ...(user === this.accounts.author.user ? { P4CLIENT: this.fixture.client } : {}),
      ...(process.platform === "win32" && process.env.SystemRoot
        ? { SystemRoot: process.env.SystemRoot }
        : {}),
    };
  }
  p4(args: string[], options?: { user?: string; input?: string }) {
    if (!/^127\.0\.0\.1:\d+$/.test(this.p4port)) throw new Error("Swarm lab P4D is not ready");
    const command = args[0];
    if (!command || !/^[a-z][a-z0-9-]+$/.test(command))
      throw new Error("Use a fixture stock p4 command without global options");
    const user = options?.user ?? this.accounts.author.user;
    return run(this.p4Path, ["-p", this.p4port, "-u", user, ...args], `stock p4 ${command}`, {
      env: this.env(user),
      cwd: this.base,
      ...(options?.input !== undefined ? { input: options.input } : {}),
    });
  }

  async api(path: string, account?: Account, body?: object, method?: string) {
    if (!this.url || !/^\/api\/[a-zA-Z0-9/?%=&._-]+$/.test(path) || path.includes(".."))
      throw new Error("Invalid lab API path");
    return this.#fetch(this.url + path, {
      redirect: "error",
      signal: AbortSignal.timeout(5000),
      method: method ?? (body ? "POST" : "GET"),
      headers: {
        Accept: "application/json",
        ...(account
          ? {
              Authorization:
                "Basic " + Buffer.from(`${account.user}:${account.ticket}`).toString("base64"),
            }
          : {}),
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  }

  private async container(name: string, argv: string[], label: string) {
    this.#owned.add(name);
    return docker(["run", "--pull=never", "--name", name, ...argv], label);
  }
  private async remove(name: string) {
    try {
      await docker(["rm", "-f", name], "remove container");
    } catch {
      const exists = await docker(["ps", "-aq", "--filter", `name=^${name}$`], "check cleanup");
      if (exists) throw new Error("Fixture container cleanup failed");
    }
    this.#owned.delete(name);
  }
  stop(): Promise<void> {
    return (this.#stop ??= (async () => {
      const errors: unknown[] = [];
      for (const relay of this.#relays)
        try {
          await relay.close();
        } catch (error) {
          errors.push(error);
        }
      for (const name of [...this.#owned].reverse())
        try {
          await this.remove(name);
        } catch (error) {
          errors.push(error);
        }
      if (this.#networkStarted) {
        try {
          await docker(["network", "rm", this.prefix], "remove internal network");
        } catch (error) {
          errors.push(error);
        }
      }
      try {
        await rm(this.base, { recursive: true, force: true });
      } catch (error) {
        errors.push(error);
      }
      if (errors.length) throw new AggregateError(errors, "Swarm fixture cleanup failed");
    })());
  }

  private async setup(binary: string, platform: string) {
    const { admin, author, reviewer } = this.accounts;
    const boot = `${this.prefix}-bootstrap`,
      p4d = `${this.prefix}-p4d`,
      redis = `${this.prefix}-redis`,
      swarm = `${this.prefix}-swarm`;
    await docker(["network", "create", "--internal", this.prefix], "create internal network");
    this.#networkStarted = true;
    const serverRoot = join(this.base, "server"),
      ws = join(this.base, "workspace");
    await mkdir(serverRoot);
    await mkdir(ws);
    const mounting = [
      "--platform",
      platform,
      "--network",
      this.prefix,
      "--mount",
      `type=bind,source=${binary},target=/vendor/p4d,readonly`,
      "--mount",
      `type=bind,source=${serverRoot},target=/lab`,
    ];
    const bootFlags = [
      "security=0",
      "dm.user.noautocreate=0",
      "dm.user.setinitialpasswd=1",
      "run.users.authorize=0",
      "dm.user.autoprotections=0",
    ].flatMap((value) => ["-v", value]);
    await this.container(
      boot,
      [
        "-d",
        ...mounting,
        SWARM_LAB_IMAGES.ubuntu,
        "/bin/sh",
        "-ec",
        ' /vendor/p4d -r /lab -xi >/dev/null; exec /vendor/p4d -r /lab -p 1666 -L /lab/server.log "$@"',
        "fixture",
        ...bootFlags,
      ],
      "start bootstrap p4d",
    );
    const p4Relay = await loopback(boot, "127.0.0.1", 1666);
    this.#relays.push(p4Relay);
    this.#p4port = `127.0.0.1:${p4Relay.port}`;
    const asAdmin = (args: string[], input?: string) =>
      this.p4(args, { user: admin.user, ...(input ? { input } : {}) });
    await poll("bootstrap p4d", () => asAdmin(["info"]), 30_000);
    await asAdmin(["user", "-i"], form(admin.user));
    await asAdmin(
      ["protect", "-i"],
      `Protections:\n\twrite user * * //...\n\tsuper user ${admin.user} * //...\n`,
    );
    await asAdmin(["passwd"], `${admin.password}\n${admin.password}\n`);
    await asAdmin(["login", "-a"], admin.password + "\n");
    for (const user of [author, reviewer]) {
      await asAdmin(["user", "-f", "-i"], form(user.user));
      const temporary = credentials(user.user).password;
      await asAdmin(["passwd", user.user], `${temporary}\n${temporary}\n`);
      await this.p4(["passwd"], {
        user: user.user,
        input: `${temporary}\n${user.password}\n${user.password}\n`,
      });
    }
    await asAdmin(["configure", "set", "security=3"]);
    await asAdmin(["configure", "set", "dm.user.noautocreate=2"]);
    await this.remove(boot);
    await this.container(
      p4d,
      [
        "-d",
        ...mounting,
        "--network-alias",
        "p4d",
        SWARM_LAB_IMAGES.ubuntu,
        "/vendor/p4d",
        "-r",
        "/lab",
        "-p",
        "1666",
        "-L",
        "/lab/server.log",
      ],
      "start secured p4d",
    );
    p4Relay.retarget(p4d);
    await poll("secured p4d", () => asAdmin(["info"]), 30_000);
    for (const user of [admin, author, reviewer]) {
      await this.p4(["login", "-a"], { user: user.user, input: user.password + "\n" });
      const lines = (
        await this.p4(["login", "-a", "-p"], { user: user.user, input: user.password + "\n" })
      ).split("\n");
      const ticket = lines.at(-1)?.trim();
      if (!ticket || !/^[a-fA-F0-9]{32}$/.test(ticket))
        throw new Error("Fixture ticket output was not recognized");
      user.ticket = ticket;
    }
    await this.seedBase(ws);
    await this.container(
      redis,
      [
        "-d",
        "--network",
        this.prefix,
        "--network-alias",
        "helix-redis",
        SWARM_LAB_IMAGES.redis,
        "redis-server",
        "--protected-mode",
        "no",
        "--port",
        "7379",
      ],
      "start pinned Redis",
    );
    const options = {
      P4D_PORT: "p4d:1666",
      P4D_SUPER: admin.user,
      P4D_SUPER_PASSWD: admin.password,
      SWARM_USER: "swarm",
      SWARM_PASSWD: credentials("swarm").password,
      SWARM_HOST: "helix-swarm",
      SWARM_REDIS: "helix-redis",
      SWARM_REDIS_PORT: "7379",
    };
    await this.container(
      swarm,
      [
        "-d",
        "--platform",
        "linux/amd64",
        "--network",
        this.prefix,
        "--network-alias",
        "helix-swarm",
        ...Object.entries(options).flatMap(([key, value]) => ["-e", `${key}=${value}`]),
        SWARM_LAB_IMAGES.swarm,
      ],
      "start pinned Swarm",
    );
    const keyPath = join(this.base, "https-key.pem");
    const caFile = join(this.base, "https-ca.pem");
    const opensslConf = join(this.base, "https.cnf");
    await writeFile(
      opensslConf,
      "[req]\nprompt=no\ndistinguished_name=dn\nx509_extensions=ext\n[dn]\nCN=localhost\n[ext]\nsubjectAltName=DNS:localhost,IP:127.0.0.1\nbasicConstraints=critical,CA:TRUE\nkeyUsage=critical,digitalSignature,keyEncipherment,keyCertSign\nextendedKeyUsage=serverAuth\n",
      { mode: 0o600 },
    );
    await run(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-days",
        "2",
        "-config",
        opensslConf,
        "-keyout",
        keyPath,
        "-out",
        caFile,
      ],
      "generate local HTTPS trust",
    );
    const tls = { key: await readFile(keyPath), cert: await readFile(caFile) };
    this.#caFile = caFile;
    this.#fetch = caFetch(tls.cert.toString("utf8"));
    const swarmRelay = await loopback(p4d, "helix-swarm", 80, tls, () => {
      this.#swarmConnections++;
    });
    this.#relays.push(swarmRelay);
    this.#url = `https://127.0.0.1:${swarmRelay.port}`;
    let observed = "TLS relay not ready";
    let configReloaded = false;
    let serverRecovered = false;
    let nextServerCheck = Date.now() + 25_000;
    try {
      await poll(
        "Swarm version",
        async () => {
          const response = await this.api("/api/version").catch((error: unknown) => {
            const code = (error as { code?: unknown })?.code;
            if (typeof code === "string" && /^[A-Z_0-9]+$/.test(code))
              observed = `TLS relay ${code}`;
            return undefined;
          });
          if (!response) {
            if (!serverRecovered && Date.now() >= nextServerCheck) {
              nextServerCheck = Date.now() + 8000;
              // During an emulated clean boot the image's setup Apache can
              // still be exiting when Supervisor exhausts its launch retries.
              // Recover only a confirmed fatal supervisor entry in this fixture.
              serverRecovered = await docker(
                [
                  "exec",
                  swarm,
                  "/bin/sh",
                  "-ec",
                  "grep -Fq helix-redis /opt/perforce/swarm/data/config.php; supervisorctl status apache2 2>/dev/null | grep -Fq FATAL; rm -f /opt/perforce/swarm/data/cache/module-config-cache.php; supervisorctl start apache2",
                ],
                "recover fixture Apache after bootstrap",
                8000,
              ).then(
                () => true,
                () => false,
              );
              if (serverRecovered) configReloaded = true;
            }
            return;
          }
          observed = `relay HTTP ${response.status}`;
          if (!response.ok) {
            if (response.status === 503 && !configReloaded) {
              // The pinned image can cache the default localhost Redis before
              // its setup script installs the final config. Reload only the
              // generated cache, using Perforce's documented recovery.
              configReloaded = await docker(
                [
                  "exec",
                  swarm,
                  "/bin/sh",
                  "-ec",
                  "grep -Fq helix-redis /opt/perforce/swarm/data/config.php && rm -f /opt/perforce/swarm/data/cache/module-config-cache.php",
                ],
                "reload generated Swarm config",
                5000,
              ).then(
                () => true,
                () => false,
              );
            }
            return;
          }
          const value = (await response.json()) as { version?: unknown };
          if (typeof value.version === "string") {
            const match = /^P4 Code Review\/2026[.]4\/(\d+) \(/.exec(value.version);
            if (Number(match?.[1]) === SWARM_LAB_BUILD) return true;
          }
          observed = "unexpected version shape or pin";
        },
        180_000,
      );
    } catch {
      const line = await docker(
        [
          "exec",
          p4d,
          "/bin/bash",
          "-c",
          `exec 3<>/dev/tcp/helix-swarm/80; printf 'GET /api/version HTTP/1.0\r\nHost: helix-swarm\r\n\r\n' >&3; head -1 <&3`,
        ],
        "internal Swarm HTTP diagnostic",
        5000,
      ).catch(() => "");
      const status = /^HTTP\/\d[.]\d (\d{3})/.exec(line)?.[1];
      throw new Error(
        `Fixture Swarm readiness timed out (${observed}; internal HTTP ${status ?? "unavailable"})`,
      );
    }
    await poll(
      "authenticated Swarm API",
      async () => {
        const response = await this.api("/api/v9/reviews?max=1", author);
        if (!response.ok) return;
        const body = (await response.json()) as { reviews?: unknown };
        if (Array.isArray(body.reviews)) return true;
      },
      45_000,
    );
    await this.seedShelf(ws);
    await this.seedReview();
  }

  private async seedBase(ws: string) {
    const client = this.fixture.client;
    await this.p4(["client", "-i"], {
      input: `Client: ${client}\nOwner: ${this.accounts.author.user}\nRoot: ${ws}\nView:\n\t//depot/... //${client}/...\n`,
    });
    const file = join(ws, "review.txt");
    await writeFile(file, "one\nbase line\nthree\n");
    await this.p4(["add", file]);
    await this.p4(["submit", "-d", "Swarm lab base"]);
  }

  private async seedShelf(ws: string) {
    const client = this.fixture.client,
      file = join(ws, "review.txt");
    await this.p4(["edit", file]);
    await writeFile(file, "one\nreview line\nthree\n");
    const created = await this.p4(["change", "-i"], {
      input: `Change: new\nClient: ${client}\nDescription:\n\tSwarm lab review\n`,
    });
    const change = /Change (\d+) created/.exec(created)?.[1];
    if (!change) throw new Error("Expected a numbered fixture change");
    this.fixture.change = Number(change);
    await this.p4(["reopen", "-c", change, file]);
    await this.p4(["shelve", "-c", change]);
  }

  private async seedReview() {
    const change = this.fixture.change;
    const response = await this.api("/api/v9/reviews", this.accounts.author, {
      change: Number(change),
      reviewers: [this.accounts.reviewer.user],
    });
    if (!response.ok) throw new Error(`Fixture review create returned HTTP ${response.status}`);
    const data = (await response.json().catch(() => {
      throw new Error("Fixture review create returned a non-JSON result; not replayed");
    })) as { review?: { id?: number } };
    const id = data.review?.id;
    if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0)
      throw new Error("Missing fixture review ID");
    this.fixture.review = id;
    await poll(
      "archived Swarm review version",
      async () => {
        const current = await this.api(`/api/v11/reviews/${id}`, this.accounts.reviewer);
        if (!current.ok) return;
        const record = (await current.json()) as {
          review?: { versions?: unknown[] };
          data?: { reviews?: { versions?: unknown[] }[]; review?: { versions?: unknown[] } };
        };
        if (
          (
            record.review?.versions ??
            record.data?.review?.versions ??
            record.data?.reviews?.[0]?.versions
          )?.length
        )
          return true;
      },
      90_000,
    );
  }
}
