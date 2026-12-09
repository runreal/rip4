import { expect, test } from "vite-plus/test";
import { nextContext, parseHistorySearch } from "../src/index.ts";

test("a history search reads a depot path, one user and an ordered change range", () => {
  expect(parseHistorySearch({})).toEqual({});
  expect(parseHistorySearch({ path: "  ", user: "", from: " ", to: "" })).toEqual({});
  expect(
    parseHistorySearch({ path: " //depot/src/... ", user: " alice ", from: "2", to: "10" }),
  ).toEqual({ path: "//depot/src/...", user: "alice", from: 2, to: 10 });
  expect(parseHistorySearch({ path: "//dev-main/src/*.ts", to: "3" })).toEqual({
    path: "//dev-main/src/*.ts",
    to: 3,
  });
});

test("a history search refuses local paths, revisions, several users and bad ranges", () => {
  for (const path of ["/Users/dev/ws/src", "src/...", "C:\\ws", "//depot/a.ts#2", "//depot/...@3"])
    expect(() => parseHistorySearch({ path })).toThrow(/depot path/);
  expect(() => parseHistorySearch({ path: `//${"a".repeat(1024)}` })).toThrow(/depot path/);
  expect(() => parseHistorySearch({ path: "//depot/a\nb" })).toThrow(/depot path/);
  for (const user of ["alice bob", "al@ice", "a*", "..."])
    expect(() => parseHistorySearch({ user })).toThrow(/one Perforce user/);
  for (const from of ["0", "-1", "1.5", "x", "99999999999"])
    expect(() => parseHistorySearch({ from })).toThrow(/positive change/);
  expect(() => parseHistorySearch({ from: "5", to: "4" })).toThrow(/not be after/);
});

test("context expands 3, 6, 12, 24, then the whole file, then back to 3", () => {
  const steps: (number | "file")[] = [3];
  for (let i = 0; i < 5; i++) steps.push(nextContext(steps.at(-1)!));
  expect(steps).toEqual([3, 6, 12, 24, "file", 3]);
});
