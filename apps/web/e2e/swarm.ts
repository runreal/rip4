import { setTimeout as delay } from "node:timers/promises";
import assert from "node:assert/strict";
import { createHash, X509Certificate } from "node:crypto";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { chromium, type Browser, type Page } from "playwright";
import { ProfileStore } from "@rip4/core";
import { REPO_ROOT, spawnPty } from "@rip4/testkit";
import { SwarmLab } from "../../../packages/testkit/src/swarm-lab.ts";
import { WebRun } from "./web.ts";

// Slice 14 Swarm roundtrip, served by rip4 --web against the opt-in Swarm lab
// (pinned P4D and official Swarm images in the local Docker daemon).
const wait = { timeout: 35_000 };
async function until<T>(label: string, fn: () => Promise<T | undefined> | T | undefined) {
  const end = Date.now() + 65_000;
  while (Date.now() < end) {
    const value = await fn();
    if (value !== undefined) return value;
    await delay(120);
  }
  throw new Error(label + " did not settle");
}
const panel = (page: Page) =>
  page.getByRole("region", { name: "P4 Code Review integration", exact: true });
const button = (page: Page, name: string) => panel(page).getByRole("button", { name, exact: true });
const confirm = (page: Page) =>
  page
    .getByRole("dialog", { name: "Confirm Code Review action" })
    .getByRole("button", { name: "Confirm", exact: true });
const lab = await SwarmLab.start();
console.log("Swarm fixture: pinned P4D, workers, HTTPS and starter review ready");
try {
  const config = join(lab.base, "rip4-profile");
  const workspace = join(lab.base, "workspace");
  const reviewerRoot = join(lab.base, "reviewer-workspace");
  await mkdir(reviewerRoot, { recursive: true });
  await lab.p4(["client", "-i"], {
    user: lab.accounts.reviewer.user,
    input: `Client: swarm-reviewer\nOwner: ${lab.accounts.reviewer.user}\nRoot: ${reviewerRoot}\nView:\n\t//depot/... //swarm-reviewer/...\n`,
  });
  const store = new ProfileStore(join(config, "connections.json"));
  const author = await store.save({
    name: "Lab author",
    port: lab.p4port,
    user: lab.accounts.author.user,
    client: lab.fixture.client,
    charset: "utf8",
  });
  const reviewer = await store.save({
    name: "Lab reviewer",
    port: lab.p4port,
    user: lab.accounts.reviewer.user,
    client: "swarm-reviewer",
    charset: "utf8",
  });
  const newFile = join(workspace, "rip4-swarm-review.txt");
  await writeFile(newFile, "RIP4_SWARM_BASE\ncontext\nlast\n");
  await lab.p4(["add", newFile]);
  await lab.p4(["submit", "-d", "rip4 feature base"]);
  await lab.p4(["edit", newFile]);
  await writeFile(newFile, "RIP4_SWARM_FIRST\ncontext\nlast\n");
  const made = await lab.p4(["change", "-i"], {
    input: `Change: new\nClient: ${lab.fixture.client}\nDescription:\n\tRip4 e2e Swarm request\n`,
  });
  const shelf = /Change (\d+) created/.exec(made)?.[1];
  assert.ok(shelf);
  await lab.p4(["reopen", "-c", shelf, newFile]);
  await lab.p4(["shelve", "-c", shelf]);
  const env = {
    ...lab.env(),
    RIP4_CONFIG_DIR: config,
    NODE_EXTRA_CA_CERTS: lab.caFile,
  };
  // The path browser walks real paths, so the server receives the resolved CA path.
  const caPaths = [lab.caFile, await realpath(lab.caFile)];
  let unexpected: string | undefined;
  const run = await WebRun.start({
    env,
    base: lab.base,
    // R14-13: the private CA comes from the page's path picker; only the server sees its path.
    pick: (kind) => {
      if (kind === "swarm-ca") return lab.caFile;
      unexpected ??= `Unexpected path pick: ${kind}`;
      return undefined;
    },
    consent: (shown) => {
      if (shown.kind === "swarm") {
        if (
          shown.title !== "Confirm Swarm request" ||
          (!shown.detail.startsWith(lab.url) &&
            !shown.detail.startsWith("Publication from local note"))
        ) {
          unexpected ??= `Unexpected Swarm consent: ${JSON.stringify(shown)}`;
          return false;
        }
        return true;
      }
      if (shown.kind === "local-root") return false;
      return undefined;
    },
  });
  let vendorBrowser: Browser | undefined;
  let vendorPage: Page | undefined;
  try {
    const connect = async (page: Page, name: string, password: string) => {
      const before = lab.swarmConnections;
      await page.getByRole("button", { name: new RegExp(`^${name}`) }).click(wait);
      await page.getByRole("button", { name: "Review settings", exact: true }).waitFor(wait);
      assert.equal(await page.getByRole("list", { name: "Review queue" }).count(), 0);
      const off = await run.call(page, "swarm", "list", { filter: "all" });
      assert.ok(!off.ok, "a disabled profile refuses Swarm requests");
      assert.equal(lab.swarmConnections, before, "disabled profile must make no HTTP connection");
      await page.getByRole("button", { name: "Review settings", exact: true }).click(wait);
      await panel(page).getByLabel("Code Review URL").fill(lab.url);
      // The lab's certificate is self-signed: trust it as a private CA (R14-13).
      await button(page, "Choose private CA certificate…").click(wait);
      await panel(page).getByText("Private CA certificate chosen", { exact: true }).waitFor(wait);
      assert.ok(!(await page.content()).includes(lab.caFile), "the window never shows the CA path");
      await button(page, "Review connection settings").click(wait);
      await confirm(page).click(wait);
      // R14-3: rip4 issues an all-hosts ticket (`login -a -p`) after the user enters a password.
      await page
        .getByText(/needs a Perforce ticket valid from any host/)
        .waitFor(wait)
        .catch(async (error: unknown) => {
          console.error("Swarm configure panel:", await panel(page).innerText());
          throw error;
        });
      await page.getByLabel("Answer").fill(password);
      await page.getByRole("button", { name: "Continue", exact: true }).click(wait);
      await panel(page).getByRole("heading", { name: "P4 Code Review", exact: true }).waitFor(wait);
    };
    const page = run.page;
    await connect(page, "Lab author", lab.accounts.author.password);
    console.log("Swarm web author: disabled gate and explicit HTTPS consent passed");
    // Reconfigure while enabled: the URL is prefilled; the CA is chosen again, natively.
    await button(page, "Change Code Review settings").click(wait);
    assert.ok((await panel(page).getByLabel("Code Review URL").inputValue()).startsWith(lab.url));
    await button(page, "Choose private CA certificate…").click(wait);
    await panel(page).getByText("Private CA certificate chosen", { exact: true }).waitFor(wait);
    await button(page, "Review connection settings").click(wait);
    await confirm(page).click(wait);
    await page.getByText(/needs a Perforce ticket valid from any host/).waitFor(wait);
    await page.getByLabel("Answer").fill(lab.accounts.author.password);
    await page.getByRole("button", { name: "Continue", exact: true }).click(wait);
    await panel(page)
      .getByText(/trusting a private certificate authority/)
      .waitFor(wait);
    const caApproval = run.consents.find(
      (shown) => shown.kind === "swarm" && shown.detail.includes("private certificate authority"),
    );
    assert.ok(
      caApproval && caPaths.some((path) => caApproval.detail.includes(path)),
      "the approval names the CA file",
    );
    assert.equal(unexpected, undefined);
    const shown = await run.state(page);
    assert.equal(shown.swarm?.privateCa, true);
    assert.ok(!JSON.stringify(shown).includes(lab.caFile));
    assert.ok(
      caPaths.includes(
        (await store.read()).profiles.find((p) => p.id === author.id)?.swarm?.caFile ?? "",
      ),
      "the saved binding keeps the CA path",
    );
    console.log("Swarm web author: reconfigured while enabled with a private CA handle");
    await panel(page).getByLabel("Numbered shelf").fill(shelf);
    await panel(page).getByLabel("Reviewers").fill(reviewer.user);
    await button(page, "Preview review request").click(wait);
    await confirm(page).click(wait);
    const request = panel(page).getByText(/Requested Swarm review \d+/);
    const requestMessage = await request.innerText(wait).catch(async (error: unknown) => {
      console.error("Synthetic Swarm create panel", await panel(page).innerText());
      throw error;
    });
    const id = Number(/Requested Swarm review (\d+)/.exec(requestMessage)?.[1]);
    assert.ok(id);
    const api = async () => {
      const response = await lab.api(`/api/v11/reviews/${id}`, lab.accounts.reviewer);
      const value = (await response.json()) as {
        data?: {
          reviews: {
            state: string;
            versions: unknown[];
            participantsData?: Record<string, { vote?: { value: number; version: number } }>;
          }[];
        };
      };
      return value.data?.reviews[0];
    };
    await until("official first review archive", async () =>
      (await api())?.versions.length === 1 ? true : undefined,
    );
    const nextTab = run.context.waitForEvent("page", wait);
    await page.getByRole("button", { name: "New tab", exact: true }).click(wait);
    const rPage = await nextTab;
    await rPage.waitForLoadState();
    await connect(rPage, "Lab reviewer", lab.accounts.reviewer.password);
    const openReview = async (view: Page) => {
      await panel(view)
        .getByRole("combobox", { name: /^Queue/ })
        .selectOption("all");
      await panel(view)
        .getByRole("button", { name: new RegExp(`^#${id} Rip4 e2e`) })
        .click(wait);
      await panel(view).getByLabel("Review version").waitFor(wait);
    };
    await openReview(page);
    await openReview(rPage);
    console.log("Swarm web reviewer: exact archived version opened");
    await rPage
      .getByTestId("real-diff")
      .getByText("RIP4_SWARM_FIRST", { exact: true })
      .waitFor(wait);
    await panel(rPage).getByLabel("Comment body").fill("Line note from Web");
    await panel(rPage)
      .getByLabel("File for inline comment")
      .selectOption({ label: "//depot/rip4-swarm-review.txt" });
    await panel(rPage).getByLabel("Diff line").fill("1");
    await button(rPage, "Post comment").click(wait);
    await rPage
      .getByTestId("inline-swarm-note")
      .getByText(/Line note from Web/)
      .waitFor(wait);
    const remoteComments = async () => {
      const response = await lab.api(`/api/v11/comments/reviews/${id}`, lab.accounts.reviewer);
      const reply = (await response.json()) as {
        data?: {
          comments: {
            id: number;
            user: string;
            body: string;
            context: { rightLine?: number; version?: number; comment?: number };
          }[];
        };
      };
      return reply.data?.comments ?? [];
    };
    const posted = await until("actual Swarm line context", async () =>
      (await remoteComments()).find(
        (comment) =>
          comment.user === reviewer.user &&
          comment.context.rightLine === 1 &&
          comment.context.version === 1,
      ),
    );
    await page.bringToFront();
    await panel(page).getByText("Line note from Web", { exact: true }).waitFor(wait); // poll on the author tab
    const exactReply = panel(page).getByRole("listitem").filter({ hasText: "Line note from Web" });
    await exactReply.getByRole("button", { name: "Reply", exact: true }).click(wait);
    await exactReply.getByLabel("Reply").fill("Reply from second web profile");
    await exactReply.getByRole("button", { name: "Post reply", exact: true }).click(wait);
    await until("official reply", async () =>
      (await remoteComments()).find(
        (comment) => comment.context.comment === posted.id && comment.user === author.user,
      ),
    );
    await page.getByRole("button", { name: "Review notes", exact: true }).click(wait);
    const local = page.getByRole("complementary", { name: "Local review notes" });
    await local.getByRole("button", { name: "Add note", exact: true }).click(wait);
    await local.getByLabel("Scope").selectOption("change");
    await local.getByLabel("Note text").fill("Publication from local note: exact body");
    await local.getByRole("button", { name: "Save note", exact: true }).click(wait);
    await local.getByText("Publication from local note: exact body", { exact: true }).waitFor(wait);
    assert.ok(
      !(await remoteComments()).some(
        (row) => row.body === "Publication from local note: exact body",
      ),
    );
    await page.getByRole("button", { name: "Hide notes", exact: true }).click(wait);
    await openReview(page);
    await panel(page)
      .getByLabel("Local note")
      .selectOption({ label: "Change: Publication from local note: exact body" });
    await button(page, "Preview publishing note").click(wait);
    await confirm(page).click(wait);
    await until("explicit local note publication", async () =>
      (await remoteComments()).find(
        (row) => row.user === author.user && row.body === "Publication from local note: exact body",
      ),
    );
    const browserPath =
      process.env.RIP4_SWARM_BROWSER ??
      (process.platform === "darwin"
        ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
        : chromium.executablePath());
    const cert = new X509Certificate(await readFile(lab.caFile));
    const spki = createHash("sha256")
      .update(cert.publicKey.export({ format: "der", type: "spki" }))
      .digest("base64");
    const browser = (vendorBrowser = await chromium.launch({
      executablePath: browserPath,
      headless: true,
      chromiumSandbox: true,
      args: [
        "--ignore-certificate-errors-spki-list=" + spki,
        "--disable-background-networking",
        "--disable-component-update",
        "--disable-sync",
        "--no-first-run",
      ],
    }));
    {
      const ctx = await browser.newContext({ serviceWorkers: "block" });
      await ctx.route("**/*", (route) =>
        new URL(route.request().url()).origin === new URL(lab.url).origin
          ? route.continue()
          : route.abort(),
      );
      const vendor = (vendorPage = await ctx.newPage());
      await vendor.goto(lab.url + "/login", { waitUntil: "domcontentloaded" });
      await vendor
        .locator('input[name="user"], input[name="username"]')
        .first()
        .fill(reviewer.user, wait);
      const password = vendor.locator('input[type="password"]').first();
      await password.fill(lab.accounts.reviewer.password, wait);
      await password.press("Enter", wait);
      await vendor.waitForURL((url) => !url.pathname.includes("/login"), wait);
      await vendor.goto(lab.url + "/reviews/" + id, { waitUntil: "domcontentloaded" });
      await vendor.getByText("Line note from Web", { exact: true }).first().waitFor(wait);
      await vendor
        .getByText("Reply from second web profile", { exact: true })
        .first()
        .waitFor(wait);
      console.log("Official Swarm web UI displayed both rip4-authored comments");
      const commentsTab = vendor.getByText(/^Comments(?: \d|\d|$)/).first();
      if (await commentsTab.count()) await commentsTab.click(wait);
      await vendor
        .getByRole("button", { name: /add a comment/i })
        .first()
        .click(wait);
      const editor = vendor.locator('textarea:visible, [contenteditable="true"]:visible').last();
      const webBody = "Comment from official Swarm web UI";
      await editor.fill(webBody, wait);
      const postedWeb = vendor.waitForResponse((response) => {
        const url = new URL(response.url());
        return (
          url.origin === new URL(lab.url).origin &&
          response.request().method() === "POST" &&
          url.pathname.includes("comment")
        );
      }, wait);
      await vendor.getByRole("button", { name: "Post", exact: true }).last().click(wait);
      assert.equal((await postedWeb).status(), 200);
      const send = vendor.getByRole("button", { name: /Send All Notifications.*[1-9]/i }).first();
      if (await send.isVisible()) await send.click(wait);
      await until("official web-submitted comment persisted", async () =>
        (await remoteComments()).find(
          (row) => row.user === reviewer.user && row.body.trim().includes(webBody),
        ),
      );
      await rPage.bringToFront();
      await openReview(rPage);
      await panel(rPage).getByText(webBody).waitFor(wait);
      console.log("Browser-authored comment persisted and appeared in rip4");
    }
    await writeFile(newFile, "INSERTED\nRIP4_SWARM_SECOND\ncontext\nlast\n");
    await lab.p4(["shelve", "-f", "-c", shelf]);
    console.log("Stock p4 reshelve completed; waiting for official archive");
    await until("P4 extension advanced official review", async () =>
      (await api())?.versions.length === 2 ? true : undefined,
    );
    await panel(rPage)
      .getByLabel("Review version")
      .getByRole("option", { name: /Version 2/ })
      .waitFor({ ...wait, state: "attached" });
    await panel(rPage).getByLabel("Review version").selectOption("2");
    await rPage
      .getByTestId("real-diff")
      .getByText("RIP4_SWARM_SECOND", { exact: true })
      .waitFor(wait);
    await panel(rPage)
      .getByText(/Earlier version/)
      .first()
      .waitFor(wait);
    console.log(
      "Stock shelf event advanced Swarm; rip4 shows exact v2 diff and marks old note earlier",
    );
    await button(rPage, "Vote up").click(wait);
    await until("official authoritative version-2 vote", async () => {
      const vote = (await api())?.participantsData?.[reviewer.user]?.vote;
      return vote?.value === 1 && vote.version === 2 ? true : undefined;
    });
    // The review detail shows the whole description, the reviewers and the votes.
    await panel(rPage)
      .getByLabel("Review description")
      .getByText(/Rip4 e2e Swarm request/)
      .waitFor(wait);
    await panel(rPage)
      .getByText(new RegExp(`^${reviewer.user} \\+1`))
      .waitFor(wait);
    await button(rPage, "Approved").click(wait);
    await confirm(rPage).click(wait);
    await until("official approved state", async () =>
      (await api())?.state === "approved" ? true : undefined,
    );

    assert.ok(vendorPage);
    await vendorPage.reload({ waitUntil: "domcontentloaded" });
    await vendorPage.getByText("Approved", { exact: true }).first().waitFor(wait);
    console.log(
      "Official Swarm recorded v2 vote and approval; browser shows Approved; starting the TUI",
    );
    if (process.platform !== "win32") {
      await store.select(reviewer.id);
      // The same rip4 the web run uses: a packaged binary when given, else from source.
      const exe = process.env.RIP4_E2E_EXE
        ? [process.env.RIP4_E2E_EXE]
        : [
            process.execPath,
            "--import=vite-plus/register",
            "--disable-warning=ExperimentalWarning",
            join(REPO_ROOT, "apps/tui/src/main.ts"),
          ];
      let frame = "";
      const term = spawnPty(exe, {
        cwd: reviewerRoot,
        env: { ...env, ...lab.env(reviewer.user), RIP4_CONFIG_DIR: config, TERM: "xterm-256color" },
        rows: 52,
        cols: 164,
        onData(bytes) {
          // oxlint-disable-next-line no-control-regex -- inspect synthetic terminal text
          frame = (frame + bytes.toString())
            .replace(
              // oxlint-disable-next-line no-control-regex -- examine isolated PTY output
              /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|\x1b\\)|[()][A-Za-z]|[=>])/g,
              "",
            )
            .slice(-40_000);
        },
      });
      const key = (value: string) => term.write(value);
      const seen = (text: string) =>
        until("TUI " + text, () =>
          frame.replace(/\s+/g, "").includes(text.replace(/\s+/g, "")) ? true : undefined,
        ).catch((error: unknown) => {
          console.error("Fixture terminal", term.exitCode, JSON.stringify(frame.slice(-1800)));
          throw error;
        });
      try {
        await seen("swarm-reviewer");
        frame = "";
        for (let attempt = 0; attempt < 6 && !frame.includes("Swarm reviews"); attempt++) {
          await delay(300);
          key("g");
        }
        await seen("Swarm reviews");
        // The terminal issues its own in-memory all-hosts ticket for this session.
        await seen("valid from any host");
        key(lab.accounts.reviewer.password + "\r");
        await seen("Rip4 e2e Swarm request");
        key("\r");
        await seen("Line note from Web");
        frame = "";
        key("c");
        await seen("Ctrl+S Send");
        key("A new comment from the TUI");
        await seen("A new comment from the TUI");
        key("\x13");
        await until("official comment by the TUI", async () =>
          (await remoteComments()).find(
            (row) => row.user === reviewer.user && row.body === "A new comment from the TUI",
          ),
        );
        console.log("TUI remote write verified through the official Swarm endpoint");
        key("\x1b");
        await delay(100);
        key("\x1b");
        await delay(100);
        key("q");
        assert.equal(await Promise.race([term.exited, delay(5000).then(() => -1)]), 0);
      } finally {
        if (term.exitCode === null) term.kill();
        term.close();
        await term.exited;
      }
    }
    console.log(
      "Swarm web roundtrip: default off, two profiles, exact approval, request, inline comment/reply, stock shelf refresh, stale marker, versioned vote and approval, and TUI read/write.",
    );
    assert.equal(unexpected, undefined);
    await vendorBrowser?.close();
    vendorBrowser = undefined;
    assert.equal(await run.stop(), 0);
  } finally {
    await vendorBrowser?.close();
    await run.stop().catch(() => undefined);
  }
} finally {
  await lab.stop();
}
