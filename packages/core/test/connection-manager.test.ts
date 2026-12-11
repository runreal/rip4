import { setTimeout as delay } from "node:timers/promises";
import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { CliTransport } from "@rip4/p4";
import { LabServer, LAB_PASSWORD } from "@rip4/testkit";
import { openTestHost } from "../../p4-native/test/fixture-host.ts";
import {
  ConnectionManager,
  ProfileStore,
  ShellController,
  UiStateStore,
  setAsideLabel,
  StorageNotices,
  type ConnectionChallenge,
  type ConnectionPrompts,
} from "../src/index.ts";

let lab: LabServer;
beforeAll(async () => {
  lab = await LabServer.start({ secure: true });
}, 30_000);
afterAll(() => lab?.stop());

/**
 * Wait until the manager asks something, then return the question. A TLS connection to a
 * fresh lab server can take several seconds on slow CI runners (macos-15-intel).
 */
async function challenged(manager: ConnectionManager): Promise<ConnectionChallenge> {
  for (const deadline = Date.now() + 15_000; Date.now() < deadline;) {
    const challenge = manager.getSnapshot().challenge;
    if (challenge) return challenge;
    await delay(10);
  }
  throw new Error("no challenge");
}

test("the manager discovers, trusts and signs in through challenges, then saves, edits and removes", async () => {
  const store = new ProfileStore(join(lab.base, "manager", "connections.json"));
  const manager = new ConnectionManager(openTestHost, {
    store,
    shell: new ShellController(new UiStateStore(join(lab.base, "manager", "ui.json"))),
    cwd: lab.base,
    env: lab.env(),
  });
  try {
    const starting = manager.start();
    // First contact with the TLS server: the fingerprint is a question to the UI.
    const trust = await challenged(manager);
    expect(trust.kind).toBe("trust");
    expect(trust.text).toContain(lab.p4port);
    trust.answer("yes");
    // The default-security server then asks for the password.
    let secret = await challenged(manager);
    while (secret === trust) secret = await challenged(manager);
    expect(secret.kind).toBe("secret");
    secret.answer(LAB_PASSWORD);
    const first = await starting;
    expect(first?.discovered).toBe(true);
    const state = manager.getSnapshot();
    expect(state.challenge).toBeUndefined();
    expect(state.current).toBe("discovered");
    expect(state.session?.status).toBe("logged-in");
    expect(state.statuses.discovered).toBe("logged-in");
    expect(existsSync(lab.env().P4TRUST!)).toBe(true);
    for (let i = 0; i < 200 && manager.shell.getSnapshot().status !== "ready"; i++) await delay(10);
    expect(manager.shell.getSnapshot().user).toBe("dev");

    // A saved profile becomes the active one when opened; the ticket is shared, so no prompt.
    const saved = await manager.save({ name: "Lab", port: lab.p4port, user: "dev" });
    expect(manager.getSnapshot().rows.map((row) => row.id)).toEqual(["discovered", saved.id]);
    expect(await manager.open(saved.id)).toBeDefined();
    expect(manager.getSnapshot().current).toBe(saved.id);
    expect((await store.read()).active).toBe(saved.id);

    // Editing the open profile closes its session; removing it drops the row.
    await manager.save({ name: "Lab renamed", port: lab.p4port, user: "dev" }, saved.id);
    expect(manager.getSnapshot().session).toBeUndefined();
    expect(manager.getSnapshot().statuses[saved.id]).toBe("not connected");
    expect(manager.getSnapshot().rows.find((row) => row.id === saved.id)?.name).toBe("Lab renamed");
    await manager.remove(saved.id);
    expect(manager.getSnapshot().rows.map((row) => row.id)).toEqual(["discovered"]);
    expect((await store.read()).profiles).toHaveLength(0);
  } finally {
    await manager.close();
  }
}, 60_000);

test("refusing a challenge fails the attempt and records why; cancel aborts a pending prompt", async () => {
  const other = await LabServer.start({ secure: true });
  const manager = new ConnectionManager(openTestHost, {
    store: new ProfileStore(join(other.base, "refuse", "connections.json")),
    shell: new ShellController(new UiStateStore(join(other.base, "refuse", "ui.json"))),
    cwd: other.base,
    env: other.env(),
  });
  try {
    const starting = manager.start();
    (await challenged(manager)).answer();
    await starting;
    const refused = manager.getSnapshot();
    expect(refused.session).toBeUndefined();
    expect(refused.error).toBeDefined();
    expect(refused.connecting).toBe(false);
    expect(existsSync(other.env().P4TRUST!)).toBe(false);

    const again = manager.open("discovered");
    await challenged(manager);
    manager.cancel();
    expect(await again).toBeUndefined();
    expect(manager.getSnapshot().challenge).toBeUndefined();
    expect(manager.getSnapshot().connecting).toBe(false);
  } finally {
    await manager.close();
    await other.stop();
  }
}, 60_000);

test("an endpoint check refuses a row before any transport opens, and can rewrite its port", async () => {
  const base = join(lab.base, "endpoint");
  const store = new ProfileStore(join(base, "connections.json"));
  let opened = 0;
  const manager = new ConnectionManager(
    () => {
      opened++;
      throw new Error("no transport in this test");
    },
    {
      store,
      shell: new ShellController(new UiStateStore(join(base, "ui.json"))),
      cwd: lab.base,
      env: lab.env(),
      checkEndpoint: (port) => {
        if (port.startsWith("rsh:")) throw new Error("Use a TCP or TLS server");
        return port.trim();
      },
    },
  );
  try {
    const local = await store.save({ name: "Local", port: "rsh:p4d -i", user: "dev" });
    await manager.reload();
    expect(await manager.open(local.id)).toBeUndefined();
    expect(manager.getSnapshot().error).toBe("Use a TCP or TLS server");
    expect(manager.getSnapshot().connecting).toBe(false);
    expect(opened).toBe(0);

    const network = await store.save({ name: "Net", port: " ssl:example:1666 ", user: "dev" });
    await manager.reload();
    const seen: (string | undefined)[] = [];
    const checked = new ConnectionManager(
      (settings) => {
        seen.push(settings.port);
        throw new Error("no transport in this test");
      },
      {
        store,
        shell: new ShellController(new UiStateStore(join(base, "ui2.json"))),
        cwd: lab.base,
        env: lab.env(),
        checkEndpoint: (port) => port.trim(),
      },
    );
    try {
      await checked.reload();
      await checked.open(network.id);
      expect(seen).toEqual(["ssl:example:1666"]);
    } finally {
      await checked.close();
    }
  } finally {
    await manager.close();
  }
});

test("injected prompts replace the trust challenge; decorate wraps the source the shell takes", async () => {
  const other = await LabServer.start({ secure: true });
  const trusted: string[] = [];
  const decorated: string[] = [];
  const manager = new ConnectionManager(openTestHost, {
    store: new ProfileStore(join(other.base, "native", "connections.json")),
    shell: new ShellController(new UiStateStore(join(other.base, "native", "ui.json"))),
    cwd: other.base,
    env: other.env(),
    prompts: {
      trust: ({ port, fingerprint }) => {
        trusted.push(`${port} ${fingerprint}`);
        return true;
      },
    },
    decorate: (source, row) => {
      decorated.push(row.id);
      return { ...source, warning: "decorated" };
    },
  });
  try {
    const starting = manager.start();
    // Trust was answered natively, so the first question in the window is the password.
    const secret = await challenged(manager);
    expect(secret.kind).toBe("secret");
    expect(trusted).toHaveLength(1);
    expect(trusted[0]).toContain(other.p4port);
    secret.answer(LAB_PASSWORD);
    expect((await starting)?.id).toBe("discovered");
    expect(manager.getSnapshot().session?.status).toBe("logged-in");
    expect(decorated).toEqual(["discovered"]);
    for (let i = 0; i < 200 && manager.shell.getSnapshot().status !== "ready"; i++) await delay(10);
    expect(manager.shell.getSnapshot().warning).toBe("decorated");
  } finally {
    await manager.close();
    await other.stop();
  }
}, 60_000);

test("a cancelled sign-in is no error; logout, sign in again and disconnect keep the row's status", async () => {
  const other = await LabServer.start({ secure: true });
  const manager = new ConnectionManager(openTestHost, {
    store: new ProfileStore(join(other.base, "again", "connections.json")),
    shell: new ShellController(new UiStateStore(join(other.base, "again", "ui.json"))),
    cwd: other.base,
    env: other.env(),
    prompts: { trust: () => true },
  });
  try {
    await manager.discover();
    expect(manager.getSnapshot().session).toBeUndefined();
    // Refusing the password prompt (Esc, or the window's Cancel) is not a failure to show.
    const refused = manager.open("discovered");
    (await challenged(manager)).answer();
    expect(await refused).toBeUndefined();
    expect(manager.getSnapshot().error).toBeUndefined();
    expect(manager.getSnapshot().statuses.discovered).toBe("not connected");

    const opening = manager.open("discovered");
    (await challenged(manager)).answer(LAB_PASSWORD);
    expect(await opening).toBeDefined();
    // The shell has taken the session by the time open resolves.
    expect(manager.shell.getSnapshot().user).toBe("dev");
    expect(manager.shell.getSnapshot().transport).not.toBe("");

    await manager.logout();
    expect(manager.getSnapshot().statuses.discovered).toBe("signed-out");
    expect(manager.getSnapshot().session?.needsSignIn).toBe(true);

    // Cancelling the sign-in leaves the session signed out without an error.
    const cancelled = manager.login();
    await challenged(manager);
    manager.cancel();
    expect(await cancelled).toBe(false);
    expect(manager.getSnapshot().error).toBeUndefined();
    expect(manager.getSnapshot().challenge).toBeUndefined();
    expect(manager.getSnapshot().statuses.discovered).toBe("signed-out");

    const again = manager.login();
    const prompt = await challenged(manager);
    expect(prompt.kind).toBe("secret");
    prompt.answer(LAB_PASSWORD);
    expect(await again).toBe(true);
    expect(manager.getSnapshot().statuses.discovered).toBe("logged-in");
    expect((await other.p4(["login", "-s"])).stdout).toContain("dev");

    await manager.disconnect();
    expect(manager.getSnapshot()).toMatchObject({ session: undefined, current: undefined });
    expect(manager.getSnapshot().statuses.discovered).toBe("not connected");
    expect(manager.shell.getSnapshot().user).toBe("");
  } finally {
    await manager.close();
    await other.stop();
  }
}, 60_000);

test("a prompt the server does not mark secret is asked as text", async () => {
  const manager = new ConnectionManager(() => {
    throw new Error("no transport in this test");
  });
  try {
    const prompts = (manager as unknown as { prompts: ConnectionPrompts }).prompts;
    const signal = new AbortController().signal;
    const text = prompts.prompt({ text: "Enter your code: ", secret: false }, signal);
    const asked = manager.getSnapshot().challenge!;
    expect(asked).toMatchObject({ kind: "text", text: "Enter your code:" });
    asked.answer("123");
    expect(await text).toBe("123");
    const secret = prompts.prompt({ text: "Enter password:", secret: true }, signal);
    expect(manager.getSnapshot().challenge?.kind).toBe("secret");
    manager.getSnapshot().challenge!.answer();
    await expect(secret).rejects.toMatchObject({ name: "AbortError" });
  } finally {
    await manager.close();
  }
});

test("stock p4 signed out: the hint is the caller's, or none", async () => {
  const other = await LabServer.start({ secure: true });
  try {
    for (const hint of ["Run p4 login, then connect again.", false] as const) {
      const base = join(other.base, `hint-${hint}`);
      const manager = new ConnectionManager(
        (settings) => new CliTransport({ ...settings, executable: other.toolchain.p4 }),
        {
          store: new ProfileStore(join(base, "connections.json")),
          shell: new ShellController(new UiStateStore(join(base, "ui.json"))),
          cwd: other.base,
          env: other.env(),
          prompts: { trust: () => true },
          stockLoginHint: hint,
        },
      );
      try {
        await manager.discover();
        const session = await manager.open("discovered");
        expect(session?.status).toBe("signed-out");
        expect(manager.getSnapshot().error).toBe(hint || undefined);
        if (hint) expect(manager.getSnapshot().failure?.code).toBe("not-signed-in");
      } finally {
        await manager.close();
      }
    }
  } finally {
    await other.stop();
  }
}, 60_000);

test("managers that share notices tell a damaged file once", async () => {
  const base = join(lab.base, "notices");
  await mkdir(base, { recursive: true });
  const path = join(base, "connections.json");
  await writeFile(path, "{ not json");
  const store = new ProfileStore(path);
  const notices = new StorageNotices([store.storage]);
  const make = (name: string) =>
    new ConnectionManager(openTestHost, {
      store,
      notices,
      shell: new ShellController(new UiStateStore(join(base, `${name}.json`))),
      cwd: lab.base,
      env: {},
    });
  const first = make("one");
  const second = make("two");
  try {
    await first.reload();
    await second.reload();
    expect(notices.getSnapshot()).toHaveLength(1);
    expect(setAsideLabel(notices.getSnapshot()[0]!)).not.toContain(base);
    notices.acknowledge();
    await second.reload();
    expect(second.notices.getSnapshot()).toEqual([]);
  } finally {
    await first.close();
    await second.close();
  }
});

test("cancel aborts shell.replace during initial workspaces and queue loading", async () => {
  for (const stage of ["workspaces", "queue"] as const) {
    const base = join(lab.base, `cancel-replace-${stage}`);
    let reached!: () => void;
    const waiting = new Promise<void>((resolve) => {
      reached = resolve;
    });
    let signalAborted = false;
    let closed = false;
    const manager = new ConnectionManager(openTestHost, {
      store: new ProfileStore(join(base, "connections.json")),
      shell: new ShellController(new UiStateStore(join(base, "ui.json"))),
      cwd: lab.base,
      env: lab.env(),
      prompts: { trust: () => true, prompt: () => LAB_PASSWORD },
      decorate: (src) => ({
        ...src,
        workspaces:
          stage === "workspaces"
            ? (signal) => {
                reached();
                return new Promise((_resolve, reject) => {
                  signal.addEventListener(
                    "abort",
                    () => {
                      signalAborted = true;
                      reject(signal.reason);
                    },
                    { once: true },
                  );
                });
              }
            : async () => [{ client: "ws-one", Root: base }],
        queue:
          stage === "queue"
            ? (_workspace, signal) => {
                reached();
                return new Promise((_resolve, reject) => {
                  signal.addEventListener(
                    "abort",
                    () => {
                      signalAborted = true;
                      reject(signal.reason);
                    },
                    { once: true },
                  );
                });
              }
            : src.queue,
        close: async () => {
          closed = true;
          await src.close();
        },
      }),
    });
    try {
      await manager.discover();
      const opening = manager.open("discovered");
      await waiting;
      expect(manager.getSnapshot().connecting).toBe(true);
      manager.cancel();
      expect(await opening).toBeUndefined();
      expect(signalAborted).toBe(true);
      expect(closed).toBe(true);
      expect(manager.getSnapshot()).toMatchObject({
        connecting: false,
        session: undefined,
        current: undefined,
        error: undefined,
      });
      expect(manager.getSnapshot().statuses.discovered).toBe("not connected");
    } finally {
      await manager.close();
    }
  }
}, 60_000);
