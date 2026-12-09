// Records the README hero GIF: the real rip4 terminal UI (apps/tui/src/main.ts in a PTY,
// native transport) in the RUNREAL dark theme, connecting to the server from serve.ts and
// moving through its changelists. The PTY's bytes are drawn by xterm.js in headless
// Chromium; a CDP screencast keeps every painted frame, and ffmpeg turns them into a GIF.
//   vpx --conditions=source --disable-warning=ExperimentalWarning scripts/capture/hero/record.ts <xterm package dir>
// xterm.js is a recording tool only, not a dependency: `npm pack @xterm/xterm@5.5.0`, extract, pass `package/`.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { REPO_ROOT, spawnPty } from "@rip4/testkit";
import { chromium } from "playwright";

const OUT = join(REPO_ROOT, ".lab", "hero");
const state = JSON.parse(readFileSync(join(OUT, "state.json"), "utf8"));
const xtermDir = process.argv[2];
if (!xtermDir) throw new Error("pass the extracted @xterm/xterm package directory");

const WIDTH = 1200;
const ROWS = 38;
const PAD = 16;
const FPS = 15;

const scratch = mkdtempSync(join(tmpdir(), "rip4-hero-"));
const config = join(scratch, "config");
mkdirSync(config);
// Start in the RUNREAL dark theme, as if the user had picked it.
writeFileSync(
  join(config, "ui-state.json"),
  JSON.stringify({ version: 1, theme: "runreal", themeChosen: true, workspaces: [] }),
);

const browser = await chromium.launch({ headless: true });
const page = await browser.newPage({ viewport: { width: WIDTH, height: 800 } });
await page.setContent(`<!doctype html><html><head><meta charset="utf-8">
<style>${readFileSync(join(xtermDir, "css/xterm.css"), "utf8")}
  html, body { margin: 0; background: #090909; overflow: hidden; }
  #term { padding: ${PAD}px; display: inline-block; }
</style></head><body><div id="term"></div>
<script>${readFileSync(join(xtermDir, "lib/xterm.js"), "utf8")}</script>
<script>
  const term = new Terminal({ cols: 100, rows: ${ROWS}, fontFamily: 'Menlo, monospace', fontSize: 14, lineHeight: 1.1,
    cursorBlink: false, allowProposedApi: true, scrollback: 0, drawBoldTextInBrightColors: false,
    theme: { background: "#090909", foreground: "#e6e6e6", cursor: "#e51a2f", cursorAccent: "#090909",
      black: "#090909", red: "#e51a2f", green: "#2ecc71", yellow: "#f5b031", blue: "#a5b4fc", magenta: "#ff6b7a",
      cyan: "#7dd3fc", white: "#e6e6e6", brightBlack: "#636368", brightRed: "#ff4d5a", brightGreen: "#9be7b9",
      brightYellow: "#f5b031", brightBlue: "#c7d2fe", brightMagenta: "#ff8a96", brightCyan: "#a5f3fc", brightWhite: "#ffffff" } });
  term.open(document.getElementById("term"));
  window.feed = (b64) => term.write(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)));
  window.screenText = () => { const out = []; const buffer = term.buffer.active; for (let y = 0; y < term.rows; y++) out.push(buffer.getLine(buffer.viewportY + y)?.translateToString(true) ?? ""); return out.join("\\n"); };
  window.fit = (width) => {
    const cell = document.querySelector(".xterm-screen").getBoundingClientRect().width / term.cols;
    term.resize(Math.floor((width - ${PAD * 2}) / cell), term.rows);
    const box = document.getElementById("term").getBoundingClientRect();
    return { cols: term.cols, height: Math.ceil(box.height) };
  };
</script></body></html>`);
type Win = {
  feed(data: string): void;
  screenText(): string;
  fit(width: number): { cols: number; height: number };
};
const { cols, height } = await page.evaluate((w) => (window as never as Win).fit(w), WIDTH);
await page.setViewportSize({ width: WIDTH, height });

const frames: { t: number; data: string }[] = [];
const cdp = await page.context().newCDPSession(page);
cdp.on("Page.screencastFrame", (frame) => {
  frames.push({ t: frame.metadata.timestamp ?? performance.now() / 1000, data: frame.data });
  void cdp.send("Page.screencastFrameAck", { sessionId: frame.sessionId }).catch(() => {});
});

let pending = Promise.resolve();
const pty = spawnPty(
  [process.execPath, ...process.execArgv, join(REPO_ROOT, "apps/tui/src/main.ts")],
  {
    cwd: state.cwd,
    env: {
      ...state.env,
      TERM: "xterm-256color",
      COLORTERM: "truecolor",
      RIP4_CONFIG_DIR: config,
      LANG: "en_US.UTF-8",
    },
    rows: ROWS,
    cols,
    onData: (chunk) => {
      const b64 = chunk.toString("base64");
      pending = pending
        .then(() => page.evaluate((d) => (window as never as Win).feed(d), b64))
        .catch(() => {});
    },
  },
);

const KEY: Record<string, string> = {
  down: "\x1b[B",
  up: "\x1b[A",
  pagedown: "\x1b[6~",
  enter: "\r",
  escape: "\x1b",
  "ctrl+t": "\x14",
  tab: "\t",
};
const screen = async () => {
  await pending;
  return page.evaluate(() => (window as never as Win).screenText());
};
async function until(what: string, done: RegExp, timeoutMs = 30_000, absent = false) {
  const begun = performance.now();
  for (;;) {
    const text = await screen();
    if (done.test(text) !== absent) return;
    if (performance.now() - begun > timeoutMs) throw new Error(`${what}: not on screen\n${text}`);
    await delay(20);
  }
}
const press = (key: string) => pty.write(KEY[key] ?? key);
/** Types at a human pace, with a little jitter. */
async function type(text: string) {
  for (const char of text) {
    press(char);
    await delay(55 + ((char.charCodeAt(0) * 37) % 50));
  }
}
async function repeat(key: string, count: number, gapMs: number) {
  for (let i = 0; i < count; i++) {
    press(key);
    await delay(gapMs);
  }
}
const pause = (ms: number) => delay(ms);

try {
  await until("connection manager", /No saved or discovered connections/);
  // The saved theme applies only once a connection opens, so pick RUNREAL in the
  // theme picker before the capture starts.
  press("ctrl+t");
  await until("theme picker", /Theme Studio/);
  await repeat("up", 2, 200);
  press("enter");
  await until("theme picker closed", /Theme Studio/, 15_000, true);
  await until("theme toast gone", /Theme: RUNREAL/, 15_000, true);
  await pause(300);
  await cdp.send("Page.startScreencast", { format: "png", everyNthFrame: 1 });
  await pause(1300);

  // Add a connection profile and connect.
  press("a");
  await until("add connection dialog", /Add connection/);
  await pause(500);
  await type("Ember");
  press("tab");
  await pause(250);
  await type(state.port);
  press("tab");
  await pause(250);
  await type("mira");
  press("tab");
  await pause(250);
  await type("mira-ember");
  await pause(600);
  press("enter");
  await until("saved profile", /mira@localhost/);
  await pause(800);
  press("enter");
  await until("main view", /Changes \(\d/);
  await pause(2000);

  // Move through the queue: every row opens its review.
  press("2");
  await pause(300);
  await repeat("down", 10, 260);
  await repeat("pagedown", 4, 550);
  await pause(600);
  press("g");
  await pause(900);

  // Filter the queue and open a changelist.
  press("/");
  await pause(300);
  await type("flicker");
  await until("filtered", /Changes \([\d,]+ of [\d,]+\)/);
  await pause(900);
  press("enter");
  await until("changelist opened", /Files \(9\)/);
  await pause(1600);

  // Step through its files and diff.
  press("3");
  await pause(300);
  await repeat("down", 4, 700);
  await pause(500);
  press("4");
  await pause(300);
  await repeat("n", 4, 650);
  await pause(900);
  press("3");
  await repeat("down", 3, 700);
  await pause(900);

  // The changelists panel.
  press("p");
  await until("changelists panel", /Changelists \(/);
  await pause(700);
  press("down");
  await pause(1800);
  await repeat("down", 2, 600);
  await pause(1500);
} finally {
  await cdp.send("Page.stopScreencast").catch(() => {});
  pty.kill();
  pty.close();
  await browser.close();
}

// Frames with their real durations -> GIF (and an MP4 for reference).
const dir = join(scratch, "frames");
mkdirSync(dir);
const list: string[] = [];
for (const [i, frame] of frames.entries()) {
  const name = join(dir, `${String(i).padStart(5, "0")}.png`);
  writeFileSync(name, Buffer.from(frame.data, "base64"));
  const next = frames[i + 1]?.t ?? frame.t + 2;
  list.push(`file '${name}'`, `duration ${Math.max(0.001, next - frame.t).toFixed(4)}`);
}
list.push(list.at(-2)!);
writeFileSync(join(scratch, "frames.txt"), list.join("\n") + "\n");
const ffmpeg = (args: string[]) => execFileSync("ffmpeg", ["-y", "-loglevel", "error", ...args]);
const input = ["-f", "concat", "-safe", "0", "-i", join(scratch, "frames.txt")];
ffmpeg([
  ...input,
  "-vf",
  `fps=${FPS},split[a][b];[a]palettegen=max_colors=128:stats_mode=diff[p];[b][p]paletteuse=dither=none:diff_mode=rectangle`,
  "-loop",
  "0",
  join(OUT, "hero.gif"),
]);
ffmpeg([
  ...input,
  "-vf",
  `fps=30,format=yuv420p`,
  "-c:v",
  "libx264",
  "-crf",
  "18",
  join(OUT, "hero.mp4"),
]);
const seconds = frames.length ? frames.at(-1)!.t - frames[0]!.t + 2 : 0;
console.log(
  `${frames.length} frames, ${seconds.toFixed(1)} s, ${WIDTH}x${height} (${cols}x${ROWS}) -> ${join(OUT, "hero.gif")}`,
);
rmSync(scratch, { recursive: true, force: true });
process.exit(0);
