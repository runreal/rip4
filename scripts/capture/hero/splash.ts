// The connecting splash on its own, in the RUNREAL dark theme, for recording. Each `n` key
// draws the next of FRAMES frames, spread evenly over one full period of the ambient shader
// (both of its waves repeat every 10π seconds of shader time), so the frames loop without a
// seam. A frame number is drawn in the background colour on the last row so the recorder
// can tell when a frame has landed. `q` quits.
//   vpx --conditions=source --disable-warning=ExperimentalWarning scripts/capture/hero/splash.ts [frames]
import { fill, runApp, text, type Frame } from "tui";
import { paletteFor } from "../../../apps/tui/src/theme.ts";
import { drawBrandSplash } from "../../../apps/tui/src/visuals.ts";

const FRAMES = Number(process.argv[2] ?? 188);
const PERIOD_MS = 10 * Math.PI * 1000;
const palette = paletteFor("runreal");
let index = 0;

function view(frame: Frame) {
  const time = (index * PERIOD_MS) / FRAMES;
  const at = Object.create(frame, { time: { value: time } }) as Frame;
  fill(frame.cells, frame.rect, frame.styles.style(palette.bg));
  drawBrandSplash(at, frame.rect, [["Connecting…", palette.muted]], palette);
  const marker = `#${index}`;
  text(
    frame,
    frame.rect.x + frame.rect.columns - marker.length,
    frame.rect.y + frame.rect.rows - 1,
    marker,
    { fg: palette.bg.bg ?? "default", bg: palette.bg.bg ?? "default" },
    frame.rect,
  );
}

const app = runApp({
  view,
  keys: (key) => {
    if (key.text === "q") app.exit(0);
    else if (key.text === "n") index = (index + 1) % FRAMES;
    else return false;
    return true;
  },
});
