/**
 * P4PORT transport prefixes, as the pinned P4 2026.1 client parses them
 * (observed with stock `p4 info`/`p4 trust -y` against a loopback p4d):
 *
 * - `tcp`, `tcp4`, `tcp6`, `tcp46`, `tcp64` are cleartext; `ssl`, `ssl4`,
 *   `ssl6`, `ssl46`, `ssl64` are TLS. The digits choose the address family.
 * - Prefixes match case-insensitively (`SSL:` and `Ssl4:` connect over TLS).
 * - Only one exact prefix is recognised. Anything else (`tls:`, `ssl7:`,
 *   ` ssl4:`, `ssl4 :`) is not a prefix: the whole value is used as a TCP
 *   address and the connection fails.
 * - `rsh:` runs the rest of the value as a command rather than connecting.
 * - P4TRUST and P4TICKETS entries are keyed by the address without the
 *   prefix, whichever prefix form was used. In P4TRUST that is the IP address
 *   connected to when P4PORT has a host name (see `trustedFingerprint`).
 */
export type PortProtocol = "tcp" | "ssl" | "rsh";
export type PortFamily = "" | "4" | "6" | "46" | "64";

export interface ParsedPort {
  readonly protocol: PortProtocol;
  /** True for every `ssl` family form. */
  readonly tls: boolean;
  /** Address family digits from the prefix, or "" when none was given. */
  readonly family: PortFamily;
  /** True when the value carried an explicit transport prefix. */
  readonly prefixed: boolean;
  /** The value after the prefix: `host:port`, a bare port, or the `rsh` command. */
  readonly address: string;
}

const PREFIX = /^(tcp|ssl)(4|6|46|64)?:|^(rsh):/i;

export function parsePort(port: string): ParsedPort {
  const match = PREFIX.exec(port);
  if (!match) return { protocol: "tcp", tls: false, family: "", prefixed: false, address: port };
  const protocol = (match[1] ?? match[3])!.toLowerCase() as PortProtocol;
  return {
    protocol,
    tls: protocol === "ssl",
    family: (match[2] ?? "") as PortFamily,
    prefixed: true,
    address: port.slice(match[0].length),
  };
}
