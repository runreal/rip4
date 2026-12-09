/**
 * Opt-in: rip4's own Swarm sign-in (R14-3) against the pinned Swarm lab.
 *   RIP4_SWARM_CONFORMANCE=1 vp test run packages/core/test/swarm-integration-live.test.ts
 * The session host issues an all-hosts ticket after the password prompt, and
 * the real Swarm accepts it; the lab's private CA is the only trust used.
 */
import { expect, test } from "vite-plus/test";
import { join } from "node:path";
import { SwarmLab } from "../../testkit/src/swarm-lab.ts";
import { openTestHost } from "../../p4-native/test/fixture-host.ts";
import {
  connect,
  ProfileStore,
  resolveSettings,
  shellSource,
  ShellController,
} from "../src/index.ts";

test.skipIf(process.env.RIP4_SWARM_CONFORMANCE !== "1")(
  "configure issues an in-memory all-hosts ticket that the pinned Swarm accepts",
  async () => {
    const lab = await SwarmLab.start();
    try {
      const { author } = lab.accounts;
      const asked: string[] = [];
      const settings = (await resolveSettings({ cwd: lab.base, env: lab.env(author.user) }))
        .settings;
      const session = await connect(openTestHost, settings, {
        trust: () => true,
        prompt: (prompt) => {
          asked.push(prompt.text);
          return author.password;
        },
      });
      const store = new ProfileStore(join(lab.base, "rip4-live", "connections.json"));
      const profile = await store.save({ name: "Lab", port: lab.p4port, user: author.user });
      const shell = new ShellController();
      await shell.replace(shellSource(session, { profile: profile.id, port: lab.p4port, store }));
      try {
        asked.length = 0;
        const swarm = shell.requireSwarm();
        await swarm.configure(lab.url, { caFile: lab.caFile });
        expect(swarm.status).toMatchObject({ enabled: true });
        expect(swarm.status.warning).toBeUndefined();
        expect(asked).toHaveLength(1);
        expect(asked[0]).toContain("needs a Perforce ticket valid from any host");
        const listed = await swarm.call("list", { filter: "all" });
        expect(listed.reviews?.map((review) => review.id)).toContain(lab.fixture.review);
        expect(asked).toHaveLength(1);
      } finally {
        await shell.replace(undefined);
      }
    } finally {
      await lab.stop();
    }
  },
  300_000,
);
