// Runs the real rip4 view, shell and connection manager in-process against the
// extreme p4d started by serve.ts, on the headless `tui` test app.
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";

const scratch = mkdtempSync(join(tmpdir(), "rip4-extreme-"));
// Before any rip4 module computes a default path: nothing here reads the developer's own config.
process.env.RIP4_CONFIG_DIR = scratch;

const { ConnectionManager, ProfileStore, ShellController, UiStateStore } =
  await import("@rip4/core");
const { CliTransport } = await import("@rip4/p4");
const { SidecarTransport } = await import("@rip4/p4-native");
const { locateToolchain } = await import("@rip4/testkit");
const { createTestApp } = await import("tui");
const { createProtoView } = await import("../../../apps/tui/src/view.ts");
const { STATE } = await import("./paths.ts");

export const state = JSON.parse(readFileSync(STATE, "utf8"));

export interface Sample {
  name: string;
  ms: number;
  /** Longest single event-loop stall while the step ran. */
  stallMs: number;
  note?: string;
}

export async function boot(
  options: { transport?: "native" | "cli"; columns?: number; rows?: number } = {},
) {
  const transport = options.transport ?? "native";
  const toolchain = await locateToolchain({ verify: false });
  const open =
    transport === "cli"
      ? (settings: object) => new CliTransport({ ...settings, executable: toolchain.p4 } as never)
      : (settings: object) => SidecarTransport.open(settings as never);
  const manager = new ConnectionManager(open as never, {
    store: new ProfileStore(join(scratch, "connections.json")),
    shell: new ShellController(new UiStateStore(join(scratch, `ui-${transport}.json`))),
    cwd: state.cwd,
    env: state.env,
  });
  const shell = manager.shell;
  const { view, keys } = createProtoView({
    shell,
    profiles: manager,
    bindings: {},
    onQuit: () => {},
    onCopy: () => {},
  });
  const columnsN = options.columns ?? 200;
  const rowsN = options.rows ?? 56;
  const app = createTestApp({ view, keys, columns: columnsN, rows: rowsN });
  let dirty = true;
  const mark = () => {
    dirty = true;
  };
  manager.subscribe(mark);
  shell.subscribe(mark);
  manager.notices.subscribe(mark);
  shell.operations.subscribe(mark);

  const frames: number[] = [];
  /** One full redraw, timed: what a key press or a store change costs on screen. */
  const frame = () => {
    const start = performance.now();
    app.frame.redraw();
    app.settle();
    const ms = performance.now() - start;
    frames.push(ms);
    dirty = false;
    return ms;
  };
  const screen = () => app.screen().join("\n");
  const stalls = monitorEventLoopDelay({ resolution: 1 });
  stalls.enable();
  const samples: Sample[] = [];
  let onFrame: (() => Promise<void>) | undefined;

  /** Redraw until `done` holds; the time is from the call to the frame that shows it. */
  async function until(
    name: string,
    done: () => boolean,
    timeoutMs = 120_000,
    begun = performance.now(),
  ) {
    stalls.reset();
    for (;;) {
      if (dirty) {
        frame();
        await onFrame?.();
      }
      if (done()) break;
      if (performance.now() - begun > timeoutMs) {
        throw new Error(`${name}: not reached in ${timeoutMs} ms\n${screen()}`);
      }
      await delay(1);
    }
    const sample: Sample = {
      name,
      ms: performance.now() - begun,
      stallMs: stalls.max / 1e6,
    };
    samples.push(sample);
    return sample;
  }
  /** Press keys, then wait for `done`. */
  async function act(
    name: string,
    keysToPress: string | string[],
    done: () => boolean,
    timeoutMs?: number,
  ) {
    const begun = performance.now();
    for (const key of [keysToPress].flat()) app.press(key);
    dirty = true;
    return until(name, done, timeoutMs, begun);
  }
  /** Send raw terminal input bytes (e.g. `"+"`), then wait for `done`. */
  async function actInput(name: string, raw: string, done: () => boolean, timeoutMs?: number) {
    const begun = performance.now();
    app.input(raw);
    dirty = true;
    return until(name, done, timeoutMs, begun);
  }
  /** Press one key `count` times, a full redraw after each; returns per-frame ms. */
  async function scrub(name: string, key: string, count: number, pauseMs = 0) {
    const times: number[] = [];
    let changed = 0;
    // Text plus cell backgrounds, so a cursor that moves inside the page counts as a change.
    const signature = () => {
      let styles = "";
      for (let y = 0; y < rowsN; y++)
        for (let x = 0; x < columnsN; x += 5) {
          const cell = app.cell(x, y);
          styles += `${String(cell.bg)}${cell.inverse ? "!" : ""},`;
        }
      return screen() + styles;
    };
    let previous = signature();
    for (let i = 0; i < count; i++) {
      const start = performance.now();
      app.press(key);
      app.frame.redraw();
      app.settle();
      times.push(performance.now() - start);
      const now = signature();
      if (now !== previous) changed++;
      previous = now;
      await onFrame?.();
      if (pauseMs) await delay(pauseMs);
    }
    const sorted = [...times].sort((a, b) => a - b);
    const p = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))]!;
    const result = { name, count, changed, p50: p(0.5), p95: p(0.95), max: sorted.at(-1)! };
    return result;
  }
  const settleFor = async (ms: number) => {
    const end = performance.now() + ms;
    while (performance.now() < end) {
      if (dirty) {
        frame();
        await onFrame?.();
      }
      await delay(2);
    }
  };
  return {
    transport,
    manager,
    shell,
    app,
    frame,
    screen,
    until,
    act,
    actInput,
    scrub,
    settleFor,
    samples,
    frames,
    markDirty: mark,
    setOnFrame: (callback: typeof onFrame) => {
      onFrame = callback;
    },
    async close() {
      stalls.disable();
      manager.cancel();
      await manager.close();
    },
  };
}
