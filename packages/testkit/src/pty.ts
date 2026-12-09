// POSIX PTY runner using Node 26's built-in `node:ffi` (`openpty`) and `node:tty`.
// Zero Python or native npm dependencies.
import { spawn, type ChildProcess } from "node:child_process";
import { DynamicLibrary, getRawPointer } from "node:ffi";
import { closeSync } from "node:fs";
import { ReadStream } from "node:tty";

const OPENPTY_SIG = {
  arguments: ["pointer", "pointer", "pointer", "pointer", "pointer"],
  return: "int32",
} as const;

let cachedOpenpty:
  | ((master: bigint, slave: bigint, name: bigint, termp: bigint, winp: bigint) => number)
  | undefined;

function getOpenpty() {
  if (cachedOpenpty) return cachedOpenpty;
  const candidates =
    process.platform === "darwin"
      ? ["/usr/lib/libSystem.B.dylib"]
      : ["libutil.so.1", "libc.so.6", "libutil.so"];
  let lastError: unknown;
  for (const name of candidates) {
    try {
      const lib = new DynamicLibrary(name);
      const fn = lib.getFunction("openpty", OPENPTY_SIG);
      cachedOpenpty = fn;
      return fn;
    } catch (error) {
      lastError = error;
    }
  }
  throw new Error(
    `Could not load POSIX openpty on ${process.platform}: ${lastError instanceof Error ? lastError.message : String(lastError)}`,
  );
}

export interface PtyOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  rows: number;
  cols: number;
  onData: (chunk: Buffer) => void;
}

export interface PtyProcess {
  readonly child: ChildProcess;
  readonly exitCode: number | null;
  readonly exited: Promise<number>;
  write(text: string): void;
  kill(signal?: NodeJS.Signals): void;
  close(): void;
}

export function spawnPty(command: readonly string[], options: PtyOptions): PtyProcess {
  if (process.platform === "win32") throw new Error("POSIX PTY is not supported on win32");
  const openpty = getOpenpty();
  const master = new Int32Array(1);
  const slave = new Int32Array(1);
  const winsize = new Uint16Array([options.rows, options.cols, 0, 0]);
  const rc = openpty(getRawPointer(master), getRawPointer(slave), 0n, 0n, getRawPointer(winsize));
  // Keep views reachable across the synchronous FFI call.
  void (master.byteLength + slave.byteLength + winsize.byteLength);
  if (rc !== 0) throw new Error(`openpty failed (${rc})`);

  const masterFd = master[0]!;
  const slaveFd = slave[0]!;
  let child: ChildProcess;
  try {
    child = spawn(command[0]!, command.slice(1), {
      cwd: options.cwd,
      env: options.env,
      stdio: [slaveFd, slaveFd, slaveFd],
      detached: true,
    });
  } catch (error) {
    try {
      closeSync(slaveFd);
    } catch {}
    try {
      closeSync(masterFd);
    } catch {}
    throw error;
  }
  try {
    closeSync(slaveFd);
  } catch {}

  const stream = new ReadStream(masterFd);
  stream.on("data", (chunk: Buffer | string) => {
    options.onData(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  });
  stream.on("error", () => {});

  const cleanup = () => {
    if (!stream.destroyed) stream.destroy();
  };
  const exited = new Promise<number>((resolve) => {
    child.once("close", (code, signal) => {
      cleanup();
      resolve(code ?? (signal ? 1 : 0));
    });
    child.once("error", () => {
      cleanup();
      resolve(1);
    });
  });

  return {
    child,
    get exitCode() {
      return child.exitCode;
    },
    exited,
    write(text: string) {
      if (!stream.destroyed) stream.write(text);
    },
    kill(signal: NodeJS.Signals = "SIGTERM") {
      try {
        if (child.pid) process.kill(-child.pid, signal);
        else child.kill(signal);
      } catch {
        try {
          child.kill(signal);
        } catch {}
      }
    },
    close() {
      cleanup();
    },
  };
}
