/*
 * The diff worker's entry point: it computes one patch at a time and does
 * nothing else, so jsdiff's time limit measures this diff alone. Hosts start
 * it through `configureDiffWorker` (`diff-engine.ts`): Bun from source, the
 * compiled `rip4` as a named extra entry point, a bundling host as an emitted
 * worker chunk.
 */
import { parentPort } from "node:worker_threads";
import { computePatch, countPatch, READY, type PatchMessage, type PatchReply } from "./patch.ts";

// Sent once the module has loaded: a host's `online` event fires even for a missing entry.
parentPort?.postMessage({ id: READY } satisfies PatchReply);
parentPort?.on("message", (job: PatchMessage) => {
  let reply: PatchReply;
  try {
    const patch = computePatch(job);
    reply =
      patch === undefined
        ? { id: job.id }
        : job.countOnly
          ? { id: job.id, counts: countPatch(patch) }
          : { id: job.id, patch };
  } catch (error) {
    reply = { id: job.id, error: (error as Error).message ?? String(error) };
  }
  parentPort!.postMessage(reply);
});
