import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { getAssetKeys, getRawAsset } from "node:sea";
import { fileURLToPath } from "node:url";
import { folderAssets, mapAssets, type Assets } from "./assets.ts";
import { CliPool, compiledBuild, HostPool, sessionHostCommand } from "./host-pool.ts";
import { terminalApp } from "./platform-web.ts";
import { startWeb, type WebOptions, type WebServer } from "./server.ts";
import { chooseTransport } from "./startup.ts";

export interface RunOptions {
  assets: Assets;
  /** 0 picks a free port. */
  port?: number;
  /** Open the page in the default browser. */
  open?: boolean;
  env?: NodeJS.ProcessEnv;
  /** P4 flags (`-p -u -c -C -H -d`), parsed by `connectionFlags` in core. */
  startup?: { explicit: WebOptions["explicit"]; cwd?: string };
}

/**
 * `rip4 --web`: choose the transport, serve the UI on loopback, print the
 * address, open it, and stop on Ctrl-C (a second Ctrl-C while Perforce work
 * finishes quits anyway, see `terminalApp`). Resolves with the exit code.
 */
export async function runWeb(options: RunOptions): Promise<number> {
  const env = options.env ?? process.env;
  const app = terminalApp();
  const choice = chooseTransport({
    hostCommand: sessionHostCommand(),
    compiled: compiledBuild,
    env,
  });
  if (choice.kind === "none") {
    app.fatal(
      "rip4 cannot connect to Perforce",
      `${choice.reason}. Run rip4 doctor for details, or set RIP4_P4 to the absolute path of a stock p4.`,
    );
    return 1;
  }
  const poolNotice =
    choice.kind === "cli"
      ? `Using stock p4 (${choice.executable}): ${choice.reason}. Sign in with p4 login; prompts and manual merges need the native host.`
      : "";
  const pool =
    choice.kind === "cli" ? new CliPool(choice.executable) : new HostPool(choice.command);
  let server: WebServer;
  try {
    server = await startWeb({
      pool,
      poolNotice,
      assets: options.assets,
      ...(options.port !== undefined ? { port: options.port } : {}),
      ...(options.startup?.explicit ? { explicit: options.startup.explicit } : {}),
      ...(options.startup?.cwd ? { cwd: options.startup.cwd } : {}),
      app,
    });
  } catch (error) {
    await pool.close();
    app.fatal("rip4 could not serve the web UI", String(error).slice(0, 2048));
    return 1;
  }
  console.log(`rip4 is serving the web UI at ${server.url}\nPress Ctrl-C to stop.`);
  if (options.open !== false) openBrowser(server.url);
  const interrupt = () => {
    console.error("rip4: stopping…");
    void server.stop();
  };
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", interrupt);
  await server.stopped;
  process.off("SIGINT", interrupt);
  process.off("SIGTERM", interrupt);
  return 0;
}

/** Hands the address to the system's default browser; failure only prints the address again. */
export function openBrowser(url: string) {
  const [command, ...args] =
    process.platform === "darwin"
      ? ["open", url]
      : process.platform === "win32"
        ? ["rundll32.exe", "url.dll,FileProtocolHandler", url]
        : ["xdg-open", url];
  const child = spawn(command!, args, { detached: true, stdio: "ignore", windowsHide: true });
  child.on("error", () => console.error(`rip4: could not open a browser; open ${url} yourself.`));
  child.unref();
}

/**
 * The built client: embedded as Node SEA assets (`web/*`) in a standalone
 * `rip4` executable, or read from `apps/web/dist/client` when running from
 * source. `status` is what `rip4 doctor` prints; `assets` is absent when the
 * client was not built.
 */
export async function builtAssets(): Promise<{ assets?: Assets; status: string }> {
  if (compiledBuild) {
    const map = new Map<string, () => Promise<Uint8Array>>();
    for (const key of getAssetKeys()) {
      if (!key.startsWith("web/")) continue;
      const path = key.slice("web/".length);
      map.set(path, async () => new Uint8Array(getRawAsset(key)));
    }
    return map.has("index.html")
      ? { assets: mapAssets(map), status: `embedded (${map.size} files)` }
      : { status: "missing from this build" };
  }
  const folder = fileURLToPath(new URL("../../dist/client/", import.meta.url));
  return existsSync(`${folder}index.html`)
    ? { assets: folderAssets(folder), status: `built client in ${folder}` }
    : { status: "not built; run vp run web:build" };
}
