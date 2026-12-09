import { setTimeout as delay } from "node:timers/promises";
// rip4 --web in Playwright Chromium, official loopback, one independent 210-file
// manifest per cold review.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Page } from "playwright";
import { LabServer, seed } from "@rip4/testkit";
import { ProfileStore } from "@rip4/core";
import { WebRun } from "./web.ts";

const trials = 12,
  files = 210,
  long = 3,
  lines = 10_000;
const seconds = Number(process.env.SOAK_SECONDS ?? "0");
assert.ok(Number.isInteger(seconds) && seconds >= 0 && seconds <= 3600);
const timeout = { timeout: 20_000 };
const emit = (message: object) => console.log(JSON.stringify(message));
const p95 = (values: number[]) =>
  [...values].sort((a, b) => a - b)[Math.ceil(0.95 * values.length) - 1]!;
const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b),
    i = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[i]! : (sorted[i - 1]! + sorted[i]!) / 2;
};
const code = (trial: number, file: number, modified: boolean) =>
  Array.from({ length: file < long ? lines : 5 }, (_, i) =>
    modified && i % 18 === 0
      ? `export const SCALE_REVISED_${trial}_${i}_${file} = ${i + 5};\n`
      : `export const base_${trial}_${i}_${file} = ${i};\n`,
  ).join("");
async function prep(server: LabServer) {
  await seed(server);
  const cwd = server.workspaceRoot("dev-main");
  const cmd = (args: string[], stdin?: string) =>
    server.p4(args, { client: "dev-main", cwd, ...(stdin === undefined ? {} : { stdin }) });
  const all: string[][] = [];
  for (let trial = 0; trial < trials; trial++) {
    const dir = `scale12-${String(trial).padStart(2, "0")}`;
    await mkdir(join(cwd, dir), { recursive: true });
    const paths = Array.from(
      { length: files },
      (_, i) => `${dir}/${String(i).padStart(4, "0")}.ts`,
    );
    for (let i = 0; i < paths.length; i += 32)
      await Promise.all(
        paths
          .slice(i, i + 32)
          .map((path, ix) => writeFile(join(cwd, path), code(trial, i + ix, false))),
      );
    for (let i = 0; i < paths.length; i += 96)
      await cmd(["add", "-t", "text", ...paths.slice(i, i + 96)]);
    all.push(paths);
  }
  const base = (
    await cmd(
      ["change", "-i"],
      "Change: new\n\nClient: dev-main\n\nUser: dev\n\nDescription:\n\tScale base\n",
    )
  ).stdout.match(/Change (\d+) created/)?.[1];
  assert.ok(base);
  for (const paths of all)
    for (let i = 0; i < paths.length; i += 96)
      await cmd(["reopen", "-c", base, ...paths.slice(i, i + 96)]);
  await cmd(["submit", "-c", base]);
  for (const [trial, paths] of all.entries()) {
    const label = `Scale review ${String(trial).padStart(2, "0")}`;
    const change = (
      await cmd(
        ["change", "-i"],
        `Change: new\n\nClient: dev-main\n\nUser: dev\n\nDescription:\n\t${label}\n`,
      )
    ).stdout.match(/Change (\d+) created/)?.[1];
    assert.ok(change);
    for (let i = 0; i < paths.length; i += 96)
      await cmd(["edit", "-c", change, ...paths.slice(i, i + 96)]);
    for (let i = 0; i < paths.length; i += 32)
      await Promise.all(
        paths
          .slice(i, i + 32)
          .map((path, ix) => writeFile(join(cwd, path), code(trial, i + ix, true))),
      );
  }
}
/**
 * Resident memory of the rip4 server's process tree plus the browser's (the
 * Chromium Playwright launched, a child of this process): together what the
 * packaged app's one process tree used to be.
 */
function processTree(server: number) {
  const { status, stdout } = spawnSync("/bin/ps", ["-axo", "pid=,ppid=,rss=,comm="], {
    encoding: "utf8",
  });
  assert.equal(status, 0);
  const rows = stdout
    .trim()
    .split("\n")
    .map((line) => {
      const [pid, ppid, rss, ...command] = line.trim().split(/\s+/);
      return { pid: Number(pid), ppid: Number(ppid), rss: Number(rss), command: command.join(" ") };
    });
  const browsers = rows
    .filter((row) => row.ppid === process.pid && /chrom|headless_shell/i.test(row.command))
    .map((row) => row.pid);
  assert.ok(browsers.length > 0, "the browser process was not found");
  const tree = new Set([server, ...browsers]);
  for (let wrote = true; wrote;) {
    wrote = false;
    for (const { pid, ppid } of rows)
      if (pid && ppid && tree.has(ppid) && !tree.has(pid)) {
        tree.add(pid);
        wrote = true;
      }
  }
  const rss =
    rows.filter(({ pid }) => pid && tree.has(pid)).reduce((x, row) => x + (row.rss || 0), 0) / 1024;
  assert.ok(rss > 0 && tree.size >= 4, JSON.stringify({ rss, size: tree.size }));
  return { rss: Math.round(rss * 100) / 100, processes: tree.size };
}
async function shown(page: Page, i: number) {
  const button = page.getByRole("button", {
    name: new RegExp(`Scale review ${String(i).padStart(2, "0")}`),
  });
  const start = performance.now();
  await button.click(timeout);
  await page.getByText(`SCALE_REVISED_${i}_0_0`, { exact: true }).first().waitFor(timeout);
  return performance.now() - start;
}
async function scroll(page: Page) {
  const list = page.locator(".patch-scroll");
  const current = () =>
    page.evaluate(() => {
      const el = document.querySelector(".patch-scroll"),
        frame = el?.querySelector("diffs-container");
      return {
        scroll: el?.scrollTop ?? 0,
        line: frame?.shadowRoot?.querySelector("[data-line]")?.getAttribute("data-line") ?? "",
      };
    });
  await list.hover(timeout);
  const before = await current();
  const start = performance.now();
  await page.mouse.wheel(0, 4600);
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline) {
    const next = await current();
    if (next.scroll > before.scroll && next.line && before.line !== next.line)
      return performance.now() - start;
    await delay(8);
  }
  throw new Error(
    `Scroll did not render new rows: ${JSON.stringify({ before, next: await current() })}`,
  );
}

const server = await LabServer.start();
try {
  emit({ event: "setup", files, lines, long, trials, seconds });
  await prep(server);
  emit({ event: "fixture-ready" });
  const dir = join(server.base, "scale profiles");
  await new ProfileStore(join(dir, "connections.json")).save({
    name: "Scale fixture",
    port: server.p4port,
    user: "dev",
    client: "dev-main",
  });
  const run = await WebRun.start({
    env: { ...server.env({ client: "dev-main" }), RIP4_CONFIG_DIR: dir },
    base: server.base,
    consent: (shown) =>
      shown.kind === "local-root" && shown.detail.includes(server.base + "/ws/") ? true : undefined,
  });
  try {
    const page = run.page;
    await page.getByRole("button", { name: /^Scale fixture/ }).click(timeout);
    await page.getByText("now with shouting", { exact: false }).first().waitFor(timeout);
    await page.locator("html[data-highlighted=worker]").waitFor(timeout);
    const renders: number[] = [],
      scrolls: number[] = [];
    for (let i = 0; i < trials; i++) {
      const first = await shown(page, i);
      const count = (await run.state(page)).counts.files;
      assert.equal(count, files);
      const wheel = await scroll(page);
      renders.push(first);
      scrolls.push(wheel);
      emit({ event: "trial", i, first, wheel, count });
    }
    const cap = { renderMedian: 500, renderP95: 500, scrollP95: 85, rssMiB: 1450, growthMiB: 384 };
    const measured = {
      renderMedian: median(renders),
      renderP95: p95(renders),
      scrollP95: p95(scrolls),
    };
    emit({ event: "interactions", ...measured, cap });
    assert.ok(
      measured.renderMedian < cap.renderMedian &&
        measured.renderP95 < cap.renderP95 &&
        measured.scrollP95 < cap.scrollP95,
      JSON.stringify(measured),
    );
    if (seconds) {
      const pid = run.child.pid!,
        start = performance.now(),
        baseline = processTree(pid);
      let last = -Infinity,
        top = baseline.rss,
        cycles = 0;
      do {
        await shown(page, cycles % trials);
        await scroll(page);
        cycles++;
        if (performance.now() - last >= 15_000) {
          const sample = processTree(pid);
          top = Math.max(top, sample.rss);
          emit({ event: "rss", elapsed: (performance.now() - start) / 1000, cycles, ...sample });
          last = performance.now();
        }
        await delay(1500);
      } while (performance.now() - start < seconds * 1000);
      const end = processTree(pid);
      top = Math.max(top, end.rss);
      const growth = top - baseline.rss;
      emit({
        event: "soak-complete",
        seconds: (performance.now() - start) / 1000,
        cycles,
        baseline,
        topMiB: top,
        end,
        growthMiB: growth,
        cap,
      });
      assert.ok(
        top <= cap.rssMiB && growth <= cap.growthMiB,
        `RSS exceeded limits: ${top} / ${growth} MiB`,
      );
    }
    assert.deepEqual(
      run.consents.map((shown) => shown.kind),
      ["local-root"],
    );
    assert.equal(await run.stop(), 0);
  } finally {
    await run.stop().catch(() => undefined);
  }
} catch (error) {
  emit({ event: "error", message: (error as Error).message });
  throw error;
} finally {
  await server.stop();
}
