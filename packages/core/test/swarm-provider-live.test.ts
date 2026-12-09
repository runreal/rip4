import { expect, test } from "vite-plus/test";
import { readFile } from "node:fs/promises";
import { caFetch, SwarmClient } from "@rip4/swarm";
import {
  bestPerEndpoint,
  readCaptures,
  recordingFetch,
  shapeDiff,
  writeCaptures,
  type Capture,
} from "../../swarm/test/captures.ts";
import type { Anchor } from "@rip4/review";
import { SwarmLab } from "../../testkit/src/swarm-lab.ts";
import { SwarmReviewProvider, type SwarmReviewProviderOptions } from "../src/swarm-provider.ts";
import { providerConformance } from "./provider-conformance.ts";

test.skipIf(process.env.RIP4_SWARM_CONFORMANCE !== "1")(
  "official pinned HTTPS Swarm provider exchanges scoped reviewer and author writes",
  async () => {
    const lab = await SwarmLab.start();
    try {
      const ca = await readFile(lab.caFile);
      const recorded: Capture[] = [];
      const secrets: [string, string][] = [
        [lab.url, "<swarm>"],
        [lab.p4port, "<p4port>"],
        ...Object.values(lab.accounts).flatMap((account): [string, string][] => [
          [account.ticket, "<ticket>"],
          [account.password, "<password>"],
        ]),
      ];
      let observed = "";
      const open = (account: typeof lab.accounts.author) =>
        new SwarmClient({
          baseUrl: lab.url,
          user: account.user,
          ticket: () => account.ticket,
          // Strict: an undeclared field or unreadable row fails (R14-1). A capture run is
          // lenient so every endpoint is recorded; fixtures.test.ts then replays it strictly.
          strict: process.env.RIP4_SWARM_CAPTURE !== "1",
          fetch: recordingFetch(
            ca ? caFetch(ca.toString("utf8")) : fetch,
            lab.url,
            secrets,
            recorded,
            () => observed,
          ),
        });
      const reviewer = open(lab.accounts.reviewer);
      const author = open(lab.accounts.author);
      observed = (await open(lab.accounts.reviewer).check()).version;
      const id = lab.fixture.review;
      const change = String(id);
      const selected = (await reviewer.get(id)).versions.length;
      const scope = {
        file: lab.fixture.depotFile,
        leftLine: null,
        rightLine: 2,
        version: selected,
        content: ["one", "review line"],
      };
      const anchor: Anchor = {
        kind: "line",
        file: "fixture-key",
        side: "new",
        start: 2,
        end: 2,
        revision: "fixture",
        fingerprint: "fixture",
        text: ["review line"],
        unique: true,
        before: ["one"],
        after: ["three"],
      };
      const anchoring: SwarmReviewProviderOptions = {
        identity: lab.p4port,
        resolveAnchor: (_review, context) =>
          context.file === scope.file &&
          context.rightLine === scope.rightLine &&
          context.version === scope.version &&
          JSON.stringify(context.content) === JSON.stringify(scope.content)
            ? anchor
            : undefined,
        publishAnchor: (_review, chosen) =>
          JSON.stringify(chosen) === JSON.stringify(anchor) ? scope : undefined,
      };
      const reviewing = new SwarmReviewProvider(reviewer, {
        ...anchoring,
        votingVersion: () => selected,
      });
      const writing = new SwarmReviewProvider(author, { identity: lab.p4port });
      await providerConformance(
        () => new SwarmReviewProvider(author, anchoring),
        { votes: true, shared: true, threadState: true },
        {
          connection: writing.connection,
          otherConnection: reviewing.connection,
          change,
          missingChange: String(id + 1000),
          listed: true,
          deleteMessages: false,
          // A file-scope anchor is not yet observed on the pinned Swarm (see R13-3).
          anchors: [anchor],
          async prepareTask() {
            const task = await author.addComment(id, {
              body: "Conformance task",
              taskState: "open",
            });
            return "swarm:" + task.id;
          },
        },
      );
      expect(await reviewing.list(reviewing.connection)).toContain(change);
      await reviewing.write(reviewing.connection, change, {
        action: "add",
        kind: "comment",
        anchor,
        title: "Scoped fixture",
        text: "Line comment",
      });
      const root = (await reviewing.threads(reviewing.connection, change)).find(
        (item) => item.messages[0]?.text === "Line comment",
      );
      expect(root).toMatchObject({ anchor, messages: [{ text: "Line comment" }] });
      await writing.write(writing.connection, change, {
        action: "reply",
        id: root!.id,
        text: "Author reply",
      });
      await reviewing.write(reviewing.connection, change, {
        action: "edit",
        id: root!.id,
        message: root!.messages[0]!.id,
        text: "Reviewer edit",
      });
      expect(
        (await reviewing.threads(reviewing.connection, change))
          .find((item) => item.id === root!.id)
          ?.messages.map((item) => item.text),
      ).toEqual(["Reviewer edit", "Author reply"]);
      expect(
        (await writing.threads(writing.connection, change)).find((item) => item.id === root!.id),
      ).toMatchObject({
        anchor: { kind: "change" },
        outdated: true,
      });

      const task = await reviewer.addComment(id, { body: "Fixture task", taskState: "open" });
      await reviewing.write(reviewing.connection, change, {
        action: "resolve",
        id: "swarm:" + task.id,
        resolved: true,
      });
      expect(
        (await reviewing.threads(reviewing.connection, change)).find(
          (item) => item.id === "swarm:" + task.id,
        )?.resolved,
      ).toBe(true);
      await reviewing.vote(reviewing.connection, change, 1);
      expect((await reviewer.get(id)).participants[reviewer.user]?.vote).toBe(1);
      await writing.setState(writing.connection, change, "closed");
      expect((await reviewer.get(id)).state).toBe("archived");
      await writing.setState(writing.connection, change, "open");
      expect((await reviewer.get(id)).state).toBe("needsReview");

      // Captures: rewrite with RIP4_SWARM_CAPTURE=1, otherwise compare shapes.
      const live = bestPerEndpoint(recorded);
      if (process.env.RIP4_SWARM_CAPTURE === "1") await writeCaptures("provider", live);
      else
        for (const saved of await readCaptures("provider")) {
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
  230_000,
);
