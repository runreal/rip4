// Timing allowances for the terminal UI tests. Screen waits and frame budgets are tuned on a
// developer machine. Shared CI runners are slower and noisier, and the Windows and macOS Intel
// runners are slower still: on them a packaged rip4 host can take seconds to start, and frame
// times run several times local (observed on GitHub-hosted windows-2022 and macos-15-intel).
const ci = Boolean(process.env.CI);
const slowRunner =
  ci && (process.platform === "win32" || (process.platform === "darwin" && process.arch === "x64"));

/** A screen wait or test timeout of `ms` on a developer machine, stretched on slow runners. */
export function waitMs(ms: number): number {
  return ms * (slowRunner ? 3 : 1);
}

/** A frame-time budget of `ms` on a developer machine: 5x on CI, 10x on slow runners. */
export function frameBudget(ms: number): number {
  return ms * (!ci ? 1 : slowRunner ? 10 : 5);
}
