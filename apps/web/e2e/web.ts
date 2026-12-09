import { setTimeout as delay } from "node:timers/promises";
import { spawn, type ChildProcess } from "node:child_process";
import { chmod, mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative, sep } from "node:path";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import { REPO_ROOT } from "@rip4/testkit";
import type { Outcome, Push, Replies, Requests, State } from "../src/shared/api.ts";

/**
 * The end-to-end harness for `rip4 --web` (slice 17). It starts rip4 the way a
 * user does, from source (`apps/tui/src/main.tsx`) or a packaged binary
 * (`RIP4_E2E_EXE`), and drives the served page in Playwright's Chromium.
 *
 * Nothing in the product is stubbed or exposed for tests:
 * - consents and path picks are answered by clicking the page's own dialogs,
 *   through a policy each script gives (and every consent shown is recorded);
 * - API calls are made from here with the run's cookie and the tab's id, read
 *   from the `hello` its socket received, exactly as the page makes them;
 * - pushes to a tab (`copy`, `open`, `notify`) are read from its socket;
 * - "reveal in file manager" runs a recording `open`/`xdg-open` put first on PATH.
 */
export const wait = { timeout: 20_000 };

/** A consent as the page showed it. */
export interface ConsentShown {
  kind: string;
  title: string;
  message: string;
  detail: string;
  accept: string;
}
/** true accepts, false declines, undefined leaves the dialog for the script. */
export type ConsentPolicy = (consent: ConsentShown) => boolean | undefined;
/** The path to choose for a pick, or undefined to leave the dialog for the script. */
export type PickPolicy = (kind: string) => string | undefined;

export interface StartOptions {
  /** The process environment (normally `lab.env(...)` plus `RIP4_CONFIG_DIR`). */
  env: Record<string, string | undefined>;
  /** A scratch folder for the PATH stubs and their records (normally `lab.base`). */
  base: string;
  /** More command-line arguments, for example P4 flags. */
  args?: string[];
  consent?: ConsentPolicy;
  pick?: PickPolicy;
  /** The browser's colour scheme; fixed so a theme toggle has a known direction. */
  colorScheme?: "light" | "dark";
  cwd?: string;
}

interface Tab {
  /** The latest id: a reload opens a new socket, which gets a new id. */
  id: Promise<string>;
  pushes: Push[];
}

export class WebRun {
  /** Every consent any tab showed, in order. */
  readonly consents: ConsentShown[] = [];
  readonly #tabs = new WeakMap<Page, Tab>();
  #watching = true;
  #seen = 0;
  #watcher?: Promise<void>;

  private constructor(
    readonly child: ChildProcess,
    readonly url: string,
    readonly origin: string,
    readonly browser: Browser,
    readonly context: BrowserContext,
    readonly page: Page,
    private readonly options: StartOptions,
    private readonly reveals: string,
  ) {}

  static async start(options: StartOptions): Promise<WebRun> {
    const bin = join(options.base, "web-e2e-bin");
    const reveals = join(options.base, "web-e2e-reveals.log");
    await mkdir(bin, { recursive: true });
    for (const name of ["open", "xdg-open"]) {
      await writeFile(
        join(bin, name),
        `#!/bin/sh\nprintf '%s\\n' "$*" >> '${reveals.replaceAll("'", "'\\''")}'\n`,
      );
      await chmod(join(bin, name), 0o755);
    }
    const exe = process.env.RIP4_E2E_EXE;
    const command = exe
      ? [exe]
      : [
          process.execPath,
          "--import=vite-plus/register",
          "--disable-warning=ExperimentalWarning",
          join(REPO_ROOT, "apps/web/src/server/main.ts"),
        ];
    const child = spawn(
      command[0]!,
      [...command.slice(1), "--web", "--no-open", ...(options.args ?? [])],
      {
        cwd: options.cwd ?? options.base,
        env: { ...options.env, PATH: `${bin}:${options.env.PATH ?? process.env.PATH ?? ""}` },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    child.stderr!.on("data", (text) => process.stderr.write(text));
    const url = await new Promise<string>((resolve, reject) => {
      let out = "";
      const timer = setTimeout(
        () => reject(new Error(`rip4 --web printed no address:\n${out}`)),
        30_000,
      );
      child.on("exit", (code) => reject(new Error(`rip4 --web exited (${code}):\n${out}`)));
      child.stdout!.on("data", (text: Buffer) => {
        out += text.toString();
        const found = /http:\/\/127\.0\.0\.1:\d+\/#key=\S+/.exec(out);
        if (found) {
          clearTimeout(timer);
          resolve(found[0]);
        }
      });
    });
    const origin = new URL(url).origin;
    const browser = await chromium.launch();
    const context = await browser.newContext({ colorScheme: options.colorScheme ?? "light" });
    const page = await context.newPage();
    const run = new WebRun(child, url, origin, browser, context, page, options, reveals);
    run.#attach(page);
    context.on("page", (opened) => run.#attach(opened));
    await page.goto(url);
    run.#watcher = run.#watch();
    return run;
  }

  #attach(page: Page) {
    if (this.#tabs.has(page)) return;
    let { promise, resolve } = Promise.withResolvers<string>();
    let pending = true;
    const tab: Tab = { id: promise, pushes: [] };
    this.#tabs.set(page, tab);
    page.on("pageerror", (error) => console.error("Page:", error));
    page.on("console", (message) => {
      if (message.type() === "error") console.error("Page console:", message.text());
    });
    page.on("websocket", (socket) =>
      socket.on("framereceived", ({ payload }) => {
        if (typeof payload !== "string") return;
        const push = JSON.parse(payload) as Push;
        if (push.type === "hello") {
          if (!pending) tab.id = Promise.resolve(push.tab);
          pending = false;
          resolve(push.tab);
        } else if (push.type !== "changed") tab.pushes.push(push);
      }),
    );
  }

  /** Answers consents and picks in every open tab, as the policies say. */
  async #watch() {
    while (this.#watching) {
      for (const page of this.context.pages()) {
        if (page.isClosed()) continue;
        await this.#answer(page).catch((error: Error) => {
          if (
            !page.isClosed() &&
            this.#watching &&
            !/closed|destroyed|navigat/i.test(error.message)
          )
            console.error("E2E watcher:", error.message);
        });
      }
      await delay(40);
    }
  }

  async #answer(page: Page) {
    const mark = String(++this.#seen);
    const found = await page.evaluate((mark) => {
      const consent = document.querySelector<HTMLElement>("[data-consent]:not([data-e2e])");
      if (consent) {
        consent.dataset.e2e = mark;
        const buttons = consent.querySelectorAll("button");
        return {
          type: "consent" as const,
          kind: consent.dataset.consent ?? "",
          title: consent.querySelector("h2")?.textContent ?? "",
          message: consent.querySelector("strong")?.textContent ?? "",
          detail: consent.querySelector("pre")?.textContent ?? "",
          accept: buttons[buttons.length - 1]?.textContent ?? "",
        };
      }
      const pick = document.querySelector<HTMLElement>("[data-pick]:not([data-e2e])");
      if (pick) {
        pick.dataset.e2e = mark;
        return { type: "pick" as const, kind: pick.dataset.pick ?? "" };
      }
      return undefined;
    }, mark);
    if (!found) return;
    if (found.type === "pick") {
      const target = this.options.pick?.(found.kind);
      if (target !== undefined) await choosePath(page, found.kind, target);
      return;
    }
    const { type: _, ...shown } = found;
    this.consents.push(shown);
    const accepted = this.options.consent?.(shown);
    if (accepted === undefined) return;
    const dialog = page.locator(`[data-consent][data-e2e="${mark}"]`);
    await dialog
      .locator("button")
      .nth(accepted ? 1 : 0)
      .click(wait);
  }

  /** Waits for a consent of `kind` (and, if given, matching `accept`) to have been shown. */
  async consented(kind: string, accept: (shown: ConsentShown) => boolean = () => true) {
    return poll(
      async () => this.consents.find((shown) => shown.kind === kind && accept(shown)),
      Boolean,
      `a ${kind} consent`,
    ) as Promise<ConsentShown>;
  }

  /** This tab's id, from the `hello` on its socket. */
  tab(page: Page = this.page) {
    return this.#tab(page).id;
  }

  /** What the server pushed to this tab besides change pings. */
  pushes(page: Page = this.page) {
    return this.#tab(page).pushes;
  }

  #tab(page: Page) {
    const tab = this.#tabs.get(page);
    if (!tab) throw new Error("Not a tab of this run");
    return tab;
  }

  /** One API request as the tab makes it, with the run's cookie and the tab's id. */
  async call<K extends keyof Requests>(
    page: Page,
    op: K,
    ...args: Requests[K]
  ): Promise<Outcome<Replies[K]>> {
    const cookies = await this.context.cookies(this.origin);
    const response = await fetch(`${this.origin}/api`, {
      method: "POST",
      headers: {
        Origin: this.origin,
        Cookie: cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join("; "),
        "Content-Type": "application/json",
        "X-Rip4-Tab": await this.tab(page),
      },
      body: JSON.stringify({ op, args }),
    });
    if (!response.ok) throw new Error(`rip4 refused the request (${response.status})`);
    return (await response.json()) as Outcome<Replies[K]>;
  }

  /** `call`, returning the value and throwing the error's message on a refusal. */
  async value<K extends keyof Requests>(page: Page, op: K, ...args: Requests[K]) {
    const reply = await this.call(page, op, ...args);
    if (!reply.ok) throw new Error(reply.error.message);
    return reply.value;
  }

  state(page: Page = this.page): Promise<State> {
    return this.value(page, "state");
  }

  /** Polls this tab's state until `accept` holds. */
  settle(page: Page, accept: (state: State) => boolean, label: string) {
    return poll(() => this.state(page), accept, label);
  }

  /** Opens another tab of the UI, as "New tab" does. */
  async newTab() {
    const page = await this.context.newPage();
    await page.goto(`${this.origin}/`);
    return page;
  }

  /** The paths "reveal in file manager" was asked to show (the stub's arguments). */
  async revealed() {
    return (await readFile(this.reveals, "utf8").catch(() => "")).split("\n").filter(Boolean);
  }

  /** Closes the browser and stops rip4 with Ctrl-C; resolves to its exit code. */
  async stop(): Promise<number | null> {
    this.#watching = false;
    await this.#watcher;
    await this.browser.close().catch(() => undefined);
    if (this.child.exitCode !== null) return this.child.exitCode;
    const exited = new Promise<number | null>((resolve) => this.child.once("exit", resolve));
    this.child.kill("SIGINT");
    const code = await Promise.race([exited, delay(15_000).then(() => "late" as const)]);
    if (code !== "late") return code;
    this.child.kill("SIGKILL");
    throw new Error("rip4 --web did not stop within 15 s of Ctrl-C");
  }
}

/** Walks the page's path browser to `target` and chooses it. */
export async function choosePath(page: Page, kind: string, path: string) {
  const target = await realpath(path);
  const dialog = page.locator("[data-pick]");
  const where = () => dialog.locator("code").innerText();
  // Entries are matched by their text: the list's items are its buttons.
  const entry = (name: string) => dialog.getByRole("list").getByText(name, { exact: true });
  for (let step = 0; step < 200; step++) {
    let here = await where();
    while (here === "…") {
      await delay(20);
      here = await where();
    }
    if (kind === "workspace-root" && here === target)
      return dialog.getByRole("button", { name: "Choose this folder" }).click(wait);
    if (kind !== "workspace-root" && here === dirname(target))
      return entry(basename(target)).click(wait);
    const below = relative(here, target);
    const next = below && !below.startsWith("..") ? below.split(sep)[0] : undefined;
    await (next ? entry(`${next}/`) : entry("↑ Parent folder")).click(wait);
    await poll(where, (now) => now !== here && now !== "…", "the next folder");
  }
  throw new Error(`Could not reach ${target} in the path browser`);
}

export async function poll<T>(
  action: () => Promise<T>,
  accept: (value: T) => boolean,
  label: string,
  timeout = wait.timeout,
): Promise<T> {
  const until = Date.now() + timeout;
  let last: T | undefined;
  let failure: unknown;
  do {
    try {
      last = await action();
      if (accept(last)) return last;
    } catch (error) {
      failure = error;
    }
    await delay(35);
  } while (Date.now() < until);
  throw new Error(
    `${label} did not settle: ${last === undefined ? String(failure) : JSON.stringify(last).slice(0, 1600)}`,
  );
}
