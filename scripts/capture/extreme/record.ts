// Records the real rip4 terminal UI (apps/tui/src/main.ts in a PTY, native transport) working
// on the extreme p4d from serve.ts. The PTY's bytes are fed live to xterm.js in headless
// Chromium, whose page Playwright records. Keys go to the PTY as a terminal would send them.
//   vpx --conditions=source --disable-warning=ExperimentalWarning scripts/capture/extreme/record.ts <xterm package dir>
// xterm.js is a recording tool only and is not a dependency: `npm pack @xterm/xterm@5.5.0`, extract, pass `package/`.
import { execFile } from "node:child_process";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { spawnPty } from "@rip4/testkit";
import { chromium } from "playwright";
import { OUT as HERE, REPO, STATE } from "./paths.ts";

const state = JSON.parse(readFileSync(STATE, "utf8"));
const xtermDir = process.argv[2];
if (!xtermDir) throw new Error("pass the extracted @xterm/xterm package directory");
const OUT_DIR = join(REPO, ".lab/videos");
const OUT = join(OUT_DIR, "rip4-tui-extreme-real-p4d.mp4");
const COLS = 190;
const ROWS = 52;
const WIDTH = 1528;
const HEIGHT = 852;

const scratch = mkdtempSync(join(tmpdir(), "rip4-record-"));
mkdirSync(OUT_DIR, { recursive: true });

const browser = await chromium.launch({ headless: true });
const context = await browser.newContext({
  viewport: { width: WIDTH, height: HEIGHT },
  recordVideo: { dir: scratch, size: { width: WIDTH, height: HEIGHT } },
});
const page = await context.newPage();
const videoStart = performance.now();
await page.setContent(`<!doctype html><html><head><meta charset="utf-8">
<style>${readFileSync(join(xtermDir, "css/xterm.css"), "utf8")}
  html, body { margin: 0; background: #0a0a0a; overflow: hidden; }
  #bar { height: 64px; padding: 8px 16px; box-sizing: border-box; font: 13px -apple-system, "Helvetica Neue", sans-serif; color: #a1a1a1; display: flex; align-items: center; gap: 14px; border-bottom: 1px solid #262626; }
  #caption { color: #ededed; font-size: 15px; flex: 1; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  #key { font: 13px Menlo, monospace; color: #0a0a0a; background: #f5a623; padding: 3px 9px; border-radius: 4px; min-width: 20px; text-align: center; visibility: hidden; }
  #timing { font: 13px Menlo, monospace; color: #3ecf8e; min-width: 330px; text-align: right; white-space: nowrap; }
  #term { padding: 6px 12px; }
</style></head><body>
<div id="bar"><span id="caption"></span><span id="key"></span><span id="timing"></span></div>
<div id="term"></div>
<script>${readFileSync(join(xtermDir, "lib/xterm.js"), "utf8")}</script>
<script>
  const term = new Terminal({ cols: ${COLS}, rows: ${ROWS}, fontFamily: 'Menlo, "SF Mono", monospace', fontSize: 13, lineHeight: 1.0, cursorBlink: false, allowProposedApi: true, scrollback: 0,
    theme: { background: "#0a0a0a", foreground: "#ededed" } });
  term.open(document.getElementById("term"));
  term.onData((data) => window.toPty(data));
  window.feed = (b64) => term.write(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)));
  window.screenText = () => { const out = []; const buffer = term.buffer.active; for (let y = 0; y < term.rows; y++) out.push(buffer.getLine(buffer.viewportY + y)?.translateToString(true) ?? ""); return out.join("\\n"); };
  window.label = (id, text) => { const el = document.getElementById(id); el.textContent = text; if (id === "key") el.style.visibility = text ? "visible" : "hidden"; };
</script></body></html>`);

let pending = Promise.resolve();
let bytes = 0;
const pty = spawnPty([process.execPath, ...process.execArgv, join(REPO, "apps/tui/src/main.ts")], {
  cwd: state.cwd,
  env: {
    ...state.env,
    TERM: "xterm-256color",
    COLORTERM: "truecolor",
    RIP4_CONFIG_DIR: scratch,
    LANG: "en_US.UTF-8",
  },
  rows: ROWS,
  cols: COLS,
  onData: (chunk) => {
    bytes += chunk.length;
    const b64 = chunk.toString("base64");
    pending = pending
      .then(() =>
        page.evaluate((data) => (window as never as { feed(d: string): void }).feed(data), b64),
      )
      .catch(() => {});
  },
});
const launched = performance.now();
await page.exposeFunction("toPty", (data: string) => pty.write(data));

const KEY: Record<string, string> = {
  down: "\x1b[B",
  up: "\x1b[A",
  pagedown: "\x1b[6~",
  pageup: "\x1b[5~",
  home: "\x1b[H",
  end: "\x1b[F",
  enter: "\r",
  escape: "\x1b",
  "shift+down": "\x1b[1;2B",
  f6: "\x1b[17~",
};
const screen = async () => {
  await pending;
  return page.evaluate(() => (window as never as { screenText(): string }).screenText());
};
const label = (id: string, text: string) =>
  page.evaluate(
    ([i, t]) => (window as never as { label(a: string, b: string): void }).label(i!, t!),
    [id, text],
  );
const caption = (text: string) => label("caption", text);
const results: { name: string; ms: number }[] = [];
const log = (line: string) => {
  console.log(line);
  appendFileSync(join(HERE, "record.log"), line + "\n");
};
rmSync(join(HERE, "record.log"), { force: true });

async function until(
  name: string,
  done: (text: string) => boolean,
  begun = performance.now(),
  timeoutMs = 60_000,
) {
  for (;;) {
    const text = await screen();
    if (done(text)) break;
    if (performance.now() - begun > timeoutMs)
      throw new Error(`${name}: not on screen in ${timeoutMs} ms\n${text}`);
    await delay(4);
  }
  const ms = performance.now() - begun;
  results.push({ name, ms });
  log(`${name.padEnd(58)} ${ms.toFixed(0).padStart(6)} ms`);
  await label("timing", `${name}: ${ms.toFixed(0)} ms`);
  return ms;
}
/** Send keys; `show` is what the key badge reads. */
async function press(keys: string | string[], show?: string, gapMs = 0) {
  const list = [keys].flat();
  await label("key", show ?? list.join(" "));
  for (const key of list) {
    pty.write(KEY[key] ?? key);
    if (gapMs) await delay(gapMs);
  }
}
/** Hold a key down: `count` repeats at a terminal's typical repeat rate. */
async function hold(key: string, count: number, show: string, perSecond = 30) {
  await label("key", `${show} ×${count}`);
  const begun = performance.now();
  for (let i = 0; i < count; i++) {
    pty.write(KEY[key] ?? key);
    await delay(1000 / perSecond);
  }
  return performance.now() - begun;
}
const act = async (
  name: string,
  keys: string | string[],
  show: string,
  done: (text: string) => boolean,
  timeoutMs?: number,
) => {
  const begun = performance.now();
  await press(keys, show);
  return until(name, done, begun, timeoutMs);
};
const pause = (ms: number) => delay(ms);
const title = (text: string) => text.split("\n")[1] ?? "";

try {
  const c = state.counts;
  await caption(
    `rip4 on official p4d ${state.release} · ${c.files.toLocaleString()} files · ${c.pending.toLocaleString()} pending · ${c.shelved} shelved · ${c.submitted.toLocaleString()} submitted changelists`,
  );
  await until(
    "launch to queue of 4,604 changelists (incl. runtime start)",
    (text) => /Changes \(4,604\)/.test(text),
    launched,
  );
  await pause(1800);

  await caption(
    "Changes pane: 4,604 rows (dev's pending + every user's shelf). Each row opens its review.",
  );
  await press("2", "2");
  await hold("down", 90, "↓");
  await hold("pagedown", 40, "PgDn", 20);
  await act(
    "jump to last changelist (G) and show its review",
    "G",
    "G",
    (text) => /▸3 /.test(text) && /Change 3\b|WIP: shout/.test(text),
  );
  await pause(900);
  await act("jump to first changelist (g)", "g", "g", (text) => /▸default/.test(text));
  await pause(600);

  await caption("Filter 4,604 changelists, open one with 5,305 opened files");
  await press("/", "/");
  const typed = performance.now();
  await press("MEGA", "MEGA", 60);
  await until("filter 4,604 rows for 'MEGA'", (text) => /1 of 4,604/.test(text), typed);
  await pause(700);
  await act(
    "open the 5,305-file changelist (manifest + first file)",
    "enter",
    "Enter",
    (text) => /Files \(5305\)/.test(text) && /atlas\.bin/.test(title(text)),
  );
  await pause(1500);

  await caption("Files pane: 5,305 files; every row loads its diff from p4d");
  await press("3", "3");
  await hold("down", 120, "↓", 40);
  await hold("pagedown", 40, "PgDn", 20);
  await act("jump to last file (G)", "G", "G", (text) => /kernel_0199\.ts/.test(title(text)));
  await pause(500);
  await hold("up", 202, "↑", 70);
  await until(
    "diff of 50,000-line h1.ts (500 hunks) on screen",
    (text) => /huge\/h1\.ts/.test(title(text)) && /\+500 -500/.test(title(text)),
  );
  await pause(1200);

  await caption("Diff pane: 50,000-line file, 500 hunks: page, jump hunks, switch layout, search");
  await press("4", "4");
  await hold("pagedown", 40, "PgDn", 20);
  await hold("n", 60, "n (next hunk)", 30);
  await act("jump to end of diff (G)", "G", "G", (text) => /499\d\d /.test(text));
  await pause(500);
  await act("unified layout (v)", "v", "v", (text) => /\[UNIFIED\]/.test(title(text)));
  await hold("pageup", 30, "PgUp", 20);
  await act("split layout (v)", "v", "v", (text) => /\[SPLIT\]/.test(title(text)));
  await press("v", "v");
  await press("home", "Home");
  await pause(400);
  await press("/", "/");
  const searched = performance.now();
  await press("rev 2", "rev 2", 50);
  await press("enter", "Enter");
  await until("search 'rev 2' across 500 hunks", (text) => /Match 1\/500/.test(text), searched);
  await hold("f6", 25, "F6 (next match)", 15);
  await press("escape", "Esc");
  await pause(500);

  await press("home", "Home");
  await pause(300);
  await caption("Semantic view (M): hunks grouped by enclosing symbol");
  await act("semantic view of a 4,000-line patch (M)", "M", "M", (text) =>
    /SEMANTIC\]/.test(title(text)),
  );
  await pause(1000);
  await hold("pagedown", 20, "PgDn", 12);
  await press("M", "M");
  await pause(400);

  await caption(
    "200,000-line file (4.5 MB): refused inline by the review engine instead of freezing",
  );
  await act(
    "200,000-line file answers at once",
    "[",
    "[",
    (text) => /giant\.ts/.test(title(text)) && /Large file, no inline diff/.test(text),
  );
  await pause(2200);
  await caption(
    "Known issue: changing file drops keyboard focus to the Workspaces pane; 4 returns to the diff",
  );
  await act(
    "next file (]) back to h1.ts",
    "]",
    "]",
    (text) => /huge\/h1\.ts/.test(title(text)) && /\+500 -500/.test(title(text)),
  );
  await pause(1500);
  await press("4", "4");
  await hold("pagedown", 15, "PgDn", 15);
  await pause(500);

  await caption(
    "Submitted history: select the latest 100 changelists and open one combined @from,@to review",
  );
  await act(
    "submitted history dialog (h)",
    "h",
    "h",
    (text) => /Submitted history/.test(text) && /integration step/.test(text),
  );
  await pause(900);
  await hold("shift+down", 99, "Shift+↓", 45);
  await until("range of 100 changelists selected", (text) => /RANGE 100 CLs/.test(text));
  await pause(900);
  await act("combined review of 100 changelists (803 files)", "enter", "Enter", (text) =>
    /Files \(803\)/.test(text),
  );
  await pause(1200);
  await press("3", "3");
  await hold("down", 60, "↓", 30);
  await pause(800);

  await caption("Watch mode (W): an external save to an opened file reloads the pending diff");
  await press("2", "2");
  await press("escape", "Esc");
  await pause(400);
  await press("/", "/");
  await press("MEGA", "MEGA", 40);
  await pause(300);
  await act("reopen the 5,305-file changelist", "enter", "Enter", (text) =>
    /Files \(5305\)/.test(text),
  );
  await press("3", "3");
  await act(
    "select d000/f0000.ts",
    "down",
    "↓",
    (text) => /d000\/f0000\.ts/.test(title(text)) && /@@/.test(text),
  );
  await act("watch on", "W", "W", (text) => /\[WATCH\]/.test(text));
  await pause(1200);
  const path = join(state.cwd, "big/d000/f0000.ts");
  const original = readFileSync(path, "utf8");
  await label("key", "editor saves f0000.ts");
  const saved = performance.now();
  appendFileSync(path, "export const WATCHED_SAVE = 1;\n");
  try {
    await until(
      "external save to reloaded diff on screen",
      (text) => /WATCHED_SAVE/.test(text),
      saved,
      20_000,
    );
    await pause(2000);
  } finally {
    writeFileSync(path, original);
  }
  await pause(1200);
  await press("W", "W");

  await caption("Changelists panel (p): 4,004 pending changelists of this workspace");
  await act("changelists panel", "p", "p", (text) => /Changelists \(4004\)/.test(text));
  await pause(700);
  await hold("down", 80, "↓", 40);
  await hold("pagedown", 30, "PgDn", 20);
  await pause(600);
  await press("escape", "Esc");
  await pause(500);

  await caption("Quit (q): the connection closes and the process exits");
  const quit = performance.now();
  await press("q", "q");
  const code = await Promise.race([pty.exited, delay(10_000).then(() => -1)]);
  results.push({ name: "quit to process exit", ms: performance.now() - quit });
  log(`quit to process exit: ${(performance.now() - quit).toFixed(0)} ms, exit code ${code}`);
  await label("timing", `exit code ${code}`);
  await pause(1500);
  writeFileSync(
    join(HERE, "record.json"),
    JSON.stringify({ exitCode: code, ptyBytes: bytes, results }, null, 2),
  );
} finally {
  if (pty.exitCode === null) pty.kill();
  pty.close();
  const seconds = (performance.now() - videoStart) / 1000;
  await context.close();
  await browser.close();
  const webm = readdirSync(scratch).find((name) => name.endsWith(".webm"));
  if (webm) {
    await promisify(execFile)("ffmpeg", [
      "-y",
      "-loglevel",
      "error",
      "-i",
      join(scratch, webm),
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      "-crf",
      "20",
      "-movflags",
      "+faststart",
      OUT,
    ]);
    console.log(`video: ${OUT} (${seconds.toFixed(0)} s)`);
  }
  rmSync(scratch, { recursive: true, force: true });
}
process.exit(0);
