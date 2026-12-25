import { expect, test } from "vite-plus/test";
import { createTestApp, text, type Frame } from "tui";
import { FastList } from "../src/fast-list.ts";

function listApp(
  count: number,
  rows: number,
  opts?: {
    activateOnSingleClick?: boolean;
    doubleClickMs?: number;
    wheelMovesSelection?: boolean;
    header?: boolean;
  },
) {
  let index = 0;
  const indexChanges: number[] = [];
  const activations: number[] = [];
  const view = (frame: Frame) => {
    FastList.Root(
      frame,
      {
        id: "list",
        label: "List",
        count,
        index,
        ...(opts?.activateOnSingleClick !== undefined
          ? { activateOnSingleClick: opts.activateOnSingleClick }
          : {}),
        ...(opts?.doubleClickMs !== undefined ? { doubleClickMs: opts.doubleClickMs } : {}),
        ...(opts?.wheelMovesSelection !== undefined
          ? { wheelMovesSelection: opts.wheelMovesSelection }
          : {}),
        ...(opts?.header
          ? {
              header: (hRect) => {
                text(frame, hRect.x, hRect.y, "HEADER", {}, hRect);
              },
            }
          : {}),
        onIndexChange: (next) => {
          index = next;
          indexChanges.push(next);
        },
        onActivate: (at) => {
          activations.push(at);
        },
        drawRow: ({ index: row, rect, highlighted }) => {
          text(frame, rect.x, rect.y, `${highlighted ? ">" : " "}row ${row}`, {}, rect);
        },
      },
      (list) => FastList.Content(list, frame.rect),
    );
  };
  const app = createTestApp({ view, columns: 20, rows, mouse: true });
  return { app, index: () => index, indexChanges, activations };
}

test("the viewport follows the cursor below the first page and back", () => {
  const { app, index } = listApp(1_000, 10);
  expect(app.screen()[0]).toContain(">row 0");

  for (let i = 0; i < 25; i++) app.press("down");
  expect(index()).toBe(25);
  // The highlighted row is on screen, at the bottom edge of a 10-row viewport.
  expect(app.screen().join("\n")).toContain(">row 25");
  expect(app.screen()[0]).toContain("row 16");

  app.press("pagedown");
  expect(app.screen().join("\n")).toContain(`>row ${index()}`);

  app.press("G");
  expect(index()).toBe(999);
  expect(app.screen().at(-1)).toContain(">row 999");

  app.press("g");
  expect(app.screen()[0]).toContain(">row 0");
});

test("single click selects without activating; double click activates once (B4)", () => {
  const { app, index, indexChanges, activations } = listApp(20, 10);

  // Single click on row 3 selects it but does NOT activate.
  app.click(2, 3);
  expect(index()).toBe(3);
  expect(indexChanges).toEqual([3]);
  expect(activations).toEqual([]);

  // Single click on a different row (row 5) selects it and still does NOT activate.
  app.click(2, 5);
  expect(index()).toBe(5);
  expect(indexChanges).toEqual([3, 5]);
  expect(activations).toEqual([]);

  // Second click on row 5 within doubleClickMs activates row 5.
  app.click(2, 5);
  expect(activations).toEqual([5]);

  // A third click starts a fresh selection cycle rather than double-activating.
  app.click(2, 5);
  expect(activations).toEqual([5]);

  // Enter still activates the highlighted row.
  app.press("enter");
  expect(activations).toEqual([5, 5]);
});

test("activateOnSingleClick option restores immediate single-click activation (B4)", () => {
  const { app, index, activations } = listApp(20, 10, { activateOnSingleClick: true });
  app.click(2, 4);
  expect(index()).toBe(4);
  expect(activations).toEqual([4]);
});

test("mouse wheel scrolls the viewport without firing onIndexChange (B4)", () => {
  const { app, index, indexChanges, activations } = listApp(100, 10);
  expect(app.screen()[0]).toContain(">row 0");

  // Scroll down twice: viewport advances by 6 rows, selection stays at 0, no onIndexChange.
  app.wheel(2, 2, "down");
  app.wheel(2, 2, "down");
  expect(index()).toBe(0);
  expect(indexChanges).toEqual([]);
  expect(activations).toEqual([]);
  expect(app.screen()[0]).toContain("row 6");

  // Clicking row 2 in the scrolled viewport selects row 6 + 2 = 8 without jumping.
  app.click(2, 2);
  expect(index()).toBe(8);
  expect(indexChanges).toEqual([8]);
  expect(activations).toEqual([]);
  expect(app.screen()[0]).toContain("row 6");
  expect(app.screen()[2]).toContain(">row 8");

  // Scroll down again, then keyboard navigation resumes following the cursor.
  app.wheel(2, 2, "down");
  app.wheel(2, 2, "down");
  app.wheel(2, 2, "down");
  expect(app.screen()[0]).toContain("row 15");
  expect(indexChanges).toEqual([8]);

  app.press("down");
  expect(index()).toBe(9);
  expect(app.screen()[0]).toContain(">row 9");
});

test("wheelMovesSelection option moves selection on wheel ticks when enabled (B4)", () => {
  const { app, index, indexChanges } = listApp(100, 10, { wheelMovesSelection: true });
  app.wheel(2, 2, "down");
  expect(index()).toBe(3);
  expect(indexChanges).toEqual([3]);
});

test("the scrollbar drags, jumps on a track press and returns on Escape", () => {
  const { app, index, indexChanges } = listApp(1_000, 10, { header: true });
  const mouse = (code: number, y: number, end: "M" | "m" = "M") =>
    app.input(`\x1b[<${code};20;${y + 1}${end}`);
  const top = () => Number(/row (\d+)/.exec(app.screen()[1]!)![1]);

  // The thumb starts on the first body row, under the header. Held, it follows the
  // pointer to both ends, also past the list's edge.
  mouse(0, 1);
  expect(top()).toBe(0);
  mouse(32, 5);
  expect(top()).toBeGreaterThan(400);
  expect(top()).toBeLessThan(600);
  mouse(32, 40);
  expect(top()).toBe(991);
  mouse(0, 40, "m");
  expect(top()).toBe(991);

  // A press on the track jumps; Escape during the drag goes back to where it started.
  mouse(0, 1);
  expect(top()).toBe(0);
  mouse(32, 5);
  app.press("escape");
  expect(top()).toBe(991);
  mouse(0, 5, "m");

  // Scrolling leaves the highlight alone; the next key brings it back into view.
  expect(index()).toBe(0);
  expect(indexChanges).toEqual([]);
  app.press("down");
  expect(top()).toBe(1);
  expect(index()).toBe(1);
});
