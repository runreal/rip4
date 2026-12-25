import { setTimeout as delay } from "node:timers/promises";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Page } from "playwright";
import { LAB_PASSWORD, LabServer, seed } from "@rip4/testkit";
import { ProfileStore } from "@rip4/core";
import type { Push } from "../src/shared/api.ts";
import { poll, wait, WebRun } from "./web.ts";

// Slice 17, served by rip4 --web against the pinned official p4d: review with the
// Pierre tree and the bundled diff worker, workspace switching, one shared
// session host for two tabs (and its recovery after it is killed), a reloaded
// tab, API refusals (cross-tab handles, bound checks, malformed envelopes), the
// page's web hardening in a real browser, large-diff chunk timings and the
// preview limit, then TLS first trust, password and OTP sign-in on a secure lab.
const posix = process.platform !== "win32";
const log = (step: string) => console.log(`Web served: ${step}`);

/** Session hosts started by this rip4 --web process (`hostCommand()` in p4-native). */
function hosts(run: WebRun) {
  const { stdout, status } = spawnSync("/bin/ps", ["-axww", "-o", "pid=,ppid=,command="], {
    encoding: "utf8",
  });
  assert.equal(status, 0);
  return stdout.split("\n").flatMap((line) => {
    const row = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    // From source: `<bun> …/packages/p4-native/{src/host-main.ts,dist/host-main.js}`; compiled: `<rip4> host`.
    return row &&
      Number(row[2]) === run.child.pid &&
      /(?:[/\\]p4-native[/\\](?:src|dist)[/\\]host-main\.[tj]s| host)$/.test(row[3] ?? "")
      ? [Number(row[1])]
      : [];
  });
}
async function profiles(lab: LabServer, user: string, client?: string) {
  const dir = join(lab.base, "web profiles");
  const store = new ProfileStore(join(dir, "connections.json"));
  await store.save({
    name: "Official fixture",
    port: lab.p4port,
    user,
    ...(client ? { client } : {}),
  });
  return { dir, store };
}
async function connect(page: Page) {
  await page.getByRole("button", { name: /^Official fixture/ }).click(wait);
}
async function active(page: Page, workspace: string) {
  await page.getByLabel("Active workspace").getByText(workspace, { exact: true }).waitFor(wait);
}
/** A raw API request with the run's cookie, for envelopes `run.call` cannot express. */
async function raw(run: WebRun, tab: string, body: string) {
  const cookies = await run.context.cookies(run.origin);
  const response = await fetch(`${run.origin}/api`, {
    method: "POST",
    headers: {
      Origin: run.origin,
      Cookie: cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join("; "),
      "Content-Type": "application/json",
      "X-Rip4-Tab": tab,
    },
    body,
  });
  const reply = response.ok ? ((await response.json()) as { ok: boolean }) : undefined;
  return { status: response.status, refused: !reply?.ok };
}
/** A refusal is either a non-2xx status (run.call throws) or an `ok: false` outcome. */
const refused = (attempt: Promise<{ ok: boolean }>) =>
  attempt.then(
    (reply) => !reply.ok,
    () => true,
  );

async function checkBounds(run: WebRun, first: Page, second: Page) {
  const call = run.call.bind(run) as (
    page: Page,
    op: string,
    ...args: unknown[]
  ) => Promise<{ ok: boolean }>;
  const outcomes = await Promise.all([
    refused(call(first, "run", "sync")),
    refused(call(first, "save", { name: "unsafe", user: "ignored", port: "rsh:/tmp/no-command" })),
    refused(call(first, "list", "files", 7)),
    refused(call(first, "save", { name: "x".repeat(100_000), port: "ignored", user: "ignored" })),
    refused(call(first, "chunk", "x".repeat(36), 0)),
    refused(call(first, "save", { name: "x", port: "ignored", user: "ignored", cwd: "/tmp" })),
  ]);
  assert.deepEqual(outcomes, [true, true, true, true, true, true]);
  // Malformed envelopes: the server answers each one, never with a success.
  const tab = await run.tab(first);
  const malformed = await Promise.all([
    raw(run, tab, "{not json"),
    raw(run, tab, "[]"),
    raw(run, tab, JSON.stringify({ op: "state" })),
    raw(run, tab, JSON.stringify({ op: "x".repeat(17), args: [] })),
    raw(run, tab, JSON.stringify({ op: "state", args: [1, 2, 3] })),
    raw(run, tab, JSON.stringify({ op: "state", args: ["x".repeat(300_000)] })),
    raw(run, "not-a-tab", JSON.stringify({ op: "state", args: [] })),
  ]);
  assert.ok(
    malformed.every((reply) => reply.refused),
    JSON.stringify(malformed),
  );
  assert.equal(malformed.at(-2)!.status, 413);
  assert.equal(malformed.at(-1)!.status, 409);
  // A handle belongs to the tab that listed it.
  const stolen = (await run.value(first, "list", "workspaces", "")).rows[0]!.id;
  const other = await run.call(second, "workspace", stolen);
  assert.ok(!other.ok && /Unknown or expired handle/.test(other.error.message));
}
/** Web hardening as a real browser sees it (unit tests check the server's answers). */
async function checkHardening(page: Page) {
  const result = await page.evaluate(async () => {
    const page = await fetch("/");
    const outside = await fetch("/outside.txt");
    const json = await fetch("/assets/manifest.json");
    const external = await fetch("https://example.test/").then(
      () => "loaded",
      () => "blocked",
    );
    const global = globalThis as Record<string, unknown>;
    return {
      node: ["require", "process", "Buffer", "global", "module", "Bun", "ipcRenderer"].map(
        (name) => typeof global[name],
      ),
      csp: page.headers.get("content-security-policy") ?? "",
      outside: outside.status,
      json: json.status,
      external,
    };
  });
  assert.deepEqual(result.node, Array(7).fill("undefined"));
  assert.ok(result.csp.startsWith("default-src 'none'"), result.csp);
  assert.match(result.csp, /connect-src 'self'/);
  assert.equal(result.outside, 404);
  assert.equal(result.json, 404);
  assert.equal(result.external, "blocked");
}
/**
 * A tab that reloads loses its state: its old id is refused, the page gets a new
 * one from its new socket's hello, and it can connect again.
 */
async function reloadRecovery(run: WebRun, page: Page) {
  const before = await run.tab(page);
  const { promise: hello, resolve } = Promise.withResolvers<string>();
  page.on("websocket", (socket) =>
    socket.on("framereceived", ({ payload }) => {
      if (typeof payload !== "string") return;
      const push = JSON.parse(payload) as Push;
      if (push.type === "hello") resolve(push.tab);
    }),
  );
  await page.reload();
  const after = await hello;
  assert.notEqual(after, before);
  await poll(
    () => raw(run, before, JSON.stringify({ op: "state", args: [] })),
    (reply) => reply.status === 409,
    "the old tab id refused",
  );
  const fresh = async () => {
    const cookies = await run.context.cookies(run.origin);
    const response = await fetch(`${run.origin}/api`, {
      method: "POST",
      headers: {
        Origin: run.origin,
        Cookie: cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join("; "),
        "Content-Type": "application/json",
        "X-Rip4-Tab": after,
      },
      body: JSON.stringify({ op: "state", args: [] }),
    });
    return (await response.json()) as {
      ok: boolean;
      value: { connected: boolean; workspace: string };
    };
  };
  assert.equal((await fresh()).value.connected, false, "the reloaded tab starts fresh");
  await connect(page);
  await active(page, "dev-main");
  await poll(
    fresh,
    (reply) => reply.ok && reply.value.connected && reply.value.workspace === "dev-main",
    "reconnect after reload",
  );
}
async function selectLarge(run: WebRun, page: Page, follow = true) {
  await run.value(page, "refresh");
  await run.settle(
    page,
    (state) =>
      state.activities.find((row) => row.label === "Refresh workspace")?.phase === "finished",
    "refresh",
  );
  await page.getByRole("button", { name: /default changelist/ }).click(wait);
  const larger = async () =>
    (await run.value(page, "list", "files", "")).rows.find((row) =>
      row.label.endsWith("/ipc-large.ts"),
    );
  await poll(larger, Boolean, "the large file").catch(async (error) => {
    console.error({
      state: await run.state(page),
      queue: await run.value(page, "list", "changes", ""),
      files: await run.value(page, "list", "files", ""),
    });
    throw error;
  });
  // A click on the file's row in the Pierre tree selects it, but the review stream
  // does not scroll to it and its scroll-follow selects README.md again (reported).
  // So the file is brought to the top of the stream by scrolling, as a reader does,
  // and the selection follows the scroll.
  const tree = page.locator("file-tree-container");
  await tree.getByRole("treeitem", { name: /ipc-large\.ts/ }).click(wait);
  const stream = page.locator(".review-body").last();
  await stream
    .getByText(/export const chunk0 =|Diff exceeds the web preview limit/)
    .first()
    .waitFor(wait);
  if (!follow) return;
  const box = (await stream.boundingBox())!;
  await page.mouse.move(box.x + box.width * 0.75, box.y + box.height / 2);
  let steady = 0;
  for (let step = 0; step < 400 && steady < 15; step++) {
    const name = (await run.state(page)).diff?.name ?? "";
    if (name.endsWith("/ipc-large.ts")) steady++;
    else {
      steady = 0;
      await page.mouse.wheel(0, 120);
      // The stream measures what is in view 90 ms after scrolling stops.
      await delay(250);
    }
    await delay(40);
  }
  assert.ok(steady >= 15, "the large file stays selected");
}
async function largeReview(run: WebRun, page: Page, lab: LabServer) {
  const cwd = lab.workspaceRoot("dev-main");
  await writeFile(
    join(cwd, "ipc-large.ts"),
    Array.from(
      { length: 3400 },
      (_, i) => `export const chunk${i} = "${"abc123".repeat(13)}";\n`,
    ).join(""),
  );
  await lab.p4(["add", "ipc-large.ts"], { client: "dev-main", cwd });
  await selectLarge(run, page);
  const { diff } = await run.settle(
    page,
    (state) => !!state.diff?.name.endsWith("/ipc-large.ts") && state.diff.length > 300_000,
    "the large diff",
  );
  const chunkMs: number[] = [],
    pingMs: number[] = [];
  let transferred = 0;
  for (let trial = 0; trial < 12; trial++)
    for (let i = 0; i * 32768 < diff!.length; i++) {
      const t = performance.now();
      transferred += (await run.value(page, "chunk", diff!.id, i)).length;
      chunkMs.push(performance.now() - t);
      const ping = performance.now();
      await run.state(page);
      pingMs.push(performance.now() - ping);
    }
  const p95 = (samples: number[]) =>
    samples.sort((a, b) => a - b)[Math.ceil(samples.length * 0.95) - 1]!;
  const timings = {
    characters: diff!.length,
    transferred,
    chunkP95: p95(chunkMs),
    stateP95: p95(pingMs),
  };
  assert.ok(timings.transferred > 900_000, JSON.stringify(timings));
  assert.ok(timings.chunkP95 < 60 && timings.stateP95 < 60, JSON.stringify(timings));
  await writeFile(
    join(cwd, "ipc-large.ts"),
    Array.from(
      { length: 6500 },
      (_, i) => `export const chunk${i} = "${"abc123".repeat(13)}";\n`,
    ).join(""),
  );
  // Over the limit the file is a summary only: the stream shows it without selecting it.
  await selectLarge(run, page, false);
  await page.getByText("Diff exceeds the web preview limit.").waitFor(wait);
  console.log(JSON.stringify({ test: "bounded HTTP API", ...timings, oversized: "summary only" }));
}

const lab = await LabServer.start();
let run: WebRun | undefined;
try {
  await seed(lab);
  const { dir, store } = await profiles(lab, "dev", "dev-main");
  run = await WebRun.start({
    env: {
      ...lab.env({ user: "dev", client: "dev-main" }),
      ...(posix ? { TMPDIR: lab.base } : { TEMP: lab.base, TMP: lab.base }),
      RIP4_CONFIG_DIR: dir,
    },
    base: lab.base,
    consent: (shown) => shown.kind === "local-root" && shown.detail.includes(lab.base + "/ws/"),
  });
  const first = run.page;
  // The unlock page navigates to the app; the app's socket says hello once it runs.
  await run.tab(first);
  await checkHardening(first);
  log("no Node globals, CSP header, external fetch blocked, paths outside the assets 404");

  await connect(first);
  await active(first, "dev-main");
  await first.getByText("now with shouting", { exact: false }).waitFor(wait);
  await first
    .locator("html[data-highlighted=worker]")
    .waitFor({ timeout: 7000 })
    .catch(async (error) => {
      const state = await run!.state(first);
      console.error({
        dataset: await first.evaluate(() => ({ ...document.documentElement.dataset })),
        patchStart: state.diff?.length
          ? (await run!.value(first, "chunk", state.diff.id, 0)).slice(0, 150)
          : "",
        resources: await first.evaluate(() =>
          performance
            .getEntriesByType("resource")
            .filter((x) => x.name.includes("worker"))
            .map((x) => x.name),
        ),
      });
      throw error;
    });
  await first.locator("file-tree-container").waitFor(wait);
  const tree = await first.locator("file-tree-container").evaluate((element) => ({
    height: element.getBoundingClientRect().height,
    hasRows: element.shadowRoot?.querySelectorAll("[role=treeitem]").length ?? 0,
  }));
  assert.ok(tree.height > 0 && tree.hasRows > 0, JSON.stringify(tree));
  assert.equal((await store.read()).active, (await store.read()).profiles[0]?.id);
  await first.getByRole("button", { name: /^dev-feature/ }).click(wait);
  await active(first, "dev-feature");
  await first.getByRole("button", { name: /^dev-main/ }).click(wait);
  await active(first, "dev-main");
  log("review with the Pierre tree and the bundled diff worker; workspaces switched");

  const opening = run.context.waitForEvent("page", wait);
  await first.getByRole("button", { name: "New tab" }).click(wait);
  const second = await opening;
  await second.waitForLoadState();
  await connect(second);
  await active(second, "dev-main");
  await checkBounds(run, first, second);
  log("bound checks, malformed envelopes and cross-tab handles refused");

  if (posix) {
    const shared = await poll(
      async () => hosts(run!),
      (pids) => pids.length > 0,
      "a host",
    );
    assert.equal(shared.length, 1, JSON.stringify(shared));
    await first.close();
    await second.getByRole("button", { name: "Refresh", exact: true }).click(wait);
    await second.getByText("now with shouting", { exact: false }).waitFor(wait);
    assert.deepEqual(hosts(run), shared);
    process.kill(shared[0]!, "SIGKILL");
    await second.getByRole("alert").filter({ hasText: "session host exited" }).waitFor(wait);
    await second.getByRole("button", { name: "Refresh", exact: true }).click(wait);
    await second.getByText("now with shouting", { exact: false }).waitFor(wait);
    const replaced = hosts(run);
    assert.equal(replaced.length, 1);
    assert.notDeepEqual(replaced, shared);
    log("two tabs shared one session host; a killed host was told and replaced");
  }
  await largeReview(run, second, lab);
  await reloadRecovery(run, second);
  log("a reloaded tab got a new id, its old id was refused, and it reconnected");
  const running = posix ? hosts(run) : [];
  assert.equal(await run.stop(), 0);
  run = undefined;
  for (const pid of running) assert.throws(() => process.kill(pid, 0), /ESRCH/);
  console.log(
    "Web served review, Pierre tree and bundled worker; workspace, shared host, reload recovery, hardening and API refusals passed.",
  );
} finally {
  await run?.stop().catch(() => undefined);
  await lab.stop();
}

if (posix) {
  const secure = await LabServer.start({ secure: true });
  try {
    const script = join(secure.base, "mfa.sh"),
      otp = "741852",
      user = "fixture-mfa",
      password = "Fixture-final-MFA-pass-742!";
    await writeFile(
      script,
      `case "$1" in
list) cat >/dev/null; printf '%s\\n' '{"status":0,"methodlist":[["fixture","Fixture OTP"]]}' ;;
init) cat >/dev/null; printf '%s\\n' '{"status":0,"scheme":"otp-generated","message":"Fixture verification code"}' ;;
verify) read -r code; cat >/dev/null; if [ "$code" = ${otp} ]; then printf '%s\\n' '{"status":0,"message":"Fixture OTP accepted"}'; else printf '%s\\n' '{"status":1,"message":"Fixture OTP rejected"}'; fi ;;
esac
`,
    );
    await secure.p4(["trust", "-y"]);
    await secure.p4(["login"], { stdin: LAB_PASSWORD + "\n" });
    await secure.p4(["triggers", "-i"], {
      stdin: `Triggers:\n  fixture-list auth-pre-2fa auth "/bin/sh ${script} list"\n  fixture-init auth-init-2fa auth "/bin/sh ${script} init"\n  fixture-verify auth-check-2fa auth "/bin/sh ${script} verify"\n`,
    });
    await secure.p4(["protect", "-i"], {
      stdin: `Protections:\n\tsuper user dev * //...\n\twrite user ${user} * //...\n`,
    });
    await secure.p4(["user", "-f", "-i"], {
      stdin: `User: ${user}\nEmail: mfa@example.test\nFullName: MFA Fixture\nAuthMethod: perforce+2fa\n`,
    });
    await secure.p4(["passwd", user], { stdin: `${LAB_PASSWORD}\n${LAB_PASSWORD}\n` });
    await secure.p4(["passwd"], { user, stdin: `${LAB_PASSWORD}\n${password}\n${password}\n` });
    await secure.restart();
    await rm(secure.env().P4TRUST!, { force: true });
    const { dir, store } = await profiles(secure, user);
    // The fingerprint is approved in the page's trust consent; every consent is recorded.
    run = await WebRun.start({
      env: { ...secure.env({ user }), TMPDIR: secure.base, RIP4_CONFIG_DIR: dir },
      base: secure.base,
      consent: (shown) => (shown.kind === "trust" ? true : undefined),
    });
    const page = run.page;
    await connect(page);
    for (const [prompt, value] of [
      ["Enter password:", password],
      ["Enter OTP:", otp],
    ] as const) {
      await page.getByText(prompt, { exact: true }).waitFor(wait);
      await page.getByLabel("Answer").fill(value);
      await page.getByRole("button", { name: "Continue", exact: true }).click();
    }
    await page.getByRole("button", { name: "Refresh", exact: true }).waitFor(wait);
    const trust = await run.consented("trust");
    assert.equal(trust.title, "Verify server fingerprint");
    assert.match(
      `${trust.message}\n${trust.detail}`,
      new RegExp(`${secure.p4port.replace(/[.[\]]/g, "\\$&")}[^]*([0-9A-F]{2}:){8}`),
    );
    await poll(async () => (await store.read()).active, Boolean, "the active profile");
    assert.equal((await secure.p4(["login2", "-s"], { user })).stdout.includes("validated"), true);
    assert.equal(await run.stop(), 0);
    run = undefined;
    console.log("Web TLS first-trust, password login and official p4d OTP validated.");
  } finally {
    await run?.stop().catch(() => undefined);
    await secure.stop();
  }
}
