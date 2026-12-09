import { Worker } from "node:worker_threads";
import {
  computePatch,
  countPatch,
  READY,
  type PatchCounts,
  type PatchJob,
  type PatchMessage,
  type PatchReply,
} from "./patch.ts";

/*
 * Text diffs run off the calling thread (R06-6). Each lane is one worker
 * thread that runs one patch at a time: "selected" for the file a person is
 * looking at, "background" for counts and files loaded ahead of the viewport,
 * so background work never queues in front of the selected file or shares its
 * time (R06-10). A lane's budget is a timer started when its worker takes the
 * job and cancelled when the reply arrives; when it fires the worker is
 * terminated, which stops the computation. An abort does the same.
 *
 * Library code may use only `node:` APIs, so the worker is a
 * `node:worker_threads` Worker whose entry the host can supply
 * (`configureDiffWorker`): Bun from source resolves `diff-worker.ts` beside
 * this module, the compiled `rip4` names its embedded entry point, and a host
 * that bundles the library passes the worker chunk its bundler emitted. When no worker can
 * start, diffs run inline on the calling thread with the old, tighter budget
 * and caps.
 */

export type DiffLane = "selected" | "background";
export type DiffWorkerSource = URL | string | (() => Worker);
export type PatchResult =
  | { readonly kind: "patch"; readonly patch: string; readonly via: "worker" | "inline" }
  /** For a `countOnly` job. */
  | ({ readonly kind: "counts"; readonly via: "worker" | "inline" } & PatchCounts)
  | { readonly kind: "budget"; readonly via: "worker" | "inline" }
  /** The inline fallback refuses input over its caps. */
  | { readonly kind: "large"; readonly via: "inline" };
export interface DiffLimits {
  readonly bytes: number;
  readonly lines: number;
}

/** Budget for one diff on a worker thread: a timer, so a busy caller never shortens it. */
export const WORKER_BUDGET_MS = 2_000;
/** Budget for one diff run inline on the calling thread (no worker available). */
export const INLINE_BUDGET_MS = 90;
/** Size caps for one side of a text diff, with a worker and inline. */
export const WORKER_LIMITS: DiffLimits = Object.freeze({ bytes: 8 * 1024 * 1024, lines: 100_000 });
export const INLINE_LIMITS: DiffLimits = Object.freeze({ bytes: 1024 * 1024, lines: 16_000 });
/** How long an aborted background diff may finish before its worker is stopped. */
const ABANDON_MS = 250;
/** Time allowed for the reply to cross back after jsdiff's own limit. */
const GRACE_MS = 150;

let configured: DiffWorkerSource | null | undefined;
/**
 * Tell the shared engine where its worker entry is (a URL or path to
 * `diff-worker`, or a factory), or `null` to compute inline. Takes effect for
 * workers started after the call.
 */
export function configureDiffWorker(source: DiffWorkerSource | null) {
  configured = source;
}
const besideThisModule = () =>
  new URL(
    import.meta.url.endsWith(".ts") ? "./diff-worker.ts" : "./diff-worker.js",
    import.meta.url,
  );

interface Job {
  readonly message: PatchMessage;
  readonly signal: AbortSignal | undefined;
  readonly resolve: (result: PatchResult) => void;
  readonly reject: (error: unknown) => void;
  readonly detach: () => void;
  /** Workers lost to this job; a second loss ends it as over budget. */
  losses: number;
}
const abortError = () => new DOMException("This operation was aborted", "AbortError");

class Lane {
  private worker: Worker | undefined;
  private ready = false;
  private active: Job | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly queue: Job[] = [];
  constructor(
    private readonly engine: DiffEngine,
    /**
     * Let an aborted job run on for up to ABANDON_MS before stopping its
     * worker: background work is aborted on every navigation, and a fresh
     * worker costs a startup and its own heap.
     */
    private readonly patient = false,
  ) {}

  submit(job: Job) {
    this.queue.push(job);
    this.pump();
  }
  /** Drop a job that has not started; a started one is stopped with its worker. */
  abort(job: Job) {
    const at = this.queue.indexOf(job);
    if (at >= 0) this.queue.splice(at, 1);
    else if (this.active === job && this.patient && this.worker) {
      // The caller hears now; the lane frees when the reply comes or the worker is stopped.
      job.detach();
      job.reject(abortError());
      clearTimeout(this.timer);
      this.timer = setTimeout(() => {
        if (this.active !== job) return;
        this.stopWorker();
        this.active = undefined;
        this.pump();
      }, ABANDON_MS);
      return;
    } else if (this.active === job) {
      this.stopWorker();
      this.active = undefined;
      clearTimeout(this.timer);
    } else return;
    job.detach();
    job.reject(abortError());
    this.pump();
  }
  close() {
    this.stopWorker();
    clearTimeout(this.timer);
    for (const job of [...this.queue, ...(this.active ? [this.active] : [])]) {
      job.detach();
      job.reject(abortError());
    }
    this.queue.length = 0;
    this.active = undefined;
  }

  private pump() {
    if (this.active || !this.queue.length) return;
    const job = this.queue.shift()!;
    this.active = job;
    const worker = this.engine.inline ? undefined : this.start();
    if (!worker) {
      // Inline: after the caller's turn, so a submit never runs the diff synchronously.
      setTimeout(() => {
        if (this.active !== job) return;
        this.finish(job, this.engine.runInline(job.message));
      }, 0);
      return;
    }
    // A running diff keeps the process alive like any pending I/O; an idle worker does not.
    worker.ref();
    worker.postMessage(job.message);
    // A worker that has not loaded yet gets its startup on top of the budget.
    this.armBudget(job, this.ready ? 0 : 1_000);
  }
  private armBudget(job: Job, extra: number) {
    clearTimeout(this.timer);
    this.timer = setTimeout(
      () => {
        if (this.active !== job) return;
        this.stopWorker();
        this.finish(job, { kind: "budget", via: "worker" });
      },
      job.message.timeout + GRACE_MS + extra,
    );
  }
  private finish(job: Job, result: PatchResult) {
    if (this.active !== job) return;
    clearTimeout(this.timer);
    this.active = undefined;
    this.worker?.unref();
    job.detach();
    job.resolve(result);
    this.pump();
  }
  private fail() {
    this.engine.disableWorkers();
    this.stopWorker();
    clearTimeout(this.timer);
    const job = this.active;
    this.active = undefined;
    // The job that met the failure is retried inline, first.
    if (job) this.queue.unshift(job);
    this.pump();
  }
  private stopWorker() {
    const worker = this.worker;
    this.worker = undefined;
    this.ready = false;
    if (worker) {
      worker.removeAllListeners();
      worker.on("error", () => {});
      void worker.terminate();
    }
  }
  private start(): Worker | undefined {
    if (this.worker) return this.worker;
    let worker: Worker;
    try {
      worker = this.engine.createWorker();
    } catch {
      this.engine.disableWorkers();
      return undefined;
    }
    worker.on("message", (reply: PatchReply) => {
      if (this.worker !== worker) return;
      if (reply.id === READY) {
        this.ready = true;
        this.engine.markReady();
        if (this.active) this.armBudget(this.active, 0);
        return;
      }
      const job = this.active;
      if (!job || job.message.id !== reply.id) return;
      if (reply.error !== undefined) {
        this.finish(job, this.engine.runInline(job.message));
      } else
        this.finish(
          job,
          reply.counts
            ? { kind: "counts", ...reply.counts, via: "worker" }
            : reply.patch === undefined
              ? { kind: "budget", via: "worker" }
              : { kind: "patch", patch: reply.patch, via: "worker" },
        );
    });
    worker.on("error", () => {
      if (this.worker === worker) this.fail();
    });
    worker.on("exit", () => {
      if (this.worker !== worker) return;
      if (!this.ready) this.fail();
      else {
        // An exit we did not ask for: start a fresh worker for the job in hand.
        this.worker = undefined;
        this.ready = false;
        const job = this.active;
        this.active = undefined;
        clearTimeout(this.timer);
        if (job && ++job.losses > 1) {
          job.detach();
          job.resolve({ kind: "budget", via: "worker" });
        } else if (job) this.queue.unshift(job);
        this.pump();
      }
    });
    this.worker = worker;
    return worker;
  }
}

export class DiffEngine {
  private readonly lanes: Record<DiffLane, Lane>;
  private next = 0;
  private failed = false;
  private started = false;
  /** Mutable so a host (or a test) can change it for diffs started later. */
  budgetMs: number;
  readonly inlineBudgetMs: number;
  constructor(
    private readonly options: {
      /** Where the worker comes from; defaults to `configureDiffWorker`, then beside this module. */
      worker?: DiffWorkerSource | null;
      budgetMs?: number;
      inlineBudgetMs?: number;
    } = {},
  ) {
    this.budgetMs = options.budgetMs ?? WORKER_BUDGET_MS;
    this.inlineBudgetMs = options.inlineBudgetMs ?? INLINE_BUDGET_MS;
    this.lanes = { selected: new Lane(this), background: new Lane(this, true) };
  }
  /** "worker" once a worker has loaded, "inline" when none can start, else "starting". */
  get mode(): "worker" | "inline" | "starting" {
    return this.failed ? "inline" : this.started ? "worker" : "starting";
  }
  /** @internal */
  get inline() {
    return this.failed;
  }
  /** The caps for one side of a diff: the inline caps once workers have failed. */
  get limits(): DiffLimits {
    return this.failed ? INLINE_LIMITS : WORKER_LIMITS;
  }
  /** Compute a patch on `lane`. Rejects with an AbortError when `signal` aborts. */
  patch(
    job: Omit<PatchJob, "timeout">,
    lane: DiffLane,
    signal?: AbortSignal,
  ): Promise<PatchResult> {
    signal?.throwIfAborted();
    return new Promise((resolve, reject) => {
      const message: PatchMessage = { ...job, id: ++this.next, timeout: this.budgetMs };
      const onAbort = () => this.lanes[lane].abort(entry);
      const entry: Job = {
        message,
        signal,
        resolve,
        reject,
        detach: () => signal?.removeEventListener("abort", onAbort),
        losses: 0,
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.lanes[lane].submit(entry);
    });
  }
  /**
   * Start the selected lane's worker ahead of the first diff, and run one
   * small diff with scattered changes through it so the first real diff does
   * not also pay for compiling jsdiff's inner loops (about 30 ms on a
   * 10,000-line file, measured in slice 15).
   */
  warm() {
    if (this.warmed || this.failed) return;
    this.warmed = true;
    const lines = (changed: boolean) =>
      Array.from({ length: 2_000 }, (_, i) => `${changed && i % 23 === 2 ? "+" : "-"}${i}`).join(
        "\n",
      );
    void this.patch(
      {
        oldName: "a",
        newName: "b",
        before: lines(false),
        after: lines(true),
        context: 3,
        ignoreWhitespace: false,
      },
      "selected",
    ).catch(() => {});
  }
  private warmed = false;
  close() {
    for (const lane of Object.values(this.lanes)) lane.close();
  }
  /** @internal */
  createWorker(): Worker {
    const source =
      this.options.worker !== undefined
        ? this.options.worker
        : configured !== undefined
          ? configured
          : besideThisModule();
    if (source === null) throw new Error("Diff worker disabled");
    return typeof source === "function" ? source() : new Worker(source);
  }
  /** @internal */
  disableWorkers() {
    this.failed = true;
  }
  /** @internal */
  markReady() {
    this.started = true;
  }
  /** @internal */
  runInline(message: PatchMessage): PatchResult {
    if (
      message.before.length > INLINE_LIMITS.bytes ||
      message.after.length > INLINE_LIMITS.bytes ||
      countLines(message.before) > INLINE_LIMITS.lines ||
      countLines(message.after) > INLINE_LIMITS.lines
    )
      return { kind: "large", via: "inline" };
    const patch = computePatch({ ...message, timeout: this.inlineBudgetMs });
    return patch === undefined
      ? { kind: "budget", via: "inline" }
      : message.countOnly
        ? { kind: "counts", ...countPatch(patch), via: "inline" }
        : { kind: "patch", patch, via: "inline" };
  }
}
function countLines(value: string) {
  let count = 1;
  for (let i = value.indexOf("\n"); i !== -1; i = value.indexOf("\n", i + 1)) count++;
  return count;
}

let shared: DiffEngine | undefined;
/** The engine review sessions use unless they are given one. */
export function diffEngine(): DiffEngine {
  return (shared ??= new DiffEngine());
}
