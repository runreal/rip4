import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir } from "node:os";
import { isAbsolute, parse } from "node:path";
import { realpath } from "node:fs/promises";
import { WebSocketServer, type WebSocket } from "ws";
import {
  explainError,
  ProfileStore,
  StorageNotices,
  UiStateStore,
  WorkspaceMutationCoordinator,
} from "@rip4/core";
import type { Outcome, Push, ThemeChoice } from "../shared/api.ts";
import { boundedEnvelope } from "../shared/envelope.ts";
import { assetPath, contentType, CSP_HEADER, type Assets } from "./assets.ts";
import { commandList, loadKeys, type KeyBindings } from "./commands.ts";
import { Guard, unlockPage, unlockScript } from "./guard.ts";
import type { TransportPool } from "./host-pool.ts";
import type { AppPlatform } from "./platform.ts";
import { TabPlatform, terminalApp } from "./platform-web.ts";
import { drain } from "./quit.ts";
import { SwarmRequests } from "./swarm.ts";
import { DesktopTools } from "./tools/index.ts";
import * as v from "./validate.ts";
import { WindowState, type WindowOptions } from "./window-state.ts";

/** At most this many tabs share one server. */
export const TAB_LIMIT = 8;
/** Requests one tab may have in flight. */
const PENDING_LIMIT = 12;
/** The largest request body; the envelope bounds are far smaller (shared/envelope.ts). */
export const BODY_LIMIT = 256 * 1024;
/** Quit waits this long per step before naming what still runs (see quit.ts). */
const QUIT_GRACE = 10_000;

export interface WebOptions {
  pool: TransportPool;
  /** Shown in every tab when the transport is a fallback. */
  poolNotice?: string;
  assets: Assets;
  /** 0 (the default) picks a free port. */
  port?: number;
  /** Where the process-wide notices and the question at quit go; the terminal by default. */
  app?: AppPlatform;
  /** Where path picks start; the home folder by default. */
  home?: string;
  /** Settings resolve from here; the process environment by default (tests isolate them). */
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  /** P4 flags from the command line, as `connectionFlags` in core returns them. */
  explicit?: WindowOptions["explicit"];
  /** The saved connections and UI state; the user's files by default (tests isolate them). */
  profiles?: ProfileStore;
  ui?: UiStateStore;
  /** `keys.json`; the user's by default. */
  keys?: string;
  /** The run's key; random by default (tests choose one). */
  key?: string;
}

export interface WebServer {
  /** The page's address, with this run's key in its fragment. */
  readonly url: string;
  /** `http://127.0.0.1:<port>`, the only origin the server answers. */
  readonly origin: string;
  /** The run's key; whoever has it may use the server. */
  readonly key: string;
  readonly port: number;
  /** Stops serving, closes every tab and the session hosts; safe to call more than once. */
  stop(): Promise<void>;
  /** Settles once the server has stopped, from `stop()` or an in-page quit. */
  readonly stopped: Promise<void>;
}

function toWebHeaders(raw: IncomingMessage["headers"]): Headers {
  const headers = new Headers();
  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) for (const item of value) headers.append(key, item);
    else headers.set(key, value);
  }
  return headers;
}

function rejectUpgrade(socket: import("node:stream").Duplex, status: number): void {
  socket.write(`HTTP/1.1 ${status} Error\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  socket.destroy();
}

async function readBoundedBody(req: IncomingMessage, limit: number): Promise<Buffer | null> {
  const declared = Number(req.headers["content-length"] ?? NaN);
  if (Number.isFinite(declared) && declared > limit) return null;
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    total += buf.length;
    if (total > limit) return null;
    chunks.push(buf);
  }
  return Buffer.concat(chunks, total);
}

/** One browser tab: its window state, tools, Swarm requests and platform. */
class Tab {
  readonly id = randomUUID();
  readonly platform: TabPlatform;
  readonly state: WindowState;
  readonly tools: DesktopTools;
  readonly swarm: SwarmRequests;
  pending = 0;
  constructor(
    readonly socket: WebSocket,
    shared: Shared,
  ) {
    const send = (push: Push) => {
      if (socket.readyState === 1) socket.send(JSON.stringify(push));
    };
    const platform = new TabPlatform(send, shared.home);
    this.platform = platform;
    const approved = new Set<string>();
    const state = new WindowState({
      profiles: shared.profiles,
      ui: shared.ui,
      pool: shared.pool,
      ...(shared.poolNotice ? { notice: shared.poolNotice } : {}),
      notices: shared.notices,
      theme: () => shared.theme,
      coordinator: shared.coordinator,
      ...(shared.env ? { env: shared.env } : {}),
      ...(shared.cwd ? { cwd: shared.cwd } : {}),
      ...(shared.explicit ? { explicit: shared.explicit } : {}),
      confirmRemove: (name) => platform.consent({ kind: "remove", name }),
      notify: () => send({ type: "changed" }),
      allowLocalReview: async (profile, workspace, signal) => {
        const root = workspace.Root;
        if (
          !isAbsolute(root) ||
          parse(root).root === root ||
          root.length > 4096 ||
          !platform.alive()
        )
          return undefined;
        const canonical = await realpath(root).catch(() => undefined);
        if (!canonical || parse(canonical).root === canonical) return undefined;
        signal.throwIfAborted();
        const key = JSON.stringify([profile.id, profile.port, workspace.client, root, canonical]);
        if (approved.has(key)) return canonical;
        const allowed = await platform.consent(
          { kind: "local-root", port: profile.port, client: workspace.client, root: canonical },
          signal,
        );
        signal.throwIfAborted();
        if (!allowed) return undefined;
        if (approved.size >= 64) approved.delete(approved.values().next().value!);
        approved.add(key);
        return canonical;
      },
      trustServer: (port, fingerprint, signal) =>
        platform.consent({ kind: "trust", port, fingerprint }, signal),
      // The review's editor request names a file handle and a line; the server resolved the path.
      openEditor: (path, line) => platform.openInEditor(path, line),
    });
    this.state = state;
    this.tools = new DesktopTools(state.shell, {
      authorize: (workspace, signal) => state.authorizeWorkspace(workspace, signal),
      chooseFolder: () => platform.pickPath("workspace-root"),
      confirm: (title, notice, rows, signal, count) =>
        platform.consent({ kind: "write", title, notice, rows, count }, signal),
      integrate: async (action, path) => {
        if (action === "edit") await platform.openInEditor(path, 1);
        else await platform.reveal(path);
      },
      manual: {
        confirm: (view, signal) => platform.consent({ kind: "merge", result: view.result }, signal),
      },
      finished: (label, body, elapsed) => {
        state.toolFinished(label, body);
        if (elapsed >= 3500) platform.notify(`rip4: ${label}`, body.slice(0, 180));
      },
    });
    this.tools.review = (call) => state.reviewTool(call);
    this.swarm = new SwarmRequests(state.shell, {
      approve: (message, detail, accept) =>
        platform.consent({ kind: "swarm", message, detail, accept }),
      // The page receives a handle for the chosen file, never its path.
      chooseCa: () => platform.pickPath("swarm-ca"),
      openExternal: (url) => platform.openExternal(url),
      alive: () => platform.alive(),
    });
  }

  send(push: Push) {
    if (this.socket.readyState === 1) this.socket.send(JSON.stringify(push));
  }
}

/** What every tab of one server shares. */
interface Shared {
  profiles: ProfileStore;
  ui: UiStateStore;
  coordinator: WorkspaceMutationCoordinator;
  notices: StorageNotices;
  pool: TransportPool;
  poolNotice: string;
  home: string;
  env: NodeJS.ProcessEnv | undefined;
  cwd: string | undefined;
  explicit: WindowOptions["explicit"];
  /** The system's theme until the user toggles it; then the stored choice, for every tab. */
  theme: ThemeChoice;
  keys: KeyBindings;
}

/** Starts the web UI server on loopback and resolves once it listens. */
export async function startWeb(options: WebOptions): Promise<WebServer> {
  const app = options.app ?? terminalApp();
  const env = options.env;
  const profiles = options.profiles ?? new ProfileStore();
  const ui = options.ui ?? new UiStateStore();
  const keys = await loadKeys(options.keys);
  if (keys.error) console.error(`rip4: ${keys.error}`);
  const stored = await ui.read();
  const shared: Shared = {
    profiles,
    ui,
    coordinator: new WorkspaceMutationCoordinator(),
    // Damaged settings files are told once for the server, not once per tab.
    notices: new StorageNotices([profiles.storage, ui.storage]),
    pool: options.pool,
    poolNotice: options.poolNotice ?? "",
    home: options.home ?? homedir(),
    env,
    cwd: options.cwd,
    explicit: options.explicit,
    theme: stored.themeChosen
      ? stored.theme === "light" || stored.theme === "runreal-light"
        ? "light"
        : "dark"
      : "system",
    keys,
  };
  const tabs = new Map<string, Tab>();
  /** Tab state still closing after its tab went away, kept so quit can name its work. */
  const disposing = new Map<Promise<void>, WindowState>();
  let stopping: Promise<void> | undefined;
  const { promise: stopped, resolve: settle } = Promise.withResolvers<void>();

  const dispose = (tab: Tab) => {
    if (!tabs.delete(tab.id)) return;
    tab.platform.close();
    tab.tools.close();
    const closed = tab.state.close().catch((error) => console.error("rip4: tab cleanup:", error));
    disposing.set(closed, tab.state);
    void closed.finally(() => disposing.delete(closed));
  };
  const running = (): string[] =>
    [...[...tabs.values()].map(({ state }) => state), ...disposing.values()].flatMap((state) =>
      state.shell.operations
        .getSnapshot()
        .filter((op) => op.phase === "running" || op.phase === "cancelling")
        .map((op) => op.label.slice(0, 120)),
    );

  const request = async (tab: Tab, op: unknown, input: unknown[]): Promise<unknown> => {
    const { state, tools, platform } = tab;
    switch (op) {
      case "swarm": {
        const [action, data] = v.args(input, 2);
        return tab.swarm.call(action, data);
      }
      case "notes": {
        const [review, data] = v.args(input, 2);
        return state.notes(v.handle(review), v.noteRequest(data), (text) => platform.copy(text));
      }
      case "tool": {
        const [action, data] = v.args(input, 2);
        return tools.call(action, data);
      }
      case "state":
        v.args(input, 0);
        return state.state();
      case "list": {
        const [name, filter] = v.args(input, 2);
        return state.list(v.section(name), v.filter(filter));
      }
      case "save":
        await state.save(v.profile(v.args(input, 1)[0]));
        return;
      case "profile":
        return state.profile(v.handle(v.args(input, 1)[0]));
      case "edit": {
        const [id, fields] = v.args(input, 2);
        await state.edit(v.handle(id), v.profile(fields));
        return;
      }
      case "remove":
        await state.remove(v.handle(v.args(input, 1)[0]));
        return;
      case "logout":
        v.args(input, 0);
        return await state.logout();
      case "signIn":
        return await state.signIn(v.flag(v.args(input, 1)[0]));
      case "commands":
        v.args(input, 0);
        return commandList(shared.keys);
      case "command": {
        const id = v.mainCommand(v.args(input, 1)[0]);
        if (id === "theme") throw new Error("The page toggles the theme");
        return await state.command(id);
      }
      case "theme": {
        const choice = v.args(input, 1)[0];
        if (choice !== "light" && choice !== "dark") throw new Error("Invalid theme");
        shared.theme = choice;
        // Persisted through the shared UI store, the same file and field the terminal UI uses.
        state.shell.setTheme(choice);
        for (const other of tabs.values()) other.state.publish();
        return;
      }
      case "storage": {
        if (v.storageAction(v.args(input, 1)[0]) === "dismiss") return state.dismissNotices();
        const details = state.noticeDetails();
        if (details.length)
          await platform.inform({
            title: "Settings set aside",
            message: "Some rip4 settings could not be read and were reset.",
            detail: details.join("\n\n").slice(0, 4000),
          });
        return;
      }
      case "connect":
        return await state.connect(v.handle(v.args(input, 1)[0]));
      case "disconnect":
        v.args(input, 0);
        return await state.disconnect();
      case "workspace":
        return await state.select("workspaces", v.handle(v.args(input, 1)[0]));
      case "change":
        return await state.select("changes", v.handle(v.args(input, 1)[0]));
      case "file":
        return await state.select("files", v.handle(v.args(input, 1)[0]));
      case "chunk": {
        const [id, index] = v.args(input, 2);
        return state.chunk(v.handle(id), v.integer(index, 15));
      }
      case "answer": {
        const [id, value] = v.args(input, 2);
        return state.answer(v.handle(id), v.answer(value));
      }
      case "cancel":
        return state.cancel(v.handle(v.args(input, 1)[0]));
      case "refresh":
        v.args(input, 0);
        return state.refresh();
      case "consent": {
        const [id, accepted] = v.args(input, 2);
        return platform.answer(v.handle(id), v.flag(accepted));
      }
      case "browse": {
        const [id, folder] = v.args(input, 2);
        return await platform.browse(v.handle(id), folder === "" ? "" : v.handle(folder));
      }
      case "pick": {
        const [id, entry] = v.args(input, 2);
        return platform.pick(v.handle(id), entry === "" ? "" : v.handle(entry));
      }
      case "quit": {
        const force = v.flag(v.args(input, 1)[0]);
        const labels = running();
        if (labels.length && !force) return { running: labels };
        // Answer first; the server stops right after.
        setTimeout(() => void stop(), 0);
        return { running: [] };
      }
      default:
        throw new Error("Unsupported request");
    }
  };

  const api = async (req: Request): Promise<Response> => {
    const tab = tabs.get(req.headers.get("x-rip4-tab") ?? "");
    if (!tab || stopping) return new Response("", { status: 409 });
    const length = Number(req.headers.get("content-length") ?? NaN);
    if (!Number.isFinite(length) || length > BODY_LIMIT) return new Response("", { status: 413 });
    let outcome: Outcome<unknown>;
    if (tab.pending >= PENDING_LIMIT) return new Response("", { status: 429 });
    tab.pending++;
    try {
      const body = await req.text();
      if (body.length > BODY_LIMIT) return new Response("", { status: 413 });
      const message: unknown = JSON.parse(body);
      if (!message || typeof message !== "object" || Array.isArray(message))
        throw new Error("Invalid request");
      const { op, args } = message as { op?: unknown; args?: unknown };
      if (!Array.isArray(args)) throw new Error("Invalid request");
      boundedEnvelope(op, args);
      const value = await request(tab, op, args);
      if (op === "save" || op === "edit" || op === "remove")
        await Promise.all(
          [...tabs.values()]
            .filter((other) => other !== tab)
            .map((other) => other.state.loadProfiles()),
        );
      outcome = { ok: true, value };
    } catch (error) {
      const { code, message, hint } = explainError(error);
      outcome = { ok: false, error: { code, message: message.slice(0, 2048), hint } };
    } finally {
      tab.pending--;
    }
    return Response.json(outcome, { headers: { "Cache-Control": "no-store" } });
  };

  const asset = async (req: Request, url: URL): Promise<Response> => {
    const path = assetPath(req.method, url.pathname, url.search);
    const body = path && (await options.assets.read(path));
    if (!path || !body) return new Response("", { status: 404 });
    return new Response(req.method === "HEAD" ? null : (body as Uint8Array<ArrayBuffer>), {
      headers: {
        "Content-Type": contentType(path),
        "Content-Security-Policy": CSP_HEADER,
        "X-Content-Type-Options": "nosniff",
        "X-Frame-Options": "DENY",
        "Referrer-Policy": "no-referrer",
        "Cross-Origin-Opener-Policy": "same-origin",
        "Cross-Origin-Resource-Policy": "same-origin",
        "Cache-Control":
          path === "index.html" ? "no-store" : "private, max-age=31536000, immutable",
      },
    });
  };

  // Set once the server listens and its port is known; requests arrive only after that.
  let guard!: Guard;

  const handleHttp = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const method = req.method ?? "GET";
    const url = new URL(req.url ?? "/", guard.origin);
    const path = url.pathname;
    const headers = toWebHeaders(req.headers);
    const strict = path === "/socket" || path === "/api" || path === "/session";
    const headOnly = new Request(url, { method: "GET", headers });

    let response: Response;
    if (guard.refuse(headOnly, strict)) {
      response = new Response("", { status: 403 });
    } else if (path === "/session") {
      if (method !== "POST") {
        response = new Response("", { status: 405 });
      } else {
        const raw = await readBoundedBody(req, BODY_LIMIT);
        if (raw === null) {
          response = new Response("", { status: 413 });
        } else {
          const body = raw.toString("utf8");
          let key: unknown;
          try {
            key = body.length <= 512 ? (JSON.parse(body) as { key?: unknown }).key : undefined;
          } catch {
            key = undefined;
          }
          response = !guard.matches(key)
            ? new Response("", { status: 401 })
            : new Response(null, {
                status: 204,
                headers: { "Set-Cookie": guard.cookie(), "Cache-Control": "no-store" },
              });
        }
      }
    } else if (path === "/unlock.js" && method === "GET") {
      response = unlockScript();
    } else if (!guard.admitted(headOnly)) {
      response =
        (path === "/" || path === "/index.html") && method === "GET"
          ? unlockPage()
          : new Response("", { status: 401 });
    } else if (path === "/socket") {
      response =
        stopping || tabs.size >= TAB_LIMIT
          ? new Response("", { status: 503 })
          : new Response("", { status: 400 });
    } else if (path === "/api") {
      if (method !== "POST") {
        response = new Response("", { status: 405 });
      } else {
        const raw = await readBoundedBody(req, BODY_LIMIT);
        response =
          raw === null
            ? new Response("", { status: 413 })
            : await api(new Request(url, { method, headers, body: new Uint8Array(raw) }));
      }
    } else {
      response = await asset(new Request(url, { method, headers }), url);
    }

    res.statusCode = response.status;
    response.headers.forEach((value, key) => {
      if (key.toLowerCase() !== "set-cookie") res.setHeader(key, value);
    });
    const cookies = response.headers.getSetCookie?.() ?? [];
    if (cookies.length) res.setHeader("Set-Cookie", cookies);
    if (method === "HEAD" || response.body === null) {
      res.end();
    } else {
      res.end(Buffer.from(await response.arrayBuffer()));
    }
  };

  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 });
  wss.on("connection", async (socket) => {
    if (stopping || tabs.size >= TAB_LIMIT) return socket.close(1013, "Too many tabs");
    const tab = new Tab(socket, shared);
    tabs.set(tab.id, tab);
    // The page never talks over the socket; it answers through the API.
    socket.on("message", () => socket.close(1008, "Unexpected message"));
    socket.on("close", () => dispose(tab));
    try {
      await tab.state.loadProfiles();
      tab.send({ type: "hello", tab: tab.id });
    } catch (error) {
      console.error("rip4: tab could not open:", error);
      socket.close(1011, "Could not open");
    }
  });

  const server = createServer((req, res) => {
    void handleHttp(req, res).catch((error) => {
      console.error("rip4: request error:", error);
      if (!res.headersSent) res.statusCode = 500;
      res.end();
    });
  });

  server.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url ?? "/", guard.origin);
    const headers = toWebHeaders(req.headers);
    const webReq = new Request(url, { method: "GET", headers });
    if (guard.refuse(webReq, true)) return rejectUpgrade(socket, 403);
    if (!guard.admitted(webReq)) return rejectUpgrade(socket, 401);
    if (url.pathname !== "/socket") return rejectUpgrade(socket, 404);
    if (stopping || tabs.size >= TAB_LIMIT) return rejectUpgrade(socket, 503);
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit("connection", ws, req);
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });

  const { port } = server.address() as AddressInfo;
  guard = new Guard(port, options.key);

  const stop = (): Promise<void> => {
    stopping ??= (async () => {
      for (const tab of tabs.values()) {
        tab.send({ type: "stopped" });
        dispose(tab);
        tab.socket.close(1001, "rip4 stopped");
      }
      wss.close();
      server.close();
      server.closeAllConnections();
      // Closing a tab cancels what may be cancelled and waits for the rest (a
      // submit in its commit window). That wait is bounded by asking the user.
      const outcome = await drain(
        Promise.allSettled(disposing.keys()),
        running,
        (labels, signal) => app.quitWhileRunning(labels, signal),
        QUIT_GRACE,
      );
      if (outcome === "abandoned") console.error("rip4: stopped before tab cleanup finished");
      const closing = shared.pool
        .close()
        .catch((error) => console.error("rip4: session host cleanup:", error));
      if (
        (await drain(
          closing,
          () => [],
          async () => "quit",
          QUIT_GRACE,
        )) === "abandoned"
      )
        console.error("rip4: stopped before the session host closed");
    })().finally(settle);
    return stopping;
  };

  if (shared.poolNotice)
    void app.inform({
      title: "rip4",
      message: "The Perforce session host is unavailable; using stock p4.",
      detail: shared.poolNotice,
    });
  return { url: guard.url, origin: guard.origin, key: guard.key, port: guard.port, stop, stopped };
}
