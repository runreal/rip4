import { spawn } from "node:child_process";
import { isAbsolute } from "node:path";
import { resolveVariable } from "./settings.ts";

type Env = Readonly<Record<string, string | undefined>>;

/**
 * Split a command setting such as `code --wait` or `"/Apps/My Editor" -n`
 * into argv without running a shell. Single quotes are literal, double quotes
 * group, and outside single quotes a backslash escapes the next character
 * (on Windows a backslash is a path separator and stays literal).
 */
export function splitCommand(value: string, windows = process.platform === "win32"): string[] {
  if (/[\0\r\n]/.test(value)) throw new Error("A command setting must be one line");
  const words: string[] = [];
  let word: string | undefined;
  let quote: "'" | '"' | undefined;
  for (let i = 0; i < value.length; i++) {
    const c = value[i]!;
    if (quote === "'") {
      if (c === "'") quote = undefined;
      else word += c;
    } else if (c === "\\" && !windows && i + 1 < value.length) {
      const next = value[++i]!;
      // Inside double quotes only these characters are escaped, as in sh.
      word = (word ?? "") + (quote && !'"\\$`'.includes(next) ? c + next : next);
    } else if (quote === '"') {
      if (c === '"') quote = undefined;
      else word += c;
    } else if (c === "'" || c === '"') {
      quote = c;
      word ??= "";
    } else if (/\s/.test(c)) {
      if (word !== undefined) words.push(word);
      word = undefined;
    } else word = (word ?? "") + c;
  }
  if (quote) throw new Error("A command setting has an unterminated quote");
  if (word !== undefined) words.push(word);
  return words;
}

export interface ToolCommand {
  readonly executable: string;
  readonly args: readonly string[];
  /** The variable the command came from. */
  readonly source: string;
}
export interface EditorCommand extends ToolCommand {
  /** A terminal editor needs the terminal; the desktop cannot run it. */
  readonly terminal: boolean;
}

const program = (executable: string) =>
  (executable.split(/[\\/]/).pop() ?? "").replace(/\.(?:exe|cmd|bat)$/i, "").toLowerCase();
const TERMINAL = new Set([
  "vi",
  "vim",
  "nvim",
  "nvi",
  "view",
  "vis",
  "ex",
  "ed",
  "nano",
  "pico",
  "micro",
  "hx",
  "helix",
  "kak",
  "joe",
  "jed",
  "mg",
  "ne",
  "mcedit",
]);
const isTerminal = (executable: string, args: readonly string[]) => {
  const name = program(executable);
  if (name === "emacs" || name === "emacsclient")
    return args.some((arg) => ["-nw", "-t", "--tty", "--no-window-system"].includes(arg));
  return TERMINAL.has(name);
};

/** Arguments that open `path` at `line` for editors with a known syntax; otherwise just the path. */
export function editorArgs(executable: string, path: string, line = 1): string[] {
  if (!Number.isSafeInteger(line) || line < 1) line = 1;
  const name = program(executable);
  if (/^(?:code|code-insiders|codium|vscodium|cursor|windsurf)$/.test(name))
    return ["--goto", `${path}:${line}`];
  if (/^(?:subl|sublime_text|zed|hx|helix)$/.test(name)) return [`${path}:${line}`];
  if (name === "mate") return ["-l", String(line), path];
  if (/^(?:idea|pycharm|webstorm|clion|goland|rider|phpstorm|rubymine)$/.test(name))
    return ["--line", String(line), path];
  if (TERMINAL.has(name) || /^(?:emacs|emacsclient|gedit|gvim|mvim)$/.test(name))
    return [`+${line}`, path];
  return [path];
}

function command(source: string, value: string): ToolCommand {
  const [executable, ...args] = splitCommand(value);
  if (!executable) throw new Error(`${source} is empty`);
  return { executable, args, source };
}

/**
 * The editor for opening a workspace file: P4EDITOR (resolved like stock p4,
 * so P4CONFIG and `p4 set` count), then VISUAL, then EDITOR. P4EDITOR comes
 * first because stock p4 also prefers it to EDITOR. With `gui`, terminal
 * editors are skipped; the desktop has no terminal to give them.
 */
export async function resolveEditor({
  cwd,
  env = process.env,
  gui = false,
}: {
  cwd?: string;
  env?: Env;
  gui?: boolean;
} = {}): Promise<EditorCommand> {
  const found: EditorCommand[] = [];
  const p4editor = await resolveVariable("P4EDITOR", { ...(cwd ? { cwd } : {}), env });
  for (const [source, value] of [
    ["P4EDITOR", p4editor],
    ["VISUAL", env.VISUAL],
    ["EDITOR", env.EDITOR],
  ] as const) {
    if (!value?.trim()) continue;
    const tool = command(source, value);
    found.push({ ...tool, terminal: isTerminal(tool.executable, tool.args) });
  }
  const chosen = gui ? found.find((item) => !item.terminal) : found[0];
  if (chosen) return chosen;
  if (found.length)
    throw new Error(
      `${found.map((item) => `${item.source} (${program(item.executable)})`).join(", ")} ${found.length > 1 ? "are terminal editors" : "is a terminal editor"}; set VISUAL to a desktop editor such as "code --wait"`,
    );
  throw new Error("Set P4EDITOR, VISUAL or EDITOR to your editor");
}

/** P4MERGE resolved like stock p4 (P4CONFIG, environment, `p4 set`), split into argv. */
export async function resolveMergeTool({
  cwd,
  env = process.env,
}: { cwd?: string; env?: Env } = {}): Promise<ToolCommand | undefined> {
  const value = await resolveVariable("P4MERGE", { ...(cwd ? { cwd } : {}), env });
  return value?.trim() ? command("P4MERGE", value) : undefined;
}

/**
 * Open `path` at `line` in the resolved editor. In the terminal the editor
 * inherits the terminal and this waits for it to exit; from the desktop a
 * GUI editor is started detached.
 */
export async function launchEditor(
  path: string,
  line: number,
  options: { cwd?: string; env?: Env; gui?: boolean } = {},
): Promise<void> {
  if (!isAbsolute(path) || /[\0\r\n]/.test(path)) throw new Error("Open an absolute local file");
  const editor = await resolveEditor(options);
  const args = [...editor.args, ...editorArgs(editor.executable, path, line)];
  const env = { ...process.env, ...options.env };
  if (options.gui) {
    const child = spawn(editor.executable, args, {
      shell: false,
      stdio: "ignore",
      detached: true,
      windowsHide: true,
      env,
    });
    await new Promise<void>((resolve, reject) => {
      child.once("error", () =>
        reject(new Error(`${editor.source} (${editor.executable}) could not be started`)),
      );
      child.once("spawn", resolve);
    });
    child.unref();
    return;
  }
  const child = spawn(editor.executable, args, { shell: false, stdio: "inherit", env });
  await new Promise<void>((resolve, reject) => {
    child.once("error", () =>
      reject(new Error(`${editor.source} (${editor.executable}) could not be started`)),
    );
    child.once("exit", (code, signal) =>
      code === 0 ? resolve() : reject(new Error(`Editor exited with ${signal ?? code}`)),
    );
  });
}

const LOGIN_KEYS = /^(?:PATH|EDITOR|VISUAL|LANG|LC_[A-Z]+|P4[A-Z_]+)$/;
/**
 * The variables a GUI-started process misses: PATH, EDITOR, VISUAL, the
 * locale and P4* settings, read from the user's login shell. macOS and
 * desktop Linux start apps from the dock or launcher without the shell
 * profile, so `code` and P4CONFIG would otherwise be unknown. Returns {}
 * on Windows, without a SHELL, or when the shell fails or takes over 5 s.
 */
export async function loginShellEnvironment(
  env: Env = process.env,
  timeout = 5000,
): Promise<Record<string, string>> {
  const shell = env.SHELL;
  if (process.platform === "win32" || !shell || !isAbsolute(shell)) return {};
  const mark = `__rip4_env_${process.pid}_${Date.now()}__`;
  // -i reads the interactive profile (where EDITOR is often set), -l the login one.
  const child = spawn(
    shell,
    ["-i", "-l", "-c", `printf '%s' ${mark}; command env -0; printf '%s' ${mark}`],
    {
      shell: false,
      stdio: ["ignore", "pipe", "ignore"],
      detached: true,
      env: { ...env, RIP4_LOGIN_ENV: "1" },
      timeout,
      killSignal: "SIGKILL",
    },
  );
  const chunks: Buffer[] = [];
  let size = 0;
  child.stdout!.on("data", (chunk: Buffer) => {
    size += chunk.length;
    if (size <= 1024 * 1024) chunks.push(chunk);
  });
  const ok = await new Promise<boolean>((resolve) => {
    child.once("error", () => resolve(false));
    child.once("close", (code) => resolve(code === 0));
  });
  const text = Buffer.concat(chunks).toString("utf8");
  const start = text.indexOf(mark),
    end = text.lastIndexOf(mark);
  if (!ok || start < 0 || end <= start) return {};
  const result: Record<string, string> = {};
  for (const entry of text.slice(start + mark.length, end).split("\0")) {
    const at = entry.indexOf("=");
    const key = entry.slice(0, at);
    if (at > 0 && LOGIN_KEYS.test(key)) result[key] = entry.slice(at + 1);
  }
  return result;
}
