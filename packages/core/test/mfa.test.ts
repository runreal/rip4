import { setTimeout as delay } from "node:timers/promises";
import { expect, test } from "vite-plus/test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { LabServer, LAB_PASSWORD } from "@rip4/testkit";
import { openTestHost } from "../../p4-native/test/fixture-host.ts";
import { P4, collect, loginStatus } from "@rip4/p4";
import { connect, resolveSettings } from "../src/index.ts";

// Uses real p4d's documented MFA trigger protocol with a synthetic OTP
// provider, never a real identity service or credential.
test.skipIf(process.platform === "win32")(
  "default-security p4d requires a second prompt and validates the OTP",
  async () => {
    const lab = await LabServer.start({ secure: true });
    try {
      const script = join(lab.base, "mfa.sh");
      const otp = "741852";
      const user = "mfa-user";
      const password = "Fixture-final-MFA-pass-742!";
      await writeFile(
        script,
        `case "$1" in
list) cat >/dev/null; printf '%s\\n' '{"status":0,"methodlist":[["fixture","Fixture OTP"]]}' ;;
init) cat >/dev/null; printf '%s\\n' '{"status":0,"scheme":"otp-generated","message":"Fixture verification code"}' ;;
verify) read -r code; cat >/dev/null; if [ "$code" = ${otp} ]; then printf '%s\\n' '{"status":0,"message":"Fixture OTP accepted"}'; else printf '%s\\n' '{"status":1,"message":"Fixture OTP rejected"}'; fi ;;
esac
`,
      );
      await lab.p4(["trust", "-y"]);
      await lab.p4(["login"], { stdin: LAB_PASSWORD + "\n" });
      await lab.p4(["triggers", "-i"], {
        stdin: `Triggers:
  fixture-list auth-pre-2fa auth "/bin/sh ${script} list"
  fixture-init auth-init-2fa auth "/bin/sh ${script} init"
  fixture-verify auth-check-2fa auth "/bin/sh ${script} verify"
`,
      });
      await lab.p4(["protect", "-i"], {
        stdin: "Protections:\n\tsuper user dev * //...\n\twrite user mfa-user * //...\n",
      });
      await lab.p4(["user", "-f", "-i"], {
        stdin: `User: ${user}\nEmail: mfa@example.test\nFullName: MFA Fixture\nAuthMethod: perforce+2fa\n`,
      });
      await lab.p4(["passwd", user], { stdin: `${LAB_PASSWORD}\n${LAB_PASSWORD}\n` });
      await lab.p4(["passwd"], { user, stdin: `${LAB_PASSWORD}\n${password}\n${password}\n` });
      await lab.restart();
      const { settings } = await resolveSettings({ cwd: lab.base, env: lab.env({ user }) });
      const prompts: string[] = [];
      const session = await connect(openTestHost, settings, {
        trust: () => {
          throw new Error("known trusted fixture unexpectedly prompted");
        },
        prompt: (prompt) => {
          expect(prompt.secret).toBe(true);
          prompts.push(prompt.text.trim());
          return prompts.length === 1 ? password : otp;
        },
      });
      try {
        expect(prompts).toEqual(["Enter password:", "Enter OTP:"]);
        const status = await session.p4.run("login2", ["-s"]);
        expect(status.records[0]).toMatchObject({ status: "validated" });
        expect(await session.p4.clients()).toEqual([]);
        expect(session.status).toBe("logged-in");
        await session.logout();
      } finally {
        await session.close();
      }

      // A password ticket without OTP, from another client, needs the second
      // factor only. Query its actual server-reported selection before resuming.
      await lab.p4(["login"], { user, stdin: password + "\n" });
      const raw = openTestHost(settings);
      try {
        expect(await loginStatus(new P4(raw))).toMatchObject({ user });
        const responses = await collect(raw.run("clients", []));
        expect(responses[0]).toMatchObject({ id: 8059 });
      } finally {
        await raw.close();
      }
      const resumedPrompts: string[] = [];
      const resumed = await connect(openTestHost, settings, {
        trust: () => false,
        prompt: ({ text }) => {
          resumedPrompts.push(text.trim());
          return otp;
        },
      });
      try {
        expect(resumedPrompts).toEqual(["Enter OTP:"]);
        expect((await resumed.p4.run("login2", ["-s"])).records[0]).toMatchObject({
          status: "validated",
        });
      } finally {
        await resumed.close();
      }

      // A full sign-in requested while an OTP-only sign-in is in flight is not
      // answered by it: when the OTP fails, the full login still runs.
      await lab.p4(["logout"], { user });
      await lab.p4(["login"], { user, stdin: password + "\n" });
      let release!: () => void;
      const gate = new Promise<void>((done) => (release = done));
      const asked: string[] = [];
      const shared = await connect(
        openTestHost,
        settings,
        {
          trust: () => false,
          prompt: async ({ text }) => {
            asked.push(text.trim());
            if (asked.length === 1) {
              await gate;
              return "000000";
            }
            return /password/i.test(text) ? password : otp;
          },
        },
        { authenticate: false },
      );
      try {
        const otpOnly = shared.login(undefined, true);
        while (!asked.length) await delay(10);
        const full = shared.login();
        release();
        await expect(otpOnly).rejects.toThrow();
        await expect(full).resolves.toMatchObject({ user });
        expect(asked).toEqual(["Enter OTP:", "Enter password:", "Enter OTP:"]);
        expect(shared.needsSignIn).toBe(false);
        expect(shared.status).toBe("logged-in");
      } finally {
        await shared.close();
      }
    } finally {
      await lab.stop();
    }
  },
  30000,
);
