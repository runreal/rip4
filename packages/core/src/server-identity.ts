import { parsePort, type Info } from "@rip4/p4";
import { normalizeWorkspaceEndpoint } from "./mutations.ts";

export interface ServerIdentityInput {
  readonly info: Pick<Info, "ServerID" | "serverAddress">;
  /** The P4PORT rip4 connected with. */
  readonly port: string;
  /** The trusted primary fingerprint for a TLS port, when known. */
  readonly fingerprint?: string | undefined;
}

/**
 * Key for local per-server state (notes and the like). A server's self-reported
 * `serverAddress` is its own listen address (observed `localhost:<port>` on
 * 2026.1), so two servers behind tunnels or containers can both report
 * `localhost:1666`. Prefer the configured `ServerID`; otherwise the connected
 * address plus, for TLS, the trusted fingerprint.
 */
export function serverIdentity({ info, port, fingerprint }: ServerIdentityInput): string {
  if (info.ServerID) return JSON.stringify(["id", info.ServerID]);
  const address = normalizeWorkspaceEndpoint(port);
  return parsePort(port.trim()).tls
    ? JSON.stringify(["tls", address, fingerprint ?? ""])
    : JSON.stringify(["tcp", address]);
}

/**
 * Namespace for the local workspace write lease. Over-sharing a lease only
 * makes a peer wait, so a server ID (identical however the server is reached)
 * wins; otherwise the server's reported address, then the connected one.
 */
export function mutationNamespace(info: ServerIdentityInput["info"], port: string): string {
  return info.ServerID
    ? JSON.stringify(["id", info.ServerID])
    : normalizeWorkspaceEndpoint(info.serverAddress || port);
}
