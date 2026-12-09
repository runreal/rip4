import { expect, test } from "vite-plus/test";
import { ROW_HEIGHT, WHOLE_LIST, windowFor } from "../src/client/windowing.ts";

test("short lists draw whole; long lists draw the rows in view plus overscan", () => {
  expect(windowFor(0, 320, WHOLE_LIST)).toEqual({ start: 0, end: WHOLE_LIST });
  expect(windowFor(0, 320, 10_000)).toEqual({ start: 0, end: Math.ceil(320 / ROW_HEIGHT) + 6 });
  const middle = windowFor(ROW_HEIGHT * 5000, 320, 10_000);
  expect(middle.start).toBe(5000 - 6);
  expect(middle.end - middle.start).toBeLessThan(30);
  // A scroll position past the end (the list shrank) still yields a valid empty window.
  expect(windowFor(ROW_HEIGHT * 20_000, 320, 100)).toEqual({ start: 100, end: 100 });
});
