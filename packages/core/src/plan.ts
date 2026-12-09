import { randomUUID } from "node:crypto";
import { PlanStaleError } from "./errors.ts";

export interface PlanHeader<K extends string = string> {
  /** Unique per plan; for display and logs, identity is the plan object itself. */
  readonly id: string;
  readonly kind: K;
  /** The workspace (client, root, stream) the plan was made for. */
  readonly scope: string;
  /** The facts the plan depends on. Execution recomputes them and refuses on any drift. */
  readonly fingerprint: string;
}

/** A preview a user can confirm: the body they review plus the header that makes it redeemable. */
export type Plan<T extends object, K extends string = string> = Readonly<T> & {
  readonly plan: PlanHeader<K>;
};

export interface PlanWorkspace {
  readonly client: string;
  readonly Root: string;
  readonly Stream?: string;
}

/** The scope string for a plan bound to one workspace descriptor; "" for connection-wide plans. */
export function planScope(workspace?: PlanWorkspace): string {
  return workspace ? JSON.stringify([workspace.client, workspace.Root, workspace.Stream]) : "";
}

/**
 * Preview, confirm, re-verify, used once. Each service owns one book; a plan
 * from another book (another service, connection or process) is unknown. A
 * plan is redeemed once: a second execution, a plan of another kind, or one for
 * another workspace fails with `PlanStaleError`, as does drift between the
 * fingerprint at preview and the one recomputed at execution. A plan whose
 * redemption failed on drift may be redeemed again once the state matches.
 */
export class PlanBook {
  private readonly open = new WeakSet<object>();
  private readonly all = new WeakSet<object>();

  issue<K extends string, T extends object>(
    kind: K,
    scope: string,
    fingerprint: string,
    body: T,
  ): Plan<T, K> {
    const plan = Object.freeze({
      ...body,
      plan: Object.freeze({ id: randomUUID(), kind, scope, fingerprint }),
    }) as Plan<T, K>;
    this.open.add(plan);
    this.all.add(plan);
    return plan;
  }

  /** True when this book issued `plan` for `kind` and `scope`, used or not. */
  issued(plan: Plan<object>, kind: string, scope: string): boolean {
    return this.all.has(plan) && plan.plan.kind === kind && plan.plan.scope === scope;
  }

  /** Throw `PlanStaleError(stale)` unless `plan` is open, of `kind` and for `scope`; does not use it. */
  check(plan: Plan<object>, kind: string, scope: string, stale: string): void {
    if (!this.open.has(plan) || plan.plan.kind !== kind || plan.plan.scope !== scope)
      throw new PlanStaleError(stale);
  }

  /**
   * Check the plan, claim it, recompute its fingerprint with `fresh` and compare.
   * Returns what `fresh` loaded with the fingerprint, for the execution to use.
   * The claim is atomic: a concurrent redemption of the same plan is stale.
   */
  async redeem<V>(
    plan: Plan<object>,
    expected: { kind: string; scope: string; stale: string; drift: string },
    fresh: () => Promise<{ fingerprint: string; value: V }>,
  ): Promise<V> {
    this.check(plan, expected.kind, expected.scope, expected.stale);
    this.open.delete(plan);
    let current: { fingerprint: string; value: V };
    try {
      current = await fresh();
    } catch (error) {
      this.open.add(plan);
      throw error;
    }
    if (current.fingerprint !== plan.plan.fingerprint) {
      this.open.add(plan);
      throw new PlanStaleError(expected.drift);
    }
    return current.value;
  }
}
