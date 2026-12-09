/**
 * Captured responses of the pinned Swarm, for strict replay in the default
 * suite. The live suite (`RIP4_SWARM_CONFORMANCE=1`, see
 * packages/core/test/swarm-provider-live.test.ts) records every response
 * through `recordingFetch`; with `RIP4_SWARM_CAPTURE=1` it rewrites
 * `fixtures/<suite>/<endpoint>.json`, otherwise it fails if a live response's shape
 * differs from the committed capture. Captures are sanitised: tickets,
 * passwords, the lab's URL and P4PORT, and any 32-digit hexadecimal string
 * are replaced before anything is written.
 */
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { swarmEndpoint, type SwarmEndpoint } from "../src/index.ts";

export const FIXTURES = join(import.meta.dirname, "fixtures");
export interface Capture {
  readonly endpoint: SwarmEndpoint;
  readonly method: string;
  /** The request path below the base URL, sanitised, without its query. */
  readonly path: string;
  readonly status: number;
  /** The version string the server reported when this was captured. */
  readonly observed: string;
  readonly body: unknown;
}
/** Replaces each secret (and any ticket-like string) wherever it occurs in a value. */
export function sanitize(value: unknown, secrets: readonly [string, string][]): unknown {
  if (typeof value === "string") {
    let text = value;
    for (const [secret, label] of secrets) if (secret) text = text.split(secret).join(label);
    return text.replace(/\b[A-Fa-f0-9]{32}\b/g, "<ticket>");
  }
  if (Array.isArray(value)) return value.map((item) => sanitize(item, secrets));
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        sanitize(key, secrets) as string,
        sanitize(item, secrets),
      ]),
    );
  return value;
}
/** The set of `path:type` pairs of a JSON value; array elements share the path `[]`. */
export function shapeOf(value: unknown, path = "$", into = new Set<string>()): string[] {
  const type = value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
  into.add(`${path}:${type}`);
  if (Array.isArray(value)) for (const item of value) shapeOf(item, path + "[]", into);
  else if (value && typeof value === "object")
    for (const [key, item] of Object.entries(value)) shapeOf(item, `${path}.${key}`, into);
  return [...into].sort();
}
/** Lines of a shape difference: `+` only in `live`, `-` only in `saved`. */
export function shapeDiff(saved: unknown, live: unknown): string[] {
  const before = new Set(shapeOf(saved)),
    after = new Set(shapeOf(live));
  return [
    ...[...after].filter((line) => !before.has(line)).map((line) => "+ " + line),
    ...[...before].filter((line) => !after.has(line)).map((line) => "- " + line),
  ];
}
/** Wraps `send` so every JSON response below `base` is recorded, sanitised, into `sink`. */
export function recordingFetch(
  send: typeof fetch,
  base: string,
  secrets: readonly [string, string][],
  sink: Capture[],
  observed: () => string,
): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const response = await send(input, init);
    const url = String(input);
    if (!url.startsWith(base)) return response;
    const method = init?.method ?? "GET";
    const path = url.slice(base.length).split("?")[0]!;
    const endpoint = swarmEndpoint(method, path);
    if (!endpoint || !/json/i.test(response.headers.get("content-type") ?? "")) return response;
    const text = await response.clone().text();
    try {
      sink.push({
        endpoint,
        method,
        path: sanitize(path, secrets) as string,
        status: response.status,
        observed: endpoint === "version" ? "" : observed(),
        body: sanitize(JSON.parse(text), secrets),
      });
    } catch {
      /* not JSON; the client reports it */
    }
    return response;
  }) as typeof fetch;
}
/** One capture per endpoint: the successful response with the most structure. */
export function bestPerEndpoint(captures: readonly Capture[]): Map<SwarmEndpoint, Capture> {
  const best = new Map<SwarmEndpoint, Capture>();
  for (const capture of captures) {
    if (capture.status < 200 || capture.status >= 300) continue;
    const current = best.get(capture.endpoint);
    if (!current || shapeOf(capture.body).length > shapeOf(current.body).length)
      best.set(capture.endpoint, capture);
  }
  return best;
}
/**
 * Captures are kept per live suite (`provider`, `shapes`), because a suite's
 * data decides some keys (participants are keyed by user, transitions by
 * state), so shapes are compared only within the suite that made them.
 */
export async function readCaptures(suite?: string): Promise<Capture[]> {
  const suites = suite
    ? [suite]
    : (await readdir(FIXTURES, { withFileTypes: true }).catch(() => []))
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort();
  const out: Capture[] = [];
  for (const name of suites) {
    const dir = join(FIXTURES, name);
    const files = await readdir(dir).catch(() => [] as string[]);
    for (const file of files.filter((entry) => entry.endsWith(".json")).sort())
      out.push(JSON.parse(await readFile(join(dir, file), "utf8")) as Capture);
  }
  return out;
}
export async function writeCaptures(suite: string, captures: Map<SwarmEndpoint, Capture>) {
  const dir = join(FIXTURES, suite);
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
  for (const [endpoint, capture] of captures)
    await writeFile(join(dir, endpoint + ".json"), JSON.stringify(capture, null, 2) + "\n");
}
