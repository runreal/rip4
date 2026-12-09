import { randomUUID } from "node:crypto";
import {
  explainError,
  PlanBook,
  PlanStaleError,
  planScope,
  sameChange,
  type ChangeNumber,
  type FileIdentity,
  type FileListing,
  type FileRow,
  type LocalScan,
  type ManualMerge,
  type Plan,
  type PendingFile,
  type PendingRow,
  type ResolvePlan,
  type ReviewSource,
  type SubmitFile,
  type ShellController,
  type Workspace,
} from "@rip4/core";
import {
  PAGE,
  type Row,
  type RowPage,
  type PlanReply,
  type ReviewAction,
  type SubmitResult,
  type ToolAction,
  type ToolInput,
  type ToolOutput,
} from "../../shared/api.ts";

export type Context = NonNullable<ShellController["activeWorkspaceContext"]>;
export type Detail = { label: string; detail?: string };
/** What an applied plan did: the one-line notice and, row by row, the per-file result. */
export type Outcome = { notice: string; report: readonly Detail[]; submit?: SubmitResult };
/** A changelist's files for a submit and the selection the window has made, held in main. */
export interface Inventory {
  readonly change: ChangeNumber;
  readonly shelf: boolean;
  readonly files: readonly SubmitFile[];
  checked: ReadonlySet<string>;
  readonly description: string;
  /** The durable name of the changelist (see `SubmitFiles.target`). */
  readonly target: string;
}
/**
 * A confirmable preview held by one window. Identity and single use come from
 * core's `PlanBook`; the fingerprint is the workspace context the preview was
 * made in, so a switch of connection or workspace makes it stale. Each core
 * plan it wraps re-checks its own facts when it executes.
 */
type DesktopPlan = Plan<
  {
    ctx: Context;
    title: string;
    notice: string;
    rows: readonly Detail[];
    execute(): Promise<string | Outcome>;
    /** Set for a submit: the review the user must open before applying. */
    review?: () => Promise<void>;
  },
  "desktop"
>;
/** Window-side bookkeeping for a plan: its lifetime and the review it was checked against. */
type Held = { plan: DesktopPlan; expires: number; reviewed?: unknown };
type Ref =
  | { kind: "folder"; path: string }
  /** An alternate root the workspace form already has: kept or dropped, never a new root. */
  | { kind: "altroot"; path: string }
  | { kind: "stream"; name: string }
  | { kind: "change"; row: PendingRow }
  | { kind: "file"; row: FileRow; view: FileListing["view"] }
  | { kind: "opened"; row: PendingFile; change: PendingRow; shelf: boolean }
  | { kind: "candidate"; key: string; scan: LocalScan }
  | { kind: "resolve"; key: string; plan: ResolvePlan }
  /** One resolve preview as a whole, for "all when none selected". */
  | { kind: "resolve-list"; plan: ResolvePlan }
  | { kind: "inventory"; inventory: Inventory }
  | { kind: "submit-file"; key: string; inventory: Inventory }
  | {
      kind: "history";
      file?: FileIdentity;
      revision?: number;
      source: ReviewSource;
      focus?: readonly string[];
    };

export interface NativeTools {
  authorize(workspace: Workspace, signal: AbortSignal): Promise<string | undefined>;
  chooseFolder(): Promise<string | undefined>;
  confirm(
    title: string,
    notice: string,
    rows: readonly Detail[],
    signal: AbortSignal,
    count: number,
  ): Promise<boolean>;
  integrate(action: "reveal" | "edit", path: string): Promise<void>;
  manual: ManualMerge;
  finished(label: string, notice: string, elapsed: number): void;
}

/** What one request runs with: the workspace context, its cancel, and a deadline for quick reads. */
export interface Run {
  ctx: Context;
  ws: Context["workspace"];
  source: Context["source"];
  signal: AbortSignal;
  quick: AbortSignal;
}
/** Every tool action but the review's, which the window's review state answers (`main/review.ts`). */
export type Handlers = {
  [A in Exclude<ToolAction, ReviewAction>]: (
    input: ToolInput<A>,
    run: Run,
  ) => Promise<ToolOutput<A>>;
};

/**
 * Only reads that should answer quickly (a form, a list page, one file's history)
 * carry a deadline. A native dialog waits for the user, and long previews (sync,
 * submit, resolve, changelist plans, folder history, scans) run as operations the
 * user can see and cancel.
 */
export const QUICK_DEADLINE = 45_000;
/** How long a preview stays redeemable in a window. */
const PLAN_LIFETIME = 120_000;
/** Rows the native confirmation lists before "and N more". */
export const CONFIRM_ROWS = 20;
/** Actions that work on a connection with no workspace chosen yet. */
export const CONNECTION_WIDE = new Set<ToolAction>([
  "workspace-info",
  "workspace-folder",
  "workspace-plan",
  "streams",
  "preview",
  "apply",
  "workspace-template",
  "report",
]);
/** Reports a window keeps for paging after an apply, newest last. */
const REPORTS = 3;
export const clip = (value: unknown, max = 1024) => String(value ?? "").slice(0, max);
export const detail = (label: string, subtitle: string): Detail => ({ label, detail: subtitle });
const STALE = "Preview expired or workspace changed. Preview again.";
const EXPIRED = "Selection expired or belongs to a different view";

/**
 * One window's tool state shared by every handler file: renderer handles, held
 * plans, the per-context row cache, and the helpers that check them.
 */
export class ToolKit {
  private context?: Context | undefined;
  private readonly ids = new Map<string, Ref>();
  private readonly reusable = new Map<string, string>();
  readonly book = new PlanBook();
  private readonly plans = new Map<string, Held>();
  /**
   * Results of applied plans, by plan id, for the `report` page request. They
   * outlive `invalidate`, since the write they report is what moved the
   * workspace on; they are display rows only and grant nothing.
   */
  readonly reports = new Map<
    string,
    { title: string; notice: string; rows: readonly Detail[]; submit?: SubmitResult }
  >();
  private readonly cached = new Map<string, { value: unknown; weight: number }>();
  private readonly pending = new Map<string, Promise<unknown>>();
  generation = new AbortController();
  readonly lifetime = new AbortController();
  constructor(
    readonly shell: ShellController,
    readonly native: NativeTools,
    readonly now: () => number,
    /** Bound for a read that should be quick; dialogs and long previews have none. */
    readonly deadline: number,
  ) {}

  close() {
    this.lifetime.abort();
    this.reports.clear();
    this.invalidate();
  }
  invalidate() {
    this.context = undefined;
    this.ids.clear();
    this.reusable.clear();
    this.plans.clear();
    this.cached.clear();
    this.pending.clear();
    this.generation.abort();
    this.generation = new AbortController();
  }

  active(): Context {
    const connection = this.shell.activeConnectionContext;
    const next =
      this.shell.activeWorkspaceContext ??
      (connection ? { ...connection, workspace: { client: "", Root: "" } } : undefined);
    if (!next) throw new Error("Choose an active workspace");
    if (!this.context?.current()) {
      this.invalidate();
      this.context = next;
    }
    return this.context;
  }
  issue(key: string, ref: Ref): string {
    const unique = ref.kind + ":" + key;
    const old = this.reusable.get(unique);
    if (old) {
      this.ids.set(old, ref);
      return old;
    }
    if (this.ids.size >= 4096) {
      const stale = this.reusable.entries().next().value!;
      this.reusable.delete(stale[0]);
      this.ids.delete(stale[1]);
    }
    const id = randomUUID();
    this.reusable.set(unique, id);
    this.ids.set(id, ref);
    return id;
  }
  get<K extends Ref["kind"]>(id: string, kind: K): Extract<Ref, { kind: K }> {
    const result = this.ids.get(id);
    // A handle this window no longer holds was retired by a refresh: stale, not wrong.
    if (!result) throw new PlanStaleError(EXPIRED);
    if (result.kind !== kind) throw new Error(EXPIRED);
    return result as Extract<Ref, { kind: K }>;
  }
  /** A folder handle of one of `kinds`: a native pick (`folder`) or a form's alternate root. */
  folder(id: string, kinds: readonly ("folder" | "altroot")[]) {
    const ref = this.ids.get(id);
    if (!ref) throw new PlanStaleError(EXPIRED);
    if (!(kinds as readonly string[]).includes(ref.kind)) throw new Error(EXPIRED);
    return ref as Extract<Ref, { kind: "folder" | "altroot" }>;
  }
  target(id: string | undefined): ChangeNumber {
    return id === undefined ? "default" : this.get(id, "change").row.change;
  }
  /** Opened files chosen in one changelist's list, all from its files or all from its shelf. */
  chosen(row: PendingRow, ids: readonly string[] = []) {
    const items = ids.map((id) => this.get(id, "opened"));
    if (items.some((item) => !sameChange(item.change, row)))
      throw new Error("Files belong to a different changelist");
    const sides = new Set(items.map((item) => item.shelf));
    if (sides.size > 1) throw new Error("Choose opened files or shelved files, not both");
    return { keys: items.map((item) => item.row.identity.key), shelf: items[0]?.shelf };
  }
  remember(key: string, value: unknown) {
    const weight = Array.isArray(value)
      ? value.length
      : value && typeof value === "object" && "rows" in value && Array.isArray(value.rows)
        ? value.rows.length
        : value && typeof value === "object" && "entries" in value && Array.isArray(value.entries)
          ? value.entries.length
          : 1;
    if (weight > 150_000)
      throw new Error("This view exceeds the desktop row budget. Choose a narrower scope.");
    this.cached.delete(key);
    let total = weight + [...this.cached.values()].reduce((n, entry) => n + entry.weight, 0);
    while (this.cached.size >= 18 || total > 150_000) {
      const [old, entry] = this.cached.entries().next().value!;
      total -= entry.weight;
      this.cached.delete(old);
    }
    this.cached.set(key, { value, weight });
  }
  memo<T>(ctx: Context, key: string, work: () => Promise<T>): Promise<T> {
    const saved = this.cached.get(key);
    if (saved) return Promise.resolve(saved.value as T);
    const underway = this.pending.get(key);
    if (underway) return underway as Promise<T>;
    const request = work()
      .then((rows) => {
        // Superseded: a read the window drops, as its view reloads for the new state.
        if (!ctx.current()) throw new PlanStaleError("Workspace changed");
        this.remember(key, rows);
        return rows;
      })
      .finally(() => {
        if (this.pending.get(key) === request) this.pending.delete(key);
      });
    this.pending.set(key, request);
    return request;
  }
  async local({ ctx, source, signal }: Run) {
    const root = await this.native.authorize(ctx.workspace, signal);
    if (!root) throw new Error("Workspace access not approved");
    await source.files!.requireDesktopRoot(ctx.workspace, root, signal);
    this.guard(ctx, signal);
    return root;
  }
  /** Long server work: shown in the activity area with a cancel, never timed out. */
  work<T>(label: string, signal: AbortSignal, task: (signal: AbortSignal) => Promise<T>) {
    return this.shell.operations.run(label, (s) => task(AbortSignal.any([s, signal]))).result;
  }
  guard(ctx: Context, signal: AbortSignal) {
    signal.throwIfAborted();
    if (!ctx.current()) throw new PlanStaleError("Workspace changed. Preview again.");
  }
  private fingerprint(ctx: Context) {
    return JSON.stringify([ctx.revision]);
  }
  make(
    ctx: Context,
    title: string,
    notice: string,
    rows: readonly Detail[],
    execute: () => Promise<string | Outcome>,
    review?: () => Promise<void>,
  ): PlanReply {
    if (!ctx.current()) throw new PlanStaleError("Workspace changed. Preview again.");
    if (this.plans.size >= 3) this.plans.delete(this.plans.keys().next().value!);
    const plan: DesktopPlan = this.book.issue(
      "desktop",
      planScope(ctx.workspace),
      this.fingerprint(ctx),
      { ctx, title, notice, rows, execute, ...(review ? { review } : {}) },
    );
    this.plans.set(plan.plan.id, { plan, expires: this.now() + PLAN_LIFETIME });
    return { plan: { id: plan.plan.id, title, notice, count: rows.length } };
  }
  /** The held plan for `id`, still open, unexpired and for the current workspace. */
  held(id: string): Held {
    const held = this.plans.get(id);
    if (!held || this.now() > held.expires || !held.plan.ctx.current()) {
      this.plans.delete(id);
      throw new PlanStaleError(STALE);
    }
    this.book.check(held.plan, "desktop", planScope(held.plan.ctx.workspace), STALE);
    return held;
  }
  /** Redeems a held plan once and forgets it; a second apply of the same preview is stale. */
  async redeem(held: Held) {
    const { plan } = held;
    await this.book.redeem(
      plan,
      { kind: "desktop", scope: planScope(plan.ctx.workspace), stale: STALE, drift: STALE },
      async () => ({
        fingerprint: plan.ctx.current() ? this.fingerprint(plan.ctx) : "",
        value: undefined,
      }),
    );
    this.plans.delete(plan.plan.id);
  }
  list<T>(rows: readonly T[], offset = 0, map: (row: T, i: number) => Row): RowPage {
    const start = Math.min(offset, Math.max(0, Math.ceil(rows.length / PAGE) - 1) * PAGE);
    return {
      rows: rows.slice(start, start + PAGE).map((row, i) => map(row, start + i)),
      offset: start,
      total: rows.length,
    };
  }
  scan(): LocalScan {
    const scan = this.cached.get("scan")?.value as LocalScan | undefined;
    if (!scan) throw new Error("Preview a scan first");
    return scan;
  }
}

/** Every plan's preview page and its apply: native confirmation, then execute by id. */
export function planHandlers(t: ToolKit): Pick<Handlers, "preview" | "apply" | "report"> {
  return {
    preview: async (input) => {
      const { plan } = t.held(input.id);
      return t.list(plan.rows, input.offset, (row, i) => ({
        id: `${plan.plan.id}:${i}`,
        label: clip(row.label, 4096),
        ...(row.detail ? { detail: clip(row.detail, 4096) } : {}),
      }));
    },

    apply: async (input, { signal }) => {
      const held = t.held(input.id);
      const { plan } = held;
      if (plan.review && (!held.reviewed || t.shell.getSnapshot().review !== held.reviewed))
        throw new Error("Open the final submit review first");
      // Single use: the claim happens before the native dialog, so a second
      // apply of the same preview (this window or a replay) is stale.
      await t.redeem(held);
      // The native dialog lists the first rows and says how many it leaves out.
      const preview = plan.rows
        .slice(0, CONFIRM_ROWS)
        .map((row) => detail(clip(row.label, 240), clip(row.detail, 120)));
      if (!(await t.native.confirm(plan.title, plan.notice, preview, signal, plan.rows.length)))
        return { notice: "Cancelled" };
      t.guard(plan.ctx, signal);
      if (t.now() > held.expires) throw new PlanStaleError("Preview expired. Preview again.");
      const start = Date.now();
      try {
        const result = await plan.execute();
        const notice = typeof result === "string" ? result : result.notice;
        if (t.shell.activeConnectionContext?.source === plan.ctx.source)
          t.native.finished(plan.title, notice, Date.now() - start);
        // A submit always has its result view, even when the server said nothing more.
        if (typeof result === "string" || (!result.report.length && !result.submit))
          return { notice };
        if (t.reports.size >= REPORTS) t.reports.delete(t.reports.keys().next().value!);
        t.reports.set(plan.plan.id, {
          title: plan.title,
          notice,
          rows: result.report,
          ...(result.submit ? { submit: result.submit } : {}),
        });
        return { notice, report: plan.plan.id };
      } catch (error) {
        const notice = clip(explainError(error).message);
        if (t.shell.activeConnectionContext?.source === plan.ctx.source)
          t.native.finished(plan.title, notice, Date.now() - start);
        throw error;
      }
    },

    report: async (input) => {
      const report = t.reports.get(input.id);
      if (!report) throw new Error("That result is no longer available");
      return {
        title: clip(report.title),
        notice: clip(report.notice),
        ...(report.submit ? { submit: report.submit } : {}),
        ...t.list(report.rows, input.offset, (row, i) => ({
          id: `${input.id}:${i}`,
          label: clip(row.label, 4096),
          ...(row.detail ? { detail: clip(row.detail, 4096) } : {}),
        })),
      };
    },
  };
}
