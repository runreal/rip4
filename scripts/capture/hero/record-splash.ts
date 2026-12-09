// Records `.github/media/splash.gif`: the animated connecting splash (splash.ts) in the
// RUNREAL dark theme, as a seamless loop. Frames are stepped one key at a time and each is
// screenshotted from xterm.js in headless Chromium, so timing never drops or doubles a frame.
//   vpx --conditions=source --disable-warning=ExperimentalWarning scripts/capture/hero/record-splash.ts <xterm dir> <webgl addon dir>
// xterm.js is a recording tool only, not a dependency: `npm pack @xterm/xterm@5.5.0` and
// `npm pack @xterm/addon-webgl@0.18.0`, extract both and pass their `package/` directories.
// The WebGL renderer draws block glyphs to the pixel, so the half-block logo and wave have no
// gaps between rows.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { REPO_ROOT, spawnPty } from "@rip4/testkit";
import { chromium } from "playwright";

const [xtermDir, webglDir] = process.argv.slice(2);
if (!xtermDir || !webglDir)
  throw new Error("pass the extracted @xterm/xterm and @xterm/addon-webgl package directories");
const OUT = join(REPO_ROOT, ".lab", "hero");
mkdirSync(OUT, { recursive: true });

const COLS = 74;
const ROWS = 14;
const PAD = 28;
const FPS = 12;
/** One full shader period at twice its usual speed: 10π s / 2 ≈ 15.7 s. */
const FRAMES = Math.round((10 * Math.PI * FPS) / 2);
const WIDTH = 800;

const scratch = mkdtempSync(join(tmpdir(), "rip4-splash-"));
const browser = await chromium.launch({ headless: true });
const page = await browser.newPage({
  viewport: { width: 2400, height: 1200 },
  deviceScaleFactor: 1,
});
await page.setContent(`<!doctype html><html><head><meta charset="utf-8">
<style>${readFileSync(join(xtermDir, "css/xterm.css"), "utf8")}
  html, body { margin: 0; background: #090909; }
  #term { padding: ${PAD}px; display: inline-block; background: #090909; }
</style></head><body><div id="term"></div>
<script>${readFileSync(join(xtermDir, "lib/xterm.js"), "utf8")}</script>
<script>${readFileSync(join(webglDir, "lib/addon-webgl.js"), "utf8")}</script>
<script>
  const term = new Terminal({ cols: ${COLS}, rows: ${ROWS}, fontFamily: 'Menlo, monospace', fontSize: 28, lineHeight: 1.0,
    cursorBlink: false, cursorInactiveStyle: "none", allowProposedApi: true, scrollback: 0, drawBoldTextInBrightColors: false,
    theme: { background: "#090909", foreground: "#e6e6e6", cursor: "#090909", cursorAccent: "#090909" } });
  term.open(document.getElementById("term"));
  term.loadAddon(new WebglAddon.WebglAddon());
  window.feed = (b64) => term.write(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)));
  window.screenText = () => { const out = []; const buffer = term.buffer.active; for (let y = 0; y < term.rows; y++) out.push(buffer.getLine(buffer.viewportY + y)?.translateToString(true) ?? ""); return out.join("\\n"); };
  window.painted = () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
</script></body></html>`);
type Win = { feed(data: string): void; screenText(): string; painted(): Promise<void> };

let pending = Promise.resolve();
const pty = spawnPty(
  [
    process.execPath,
    ...process.execArgv,
    join(REPO_ROOT, "scripts/capture/hero/splash.ts"),
    String(FRAMES),
  ],
  {
    cwd: REPO_ROOT,
    env: { ...process.env, TERM: "xterm-256color", COLORTERM: "truecolor", LANG: "en_US.UTF-8" },
    rows: ROWS,
    cols: COLS,
    onData: (chunk) => {
      const b64 = chunk.toString("base64");
      pending = pending
        .then(() => page.evaluate((d) => (window as never as Win).feed(d), b64))
        .catch(() => {});
    },
  },
);

async function shown(index: number) {
  const marker = new RegExp(`#${index}\\s*$`);
  const begun = performance.now();
  for (;;) {
    await pending;
    const text = await page.evaluate(() => (window as never as Win).screenText());
    if (marker.test(text)) break;
    if (performance.now() - begun > 10_000) throw new Error(`frame ${index} not shown\n${text}`);
    await delay(5);
  }
  await page.evaluate(() => (window as never as Win).painted());
}

const dir = join(scratch, "frames");
mkdirSync(dir);
const term = page.locator("#term");
try {
  await shown(0);
  await delay(300); // fonts settle
  for (let index = 0; index < FRAMES; index++) {
    if (index > 0) {
      pty.write("n");
      await shown(index);
    }
    await term.screenshot({ path: join(dir, `${String(index).padStart(5, "0")}.png`) });
  }
} finally {
  pty.write("q");
  await Promise.race([pty.exited, delay(2000)]);
  if (pty.exitCode === null) pty.kill();
  pty.close();
  await browser.close();
}

const ffmpeg = (args: string[]) => execFileSync("ffmpeg", ["-y", "-loglevel", "error", ...args]);
const input = ["-framerate", String(FPS), "-i", join(dir, "%05d.png")];
ffmpeg([
  ...input,
  "-vf",
  `scale=${WIDTH}:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=256:stats_mode=full[p];[b][p]paletteuse=dither=none`,
  "-loop",
  "0",
  join(OUT, "splash.gif"),
]);
ffmpeg([
  ...input,
  "-vf",
  `scale=${WIDTH * 2}:-2:flags=lanczos,format=yuv420p`,
  "-c:v",
  "libx264",
  "-crf",
  "16",
  join(OUT, "splash.mp4"),
]);
console.log(`${FRAMES} frames, ${(FRAMES / FPS).toFixed(1)} s loop -> ${join(OUT, "splash.gif")}`);
rmSync(scratch, { recursive: true, force: true });
process.exit(0);
