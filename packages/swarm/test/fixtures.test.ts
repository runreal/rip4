import { expect, test } from "vite-plus/test";
import {
  STRICT,
  parseCommentPage,
  parseReviewDetail,
  swarmEndpoint,
  swarmResponseParsers,
} from "../src/index.ts";
import { bestPerEndpoint, readCaptures, sanitize, shapeDiff, shapeOf } from "./captures.ts";

const captures = await readCaptures();

// No capture of the pinned Swarm has been committed yet: the images were not
// available where R14-1 was worked. Generate them with
//   RIP4_SWARM_CONFORMANCE=1 RIP4_SWARM_CAPTURE=1 vp test run packages/core/test/swarm-provider-live.test.ts
test.skipIf(captures.length === 0)(
  "every captured response of the pinned Swarm parses in strict mode",
  () => {
    for (const capture of captures) {
      expect(swarmEndpoint(capture.method, capture.path)).toBe(capture.endpoint);
      expect(() => swarmResponseParsers[capture.endpoint](capture.body, STRICT)).not.toThrow();
    }
  },
);

test("a captured review and its comments carry their dates, size and versions", () => {
  const body = (endpoint: string) => captures.find((row) => row.endpoint === endpoint)?.body;
  const review = parseReviewDetail(body("review"), STRICT);
  expect(review).toMatchObject({
    created: 1795639190,
    updated: 1795639204,
    pending: true,
    commits: [],
    complexity: { filesModified: 1, linesAdded: 0, linesEdited: 1, linesDeleted: 0 },
  });
  expect(review.testStatus).toBeUndefined();
  expect(review.versions).toEqual([
    { change: 5, archiveChange: 6, pending: true, user: "author", time: 1795639202 },
  ]);
  const [first, reply] = parseCommentPage(body("comments"), 5, 100, STRICT).comments;
  expect(first).toMatchObject({ time: 1795639203, edited: 1795639203 });
  expect(reply?.edited).toBeUndefined();
});

test("capture tooling names endpoints, sanitises secrets and compares shapes", () => {
  expect(swarmEndpoint("GET", "/api/version")).toBe("version");
  expect(swarmEndpoint("GET", "/api/v9/reviews?max=1")).toBe("review-list");
  expect(swarmEndpoint("POST", "/api/v9/reviews")).toBe("review-create");
  expect(swarmEndpoint("GET", "/api/v11/reviews/4/transitions")).toBe("transitions");
  expect(swarmEndpoint("POST", "/api/v11/reviews/4/transitions")).toBe("transition");
  expect(swarmEndpoint("POST", "/api/v11/comments/7/edit")).toBe("comment-edit");
  expect(swarmEndpoint("GET", "/api/v12/anything")).toBeUndefined();

  const ticket = "0123456789ABCDEF0123456789ABCDEF";
  const clean = sanitize(
    { url: "https://127.0.0.1:4431/reviews/1", [ticket]: [ticket, "pass-1", "ff".repeat(16)] },
    [
      ["https://127.0.0.1:4431", "<swarm>"],
      ["pass-1", "<password>"],
    ],
  );
  expect(clean).toEqual({
    url: "<swarm>/reviews/1",
    "<ticket>": ["<ticket>", "<password>", "<ticket>"],
  });

  expect(shapeOf({ a: [1, "x"], b: null })).toEqual([
    "$.a:array",
    "$.a[]:number",
    "$.a[]:string",
    "$.b:null",
    "$:object",
  ]);
  expect(shapeDiff({ a: 1 }, { a: 1 })).toEqual([]);
  expect(shapeDiff({ a: 1, gone: true }, { a: "1" })).toEqual([
    "+ $.a:string",
    "- $.a:number",
    "- $.gone:boolean",
  ]);
  const picked = bestPerEndpoint([
    { endpoint: "review", method: "GET", path: "/x", status: 200, observed: "", body: { a: 1 } },
    {
      endpoint: "review",
      method: "GET",
      path: "/x",
      status: 200,
      observed: "",
      body: { a: 1, b: 2 },
    },
    { endpoint: "vote", method: "POST", path: "/y", status: 409, observed: "", body: {} },
  ]);
  expect([...picked.keys()]).toEqual(["review"]);
  expect(picked.get("review")?.body).toEqual({ a: 1, b: 2 });
});
