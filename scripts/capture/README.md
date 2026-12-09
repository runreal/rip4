# Capture scripts

Recordings, screenshots and scale checks of the terminal UI. These are development tools:
nothing here ships or runs in the test suite. Outputs go to the git-ignored `.lab/`, and every
server is a disposable pinned `p4d` (`LabServer`); nothing touches a real server.

Run them from the repository root after `vp run native:build` and `vp run build`, with
`vpx --conditions=source` so the scripts load the workspace packages from their TypeScript
sources. The session host they start runs on plain `node`, so it loads the built libraries.

The PTY recorders draw the real `rip4` with xterm.js in headless Chromium (Playwright from
`apps/web`). xterm.js is a recording tool, not a dependency: outside the repository,
`npm pack @xterm/xterm@5.5.0` (and `@xterm/addon-webgl@0.18.0` for the splash), extract,
and pass each `package/` directory.

| Script              | What it makes                                                                 |
| ------------------- | ----------------------------------------------------------------------------- |
| `hero/`             | `.github/media/hero.gif` and `splash.gif`, the README media                   |
| `extreme/`          | Timings, checks and a video against a very large seeded server                |
| `screenshots.ts`    | PNG screenshots of the main views, dark and light (`.lab/screenshots/`)       |
| `review-video.ts`   | MP4 of a scripted diff review on demo data (`.lab/videos/`)                   |
| `feature-videos.ts` | MP4s of the command palette and visual features on demo data (`.lab/videos/`) |
| `demo-scale.ts`     | The interactive terminal UI on 20,000 demo changelists, no server             |
| `lib/screen.ts`     | Shared: draws a headless tui test app's cells as HTML                         |

`screenshots.ts` uses the installed Google Chrome (`CHROME_PATH` overrides it).
`RIP4_SHOT_DIR` and `RIP4_VIDEO_DIR` change the output directories.

## Hero GIFs

`hero/serve.ts` seeds a synthetic Unreal-style game repository (178 files, 5 users, about
580 submitted and 2,000 pending and shelved changelists; about 70 s) and proxies it on
`localhost:1666`. `hero/record.ts` launches `rip4` in a PTY with no connection, adds a
profile, connects and moves through the changelists in the RUNREAL dark theme.

`hero/splash.ts` draws only the animated connecting splash. `hero/record-splash.ts` steps it
frame by frame through one full period of its shader, giving a seamless 15.7 s loop, and
uses xterm.js's WebGL renderer so the half-block logo and wave have no gaps between rows.
It needs no server.

```sh
vpx --conditions=source --disable-warning=ExperimentalWarning scripts/capture/hero/serve.ts   # keep running
vpx --conditions=source --disable-warning=ExperimentalWarning scripts/capture/hero/record.ts /path/to/xterm/package
vpx --conditions=source --disable-warning=ExperimentalWarning scripts/capture/hero/record-splash.ts /path/to/xterm/package /path/to/addon-webgl/package
cp .lab/hero/hero.gif .lab/hero/splash.gif .github/media/
```

## Extreme-data harness

Runs the real terminal UI against a server seeded with a very large synthetic data set,
instead of the hand-built snapshots that `apps/tui/test/extreme-scale.test.ts` uses. Server
state, reports and logs go to `.lab/tui-extreme/`, the video to `.lab/videos/`.

```sh
# 1. Seed and serve (about two minutes; keep it running, Ctrl-C stops it)
vpx --conditions=source --disable-warning=ExperimentalWarning scripts/capture/extreme/serve.ts

# 2. Timings and functional checks in-process (view, shell and connection manager on the headless tui app)
vpx --conditions=source --disable-warning=ExperimentalWarning scripts/capture/extreme/bench.ts native   # or: cli
vpx --conditions=source --disable-warning=ExperimentalWarning scripts/capture/extreme/bench.ts native diff,history   # sections only

# 3. A range review compared with `p4 files` and `p4 diff2`
vpx --conditions=source --disable-warning=ExperimentalWarning scripts/capture/extreme/range-check.ts

# 4. Video of the real binary in a PTY
vpx --conditions=source --disable-warning=ExperimentalWarning scripts/capture/extreme/record.ts /path/to/xterm/package
```

| File             | Role                                                                                                                                                                                                               |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `serve.ts`       | Seeds 20,018 files, 10,004 pending changelists, 601 shelves, 1,003 submitted changes and a 5,305-file pending changelist (with 50,000- and 200,000-line files), then serves. The unlicensed p4d allows five users. |
| `drive.ts`       | Boots the real view in-process and times frames, steps and event-loop stalls.                                                                                                                                      |
| `scenario.ts`    | The steps and checks. Sections: `changes`, `files`, `diff`, `continuous`, `history`, `range`, `panels`, `watch`.                                                                                                   |
| `bench.ts`       | Runs the scenario and writes `.lab/tui-extreme/report-<transport>.json`.                                                                                                                                           |
| `range-check.ts` | Oracle check of an `@from,@to` review that contains a rename.                                                                                                                                                      |
| `record.ts`      | PTY recording; sends keys as terminal bytes, so it also catches keys that only work through `app.press`.                                                                                                           |

`bench.ts` exits 0 even when a check fails; read the `check FAIL` lines.

## Other recordings

```sh
vpx --conditions=source --disable-warning=ExperimentalWarning scripts/capture/screenshots.ts
vpx --conditions=source --disable-warning=ExperimentalWarning scripts/capture/review-video.ts
vpx --conditions=source --disable-warning=ExperimentalWarning scripts/capture/feature-videos.ts
vpx --conditions=source --disable-warning=ExperimentalWarning scripts/capture/demo-scale.ts
```
