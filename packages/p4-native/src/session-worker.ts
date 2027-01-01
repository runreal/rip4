import { parentPort, workerData } from "node:worker_threads";
import { FfiConnection, RunStatus } from "./ffi-transport.ts";
import { P4ConnectionError } from "@rip4/p4";
import { requestFailure } from "./wire.ts";
import { Slot, type Task, type WorkerEvent } from "./session-control.ts";

let connection: FfiConnection | undefined;
/** When the server last answered on this connection. */
let answeredAt = 0;
/**
 * Firewalls, VPNs and proxies end quiet connections, few of them sooner than after 30 seconds.
 * RIP4_IDLE_CHECK_MS lowers it, for tests.
 */
const IDLE_CHECK_MS = Math.min(10_000, Number(process.env.RIP4_IDLE_CHECK_MS) || 10_000);
/** Many of them tell neither side, and the operating system then waits for minutes. */
const IDLE_ANSWER_MS = 3_000;
const port = parentPort;
if (!port) throw new Error("rip4 session worker must run inside a worker thread");
// Opening the library here would race with the other workers (see preloadLibrary).
if ((workerData as { preloaded?: boolean } | null)?.preloaded !== true)
  throw new Error("rip4 session worker needs libp4x preloaded by its host");

function post(event: WorkerEvent, transfer?: ArrayBuffer[]): void {
  if (transfer) port!.postMessage(event, transfer);
  else port!.postMessage(event);
}

/**
 * Opens the connection and tells the host while ClientApi::Init runs, so the
 * host can bound a connect that P4API does not (R01-12: a TCP connect to a
 * host that never answers SYN). A cancelled connect is not an error.
 */
function connect(target: FfiConnection, task: Task): void {
  const word = new Int32Array(task.control, 0, 3);
  post({ type: "connecting" });
  try {
    target.connect(task.settings, word);
    answeredAt = performance.now();
  } catch (error) {
    if (Atomics.load(word, Slot.Cancel) === 0) throw error;
  }
  post({ type: "connected" });
}

/**
 * Whether a connection that was quiet for a while still answers. A command sent on a dropped
 * one fails and must not be sent again, since it may have changed something; this one changes
 * nothing and says so before the real command is sent.
 */
function answers(target: FfiConnection, { settings }: Task, word: Int32Array): boolean {
  if (performance.now() - answeredAt < IDLE_CHECK_MS) return true;
  const ignore = () => true;
  const refuse = () => undefined;
  try {
    const status = target.run(
      settings,
      "info",
      ["-s"],
      undefined,
      false,
      ignore,
      word,
      refuse,
      IDLE_ANSWER_MS,
    );
    if (status !== RunStatus.Complete) return false;
    answeredAt = performance.now();
    return true;
  } catch {
    return false;
  }
}

port.on("message", (data: Task | { shutdown: true }) => {
  if ("shutdown" in data) {
    connection?.reset();
    port.close();
    process.exit(0);
  }
  const word = new Int32Array(data.control, 0, 3);
  const answer = new Uint8Array(data.control, word.byteLength);
  const alive = () => Atomics.load(word, Slot.Cancel) === 0;
  const output = (chunk: Uint8Array<ArrayBuffer>) => {
    while (alive()) {
      const credits = Atomics.load(word, Slot.Credit);
      if (credits && Atomics.compareExchange(word, Slot.Credit, credits, credits - 1) === credits) {
        // The chunk owns its whole buffer (FfiConnection.run), so transfer it.
        post({ type: "output", bytes: chunk }, [chunk.buffer]);
        return true;
      }
      // A finite wait also closes the load/wait race on a separate cancel flag.
      Atomics.wait(word, Slot.Credit, 0, 25);
    }
    return false;
  };
  try {
    if (data.reconnect) connection?.reset();
    connection ??= new FfiConnection();
    if (alive() && connection.connected && !answers(connection, data, word)) connection.reset();
    if (alive() && !connection.connected) connect(connection, data);
    if (alive()) {
      const status = connection.run(
        data.settings,
        data.command,
        data.args,
        data.input,
        data.progress,
        output,
        word,
        (prompt) => {
          post(
            prompt.kind === "merge"
              ? { type: "merge", files: prompt.files }
              : { type: "prompt", text: prompt.text, secret: prompt.secret },
          );
          while (alive()) {
            const ready = Atomics.load(word, Slot.Answer);
            if (ready) {
              const value = answer.slice(0, ready - 1);
              answer.fill(0);
              Atomics.store(word, Slot.Answer, 0);
              return value;
            }
            Atomics.wait(word, Slot.Answer, 0, 25);
          }
          return undefined;
        },
      );
      if (status === RunStatus.Complete) {
        answeredAt = performance.now();
      } else if (status === RunStatus.Stopped) {
        connection.reset();
      } else {
        connection.reset();
        if (status === RunStatus.Oversize)
          throw new Error(
            "Perforce sent an output record larger than rip4's 16 MiB bound; the command was stopped",
          );
        if (status === RunStatus.Backlog)
          throw new Error(
            "Parallel transfer left more than 16 MiB of messages waiting to be read; the command was stopped",
          );
        if (alive()) {
          if (status === RunStatus.Disconnected) {
            // Reconnect at most once for future commands. Never replay the
            // interrupted command: it may have applied writes before dropping.
            try {
              connect(connection, data);
            } catch {}
            throw new P4ConnectionError(
              "command",
              "P4API connection dropped; command not replayed",
            );
          }
          throw new Error("P4API stream interrupted");
        }
      }
    }
    post({ type: "done" });
  } catch (error) {
    connection?.reset();
    post({ type: "done", error: requestFailure(error) });
  }
});
