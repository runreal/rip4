import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { dirname } from "node:path";
import { launchEditor } from "@rip4/core";
import type { Push } from "../shared/api.ts";
import { Browser } from "./browse.ts";
import {
  describe,
  type AppPlatform,
  type Consent,
  type Notice,
  type PathPick,
  type WindowPlatform,
} from "./platform.ts";

/** Consents a tab may have open at once; more are declined without asking. */
const OPEN_CONSENTS = 8;

interface Pending {
  resolve(accepted: boolean): void;
}

/**
 * The platform for one browser tab. A consent or a path pick is pushed to the
 * tab over its socket and answered by an id the server chose; only the tab it
 * was sent to can answer it, once. When the tab goes away every open question
 * is declined.
 */
export class TabPlatform implements WindowPlatform {
  readonly #consents = new Map<string, Pending>();
  readonly #picks = new Map<string, { browser: Browser; resolve(path?: string): void }>();
  #closed = false;
  constructor(
    private readonly send: (push: Push) => void,
    private readonly home: string,
  ) {}

  alive() {
    return !this.#closed;
  }

  consent(request: Consent, signal?: AbortSignal): Promise<boolean> {
    if (this.#closed || signal?.aborted || this.#consents.size >= OPEN_CONSENTS)
      return Promise.resolve(false);
    const id = randomUUID();
    const { promise, resolve } = Promise.withResolvers<boolean>();
    const abort = () => {
      if (!this.#consents.delete(id)) return;
      this.send({ type: "consent-closed", id });
      resolve(false);
    };
    signal?.addEventListener("abort", abort, { once: true });
    this.#consents.set(id, {
      resolve: (accepted) => {
        signal?.removeEventListener("abort", abort);
        resolve(accepted && !this.#closed && !signal?.aborted);
      },
    });
    this.send({ type: "consent", id, kind: request.kind, text: describe(request) });
    return promise;
  }

  /** The tab's answer to a consent it was sent. An unknown or answered id is refused. */
  answer(id: string, accepted: boolean) {
    const pending = this.#consents.get(id);
    if (!pending) throw new Error("This request was already answered or withdrawn");
    this.#consents.delete(id);
    pending.resolve(accepted);
  }

  async inform(notice: Notice) {
    if (!this.#closed) this.send({ type: "notice", notice });
  }

  pickPath(kind: PathPick): Promise<string | undefined> {
    if (this.#closed || this.#picks.size) return Promise.resolve(undefined);
    const id = randomUUID();
    const { promise, resolve } = Promise.withResolvers<string | undefined>();
    this.#picks.set(id, { browser: new Browser(kind, this.home), resolve });
    this.send({ type: "pick", id, kind });
    return promise;
  }

  /** Lists a folder of an open pick; "" is where the pick starts. */
  browse(id: string, folder: string) {
    return this.#pick(id).browser.list(folder);
  }

  /** Ends a pick with an entry handle the tab received from `browse`, or "" to cancel. */
  pick(id: string, entry: string) {
    const pick = this.#pick(id);
    // A refused choice (a stale handle, a folder for a file) leaves the pick open.
    const path = entry ? pick.browser.choose(entry) : undefined;
    this.#picks.delete(id);
    pick.resolve(path);
  }

  #pick(id: string) {
    const pick = this.#picks.get(id);
    if (!pick) throw new Error("This choice was already made or withdrawn");
    return pick;
  }

  openInEditor(path: string, line: number) {
    return launchEditor(path, line, { cwd: dirname(path), gui: true });
  }

  async reveal(path: string) {
    // The server runs on the user's machine; its file manager shows the file.
    const [command, ...args] =
      process.platform === "darwin"
        ? ["open", "-R", path]
        : process.platform === "win32"
          ? ["explorer.exe", `/select,${path}`]
          : ["xdg-open", dirname(path)];
    const child = spawn(command!, args, { detached: true, stdio: "ignore", windowsHide: true });
    child.on("error", (error) => console.error("rip4: reveal:", error.message));
    child.unref();
  }

  async openExternal(url: string) {
    // The tab opens it: the browser the user is in is the one they expect.
    if (!this.#closed) this.send({ type: "open", url });
  }

  copy(text: string) {
    if (!this.#closed) this.send({ type: "copy", text });
  }

  notify(title: string, body: string) {
    if (!this.#closed) this.send({ type: "notify", title, body });
  }

  /** The tab is gone: decline every open consent and cancel every pick. */
  close() {
    this.#closed = true;
    for (const pending of this.#consents.values()) pending.resolve(false);
    this.#consents.clear();
    for (const pick of this.#picks.values()) pick.resolve(undefined);
    this.#picks.clear();
  }
}

/**
 * The process-wide platform. There is no window to ask in, so notices and the
 * question at quit go to the terminal that started `rip4 --web`.
 */
export function terminalApp(
  write: (line: string) => void = (line) => console.error(line),
  interrupts: (listener: () => void) => () => void = (listener) => {
    process.on("SIGINT", listener);
    return () => process.off("SIGINT", listener);
  },
): AppPlatform {
  return {
    inform: async (notice) => write(`rip4: ${notice.message}\n${notice.detail}`),
    fatal: (title, message) => write(`${title}: ${message}`),
    quitWhileRunning: (labels, signal) => {
      write(
        `rip4: Perforce work is still running and cannot be cancelled safely:\n  ${labels
          .slice(0, 8)
          .join(
            "\n  ",
          )}\nQuitting now leaves its outcome unknown; check the server before retrying.\n` +
          "Press Ctrl-C again to quit anyway.",
      );
      return new Promise((resolve) => {
        const stop = interrupts(() => {
          stop();
          resolve("quit");
        });
        signal.addEventListener(
          "abort",
          () => {
            stop();
            resolve("wait");
          },
          { once: true },
        );
      });
    },
  };
}
