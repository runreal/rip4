import type {
  BridgeError,
  Outcome,
  Push,
  Replies,
  Requests,
  ToolAction,
  ToolInput,
  ToolOutput,
} from "../shared/api.ts";
import { boundedEnvelope } from "../shared/envelope.ts";

/** A refusal or failure from the server, with core's typed code (see `explainError`). */
export class DesktopError extends Error {
  readonly code: BridgeError["code"];
  readonly hint: string;
  constructor(error: BridgeError) {
    super(error.message);
    this.name = "DesktopError";
    this.code = error.code;
    this.hint = error.hint;
  }
}

/** What the server pushes besides change pings: consents, picks, notices and hand-offs. */
export type ServerEvent = Exclude<Push, { type: "hello" } | { type: "changed" }>;

const changes = new Set<() => void>();
const events = new Set<(event: ServerEvent) => void>();
/** Events that arrived before the page subscribed (a consent asked while it loads). */
const early: ServerEvent[] = [];
let ended = false;
const emit = (event: ServerEvent) => {
  if (event.type === "stopped") {
    if (ended) return;
    ended = true;
  }
  if (!events.size) early.push(event);
  for (const listener of events) listener(event);
};

/**
 * One socket per tab. The server answers it with this tab's id, which every
 * API request carries; the tab's state and handles live as long as the socket.
 */
const { promise: opened, resolve: hello } = Promise.withResolvers<string>();
const socket = new WebSocket(new URL("/socket", location.href.replace(/^http/, "ws")));
socket.addEventListener("message", ({ data }) => {
  if (typeof data !== "string") return;
  const push = JSON.parse(data) as Push;
  if (push.type === "hello") hello(push.tab);
  else if (push.type === "changed") for (const listener of changes) listener();
  else emit(push);
});
socket.addEventListener("close", () => emit({ type: "stopped" }));

const stoppedError: BridgeError = {
  code: "unknown",
  message: "rip4 is no longer serving this page. Start rip4 --web again and reload.",
  hint: "",
};

async function call<K extends keyof Requests>(
  op: K,
  ...args: Requests[K]
): Promise<Outcome<Replies[K]>> {
  boundedEnvelope(op, args);
  if (ended) return { ok: false, error: stoppedError };
  const tab = await opened;
  const response = await fetch("/api", {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json", "X-Rip4-Tab": tab },
    body: JSON.stringify({ op, args }),
  }).catch(() => undefined);
  if (!response) return { ok: false, error: stoppedError };
  if (!response.ok)
    return {
      ok: false,
      error: {
        code: "unknown",
        message: `rip4 refused the request (${response.status})`,
        hint: "",
      },
    };
  return (await response.json()) as Outcome<Replies[K]>;
}

export const api = {
  async call<K extends keyof Requests>(op: K, ...args: Requests[K]): Promise<Replies[K]> {
    const reply = await call(op, ...args);
    if (!reply.ok) throw new DesktopError(reply.error);
    return reply.value;
  },
  subscribe(listener: () => void) {
    if (typeof listener !== "function" || changes.size >= 4) throw new Error("Subscription limit");
    changes.add(listener);
    return () => {
      changes.delete(listener);
    };
  },
  /** Server requests and hand-offs; the first subscriber also receives those that came early. */
  events(listener: (event: ServerEvent) => void) {
    events.add(listener);
    for (const event of early.splice(0)) listener(event);
    return () => {
      events.delete(listener);
    };
  },
};

/** One tool request, typed by its action (see `ToolRequests`). */
export const tool = async <A extends ToolAction>(
  action: A,
  input: ToolInput<A>,
): Promise<ToolOutput<A>> => (await api.call("tool", action, input)) as ToolOutput<A>;
export type ToolCall = typeof tool;

/** What the window shows for an error: the message, and a hint when the code has a specific one. */
export function describeError(error: unknown): { message: string; hint?: string } {
  if (error instanceof DesktopError)
    return error.code === "unknown"
      ? { message: error.message }
      : { message: error.message, hint: error.hint };
  return { message: error instanceof Error ? error.message : String(error) };
}
