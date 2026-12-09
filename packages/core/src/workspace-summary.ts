import type { SyncSummary, WorkspaceService } from "./workspaces.ts";

/** A network estimate and when it was taken, so a view can show its age. */
export interface MeasuredSummary extends SyncSummary {
  /** Milliseconds since the epoch at which the estimate came back. */
  readonly measuredAt: number;
}

/** How old an estimate is, in the largest whole unit ("just now", "42s ago", "3m ago", "2h ago"). */
export function age(measuredAt: number, now: number): string {
  const seconds = Math.max(0, Math.floor((now - measuredAt) / 1000));
  if (seconds < 10) return "just now";
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  return `${Math.floor(seconds / 3600)}h ago`;
}

/**
 * Measures the network estimate (files and bytes a sync to head would move)
 * for the selected workspace once per request: on workspace open, after a
 * write and on an explicit refresh. There is no timer. A new `measure` or a
 * `stop` aborts the estimate in flight, so switching workspaces cancels the
 * server's `sync -N` instead of leaving it running on the shared connection.
 */
export class WorkspaceSummaryMeter {
  private request: AbortController | undefined;
  constructor(
    private readonly publish: (client: string, summary: MeasuredSummary) => void,
    private readonly now = Date.now,
  ) {}

  stop(): void {
    this.request?.abort();
    this.request = undefined;
  }

  /** True while an estimate is in flight. */
  get measuring(): boolean {
    return !!this.request;
  }

  /** `paused` is checked first: a signed-out account skips the server. */
  measure(service: WorkspaceService | undefined, client: string, paused: () => boolean): void {
    this.stop();
    if (!service || !client || paused()) return;
    const request = new AbortController();
    this.request = request;
    void service.summary(client, request.signal).then(
      (value) => {
        if (this.request !== request) return;
        this.request = undefined;
        this.publish(client, Object.freeze({ ...value, measuredAt: this.now() }));
      },
      () => {
        // An unavailable estimate never blocks the workspace pane.
        if (this.request === request) this.request = undefined;
      },
    );
  }
}
