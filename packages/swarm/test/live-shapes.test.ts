/**
 * Opt-in observations of the pinned Swarm (R14-3, R14-12), against the lab in
 * packages/testkit/src/swarm-lab.ts:
 *   RIP4_SWARM_CONFORMANCE=1 vp test run packages/swarm/test/live-shapes.test.ts
 * Each block records what the server did, as raw JSON through the lab's own
 * HTTPS client, so its observations can be
 * re-checked. Set RIP4_SWARM_OBSERVE=1 to print the sanitised responses.
 */
import { expect, test } from "vite-plus/test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { readFile } from "node:fs/promises";
import { caFetch, SwarmClient } from "../src/index.ts";
import { SwarmLab } from "../../testkit/src/swarm-lab.ts";
import {
  bestPerEndpoint,
  readCaptures,
  recordingFetch,
  sanitize,
  shapeDiff,
  writeCaptures,
  type Capture,
} from "./captures.ts";

const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));
type Json = Record<string, unknown>;

test.skipIf(process.env.RIP4_SWARM_CONFORMANCE !== "1")(
  "observed behaviour of the pinned Swarm: tickets, contexts, participants, files, votes, tasks",
  async () => {
    const lab = await SwarmLab.start();
    const { author, reviewer } = lab.accounts;
    const secrets: [string, string][] = [
      [lab.url, "<swarm>"],
      [lab.p4port, "<p4port>"],
      ...Object.values(lab.accounts).flatMap((a): [string, string][] => [
        [a.ticket, "<ticket>"],
        [a.password, "<password>"],
      ]),
    ];
    const show = (label: string, value: unknown) => {
      if (process.env.RIP4_SWARM_OBSERVE === "1")
        console.log(label, JSON.stringify(sanitize(value, secrets)));
    };
    const call = async (
      path: string,
      account: typeof author | undefined,
      body?: object,
      method?: string,
    ) => {
      const response = await lab.api(path, account, body, method);
      const text = await response.text();
      let json: unknown;
      try {
        json = JSON.parse(text);
      } catch {
        json = undefined;
      }
      return { status: response.status, json: json as Json | undefined };
    };
    const data = (value: Json | undefined) => (value?.data ?? {}) as Json;
    const recorded: Capture[] = [];
    const ca = await readFile(lab.caFile).catch(() => undefined);
    try {
      const observed = (await (await lab.api("/api/version")).json()) as { version: string };
      // Endpoints the provider suite does not reach, through the client (strict unless capturing).
      const client = new SwarmClient({
        baseUrl: lab.url,
        user: reviewer.user,
        ticket: () => reviewer.ticket,
        strict: process.env.RIP4_SWARM_CAPTURE !== "1",
        fetch: recordingFetch(
          ca ? caFetch(ca.toString("utf8")) : fetch,
          lab.url,
          secrets,
          recorded,
          () => observed.version,
        ),
      });
      // R14-3: a host-restricted ticket issued on this host, sent by Swarm from its container.
      const restricted = (
        await lab.p4(["login", "-p"], { user: reviewer.user, input: reviewer.password + "\n" })
      )
        .split("\n")
        .at(-1)!
        .trim();
      expect(restricted).toMatch(/^[A-F0-9]{32}$/);
      const withRestricted = await call("/api/v9/reviews?max=1", {
        ...reviewer,
        ticket: restricted,
      });
      const withAllHosts = await call("/api/v9/reviews?max=1", reviewer);
      show("R14-3 host-restricted ticket", withRestricted);
      show("R14-3 all-hosts ticket status", withAllHosts.status);
      // Observed on 3138518: Swarm rejects a ticket bound to the client's host.
      expect(withRestricted.status).toBe(401);
      expect(withAllHosts.status).toBe(200);

      // A second review with a required reviewer and an added file, for participants and files.
      const ws = join(lab.base, "workspace");
      const added = join(ws, "added.txt");
      await writeFile(added, "new file\n");
      await lab.p4(["add", added]);
      const made = await lab.p4(["change", "-i"], {
        input: `Change: new\nClient: ${lab.fixture.client}\nDescription:\n\tObservation review\n`,
      });
      const shelf = Number(/Change (\d+) created/.exec(made)?.[1]);
      await lab.p4(["reopen", "-c", String(shelf), added]);
      await lab.p4(["shelve", "-c", String(shelf)]);
      const created = await call("/api/v9/reviews", author, {
        change: shelf,
        requiredReviewers: [reviewer.user],
      });
      show("R14-12 create with required reviewer", created);
      recorded.push({
        endpoint: "review-create",
        method: "POST",
        path: "/api/v9/reviews",
        status: created.status,
        observed: observed.version,
        body: sanitize(created.json, secrets),
      });
      const second = ((created.json?.review ?? {}) as Json).id as number;
      expect(Number.isSafeInteger(second)).toBe(true);
      let detail: Json | undefined;
      for (let i = 0; i < 90 && !detail; i++) {
        const read = await call(`/api/v11/reviews/${second}`, reviewer);
        const review = (data(read.json).reviews as Json[] | undefined)?.[0];
        if ((review?.versions as unknown[] | undefined)?.length) detail = review;
        else await wait(1000);
      }
      show("R14-12 participant.required", detail?.participantsData ?? detail?.participants);
      // `required` is a boolean in v9 create and v11 detail (and "yes" in the v11 participants reply, below).
      expect(((created.json?.review ?? {}) as Json).participants).toMatchObject({
        [reviewer.user]: { required: true },
      });
      expect(detail?.participantsData).toMatchObject({ [reviewer.user]: { required: true } });
      const files = await call(`/api/v11/reviews/${second}/files?from=0&to=1`, reviewer);
      show("R14-12 file.rev for an added file", data(files.json).files);
      // An added file reports its new revision, not "none".
      expect(data(files.json).files).toEqual([
        expect.objectContaining({ depotFile: "//depot/added.txt", action: "add", rev: "1" }),
      ]);
      expect((await client.files(second, 1)).files.length).toBeGreaterThan(0);
      await client.transitions(second);
      await client.groups();
      await client.appendReviewers(second, [lab.accounts.admin.user]);
      const appended = recorded.find((row) => row.endpoint === "participants")?.body as Json;
      expect(data(appended)).toMatchObject({
        participants: { users: { [reviewer.user]: { required: "yes" } } },
      });

      // Contexts as stored and returned: a new-side and an old-side line comment.
      const id = lab.fixture.review;
      const first = await call(`/api/v11/reviews/${id}`, reviewer);
      const version = ((data(first.json).reviews as Json[])[0]!.versions as unknown[]).length;
      const right = await call(`/api/v11/comments/reviews/${id}`, reviewer, {
        body: "Observed right",
        context: {
          file: lab.fixture.depotFile,
          leftLine: null,
          rightLine: 2,
          content: ["one", "review line"],
          version,
        },
      });
      const left = await call(`/api/v11/comments/reviews/${id}`, reviewer, {
        body: "Observed left",
        context: {
          file: lab.fixture.depotFile,
          leftLine: 2,
          rightLine: null,
          content: ["one", "base line"],
          version,
        },
      });
      const fileOnly = await call(`/api/v11/comments/reviews/${id}`, reviewer, {
        body: "Observed file",
        context: { file: lab.fixture.depotFile, version },
      });
      show("R14-12 context right (write)", data(right.json).comments);
      show("R14-12 context left (write)", data(left.json).comments);
      show("R14-12 context file (write)", data(fileOnly.json).comments);
      const listed = await call(`/api/v11/comments/reviews/${id}?max=100`, reviewer);
      const contexts = Object.fromEntries(
        (data(listed.json).comments as Json[]).map((row) => [row.body, row.context]),
      );
      show("R14-12 contexts (read)", contexts);
      // A line comment keeps only the side it was written on, and its content as sent.
      expect(contexts["Observed right"]).toMatchObject({
        leftLine: null,
        rightLine: 2,
        line: 2,
        content: ["one", "review line"],
      });
      expect(contexts["Observed left"]).toMatchObject({
        leftLine: 2,
        rightLine: null,
        line: 2,
        content: ["one", "base line"],
      });
      expect(contexts["Observed file"]).toMatchObject({
        file: lab.fixture.depotFile,
        leftLine: null,
        rightLine: null,
        content: null,
        line: null,
      });

      // Task state: the author opens a task; the reviewer (not its author) changes it.
      const task = await call(`/api/v11/comments/reviews/${id}`, author, {
        body: "Observed task",
        taskState: "open",
      });
      const taskId = ((data(task.json).comments as Json[])[0] ?? {}).id as number;
      const byOther = await call(`/api/v11/comments/${taskId}/edit`, reviewer, {
        taskState: "addressed",
      });
      show("R14-12 task state changed by another participant", byOther);
      expect(byOther.status).toBe(200);
      expect((data(byOther.json).comments as Json[])[0]).toMatchObject({
        user: author.user,
        taskState: "addressed",
      });

      // A stale vote: reshelve to make a new version, then vote on the old one.
      await lab.p4(["edit", join(ws, "review.txt")]).catch(() => "");
      await writeFile(join(ws, "review.txt"), "one\nreview line v2\nthree\n");
      await lab.p4(["shelve", "-f", "-c", String(lab.fixture.change)]);
      let versions = version;
      for (let i = 0; i < 120 && versions === version; i++) {
        await wait(1000);
        const read = await call(`/api/v11/reviews/${id}`, reviewer);
        versions = ((data(read.json).reviews as Json[])[0]!.versions as unknown[]).length;
      }
      show("R14-12 versions after reshelve", versions);
      const stale = await call(`/api/v11/reviews/${id}/vote`, reviewer, {
        vote: "up",
        version,
      });
      show("R14-12 vote on an earlier version", stale);
      const current = await call(`/api/v11/reviews/${id}/vote`, reviewer, {
        vote: "up",
        version: versions,
      });
      show("R14-12 vote on the latest version", current);
      // A vote on an earlier version is refused, not recorded as stale.
      expect(stale.status).toBe(400);
      expect(stale.json).toMatchObject({
        messages: [
          {
            text: "You can only vote on the latest version of the review, please refresh the page.",
          },
        ],
      });
      expect(data(current.json).vote).toEqual({ value: 1, version: versions, isStale: false });

      const live = bestPerEndpoint(recorded);
      if (process.env.RIP4_SWARM_CAPTURE === "1") await writeCaptures("shapes", live);
      else
        for (const saved of await readCaptures("shapes")) {
          const now = live.get(saved.endpoint);
          if (now)
            expect({ [saved.endpoint]: shapeDiff(saved.body, now.body) }).toEqual({
              [saved.endpoint]: [],
            });
        }
    } finally {
      await lab.stop();
    }
  },
  600_000,
);
