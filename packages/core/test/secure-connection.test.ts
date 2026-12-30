import { setTimeout as delay } from "node:timers/promises";
import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  CliTransport,
  P4,
  authIssue,
  loginStatus,
  collect,
  systemCodePage,
  type ConnectionSettings,
} from "@rip4/p4";
import { openTestHost } from "../../p4-native/test/fixture-host.ts";
import { LabServer, LAB_PASSWORD } from "@rip4/testkit";
import { connect, ProfileStore, resolveSettings, type ConnectionPrompts } from "../src/index.ts";

let lab: LabServer;
let settings: ConnectionSettings;
let fingerprint: string;
let passwordPrompts = 0;
const prompts: ConnectionPrompts = {
  trust: (details) => {
    fingerprint = details.fingerprint;
    return true;
  },
  prompt: (prompt) => {
    expect(prompt.secret).toBe(true);
    passwordPrompts++;
    return LAB_PASSWORD;
  },
};
const native = (options: ConnectionSettings) => openTestHost(options);
const stock = (options: ConnectionSettings) =>
  new CliTransport({ ...options, executable: lab.toolchain.p4 });
beforeAll(async () => {
  lab = await LabServer.start({ secure: true });
  settings = (await resolveSettings({ cwd: lab.base, env: lab.env() })).settings;
}, 30000);
afterAll(() => lab?.stop());

test("first-trust refusal or cancellation writes neither a trust entry nor a ticket", async () => {
  const path = settings.env!.P4TRUST!;
  await expect(connect(native, settings, { ...prompts, trust: () => false })).rejects.toMatchObject(
    { name: "TrustDeclinedError" },
  );
  expect(existsSync(path)).toBe(false);
  const controller = new AbortController();
  await expect(
    connect(
      native,
      settings,
      {
        ...prompts,
        trust: () => {
          controller.abort();
          return true;
        },
      },
      { signal: controller.signal },
    ),
  ).rejects.toMatchObject({ name: "AbortError" });
  expect(existsSync(path)).toBe(false);
  expect(existsSync(settings.env!.P4TICKETS!)).toBe(false);
});

test("a key rotation while first approval is pending never installs a replacement", async () => {
  await expect(
    connect(native, settings, {
      ...prompts,
      async trust() {
        await lab.restart({ rotateKey: true });
        return true;
      },
    }),
  ).rejects.toMatchObject({ name: "FingerprintChangedError" });
  expect(existsSync(settings.env!.P4TRUST!)).toBe(false);
});

test("default-security TLS: save, trust, sign in, restart and share tickets both ways", async () => {
  const store = new ProfileStore(join(lab.base, "config", "connections.json"));
  const profile = await store.save({ name: "Official fixture", port: lab.p4port, user: "dev" });
  await store.select(profile.id);
  const before = passwordPrompts;
  const session = await connect(native, settings, prompts);
  try {
    expect(session.status).toBe("logged-in");
    expect(passwordPrompts - before).toBe(1);
    expect((await lab.p4(["configure", "show", "security"])).stdout).toContain("security=4");
    expect(readFileSync(settings.env!.P4TRUST!, "utf8")).toContain(fingerprint);
    expect(await loginStatus(new P4(stock(settings)))).toMatchObject({
      user: "dev",
      authenticatedBy: "HostTicket",
    });
  } finally {
    await session.close();
  }

  const resumed = (await store.read()).profiles.find((p) => p.id === profile.id)!;
  const fromDisk = (await resolveSettings({ explicit: resumed, env: lab.env(), cwd: lab.base }))
    .settings;
  const reopen = await connect(native, fromDisk, {
    trust: () => {
      throw new Error("unexpected trust prompt");
    },
    prompt: () => {
      throw new Error("unexpected password prompt");
    },
  });
  try {
    expect(reopen.status).toBe("logged-in");
    await reopen.logout();
    expect(await loginStatus(new P4(stock(settings)))).toBeUndefined();
  } finally {
    await reopen.close();
  }

  const fallback = await connect(stock, settings, {
    ...prompts,
    prompt: () => {
      throw new Error("CLI must not acquire secrets");
    },
  });
  try {
    expect(fallback.status).toBe("signed-out");
    await expect(fallback.login()).rejects.toThrow("stock p4");
  } finally {
    await fallback.close();
  }
  await lab.p4(["login"], { stdin: `${LAB_PASSWORD}\n` });
  const fromStock = await connect(native, settings, {
    ...prompts,
    prompt: () => {
      throw new Error("stock ticket was ignored");
    },
  });
  try {
    expect(fromStock.status).toBe("logged-in");
  } finally {
    await fromStock.close();
  }
});

test("real expiration is identified by vendor id; concurrent reads share one re-login", async () => {
  await lab.p4(["group", "-i"], { stdin: "Group: expiry\nTimeout: 2\nUsers:\n\tdev\n" });
  await lab.p4(["logout"]);
  const session = await connect(native, settings, prompts);
  try {
    expect(session.status).toBe("expiring");
    await delay(2600);
    const fresh = native(settings);
    try {
      const response = await collect(fresh.run("clients", []));
      const error = response.find((item) => item.kind === "message");
      // At the sweep boundary the server may already have purged the expired
      // session, in which case it reports "logged out" rather than "expired".
      expect(error?.kind).toBe("message");
      if (error?.kind === "message") {
        expect([7480, 7486]).toContain(error.id ?? 0);
        expect(authIssue(error)).toBe(error.id === 7480 ? "expired" : "required");
      }
    } finally {
      await fresh.close();
    }
    const before = passwordPrompts;
    expect(await Promise.all([session.p4.clients(), session.p4.changes()])).toEqual([[], []]);
    expect(passwordPrompts - before).toBe(1);
  } finally {
    await session.close();
  }
}, 12000);

test("a missing-ticket diagnostic can retry a read, but never replays a mutation", async () => {
  rmSync(settings.env!.P4TICKETS!, { force: true });
  const session = await connect(native, settings, prompts, { authenticate: false });
  try {
    const before = passwordPrompts;
    await expect(
      session.p4.run("group", ["-i"], {
        input: { Group: "must-not-be-replayed", Users0: "dev" },
      }),
    ).rejects.toMatchObject({ messages: [expect.objectContaining({ id: 7189 })] });
    expect(passwordPrompts).toBe(before);
    expect(await session.p4.clients()).toEqual([]);
    expect(passwordPrompts - before).toBe(1);
  } finally {
    await session.close();
  }
});

test("a declined re-login signs out: later reads never prompt until an explicit sign-in", async () => {
  rmSync(settings.env!.P4TICKETS!, { force: true });
  let asked = 0;
  let decline = true;
  const session = await connect(
    native,
    settings,
    {
      ...prompts,
      prompt: () => {
        asked++;
        if (decline) throw new Error("declined by the user");
        return LAB_PASSWORD;
      },
    },
    { authenticate: false },
  );
  try {
    expect(session.needsSignIn).toBe(false);
    await expect(session.p4.clients()).rejects.toThrow();
    expect(asked).toBe(1);
    expect(session.needsSignIn).toBe(true);
    expect(session.status).toBe("signed-out");
    // Later reads, as a background refresh would issue, get the server's
    // missing-ticket error and do not prompt again.
    for (const read of [() => session.p4.clients(), () => session.p4.changes()])
      await expect(read()).rejects.toMatchObject({
        messages: [expect.objectContaining({ id: 7189 })],
      });
    expect(asked).toBe(1);
    decline = false;
    await session.login();
    expect(asked).toBe(2);
    expect(session.needsSignIn).toBe(false);
    expect(await session.p4.clients()).toEqual([]);
    // Logging out is also an explicit sign-out.
    await session.logout();
    expect(session.needsSignIn).toBe(true);
    expect(await loginStatus(new P4(stock(settings)))).toBeUndefined();
  } finally {
    await session.close();
  }
});

test("after logout the live connection is signed out too, on both transports and lanes", async () => {
  // R02-6, observed on 2026.1/3141402: after `logout` an open P4API connection
  // still answered `login -s` with AuthedBy HostTicket (even with the client's
  // password cleared); a new connection did not. The host reconnects.
  // Trust and a ticket, then the default ticket lifetime rather than the 2 s
  // one of the expiry test.
  await (await connect(native, settings, prompts)).close();
  // A fresh ticket first: on a slow machine the 2 s one has expired by now, the
  // delete is refused, and every later ticket would still last 2 s.
  // Under load the delete itself can land after that ticket expired, so retry
  // until the group is really gone instead of trusting one attempt.
  for (let attempt = 0; ; attempt++) {
    await lab.p4(["login"], { stdin: `${LAB_PASSWORD}\n` });
    await lab.p4(["group", "-d", "expiry"]).catch(() => {});
    const groups = await lab.p4(["groups"], { check: false });
    if (groups.exitCode === 0 && !/^expiry$/m.test(groups.stdout)) break;
    if (attempt === 4) throw new Error("could not delete the expiry group");
  }
  for (const open of [native, stock]) {
    await lab.p4(["login"], { stdin: `${LAB_PASSWORD}\n` });
    const session = await connect(open, settings, prompts);
    try {
      expect(session.needsSignIn).toBe(false);
      const lanes = ["interactive", "transfer"] as const;
      for (const lane of lanes)
        expect((await session.p4.run("login", ["-s"], { lane })).records[0]?.User).toBe("dev");
      await session.logout();
      expect(await loginStatus(new P4(stock(settings)))).toBeUndefined();
      expect(await loginStatus(session.p4)).toBeUndefined();
      for (const lane of lanes)
        await expect(session.p4.run("login", ["-s"], { lane })).rejects.toThrow(/invalid or unset/);
      await expect(session.p4.clients()).rejects.toThrow(/invalid or unset/);
    } finally {
      await session.close();
    }
  }
}, 30000);

test("changed fingerprint is a hard stop without replacing trust or showing password", async () => {
  const previous = readFileSync(settings.env!.P4TRUST!, "utf8");
  await lab.restart({ rotateKey: true });
  for (const transport of [native, stock])
    await expect(
      connect(transport, settings, {
        trust: () => {
          throw new Error("changed keys cannot be approved here");
        },
        prompt: () => {
          throw new Error("cannot ask for a password after rotation");
        },
      }),
    ).rejects.toMatchObject({ name: "FingerprintChangedError" });
  expect(readFileSync(settings.env!.P4TRUST!, "utf8")).toBe(previous);
});

// Needs a system code page with this letter, as Western European Windows has.
test.runIf(systemCodePage()?.encode("ü"))(
  "tickets and trust below a Windows folder with a non-ASCII name are the ones stock p4 uses",
  async () => {
    const home = join(lab.base, "Büro");
    mkdirSync(home, { recursive: true });
    const env = {
      ...settings.env,
      P4TRUST: join(home, "p4trust.txt"),
      P4TICKETS: join(home, "p4tickets.txt"),
    };
    const session = await connect(native, { ...settings, env }, prompts);
    await session.close();
    expect(existsSync(env.P4TRUST)).toBe(true);
    expect(existsSync(env.P4TICKETS)).toBe(true);
    expect(await loginStatus(new P4(stock({ ...settings, env })))).toMatchObject({ user: "dev" });
  },
  30_000,
);
