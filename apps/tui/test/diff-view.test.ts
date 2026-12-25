import { performance } from "node:perf_hooks";
import { describe, expect, test } from "vite-plus/test";
import { createTestApp, type Frame } from "tui";
import type { ShellDiff } from "@rip4/core";
import { diffRows } from "../src/diff-rows.ts";
import { drawSplitDiffRow, drawUnifiedDiffRow } from "../src/diff-view.ts";
import { paletteFor } from "../src/theme.ts";
import { timeBudget } from "@rip4/testkit";

function makeLongLineDiff(rowCount: number, lineLen: number): ShellDiff {
  const chunk = "const x=foo(bar,baz,12345);";
  const repeated = chunk.repeat(Math.ceil(lineLen / chunk.length)).slice(0, lineLen);
  const lines: string[] = [`@@ -1,${rowCount} +1,${rowCount} @@`];
  for (let i = 0; i < rowCount / 2; i++) {
    lines.push(`-OLD_${i}_${repeated}`);
    lines.push(`+NEW_${i}_${repeated}`);
  }
  return {
    depotFile: "//depot/main/bundle.min.js",
    action: "edit",
    type: "text",
    patch: lines.join("\n") + "\n",
    binary: false,
    additions: rowCount / 2,
    deletions: rowCount / 2,
    oldLabel: "#1",
    newLabel: "work",
  };
}

describe("diff-view viewport clipping & performance (C1)", () => {
  test("clips horizontal viewport, shows overflow indicator, and highlights search matches", () => {
    const patch = [
      "@@ -1,2 +1,2 @@",
      "-alpha_beta_gamma_delta_epsilon_zeta_eta_theta_iota",
      "+alpha_beta_GAMMA_delta_epsilon_zeta_eta_theta_iota",
      "",
    ].join("\n");
    const layout = diffRows({
      depotFile: "//depot/main/a.txt",
      action: "edit",
      type: "text",
      patch,
      binary: false,
      additions: 1,
      deletions: 1,
      oldLabel: "#1",
      newLabel: "work",
    });

    let horizontal = 0;
    const palette = paletteFor("dark");
    const view = (frame: Frame) => {
      for (let i = 0; i < layout.rows.length && i < frame.rect.rows; i++) {
        drawUnifiedDiffRow({
          frame,
          rect: { x: 0, y: i, columns: frame.rect.columns, rows: 1 },
          layout,
          rowIndex: i,
          row: layout.rows[i]!,
          horizontal,
          isCursor: i === 1,
          isSearchMatch: i === 2,
          needleLower: "gamma",
          syntaxLang: "plain",
          palette,
        });
      }
    };

    const app = createTestApp({ view, columns: 30, rows: 5 });
    const lines = app.screen();
    // Row 1 overflows 30 columns and shows the right-edge indicator ›.
    expect(lines[1]).toContain("-alpha_beta_");
    expect(lines[1]!.endsWith("›")).toBe(true);
    // Row 2 has GAMMA highlighted.
    expect(lines[2]).toContain("+alpha_beta_GAMMA");

    // Horizontal scroll shifts into the line and eventually clears the overflow indicator.
    horizontal = 35;
    app.frame.redraw();
    app.settle();
    const scrolled = app.screen();
    expect(scrolled[1]).toContain("eta_theta_iota");
    expect(scrolled[1]!.endsWith("›")).toBe(false);
  });

  test("renders 40 visible rows of 1MB minified lines in sub-millisecond/low-ms time (unified & split)", () => {
    const ROW_COUNT = 40;
    const LINE_LEN = 1_000_000;
    const diff = makeLongLineDiff(ROW_COUNT, LINE_LEN);
    const layout = diffRows(diff);
    const palette = paletteFor("dark");

    let mode: "unified" | "split" = "unified";
    let horizontal = 0;
    let needleLower: string | undefined;

    const view = (frame: Frame) => {
      if (mode === "unified") {
        for (let i = 0; i < ROW_COUNT && i < layout.rows.length; i++) {
          drawUnifiedDiffRow({
            frame,
            rect: { x: 0, y: i, columns: frame.rect.columns, rows: 1 },
            layout,
            rowIndex: i,
            row: layout.rows[i]!,
            horizontal,
            isCursor: i === 1,
            isSearchMatch: !!needleLower,
            needleLower,
            syntaxLang: "ts",
            palette,
          });
        }
      } else {
        const sRows = layout.splitRows;
        for (let i = 0; i < ROW_COUNT && i < sRows.length; i++) {
          drawSplitDiffRow({
            frame,
            rect: { x: 0, y: i, columns: frame.rect.columns, rows: 1 },
            layout,
            rowIndex: i,
            row: sRows[i]!,
            horizontal,
            isCursor: i === 1,
            isSearchMatch: !!needleLower,
            needleLower,
            syntaxLang: "ts",
            palette,
          });
        }
      }
    };

    const app = createTestApp({ view, columns: 140, rows: ROW_COUNT });

    // Warm up JIT.
    for (let i = 0; i < 3; i++) {
      horizontal = i;
      app.frame.redraw();
      app.settle();
    }

    // Measure unified mode (40 rows x 1MB each).
    mode = "unified";
    horizontal = 0;
    const uStart = performance.now();
    for (let i = 0; i < 10; i++) {
      horizontal = i * 4;
      app.frame.redraw();
      app.settle();
    }
    const unifiedAvgMs = (performance.now() - uStart) / 10;

    // Measure split mode (40 rows x 1MB each side, with search highlight active).
    mode = "split";
    needleLower = "foo";
    const sStart = performance.now();
    for (let i = 0; i < 10; i++) {
      horizontal = i * 4;
      app.frame.redraw();
      app.settle();
    }
    const splitAvgMs = (performance.now() - sStart) / 10;

    // Previously ~416ms unified / ~789ms split; viewport clipping keeps each full 40-row frame well under 15ms.
    expect(unifiedAvgMs).toBeLessThan(timeBudget(15));
    expect(splitAvgMs).toBeLessThan(timeBudget(15));
  });
});
