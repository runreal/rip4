// Waiting allowances for the terminal UI tests, tuned on a developer machine. On the Windows and
// macOS Intel runners a packaged rip4 host can take seconds to start (observed on GitHub-hosted
// windows-2022 and macos-15-intel). Speed limits are `timeBudget` in @rip4/testkit.
const ci = Boolean(process.env.CI);
const slowRunner =
  ci && (process.platform === "win32" || (process.platform === "darwin" && process.arch === "x64"));

/** A screen wait or test timeout of `ms` on a developer machine, stretched on slow runners. */
export function waitMs(ms: number): number {
  return ms * (slowRunner ? 3 : 1);
}
