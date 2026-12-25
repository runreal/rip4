import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { P4, PROG_VERSION } from "../../packages/p4/src/index.ts";
import { SidecarTransport } from "../../packages/p4-native/src/index.ts";
import { LabServer, REPO_ROOT, seed, spawnPty } from "../../packages/testkit/src/index.ts";
import { hash } from "./hash.ts";
import { libraryNotices } from "./notices.ts";

const archive = resolve(process.argv[2] ?? "");
assert.match(archive, /\.(?:tar\.gz|zip)$/);
assert.equal(
  (await readFile(`${archive}.sha256`, "utf8")).trim(),
  `${await hash(archive)}  ${basename(archive)}`,
);
const windows = process.platform === "win32";
const scratch = await mkdtemp(join(tmpdir(), "rip4 package smoke "));
try {
  const cwd = join(scratch, "clean work dir");
  const unpack = join(scratch, "unpacked release");
  const minimalPath = windows ? join(process.env.SystemRoot!, "System32") : "/usr/bin:/bin";
  await mkdir(cwd);
  await mkdir(unpack);
  const tar = spawnSync(
    windows ? join(minimalPath, "tar.exe") : "tar",
    ["-xf", archive, "-C", unpack],
    {
      encoding: "utf8",
    },
  );
  assert.equal(tar.status, 0, tar.error?.message ?? tar.stderr);
  const roots = await readdir(unpack);
  assert.equal(roots.length, 1);
  const folder = join(unpack, roots[0]!);
  const metadata = JSON.parse(await readFile(join(folder, "manifest.json"), "utf8")) as {
    version: string;
    license: string;
    redistributable: boolean;
    packages: { name: string }[];
    libp4xComponents: string[];
    files: { file: string; bytes: number; sha256: string }[];
  };
  assert.equal(metadata.version, PROG_VERSION);
  assert.equal(metadata.license, "MIT");
  assert.equal(metadata.redistributable, true);
  assert.ok(
    metadata.files.some(({ file }) => file === "LICENSE"),
    "Missing LICENSE",
  );
  assert.ok(metadata.packages.some(({ name }) => name === "tui"));
  assert.deepEqual(
    (await readdir(folder)).sort(),
    ["manifest.json", ...metadata.files.map(({ file }) => file)].sort(),
  );
  for (const file of metadata.files) {
    assert.equal(await hash(join(folder, file.file)), file.sha256);
    assert.equal((await stat(join(folder, file.file))).size, file.bytes);
  }
  const notices = await readFile(join(folder, "THIRD_PARTY_NOTICES.md"), "utf8");
  for (const required of ["Perforce P4API", "OpenSSL", "Node.js", "ffi-rs", "libffi"])
    assert.ok(notices.includes(required), `Missing notice: ${required}`);
  // The bundle's libp4x is audited again here, independently of package.ts.
  const shimName = metadata.files.find(({ file }) => file.startsWith("libp4x."))!.file;
  const shim = libraryNotices(await readFile(join(folder, shimName)), notices);
  assert.deepEqual(shim.components, metadata.libp4xComponents);
  for (const name of shim.components)
    assert.ok(notices.includes(`\n## ${name}\n`), `Missing notice: ${name}`);

  const exe = join(folder, windows ? "rip4.exe" : "rip4");
  const libraryName = metadata.files.find(({ file }) => file.startsWith("libp4x."))?.file;
  assert.ok(libraryName);
  const library = join(folder, libraryName);
  const server = await LabServer.start();
  try {
    await seed(server);
    const env = {
      ...server.env({ client: "dev-main" }),
      TERM: "xterm-256color",
      PATH: minimalPath,
      RIP4_CONFIG_DIR: join(cwd, "isolated settings"),
      ...(windows ? { USERPROFILE: cwd, TEMP: cwd, TMP: cwd } : { TMPDIR: cwd }),
    };
    // A standalone run does not pick up a .env or a library planted in cwd.
    await writeFile(join(cwd, ".env"), "RIP4_TRANSPORT=cli\nRIP4_P4=not-a-stock-p4\n");
    const check = (args: string[], extra: Record<string, string> = {}) => {
      const run = spawnSync(exe, args, {
        cwd,
        env: { ...env, ...extra },
        encoding: "utf8",
        timeout: 10000,
      });
      if (run.error) throw run.error;
      return { ...run, output: `${run.stdout}\n${run.stderr}` };
    };
    const version = check(["--version"]);
    assert.equal(version.status, 0, version.output);
    assert.equal(version.stdout.trim(), `rip4 ${PROG_VERSION}`);
    const help = check(["--help"]);
    assert.equal(help.status, 0, help.output);
    assert.match(help.stdout, /rip4 doctor/);
    const doctor = check(["doctor"]);
    assert.equal(doctor.status, 0, doctor.output);
    assert.ok(doctor.stdout.includes(join(await realpath(folder), libraryName)), doctor.output);
    assert.match(doctor.stdout, /Transport: native/);
    // The embedded diff worker started and computed doctor's probe diff (R06-6).
    assert.match(doctor.stdout, /Diff: worker thread/);
    assert.doesNotMatch(doctor.stdout, /Web UI:/);
    // Web mode is disabled for v1 release (slice 20, D35).
    assert.equal(check(["--web"]).status, 2);
    if (!windows)
      assert.match(
        doctor.stdout,
        process.platform === "darwin"
          ? /Shim requires: macOS \d+\.\d+.* or later \(this system: macOS /
          : /Shim requires: glibc \d+\.\d+.* or later \(this system: glibc /,
      );
    if (!windows) {
      const prefix = join(scratch, "installed prefix");
      const install = (digest: string) =>
        spawnSync("/bin/sh", [join(REPO_ROOT, "scripts/release/install.sh"), archive, digest], {
          cwd,
          env: { ...env, RIP4_INSTALL_PREFIX: prefix },
          encoding: "utf8",
        });
      assert.equal(install("0".repeat(64)).status, 1);
      const installed = install(await hash(archive));
      assert.equal(installed.status, 0, installed.stderr);
      const verify = spawnSync(join(prefix, "bin", "rip4"), ["doctor"], {
        encoding: "utf8",
        cwd,
        env,
      });
      assert.equal(verify.status, 0, verify.stderr);
      assert.match(verify.stdout, /Transport: native/);
      console.log(
        "Digest-pinned POSIX installation passed from an external cwd and prefix with spaces.",
      );
    }

    const local = SidecarTransport.open({ hostCommand: [exe, "host"], cwd, env });
    try {
      const result = await new P4(local).run("files", ["//depot/src/app.ts"]);
      assert.equal(result.records[0]?.depotFile, "//depot/src/app.ts");
    } finally {
      await local.close();
    }
    console.log("Native compiled host self-reexec and embedded worker read official p4d.");
    if (!windows) await pty(exe, cwd, env, "native");

    await rename(library, join(dirname(library), "hidden-shim"));
    const missing = check(["doctor"]);
    assert.equal(missing.status, 1, missing.output);
    assert.match(missing.stdout, /Transport: unavailable/);
    assert.match(missing.stdout, /RIP4_P4/);
    const missingRun = check([]);
    assert.equal(missingRun.status, 1, missingRun.output);
    assert.match(missingRun.stderr, /Run rip4 doctor/);

    await writeFile(join(cwd, libraryName), "A local file is not a permitted library");
    const stock = { RIP4_P4: server.toolchain.p4 };
    const fallback = check(["doctor"], stock);
    assert.equal(fallback.status, 0, fallback.output);
    assert.match(fallback.stdout, /Transport: cli/);
    if (!windows) await pty(exe, cwd, { ...env, ...stock }, "cli");
    await writeFile(library, "An existing file that cannot be dlopened");
    const invalid = check(["doctor"], stock);
    assert.equal(invalid.status, 0, invalid.output);
    assert.match(invalid.stdout, /Transport: cli/);
    assert.doesNotMatch(invalid.stdout, /Native: libp4x ABI/);

    // So does a bundle without the ffi-rs addon, which loads the library.
    await rm(library);
    await rename(join(dirname(library), "hidden-shim"), library);
    const addon = join(folder, "ffi-rs.node");
    await rename(addon, join(folder, "hidden-addon"));
    const noAddon = check(["doctor"], stock);
    assert.equal(noAddon.status, 0, noAddon.output);
    assert.match(noAddon.stdout, /Native: rip4 native load: [^]*ffi-rs\.node/);
    assert.match(noAddon.stdout, /Transport: cli/);
    await rename(join(folder, "hidden-addon"), addon);

    // A connection failure is an operational error, not fallback eligibility.
    // The installed native session remains selected before connecting to p4d.
    const noReplay = check(["doctor"], { ...stock, P4PORT: "127.0.0.1:1" });
    assert.match(noReplay.stdout, /Transport: native/);
    console.log(
      "Verified doctor/error exits, missing and unloadable libraries, and explicit stock selection.",
    );
    if (windows) console.log("Windows smoke used pipes; ConPTY/interactive terminal not asserted.");
  } finally {
    await server.stop();
  }
} finally {
  await rm(scratch, { recursive: true, force: true });
}

async function pty(
  executable: string,
  cwd: string,
  env: Record<string, string>,
  transport: string,
) {
  let output = "";
  const child = spawnPty([executable], {
    cwd,
    env,
    rows: 38,
    cols: 160,
    onData(chunk) {
      output = (output + chunk.toString()).slice(-500_000);
    },
  });
  function visible() {
    return output.replace(
      // oxlint-disable-next-line no-control-regex -- strip terminal control sequences
      /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|\x1b\\)|[()][A-Za-z]|[=>])/g,
      "",
    );
  }
  async function wait(mark: string) {
    const limit = Date.now() + 12_000;
    while (!visible().includes(mark) && child.exitCode === null && Date.now() < limit)
      await delay(30);
    assert.ok(
      visible().includes(mark),
      `${transport}: ${JSON.stringify(visible().slice(-2000))} never rendered ${mark}`,
    );
  }

  try {
    await wait("dev-main");
    await wait("WIP: shout the greeting");
    if (transport === "cli") assert.match(visible(), /using stock p4|CLI/);
    child.write("q");
    assert.equal(
      await Promise.race([child.exited, delay(5000).then(() => -1)]),
      0,
      visible().slice(-500),
    );
    console.log(`Actual compiled ${transport} PTY: seeded workspace and queue rendered, quit.`);
  } finally {
    if (child.exitCode === null) child.kill("SIGKILL");
    child.close();
    await child.exited;
  }
}
