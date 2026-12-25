/**
 * Speed limits in tests. Shared CI runners are too noisy to hold every job to them (30 ms against
 * 25 ms, and 318 ms against 250 ms, were observed on GitHub's macOS runners with nothing changed),
 * so on CI only the Performance workflow does, which sets RIP4_PERF=1. Everywhere else on CI the
 * test still runs and checks its result.
 */
const ci = Boolean(process.env.CI);

/**
 * What an operation may take: `ms` on a developer machine, `onCi` times that in the Performance
 * workflow, and no limit in other CI jobs. Not for limits that are behaviour, such as how soon a
 * cancel has to answer.
 */
export function timeBudget(ms: number, onCi = 5): number {
  if (!ci) return ms;
  return process.env.RIP4_PERF === "1" ? ms * onCi : Infinity;
}
