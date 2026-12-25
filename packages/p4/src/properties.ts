import type { P4 } from "./client.ts";
import { PropertySchema } from "./records.ts";
import { parse } from "./schema.ts";

/**
 * The value of a server property as it applies to the current user, such as
 * `P4.Swarm.URL` for the server's P4 Code Review address. Undefined when not set.
 */
export async function property(p4: P4, name: string): Promise<string | undefined> {
  const { records } = await p4.run("property", ["-l", "-n", name]);
  // The server lists the value with the highest sequence number first.
  return records[0] && parse(PropertySchema, records[0], { strict: p4.strictSchemas }).value;
}
