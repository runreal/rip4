import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { boot } from "./drive.ts";
import { state } from "./drive.ts";

type Driver = Awaited<ReturnType<typeof boot>>;
export interface Hooks {
  /** Shown as the caption in the video; the bench ignores it. */
  caption(text: string): Promise<void>;
  /** A pause for the viewer; the bench passes 0. */
  hold(ms: number): Promise<void>;
  scrubPause: number;
  log(line: string): void;
}
export interface Report {
  steps: { name: string; ms: number; stallMs: number; note?: string }[];
  scrubs: { name: string; count: number; changed: number; p50: number; p95: number; max: number }[];
  checks: { name: string; pass: boolean; detail: string }[];
}

export async function scenario(t: Driver, hooks: Hooks, only?: Set<string>): Promise<Report> {
  const report: Report = { steps: [], scrubs: [], checks: [] };
  const snap = () => t.shell.getSnapshot();
  const want = (section: string) => !only || only.has(section);
  const step = async (
    promise: Promise<{ name: string; ms: number; stallMs: number }>,
    note?: () => string,
  ) => {
    const sample = await promise;
    const row = { ...sample, ...(note ? { note: note() } : {}) };
    report.steps.push(row);
    hooks.log(
      `step  ${row.name.padEnd(46)} ${row.ms.toFixed(0).padStart(7)} ms  stall ${row.stallMs.toFixed(0).padStart(5)} ms  ${row.note ?? ""}`,
    );
    await hooks.caption(`${row.name}: ${row.ms.toFixed(0)} ms${row.note ? ` · ${row.note}` : ""}`);
    return row;
  };
  const scrub = async (name: string, key: string, count: number) => {
    const result = await t.scrub(name, key, count, hooks.scrubPause);
    report.scrubs.push(result);
    hooks.log(
      `scrub ${name.padEnd(46)} x${String(count).padEnd(4)} moved ${String(result.changed).padEnd(4)} p50 ${result.p50.toFixed(2)}  p95 ${result.p95.toFixed(2)}  max ${result.max.toFixed(2)} ms`,
    );
    await hooks.caption(
      `${name}: ${count} frames, p95 ${result.p95.toFixed(1)} ms, max ${result.max.toFixed(1)} ms`,
    );
    return result;
  };
  const check = (name: string, pass: boolean, detail: string) => {
    report.checks.push({ name, pass, detail });
    hooks.log(`check ${pass ? "PASS" : "FAIL"}  ${name}: ${detail}`);
  };
  const loaded = () => {
    const s = snap();
    return !s.reviewLoading && !!s.reviewFile && !!s.reviewDiffs[s.reviewFile];
  };
  const fileEnds = (suffix: string) => (snap().reviewFile ?? "").endsWith(suffix);
  /** A diff reload drops keyboard focus out of the diff pane (reported); a user presses 4 again. */
  let refocused = 0;
  const refocusDiff = async () => {
    if (t.app.focused() === "diff/content") return;
    refocused++;
    await t.act("refocus diff", "4", () => t.app.focused() === "diff/content", 5_000);
  };

  // A. Connect and load the queue.
  await hooks.caption(
    `p4d ${state.release}: ${state.counts.files.toLocaleString()} files, ${state.counts.pending.toLocaleString()} pending, ${state.counts.shelved} shelved, ${state.counts.submitted.toLocaleString()} submitted changelists`,
  );
  const begun = performance.now();
  const starting = t.manager.start().catch((cause: unknown) => t.manager.report(cause));
  await step(
    t.until(
      "connect + load queue",
      () => snap().status === "ready" && snap().queue.length > 0,
      120_000,
      begun,
    ),
    () => `${snap().queue.length.toLocaleString()} rows via ${snap().transport}`,
  );
  await starting;
  await step(t.until("first review diff on screen", loaded));
  check(
    "queue holds dev's pending and every shelf",
    snap().queue.length >= 4_600,
    `${snap().queue.length} rows`,
  );
  await hooks.hold(1200);

  if (want("changes")) {
    // B. Scrub the changes list: each row opens a review.
    await t.act("focus changes", "2", () => true);
    await scrub("changes: arrow down (review opens per row)", "down", 150);
    await step(t.until("review settles after scrub", loaded));
    await scrub("changes: page down", "pagedown", 60);
    await step(t.act("changes: jump to last row (G)", "G", loaded), () => snap().selected ?? "");
    await hooks.hold(600);
    await step(t.act("changes: jump to first row (g)", "g", loaded));
    // C. Filter 4,604 rows.
    const filterStart = performance.now();
    t.app.press("/");
    t.app.type("MEGA");
    t.markDirty();
    await step(
      t.until(
        "changes: filter 'MEGA'",
        () => t.screen().includes("MEGA: engine-wide"),
        30_000,
        filterStart,
      ),
    );
    await step(
      t.act(
        "open mega changelist: manifest",
        "enter",
        () => (snap().review?.files.length ?? 0) > 5_000,
        120_000,
      ),
      () => `${snap().review?.files.length.toLocaleString()} files`,
    );
    await step(t.until("mega changelist: first diff", loaded));
    hooks.log(t.screen().split("\n").slice(0, 40).join("\n"));
  }

  const currentDiff = () =>
    snap().reviewFile ? snap().reviewDiffs[snap().reviewFile!] : undefined;
  const dump = (from = 0, to = 56) =>
    hooks.log(
      t
        .screen()
        .split("\n")
        .slice(from, to)
        .map((line) => line.slice(0, 200))
        .join("\n"),
    );
  const openMega = async () => {
    if (snap().review?.files.length === state.counts.megaOpened) return;
    t.app.press("2");
    t.app.press("escape");
    t.app.press("/");
    t.app.type("MEGA");
    t.markDirty();
    await t.until("filter", () => t.screen().includes("MEGA: engine-wide"));
    await t.act("open mega", "enter", () => (snap().review?.files.length ?? 0) > 5_000 && loaded());
  };

  if (want("files")) {
    await openMega();
    await t.act("focus files", "3", () => true);
    await scrub("files: arrow down (diff loads per row)", "down", 300);
    await step(t.until("files: diff settles after scrub", loaded), () => snap().reviewFile ?? "");
    await scrub("files: page down", "pagedown", 100);
    await step(
      t.act("files: jump to last of 5,305 (G)", "G", loaded),
      () => snap().reviewFile ?? "",
    );
    await scrub("files: arrow up", "up", 200);
    await step(
      t.until("50,000-line file h3.ts: diff ready", () => loaded() && fileEnds("h3.ts")),
      () => `${currentDiff()?.patch?.length.toLocaleString()} chars of patch`,
    );
    await hooks.hold(800);
    await step(
      t.act("50,000-line file h2.ts: diff ready", "up", () => loaded() && fileEnds("h2.ts")),
    );
    await step(
      t.act("50,000-line file h1.ts: diff ready", "up", () => loaded() && fileEnds("h1.ts")),
    );
    await step(
      t.act(
        "200,000-line file giant.ts: diff ready",
        "up",
        () => loaded() && fileEnds("giant.ts"),
        120_000,
      ),
      () =>
        `${currentDiff()?.patch?.length.toLocaleString()} chars of patch, +${snap().reviewCounts[snap().reviewFile!]?.additions} -${snap().reviewCounts[snap().reviewFile!]?.deletions}`,
    );
    await hooks.hold(800);
  }

  if (want("diff")) {
    await openMega();
    const select = async (suffix: string) => {
      const key = snap().review!.files.find((file) => file.identity.key.endsWith(suffix))!.identity
        .key;
      if (snap().reviewFile !== key) await t.shell.selectReviewFile(key);
      await t.until(`select ${suffix}`, () => loaded() && fileEnds(suffix));
    };
    // The 200,000-line file is over the review engine's inline limit: it must say so, at once.
    if (!fileEnds("giant.ts")) await select("giant.ts");
    check(
      "200,000-line file is refused inline, not rendered",
      /Large file, no inline diff/.test(t.screen()),
      currentDiff()?.summary ?? "no summary",
    );
    await t.act("focus diff", "4", () => true);
    t.app.press("M");
    t.markDirty();
    await t.settleFor(50);
    check(
      "semantic toggle on a file with no patch names the reason",
      /oversized/i.test(t.screen()),
      /Semantic[^│\n]*/.exec(t.screen())?.[0]?.trim() ?? "no semantic message on screen",
    );
    t.app.press("M");
    await hooks.hold(600);

    if (!fileEnds("h1.ts"))
      await step(
        t.act(
          "next file (]): 50,000-line h1.ts, 500 hunks",
          "]",
          () => loaded() && fileEnds("h1.ts"),
        ),
      );
    const mode = () => /\[[A-Z·:]+(?: [A-Z:]+)*\]/.exec(t.screen())?.[0] ?? "";
    check(
      "keyboard focus stays in the diff pane when the file changes (])",
      t.app.focused() === "diff/content",
      `focus is on ${t.app.focused()}`,
    );
    await refocusDiff();
    await scrub("diff h1.ts (500 hunks): page down", "pagedown", 70);
    await step(t.act("diff h1.ts: jump to top (home)", "home", () => true));
    await scrub("diff h1.ts: line down", "down", 300);
    await scrub("diff h1.ts: next hunk (n)", "n", 300);
    await step(t.act("diff h1.ts: jump to end (G)", "G", () => true));
    await t.act("home", "home", () => true);
    await step(
      t.act("diff h1.ts: cycle layout (v)", "v", () => true),
      mode,
    );
    await scrub("diff h1.ts: page down, second layout", "pagedown", 70);
    await step(
      t.act("diff h1.ts: cycle layout (v)", "v", () => true),
      mode,
    );
    await t.act("home", "home", () => true);
    await scrub("diff h1.ts: page down, third layout", "pagedown", 70);
    await t.act("back to auto", "v", () => true);
    await t.act("home", "home", () => true);
    const search = async (name: string, needle: string) => {
      const start = performance.now();
      t.app.press("/");
      for (let i = 0; i < 24; i++) t.app.press("backspace");
      t.app.type(needle);
      t.app.press("enter");
      t.markDirty();
      await step(
        t.until(name, () => true, 60_000, start),
        () => t.screen().split("\n").at(-1)!.trim().slice(0, 90),
      );
    };
    await search("diff h1.ts: search 'rev 2' (500 matches)", "rev 2");
    await scrub("diff h1.ts: next match (f6)", "f6", 100);
    t.app.press("escape");
    const before = currentDiff();
    await step(
      t.actInput(
        "diff h1.ts: expand context to 15 (+)",
        "+",
        () => loaded() && currentDiff() !== before,
        120_000,
      ),
      () => `${currentDiff()?.patch?.length.toLocaleString()} chars of patch`,
    );
    await refocusDiff();
    const before15 = currentDiff();
    await step(
      t.actInput(
        "diff h1.ts: expand to whole file (+)",
        "+",
        () => loaded() && currentDiff() !== before15,
        120_000,
      ),
      () =>
        `${currentDiff()?.patch?.length.toLocaleString()} chars, ${currentDiff()?.patch?.split("\n").length.toLocaleString()} lines of patch`,
    );
    await refocusDiff();
    await step(t.act("whole-file diff: first frame", "home", () => true));
    await scrub("whole-file diff (50,000 rows): page down", "pagedown", 300);
    await step(t.act("whole-file diff: jump to end (G)", "G", () => true));
    await step(
      t.act("whole-file diff: cycle layout (v)", "v", () => true),
      mode,
    );
    await scrub("whole-file diff: page up, second layout", "pageup", 200);
    await t.act("layout", "v", () => true);
    await t.act("layout", "v", () => true);
    await search("whole-file diff: search 'h1_step_4999'", "h1_step_4999");
    t.app.press("escape");
    await step(
      t.act("whole-file diff: semantic toggle (M)", "M", () => true),
      () => `${mode()} ${/Semantic[^│\n]*/.exec(t.screen())?.[0]?.trim().slice(0, 70) ?? ""}`,
    );
    await t.act("semantic off", "M", () => true);
    const beforeFile = currentDiff();
    await step(
      t.actInput(
        "diff h1.ts: back to 3 lines of context (+)",
        "+",
        () => loaded() && currentDiff() !== beforeFile,
        120_000,
      ),
    );
    await refocusDiff();
    const beforeWs = currentDiff();
    await step(
      t.act(
        "diff h1.ts: ignore whitespace (i)",
        "i",
        () => loaded() && currentDiff() !== beforeWs,
        120_000,
      ),
    );
    const beforeWs2 = currentDiff();
    await t.act("whitespace back", "i", () => loaded() && currentDiff() !== beforeWs2, 120_000);
    await refocusDiff();
    await t.act("home", "home", () => true);
    await step(
      t.act("semantic view of h1.ts, 4,000-line patch (M)", "M", () => true),
      () => `${mode()} ${/Semantic[^│\n]*/.exec(t.screen())?.[0]?.trim().slice(0, 70) ?? ""}`,
    );
    await scrub("diff h1.ts semantic: page down", "pagedown", 70);
    await hooks.hold(800);
    await t.act("semantic off", "M", () => true);
  }

  if (want("continuous")) {
    await openMega();
    await refocusDiff();
    await step(t.act("continuous multi-file view of 5,305 files (C)", "C", () => true));
    await t.settleFor(1500);
    await scrub("continuous: page down", "pagedown", 150);
    await t.settleFor(1500);
    const notLoaded = (t.screen().match(/not loaded/gi) ?? []).length;
    check(
      "continuous view loads the files it scrolls to",
      notLoaded === 0,
      `${notLoaded} "not loaded" placeholders on screen after settling; ${Object.keys(snap().reviewDiffs).length} diffs loaded`,
    );
    dump(0, 30);
    await t.act("continuous off", "C", () => true);
  }

  if (want("history")) {
    await step(
      t.act(
        "submitted history dialog (h)",
        "h",
        () => /integration step|Import the big tree/.test(t.screen()),
        60_000,
      ),
    );
    dump(14, 44);
    await scrub("history: extend range (shift+down)", "shift+down", 99);
    const label =
      /RANGE \d+ CLs|Range @\d+,@\d+ \(\d+ CLs\)/.exec(t.screen())?.[0] ?? "no range label";
    check("history range selects 100 changelists", /100/.test(label), label);
    await step(
      t.act(
        "open @from,@to review of 100 changelists",
        "enter",
        () => snap().review?.source.kind === "range",
        120_000,
      ),
      () => {
        const source = snap().review!.source as { from: number; to: number };
        return `@${source.from},@${source.to}: ${snap().review!.files.length} files`;
      },
    );
    await step(t.until("range review: first diff", loaded, 120_000), () => snap().reviewFile ?? "");
    dump(0, 12);
    await hooks.hold(800);
  }

  if (want("range")) {
    // A4: Changes pane only holds pending/shelved queue rows, so range selection lives exclusively
    // in Submitted History (pressing V/j/j in Changes must not enter range mode or open a range).
    await t.act("focus changes", "2", () => true);
    t.app.press("escape");
    t.app.press("g");
    t.app.press("V");
    t.app.press("j");
    t.app.press("j");
    t.markDirty();
    await t.settleFor(100);
    const hasRangeTag = /\[RANGE \d+\]/.test(t.screen());
    t.app.press("enter");
    t.markDirty();
    await t.settleFor(600);
    const kindAfter = snap().review?.source.kind;
    check(
      "Changes pane does not enter range selection (Submitted History owns ranges)",
      !hasRangeTag && kindAfter !== "range",
      `rangeTag=${hasRangeTag}; review kind="${kindAfter}"`,
    );
    t.app.press("escape");
  }

  if (want("panels")) {
    await step(
      t.act(
        "changelists panel (p)",
        "p",
        () =>
          /WIP|MEGA|Shelf for review/.test(t.screen().split("\n").slice(8, 50).join("\n")) &&
          /Changelists/.test(t.screen()),
        60_000,
      ),
    );
    await t.settleFor(1500);
    dump(4, 16);
    await scrub("changelists panel: arrow down", "down", 200);
    await scrub("changelists panel: page down", "pagedown", 60);
    t.app.press("escape");
    t.markDirty();
    await t.settleFor(200);
    await step(
      t.act(
        "depot file browser (f)",
        "f",
        () => /depot/.test(t.screen()) && /big|README/.test(t.screen()),
        60_000,
      ),
    );
    await t.settleFor(1000);
    dump(4, 16);
    t.app.press("escape");
    t.markDirty();
    await t.settleFor(200);
  }

  if (want("watch")) {
    await openMega();
    const key = snap().review!.files.find((file) => file.identity.key.endsWith("d000/f0000.ts"))!
      .identity.key;
    await t.shell.selectReviewFile(key);
    await t.until("select f0000", () => loaded() && fileEnds("d000/f0000.ts"));
    await t.act("watch on", "W", () => snap().watchEnabled);
    await t.settleFor(500);
    check(
      "[WATCH] badge shows with a 5,305-file pending changelist open",
      t.screen().includes("[WATCH]") && snap().watchActive,
      `watchActive=${snap().watchActive}`,
    );
    const path = join(state.cwd, "big/d000/f0000.ts");
    const original = readFileSync(path, "utf8");
    await hooks.caption("External editor saves big/d000/f0000.ts …");
    const saved = performance.now();
    appendFileSync(path, "export const WATCHED_SAVE = 1;\n");
    try {
      await step(
        t.until(
          "watch: external save to diff on screen",
          () =>
            (!!currentDiff()?.patch?.includes("WATCHED_SAVE") &&
              t.screen().includes("WATCHED_SAVE")) ||
            t.screen().includes("WATCHED_SAVE"),
          20_000,
          saved,
        ),
      );
    } catch (error) {
      check("watch reloads the diff after an external save", false, String(error).split("\n")[0]!);
    } finally {
      writeFileSync(path, original);
    }
    await t.settleFor(1500);
    await t.act("watch off", "W", () => !snap().watchEnabled);
  }
  if (refocused)
    check(
      "no extra key presses needed to keep focus in the diff",
      false,
      `had to press 4 again ${refocused} times after a diff reload`,
    );
  return report;
}
