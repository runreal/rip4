import { PlanStaleError, type ShellController } from "@rip4/core";
import {
  REVIEW_ACTIONS,
  type ReviewAction,
  type ToolAction,
  type ToolInput,
  type ToolOutput,
} from "../../shared/api.ts";
import type { ReviewCall } from "../review.ts";
import { toolRequest } from "../tool-input.ts";
import {
  CONNECTION_WIDE,
  planHandlers,
  QUICK_DEADLINE,
  ToolKit,
  type Handlers,
  type NativeTools,
  type Run,
} from "./base.ts";
import { changeHandlers } from "./changes.ts";
import { fileHandlers } from "./files.ts";
import { historyHandlers } from "./history.ts";
import { submitHandlers } from "./submit.ts";
import { workspaceHandlers } from "./workspace.ts";

export { CONFIRM_ROWS, type NativeTools } from "./base.ts";
const reviewActions = new Set<unknown>(REVIEW_ACTIONS);

/**
 * The desktop's tool requests. Each action is a typed handler that validates
 * renderer handles, calls the core service or rule that owns the behaviour,
 * and shapes rows for the window. Perforce rules (what an operation means,
 * which changes it may touch, what a history row opens, how a result reads)
 * live in core, shared with the terminal UI. Handlers live in one file per
 * area (workspace, changes, files, submit, history) over the shared `ToolKit`.
 */
export class DesktopTools {
  private readonly kit: ToolKit;
  private readonly handlers: Handlers;
  /** Answers the review's tool actions (the window's review state); refused when unset. */
  review: (call: ReviewCall) => Promise<ToolOutput<ReviewAction>> = async () => {
    throw new Error("Review is not ready");
  };
  constructor(
    shell: ShellController,
    native: NativeTools,
    now = Date.now,
    /** Bound for a read that should be quick; dialogs and long previews have none. */
    deadline = QUICK_DEADLINE,
  ) {
    const kit = new ToolKit(shell, native, now, deadline);
    this.kit = kit;
    this.handlers = {
      ...workspaceHandlers(kit),
      ...changeHandlers(kit),
      ...fileHandlers(kit),
      ...submitHandlers(kit),
      ...historyHandlers(kit),
      ...planHandlers(kit),
    };
  }

  close() {
    this.kit.close();
  }
  invalidate() {
    this.kit.invalidate();
  }

  /** Validates one request from the renderer and runs its handler. */
  call<A extends ToolAction>(action: A, input: ToolInput<A>): Promise<ToolOutput<A>>;
  call(action: unknown, input: unknown): Promise<ToolOutput<ToolAction>>;
  async call(action: unknown, input: unknown): Promise<ToolOutput<ToolAction>> {
    const request = toolRequest(action, input);
    if (reviewActions.has(request.action)) return this.review(request as ReviewCall);
    const ctx = this.kit.active();
    if (!ctx.workspace.client && !CONNECTION_WIDE.has(request.action))
      throw new Error("Create or choose a workspace first");
    const generation = this.kit.generation.signal;
    const signal = AbortSignal.any([this.kit.lifetime.signal, generation]);
    const run: Run = {
      ctx,
      ws: ctx.workspace,
      source: ctx.source,
      signal,
      quick: AbortSignal.any([signal, AbortSignal.timeout(this.kit.deadline)]),
    };
    const handler = this.handlers[request.action as Exclude<ToolAction, ReviewAction>] as (
      input: unknown,
      run: Run,
    ) => Promise<ToolOutput<ToolAction>>;
    try {
      return await handler(request.input, run);
    } catch (error) {
      // The workspace moved on while this request ran (a write's refresh, a peer's
      // write, another workspace): whatever it failed with, it is superseded, and
      // its code says so, so the window can drop a read its view will reload. An
      // apply is never re-coded: its own write moves the workspace on, and its
      // failure is the user's to see.
      if (
        request.action !== "apply" &&
        !(error instanceof PlanStaleError) &&
        !this.kit.lifetime.signal.aborted &&
        (!ctx.current() || generation.aborted)
      )
        throw new PlanStaleError("Workspace changed", { cause: error });
      throw error;
    }
  }
}
