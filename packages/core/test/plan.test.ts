import { setTimeout as delay } from "node:timers/promises";
import { expect, test } from "vite-plus/test";
import { PlanBook, PlanStaleError, planScope } from "../src/index.ts";

const one = planScope({ client: "one", Root: "/one" });

test("a plan is redeemed once, only for its kind and workspace, and only by its book", async () => {
  const book = new PlanBook();
  const plan = book.issue("sync", one, "facts", { files: 3 });
  expect(plan).toMatchObject({
    files: 3,
    plan: { kind: "sync", scope: one, fingerprint: "facts" },
  });
  expect(Object.isFrozen(plan) && Object.isFrozen(plan.plan)).toBe(true);
  const expected = { kind: "sync", scope: one, stale: "Preview again", drift: "Changed" };
  const fresh = async () => ({ fingerprint: "facts", value: "loaded" });
  await expect(new PlanBook().redeem(plan, expected, fresh)).rejects.toBeInstanceOf(PlanStaleError);
  await expect(book.redeem(plan, { ...expected, kind: "file" }, fresh)).rejects.toThrow(
    "Preview again",
  );
  await expect(
    book.redeem(plan, { ...expected, scope: planScope({ client: "two", Root: "/two" }) }, fresh),
  ).rejects.toThrow("Preview again");
  expect(await book.redeem(plan, expected, fresh)).toBe("loaded");
  await expect(book.redeem(plan, expected, fresh)).rejects.toThrow("Preview again");
  expect(book.issued(plan, "sync", one)).toBe(true);
});

test("drift refuses with a typed error and leaves the plan usable once the state matches", async () => {
  const book = new PlanBook();
  const plan = book.issue("file", one, "before", {});
  const expected = { kind: "file", scope: one, stale: "Preview again", drift: "File changed" };
  let state = "after";
  const fresh = async () => ({ fingerprint: state, value: undefined });
  const drifted = await book.redeem(plan, expected, fresh).catch((error: unknown) => error);
  expect(drifted).toBeInstanceOf(PlanStaleError);
  expect((drifted as Error).message).toBe("File changed");
  await expect(
    book.redeem(plan, expected, async () => {
      throw new Error("server unavailable");
    }),
  ).rejects.toThrow("server unavailable");
  state = "before";
  await book.redeem(plan, expected, fresh);
});

test("two concurrent redemptions of one plan: exactly one runs", async () => {
  const book = new PlanBook();
  const plan = book.issue("submit", one, "same", {});
  const expected = { kind: "submit", scope: one, stale: "Review again", drift: "Changed" };
  let ran = 0;
  const fresh = async () => {
    ran++;
    await delay(1);
    return { fingerprint: "same", value: undefined };
  };
  const results = await Promise.allSettled([
    book.redeem(plan, expected, fresh),
    book.redeem(plan, expected, fresh),
  ]);
  expect(results.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
  expect(ran).toBe(1);
});
