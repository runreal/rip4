import { spawnSync } from "node:child_process";
import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { LabServer } from "@rip4/testkit";
import {
  ProfileStore,
  connectionFlags,
  parseRegQueryOutput,
  resolveSettings,
  resolveVariable,
} from "../src/index.ts";

let lab: LabServer;
beforeAll(async () => {
  lab = await LabServer.start();
}, 20000);
afterAll(() => lab?.stop());

test("configuration matches stock p4 set for config, environment, and enviro", async () => {
  const cwd = join(lab.base, "project", "sub");
  const config = join(lab.base, "project", ".p4config");
  const enviro = join(lab.base, "p4enviro");
  await mkdir(cwd, { recursive: true });
  await writeFile(enviro, "P4USER=enviro-user\nP4CONFIG=.p4config\n");
  const cases = [
    {
      config: "P4USER=config-user\n",
      environment: "environment-user",
      expected: "config-user",
      source: "config",
    },
    {
      config: "# file exists without a user\n",
      environment: "environment-user",
      expected: "environment-user",
      source: "env",
    },
    { config: "# file exists without a user\n", expected: "enviro-user", source: "enviro" },
  ] as const;
  for (const item of cases) {
    await writeFile(config, item.config);
    const env: Record<string, string> = {
      ...lab.env(),
      P4ENVIRO: enviro,
      P4PASSWD: "do-not-forward-test-value",
    };
    delete env.P4CONFIG;
    delete env.P4USER;
    if ("environment" in item) env.P4USER = item.environment;
    const actual = spawnSync(lab.toolchain.p4, ["set", "P4USER"], { cwd, env, encoding: "utf8" });
    expect(actual.status).toBe(0);
    expect(actual.stdout).toContain(`P4USER=${item.expected}`);
    const resolved = await resolveSettings({ cwd, env });
    expect(resolved.settings.user).toBe(item.expected);
    expect(resolved.origins.user).toBe(item.source);
    expect(resolved.settings.env?.P4PASSWD).toBeUndefined();
    expect(
      (await resolveSettings({ cwd, env, explicit: { user: "cli-user" } })).settings.user,
    ).toBe("cli-user");
  }
});

test("nested P4CONFIG files merge nearest-first, matching stock p4 set and p4 info", async () => {
  const outer = join(lab.base, "nested", "outer");
  const inner = join(outer, "inner");
  const cwd = join(inner, "deep");
  await mkdir(cwd, { recursive: true });
  await writeFile(join(lab.base, "nested", "enviro"), "P4USER=enviro-user\n");
  await writeFile(
    join(outer, ".p4cfg"),
    `P4USER=outer-user\nP4CLIENT=outer-client\nP4PORT=127.0.0.1:1\n`,
  );
  const env: Record<string, string> = {
    ...lab.env(),
    P4CONFIG: ".p4cfg",
    P4ENVIRO: join(lab.base, "nested", "enviro"),
    P4CLIENT: "env-client",
  };
  delete env.P4USER;
  delete env.P4PORT;
  const stockSet = (name: string) => {
    const result = spawnSync(lab.toolchain.p4, ["set", name], { cwd, env, encoding: "utf8" });
    expect(result.status).toBe(0);
    return /^[A-Z0-9_]+=(.*?)(?: \(config '(.*)'\))?$/.exec(result.stdout.trim());
  };

  // The inner file sets only the server; the user and workspace come from the outer file.
  await writeFile(join(inner, ".p4cfg"), `P4PORT=${lab.p4port}\n`);
  let resolved = await resolveSettings({ cwd, env });
  expect(resolved.configFiles).toEqual([join(inner, ".p4cfg"), join(outer, ".p4cfg")]);
  expect(resolved.configFile).toBe(join(inner, ".p4cfg"));
  for (const [field, name] of [
    ["port", "P4PORT"],
    ["user", "P4USER"],
    ["client", "P4CLIENT"],
  ] as const) {
    const stock = stockSet(name)!;
    expect(resolved.settings[field]).toBe(stock[1]!);
    expect(resolved.origins[field]).toBe("config");
  }
  // Stock `p4 set` prints lowercase drive letters on Windows (d:\... vs D:\...).
  const norm = (p: string) => (process.platform === "win32" ? p.toLowerCase() : p);
  expect(norm(stockSet("P4USER")![2]!)).toBe(norm(join(outer, ".p4cfg")));

  // A nearer empty entry wins over the outer file, the environment and
  // P4ENVIRO; p4 then uses its built-in default user.
  await writeFile(join(inner, ".p4cfg"), `P4PORT=${lab.p4port}\nP4USER=\n`);
  const withEnvUser = { ...env, P4USER: "env-user" };
  resolved = await resolveSettings({ cwd, env: withEnvUser });
  const info = spawnSync(lab.toolchain.p4, ["-ztag", "-F", "%userName%", "info"], {
    cwd,
    env: withEnvUser,
    encoding: "utf8",
  });
  expect(info.status).toBe(0);
  expect(stockSet("P4USER")![1]).toBe("");
  expect(resolved.settings.user).toBe(info.stdout.trim());
  expect(resolved.origins.user).toBe("default");
});

test("profiles persist selection and only whitelisted data; edit and remove are atomic", async () => {
  const path = join(lab.base, "config", "connections.json");
  const store = new ProfileStore(path);
  const values = { name: "Office", port: lab.p4port, user: "dev", password: "never-store-this" };
  const profile = await store.save(values);
  await store.select(profile.id);
  expect(await new ProfileStore(path).read()).toEqual({ profiles: [profile], active: profile.id });
  expect(await readFile(path, "utf8")).not.toContain(values.password);
  await store.save({ ...values, name: "Studio", client: "dev-main" }, profile.id);
  expect((await store.read()).profiles[0]).toMatchObject({ name: "Studio", client: "dev-main" });
  await store.remove(profile.id);
  expect(await store.read()).toEqual({ profiles: [] });
});

test("startup switches are explicit overrides and do not accept passwords", () => {
  expect(connectionFlags(["-p", "ssl:localhost:1666", "-u", "dev", "-C", "utf8"])).toEqual({
    explicit: { port: "ssl:localhost:1666", user: "dev", charset: "utf8" },
  });
  expect(() => connectionFlags(["-P", "ignored-by-parser"])).toThrow("Usage");
});

test("parseRegQueryOutput parses Windows reg.exe output including spaces in values", () => {
  const sample = `
HKEY_CURRENT_USER\\Software\\Perforce\\Environment
    P4PORT    REG_SZ    ssl:p4.studio.internal:1666
    P4USER    REG_SZ    alice
    P4EDITOR    REG_EXPAND_SZ    "C:\\Program Files\\Microsoft VS Code\\Code.exe" --wait
    P4CONFIG    REG_SZ    .p4config
`;
  const parsed = parseRegQueryOutput(sample);
  expect(parsed.get("P4PORT")).toBe("ssl:p4.studio.internal:1666");
  expect(parsed.get("P4USER")).toBe("alice");
  expect(parsed.get("P4EDITOR")).toBe('"C:\\Program Files\\Microsoft VS Code\\Code.exe" --wait');
  expect(parsed.get("P4CONFIG")).toBe(".p4config");
});

test("Windows registry precedence falls after P4CONFIG, env, and P4ENVIRO (HKCU before HKLM)", async () => {
  const cwd = join(lab.base, "win-reg", "nested");
  const enviro = join(lab.base, "win-reg", "p4enviro");
  await mkdir(cwd, { recursive: true });
  await writeFile(enviro, "P4CLIENT=enviro-client\n");
  await writeFile(join(lab.base, "win-reg", ".p4regcfg"), "P4CHARSET=utf8\n");

  const env: Record<string, string> = { P4ENVIRO: enviro, HOME: lab.base };
  const registry = {
    user: {
      P4PORT: "ssl:user-reg:1666",
      P4USER: "user-reg-alice",
      P4CLIENT: "user-reg-client",
      P4CONFIG: ".p4regcfg",
      P4EDITOR: "code --wait",
    },
    system: {
      P4PORT: "ssl:sys-reg:1666",
      P4USER: "sys-reg-bob",
      P4HOST: "sys-host",
      P4MERGE: "p4merge",
    },
  };

  const resolved = await resolveSettings({ cwd, env, registry });
  // P4CONFIG discovered through registry still wins for fields it sets
  expect(resolved.settings.charset).toBe("utf8");
  expect(resolved.origins.charset).toBe("config");
  // P4ENVIRO beats user registry
  expect(resolved.settings.client).toBe("enviro-client");
  expect(resolved.origins.client).toBe("enviro");
  // User registry (HKCU) beats machine registry (HKLM)
  expect(resolved.settings.port).toBe("ssl:user-reg:1666");
  expect(resolved.origins.port).toBe("registry");
  expect(resolved.settings.user).toBe("user-reg-alice");
  expect(resolved.origins.user).toBe("registry");
  // Machine registry (HKLM) fills remaining fields before defaults
  expect(resolved.settings.host).toBe("sys-host");
  expect(resolved.origins.host).toBe("registry");

  // Non-connection variables (P4EDITOR / P4MERGE) also resolve from registry
  expect(await resolveVariable("P4EDITOR", { cwd, env, registry })).toBe("code --wait");
  expect(await resolveVariable("P4MERGE", { cwd, env, registry })).toBe("p4merge");

  // Process env beats registry
  const withEnv = await resolveSettings({
    cwd,
    env: { ...env, P4USER: "env-alice" },
    registry,
  });
  expect(withEnv.settings.user).toBe("env-alice");
  expect(withEnv.origins.user).toBe("env");
});
