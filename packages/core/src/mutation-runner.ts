import type { Progress } from "@rip4/p4";
import type { WorkspaceMutationCoordinator } from "./mutations.ts";
import type { Operations } from "./operations.ts";
import type { QueryClient, QueryTag } from "./query.ts";

export interface MutationOptions {
  /** Workspace whose lease the write takes; defaults to the active one. */
  readonly workspace?: string;
  /** Server state the write changes; defaults to the workspace and the depot. */
  readonly tags?: readonly QueryTag[];
  readonly dynamicCancel?: boolean;
  readonly returnOnAbort?: boolean;
}

export type MutationWork<T> = (
  signal: AbortSignal,
  progress: (p: Progress) => void,
  cancellable: (active: boolean) => void,
) => Promise<T>;

export interface MutationTarget {
  /** Coordinator namespace (see `mutationNamespace`). */
  readonly server: string;
  /** Workspace name as the lease and the tags spell it (folded on a case-insensitive server). */
  readonly workspace: string;
  readonly tags: readonly QueryTag[];
  /** False once the connection that started the write has been replaced. */
  readonly live: () => boolean;
  /** Called synchronously after the lease is taken and before the work starts. */
  readonly started: () => void;
  /** Called when the work settles, after the tags were invalidated, while still live. */
  readonly settled: () => void;
}

/**
 * The one write gate. A write takes the per-workspace lease from the coordinator
 * (shared by every controller in the process) or fails with `BusyError`; there is
 * no queue. The tags are invalidated when the write starts and again when it
 * settles, and peers are told which tags changed when the lease is released.
 * The lease is held until the work settles (acknowledged, not merely aborted).
 */
export class MutationRunner {
  private readonly running = new Set<Promise<unknown>>();
  constructor(
    private readonly operations: Operations,
    private readonly coordinator: WorkspaceMutationCoordinator,
    private readonly query: QueryClient,
    private readonly owner: object,
  ) {}

  /** True while a write started here has not settled. */
  get active(): boolean {
    return this.running.size > 0;
  }

  /** Settles when every write started so far has settled, whatever its outcome. */
  async idle(): Promise<void> {
    while (this.running.size) await Promise.allSettled(this.running);
  }

  run<T>(
    label: string,
    target: MutationTarget,
    work: MutationWork<T>,
    options: Pick<MutationOptions, "dynamicCancel" | "returnOnAbort"> = {},
  ): { id: number; result: Promise<T> } {
    const release = this.coordinator.reserve(
      target.server,
      target.workspace,
      this.owner,
      target.tags,
    );
    this.query.invalidate(target.tags);
    target.started();
    const op = this.operations.run(
      label,
      async (signal, progress, cancellable) => {
        try {
          return await work(signal, progress, cancellable);
        } finally {
          if (target.live()) {
            this.query.invalidate(target.tags);
            target.settled();
          }
        }
      },
      { acknowledge: true, ...options },
    );
    const result = op.result.finally(release);
    const settled = result.then(
      () => {},
      () => {},
    );
    this.running.add(settled);
    void settled.then(() => this.running.delete(settled));
    return { id: op.id, result };
  }
}
