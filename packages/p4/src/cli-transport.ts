// Transport that shells out to an installed stock `p4` and reads `-G` output.
// One process and one server connection per command. This is the baseline every
// other transport is measured against.
//
// Only node: APIs are used so the library runs unchanged under Bun and Node.
import { spawn } from "node:child_process";
import {
  connectionCodePage,
  encodeArgument,
  isAscii,
  needsCodePage,
  UnicodeModes,
  type CodePage,
} from "./code-page.ts";
import { inheritedCharset } from "./settings.ts";
import { encodeMarshal, MarshalDecoder, type MarshalRecord } from "./marshal.ts";
import {
  rawBytes,
  setField,
  P4ConnectionError,
  PROG_NAME,
  PROG_VERSION,
  type ConnectionSettings,
  type CommandArg,
  type Output,
  type RunOptions,
  type TaggedRecord,
  type Transport,
} from "./transport.ts";

export interface CliTransportOptions extends ConnectionSettings {
  /** Path to the stock p4 executable; defaults to `p4` on PATH. */
  executable?: string;
}

function toOutput(record: MarshalRecord, page: CodePage | undefined): Output {
  const code = record.fields.code;
  switch (code) {
    case "stat": {
      // A null-prototype copy without `code`, keeping the exact bytes of non-UTF-8 values.
      const fields: TaggedRecord = Object.create(null);
      for (const key of Object.keys(record.fields)) {
        if (key === "code") continue;
        const bytes = rawBytes(record.fields, key);
        if (bytes) setField(fields, key, bytes, page);
        else fields[key] = record.fields[key]!;
      }
      return { kind: "stat", record: fields };
    }
    case "info":
      return { kind: "info", level: record.ints.level ?? 0, text: record.fields.data ?? "" };
    case "error":
      return {
        kind: "message",
        severity: record.ints.severity ?? 3,
        generic: record.ints.generic ?? 0,
        text: (record.fields.data ?? "").replace(/\r?\n$/, ""),
      };
    case "text":
    case "binary":
      return { kind: code, data: record.bytes.data ?? new Uint8Array(0) };
    default:
      // Records without a code (seen for a few commands) are treated as tagged data.
      return { kind: "stat", record: record.fields };
  }
}

/** `p4` is a console program; `windowsHide` keeps a GUI parent from flashing a console. */
export const CLI_SPAWN = { stdio: "pipe", windowsHide: true } as const;

export class CliTransport implements Transport {
  readonly kind = "cli";
  readonly persistent = false;

  /** Whether each server is in Unicode mode, shared with every `with` of this transport. */
  private unicode = new UnicodeModes();
  /** The charset that P4 finds in its own settings, by server and folder. */
  private charsets = new Map<string, Promise<string | undefined>>();

  constructor(private readonly options: CliTransportOptions = {}) {}

  with(settings: ConnectionSettings): CliTransport {
    const next = new CliTransport({ ...this.options, ...settings });
    // Another environment can name another server.
    if (!("env" in settings)) {
      next.unicode = this.unicode;
      next.charsets = this.charsets;
    }
    return next;
  }

  private inheritedCharset(cwd: string | undefined): Promise<string | undefined> {
    const key = JSON.stringify([this.options.port, cwd]);
    let charset = this.charsets.get(key);
    if (!charset) {
      const { port, env } = this.options;
      charset = inheritedCharset({
        ...(port ? { port } : {}),
        ...(cwd ? { cwd } : {}),
        ...(env ? { env } : {}),
      }).catch(() => undefined);
      this.charsets.set(key, charset);
    }
    return charset;
  }

  /** Costs one more p4 process per server, so it is only asked about text that is not ASCII. */
  private codePage(cwd: string | undefined, signal?: AbortSignal): Promise<CodePage | undefined> {
    return connectionCodePage(this.options.charset, () =>
      this.unicode
        .get(this.options.port || `cwd:${cwd ?? ""}`, "", signal, (shared) => {
          const { client: _client, ...options } = this.options;
          return new CliTransport(options).execute("info", ["-s"], {
            ...(cwd ? { cwd } : {}),
            signal: shared,
          });
        })
        .catch(() => {
          signal?.throwIfAborted();
          return undefined;
        }),
    );
  }

  run(command: string, args: readonly CommandArg[], run: RunOptions = {}): AsyncGenerator<Output> {
    return this.execute(command, args, run, () =>
      this.codePage(run.cwd ?? this.options.cwd, run.signal),
    );
  }

  private async *execute(
    command: string,
    args: readonly CommandArg[],
    run: RunOptions,
    findPage?: () => Promise<CodePage | undefined>,
  ): AsyncGenerator<Output> {
    run.signal?.throwIfAborted();
    if (run.onPrompt || run.onMerge)
      throw new Error("CLI transport does not expose Perforce prompts or manual merges");
    const { executable = "p4", port, user, client, charset, host, cwd, env } = this.options;
    // Only these are encoded here; Windows converts the arguments of a process.
    const listed = args.some((arg) => typeof arg !== "string") ? args : [];
    let page: CodePage | undefined;
    if (
      needsCodePage(run.input ?? {}) ||
      listed.some((arg) => typeof arg === "string" && /[^\0-\x7f]/.test(arg))
    ) {
      page = await findPage?.();
      findPage = undefined;
    }
    const { program = PROG_NAME, programVersion = PROG_VERSION } = this.options;
    const argv = ["-G", `-zprog=${program}`, `-zversion=${programVersion}`];
    if (port) argv.push("-p", port);
    if (user) argv.push("-u", user);
    if (client) argv.push("-c", client);
    if (charset) argv.push("-C", charset);
    if (host) argv.push("-H", host);
    // Node spawn accepts only text. For byte argv use p4's own argument list
    // parser on stdin, preserving the original bytes as line-delimited data.
    let firstRaw = args.findIndex((arg) => typeof arg !== "string");
    let input: Uint8Array | undefined = run.input ? encodeMarshal(run.input, page) : undefined;
    // Windows hands p4.exe its arguments in the code page, also when the charset is
    // UTF-8, so names go through that list too when it can hold them.
    if (process.platform === "win32" && !input && firstRaw < 0) {
      const wide = args.findIndex((arg) => /[^\0-\x7f]/.test(arg as string));
      if (
        wide >= 0 &&
        args.slice(wide).every((arg) => /^[^\0\r\n]+$/.test(arg as string)) &&
        /^utf8/i.test(charset || (await this.inheritedCharset(run.cwd ?? cwd)) || "")
      )
        firstRaw = wide;
    }
    if (firstRaw < 0) {
      argv.push(command, ...(args as readonly string[]));
    } else {
      if (input) throw new Error("CLI cannot combine raw arguments with form input");
      const prefix = args.slice(0, firstRaw) as string[];
      const suffix = args.slice(firstRaw);
      const parts = suffix.map((arg) => {
        const bytes = Buffer.from(typeof arg === "string" ? encodeArgument(arg, page) : arg);
        if (bytes.length === 0 || bytes.includes(0) || bytes.includes(10) || bytes.includes(13))
          throw new Error("CLI raw arguments cannot be empty or contain NUL or line breaks");
        return Buffer.concat([bytes, Buffer.from("\n")]);
      });
      argv.push("-x", "-", "-b", String(parts.length), command, ...prefix);
      input = Buffer.concat(parts);
    }
    const child = spawn(executable, argv, {
      ...CLI_SPAWN,
      cwd: run.cwd ?? cwd,
      env: env ?? process.env,
    });
    let spawnError: Error | undefined;
    child.on("error", (error) => {
      spawnError = error;
    });
    const finished = new Promise<number | null>((resolve) => child.once("close", resolve));
    let stderr = Buffer.alloc(0);
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < 16384)
        stderr = Buffer.concat([stderr, chunk.subarray(0, 16384 - stderr.length)]);
    });
    child.stdin.on("error", () => {});
    child.stdin.end(input);
    const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    const abort = () => {
      child.kill("SIGKILL");
      // Seen on hosted Linux runners (Bun 1.4.5): after the kill, stdout did not
      // always end and "close" did not always arrive, so a cancelled command
      // never settled. Ending the stream here makes the reader stop at once.
      child.stdout.destroy();
    };
    run.signal?.addEventListener("abort", abort, { once: true });
    if (run.signal?.aborted) abort();
    let done = false;
    try {
      const decoder = new MarshalDecoder(page);
      let emitted = false;
      for await (const chunk of child.stdout) {
        run.signal?.throwIfAborted();
        if (findPage && !isAscii(chunk as Buffer)) {
          decoder.page = page = await findPage();
          findPage = undefined;
        }
        for (const record of decoder.push(chunk as Buffer)) {
          run.signal?.throwIfAborted();
          emitted = true;
          yield toOutput(record, page);
        }
      }
      const code = await finished;
      done = true;
      run.signal?.throwIfAborted();
      if (spawnError) throw spawnError;
      if (decoder.pending) throw new Error(`p4 ${command}: truncated -G output`);
      if (code !== 0 && !emitted) {
        const message = `p4 ${command} exited ${code}: ${stderr.toString().trim()}`;
        // From p4 itself, before it has a server that could say anything.
        if (stderr.includes("Connect to server failed"))
          throw new P4ConnectionError("connect", message);
        throw new Error(message);
      }
    } catch (error) {
      run.signal?.throwIfAborted();
      throw error;
    } finally {
      run.signal?.removeEventListener("abort", abort);
      if (!done) {
        abort();
        // A returned Readable iterator can destroy stdout; close still reaps the
        // process. Do not wait for "close" for ever (see abort): the process
        // having exited, or two seconds, is enough.
        let timer: ReturnType<typeof setTimeout> | undefined;
        const limit = new Promise<void>((resolve) => (timer = setTimeout(resolve, 2000)));
        await Promise.race([finished, exited, limit]);
        clearTimeout(timer);
      }
    }
  }

  async close(): Promise<void> {}
}
