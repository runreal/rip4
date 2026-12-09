import { BusyError } from "./errors.ts";
import { parsePort } from "@rip4/p4";
import type { QueryTag } from "./query.ts";

/** Keep TLS and plain aliases for a vendor-reported network endpoint in one write namespace. */
export function normalizeWorkspaceEndpoint(endpoint: string): string {
  const parsed = parsePort(endpoint.trim());
  // An rsh command is not a network address; keep its prefix so it never aliases one.
  const address = (parsed.protocol === "rsh" ? endpoint.trim() : parsed.address).toLowerCase();
  const match = /^(.*):(\d+)$/.exec(address);
  if (!match) return address;
  let host = match[1]!.replace(/\.$/, "");
  // URL canonicalizes equivalent IPv6 spellings without resolving DNS or using a network.
  if (host.includes(":")) {
    try {
      host = new URL("http://" + (host.startsWith("[") ? host : `[${host}]`)).hostname;
    } catch {
      /* Retain unfamiliar vendor spelling instead of silently mapping to another address. */
    }
  }
  return `${host}:${Number(match[2])}`;
}

export interface WorkspaceMutationNotice {
  readonly workspace: string;
  readonly owner: object;
  /** Server state the write changed, for peers to invalidate. */
  readonly tags: readonly QueryTag[];
}

/**
 * The write gate: one lease per workspace across local controllers. This never
 * queues, retries, or replays writes; a second write fails with `BusyError`.
 */
export class WorkspaceMutationCoordinator {
  private readonly leases = new Set<string>();
  private readonly listeners = new Map<string, Set<(notice: WorkspaceMutationNotice) => void>>();

  reserve(
    server: string,
    workspace: string,
    owner: object,
    tags: readonly QueryTag[] = [[]],
  ): () => void {
    const key = JSON.stringify([server, workspace]);
    if (this.leases.has(key))
      throw new BusyError(
        "Wait for the current workspace operation to finish or acknowledge cancellation",
      );
    this.leases.add(key);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.leases.delete(key);
      for (const listener of this.listeners.get(server) ?? []) {
        try {
          listener({ workspace, owner, tags });
        } catch {
          /* An observer cannot change the outcome of a settled mutation or block other observers. */
        }
      }
    };
  }

  subscribe(server: string, listener: (notice: WorkspaceMutationNotice) => void): () => void {
    const listeners = this.listeners.get(server) ?? new Set();
    this.listeners.set(server, listeners);
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (!listeners.size && this.listeners.get(server) === listeners)
        this.listeners.delete(server);
    };
  }
}
