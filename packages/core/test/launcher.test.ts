import { spawnSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { LabServer } from "@rip4/testkit";
import {
  editorArgs,
  launchEditor,
  loginShellEnvironment,
  resolveEditor,
  resolveMergeTool,
  resolveVariable,
  splitCommand,
} from "../src/index.ts";

let lab: LabServer;
beforeAll(async () => {
  lab = await LabServer.start();
}, 20000);
afterAll(() => lab?.stop());

/** The lab environment without its P4EDITOR=false, so each case sets what it tests. */
const isolated = () => {
  const env: Record<string, string | undefined> = { ...lab.env() };
  delete env.P4EDITOR;
  return env;
};
const until = async (path: string) => {
  for (let i = 0; i < 200; i++) {
    const text = await readFile(path, "utf8").catch(() => "");
    if (text) return text;
    await delay(10);
  }
  return "";
};

test("command settings split into argv without a shell", () => {
  expect(splitCommand("code --wait")).toEqual(["code", "--wait"]);
  expect(splitCommand(`"/Apps/My Editor/bin/ed" -n 'a b' c\\ d`, false)).toEqual([
    "/Apps/My Editor/bin/ed",
    "-n",
    "a b",
    "c d",
  ]);
  expect(splitCommand(`ed "x\\"y\\q" '$HOME' $(id)`, false)).toEqual([
    "ed",
    'x"y\\q',
    "$HOME",
    "$(id)",
  ]);
  expect(splitCommand(`"C:\\Program Files\\Editor\\ed.exe" --new`, true)).toEqual([
    "C:\\Program Files\\Editor\\ed.exe",
    "--new",
  ]);
  expect(splitCommand(`ed ""`)).toEqual(["ed", ""]);
  expect(() => splitCommand(`ed "open`)).toThrow("unterminated");
  expect(() => splitCommand("ed\nrm")).toThrow("one line");
});

test("editors get their own line syntax; unknown editors get only the path", () => {
  expect(editorArgs("/usr/local/bin/code", "/w/a.ts", 9)).toEqual(["--goto", "/w/a.ts:9"]);
  expect(editorArgs("nvim", "/w/a.ts", 9)).toEqual(["+9", "/w/a.ts"]);
  expect(editorArgs("subl", "/w/a.ts", 9)).toEqual(["/w/a.ts:9"]);
  expect(editorArgs("mate", "/w/a.ts", 9)).toEqual(["-l", "9", "/w/a.ts"]);
  expect(editorArgs("C:\\Tools\\Code.exe", "C:\\w\\a.ts", 2)).toEqual(["--goto", "C:\\w\\a.ts:2"]);
  expect(editorArgs("textedit", "/w/a.ts", 9)).toEqual(["/w/a.ts"]);
  expect(editorArgs("vim", "/w/a.ts", 0)).toEqual(["+1", "/w/a.ts"]);
});

test("P4MERGE and P4EDITOR resolve like stock p4 set: P4CONFIG, then environment, then P4ENVIRO", async () => {
  const root = join(lab.base, "tools");
  const cwd = join(root, "ws", "deep");
  await mkdir(cwd, { recursive: true });
  const enviro = join(root, "enviro");
  await writeFile(enviro, "P4MERGE=/enviro/merge\nP4EDITOR=/enviro/editor --wait\n");
  const env = { ...isolated(), P4ENVIRO: enviro, P4CONFIG: ".p4tools" };
  const stockSet = (name: string, values: Record<string, string | undefined>) => {
    const result = spawnSync(lab.toolchain.p4, ["set", name], {
      cwd,
      encoding: "utf8",
      env: Object.fromEntries(
        Object.entries(values).filter((entry): entry is [string, string] => !!entry[1]),
      ),
    });
    expect(result.status).toBe(0);
    return /^[A-Z0-9_]+=(.*?)(?: \((?:config '.*'|enviro)\))?$/.exec(result.stdout.trim())![1];
  };
  // P4ENVIRO alone.
  for (const name of ["P4MERGE", "P4EDITOR"])
    expect(await resolveVariable(name, { cwd, env })).toBe(stockSet(name, env));
  expect(await resolveMergeTool({ cwd, env })).toEqual({
    executable: "/enviro/merge",
    args: [],
    source: "P4MERGE",
  });
  // The environment wins over P4ENVIRO.
  const withEnv = { ...env, P4MERGE: "/env/merge -a" };
  expect(await resolveVariable("P4MERGE", { cwd, env: withEnv })).toBe(
    stockSet("P4MERGE", withEnv),
  );
  // A P4CONFIG entry above cwd wins over both.
  await writeFile(
    join(root, "ws", ".p4tools"),
    `P4MERGE="/opt/Merge Tool/bin/merge" -nl\nP4EDITOR=/opt/editor -w\n`,
  );
  for (const name of ["P4MERGE", "P4EDITOR"])
    expect(await resolveVariable(name, { cwd, env: withEnv })).toBe(stockSet(name, withEnv));
  expect(await resolveMergeTool({ cwd, env: withEnv })).toEqual({
    executable: "/opt/Merge Tool/bin/merge",
    args: ["-nl"],
    source: "P4MERGE",
  });
  expect(await resolveEditor({ cwd, env: { ...withEnv, VISUAL: "code" } })).toMatchObject({
    executable: "/opt/editor",
    args: ["-w"],
    source: "P4EDITOR",
    terminal: false,
  });
});

test("the desktop skips terminal editors and says which ones it found", async () => {
  const cwd = lab.base;
  const env = { ...isolated(), P4EDITOR: "vim", VISUAL: "code --wait", EDITOR: "nano" };
  expect(await resolveEditor({ cwd, env })).toMatchObject({ executable: "vim", terminal: true });
  expect(await resolveEditor({ cwd, env, gui: true })).toMatchObject({
    executable: "code",
    args: ["--wait"],
    source: "VISUAL",
  });
  await expect(
    resolveEditor({ cwd, env: { ...isolated(), EDITOR: "emacs -nw" }, gui: true }),
  ).rejects.toThrow("EDITOR (emacs) is a terminal editor");
  await expect(resolveEditor({ cwd, env: isolated() })).rejects.toThrow(
    "Set P4EDITOR, VISUAL or EDITOR",
  );
});

test.skipIf(process.platform === "win32")(
  "a desktop editor setting with a quoted path and arguments receives one literal file argument",
  async () => {
    const directory = join(lab.base, "editor dir");
    await mkdir(directory);
    const script = join(directory, "editor fixture");
    const output = join(directory, "argv");
    await writeFile(
      script,
      `#!/bin/sh\nprintf '%s\\n' "$#" "$@" > '${output}.tmp' && mv '${output}.tmp' '${output}'\n`,
      {
        mode: 0o700,
      },
    );
    const path = join(directory, "literal $name; with spaces.txt");
    await launchEditor(path, 4, {
      cwd: directory,
      env: { ...isolated(), VISUAL: `'${script}' --flag` },
      gui: true,
    });
    expect(await until(output)).toBe(`2\n--flag\n${path}\n`);
    await expect(
      launchEditor(path, 1, {
        env: { ...isolated(), VISUAL: join(directory, "missing") },
        gui: true,
      }),
    ).rejects.toThrow("could not be started");
    await expect(
      launchEditor("relative.txt", 1, { env: { ...isolated(), VISUAL: script } }),
    ).rejects.toThrow("absolute");
  },
);

test.skipIf(process.platform === "win32")(
  "a GUI launch reads PATH, EDITOR and P4* from the login shell and nothing else",
  async () => {
    const shell = join(lab.base, "fake-shell");
    // Profile noise before and after the command must not leak into the result.
    await writeFile(
      shell,
      `#!/bin/sh\necho "profile banner"\n[ "$1 $2 $3" = "-i -l -c" ] || exit 9\nEDITOR='code --wait' P4CONFIG=.p4config SECRET=hidden /bin/sh -c "$4"\necho "logout"\n`,
      { mode: 0o700 },
    );
    const found = await loginShellEnvironment({ SHELL: shell, PATH: "/usr/bin:/bin" });
    expect(found.EDITOR).toBe("code --wait");
    expect(found.P4CONFIG).toBe(".p4config");
    expect(found.PATH).toBe("/usr/bin:/bin");
    expect(found.SECRET).toBeUndefined();
    expect(found.RIP4_LOGIN_ENV).toBeUndefined();

    const slow = join(lab.base, "slow-shell");
    await writeFile(slow, "#!/bin/sh\nexec sleep 30\n", { mode: 0o700 });
    const started = performance.now();
    expect(await loginShellEnvironment({ SHELL: slow, PATH: "/usr/bin:/bin" }, 200)).toEqual({});
    expect(performance.now() - started).toBeLessThan(5000);
    expect(await loginShellEnvironment({ PATH: "/usr/bin:/bin" })).toEqual({});
  },
);
