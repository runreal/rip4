import { spawn } from "node:child_process";

/** Build an OSC 52 terminal clipboard escape sequence (UTF-8 base64). */
export function encodeOsc52(text: string): string {
  const b64 = Buffer.from(text, "utf8").toString("base64");
  return `\x1b]52;c;${b64}\x07`;
}

export interface ClipboardCommand {
  readonly executable: string;
  readonly args: readonly string[];
}

/**
 * Candidate native clipboard commands for a given platform and environment, in
 * priority order. Pure so it can be unit-tested on every platform.
 */
export function systemClipboardCommands(
  platform: NodeJS.Platform = process.platform,
  env: Readonly<Record<string, string | undefined>> = process.env,
): readonly ClipboardCommand[] {
  if (platform === "darwin") return [{ executable: "pbcopy", args: [] }];
  if (platform === "win32") return [{ executable: "clip", args: [] }];
  // Linux / BSD: prefer Wayland wl-copy when WAYLAND_DISPLAY is present, else X11 tools first.
  const wl: ClipboardCommand = { executable: "wl-copy", args: [] };
  const xclip: ClipboardCommand = { executable: "xclip", args: ["-selection", "clipboard"] };
  const xsel: ClipboardCommand = { executable: "xsel", args: ["--clipboard", "--input"] };
  return env.WAYLAND_DISPLAY ? [wl, xclip, xsel] : [xclip, xsel, wl];
}

export interface CopyOptions {
  /** Custom OSC 52 writer (defaults to `process.stdout.write` when stdout is a TTY). */
  readonly writeOsc52?: (sequence: string) => void;
  /** Whether to also attempt a native clipboard helper (`pbcopy`, `wl-copy`/`xclip`/`xsel`, `clip`). */
  readonly useSystemFallback?: boolean;
  /** Override platform for testing. */
  readonly platform?: NodeJS.Platform;
  /** Override environment for testing. */
  readonly env?: Readonly<Record<string, string | undefined>>;
}

function spawnFallback(text: string, candidates: readonly ClipboardCommand[], index = 0): boolean {
  const cmd = candidates[index];
  if (!cmd) return false;
  try {
    const child = spawn(cmd.executable, cmd.args, {
      stdio: ["pipe", "ignore", "ignore"],
      windowsHide: true,
    });
    let fellBack = false;
    child.on("error", () => {
      if (!fellBack) {
        fellBack = true;
        spawnFallback(text, candidates, index + 1);
      }
    });
    child.stdin?.on("error", () => {});
    child.stdin?.end(text);
    child.unref();
    return true;
  } catch {
    return spawnFallback(text, candidates, index + 1);
  }
}

/**
 * Copy text to the system clipboard using OSC 52 plus a non-blocking native
 * clipboard helper fallback on macOS (`pbcopy`), Linux (`wl-copy`/`xclip`/`xsel`),
 * and Windows (`clip`).
 */
export function copyToClipboard(text: string, opts?: CopyOptions): boolean {
  let wrote = false;
  const seq = encodeOsc52(text);
  if (opts?.writeOsc52) {
    opts.writeOsc52(seq);
    wrote = true;
  } else if (process.stdout.isTTY) {
    try {
      process.stdout.write(seq);
      wrote = true;
    } catch {
      // Ignore closed stdout
    }
  }

  if (opts?.useSystemFallback !== false) {
    const candidates = systemClipboardCommands(opts?.platform, opts?.env);
    if (spawnFallback(text, candidates)) wrote = true;
  }

  return wrote;
}
