import { afterEach, expect, test } from "vite-plus/test";
import { DiffEngine, INLINE_LIMITS, type PatchJob } from "../src/index.ts";

/** The slice 09 review fixture's shape: every 23rd line changed. */
const fixture = (lines: number, changed: boolean) =>
  Array.from(
    { length: lines },
    (_, line) =>
      `export const row${String(line).padStart(5, "0")} = "${changed && line % 23 === 2 ? "REVISED09" : "BASE09"}-1-${line}";`,
  ).join("\n") + "\n";
const job = (lines: number): Omit<PatchJob, "timeout"> => ({
  oldName: "a",
  newName: "b",
  before: fixture(lines, false),
  after: fixture(lines, true),
  context: 3,
  ignoreWhitespace: false,
});
const engines: DiffEngine[] = [];
const engine = (options?: ConstructorParameters<typeof DiffEngine>[0]) => {
  const created = new DiffEngine(options);
  engines.push(created);
  return created;
};
afterEach(() => {
  for (const item of engines.splice(0)) item.close();
});

test("diffs run on a worker thread, and inline with the old caps when no worker starts", async () => {
  const worker = engine();
  const small = await worker.patch(job(20), "selected");
  expect(small).toMatchObject({ kind: "patch", via: "worker" });
  expect(worker.mode).toBe("worker");
  expect(worker.limits.bytes).toBeGreaterThan(INLINE_LIMITS.bytes);

  for (const source of [null, new URL("./missing-diff-worker.ts", import.meta.url)]) {
    const inline = engine({ worker: source });
    const result = await inline.patch(job(20), "selected");
    expect(result).toMatchObject({ kind: "patch", via: "inline" });
    if (result.kind === "patch" && small.kind === "patch") expect(result.patch).toBe(small.patch);
    expect(inline.mode).toBe("inline");
    expect(inline.limits).toEqual(INLINE_LIMITS);
    expect(await inline.patch(job(INLINE_LIMITS.lines + 1), "selected")).toEqual({
      kind: "large",
      via: "inline",
    });
  }
});

test("a background diff never delays the selected file's diff or spends its budget", async () => {
  // R06-10: the selected file's diff used to share one thread and one wall-clock
  // budget with the background counts. Each lane is now its own worker.
  const diffs = engine({ budgetMs: 20_000 });
  await Promise.all([diffs.patch(job(20), "selected"), diffs.patch(job(20), "background")]);
  const started = performance.now();
  let backgroundAt = 0;
  const heavy = diffs.patch(job(40_000), "background").then((result) => {
    backgroundAt = performance.now() - started;
    return result;
  });
  const selected = await diffs.patch(job(10_000), "selected");
  const selectedAt = performance.now() - started;
  expect(selected).toMatchObject({ kind: "patch", via: "worker" });
  expect(backgroundAt).toBe(0);
  expect((await heavy).kind).toBe("patch");
  expect(selectedAt).toBeLessThan(backgroundAt);
}, 30_000);

test("the budget is a timer on the worker's job, and an abort stops the worker", async () => {
  const diffs = engine({ budgetMs: 40 });
  await diffs.patch(job(20), "selected");
  const at = performance.now();
  expect(await diffs.patch(job(40_000), "selected")).toEqual({ kind: "budget", via: "worker" });
  expect(performance.now() - at).toBeLessThan(1_000);
  // The lane still works after a budget miss.
  expect((await diffs.patch(job(20), "selected")).kind).toBe("patch");

  const patient = engine({ budgetMs: 60_000 });
  await patient.patch(job(20), "background");
  const abort = new AbortController();
  const running = patient.patch(job(60_000), "background", abort.signal);
  const queued = patient.patch(job(20), "background", abort.signal);
  setTimeout(() => abort.abort(), 50);
  const stoppedAt = performance.now();
  const settled = await Promise.allSettled([running, queued]);
  expect(settled.map((item) => item.status === "rejected" && item.reason.name)).toEqual([
    "AbortError",
    "AbortError",
  ]);
  expect(performance.now() - stoppedAt).toBeLessThan(1_000);
  expect((await patient.patch(job(20), "background")).kind).toBe("patch");
}, 30_000);
