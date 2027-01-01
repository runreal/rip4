// One host process, one P4API owner Worker per connection identity and lane.
import { writeSync } from "node:fs";
import { getAsset } from "node:sea";
import { Worker } from "node:worker_threads";
import type { Lane, MergeFiles, TaggedRecord } from "@rip4/p4";
import { compiled, siblingModule } from "./executable.ts";
import { preloadLibrary } from "./ffi-transport.ts";
import {
  ANSWER_BYTES,
  Slot,
  WINDOW,
  type HostSettings,
  type Task,
  type WorkerEvent,
} from "./session-control.ts";
import {
  FrameReader,
  Kind,
  VERSION,
  frame,
  json,
  parseJson,
  requestFailure,
  unpackArgs,
  type RequestFailure,
} from "./wire.ts";

interface Active {
  id: number;
  task: Omit<Task, "control">;
  prompting: boolean;
  owner: Owner;
  escalation?: ReturnType<typeof setTimeout>;
  /** Running while the worker is inside ClientApi::Init. */
  connecting?: ReturnType<typeof setTimeout>;
}
interface Owner {
  key: string;
  /** Server and user, without the lane. */
  account: string;
  worker: Worker;
  /** Reusable control/prompt SharedArrayBuffer owned exclusively while `active` runs. */
  control: SharedArrayBuffer;
  word: Int32Array;
  answer: Uint8Array;
  active: Active | undefined;
  queue: Active[];
  /** Set after a logout on this account so the worker reconnects before its next command. */
  reconnectPending: boolean;
}
/** Live connection workers that one host may hold. */
const MAX_WORKERS = 16;
/**
 * Retired workers (still inside a native call that ignored a cancel) that one
 * host may hold besides the live ones. They are counted apart so that stuck
 * connects cannot use up the live cap (R01-12); each one ends when the
 * operating system gives up on its connect (75 s observed on macOS 27.2).
 */
const MAX_RETIRED = 32;
/**
 * How long a worker may take to stop after a cancel before the host retires
 * it. P4API does not poll for cancellation while it connects (a silent or
 * unreachable server), so this does happen. The request is then answered and
 * later requests for that connection get a fresh worker; other connections are
 * never affected.
 */
const CANCEL_GRACE_MS = 2000;
/**
 * How long ClientApi::Init may run before the host gives up on it. libp4x
 * bounds a connect that the server accepts at 10 s, and TLS at 10 s through
 * ssl.client.timeout. Nothing in the public P4API bounds the TCP connect
 * itself: observed with p4 2026.1/3141402 on macOS 27.2, a connect to a
 * blackholed address (10.255.255.1) takes the operating system's 75 s, with or
 * without -v net.maxwait=3, and Init polls no KeepAlive meanwhile. So the host
 * answers after 12 s and retires the worker. RIP4_CONNECT_DEADLINE_MS lowers
 * it, for tests only.
 */
const CONNECT_DEADLINE_MS = Math.min(
  12_000,
  Math.max(500, Number(process.env.RIP4_CONNECT_DEADLINE_MS) || 12_000),
);
const owners = new Map<string, Owner>();
/** Workers still finishing a cancelled native call; shut down when it returns. */
const retired = new Set<Worker>();
const requests = new Map<number, Active>();
let closed = false;
let preloaded = false;
function send(kind: Kind, id: number, body?: Uint8Array): void {
  if (closed) return;
  if (!body || body.length < 4096) {
    process.stdout.write(frame(kind, id, body));
    return;
  }
  const header = Buffer.allocUnsafe(9);
  header.writeUInt32LE(body.length, 0);
  header[4] = kind;
  header.writeUInt32LE(id, 5);
  process.stdout.cork();
  process.stdout.write(header);
  process.stdout.write(body);
  process.stdout.uncork();
}
/** How long `stop` waits for commands to end; the client kills the host after 1 s. */
const STOP_GRACE_MS = 500;
/**
 * Ends the host. P4API runs on threads of libp4x, which a terminated worker
 * leaves running, and process exit destroys P4API's globals under them. So cancel
 * the running commands and give them a moment to end first, and end without that
 * cleanup when a native call still runs: a retired connect can take 75 s.
 */
async function stop(): Promise<never> {
  closed = true;
  const deadline = Date.now() + STOP_GRACE_MS;
  for (const owner of owners.values()) {
    owner.queue.length = 0;
    if (owner.active) cancelActive(owner);
  }
  while (isRunning() && Date.now() < deadline) await new Promise((done) => setTimeout(done, 5));
  exit(0);
}
const isRunning = () => [...owners.values()].some((owner) => owner.active);
function exit(code: number): never {
  // On Windows this is TerminateProcess; neither runs static destructors or atexit.
  if (isRunning() || retired.size > 0) process.kill(process.pid, "SIGKILL");
  process.exit(code);
}
function fatal(error: unknown): never {
  writeSync(2, `rip4 host: ${(error as Error).message}\n`);
  exit(2);
}
process.stdout.on("error", (error: NodeJS.ErrnoException) => {
  if (error.code === "EPIPE") void stop();
  else fatal(error);
});
/** Asks the owner's running command to stop, waking its worker if it waits. */
function cancelActive({ word }: Owner): void {
  Atomics.store(word, Slot.Cancel, 1);
  Atomics.notify(word, Slot.Credit);
  Atomics.notify(word, Slot.Answer);
}
function next(owner: Owner): void {
  owner.active = owner.queue.shift();
  if (!owner.active) return;
  const reconnect = owner.reconnectPending;
  owner.reconnectPending = false;
  // Reset the reusable per-owner control block before handing it to the worker.
  Atomics.store(owner.word, Slot.Cancel, 0);
  Atomics.store(owner.word, Slot.Answer, 0);
  Atomics.store(owner.word, Slot.Credit, WINDOW);
  owner.answer.fill(0);
  const task: Task = {
    ...owner.active.task,
    control: owner.control,
    ...(reconnect ? { reconnect: true } : {}),
  };
  owner.worker.postMessage(task);
}
function finish(active: Active, error?: RequestFailure): void {
  if (active.escalation) clearTimeout(active.escalation);
  if (active.connecting) clearTimeout(active.connecting);
  requests.delete(active.id);
  send(error ? Kind.Error : Kind.Done, active.id, error && json(error));
}

/**
 * Identity of one server connection: everything that P4API binds at connect.
 * Client and cwd are rebound per command; the environment is the host's own.
 */
function account(settings: HostSettings): string {
  const { port, user, charset, host, program, programVersion } = settings;
  return JSON.stringify(
    [port, user, charset, host, program, programVersion].map((value) => value ?? ""),
  );
}
function identity(settings: HostSettings, lane: Lane): string {
  return JSON.stringify([account(settings), lane]);
}

function connection(key: string, settings: HostSettings): Owner {
  let owner = owners.get(key);
  if (owner) return owner;
  if (retired.size >= MAX_RETIRED)
    throw new Error(
      `rip4 host: ${retired.size} connections are still waiting for the operating system to end their connect; try again shortly`,
    );
  if (owners.size >= MAX_WORKERS) {
    const idle = [...owners].find(([, item]) => !item.active && !item.queue.length);
    if (!idle) throw new Error("rip4 host connection limit reached");
    idle[1].worker.postMessage({ shutdown: true });
    owners.delete(idle[0]);
  }
  // Before the first worker, while no other thread uses ffi-rs. A failure is
  // reported to the request, and the next one tries again.
  if (!preloaded) preloadLibrary();
  preloaded = true;
  const workerData = { preloaded };
  const control = new SharedArrayBuffer(12 + ANSWER_BYTES);
  const created: Owner = {
    key,
    account: account(settings),
    reconnectPending: false,
    control,
    word: new Int32Array(control, 0, 3),
    answer: new Uint8Array(control, 12),
    worker: compiled
      ? new Worker(getAsset("session-worker.js", "utf8"), { eval: true, workerData })
      : new Worker(new URL(siblingModule("./session-worker"), import.meta.url), { workerData }),
    active: undefined,
    queue: [],
  };
  owners.set(key, created);
  created.worker.on("error", (error: Error) => fatal(error));
  created.worker.on("message", (data: WorkerEvent) => {
    const active = created.active;
    if (!active) return fatal(new Error("unexpected worker event"));
    switch (data.type) {
      case "output":
        send(Kind.Output, active.id, data.bytes);
        break;
      case "prompt":
        active.prompting = true;
        send(Kind.Prompt, active.id, json({ text: data.text, secret: data.secret }));
        break;
      case "merge":
        active.prompting = true;
        send(Kind.Merge, active.id, json(data.files satisfies MergeFiles));
        break;
      case "connecting":
        active.connecting ??= setTimeout(() => {
          Atomics.store(created.word, Slot.Cancel, 1);
          retire(created, active, {
            message: `rip4: could not connect to ${active.task.settings.port ?? "the server"} within ${CONNECT_DEADLINE_MS / 1000} seconds; its connection was closed`,
            lost: "connect",
          });
        }, CONNECT_DEADLINE_MS);
        break;
      case "connected":
        if (active.connecting) clearTimeout(active.connecting);
        delete active.connecting;
        break;
      case "done":
        if (active.task.command === "logout") {
          // After `logout`, mark every live worker for this account (both lanes) to reconnect.
          for (const candidate of owners.values()) {
            if (candidate.account === created.account) candidate.reconnectPending = true;
          }
        }
        finish(active, data.error);
        next(created);
        break;
    }
  });
  return created;
}

/**
 * The worker did not stop within the grace period, so its native call is
 * still running. Answer the request, route the connection's queue to a fresh
 * worker, and shut the old one down once its call returns.
 */
function retire(
  owner: Owner,
  active: Active,
  failure: RequestFailure = {
    message: "Perforce did not stop after cancellation; its connection was closed",
  },
): void {
  if (owner.active !== active || owners.get(owner.key) !== owner) return;
  owners.delete(owner.key);
  retired.add(owner.worker);
  const worker = owner.worker;
  worker.removeAllListeners("error");
  worker.removeAllListeners("message");
  worker.once("exit", () => {
    retired.delete(worker);
  });
  worker.on("error", () => {
    retired.delete(worker);
    void worker.terminate();
  });
  worker.on("message", (data: WorkerEvent) => {
    if (data.type !== "done") return;
    retired.delete(worker);
    worker.postMessage({ shutdown: true });
  });
  finish(active, failure);
  owner.active = undefined;
  if (!owner.queue.length) return;
  let fresh: Owner;
  try {
    fresh = connection(owner.key, owner.queue[0]!.task.settings);
  } catch (error) {
    for (const queued of owner.queue) finish(queued, requestFailure(error));
    return;
  }
  for (const queued of owner.queue) queued.owner = fresh;
  fresh.queue.push(...owner.queue);
  owner.queue = [];
  if (!fresh.active) next(fresh);
}

interface Request {
  command: string;
  args: unknown;
  settings: HostSettings;
  lane: Lane;
  input?: TaggedRecord;
  progress: boolean;
}
const SETTING_KEYS = new Set([
  "port",
  "user",
  "client",
  "charset",
  "host",
  "cwd",
  "program",
  "programVersion",
  "codePage",
  "systemCodePage",
]);
function validSettings(value: unknown): value is HostSettings {
  return (
    !!value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.entries(value).every(([key, item]) => SETTING_KEYS.has(key) && typeof item === "string")
  );
}
const reader = new FrameReader();
let ready = false;
try {
  for await (const chunk of process.stdin) {
    for (const { kind, id, body } of reader.push(chunk as Buffer)) {
      if (!ready) {
        if (kind !== Kind.Hello || id !== 0 || body.length !== 4 || body.readUInt32LE() !== VERSION)
          throw new Error("incompatible rip4 host protocol");
        ready = true;
        send(Kind.Hello, 0, body);
        continue;
      }
      if (!id) throw new Error("invalid rip4 host request id");
      if (kind === Kind.Run) {
        if (requests.has(id) || requests.size >= 64)
          throw new Error("duplicate or excessive rip4 host request");
        const request = parseJson(body) as Request;
        if (
          !request ||
          typeof request.command !== "string" ||
          !validSettings(request.settings) ||
          (request.lane !== "interactive" && request.lane !== "transfer")
        )
          throw new Error("invalid rip4 host command");
        const task: Omit<Task, "control"> = {
          command: request.command,
          args: unpackArgs(request.args),
          settings: request.settings,
          ...(request.input ? { input: request.input } : {}),
          progress: request.progress === true,
        };
        let owner: Owner;
        try {
          owner = connection(identity(task.settings, request.lane), task.settings);
        } catch (error) {
          send(Kind.Error, id, json(requestFailure(error)));
          continue;
        }
        const active: Active = { id, owner, task, prompting: false };
        requests.set(id, active);
        owner.queue.push(active);
        if (!owner.active) next(owner);
        continue;
      }
      if (kind !== Kind.Credit && kind !== Kind.Cancel && kind !== Kind.Answer)
        throw new Error("invalid rip4 host control frame");
      if (kind !== Kind.Answer && body.length) throw new Error("invalid rip4 host control size");
      const active = requests.get(id);
      // A returned credit/cancel can arrive just after the worker's Done.
      if (!active) continue;
      const { owner } = active;
      const { word } = owner;
      if (kind === Kind.Credit) {
        if (owner.active !== active) continue;
        if (Atomics.add(word, Slot.Credit, 1) >= WINDOW) throw new Error("rip4 host excess credit");
        Atomics.notify(word, Slot.Credit);
      } else if (kind === Kind.Cancel) {
        const queued = owner.queue.indexOf(active);
        if (queued >= 0) {
          owner.queue.splice(queued, 1);
          finish(active);
        } else if (owner.active === active && !active.escalation) {
          cancelActive(owner);
          active.escalation = setTimeout(() => retire(owner, active), CANCEL_GRACE_MS);
        }
      } else {
        if (owner.active !== active || !active.prompting || body.length >= ANSWER_BYTES)
          throw new Error("invalid rip4 host prompt answer");
        active.prompting = false;
        owner.answer.set(body);
        Atomics.store(word, Slot.Answer, body.length + 1);
        Atomics.notify(word, Slot.Answer);
        body.fill(0);
      }
    }
  }
  reader.finish();
  await stop();
} catch (error) {
  fatal(error);
}
