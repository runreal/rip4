import { setTimeout as delay } from "node:timers/promises";
// A guided walkthrough of the web UI (`rip4 --web`) for people, not a test: it
// drives the common workflows at a pace a viewer can follow against a throwaway
// lab server (the pinned official p4d from @rip4/testkit), and writes numbered
// screenshots, steps.json and a video of the whole run.
//
//   vp run web:walkthrough
//   RIP4_WALKTHROUGH_OUT=/some/dir vp run web:walkthrough
//
// rip4 runs from source through the web harness (web.ts). The recorded tab lives
// in a browser context of its own (the harness's has no video), so consents and
// path picks in it are answered here by clicking the page's own dialogs, as the
// harness does; they are part of the page, so they show in the video and may show
// in screenshots. A step that
// cannot be reached is logged and skipped; the run still writes steps.json and the
// video, and one clip per section cut from it with Playwright's bundled ffmpeg
// (stream copy, so each clip starts at the keyframe before its section). Swarm is
// not covered (it needs the Docker lab). The lab server lives under a neutral
// directory (LAB_PARENT), so no path on screen names the account it ran under.
import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { copyFile, mkdir, readdir, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { BrowserContext, Locator, Page } from "playwright";
import { LAB_PASSWORD, LabServer, REPO_ROOT, seed } from "@rip4/testkit";
import { ProfileStore } from "@rip4/core";
import type { Outcome, Push, Replies, Requests, State } from "../src/shared/api.ts";
import { choosePath, WebRun, type ConsentShown } from "./web.ts";

const WIDTH = 1440,
  HEIGHT = 900;
const OUT = resolve(process.env.RIP4_WALKTHROUGH_OUT ?? join(REPO_ROOT, ".lab/walkthrough"));
/** Where the lab server's directory is made: workspace roots on screen are under it. */
const LAB_PARENT = process.env.RIP4_WALKTHROUGH_LAB ?? "/private/tmp/rip4-walkthrough";
/** Each section clip stays under this size (bytes). */
const CLIP_LIMIT = 14 * 1024 * 1024;
const wait = { timeout: 20_000 };
const started = Date.now();
const log = (text: string) =>
  console.log(`[walkthrough ${((Date.now() - started) / 1000).toFixed(0)}s] ${text}`);

// --- Output: numbered screenshots and steps.json ---------------------------------
type Step = { file: string; section: string; caption: string };
type Clip = { section: string; file: string; seconds: number; bytes: number };
const steps: Step[] = [];
const clips: Clip[] = [];
/** When each section began, in ms since the video started. */
const sections: { title: string; at: number }[] = [];
/** When the recorded page appeared: the video's time zero. */
let videoZero = 0;
/** Error banners seen on screen; after a successful operation each one is a defect. */
const banners: { section: string; where: string; text: string }[] = [];
const writeSteps = () =>
  writeFile(
    join(OUT, "steps.json"),
    JSON.stringify({ steps, clips, banners, skipped }, null, 2) + "\n",
  );
const skipped: { section: string; step: string; reason: string }[] = [];
let section = "";
let page!: Page;

async function prepareOut() {
  await mkdir(OUT, { recursive: true });
  // Only what an earlier walkthrough wrote; anything else in the folder stays.
  for (const name of await readdir(OUT))
    if (
      /^\d{2,3}-.*\.png$|^steps\.json$|^walkthrough\.(webm|mp4)$|^section-\d{2}-.*\.(webm|mp4)$|^layout-.*\.png$/.test(
        name,
      )
    )
      await rm(join(OUT, name));
  await rm(join(OUT, "video"), { recursive: true, force: true });
  await rm(join(OUT, "failures"), { recursive: true, force: true });
}
const slug = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 48);
/** Holds a visible change on screen long enough for a viewer to follow it. */
const beat = (ms = 1100) => delay(ms);
async function shot(caption: string) {
  const file = `${String(steps.length + 1).padStart(2, "0")}-${slug(caption)}.png`;
  await banner(`while taking "${caption}"`);
  await page.evaluate(() => {
    const cursor = document.getElementById("walkthrough-cursor");
    if (cursor) cursor.style.visibility = "hidden";
  });
  await page.screenshot({ path: join(OUT, file) });
  await page.evaluate(() => {
    const cursor = document.getElementById("walkthrough-cursor");
    if (cursor) cursor.style.visibility = "visible";
  });
  steps.push({ file, section, caption });
  await writeSteps();
  log(`${file}: ${caption}`);
  await beat(600);
}

// --- Pointer and input at a human pace -------------------------------------------
/** A visible pointer for the video: Playwright's mouse has no cursor of its own. */
async function cursor() {
  await page.evaluate(() => {
    if (document.getElementById("walkthrough-cursor")) return;
    const dot = document.createElement("div");
    dot.id = "walkthrough-cursor";
    Object.assign(dot.style, {
      position: "fixed",
      left: "-40px",
      top: "-40px",
      width: "22px",
      height: "22px",
      marginLeft: "-11px",
      marginTop: "-11px",
      borderRadius: "50%",
      border: "2px solid rgba(234, 88, 12, 0.95)",
      background: "rgba(251, 146, 60, 0.28)",
      boxShadow: "0 0 0 2px rgba(255, 255, 255, 0.6)",
      pointerEvents: "none",
      zIndex: "2147483647",
      transition: "transform 120ms ease-out",
    });
    document.documentElement.appendChild(dot);
    const move = (event: MouseEvent) => {
      dot.style.left = `${event.clientX}px`;
      dot.style.top = `${event.clientY}px`;
    };
    document.addEventListener("mousemove", move, true);
    document.addEventListener("mousedown", () => (dot.style.transform = "scale(0.65)"), true);
    document.addEventListener("mouseup", () => (dot.style.transform = "scale(1)"), true);
  });
}
async function point(target: Locator) {
  await target.waitFor(wait);
  await target.scrollIntoViewIfNeeded(wait);
  const box = await target.boundingBox();
  if (box)
    await page.mouse.move(box.x + Math.min(box.width / 2, 60), box.y + box.height / 2, {
      steps: 16,
    });
  await delay(260);
}
async function click(target: Locator) {
  await point(target);
  await target.click(wait);
  await beat(500);
}
async function check(target: Locator, value = true) {
  await point(target);
  await target.setChecked(value, wait);
  await beat(500);
}
async function type(target: Locator, text: string) {
  await point(target);
  await target.click(wait);
  await target.fill("");
  await target.pressSequentially(text, { delay: 45 });
  await beat(450);
}
async function choose(target: Locator, value: string) {
  await point(target);
  await target.selectOption(value, wait);
  await beat(600);
}
/** Keys go to the window, not to a focused button or field. */
async function press(key: string) {
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.keyboard.press(key);
  await beat(700);
}

// --- App state and the tool panel ------------------------------------------------
async function poll<T>(action: () => Promise<T>, accept: (value: T) => boolean, label: string) {
  const until = Date.now() + wait.timeout;
  let last: T;
  do {
    last = await action();
    if (accept(last)) return last;
    await delay(50);
  } while (Date.now() < until);
  throw new Error(`${label} did not settle: ${JSON.stringify(last).slice(0, 600)}`);
}
/** The recorded tab's id, from the `hello` on its socket (as web.ts reads it). */
let tabId!: Promise<string>;
let run: WebRun | undefined;
/** One API request as the recorded tab makes it: the run's cookie and this tab's id. */
async function call<K extends keyof Requests>(op: K, ...args: Requests[K]) {
  const origin = run!.origin;
  const cookies = await page.context().cookies(origin);
  const response = await fetch(`${origin}/api`, {
    method: "POST",
    headers: {
      Origin: origin,
      Cookie: cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join("; "),
      "Content-Type": "application/json",
      "X-Rip4-Tab": await tabId,
    },
    body: JSON.stringify({ op, args }),
  });
  if (!response.ok) throw new Error(`rip4 refused the request (${response.status})`);
  const reply = (await response.json()) as Outcome<Replies[K]>;
  if (!reply.ok) throw new Error(reply.error.message);
  return reply.value;
}
const state = () => call("state");
const settle = (accept: (s: State) => boolean, label: string) => poll(state, accept, label);
const panel = () => page.getByRole("region", { name: "Workspace tools" });
const inPanel = (name: string | RegExp) =>
  panel().getByRole("button", { name, exact: typeof name === "string" });
const planDialog = () => page.getByRole("dialog", { name: "Confirm command preview" });
const result = () => panel().getByRole("region", { name: "Operation result" });
const stream = () => page.getByTestId("real-diff");
async function tools(open: boolean) {
  if ((await panel().isVisible()) === open) return;
  await click(page.getByRole("button", { name: "Workspace tools", exact: true }));
}
async function tab(name: string) {
  await tools(true);
  await click(
    panel()
      .getByRole("navigation", { name: "Tool tabs" })
      .getByRole("button", { name, exact: true }),
  );
  await settled();
}
/** Applies the plan in the dialog and waits for its result in the panel. */
async function apply(label: RegExp) {
  await planDialog().waitFor(wait);
  const before = (await state()).toolRevision;
  await click(planDialog().getByRole("button", { name: "Apply preview" }));
  await poll(state, (s) => s.toolRevision !== before && label.test(s.toolNotice), `apply ${label}`);
  await planDialog().waitFor({ state: "hidden", ...wait });
  await settled();
  await banner(`after applying ${label}`);
  await beat();
}
/** An error banner on screen is recorded (and logged): none belongs to this story. */
async function banner(where: string) {
  const alert = page.getByRole("alert");
  if (!(await alert.isVisible().catch(() => false))) return;
  const text = (await alert.innerText()).replace(/\s+/g, " ");
  if (banners.some((item) => item.text === text && item.section === section)) return;
  banners.push({ section, where, text });
  log(`ERROR BANNER ${where}: ${text}`);
}
/** Waits out the refresh an apply starts, so the next picture shows the settled view. */
async function settled() {
  // Quiet means: not stale, nothing running, and the tool revision unchanged for a while.
  const until = Date.now() + 15_000;
  let last = -1,
    since = Date.now();
  while (Date.now() < until) {
    const s = await state();
    const busy = s.stale || s.activities.some((a) => a.phase === "running");
    if (busy || s.toolRevision !== last) {
      last = s.toolRevision;
      since = Date.now();
    } else if (Date.now() - since > 1500) return;
    await delay(100);
  }
  log("the workspace did not settle in time");
}
async function cancelPlan() {
  await click(planDialog().getByRole("button", { name: "Cancel preview" }));
  await planDialog().waitFor({ state: "hidden", ...wait });
  await beat(600);
}
async function workspace(name: string) {
  await click(
    page.getByRole("region", { name: "Workspaces" }).getByRole("button", {
      name: new RegExp(`^${name}`),
    }),
  );
  await settle((s) => s.workspace === name, `workspace ${name}`);
  await settled();
  await beat();
}
/** Back to a known screen after a step failed: no dialog, no overlay. */
async function recover() {
  for (let i = 0; i < 3; i++) {
    if (
      await planDialog()
        .isVisible()
        .catch(() => false)
    ) {
      await planDialog()
        .getByRole("button", { name: "Cancel preview" })
        .click({ timeout: 3000 })
        .catch(() => {});
      continue;
    }
    const merge = page.getByRole("dialog", { name: "Three-way merge view" });
    if (await merge.isVisible().catch(() => false)) {
      await merge
        .getByRole("button", { name: "Cancel" })
        .click({ timeout: 3000 })
        .catch(() => {});
      continue;
    }
    const open = page.getByRole("dialog").first();
    if (await open.isVisible().catch(() => false)) {
      const close = open.getByRole("button", { name: /^(Cancel|Cancel merge|Close)$/ }).first();
      if (await close.isVisible().catch(() => false))
        await close.click({ timeout: 3000 }).catch(() => {});
      else await page.keyboard.press("Escape").catch(() => {});
      await delay(300);
    }
  }
}
/** One step of a section; a failure is logged and skipped, and the run carries on. */
async function step(name: string, body: () => Promise<void>) {
  try {
    await body();
  } catch (error) {
    const reason = (error instanceof Error ? error.message : String(error)).split("\n")[0]!;
    skipped.push({ section, step: name, reason });
    log(`SKIPPED ${section} / ${name}: ${reason}`);
    // Kept apart from the numbered steps, to see what stood in the way.
    await mkdir(join(OUT, "failures"), { recursive: true });
    await page
      ?.screenshot({ path: join(OUT, "failures", `${slug(section)}-${slug(name)}.png`) })
      .catch(() => {});
    await recover();
  }
}
function begin(title: string) {
  section = title;
  sections.push({ title, at: Date.now() - videoZero });
  log(`== ${title}`);
}

// --- Consents and picks in the recorded tab --------------------------------------
// The harness answers only the tabs of its own context; this mirrors its watcher
// for the recorded tab. Every consent shown is kept, as `run.consents` is.
const consents: ConsentShown[] = [];
let watching = true;
async function answerConsents(
  policy: (shown: ConsentShown) => boolean | undefined,
  pick: (kind: string) => string | undefined,
) {
  let seen = 0;
  while (watching) {
    if (page && !page.isClosed())
      await answerOnce(String(++seen), policy, pick).catch((error: Error) => {
        if (watching && !page.isClosed() && !/closed|destroyed|navigat/i.test(error.message))
          log(`consent watcher: ${error.message}`);
      });
    await delay(60);
  }
}
async function answerOnce(
  mark: string,
  policy: (shown: ConsentShown) => boolean | undefined,
  pick: (kind: string) => string | undefined,
) {
  const found = await page.evaluate((mark) => {
    const consent = document.querySelector<HTMLElement>("[data-consent]:not([data-walkthrough])");
    if (consent) {
      consent.dataset.walkthrough = mark;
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
    const asked = document.querySelector<HTMLElement>("[data-pick]:not([data-walkthrough])");
    if (asked) {
      asked.dataset.walkthrough = mark;
      return { type: "pick" as const, kind: asked.dataset.pick ?? "" };
    }
    return undefined;
  }, mark);
  if (!found) return;
  if (found.type === "pick") {
    const target = pick(found.kind);
    if (target !== undefined) await choosePath(page, found.kind, target);
    return;
  }
  const { type: _, ...shown } = found;
  consents.push(shown);
  const accepted = policy(shown);
  if (accepted === undefined) {
    log(`consent left unanswered: ${shown.title}`);
    return;
  }
  // Long enough on screen for a viewer to read what is being allowed.
  await delay(700);
  await page
    .locator(`[data-consent][data-walkthrough="${mark}"]`)
    .locator("button")
    .nth(accepted ? 1 : 0)
    .click(wait);
}

/** On an interrupt: close the browser and rip4, stop the lab server. */
let interrupted: () => Promise<void> = async () => {};
for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.on(
    signal,
    () =>
      void interrupted()
        .catch(() => {})
        .finally(() => process.exit(130)),
  );

// --- Fixture content ---------------------------------------------------------------
const lines = (...rows: string[]) => rows.join("\n") + "\n";
const G = "services/greeter";
/** The greeter service before the change under review. */
const base: Record<string, string> = {
  [`${G}/README.md`]: lines(
    "# Greeter service",
    "",
    "Answers `GET /greet/:name` with a friendly greeting.",
    "",
    "## Running",
    "",
    "    bun run services/greeter/src/server.ts",
    "",
    "Logs go to standard output.",
  ),
  [`${G}/package.json`]: lines(
    "{",
    '  "name": "@sample/greeter",',
    '  "version": "1.3.0",',
    '  "private": true,',
    '  "scripts": {',
    '    "start": "bun src/server.ts",',
    '    "test": "bun test"',
    "  }",
    "}",
  ),
  [`${G}/docs/CHANGELOG.md`]: lines(
    "# Changelog",
    "",
    "## 1.3.0",
    "",
    "- Health endpoint reports uptime.",
    "",
    "## 1.2.0",
    "",
    "- Names are trimmed before greeting.",
  ),
  [`${G}/src/config.ts`]: lines(
    "export interface Config {",
    "  host: string;",
    "  port: number;",
    "  retries: number;",
    "}",
    "",
    "export const LISTEN_HOST = process.env.GREETER_HOST ?? '127.0.0.1';",
    "export const LISTEN_PORT = Number(process.env.GREETER_PORT ?? 8080);",
    "",
    "export function load(): Config {",
    "  return {",
    "    host: LISTEN_HOST,",
    "    port: LISTEN_PORT,",
    "    retries: 2,",
    "  };",
    "}",
    "",
    "export function validate(config: Config): string[] {",
    "  const problems: string[] = [];",
    "  if (!config.host) problems.push('host is empty');",
    "  if (!Number.isInteger(config.port)) problems.push('port is not a number');",
    "  if (config.port < 1 || config.port > 65535) problems.push('port is out of range');",
    "  if (config.retries < 0) problems.push('retries must not be negative');",
    "  return problems;",
    "}",
    "",
    "export function describe(config: Config) {",
    "  return [",
    "  `host=${config.host}`,",
    "  `port=${config.port}`,",
    "  `retries=${config.retries}`,",
    "  ].join(' ');",
    "}",
  ),
  [`${G}/src/server.ts`]: lines(
    "import { load } from './config';",
    "import { route } from './router';",
    "import { log } from './legacy-log';",
    "",
    "const config = load();",
    "",
    "Bun.serve({",
    "  hostname: config.host,",
    "  port: config.port,",
    "  fetch(request) {",
    "    const response = route(request);",
    "    log(`${request.method} ${new URL(request.url).pathname} ${response.status}`);",
    "    return response;",
    "  },",
    "});",
    "",
    "log(`greeter listening on ${config.host}:${config.port}`);",
  ),
  [`${G}/src/router.ts`]: lines(
    "import { greet } from './handlers/greet';",
    "import { health } from './handlers/health';",
    "",
    "export function route(request: Request): Response {",
    "  const url = new URL(request.url);",
    "  if (url.pathname === '/health') return health();",
    "  const match = /^\\/greet\\/([^/]+)$/.exec(url.pathname);",
    "  if (match) return greet(decodeURIComponent(match[1]!));",
    "  return new Response('not found', { status: 404 });",
    "}",
  ),
  [`${G}/src/handlers/greet.ts`]: lines(
    "import { formatGreeting } from '../format';",
    "",
    "export function greet(name: string): Response {",
    "  return new Response(formatGreeting(name));",
    "}",
  ),
  [`${G}/src/handlers/health.ts`]: lines(
    "const started = Date.now();",
    "",
    "export function health(): Response {",
    "  return Response.json({ ok: true, uptime: Date.now() - started });",
    "}",
  ),
  [`${G}/src/format.ts`]: lines(
    "export function formatGreeting(name: string) {",
    "  return `Hello, ${name}!`;",
    "}",
  ),
  [`${G}/src/legacy-log.ts`]: lines(
    "export function log(message: string) {",
    "  console.log(new Date().toISOString() + ' ' + message);",
    "}",
  ),
  [`${G}/src/util/strings.ts`]: lines(
    "export function capitalise(text: string) {",
    "  return text.charAt(0).toUpperCase() + text.slice(1);",
    "}",
  ),
  [`${G}/src/retry.ts`]: lines(
    "export async function retry<T>(attempts: number, run: () => Promise<T>): Promise<T> {",
    "  let last: unknown;",
    "  for (let i = 0; i < attempts; i++) {",
    "    try {",
    "      return await run();",
    "    } catch (error) {",
    "      last = error;",
    "    }",
    "  }",
    "  throw last;",
    "}",
  ),
  [`${G}/test/greet.test.ts`]: lines(
    "import { expect, test } from 'bun:test';",
    "import { greet } from '../src/handlers/greet';",
    "",
    "test('greets by name', async () => {",
    "  expect(await greet('Ada').text()).toBe('Hello, Ada!');",
    "});",
  ),
  [`${G}/test/router.test.ts`]: lines(
    "import { expect, test } from 'bun:test';",
    "import { route } from '../src/router';",
    "",
    "test('unknown paths are 404', () => {",
    "  expect(route(new Request('http://x/nope')).status).toBe(404);",
    "});",
  ),
};
/** The second submitted revision of format.ts, so it has history to compare. */
const formatRev2 = lines(
  "export function formatGreeting(name: string) {",
  "  const trimmed = name.trim();",
  "  return `Hello, ${trimmed}!`;",
  "}",
);
/** The pending change under review; `null` is a delete. */
const revised: Record<string, string | null> = {
  [`${G}/README.md`]: lines(
    "# Greeter service",
    "",
    "Answers `GET /greet/:name` with a friendly greeting.",
    "",
    "## Running",
    "",
    "    bun run services/greeter/src/server.ts",
    "",
    "Logs are structured JSON lines, one per request, each with a `requestId`.",
    "Set `GREETER_LOG_LEVEL=debug` for more detail.",
  ),
  [`${G}/package.json`]: lines(
    "{",
    '  "name": "@sample/greeter",',
    '  "version": "1.4.0",',
    '  "private": true,',
    '  "scripts": {',
    '    "start": "bun src/server.ts",',
    '    "test": "bun test",',
    '    "test:watch": "bun test --watch"',
    "  }",
    "}",
  ),
  [`${G}/docs/CHANGELOG.md`]: lines(
    "# Changelog",
    "",
    "## 1.4.0",
    "",
    "- Structured request logging with a `requestId` per request.",
    "- Greetings capitalise the name.",
    "- Upstream calls retry with exponential backoff.",
    "",
    "## 1.3.0",
    "",
    "- Health endpoint reports uptime.",
    "",
    "## 1.2.0",
    "",
    "- Names are trimmed before greeting.",
  ),
  // One real change (retries) and one whitespace-only hunk (the re-indented array).
  [`${G}/src/config.ts`]: lines(
    "export interface Config {",
    "  host: string;",
    "  port: number;",
    "  retries: number;",
    "}",
    "",
    "export const LISTEN_HOST = process.env.GREETER_HOST ?? '127.0.0.1';",
    "export const LISTEN_PORT = Number(process.env.GREETER_PORT ?? 8080);",
    "",
    "export function load(): Config {",
    "  return {",
    "    host: LISTEN_HOST,",
    "    port: LISTEN_PORT,",
    "    retries: Number(process.env.GREETER_RETRIES ?? 3),",
    "  };",
    "}",
    "",
    "export function validate(config: Config): string[] {",
    "  const problems: string[] = [];",
    "  if (!config.host) problems.push('host is empty');",
    "  if (!Number.isInteger(config.port)) problems.push('port is not a number');",
    "  if (config.port < 1 || config.port > 65535) problems.push('port is out of range');",
    "  if (config.retries < 0) problems.push('retries must not be negative');",
    "  return problems;",
    "}",
    "",
    "export function describe(config: Config) {",
    "  return [",
    "    `host=${config.host}`,",
    "    `port=${config.port}`,",
    "    `retries=${config.retries}`,",
    "  ].join(' ');",
    "}",
  ),
  [`${G}/src/server.ts`]: lines(
    "import { load } from './config';",
    "import { route } from './router';",
    "import { logger } from './logger';",
    "",
    "const config = load();",
    "",
    "Bun.serve({",
    "  hostname: config.host,",
    "  port: config.port,",
    "  async fetch(request) {",
    "    const requestId = crypto.randomUUID();",
    "    const started = performance.now();",
    "    const response = await route(request, requestId);",
    "    logger.info('request', {",
    "      requestId,",
    "      method: request.method,",
    "      path: new URL(request.url).pathname,",
    "      status: response.status,",
    "      ms: Math.round(performance.now() - started),",
    "    });",
    "    return response;",
    "  },",
    "});",
    "",
    "logger.info('listening', { host: config.host, port: config.port });",
  ),
  [`${G}/src/router.ts`]: lines(
    "import { greet } from './handlers/greet';",
    "import { health } from './handlers/health';",
    "",
    "export async function route(request: Request, requestId: string): Promise<Response> {",
    "  const url = new URL(request.url);",
    "  if (url.pathname === '/health') return health();",
    "  const match = /^\\/greet\\/([^/]+)$/.exec(url.pathname);",
    "  if (match) return greet(decodeURIComponent(match[1]!), requestId);",
    "  return Response.json({ error: 'not found', requestId }, { status: 404 });",
    "}",
  ),
  [`${G}/src/handlers/greet.ts`]: lines(
    "import { formatGreeting } from '../format';",
    "import { logger } from '../logger';",
    "",
    "export function greet(name: string, requestId: string): Response {",
    "  logger.debug('greet', { requestId, name });",
    "  return new Response(formatGreeting(name), {",
    "    headers: { 'x-request-id': requestId },",
    "  });",
    "}",
  ),
  [`${G}/src/handlers/health.ts`]: lines(
    "const started = Date.now();",
    "",
    "export function health(): Response {",
    "  return Response.json({",
    "    ok: true,",
    "    uptime: Date.now() - started,",
    "    version: process.env.npm_package_version ?? 'dev',",
    "  });",
    "}",
  ),
  [`${G}/src/format.ts`]: lines(
    "import { capitalise } from './text/strings';",
    "",
    "export function formatGreeting(name: string) {",
    "  const trimmed = name.trim();",
    "  if (!trimmed) return 'Hello, stranger!';",
    "  return `Hello, ${capitalise(trimmed)}!`;",
    "}",
  ),
  [`${G}/src/legacy-log.ts`]: null,
  [`${G}/src/logger.ts`]: lines(
    "type Level = 'debug' | 'info' | 'warn' | 'error';",
    "const order: Level[] = ['debug', 'info', 'warn', 'error'];",
    "const threshold = (process.env.GREETER_LOG_LEVEL ?? 'info') as Level;",
    "",
    "function write(level: Level, message: string, fields: Record<string, unknown>) {",
    "  if (order.indexOf(level) < order.indexOf(threshold)) return;",
    "  console.log(JSON.stringify({ time: new Date().toISOString(), level, message, ...fields }));",
    "}",
    "",
    "export const logger = {",
    "  debug: (message: string, fields = {}) => write('debug', message, fields),",
    "  info: (message: string, fields = {}) => write('info', message, fields),",
    "  warn: (message: string, fields = {}) => write('warn', message, fields),",
    "  error: (message: string, fields = {}) => write('error', message, fields),",
    "};",
  ),
  [`${G}/src/retry.ts`]: lines(
    "export async function retry<T>(",
    "  attempts: number,",
    "  run: () => Promise<T>,",
    "  baseDelayMs = 50,",
    "): Promise<T> {",
    "  let last: unknown;",
    "  for (let i = 0; i < attempts; i++) {",
    "    try {",
    "      return await run();",
    "    } catch (error) {",
    "      last = error;",
    "      await delay(baseDelayMs * 2 ** i);",
    "    }",
    "  }",
    "  throw last;",
    "}",
  ),
  [`${G}/test/greet.test.ts`]: lines(
    "import { expect, test } from 'bun:test';",
    "import { greet } from '../src/handlers/greet';",
    "",
    "test('greets by name', async () => {",
    "  expect(await greet('ada', 'r-1').text()).toBe('Hello, Ada!');",
    "});",
    "",
    "test('echoes the request id', () => {",
    "  expect(greet('ada', 'r-2').headers.get('x-request-id')).toBe('r-2');",
    "});",
    "",
    "test('an empty name greets a stranger', async () => {",
    "  expect(await greet('  ', 'r-3').text()).toBe('Hello, stranger!');",
    "});",
  ),
  [`${G}/test/router.test.ts`]: lines(
    "import { expect, test } from 'bun:test';",
    "import { route } from '../src/router';",
    "",
    "test('unknown paths are 404 with the request id', async () => {",
    "  const response = await route(new Request('http://x/nope'), 'r-9');",
    "  expect(response.status).toBe(404);",
    "  expect((await response.json()).requestId).toBe('r-9');",
    "});",
  ),
};
/** Moved from util/strings.ts, with an edit after the move. */
const MOVED_FROM = `${G}/src/util/strings.ts`,
  MOVED_TO = `${G}/src/text/strings.ts`;
const movedText = lines(
  "export function capitalise(text: string) {",
  "  if (!text) return text;",
  "  return text.charAt(0).toUpperCase() + text.slice(1);",
  "}",
  "",
  "export const titleCase = (text: string) => text.split(' ').map(capitalise).join(' ');",
);
const NOTE_LINE = 5; // "if (!trimmed) return 'Hello, stranger!';" in the new format.ts

// The out-of-date change for the submit section: ours and theirs edit different lines.
const B = "services/billing";
const backoff = {
  base: lines(
    "export const BASE_DELAY_MS = 100;",
    "export const MAX_DELAY_MS = 5_000;",
    "export const MAX_ATTEMPTS = 3;",
    "",
    "export function delay(attempt: number) {",
    "  return Math.min(MAX_DELAY_MS, BASE_DELAY_MS * 2 ** attempt);",
    "}",
  ),
  theirs: lines(
    "export const BASE_DELAY_MS = 100;",
    "export const MAX_DELAY_MS = 5_000;",
    "export const MAX_ATTEMPTS = 5;",
    "",
    "export function delay(attempt: number) {",
    "  return Math.min(MAX_DELAY_MS, BASE_DELAY_MS * 2 ** attempt);",
    "}",
  ),
  ours: lines(
    "export const BASE_DELAY_MS = 250;",
    "export const MAX_DELAY_MS = 5_000;",
    "export const MAX_ATTEMPTS = 3;",
    "",
    "export function delay(attempt: number) {",
    "  const jitter = Math.random() * BASE_DELAY_MS;",
    "  return Math.min(MAX_DELAY_MS, BASE_DELAY_MS * 2 ** attempt + jitter);",
    "}",
  ),
  merged: lines(
    "export const BASE_DELAY_MS = 250;",
    "export const MAX_DELAY_MS = 5_000;",
    "export const MAX_ATTEMPTS = 5;",
    "",
    "export function delay(attempt: number) {",
    "  const jitter = Math.random() * BASE_DELAY_MS;",
    "  return Math.min(MAX_DELAY_MS, BASE_DELAY_MS * 2 ** attempt + jitter);",
    "}",
  ),
};
const billingClient = {
  base: lines(
    "import { delay, MAX_ATTEMPTS } from './backoff';",
    "",
    "export async function charge(id: string) {",
    "  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {",
    "    const response = await fetch(`https://billing.invalid/charge/${id}`);",
    "    if (response.ok) return response.json();",
    "    await delay(delay(attempt));",
    "  }",
    "  throw new Error('charge failed');",
    "}",
  ),
  ours: lines(
    "import { delay, MAX_ATTEMPTS } from './backoff';",
    "",
    "export async function charge(id: string) {",
    "  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {",
    "    const response = await fetch(`https://billing.invalid/charge/${id}`);",
    "    if (response.ok) return response.json();",
    "    if (response.status < 500) throw new Error(`charge refused: ${response.status}`);",
    "    await delay(delay(attempt));",
    "  }",
    "  throw new Error(`charge failed after ${MAX_ATTEMPTS} attempts`);",
    "}",
  ),
};

// --- The run -------------------------------------------------------------------------
await prepareOut();
const lab = await LabServer.start({ parent: LAB_PARENT });
let recording: BrowserContext | undefined;
let videoSource: string | undefined;
let videoEnd = 0;
let watcher: Promise<void> | undefined;
/** Stops the consent watcher, closes the recorded tab (writing the video) and rip4. */
async function shutdown() {
  watching = false;
  await watcher;
  await recording?.close().catch(() => {});
  recording = undefined;
  const current = run;
  run = undefined;
  if (current) {
    const code = await current.stop();
    if (code !== 0) log(`rip4 --web exited with ${code}`);
  }
}
interrupted = async () => {
  await shutdown();
  await lab.stop();
};
try {
  const seeded = await seed(lab);
  const main = lab.workspaceRoot("dev-main"),
    feature = lab.workspaceRoot("dev-feature");
  const stock = (args: string[], client = "dev-main", stdin?: string) =>
    lab.p4(args, {
      client,
      user: "dev",
      cwd: lab.workspaceRoot(client),
      ...(stdin ? { stdin } : {}),
    });
  const put = async (root: string, path: string, text: string) => {
    await mkdir(join(root, path, ".."), { recursive: true });
    await writeFile(join(root, path), text);
  };
  const newChange = async (description: string, client = "dev-main") =>
    String(
      /Change (\d+) created/.exec(
        (
          await stock(
            ["change", "-i"],
            client,
            `Change: new\n\nClient: ${client}\n\nUser: dev\n\nDescription:\n\t${description}\n`,
          )
        ).stdout,
      )![1],
    );

  // The greeter service: an initial submit, a second revision of format.ts, then
  // a 15-file pending change with edits, an add, a delete and a moved file.
  for (const [path, text] of Object.entries(base)) await put(main, path, text);
  await stock(["add", "-t", "text", ...Object.keys(base)]);
  await stock(["submit", "-d", "Greeter service: first version", `//dev-main/${G}/...`]);
  await stock(["edit", `${G}/src/format.ts`]);
  await put(main, `${G}/src/format.ts`, formatRev2);
  await stock(["submit", "-d", "Greeter: trim names before greeting", `${G}/src/format.ts`]);
  const greeter = await newChange(
    "Greeter: structured logging, request ids and retry backoff\n\t\n\tReplaces the legacy logger with JSON lines and threads a request id through the router.",
  );
  const edits = Object.keys(revised).filter(
    (path) => path in base && revised[path] !== null && path !== MOVED_FROM,
  );
  await stock(["edit", "-c", greeter, ...edits]);
  for (const path of edits) await put(main, path, revised[path]!);
  await put(main, `${G}/src/logger.ts`, revised[`${G}/src/logger.ts`]!);
  await stock(["add", "-c", greeter, "-t", "text", `${G}/src/logger.ts`]);
  await stock(["delete", "-c", greeter, `${G}/src/legacy-log.ts`]);
  await stock(["edit", "-c", greeter, MOVED_FROM]);
  await stock(["move", "-c", greeter, MOVED_FROM, MOVED_TO]);
  await put(main, MOVED_TO, movedText);
  log(`fixture: change ${greeter} has ${edits.length + 3} files`);

  // Another user's shelf to filter for.
  await lab.p4(["shelve", "-c", String(seeded.alicePending)], {
    client: "alice-main",
    user: "alice",
    cwd: lab.workspaceRoot("alice-main"),
  });

  // The billing change that will be refused as out of date: a newer revision of
  // backoff.ts is submitted from dev-feature after dev-main opened it.
  await put(main, `${B}/backoff.ts`, backoff.base);
  await put(main, `${B}/client.ts`, billingClient.base);
  await stock(["add", "-t", "text", `${B}/backoff.ts`, `${B}/client.ts`]);
  await stock(["submit", "-d", "Billing: retry charges", `//dev-main/${B}/...`]);
  await stock(["sync", `//depot/${B}/backoff.ts`], "dev-feature");
  await stock(["edit", `//depot/${B}/backoff.ts`], "dev-feature");
  await put(feature, `${B}/backoff.ts`, backoff.theirs);
  const billing = await newChange("Billing: jittered backoff and fail fast on 4xx");
  await stock(["edit", "-c", billing, `${B}/backoff.ts`, `${B}/client.ts`]);
  await put(main, `${B}/backoff.ts`, backoff.ours);
  await put(main, `${B}/client.ts`, billingClient.ours);
  await stock(
    ["submit", "-d", "Billing: allow five attempts", `//depot/${B}/backoff.ts`],
    "dev-feature",
  );

  // Untracked files for the reconcile scan.
  await put(main, "notes/todo.md", lines("# To do", "", "- Document the log format."));
  await put(main, "notes/ideas.md", lines("# Ideas", "", "- Rate limit greetings per name."));

  // A password for dev, so signing out and in again is real; the lab's ticket
  // file (LabServer.env) holds the ticket for the app and for stock p4.
  await stock(["passwd"], "dev-main", `${LAB_PASSWORD}\n${LAB_PASSWORD}\n`);
  await stock(["login"], "dev-main", `${LAB_PASSWORD}\n`);

  // An external merge tool stand-in (P4MERGE): base theirs yours result.
  const mergedFile = join(lab.base, "merged-backoff.ts"),
    merger = join(lab.base, "walkthrough-merge");
  await writeFile(mergedFile, backoff.merged);
  await writeFile(merger, `#!/bin/sh\nsleep 1\ncp '${mergedFile}' "$4"\n`, { mode: 0o755 });
  const docsRoot = lab.workspaceRoot("dev-docs");
  await mkdir(docsRoot, { recursive: true });

  const profiles = join(lab.base, "walkthrough profiles");
  await new ProfileStore(join(profiles, "connections.json")).save({
    name: "Lab review (alice)",
    port: lab.p4port,
    user: "alice",
    client: "alice-main",
  });

  log("starting rip4 --web");
  run = await WebRun.start({
    env: { ...lab.env({ client: "dev-main" }), RIP4_CONFIG_DIR: profiles, P4MERGE: merger },
    base: lab.base,
    colorScheme: "light",
    // The recorded tab answers its own consents (below); the harness's tab asks none.
  });
  // The recorded tab: its own context, for the video at 1440x900. The harness's
  // tab stays open beside it; the run's cookie is copied over.
  const videoDir = join(OUT, "video");
  recording = await run.browser.newContext({
    recordVideo: { dir: videoDir, size: { width: WIDTH, height: HEIGHT } },
    viewport: { width: WIDTH, height: HEIGHT },
    colorScheme: "light",
  });
  await recording.addCookies(await run.context.cookies());
  page = await recording.newPage();
  videoZero = Date.now();
  const video = page.video();
  const hello = Promise.withResolvers<string>();
  tabId = hello.promise;
  page.on("websocket", (socket) =>
    socket.on("framereceived", ({ payload }) => {
      if (typeof payload !== "string") return;
      const push = JSON.parse(payload) as Push;
      if (push.type === "hello") hello.resolve(push.tab);
    }),
  );
  page.on("pageerror", (error) => log(`page error: ${error.message}`));
  // Consents answered as the user would, with the checks the old dialog stubs made.
  watcher = answerConsents(
    (shown) => {
      if (shown.kind === "local-root") return shown.detail.includes(lab.base + "/ws/");
      if (shown.kind === "merge" || shown.kind === "write") return true;
      return undefined;
    },
    (kind) => (kind === "workspace-root" ? docsRoot : undefined),
  );
  await page.goto(`${run.origin}/`);
  await page.waitForLoadState("domcontentloaded");
  await page.getByRole("button", { name: "Add connection" }).waitFor(wait);
  await cursor();
  await beat(1500);

  // 1. Connections ---------------------------------------------------------------
  begin("Connections");
  const form = (name: string) => page.getByRole("form", { name });
  await step("list", async () => {
    await page.getByRole("button", { name: /^Current Perforce settings|^P4CONFIG/ }).waitFor(wait);
    await shot("Saved connections with their sign-in status, and the discovered environment row");
  });
  await step("add", async () => {
    await click(page.getByRole("button", { name: "Add connection" }));
    const add = form("New connection");
    await type(add.getByLabel("Name"), "Lab server");
    await type(add.getByLabel("Server"), lab.p4port);
    await type(add.getByLabel("User"), "dev");
    await type(add.getByLabel("Workspace (optional)"), "dev-main");
    await shot("Add a connection: name, server, user and workspace");
    await click(add.getByRole("button", { name: "Save connection" }));
    await page.getByRole("button", { name: /^Lab server/ }).waitFor(wait);
    await beat();
  });
  await step("edit charset", async () => {
    await click(page.getByRole("button", { name: "Edit Lab server" }));
    const edit = form("Edit connection");
    await type(edit.getByLabel("Charset (optional)"), "none");
    await shot("Edit the connection: set its charset");
    await click(edit.getByRole("button", { name: "Save changes" }));
    await edit.waitFor({ state: "hidden", ...wait });
    await beat();
  });
  await step("discovered row", async () => {
    await point(page.getByRole("button", { name: /^Current Perforce settings|^P4CONFIG/ }));
    await shot("The discovered row: the current Perforce environment, listed after saved ones");
  });
  await step("connect", async () => {
    await click(page.getByRole("button", { name: /^Lab server/ }));
    await page.getByLabel("Active workspace").getByText("dev-main", { exact: true }).waitFor(wait);
    await settle((s) => s.connected && s.session === "signed-in", "connected");
    await page.getByText("now with shouting", { exact: false }).first().waitFor(wait);
    await beat(1400);
    await shot("Connected: the workbench opens on workspace dev-main");
  });

  // 2. Main frame -------------------------------------------------------------------
  begin("Main frame");
  await step("sidebar", async () => {
    await point(page.getByRole("region", { name: "Workspaces" }));
    await point(page.getByRole("region", { name: "Changes", exact: true }));
    await shot("Workspaces and pending changelists in the sidebar");
  });
  await step("header", async () => {
    await point(page.getByLabel("Signed in as"));
    await shot(
      `The header names the signed-in user and the transport (${(await state()).transport})`,
    );
  });
  await step("palette", async () => {
    await press("Control+p");
    const palette = page.getByRole("dialog", { name: "Command palette" });
    await palette.waitFor(wait);
    await beat(600);
    await palette
      .getByLabel("Command", { exact: true })
      .pressSequentially("refresh", { delay: 90 });
    await beat();
    await shot("Command palette: type to filter commands");
    const before = (await state()).activities.length;
    await palette.getByLabel("Command", { exact: true }).press("Enter");
    await palette.waitFor({ state: "hidden", ...wait });
    await settle(
      (s) =>
        s.activities.length >= before &&
        s.activities.some((a) => a.label === "Refresh workspace" && a.phase === "finished"),
      "palette refresh",
    );
    await beat();
    await shot("The palette ran Refresh workspace; the activity bar reports it");
  });
  await step("help", async () => {
    await press("?");
    const help = page.getByRole("dialog", { name: "Help and key bindings" });
    await help.waitFor(wait);
    await beat(1500);
    await shot("Help: every command with its keys");
    await click(help.getByRole("button", { name: "Close" }));
    await help.waitFor({ state: "hidden", ...wait });
  });
  const theme = () => page.evaluate(() => document.documentElement.dataset.theme ?? "");
  const themeTo = async (want: "dark" | "light") => {
    for (let i = 0; i < 3 && (await theme()) !== want; i++) {
      await click(page.getByRole("button", { name: "Toggle theme" }));
      await beat(700);
    }
    assert.equal(await theme(), want);
  };
  await step("theme dark", async () => {
    await themeTo("dark");
    await beat();
    await shot("Theme toggle: dark");
  });
  await step("theme light", async () => {
    await themeTo("light");
    await beat();
    await shot("Theme toggle: light");
  });

  // 3. Review ------------------------------------------------------------------------
  begin("Review");
  const current = () => stream().evaluate((el) => el.getAttribute("data-current-file") ?? "");
  const search = async (text: string) => {
    const box = page.getByRole("searchbox", { name: "Search review diffs" });
    if (!(await box.isVisible()))
      await click(stream().getByRole("button", { name: "Search diffs" }));
    await type(box, text);
    await box.press("Enter");
    await page
      .getByRole("status")
      .getByText(/^Match in /)
      .waitFor(wait);
    await beat(1400);
  };
  /** Selects a file in the tree (its rows are `treeitem`s named by path); the stream brings it to the top. */
  const openFile = async (name: string) => {
    if ((await current()).endsWith("/" + name)) return;
    await click(
      page
        .getByRole("region", { name: "Changed files" })
        .getByRole("treeitem", { name: new RegExp(`(^|/)${name.replace(".", "\\.")}$`) })
        .first(),
    );
    await poll(current, (v) => v.endsWith("/" + name), `${name} at the top`);
    await beat();
  };
  await step("stream", async () => {
    await tools(false);
    await click(
      page
        .getByRole("region", { name: "Changes", exact: true })
        .getByRole("button", { name: /Greeter: structured logging/ }),
    );
    await stream().getByText("requestId", { exact: false }).first().waitFor(wait);
    await beat(1500);
    await shot("A 15-file pending change reviewed as one stream of diffs");
  });
  await step("tree", async () => {
    await point(page.getByRole("region", { name: "Changed files" }));
    await beat();
    await shot("The file tree: every changed file with its added and removed line counts");
  });
  await step("next hunk and file", async () => {
    await press("n");
    await press("n");
    await press("]");
    await press("]");
    await poll(current, (v) => v !== "", "current file");
    await beat();
    await shot(
      `n moves hunk by hunk, ] to the next file (now ${(await current()).replace(/^.*\//, "")})`,
    );
  });
  await step("search", async () => {
    await search("GREETER_LOG_LEVEL");
    await shot("Search across every file's diff: the match is found and scrolled into view");
  });
  await step("context", async () => {
    await search("process.env.GREETER_RETRIES");
    const more = stream().getByRole("button", { name: "More context" });
    await click(more);
    await settle((s) => s.review?.context === 6, "context 6");
    await click(more);
    await settle((s) => s.review?.context === 12, "context 12");
    await beat();
    await shot("More context: the hunk widens from 3 to 12 lines around each change");
    for (let i = 0; i < 3; i++) {
      await click(more);
      await beat(400);
    }
    await settle((s) => s.review?.context === 3, "context back to 3");
  });
  await step("ignore whitespace", async () => {
    await openFile("config.ts");
    await poll(
      () => stream().evaluate((el) => el.getAttribute("data-current-hunks") ?? ""),
      (v) => v === "2",
      "config.ts has two hunks",
    );
    await shot("config.ts: a real change and a re-indent-only hunk");
    await click(stream().getByRole("button", { name: "Ignore whitespace" }));
    await settle((s) => s.review?.ignore === true, "ignore whitespace");
    await poll(
      () => stream().evaluate((el) => el.getAttribute("data-current-hunks") ?? ""),
      (v) => v === "1",
      "whitespace hunk hidden",
    );
    await beat(1300);
    await shot("Ignore whitespace: the re-indent-only hunk drops out");
    await click(stream().getByRole("button", { name: "Ignore whitespace" }));
    await settle((s) => s.review?.ignore === false, "whitespace back");
  });
  await step("split view", async () => {
    await openFile("format.ts");
    await click(page.getByRole("button", { name: "Split view" }));
    await beat(1500);
    await shot("Split view: old and new side by side");
    await click(page.getByRole("button", { name: "Unified view" }));
    await beat();
    await shot("Unified view");
  });
  await step("mark reviewed", async () => {
    await click(stream().getByRole("button", { name: "Mark reviewed" }));
    await page.getByLabel("Reviewed files").waitFor(wait);
    await beat();
    await shot("Mark a file reviewed: the tree and the file header show the mark");
  });
  await step("compare revisions", async () => {
    await openFile("format.ts");
    await click(stream().getByRole("button", { name: "Compare revisions" }));
    const versions = page.getByRole("dialog", { name: "Compare depot revisions" });
    await versions
      .getByText(/format\.ts/)
      .first()
      .waitFor(wait);
    await beat(1300);
    await shot("Compare revisions: pick two depot revisions of the current file");
    await click(versions.getByRole("button", { name: "Cancel" }));
    await versions.waitFor({ state: "hidden", ...wait });
  });

  // 4. Notes ---------------------------------------------------------------------------
  begin("Notes");
  const ledger = () => page.getByRole("complementary", { name: "Local review notes" });
  await step("add a line note", async () => {
    await openFile("format.ts");
    await click(page.getByRole("button", { name: "Review notes", exact: true }));
    await click(ledger().getByRole("button", { name: "Add note", exact: true }));
    await choose(ledger().getByLabel("Kind"), "suggestion");
    await choose(ledger().getByLabel("Scope"), "line");
    await choose(ledger().getByLabel("Side"), "new");
    await type(ledger().getByLabel("Start"), String(NOTE_LINE));
    await type(ledger().getByLabel("End"), String(NOTE_LINE));
    await type(
      ledger().getByLabel("Note text"),
      "Should a blank name be a 400 instead of greeting a stranger?",
    );
    await shot("Add a local note on line 5 of format.ts");
    await click(ledger().getByRole("button", { name: "Save note", exact: true }));
    await ledger()
      .getByText(/blank name be a 400/)
      .waitFor(wait);
    await beat();
  });
  await step("notes panel", async () => {
    await page
      .getByTestId("inline-note")
      .getByText(/blank name/)
      .waitFor(wait);
    await beat(1200);
    await shot("The notes panel lists the note; the diff shows it inline on its line");
    await click(page.getByRole("button", { name: "Hide notes", exact: true }));
  });

  // 5. Changelists tab -----------------------------------------------------------------
  begin("Changelists");
  const pending = new RegExp(`^${seeded.pending} · WIP: shout the greeting`);
  await step("list", async () => {
    await tab("Changes");
    await inPanel(pending).waitFor(wait);
    await shot("Changes tab: the workspace's pending changelists");
  });
  await step("description", async () => {
    await click(inPanel(pending));
    await poll(
      () => panel().getByLabel("Changelist description").inputValue(),
      (v) => v === "WIP: shout the greeting",
      "description prefill",
    );
    await panel()
      .getByRole("checkbox", { name: /shout\.ts/ })
      .waitFor(wait);
    await beat();
    await shot("Selecting a changelist lists its files and prefills its description");
  });
  await step("shelf filter", async () => {
    await choose(panel().getByLabel("Changelists"), "shared");
    await type(panel().getByLabel("Shelf filter (user and/or //depot/path)"), "alice");
    await click(inPanel("Apply shelf filter"));
    await inPanel(new RegExp(`^${seeded.alicePending} · Rename main to run`)).waitFor(wait);
    await beat();
    await shot("Shared shelves filtered by user: alice's shelf");
    await choose(panel().getByLabel("Changelists"), "workspace");
  });
  await step("type change preview", async () => {
    await click(inPanel(pending));
    await check(panel().getByRole("checkbox", { name: /shout\.ts/ }));
    await type(panel().getByLabel("New file type"), "text+k");
    await click(inPanel("Preview type change"));
    await planDialog().waitFor(wait);
    await beat(1300);
    await shot("File type change: the plan dialog previews exactly what will run");
    await cancelPlan();
  });
  await step("whole-change shelve", async () => {
    await click(inPanel(pending));
    await poll(
      () =>
        panel()
          .getByRole("checkbox", { name: /shout\.ts/ })
          .isChecked(),
      (v) => !v,
      "no file ticked",
    );
    await click(inPanel("Preview shelve"));
    await planDialog()
      .getByText(/items in this preview/)
      .waitFor(wait);
    await beat(1200);
    await shot("Shelve the whole changelist: no file ticked, every file in the preview");
    await apply(/shelve · \d+: Completed/);
    await result().waitFor(wait);
    await point(result());
    await shot("The result report lists each shelved file");
  });

  // 6. Files tab ------------------------------------------------------------------------
  begin("Files");
  await step("browse", async () => {
    await tab("Files");
    await inPanel(/^services/).waitFor(wait);
    await beat();
    await shot("Files tab: browse the workspace from its root");
  });
  const fileView = async (view: "workspace" | "depot") => {
    const select = panel().getByLabel("File view");
    if ((await select.inputValue()) !== view) {
      await choose(select, view);
      await settled();
    }
  };
  await step("name filter", async () => {
    const filter = panel().getByLabel("Filter names");
    const before = (await state()).toolRevision;
    await type(filter, "ser");
    await inPanel(/^src/).waitFor({ state: "detached", ...wait });
    await inPanel(/^services/).waitFor(wait);
    await beat(900);
    assert.equal(await filter.inputValue(), "ser");
    assert.equal((await state()).toolRevision, before);
    await shot("Filter names in the current folder: typing ser leaves services");
    await filter.fill("");
    await inPanel(/^src/).waitFor(wait);
    await beat(600);
  });
  await step("check out", async () => {
    await fileView("workspace");
    await click(inPanel(/^src/));
    await click(inPanel("Open selected folder"));
    await click(inPanel(/^app\.ts/));
    await click(inPanel("Preview file edit"));
    await planDialog().waitFor(wait);
    await beat(1200);
    await shot("Check out src/app.ts: the plan dialog shows the edit before it runs");
    await apply(/File edit: Completed/);
    await result().waitFor(wait);
    await point(result());
    await shot("Checked out: the result report");
  });
  await step("move to folder", async () => {
    await click(inPanel("Root folder"));
    await click(inPanel(/^assets/));
    await click(inPanel("Open selected folder"));
    await click(inPanel(/^logo\.bin/));
    await click(inPanel("Use as move source"));
    await click(inPanel("Root folder"));
    await click(inPanel(/^src/));
    await click(inPanel("Open selected folder"));
    await inPanel(/^app\.ts/).waitFor(wait);
    await type(panel().getByLabel("New basename"), "logo.bin");
    await click(inPanel("Preview move into this folder"));
    await planDialog().getByText("//depot/src/logo.bin", { exact: true }).waitFor(wait);
    await beat(1200);
    await shot("Move assets/logo.bin into the browsed src folder: no path typed");
    await apply(/File move: Completed/);
  });
  await step("folder scan", async () => {
    await click(inPanel("Root folder"));
    // Let the folder listing land before scanning; a reply that arrives after the
    // scan has moved the workspace on shows as a "Workspace changed" error.
    await inPanel(/^notes/).waitFor(wait);
    await settled();
    await beat();
    await click(inPanel("Scan for reconcile"));
    const todo = panel().getByRole("checkbox", { name: /todo\.md/ });
    await point(todo);
    await beat();
    await shot("Scan for reconcile: local files Perforce does not know about yet");
    await check(todo);
    await check(panel().getByRole("checkbox", { name: /ideas\.md/ }));
    await click(inPanel("Preview selected scan changes"));
    await apply(/Reconcile workspace files: Completed/i);
    await point(result());
    await shot("The scanned files are opened for add");
  });

  // 7. Workspace tab ---------------------------------------------------------------------
  begin("Workspace");
  await step("behind head", async () => {
    await workspace("dev-feature");
    await tab("Workspace");
    await panel()
      .getByText(/^Behind head: /)
      .waitFor(wait);
    await point(panel().getByText(/^Behind head: /));
    await shot("Workspace tab on dev-feature: the header estimates how far it is behind head");
  });
  await step("sync preview", async () => {
    const to = String(seeded.submitted[1]);
    await type(panel().getByLabel("Sync to changelist (blank for head)"), to);
    await click(inPanel("Preview sync"));
    await planDialog()
      .getByText(new RegExp(`Exact scope at change ${to}$`))
      .waitFor(wait);
    await beat(1200);
    await shot(`Sync preview to change ${to}`);
    await apply(/Sync preview: (Updated|Some actions)/);
    await result().waitFor(wait);
    await point(result());
    await shot("The sync report lists each file and revision");
  });
  await step("template form", async () => {
    await click(inPanel("New workspace"));
    await type(panel().getByLabel("Workspace name"), "dev-docs");
    await type(panel().getByLabel("Template workspace (optional)"), "dev-main");
    await click(inPanel("Load template"));
    await poll(
      () => panel().getByLabel("View mappings").inputValue(),
      (v) => v.includes("//dev-docs/"),
      "template view",
    );
    await click(inPanel("Choose workspace folder"));
    // The folder is picked in the page's path browser (answered by the watcher).
    await panel()
      .getByText(/\/ws\/dev-docs$/)
      .waitFor(wait);
    await page.locator("[data-pick]").waitFor({ state: "detached", ...wait });
    await beat(900);
    // The label's accessible name includes the textarea's text, so match its start.
    await type(panel().getByRole("textbox", { name: /^Description/ }), "Docs-only workspace");
    await shot("New workspace from a template: the form comes from dev-main");
    await click(inPanel("Preview workspace creation"));
    await planDialog().waitFor(wait);
    await beat(1300);
    await shot("Workspace creation preview (cancelled; nothing is created)");
    await cancelPlan();
  });
  await step("back to dev-main", async () => {
    await workspace("dev-main");
  });

  // 8. Submit -----------------------------------------------------------------------------
  begin("Submit");
  const billingRow = new RegExp(`^${billing} · Billing: jittered backoff`);
  const submitView = () => panel().getByRole("region", { name: "Submit changelist" });
  const resultView = () => panel().getByRole("region", { name: "Submit result" });
  const resolveView = () => panel().getByRole("region", { name: "Resolve files" });
  /** Preview, the required final review, then the confirmation. */
  const send = async (label: RegExp, show: boolean) => {
    await click(inPanel("Preview submit"));
    await planDialog().waitFor(wait);
    await beat(1100);
    if (show) await shot("Submit preview: the final review is required before applying");
    await click(planDialog().getByRole("button", { name: "Open final review" }));
    await inPanel("Return to submit confirmation").waitFor(wait);
    await beat(1500);
    if (show) await shot("Final review: the exact files about to be submitted");
    await click(inPanel("Return to submit confirmation"));
    await check(planDialog().getByRole("checkbox", { name: "Review complete" }));
    await apply(label);
  };
  let refused = false;
  await step("inventory", async () => {
    await tab("Changes");
    await click(inPanel(billingRow));
    await click(inPanel("Submit changelist"));
    await submitView().getByText("2 of 2 files selected").waitFor(wait);
    await beat();
    await shot("Submit inventory: files, description, submit policy");
  });
  await step("out-of-date refusal", async () => {
    await send(new RegExp(`Submit changelist: pending change ${billing} · out-of-date`), true);
    await resultView()
      .getByRole("heading", { name: `Change ${billing} is still pending` })
      .waitFor(wait);
    refused = true;
    await beat(1300);
    await shot("Refused: backoff.ts is out of date; the change stays pending, with advice");
  });
  await step("sync then resolve", async () => {
    assert.ok(refused, "no refusal to recover from");
    await click(
      resultView().getByRole("button", { name: "Sync these files, then preview resolves" }),
    );
    await planDialog().waitFor(wait);
    await beat();
    await apply(/Sync files needing resolve: 1 file to resolve/);
    await resolveView()
      .getByText(/1 pending resolves/)
      .waitFor(wait);
    await beat();
    await shot("Sync these files, then resolve: backoff.ts needs a resolve");
  });
  await step("three-way merge", async () => {
    await choose(resolveView().getByLabel("Resolve mode"), "manual");
    await click(inPanel("Preview resolve"));
    await planDialog().waitFor(wait);
    await beat();
    const before = (await state()).toolRevision;
    await click(planDialog().getByRole("button", { name: "Apply preview" }));
    const merge = page.getByRole("dialog", { name: "Three-way merge view" });
    await merge.waitFor(wait);
    const sides = merge.getByRole("navigation", { name: "Merge sides" });
    await beat(1300);
    await shot("Three-way merge view: base to yours, before the merge tool runs");
    await click(sides.getByRole("button", { name: "base → theirs (their edits)" }));
    await beat(1000);
    await shot("Their edits: dev-feature raised MAX_ATTEMPTS to 5");
    await click(sides.getByRole("button", { name: "yours → result (what the merge changes)" }));
    await beat(1000);
    await click(merge.getByRole("button", { name: "Continue to merge tool" }));
    await poll(
      state,
      (s) => s.toolRevision !== before && /manual resolve: Resolve finished/.test(s.toolNotice),
      "manual resolve",
    );
    await planDialog().waitFor({ state: "hidden", ...wait });
    await beat();
    await shot("The merge tool's result was accepted; nothing left to resolve");
  });
  await step("retry", async () => {
    await click(inPanel("Back to submit result"));
    await click(resultView().getByRole("button", { name: "Retry submit" }));
    await submitView().getByText("2 of 2 files selected").waitFor(wait);
    await beat();
    await send(/Submit changelist: submitted change/, false);
    await resultView()
      .getByRole("heading", { name: /^Submitted change \d+$/ })
      .waitFor(wait);
    await beat(1300);
    await settled();
    await point(resultView());
    const done = (await state()).toolNotice.replace(/^Submit changelist: /, "");
    await shot(`Retry: ${done}`);
  });

  // 9. History ------------------------------------------------------------------------------
  begin("History");
  await step("search by user", async () => {
    await tab("History");
    await type(panel().getByLabel("User"), "alice");
    await click(inPanel("Search history"));
    await inPanel(new RegExp(`^${seeded.submitted[1]} · Import greet`)).waitFor(wait);
    await beat();
    await shot("History search filtered by user alice");
  });
  await step("open change", async () => {
    await click(inPanel(new RegExp(`^${seeded.submitted[1]} · Import greet`)));
    await stream().getByText("import { greet }", { exact: false }).first().waitFor(wait);
    await beat(1500);
    await shot(`Submitted change ${seeded.submitted[1]} opened for review`);
  });

  // 10. Connections again ---------------------------------------------------------------------
  begin("Sign out and in");
  const actions = () => page.getByRole("toolbar", { name: "Lab server actions" });
  await step("connections view", async () => {
    await tools(false);
    await click(page.getByRole("button", { name: "Connections", exact: true }));
    await actions().getByText("Signed in").waitFor(wait);
    await beat();
    await shot("Connections over the open session: Lab server is signed in");
  });
  await step("sign out", async () => {
    await click(actions().getByRole("button", { name: "Sign out" }));
    await settle((s) => s.session === "signed-out", "signed out");
    await actions().getByText("Signed out").waitFor(wait);
    await beat();
    await shot("Signed out: the ticket is gone");
  });
  await step("sign in", async () => {
    await click(actions().getByRole("button", { name: "Sign in", exact: true }));
    await page.getByText("Enter password:", { exact: true }).waitFor(wait);
    await type(page.getByLabel("Answer"), LAB_PASSWORD);
    await shot("Sign in: the server's password prompt, answered in the page");
    await click(page.getByRole("button", { name: "Continue", exact: true }));
    await settle((s) => s.connected && s.session === "signed-in", "signed in");
    // Signing in returns to the workbench; the connections view shows the status.
    await page.getByLabel("Active workspace").getByText("dev-main", { exact: true }).waitFor(wait);
    await beat();
    await click(page.getByRole("button", { name: "Connections", exact: true }));
    await actions().getByText("Signed in").waitFor(wait);
    await beat();
    await shot("Signed in again with the password; the session is back");
    await click(page.getByRole("button", { name: "Back to workspace" }));
    await page.getByLabel("Active workspace").getByText("dev-main", { exact: true }).waitFor(wait);
    await beat(1800);
  });

  videoEnd = Date.now() - videoZero;

  // Layout check, outside the story and the clips: the review with the tool panel
  // open, at 1440x900 and 1280x800 (`layout-*.png`).
  section = "Layout";
  await step("layout", async () => {
    await click(
      page
        .getByRole("region", { name: "Changes", exact: true })
        .getByRole("button", { name: /Greeter: structured logging/ }),
    );
    await stream().getByText("requestId", { exact: false }).first().waitFor(wait);
    await tab("Changes");
    for (const [width, height] of [
      [1440, 900],
      [1280, 800],
    ] as const) {
      await page.setViewportSize({ width, height });
      await beat(1500);
      const tree = await page.getByRole("region", { name: "Changed files" }).boundingBox();
      log(`layout ${width}x${height}: changed-files tree ${Math.round(tree?.width ?? 0)} px wide`);
      await page.screenshot({ path: join(OUT, `layout-${width}x${height}-tools.png`) });
    }
  });
  const unanswered = consents.filter(
    (shown) => !["local-root", "merge", "write"].includes(shown.kind),
  );
  if (unanswered.length)
    log(`consents left unanswered: ${unanswered.map((c) => c.kind).join(", ")}`);
  await shutdown();
  videoSource = (await video?.path()) ?? undefined;
} finally {
  await shutdown().catch((error: Error) => log(`shutdown: ${error.message}`));
  await lab.stop();
}

// --- The video: .webm from Playwright, .mp4 when ffmpeg is on PATH ---------------------
let videoNote = "no video was recorded";
if (videoSource) {
  const webm = join(OUT, "walkthrough.webm");
  await copyFile(videoSource, webm);
  await rm(join(OUT, "video"), { recursive: true, force: true });
  videoNote = `video: ${webm}`;
  const whichFfmpeg = spawnSync(process.platform === "win32" ? "where" : "which", ["ffmpeg"], {
    encoding: "utf8",
  });
  const ffmpeg =
    whichFfmpeg.status === 0 ? whichFfmpeg.stdout.trim().split(/\r?\n/)[0] || null : null;
  if (ffmpeg) {
    const mp4 = join(OUT, "walkthrough.mp4");
    const encode = spawnSync(
      ffmpeg,
      [
        "-y",
        "-loglevel",
        "error",
        "-i",
        webm,
        "-c:v",
        "libx264",
        "-pix_fmt",
        "yuv420p",
        "-movflags",
        "+faststart",
        "-crf",
        "20",
        mp4,
      ],
      { encoding: "utf8" },
    );
    videoNote =
      encode.status === 0
        ? `video: ${mp4} (and ${webm})`
        : `${videoNote}; ffmpeg failed: ${encode.stderr.trim()}`;
  } else videoNote += " (ffmpeg is not on PATH, so it was not converted to .mp4)";
  await cutClips(webm, ffmpeg);
  await writeSteps();
}

/** Playwright's own ffmpeg (a minimal build: webm, VP8/VP9, trim), found in its cache. */
async function bundledFfmpeg() {
  const cache =
    process.env.PLAYWRIGHT_BROWSERS_PATH ??
    (process.platform === "darwin"
      ? join(homedir(), "Library/Caches/ms-playwright")
      : join(homedir(), ".cache/ms-playwright"));
  const name = process.platform === "darwin" ? "ffmpeg-mac" : "ffmpeg-linux";
  for (const dir of (await readdir(cache).catch(() => [] as string[])).sort().reverse())
    if (dir.startsWith("ffmpeg-") && (await stat(join(cache, dir, name)).catch(() => undefined)))
      return join(cache, dir, name);
  return undefined;
}
/** The duration ffmpeg reads from a clip's header, in seconds. */
function duration(ffmpeg: string, file: string) {
  const probe = spawnSync(ffmpeg, ["-hide_banner", "-i", file], { encoding: "utf8" }).stderr;
  const [, h, m, sec] = /Duration: (\d+):(\d+):([\d.]+)/.exec(probe) ?? [];
  return h === undefined ? 0 : Number(h) * 3600 + Number(m) * 60 + Number(sec);
}
/**
 * One clip per section, cut from the whole recording: a stream copy first (fast;
 * it starts at the keyframe before the section), re-encoded at a bitrate that fits
 * `CLIP_LIMIT` when the copy is too large. An `.mp4` beside each when ffmpeg is on PATH.
 */
async function cutClips(webm: string, systemFfmpeg: string | null) {
  const ffmpeg = await bundledFfmpeg();
  if (!ffmpeg) return log("no bundled ffmpeg found; no section clips");
  for (const [i, part] of sections.entries()) {
    const from = Math.max(0, part.at - 300) / 1000;
    const to = (sections[i + 1]?.at ?? videoEnd) / 1000;
    const file = `section-${String(i + 1).padStart(2, "0")}-${slug(part.title)}.webm`;
    const out = join(OUT, file);
    const cut = (codec: string[]) =>
      spawnSync(
        ffmpeg,
        [
          "-y",
          "-loglevel",
          "error",
          "-ss",
          from.toFixed(2),
          "-i",
          webm,
          "-t",
          (to - from).toFixed(2),
          ...codec,
          "-an",
          out,
        ],
        { encoding: "utf8" },
      );
    let run = cut(["-c", "copy", "-avoid_negative_ts", "make_zero"]);
    // Over the limit: re-encode at constant quality (this VP9 build's realtime mode
    // does not hold a target bitrate for screen content), coarser until it fits.
    for (const crf of ["32", "40", "48"]) {
      if (run.status !== 0 || (await stat(out)).size < CLIP_LIMIT) break;
      log(`${file}: over the limit; re-encoding at CRF ${crf}`);
      run = cut([
        "-c:v",
        "libvpx-vp9",
        "-deadline",
        "realtime",
        "-cpu-used",
        "8",
        "-crf",
        crf,
        "-b:v",
        "0",
      ]);
    }
    if (run.status !== 0) {
      log(`${file}: ffmpeg failed: ${run.stderr.trim()}`);
      continue;
    }
    const bytes = (await stat(out)).size;
    clips.push({
      section: part.title,
      file,
      seconds: Number(duration(ffmpeg, out).toFixed(1)),
      bytes,
    });
    if (bytes >= CLIP_LIMIT) log(`warning: ${file} is ${bytes} bytes, over the limit`);
    if (systemFfmpeg)
      spawnSync(systemFfmpeg, [
        "-y",
        "-loglevel",
        "error",
        "-i",
        out,
        "-c:v",
        "libx264",
        "-pix_fmt",
        "yuv420p",
        "-movflags",
        "+faststart",
        "-crf",
        "23",
        out.replace(/\.webm$/, ".mp4"),
      ]);
  }
}
console.log(`\nWalkthrough: ${steps.length} screenshots and steps.json in ${OUT}`);
console.log(videoNote);
for (const clip of clips)
  console.log(
    `  ${clip.file}: ${clip.seconds} s, ${(clip.bytes / 1024 / 1024).toFixed(1)} MB (${clip.section})`,
  );
if (banners.length) {
  console.log(`Error banners seen: ${banners.length}`);
  for (const item of banners) console.log(`  ${item.section} / ${item.where}: ${item.text}`);
}
console.log(`Run time ${((Date.now() - started) / 1000).toFixed(0)} s`);
if (skipped.length) {
  console.log(`Skipped ${skipped.length} steps:`);
  for (const item of skipped) console.log(`  ${item.section} / ${item.step}: ${item.reason}`);
}
