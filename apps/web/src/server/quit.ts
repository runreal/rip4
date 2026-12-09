/**
 * Wait for `work` (closing every window) at quit, in steps of `grace` ms. When
 * a step passes with work still unsettled and an operation is still running,
 * `ask` names them and lets the user keep waiting or quit anyway; quitting is
 * never silent while something that cannot be cancelled runs. With nothing
 * named (a stuck cleanup that is not a Perforce operation) the app quits after
 * one step. The question closes itself (its signal aborts) once the work settles.
 */
export async function drain(
  work: Promise<unknown>,
  running: () => readonly string[],
  ask: (labels: readonly string[], signal: AbortSignal) => Promise<"wait" | "quit">,
  grace: number,
): Promise<"settled" | "abandoned"> {
  const done = new AbortController();
  const settled = work.then(
    () => "settled" as const,
    () => "settled" as const,
  );
  void settled.then(() => done.abort());
  for (;;) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const step = new Promise<"slow">((resolve) => {
      timer = setTimeout(() => resolve("slow"), grace);
    });
    const outcome = await Promise.race([settled, step]);
    clearTimeout(timer);
    if (outcome === "settled") return outcome;
    const labels = running();
    if (!labels.length) return "abandoned";
    const answer = await ask(labels, done.signal);
    if (done.signal.aborted) return "settled";
    if (answer === "quit") return "abandoned";
  }
}
