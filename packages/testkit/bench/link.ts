// Test-only opaque TCP latency relay. Never decodes, persists or displays packet contents.
import { createServer, connect, type Socket } from "node:net";
import { once } from "node:events";

const WINDOW = 8 * 1024 * 1024;
export async function delayedLink(target: number, oneWayMs: number) {
  if (!Number.isFinite(oneWayMs) || oneWayMs < 0 || oneWayMs > 250)
    throw new Error("Unsafe or invalid lab delay");
  const sockets = new Set<Socket>();
  let connections = 0,
    towardsServer = 0,
    towardsClient = 0,
    peak = 0,
    inFlight = 0;
  function direction(src: Socket, dst: Socket, count: (n: number) => void) {
    const queue: { at: number; chunk: Buffer | undefined }[] = [];
    let cursor = 0,
      wait: ReturnType<typeof setTimeout> | undefined,
      backpressure = false,
      bytes = 0,
      paused = false;
    function schedule() {
      if (wait || backpressure || src.destroyed || dst.destroyed || cursor >= queue.length) return;
      const row = queue[cursor]!;
      wait = setTimeout(
        () => {
          wait = undefined;
          const now = performance.now();
          while (cursor < queue.length && queue[cursor]!.at <= now + 0.15 && !backpressure) {
            const step = queue[cursor++]!;
            if (!step.chunk) {
              dst.end();
              break;
            }
            bytes -= step.chunk.length;
            inFlight -= step.chunk.length;
            if (!dst.write(step.chunk)) backpressure = true;
          }
          if (cursor === queue.length) {
            queue.length = 0;
            cursor = 0;
          } else if (cursor > 1024) {
            queue.splice(0, cursor);
            cursor = 0;
          }
          if (paused && bytes < WINDOW / 2) {
            paused = false;
            src.resume();
          }
          schedule();
        },
        Math.max(0, row.at - performance.now()),
      );
    }
    src.on("data", (chunk: Buffer) => {
      count(chunk.length);
      if (oneWayMs === 0) {
        if (!dst.write(chunk)) {
          src.pause();
          dst.once("drain", () => src.resume());
        }
        return;
      }
      queue.push({ at: performance.now() + oneWayMs, chunk });
      bytes += chunk.length;
      inFlight += chunk.length;
      peak = Math.max(peak, inFlight);
      if (bytes >= WINDOW) {
        paused = true;
        src.pause();
      }
      schedule();
    });
    src.once("end", () => {
      if (oneWayMs === 0) dst.end();
      else {
        queue.push({ at: performance.now() + oneWayMs, chunk: undefined });
        schedule();
      }
    });
    dst.on("drain", () => {
      backpressure = false;
      schedule();
    });
    src.once("close", () => {
      if (wait) clearTimeout(wait);
      inFlight -= bytes;
      bytes = 0;
      queue.length = 0;
    });
  }
  const server = createServer({ allowHalfOpen: true }, (client) => {
    connections++;
    const upstream = connect({ host: "127.0.0.1", port: target, allowHalfOpen: true });
    for (const [socket, peer] of [
      [client, upstream],
      [upstream, client],
    ] as const) {
      sockets.add(socket);
      socket.setNoDelay(true);
      socket.on("error", () => peer.destroy());
      socket.once("close", () => {
        sockets.delete(socket);
        peer.destroy();
      });
    }
    direction(client, upstream, (n) => {
      towardsServer += n;
    });
    direction(upstream, client, (n) => {
      towardsClient += n;
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No lab relay address");
  return {
    port: address.port,
    p4port: `127.0.0.1:${address.port}`,
    stats: () => ({ connections, towardsServer, towardsClient, peakQueuedBytes: peak }),
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((done) => server.close(() => done()));
    },
  };
}
export function percentile(values: readonly number[], p: number) {
  if (!values.length) throw new Error("No performance samples");
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)]!;
}
export async function calibrate(oneWay: number) {
  const echo = createServer((socket) => socket.pipe(socket));
  echo.listen(0, "127.0.0.1");
  await once(echo, "listening");
  const addr = echo.address();
  if (!addr || typeof addr === "string") throw new Error("No calibration endpoint");
  const link = await delayedLink(addr.port, oneWay);
  const socket = connect(link.port, "127.0.0.1");
  socket.setNoDelay(true);
  await once(socket, "connect");
  try {
    const times: number[] = [];
    for (let i = 0; i < 7; i++) {
      const started = performance.now();
      socket.write(Uint8Array.of(i));
      await once(socket, "data");
      times.push(performance.now() - started);
    }
    return { medianMs: percentile(times, 0.5), p95Ms: percentile(times, 0.95) };
  } finally {
    socket.destroy();
    await link.close();
    await new Promise<void>((done) => echo.close(() => done()));
  }
}
