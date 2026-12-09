import { expect, test } from "vite-plus/test";
import { startup } from "../src/startup.ts";

const helper = (source: string) => ({
  compiled: true,
  defaultLibraryPath: () => "/installed/bundle/libp4x",
  hostCommand: () => [process.execPath, "-e", source, "--"],
});
const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot };

test("standalone startup prefers native after a successful ABI probe", () => {
  const state = startup(helper('console.log("libp4x ABI 2")'), env);
  expect(state.transport).toBe("native");
  expect(state.native).toContain("ABI 2");
  expect(state.warning).toBeUndefined();
});

test("missing compiled library does not search PATH for stock p4", () => {
  const runtime = helper('console.error("rip4 native load: missing"); process.exit(3)');
  const missing = startup(runtime, env);
  expect(missing.transport).toBe("unavailable");
  expect(missing.warning).toContain("RIP4_P4");
  const relative = startup(runtime, { ...env, RIP4_P4: "somewhere/p4" });
  expect(relative.cli).toMatch(/absolute path/);
  // An existing executable is not sufficient; it must identify as stock p4.
  const wrong = startup(runtime, { ...env, RIP4_P4: process.execPath });
  expect(wrong.transport).toBe("unavailable");
  expect(wrong.cli).toMatch(/not a working stock p4/);
});

test("unknown host failures fail closed, not via stock fallback", () => {
  const broken = startup(helper('console.error("unknown host crash"); process.exit(2)'), {
    ...env,
    RIP4_P4: process.execPath,
  });
  expect(broken.transport).toBe("unavailable");
  expect(broken.cli).toBe("not probed");
  expect(broken.warning).toContain("Native startup probe failed");
});

test("a load failure on a system older than the shim says so; doctor reports the requirement", () => {
  const tooOld = () => ({ requires: "glibc 2.38", system: "glibc 2.35", satisfied: false });
  const failed = startup(
    {
      ...helper(
        'console.error("rip4 native load: Failed to open library: version `GLIBC_2.38\' not found"); process.exit(3)',
      ),
      libraryRequirement: tooOld,
    },
    env,
  );
  expect(failed.transport).toBe("unavailable");
  expect(failed.native).toContain("GLIBC_2.38' not found");
  expect(failed.native).toContain("libp4x needs glibc 2.38; this system has glibc 2.35");
  expect(failed.warning).toContain("this system has glibc 2.35");
  expect(failed.requirement).toBe(
    "glibc 2.38 or later (this system: glibc 2.35); this system is too old for the shim",
  );

  let reads = 0;
  const runtime = {
    ...helper('console.log("libp4x ABI 2")'),
    libraryRequirement: () => {
      reads++;
      return { requires: "macOS 12.0", system: "macOS 27.2.1", satisfied: true };
    },
  };
  // A normal start with a working shim does not spend time reading it.
  expect(startup(runtime, env).requirement).toBeUndefined();
  expect(reads).toBe(0);
  const doctor = startup(runtime, env, { doctor: true });
  expect(doctor.transport).toBe("native");
  expect(doctor.requirement).toBe("macOS 12.0 or later (this system: macOS 27.2.1)");
});
